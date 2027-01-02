//! Wave S3 handlers: `checkTurnQuota`, `sendTurn`, `manageMessageQueue`,
//! `retryPendingInput`, and `forgetPendingInput`.

use std::collections::BTreeMap;
use std::sync::Arc;

use crate::util::{json_get, json_set};
use lody_mobile_projection::{
    CheckTurnQuotaParams, CheckTurnQuotaResult, ControlTurnAction, ControlTurnParams,
    ControlTurnResult, CreateSessionParams, CreateSessionRejectReason, CreateSessionResult,
    CreateTabParams, CreatedSession, ForgetPendingInputParams, ManageMessageQueueParams,
    ManageMessageQueueResult, ManageMessageQueueResultState, OpenSessionParams, RawRoostTurn,
    RespondPermissionParams, RespondPermissionResult, RespondPermissionResultState,
    RetryPendingInputResult, RetryPendingInputState, RoostProjectionOptions, SendTurnParams,
    SendTurnResult, append_message_quotes, build_queue_task_preview, check_session_quota_reason,
    count_active_workspace_sessions, mq_item_matches_id, normalize_and_validate_attachments,
    resolve_tab_owner_meta, session_present, validate_config_option_values, validate_uuid_like,
};
use lody_ports::{
    PortError, PortErrorKind, PortResult, SessionId, WorkspaceId, WorkspaceSecurityMode,
};
use loro_repo_client::loro_repo_types::repo_meta::{set_doc_meta_field, upsert_doc};
use loro_repo_client::loro_repo_types::{RoomKey, WritePrecondition};
use loro_repo_client::{Namespace, ReadMode};
use serde_json::{Value, json};

use super::guide_steer::{
    ExistingSendTurnDecision, inspect_existing_roost_turn_for_send_turn, send_roost_guide_turn,
};
use super::roost_access::{
    RoostReadSync, assert_roost_write_allowed, assert_roost_write_allowed_local,
    check_encrypted_e2ee_write_gate, check_workspace_e2ee_read_pregate,
    find_latest_roost_user_turn, is_doc_soft_deleted, is_roost_session, machine_fields_from_rows,
    machine_rows_declare_protocol_capabilities, pregate_workspace_write,
    read_session_doc_root_strict, resolve_new_session_history_backend_from_sources,
    roost_read_sync,
};
use super::roost_ops::{
    RoostRespondPermissionArgs, find_loro_permission_item, map_roost_read_error,
    merge_standalone_permission_prompt_item, meta_marks_missing_history, respond_roost_permission,
    retry_roost_pending_input,
};
use super::roost_write::{
    ROOST_UPLOAD_ACK_TIMEOUT_MS, RoostInitialTurnWriteOutcome, RoostSendTurnContext,
    RoostUploadOutcome, confirm_room_upload_bounded, dispatch_roost_initial_turn_rpc,
    hydrate_roost_turns_if_cold, normalize_roost_input_config, replay_existing_roost_direct_turn,
    send_roost_direct_turn, should_queue_roost_send_turn, write_and_sync_roost_initial_turn,
};
use super::send_replay::{
    is_turn_already_sealed_locally, send_turn_preflight_failure_result,
    send_turn_pregate_failure_result,
};
use super::steer::{
    SteerUserRowInput, append_steer_turn_doc_cas, build_steer_user_row, steer_queued_input,
    upsert_steer_turn_status_meta_cas,
};
use super::turns_helpers::{
    append_mq_turn_doc_cas, build_turn_input_config, create_rejected,
    find_active_assistant_turn_id, init_new_session_doc_cas, is_encrypted_workspace,
    map_pre_meta_create_err, map_quota_reject, resolve_active_turn_id_for_cancel,
    resolve_agent_identity, resolve_project_object, resolve_turn_quota_reason,
    sign_saved_queue_input,
};
pub(super) use super::turns_helpers::{
    build_permission_outcome, plan_mq_mutation, publish_send_meta_cas, same_permission_outcome,
    sign_member_turn,
};
use super::{
    S3_S4_CAS_RETRIES, apply_doc_patch_cas, batch_session_meta_cas, best_effort_feature_rpc,
    decode_params, encode_result, load_meta_docs_cas, load_session_meta_fields_cas,
    load_session_meta_fields_strict, now_epoch_ms, now_iso, read_machine_rows, read_mode,
    read_session_doc_root, require_user_id, require_writable, resolve_s1_ctx, resolve_s2_ctx,
    trimmed_str, upsert_meta_fields_cas, validate_non_empty_session_id,
};
use crate::catalog_sync::{map_to_flock_rows, scan_flock_room_all};
use crate::commands::is_precondition_failed;
use crate::e2ee_runtime::SIGN_PERMISSION_RESPONSE;
use crate::error::map_client_err;
use crate::rooms::{session_doc, session_doc_id, wire_value_from_json};
use crate::runtime::LodyClientRuntime;
use crate::session_sync::WorkspaceSessionCoordinator;
use crate::session_sync_roost::RoostReadError;
use crate::util::random_uuid_v4;

pub(super) async fn handle_check_turn_quota(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let parsed: CheckTurnQuotaParams = decode_params("checkTurnQuota", params)?;
    let _sid = validate_non_empty_session_id(&parsed.session_id)?;
    let Some(ref ws_for_gate) = effective_workspace else {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "invalid_params: workspaceId is required",
        ));
    };
    check_workspace_e2ee_read_pregate(runtime, ws_for_gate).await?;

    let result = match resolve_turn_quota_reason(parsed.billing_entitlement.as_ref()) {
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

enum SendTurnPreflightAbort {
    /// Non-`SendTurnResult` RPC error (`NotFound`, `Conflict("session_archived")`, `InvalidInput`, etc.).
    HardErr(PortError),
    /// Any session-level admission, readiness, sync, quota, or signing failure: routed through ONE
    /// single boundary (`send_turn_preflight_failure_result`) so unwritten turns ALWAYS return
    /// `SendTurnResult::NotSent { reason, id }` with exact precedence, while already-sealed local
    /// SQLite turns ALWAYS return `SendTurnResult::Unknown { id, reason: Some(reason) }` (`INV-4`, `REQ-WRITE-08`).
    NotSentOrUnknown { reason: String, use_minted_id: bool },
}

struct SendTurnPreflight {
    meta_fields: BTreeMap<String, Value>,
    user_id: String,
    attachments: Vec<Value>,
    composed_text: String,
    input_config: Value,
    target_machine_id: String,
    e2ee_intent: Option<String>,
    session_root: Value,
    effective_roost: Vec<RawRoostTurn>,
    roost_opts: RoostProjectionOptions,
    active_target: Option<String>,
}

/// Maps pre-write session/metadata sync `Unavailable | Timeout` errors to the canonical
/// `"session_not_ready"` reason recognized by `OutboxDispatcher.swift:237-240` for both
/// `guide=false` and `guide=true`, while preserving `Forbidden` / `CapabilityUnavailable` codes.
fn sync_readiness_reason(err: PortError) -> String {
    if matches!(
        err.kind,
        PortErrorKind::Unavailable | PortErrorKind::Timeout
    ) {
        "session_not_ready".to_string()
    } else {
        err.message
    }
}

/// Maps catalog preflight errors (`expand_turn_references`, `session_mcp_selection`) into
/// structured `NotSentOrUnknown` outcomes so `OutboxDispatcher.swift` retries transient sync
/// outages (`session_not_ready`) and surfaces domain refusals (`shortcut_unavailable`,
/// `role_unavailable`, `mcp_connection_missing`, or E2EE/RBAC `Forbidden` codes) cleanly
/// without stranding unwritten turns in `phase = "unknown"`.
fn map_catalog_preflight_err(err: PortError, use_minted_id: bool) -> SendTurnPreflightAbort {
    match err.kind {
        PortErrorKind::Unavailable | PortErrorKind::Timeout => {
            SendTurnPreflightAbort::NotSentOrUnknown {
                reason: "session_not_ready".to_string(),
                use_minted_id,
            }
        }
        PortErrorKind::Forbidden | PortErrorKind::InvalidInput => {
            SendTurnPreflightAbort::NotSentOrUnknown {
                reason: err.message,
                use_minted_id,
            }
        }
        _ => SendTurnPreflightAbort::HardErr(err),
    }
}

/// Phase 2 of `handle_send_turn`: unified remote `:meta` sync (Roost + Loro symmetric `INV-6`),
/// archive/soft-delete guard, quota, input normalization, `guide=true` degraded guard, cold
/// Doc/Roost hydration, and E2EE turn signing behind a single `SendTurnPreflightAbort` boundary.
#[allow(clippy::too_many_arguments)]
async fn preflight_send_turn(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    ns: &Namespace,
    sid: &SessionId,
    session_coord: &Arc<WorkspaceSessionCoordinator>,
    is_roost: bool,
    encrypted: bool,
    mut meta_fields: BTreeMap<String, Value>,
    parsed: &mut SendTurnParams,
    caller_id: Option<&str>,
    turn_id: &str,
) -> Result<SendTurnPreflight, SendTurnPreflightAbort> {
    // 1. Symmetric remote `:meta` (and Roost capability) admission & sync before evaluating
    //    archive/delete/busy. `assert_roost_write_allowed` already enforces `e2ee > role/offline >
    //    live :meta pull > capability` so stale local caches never block upgraded machines (`REQ-WRITE-12`).
    if is_roost {
        assert_roost_write_allowed(runtime, ws, &meta_fields, None)
            .await
            .map_err(|err| SendTurnPreflightAbort::NotSentOrUnknown {
                reason: sync_readiness_reason(err),
                use_minted_id: false,
            })?;
        let (_, fresh_meta) = load_session_meta_fields_cas(runtime, ws, sid)
            .await
            .map_err(SendTurnPreflightAbort::HardErr)?;
        meta_fields = fresh_meta;
    } else {
        if encrypted && let Err(err) = check_encrypted_e2ee_write_gate(runtime, ws).await {
            return Err(SendTurnPreflightAbort::NotSentOrUnknown {
                reason: err.message,
                use_minted_id: false,
            });
        }
        if let Err(err) = require_writable(runtime, ws) {
            return Err(SendTurnPreflightAbort::NotSentOrUnknown {
                reason: err.message,
                use_minted_id: false,
            });
        }
    }
    if meta_fields.get("isArchived").and_then(Value::as_bool) == Some(true) {
        return Err(SendTurnPreflightAbort::HardErr(PortError::new(
            PortErrorKind::Conflict,
            "session_archived",
        )));
    }

    // 2. Identity & quota (already-sealed local turns skip quota denial to enter Phase 3 replay).
    let user_id = require_user_id(runtime, parsed.user_id.as_deref())
        .await
        .map_err(SendTurnPreflightAbort::HardErr)?;
    let quota_reason = resolve_turn_quota_reason(parsed.billing_entitlement.as_ref());
    if let Some(reason) = quota_reason
        && !is_turn_already_sealed_locally(runtime, ws, sid, Some(session_coord), caller_id).await
    {
        let reason_str = serde_json::to_value(reason)
            .ok()
            .and_then(|v| v.as_str().map(ToOwned::to_owned))
            .unwrap_or_else(|| "workspace_payment_required".to_string());
        return Err(SendTurnPreflightAbort::NotSentOrUnknown {
            reason: reason_str,
            use_minted_id: false,
        });
    }

    // 3. Pure payload validation & reference expansion.
    if let Some(ref opts) = parsed.config_option_values
        && let Err(err) = validate_config_option_values(opts)
    {
        return Err(SendTurnPreflightAbort::HardErr(PortError::new(
            PortErrorKind::InvalidInput,
            err,
        )));
    }
    let attachments = normalize_and_validate_attachments(
        parsed.attachment_blocks.as_deref(),
        parsed.attachments.as_deref(),
        parsed.images.as_deref(),
        parsed.files.as_deref(),
    )
    .map_err(|code| {
        SendTurnPreflightAbort::HardErr(PortError::new(PortErrorKind::InvalidInput, code))
    })?;
    let quotes = parsed.quotes.as_deref().unwrap_or(&[]);
    let session_machine = trimmed_str(Some(&Value::String(parsed.machine_id.clone())))
        .or_else(|| trimmed_str(meta_fields.get("machineId")));
    let session_project = meta_fields
        .get("project")
        .filter(|p| json_get(p, "kind") == "local")
        .and_then(|p| trimmed_str(p.get("localProjectId")));
    let expanded = super::collab::expand_turn_references(
        runtime,
        ws,
        ns,
        parsed.text.trim(),
        session_machine.as_deref(),
        session_project.as_deref(),
    )
    .await
    .map_err(|err| map_catalog_preflight_err(err, false))?;
    let (composed_text, spans) = append_message_quotes(expanded.trim(), Vec::new(), quotes);
    if composed_text.is_empty() && attachments.is_empty() {
        return Err(SendTurnPreflightAbort::HardErr(PortError::new(
            PortErrorKind::InvalidInput,
            "empty_message",
        )));
    }

    // 4. `guide=true` Degraded / stopped readiness guard (`REQ-WRITE-01`).
    if parsed.guide == Some(true)
        && !runtime.read_only_offline()
        && (!runtime.is_running()
            || (runtime.remote_streams_configured() && !runtime.namespace_has_remote(ws)))
    {
        return Err(SendTurnPreflightAbort::NotSentOrUnknown {
            reason: "session_not_ready".to_string(),
            use_minted_id: true,
        });
    }

    // 5. Cold Doc & Roost hydration, MCP selection, input normalization, and E2EE intent signing.
    //    Even when `tracked_synced == true`, read `:s:<sid>` directly from local SQLite rather than
    //    potentially lagging async-observer `tracked_doc` so removed `mq` items / new receipts are
    //    never missed (`INV-6`).
    let (tracked_synced, tracked_roost) = session_coord
        .session_remote_synced_snapshot(sid)
        .unwrap_or_default();
    let local = if tracked_synced {
        read_session_doc_root(&session_doc(ns, sid), ReadMode::LocalOnly).await
    } else {
        read_session_doc_root_strict(runtime, ns, ws, sid).await
    };
    let session_root = match local {
        Ok((_, root)) => root,
        Err(err) if err.kind == PortErrorKind::NotFound => Value::Null,
        Err(err) => {
            return Err(SendTurnPreflightAbort::NotSentOrUnknown {
                reason: sync_readiness_reason(err),
                use_minted_id: true,
            });
        }
    };
    if is_roost && encrypted {
        session_coord.ensure_local_owner_hex().await;
    }
    let mut roost_opts = session_coord.roost_projection_options_for(sid);
    let latest_user_turn = if parsed.mcp_server_ids.is_some() {
        None
    } else if is_roost {
        let mcp_roost_sync = if !tracked_synced {
            roost_read_sync(runtime, ws)
        } else {
            RoostReadSync::LocalOnly
        };
        match find_latest_roost_user_turn(
            ns,
            ws,
            sid,
            mcp_roost_sync,
            encrypted,
            roost_opts.local_owner_hex.clone(),
        )
        .await
        {
            Ok(turn) => turn,
            Err(err) => {
                let mapped = map_roost_read_error(runtime, ws, err).await;
                return Err(SendTurnPreflightAbort::NotSentOrUnknown {
                    reason: sync_readiness_reason(mapped),
                    use_minted_id: true,
                });
            }
        }
    } else {
        session_root
            .get("history")
            .and_then(Value::as_array)
            .and_then(|history| {
                history
                    .iter()
                    .rev()
                    .find(|e| json_get(e, "role") == "user")
                    .cloned()
            })
    };
    let mq_slice = session_root
        .get("mq")
        .and_then(Value::as_array)
        .map_or(&[][..], Vec::as_slice);
    parsed.mcp_server_ids = super::collab::session_mcp_selection(
        runtime,
        ws,
        &meta_fields,
        mq_slice,
        latest_user_turn.as_ref(),
        parsed.mcp_server_ids.take(),
    )
    .await
    .map_err(|err| map_catalog_preflight_err(err, true))?;
    let raw_input_config =
        build_turn_input_config(&meta_fields, parsed, &composed_text, &spans, &attachments);
    let input_config =
        normalize_roost_input_config(&raw_input_config, &composed_text, &meta_fields);
    let target_machine_id = trimmed_str(Some(&Value::String(parsed.machine_id.clone())))
        .or_else(|| trimmed_str(meta_fields.get("machineId")))
        .unwrap_or_default();
    let e2ee_intent =
        sign_member_turn(runtime, ws, &target_machine_id, sid, turn_id, &input_config)
            .await
            .map_err(|err| SendTurnPreflightAbort::NotSentOrUnknown {
                reason: err.message,
                use_minted_id: true,
            })?;
    if encrypted && e2ee_intent.is_none() {
        return Err(SendTurnPreflightAbort::NotSentOrUnknown {
            reason: "e2ee_workspace_locked".to_string(),
            use_minted_id: true,
        });
    }
    let effective_roost = match hydrate_roost_turns_if_cold(
        runtime,
        ns,
        ws,
        sid,
        is_roost,
        tracked_synced,
        tracked_roost,
        &mut roost_opts,
    )
    .await
    {
        Ok(turns) => turns,
        Err(err) => {
            let mapped = map_roost_read_error(runtime, ws, err).await;
            return Err(SendTurnPreflightAbort::NotSentOrUnknown {
                reason: sync_readiness_reason(mapped),
                use_minted_id: true,
            });
        }
    };

    // 6. Final `:meta` soft-delete/archive refresh strictly after hydration.
    let (_, fresh_meta) = load_session_meta_fields_cas(runtime, ws, sid)
        .await
        .map_err(SendTurnPreflightAbort::HardErr)?;
    meta_fields = fresh_meta;
    if meta_fields.get("isArchived").and_then(Value::as_bool) == Some(true) {
        return Err(SendTurnPreflightAbort::HardErr(PortError::new(
            PortErrorKind::Conflict,
            "session_archived",
        )));
    }
    let active_target = super::turns_helpers::guide_target(
        parsed,
        (!session_root.is_null()).then_some(&session_root),
        &effective_roost,
        &roost_opts,
    );

    Ok(SendTurnPreflight {
        meta_fields,
        user_id,
        attachments,
        composed_text,
        input_config,
        target_machine_id,
        e2ee_intent,
        session_root,
        effective_roost,
        roost_opts,
        active_target,
    })
}

/// Narrow entry for the observed desktop target. Use the regular
/// identity, capability, quota, MCP and hydration gates, but never enter the
/// mobile queue, replay, guide or legacy history branches.
pub(crate) async fn preflight_cloud_text(
    ctx: &RoostSendTurnContext<'_>,
    target: Option<&crate::host_bridge::EncryptedTurnTarget<'_>>,
) -> PortResult<(Value, Option<String>)> {
    let fields = ctx.meta_fields;
    pregate_workspace_write(ctx.runtime, ctx.ws).await?;
    let encrypted = target.is_some();
    let authorized = match target {
        Some(target) => target.matches(ctx) && target.current(ctx.runtime.e2ee_engine().as_ref()),
        None => ctx.runtime.verified_plain_workspace(ctx.ws),
    };
    if !authorized
        || !is_roost_session(fields)
        || trimmed_str(fields.get("machineId")).as_deref() != Some(ctx.target_machine_id)
        || trimmed_str(fields.get("userId")).as_deref() != Some(ctx.user_id)
    {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "cloud_target_changed",
        ));
    }
    let mut input = SendTurnParams {
        session_id: ctx.sid.0.clone(),
        machine_id: ctx.target_machine_id.to_owned(),
        user_id: Some(ctx.user_id.to_owned()),
        id: Some(ctx.turn_id.clone()),
        text: ctx.composed_text.to_owned(),
        model_id: trimmed_str(fields.get("modelId"))
            .map(|value| lody_mobile_projection::ClearableString { value: Some(value) }),
        mode_id: trimmed_str(fields.get("modeId")),
        config_option_values: fields
            .get("configOptionValues")
            .and_then(Value::as_object)
            .cloned(),
        ..Default::default()
    };
    let checked = Box::pin(preflight_send_turn(
        ctx.runtime,
        ctx.ws,
        ctx.ns,
        ctx.sid,
        ctx.session_coord,
        true,
        encrypted,
        fields.clone(),
        &mut input,
        Some(&ctx.turn_id),
        &ctx.turn_id,
    ))
    .await
    .map_err(|err| match err {
        SendTurnPreflightAbort::HardErr(err) => err,
        SendTurnPreflightAbort::NotSentOrUnknown { .. } => {
            PortError::new(PortErrorKind::Unavailable, "cloud_input_not_ready")
        }
    })?;
    if checked.meta_fields != *fields
        || checked.target_machine_id != ctx.target_machine_id
        || checked.user_id != ctx.user_id
        || checked.e2ee_intent.is_some() != encrypted
        || checked.composed_text != ctx.composed_text
        || !checked.attachments.is_empty()
        || should_queue_roost_send_turn(
            ctx.doc,
            ReadMode::LocalOnly,
            fields,
            &ctx.turn_id,
            false,
            &checked.effective_roost,
            &checked.roost_opts,
        )
        .await?
    {
        return Err(PortError::new(
            PortErrorKind::Conflict,
            "cloud_input_changed",
        ));
    }
    Ok((checked.input_config, checked.e2ee_intent))
}

pub(super) async fn handle_send_turn(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    // --- Phase 1: Pure local custody/RBAC/capability admission & identity (zero network) ---
    let mut parsed: SendTurnParams = decode_params("sendTurn", params)?;
    if parsed.owned_request.is_some() != parsed.owned_revision.is_some() {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "input_owner_changed",
        ));
    }
    let sid = validate_non_empty_session_id(&parsed.session_id)?;
    let Some(ws_for_gate) = effective_workspace else {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "invalid_params: workspaceId is required",
        ));
    };
    if let Err(err) = pregate_workspace_write(runtime, &ws_for_gate).await {
        let res = Box::pin(send_turn_pregate_failure_result(
            runtime,
            &ws_for_gate,
            &sid,
            parsed.id.as_deref(),
            err.message,
        ))
        .await;
        return encode_result("sendTurn", res);
    }

    let (ws, ns, catalog_coord) = match resolve_s1_ctx(runtime, Some(ws_for_gate.clone())).await {
        Ok(ctx) => ctx,
        Err(err)
            if matches!(
                err.kind,
                PortErrorKind::Unavailable | PortErrorKind::Timeout | PortErrorKind::Forbidden
            ) =>
        {
            let res = Box::pin(send_turn_pregate_failure_result(
                runtime,
                &ws_for_gate,
                &sid,
                parsed.id.as_deref(),
                sync_readiness_reason(err),
            ))
            .await;
            return encode_result("sendTurn", res);
        }
        Err(err) => return Err(err),
    };
    let (_ws2, _ns2, session_coord) = match resolve_s2_ctx(runtime, Some(ws_for_gate.clone())).await
    {
        Ok(ctx) => ctx,
        Err(err)
            if matches!(
                err.kind,
                PortErrorKind::Unavailable | PortErrorKind::Timeout | PortErrorKind::Forbidden
            ) =>
        {
            let res = Box::pin(send_turn_pregate_failure_result(
                runtime,
                &ws_for_gate,
                &sid,
                parsed.id.as_deref(),
                sync_readiness_reason(err),
            ))
            .await;
            return encode_result("sendTurn", res);
        }
        Err(err) => return Err(err),
    };
    let doc = session_doc(&ns, &sid);
    let encrypted = is_encrypted_workspace(runtime, &ws);
    let caller_id = parsed.id.clone();
    let (_meta_tx, meta_fields) = match load_session_meta_for_write(runtime, &ws, &sid).await {
        Ok(loaded) => loaded,
        Err(err)
            if matches!(
                err.kind,
                PortErrorKind::Unavailable | PortErrorKind::Timeout | PortErrorKind::Forbidden
            ) =>
        {
            let reason = sync_readiness_reason(err);
            let res = send_turn_preflight_failure_result(
                runtime,
                &ws,
                &sid,
                &session_coord,
                caller_id.as_deref(),
                caller_id.clone(),
                reason,
            )
            .await;
            return encode_result("sendTurn", res);
        }
        Err(err) => return Err(err),
    };
    let is_roost = is_roost_session(&meta_fields);
    let turn_id = caller_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .map_or_else(random_uuid_v4, Ok)?;
    let now_ms = now_epoch_ms(runtime);
    let iso = now_iso(now_ms);

    if let Some(raw) = &parsed.owned_request {
        return Box::pin(super::owned_input::dispatch(
            runtime,
            &ws,
            &sid,
            &meta_fields,
            &parsed,
            &turn_id,
            &json!(raw),
        ))
        .await;
    }

    // --- Phase 2: Unified admission, remote `:meta` sync, hydration, quota & signing ---
    let SendTurnPreflight {
        meta_fields,
        user_id,
        attachments,
        composed_text,
        input_config,
        target_machine_id,
        e2ee_intent,
        session_root,
        effective_roost,
        roost_opts,
        active_target,
    } = match Box::pin(preflight_send_turn(
        runtime,
        &ws,
        &ns,
        &sid,
        &session_coord,
        is_roost,
        encrypted,
        meta_fields,
        &mut parsed,
        caller_id.as_deref(),
        &turn_id,
    ))
    .await
    {
        Ok(pf) => pf,
        Err(SendTurnPreflightAbort::HardErr(err)) => return Err(err),
        Err(SendTurnPreflightAbort::NotSentOrUnknown {
            reason,
            use_minted_id,
        }) => {
            let not_sent_id = if use_minted_id {
                Some(turn_id)
            } else {
                caller_id.clone()
            };
            let res = send_turn_preflight_failure_result(
                runtime,
                &ws,
                &sid,
                &session_coord,
                caller_id.as_deref(),
                not_sent_id,
                reason,
            )
            .await;
            return encode_result("sendTurn", res);
        }
    };

    if e2ee_intent.is_none()
        && !encrypted
        && let Some(result) = Box::pin(super::owned_input::offer(
            runtime,
            &ws,
            &sid,
            &meta_fields,
            &session_root,
            &parsed,
            &turn_id,
            &target_machine_id,
            &user_id,
            active_target.as_deref(),
            &effective_roost,
            &roost_opts,
            lody_ports::input_queue::QueueBody {
                task: build_queue_task_preview(&composed_text, &attachments),
                user_name: None,
                acp_session_config: input_config.clone(),
            },
        ))
        .await?
    {
        return Ok(result);
    }

    // --- Phase 3: Roost pre-send replay guard (`REQ-WRITE-02`, `REQ-WRITE-08`) ---
    let force_mq_replay = if is_roost {
        match Box::pin(inspect_existing_roost_turn_for_send_turn(
            runtime,
            &ws,
            &ns,
            &sid,
            &session_coord,
            &meta_fields,
            &session_root,
            encrypted,
            roost_opts.local_owner_hex.as_deref(),
            &turn_id,
            active_target.as_deref(),
            now_ms,
        ))
        .await?
        {
            ExistingSendTurnDecision::Return(result) => return encode_result("sendTurn", result),
            ExistingSendTurnDecision::ReplayExistingRoostDirect => {
                let result = Box::pin(replay_existing_roost_direct_turn(RoostSendTurnContext {
                    runtime,
                    ws: &ws,
                    ns: &ns,
                    sid: &sid,
                    doc: &doc,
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
                }))
                .await?;
                return encode_result("sendTurn", result);
            }
            ExistingSendTurnDecision::ReplayExistingMqOnly => true,
            ExistingSendTurnDecision::Proceed => false,
        }
    } else {
        false
    };

    if !force_mq_replay && let Some(target_assistant_id) = active_target {
        if is_roost {
            let result = Box::pin(send_roost_guide_turn(
                RoostSendTurnContext {
                    runtime,
                    ws: &ws,
                    ns: &ns,
                    sid: &sid,
                    doc: &doc,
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
            ))
            .await?;
            return encode_result("sendTurn", result);
        }

        // Loro `guide=true`: preserved verbatim from `origin/main` (`INV-6` Loro freeze).
        let mode = read_mode(runtime);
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
                    "expectedTurnId": target_assistant_id,
                    "userTurnId": turn_id,
                    "userId": user_id,
                    "timestamp": iso,
                    "inputConfig": input_config,
                }),
            )
            .await
            && reply.get("applied").and_then(Value::as_bool) == Some(true)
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

    if !force_mq_replay
        && is_roost
        && !should_queue_roost_send_turn(
            &doc,
            ReadMode::LocalOnly,
            &meta_fields,
            &turn_id,
            parsed.queue == Some(true),
            &effective_roost,
            &roost_opts,
        )
        .await?
    {
        let result = Box::pin(send_roost_direct_turn(RoostSendTurnContext {
            runtime,
            ws: &ws,
            ns: &ns,
            sid: &sid,
            doc: &doc,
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
        }))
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
        json_set(&mut mq_item, "backgroundTaskId", json!(cid))?;
    }
    if let Some(intent) = &e2ee_intent {
        json_set(&mut mq_item, "e2eeIntent", json!(intent))?;
    }

    let (updated_doc, queue_had_items_ahead, doc_had_pending, already_recorded) =
        append_mq_turn_doc_cas(&doc, ReadMode::LocalOnly, &turn_id, &user_id, &mq_item).await?;
    if is_roost {
        if already_recorded {
            session_coord.set_doc_value_and_flush(&sid, updated_doc);
            drop(session_coord.refresh_session(&sid, false, true).await);
            return encode_result(
                "sendTurn",
                SendTurnResult::Unknown {
                    id: turn_id,
                    reason: Some("queue_item_removed".to_string()),
                },
            );
        }
        let remote_configured = session_coord.is_remote_configured();
        let doc_room = RoomKey::doc(session_doc_id(&sid));
        session_coord.mark_uncertain_input(&sid, turn_id.clone());
        session_coord.set_doc_value_and_flush(&sid, updated_doc);

        let doc_upload = confirm_room_upload_bounded(
            runtime,
            &ns,
            &ws,
            &sid,
            std::slice::from_ref(&doc_room),
            remote_configured,
            ROOST_UPLOAD_ACK_TIMEOUT_MS,
        )
        .await;
        if let Some(reason) = doc_upload.failure_reason(None) {
            drop(session_coord.refresh_session(&sid, false, true).await);
            return encode_result(
                "sendTurn",
                SendTurnResult::Unknown {
                    id: turn_id,
                    reason,
                },
            );
        }
        publish_send_meta_cas(runtime, &ws, &ns, &sid, &turn_id, now_ms, false).await?;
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
        if let Some(reason) = meta_upload.failure_reason(None) {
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
        session_coord.clear_uncertain_input(&sid, &turn_id);
        catalog_coord.flush_after_mutation().await?;
        drop(session_coord.refresh_session(&sid, false, true).await);
        return encode_result(
            "sendTurn",
            SendTurnResult::Queued {
                id: turn_id,
                revision_id: None,
            },
        );
    }

    // Loro non-guide tail: preserved verbatim from `origin/main` (`INV-6` Loro freeze).
    debug_assert!(
        !is_roost,
        "Roost sendTurn must return before Loro tail path"
    );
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
        SendTurnResult::Queued {
            id: turn_id,
            revision_id: None,
        }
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
    let parsed: ManageMessageQueueParams = decode_params("manageMessageQueue", params.clone())?;
    let sid = validate_non_empty_session_id(parsed.session_id())?;
    let Some(ref ws_for_gate) = effective_workspace else {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "invalid_params: workspaceId is required",
        ));
    };
    if let Err(err) = pregate_workspace_write(runtime, ws_for_gate).await {
        return encode_result(
            "manageMessageQueue",
            ManageMessageQueueResult {
                state: ManageMessageQueueResultState::Rejected,
                reason: Some(err.message),
            },
        );
    }
    let (ws, ns, catalog_coord) = resolve_s1_ctx(runtime, effective_workspace.clone()).await?;
    let (_ws2, _ns2, session_coord) = resolve_s2_ctx(runtime, effective_workspace).await?;

    let doc = session_doc(&ns, &sid);
    let now_ms = now_epoch_ms(runtime);
    let (_meta_tx, meta_fields) = load_session_meta_for_write(runtime, &ws, &sid).await?;
    let is_roost = is_roost_session(&meta_fields);
    if super::owned_input::is_revision_operation(&params) {
        return Box::pin(super::owned_input::manage(
            runtime,
            &ws,
            &ns,
            &sid,
            &meta_fields,
            &session_coord,
            &parsed,
            &params,
        ))
        .await;
    }
    if is_roost {
        return super::roost_mq::handle_roost_manage_message_queue(
            runtime,
            &ws,
            &ns,
            &sid,
            &doc,
            meta_fields,
            &catalog_coord,
            &session_coord,
            &parsed,
            now_ms,
        )
        .await;
    } else {
        if is_encrypted_workspace(runtime, &ws) {
            check_encrypted_e2ee_write_gate(runtime, &ws).await?;
        }
        require_writable(runtime, &ws)?;
    }

    let initial_doc = match read_session_doc_root_strict(runtime, &ns, &ws, &sid).await {
        Ok(pair) => Some(pair),
        Err(err) if err.kind == PortErrorKind::NotFound => None,
        Err(err) => return Err(err),
    };
    let mut initial_doc = initial_doc;
    let mut applied_state = ManageMessageQueueResultState::Gone;
    let mut reject_reason: Option<String> = None;
    let mut updated_doc_val: Option<Value> = None;
    let mut promote_turn_id: Option<String> = None;
    let mut mutated = false;
    let mut resolved = false;

    for _attempt in 0..S3_S4_CAS_RETRIES {
        let (room_tx_id, mut root_val) = match initial_doc.take() {
            Some(pair) => pair,
            None => read_session_doc_root(&doc, ReadMode::LocalOnly).await?,
        };
        let mq = root_val
            .get("mq")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();

        let (mut ops, result_state, reason, next_promote) =
            plan_mq_mutation(&parsed, &mq, now_ms, &root_val)?;
        sign_saved_queue_input(runtime, &ws, &sid, &mq, &mut ops).await?;

        if ops.is_empty() {
            applied_state = result_state;
            reject_reason = reason;
            updated_doc_val = Some(root_val);
            promote_turn_id = next_promote;
            resolved = true;
            break;
        }

        match apply_doc_patch_cas(&doc, ops, room_tx_id).await? {
            Ok(_) => {
                mutated = true;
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
            Err(()) => continue,
        }
    }

    if !resolved {
        return Err(PortError::new(
            PortErrorKind::Conflict,
            "manageMessageQueue conflicted after CAS retries",
        ));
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

/// A missing row can mean the local catalog is cold. Only an explicit Roost
/// tombstone proves deletion and lets the host retire its pending input.
async fn retry_session_meta(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    sid: &SessionId,
    already_pulled: bool,
) -> PortResult<Option<BTreeMap<String, Value>>> {
    let loaded = if already_pulled {
        load_session_meta_fields_cas(runtime, ws, sid).await
    } else {
        load_session_meta_for_write(runtime, ws, sid).await
    };
    let err = match loaded {
        Ok((_, fields)) => return Ok(Some(fields)),
        Err(err) if err.kind == PortErrorKind::NotFound => err,
        Err(err) => return Err(err),
    };
    let doc = session_doc_id(sid);
    let (_, rows) = load_meta_docs_cas(runtime, ws, &[&doc]).await?;
    if is_doc_soft_deleted(&rows, &doc) {
        let fields = lody_mobile_projection::doc_fields_from_meta(&rows, &doc)
            .into_iter()
            .collect();
        if is_roost_session(&fields) {
            pregate_workspace_write(runtime, ws).await?;
            return Ok(None);
        }
    }
    Err(err)
}

pub(super) async fn handle_retry_pending_input(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let parsed: ForgetPendingInputParams = decode_params("retryPendingInput", params.clone())?;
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
    let (ws, ns, _catalog_coord) = resolve_s1_ctx(runtime, effective_workspace.clone()).await?;
    let (_ws2, _ns2, session_coord) = resolve_s2_ctx(runtime, effective_workspace).await?;

    let terminal = || {
        if super::owned_input::bound(&params) {
            return Ok(json!({"state":"pending"}));
        }
        session_coord.clear_uncertain_input(&sid, &input_id);
        session_coord.flush_session_now(&sid);
        encode_result(
            "retryPendingInput",
            RetryPendingInputResult {
                revision_id: None,
                state: RetryPendingInputState::Terminal,
            },
        )
    };
    let Some(mut meta_fields) = retry_session_meta(runtime, &ws, &sid, false).await? else {
        return terminal();
    };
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
                            revision_id: None,
                            state: RetryPendingInputState::Pending,
                        },
                    );
                }
            }
            return Err(err);
        }
        // Reload `:meta` after `assert_roost_write_allowed`'s live pull so warm Roost sessions
        // never evaluate `isArchived` / `missingHistory` / `steerTurnStatuses` on stale local state.
        let Some(fresh_meta) = retry_session_meta(runtime, &ws, &sid, true).await? else {
            return terminal();
        };
        meta_fields = fresh_meta;
    } else if encrypted {
        check_encrypted_e2ee_write_gate(runtime, &ws).await?;
    }
    require_writable(runtime, &ws)?;

    let archived = meta_fields.get("isArchived").and_then(Value::as_bool) == Some(true);
    if archived && !is_roost {
        return Err(PortError::new(PortErrorKind::Conflict, "session_not_ready"));
    }

    if archived || meta_marks_missing_history(&meta_fields, &input_id) {
        return terminal();
    }

    let root_val = match read_session_doc_root_strict(runtime, &ns, &ws, &sid).await {
        Ok((_, root)) => root,
        Err(err) if is_roost && err.kind == PortErrorKind::NotFound => Value::Null,
        Err(err) => return Err(err),
    };
    if let Some(state) = Box::pin(super::owned_input::inspect(
        runtime,
        &ws,
        &ns,
        &sid,
        &meta_fields,
        &input_id,
        &params,
        &root_val,
    ))
    .await?
    {
        return Ok(state);
    }
    if is_roost {
        let state = retry_roost_pending_input(
            runtime,
            &ws,
            &ns,
            &sid,
            &session_coord,
            &input_id,
            encrypted,
        )
        .await?;
        return encode_result(
            "retryPendingInput",
            RetryPendingInputResult {
                revision_id: None,
                state,
            },
        );
    }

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
                revision_id: None,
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
                revision_id: None,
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
                revision_id: None,
                state: RetryPendingInputState::Settled,
            },
        );
    }
    if status == "processing" {
        session_coord.clear_uncertain_input(&sid, &input_id);
        return encode_result(
            "retryPendingInput",
            RetryPendingInputResult {
                revision_id: None,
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
                revision_id: None,
                state: RetryPendingInputState::Queued,
            },
        );
    }

    publish_send_meta_cas(runtime, &ws, &ns, &sid, &input_id, now_ms, true).await?;
    let machine_id = trimmed_str(meta_fields.get("machineId")).unwrap_or_default();
    if !machine_id.is_empty()
        && let (Some(user_id), Some(timestamp), Some(input_config)) = (
            trimmed_str(entry.get("userId")),
            trimmed_str(entry.get("timestamp")),
            entry.get("inputConfig").filter(|v| v.is_object()),
        )
        && let Ok(reply) = best_effort_feature_rpc(
            runtime,
            &ws,
            &machine_id,
            "session/dispatch-turn",
            json!({
                "sessionId": sid.0,
                "userTurnId": input_id,
                "userId": user_id,
                "timestamp": timestamp,
                "inputConfig": input_config,
            }),
        )
        .await
        && reply.get("accepted").and_then(Value::as_bool) == Some(true)
    {
        session_coord.mark_rpc_delivered(&sid, input_id);
        return encode_result(
            "retryPendingInput",
            RetryPendingInputResult {
                revision_id: None,
                state: RetryPendingInputState::Accepted,
            },
        );
    }

    session_coord.clear_uncertain_input(&sid, &input_id);
    drop(session_coord.refresh_session(&sid, false, true).await);
    encode_result(
        "retryPendingInput",
        RetryPendingInputResult {
            revision_id: None,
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
        let input_id = parsed.input_id.trim();
        session_coord.clear_steer_receipt(&sid, input_id);
        session_coord.clear_uncertain_input(&sid, input_id);
        session_coord.flush_session_now(&sid);
        // Never attach or pull a workspace for a local dismissal.
        if !input_id.is_empty()
            && runtime.is_workspace_attached_for_local_probe(&ws)
            && matches!(
                super::roost_access::resolve_e2ee_custody_state(
                    runtime.e2ee_engine().as_ref(),
                    &ws
                )
                .await,
                super::roost_access::CustodyVerdict::Plaintext
                    | super::roost_access::CustodyVerdict::Active(
                        crate::e2ee::E2eeStateV2::Unlocked { .. }
                    )
            )
            && let Some(ns) = session_coord.local_namespace_for_cleanup()
            && let Ok((_, fields)) = load_session_meta_fields_cas(runtime, &ws, &sid).await
            && is_roost_session(&fields)
        {
            let roost = ns.roost(crate::rooms::session_roost_id(&ws, &sid));
            match crate::roost_index_client::forget_unconfirmed_input(&roost, input_id, || {
                session_coord.in_flight_uploads_for(&sid)
            })
            .await
            {
                Ok(true) => drop(session_coord.refresh_session(&sid, false, true).await),
                Ok(false) => {}
                Err(err) => return Err(map_roost_read_error(runtime, &ws, err).await),
            }
        }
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
    let reject_meta = |err: &PortError| {
        map_pre_meta_create_err(
            "createSession",
            err,
            CreateSessionRejectReason::MetadataNotReady,
        )
    };
    if let Err(err) = pregate_workspace_write(runtime, ws_for_gate).await {
        return reject_meta(&err);
    }
    let (ws, ns, catalog_coord) = match resolve_s1_ctx(runtime, effective_workspace.clone()).await {
        Ok(ctx) => ctx,
        Err(err) => return reject_meta(&err),
    };
    let (_ws2, _ns2, session_coord) = match resolve_s2_ctx(runtime, effective_workspace).await {
        Ok(ctx) => ctx,
        Err(err) => return reject_meta(&err),
    };
    let user_id = match require_user_id(runtime, parsed.user_id.as_deref()).await {
        Ok(uid) => uid,
        Err(err) => return reject_meta(&err),
    };
    let snap = match catalog_coord
        .ensure_snapshot(!runtime.read_only_offline())
        .await
    {
        Ok(s) => s,
        Err(err) => return reject_meta(&err),
    };
    let security_mode = runtime.e2ee_engine().workspace_security_mode(&ws);
    let encrypted = matches!(security_mode, WorkspaceSecurityMode::Encrypted { .. });
    let machine_id = parsed.machine_id.trim().to_string();
    let agent_config_id = parsed.agent_config_id.trim().to_string();
    let online_roost_remote = parsed.prefer_roost == Some(true)
        && !runtime.read_only_offline()
        && runtime.namespace_has_remote(&ws);
    if online_roost_remote && !meta_already_pulled_strict {
        let meta_sid = SessionId(format!("meta-cap-{machine_id}"));
        if let Err(err) = super::roost_ops::pull_room_strict_bounded(
            runtime,
            &ns,
            &ws,
            &meta_sid,
            RoomKey::meta(),
            encrypted,
            super::roost_ops::ROOST_RECOVERY_PULL_TIMEOUT_MS,
            "meta_capability_sync_timeout",
        )
        .await
        {
            return reject_meta(&err);
        }
    }
    let scan = match scan_flock_room_all(runtime.repo_client(), &ws, RoomKey::meta()).await {
        Ok(s) => s,
        Err(err) => return reject_meta(&err),
    };
    let meta_rows = map_to_flock_rows(&scan.rows);

    let session_count = count_active_workspace_sessions(&meta_rows);
    if let Some(reason) =
        check_session_quota_reason(parsed.billing_entitlement.as_ref(), Some(session_count))
    {
        return create_rejected("createSession", Some(map_quota_reject(reason)));
    }

    let sid_raw = match parsed
        .session_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(explicit) if validate_uuid_like(explicit) => explicit.to_string(),
        Some(_) => return create_rejected("createSession", None),
        None => match random_uuid_v4() {
            Ok(id) => id,
            Err(_) => return create_rejected("createSession", None),
        },
    };
    let sid = SessionId(sid_raw.clone());
    let doc_id = session_doc_id(&sid);
    if is_doc_soft_deleted(&meta_rows, &doc_id) {
        return create_rejected("createSession", None);
    }
    if session_present(&meta_rows, &doc_id) {
        return encode_result(
            "createSession",
            CreateSessionResult::Unknown { session: None },
        );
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
        if let Err(err) = super::roost_ops::pull_room_strict_bounded(
            runtime,
            &ns,
            &ws,
            &mf_sid,
            mf_room,
            encrypted,
            super::roost_ops::ROOST_RECOVERY_PULL_TIMEOUT_MS,
            "meta_capability_sync_timeout",
        )
        .await
        {
            return map_pre_meta_create_err(
                "createSession",
                &err,
                CreateSessionRejectReason::MachineNotReady,
            );
        }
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
    let history_backend = resolve_new_session_history_backend_from_sources(
        capability_rows,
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
            json_set(&mut project, "useWorktree", json!(true))?;
            if let Some(branch) = parsed
                .branch
                .as_deref()
                .map(str::trim)
                .filter(|b| !b.is_empty())
            {
                json_set(&mut project, "branch", json!(branch))?;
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
        && validate_config_option_values(opts).is_err()
    {
        return create_rejected("createSession", None);
    }
    let Ok(attachments) = normalize_and_validate_attachments(
        parsed.attachment_blocks.as_deref(),
        parsed.attachments.as_deref(),
        parsed.images.as_deref(),
        parsed.files.as_deref(),
    ) else {
        return create_rejected("createSession", None);
    };

    let quotes = parsed.quotes.clone().unwrap_or_default();
    let local_project = project_obj
        .as_ref()
        .filter(|p| json_get(p, "kind") == "local")
        .and_then(|p| trimmed_str(p.get("localProjectId")));
    let expanded_prompt = match super::collab::expand_turn_references(
        runtime,
        &ws,
        &ns,
        &raw_prompt,
        Some(machine_id.as_str()),
        local_project.as_deref(),
    )
    .await
    {
        Ok(p) => p,
        Err(err) => return reject_meta(&err),
    };
    let (composed_text, spans) = append_message_quotes(expanded_prompt.trim(), Vec::new(), &quotes);
    let has_initial_turn = !composed_text.is_empty() || !attachments.is_empty();

    let now_ms = now_epoch_ms(runtime);
    let iso = now_iso(now_ms);
    let initial_turn_id = if has_initial_turn {
        match parsed
            .turn_id
            .as_deref()
            .or(parsed.id.as_deref())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
            .map_or_else(random_uuid_v4, Ok)
        {
            Ok(id) => Some(id),
            Err(_) => return create_rejected("createSession", None),
        }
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
        Some(_) => match super::collab::session_mcp_selection(
            runtime,
            &ws,
            &meta_kv,
            &[],
            None,
            parsed.mcp_server_ids.clone(),
        )
        .await
        {
            Ok(ids) => ids,
            Err(err) => return reject_meta(&err),
        },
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
            steer_target: None,
            owned_request: None,
            owned_revision: None,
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
        let raw_cfg =
            build_turn_input_config(&meta_kv, &send_proxy, &composed_text, &spans, &attachments);
        let input_cfg = normalize_roost_input_config(&raw_cfg, &composed_text, &meta_kv);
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
    if let (Some(item), Some(tid)) = (initial_mq_item.as_mut(), initial_turn_id.as_deref()) {
        let intent = match sign_member_turn(
            runtime,
            &ws,
            &machine_id,
            &sid,
            tid,
            json_get(item, "acpSessionConfig"),
        )
        .await
        {
            Ok(i) => i,
            Err(err) => return reject_meta(&err),
        };
        if encrypted && intent.is_none() {
            return create_rejected("createSession", None);
        }
        if let Some(intent) = intent {
            item["e2eeIntent"] = json!(intent);
        }
    }

    let created = CreatedSession {
        id: sid.0.clone(),
        machine_id: machine_id.clone(),
        title,
        status: "idle".to_string(),
        archived: false,
        pinned: false,
        project_id,
        parent_session_id: tab_owner
            .as_ref()
            .map(|(owner, _)| owner.clone())
            .or_else(|| trimmed_str(parsed.parent_session_id.clone().map(Value::String).as_ref())),
        created_at: iso.clone(),
        cli_type: Some(cli_type),
        agent_type: Some(agent_type),
    };

    if let Err(err) = init_new_session_doc_cas(
        &doc,
        ReadMode::LocalOnly,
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
        if is_roost_backend {
            None
        } else {
            initial_turn_id
                .as_deref()
                .map(|tid| (tid, user_id.as_str()))
        },
    )
    .await
    {
        return reject_meta(&err);
    }

    let remote_configured = session_coord.is_remote_configured();
    let create_unknown = |sess: Option<CreatedSession>| {
        encode_result(
            "createSession",
            CreateSessionResult::Unknown { session: sess },
        )
    };

    // 1b. For Roost sessions with an initial prompt, persist `humanInputReceipts`, atomically
    //     write and seal the Roost `primary` turn, and confirm upload BEFORE publishing `:meta`.
    //     For Loro / promptless sessions, confirm `:s:<sid>` upload before publishing `:meta`.
    let mut initial_turn_dispatch: Option<(String, Value)> = None;
    if is_roost_backend
        && let (Some(item), Some(tid)) = (initial_mq_item.as_ref(), initial_turn_id.as_deref())
    {
        match Box::pin(write_and_sync_roost_initial_turn(
            runtime,
            &ws,
            &ns,
            &sid,
            &doc,
            &session_coord,
            remote_configured,
            &machine_id,
            tid,
            &user_id,
            now_ms,
            &iso,
            &composed_text,
            json_get(item, "acpSessionConfig"),
            trimmed_str(item.get("e2eeIntent")),
            &meta_kv,
        ))
        .await
        {
            Ok(RoostInitialTurnWriteOutcome::Confirmed { normalized_cfg }) => {
                meta_map.push(("messageQueueUpdatedAt", json!(now_ms)));
                meta_map.push(("latestUserMsgId", json!(tid)));
                initial_turn_dispatch = Some((tid.to_string(), normalized_cfg));
            }
            Ok(RoostInitialTurnWriteOutcome::Unconfirmed) => return create_unknown(Some(created)),
            Err(err) => return reject_meta(&err),
        }
    } else {
        let doc_upload = confirm_room_upload_bounded(
            runtime,
            &ns,
            &ws,
            &sid,
            &[RoomKey::doc(session_doc_id(&sid))],
            remote_configured,
            ROOST_UPLOAD_ACK_TIMEOUT_MS,
        )
        .await;
        if doc_upload != RoostUploadOutcome::Confirmed {
            if initial_turn_id.is_none() {
                let reason = matches!(doc_upload, RoostUploadOutcome::OfflineOrTimeout { .. })
                    .then_some(CreateSessionRejectReason::MetadataNotReady);
                return create_rejected("createSession", reason);
            }
            return create_unknown(Some(created));
        }
        if let (Some(item), Some(tid)) = (initial_mq_item.as_ref(), initial_turn_id.as_deref()) {
            initial_turn_dispatch = Some((
                tid.to_string(),
                item.get("acpSessionConfig").cloned().unwrap_or(Value::Null),
            ));
        }
    }

    // 2. Atomically publish Meta Flock entry (`["e", "session-{sid}"] = true`, `["m", "session-{sid}", ...]`).
    let mut wire_fields = Vec::with_capacity(meta_map.len());
    for (k, v) in &meta_map {
        match wire_value_from_json(v) {
            Ok(wv) => wire_fields.push(((*k).to_string(), wv)),
            Err(_) if initial_turn_id.is_some() => return create_unknown(Some(created)),
            Err(_) => return create_rejected("createSession", None),
        }
    }
    let mut meta_written = false;
    for _attempt in 0..S3_S4_CAS_RETRIES {
        let (room_tx_id, latest_rows) = match load_meta_docs_cas(runtime, &ws, &[&doc_id]).await {
            Ok(s) => s,
            Err(_) if initial_turn_id.is_some() => return create_unknown(Some(created)),
            Err(err) => return reject_meta(&err),
        };
        if is_doc_soft_deleted(&latest_rows, &doc_id) {
            return create_rejected("createSession", None);
        }
        if session_present(&latest_rows, &doc_id) {
            return create_unknown(Some(created));
        }
        let ops = upsert_doc(&doc_id, wire_fields.clone(), std::iter::empty::<String>());
        let pre = WritePrecondition::Cas {
            expected_room_tx_id: room_tx_id,
        };
        match ns.meta().batch(ops, Some(pre)).await {
            Ok(_) => {
                meta_written = true;
                break;
            }
            Err(err) if is_precondition_failed(&err) => continue,
            Err(_) if initial_turn_id.is_some() => return create_unknown(Some(created)),
            Err(err) => return reject_meta(&map_client_err(err)),
        }
    }
    if !meta_written {
        return if initial_turn_id.is_some() {
            create_unknown(Some(created))
        } else {
            create_rejected("createSession", None)
        };
    }

    let mut initial_rpc_delivered_tid: Option<String> = None;
    let meta_upload = if let Some((tid, input_cfg)) = initial_turn_dispatch {
        let (outcome, accepted) = dispatch_roost_initial_turn_rpc(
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
        if accepted {
            initial_rpc_delivered_tid = Some(tid);
        }
        outcome
    } else {
        confirm_room_upload_bounded(
            runtime,
            &ns,
            &ws,
            &sid,
            &[RoomKey::meta()],
            remote_configured,
            ROOST_UPLOAD_ACK_TIMEOUT_MS,
        )
        .await
    };

    // 3. Flush catalog projection & immediately open/subscribe to the new session.
    drop(catalog_coord.flush_after_mutation().await);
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
    if let Some(tid) = initial_rpc_delivered_tid {
        session_coord.mark_rpc_delivered(&sid, tid);
    }
    if let Some(ref tid) = initial_turn_id {
        if meta_upload == RoostUploadOutcome::Confirmed {
            session_coord.clear_uncertain_input(&sid, tid);
        } else {
            session_coord.mark_uncertain_input(&sid, tid.clone());
        }
    }

    let result = if meta_upload == RoostUploadOutcome::Confirmed {
        CreateSessionResult::Created { session: created }
    } else {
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
    let reject_tab = |err: &PortError| {
        map_pre_meta_create_err(
            "createTab",
            err,
            CreateSessionRejectReason::MetadataNotReady,
        )
    };
    if let Err(err) = pregate_workspace_write(runtime, ws_for_gate).await {
        return reject_tab(&err);
    }
    let (ws, ns, catalog_coord) = match resolve_s1_ctx(runtime, effective_workspace.clone()).await {
        Ok(ctx) => ctx,
        Err(err) => return reject_tab(&err),
    };
    if let Err(err) = catalog_coord
        .ensure_snapshot(!runtime.read_only_offline())
        .await
    {
        return reject_tab(&err);
    }
    let mut meta_already_pulled_strict = false;
    if parsed.prefer_roost == Some(true)
        && !runtime.read_only_offline()
        && runtime.namespace_has_remote(&ws)
    {
        let security_mode = runtime.e2ee_engine().workspace_security_mode(&ws);
        let encrypted = matches!(security_mode, WorkspaceSecurityMode::Encrypted { .. });
        let parent_trimmed = parsed.parent_session_id.trim();
        let meta_sid = SessionId(format!("meta-cap-tab-{parent_trimmed}"));
        if let Err(err) = super::roost_ops::pull_room_strict_bounded(
            runtime,
            &ns,
            &ws,
            &meta_sid,
            RoomKey::meta(),
            encrypted,
            super::roost_ops::ROOST_RECOVERY_PULL_TIMEOUT_MS,
            "meta_capability_sync_timeout",
        )
        .await
        {
            return reject_tab(&err);
        }
        meta_already_pulled_strict = true;
    }
    let scan = match scan_flock_room_all(runtime.repo_client(), &ws, RoomKey::meta()).await {
        Ok(s) => s,
        Err(err) => return reject_tab(&err),
    };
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
    let parsed: ControlTurnParams = decode_params("controlTurn", params.clone())?;
    let sid = validate_non_empty_session_id(&parsed.session_id)?;
    let Some(ref ws_for_gate) = effective_workspace else {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "invalid_params: workspaceId is required",
        ));
    };
    pregate_workspace_write(runtime, ws_for_gate).await?;

    let (ws, ns, catalog_coord) = resolve_s1_ctx(runtime, effective_workspace.clone()).await?;
    let (_ws2, _ns2, session_coord) = resolve_s2_ctx(runtime, effective_workspace).await?;

    let (_meta_tx, mut meta_fields) = load_session_meta_for_write(runtime, &ws, &sid).await?;
    let is_roost = is_roost_session(&meta_fields);
    if is_roost {
        let prev_machine_id = trimmed_str(meta_fields.get("machineId"));
        assert_roost_write_allowed(runtime, &ws, &meta_fields, None).await?;
        // The capability check pulls metadata. A tombstone or failed scan invalidates
        // the cached target before we prepare a replacement or contact the machine.
        let (_, refreshed) = load_session_meta_fields_cas(runtime, &ws, &sid).await?;
        meta_fields = refreshed;
        let owner = trimmed_str(meta_fields.get("machineId"));
        if owner != prev_machine_id {
            assert_roost_write_allowed(runtime, &ws, &meta_fields, None).await?;
            let (_, verified) = load_session_meta_fields_cas(runtime, &ws, &sid).await?;
            if trimmed_str(verified.get("machineId")) != owner {
                return Err(PortError::new(
                    PortErrorKind::Conflict,
                    "session_owner_changed",
                ));
            }
            meta_fields = verified;
        }
        if !is_roost_session(&meta_fields) {
            return Err(PortError::new(PortErrorKind::Conflict, "session_not_ready"));
        }
    } else if is_encrypted_workspace(runtime, &ws) {
        check_encrypted_e2ee_write_gate(runtime, &ws).await?;
    }
    require_writable(runtime, &ws)?;
    if meta_fields.get("isArchived").and_then(Value::as_bool) == Some(true) {
        return Err(PortError::new(PortErrorKind::Conflict, "session_archived"));
    }

    let doc = session_doc(&ns, &sid);
    let mode = read_mode(runtime);
    let (control_tx, root_val) = match read_session_doc_root_strict(runtime, &ns, &ws, &sid).await {
        Ok(pair) => pair,
        Err(err)
            if parsed.action != ControlTurnAction::Steer
                && err.kind == PortErrorKind::Unavailable =>
        {
            read_session_doc_root(&doc, ReadMode::LocalOnly).await?
        }
        Err(err) => return Err(err),
    };
    if parsed.action == ControlTurnAction::Steer
        && let Some(result) = Box::pin(super::owned_input::steer(
            runtime,
            &ws,
            &sid,
            &meta_fields,
            &root_val,
            &parsed,
            &params,
        ))
        .await?
    {
        return Ok(result);
    }
    let (tracked_synced, tracked_roost) = session_coord
        .session_remote_synced_snapshot(&sid)
        .unwrap_or_default();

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
    if parsed.action == ControlTurnAction::Steer && parsed.interrupt == Some(true) {
        let current = find_active_assistant_turn_id(Some(&root_val), &effective_roost, &roost_opts);
        let out = if is_roost {
            super::roost_steer::steer_roost_interrupt(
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
                current.as_deref(),
            )
            .await?
        } else {
            super::steer::interrupt_queued_input(
                runtime,
                &ws,
                &ns,
                &sid,
                &doc,
                control_tx,
                &root_val,
                &meta_fields,
                &parsed,
                current.as_deref(),
            )
            .await?
        };
        drop(session_coord.refresh_session(&sid, false, true).await);
        return encode_result("controlTurn", out);
    }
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
        let out = if is_roost {
            let current =
                find_active_assistant_turn_id(Some(&root_val), &effective_roost, &roost_opts);
            super::roost_steer::steer_roost_queued_input(
                runtime,
                &ws,
                &ns,
                &sid,
                &doc,
                &root_val,
                &meta_fields,
                &session_coord,
                &parsed,
                current.as_deref(),
            )
            .await?
        } else {
            steer_queued_input(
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
            .await?
        };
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
    let mut cancel_doc_written = false;
    for _attempt in 0..S3_S4_CAS_RETRIES {
        let (room_tx_id, _cur) = read_session_doc_root(&doc, mode).await?;
        let ops = vec![json!({
            "op": "set",
            "path": ["cancelRequest"],
            "value": cancel_req_val.clone(),
        })];
        if (apply_doc_patch_cas(&doc, ops, room_tx_id).await?).is_ok() {
            cancel_doc_written = true;
            if let Ok((_, fresh)) = read_session_doc_root(&doc, mode).await {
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

    let cancel_marker = format!("cancel-request:{request_id}");
    let doc_id = session_doc_id(&sid);
    let mut cancel_meta_written = false;
    for _attempt in 0..S3_S4_CAS_RETRIES {
        let (room_tx_id, _fields) = load_session_meta_fields_cas(runtime, &ws, &sid).await?;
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
            json_set(&mut wake, "cancelId", json!(request_id))?;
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

    let (ws, ns, catalog_coord) = resolve_s1_ctx(runtime, effective_workspace.clone()).await?;
    let (_ws2, _ns2, session_coord) = resolve_s2_ctx(runtime, effective_workspace).await?;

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
            json_set(&mut outcome, "e2eeIntent", json!(intent))?;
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
            let items = history
                .get(h_idx)
                .and_then(|row| row.get("items"))
                .and_then(Value::as_array)
                .map(Vec::as_slice)
                .unwrap_or(&[]);
            let cur_item = items.get(i_idx).unwrap_or(&Value::Null);
            let prompt_item = if is_standalone {
                merge_standalone_permission_prompt_item(items, cur_item)
            } else {
                cur_item.clone()
            };
            let signed = sign_outcome(&prompt_item, outcome_val).await?;
            json_set(&mut answered, "outcome", signed)?;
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
