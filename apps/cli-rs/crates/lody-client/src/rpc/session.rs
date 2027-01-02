//! Wave S4 lifecycle/tree handlers: `setCollaborationStopped`, `forkSession`,
//! `editSession`, `generateSessionTitle`, `setParentConversation`,
//! `setSessionOwner`, and `setTabClosed`.

use std::collections::{BTreeMap, BTreeSet};

use lody_mobile_projection::{
    CatalogLabels, CloseSessionParams, EditSessionParams, EditSessionResult, EnsureSessionParams,
    ForkSessionAction, ForkSessionConfirmationReason, ForkSessionDestination, ForkSessionParams,
    ForkSessionRejectReason, ForkSessionResult, ForkWorktreeStatus, GenerateSessionTitleErrorCode,
    GenerateSessionTitleParams, GenerateSessionTitleResult, ItemDetailParams,
    LoadOlderSessionParams, OpenSessionParams, ReleaseReserveParams,
    RestoreSessionSubscriptionsParams, SessionLiveStatusParams, SetCollaborationStoppedParams,
    SetParentConversationParams, SetSessionOwnerParams, SetTabClosedParams,
    StatusViewCommandResult, build_replacement_input, decode_generate_session_title_reply,
    doc_fields_from_meta, editable_user_turn, extract_edit_attachments,
    extract_edit_text_and_quotes, fork_turn_reject_reason, fork_worktree_availability,
    map_fork_error_code, project_rows, session_present, supports_session_title_regeneration,
    validate_set_parent_conversation, validate_uuid_like,
};
use lody_ports::{
    MachineId, PortError, PortErrorKind, PortResult, SessionId, WorkspaceId, WorkspaceSecurityMode,
};
use loro_repo_client::loro_repo_types::RoomKey;
use loro_repo_client::loro_repo_types::repo_meta::set_doc_meta_field;
use serde_json::{Value, json};
use std::sync::Arc;

use super::roost_access::{
    RoostReadSync, assert_roost_write_allowed, check_encrypted_e2ee_write_gate,
    check_workspace_e2ee_read_pregate, find_latest_roost_user_turn, find_roost_turn_by_id,
    is_roost_session, pregate_workspace_write, read_roost_tail_for_edit,
    read_session_doc_root_strict, roost_read_sync,
};
use super::roost_ops::{
    FoundRoostNotice, confirm_roost_notice_upload, find_roost_notice_in_stream,
    map_roost_read_error, roost_stream_has_pending_outbox_or_block, write_roost_notice_meta,
};
use super::roost_upload_confirm::{RoostUploadOutcome, confirm_room_upload_bounded};
use super::roost_write::ROOST_UPLOAD_ACK_TIMEOUT_MS;
use super::settings::{
    ScheduleDocument, ScheduleSave, canonical_schedule, read_schedule_document, registry_get,
    save_schedule, schedule_machine, schedule_project_ref, schedule_trigger_of, text_of,
};
use super::turns::load_session_meta_for_write;
use super::turns_helpers::resolve_turn_quota_reason;
use super::{
    S3_S4_CAS_RETRIES, batch_session_meta_cas, best_effort_feature_rpc, decode_params,
    encode_result, load_meta_docs_cas, load_session_meta_fields_strict, now_epoch_ms, now_iso,
    read_machine_acp_capability, read_machine_doc_fields, require_user_id, require_writable,
    resolve_s1_ctx, resolve_s2_ctx, trimmed_str, upsert_meta_fields_cas,
    validate_non_empty_session_id,
};
use crate::catalog_sync::{map_to_flock_rows, scan_flock_room_all};
use crate::error::map_client_err;
use crate::port::WorkspaceRolePolicy;
use crate::rooms::{schedule_doc_id, schedule_registry_flock_id, workspace_flock_id};
use crate::rooms::{session_doc_id, wire_value_from_json};
use crate::runtime::LodyClientRuntime;
use crate::session_sync::WorkspaceSessionCoordinator;
use crate::util::random_uuid_v4;

pub(super) async fn handle_set_collaboration_stopped(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let parsed: SetCollaborationStoppedParams = decode_params("setCollaborationStopped", params)?;
    let sid = validate_non_empty_session_id(&parsed.session_id)?;
    let Some(ref ws_for_gate) = effective_workspace else {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "invalid_params: workspaceId is required",
        ));
    };
    pregate_workspace_write(runtime, ws_for_gate).await?;
    let (ws, ns, catalog_coord) = resolve_s1_ctx(runtime, effective_workspace).await?;
    let snap = catalog_coord
        .ensure_snapshot(!runtime.read_only_offline())
        .await?;

    for _attempt in 0..S3_S4_CAS_RETRIES {
        let scan = scan_flock_room_all(runtime.repo_client(), &ws, RoomKey::meta()).await?;
        let meta_rows = map_to_flock_rows(&scan.rows);
        let root_doc_id = session_doc_id(&sid);
        if !session_present(&meta_rows, &root_doc_id) {
            return Err(PortError::new(
                PortErrorKind::NotFound,
                format!("session_not_found: {}", sid.0),
            ));
        }

        let tree_ids = collect_conversation_tree_ids(&meta_rows, &sid.0);
        let mut machines = BTreeSet::new();
        for id in &tree_ids {
            let fields: BTreeMap<String, Value> =
                doc_fields_from_meta(&meta_rows, &format!("session-{id}"))
                    .into_iter()
                    .collect();
            let Some(mid) = trimmed_str(fields.get("machineId")) else {
                return Err(PortError::new(
                    PortErrorKind::CapabilityUnavailable,
                    "collaboration_control_unsupported",
                ));
            };
            machines.insert(mid);
        }

        for machine_id in &machines {
            let mfields = match read_machine_doc_fields(runtime, &ws, machine_id).await {
                Some(f) => Some(f),
                None => snap.machine_rows.get(machine_id).map(|rows| {
                    doc_fields_from_meta(rows, &format!("machine-{machine_id}"))
                        .into_iter()
                        .collect()
                }),
            };
            let version = mfields
                .as_ref()
                .and_then(|f| f.get("protocolCapabilities"))
                .and_then(|c| c.get("sessionCollaborationControl"))
                .and_then(Value::as_u64)
                .unwrap_or(0);
            if version < 1 {
                return Err(PortError::new(
                    PortErrorKind::CapabilityUnavailable,
                    "collaboration_control_unsupported",
                ));
            }
        }

        let mut ops = Vec::with_capacity(tree_ids.len());
        for id in &tree_ids {
            ops.push(set_doc_meta_field(
                format!("session-{id}"),
                "collaborationStopped",
                wire_value_from_json(&Value::Bool(parsed.stopped))?,
            ));
        }
        if (batch_session_meta_cas(&ns, scan.room_tx_id, ops).await?).is_ok() {
            catalog_coord.flush_after_mutation().await?;
            return Ok(json!({}));
        }
    }

    Err(PortError::new(
        PortErrorKind::Conflict,
        "setCollaborationStopped conflicted after CAS retries",
    ))
}

pub(super) async fn handle_fork_session(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let parsed: ForkSessionParams = decode_params("forkSession", params)?;
    let sid = validate_non_empty_session_id(&parsed.source_session_id)?;
    let Some(ref ws_for_gate) = effective_workspace else {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "invalid_params: workspaceId is required",
        ));
    };
    if parsed.action == ForkSessionAction::Read {
        check_workspace_e2ee_read_pregate(runtime, ws_for_gate).await?;
    } else {
        pregate_workspace_write(runtime, ws_for_gate).await?;
    }
    let (ws, ns, catalog_coord) = resolve_s1_ctx(runtime, effective_workspace.clone()).await?;
    let (_ws2, _ns2, session_coord) = resolve_s2_ctx(runtime, effective_workspace).await?;
    let snap = catalog_coord
        .ensure_snapshot(!runtime.read_only_offline())
        .await?;

    let (_, meta_fields) = match load_session_meta_fields_strict(runtime, &ws, &sid).await {
        Ok(res) => res,
        Err(err) if err.kind == PortErrorKind::NotFound => {
            return encode_result(
                "forkSession",
                ForkSessionResult::Rejected {
                    reason: Some(ForkSessionRejectReason::NotReady),
                },
            );
        }
        Err(err) => return Err(err),
    };

    let is_roost = is_roost_session(&meta_fields);
    if parsed.action != ForkSessionAction::Read && is_roost {
        assert_roost_write_allowed(runtime, &ws, &meta_fields, None).await?;
    }

    let machine_id = trimmed_str(meta_fields.get("machineId"));
    let machine_fields = match machine_id.as_deref() {
        Some(mid) => match read_machine_doc_fields(runtime, &ws, mid).await {
            Some(f) => Some(f),
            None => snap.machine_rows.get(mid).map(|rows| {
                doc_fields_from_meta(rows, &format!("machine-{mid}"))
                    .into_iter()
                    .collect()
            }),
        },
        None => None,
    };
    let agent_config_id = trimmed_str(meta_fields.get("agentConfigId"));
    let capability = match (machine_id.as_deref(), agent_config_id.as_deref()) {
        (Some(mid), Some(cid)) => {
            read_machine_acp_capability(runtime, &ws, mid, cid, snap.machine_rows.get(mid)).await
        }
        _ => None,
    }
    .or_else(|| {
        machine_fields
            .as_ref()
            .and_then(|f| f.get("protocolCapabilities"))
            .cloned()
    });
    let machine_ready = machine_id
        .as_deref()
        .is_some_and(|mid| snap.presence.online_machine_ids.iter().any(|id| id == mid));

    let history: Option<Vec<Value>> = if is_roost {
        let encrypted = matches!(
            runtime.e2ee_engine().workspace_security_mode(&ws),
            WorkspaceSecurityMode::Encrypted { .. }
        );
        if encrypted {
            session_coord.ensure_local_owner_hex().await;
        }
        let local_owner_hex = session_coord.roost_projection_options().local_owner_hex;
        match find_roost_turn_by_id(
            &ns,
            &ws,
            &sid,
            parsed.source_turn_id.trim(),
            roost_read_sync(runtime, &ws),
            encrypted,
            local_owner_hex,
        )
        .await
        {
            Ok(Some(projected)) => Some(vec![projected.entry]),
            Ok(None) => Some(Vec::new()),
            Err(err) => return Err(map_roost_read_error(runtime, &ws, err).await),
        }
    } else {
        let (_tx_id, root_val) = read_session_doc_root_strict(runtime, &ns, &ws, &sid).await?;
        Some(
            root_val
                .get("history")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default(),
        )
    };

    let read_only = runtime.read_only_offline()
        || runtime.role_policy_for(&ws) == WorkspaceRolePolicy::ReadOnlyRole;
    if let Some(reason) = fork_turn_reject_reason(
        history.as_deref(),
        Some(&meta_fields),
        capability.as_ref(),
        parsed.source_turn_id.trim(),
        read_only,
        machine_ready,
    ) {
        return encode_result(
            "forkSession",
            ForkSessionResult::Rejected {
                reason: Some(reason),
            },
        );
    }

    let local_project_id = meta_fields
        .get("project")
        .and_then(|p| p.get("localProjectId"))
        .and_then(Value::as_str)
        .map(ToOwned::to_owned);
    let local_project = match (machine_fields.as_ref(), local_project_id.as_deref()) {
        (Some(mf), Some(pid)) => mf
            .get("localProjects")
            .and_then(Value::as_array)
            .and_then(|arr| {
                arr.iter()
                    .find(|p| p.get("id").and_then(Value::as_str) == Some(pid))
            })
            .cloned(),
        _ => None,
    };

    let mut worktree_status = fork_worktree_availability(
        Some(&meta_fields),
        capability.as_ref(),
        local_project.as_ref(),
    );
    if worktree_status == ForkWorktreeStatus::ProbeLocalGit
        && let (Some(mid), Some(pid)) = (machine_id.as_deref(), local_project_id.as_deref())
        && let Ok(probe) = best_effort_feature_rpc(
            runtime,
            &ws,
            mid,
            "local-project/git-state",
            json!({ "localProjectId": pid, "requestedByUserId": require_user_id(runtime,None).await? }),
        )
        .await
    {
        worktree_status = if probe.get("success").unwrap_or(&serde_json::Value::Null) == true && probe.get("state").and_then(|v| v.get("git")).unwrap_or(&serde_json::Value::Null) == true && probe.get("localProjectId").unwrap_or(&serde_json::Value::Null) == &pid && probe.get("machineId").unwrap_or(&serde_json::Value::Null) == &mid && probe.get("workspaceId").unwrap_or(&serde_json::Value::Null) == &ws.0 {
            ForkWorktreeStatus::Available
        } else {
            ForkWorktreeStatus::Unavailable
        };
    }

    if parsed.action == ForkSessionAction::Read {
        return encode_result(
            "forkSession",
            ForkSessionResult::Ready {
                worktree_available: Some(worktree_status == ForkWorktreeStatus::Available),
            },
        );
    }

    require_writable(runtime, &ws)?;
    let destination = parsed.destination.unwrap_or(ForkSessionDestination::Shared);
    if destination == ForkSessionDestination::NewWorktree
        && worktree_status != ForkWorktreeStatus::Available
    {
        return encode_result(
            "forkSession",
            ForkSessionResult::Rejected {
                reason: Some(ForkSessionRejectReason::WorktreeUnavailable),
            },
        );
    }

    let target_session_id = match parsed
        .target_session_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(explicit) => {
            if !validate_uuid_like(explicit) {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "invalid_session: targetSessionId must be a valid UUID",
                ));
            }
            explicit.to_string()
        }
        None => random_uuid_v4()?,
    };

    let mid = machine_id.ok_or_else(|| {
        PortError::new(PortErrorKind::CapabilityUnavailable, "machine_unavailable")
    })?;
    let user_id = require_user_id(runtime, None).await?;
    let rpc_payload = json!({
        "sourceSessionId": sid.0,
        "sourceTurnId": parsed.source_turn_id.trim(),
        "targetSessionId": target_session_id,
        "requestedByUserId": user_id,
        "targetContext": match destination {
            ForkSessionDestination::Shared => json!({"kind":"shared"}),
            ForkSessionDestination::NewWorktree if parsed.acknowledge_dirty_source == Some(true) => json!({"kind":"new-worktree","acknowledgeDirtySource":true}),
            ForkSessionDestination::NewWorktree => json!({"kind":"new-worktree"}),
        },
    });

    match best_effort_feature_rpc(runtime, &ws, &mid, "session/fork", rpc_payload).await {
        Ok(reply) => {
            if reply.get("disposition").unwrap_or(&serde_json::Value::Null)
                == "confirmation-required"
                || reply.get("confirmationRequired").and_then(Value::as_bool) == Some(true)
                || reply.get("state").and_then(Value::as_str) == Some("confirmation_required")
            {
                return encode_result(
                    "forkSession",
                    ForkSessionResult::ConfirmationRequired {
                        reason: ForkSessionConfirmationReason::SourceWorktreeDirty,
                    },
                );
            }
            if reply.get("success").unwrap_or(&serde_json::Value::Null) != true
                || reply
                    .get("sourceSessionId")
                    .unwrap_or(&serde_json::Value::Null)
                    != &sid.0
                || reply
                    .get("targetSessionId")
                    .unwrap_or(&serde_json::Value::Null)
                    != &target_session_id
                || reply.get("error").is_some()
            {
                let code = reply
                    .get("error")
                    .and_then(|e| e.get("code"))
                    .and_then(Value::as_str)
                    .or_else(|| reply.get("code").and_then(Value::as_str));
                let reason = map_fork_error_code(code, destination);
                return encode_result("forkSession", ForkSessionResult::Rejected { reason });
            }
            catalog_coord.flush_after_mutation().await?;
            encode_result("forkSession", ForkSessionResult::Created)
        }
        Err(_) => encode_result("forkSession", ForkSessionResult::Unknown),
    }
}

pub(super) async fn handle_edit_session(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let parsed: EditSessionParams = decode_params("editSession", params)?;
    let sid = validate_non_empty_session_id(parsed.session_id())?;
    let Some(ws_for_gate) = effective_workspace.clone() else {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "invalid_params: workspaceId is required",
        ));
    };
    // Both `Read` and `Send` run the workspace write pre-gate and return structured `NotSent`
    // so read-only/locked/revoked/upgrade-required workspaces never enter edit mode (`REQ-WRITE-24`).
    if let Err(err) = pregate_workspace_write(runtime, &ws_for_gate).await {
        return encode_result(
            "editSession",
            EditSessionResult::NotSent {
                reason: err.message,
            },
        );
    }
    let (ws, ns, catalog_coord) = resolve_s1_ctx(runtime, effective_workspace.clone()).await?;
    let (_ws2, _ns2, session_coord) = resolve_s2_ctx(runtime, effective_workspace).await?;
    let encrypted = matches!(
        runtime.e2ee_engine().workspace_security_mode(&ws),
        WorkspaceSecurityMode::Encrypted { .. }
    );

    let (_meta_tx, meta_fields) = match load_session_meta_for_write(runtime, &ws, &sid).await {
        Ok(loaded) => loaded,
        Err(err)
            if matches!(
                err.kind,
                PortErrorKind::Forbidden | PortErrorKind::CapabilityUnavailable
            ) =>
        {
            return encode_result(
                "editSession",
                EditSessionResult::NotSent {
                    reason: err.message,
                },
            );
        }
        Err(err) => return Err(err),
    };
    let is_roost = is_roost_session(&meta_fields);
    if is_roost {
        if let Err(err) = assert_roost_write_allowed(runtime, &ws, &meta_fields, None).await {
            return encode_result(
                "editSession",
                EditSessionResult::NotSent {
                    reason: err.message,
                },
            );
        }
    } else if encrypted && let Err(err) = check_encrypted_e2ee_write_gate(runtime, &ws).await {
        return encode_result(
            "editSession",
            EditSessionResult::NotSent {
                reason: err.message,
            },
        );
    }
    if let Err(err) = require_writable(runtime, &ws) {
        return encode_result(
            "editSession",
            EditSessionResult::NotSent {
                reason: err.message,
            },
        );
    }

    if meta_fields.get("isArchived").and_then(Value::as_bool) == Some(true) {
        return Err(PortError::new(PortErrorKind::Conflict, "session_archived"));
    }

    let snap = catalog_coord
        .ensure_snapshot(!runtime.read_only_offline())
        .await?;
    let capability = match (
        trimmed_str(meta_fields.get("machineId")),
        trimmed_str(meta_fields.get("agentConfigId")),
    ) {
        (Some(mid), Some(cid)) => {
            read_machine_acp_capability(runtime, &ws, &mid, &cid, snap.machine_rows.get(&mid)).await
        }
        _ => None,
    };

    let root_val = if is_roost {
        Value::Null
    } else {
        match read_session_doc_root_strict(runtime, &ns, &ws, &sid).await {
            Ok((_, root)) => root,
            Err(err) => return Err(err),
        }
    };

    let mut effective_meta = meta_fields.clone();
    let history = if is_roost {
        if encrypted {
            session_coord.ensure_local_owner_hex().await;
        }
        let local_owner_hex = session_coord.roost_projection_options().local_owner_hex;
        let mut roost_pulled = false;
        // `EditSessionParams::Send` idempotency lookup uses `find_roost_turn_by_id` ONLY on `id`.
        if let EditSessionParams::Send {
            ref expected_user_turn_id,
            id: Some(ref req_id_raw),
            ..
        } = parsed
        {
            let req_id = req_id_raw.trim();
            if !req_id.is_empty() && req_id != expected_user_turn_id.trim() {
                match find_roost_turn_by_id(
                    &ns,
                    &ws,
                    &sid,
                    req_id,
                    roost_read_sync(runtime, &ws),
                    encrypted,
                    local_owner_hex.clone(),
                )
                .await
                {
                    Ok(Some(_)) => {
                        session_coord.mark_rpc_delivered(&sid, req_id.to_owned());
                        return encode_result(
                            "editSession",
                            EditSessionResult::Accepted {
                                id: req_id.to_string(),
                            },
                        );
                    }
                    Ok(None) => {
                        roost_pulled = true;
                    }
                    Err(err) => {
                        let mapped = map_roost_read_error(runtime, &ws, err).await;
                        let reason = if matches!(
                            mapped.kind,
                            PortErrorKind::Forbidden | PortErrorKind::CapabilityUnavailable
                        ) {
                            mapped.message
                        } else {
                            "session_not_ready".to_string()
                        };
                        return encode_result("editSession", EditSessionResult::NotSent { reason });
                    }
                }
            }
        }
        // Full-stream index scan for the latest user turn, its preceding user/assistant turn,
        // and the latest `"goal"` item across the stream (`REQ-CONS-06`).
        let tail_sync = if roost_pulled {
            RoostReadSync::LocalOnly
        } else {
            roost_read_sync(runtime, &ws)
        };
        let edit_ctx =
            match read_roost_tail_for_edit(&ns, &ws, &sid, tail_sync, encrypted, local_owner_hex)
                .await
            {
                Ok(ctx) => ctx,
                Err(err) => {
                    let mapped = map_roost_read_error(runtime, &ws, err).await;
                    let reason = if matches!(
                        mapped.kind,
                        PortErrorKind::Forbidden | PortErrorKind::CapabilityUnavailable
                    ) {
                        mapped.message
                    } else {
                        "session_not_ready".to_string()
                    };
                    return encode_result("editSession", EditSessionResult::NotSent { reason });
                }
            };
        if let Some(goal) = edit_ctx.latest_goal {
            effective_meta.insert("latestGoal".to_string(), goal);
        }
        edit_ctx.entries
    } else {
        let doc_history = root_val
            .get("history")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        if let EditSessionParams::Send {
            ref expected_user_turn_id,
            id: Some(ref req_id_raw),
            ..
        } = parsed
        {
            let req_id = req_id_raw.trim();
            if !req_id.is_empty()
                && req_id != expected_user_turn_id.trim()
                && doc_history
                    .iter()
                    .any(|e| e.get("id").and_then(Value::as_str) == Some(req_id))
            {
                return encode_result(
                    "editSession",
                    EditSessionResult::Accepted {
                        id: req_id.to_string(),
                    },
                );
            }
        }
        doc_history
    };

    match parsed {
        EditSessionParams::Read {
            expected_user_turn_id,
            id,
            ..
        } => {
            let expected_tid = expected_user_turn_id.trim();
            let turn = editable_user_turn(&history, &effective_meta, capability.as_ref())
                .filter(|t| t.get("id").and_then(Value::as_str) == Some(expected_tid))
                .ok_or_else(|| PortError::new(PortErrorKind::NotFound, "turn_not_editable"))?;
            let (text, quotes) = extract_edit_text_and_quotes(turn);
            let attachments = extract_edit_attachments(turn);
            let out_id = id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned)
                .or_else(|| trimmed_str(turn.get("id")))
                .unwrap_or_else(|| expected_user_turn_id.clone());
            encode_result(
                "editSession",
                EditSessionResult::Ready {
                    id: out_id,
                    text,
                    quotes: (!quotes.is_empty()).then_some(quotes),
                    attachments,
                },
            )
        }
        EditSessionParams::Send {
            expected_user_turn_id,
            id,
            user_id,
            billing_entitlement,
            text,
            retained_ids,
            attachment_blocks,
            quotes,
            ..
        } => {
            let expected_tid = expected_user_turn_id.trim().to_string();
            let turn = editable_user_turn(&history, &effective_meta, capability.as_ref())
                .filter(|t| t.get("id").and_then(Value::as_str) == Some(expected_tid.as_str()))
                .ok_or_else(|| PortError::new(PortErrorKind::NotFound, "turn_not_editable"))?;

            if let Some(reason) = resolve_turn_quota_reason(billing_entitlement.as_ref()) {
                let reason_str = serde_json::to_value(reason)
                    .ok()
                    .and_then(|v| v.as_str().map(ToOwned::to_owned))
                    .unwrap_or_else(|| "workspace_payment_required".to_string());
                return encode_result(
                    "editSession",
                    EditSessionResult::NotSent { reason: reason_str },
                );
            }

            let new_cfg = build_replacement_input(
                turn,
                text.as_deref().unwrap_or(""),
                retained_ids.as_deref().unwrap_or(&[]),
                attachment_blocks.as_deref().unwrap_or(&[]),
                quotes.as_deref().unwrap_or(&[]),
            )
            .map_err(|code| PortError::new(PortErrorKind::InvalidInput, code))?;

            let new_turn_id = id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned)
                .filter(|id| *id != expected_tid)
                .map_or_else(random_uuid_v4, Ok)?;
            let mid = trimmed_str(meta_fields.get("machineId"))
                .ok_or_else(|| PortError::capability_unavailable("machine_unavailable"))?;
            // Only the daemon can atomically check the editable turn and accept its replacement.
            let reply = best_effort_feature_rpc(
                runtime,
                &ws,
                &mid,
                "session/edit-and-resend",
                json!({
                    "sessionId":sid.0, "expectedUserTurnId":expected_tid,
                    "replacementUserTurnId":new_turn_id,
                    "requestedByUserId":require_user_id(runtime,Some(&user_id)).await?,
                    "timestamp":now_iso(now_epoch_ms(runtime)), "inputConfig":new_cfg
                }),
            )
            .await;
            let unknown = || {
                session_coord.mark_uncertain_input(&sid, new_turn_id.clone());
                session_coord.flush_session_now(&sid);
                encode_result(
                    "editSession",
                    EditSessionResult::Unknown {
                        reason: Some("edit_outcome_unknown".to_string()),
                    },
                )
            };
            let reply = match reply {
                Ok(reply) => reply,
                Err(err)
                    if is_roost
                        && matches!(
                            err.kind,
                            PortErrorKind::Unavailable
                                | PortErrorKind::Timeout
                                | PortErrorKind::Internal
                        ) =>
                {
                    return unknown();
                }
                Err(err) => return Err(err),
            };
            if reply.get("type").unwrap_or(&serde_json::Value::Null)
                != "session/edit-and-resend_response"
                || reply.get("sessionId").unwrap_or(&serde_json::Value::Null) != &sid.0
                || reply
                    .get("replacementUserTurnId")
                    .unwrap_or(&serde_json::Value::Null)
                    != &new_turn_id
                || !reply
                    .get("success")
                    .is_some_and(serde_json::Value::is_boolean)
            {
                if is_roost {
                    return unknown();
                }
                return Err(PortError::new(
                    PortErrorKind::Unavailable,
                    "invalid_edit_response",
                ));
            }
            if reply.get("success").unwrap_or(&serde_json::Value::Null) != true
                || reply.get("error").is_some()
            {
                return encode_result(
                    "editSession",
                    EditSessionResult::NotSent {
                        reason: reply
                            .get("error")
                            .and_then(|v| v.get("code"))
                            .unwrap_or(&serde_json::Value::Null)
                            .as_str()
                            .unwrap_or("edit_rejected")
                            .to_owned(),
                    },
                );
            }

            if is_roost {
                session_coord.mark_rpc_delivered(&sid, new_turn_id.clone());
            }
            drop(session_coord.refresh_session(&sid, false, true).await);

            encode_result(
                "editSession",
                EditSessionResult::Accepted { id: new_turn_id },
            )
        }
    }
}

pub(super) async fn handle_generate_session_title(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let parsed: GenerateSessionTitleParams = decode_params("generateSessionTitle", params)?;
    match parsed {
        GenerateSessionTitleParams::Cancel { request_id, .. } => {
            runtime.cancel_title_gen(request_id.trim());
            encode_result(
                "generateSessionTitle",
                GenerateSessionTitleResult::Failed {
                    code: GenerateSessionTitleErrorCode::Cancelled,
                    message: None,
                },
            )
        }
        GenerateSessionTitleParams::Generate {
            session_id,
            request_id,
            ..
        } => {
            let sid = validate_non_empty_session_id(&session_id)?;
            let Some(ref ws_for_gate) = effective_workspace else {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "invalid_params: workspaceId is required",
                ));
            };
            pregate_workspace_write(runtime, ws_for_gate).await?;
            let (ws, ns, catalog_coord) = resolve_s1_ctx(runtime, effective_workspace).await?;
            let snap = catalog_coord
                .ensure_snapshot(!runtime.read_only_offline())
                .await?;

            let (_, meta_fields) = match load_session_meta_fields_strict(runtime, &ws, &sid).await {
                Ok(res) => res,
                Err(err) if err.kind == PortErrorKind::NotFound => {
                    return encode_result(
                        "generateSessionTitle",
                        GenerateSessionTitleResult::Failed {
                            code: GenerateSessionTitleErrorCode::SessionNotFound,
                            message: None,
                        },
                    );
                }
                Err(err) => return Err(err),
            };
            if meta_fields.get("isArchived").and_then(Value::as_bool) == Some(true) {
                return encode_result(
                    "generateSessionTitle",
                    GenerateSessionTitleResult::Failed {
                        code: GenerateSessionTitleErrorCode::SessionArchived,
                        message: None,
                    },
                );
            }
            let Some(mid) = trimmed_str(meta_fields.get("machineId")) else {
                return encode_result(
                    "generateSessionTitle",
                    GenerateSessionTitleResult::Failed {
                        code: GenerateSessionTitleErrorCode::Unsupported,
                        message: None,
                    },
                );
            };
            let machine_fields = match read_machine_doc_fields(runtime, &ws, &mid).await {
                Some(f) => Some(f),
                None => snap.machine_rows.get(&mid).map(|rows| {
                    doc_fields_from_meta(rows, &format!("machine-{mid}"))
                        .into_iter()
                        .collect()
                }),
            };
            let cap = machine_fields
                .as_ref()
                .and_then(|f| f.get("protocolCapabilities"));
            if !supports_session_title_regeneration(cap) {
                return encode_result(
                    "generateSessionTitle",
                    GenerateSessionTitleResult::Failed {
                        code: GenerateSessionTitleErrorCode::Unsupported,
                        message: None,
                    },
                );
            }

            let user_id = require_user_id(runtime, None).await?;
            let req_key = request_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned);
            let mut cancel_rx = req_key.as_deref().map(|k| runtime.begin_title_gen(k));

            let Some(rpc) = runtime.host_bridge_ref().remote_machine_rpc() else {
                if let Some(ref k) = req_key {
                    runtime.finish_title_gen(k);
                }
                return encode_result(
                    "generateSessionTitle",
                    GenerateSessionTitleResult::Failed {
                        code: GenerateSessionTitleErrorCode::ProviderUnavailable,
                        message: None,
                    },
                );
            };
            let rpc_req_id = random_uuid_v4()?;
            let machine_id_typed = MachineId(mid);
            let rpc_fut = rpc.send_feature_rpc(
                &ws,
                &machine_id_typed,
                &rpc_req_id,
                "session/generate-title",
                json!({
                    "sessionId": sid.0,
                    "requestedByUserId": user_id,
                }),
                None,
            );

            let outcome = match cancel_rx.as_mut() {
                Some(rx) => {
                    tokio::select! {
                        res = rpc_fut => match res {
                            Ok(reply) => decode_generate_session_title_reply(&sid.0, &reply.result),
                            Err(err) => GenerateSessionTitleResult::Failed {
                                code: GenerateSessionTitleErrorCode::GenerationFailed,
                                message: Some(err.to_string()),
                            },
                        },
                        _ = rx.changed() => GenerateSessionTitleResult::Failed {
                            code: GenerateSessionTitleErrorCode::Cancelled,
                            message: None,
                        },
                    }
                }
                None => match rpc_fut.await {
                    Ok(reply) => decode_generate_session_title_reply(&sid.0, &reply.result),
                    Err(err) => GenerateSessionTitleResult::Failed {
                        code: GenerateSessionTitleErrorCode::GenerationFailed,
                        message: Some(err.to_string()),
                    },
                },
            };

            if let Some(ref k) = req_key {
                runtime.finish_title_gen(k);
            }

            if let GenerateSessionTitleResult::Ready { ref title } = outcome
                && !runtime.read_only_offline()
            {
                drop(
                    upsert_meta_fields_cas(
                        runtime,
                        &ws,
                        &ns,
                        &sid,
                        vec![
                            ("title", Value::String(title.clone())),
                            ("titleSource", json!("generated")),
                        ],
                    )
                    .await,
                );
                drop(catalog_coord.flush_after_mutation().await);
            }

            encode_result("generateSessionTitle", outcome)
        }
    }
}

pub(super) async fn handle_set_parent_conversation(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let parsed: SetParentConversationParams = decode_params("setParentConversation", params)?;
    let sid = validate_non_empty_session_id(&parsed.session_id)?;
    let Some(ref ws_for_gate) = effective_workspace else {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "invalid_params: workspaceId is required",
        ));
    };
    pregate_workspace_write(runtime, ws_for_gate).await?;
    let (ws, ns, catalog_coord) = resolve_s1_ctx(runtime, effective_workspace).await?;
    let _snap = catalog_coord
        .ensure_snapshot(!runtime.read_only_offline())
        .await?;
    let doc_id = session_doc_id(&sid);

    let mut writes = 0usize;
    for _attempt in 0..S3_S4_CAS_RETRIES {
        let scan = scan_flock_room_all(runtime.repo_client(), &ws, RoomKey::meta()).await?;
        let meta_rows = map_to_flock_rows(&scan.rows);
        let projected = project_rows(&meta_rows, "meta", &CatalogLabels::default());
        let target_parent = validate_set_parent_conversation(
            &sid.0,
            parsed.parent_conversation_id.as_deref(),
            &projected.sessions,
        )
        .map_err(|code| match code {
            "session_not_found" | "parent_not_found" => {
                PortError::new(PortErrorKind::NotFound, code)
            }
            "session_archived"
            | "parent_archived"
            | "child_tab_unsupported"
            | "self_parent"
            | "cycle" => PortError::new(PortErrorKind::Conflict, code),
            other => PortError::new(PortErrorKind::InvalidInput, other),
        })?;

        let current_fields: BTreeMap<String, Value> = doc_fields_from_meta(&meta_rows, &doc_id)
            .into_iter()
            .collect();
        // `null` detaches explicitly; an absent field falls back to `openedBySessionId`,
        // so only a stored `null` already satisfies a detach.
        let current = current_fields.get("parentConversationId");
        let unchanged = match &target_parent {
            Some(parent_id) => trimmed_str(current).as_deref() == Some(parent_id.as_str()),
            None => current.is_some_and(Value::is_null),
        };
        if unchanged {
            return encode_result(
                "setParentConversation",
                StatusViewCommandResult { writes: 0 },
            );
        }

        let next = target_parent.map_or(Value::Null, Value::String);
        let op = set_doc_meta_field(
            &doc_id,
            "parentConversationId",
            wire_value_from_json(&next)?,
        );
        if (batch_session_meta_cas(&ns, scan.room_tx_id, vec![op]).await?).is_ok() {
            writes = 1;
            break;
        }
    }

    if writes == 0 {
        return Err(PortError::new(
            PortErrorKind::Conflict,
            "setParentConversation conflicted after CAS retries",
        ));
    }
    catalog_coord.flush_after_mutation().await?;
    encode_result("setParentConversation", StatusViewCommandResult { writes })
}

pub(super) async fn handle_set_session_owner(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let parsed: SetSessionOwnerParams = decode_params("setSessionOwner", params)?;
    let sid = validate_non_empty_session_id(&parsed.session_id)?;
    let owner = parsed.user_id.trim();
    if owner.is_empty() {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "invalid_session: userId must not be empty",
        ));
    }
    let Some(ref ws_for_gate) = effective_workspace else {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "invalid_params: workspaceId is required",
        ));
    };
    pregate_workspace_write(runtime, ws_for_gate).await?;
    let (ws, ns, catalog_coord) = resolve_s1_ctx(runtime, effective_workspace).await?;
    upsert_meta_fields_cas(
        runtime,
        &ws,
        &ns,
        &sid,
        vec![
            ("userId", Value::String(owner.to_string())),
            ("ownerUserId", Value::String(owner.to_string())),
        ],
    )
    .await?;
    catalog_coord.flush_after_mutation().await?;
    Ok(json!({}))
}

pub(super) async fn handle_set_tab_closed(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let parsed: SetTabClosedParams = decode_params("setTabClosed", params)?;
    let sid = validate_non_empty_session_id(&parsed.session_id)?;
    let Some(ref ws_for_gate) = effective_workspace else {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "invalid_params: workspaceId is required",
        ));
    };
    pregate_workspace_write(runtime, ws_for_gate).await?;
    let (ws, ns, catalog_coord) = resolve_s1_ctx(runtime, effective_workspace).await?;
    upsert_meta_fields_cas(
        runtime,
        &ws,
        &ns,
        &sid,
        vec![("isTabClosed", Value::Bool(parsed.closed))],
    )
    .await?;
    catalog_coord.flush_after_mutation().await?;
    Ok(json!({}))
}

fn collect_conversation_tree_ids(
    meta_rows: &[lody_mobile_projection::FlockRow],
    root_id: &str,
) -> Vec<String> {
    let mut children_by_parent: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for row in meta_rows {
        if let [k0, k1, ..] = row.key.as_slice()
            && k0.as_str() == Some("e")
            && row.value == Some(Value::Bool(true))
            && let Some(doc_id) = k1.as_str()
            && let Some(sid) = doc_id.strip_prefix("session-")
            && !sid.is_empty()
        {
            let fields: BTreeMap<String, Value> = doc_fields_from_meta(meta_rows, doc_id)
                .into_iter()
                .collect();
            if let Some(parent) = trimmed_str(fields.get("parentSessionId")) {
                children_by_parent
                    .entry(parent)
                    .or_default()
                    .push(sid.to_string());
            }
        }
    }

    let mut visited = BTreeSet::new();
    let mut out = Vec::new();
    let mut stack = vec![root_id.to_string()];
    while let Some(cur) = stack.pop() {
        if !visited.insert(cur.clone()) {
            continue;
        }
        out.push(cur.clone());
        if let Some(kids) = children_by_parent.get(&cur) {
            for kid in kids {
                stack.push(kid.clone());
            }
        }
    }
    out
}

pub(super) async fn handle_restore_session_subscriptions(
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
    // Dispatch directly to an attached S2 coordinator so `openSession`/`ensureSession`/
    // `loadOlderSession` run `resolve_e2ee_custody_state`, halt/purge/emit
    // `SessionEventPayload(offline, refused)`, and return canonical `Forbidden("e2ee_*")`
    // without failing upstream in `open_namespace`/`enforce_workspace_gate`.
    if let Some(coord) = runtime.get_s2_workspace(&ws) {
        return Ok(coord);
    }
    // Cold workspace: enforce canonical E2EE read pre-gate before `ensure_s2_workspace`
    // so locked/upgrade/revoked/unknown/corrupt workspaces return canonical `Forbidden("e2ee_*")`
    // without emitting spurious `E2eeStateEvent(Error)`.
    check_workspace_e2ee_read_pregate(runtime, &ws).await?;
    let (_, _, coord) = runtime.ensure_s2_workspace(&ws).await?;
    Ok(coord)
}

pub(super) async fn handle_open_session(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let parsed: OpenSessionParams = decode_params("openSession", params)?;
    validate_non_empty_session_id(&parsed.session_id)?;
    let coord = resolve_session_coord(runtime, effective_workspace).await?;
    coord.open_session(parsed, true).await?;
    Ok(json!({}))
}

pub(super) async fn handle_close_session(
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

pub(super) async fn handle_ensure_session(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let parsed: EnsureSessionParams = decode_params("ensureSession", params)?;
    validate_non_empty_session_id(&parsed.session_id)?;
    let coord = resolve_session_coord(runtime, effective_workspace).await?;
    coord.ensure_session(parsed.session_id).await?;
    Ok(json!({}))
}

pub(super) async fn handle_load_older_session(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let parsed: LoadOlderSessionParams = decode_params("loadOlderSession", params)?;
    validate_non_empty_session_id(&parsed.session_id)?;
    let coord = resolve_session_coord(runtime, effective_workspace).await?;
    coord.load_older_session(parsed).await?;
    Ok(json!({}))
}

pub(super) async fn handle_release_reserve(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let parsed: ReleaseReserveParams = decode_params("releaseReserve", params)?;
    validate_non_empty_session_id(&parsed.session_id)?;
    if let Some(ws) = effective_workspace
        && let Some(coord) = runtime.get_s2_workspace(&ws)
    {
        coord.release_reserve(&parsed.session_id);
    }
    Ok(json!({}))
}

pub(super) async fn handle_item_detail(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let parsed: ItemDetailParams = decode_params("itemDetail", params)?;
    validate_non_empty_session_id(&parsed.session_id)?;
    let coord = resolve_session_coord(runtime, effective_workspace).await?;
    let detail = coord.item_detail(&parsed).await?;
    encode_result("itemDetail", detail)
}

pub(super) async fn handle_session_live_status(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let parsed: SessionLiveStatusParams = decode_params("sessionLiveStatus", params)?;
    validate_non_empty_session_id(&parsed.session_id)?;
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
    let sess_coord = resolve_session_coord(runtime, ws.clone()).await?;
    let mut result = sess_coord.inspect_live_status(&parsed);
    // An online machine is asked directly; without an answer the presence reading stands.
    let machine_id = parsed.machine_id.clone().or_else(|| {
        cat_coord
            .session_meta_fields(&parsed.session_id)
            .and_then(|m| {
                m.get("machineId")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned)
            })
    });
    if result.state == lody_mobile_projection::SessionLiveState::Idle
        && let (Some(ws), Some(machine_id)) = (ws, machine_id)
    {
        let asked = tokio::time::timeout(
            std::time::Duration::from_millis(SESSION_LIVE_STATUS_TIMEOUT_MS),
            best_effort_feature_rpc(
                runtime,
                &ws,
                &machine_id,
                "session/live-status",
                json!({ "sessionId": parsed.session_id }),
            ),
        )
        .await;
        if let Ok(Ok(reply)) = asked
            && reply.get("success").unwrap_or(&serde_json::Value::Null) != false
        {
            use lody_mobile_projection::{SessionLiveDetail, SessionLiveSource, SessionLiveState};
            let busy = match reply.get("state").and_then(serde_json::Value::as_str) {
                Some("running") => Some(Some(SessionLiveDetail::Running)),
                Some("initializing") => Some(Some(SessionLiveDetail::Initializing)),
                Some("waiting") => Some(Some(SessionLiveDetail::Waiting)),
                Some("idle" | "unknown") => Some(None),
                _ => None,
            };
            if let Some(detail) = busy {
                result.state = if detail.is_some() {
                    SessionLiveState::Busy
                } else {
                    SessionLiveState::Idle
                };
                result.detail = detail;
                result.source = Some(SessionLiveSource::Rpc);
                result.reason = None;
            }
        }
    }
    encode_result("sessionLiveStatus", result)
}

/// Upper bound for asking the owning machine about one session.
const SESSION_LIVE_STATUS_TIMEOUT_MS: u64 = 5_000;

// ---------------------------------------------------------------------------
// Proposals (`runtime/handlers/proposals.ts` + `protocol/proposals.ts`): Agent
// Role and schedule proposals the daemon's Lody MCP publishes as notices.
// ---------------------------------------------------------------------------

/// Codes a proposal action reports; anything else on a write is unknown.
const PROPOSAL_KNOWN_CODES: [&str; 23] = [
    "session_not_ready",
    "metadata_not_ready",
    "proposal_unavailable",
    "proposal_not_requester",
    "role_duplicate",
    "role_read_only",
    "role_forbidden",
    "role_target_unavailable",
    "role_invalid",
    "schedule_target_unavailable",
    "schedule_not_owner",
    "schedule_machine_unsupported",
    "schedule_trigger_invalid",
    "schedule_title_invalid",
    "schedule_conflict",
    "schedule_edit_stale",
    "workspace_read_only",
    "unauthenticated",
    "roost_input_unsupported",
    "e2ee_upgrade_required",
    "e2ee_device_revoked",
    "e2ee_workspace_locked",
    "e2ee_sealing_held",
];
/// Web `PROMPT_DIFF` budget for one envelope: a longer diff falls back to the proposed text.
const PROMPT_DIFF_LINES: usize = 400;
const PROMPT_DIFF_MAX_CELLS: usize = 4_000_000;
/// Web `BUILTIN_DEFAULT_MODE_IDS`: a schedule never gets an elevated mode nobody chose.
const BUILTIN_DEFAULT_MODES: [(&str, &str); 5] = [
    ("kimi", "auto"),
    ("grok", "default"),
    ("claude", "auto"),
    ("codex", "agent-auto-review"),
    ("deepseek", "workspace-write"),
];

fn proposal_error(code: &str) -> PortError {
    let kind = match code {
        "proposal_not_requester"
        | "role_read_only"
        | "schedule_not_owner"
        | "workspace_read_only" => PortErrorKind::Forbidden,
        "schedule_conflict" | "schedule_edit_stale" | "role_duplicate" => PortErrorKind::Conflict,
        "proposal_unavailable" | "session_not_ready" | "schedule_target_unavailable" => {
            PortErrorKind::NotFound
        }
        _ => PortErrorKind::InvalidInput,
    };
    PortError::new(kind, code)
}

/// Keeps known codes; a failed write may have landed, so the card offers a retry.
fn proposal_write_error(err: PortError) -> PortError {
    let code = err
        .message
        .split(':')
        .next()
        .unwrap_or_default()
        .trim()
        .to_string();
    if PROPOSAL_KNOWN_CODES.contains(&code.as_str()) {
        return err;
    }
    let unknown = if code.starts_with("schedule_") {
        "schedule_write_unknown"
    } else if code.starts_with("role_") {
        "role_write_unknown"
    } else {
        "proposal_write_unknown"
    };
    PortError::new(PortErrorKind::Unavailable, unknown)
}

fn proposal_id_ok(value: &Value) -> bool {
    value
        .as_str()
        .is_some_and(|s| !s.trim().is_empty() && s.encode_utf16().count() <= 128)
}

fn bounded_text(value: &Value, max: usize) -> Option<&str> {
    value.as_str().filter(|s| s.encode_utf16().count() <= max)
}

fn rule_integer(value: &Value, min: i64, max: i64) -> Option<i64> {
    value
        .as_f64()
        .filter(|n| n.fract() == 0.0)
        .map(|n| n as i64)
        .filter(|n| (min..=max).contains(n))
}

/// `proposalRule`: web `ScheduleProposalRuleSchema` as the editor's named rule.
fn proposal_rule(value: &Value) -> Option<Value> {
    if !value.is_object() {
        return None;
    }
    let zone = match value.get("timeZone").unwrap_or(&serde_json::Value::Null) {
        Value::Null => None,
        z => Some(bounded_text(z, 100).filter(|z| !z.is_empty())?),
    };
    let clock = || {
        let hour = rule_integer(value.get("hour").unwrap_or(&serde_json::Value::Null), 0, 23)?;
        let minute = rule_integer(
            value.get("minute").unwrap_or(&serde_json::Value::Null),
            0,
            59,
        )?;
        let mut out = json!({ "hour": hour, "minute": minute });
        if let Some(zone) = zone {
            out.as_object_mut()?
                .insert("timeZone".to_owned(), json!(zone));
        }
        Some(out)
    };
    let set = |key: &str, min: i64, max: i64, limit: usize| -> Option<Vec<i64>> {
        let items = value[key].as_array()?;
        if items.is_empty() || items.len() > limit {
            return None;
        }
        let mut out = items
            .iter()
            .map(|d| rule_integer(d, min, max))
            .collect::<Option<Vec<_>>>()?;
        out.sort_unstable();
        out.dedup();
        Some(out)
    };
    let kind = value.get("kind").and_then(serde_json::Value::as_str)?;
    let mut rule = match kind {
        "manual" => return Some(json!({ "kind": "manual" })),
        "minutes" | "hours" => {
            return Some(json!({ "kind": kind,
                "every": rule_integer(value.get("every").unwrap_or(&serde_json::Value::Null), 1, 2_147_483_647)? }));
        }
        "once" => {
            let at = chrono::DateTime::parse_from_rfc3339(
                value.get("at").and_then(serde_json::Value::as_str)?,
            )
            .ok()?;
            return Some(json!({ "kind": "once", "at": at.timestamp_millis() }));
        }
        "daily" | "weekdays" => clock()?,
        "weekly" => {
            let mut rule = clock()?;
            let wd = set("weekdays", 0, 6, 7)?;
            rule.as_object_mut()?
                .insert("weekdays".to_owned(), json!(wd));
            rule
        }
        "monthly" => {
            let mut rule = clock()?;
            let ds = set("days", 1, 31, 31)?;
            rule.as_object_mut()?.insert("days".to_owned(), json!(ds));
            rule
        }
        _ => return None,
    };
    rule.as_object_mut()?.insert("kind".to_owned(), json!(kind));
    Some(rule)
}

/// `diffPromptLines`: a line diff keeping `context` unchanged lines beside each change.
fn diff_prompt_lines(before: &str, after: &str) -> Option<Vec<Value>> {
    const CONTEXT: usize = 2;
    let a: Vec<&str> = before.split('\n').collect();
    let b: Vec<&str> = after.split('\n').collect();
    let width = b.len().checked_add(1)?;
    let cells = a.len().checked_add(1)?.checked_mul(width)?;
    if before == after || cells > PROMPT_DIFF_MAX_CELLS {
        return None;
    }
    let mut lcs = vec![0u32; cells];
    let at = |buf: &[u32], i: usize, j: usize| -> u32 {
        i.checked_mul(width)
            .and_then(|row| row.checked_add(j))
            .and_then(|idx| buf.get(idx))
            .copied()
            .unwrap_or(0)
    };
    for i in (0..a.len()).rev() {
        for j in (0..b.len()).rev() {
            let next_val = if a.get(i) == b.get(j) {
                at(&lcs, i.saturating_add(1), j.saturating_add(1)).saturating_add(1)
            } else {
                at(&lcs, i.saturating_add(1), j).max(at(&lcs, i, j.saturating_add(1)))
            };
            if let Some(cell) = i
                .checked_mul(width)
                .and_then(|row| row.checked_add(j))
                .and_then(|idx| lcs.get_mut(idx))
            {
                *cell = next_val;
            }
        }
    }
    let mut lines: Vec<(&str, &str)> = Vec::new();
    let (mut i, mut j) = (0, 0);
    while i < a.len() || j < b.len() {
        if let (Some(&ai), Some(&bj)) = (a.get(i), b.get(j))
            && ai == bj
        {
            lines.push(("same", ai));
            i = i.saturating_add(1);
            j = j.saturating_add(1);
        } else if j >= b.len()
            || (i < a.len() && at(&lcs, i.saturating_add(1), j) >= at(&lcs, i, j.saturating_add(1)))
        {
            if let Some(&ai) = a.get(i) {
                lines.push(("del", ai));
            }
            i = i.saturating_add(1);
        } else {
            if let Some(&bj) = b.get(j) {
                lines.push(("add", bj));
            }
            j = j.saturating_add(1);
        }
    }
    let keep: Vec<bool> = (0..lines.len())
        .map(|index| {
            let start = index.saturating_sub(CONTEXT);
            let end = index
                .saturating_add(CONTEXT)
                .saturating_add(1)
                .min(lines.len());
            lines
                .get(start..end)
                .is_some_and(|window| window.iter().any(|(kind, _)| *kind != "same"))
        })
        .collect();
    let mut out = Vec::new();
    for (index, (kind, text)) in lines.iter().enumerate() {
        if keep.get(index).copied().unwrap_or(false) {
            out.push(json!({ "kind": kind, "text": text }));
        } else if index == 0 || keep.get(index.saturating_sub(1)).copied().unwrap_or(false) {
            out.push(json!({ "kind": "gap", "text": "" }));
        }
    }
    Some(out)
}

/// `scheduleEditProposalActivityId`: RFC 9562 UUIDv8 over a domain-separated SHA-256.
fn schedule_edit_activity_id(session_id: &str, proposal_id: &str) -> String {
    use sha2::Digest;
    let canonical = canonical_schedule(&json!([
        "lody.schedule.v1",
        "edit-proposal",
        session_id,
        proposal_id
    ]));
    let digest = sha2::Sha256::digest(canonical.as_bytes());
    let mut raw = [0u8; 16];
    if let Some(head) = digest.get(..16) {
        raw.copy_from_slice(head);
    }
    // RFC 9562 UUIDv8 version (0x8) and variant (0b10xx) bits.
    if let Some(b) = raw.get_mut(6) {
        *b = (*b & 0x0f) | 0x80;
    }
    if let Some(b) = raw.get_mut(8) {
        *b = (*b & 0x3f) | 0x80;
    }
    let hex_str = hex::encode(raw);
    format!(
        "{}-{}-{}-{}-{}",
        hex_str.get(0..8).unwrap_or(""),
        hex_str.get(8..12).unwrap_or(""),
        hex_str.get(12..16).unwrap_or(""),
        hex_str.get(16..20).unwrap_or(""),
        hex_str.get(20..32).unwrap_or("")
    )
}

/// `scheduleContentRevision`: pause, resume and manual runs keep it.
fn schedule_content_revision(timeline: &[Value]) -> String {
    timeline
        .iter()
        .rev()
        .find(|e| {
            e.get("kind").unwrap_or(&serde_json::Value::Null) == "created"
                || e.get("kind").unwrap_or(&serde_json::Value::Null) == "edited"
        })
        .and_then(|e| e.get("id").and_then(serde_json::Value::as_str))
        .unwrap_or_default()
        .to_string()
}

/// `ruleOf`: a stored trigger as the editor's rule.
fn schedule_rule_of(trigger: &Value) -> Value {
    match trigger.get("kind").and_then(serde_json::Value::as_str) {
        Some("manual") => return json!({ "kind": "manual" }),
        Some("once") => {
            if let Some(at) = trigger
                .get("at")
                .unwrap_or(&serde_json::Value::Null)
                .as_str()
                .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
            {
                return json!({ "kind": "once", "at": at.timestamp_millis() });
            }
        }
        Some("interval") => {
            let every = trigger
                .get("everyMs")
                .and_then(serde_json::Value::as_i64)
                .unwrap_or(0);
            if every > 0 && every % 3_600_000 == 0 {
                return json!({ "kind": "hours", "every": every / 3_600_000 });
            }
            if every > 0 && every % 60_000 == 0 {
                return json!({ "kind": "minutes", "every": every / 60_000 });
            }
        }
        Some("cron") => {
            let zone = trigger
                .get("timeZone")
                .cloned()
                .unwrap_or(serde_json::Value::Null);
            let fields: Vec<&str> = text_of(
                trigger
                    .get("expression")
                    .unwrap_or(&serde_json::Value::Null),
            )
            .split_whitespace()
            .collect();
            if let [minute, hour, day, "*", weekday] = fields.as_slice() {
                let step = |f: &str| f.strip_prefix("*/").and_then(|n| n.parse::<i64>().ok());
                if let Some(every) =
                    step(minute).filter(|_| *hour == "*" && *day == "*" && *weekday == "*")
                {
                    return json!({ "kind": "minutes", "every": every, "timeZone": zone });
                }
                if let Some(every) =
                    step(hour).filter(|_| *minute == "0" && *day == "*" && *weekday == "*")
                {
                    return json!({ "kind": "hours", "every": every, "timeZone": zone });
                }
                if let (Ok(m), Ok(h)) = (minute.parse::<i64>(), hour.parse::<i64>()) {
                    let base = json!({ "hour": h, "minute": m, "timeZone": zone });
                    let nums = |f: &str| {
                        f.split(',')
                            .map(str::parse::<i64>)
                            .collect::<Result<Vec<_>, _>>()
                            .ok()
                    };
                    let mut rule = base;
                    match (*day, *weekday) {
                        ("*", "*") => {
                            if let Some(obj) = rule.as_object_mut() {
                                obj.insert("kind".to_owned(), json!("daily"));
                            }
                        }
                        ("*", "1-5") => {
                            if let Some(obj) = rule.as_object_mut() {
                                obj.insert("kind".to_owned(), json!("weekdays"));
                            }
                        }
                        ("*", w) if nums(w).is_some() => {
                            if let Some(obj) = rule.as_object_mut() {
                                obj.insert("kind".to_owned(), json!("weekly"));
                                obj.insert("weekdays".to_owned(), json!(nums(w)));
                            }
                        }
                        (d, "*") if nums(d).is_some() => {
                            if let Some(obj) = rule.as_object_mut() {
                                obj.insert("kind".to_owned(), json!("monthly"));
                                obj.insert("days".to_owned(), json!(nums(d)));
                            }
                        }
                        _ => {
                            return json!({ "kind": "unsupported", "summary": trigger.get("expression").unwrap_or(&serde_json::Value::Null) });
                        }
                    }
                    return rule;
                }
            }
        }
        _ => {}
    }
    json!({ "kind": "unsupported", "summary": "" })
}

/// Backing storage for a located proposal notice (Loro `:s:<sid>` vs Roost `{ws}:sh:{sid}`).
enum ProposalNoticeStorage {
    Loro {
        ns: loro_repo_client::Namespace,
        sid: SessionId,
    },
    Roost {
        ns: loro_repo_client::Namespace,
        sid: SessionId,
        session_coord: Arc<WorkspaceSessionCoordinator>,
        item_id: String,
        found: Box<FoundRoostNotice>,
        encrypted: bool,
    },
}

/// A proposal notice located in a session's history.
struct ProposalNotice {
    name: String,
    meta: Value,
    /// The whole history entry: Web rewrites it as one value with the new meta.
    entry: Value,
    entry_index: usize,
    item_index: usize,
}

async fn proposal_notice(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    params: &Value,
    is_roost: bool,
    pull_fresh: bool,
) -> PortResult<(ProposalNoticeStorage, ProposalNotice)> {
    let sid = SessionId(
        text_of(params.get("sessionId").unwrap_or(&serde_json::Value::Null))
            .trim()
            .to_string(),
    );
    let entry_id = text_of(params.get("entryId").unwrap_or(&serde_json::Value::Null));
    let item_id = text_of(params.get("itemId").unwrap_or(&serde_json::Value::Null));
    let encrypted = matches!(
        runtime.e2ee_engine().workspace_security_mode(ws),
        WorkspaceSecurityMode::Encrypted { .. }
    );

    if is_roost {
        let (_ws2, ns, session_coord) = resolve_s2_ctx(runtime, Some(ws.clone())).await?;
        let found = find_roost_notice_in_stream(
            runtime,
            &ns,
            ws,
            &sid,
            &session_coord,
            entry_id,
            item_id,
            encrypted,
            pull_fresh,
        )
        .await?
        .ok_or_else(|| proposal_error("proposal_unavailable"))?;
        let notice = ProposalNotice {
            name: found.name.clone(),
            meta: found.meta.clone(),
            entry: found.entry.clone(),
            entry_index: 0,
            item_index: found.item_index,
        };
        return Ok((
            ProposalNoticeStorage::Roost {
                ns,
                sid,
                session_coord,
                item_id: item_id.to_string(),
                found: Box::new(found),
                encrypted,
            },
            notice,
        ));
    }

    let ns = runtime.open_namespace(ws).await?;
    let (_, root) = match read_session_doc_root_strict(runtime, &ns, ws, &sid).await {
        Ok(pair) => pair,
        Err(err) if err.kind == PortErrorKind::Forbidden => return Err(err),
        Err(_) => return Err(proposal_error("session_not_ready")),
    };
    let history = root
        .get("history")
        .and_then(serde_json::Value::as_array)
        .cloned()
        .unwrap_or_default();
    let found = history.iter().enumerate().find_map(|(i, entry)| {
        if entry.get("id").unwrap_or(&serde_json::Value::Null) != entry_id
            && format!("idx:{i}") != entry_id
        {
            return None;
        }
        let items = entry.get("items").and_then(serde_json::Value::as_array)?;
        items.iter().enumerate().find_map(|(j, item)| {
            let matches = item.get("itemId").unwrap_or(&serde_json::Value::Null) == item_id
                || item.get("id").unwrap_or(&serde_json::Value::Null) == item_id
                || [
                    format!("idx:{entry_id}:{j}"),
                    format!("idx:{i}:{j}"),
                    format!("idx:{j}"),
                ]
                .iter()
                .any(|candidate| candidate == item_id);
            (matches && item.get("type").unwrap_or(&serde_json::Value::Null) == "system_notice")
                .then(|| ProposalNotice {
                    name: text_of(item.get("name").unwrap_or(&serde_json::Value::Null)).to_string(),
                    meta: item.get("meta").cloned().unwrap_or(serde_json::Value::Null),
                    entry: entry.clone(),
                    entry_index: i,
                    item_index: j,
                })
        })
    });
    found
        .map(|notice| (ProposalNoticeStorage::Loro { ns, sid }, notice))
        .ok_or_else(|| proposal_error("proposal_unavailable"))
}

/// A follow-up turn can reach the daemon before the engine's background upload.
/// Publish a connected Loro creation only once both schedule rooms are available to pull.
async fn confirm_proposal_write(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    storage: &ProposalNoticeStorage,
    notice: &ProposalNotice,
    patch: &Value,
) -> PortResult<()> {
    let (ns, sid, remote_configured) = match storage {
        ProposalNoticeStorage::Loro { ns, sid } => {
            if patch.get("outcome").unwrap_or(&serde_json::Value::Null) != "created"
                || lody_ports::names_local_workspace(&ws.0)
                || !runtime.remote_streams_configured()
            {
                return Ok(());
            }
            (ns, sid, runtime.workspace_remote_attached(ws))
        }
        ProposalNoticeStorage::Roost {
            ns,
            sid,
            session_coord,
            ..
        } => (ns, sid, session_coord.is_remote_configured()),
    };
    let rooms = match patch.get("outcome").and_then(serde_json::Value::as_str) {
        Some("saved") => vec![RoomKey::flock(workspace_flock_id(ws))],
        Some("created" | "applied") => {
            let schedule_id = patch.get("scheduleId").unwrap_or(
                notice
                    .meta
                    .get("scheduleId")
                    .unwrap_or(&serde_json::Value::Null),
            );
            vec![
                RoomKey::flock(schedule_registry_flock_id(ws)),
                RoomKey::doc(schedule_doc_id(text_of(schedule_id))),
            ]
        }
        _ => Vec::new(),
    };
    if !rooms.is_empty() {
        match confirm_room_upload_bounded(
            runtime,
            ns,
            ws,
            sid,
            &rooms,
            remote_configured,
            ROOST_UPLOAD_ACK_TIMEOUT_MS,
        )
        .await
        {
            RoostUploadOutcome::Confirmed => {}
            RoostUploadOutcome::Terminal { reason }
            | RoostUploadOutcome::WriteBlocked { reason, .. } => {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    super::roost_ops::normalize_proposal_forbidden_reason(reason),
                ));
            }
            RoostUploadOutcome::OfflineOrTimeout { .. } => {
                return Err(PortError::new(
                    PortErrorKind::Unavailable,
                    "proposal_write_unknown",
                ));
            }
        }
    }
    Ok(())
}

/// `writeNoticeMeta`: records the decision in the notice's meta (Loro doc or Roost `state:` patch).
async fn write_notice_meta(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    storage: &ProposalNoticeStorage,
    notice: &ProposalNotice,
    patch: Value,
) -> PortResult<()> {
    confirm_proposal_write(runtime, ws, storage, notice, &patch).await?;
    match storage {
        ProposalNoticeStorage::Loro { ns, sid } => {
            let doc = crate::rooms::session_doc(ns, sid);
            let mut meta = notice.meta.clone();
            if let Some(obj) = meta.as_object_mut() {
                for (key, value) in patch.as_object().into_iter().flatten() {
                    obj.insert(key.clone(), value.clone());
                }
            }
            let mut entry = notice.entry.clone();
            let Some(item_obj) = entry
                .get_mut("items")
                .and_then(Value::as_array_mut)
                .and_then(|items| items.get_mut(notice.item_index))
                .and_then(Value::as_object_mut)
            else {
                return Err(proposal_error("proposal_unavailable"));
            };
            item_obj.insert("meta".to_owned(), meta);
            let ops =
                json!([{ "op": "set", "path": ["history", notice.entry_index], "value": entry }]);
            let patch = crate::rooms::wire_patch_from_ops(ops)?;
            doc.apply_patch(patch.0, None)
                .await
                .map_err(map_client_err)?;
            Ok(())
        }
        ProposalNoticeStorage::Roost {
            ns,
            sid,
            session_coord,
            item_id,
            found,
            encrypted,
        } => {
            write_roost_notice_meta(
                runtime,
                ns,
                ws,
                sid,
                session_coord,
                found,
                item_id,
                patch,
                *encrypted,
            )
            .await
        }
    }
}

/// Ensures any prior local Roost notice `state:` patch stuck in outbox is confirmed on retry
/// before reporting an already-decided proposal outcome.
async fn confirm_existing_notice_if_pending(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    storage: &ProposalNoticeStorage,
) -> PortResult<()> {
    if let ProposalNoticeStorage::Roost {
        ns,
        sid,
        session_coord,
        ..
    } = storage
        && session_coord.is_remote_configured()
        && roost_stream_has_pending_outbox_or_block(ns, ws, sid).await
    {
        confirm_roost_notice_upload(runtime, ns, ws, sid, session_coord, None).await?;
    }
    Ok(())
}

/// Web `ScheduleEditProposalNotice`: the live schedule and whether the edit applies.
struct EditTarget {
    state: &'static str,
    activity_id: String,
    document: Option<ScheduleDocument>,
    landed: bool,
    is_owner: bool,
    time_zone: String,
}

async fn schedule_edit_target(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    session_id: &str,
    meta: &Value,
    user_id: &str,
) -> PortResult<EditTarget> {
    let schedule_id = text_of(meta.get("scheduleId").unwrap_or(&serde_json::Value::Null));
    let activity_id = schedule_edit_activity_id(
        session_id,
        text_of(meta.get("proposalId").unwrap_or(&serde_json::Value::Null)),
    );
    let ns = runtime.open_namespace(ws).await?;
    let registry = ns.flock(schedule_registry_flock_id(ws));
    let row = registry_get(&registry, &["schedule", schedule_id]).await?;
    let document = match &row {
        Some(_) => read_schedule_document(&ns, schedule_id)
            .await?
            .filter(|d| !d.message),
        None => None,
    };
    let (Some(row), Some(document)) = (row, document) else {
        return Ok(EditTarget {
            state: "unavailable",
            activity_id,
            document: None,
            landed: false,
            is_owner: false,
            time_zone: "UTC".to_string(),
        });
    };
    let machine_id = text_of(
        document
            .definition
            .get("machineId")
            .unwrap_or(&serde_json::Value::Null),
    );
    let machine_doc_id = format!("machine-{machine_id}");
    let (_, meta_rows) = load_meta_docs_cas(runtime, ws, &[&machine_doc_id]).await?;
    let (host_owner, zone) = schedule_machine(&meta_rows, machine_id);
    let is_owner = document
        .definition
        .get("ownerId")
        .unwrap_or(&serde_json::Value::Null)
        == user_id
        && row.get("ownerId").unwrap_or(&serde_json::Value::Null) == user_id;
    let landed = document
        .timeline
        .iter()
        .any(|e| e.get("id").unwrap_or(&serde_json::Value::Null) == activity_id.as_str());
    let agent_present = super::read_machine_rows(runtime, ws, machine_id)
        .await
        .unwrap_or_default()
        .iter()
        .any(|r| {
            matches!(r.key.as_slice(), [k0, k1] if k0 == "agentConfig"
                && k1 == document
                    .definition
                    .get("agent")
                    .and_then(|v| v.get("agentConfigId"))
                    .unwrap_or(&Value::Null))
        });
    let state = if !landed
        && schedule_content_revision(&document.timeline)
            != text_of(meta.get("baseActivityId").unwrap_or(&Value::Null))
    {
        "stale"
    } else if !is_owner || host_owner != user_id {
        "not_owner"
    } else if !agent_present {
        "target_unavailable"
    } else {
        "ready"
    };
    Ok(EditTarget {
        state,
        activity_id,
        document: Some(document),
        landed,
        is_owner,
        time_zone: zone.unwrap_or_else(|| "UTC".to_string()),
    })
}

fn edit_patch(meta: &Value) -> PortResult<(Option<String>, Option<String>, Option<Value>)> {
    let patch = meta.get("patch").unwrap_or(&serde_json::Value::Null);
    let unavailable = || proposal_error("proposal_unavailable");
    if !patch.is_object()
        || patch
            .as_object()
            .into_iter()
            .flatten()
            .any(|(k, _)| !["title", "prompt", "rule"].contains(&k.as_str()))
    {
        return Err(unavailable());
    }
    let title = match patch.get("title").unwrap_or(&serde_json::Value::Null) {
        Value::Null => None,
        v => Some(
            bounded_text(v, 200)
                .map(str::trim)
                .filter(|t| !t.is_empty())
                .ok_or_else(unavailable)?
                .to_string(),
        ),
    };
    let prompt = match patch.get("prompt").unwrap_or(&serde_json::Value::Null) {
        Value::Null => None,
        v => Some(
            bounded_text(v, 32768)
                .filter(|t| !t.is_empty())
                .ok_or_else(unavailable)?
                .to_string(),
        ),
    };
    let rule = match patch.get("rule").unwrap_or(&serde_json::Value::Null) {
        Value::Null => None,
        v => Some(proposal_rule(v).ok_or_else(unavailable)?),
    };
    if title.is_none() && prompt.is_none() && rule.is_none() {
        return Err(unavailable());
    }
    Ok((title, prompt, rule))
}

pub(super) async fn handle_inspect_proposal(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let ws = effective_workspace.ok_or_else(|| {
        PortError::new(PortErrorKind::InvalidInput, "invalid_params: workspaceId")
    })?;
    let run = async {
        check_workspace_e2ee_read_pregate(runtime, &ws).await?;
        let user_id = super::require_user_id(runtime, None).await?;
        let sid = SessionId(
            text_of(params.get("sessionId").unwrap_or(&serde_json::Value::Null))
                .trim()
                .to_string(),
        );
        let (_ws2, _ns, _coord) = resolve_s2_ctx(runtime, Some(ws.clone())).await?;
        let is_roost = match load_session_meta_fields_strict(runtime, &ws, &sid).await {
            Ok((_, fields)) => is_roost_session(&fields),
            Err(err) if err.kind == PortErrorKind::NotFound => false,
            Err(err) => return Err(err),
        };
        let (_, notice) = proposal_notice(runtime, &ws, &params, is_roost, false).await?;
        if notice.name != "schedule_edit_proposal"
            || !proposal_id_ok(
                notice
                    .meta
                    .get("proposalId")
                    .unwrap_or(&serde_json::Value::Null),
            )
            || !proposal_id_ok(
                notice
                    .meta
                    .get("scheduleId")
                    .unwrap_or(&serde_json::Value::Null),
            )
        {
            return Err(proposal_error("proposal_unavailable"));
        }
        let (_, prompt, _) = edit_patch(&notice.meta)?;
        let target = schedule_edit_target(
            runtime,
            &ws,
            text_of(params.get("sessionId").unwrap_or(&serde_json::Value::Null)),
            &notice.meta,
            &user_id,
        )
        .await?;
        let Some(document) = target.document else {
            return Ok(json!({ "state": "unavailable", "isOwner": false, "timeZone": "UTC" }));
        };
        let mut result = json!({
            "state": target.state, "isOwner": target.is_owner,
            "currentTitle": document.definition.get("title").unwrap_or(&serde_json::Value::Null),
            "currentRule": schedule_rule_of(document.definition.get("trigger").unwrap_or(&serde_json::Value::Null)),
            "timeZone": target.time_zone,
        });
        if let Some(diff) = prompt
            .and_then(|p| diff_prompt_lines(&document.prompt, &p))
            .filter(|d| d.len() <= PROMPT_DIFF_LINES)
        {
            crate::util::json_set(&mut result, "promptDiff", json!(diff))?;
        }
        Ok(result)
    };
    run.await.map_err(|err: PortError| {
        let code = err
            .message
            .split(':')
            .next()
            .unwrap_or_default()
            .trim()
            .to_string();
        if matches!(
            err.kind,
            PortErrorKind::Forbidden
                | PortErrorKind::Unauthorized
                | PortErrorKind::Unavailable
                | PortErrorKind::Timeout
        ) || PROPOSAL_KNOWN_CODES.contains(&code.as_str())
        {
            err
        } else {
            proposal_error("proposal_unavailable")
        }
    })
}

/// Web `resolveScheduleProposalTarget` + `ScheduleProposalNotice.create`.
async fn create_proposed_schedule(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    session_id: &str,
    meta: &Value,
    user_id: &str,
) -> PortResult<String> {
    let proposal_id =
        text_of(meta.get("proposalId").unwrap_or(&serde_json::Value::Null)).to_string();
    let title = bounded_text(meta.get("title").unwrap_or(&serde_json::Value::Null), 200)
        .map(str::trim)
        .filter(|t| !t.is_empty());
    let prompt = bounded_text(
        meta.get("prompt").unwrap_or(&serde_json::Value::Null),
        32768,
    )
    .filter(|p| !p.is_empty());
    let rule = proposal_rule(meta.get("rule").unwrap_or(&serde_json::Value::Null));
    let (Some(title), Some(prompt), Some(rule)) = (title, prompt, rule) else {
        return Err(proposal_error("proposal_unavailable"));
    };
    let session_room = format!("session-{session_id}");
    let (_, meta_rows) = load_meta_docs_cas(runtime, ws, &[&session_room]).await?;
    if !session_present(&meta_rows, &session_room) {
        return Err(proposal_error("proposal_unavailable"));
    }
    let session = doc_fields_from_meta(&meta_rows, &session_room);
    if session.is_empty() {
        return Err(proposal_error("proposal_unavailable"));
    }
    let session_text = |k: &str| {
        session
            .get(k)
            .and_then(Value::as_str)
            .unwrap_or_default()
            .trim()
            .to_string()
    };
    let named = meta.get("target").unwrap_or(&serde_json::Value::Null);
    let session_machine = session_text("machineId");
    let session_agent = session_text("agentConfigId");
    let agent_config_id = named
        .get("agentConfigId")
        .unwrap_or(&serde_json::Value::Null)
        .as_str()
        .map(ToOwned::to_owned)
        .unwrap_or_else(|| session_agent.clone());
    if named
        .get("agentRoleId")
        .is_some_and(serde_json::Value::is_string)
    {
        // Role-targeted proposals resolve through the Role's machines.
        return Err(proposal_error("schedule_target_unavailable"));
    }
    let machine_id = named
        .get("machineId")
        .unwrap_or(&serde_json::Value::Null)
        .as_str()
        .map(ToOwned::to_owned)
        .unwrap_or_else(|| session_machine.clone());
    let rows = super::read_machine_rows(runtime, ws, &machine_id)
        .await
        .unwrap_or_default();
    let agent = rows
        .iter()
        .find(|r| {
            matches!(r.key.as_slice(), [k0, k1] if k0 == "agentConfig" && k1 == agent_config_id.as_str())
        })
        .and_then(|r| r.value.clone())
        .filter(|v| v.get("machineId").unwrap_or(&serde_json::Value::Null) == machine_id.as_str())
        .ok_or_else(|| proposal_error("schedule_target_unavailable"))?;
    let machine_doc_id = format!("machine-{machine_id}");
    let (_, machine_rows) = load_meta_docs_cas(runtime, ws, &[&machine_doc_id]).await?;
    let (host_owner, zone) = schedule_machine(&machine_rows, &machine_id);
    if host_owner != user_id {
        return Err(proposal_error("schedule_not_owner"));
    }
    let mut agent_json = json!({ "agentConfigId": agent_config_id });
    if session_agent == agent_config_id {
        let sid = SessionId(session_id.to_string());
        let latest = if session_text("historyBackend") == "roost" {
            let (_ws2, ns, session_coord) = resolve_s2_ctx(runtime, Some(ws.clone())).await?;
            let encrypted = matches!(
                runtime.e2ee_engine().workspace_security_mode(ws),
                WorkspaceSecurityMode::Encrypted { .. }
            );
            if encrypted {
                session_coord.ensure_local_owner_hex().await;
            }
            let local_owner_hex = session_coord.roost_projection_options().local_owner_hex;
            match find_latest_roost_user_turn(
                &ns,
                ws,
                &sid,
                roost_read_sync(runtime, ws),
                encrypted,
                local_owner_hex,
            )
            .await
            {
                Ok(Some(user_entry)) => user_entry
                    .get("inputConfig")
                    .cloned()
                    .unwrap_or(serde_json::Value::Null),
                Ok(None) => Value::Null,
                Err(err) => return Err(map_roost_read_error(runtime, ws, err).await),
            }
        } else {
            let ns = runtime.open_namespace(ws).await?;
            let root = match read_session_doc_root_strict(runtime, &ns, ws, &sid).await {
                Ok((_, r)) => r,
                Err(err) if err.kind == PortErrorKind::NotFound => Value::Null,
                Err(err) => return Err(err),
            };
            root.get("history")
                .unwrap_or(&serde_json::Value::Null)
                .as_array()
                .into_iter()
                .flatten()
                .rev()
                .find(|e| e.get("role").unwrap_or(&serde_json::Value::Null) == "user")
                .map(|e| {
                    e.get("inputConfig")
                        .cloned()
                        .unwrap_or(serde_json::Value::Null)
                })
                .unwrap_or(Value::Null)
        };
        for key in ["modeId", "modelId"] {
            if let Some(v) = latest
                .get(key)
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|v| !v.is_empty())
                && let Some(obj) = agent_json.as_object_mut()
            {
                obj.insert(key.to_owned(), json!(v));
            }
        }
        let options: serde_json::Map<String, Value> = latest
            .get("configOptionValues")
            .unwrap_or(&serde_json::Value::Null)
            .as_object()
            .into_iter()
            .flatten()
            .filter(|(k, v)| !v.is_null() && !lody_mobile_projection::sensitive_role_option_key(k))
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();
        if !options.is_empty() {
            crate::util::json_set(
                &mut agent_json,
                "configOptionValues",
                Value::Object(options),
            )?;
        }
    } else if agent.get("cliType").unwrap_or(&serde_json::Value::Null) == "builtin"
        && let Some((_, mode)) = BUILTIN_DEFAULT_MODES
            .iter()
            .find(|(t, _)| agent.get("agentType").unwrap_or(&serde_json::Value::Null) == *t)
    {
        crate::util::json_set(&mut agent_json, "modeId", json!(mode))?;
    }
    let destination = match meta
        .get("destination")
        .and_then(|v| v.get("kind"))
        .and_then(serde_json::Value::as_str)
    {
        Some("own_session") => json!({ "kind": "own_session", "epoch": 0 }),
        Some("existing_session") => json!({ "kind": "existing_session",
            "sessionId": meta.get("destination").and_then(|v| v.get("sessionId")).unwrap_or(&serde_json::Value::Null) }),
        _ => json!({ "kind": "new_session" }),
    };
    let project = if destination.get("kind").unwrap_or(&serde_json::Value::Null) == "new_session" {
        let repo = session_text("repoFullName");
        let branch = session_text("baseBranch");
        [
            meta.get("target")
                .and_then(|v| v.get("project"))
                .cloned()
                .unwrap_or(serde_json::Value::Null),
            session.get("project").cloned().unwrap_or(Value::Null),
            json!({ "kind": "github", "repoFullName": repo,
                "branch": if branch.is_empty() { "main".to_string() } else { branch } }),
        ]
        .iter()
        .find_map(|p| schedule_project_ref(p).ok().filter(|v| !v.is_null()))
        .unwrap_or(Value::Null)
    } else {
        Value::Null
    };
    let now = now_epoch_ms(runtime);
    let trigger = schedule_trigger_of(&rule, zone.as_deref().unwrap_or("UTC"), now, None)?;
    let ns = runtime.open_namespace(ws).await?;
    let activity_id = format!("proposal-{proposal_id}");
    save_schedule(
        &ns,
        ws,
        ScheduleSave {
            schedule_id: &proposal_id,
            input: json!({ "title": title, "prompt": prompt, "machineId": machine_id,
                "agent": agent_json, "project": project, "destination": destination,
                "trigger": trigger }),
            actor: user_id,
            now,
            activity_id: &activity_id,
            create: true,
        },
    )
    .await?;
    Ok(proposal_id)
}

async fn apply_schedule_edit(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    session_id: &str,
    meta: &Value,
    user_id: &str,
) -> PortResult<()> {
    let target = schedule_edit_target(runtime, ws, session_id, meta, user_id).await?;
    match target.state {
        "unavailable" => return Err(proposal_error("proposal_unavailable")),
        "stale" => return Err(proposal_error("schedule_edit_stale")),
        "not_owner" => return Err(proposal_error("schedule_not_owner")),
        "target_unavailable" => return Err(proposal_error("schedule_target_unavailable")),
        _ => {}
    }
    let Some(document) = target.document else {
        return Err(proposal_error("proposal_unavailable"));
    };
    let (title, prompt, rule) = if target.landed {
        (None, None, None)
    } else {
        edit_patch(meta)?
    };
    let current = &document.definition;
    let now = now_epoch_ms(runtime);
    let trigger = match rule {
        Some(rule) => schedule_trigger_of(
            &rule,
            &target.time_zone,
            now,
            Some(current.get("trigger").unwrap_or(&serde_json::Value::Null)),
        )?,
        None => current
            .get("trigger")
            .cloned()
            .unwrap_or(serde_json::Value::Null),
    };
    let ns = runtime.open_namespace(ws).await?;
    save_schedule(
        &ns,
        ws,
        ScheduleSave {
            schedule_id: text_of(meta.get("scheduleId").unwrap_or(&serde_json::Value::Null)),
            input: json!({
                "title": title.unwrap_or_else(|| text_of(current.get("title").unwrap_or(&serde_json::Value::Null)).to_string()),
                "prompt": prompt.unwrap_or_else(|| document.prompt.clone()),
                "machineId": current.get("machineId").unwrap_or(&serde_json::Value::Null), "agent": current.get("agent").unwrap_or(&serde_json::Value::Null),
                "project": current.get("project").unwrap_or(&serde_json::Value::Null), "destination": current.get("destination").unwrap_or(&serde_json::Value::Null),
                "trigger": trigger,
            }),
            actor: user_id,
            now,
            activity_id: &target.activity_id,
            create: false,
        },
    )
    .await
}

/// `saveRole`: a create retry never replaces a Role that has since been edited.
async fn save_proposed_role(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    meta: &Value,
    user_id: &str,
) -> PortResult<()> {
    let command = meta.get("command").unwrap_or(&serde_json::Value::Null);
    let role_id = text_of(meta.get("roleId").unwrap_or(&serde_json::Value::Null));
    let listed = super::catalog::handle_agent_roles(
        runtime,
        Some(ws.clone()),
        json!({ "action": "list", "workspaceId": ws.0, "userId": user_id }),
    )
    .await?;
    let current = listed
        .get("roles")
        .unwrap_or(&serde_json::Value::Null)
        .as_array()
        .into_iter()
        .flatten()
        .find(|r| r.get("id").unwrap_or(&serde_json::Value::Null) == role_id)
        .cloned();
    let save = if command.get("action").unwrap_or(&serde_json::Value::Null) == "create" {
        if current.is_some() {
            return Ok(());
        }
        json!({
            "action": "save", "workspaceId": ws.0, "userId": user_id, "id": role_id, "base": null,
            "fields": {
                "name": text_of(command.get("name").unwrap_or(&serde_json::Value::Null)),
                "description": text_of(command.get("description").unwrap_or(&serde_json::Value::Null)),
                "promptPrefix": text_of(command.get("promptPrefix").unwrap_or(&serde_json::Value::Null)).trim(),
                "visibility": "private",
            },
            "targets": [{ "machineId": command.get("machineId").unwrap_or(&serde_json::Value::Null), "agentConfigId": command.get("agentConfigId").unwrap_or(&serde_json::Value::Null) }],
        })
    } else {
        let current = current.ok_or_else(|| proposal_error("proposal_unavailable"))?;
        if current
            .get("ownerUserId")
            .unwrap_or(&serde_json::Value::Null)
            != user_id
        {
            return Err(proposal_error("role_read_only"));
        }
        let patch = command.get("patch").unwrap_or(&serde_json::Value::Null);
        let pick = |k: &str| {
            patch.get(k).and_then(Value::as_str).map_or_else(
                || current.get(k).cloned().unwrap_or(Value::Null),
                |v| json!(v),
            )
        };
        json!({
            "action": "save", "workspaceId": ws.0, "userId": user_id, "id": current.get("id").unwrap_or(&serde_json::Value::Null),
            "base": current,
            "fields": {
                "name": pick("name"), "description": pick("description"),
                "promptPrefix": text_of(&pick("promptPrefix")).trim(),
                "visibility": current.get("visibility").unwrap_or(&serde_json::Value::Null),
            },
        })
    };
    super::catalog::handle_agent_roles(runtime, Some(ws.clone()), save).await?;
    Ok(())
}

pub(super) async fn handle_decide_proposal(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let ws = effective_workspace.ok_or_else(|| {
        PortError::new(PortErrorKind::InvalidInput, "invalid_params: workspaceId")
    })?;
    let accept = match params.get("decision").and_then(serde_json::Value::as_str) {
        Some("accept") => true,
        Some("dismiss") => false,
        _ => {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "invalid_params: decision",
            ));
        }
    };
    let session_id = text_of(params.get("sessionId").unwrap_or(&serde_json::Value::Null))
        .trim()
        .to_string();
    let run = async {
        pregate_workspace_write(runtime, &ws).await?;
        let sid = SessionId(session_id.clone());
        let (_meta_tx, meta_fields) = load_session_meta_for_write(runtime, &ws, &sid)
            .await
            .map_err(|err| {
                if matches!(
                    err.kind,
                    PortErrorKind::Forbidden | PortErrorKind::CapabilityUnavailable
                ) {
                    err
                } else {
                    proposal_error("session_not_ready")
                }
            })?;
        let is_roost = is_roost_session(&meta_fields);
        let encrypted = matches!(
            runtime.e2ee_engine().workspace_security_mode(&ws),
            WorkspaceSecurityMode::Encrypted { .. }
        );
        if is_roost {
            assert_roost_write_allowed(runtime, &ws, &meta_fields, None).await?;
        } else if encrypted {
            check_encrypted_e2ee_write_gate(runtime, &ws).await?;
        }
        super::require_writable(runtime, &ws)?;
        let user_id = super::require_user_id(runtime, None).await?;
        let (storage, notice) = proposal_notice(runtime, &ws, &params, is_roost, true).await?;
        let meta = &notice.meta;
        match notice.name.as_str() {
            "agent_role_proposal" => {
                if !proposal_id_ok(meta.get("roleId").unwrap_or(&serde_json::Value::Null))
                    || !proposal_id_ok(
                        meta.get("requesterUserId")
                            .unwrap_or(&serde_json::Value::Null),
                    )
                    || !meta
                        .get("command")
                        .is_some_and(serde_json::Value::is_object)
                {
                    return Err(proposal_error("proposal_unavailable"));
                }
                if meta
                    .get("requesterUserId")
                    .unwrap_or(&serde_json::Value::Null)
                    != user_id.as_str()
                {
                    return Err(proposal_error("proposal_not_requester"));
                }
                if let Some(outcome) = meta.get("outcome").and_then(serde_json::Value::as_str) {
                    confirm_existing_notice_if_pending(runtime, &ws, &storage).await?;
                    return Ok(json!({ "outcome": outcome }));
                }
                if accept {
                    save_proposed_role(runtime, &ws, meta, &user_id).await?;
                }
                let outcome = if accept { "saved" } else { "dismissed" };
                write_notice_meta(
                    runtime,
                    &ws,
                    &storage,
                    &notice,
                    json!({ "outcome": outcome }),
                )
                .await?;
                Ok(json!({ "outcome": outcome }))
            }
            "schedule_proposal" => {
                if !proposal_id_ok(meta.get("proposalId").unwrap_or(&serde_json::Value::Null)) {
                    return Err(proposal_error("proposal_unavailable"));
                }
                if let Some(outcome) = meta.get("outcome").and_then(serde_json::Value::as_str) {
                    confirm_existing_notice_if_pending(runtime, &ws, &storage).await?;
                    let mut result = json!({ "outcome": outcome });
                    if outcome == "created"
                        && proposal_id_ok(
                            meta.get("scheduleId").unwrap_or(&serde_json::Value::Null),
                        )
                    {
                        crate::util::json_set(
                            &mut result,
                            "scheduleId",
                            meta.get("scheduleId")
                                .cloned()
                                .unwrap_or(serde_json::Value::Null),
                        )?;
                    }
                    return Ok(result);
                }
                if !accept {
                    write_notice_meta(
                        runtime,
                        &ws,
                        &storage,
                        &notice,
                        json!({ "outcome": "dismissed" }),
                    )
                    .await?;
                    return Ok(json!({ "outcome": "dismissed" }));
                }
                let schedule_id =
                    create_proposed_schedule(runtime, &ws, &session_id, meta, &user_id).await?;
                write_notice_meta(
                    runtime,
                    &ws,
                    &storage,
                    &notice,
                    json!({ "outcome": "created", "scheduleId": schedule_id }),
                )
                .await?;
                Ok(json!({ "outcome": "created", "scheduleId": schedule_id }))
            }
            "schedule_edit_proposal" => {
                if !proposal_id_ok(meta.get("proposalId").unwrap_or(&serde_json::Value::Null))
                    || !proposal_id_ok(meta.get("scheduleId").unwrap_or(&serde_json::Value::Null))
                {
                    return Err(proposal_error("proposal_unavailable"));
                }
                if let Some(outcome) = meta.get("outcome").and_then(serde_json::Value::as_str) {
                    confirm_existing_notice_if_pending(runtime, &ws, &storage).await?;
                    let mut result = json!({ "outcome": outcome });
                    if outcome == "applied" {
                        crate::util::json_set(
                            &mut result,
                            "scheduleId",
                            meta.get("scheduleId")
                                .cloned()
                                .unwrap_or(serde_json::Value::Null),
                        )?;
                    }
                    return Ok(result);
                }
                if accept {
                    apply_schedule_edit(runtime, &ws, &session_id, meta, &user_id).await?;
                } else {
                    let live =
                        schedule_edit_target(runtime, &ws, &session_id, meta, &user_id).await?;
                    if live.state != "unavailable" && !live.is_owner {
                        return Err(proposal_error("schedule_not_owner"));
                    }
                }
                let outcome = if accept { "applied" } else { "dismissed" };
                write_notice_meta(
                    runtime,
                    &ws,
                    &storage,
                    &notice,
                    json!({ "outcome": outcome }),
                )
                .await?;
                let mut result = json!({ "outcome": outcome });
                if accept {
                    crate::util::json_set(
                        &mut result,
                        "scheduleId",
                        meta.get("scheduleId")
                            .cloned()
                            .unwrap_or(serde_json::Value::Null),
                    )?;
                }
                Ok(result)
            }
            _ => Err(proposal_error("proposal_unavailable")),
        }
    };
    run.await.map_err(proposal_write_error)
}
