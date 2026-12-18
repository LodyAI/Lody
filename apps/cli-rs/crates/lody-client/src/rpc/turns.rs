//! Wave S3 handlers: `checkTurnQuota`, `sendTurn`, `manageMessageQueue`,
//! `retryPendingInput`, and `forgetPendingInput`.

use std::collections::BTreeMap;

use lody_mobile_projection::roost_history::{
    RawRoostTurn, RoostProjectionOptions, reconstruct_roost_entries_with_options,
};
use lody_mobile_projection::{
    CheckTurnQuotaParams, CheckTurnQuotaResult, ClearableString, ControlTurnAction,
    ControlTurnParams, ControlTurnResult, CreateSessionParams, CreateSessionRejectReason,
    CreateSessionResult, CreateTabParams, CreatedSession, FlockRow, ForgetPendingInputParams,
    ManageMessageQueueParams, ManageMessageQueueResult, ManageMessageQueueResultState,
    MessageReference, OpenSessionParams, QuotaReason, RespondPermissionParams,
    RespondPermissionResult, RespondPermissionResultState, RetryPendingInputResult,
    RetryPendingInputState, SendTurnParams, SendTurnResult, append_message_quotes,
    apply_run_config_options, build_queue_task_preview, check_session_quota_reason,
    check_turn_quota_reason, count_active_workspace_sessions, count_billable_turns,
    doc_fields_from_meta, mq_item_matches_id, mq_item_turn_id, normalize_and_validate_attachments,
    resolve_tab_owner_meta, session_present, validate_config_option_values, validate_uuid_like,
};
use lody_ports::{
    PortError, PortErrorKind, PortResult, SessionId, WorkspaceId, WorkspaceSecurityMode,
};
use loro_repo_client::RoostWriteBatchOpts;
use loro_repo_client::loro_repo_types::repo_meta::{set_doc_meta_field, upsert_doc};
use loro_repo_client::loro_repo_types::{RoomKey, RoostBatchWrite, WritePrecondition};
use serde_json::{Map, Value, json};

use super::roost_access::{
    assert_roost_write_allowed, check_encrypted_e2ee_write_gate, is_roost_session,
    resolve_new_session_history_backend_from_sources,
};
use super::roost_write::{
    RoostSendTurnContext, dispatch_roost_initial_turn_rpc, hydrate_roost_turns_if_cold,
    normalize_roost_input_config, promote_roost_queued_item_to_stream, send_roost_direct_turn,
    send_roost_guide_turn, should_queue_roost_send_turn, write_and_sync_roost_initial_turn,
};
use super::steer::{
    SteerUserRowInput, append_steer_turn_doc_cas, build_steer_user_row, steer_queued_input,
    upsert_steer_turn_status_meta_cas,
};
use super::{
    S3_S4_CAS_RETRIES, apply_doc_patch_cas, batch_session_meta_cas, best_effort_feature_rpc,
    decode_params, derive_owner_hex_from_seed, encode_result, load_session_meta_fields_cas,
    now_epoch_ms, now_iso, read_machine_rows, read_mode, read_session_doc_root, require_user_id,
    require_writable, resolve_s1_ctx, resolve_s2_ctx, trimmed_str, upsert_meta_fields_cas,
    validate_non_empty_session_id,
};
use crate::catalog_sync::{map_to_flock_rows, scan_flock_room_all};
use crate::commands::is_precondition_failed;
use crate::e2ee_runtime::{ROOST_WRITER_SEED, SIGN_MEMBER_TURN, SIGN_PERMISSION_RESPONSE};
use crate::error::map_client_err;
use crate::rooms::{session_doc, session_doc_id, session_roost_id, wire_value_from_json};
use crate::runtime::LodyClientRuntime;
use crate::util::random_uuid_v4;

pub(super) async fn handle_check_turn_quota(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let parsed: CheckTurnQuotaParams = decode_params("checkTurnQuota", params)?;
    let sid = validate_non_empty_session_id(&parsed.session_id)?;
    let (_ws, ns, session_coord) = resolve_s2_ctx(runtime, effective_workspace).await?;

    let count = match session_coord.billable_turn_count(&sid) {
        Some(n) => Some(n),
        None => {
            let doc = session_doc(&ns, &sid);
            match read_session_doc_root(&doc, read_mode(runtime)).await {
                Ok((_, root)) => {
                    let history = root
                        .get("history")
                        .and_then(Value::as_array)
                        .map(Vec::as_slice)
                        .unwrap_or(&[]);
                    let mq = root
                        .get("mq")
                        .and_then(Value::as_array)
                        .map(Vec::as_slice)
                        .unwrap_or(&[]);
                    Some(count_billable_turns(history, mq))
                }
                Err(_) => None,
            }
        }
    };

    let result = match check_turn_quota_reason(parsed.billing_entitlement.as_ref(), count) {
        Some(reason) => CheckTurnQuotaResult::NotSent { reason },
        None => CheckTurnQuotaResult::Allowed,
    };
    encode_result("checkTurnQuota", result)
}

async fn load_session_meta_for_write(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    sid: &SessionId,
) -> PortResult<(
    loro_repo_client::loro_repo_types::TxId,
    BTreeMap<String, Value>,
)> {
    match load_session_meta_fields_cas(runtime, ws, sid).await {
        Ok(loaded) => Ok(loaded),
        Err(err) => {
            if is_encrypted_workspace(runtime, ws) {
                check_encrypted_e2ee_write_gate(runtime, ws).await?;
            }
            if runtime.role_policy() == crate::port::WorkspaceRolePolicy::ReadOnlyRole {
                require_writable(runtime)?;
            }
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

    let (ws, ns, catalog_coord) = resolve_s1_ctx(runtime, effective_workspace.clone()).await?;
    let (_ws2, _ns2, session_coord) = resolve_s2_ctx(runtime, effective_workspace).await?;

    let doc = session_doc(&ns, &sid);
    let mode = read_mode(runtime);
    let (_meta_tx, meta_fields) = load_session_meta_for_write(runtime, &ws, &sid).await?;

    let is_roost = is_roost_session(&meta_fields);
    if is_roost {
        if let Err(err) = assert_roost_write_allowed(runtime, &ws, &meta_fields, None).await {
            return encode_result(
                "sendTurn",
                SendTurnResult::NotSent {
                    reason: err.message,
                    id: parsed.id,
                },
            );
        }
        if runtime.read_only_offline() {
            return encode_result(
                "sendTurn",
                SendTurnResult::NotSent {
                    reason: "workspace_read_only".to_string(),
                    id: parsed.id,
                },
            );
        }
    } else {
        if is_encrypted_workspace(runtime, &ws) {
            check_encrypted_e2ee_write_gate(runtime, &ws).await?;
        }
        require_writable(runtime)?;
    }

    if meta_fields.get("isArchived").and_then(Value::as_bool) == Some(true) {
        return Err(PortError::new(PortErrorKind::Conflict, "session_archived"));
    }

    let user_id = require_user_id(runtime, parsed.user_id.as_deref()).await?;

    let billable = match session_coord.billable_turn_count(&sid) {
        Some(n) => Some(n),
        None => read_session_doc_root(&doc, mode)
            .await
            .ok()
            .map(|(_, root)| {
                let history = root
                    .get("history")
                    .and_then(Value::as_array)
                    .map(Vec::as_slice)
                    .unwrap_or(&[]);
                let mq = root
                    .get("mq")
                    .and_then(Value::as_array)
                    .map(Vec::as_slice)
                    .unwrap_or(&[]);
                count_billable_turns(history, mq)
            }),
    };
    if let Some(reason) = check_turn_quota_reason(parsed.billing_entitlement.as_ref(), billable) {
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
    let expanded = super::collab::expand_turn_references(
        runtime,
        &ws,
        &ns,
        parsed.text.trim(),
        session_machine.as_deref(),
        session_project.as_deref(),
    )
    .await?;
    let (composed_text, spans) = append_message_quotes(expanded.trim(), Vec::new(), quotes);
    if composed_text.is_empty() && attachments.is_empty() {
        return Err(PortError::new(PortErrorKind::InvalidInput, "empty_message"));
    }

    let turn_id = parsed
        .id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .map_or_else(random_uuid_v4, Ok)?;
    let now_ms = now_epoch_ms(runtime);
    let iso = now_iso(now_ms);

    let mut parsed = parsed;
    let session_root = match session_coord
        .session_doc_and_roost_snapshot(&sid)
        .and_then(|(_, root, _)| root)
    {
        Some(root) => root,
        None => read_session_doc_root(&doc, mode)
            .await
            .map_or(Value::Null, |(_, root)| root),
    };
    parsed.mcp_server_ids = super::collab::session_mcp_selection(
        runtime,
        &ws,
        &meta_fields,
        &session_root,
        parsed.mcp_server_ids.take(),
    )
    .await?;
    let raw_input_config =
        build_turn_input_config(&meta_fields, &parsed, &composed_text, &spans, &attachments);
    let input_config = if is_roost {
        normalize_roost_input_config(&raw_input_config, &composed_text, &meta_fields)
    } else {
        raw_input_config
    };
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
        Err(err) if is_roost => {
            return encode_result(
                "sendTurn",
                SendTurnResult::NotSent {
                    reason: err.message,
                    id: Some(turn_id),
                },
            );
        }
        Err(err) => return Err(err),
    };
    if is_roost && is_encrypted_workspace(runtime, &ws) && e2ee_intent.is_none() {
        return encode_result(
            "sendTurn",
            SendTurnResult::NotSent {
                reason: "e2ee_workspace_locked".to_string(),
                id: Some(turn_id),
            },
        );
    }

    let (tracked_synced, tracked_doc, tracked_roost) = session_coord
        .session_doc_and_roost_snapshot(&sid)
        .unwrap_or((false, None, Vec::new()));

    let roost_opts = session_coord.roost_projection_options();
    let effective_roost = hydrate_roost_turns_if_cold(
        &ns,
        &ws,
        &sid,
        is_roost,
        tracked_synced,
        tracked_roost,
        roost_opts.encrypted,
        mode,
    )
    .await;

    let active_target = if parsed.guide == Some(true) {
        find_active_assistant_turn_id(tracked_doc.as_ref(), &effective_roost, &roost_opts)
    } else {
        None
    };

    if let Some(target_assistant_id) = active_target {
        if is_roost {
            let result = send_roost_guide_turn(
                RoostSendTurnContext {
                    runtime,
                    ws: &ws,
                    ns: &ns,
                    sid: &sid,
                    doc: &doc,
                    mode,
                    catalog_coord: &catalog_coord,
                    session_coord: &session_coord,
                    meta_fields: &meta_fields,
                    target_machine_id: &target_machine_id,
                    turn_id,
                    user_id: &user_id,
                    now_ms,
                    iso: &iso,
                    composed_text: &composed_text,
                    input_config: &input_config,
                    e2ee_intent: e2ee_intent.as_deref(),
                    background_task_id: parsed.background_task_id.as_deref(),
                },
                &target_assistant_id,
            )
            .await?;
            return encode_result("sendTurn", result);
        }

        let user_row = build_steer_user_row(SteerUserRowInput {
            turn_id: &turn_id,
            user_id: &user_id,
            timestamp: &iso,
            input_config: &input_config,
            fallback_prompt: &composed_text,
            author: None,
            user_name: None,
            e2ee_intent: e2ee_intent.as_deref(),
            derived_from: None,
            meta_fields: &meta_fields,
        });
        let pre_write = append_steer_turn_doc_cas(
            &doc,
            mode,
            &turn_id,
            &target_assistant_id,
            &user_id,
            &user_row,
        )
        .await?;

        upsert_steer_turn_status_meta_cas(runtime, &ws, &ns, &sid, &turn_id, "pending", now_ms)
            .await?;

        session_coord.set_steer_receipt(
            &sid,
            turn_id.clone(),
            target_assistant_id.clone(),
            "pending",
        );
        session_coord.set_doc_value_and_flush(&sid, pre_write.doc_val);

        let machine_id = parsed
            .machine_id
            .trim()
            .is_empty()
            .then(|| trimmed_str(meta_fields.get("machineId")))
            .flatten()
            .unwrap_or_else(|| parsed.machine_id.trim().to_string());
        if !machine_id.is_empty()
            && let Ok(reply) = best_effort_feature_rpc(
                runtime,
                &ws,
                &machine_id,
                "session/steer",
                json!({
                    "sessionId": sid.0,
                    "turnId": turn_id,
                    "userTurnId": turn_id,
                    "targetTurnId": target_assistant_id,
                    "userId": user_id,
                    "inputConfig": input_config,
                }),
            )
            .await
            && reply.get("accepted").and_then(Value::as_bool) == Some(true)
        {
            session_coord.mark_rpc_delivered(&sid, turn_id.clone());
        }

        drop(catalog_coord.flush_after_mutation().await);
        drop(session_coord.refresh_session(&sid, false, true).await);

        return encode_result(
            "sendTurn",
            SendTurnResult::Uploaded {
                id: turn_id,
                reason: None,
                awaiting_guide: Some(true),
            },
        );
    }

    if is_roost
        && !should_queue_roost_send_turn(
            &doc,
            mode,
            &meta_fields,
            &turn_id,
            parsed.queue == Some(true),
            &effective_roost,
            &roost_opts,
        )
        .await?
    {
        let result = send_roost_direct_turn(RoostSendTurnContext {
            runtime,
            ws: &ws,
            ns: &ns,
            sid: &sid,
            doc: &doc,
            mode,
            catalog_coord: &catalog_coord,
            session_coord: &session_coord,
            meta_fields: &meta_fields,
            target_machine_id: &target_machine_id,
            turn_id,
            user_id: &user_id,
            now_ms,
            iso: &iso,
            composed_text: &composed_text,
            input_config: &input_config,
            e2ee_intent: e2ee_intent.as_deref(),
            background_task_id: parsed.background_task_id.as_deref(),
        })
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

    let (updated_doc, queue_had_items_ahead, doc_had_pending) =
        append_mq_turn_doc_cas(&doc, mode, &turn_id, &mq_item).await?;

    if is_roost {
        publish_send_meta_cas(runtime, &ws, &ns, &sid, &turn_id, now_ms, false).await?;
        session_coord.set_doc_value_and_flush(&sid, updated_doc);
        catalog_coord.flush_after_mutation().await?;
        drop(session_coord.refresh_session(&sid, false, true).await);
        return encode_result("sendTurn", SendTurnResult::Queued { id: turn_id });
    }

    let paused_queue = updated_doc
        .get("meta")
        .and_then(|m| m.get("queuePaused"))
        .and_then(Value::as_bool)
        == Some(true);
    // Roost sessions keep their turns outside the Loro document, so its history alone
    // cannot tell that the agent is still working.
    let roost_busy = reconstruct_roost_entries_with_options(&effective_roost, &roost_opts)
        .iter()
        .any(history_entry_in_flight);
    let is_queued = parsed.queue == Some(true)
        || queue_had_items_ahead
        || doc_had_pending
        || paused_queue
        || roost_busy;

    publish_send_meta_cas(runtime, &ws, &ns, &sid, &turn_id, now_ms, !is_queued).await?;

    session_coord.set_doc_value_and_flush(&sid, updated_doc);

    let mut rpc_accepted = None;
    let machine_id = target_machine_id;
    if !is_queued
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

    catalog_coord.flush_after_mutation().await?;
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
    let (ws, ns, catalog_coord) = resolve_s1_ctx(runtime, effective_workspace.clone()).await?;
    let (_ws2, _ns2, session_coord) = resolve_s2_ctx(runtime, effective_workspace).await?;

    let doc = session_doc(&ns, &sid);
    let mode = read_mode(runtime);
    let now_ms = now_epoch_ms(runtime);
    let (_meta_tx, meta_fields) = load_session_meta_for_write(runtime, &ws, &sid).await?;
    let is_roost = is_roost_session(&meta_fields);
    if is_roost {
        if let Err(err) = assert_roost_write_allowed(runtime, &ws, &meta_fields, None).await {
            return encode_result(
                "manageMessageQueue",
                ManageMessageQueueResult {
                    state: ManageMessageQueueResultState::Rejected,
                    reason: Some(err.message),
                },
            );
        }
        if runtime.read_only_offline() {
            return encode_result(
                "manageMessageQueue",
                ManageMessageQueueResult {
                    state: ManageMessageQueueResultState::Rejected,
                    reason: Some("workspace_read_only".to_string()),
                },
            );
        }
        if let ManageMessageQueueParams::Send { item_id, .. } = &parsed {
            let result = promote_roost_queued_item_to_stream(
                runtime,
                &ws,
                &ns,
                &sid,
                &doc,
                mode,
                &meta_fields,
                &catalog_coord,
                &session_coord,
                item_id,
                now_ms,
            )
            .await?;
            return encode_result("manageMessageQueue", result);
        }
    } else {
        if is_encrypted_workspace(runtime, &ws) {
            check_encrypted_e2ee_write_gate(runtime, &ws).await?;
        }
        require_writable(runtime)?;
    }

    let mut applied_state = ManageMessageQueueResultState::Gone;
    let mut reject_reason: Option<String> = None;
    let mut updated_doc_val: Option<Value> = None;
    let mut promote_turn_id: Option<String> = None;
    let mut mutated = false;

    for _attempt in 0..S3_S4_CAS_RETRIES {
        let (room_tx_id, mut root_val) = read_session_doc_root(&doc, mode).await?;
        let mq = root_val
            .get("mq")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();

        let (mut ops, result_state, reason, next_promote) =
            plan_mq_mutation(&parsed, &save_extras, &mq, now_ms, &root_val)?;
        sign_saved_queue_input(runtime, &ws, &sid, &mq, &mut ops).await?;

        if ops.is_empty() {
            applied_state = result_state;
            reject_reason = reason;
            updated_doc_val = Some(root_val);
            promote_turn_id = next_promote;
            break;
        }

        match apply_doc_patch_cas(&doc, ops, room_tx_id).await? {
            Ok(_) => {
                mutated = true;
                if let Ok((_, fresh_root)) = read_session_doc_root(&doc, mode).await {
                    root_val = fresh_root;
                }
                applied_state = result_state;
                reject_reason = reason;
                updated_doc_val = Some(root_val);
                promote_turn_id = next_promote;
                break;
            }
            Err(()) => continue,
        }
    }

    if let Some(turn_id) = promote_turn_id {
        publish_send_meta_cas(runtime, &ws, &ns, &sid, &turn_id, now_ms, true).await?;
    } else if mutated {
        upsert_meta_fields_cas(
            runtime,
            &ws,
            &ns,
            &sid,
            vec![("messageQueueUpdatedAt", json!(now_ms))],
        )
        .await?;
    }

    if let Some(doc_val) = updated_doc_val {
        session_coord.set_doc_value_and_flush(&sid, doc_val);
    }
    catalog_coord.flush_after_mutation().await?;
    drop(session_coord.refresh_session(&sid, false, true).await);

    encode_result(
        "manageMessageQueue",
        ManageMessageQueueResult {
            state: applied_state,
            reason: reject_reason,
        },
    )
}

pub(super) async fn handle_retry_pending_input(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let parsed: ForgetPendingInputParams = decode_params("retryPendingInput", params)?;
    require_writable(runtime)?;
    let sid = validate_non_empty_session_id(&parsed.session_id)?;
    let input_id = parsed.input_id.trim().to_string();
    if input_id.is_empty() {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "invalid_params: inputId must not be empty",
        ));
    }
    let (ws, ns, _catalog_coord) = resolve_s1_ctx(runtime, effective_workspace.clone()).await?;
    let (_ws2, _ns2, session_coord) = resolve_s2_ctx(runtime, effective_workspace).await?;

    let (_meta_tx, meta_fields) = load_session_meta_fields_cas(runtime, &ws, &sid).await?;
    if meta_fields.get("isArchived").and_then(Value::as_bool) == Some(true) {
        return Err(PortError::new(PortErrorKind::Conflict, "session_not_ready"));
    }

    let doc = session_doc(&ns, &sid);
    let (_tx_id, root_val) = read_session_doc_root(&doc, read_mode(runtime)).await?;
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
        publish_send_meta_cas(runtime, &ws, &ns, &sid, &input_id, now_ms, false).await?;
        session_coord.clear_uncertain_input(&sid, &input_id);
        return encode_result(
            "retryPendingInput",
            RetryPendingInputResult {
                state: RetryPendingInputState::Queued,
            },
        );
    }

    publish_send_meta_cas(runtime, &ws, &ns, &sid, &input_id, now_ms, true).await?;
    let machine_id = trimmed_str(meta_fields.get("machineId")).unwrap_or_default();
    if !machine_id.is_empty()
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
    let (_ws, _ns, session_coord) = resolve_s2_ctx(runtime, effective_workspace).await?;
    session_coord.clear_uncertain_input(&sid, parsed.input_id.trim());
    session_coord.flush_session_now(&sid);
    Ok(json!({}))
}

pub(super) fn build_turn_input_config(
    meta_fields: &BTreeMap<String, Value>,
    parsed: &SendTurnParams,
    composed_text: &str,
    spans: &[MessageReference],
    attachments: &[Value],
) -> Value {
    let mut cfg = Map::new();
    cfg.insert(
        "prompt".to_string(),
        Value::String(composed_text.to_string()),
    );
    cfg.insert("chainDepth".to_string(), json!(0));

    let mut blocks = Vec::new();
    if !composed_text.is_empty() {
        let mut text_blk = Map::new();
        text_blk.insert("type".to_string(), json!("text"));
        text_blk.insert("text".to_string(), json!(composed_text));
        if !spans.is_empty()
            && let Ok(spans_val) = serde_json::to_value(spans)
        {
            text_blk.insert("spans".to_string(), spans_val);
        }
        blocks.push(Value::Object(text_blk));
    }
    blocks.extend(attachments.iter().cloned());
    cfg.insert("inputBlocks".to_string(), Value::Array(blocks));

    if let Some(v) = parsed
        .cli_type
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .or_else(|| trimmed_str(meta_fields.get("cliType")))
    {
        cfg.insert("cliType".to_string(), Value::String(v));
    }
    if let Some(v) = parsed
        .agent_type
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .or_else(|| trimmed_str(meta_fields.get("agentType")))
    {
        cfg.insert("agentType".to_string(), Value::String(v));
    }
    if let Some(v) = parsed
        .switch_agent_config_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        cfg.insert("agentConfigId".to_string(), Value::String(v.to_string()));
    } else if let Some(v) = trimmed_str(meta_fields.get("agentConfigId")) {
        cfg.insert("agentConfigId".to_string(), Value::String(v));
    }
    if let Some(v) = parsed
        .resume
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        cfg.insert("resume".to_string(), Value::String(v.to_string()));
    }
    // `{ value: null }` clears the session Role for this turn; an absent field inherits it.
    if let Some(ref role) = parsed.agent_role_id {
        cfg.insert(
            "agentRoleId".to_string(),
            role.as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map_or(Value::Null, |id| Value::String(id.to_string())),
        );
    }
    if let Some(ref mcp_ids) = parsed.mcp_server_ids {
        cfg.insert("mcpServerIds".to_string(), json!(mcp_ids));
    }

    apply_full_run_config(
        &mut cfg,
        parsed.model_id.as_ref(),
        parsed.mode_id.as_deref(),
        parsed.reasoning_effort.as_ref(),
        parsed.reasoning_effort_config_id.as_deref(),
        parsed.fast_mode,
        parsed.speed_tier.as_deref(),
        parsed.plan_mode,
        parsed.config_option_values.as_ref(),
    );
    Value::Object(cfg)
}

#[allow(clippy::too_many_arguments)]
fn apply_full_run_config(
    cfg: &mut Map<String, Value>,
    model_id: Option<&ClearableString>,
    mode_id: Option<&str>,
    reasoning_effort: Option<&ClearableString>,
    reasoning_effort_config_id: Option<&str>,
    fast_mode: Option<bool>,
    speed_tier: Option<&str>,
    plan_mode: Option<bool>,
    config_option_values: Option<&Map<String, Value>>,
) {
    if let Some(m) = model_id {
        match m.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            Some(id) => {
                cfg.insert("modelId".to_string(), Value::String(id.to_string()));
            }
            None => {
                cfg.remove("modelId");
            }
        }
    }
    if let Some(mode) = mode_id.map(str::trim).filter(|s| !s.is_empty()) {
        cfg.insert("modeId".to_string(), Value::String(mode.to_string()));
    }
    let mut cov = cfg
        .get("configOptionValues")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    if let Some(incoming) = config_option_values {
        for (k, v) in incoming {
            if v.is_null() {
                cov.remove(k);
            } else {
                cov.insert(k.clone(), v.clone());
            }
        }
    }
    apply_run_config_options(
        &mut cov,
        reasoning_effort,
        reasoning_effort_config_id,
        fast_mode,
        speed_tier,
        plan_mode,
    );
    if cov.is_empty() {
        cfg.remove("configOptionValues");
    } else {
        cfg.insert("configOptionValues".to_string(), Value::Object(cov));
    }
}

fn find_active_assistant_turn_id(
    doc: Option<&Value>,
    roost_turns: &[RawRoostTurn],
    roost_opts: &RoostProjectionOptions,
) -> Option<String> {
    if let Some(history) = doc.and_then(|d| d.get("history")).and_then(Value::as_array) {
        for entry in history.iter().rev() {
            if entry.get("role").and_then(Value::as_str) == Some("assistant")
                && entry.get("finished").and_then(Value::as_bool) != Some(true)
                && entry.get("endedAt").is_none_or(Value::is_null)
                && let Some(id) = trimmed_str(entry.get("id"))
            {
                return Some(id);
            }
        }
    }
    if !roost_turns.is_empty() {
        let reconstructed = reconstruct_roost_entries_with_options(roost_turns, roost_opts);
        for payload in reconstructed.iter().rev() {
            let role = payload.get("role").and_then(Value::as_str);
            let finished = payload.get("finished").and_then(Value::as_bool) == Some(true);
            let has_ended = payload.get("endedAt").is_some_and(Value::is_number);
            if role == Some("assistant")
                && !finished
                && !has_ended
                && let Some(id) = trimmed_str(payload.get("id"))
            {
                return Some(id);
            }
        }
    }
    None
}

/// A user turn the agent has not finished with, or an assistant turn still running.
pub(super) fn history_entry_in_flight(entry: &Value) -> bool {
    let role = entry.get("role").and_then(Value::as_str);
    let st = entry.get("status").and_then(Value::as_str);
    (role == Some("user") && matches!(st, Some("pending" | "processing" | "seen")))
        || (role == Some("assistant")
            && entry.get("finished").and_then(Value::as_bool) != Some(true)
            && entry.get("endedAt").is_none_or(Value::is_null))
}

fn is_encrypted_workspace(runtime: &LodyClientRuntime, ws: &WorkspaceId) -> bool {
    matches!(
        runtime.e2ee_engine().workspace_security_mode(ws),
        WorkspaceSecurityMode::Encrypted { .. }
    )
}

/// Signs a member turn's input in an encrypted workspace; `None` in plaintext ones.
/// The receiving machine refuses an unsigned encrypted turn, so failures surface.
pub(super) async fn sign_member_turn(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    target_machine_id: &str,
    sid: &SessionId,
    turn_id: &str,
    input_config: &Value,
) -> PortResult<Option<String>> {
    if !is_encrypted_workspace(runtime, ws) {
        return Ok(None);
    }
    let reply = runtime
        .e2ee_engine()
        .execute_s5_rpc(
            SIGN_MEMBER_TURN,
            json!({
                "workspaceId": ws.0,
                "targetMachineId": target_machine_id,
                "sessionId": sid.0,
                "messageId": turn_id,
                "inputConfig": input_config,
            }),
        )
        .await?;
    Ok(trimmed_str(reply.get("e2eeIntent")))
}

/// Re-signs queued inputs whose configuration a `save` rewrites.
async fn sign_saved_queue_input(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    sid: &SessionId,
    mq: &[Value],
    ops: &mut Vec<Value>,
) -> PortResult<()> {
    if !is_encrypted_workspace(runtime, ws) {
        return Ok(());
    }
    let rewritten: Vec<(usize, Value)> = ops
        .iter()
        .filter_map(|op| {
            let path = op.get("path")?.as_array()?;
            (op.get("op")?.as_str()? == "set"
                && path.len() == 3
                && path[0] == "mq"
                && path[2] == "acpSessionConfig")
                .then(|| {
                    Some((
                        usize::try_from(path[1].as_u64()?).ok()?,
                        op["value"].clone(),
                    ))
                })
                .flatten()
        })
        .collect();
    if rewritten.is_empty() {
        return Ok(());
    }
    let (_tx, meta) = load_session_meta_fields_cas(runtime, ws, sid).await?;
    let machine_id = trimmed_str(meta.get("machineId")).unwrap_or_default();
    for (idx, cfg) in rewritten {
        let Some(turn_id) = mq.get(idx).and_then(mq_item_turn_id) else {
            continue;
        };
        if let Some(intent) = sign_member_turn(runtime, ws, &machine_id, sid, turn_id, &cfg).await?
        {
            ops.push(json!({ "op": "set", "path": ["mq", idx, "e2eeIntent"], "value": intent }));
        }
    }
    Ok(())
}

async fn append_mq_turn_doc_cas(
    doc: &loro_repo_client::DocHandle,
    mode: loro_repo_client::ReadMode,
    turn_id: &str,
    mq_item: &Value,
) -> PortResult<(Value, bool, bool)> {
    for _attempt in 0..S3_S4_CAS_RETRIES {
        let (room_tx_id, root_val) = read_session_doc_root(doc, mode).await?;
        let mq = root_val
            .get("mq")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let history = root_val
            .get("history")
            .and_then(Value::as_array)
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        let had_pending = history.iter().any(history_entry_in_flight);

        if mq
            .iter()
            .enumerate()
            .any(|(idx, entry)| mq_item_matches_id(entry, idx, turn_id))
        {
            return Ok((root_val, mq.len() > 1, had_pending));
        }

        let had_items_ahead = !mq.is_empty();
        let mut ops = Vec::new();
        if root_val.get("meta").and_then(Value::as_object).is_none() {
            ops.push(json!({
                "op": "set",
                "path": ["meta"],
                "value": { "queuePaused": false },
            }));
        }
        if root_val.get("mq").and_then(Value::as_array).is_some() {
            ops.push(json!({
                "op": "arr_splice",
                "path": ["mq"],
                "at": mq.len(),
                "del": 0,
                "items": [mq_item.clone()],
            }));
        } else {
            ops.push(json!({
                "op": "set",
                "path": ["mq"],
                "value": [mq_item.clone()],
            }));
        }
        if (apply_doc_patch_cas(doc, ops, room_tx_id).await?).is_ok() {
            let (_, fresh) = read_session_doc_root(doc, mode).await?;
            return Ok((fresh, had_items_ahead, had_pending));
        }
    }
    Err(PortError::new(
        PortErrorKind::Conflict,
        "mq append conflicted after CAS retries",
    ))
}

pub(super) async fn publish_send_meta_cas(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    ns: &loro_repo_client::Namespace,
    sid: &SessionId,
    turn_id: &str,
    now_ms: u64,
    set_latest_pointer: bool,
) -> PortResult<()> {
    let doc_id = session_doc_id(sid);
    for _attempt in 0..S3_S4_CAS_RETRIES {
        let (room_tx_id, fields) = load_session_meta_fields_cas(runtime, ws, sid).await?;
        let prev_updated = fields
            .get("messageQueueUpdatedAt")
            .and_then(Value::as_u64)
            .unwrap_or(0);
        let next_updated = prev_updated.max(now_ms);

        let mut ops = vec![
            set_doc_meta_field(
                &doc_id,
                "messageQueueUpdatedAt",
                wire_value_from_json(&json!(next_updated))?,
            ),
            set_doc_meta_field(
                &doc_id,
                "lastUserActivityAt",
                wire_value_from_json(&json!(now_ms))?,
            ),
        ];
        if set_latest_pointer {
            ops.push(set_doc_meta_field(
                &doc_id,
                "latestUserMsgId",
                wire_value_from_json(&Value::String(turn_id.to_string()))?,
            ));
        }
        if (batch_session_meta_cas(ns, room_tx_id, ops).await?).is_ok() {
            return Ok(());
        }
    }
    Err(PortError::new(
        PortErrorKind::Conflict,
        "publish_send_meta_cas conflicted after CAS retries",
    ))
}

type MqMutationPlan = (
    Vec<Value>,
    ManageMessageQueueResultState,
    Option<String>,
    Option<String>,
);

/// `manageMessageQueue.save` fields the shared params type does not model yet.
#[derive(Debug, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct SaveExtras {
    /// `original:{n}` ids of the queued item's existing attachments to keep.
    #[serde(default)]
    retained_ids: Option<Vec<String>>,
    #[serde(default)]
    fast_mode: Option<bool>,
    #[serde(default)]
    speed_tier: Option<String>,
    #[serde(default)]
    plan_mode: Option<bool>,
}

/// Keeps the retained subset of a queued item's attachments, rejecting unknown ids.
fn retain_queued_attachments(original: Vec<Value>, retained: &[String]) -> PortResult<Vec<Value>> {
    let invalid = || PortError::new(PortErrorKind::InvalidInput, "invalid_attachment");
    let mut keep = vec![false; original.len()];
    for rid in retained {
        let idx = rid
            .strip_prefix("original:")
            .and_then(|n| n.parse::<usize>().ok())
            .filter(|&n| n < original.len())
            .ok_or_else(invalid)?;
        if std::mem::replace(&mut keep[idx], true) {
            return Err(invalid());
        }
    }
    Ok(original
        .into_iter()
        .zip(keep)
        .filter_map(|(block, k)| k.then_some(block))
        .collect())
}

fn plan_mq_mutation(
    parsed: &ManageMessageQueueParams,
    save_extras: &SaveExtras,
    mq: &[Value],
    now_ms: u64,
    root_val: &Value,
) -> PortResult<MqMutationPlan> {
    let find_idx = |target_id: &str| -> Option<usize> {
        mq.iter()
            .enumerate()
            .find_map(|(i, item)| mq_item_matches_id(item, i, target_id).then_some(i))
    };

    match parsed {
        ManageMessageQueueParams::Remove { item_id, .. } => {
            let Some(idx) = find_idx(item_id) else {
                return Ok((vec![], ManageMessageQueueResultState::Gone, None, None));
            };
            Ok((
                vec![json!({
                    "op": "arr_splice",
                    "path": ["mq"],
                    "at": idx,
                    "del": 1,
                    "items": [],
                })],
                ManageMessageQueueResultState::Ok,
                None,
                None,
            ))
        }
        ManageMessageQueueParams::Reorder { ordered_ids, .. } => {
            if mq.is_empty() || ordered_ids.is_empty() {
                return Ok((vec![], ManageMessageQueueResultState::Ok, None, None));
            }
            let mut cur_indices: Vec<usize> = (0..mq.len()).collect();
            let mut ops = Vec::new();
            let mut target_pos = 0usize;
            for desired_id in ordered_ids {
                let Some(found_pos) = cur_indices
                    .iter()
                    .position(|&orig| mq_item_matches_id(&mq[orig], orig, desired_id))
                else {
                    continue;
                };
                if found_pos != target_pos {
                    ops.push(json!({
                        "op": "move",
                        "from": ["mq", found_pos],
                        "to": ["mq", target_pos],
                    }));
                    let moved = cur_indices.remove(found_pos);
                    cur_indices.insert(target_pos, moved);
                }
                target_pos += 1;
            }
            Ok((ops, ManageMessageQueueResultState::Ok, None, None))
        }
        ManageMessageQueueParams::Lock { item_id, .. } => {
            let Some(idx) = find_idx(item_id) else {
                return Ok((vec![], ManageMessageQueueResultState::Gone, None, None));
            };
            Ok((
                vec![
                    json!({
                        "op": "set",
                        "path": ["mq", idx, "isEditing"],
                        "value": true,
                    }),
                    json!({
                        "op": "set",
                        "path": ["mq", idx, "editingStartedAt"],
                        "value": now_ms,
                    }),
                ],
                ManageMessageQueueResultState::Ok,
                None,
                None,
            ))
        }
        ManageMessageQueueParams::Unlock { item_id, .. } => {
            let Some(idx) = find_idx(item_id) else {
                return Ok((vec![], ManageMessageQueueResultState::Gone, None, None));
            };
            Ok((
                vec![
                    json!({
                        "op": "set",
                        "path": ["mq", idx, "isEditing"],
                        "value": false,
                    }),
                    json!({
                        "op": "unset",
                        "path": ["mq", idx, "editingStartedAt"],
                    }),
                ],
                ManageMessageQueueResultState::Ok,
                None,
                None,
            ))
        }
        ManageMessageQueueParams::Save {
            item_id,
            text,
            quotes,
            attachment_blocks,
            model_id,
            mode_id,
            reasoning_effort,
            reasoning_effort_config_id,
            config_option_values,
            agent_role_id,
            ..
        } => {
            let Some(idx) = find_idx(item_id) else {
                return Ok((vec![], ManageMessageQueueResultState::Gone, None, None));
            };
            let existing = &mq[idx];
            if let Some(opts) = config_option_values
                && let Err(err) = validate_config_option_values(opts)
            {
                return Err(PortError::new(PortErrorKind::InvalidInput, err));
            }
            let validated_att =
                normalize_and_validate_attachments(attachment_blocks.as_deref(), None, None, None)
                    .map_err(|code| PortError::new(PortErrorKind::InvalidInput, code))?;

            let mut cfg = existing
                .get("acpSessionConfig")
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default();

            let quotes_slice = quotes.as_deref().unwrap_or(&[]);
            let (composed, spans) = append_message_quotes(text.trim(), Vec::new(), quotes_slice);
            let original_attachments = existing
                .pointer("/acpSessionConfig/inputBlocks")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter(|b| b.get("type").and_then(Value::as_str) != Some("text"))
                        .cloned()
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default();
            let effective_attachments = match &save_extras.retained_ids {
                Some(retained) => {
                    let mut kept = retain_queued_attachments(original_attachments, retained)?;
                    kept.extend(validated_att);
                    kept
                }
                None if validated_att.is_empty() && attachment_blocks.is_none() => {
                    original_attachments
                }
                None => validated_att,
            };
            if composed.is_empty() && effective_attachments.is_empty() {
                return Err(PortError::new(PortErrorKind::InvalidInput, "empty_message"));
            }
            let mut blocks = Vec::new();
            if !composed.is_empty() {
                let mut tb = Map::new();
                tb.insert("type".to_string(), json!("text"));
                tb.insert("text".to_string(), json!(composed));
                if !spans.is_empty()
                    && let Ok(spans_val) = serde_json::to_value(&spans)
                {
                    tb.insert("spans".to_string(), spans_val);
                }
                blocks.push(Value::Object(tb));
            }
            blocks.extend(effective_attachments.iter().cloned());
            cfg.insert("prompt".to_string(), Value::String(composed.clone()));
            cfg.insert("inputBlocks".to_string(), Value::Array(blocks));
            let current_task = build_queue_task_preview(&composed, &effective_attachments);

            if let Some(role) = agent_role_id {
                cfg.insert(
                    "agentRoleId".to_string(),
                    role.as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map_or(Value::Null, |id| Value::String(id.to_string())),
                );
            }
            apply_full_run_config(
                &mut cfg,
                model_id.as_ref(),
                mode_id.as_deref(),
                reasoning_effort.as_ref(),
                reasoning_effort_config_id.as_deref(),
                save_extras.fast_mode,
                save_extras.speed_tier.as_deref(),
                save_extras.plan_mode,
                config_option_values.as_ref(),
            );

            Ok((
                vec![
                    json!({
                        "op": "set",
                        "path": ["mq", idx, "task"],
                        "value": current_task,
                    }),
                    json!({
                        "op": "set",
                        "path": ["mq", idx, "acpSessionConfig"],
                        "value": Value::Object(cfg),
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
                ],
                ManageMessageQueueResultState::Ok,
                None,
                None,
            ))
        }
        ManageMessageQueueParams::Send { item_id, .. } => {
            let Some(idx) = find_idx(item_id) else {
                return Ok((vec![], ManageMessageQueueResultState::Gone, None, None));
            };
            let turn_id = mq_item_turn_id(&mq[idx]).map(ToOwned::to_owned);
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
            if idx > 0 {
                ops.push(json!({
                    "op": "move",
                    "from": ["mq", idx],
                    "to": ["mq", 0],
                }));
            }
            if root_val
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
            Ok((ops, ManageMessageQueueResultState::Ok, None, turn_id))
        }
    }
}

const DEFAULT_SESSION_TITLE: &str = "New Session";

pub(super) async fn handle_create_session(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let parsed: CreateSessionParams = decode_params("createSession", params)?;

    let (ws, ns, catalog_coord) = resolve_s1_ctx(runtime, effective_workspace.clone()).await?;
    let (_ws2, _ns2, session_coord) = resolve_s2_ctx(runtime, effective_workspace).await?;
    if is_encrypted_workspace(runtime, &ws) {
        check_encrypted_e2ee_write_gate(runtime, &ws).await?;
    }
    require_writable(runtime)?;
    let user_id = require_user_id(runtime, parsed.user_id.as_deref()).await?;

    let snap = catalog_coord
        .ensure_snapshot(!runtime.read_only_offline())
        .await?;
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

    let machine_id = parsed.machine_id.trim().to_string();
    let agent_config_id = parsed.agent_config_id.trim().to_string();
    if machine_id.is_empty() || agent_config_id.is_empty() {
        return encode_result(
            "createSession",
            CreateSessionResult::Rejected {
                reason: Some(CreateSessionRejectReason::AgentUnavailable),
            },
        );
    }

    let fresh_rows = read_machine_rows(runtime, &ws, &machine_id).await;
    let rows = fresh_rows
        .as_ref()
        .or_else(|| snap.machine_rows.get(&machine_id));
    let Some((cli_type, agent_type)) =
        rows.and_then(|rows| resolve_agent_identity(rows, &machine_id, &agent_config_id))
    else {
        return encode_result(
            "createSession",
            CreateSessionResult::Rejected {
                reason: Some(CreateSessionRejectReason::AgentUnavailable),
            },
        );
    };
    let security_mode = runtime.e2ee_engine().workspace_security_mode(&ws);
    let encrypted = matches!(security_mode, WorkspaceSecurityMode::Encrypted { .. });
    let history_backend = resolve_new_session_history_backend_from_sources(
        rows.map(Vec::as_slice),
        &meta_rows,
        &machine_id,
        parsed.prefer_roost == Some(true)
            && !matches!(security_mode, WorkspaceSecurityMode::Unknown),
        encrypted,
    );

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
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        meta_map.push(("agentRoleId", json!(role_id)));
    }
    if let Some(rev) = parsed.agent_role_revision {
        meta_map.push(("agentRoleRevision", json!(rev)));
    }
    let is_roost_backend = history_backend == "roost";
    if let Some(ref tid) = initial_turn_id
        && !is_roost_backend
    {
        meta_map.push(("messageQueueUpdatedAt", json!(now_ms)));
        meta_map.push(("latestUserMsgId", json!(tid)));
    }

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
                &Value::Null,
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
        let input_cfg =
            build_turn_input_config(&meta_kv, &send_proxy, &composed_text, &spans, &attachments);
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
    init_new_session_doc_cas(
        &doc,
        read_mode(runtime),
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
    )
    .await?;

    // 1b. For Roost sessions with an initial prompt, persist `humanInputReceipts`, atomically
    //     write and seal the Roost `primary` turn, and confirm upload BEFORE publishing `:meta`
    //     `latestUserMsgId` so neither daemon strands an unactivated turn nor retires missingHistory.
    let mut initial_roost_dispatch: Option<(String, Value)> = None;
    if is_roost_backend
        && let (Some(item), Some(tid)) = (initial_mq_item.as_ref(), initial_turn_id.as_deref())
    {
        let normalized_cfg = write_and_sync_roost_initial_turn(
            runtime,
            &ws,
            &ns,
            &sid,
            &doc,
            read_mode(runtime),
            session_coord.is_remote_configured(),
            &machine_id,
            tid,
            &user_id,
            &iso,
            &composed_text,
            &item["acpSessionConfig"],
            trimmed_str(item.get("e2eeIntent")),
            &meta_kv,
        )
        .await?;
        meta_map.push(("messageQueueUpdatedAt", json!(now_ms)));
        meta_map.push(("latestUserMsgId", json!(tid)));
        initial_roost_dispatch = Some((tid.to_string(), normalized_cfg));
    }

    // 2. Atomically publish Meta Flock entry (`["e", "session-{sid}"] = true`, `["m", "session-{sid}", ...]`).
    let mut wire_fields = Vec::with_capacity(meta_map.len());
    for (k, v) in &meta_map {
        wire_fields.push(((*k).to_string(), wire_value_from_json(v)?));
    }
    for _attempt in 0..S3_S4_CAS_RETRIES {
        let latest_scan = scan_flock_room_all(runtime.repo_client(), &ws, RoomKey::meta()).await?;
        let latest_rows = map_to_flock_rows(&latest_scan.rows);
        if session_present(&latest_rows, &doc_id) {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "session_already_exists",
            ));
        }
        let ops = upsert_doc(&doc_id, wire_fields.clone(), std::iter::empty::<String>());
        let pre = WritePrecondition::Cas {
            expected_room_tx_id: latest_scan.room_tx_id,
        };
        match ns.meta().batch(ops, Some(pre)).await {
            Ok(_) => break,
            Err(err) if is_precondition_failed(&err) => continue,
            Err(err) => return Err(map_client_err(err)),
        }
    }

    if let Some((tid, input_cfg)) = initial_roost_dispatch {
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
        .await;
    }

    // 3. Flush catalog projection & immediately open/subscribe to the new session.
    catalog_coord.flush_after_mutation().await?;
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

    let created = CreatedSession {
        id: sid.0,
        machine_id,
        title,
        status: "idle".to_string(),
        archived: false,
        pinned: false,
        project_id,
        parent_session_id: tab_owner
            .map(|(owner, _)| owner)
            .or_else(|| trimmed_str(parsed.parent_session_id.map(Value::String).as_ref())),
        created_at: iso,
        cli_type: Some(cli_type),
        agent_type: Some(agent_type),
    };
    encode_result(
        "createSession",
        CreateSessionResult::Created { session: created },
    )
}

pub(super) async fn handle_create_tab(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let parsed: CreateTabParams = decode_params("createTab", params)?;
    let (ws, _ns, catalog_coord) = resolve_s1_ctx(runtime, effective_workspace.clone()).await?;
    if is_encrypted_workspace(runtime, &ws) {
        check_encrypted_e2ee_write_gate(runtime, &ws).await?;
    }
    require_writable(runtime)?;
    drop(
        catalog_coord
            .ensure_snapshot(!runtime.read_only_offline())
            .await?,
    );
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

    let delegated_val = serde_json::to_value(delegated).map_err(|err| {
        PortError::from_source(
            PortErrorKind::Internal,
            format!("serialize delegated createTab params: {err}"),
            err,
        )
    })?;
    handle_create_session(runtime, effective_workspace, delegated_val).await
}

pub(super) async fn handle_control_turn(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let parsed: ControlTurnParams = decode_params("controlTurn", params)?;
    let sid = validate_non_empty_session_id(&parsed.session_id)?;

    let (ws, ns, catalog_coord) = resolve_s1_ctx(runtime, effective_workspace.clone()).await?;
    let (_ws2, _ns2, session_coord) = resolve_s2_ctx(runtime, effective_workspace).await?;

    let (_meta_tx, meta_fields) = load_session_meta_for_write(runtime, &ws, &sid).await?;
    let is_roost = is_roost_session(&meta_fields);
    if is_roost {
        assert_roost_write_allowed(runtime, &ws, &meta_fields, None).await?;
    } else if is_encrypted_workspace(runtime, &ws) {
        check_encrypted_e2ee_write_gate(runtime, &ws).await?;
    }
    require_writable(runtime)?;
    if meta_fields.get("isArchived").and_then(Value::as_bool) == Some(true) {
        return Err(PortError::new(PortErrorKind::Conflict, "session_archived"));
    }

    let doc = session_doc(&ns, &sid);
    let mode = read_mode(runtime);
    let (_tx_id, root_val) = read_session_doc_root(&doc, mode).await?;
    let (tracked_synced, _tracked_doc, tracked_roost) = session_coord
        .session_doc_and_roost_snapshot(&sid)
        .unwrap_or((false, None, Vec::new()));

    let roost_opts = session_coord.roost_projection_options();
    let effective_roost = hydrate_roost_turns_if_cold(
        &ns,
        &ws,
        &sid,
        is_roost,
        tracked_synced,
        tracked_roost,
        roost_opts.encrypted,
        mode,
    )
    .await;
    let active_turn_id = Some(parsed.turn_id.trim())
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
        });

    if parsed.action == ControlTurnAction::Steer {
        let out = steer_queued_input(
            runtime,
            &ws,
            &ns,
            &sid,
            &doc,
            mode,
            &root_val,
            &meta_fields,
            &session_coord,
            &parsed,
            active_turn_id.as_deref(),
        )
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

    let mut updated_doc = None;
    for _attempt in 0..S3_S4_CAS_RETRIES {
        let (room_tx_id, _cur) = read_session_doc_root(&doc, mode).await?;
        let ops = vec![json!({
            "op": "set",
            "path": ["cancelRequest"],
            "value": cancel_req_val.clone(),
        })];
        if (apply_doc_patch_cas(&doc, ops, room_tx_id).await?).is_ok() {
            if let Ok((_, fresh)) = read_session_doc_root(&doc, mode).await {
                updated_doc = Some(fresh);
            }
            break;
        }
    }

    let cancel_marker = format!("cancel-request:{request_id}");
    let doc_id = session_doc_id(&sid);
    for _attempt in 0..S3_S4_CAS_RETRIES {
        let (room_tx_id, _fields) = load_session_meta_fields_cas(runtime, &ws, &sid).await?;
        let ops = vec![set_doc_meta_field(
            &doc_id,
            "lastCanceledTurn",
            wire_value_from_json(&Value::String(cancel_marker.clone()))?,
        )];
        if (batch_session_meta_cas(&ns, room_tx_id, ops).await?).is_ok() {
            break;
        }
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

    catalog_coord.flush_after_mutation().await?;
    drop(session_coord.refresh_session(&sid, false, true).await);

    encode_result("controlTurn", ControlTurnResult::Stopped)
}

pub(super) async fn handle_respond_permission(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let parsed: RespondPermissionParams = decode_params("respondPermission", params)?;
    require_writable(runtime)?;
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

    let (ws, ns, catalog_coord) = resolve_s1_ctx(runtime, effective_workspace.clone()).await?;
    let (_ws2, _ns2, session_coord) = resolve_s2_ctx(runtime, effective_workspace).await?;

    let answers_val = parsed.answers.map(Value::Object);
    let has_explicit_outcome = parsed.outcome.as_ref().is_some_and(Value::is_object);
    let explicit_outcome = parsed.outcome.filter(|v| v.is_object());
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
    let encrypted = is_encrypted_workspace(runtime, &ws);
    let target_machine_id = if encrypted {
        let (_tx, meta) = load_session_meta_fields_cas(runtime, &ws, &sid).await?;
        trimmed_str(meta.get("machineId")).unwrap_or_default()
    } else {
        String::new()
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
    let mode = read_mode(runtime);
    let entry_trimmed = parsed.entry_id.trim().to_string();
    let target_entry_id = (!entry_trimmed.is_empty()).then_some(entry_trimmed.as_str());
    let item_trimmed = parsed.item_id.trim().to_string();
    let target_item_id = (!item_trimmed.is_empty()).then_some(item_trimmed.as_str());

    for _attempt in 0..S3_S4_CAS_RETRIES {
        let (room_tx_id, root_val) = read_session_doc_root(&doc, mode).await?;
        let history = root_val
            .get("history")
            .and_then(Value::as_array)
            .map(Vec::as_slice)
            .unwrap_or(&[]);

        if let Some((h_idx, i_idx, existing_perm)) =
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

            // The daemon stores permissionRequest as a single LoroValue. Replace
            // it under the read transaction's CAS, preserving the request fields.
            let mut answered = existing_perm.clone();
            answered["outcome"] =
                sign_outcome(&history[h_idx]["items"][i_idx], outcome_val).await?;
            let ops = vec![json!({
                "op": "set",
                "path": ["history", h_idx, "items", i_idx, "permissionRequest"],
                "value": answered,
            })];
            match apply_doc_patch_cas(&doc, ops, room_tx_id).await? {
                Ok(_) => {
                    if let Ok((_, fresh)) = read_session_doc_root(&doc, mode).await {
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
        break;
    }

    // Roost fallback: check tracked roost turns if permission request lives in Roost stream.
    let (_synced, _doc, tracked_roost) = session_coord
        .session_doc_and_roost_snapshot(&sid)
        .unwrap_or((false, None, Vec::new()));
    let roost_opts = session_coord.roost_projection_options();
    if let Some((assistant_id, item)) = find_roost_permission_turn(
        &tracked_roost,
        target_entry_id,
        target_item_id,
        &request_id,
        &roost_opts,
    ) {
        let request = &item["permissionRequest"];
        let outcome_val = outcome_for(request);
        if let Some(existing) = request.get("outcome").filter(|v| !v.is_null()) {
            let state = if same_permission_outcome(existing, &outcome_val) {
                RespondPermissionResultState::Accepted
            } else {
                RespondPermissionResultState::Conflict
            };
            return encode_result("respondPermission", RespondPermissionResult { state });
        }

        // Native hosts never hold a Roost writer key; the client keeps one per installation.
        let seed_b64 = match parsed
            .writer_seed_b64
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            Some(seed) => seed.to_string(),
            None => {
                let reply = runtime
                    .e2ee_engine()
                    .execute_s5_rpc(ROOST_WRITER_SEED, json!({}))
                    .await?;
                trimmed_str(reply.get("seedB64")).ok_or_else(|| {
                    PortError::new(PortErrorKind::Internal, "roost_writer_seed_unavailable")
                })?
            }
        };
        let seed_b64 = seed_b64.as_str();
        let owner_hex = match parsed
            .owner_hex
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            Some(hex_str) => hex_str.to_string(),
            None => derive_owner_hex_from_seed(seed_b64)?,
        };
        let outcome_val = sign_outcome(&item, outcome_val).await?;

        let envelope = json!({
            "lodyHistory": {
                "version": "1",
                "kind": "permission_response",
                "businessId": request_id,
                "segmentId": format!("response:{owner_hex}"),
            },
            "content": {
                "assistantBusinessId": assistant_id,
                "outcome": outcome_val,
            },
        });
        let content_json = serde_json::to_string(&envelope).map_err(|err| {
            PortError::new(
                PortErrorKind::Internal,
                format!("encode roost permission: {err}"),
            )
        })?;
        let roost = ns.roost(session_roost_id(&ws, &sid));
        let create_res = roost
            .write_batch(
                vec![RoostBatchWrite::Create {
                    parents: Vec::new(),
                    content_json,
                }],
                RoostWriteBatchOpts {
                    writer_seed_b64: seed_b64.to_string(),
                    ..RoostWriteBatchOpts::default()
                },
            )
            .await
            .map_err(map_client_err)?;
        // The machine reads only sealed responses, so an unsealed answer is no answer.
        // `seq` names the create's own update; the seal is the next one.
        let created = create_res.updates.first().ok_or_else(|| {
            PortError::new(
                PortErrorKind::Internal,
                "roost permission write returned no turn",
            )
        })?;
        roost
            .write_batch(
                vec![RoostBatchWrite::Seal {
                    turn_id_hex: created.turn_id_hex.clone(),
                    expected_next_seq: created.seq.saturating_add(1),
                }],
                RoostWriteBatchOpts {
                    writer_seed_b64: seed_b64.to_string(),
                    ..RoostWriteBatchOpts::default()
                },
            )
            .await
            .map_err(map_client_err)?;
        drop(catalog_coord.flush_after_mutation().await);
        drop(session_coord.refresh_session(&sid, false, true).await);
        return encode_result(
            "respondPermission",
            RespondPermissionResult {
                state: RespondPermissionResultState::Accepted,
            },
        );
    }

    encode_result(
        "respondPermission",
        RespondPermissionResult {
            state: RespondPermissionResultState::Stale,
        },
    )
}

fn map_quota_reject(reason: QuotaReason) -> CreateSessionRejectReason {
    match reason {
        QuotaReason::WorkspacePaymentRequired => {
            CreateSessionRejectReason::WorkspacePaymentRequired
        }
        QuotaReason::FreeSessionLimitReached => CreateSessionRejectReason::FreeSessionLimitReached,
        QuotaReason::FreeSessionTurnLimitReached => {
            CreateSessionRejectReason::FreeSessionTurnLimitReached
        }
    }
}

fn resolve_agent_identity(
    rows: &[FlockRow],
    machine_id: &str,
    agent_config_id: &str,
) -> Option<(String, String)> {
    // Match creationOptions: current machine flocks store one keyed row per provider.
    // Omitting either field makes the daemon interpret a custom session as builtin/codex.
    let fields;
    let config = if let Some(row) = rows.iter().find(|row| {
        row.key.len() == 2 && row.key[0] == "agentConfig" && row.key[1] == agent_config_id
    }) {
        let value = row.value.as_ref()?;
        if value.get("machineId")?.as_str()? != machine_id
            || value.get("id")?.as_str()? != agent_config_id
        {
            return None;
        }
        value
    } else {
        fields = doc_fields_from_meta(rows, &format!("machine-{machine_id}"))
            .into_iter()
            .collect::<BTreeMap<_, _>>();
        fields
            .get("agentConfigs")
            .or_else(|| fields.get("agents"))?
            .as_array()?
            .iter()
            .find(|item| {
                trimmed_str(item.get("id").or_else(|| item.get("agentConfigId"))).as_deref()
                    == Some(agent_config_id)
            })?
    };
    if config.get("needsReview") == Some(&Value::Bool(true)) {
        return None;
    }
    let cli = trimmed_str(config.get("cliType"))?;
    matches!(cli.as_str(), "builtin" | "registry" | "custom")
        .then_some((cli, trimmed_str(config.get("agentType"))?))
}

fn resolve_project_object(
    workspace_rows: &[FlockRow],
    meta_rows: &[FlockRow],
    project_id: Option<&str>,
    branch: Option<&str>,
    use_worktree: Option<bool>,
    tab_owner: Option<&(String, BTreeMap<String, Value>)>,
) -> Option<Value> {
    if let Some((_, parent)) = tab_owner
        && let Some(proj) = parent.get("project").filter(|v| v.is_object())
    {
        return Some(proj.clone());
    }
    let pid = project_id.map(str::trim).filter(|s| !s.is_empty())?;
    for row in workspace_rows {
        let is_proj = row.key.first().and_then(Value::as_str) == Some("project");
        if is_proj
            && row.key.get(1).and_then(Value::as_str) == Some(pid)
            && let Some(val) = &row.value
            && val.is_object()
        {
            return Some(val.clone());
        }
    }
    for row in meta_rows {
        if let Some(proj) = row.value.as_ref().and_then(|v| v.get("project"))
            && proj.is_object()
        {
            let matches_id = proj.get("id").and_then(Value::as_str) == Some(pid)
                || row
                    .value
                    .as_ref()
                    .and_then(|v| v.get("projectId"))
                    .and_then(Value::as_str)
                    == Some(pid);
            if matches_id {
                return Some(proj.clone());
            }
        }
    }
    let mut obj = Map::new();
    obj.insert("id".to_string(), Value::String(pid.to_string()));
    if let Some(repo) = pid.strip_prefix("github:") {
        obj.insert("kind".to_string(), json!("github"));
        obj.insert("repoFullName".to_string(), json!(repo));
    } else if let Some(local) = pid.strip_prefix("local:") {
        obj.insert("kind".to_string(), json!("local"));
        obj.insert("localProjectId".to_string(), json!(local));
    }
    if let Some(b) = branch.map(str::trim).filter(|s| !s.is_empty()) {
        obj.insert("branch".to_string(), json!(b));
    }
    if let Some(wt) = use_worktree {
        obj.insert("useWorktree".to_string(), json!(wt));
    }
    Some(Value::Object(obj))
}

async fn init_new_session_doc_cas(
    doc: &loro_repo_client::DocHandle,
    mode: loro_repo_client::ReadMode,
    sid: &SessionId,
    parent_session_id: Option<&str>,
    initial_mq_item: Option<&Value>,
) -> PortResult<()> {
    for _attempt in 0..S3_S4_CAS_RETRIES {
        let (room_tx_id, root_val) = read_session_doc_root(doc, mode).await?;
        let mut meta_obj = root_val
            .get("meta")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        meta_obj.insert("sessionId".to_string(), json!(sid.0));
        meta_obj
            .entry("queuePaused".to_string())
            .or_insert_with(|| json!(false));
        if let Some(parent) = parent_session_id.map(str::trim).filter(|s| !s.is_empty()) {
            meta_obj.insert("parentSessionId".to_string(), json!(parent));
        }

        let mut ops = vec![json!({
            "op": "set",
            "path": ["meta"],
            "value": Value::Object(meta_obj),
        })];
        if root_val.get("history").and_then(Value::as_array).is_none() {
            ops.push(json!({ "op": "set", "path": ["history"], "value": [] }));
        }
        if root_val.get("control").and_then(Value::as_object).is_none() {
            ops.push(json!({ "op": "set", "path": ["control"], "value": {} }));
        }
        if let Some(item) = initial_mq_item {
            let existing_mq = root_val.get("mq").and_then(Value::as_array);
            match existing_mq {
                Some(arr) => ops.push(json!({
                    "op": "arr_splice",
                    "path": ["mq"],
                    "at": arr.len(),
                    "del": 0,
                    "items": [item.clone()],
                })),
                None => ops.push(json!({
                    "op": "set",
                    "path": ["mq"],
                    "value": [item.clone()],
                })),
            }
        } else if root_val.get("mq").and_then(Value::as_array).is_none() {
            ops.push(json!({ "op": "set", "path": ["mq"], "value": [] }));
        }

        if (apply_doc_patch_cas(doc, ops, room_tx_id).await?).is_ok() {
            return Ok(());
        }
    }
    Err(PortError::new(
        PortErrorKind::Conflict,
        "init session doc conflicted after CAS retries",
    ))
}

fn resolve_active_turn_id_for_cancel(
    root_val: &Value,
    roost_turns: &[RawRoostTurn],
    meta_fields: &BTreeMap<String, Value>,
    roost_opts: &RoostProjectionOptions,
) -> Option<String> {
    if let Some(history) = root_val.get("history").and_then(Value::as_array) {
        for entry in history.iter().rev() {
            let role = entry.get("role").and_then(Value::as_str);
            let finished = entry.get("finished").and_then(Value::as_bool) == Some(true);
            let has_ended = entry.get("endedAt").is_some_and(Value::is_number);
            if role == Some("assistant")
                && !finished
                && !has_ended
                && let Some(id) = trimmed_str(entry.get("id"))
            {
                return Some(id);
            }
        }
    }
    if !roost_turns.is_empty() {
        let entries = reconstruct_roost_entries_with_options(roost_turns, roost_opts);
        for payload in entries.iter().rev() {
            if payload.get("role").and_then(Value::as_str) == Some("assistant")
                && payload.get("finished").and_then(Value::as_bool) != Some(true)
                && !payload.get("endedAt").is_some_and(Value::is_number)
                && let Some(id) = trimmed_str(payload.get("id"))
            {
                return Some(id);
            }
        }
    }
    trimmed_str(meta_fields.get("latestUserMsgId"))
}

/// Builds a selected outcome; question answers go where the request's provider reads
/// them (`createAskUserQuestionPermissionOutcome`): Core `_meta.lody.elicitation`,
/// Codex `_meta.codex.requestUserInput` (each answer a list), else Claude
/// `_meta.claudeCode.askUserQuestion`.
fn build_permission_outcome(
    option_id: &str,
    answers: Option<&Value>,
    request_meta: Option<&Value>,
) -> Value {
    let mut outcome = json!({ "outcome": "selected", "optionId": option_id });
    let Some(answers) = answers.filter(|a| a.as_object().is_some_and(|m| !m.is_empty())) else {
        return outcome;
    };
    let meta = request_meta.unwrap_or(&Value::Null);
    let lody_elicitation = meta.pointer("/lody/elicitation");
    let is_lody = lody_elicitation.is_some_and(|e| e.get("version") == Some(&json!(1)));
    let is_codex = !is_lody
        && meta.get("claudeCode").is_none()
        && meta.pointer("/codex/requestUserInput").is_some();
    outcome["_meta"] = if is_lody {
        json!({ "lody": { "elicitation": { "version": 1, "answers": answers } } })
    } else if is_codex {
        let wrapped: Map<String, Value> = answers
            .as_object()
            .into_iter()
            .flatten()
            .map(|(k, v)| {
                let list = if v.is_array() { v.clone() } else { json!([v]) };
                (k.clone(), json!({ "answers": list }))
            })
            .collect();
        json!({ "codex": { "requestUserInput": { "answers": wrapped } } })
    } else {
        json!({ "claudeCode": { "askUserQuestion": { "answers": answers } } })
    };
    outcome
}

fn same_permission_outcome(a: &Value, b: &Value) -> bool {
    a.get("outcome") == b.get("outcome")
        && a.get("optionId") == b.get("optionId")
        && a.get("answers") == b.get("answers")
        && a.get("_meta") == b.get("_meta")
}

// The mobile projection uses toolCallId for daemon tool calls. Older items may
// carry itemId or id instead. The enclosing entry and request must also match.
fn permission_item_matches(item: &Value, id: &str) -> bool {
    ["toolCallId", "itemId", "id"]
        .iter()
        .any(|key| item.get(key).and_then(Value::as_str) == Some(id))
}

fn find_loro_permission_item<'a>(
    history: &'a [Value],
    target_entry_id: Option<&str>,
    target_item_id: Option<&str>,
    request_id: &str,
) -> Option<(usize, usize, &'a Value)> {
    for (h_idx, entry) in history.iter().enumerate() {
        if let Some(eid) = target_entry_id
            && entry.get("id").and_then(Value::as_str) != Some(eid)
        {
            continue;
        }
        let Some(items) = entry.get("items").and_then(Value::as_array) else {
            continue;
        };
        for (i_idx, item) in items.iter().enumerate() {
            if let Some(iid) = target_item_id
                && !permission_item_matches(item, iid)
            {
                continue;
            }
            if let Some(perm) = item.get("permissionRequest")
                && perm.get("requestId").and_then(Value::as_str) == Some(request_id)
            {
                return Some((h_idx, i_idx, perm));
            }
        }
    }
    None
}

fn find_roost_permission_turn(
    roost_turns: &[RawRoostTurn],
    target_entry_id: Option<&str>,
    target_item_id: Option<&str>,
    request_id: &str,
    roost_opts: &RoostProjectionOptions,
) -> Option<(String, Value)> {
    let entries = reconstruct_roost_entries_with_options(roost_turns, roost_opts);
    for entry in &entries {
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
        for item in items {
            if let Some(expected_iid) = target_item_id
                && !permission_item_matches(item, expected_iid)
            {
                continue;
            }
            if let Some(perm) = item.get("permissionRequest")
                && perm.get("requestId").and_then(Value::as_str) == Some(request_id)
            {
                return Some((entry_id.to_string(), item.clone()));
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    // Each agent reads question answers only from its own namespace; answers anywhere
    // else are silently ignored and the agent sees an unanswered question.
    #[test]
    fn question_answers_land_where_the_requesting_agent_reads_them() {
        let answers = json!({ "Which?": "A" });
        let lody = json!({ "lody": { "elicitation": { "version": 1, "questions": [] } } });
        let codex = json!({ "codex": { "requestUserInput": { "questions": [] } } });
        let claude = json!({ "claudeCode": { "askUserQuestion": { "questions": [] } } });

        let out = build_permission_outcome("allow", Some(&answers), Some(&lody));
        assert_eq!(out["_meta"]["lody"]["elicitation"]["answers"], answers);
        assert_eq!(out["_meta"]["lody"]["elicitation"]["version"], 1);
        let out = build_permission_outcome("allow", Some(&answers), Some(&codex));
        assert_eq!(
            out["_meta"]["codex"]["requestUserInput"]["answers"]["Which?"]["answers"],
            json!(["A"])
        );
        let out = build_permission_outcome("allow", Some(&answers), Some(&claude));
        assert_eq!(
            out["_meta"]["claudeCode"]["askUserQuestion"]["answers"],
            answers
        );
        assert!(
            out.get("answers").is_none(),
            "answers never sit at the top level"
        );

        let plain = build_permission_outcome("allow", None, Some(&claude));
        assert_eq!(plain, json!({ "outcome": "selected", "optionId": "allow" }));
    }
}
