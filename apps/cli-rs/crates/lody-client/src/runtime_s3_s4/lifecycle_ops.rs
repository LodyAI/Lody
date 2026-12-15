//! Wave S4 lifecycle/tree handlers: `setCollaborationStopped`, `forkSession`,
//! `editSession`, `generateSessionTitle`, `setParentConversation`,
//! `setSessionOwner`, and `setTabClosed`.

use std::collections::{BTreeMap, BTreeSet};

use lody_mobile_projection::roost_history::{RawRoostTurn, reconstruct_roost_entries};
use lody_mobile_projection::{
    CatalogLabels, EditSessionParams, EditSessionResult, ForkSessionAction,
    ForkSessionConfirmationReason, ForkSessionDestination, ForkSessionParams,
    ForkSessionRejectReason, ForkSessionResult, ForkWorktreeStatus, GenerateSessionTitleErrorCode,
    GenerateSessionTitleParams, GenerateSessionTitleResult, SetCollaborationStoppedParams,
    SetParentConversationParams, SetSessionOwnerParams, SetTabClosedParams,
    StatusViewCommandResult, build_replacement_input, check_turn_quota_reason,
    count_billable_turns, decode_generate_session_title_reply, doc_fields_from_meta,
    editable_user_turn, extract_edit_attachments, extract_edit_text_and_quotes,
    fork_turn_reject_reason, fork_worktree_availability, map_fork_error_code, project_rows,
    session_present, supports_session_title_regeneration, validate_set_parent_conversation,
    validate_uuid_like,
};
use lody_ports::{MachineId, PortError, PortErrorKind, PortResult, SessionId, WorkspaceId};
use loro_repo_client::loro_repo_types::RoomKey;
use loro_repo_client::loro_repo_types::repo_meta::set_doc_meta_field;
use serde_json::{Value, json};

use super::send_queue::publish_send_meta_cas;
use super::{
    S3_S4_CAS_RETRIES, apply_doc_patch_cas, batch_session_meta_cas, best_effort_feature_rpc,
    decode_params, encode_result, load_session_meta_fields_cas, now_epoch_ms, now_iso,
    read_machine_acp_capability, read_machine_doc_fields, read_mode, read_session_doc_root,
    require_user_id, require_writable, resolve_s1_ctx, resolve_s2_ctx, trimmed_str,
    upsert_meta_fields_cas, validate_non_empty_session_id,
};
use crate::catalog_sync::{map_to_flock_rows, scan_flock_room_all};
use crate::rooms::{flock_delete, session_doc, session_doc_id, wire_value_from_json};
use crate::runtime::LodyClientRuntime;
use crate::runtime_s1::random_uuid_v4;

pub(super) async fn handle_set_collaboration_stopped(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let parsed: SetCollaborationStoppedParams = decode_params("setCollaborationStopped", params)?;
    require_writable(runtime)?;
    let sid = validate_non_empty_session_id(&parsed.session_id)?;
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
    let (ws, ns, catalog_coord) = resolve_s1_ctx(runtime, effective_workspace.clone()).await?;
    let (_ws2, _ns2, session_coord) = resolve_s2_ctx(runtime, effective_workspace).await?;
    let snap = catalog_coord
        .ensure_snapshot(!runtime.read_only_offline())
        .await?;

    let (_, meta_fields) = match load_session_meta_fields_cas(runtime, &ws, &sid).await {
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

    let doc = session_doc(&ns, &sid);
    let (_tx_id, root_val) = read_session_doc_root(&doc, read_mode(runtime)).await?;
    let history = load_merged_history(&session_coord, &sid, &root_val);

    if let Some(reason) = fork_turn_reject_reason(
        history.as_deref(),
        Some(&meta_fields),
        capability.as_ref(),
        parsed.source_turn_id.trim(),
        runtime.read_only_offline(),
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
            "local-project/inspect-git",
            json!({ "localProjectId": pid }),
        )
        .await
    {
        worktree_status = if probe.get("git").and_then(Value::as_bool) == Some(true) {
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

    require_writable(runtime)?;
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
        None => random_uuid_v4(),
    };

    let mid = machine_id.ok_or_else(|| {
        PortError::new(PortErrorKind::CapabilityUnavailable, "machine_unavailable")
    })?;
    let user_id = require_user_id(runtime, None).await?;
    let rpc_payload = json!({
        "sourceSessionId": sid.0,
        "sourceTurnId": parsed.source_turn_id.trim(),
        "targetSessionId": target_session_id,
        "userId": user_id,
        "destination": match destination {
            ForkSessionDestination::Shared => "shared",
            ForkSessionDestination::NewWorktree => "new_worktree",
        },
        "acknowledgeDirtySource": parsed.acknowledge_dirty_source.unwrap_or(false),
    });

    match best_effort_feature_rpc(runtime, &ws, &mid, "session/fork", rpc_payload).await {
        Ok(reply) => {
            if reply.get("confirmationRequired").and_then(Value::as_bool) == Some(true)
                || reply.get("state").and_then(Value::as_str) == Some("confirmation_required")
            {
                return encode_result(
                    "forkSession",
                    ForkSessionResult::ConfirmationRequired {
                        reason: ForkSessionConfirmationReason::SourceWorktreeDirty,
                    },
                );
            }
            if reply.get("ok").and_then(Value::as_bool) == Some(false)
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
    let (ws, ns, catalog_coord) = resolve_s1_ctx(runtime, effective_workspace.clone()).await?;
    let (_ws2, _ns2, session_coord) = resolve_s2_ctx(runtime, effective_workspace).await?;

    let (_meta_tx, meta_fields) = load_session_meta_fields_cas(runtime, &ws, &sid).await?;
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

    let doc = session_doc(&ns, &sid);
    let mode = read_mode(runtime);
    let (_tx_id, root_val) = read_session_doc_root(&doc, mode).await?;
    let history = load_merged_history(&session_coord, &sid, &root_val).unwrap_or_default();

    match parsed {
        EditSessionParams::Read {
            expected_user_turn_id,
            id,
            ..
        } => {
            let expected_tid = expected_user_turn_id.trim();
            let turn = editable_user_turn(&history, &meta_fields, capability.as_ref())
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
            require_writable(runtime)?;
            let expected_tid = expected_user_turn_id.trim().to_string();
            let turn = editable_user_turn(&history, &meta_fields, capability.as_ref())
                .filter(|t| t.get("id").and_then(Value::as_str) == Some(expected_tid.as_str()))
                .ok_or_else(|| PortError::new(PortErrorKind::NotFound, "turn_not_editable"))?;

            let mq = root_val
                .get("mq")
                .and_then(Value::as_array)
                .map(Vec::as_slice)
                .unwrap_or(&[]);
            let billable = session_coord
                .billable_turn_count(&sid)
                .or_else(|| Some(count_billable_turns(&history, mq)));
            if let Some(reason) = check_turn_quota_reason(billing_entitlement.as_ref(), billable) {
                let reason_str = serde_json::to_value(reason)
                    .ok()
                    .and_then(|v| v.as_str().map(ToOwned::to_owned))
                    .unwrap_or_else(|| "free_session_turn_limit_reached".to_string());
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
                .unwrap_or_else(|| expected_tid.clone());
            let now_ms = now_epoch_ms(runtime);
            let now_iso_str = now_iso(now_ms);
            let eff_uid = require_user_id(runtime, Some(&user_id)).await?;

            // Patch Loro history entry if present in Loro doc root.
            let mut updated_doc = None;
            for _attempt in 0..S3_S4_CAS_RETRIES {
                let (room_tx_id, cur_root) = read_session_doc_root(&doc, mode).await?;
                let cur_hist = cur_root
                    .get("history")
                    .and_then(Value::as_array)
                    .map(Vec::as_slice)
                    .unwrap_or(&[]);
                let Some(idx) = cur_hist.iter().position(|e| {
                    e.get("role").and_then(Value::as_str) == Some("user")
                        && e.get("id").and_then(Value::as_str) == Some(expected_tid.as_str())
                }) else {
                    break;
                };
                let ops = vec![
                    json!({
                        "op": "set",
                        "path": ["history", idx, "inputConfig"],
                        "value": new_cfg.clone(),
                    }),
                    json!({
                        "op": "set",
                        "path": ["history", idx, "status"],
                        "value": "pending",
                    }),
                    json!({
                        "op": "set",
                        "path": ["history", idx, "timestamp"],
                        "value": now_iso_str,
                    }),
                    json!({
                        "op": "set",
                        "path": ["history", idx, "userId"],
                        "value": eff_uid,
                    }),
                ];
                if (apply_doc_patch_cas(&doc, ops, room_tx_id).await?).is_ok() {
                    if let Ok((_, fresh)) = read_session_doc_root(&doc, mode).await {
                        updated_doc = Some(fresh);
                    }
                    break;
                }
            }

            publish_send_meta_cas(runtime, &ws, &ns, &sid, &new_turn_id, now_ms, true).await?;
            if let Some(doc_val) = updated_doc {
                session_coord.set_doc_value_and_flush(&sid, doc_val);
            }

            if let Some(mid) = trimmed_str(meta_fields.get("machineId")) {
                drop(
                    best_effort_feature_rpc(
                        runtime,
                        &ws,
                        &mid,
                        "session/edit-turn",
                        json!({
                            "sessionId": sid.0,
                            "expectedUserTurnId": expected_tid,
                            "turnId": new_turn_id,
                            "userId": eff_uid,
                            "inputConfig": new_cfg,
                        }),
                    )
                    .await,
                );
            }

            catalog_coord.flush_after_mutation().await?;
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
            let (ws, ns, catalog_coord) = resolve_s1_ctx(runtime, effective_workspace).await?;
            let snap = catalog_coord
                .ensure_snapshot(!runtime.read_only_offline())
                .await?;

            let (_, meta_fields) = match load_session_meta_fields_cas(runtime, &ws, &sid).await {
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
            let user_id = runtime.resolved_user_id().await;
            let rpc_req_id = random_uuid_v4();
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
    require_writable(runtime)?;
    let sid = validate_non_empty_session_id(&parsed.session_id)?;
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
        let current_parent = trimmed_str(current_fields.get("parentConversationId"));
        if current_parent == target_parent {
            return encode_result(
                "setParentConversation",
                StatusViewCommandResult { writes: 0 },
            );
        }

        let op = match target_parent {
            Some(ref parent_id) => set_doc_meta_field(
                &doc_id,
                "parentConversationId",
                wire_value_from_json(&Value::String(parent_id.clone()))?,
            ),
            None => flock_delete(&["m", &doc_id, "parentConversationId"]),
        };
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
    require_writable(runtime)?;
    let sid = validate_non_empty_session_id(&parsed.session_id)?;
    let owner = parsed.user_id.trim();
    if owner.is_empty() {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "invalid_session: userId must not be empty",
        ));
    }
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
    require_writable(runtime)?;
    let sid = validate_non_empty_session_id(&parsed.session_id)?;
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
        if row.key.len() >= 2
            && row.key[0].as_str() == Some("e")
            && row.value == Some(Value::Bool(true))
            && let Some(doc_id) = row.key[1].as_str()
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

pub(crate) fn load_merged_history(
    session_coord: &crate::session_sync::WorkspaceSessionCoordinator,
    sid: &SessionId,
    root_val: &Value,
) -> Option<Vec<Value>> {
    let doc_history = root_val
        .get("history")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let roost_turns: Vec<RawRoostTurn> = session_coord
        .session_doc_and_roost_snapshot(sid)
        .map(|(_, _, r)| r)
        .unwrap_or_default();
    if roost_turns.is_empty() {
        return Some(doc_history);
    }
    let roost_entries = reconstruct_roost_entries(&roost_turns);
    Some(
        lody_mobile_projection::roost_history::merge_loro_and_roost_entries(
            &doc_history,
            &roost_entries,
        ),
    )
}
