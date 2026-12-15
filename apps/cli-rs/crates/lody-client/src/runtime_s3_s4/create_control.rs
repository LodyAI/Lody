//! Wave S4 handlers: `createSession`, `createTab`, `controlTurn`, and `respondPermission`.

use std::collections::BTreeMap;

use lody_mobile_projection::roost_history::{RawRoostTurn, reconstruct_roost_entries};
use lody_mobile_projection::{
    ControlTurnAction, ControlTurnParams, ControlTurnResult, CreateSessionParams,
    CreateSessionRejectReason, CreateSessionResult, CreateTabParams, CreatedSession, FlockRow,
    OpenSessionParams, QuotaReason, RespondPermissionParams, RespondPermissionResult,
    RespondPermissionResultState, SendTurnParams, append_message_quotes, build_queue_task_preview,
    check_session_quota_reason, count_active_workspace_sessions, doc_fields_from_meta,
    normalize_and_validate_attachments, resolve_tab_owner_meta, session_present,
    validate_config_option_values, validate_uuid_like,
};
use lody_ports::{PortError, PortErrorKind, PortResult, SessionId, WorkspaceId};
use loro_repo_client::RoostWriteBatchOpts;
use loro_repo_client::loro_repo_types::repo_meta::{set_doc_meta_field, upsert_doc};
use loro_repo_client::loro_repo_types::{RoomKey, RoostBatchWrite, WritePrecondition};
use serde_json::{Map, Value, json};

use super::send_queue::build_turn_input_config;
use super::{
    S3_S4_CAS_RETRIES, apply_doc_patch_cas, batch_session_meta_cas, best_effort_feature_rpc,
    decode_params, derive_owner_hex_from_seed, encode_result, load_session_meta_fields_cas,
    now_epoch_ms, now_iso, read_machine_rows, read_mode, read_session_doc_root, require_user_id,
    require_writable, resolve_s1_ctx, resolve_s2_ctx, trimmed_str, validate_non_empty_session_id,
};
use crate::catalog_sync::{map_to_flock_rows, scan_flock_room_all};
use crate::commands::is_precondition_failed;
use crate::error::map_client_err;
use crate::rooms::{session_doc, session_doc_id, session_roost_id, wire_value_from_json};
use crate::runtime::LodyClientRuntime;
use crate::runtime_s1::random_uuid_v4;

const DEFAULT_SESSION_TITLE: &str = "New Session";

pub(super) async fn handle_create_session(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let parsed: CreateSessionParams = decode_params("createSession", params)?;
    require_writable(runtime)?;

    let user_id = require_user_id(runtime, parsed.user_id.as_deref()).await?;
    let (ws, ns, catalog_coord) = resolve_s1_ctx(runtime, effective_workspace.clone()).await?;
    let (_ws2, _ns2, session_coord) = resolve_s2_ctx(runtime, effective_workspace).await?;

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
        None => random_uuid_v4(),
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
    let history_backend = if parsed.prefer_roost == Some(true) {
        "roost"
    } else {
        "loro"
    };

    let tab_owner = parsed
        .parent_session_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .and_then(|parent_id| resolve_tab_owner_meta(&meta_rows, parent_id));

    // A catalog selection names a machine and its local project. Build a fresh
    // reference instead of copying another session's checkout options or stale id-only metadata.
    let project_obj = if tab_owner.is_none()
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
    let (composed_text, spans) = append_message_quotes(&raw_prompt, Vec::new(), &quotes);
    let has_initial_turn = !composed_text.is_empty() || !attachments.is_empty();

    let now_ms = now_epoch_ms(runtime);
    let iso = now_iso(now_ms);
    let initial_turn_id = has_initial_turn.then(|| {
        parsed
            .turn_id
            .as_deref()
            .or(parsed.id.as_deref())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
            .unwrap_or_else(random_uuid_v4)
    });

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
    if let Some(ref tid) = initial_turn_id {
        meta_map.push(("messageQueueUpdatedAt", json!(now_ms)));
        meta_map.push(("latestUserMsgId", json!(tid)));
    }

    let meta_kv: BTreeMap<String, Value> = meta_map
        .iter()
        .map(|(k, v)| ((*k).to_string(), v.clone()))
        .collect();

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
            agent_role_id: parsed.agent_role_id.as_ref().map(|r| {
                lody_mobile_projection::ClearableString {
                    value: Some(r.clone()),
                }
            }),
            mcp_server_ids: parsed.mcp_server_ids.clone(),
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
    init_new_session_doc_cas(
        &doc,
        read_mode(runtime),
        &sid,
        tab_owner
            .as_ref()
            .map(|(owner, _)| owner.as_str())
            .or(parsed.parent_session_id.as_deref()),
        initial_mq_item.as_ref(),
    )
    .await?;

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
    require_writable(runtime)?;

    let (ws, _ns, catalog_coord) = resolve_s1_ctx(runtime, effective_workspace.clone()).await?;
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
        user_id: trimmed_str(parent_fields.get("userId")),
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
    require_writable(runtime)?;
    let sid = validate_non_empty_session_id(&parsed.session_id)?;

    let (ws, ns, catalog_coord) = resolve_s1_ctx(runtime, effective_workspace.clone()).await?;
    let (_ws2, _ns2, session_coord) = resolve_s2_ctx(runtime, effective_workspace).await?;

    let (_meta_tx, meta_fields) = load_session_meta_fields_cas(runtime, &ws, &sid).await?;
    if meta_fields.get("isArchived").and_then(Value::as_bool) == Some(true) {
        return Err(PortError::new(PortErrorKind::Conflict, "session_archived"));
    }

    let doc = session_doc(&ns, &sid);
    let mode = read_mode(runtime);
    let (_tx_id, root_val) = read_session_doc_root(&doc, mode).await?;
    let (_synced, _tracked_doc, tracked_roost) = session_coord
        .session_doc_and_roost_snapshot(&sid)
        .unwrap_or((false, None, Vec::new()));

    let active_turn_id = Some(parsed.turn_id.trim())
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .or_else(|| resolve_active_turn_id_for_cancel(&root_val, &tracked_roost, &meta_fields));

    let request_id = parsed
        .request_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .unwrap_or_else(random_uuid_v4);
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
        let rpc_method = match parsed.action {
            ControlTurnAction::Stop | ControlTurnAction::Cancel => "session/cancel",
            ControlTurnAction::Steer => "session/steer",
        };
        drop(
            best_effort_feature_rpc(
                runtime,
                &ws,
                &machine_id,
                rpc_method,
                json!({
                    "sessionId": sid.0,
                    "requestId": request_id,
                    "turnId": cancel_turn_id,
                    "pauseInbox": pause_inbox,
                }),
            )
            .await,
        );
    }

    catalog_coord.flush_after_mutation().await?;
    drop(session_coord.refresh_session(&sid, false, true).await);

    let out = match parsed.action {
        ControlTurnAction::Stop | ControlTurnAction::Cancel => ControlTurnResult::Stopped,
        ControlTurnAction::Steer => ControlTurnResult::Applied,
    };
    encode_result("controlTurn", out)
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
    let outcome_val = if let Some(explicit) = parsed.outcome.filter(|v| v.is_object()) {
        explicit
    } else if cancelled {
        json!({ "outcome": "cancelled" })
    } else {
        build_permission_outcome(&option_id, answers_val.as_ref())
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
            answered["outcome"] = outcome_val.clone();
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
    if let Some((assistant_id, existing_outcome)) =
        find_roost_permission_turn(&tracked_roost, target_entry_id, target_item_id, &request_id)
    {
        if let Some(ref existing) = existing_outcome {
            let state = if same_permission_outcome(existing, &outcome_val) {
                RespondPermissionResultState::Accepted
            } else {
                RespondPermissionResultState::Conflict
            };
            return encode_result("respondPermission", RespondPermissionResult { state });
        }

        let seed_b64 = parsed
            .writer_seed_b64
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                PortError::new(
                    PortErrorKind::CapabilityUnavailable,
                    "roost_writer_seed_required",
                )
            })?;
        let owner_hex = match parsed
            .owner_hex
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            Some(hex_str) => hex_str.to_string(),
            None => derive_owner_hex_from_seed(seed_b64)?,
        };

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
        if let Some(created) = create_res.updates.first() {
            drop(
                roost
                    .write_batch(
                        vec![RoostBatchWrite::Seal {
                            turn_id_hex: created.turn_id_hex.clone(),
                            expected_next_seq: created.seq,
                        }],
                        RoostWriteBatchOpts {
                            writer_seed_b64: seed_b64.to_string(),
                            ..RoostWriteBatchOpts::default()
                        },
                    )
                    .await,
            );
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
        let entries = reconstruct_roost_entries(roost_turns);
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

fn build_permission_outcome(option_id: &str, answers: Option<&Value>) -> Value {
    let mut map = Map::new();
    map.insert("outcome".to_string(), json!("selected"));
    map.insert("optionId".to_string(), json!(option_id));
    if let Some(ans) = answers
        && !ans.is_null()
    {
        map.insert("answers".to_string(), ans.clone());
    }
    Value::Object(map)
}

fn same_permission_outcome(a: &Value, b: &Value) -> bool {
    a.get("outcome") == b.get("outcome")
        && a.get("optionId") == b.get("optionId")
        && a.get("answers") == b.get("answers")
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
) -> Option<(String, Option<Value>)> {
    let entries = reconstruct_roost_entries(roost_turns);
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
                let outcome = perm.get("outcome").filter(|v| !v.is_null()).cloned();
                return Some((entry_id.to_string(), outcome));
            }
        }
    }
    None
}
