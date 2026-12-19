//! Wave S3 handlers: `checkTurnQuota`, `sendTurn`, `manageMessageQueue`,
//! `retryPendingInput`, and `forgetPendingInput`.

use std::collections::BTreeMap;

use lody_mobile_projection::{
    CheckTurnQuotaParams, CheckTurnQuotaResult, ControlTurnAction, ControlTurnParams,
    ControlTurnResult, CreateSessionParams, CreateSessionRejectReason, CreateSessionResult,
    CreateTabParams, CreatedSession, ForgetPendingInputParams, ManageMessageQueueParams,
    ManageMessageQueueResult, ManageMessageQueueResultState, OpenSessionParams, QuotaReason,
    RespondPermissionParams, RespondPermissionResult, RespondPermissionResultState,
    RetryPendingInputResult, RetryPendingInputState, SendTurnParams, SendTurnResult,
    append_message_quotes, build_queue_task_preview, check_session_quota_reason,
    count_active_workspace_sessions, mq_item_matches_id, mq_item_turn_id,
    normalize_and_validate_attachments, resolve_tab_owner_meta, session_present,
    validate_config_option_values, validate_uuid_like,
};
use lody_ports::{
    PortError, PortErrorKind, PortResult, SessionId, WorkspaceId, WorkspaceSecurityMode,
};
use loro_repo_client::ReadMode;
use loro_repo_client::loro_repo_types::RoomKey;
use loro_repo_client::loro_repo_types::repo_meta::set_doc_meta_field;
use serde_json::{Value, json};

use super::loro_steer_write::{
    LoroGuideTurnContext, promote_existing_loro_pending_apply_turn, send_loro_guide_turn,
};
use super::roost_access::{
    RoostReadSync, assert_roost_write_allowed, assert_roost_write_allowed_local,
    check_encrypted_e2ee_write_gate, check_mid_call_local_write_block_reason,
    check_workspace_e2ee_read_pregate, find_latest_roost_user_turn, is_doc_soft_deleted,
    is_roost_session, machine_fields_from_rows, machine_rows_declare_protocol_capabilities,
    pregate_workspace_write, read_session_doc_root_strict, resolve_canonical_forbidden_reason,
    resolve_new_session_history_backend_from_sources, roost_read_sync,
};
use super::roost_ops::{
    RoostRespondPermissionArgs, find_loro_permission_item, map_roost_read_error,
    merge_standalone_permission_prompt_item, meta_marks_missing_history, respond_roost_permission,
    retry_roost_pending_input,
};
use super::roost_steer_write::{
    clear_roost_burned_primary, peek_roost_burned_primary,
    promote_existing_roost_pending_apply_turn, retire_burned_primary_supersession,
};
use super::roost_write::{
    InitialTurnWriteOutcome, ROOST_UPLOAD_ACK_TIMEOUT_MS, RoostSendTurnContext, RoostUploadOutcome,
    confirm_room_upload_bounded, dispatch_roost_initial_turn_rpc, hydrate_roost_turns_if_cold,
    load_roost_writer_identity, meta_indicates_roost_session_busy, meta_turn_settled_exact,
    normalize_roost_input_config, promote_roost_queued_item_to_stream, send_roost_direct_turn,
    send_roost_guide_turn, should_queue_roost_send_turn, write_and_sync_roost_initial_turn,
};
use super::steer::steer_queued_input;
#[cfg(not(test))]
use super::turns_helpers::SaveExtras;
pub(crate) use super::turns_helpers::resolve_cold_send_not_sent_reason;
use super::turns_helpers::{
    LoroSendExistingTurn, MqSaveContext, SendTurnPreInspection, SessionWriteAdmission,
    admit_session_write_with_fresh_meta, append_mq_turn_doc_cas, build_turn_input_config,
    encode_mq_forbidden, find_active_assistant_turn_id, init_new_session_doc_cas,
    inspect_send_turn_existing_state, is_encrypted_workspace, loro_meta_latest_strictly_later,
    map_quota_reject, plan_mq_mutation_with_context, resolve_active_turn_id_for_cancel,
    resolve_agent_identity, resolve_project_object, resolve_turn_quota_reason,
    resolve_workspace_agent_role_for_save, should_dispatch_loro_turn, sign_saved_queue_input,
};
#[cfg(test)]
pub(super) use super::turns_helpers::{SaveExtras, plan_mq_mutation};
pub(super) use super::turns_helpers::{
    build_permission_outcome, history_entry_in_flight, publish_send_meta_cas,
    same_permission_outcome, sign_member_turn,
};
use super::{
    S3_S4_CAS_RETRIES, apply_doc_patch_cas, batch_session_meta_cas, best_effort_feature_rpc,
    decode_params, encode_result, load_session_meta_fields_cas, load_session_meta_fields_strict,
    now_epoch_ms, now_iso, read_machine_rows, read_session_doc_root, require_user_id,
    require_writable, resolve_s1_ctx, resolve_s1_s2_ctx, resolve_s2_ctx, trimmed_str,
    validate_non_empty_session_id,
};
use crate::catalog_sync::{map_to_flock_rows, scan_flock_room_all};
use crate::e2ee_runtime::SIGN_PERMISSION_RESPONSE;
use crate::rooms::{session_doc, session_doc_id, wire_value_from_json};
use crate::runtime::LodyClientRuntime;
use crate::session_sync_roost::RoostReadError;
use crate::util::random_uuid_v4;

pub(super) async fn handle_check_turn_quota(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let parsed: CheckTurnQuotaParams = decode_params("checkTurnQuota", params)?;
    let sid = validate_non_empty_session_id(&parsed.session_id)?;
    let Some(ref ws_for_gate) = effective_workspace else {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "invalid_params: workspaceId is required",
        ));
    };
    check_workspace_e2ee_read_pregate(runtime, ws_for_gate).await?;

    if parsed
        .billing_entitlement
        .as_ref()
        .is_some_and(|e| e.checkout_pending)
    {
        return encode_result(
            "checkTurnQuota",
            CheckTurnQuotaResult::NotSent {
                reason: QuotaReason::WorkspacePaymentRequired,
            },
        );
    }
    if parsed
        .billing_entitlement
        .as_ref()
        .map(|e| e.effective_plan_tier.as_str())
        != Some("free")
    {
        return encode_result("checkTurnQuota", CheckTurnQuotaResult::Allowed);
    }

    let (ws, ns, session_coord) = resolve_s2_ctx(runtime, effective_workspace).await?;
    let is_roost = match load_session_meta_fields_strict(runtime, &ws, &sid).await {
        Ok((_, meta_fields)) => is_roost_session(&meta_fields),
        Err(err) if err.kind == PortErrorKind::NotFound => false,
        Err(err) => return Err(err),
    };
    let reason = resolve_turn_quota_reason(
        runtime,
        &ws,
        &ns,
        &sid,
        &session_coord,
        is_roost,
        parsed.billing_entitlement.as_ref(),
        None,
    )
    .await?;

    let result = match reason {
        Some(reason) => CheckTurnQuotaResult::NotSent { reason },
        None => CheckTurnQuotaResult::Allowed,
    };
    encode_result("checkTurnQuota", result)
}

pub(super) async fn load_session_meta_for_write(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    sid: &SessionId,
) -> PortResult<(
    loro_repo_client::loro_repo_types::TxId,
    BTreeMap<String, Value>,
)> {
    match load_session_meta_fields_strict(runtime, ws, sid).await {
        Ok(loaded) => Ok(loaded),
        Err(err) => {
            pregate_workspace_write(runtime, ws).await?;
            Err(err)
        }
    }
}

pub(super) async fn handle_send_turn(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let parsed: SendTurnParams = decode_params("sendTurn", params)?;
    let sid = validate_non_empty_session_id(&parsed.session_id)?;
    let Some(ws_for_gate) = effective_workspace else {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "invalid_params: workspaceId is required",
        ));
    };
    if let Err(err) = pregate_workspace_write(runtime, &ws_for_gate).await {
        return encode_result(
            "sendTurn",
            SendTurnResult::NotSent {
                reason: resolve_cold_send_not_sent_reason(runtime, &ws_for_gate, err).await,
                id: parsed.id,
            },
        );
    }

    let (ws, ns, catalog_coord, session_coord) =
        match resolve_s1_s2_ctx(runtime, Some(ws_for_gate.clone())).await {
            Ok(ctx) => ctx,
            Err(err) if err.kind == PortErrorKind::Forbidden => {
                return encode_result(
                    "sendTurn",
                    SendTurnResult::NotSent {
                        reason: resolve_cold_send_not_sent_reason(runtime, &ws_for_gate, err).await,
                        id: parsed.id,
                    },
                );
            }
            Err(err) => return Err(err),
        };

    let doc = session_doc(&ns, &sid);
    let (_meta_tx, initial_meta_fields) =
        match load_session_meta_for_write(runtime, &ws, &sid).await {
            Ok(loaded) => loaded,
            Err(err)
                if matches!(
                    err.kind,
                    PortErrorKind::Unavailable | PortErrorKind::Timeout | PortErrorKind::Forbidden
                ) =>
            {
                return encode_result(
                    "sendTurn",
                    SendTurnResult::NotSent {
                        reason: resolve_cold_send_not_sent_reason(runtime, &ws, err).await,
                        id: parsed.id,
                    },
                );
            }
            Err(err) => return Err(err),
        };

    let (is_roost, meta_fields) =
        match admit_session_write_with_fresh_meta(runtime, &ws, &sid, initial_meta_fields).await? {
            SessionWriteAdmission::Admitted {
                is_roost,
                meta_fields,
            } => (is_roost, meta_fields),
            SessionWriteAdmission::Refused(reason) => {
                return encode_result(
                    "sendTurn",
                    SendTurnResult::NotSent {
                        reason,
                        id: parsed.id,
                    },
                );
            }
        };

    if meta_fields.get("isArchived").and_then(Value::as_bool) == Some(true) {
        return Err(PortError::new(PortErrorKind::Conflict, "session_archived"));
    }

    let user_id = require_user_id(runtime, parsed.user_id.as_deref()).await?;

    let quota_reason = match resolve_turn_quota_reason(
        runtime,
        &ws,
        &ns,
        &sid,
        &session_coord,
        is_roost,
        parsed.billing_entitlement.as_ref(),
        None,
    )
    .await
    {
        Ok(reason) => reason,
        Err(err) => {
            return encode_result(
                "sendTurn",
                SendTurnResult::NotSent {
                    reason: resolve_cold_send_not_sent_reason(runtime, &ws, err).await,
                    id: parsed.id,
                },
            );
        }
    };
    if let Some(reason) = quota_reason {
        let reason_str = serde_json::to_value(reason)
            .ok()
            .and_then(|v| v.as_str().map(ToOwned::to_owned))
            .unwrap_or_else(|| "free_session_turn_limit_reached".to_string());
        return encode_result(
            "sendTurn",
            SendTurnResult::NotSent {
                reason: reason_str,
                id: parsed.id,
            },
        );
    }

    if let Some(ref opts) = parsed.config_option_values
        && let Err(err) = validate_config_option_values(opts)
    {
        return Err(PortError::new(PortErrorKind::InvalidInput, err));
    }

    let attachments = normalize_and_validate_attachments(
        parsed.attachment_blocks.as_deref(),
        parsed.attachments.as_deref(),
        parsed.images.as_deref(),
        parsed.files.as_deref(),
    )
    .map_err(|code| PortError::new(PortErrorKind::InvalidInput, code))?;

    let quotes = parsed.quotes.as_deref().unwrap_or(&[]);
    let session_machine = trimmed_str(Some(&Value::String(parsed.machine_id.clone())))
        .or_else(|| trimmed_str(meta_fields.get("machineId")));
    let session_project = meta_fields
        .get("project")
        .filter(|p| p["kind"] == "local")
        .and_then(|p| trimmed_str(p.get("localProjectId")));
    let expanded = match super::collab::expand_turn_references(
        runtime,
        &ws,
        &ns,
        parsed.text.trim(),
        session_machine.as_deref(),
        session_project.as_deref(),
    )
    .await
    {
        Ok(expanded) => expanded,
        Err(err)
            if matches!(
                err.kind,
                PortErrorKind::Unavailable | PortErrorKind::Timeout | PortErrorKind::Forbidden
            ) =>
        {
            return encode_result(
                "sendTurn",
                SendTurnResult::NotSent {
                    reason: resolve_cold_send_not_sent_reason(runtime, &ws, err).await,
                    id: parsed.id,
                },
            );
        }
        Err(err) => return Err(err),
    };
    let (composed_text, spans) = append_message_quotes(expanded.trim(), Vec::new(), quotes);
    if composed_text.is_empty() && attachments.is_empty() {
        return Err(PortError::new(PortErrorKind::InvalidInput, "empty_message"));
    }

    let explicit_turn_id = parsed
        .id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);
    let has_explicit_turn_id = explicit_turn_id.is_some();
    let turn_id = explicit_turn_id.map_or_else(random_uuid_v4, Ok)?;
    let now_ms = now_epoch_ms(runtime);
    let iso = now_iso(now_ms);

    let mut parsed = parsed;
    let (tracked_synced, tracked_doc, tracked_roost) = session_coord
        .session_remote_synced_snapshot(&sid)
        .unwrap_or((false, None, Vec::new()));
    let session_root = match tracked_doc.clone() {
        Some(root) if tracked_synced => root,
        _ => match read_session_doc_root_strict(runtime, &ns, &ws, &sid).await {
            Ok((_, root)) => root,
            Err(err) if err.kind == PortErrorKind::NotFound => Value::Null,
            Err(err) => {
                return encode_result(
                    "sendTurn",
                    SendTurnResult::NotSent {
                        reason: resolve_cold_send_not_sent_reason(runtime, &ws, err).await,
                        id: Some(turn_id),
                    },
                );
            }
        },
    };
    let encrypted = is_encrypted_workspace(runtime, &ws);
    if is_roost && encrypted {
        session_coord.ensure_local_owner_hex().await;
    }
    let mut roost_opts = session_coord.roost_projection_options_for(&sid);
    let latest_user_turn = if parsed.mcp_server_ids.is_some() {
        None
    } else if is_roost {
        let mcp_roost_sync = if !tracked_synced {
            roost_read_sync(runtime, &ws)
        } else {
            RoostReadSync::LocalOnly
        };
        match find_latest_roost_user_turn(
            &ns,
            &ws,
            &sid,
            mcp_roost_sync,
            encrypted,
            roost_opts.local_owner_hex.clone(),
        )
        .await
        {
            Ok(turn) => turn,
            Err(err) => {
                let mapped = map_roost_read_error(runtime, &ws, err).await;
                return encode_result(
                    "sendTurn",
                    SendTurnResult::NotSent {
                        reason: resolve_cold_send_not_sent_reason(runtime, &ws, mapped).await,
                        id: Some(turn_id),
                    },
                );
            }
        }
    } else {
        session_root
            .get("history")
            .and_then(Value::as_array)
            .and_then(|history| history.iter().rev().find(|e| e["role"] == "user").cloned())
    };
    let mq_slice = session_root
        .get("mq")
        .and_then(Value::as_array)
        .map_or(&[][..], Vec::as_slice);
    parsed.mcp_server_ids = match super::collab::session_mcp_selection(
        runtime,
        &ws,
        &meta_fields,
        mq_slice,
        latest_user_turn.as_ref(),
        parsed.mcp_server_ids.take(),
    )
    .await
    {
        Ok(ids) => ids,
        Err(err)
            if matches!(
                err.kind,
                PortErrorKind::Unavailable | PortErrorKind::Timeout | PortErrorKind::Forbidden
            ) =>
        {
            return encode_result(
                "sendTurn",
                SendTurnResult::NotSent {
                    reason: resolve_cold_send_not_sent_reason(runtime, &ws, err).await,
                    id: Some(turn_id),
                },
            );
        }
        Err(err) => return Err(err),
    };
    let raw_input_config =
        build_turn_input_config(&meta_fields, &parsed, &composed_text, &spans, &attachments);
    let input_config =
        normalize_roost_input_config(&raw_input_config, &composed_text, &meta_fields);
    let target_machine_id = trimmed_str(Some(&Value::String(parsed.machine_id.clone())))
        .or_else(|| trimmed_str(meta_fields.get("machineId")))
        .unwrap_or_default();
    let e2ee_intent = match sign_member_turn(
        runtime,
        &ws,
        &target_machine_id,
        &sid,
        &turn_id,
        &input_config,
    )
    .await
    {
        Ok(intent) => intent,
        Err(err)
            if matches!(
                err.kind,
                PortErrorKind::Unavailable | PortErrorKind::Timeout | PortErrorKind::Forbidden
            ) =>
        {
            return encode_result(
                "sendTurn",
                SendTurnResult::NotSent {
                    reason: resolve_cold_send_not_sent_reason(runtime, &ws, err).await,
                    id: Some(turn_id),
                },
            );
        }
        Err(err) => return Err(err),
    };
    if encrypted && e2ee_intent.is_none() {
        return encode_result(
            "sendTurn",
            SendTurnResult::NotSent {
                reason: resolve_cold_send_not_sent_reason(
                    runtime,
                    &ws,
                    PortError::new(PortErrorKind::Forbidden, "e2ee_workspace_locked"),
                )
                .await,
                id: Some(turn_id),
            },
        );
    }

    let effective_roost = match hydrate_roost_turns_if_cold(
        runtime,
        &ns,
        &ws,
        &sid,
        is_roost,
        tracked_synced,
        tracked_roost,
        &mut roost_opts,
    )
    .await
    {
        Ok(turns) => turns,
        Err(err) => {
            let mapped = map_roost_read_error(runtime, &ws, err).await;
            return encode_result(
                "sendTurn",
                SendTurnResult::NotSent {
                    reason: resolve_cold_send_not_sent_reason(runtime, &ws, mapped).await,
                    id: Some(turn_id),
                },
            );
        }
    };

    let (
        roost_confirmed_primary,
        roost_pending_upload_primary,
        roost_is_pending_apply,
        roost_has_primary,
        existing_loro,
        already_in_mq,
    ) = match inspect_send_turn_existing_state(
        runtime,
        &ns,
        &ws,
        &sid,
        &doc,
        &session_coord,
        &session_root,
        &meta_fields,
        &turn_id,
        is_roost,
        has_explicit_turn_id,
        encrypted,
    )
    .await?
    {
        SendTurnPreInspection::ShortCircuit(result) => return encode_result("sendTurn", result),
        SendTurnPreInspection::Continue {
            roost_confirmed_primary,
            roost_pending_upload_primary,
            roost_is_pending_apply,
            roost_has_primary,
            loro_existing,
            already_in_mq,
        } => (
            roost_confirmed_primary,
            roost_pending_upload_primary,
            roost_is_pending_apply,
            roost_has_primary,
            loro_existing,
            already_in_mq,
        ),
    };
    let allow_guide_target = parsed.guide == Some(true)
        && !already_in_mq
        && if is_roost {
            !roost_has_primary || roost_is_pending_apply
        } else {
            existing_loro != LoroSendExistingTurn::AlreadyInHistoryActive
        };
    let active_target = if allow_guide_target {
        let guide_doc = (!session_root.is_null()).then_some(&session_root);
        find_active_assistant_turn_id(guide_doc, &effective_roost, &roost_opts)
    } else {
        None
    };

    if let Some(block_reason) = check_mid_call_local_write_block_reason(runtime, &ws).await {
        return encode_result(
            "sendTurn",
            SendTurnResult::NotSent {
                reason: block_reason,
                id: Some(turn_id),
            },
        );
    }

    let build_roost_ctx = |tid: String, confirmed: Option<String>| RoostSendTurnContext {
        runtime,
        ws: &ws,
        ns: &ns,
        sid: &sid,
        doc: &doc,
        catalog_coord: &catalog_coord,
        session_coord: &session_coord,
        meta_fields: &meta_fields,
        target_machine_id: &target_machine_id,
        turn_id: tid,
        user_id: &user_id,
        now_ms,
        iso: &iso,
        composed_text: &composed_text,
        input_config: &input_config,
        e2ee_intent: e2ee_intent.as_deref(),
        background_task_id: parsed.background_task_id.as_deref(),
        existing_confirmed_primary: confirmed,
    };
    let build_loro_ctx = |tid: String| LoroGuideTurnContext {
        runtime,
        ws: &ws,
        ns: &ns,
        sid: &sid,
        doc: &doc,
        catalog_coord: &catalog_coord,
        session_coord: &session_coord,
        meta_fields: &meta_fields,
        target_machine_id: &target_machine_id,
        turn_id: tid,
        user_id: &user_id,
        now_ms,
        iso: &iso,
        composed_text: &composed_text,
        input_config: &input_config,
        e2ee_intent: e2ee_intent.as_deref(),
    };

    if let Some(target_assistant_id) = active_target {
        let result = if is_roost {
            Box::pin(send_roost_guide_turn(
                build_roost_ctx(turn_id, roost_confirmed_primary),
                &target_assistant_id,
            ))
            .await?
        } else {
            Box::pin(send_loro_guide_turn(
                build_loro_ctx(turn_id),
                &target_assistant_id,
            ))
            .await?
        };
        return encode_result("sendTurn", result);
    }

    if is_roost && roost_is_pending_apply {
        let result = Box::pin(promote_existing_roost_pending_apply_turn(
            build_roost_ctx(turn_id, roost_confirmed_primary),
            roost_pending_upload_primary.as_deref(),
        ))
        .await?;
        return encode_result("sendTurn", result);
    }

    if !is_roost && existing_loro == LoroSendExistingTurn::AlreadyInHistoryPendingApply {
        let result = Box::pin(promote_existing_loro_pending_apply_turn(build_loro_ctx(
            turn_id,
        )))
        .await?;
        return encode_result("sendTurn", result);
    }

    if is_roost
        && (roost_has_primary
            || !should_queue_roost_send_turn(
                &doc,
                &meta_fields,
                &turn_id,
                parsed.queue == Some(true),
                &effective_roost,
                &roost_opts,
            )
            .await?)
    {
        let result = Box::pin(send_roost_direct_turn(build_roost_ctx(
            turn_id,
            roost_confirmed_primary,
        )))
        .await?;
        return encode_result("sendTurn", result);
    }

    let task_preview = build_queue_task_preview(&composed_text, &attachments);
    let mut mq_item = json!({
        "userTurnId": turn_id,
        "operationId": format!("queue:{turn_id}"),
        "task": task_preview,
        "timestamp": iso,
        "userId": user_id,
        "acpSessionConfig": input_config,
    });
    if let Some(cid) = parsed
        .background_task_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        mq_item["backgroundTaskId"] = json!(cid);
    }
    if let Some(intent) = &e2ee_intent {
        mq_item["e2eeIntent"] = json!(intent);
    }

    let append_out =
        match append_mq_turn_doc_cas(runtime, &ws, &doc, &turn_id, &user_id, &mq_item).await {
            Ok(res) => res,
            Err(err) if err.kind == PortErrorKind::Forbidden => {
                let reason =
                    resolve_canonical_forbidden_reason(runtime, &ws, &err.message, false).await;
                return encode_result(
                    "sendTurn",
                    SendTurnResult::NotSent {
                        reason,
                        id: Some(turn_id),
                    },
                );
            }
            Err(err) => return Err(err),
        };
    let updated_doc = append_out.doc;
    let queue_had_items_ahead = append_out.had_items_ahead;
    let doc_had_pending = append_out.had_pending;
    let duplicate_history_settled = !is_roost
        && append_out.already_in_history
        && (append_out.history_terminal_or_superseded
            || meta_turn_settled_exact(&meta_fields, &turn_id)
            || loro_meta_latest_strictly_later(&updated_doc, &meta_fields, &turn_id));

    session_coord.mark_uncertain_input(&sid, turn_id.clone());
    session_coord.set_doc_value_and_flush(&sid, updated_doc.clone());

    let remote_configured = session_coord.is_remote_configured();
    let doc_upload = Box::pin(confirm_room_upload_bounded(
        runtime,
        &ns,
        &ws,
        &sid,
        &[RoomKey::doc(session_doc_id(&sid))],
        remote_configured,
        ROOST_UPLOAD_ACK_TIMEOUT_MS,
    ))
    .await;
    match doc_upload {
        RoostUploadOutcome::Confirmed => {}
        RoostUploadOutcome::Terminal { reason }
        | RoostUploadOutcome::WriteBlocked { reason, .. } => {
            drop(session_coord.refresh_session(&sid, false, true).await);
            return encode_result(
                "sendTurn",
                SendTurnResult::Unknown {
                    id: turn_id,
                    reason: Some(reason),
                },
            );
        }
        RoostUploadOutcome::OfflineOrTimeout { reason } => {
            drop(session_coord.refresh_session(&sid, false, true).await);
            return encode_result(
                "sendTurn",
                SendTurnResult::Unknown {
                    id: turn_id,
                    reason,
                },
            );
        }
    }

    if duplicate_history_settled {
        session_coord.clear_uncertain_input(&sid, &turn_id);
        drop(session_coord.refresh_session(&sid, false, true).await);
        return encode_result(
            "sendTurn",
            SendTurnResult::Accepted {
                id: turn_id,
                rpc_accepted: Some(false),
            },
        );
    }

    let paused_queue = updated_doc
        .get("meta")
        .and_then(|m| m.get("queuePaused"))
        .and_then(Value::as_bool)
        == Some(true);
    let is_queued = is_roost
        || (!append_out.already_in_history
            && (parsed.queue == Some(true)
                || queue_had_items_ahead
                || doc_had_pending
                || paused_queue
                || meta_indicates_roost_session_busy(&meta_fields, &turn_id)));

    if let Some(block_reason) = check_mid_call_local_write_block_reason(runtime, &ws).await {
        drop(session_coord.refresh_session(&sid, false, true).await);
        return encode_result(
            "sendTurn",
            SendTurnResult::Unknown {
                id: turn_id,
                reason: Some(block_reason),
            },
        );
    }

    let published_latest =
        match publish_send_meta_cas(runtime, &ws, &ns, &sid, &turn_id, now_ms, !is_queued).await {
            Ok(published) => published,
            Err(err) => {
                if err.kind == PortErrorKind::Forbidden {
                    let reason =
                        resolve_canonical_forbidden_reason(runtime, &ws, &err.message, false).await;
                    drop(session_coord.refresh_session(&sid, false, true).await);
                    return encode_result(
                        "sendTurn",
                        SendTurnResult::Unknown {
                            id: turn_id,
                            reason: Some(reason),
                        },
                    );
                }
                return Err(err);
            }
        };
    let meta_upload = confirm_room_upload_bounded(
        runtime,
        &ns,
        &ws,
        &sid,
        &[RoomKey::meta()],
        remote_configured,
        ROOST_UPLOAD_ACK_TIMEOUT_MS,
    )
    .await;
    match meta_upload {
        RoostUploadOutcome::Confirmed => {}
        RoostUploadOutcome::Terminal { reason }
        | RoostUploadOutcome::WriteBlocked { reason, .. } => {
            drop(catalog_coord.flush_after_mutation().await);
            drop(session_coord.refresh_session(&sid, false, true).await);
            return encode_result(
                "sendTurn",
                SendTurnResult::Unknown {
                    id: turn_id,
                    reason: Some(reason),
                },
            );
        }
        RoostUploadOutcome::OfflineOrTimeout { reason } => {
            drop(catalog_coord.flush_after_mutation().await);
            drop(session_coord.refresh_session(&sid, false, true).await);
            return encode_result(
                "sendTurn",
                SendTurnResult::Unknown {
                    id: turn_id,
                    reason,
                },
            );
        }
    }

    session_coord.clear_uncertain_input(&sid, &turn_id);

    if is_roost {
        super::flush_catalog_after_mutation_best_effort(&catalog_coord, "sendTurn.roost_queued")
            .await;
        drop(session_coord.refresh_session(&sid, false, true).await);
        return encode_result("sendTurn", SendTurnResult::Queued { id: turn_id });
    }

    debug_assert!(
        !is_roost,
        "Roost sendTurn must return before Loro tail path"
    );

    let mut rpc_accepted = None;
    let machine_id = target_machine_id;
    let should_dispatch = !is_queued
        && should_dispatch_loro_turn(runtime, &ws, &sid, &turn_id, published_latest).await;
    if should_dispatch
        && !machine_id.is_empty()
        && let Ok(reply) = best_effort_feature_rpc(
            runtime,
            &ws,
            &machine_id,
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
    {
        let accepted = reply.get("accepted").and_then(Value::as_bool) == Some(true);
        if accepted {
            session_coord.mark_rpc_delivered(&sid, turn_id.clone());
        }
        rpc_accepted = Some(accepted);
    }

    super::flush_catalog_after_mutation_best_effort(&catalog_coord, "sendTurn.loro").await;
    drop(session_coord.refresh_session(&sid, false, true).await);

    let result = if is_queued {
        SendTurnResult::Queued { id: turn_id }
    } else {
        SendTurnResult::Accepted {
            id: turn_id,
            rpc_accepted,
        }
    };
    encode_result("sendTurn", result)
}

pub(super) async fn handle_manage_message_queue(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let save_extras = if params.get("action").and_then(Value::as_str) == Some("save") {
        serde_json::from_value::<SaveExtras>(params.clone())
            .map_err(|err| PortError::new(PortErrorKind::InvalidInput, err.to_string()))?
    } else {
        SaveExtras::default()
    };
    let parsed: ManageMessageQueueParams = decode_params("manageMessageQueue", params)?;
    let sid = validate_non_empty_session_id(parsed.session_id())?;
    let Some(ws_for_gate) = effective_workspace else {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "invalid_params: workspaceId is required",
        ));
    };
    if let Err(err) = pregate_workspace_write(runtime, &ws_for_gate).await {
        return encode_result(
            "manageMessageQueue",
            ManageMessageQueueResult {
                state: ManageMessageQueueResultState::Rejected,
                reason: Some(err.message),
            },
        );
    }
    let (ws, ns, catalog_coord, session_coord) =
        match resolve_s1_s2_ctx(runtime, Some(ws_for_gate.clone())).await {
            Ok(ctx) => ctx,
            Err(err) if err.kind == PortErrorKind::Forbidden => {
                return encode_result(
                    "manageMessageQueue",
                    ManageMessageQueueResult {
                        state: ManageMessageQueueResultState::Rejected,
                        reason: Some(
                            resolve_cold_send_not_sent_reason(runtime, &ws_for_gate, err).await,
                        ),
                    },
                );
            }
            Err(err) => return Err(err),
        };

    let doc = session_doc(&ns, &sid);
    let now_ms = now_epoch_ms(runtime);
    let (_meta_tx, initial_meta_fields) =
        match load_session_meta_for_write(runtime, &ws, &sid).await {
            Ok(loaded) => loaded,
            Err(err) if err.kind == PortErrorKind::Forbidden => {
                return encode_result(
                    "manageMessageQueue",
                    ManageMessageQueueResult {
                        state: ManageMessageQueueResultState::Rejected,
                        reason: Some(resolve_cold_send_not_sent_reason(runtime, &ws, err).await),
                    },
                );
            }
            Err(err) => return Err(err),
        };
    let (is_roost, meta_fields) =
        match admit_session_write_with_fresh_meta(runtime, &ws, &sid, initial_meta_fields).await? {
            SessionWriteAdmission::Admitted {
                is_roost,
                meta_fields,
            } => (is_roost, meta_fields),
            SessionWriteAdmission::Refused(reason) => {
                return encode_result(
                    "manageMessageQueue",
                    ManageMessageQueueResult {
                        state: ManageMessageQueueResultState::Rejected,
                        reason: Some(reason),
                    },
                );
            }
        };
    if meta_fields.get("isArchived").and_then(Value::as_bool) == Some(true) {
        return encode_result(
            "manageMessageQueue",
            ManageMessageQueueResult {
                state: ManageMessageQueueResultState::Rejected,
                reason: Some("session_archived".to_string()),
            },
        );
    }
    if let ManageMessageQueueParams::Send { item_id, .. } = &parsed {
        let result = if is_roost {
            Box::pin(promote_roost_queued_item_to_stream(
                runtime,
                &ws,
                &ns,
                &sid,
                &doc,
                &meta_fields,
                &catalog_coord,
                &session_coord,
                item_id,
                now_ms,
            ))
            .await?
        } else {
            Box::pin(super::loro_mq_write::send_loro_queued_item(
                runtime,
                &ws,
                &ns,
                &sid,
                &doc,
                &meta_fields,
                &catalog_coord,
                &session_coord,
                item_id,
                now_ms,
            ))
            .await?
        };
        return encode_result("manageMessageQueue", result);
    }

    let initial_doc = match read_session_doc_root_strict(runtime, &ns, &ws, &sid).await {
        Ok(pair) => Some(pair),
        Err(err) if err.kind == PortErrorKind::NotFound => None,
        Err(err) if err.kind == PortErrorKind::Forbidden => {
            return encode_mq_forbidden(runtime, &ws, &err.message, false).await;
        }
        Err(err) => return Err(err),
    };

    // Resolve caller userId and validate any newly selected workspace Agent Role (`REQ-WRITE-10`)
    // before mutating `:s:<sid>` or retiring any burned Roost primary.
    let mut caller_user_id: Option<String> = None;
    let mut resolved_role = None;
    if let ManageMessageQueueParams::Save {
        item_id,
        user_id,
        agent_role_id,
        ..
    } = &parsed
    {
        let item_exists = initial_doc
            .as_ref()
            .and_then(|(_, root)| root.get("mq"))
            .and_then(Value::as_array)
            .is_some_and(|mq| {
                mq.iter()
                    .enumerate()
                    .any(|(i, entry)| mq_item_matches_id(entry, i, item_id))
            });
        if !item_exists {
            return encode_result(
                "manageMessageQueue",
                ManageMessageQueueResult {
                    state: ManageMessageQueueResultState::Gone,
                    reason: None,
                },
            );
        }
        let uid = match require_user_id(runtime, Some(user_id.as_str())).await {
            Ok(uid) => uid,
            Err(err) if err.kind == PortErrorKind::Forbidden => {
                return encode_mq_forbidden(runtime, &ws, &err.message, false).await;
            }
            Err(err) => {
                return encode_result(
                    "manageMessageQueue",
                    ManageMessageQueueResult {
                        state: ManageMessageQueueResultState::Rejected,
                        reason: Some(err.message),
                    },
                );
            }
        };
        if let Some(clearable) = agent_role_id
            && let Some(role_id) = clearable
                .as_deref()
                .map(lody_core::js_trim)
                .filter(|s| !s.is_empty())
        {
            let target_machine_id = trimmed_str(meta_fields.get("machineId")).unwrap_or_default();
            let target_agent_config_id =
                trimmed_str(meta_fields.get("agentConfigId")).unwrap_or_default();
            match resolve_workspace_agent_role_for_save(
                runtime,
                &ns,
                &ws,
                &sid,
                role_id,
                &uid,
                &target_machine_id,
                &target_agent_config_id,
            )
            .await
            {
                Ok(Some(role)) => resolved_role = Some(role),
                Ok(None) => {
                    return encode_result(
                        "manageMessageQueue",
                        ManageMessageQueueResult {
                            state: ManageMessageQueueResultState::Rejected,
                            reason: Some("role_unavailable".to_string()),
                        },
                    );
                }
                Err(err) if err.kind == PortErrorKind::Forbidden => {
                    return encode_mq_forbidden(runtime, &ws, &err.message, false).await;
                }
                Err(err) => return Err(err),
            }
        }
        caller_user_id = Some(uid);
    }

    // Read-only `REQ-WRITE-07` burn check before validation/signing/CAS: never write Roost
    // supersession or clear `burn` until validation, E2EE signing, and `:s:<sid>` CAS succeed.
    let mut burned_primary: Option<(String, crate::roost_index_client::BurnedPrimaryRecord)> = None;
    let mut rotated_turn_id: Option<String> = None;
    if is_roost
        && let ManageMessageQueueParams::Save { item_id, .. }
        | ManageMessageQueueParams::Remove { item_id, .. } = &parsed
        && let Some((_, ref root)) = initial_doc
        && let Some(mq) = root.get("mq").and_then(Value::as_array)
        && let Some(item) = mq
            .iter()
            .enumerate()
            .find_map(|(i, entry)| mq_item_matches_id(entry, i, item_id).then_some(entry))
    {
        let stable_mq_key = mq_item_turn_id(item).unwrap_or(item_id).to_string();
        let burned_opt =
            match peek_roost_burned_primary(runtime, &ns, &ws, &sid, &stable_mq_key).await {
                Ok(rec) => rec,
                Err(err) if err.kind == PortErrorKind::Forbidden => {
                    return encode_mq_forbidden(runtime, &ws, &err.message, false).await;
                }
                Err(err) => return Err(err),
            };
        if let Some(burned) = burned_opt {
            if matches!(parsed, ManageMessageQueueParams::Save { .. }) {
                rotated_turn_id = Some(random_uuid_v4()?);
            }
            burned_primary = Some((stable_mq_key, burned));
        }
    }

    let burned_writer_seed_b64 = if burned_primary.is_some() {
        match load_roost_writer_identity(runtime).await {
            Ok((seed, _)) => Some(seed),
            Err(err) if err.kind == PortErrorKind::Forbidden => {
                return encode_mq_forbidden(runtime, &ws, &err.message, false).await;
            }
            Err(err) => return Err(err),
        }
    } else {
        None
    };

    let save_ctx = MqSaveContext {
        meta_fields: Some(&meta_fields),
        resolved_role: resolved_role.as_ref(),
        rotated_turn_id: rotated_turn_id.as_deref(),
        caller_user_id: caller_user_id.as_deref(),
    };

    let mut initial_doc = initial_doc;
    let mut applied_state = ManageMessageQueueResultState::Gone;
    let mut reject_reason: Option<String> = None;
    let mut updated_doc_val: Option<Value> = None;
    let mut promote_turn_id: Option<String> = None;
    let mut mutated = false;
    let mut resolved = false;
    let mut supersession_written = false;
    let mut burned_retired = false;

    for _attempt in 0..S3_S4_CAS_RETRIES {
        let (room_tx_id, mut root_val) = match initial_doc.take() {
            Some(pair) => pair,
            None => match read_session_doc_root(&doc, ReadMode::LocalOnly).await {
                Ok(pair) => pair,
                Err(err) if err.kind == PortErrorKind::Forbidden => {
                    return encode_mq_forbidden(
                        runtime,
                        &ws,
                        &err.message,
                        supersession_written || mutated,
                    )
                    .await;
                }
                Err(err) => return Err(err),
            },
        };
        let mq = root_val
            .get("mq")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();

        let (mut ops, result_state, reason, next_promote) = match plan_mq_mutation_with_context(
            &parsed,
            &save_extras,
            &mq,
            now_ms,
            &root_val,
            &save_ctx,
        ) {
            Ok(plan) => plan,
            Err(err) if err.kind == PortErrorKind::InvalidInput => {
                return encode_result(
                    "manageMessageQueue",
                    ManageMessageQueueResult {
                        state: if supersession_written {
                            ManageMessageQueueResultState::Unknown
                        } else {
                            ManageMessageQueueResultState::Rejected
                        },
                        reason: Some(err.message),
                    },
                );
            }
            Err(err) => return Err(err),
        };
        if let Err(err) = sign_saved_queue_input(
            runtime,
            &ws,
            &sid,
            &mq,
            rotated_turn_id.as_deref(),
            &mut ops,
        )
        .await
        {
            if err.kind == PortErrorKind::Forbidden {
                return encode_mq_forbidden(
                    runtime,
                    &ws,
                    &err.message,
                    supersession_written || mutated,
                )
                .await;
            }
            if err.kind == PortErrorKind::InvalidInput {
                return encode_result(
                    "manageMessageQueue",
                    ManageMessageQueueResult {
                        state: if supersession_written {
                            ManageMessageQueueResultState::Unknown
                        } else {
                            ManageMessageQueueResultState::Rejected
                        },
                        reason: Some(err.message),
                    },
                );
            }
            return Err(err);
        }

        if ops.is_empty() {
            applied_state = result_state;
            reject_reason = reason;
            updated_doc_val = Some(root_val);
            promote_turn_id = next_promote;
            resolved = true;
            break;
        }

        if let Some(block_reason) = check_mid_call_local_write_block_reason(runtime, &ws).await {
            return encode_result(
                "manageMessageQueue",
                ManageMessageQueueResult {
                    state: if supersession_written {
                        ManageMessageQueueResultState::Unknown
                    } else {
                        ManageMessageQueueResultState::Rejected
                    },
                    reason: Some(block_reason),
                },
            );
        }

        if let Some((_, ref burned)) = burned_primary
            && !supersession_written
        {
            let writer_seed_b64 = burned_writer_seed_b64.as_deref().ok_or_else(|| {
                PortError::new(
                    PortErrorKind::Internal,
                    "missing preloaded roost writer seed for burned primary",
                )
            })?;
            if let Err(err) =
                retire_burned_primary_supersession(&ns, &ws, &sid, writer_seed_b64, burned).await
            {
                if err.kind == PortErrorKind::Forbidden {
                    return encode_mq_forbidden(
                        runtime,
                        &ws,
                        &err.message,
                        supersession_written || mutated,
                    )
                    .await;
                }
                return Err(err);
            }
            supersession_written = true;
            if let Some(block_reason) = check_mid_call_local_write_block_reason(runtime, &ws).await
            {
                return encode_result(
                    "manageMessageQueue",
                    ManageMessageQueueResult {
                        state: ManageMessageQueueResultState::Unknown,
                        reason: Some(block_reason),
                    },
                );
            }
        }

        match apply_doc_patch_cas(&doc, ops, room_tx_id).await {
            Ok(Ok(_)) => {
                mutated = true;
                if let Some((ref stable_mq_key, _)) = burned_primary {
                    if let Err(err) =
                        clear_roost_burned_primary(runtime, &ns, &ws, &sid, stable_mq_key).await
                    {
                        if err.kind == PortErrorKind::Forbidden {
                            return encode_mq_forbidden(runtime, &ws, &err.message, true).await;
                        }
                        return Err(err);
                    }
                    burned_retired = true;
                }
                if let Ok((_, fresh_root)) = read_session_doc_root(&doc, ReadMode::LocalOnly).await
                {
                    root_val = fresh_root;
                }
                applied_state = result_state;
                reject_reason = reason;
                updated_doc_val = Some(root_val);
                promote_turn_id = next_promote;
                resolved = true;
                break;
            }
            Ok(Err(())) => continue,
            Err(err) if err.kind == PortErrorKind::Forbidden => {
                return encode_mq_forbidden(
                    runtime,
                    &ws,
                    &err.message,
                    supersession_written || mutated,
                )
                .await;
            }
            Err(err) => return Err(err),
        }
    }

    if !resolved {
        if supersession_written {
            return encode_result(
                "manageMessageQueue",
                ManageMessageQueueResult {
                    state: ManageMessageQueueResultState::Unknown,
                    reason: Some("session_doc_cas_conflict".to_string()),
                },
            );
        }
        return Err(PortError::new(
            PortErrorKind::Conflict,
            "manageMessageQueue conflicted after CAS retries",
        ));
    }

    super::loro_mq_write::finalize_manage_mq_post_doc_mutation(
        super::loro_mq_write::ManageMqPostDocCommit {
            runtime,
            ws: &ws,
            ns: &ns,
            sid: &sid,
            catalog_coord: &catalog_coord,
            session_coord: &session_coord,
            updated_doc_val,
            promote_turn_id,
            mutated,
            burned_retired,
            applied_state,
            reject_reason,
            now_ms,
        },
    )
    .await
}

pub(super) async fn handle_retry_pending_input(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let parsed: ForgetPendingInputParams = decode_params("retryPendingInput", params)?;
    let sid = validate_non_empty_session_id(&parsed.session_id)?;
    let input_id = parsed.input_id.trim().to_string();
    if input_id.is_empty() {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "invalid_params: inputId must not be empty",
        ));
    }
    let Some(ref ws_for_gate) = effective_workspace else {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "invalid_params: workspaceId is required",
        ));
    };
    pregate_workspace_write(runtime, ws_for_gate).await?;
    let (ws, ns, session_coord) = resolve_s2_ctx(runtime, effective_workspace).await?;

    let (_meta_tx, meta_fields) = load_session_meta_for_write(runtime, &ws, &sid).await?;
    let is_roost = is_roost_session(&meta_fields);
    let encrypted = is_encrypted_workspace(runtime, &ws);
    if is_roost {
        if let Err(err) = assert_roost_write_allowed(runtime, &ws, &meta_fields, None).await {
            if err.kind == PortErrorKind::Unavailable {
                assert_roost_write_allowed_local(runtime, &ws, &meta_fields, None).await?;
                if super::roost_ops::is_local_pending_roost_upload(
                    runtime, &ns, &ws, &sid, &input_id, encrypted,
                )
                .await?
                {
                    return encode_result(
                        "retryPendingInput",
                        RetryPendingInputResult {
                            state: RetryPendingInputState::Pending,
                        },
                    );
                }
            }
            return Err(err);
        }
    } else if encrypted {
        check_encrypted_e2ee_write_gate(runtime, &ws).await?;
    }
    require_writable(runtime, &ws)?;

    if meta_fields.get("isArchived").and_then(Value::as_bool) == Some(true) {
        return Err(PortError::new(PortErrorKind::Conflict, "session_not_ready"));
    }

    if meta_marks_missing_history(&meta_fields, &input_id) {
        session_coord.clear_uncertain_input(&sid, &input_id);
        session_coord.flush_session_now(&sid);
        return encode_result(
            "retryPendingInput",
            RetryPendingInputResult {
                state: RetryPendingInputState::Terminal,
            },
        );
    }

    if is_roost {
        let state = retry_roost_pending_input(
            runtime,
            &ws,
            &ns,
            &sid,
            &session_coord,
            &meta_fields,
            &input_id,
            encrypted,
        )
        .await?;
        return encode_result("retryPendingInput", RetryPendingInputResult { state });
    }

    let (_tx_id, root_val) = read_session_doc_root_strict(runtime, &ns, &ws, &sid).await?;
    let history = root_val
        .get("history")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    let mq = root_val
        .get("mq")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);

    let user_entry = history.iter().find(|entry| {
        entry.get("role").and_then(Value::as_str) == Some("user")
            && entry.get("id").and_then(Value::as_str) == Some(input_id.as_str())
    });
    let has_assistant_reply = history.iter().any(|entry| {
        entry.get("role").and_then(Value::as_str) == Some("assistant")
            && entry.get("userTurnId").and_then(Value::as_str) == Some(input_id.as_str())
    });
    let in_mq = mq
        .iter()
        .enumerate()
        .any(|(idx, item)| mq_item_matches_id(item, idx, &input_id));

    if user_entry.is_none() && !in_mq {
        session_coord.clear_uncertain_input(&sid, &input_id);
        return encode_result(
            "retryPendingInput",
            RetryPendingInputResult {
                state: RetryPendingInputState::NotSaved,
            },
        );
    }

    let now_ms = now_epoch_ms(runtime);
    if user_entry.is_none() && in_mq {
        if let Some(block_reason) = check_mid_call_local_write_block_reason(runtime, &ws).await {
            return Err(PortError::new(PortErrorKind::Forbidden, block_reason));
        }
        publish_send_meta_cas(runtime, &ws, &ns, &sid, &input_id, now_ms, false).await?;
        session_coord.clear_uncertain_input(&sid, &input_id);
        drop(session_coord.refresh_session(&sid, false, true).await);
        return encode_result(
            "retryPendingInput",
            RetryPendingInputResult {
                state: RetryPendingInputState::Queued,
            },
        );
    }

    let entry = user_entry
        .ok_or_else(|| PortError::new(PortErrorKind::Internal, "unreachable missing user entry"))?;
    let status = entry.get("status").and_then(Value::as_str).unwrap_or("");
    if matches!(status, "handled" | "failed" | "canceled") || has_assistant_reply {
        session_coord.clear_uncertain_input(&sid, &input_id);
        return encode_result(
            "retryPendingInput",
            RetryPendingInputResult {
                state: RetryPendingInputState::Settled,
            },
        );
    }
    if status == "processing" {
        session_coord.clear_uncertain_input(&sid, &input_id);
        return encode_result(
            "retryPendingInput",
            RetryPendingInputResult {
                state: RetryPendingInputState::Accepted,
            },
        );
    }
    if in_mq {
        if let Some(block_reason) = check_mid_call_local_write_block_reason(runtime, &ws).await {
            return Err(PortError::new(PortErrorKind::Forbidden, block_reason));
        }
        publish_send_meta_cas(runtime, &ws, &ns, &sid, &input_id, now_ms, false).await?;
        session_coord.clear_uncertain_input(&sid, &input_id);
        return encode_result(
            "retryPendingInput",
            RetryPendingInputResult {
                state: RetryPendingInputState::Queued,
            },
        );
    }

    if let Some(block_reason) = check_mid_call_local_write_block_reason(runtime, &ws).await {
        return Err(PortError::new(PortErrorKind::Forbidden, block_reason));
    }
    let published_latest =
        publish_send_meta_cas(runtime, &ws, &ns, &sid, &input_id, now_ms, true).await?;
    let machine_id = trimmed_str(meta_fields.get("machineId")).unwrap_or_default();
    let should_dispatch =
        should_dispatch_loro_turn(runtime, &ws, &sid, &input_id, published_latest).await;
    if should_dispatch
        && !machine_id.is_empty()
        && let Ok(reply) = best_effort_feature_rpc(
            runtime,
            &ws,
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
        session_coord.mark_rpc_delivered(&sid, input_id);
        return encode_result(
            "retryPendingInput",
            RetryPendingInputResult {
                state: RetryPendingInputState::Accepted,
            },
        );
    }

    session_coord.clear_uncertain_input(&sid, &input_id);
    drop(session_coord.refresh_session(&sid, false, true).await);
    encode_result(
        "retryPendingInput",
        RetryPendingInputResult {
            state: RetryPendingInputState::Pending,
        },
    )
}

pub(super) async fn handle_forget_pending_input(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let parsed: ForgetPendingInputParams = decode_params("forgetPendingInput", params)?;
    let sid = validate_non_empty_session_id(&parsed.session_id)?;
    let ws = effective_workspace.ok_or_else(|| {
        PortError::new(
            PortErrorKind::InvalidInput,
            "workspaceId is required for forgetPendingInput",
        )
    })?;
    // Local-only cleanup must stay permitted even when the workspace is locked, revoked,
    // upgrade_required, or unpinned so stuck iOS outbox items can always be dismissed (#202).
    if let Some(session_coord) = runtime.get_s2_workspace(&ws) {
        session_coord.clear_uncertain_input(&sid, parsed.input_id.trim());
        session_coord.flush_session_now(&sid);
    }
    Ok(json!({}))
}

const DEFAULT_SESSION_TITLE: &str = "New Session";

pub(super) async fn handle_create_session(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let parsed: CreateSessionParams = decode_params("createSession", params)?;
    handle_create_session_inner(runtime, effective_workspace, parsed, false).await
}

async fn handle_create_session_inner(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    parsed: CreateSessionParams,
    meta_already_pulled_strict: bool,
) -> PortResult<Value> {
    let Some(ref ws_for_gate) = effective_workspace else {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "invalid_params: workspaceId is required",
        ));
    };
    pregate_workspace_write(runtime, ws_for_gate).await?;

    let (ws, ns, catalog_coord, session_coord) =
        resolve_s1_s2_ctx(runtime, effective_workspace).await?;
    let user_id = require_user_id(runtime, parsed.user_id.as_deref()).await?;

    let snap = catalog_coord
        .ensure_snapshot(!runtime.read_only_offline())
        .await?;
    let security_mode = runtime.e2ee_engine().workspace_security_mode(&ws);
    let encrypted = matches!(security_mode, WorkspaceSecurityMode::Encrypted { .. });
    let machine_id = parsed.machine_id.trim().to_string();
    let agent_config_id = parsed.agent_config_id.trim().to_string();
    let online_roost_remote = parsed.prefer_roost == Some(true)
        && super::roost_access::require_attached_remote_if_cloud_online(runtime, &ws)?;
    if online_roost_remote && !meta_already_pulled_strict {
        let meta_sid = SessionId(format!("meta-cap-{machine_id}"));
        super::roost_ops::pull_room_strict_bounded(
            runtime,
            &ns,
            &ws,
            &meta_sid,
            RoomKey::meta(),
            encrypted,
            super::roost_ops::ROOST_RECOVERY_PULL_TIMEOUT_MS,
            "meta_capability_sync_timeout",
        )
        .await?;
    }
    let scan = scan_flock_room_all(runtime.repo_client(), &ws, RoomKey::meta()).await?;
    let meta_rows = map_to_flock_rows(&scan.rows);

    let session_count = count_active_workspace_sessions(&meta_rows);
    if let Some(reason) =
        check_session_quota_reason(parsed.billing_entitlement.as_ref(), Some(session_count))
    {
        return encode_result(
            "createSession",
            CreateSessionResult::Rejected {
                reason: Some(map_quota_reject(reason)),
            },
        );
    }

    let sid_raw = match parsed
        .session_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(explicit) => {
            if !validate_uuid_like(explicit) {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "invalid_session: sessionId must be a valid UUID",
                ));
            }
            explicit.to_string()
        }
        None => random_uuid_v4()?,
    };
    let sid = SessionId(sid_raw.clone());
    let doc_id = session_doc_id(&sid);
    if session_present(&meta_rows, &doc_id) {
        return Err(PortError::new(
            PortErrorKind::Conflict,
            "session_already_exists",
        ));
    }

    if machine_id.is_empty() || agent_config_id.is_empty() {
        return encode_result(
            "createSession",
            CreateSessionResult::Rejected {
                reason: Some(CreateSessionRejectReason::AgentUnavailable),
            },
        );
    }
    if is_doc_soft_deleted(&meta_rows, &format!("machine-{machine_id}")) {
        return encode_result(
            "createSession",
            CreateSessionResult::Rejected {
                reason: Some(CreateSessionRejectReason::MachineUnavailable),
            },
        );
    }

    let meta_rows_non_empty = !meta_rows.is_empty();
    let machine_omitted_from_live_meta =
        meta_rows_non_empty && machine_fields_from_rows(&meta_rows, &machine_id).is_none();
    let mut fresh_rows = read_machine_rows(runtime, &ws, &machine_id).await;
    let local_mf_declares_caps = fresh_rows
        .as_deref()
        .or_else(|| {
            (!meta_rows_non_empty)
                .then(|| snap.machine_rows.get(&machine_id).map(Vec::as_slice))
                .flatten()
        })
        .is_some_and(|rows| machine_rows_declare_protocol_capabilities(rows, &machine_id));
    if online_roost_remote && !machine_omitted_from_live_meta && local_mf_declares_caps {
        let mf_sid = SessionId(format!("mf-cap-{machine_id}"));
        let mf_room = RoomKey::flock(crate::rooms::machine_flock_id(
            &ws,
            &lody_ports::MachineId(machine_id.clone()),
        ));
        super::roost_ops::pull_room_strict_bounded(
            runtime,
            &ns,
            &ws,
            &mf_sid,
            mf_room,
            encrypted,
            super::roost_ops::ROOST_RECOVERY_PULL_TIMEOUT_MS,
            "meta_capability_sync_timeout",
        )
        .await?;
        fresh_rows = read_machine_rows(runtime, &ws, &machine_id).await;
    }
    let agent_rows = fresh_rows
        .as_ref()
        .or_else(|| snap.machine_rows.get(&machine_id));
    let Some((cli_type, agent_type)) =
        agent_rows.and_then(|rows| resolve_agent_identity(rows, &machine_id, &agent_config_id))
    else {
        return encode_result(
            "createSession",
            CreateSessionResult::Rejected {
                reason: Some(CreateSessionRejectReason::AgentUnavailable),
            },
        );
    };
    let capability_rows = if machine_omitted_from_live_meta {
        None
    } else if meta_rows_non_empty {
        fresh_rows.as_deref()
    } else {
        fresh_rows
            .as_deref()
            .or_else(|| snap.machine_rows.get(&machine_id).map(Vec::as_slice))
    };
    let mut history_backend = resolve_new_session_history_backend_from_sources(
        capability_rows,
        &meta_rows,
        &machine_id,
        parsed.prefer_roost == Some(true)
            && !matches!(security_mode, WorkspaceSecurityMode::Unknown),
        encrypted,
    );
    if history_backend == "roost" {
        let probe_meta = BTreeMap::from([
            ("machineId".to_string(), json!(machine_id)),
            ("historyBackend".to_string(), json!("roost")),
        ]);
        match assert_roost_write_allowed(runtime, &ws, &probe_meta, None).await {
            Ok(()) => {}
            Err(err) if err.kind == PortErrorKind::CapabilityUnavailable => {
                history_backend = "loro";
            }
            Err(err) => return Err(err),
        }
    }

    let tab_owner = parsed
        .parent_session_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .and_then(|parent_id| resolve_tab_owner_meta(&meta_rows, parent_id));

    // A project group (`group:{projectRun.id}`) has no single checkout; a new
    // conversation reuses the group's frozen run, which its machine already resolved.
    let group_launch = match parsed
        .project_id
        .as_deref()
        .map(str::trim)
        .and_then(|id| id.strip_prefix("group:"))
    {
        Some(group_id) => {
            let launch = lody_mobile_projection::s1::project_group_launch_meta(
                &meta_rows, group_id,
            )
            .filter(|m| m.get("machineId").and_then(Value::as_str) == Some(machine_id.as_str()));
            let Some(launch) = launch else {
                return encode_result(
                    "createSession",
                    CreateSessionResult::Rejected {
                        reason: Some(CreateSessionRejectReason::ProjectUnavailable),
                    },
                );
            };
            Some(launch)
        }
        None => None,
    };

    // A catalog selection names a machine and its local project. Build a fresh
    // reference instead of copying another session's checkout options or stale id-only metadata.
    let project_obj = if let Some(launch) = &group_launch {
        launch.get("project").filter(|p| p.is_object()).cloned()
    } else if tab_owner.is_none()
        && let Some((owner, local_id)) = parsed
            .project_id
            .as_deref()
            .map(str::trim)
            .filter(|id| !id.starts_with("github:"))
            .and_then(|id| id.split_once(":local:"))
    {
        if owner != machine_id || local_id.trim().is_empty() {
            return encode_result(
                "createSession",
                CreateSessionResult::Rejected {
                    reason: Some(CreateSessionRejectReason::ProjectUnavailable),
                },
            );
        }
        let mut project = json!({"kind":"local", "localProjectId":local_id});
        if parsed.use_worktree == Some(true) {
            project["useWorktree"] = json!(true);
            if let Some(branch) = parsed
                .branch
                .as_deref()
                .map(str::trim)
                .filter(|b| !b.is_empty())
            {
                project["branch"] = json!(branch);
            }
        }
        Some(project)
    } else {
        resolve_project_object(
            &snap.workspace_rows,
            &meta_rows,
            parsed.project_id.as_deref(),
            parsed.branch.as_deref(),
            parsed.use_worktree,
            tab_owner.as_ref(),
        )
    };
    let project_id = parsed
        .project_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .or_else(|| {
            tab_owner
                .as_ref()
                .and_then(|(_, m)| trimmed_str(m.get("projectId")))
        })
        .unwrap_or_else(|| "default".to_string());

    let raw_prompt = parsed
        .prompt
        .as_deref()
        .or(parsed.text.as_deref())
        .unwrap_or("")
        .trim()
        .to_string();
    let title = parsed
        .title
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .unwrap_or_else(|| {
            if raw_prompt.is_empty() {
                DEFAULT_SESSION_TITLE.to_string()
            } else {
                raw_prompt.chars().take(80).collect()
            }
        });

    if let Some(ref opts) = parsed.config_option_values
        && let Err(err) = validate_config_option_values(opts)
    {
        return Err(PortError::new(PortErrorKind::InvalidInput, err));
    }

    let attachments = normalize_and_validate_attachments(
        parsed.attachment_blocks.as_deref(),
        parsed.attachments.as_deref(),
        parsed.images.as_deref(),
        parsed.files.as_deref(),
    )
    .map_err(|code| PortError::new(PortErrorKind::InvalidInput, code))?;

    let quotes = parsed.quotes.clone().unwrap_or_default();
    let local_project = project_obj
        .as_ref()
        .filter(|p| p["kind"] == "local")
        .and_then(|p| trimmed_str(p.get("localProjectId")));
    let expanded_prompt = super::collab::expand_turn_references(
        runtime,
        &ws,
        &ns,
        &raw_prompt,
        Some(machine_id.as_str()),
        local_project.as_deref(),
    )
    .await?;
    let (composed_text, spans) = append_message_quotes(expanded_prompt.trim(), Vec::new(), &quotes);
    let has_initial_turn = !composed_text.is_empty() || !attachments.is_empty();

    let now_ms = now_epoch_ms(runtime);
    let iso = now_iso(now_ms);
    let initial_turn_id = if has_initial_turn {
        Some(
            parsed
                .turn_id
                .as_deref()
                .or(parsed.id.as_deref())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned)
                .map_or_else(random_uuid_v4, Ok)?,
        )
    } else {
        None
    };

    let mut meta_map: Vec<(&str, Value)> = vec![
        ("id", json!(sid.0)),
        ("machineId", json!(machine_id)),
        ("userId", json!(user_id)),
        ("ownerUserId", json!(user_id)),
        ("title", json!(title)),
        ("titleSource", json!("draft")),
        ("status", json!({ "type": "idle" })),
        ("historyBackend", json!(history_backend)),
        ("isArchived", json!(false)),
        ("isPinned", json!(false)),
        ("createdAt", json!(iso)),
        ("lastUserActivityAt", json!(now_ms)),
        ("agentConfigId", json!(agent_config_id)),
        ("projectId", json!(project_id)),
        ("cliType", json!(cli_type)),
        ("agentType", json!(agent_type)),
    ];
    if let Some(ref proj) = project_obj {
        meta_map.push(("project", proj.clone()));
    }
    if let Some(launch) = &group_launch {
        for key in ["projectRun", "repoFullName"] {
            if let Some(value) = launch.get(key).filter(|v| !v.is_null()) {
                meta_map.push((key, value.clone()));
            }
        }
    }
    if let Some((ref owner_sid, _)) = tab_owner {
        meta_map.push(("parentSessionId", json!(owner_sid)));
    } else if let Some(ref p_sid) = parsed
        .parent_session_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        meta_map.push(("parentSessionId", json!(p_sid)));
    }
    if let Some(ref pcid) = parsed
        .parent_conversation_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        meta_map.push(("parentConversationId", json!(pcid)));
    }
    if let Some(ref wc) = parsed.work_context
        && !wc.is_null()
    {
        meta_map.push(("workContext", wc.clone()));
    }
    if let Some(ref branch) = parsed
        .branch
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        meta_map.push(("baseBranch", json!(branch)));
    }
    if parsed.use_worktree == Some(true) {
        meta_map.push(("isWorktree", json!(true)));
    }
    if let Some(ref role_id) = parsed
        .agent_role_id
        .as_deref()
        .map(lody_core::js_trim)
        .filter(|s| !s.is_empty())
    {
        meta_map.push(("agentRoleId", json!(role_id)));
        if let Some(rev) = parsed.agent_role_revision {
            meta_map.push(("agentRoleRevision", json!(rev)));
        }
    }
    let is_roost_backend = history_backend == "roost";

    let meta_kv: BTreeMap<String, Value> = meta_map
        .iter()
        .map(|(k, v)| ((*k).to_string(), v.clone()))
        .collect();
    let initial_mcp_ids = match initial_turn_id {
        Some(_) => {
            super::collab::session_mcp_selection(
                runtime,
                &ws,
                &meta_kv,
                &[],
                None,
                parsed.mcp_server_ids.clone(),
            )
            .await?
        }
        None => parsed.mcp_server_ids.clone(),
    };

    // 1. Initialize session-{sid} Loro doc with meta, history, mq, control (+ optional initial prompt).
    let doc = session_doc(&ns, &sid);
    let initial_mq_item = initial_turn_id.as_ref().map(|tid| {
        let send_proxy = SendTurnParams {
            workspace_id: None,
            session_id: sid.0.clone(),
            id: Some(tid.clone()),
            background_task_id: None,
            queue: None,
            guide: None,
            machine_id: machine_id.clone(),
            user_id: Some(user_id.clone()),
            text: composed_text.clone(),
            attachment_blocks: None,
            attachments: None,
            images: None,
            files: None,
            quotes: (!quotes.is_empty()).then_some(quotes.clone()),
            cli_type: Some(cli_type.clone()),
            agent_type: Some(agent_type.clone()),
            switch_agent_config_id: None,
            resume: None,
            model_id: parsed.model_id.clone(),
            mode_id: parsed.mode_id.clone(),
            reasoning_effort: parsed.reasoning_effort.clone(),
            reasoning_effort_config_id: parsed.reasoning_effort_config_id.clone(),
            fast_mode: parsed.fast_mode,
            speed_tier: parsed.speed_tier.clone(),
            plan_mode: parsed.plan_mode,
            config_option_values: parsed.config_option_values.clone(),
            agent_role_id: parsed
                .agent_role_id
                .as_deref()
                .map(str::trim)
                .filter(|r| !r.is_empty())
                .map(|r| lody_mobile_projection::ClearableString {
                    value: Some(r.to_string()),
                }),
            mcp_server_ids: initial_mcp_ids.clone(),
            billing_entitlement: None,
        };
        let raw_input_cfg =
            build_turn_input_config(&meta_kv, &send_proxy, &composed_text, &spans, &attachments);
        let input_cfg = normalize_roost_input_config(&raw_input_cfg, &composed_text, &meta_kv);
        json!({
            "userTurnId": tid,
            "operationId": format!("queue:{tid}"),
            "task": build_queue_task_preview(&composed_text, &attachments),
            "timestamp": iso,
            "userId": user_id,
            "acpSessionConfig": input_cfg,
        })
    });
    let mut initial_mq_item = initial_mq_item;
    if let (Some(item), Some(tid)) = (initial_mq_item.as_mut(), initial_turn_id.as_deref())
        && let Some(intent) = sign_member_turn(
            runtime,
            &ws,
            &machine_id,
            &sid,
            tid,
            &item["acpSessionConfig"],
        )
        .await?
    {
        item["e2eeIntent"] = json!(intent);
    }

    let created = CreatedSession {
        id: sid.0.clone(),
        machine_id: machine_id.clone(),
        title: title.clone(),
        status: "idle".to_string(),
        archived: false,
        pinned: false,
        project_id: project_id.clone(),
        parent_session_id: tab_owner
            .as_ref()
            .map(|(owner, _)| owner.clone())
            .or_else(|| trimmed_str(parsed.parent_session_id.clone().map(Value::String).as_ref())),
        created_at: iso.clone(),
        cli_type: Some(cli_type.clone()),
        agent_type: Some(agent_type.clone()),
    };

    let roost_writer_seed_b64 = if is_roost_backend && initial_turn_id.is_some() {
        match load_roost_writer_identity(runtime).await {
            Ok((seed, _)) => Some(seed),
            Err(err) if err.kind == PortErrorKind::Forbidden => {
                let reason =
                    resolve_canonical_forbidden_reason(runtime, &ws, &err.message, false).await;
                return Err(PortError::new(PortErrorKind::Forbidden, reason));
            }
            Err(err) => return Err(err),
        }
    } else {
        None
    };

    if let Some(block_reason) = check_mid_call_local_write_block_reason(runtime, &ws).await {
        return Err(PortError::new(PortErrorKind::Forbidden, block_reason));
    }

    init_new_session_doc_cas(
        runtime,
        &ws,
        &doc,
        &sid,
        tab_owner
            .as_ref()
            .map(|(owner, _)| owner.as_str())
            .or(parsed.parent_session_id.as_deref()),
        if is_roost_backend {
            None
        } else {
            initial_mq_item.as_ref()
        },
        initial_turn_id
            .as_deref()
            .map(|tid| (tid, user_id.as_str())),
    )
    .await?;

    let encode_unknown_created = |s: CreatedSession| {
        encode_result(
            "createSession",
            CreateSessionResult::Unknown { session: Some(s) },
        )
    };

    // 1b. For sessions with an initial prompt (both Roost and Loro, `INV-6`), confirm `[doc]`
    //     (and `[roost]` for Roost) BEFORE publishing `:meta` `latestUserMsgId` (`REQ-WRITE-11`).
    let mut initial_turn_dispatch: Option<(String, Value)> = None;
    if is_roost_backend
        && let (Some(item), Some(tid), Some(writer_seed_b64)) = (
            initial_mq_item.as_ref(),
            initial_turn_id.as_deref(),
            roost_writer_seed_b64.as_deref(),
        )
    {
        match Box::pin(write_and_sync_roost_initial_turn(
            runtime,
            &ws,
            &ns,
            &sid,
            &doc,
            &session_coord,
            session_coord.is_remote_configured(),
            &machine_id,
            tid,
            &user_id,
            now_ms,
            &iso,
            &composed_text,
            &item["acpSessionConfig"],
            trimmed_str(item.get("e2eeIntent")),
            &meta_kv,
            writer_seed_b64,
        ))
        .await
        {
            Ok(InitialTurnWriteOutcome::Confirmed { normalized_cfg }) => {
                meta_map.push(("messageQueueUpdatedAt", json!(now_ms)));
                meta_map.push(("latestUserMsgId", json!(tid)));
                initial_turn_dispatch = Some((tid.to_string(), normalized_cfg));
            }
            Ok(InitialTurnWriteOutcome::Unconfirmed)
            | Err(PortError {
                kind: PortErrorKind::Forbidden,
                ..
            }) => {
                session_coord.ensure_tracked_and_mark_uncertain_input(&sid, tid.to_string());
                session_coord.flush_session_now(&sid);
                return encode_unknown_created(created);
            }
            Err(err) => return Err(err),
        }
    } else if !is_roost_backend
        && let (Some(item), Some(tid)) = (initial_mq_item.as_ref(), initial_turn_id.as_deref())
    {
        let doc_upload = Box::pin(confirm_room_upload_bounded(
            runtime,
            &ns,
            &ws,
            &sid,
            &[RoomKey::doc(session_doc_id(&sid))],
            session_coord.is_remote_configured(),
            ROOST_UPLOAD_ACK_TIMEOUT_MS,
        ))
        .await;
        if doc_upload != RoostUploadOutcome::Confirmed {
            session_coord.ensure_tracked_and_mark_uncertain_input(&sid, tid.to_string());
            session_coord.flush_session_now(&sid);
            return encode_unknown_created(created);
        }
        meta_map.push(("messageQueueUpdatedAt", json!(now_ms)));
        meta_map.push(("latestUserMsgId", json!(tid)));
        initial_turn_dispatch = Some((tid.to_string(), item["acpSessionConfig"].clone()));
    } else {
        // Confirm `[doc]` BEFORE publishing `:meta` even when `initial_turn_id` is `None` (`INV-6`).
        let doc_upload = Box::pin(confirm_room_upload_bounded(
            runtime,
            &ns,
            &ws,
            &sid,
            &[RoomKey::doc(session_doc_id(&sid))],
            session_coord.is_remote_configured(),
            ROOST_UPLOAD_ACK_TIMEOUT_MS,
        ))
        .await;
        if doc_upload != RoostUploadOutcome::Confirmed {
            return encode_unknown_created(created);
        }
    }

    // 2. Atomically publish Meta Flock entry (`["e", "session-{sid}"] = true`, `["m", "session-{sid}", ...]`).
    if matches!(
        super::loro_mq_write::publish_create_session_meta_cas(
            runtime, &ws, &ns, &doc_id, &meta_map
        )
        .await?,
        super::loro_mq_write::CreateSessionMetaPublish::Forbidden
    ) {
        if let Some(tid) = initial_turn_id {
            session_coord.ensure_tracked_and_mark_uncertain_input(&sid, tid);
            session_coord.flush_session_now(&sid);
        }
        return encode_unknown_created(created);
    }

    let (final_upload, initial_rpc_accepted) = if let Some((tid, input_cfg)) = initial_turn_dispatch
    {
        dispatch_roost_initial_turn_rpc(
            runtime,
            &ws,
            &ns,
            &sid,
            &session_coord,
            &machine_id,
            &tid,
            &user_id,
            &iso,
            &input_cfg,
        )
        .await
    } else {
        (
            confirm_room_upload_bounded(
                runtime,
                &ns,
                &ws,
                &sid,
                &[RoomKey::meta()],
                session_coord.is_remote_configured(),
                ROOST_UPLOAD_ACK_TIMEOUT_MS,
            )
            .await,
            false,
        )
    };

    // 3. Flush catalog projection & immediately open/subscribe to the new session.
    super::flush_catalog_after_mutation_best_effort(&catalog_coord, "createSession").await;
    drop(
        session_coord
            .open_session(
                OpenSessionParams {
                    session_id: sid.0.clone(),
                    history_start: None,
                    history_anchor_id: None,
                },
                true,
            )
            .await,
    );

    let result = if final_upload == RoostUploadOutcome::Confirmed {
        if initial_rpc_accepted && let Some(tid) = initial_turn_id {
            session_coord.mark_rpc_delivered(&sid, tid);
            session_coord.flush_session_now(&sid);
        }
        CreateSessionResult::Created { session: created }
    } else {
        if let Some(tid) = initial_turn_id {
            session_coord.mark_uncertain_input(&sid, tid);
            session_coord.flush_session_now(&sid);
        }
        CreateSessionResult::Unknown {
            session: Some(created),
        }
    };
    encode_result("createSession", result)
}

pub(super) async fn handle_create_tab(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let parsed: CreateTabParams = decode_params("createTab", params)?;
    let Some(ref ws_for_gate) = effective_workspace else {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "invalid_params: workspaceId is required",
        ));
    };
    pregate_workspace_write(runtime, ws_for_gate).await?;
    let (ws, ns, catalog_coord) = resolve_s1_ctx(runtime, effective_workspace.clone()).await?;
    drop(
        catalog_coord
            .ensure_snapshot(!runtime.read_only_offline())
            .await?,
    );
    let mut meta_already_pulled_strict = false;
    if parsed.prefer_roost == Some(true)
        && super::roost_access::require_attached_remote_if_cloud_online(runtime, &ws)?
    {
        let security_mode = runtime.e2ee_engine().workspace_security_mode(&ws);
        let encrypted = matches!(security_mode, WorkspaceSecurityMode::Encrypted { .. });
        let parent_trimmed = parsed.parent_session_id.trim();
        let meta_sid = SessionId(format!("meta-cap-tab-{parent_trimmed}"));
        super::roost_ops::pull_room_strict_bounded(
            runtime,
            &ns,
            &ws,
            &meta_sid,
            RoomKey::meta(),
            encrypted,
            super::roost_ops::ROOST_RECOVERY_PULL_TIMEOUT_MS,
            "meta_capability_sync_timeout",
        )
        .await?;
        meta_already_pulled_strict = true;
    }
    let scan = scan_flock_room_all(runtime.repo_client(), &ws, RoomKey::meta()).await?;
    let meta_rows = map_to_flock_rows(&scan.rows);

    let Some((owner_sid, parent_fields)) =
        resolve_tab_owner_meta(&meta_rows, parsed.parent_session_id.trim())
    else {
        return encode_result(
            "createTab",
            CreateSessionResult::Rejected {
                reason: Some(CreateSessionRejectReason::ProjectUnavailable),
            },
        );
    };

    let Some(machine_id) = trimmed_str(parent_fields.get("machineId")) else {
        return encode_result(
            "createTab",
            CreateSessionResult::Rejected {
                reason: Some(CreateSessionRejectReason::MachineUnavailable),
            },
        );
    };
    let Some(agent_config_id) = trimmed_str(parent_fields.get("agentConfigId")) else {
        return encode_result(
            "createTab",
            CreateSessionResult::Rejected {
                reason: Some(CreateSessionRejectReason::AgentUnavailable),
            },
        );
    };

    let delegated = CreateSessionParams {
        workspace_id: parsed.workspace_id,
        project_id: trimmed_str(parent_fields.get("projectId")),
        session_id: parsed.session_id,
        machine_id,
        agent_config_id,
        // Always attribute tabs and their initial prompts to the authenticated calling user,
        // never spoofing a different member who created the parent session (P1-6).
        user_id: None,
        prefer_roost: parsed.prefer_roost.or_else(|| {
            Some(trimmed_str(parent_fields.get("historyBackend")).as_deref() == Some("roost"))
        }),
        title: Some(parsed.title),
        branch: trimmed_str(parent_fields.get("baseBranch")),
        use_worktree: parent_fields.get("isWorktree").and_then(Value::as_bool),
        agent_role_id: trimmed_str(parent_fields.get("agentRoleId")),
        agent_role_revision: parent_fields
            .get("agentRoleRevision")
            .and_then(Value::as_u64),
        project_group_id: None,
        parent_session_id: Some(owner_sid),
        parent_conversation_id: trimmed_str(parent_fields.get("parentConversationId")),
        work_context: parent_fields.get("workContext").cloned(),
        billing_entitlement: parsed.billing_entitlement,
        prompt: parsed.prompt,
        text: parsed.text,
        turn_id: parsed.turn_id,
        id: parsed.id,
        attachment_blocks: parsed.attachment_blocks,
        attachments: parsed.attachments,
        images: None,
        files: None,
        quotes: parsed.quotes,
        model_id: None,
        mode_id: None,
        reasoning_effort: None,
        reasoning_effort_config_id: None,
        fast_mode: None,
        speed_tier: None,
        plan_mode: None,
        config_option_values: None,
        mcp_server_ids: None,
    };

    handle_create_session_inner(
        runtime,
        effective_workspace,
        delegated,
        meta_already_pulled_strict,
    )
    .await
}

pub(super) async fn handle_control_turn(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let parsed: ControlTurnParams = decode_params("controlTurn", params)?;
    let sid = validate_non_empty_session_id(&parsed.session_id)?;
    let Some(ref ws_for_gate) = effective_workspace else {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "invalid_params: workspaceId is required",
        ));
    };
    pregate_workspace_write(runtime, ws_for_gate).await?;

    let (ws, ns, catalog_coord, session_coord) =
        resolve_s1_s2_ctx(runtime, effective_workspace).await?;

    let (_meta_tx, meta_fields) = load_session_meta_for_write(runtime, &ws, &sid).await?;
    let is_roost = is_roost_session(&meta_fields);
    if is_roost {
        assert_roost_write_allowed(runtime, &ws, &meta_fields, None).await?;
    } else if is_encrypted_workspace(runtime, &ws) {
        check_encrypted_e2ee_write_gate(runtime, &ws).await?;
    }
    require_writable(runtime, &ws)?;
    if meta_fields.get("isArchived").and_then(Value::as_bool) == Some(true) {
        return Err(PortError::new(PortErrorKind::Conflict, "session_archived"));
    }

    let doc = session_doc(&ns, &sid);
    let (_tx_id, root_val) = match read_session_doc_root_strict(runtime, &ns, &ws, &sid).await {
        Ok(pair) => pair,
        Err(err)
            if parsed.action != ControlTurnAction::Steer
                && err.kind == PortErrorKind::Unavailable =>
        {
            read_session_doc_root(&doc, ReadMode::LocalOnly).await?
        }
        Err(err) => return Err(err),
    };
    let (tracked_synced, _tracked_doc, tracked_roost) = session_coord
        .session_remote_synced_snapshot(&sid)
        .unwrap_or((false, None, Vec::new()));

    if is_roost && is_encrypted_workspace(runtime, &ws) {
        session_coord.ensure_local_owner_hex().await;
    }
    let mut roost_opts = session_coord.roost_projection_options_for(&sid);
    let effective_roost = match hydrate_roost_turns_if_cold(
        runtime,
        &ns,
        &ws,
        &sid,
        is_roost,
        tracked_synced,
        tracked_roost.clone(),
        &mut roost_opts,
    )
    .await
    {
        Ok(turns) => turns,
        // `controlTurn(stop|cancel)` explicitly permits falling back to local cached turns on
        // transient pull unavailability while still failing closed on `ReceiveHalted`/E2EE.
        Err(RoostReadError::Port(err))
            if parsed.action != ControlTurnAction::Steer
                && err.kind == PortErrorKind::Unavailable =>
        {
            tracked_roost
        }
        Err(err) => return Err(map_roost_read_error(runtime, &ws, err).await),
    };
    let active_turn_id = if parsed.action == ControlTurnAction::Steer
        && parsed.interrupt == Some(true)
    {
        find_active_assistant_turn_id(Some(&root_val), &effective_roost, &roost_opts)
    } else {
        Some(parsed.turn_id.trim())
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
            .or_else(|| {
                if parsed.action == ControlTurnAction::Steer {
                    find_active_assistant_turn_id(Some(&root_val), &effective_roost, &roost_opts)
                } else {
                    resolve_active_turn_id_for_cancel(
                        &root_val,
                        &effective_roost,
                        &meta_fields,
                        &roost_opts,
                    )
                }
            })
    };

    if parsed.action == ControlTurnAction::Steer {
        let out = Box::pin(steer_queued_input(
            runtime,
            &ws,
            &ns,
            &sid,
            &doc,
            &root_val,
            &meta_fields,
            &catalog_coord,
            &session_coord,
            &parsed,
            active_turn_id.as_deref(),
        ))
        .await?;
        drop(session_coord.refresh_session(&sid, false, true).await);
        return encode_result("controlTurn", out);
    }

    let request_id = parsed
        .request_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .map_or_else(random_uuid_v4, Ok)?;
    let pause_inbox = parsed.pause_inbox.unwrap_or(match parsed.action {
        ControlTurnAction::Stop | ControlTurnAction::Cancel => true,
        ControlTurnAction::Steer => false,
    });
    // Per `runtime/src/loro_cancel.rs`, daemon ignores `cancelRequest` if `turnId` is empty.
    let cancel_turn_id = active_turn_id
        .clone()
        .unwrap_or_else(|| "cancel-active".to_string());
    let cancel_req_val = json!({
        "id": request_id,
        "pauseInbox": pause_inbox,
        "turnId": cancel_turn_id,
    });

    if let Some(block_reason) = check_mid_call_local_write_block_reason(runtime, &ws).await {
        return Err(PortError::new(PortErrorKind::Forbidden, block_reason));
    }

    let mut updated_doc = None;
    let mut cancel_doc_written = false;
    for _attempt in 0..S3_S4_CAS_RETRIES {
        let (room_tx_id, _cur) = read_session_doc_root(&doc, ReadMode::LocalOnly).await?;
        if let Some(block_reason) = check_mid_call_local_write_block_reason(runtime, &ws).await {
            return Err(PortError::new(PortErrorKind::Forbidden, block_reason));
        }
        let ops = vec![json!({
            "op": "set",
            "path": ["cancelRequest"],
            "value": cancel_req_val.clone(),
        })];
        if (apply_doc_patch_cas(&doc, ops, room_tx_id).await?).is_ok() {
            cancel_doc_written = true;
            if let Ok((_, fresh)) = read_session_doc_root(&doc, ReadMode::LocalOnly).await {
                updated_doc = Some(fresh);
            }
            break;
        }
    }
    if !cancel_doc_written {
        return Err(PortError::new(
            PortErrorKind::Conflict,
            "controlTurn cancelRequest conflicted after CAS retries",
        ));
    }

    if let Some(block_reason) = check_mid_call_local_write_block_reason(runtime, &ws).await {
        return Err(PortError::new(PortErrorKind::Forbidden, block_reason));
    }

    let cancel_marker = format!("cancel-request:{request_id}");
    let doc_id = session_doc_id(&sid);
    let mut cancel_meta_written = false;
    for _attempt in 0..S3_S4_CAS_RETRIES {
        let (room_tx_id, _fields) = load_session_meta_fields_cas(runtime, &ws, &sid).await?;
        if let Some(block_reason) = check_mid_call_local_write_block_reason(runtime, &ws).await {
            return Err(PortError::new(PortErrorKind::Forbidden, block_reason));
        }
        let ops = vec![set_doc_meta_field(
            &doc_id,
            "lastCanceledTurn",
            wire_value_from_json(&Value::String(cancel_marker.clone()))?,
        )];
        if (batch_session_meta_cas(&ns, room_tx_id, ops).await?).is_ok() {
            cancel_meta_written = true;
            break;
        }
    }
    if !cancel_meta_written {
        return Err(PortError::new(
            PortErrorKind::Conflict,
            "controlTurn lastCanceledTurn conflicted after CAS retries",
        ));
    }

    if let Some(doc_val) = updated_doc {
        session_coord.set_doc_value_and_flush(&sid, doc_val);
    }

    if let Some(machine_id) = trimmed_str(meta_fields.get("machineId")) {
        // The durable `cancelRequest` above is authoritative; the RPC only wakes the daemon.
        let mut wake = json!({
            "sessionId": sid.0,
            "turnId": cancel_turn_id,
            "pauseInbox": pause_inbox,
        });
        if super::catalog::is_uuid(&request_id) {
            wake["cancelId"] = json!(request_id);
        }
        drop(best_effort_feature_rpc(runtime, &ws, &machine_id, "session/cancel", wake).await);
    }

    super::flush_catalog_after_mutation_best_effort(&catalog_coord, "controlTurn.stop").await;
    drop(session_coord.refresh_session(&sid, false, true).await);

    encode_result("controlTurn", ControlTurnResult::Stopped)
}

pub(super) async fn handle_respond_permission(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let parsed: RespondPermissionParams = decode_params("respondPermission", params)?;
    let sid = validate_non_empty_session_id(&parsed.session_id)?;
    let request_id = parsed.request_id.trim().to_string();
    if request_id.is_empty() {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "invalid_params: requestId must not be empty",
        ));
    }
    let cancelled = parsed.cancelled.unwrap_or(false);
    let option_id = parsed.option_id.trim().to_string();
    if !cancelled && option_id.is_empty() && parsed.outcome.is_none() {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "invalid_params: optionId must not be empty",
        ));
    }
    let Some(ref ws_for_gate) = effective_workspace else {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "invalid_params: workspaceId is required",
        ));
    };
    pregate_workspace_write(runtime, ws_for_gate).await?;

    let (ws, ns, catalog_coord, session_coord) =
        resolve_s1_s2_ctx(runtime, effective_workspace).await?;

    let (_meta_tx, meta_fields) = load_session_meta_for_write(runtime, &ws, &sid).await?;
    let is_roost = is_roost_session(&meta_fields);
    let encrypted = is_encrypted_workspace(runtime, &ws);
    if is_roost {
        assert_roost_write_allowed(runtime, &ws, &meta_fields, None).await?;
    } else if encrypted {
        check_encrypted_e2ee_write_gate(runtime, &ws).await?;
    }
    require_writable(runtime, &ws)?;

    let answers_val = parsed.answers.map(Value::Object);
    let has_explicit_outcome = parsed.outcome.as_ref().is_some_and(Value::is_object);
    let explicit_outcome = parsed.outcome.filter(|v| v.is_object());
    let target_machine_id = trimmed_str(meta_fields.get("machineId")).unwrap_or_default();
    let entry_trimmed = parsed.entry_id.trim().to_string();
    let target_entry_id = (!entry_trimmed.is_empty()).then_some(entry_trimmed.as_str());
    let item_trimmed = parsed.item_id.trim().to_string();
    let target_item_id = (!item_trimmed.is_empty()).then_some(item_trimmed.as_str());

    if is_roost {
        let state = respond_roost_permission(RoostRespondPermissionArgs {
            runtime,
            ws: &ws,
            ns: &ns,
            sid: &sid,
            catalog_coord: &catalog_coord,
            session_coord: &session_coord,
            encrypted,
            target_machine_id: &target_machine_id,
            target_entry_id,
            target_item_id,
            request_id: &request_id,
            option_id: &option_id,
            cancelled,
            has_explicit_outcome,
            explicit_outcome: explicit_outcome.as_ref(),
            answers_val: answers_val.as_ref(),
            writer_seed_b64: parsed.writer_seed_b64.as_deref(),
            owner_hex: parsed.owner_hex.as_deref(),
        })
        .await?;
        return encode_result("respondPermission", RespondPermissionResult { state });
    }

    // The answer shape follows the request it answers, so it is built once found.
    let outcome_for = |request: &Value| -> Value {
        if let Some(explicit) = &explicit_outcome {
            explicit.clone()
        } else if cancelled {
            json!({ "outcome": "cancelled" })
        } else {
            build_permission_outcome(&option_id, answers_val.as_ref(), request.get("_meta"))
        }
    };
    let sign_outcome = async |item: &Value, mut outcome: Value| -> PortResult<Value> {
        if !encrypted {
            return Ok(outcome);
        }
        let reply = runtime
            .e2ee_engine()
            .execute_s5_rpc(
                SIGN_PERMISSION_RESPONSE,
                json!({
                    "workspaceId": ws.0,
                    "targetMachineId": target_machine_id,
                    "sessionId": sid.0,
                    "requestId": request_id,
                    "item": item,
                    "outcome": outcome,
                }),
            )
            .await?;
        if let Some(intent) = trimmed_str(reply.get("e2eeIntent")) {
            outcome["e2eeIntent"] = json!(intent);
        }
        Ok(outcome)
    };
    let doc = session_doc(&ns, &sid);
    let mut initial_doc = match read_session_doc_root_strict(runtime, &ns, &ws, &sid).await {
        Ok(pair) => Some(pair),
        Err(err) if err.kind == PortErrorKind::NotFound => {
            return encode_result(
                "respondPermission",
                RespondPermissionResult {
                    state: RespondPermissionResultState::Stale,
                },
            );
        }
        Err(err) => return Err(err),
    };

    let mut stale_not_found = false;
    for _attempt in 0..S3_S4_CAS_RETRIES {
        let (room_tx_id, root_val) = match initial_doc.take() {
            Some(pair) => pair,
            None => read_session_doc_root(&doc, ReadMode::LocalOnly).await?,
        };
        let history = root_val
            .get("history")
            .and_then(Value::as_array)
            .map(Vec::as_slice)
            .unwrap_or(&[]);

        if let Some((h_idx, i_idx, is_standalone, existing_perm)) =
            find_loro_permission_item(history, target_entry_id, target_item_id, &request_id)
        {
            let outcome_val = outcome_for(existing_perm);
            if let Some(existing_outcome) = existing_perm.get("outcome").filter(|v| !v.is_null()) {
                let state = if same_permission_outcome(existing_outcome, &outcome_val) {
                    RespondPermissionResultState::Accepted
                } else {
                    RespondPermissionResultState::Conflict
                };
                return encode_result("respondPermission", RespondPermissionResult { state });
            }
            if !cancelled
                && !has_explicit_outcome
                && let Some(options) = existing_perm.get("options").and_then(Value::as_array)
                && !options.is_empty()
                && !options
                    .iter()
                    .any(|o| o.get("optionId").and_then(Value::as_str) == Some(option_id.as_str()))
            {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "invalid_option",
                ));
            }

            // The daemon stores permissionRequest (or standalone permission_request) as a single
            // LoroValue. Replace it under the read transaction's CAS, preserving request fields.
            let mut answered = existing_perm.clone();
            let prompt_item = if is_standalone {
                let items = history[h_idx]
                    .get("items")
                    .and_then(Value::as_array)
                    .map(Vec::as_slice)
                    .unwrap_or(&[]);
                merge_standalone_permission_prompt_item(items, &history[h_idx]["items"][i_idx])
            } else {
                history[h_idx]["items"][i_idx].clone()
            };
            answered["outcome"] = sign_outcome(&prompt_item, outcome_val).await?;
            if let Some(block_reason) = check_mid_call_local_write_block_reason(runtime, &ws).await
            {
                return Err(PortError::new(PortErrorKind::Forbidden, block_reason));
            }
            let path = if is_standalone {
                json!(["history", h_idx, "items", i_idx])
            } else {
                json!(["history", h_idx, "items", i_idx, "permissionRequest"])
            };
            let ops = vec![json!({
                "op": "set",
                "path": path,
                "value": answered,
            })];
            match apply_doc_patch_cas(&doc, ops, room_tx_id).await? {
                Ok(_) => {
                    if let Ok((_, fresh)) = read_session_doc_root(&doc, ReadMode::LocalOnly).await {
                        session_coord.set_doc_value_and_flush(&sid, fresh);
                    }
                    drop(catalog_coord.flush_after_mutation().await);
                    drop(session_coord.refresh_session(&sid, false, true).await);
                    return encode_result(
                        "respondPermission",
                        RespondPermissionResult {
                            state: RespondPermissionResultState::Accepted,
                        },
                    );
                }
                Err(()) => continue,
            }
        }
        stale_not_found = true;
        break;
    }

    if !stale_not_found {
        return Err(PortError::new(
            PortErrorKind::Conflict,
            "respondPermission conflicted after CAS retries",
        ));
    }

    encode_result(
        "respondPermission",
        RespondPermissionResult {
            state: RespondPermissionResultState::Stale,
        },
    )
}
