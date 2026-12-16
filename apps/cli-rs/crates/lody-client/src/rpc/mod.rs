//! Domain-organized runtime JSON-RPC dispatcher & shared room/CAS helpers (`R6`).

pub(crate) mod catalog;
pub(crate) mod collab;
pub(crate) mod session;
pub(crate) mod settings;

use crate::catalog_sync::{WorkspaceCatalogCoordinator, map_to_flock_rows, scan_flock_room_all};
use crate::error::map_client_err;
use crate::port::{ConnectivityMode, WorkspaceRolePolicy};
use crate::rooms::{
    json_from_wire_value, machine_flock_id, session_doc_id, wire_patch_from_ops,
    wire_path_from_segments, wire_value_from_json,
};
use crate::runtime::LodyClientRuntime;
use crate::session_sync::WorkspaceSessionCoordinator;
use crate::util::is_precondition_failed;
pub(crate) use crate::util::{decode_params, encode_result, random_uuid_v4};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use ed25519_dalek::SigningKey;
use lody_mobile_projection::{doc_fields_from_meta, session_present};
use lody_ports::{
    MachineId, PortError, PortErrorKind, PortResult, SessionId, WorkspaceId, format_iso_millis,
};
use loro_repo_client::loro_repo_types::repo_meta::set_doc_meta_field;
use loro_repo_client::loro_repo_types::{FlockOp, RoomKey, TxId, WireValue, WritePrecondition};
use loro_repo_client::{DocHandle, Namespace, ReadMode};
use serde_json::Value;
use std::collections::BTreeMap;
use std::sync::Arc;

pub(crate) const S3_S4_CAS_RETRIES: usize = 8;

pub(crate) async fn handle_runtime_call(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    method: &str,
    params: Value,
) -> PortResult<Value> {
    match method {
        // Catalog, Workspace & Discovery
        "requestCatalog" => catalog::handle_request_catalog(runtime, effective_workspace).await,
        "renameSession" => {
            catalog::handle_rename_session(runtime, effective_workspace, params).await
        }
        "pinSession" => catalog::handle_pin_session(runtime, effective_workspace, params).await,
        "archiveSession" => {
            catalog::handle_archive_session(runtime, effective_workspace, params).await
        }
        "deleteSession" => {
            catalog::handle_delete_session(runtime, effective_workspace, params).await
        }
        "restoreSessions" => {
            catalog::handle_restore_sessions(runtime, effective_workspace, params).await
        }
        "markSessionRead" => {
            catalog::handle_mark_session_read(runtime, effective_workspace, params).await
        }
        "markSessionUnread" => {
            catalog::handle_mark_session_unread(runtime, effective_workspace, params).await
        }
        "creationOptions" => {
            catalog::handle_creation_options(runtime, effective_workspace, params).await
        }
        "localProjects" => {
            catalog::handle_local_projects(runtime, effective_workspace, params).await
        }
        "projectGroups" => {
            catalog::handle_project_groups(runtime, effective_workspace, params).await
        }
        "agentProviders" => {
            catalog::handle_agent_providers(runtime, effective_workspace, params).await
        }
        "agentRoles" => catalog::handle_agent_roles(runtime, effective_workspace, params).await,
        "mcpCatalog" => catalog::handle_mcp_catalog(runtime, effective_workspace).await,
        "parentConversationCandidates" => {
            Box::pin(catalog::handle_parent_conversation_candidates(
                runtime,
                effective_workspace,
                params,
            ))
            .await
        }
        "mentionCatalog" => {
            catalog::handle_mention_catalog(runtime, effective_workspace, params).await
        }
        "promptShortcuts" => {
            catalog::handle_prompt_shortcuts(runtime, effective_workspace, params).await
        }
        "conversationMarkdown" => {
            catalog::handle_conversation_markdown(runtime, effective_workspace, params).await
        }
        "conversationShareMessages" => {
            catalog::handle_conversation_share_messages(runtime, effective_workspace, params).await
        }
        "sessionSharing" => {
            catalog::handle_session_sharing(runtime, effective_workspace, params).await
        }
        "sessionAutomation" => {
            catalog::handle_session_automation(runtime, effective_workspace, params).await
        }
        "sessionPreview" => {
            catalog::handle_session_preview(runtime, effective_workspace, params).await
        }
        "sessionWorkspacePath" => {
            catalog::handle_session_workspace_path(runtime, effective_workspace, params).await
        }
        "unlinkPullRequest" => {
            catalog::handle_unlink_pull_request(runtime, effective_workspace, params).await
        }

        // Session Execution, Queue, Control & Subscriptions
        "openSession" => session::handle_open_session(runtime, effective_workspace, params).await,
        "closeSession" => session::handle_close_session(runtime, effective_workspace, params).await,
        "ensureSession" => {
            session::handle_ensure_session(runtime, effective_workspace, params).await
        }
        "loadOlderSession" => {
            session::handle_load_older_session(runtime, effective_workspace, params).await
        }
        "releaseReserve" => {
            session::handle_release_reserve(runtime, effective_workspace, params).await
        }
        "itemDetail" => session::handle_item_detail(runtime, effective_workspace, params).await,
        "sessionLiveStatus" => {
            session::handle_session_live_status(runtime, effective_workspace, params).await
        }
        "checkTurnQuota" => {
            session::handle_check_turn_quota(runtime, effective_workspace, params).await
        }
        "sendTurn" => {
            Box::pin(session::handle_send_turn(
                runtime,
                effective_workspace,
                params,
            ))
            .await
        }
        "manageMessageQueue" => {
            session::handle_manage_message_queue(runtime, effective_workspace, params).await
        }
        "retryPendingInput" => {
            session::handle_retry_pending_input(runtime, effective_workspace, params).await
        }
        "forgetPendingInput" => {
            session::handle_forget_pending_input(runtime, effective_workspace, params).await
        }
        "createSession" => {
            Box::pin(session::control::handle_create_session(
                runtime,
                effective_workspace,
                params,
            ))
            .await
        }
        "createTab" => {
            session::control::handle_create_tab(runtime, effective_workspace, params).await
        }
        "controlTurn" => {
            session::control::handle_control_turn(runtime, effective_workspace, params).await
        }
        "respondPermission" => {
            session::control::handle_respond_permission(runtime, effective_workspace, params).await
        }
        "setCollaborationStopped" => {
            session::control::handle_set_collaboration_stopped(runtime, effective_workspace, params)
                .await
        }
        "forkSession" => {
            Box::pin(session::control::handle_fork_session(
                runtime,
                effective_workspace,
                params,
            ))
            .await
        }
        "editSession" => {
            Box::pin(session::control::handle_edit_session(
                runtime,
                effective_workspace,
                params,
            ))
            .await
        }
        "generateSessionTitle" => {
            session::control::handle_generate_session_title(runtime, effective_workspace, params)
                .await
        }
        "setParentConversation" => {
            session::control::handle_set_parent_conversation(runtime, effective_workspace, params)
                .await
        }
        "setSessionOwner" => {
            session::control::handle_set_session_owner(runtime, effective_workspace, params).await
        }
        "setTabClosed" => {
            session::control::handle_set_tab_closed(runtime, effective_workspace, params).await
        }

        // Settings & Schedules
        "schedules" => settings::handle_schedules(runtime, effective_workspace, params).await,
        "scheduleDetail" => {
            settings::handle_schedule_detail(runtime, effective_workspace, params).await
        }
        "scheduleCommand" => {
            settings::handle_schedule_command(runtime, effective_workspace, params).await
        }
        "machineSettings" => {
            settings::handle_machine_settings(runtime, effective_workspace, params).await
        }
        "projectSettings" => {
            settings::handle_project_settings(runtime, effective_workspace, params).await
        }
        "remoteSettings" => {
            settings::handle_remote_settings(runtime, effective_workspace, params).await
        }
        "snoozePresets" => {
            let now_ms =
                i64::try_from(runtime.clock_ref().now_epoch_ms().as_u64()).unwrap_or(i64::MAX);
            encode_result(
                "snoozePresets",
                lody_mobile_projection::build_snooze_presets(now_ms),
            )
        }
        "statusViewCommand" => {
            settings::handle_status_view_command(runtime, effective_workspace, params).await
        }

        // Code Collab Remote File/Diff RPC
        "listDir" => collab::handle_list_dir(runtime, effective_workspace, params).await,
        "readFile" => collab::handle_read_file(runtime, effective_workspace, params).await,
        "readFileChunk" => {
            collab::handle_read_file_chunk(runtime, effective_workspace, params).await
        }
        "fileDiff" => collab::handle_file_diff(runtime, effective_workspace, params).await,
        "workspaceChanges" => {
            collab::handle_workspace_changes(runtime, effective_workspace, params).await
        }
        "turnDiff" => collab::handle_turn_diff(runtime, effective_workspace, params).await,

        // E2EE Operations (21 methods)
        "e2eeStatus"
        | "e2eeRefresh"
        | "e2eeCreateWorkspace"
        | "e2eeAutoPair"
        | "e2eePairStart"
        | "e2eePairPoll"
        | "e2eePairListPending"
        | "e2eePairApprove"
        | "e2eeInviteCreate"
        | "e2eeInviteJoin"
        | "e2eeInviteListPending"
        | "e2eeInviteDecide"
        | "e2eeInviteRevoke"
        | "e2eeMachineOffer"
        | "e2eeMachineSharingList"
        | "e2eeMachineSharingUpdate"
        | "e2eeManageList"
        | "e2eeManageAction"
        | "e2eeMemberRetire"
        | "e2eeRecovery"
        | "e2eeReplaceCheckpoint" => {
            let mut params = params;
            if let (Some(ws), Some(obj)) = (effective_workspace, params.as_object_mut())
                && obj
                    .get("workspaceId")
                    .and_then(Value::as_str)
                    .is_none_or(|s| s.trim().is_empty())
            {
                obj.insert("workspaceId".to_string(), Value::String(ws.0));
            }
            runtime.e2ee_engine().execute_s5_rpc(method, params).await
        }

        _ => Err(PortError::new(
            PortErrorKind::CapabilityUnavailable,
            format!("unsupported_method: {method}"),
        )),
    }
}

pub(crate) fn require_writable(runtime: &LodyClientRuntime) -> PortResult<()> {
    if runtime.role_policy() == WorkspaceRolePolicy::ReadOnlyRole
        || matches!(
            runtime.connectivity_mode(),
            ConnectivityMode::OfflineLocalOnly
        )
    {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "workspace_read_only",
        ));
    }
    Ok(())
}

pub(crate) async fn require_user_id(
    runtime: &LodyClientRuntime,
    explicit: Option<&str>,
) -> PortResult<String> {
    if let Some(uid) = explicit.map(str::trim).filter(|s| !s.is_empty()) {
        return Ok(uid.to_string());
    }
    if let Some(uid) = runtime
        .resolved_user_id()
        .await
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
    {
        return Ok(uid);
    }
    Err(PortError::new(PortErrorKind::Forbidden, "unauthenticated"))
}

pub(crate) async fn resolve_s1_ctx(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
) -> PortResult<(WorkspaceId, Namespace, Arc<WorkspaceCatalogCoordinator>)> {
    let Some(ws) = effective_workspace else {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "invalid_params: workspaceId is required",
        ));
    };
    runtime.ensure_s1_workspace(&ws).await
}

pub(crate) async fn resolve_s2_ctx(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
) -> PortResult<(WorkspaceId, Namespace, Arc<WorkspaceSessionCoordinator>)> {
    let Some(ws) = effective_workspace else {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "invalid_params: workspaceId is required",
        ));
    };
    runtime.ensure_s2_workspace(&ws).await
}

pub(crate) fn read_mode(runtime: &LodyClientRuntime) -> ReadMode {
    if runtime.remote_streams_configured() {
        ReadMode::PullOnce
    } else {
        ReadMode::LocalOnly
    }
}

pub(crate) fn validate_non_empty_session_id(session_id: &str) -> PortResult<SessionId> {
    let trimmed = session_id.trim();
    if trimmed.is_empty() {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "invalid_session: sessionId must not be empty",
        ));
    }
    Ok(SessionId(trimmed.to_string()))
}

pub(crate) fn now_epoch_ms(runtime: &LodyClientRuntime) -> u64 {
    runtime.clock_ref().now_epoch_ms().as_u64()
}

pub(crate) fn now_iso(now_ms: u64) -> String {
    format_iso_millis(i64::try_from(now_ms).unwrap_or(i64::MAX))
}

pub(crate) async fn read_session_doc_root(
    doc: &DocHandle,
    mode: ReadMode,
) -> PortResult<(TxId, Value)> {
    let root_path = wire_path_from_segments(&[])?.0;
    let snap = doc.read(root_path, mode).await.map_err(map_client_err)?;
    let root_val = json_from_wire_value(WireValue(snap.value))?;
    Ok((snap.room_tx_id, root_val))
}

pub(crate) async fn apply_doc_patch_cas(
    doc: &DocHandle,
    ops: Vec<Value>,
    expected_room_tx_id: TxId,
) -> PortResult<Result<TxId, ()>> {
    let patch = wire_patch_from_ops(Value::Array(ops))?;
    let pre = WritePrecondition::Cas {
        expected_room_tx_id,
    };
    match doc.apply_patch(patch.0, Some(pre)).await {
        Ok(ack) => Ok(Ok(ack.tx_id)),
        Err(err) if is_precondition_failed(&err) => Ok(Err(())),
        Err(err) => Err(map_client_err(err)),
    }
}

pub(crate) async fn load_session_meta_fields_cas(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    sid: &SessionId,
) -> PortResult<(TxId, BTreeMap<String, Value>)> {
    let doc_id = session_doc_id(sid);
    let scan = scan_flock_room_all(runtime.repo_client(), ws, RoomKey::meta()).await?;
    let meta_rows = map_to_flock_rows(&scan.rows);
    if !session_present(&meta_rows, &doc_id) {
        return Err(PortError::new(
            PortErrorKind::NotFound,
            format!("session_not_found: {}", sid.0),
        ));
    }
    let fields: BTreeMap<String, Value> = doc_fields_from_meta(&meta_rows, &doc_id)
        .into_iter()
        .collect();
    Ok((scan.room_tx_id, fields))
}

pub(crate) async fn batch_session_meta_cas(
    ns: &Namespace,
    room_tx_id: TxId,
    ops: Vec<FlockOp>,
) -> PortResult<Result<TxId, ()>> {
    if ops.is_empty() {
        return Ok(Ok(room_tx_id));
    }
    let pre = WritePrecondition::Cas {
        expected_room_tx_id: room_tx_id,
    };
    match ns.meta().batch(ops, Some(pre)).await {
        Ok(ack) => Ok(Ok(ack.tx_id)),
        Err(err) if is_precondition_failed(&err) => Ok(Err(())),
        Err(err) => Err(map_client_err(err)),
    }
}

pub(crate) async fn upsert_meta_fields_cas(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    ns: &Namespace,
    sid: &SessionId,
    updates: Vec<(&str, Value)>,
) -> PortResult<BTreeMap<String, Value>> {
    let doc_id = session_doc_id(sid);
    for _attempt in 0..S3_S4_CAS_RETRIES {
        let (room_tx_id, fields) = load_session_meta_fields_cas(runtime, ws, sid).await?;
        let mut ops = Vec::with_capacity(updates.len());
        for (key, val) in &updates {
            ops.push(set_doc_meta_field(
                &doc_id,
                *key,
                wire_value_from_json(val)?,
            ));
        }
        if (batch_session_meta_cas(ns, room_tx_id, ops).await?).is_ok() {
            return Ok(fields);
        }
    }
    Err(PortError::new(
        PortErrorKind::Conflict,
        "meta CAS retry budget exhausted",
    ))
}

pub(crate) async fn read_machine_rows(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    machine_id: &str,
) -> Option<Vec<lody_mobile_projection::FlockRow>> {
    let mf_room = RoomKey::flock(machine_flock_id(ws, &MachineId(machine_id.to_string())));
    let scan = scan_flock_room_all(runtime.repo_client(), ws, mf_room)
        .await
        .ok()?;
    Some(map_to_flock_rows(&scan.rows))
}

pub(crate) async fn read_machine_doc_fields(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    machine_id: &str,
) -> Option<BTreeMap<String, Value>> {
    let rows = read_machine_rows(runtime, ws, machine_id).await?;
    let doc_id = format!("machine-{machine_id}");
    let fields: BTreeMap<String, Value> =
        doc_fields_from_meta(&rows, &doc_id).into_iter().collect();
    if fields.is_empty() {
        None
    } else {
        Some(fields)
    }
}

pub(crate) async fn read_machine_acp_capability(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    machine_id: &str,
    agent_config_id: &str,
    cached_rows: Option<&Vec<lody_mobile_projection::FlockRow>>,
) -> Option<Value> {
    let find_in_rows = |rows: &[lody_mobile_projection::FlockRow]| -> Option<Value> {
        rows.iter()
            .find(|r| {
                r.key.len() == 2
                    && r.key[0].as_str() == Some("acpCapability")
                    && r.key[1].as_str() == Some(agent_config_id)
            })
            .and_then(|r| r.value.clone())
    };
    let mf_room = RoomKey::flock(machine_flock_id(ws, &MachineId(machine_id.to_string())));
    if let Ok(scan) = scan_flock_room_all(runtime.repo_client(), ws, mf_room).await {
        let rows = map_to_flock_rows(&scan.rows);
        if let Some(cap) = find_in_rows(&rows) {
            return Some(cap);
        }
    }
    cached_rows.and_then(|rows| find_in_rows(rows))
}

pub(crate) fn derive_owner_hex_from_seed(seed_b64: &str) -> PortResult<String> {
    let bytes = STANDARD.decode(seed_b64.trim()).map_err(|err| {
        PortError::new(PortErrorKind::InvalidInput, format!("invalid_seed: {err}"))
    })?;
    let seed: [u8; 32] = bytes.try_into().map_err(|_| {
        PortError::new(
            PortErrorKind::InvalidInput,
            "invalid_seed: expected 32-byte Ed25519 seed",
        )
    })?;
    let signing = SigningKey::from_bytes(&seed);
    Ok(hex::encode(signing.verifying_key().to_bytes()))
}

pub(crate) async fn best_effort_feature_rpc(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    machine_id: &str,
    method: &str,
    payload: Value,
) -> PortResult<Value> {
    let rpc = runtime
        .host_bridge_ref()
        .remote_machine_rpc()
        .ok_or_else(|| PortError::capability_unavailable("remote_machine_rpc"))?;
    let req_id = crate::util::random_uuid_v4()?;
    let reply = rpc
        .send_feature_rpc(
            ws,
            &MachineId(machine_id.to_string()),
            &req_id,
            method,
            payload,
            None,
        )
        .await?;
    Ok(reply.result)
}

pub(crate) fn trimmed_str(val: Option<&Value>) -> Option<String> {
    val.and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
}
