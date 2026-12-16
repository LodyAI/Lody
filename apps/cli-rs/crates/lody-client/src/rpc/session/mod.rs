//! Session subscriptions, turn dispatch, message queue, and session lifecycle RPCs.

pub(crate) mod control;

use super::{
    S3_S4_CAS_RETRIES, apply_doc_patch_cas, batch_session_meta_cas, best_effort_feature_rpc,
    decode_params, encode_result, load_session_meta_fields_cas, now_epoch_ms, now_iso,
    random_uuid_v4, read_mode, read_session_doc_root, require_user_id, require_writable,
    resolve_s1_ctx, resolve_s2_ctx, trimmed_str, upsert_meta_fields_cas,
    validate_non_empty_session_id,
};
use crate::rooms::{session_doc, session_doc_id, wire_value_from_json};
use crate::runtime::LodyClientRuntime;
use crate::session_sync::WorkspaceSessionCoordinator;
use lody_mobile_projection::roost_history::{RawRoostTurn, reconstruct_roost_entries};
use lody_mobile_projection::*;
use lody_ports::{PortError, PortErrorKind, PortResult, SessionId, WorkspaceId};
use loro_repo_client::loro_repo_types::repo_meta::set_doc_meta_field;
use serde_json::{Map, Value, json};
use std::collections::BTreeMap;
use std::sync::Arc;
pub(crate) async fn handle_restore_session_subscriptions(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<()> {
    let parsed: RestoreSessionSubscriptionsParams = decode_params("restoreSessions", params)?;
    let Some(ws) = effective_workspace else {
        return Ok(());
    };
    let coord = resolve_session_coord(runtime, Some(ws)).await?;
    coord.restore_sessions(parsed).await
}

async fn resolve_session_coord(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
) -> PortResult<Arc<WorkspaceSessionCoordinator>> {
    let Some(ws) = effective_workspace else {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "invalid_params: workspaceId is required",
        ));
    };
    let (_, _, coord) = runtime.ensure_s2_workspace(&ws).await?;
    Ok(coord)
}

pub(crate) async fn handle_open_session(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let parsed: OpenSessionParams = decode_params("openSession", params)?;
    drop(validate_non_empty_session_id(&parsed.session_id)?);
    let coord = resolve_session_coord(runtime, effective_workspace).await?;
    coord.open_session(parsed, true).await?;
    Ok(json!({}))
}

pub(crate) async fn handle_close_session(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let parsed: CloseSessionParams = decode_params("closeSession", params)?;
    let ws = effective_workspace.or_else(|| {
        parsed
            .workspace_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| WorkspaceId(s.to_string()))
    });
    if let Some(ws) = ws
        && let Some(coord) = runtime.get_s2_workspace(&ws)
    {
        coord.close_session(parsed.session_id.as_deref());
    }
    Ok(json!({}))
}

pub(crate) async fn handle_ensure_session(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let parsed: EnsureSessionParams = decode_params("ensureSession", params)?;
    drop(validate_non_empty_session_id(&parsed.session_id)?);
    let coord = resolve_session_coord(runtime, effective_workspace).await?;
    coord.ensure_session(parsed.session_id).await?;
    Ok(json!({}))
}

pub(crate) async fn handle_load_older_session(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let parsed: LoadOlderSessionParams = decode_params("loadOlderSession", params)?;
    drop(validate_non_empty_session_id(&parsed.session_id)?);
    let coord = resolve_session_coord(runtime, effective_workspace).await?;
    coord.load_older_session(parsed).await?;
    Ok(json!({}))
}

pub(crate) async fn handle_release_reserve(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let parsed: ReleaseReserveParams = decode_params("releaseReserve", params)?;
    drop(validate_non_empty_session_id(&parsed.session_id)?);
    if let Some(ws) = effective_workspace
        && let Some(coord) = runtime.get_s2_workspace(&ws)
    {
        coord.release_reserve(&parsed.session_id);
    }
    Ok(json!({}))
}

pub(crate) async fn handle_item_detail(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let parsed: ItemDetailParams = decode_params("itemDetail", params)?;
    drop(validate_non_empty_session_id(&parsed.session_id)?);
    let coord = resolve_session_coord(runtime, effective_workspace).await?;
    let detail = coord.item_detail(&parsed)?;
    encode_result("itemDetail", detail)
}

pub(crate) async fn handle_session_live_status(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let parsed: SessionLiveStatusParams = decode_params("sessionLiveStatus", params)?;
    drop(validate_non_empty_session_id(&parsed.session_id)?);
    let ws = effective_workspace.or_else(|| {
        parsed
            .workspace_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| WorkspaceId(s.to_string()))
    });
    let (_, _, cat_coord) = runtime
        .ensure_s1_workspace(ws.as_ref().ok_or_else(|| {
            PortError::new(
                PortErrorKind::InvalidInput,
                "invalid_params: workspaceId is required",
            )
        })?)
        .await?;
    let pull_once = !runtime.read_only_offline();
    drop(cat_coord.ensure_snapshot(pull_once).await);
    let sess_coord = resolve_session_coord(runtime, ws).await?;
    let result = sess_coord.inspect_live_status(&parsed);
    encode_result("sessionLiveStatus", result)
}

pub(crate) async fn handle_check_turn_quota(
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

pub(crate) async fn handle_send_turn(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let parsed: SendTurnParams = decode_params("sendTurn", params)?;
    require_writable(runtime)?;
    let sid = validate_non_empty_session_id(&parsed.session_id)?;
    let user_id = require_user_id(runtime, parsed.user_id.as_deref()).await?;

    let (ws, ns, catalog_coord) = resolve_s1_ctx(runtime, effective_workspace.clone()).await?;
    let (_ws2, _ns2, session_coord) = resolve_s2_ctx(runtime, effective_workspace).await?;

    let doc = session_doc(&ns, &sid);
    let mode = read_mode(runtime);
    let (_meta_tx, meta_fields) = load_session_meta_fields_cas(runtime, &ws, &sid).await?;
    if meta_fields.get("isArchived").and_then(Value::as_bool) == Some(true) {
        return Err(PortError::new(PortErrorKind::Conflict, "session_archived"));
    }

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
    let (composed_text, spans) = append_message_quotes(parsed.text.trim(), Vec::new(), quotes);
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

    let input_config =
        build_turn_input_config(&meta_fields, &parsed, &composed_text, &spans, &attachments);

    let (_synced, tracked_doc, tracked_roost) = session_coord
        .session_doc_and_roost_snapshot(&sid)
        .unwrap_or((false, None, Vec::new()));

    let active_target = if parsed.guide == Some(true) {
        find_active_assistant_turn_id(
            tracked_doc.as_ref(),
            &tracked_roost,
            meta_fields.get("latestUserMsgId").and_then(Value::as_str),
        )
    } else {
        None
    };

    if let Some(target_assistant_id) = active_target {
        let user_row = json!({
            "id": turn_id,
            "role": "user",
            "status": "pending_apply",
            "timestamp": iso,
            "userId": user_id,
            "inputConfig": input_config,
        });
        let updated_doc = append_steer_turn_doc_cas(
            &doc,
            mode,
            &turn_id,
            &target_assistant_id,
            &user_id,
            user_row,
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
        if let Some(doc_val) = updated_doc {
            session_coord.set_doc_value_and_flush(&sid, doc_val);
        }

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

    let (updated_doc, queue_had_items_ahead, doc_had_pending) =
        append_mq_turn_doc_cas(&doc, mode, &turn_id, &mq_item).await?;

    let paused_queue = updated_doc
        .get("meta")
        .and_then(|m| m.get("queuePaused"))
        .and_then(Value::as_bool)
        == Some(true);
    let is_queued =
        parsed.queue == Some(true) || queue_had_items_ahead || doc_had_pending || paused_queue;

    publish_send_meta_cas(runtime, &ws, &ns, &sid, &turn_id, now_ms, !is_queued).await?;

    session_coord.set_doc_value_and_flush(&sid, updated_doc);

    let mut rpc_accepted = None;
    let machine_id = trimmed_str(Some(&Value::String(parsed.machine_id.clone())))
        .or_else(|| trimmed_str(meta_fields.get("machineId")))
        .unwrap_or_default();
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

pub(crate) async fn handle_manage_message_queue(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let parsed: ManageMessageQueueParams = decode_params("manageMessageQueue", params)?;
    require_writable(runtime)?;

    let sid = validate_non_empty_session_id(parsed.session_id())?;
    let (ws, ns, catalog_coord) = resolve_s1_ctx(runtime, effective_workspace.clone()).await?;
    let (_ws2, _ns2, session_coord) = resolve_s2_ctx(runtime, effective_workspace).await?;

    let doc = session_doc(&ns, &sid);
    let mode = read_mode(runtime);
    let now_ms = now_epoch_ms(runtime);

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

        let (ops, result_state, reason, next_promote) =
            plan_mq_mutation(&parsed, &mq, now_ms, &root_val)?;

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

pub(crate) async fn handle_retry_pending_input(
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

pub(crate) async fn handle_forget_pending_input(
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
    if let Some(ref role) = parsed.agent_role_id
        && let Some(role_id) = role.as_deref().map(str::trim).filter(|s| !s.is_empty())
    {
        cfg.insert(
            "agentRoleId".to_string(),
            Value::String(role_id.to_string()),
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
    latest_user_msg_id: Option<&str>,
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
        let reconstructed = reconstruct_roost_entries(roost_turns);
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
    latest_user_msg_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
}

async fn append_steer_turn_doc_cas(
    doc: &loro_repo_client::DocHandle,
    mode: loro_repo_client::ReadMode,
    turn_id: &str,
    target_id: &str,
    user_id: &str,
    user_row: Value,
) -> PortResult<Option<Value>> {
    for _attempt in 0..S3_S4_CAS_RETRIES {
        let (room_tx_id, root_val) = read_session_doc_root(doc, mode).await?;
        let history = root_val
            .get("history")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        if history
            .iter()
            .any(|e| e.get("id").and_then(Value::as_str) == Some(turn_id))
        {
            return Ok(Some(root_val));
        }

        let mut ops = Vec::new();
        if root_val.get("history").and_then(Value::as_array).is_some() {
            ops.push(json!({
                "op": "arr_splice",
                "path": ["history"],
                "at": history.len(),
                "del": 0,
                "items": [user_row.clone()],
            }));
        } else {
            ops.push(json!({
                "op": "set",
                "path": ["history"],
                "value": [user_row.clone()],
            }));
        }
        let link_val = json!({ "targetId": target_id, "mode": "native" });
        if root_val
            .get("lodySteerLinks")
            .and_then(Value::as_object)
            .is_some()
        {
            ops.push(json!({
                "op": "set",
                "path": ["lodySteerLinks", turn_id],
                "value": link_val,
            }));
        } else {
            ops.push(json!({
                "op": "set",
                "path": ["lodySteerLinks"],
                "value": { (turn_id): link_val },
            }));
        }
        let receipt_val = json!({ "userId": user_id });
        if root_val
            .get("humanInputReceipts")
            .and_then(Value::as_object)
            .is_some()
        {
            ops.push(json!({
                "op": "set",
                "path": ["humanInputReceipts", turn_id],
                "value": receipt_val,
            }));
        } else {
            ops.push(json!({
                "op": "set",
                "path": ["humanInputReceipts"],
                "value": { (turn_id): receipt_val },
            }));
        }

        if (apply_doc_patch_cas(doc, ops, room_tx_id).await?).is_ok() {
            let (_, fresh) = read_session_doc_root(doc, mode).await?;
            return Ok(Some(fresh));
        }
    }
    Err(PortError::new(
        PortErrorKind::Conflict,
        "steer append conflicted after CAS retries",
    ))
}

async fn upsert_steer_turn_status_meta_cas(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    ns: &loro_repo_client::Namespace,
    sid: &SessionId,
    turn_id: &str,
    status: &str,
    now_ms: u64,
) -> PortResult<()> {
    let doc_id = session_doc_id(sid);
    for _attempt in 0..S3_S4_CAS_RETRIES {
        let (room_tx_id, fields) = load_session_meta_fields_cas(runtime, ws, sid).await?;
        let mut statuses = fields
            .get("steerTurnStatuses")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        statuses.insert(turn_id.to_string(), Value::String(status.to_string()));
        let ops = vec![
            set_doc_meta_field(
                &doc_id,
                "steerTurnStatuses",
                wire_value_from_json(&Value::Object(statuses))?,
            ),
            set_doc_meta_field(
                &doc_id,
                "lastUserActivityAt",
                wire_value_from_json(&json!(now_ms))?,
            ),
        ];
        if (batch_session_meta_cas(ns, room_tx_id, ops).await?).is_ok() {
            return Ok(());
        }
    }
    Err(PortError::new(
        PortErrorKind::Conflict,
        "steerTurnStatuses meta update conflicted",
    ))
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
        let had_pending = history.iter().any(|entry| {
            let role = entry.get("role").and_then(Value::as_str);
            let st = entry.get("status").and_then(Value::as_str);
            (role == Some("user") && matches!(st, Some("pending" | "processing" | "seen")))
                || (role == Some("assistant")
                    && entry.get("finished").and_then(Value::as_bool) != Some(true)
                    && entry.get("endedAt").is_none_or(Value::is_null))
        });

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

fn plan_mq_mutation(
    parsed: &ManageMessageQueueParams,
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
            let effective_attachments = if validated_att.is_empty() && attachment_blocks.is_none() {
                existing
                    .pointer("/acpSessionConfig/inputBlocks")
                    .and_then(Value::as_array)
                    .map(|arr| {
                        arr.iter()
                            .filter(|b| b.get("type").and_then(Value::as_str) != Some("text"))
                            .cloned()
                            .collect::<Vec<_>>()
                    })
                    .unwrap_or_default()
            } else {
                validated_att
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

            if let Some(role) = agent_role_id
                && let Some(role_id) = role.as_deref().map(str::trim).filter(|s| !s.is_empty())
            {
                cfg.insert(
                    "agentRoleId".to_string(),
                    Value::String(role_id.to_string()),
                );
            }
            apply_full_run_config(
                &mut cfg,
                model_id.as_ref(),
                mode_id.as_deref(),
                reasoning_effort.as_ref(),
                reasoning_effort_config_id.as_deref(),
                None,
                None,
                None,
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
