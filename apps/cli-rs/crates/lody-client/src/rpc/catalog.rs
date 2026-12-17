//! Catalog, workspace, project, agent, and session-list runtime RPC handlers.

use crate::catalog_sync::{WorkspaceCatalogCoordinator, map_to_flock_rows, scan_flock_room_all};
use crate::commands::is_precondition_failed;
use crate::error::map_client_err;
use crate::rooms::{
    flock_delete, flock_key, flock_put, json_from_wire_value, session_doc_id, wire_value_from_json,
    workspace_flock_id,
};
use crate::runtime::LodyClientRuntime;
use lody_mobile_projection::{
    ArchiveSessionParams, CatalogLabels, CreationOptionsBuildError, CreationOptionsParams,
    DeleteSessionParams, DeleteSessionResult, LocalProjectsParams, MarkSessionReadParams,
    MarkSessionUnreadParams, PinSessionParams, ProjectGroupsParams, RenameSessionParams,
    RestoreSessionsParams, build_agent_providers_list, build_agent_role_snapshot,
    build_creation_options, build_local_projects_machines, build_mcp_catalog, build_project_groups,
    doc_fields_from_meta, lifecycle_session_ids, project_rows, sensitive_role_option_key,
    session_deletion_blocked, session_deletion_targets, session_present,
};
use lody_ports::{PortError, PortErrorKind, PortResult, SessionId, WorkspaceId};
use loro_repo_client::loro_repo_types::WireValue;
use loro_repo_client::loro_repo_types::repo_meta::{mark_doc_deleted, set_doc_meta_field};
use loro_repo_client::loro_repo_types::{FlockOp, RoomKey, WritePrecondition};
use loro_repo_client::{Namespace, ReadMode};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

use super::{best_effort_feature_rpc, decode_params, encode_result, require_writable};
use crate::util::random_uuid_v4;

const S1_META_CAS_RETRIES: usize = 8;

fn validate_non_empty_session_id(session_id: &str) -> PortResult<()> {
    if session_id.trim().is_empty() {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "invalid_session: sessionId must not be empty",
        ));
    }
    Ok(())
}

async fn resolve_workspace_ctx(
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

pub(super) async fn handle_request_catalog(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
) -> PortResult<Value> {
    let (_ws, _ns, coord) = resolve_workspace_ctx(runtime, effective_workspace).await?;
    let pull_once = !runtime.read_only_offline();
    coord.request_catalog(pull_once).await?;
    Ok(json!({}))
}

pub(super) async fn handle_rename_session(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let parsed: RenameSessionParams = decode_params("renameSession", params)?;
    validate_non_empty_session_id(&parsed.session_id)?;
    let trimmed = parsed.title.trim().to_string();
    if trimmed.is_empty() || trimmed.chars().count() > 200 {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "invalid_session: title must be between 1 and 200 characters",
        ));
    }
    let (ws, ns, coord) = resolve_workspace_ctx(runtime, effective_workspace).await?;
    let doc_id = session_doc_id(&SessionId(parsed.session_id.clone()));

    for attempt in 0..S1_META_CAS_RETRIES {
        let scan = scan_flock_room_all(runtime.repo_client(), &ws, RoomKey::meta()).await?;
        let meta_rows = map_to_flock_rows(&scan.rows);
        if !session_present(&meta_rows, &doc_id) {
            return Err(PortError::new(
                PortErrorKind::NotFound,
                format!("session_not_found: {}", parsed.session_id),
            ));
        }
        let ops = vec![
            set_doc_meta_field(&doc_id, "title", wire_value_from_json(&json!(trimmed))?),
            set_doc_meta_field(
                &doc_id,
                "titleSource",
                wire_value_from_json(&json!("user"))?,
            ),
        ];
        let pre = WritePrecondition::Cas {
            expected_room_tx_id: scan.room_tx_id,
        };
        match ns.meta().batch(ops, Some(pre)).await {
            Ok(_) => {
                coord.flush_after_mutation().await?;
                return Ok(json!({}));
            }
            Err(err) if is_precondition_failed(&err) && attempt + 1 < S1_META_CAS_RETRIES => {
                continue;
            }
            Err(err) => return Err(map_client_err(err)),
        }
    }

    Err(PortError::new(
        PortErrorKind::Conflict,
        "renameSession exceeded CAS retry budget",
    ))
}

pub(super) async fn handle_pin_session(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let parsed: PinSessionParams = decode_params("pinSession", params)?;
    validate_non_empty_session_id(&parsed.session_id)?;
    let (ws, ns, coord) = resolve_workspace_ctx(runtime, effective_workspace).await?;
    let doc_id = session_doc_id(&SessionId(parsed.session_id.clone()));

    for attempt in 0..S1_META_CAS_RETRIES {
        let scan = scan_flock_room_all(runtime.repo_client(), &ws, RoomKey::meta()).await?;
        let meta_rows = map_to_flock_rows(&scan.rows);
        if !session_present(&meta_rows, &doc_id) {
            return Err(PortError::new(
                PortErrorKind::NotFound,
                format!("session_not_found: {}", parsed.session_id),
            ));
        }
        let ops = vec![set_doc_meta_field(
            &doc_id,
            "isPinned",
            wire_value_from_json(&json!(parsed.pinned))?,
        )];
        let pre = WritePrecondition::Cas {
            expected_room_tx_id: scan.room_tx_id,
        };
        match ns.meta().batch(ops, Some(pre)).await {
            Ok(_) => {
                coord.flush_after_mutation().await?;
                return Ok(json!({}));
            }
            Err(err) if is_precondition_failed(&err) && attempt + 1 < S1_META_CAS_RETRIES => {
                continue;
            }
            Err(err) => return Err(map_client_err(err)),
        }
    }

    Err(PortError::new(
        PortErrorKind::Conflict,
        "pinSession exceeded CAS retry budget",
    ))
}

pub(super) async fn handle_archive_session(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let parsed: ArchiveSessionParams = decode_params("archiveSession", params)?;
    validate_non_empty_session_id(&parsed.session_id)?;
    let (ws, ns, coord) = resolve_workspace_ctx(runtime, effective_workspace).await?;
    let doc_id = session_doc_id(&SessionId(parsed.session_id.clone()));

    for attempt in 0..S1_META_CAS_RETRIES {
        let scan = scan_flock_room_all(runtime.repo_client(), &ws, RoomKey::meta()).await?;
        let meta_rows = map_to_flock_rows(&scan.rows);
        if !session_present(&meta_rows, &doc_id) {
            return Err(PortError::new(
                PortErrorKind::NotFound,
                format!("session_not_found: {}", parsed.session_id),
            ));
        }

        let target_ids = if parsed.archived {
            lifecycle_session_ids(&meta_rows, &parsed.session_id)
        } else {
            vec![parsed.session_id.clone()]
        };

        let mut ops = Vec::with_capacity(target_ids.len() * 2);
        for id in target_ids {
            let target_doc = session_doc_id(&SessionId(id));
            ops.push(set_doc_meta_field(
                &target_doc,
                "isArchived",
                wire_value_from_json(&json!(parsed.archived))?,
            ));
            if parsed.archived {
                ops.push(set_doc_meta_field(
                    &target_doc,
                    "status",
                    wire_value_from_json(&json!({ "type": "idle" }))?,
                ));
            }
        }

        let pre = WritePrecondition::Cas {
            expected_room_tx_id: scan.room_tx_id,
        };
        match ns.meta().batch(ops, Some(pre)).await {
            Ok(_) => {
                coord.flush_after_mutation().await?;
                return Ok(json!({}));
            }
            Err(err) if is_precondition_failed(&err) && attempt + 1 < S1_META_CAS_RETRIES => {
                continue;
            }
            Err(err) => return Err(map_client_err(err)),
        }
    }

    Err(PortError::new(
        PortErrorKind::Conflict,
        "archiveSession exceeded CAS retry budget",
    ))
}

pub(super) async fn handle_delete_session(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let parsed: DeleteSessionParams = decode_params("deleteSession", params)?;
    validate_non_empty_session_id(&parsed.session_id)?;
    let (ws, ns, coord) = resolve_workspace_ctx(runtime, effective_workspace).await?;

    let expected_ids: Option<BTreeSet<String>> = if parsed.session_ids.is_empty() {
        None
    } else {
        Some(parsed.session_ids.iter().cloned().collect())
    };

    for attempt in 0..S1_META_CAS_RETRIES {
        let scan = scan_flock_room_all(runtime.repo_client(), &ws, RoomKey::meta()).await?;
        let meta_rows = map_to_flock_rows(&scan.rows);
        let projected = project_rows(&meta_rows, "meta", &CatalogLabels::default());
        if !projected.sessions.iter().any(|s| s.id == parsed.session_id) {
            return Err(PortError::new(
                PortErrorKind::NotFound,
                format!("session_not_found: {}", parsed.session_id),
            ));
        }
        let targets = session_deletion_targets(&projected.sessions, &parsed.session_id);
        if session_deletion_blocked(&targets) {
            return Err(PortError::new(PortErrorKind::Conflict, "session_busy"));
        }
        let target_ids: Vec<String> = targets.iter().map(|s| s.id.clone()).collect();
        if let Some(ref expected) = expected_ids {
            let actual: BTreeSet<String> = target_ids.iter().cloned().collect();
            if &actual != expected {
                return Err(PortError::new(
                    PortErrorKind::Conflict,
                    "session_delete_targets_changed",
                ));
            }
        }

        let ops: Vec<FlockOp> = target_ids
            .iter()
            .map(|id| mark_doc_deleted(session_doc_id(&SessionId(id.clone()))))
            .collect();
        let pre = WritePrecondition::Cas {
            expected_room_tx_id: scan.room_tx_id,
        };
        match ns.meta().batch(ops, Some(pre)).await {
            Ok(_) => {
                coord.flush_after_mutation().await?;
                return encode_result(
                    "deleteSession",
                    DeleteSessionResult {
                        session_ids: target_ids,
                    },
                );
            }
            Err(err) if is_precondition_failed(&err) && attempt + 1 < S1_META_CAS_RETRIES => {
                continue;
            }
            Err(err) => return Err(map_client_err(err)),
        }
    }

    Err(PortError::new(
        PortErrorKind::Conflict,
        "deleteSession exceeded CAS retry budget",
    ))
}

pub(super) async fn handle_restore_sessions(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let _parsed: RestoreSessionsParams = decode_params("restoreSessions", params.clone())?;
    super::session::handle_restore_session_subscriptions(runtime, effective_workspace, params)
        .await?;
    Ok(json!({}))
}

pub(super) async fn handle_mark_session_read(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let parsed: MarkSessionReadParams = decode_params("markSessionRead", params)?;
    validate_non_empty_session_id(&parsed.session_id)?;
    let (ws, ns, coord) = resolve_workspace_ctx(runtime, effective_workspace).await?;
    let doc_id = session_doc_id(&SessionId(parsed.session_id.clone()));
    let now_ms = runtime.clock().now_epoch_ms().as_u64();

    for attempt in 0..S1_META_CAS_RETRIES {
        let scan = scan_flock_room_all(runtime.repo_client(), &ws, RoomKey::meta()).await?;
        let meta_rows = map_to_flock_rows(&scan.rows);
        if !session_present(&meta_rows, &doc_id) {
            return Err(PortError::new(
                PortErrorKind::NotFound,
                format!("session_not_found: {}", parsed.session_id),
            ));
        }
        let fields = doc_fields_from_meta(&meta_rows, &doc_id);
        let current_read = fields.get("lastReadAt").and_then(Value::as_f64);
        let last_msg = fields.get("lastMessageAt").and_then(Value::as_f64);

        let requested_read = match &parsed.last_read_at {
            Some(num) => num
                .as_f64()
                .filter(|v| v.is_finite())
                .map(|_| Value::Number(num.clone())),
            None if parsed.seen_failed_user_msg_id.is_none() => {
                let fallback = last_msg.map_or(now_ms as f64, |m| m.max(now_ms as f64));
                let fallback_u64 = fallback.max(0.0).round() as u64;
                Some(json!(fallback_u64))
            }
            None => None,
        };

        let mut ops = Vec::new();
        if let Some(target_val) = requested_read {
            let target_f = target_val.as_f64().unwrap_or(0.0);
            if current_read.is_none_or(|cur| cur < target_f) {
                ops.push(set_doc_meta_field(
                    &doc_id,
                    "lastReadAt",
                    wire_value_from_json(&target_val)?,
                ));
            }
        }
        if let Some(ref seen_id) = parsed.seen_failed_user_msg_id {
            let trimmed = seen_id.trim();
            if !trimmed.is_empty() {
                let current_seen = fields
                    .get("lastSeenFailedUserMsgId")
                    .and_then(Value::as_str);
                if current_seen != Some(trimmed) {
                    ops.push(set_doc_meta_field(
                        &doc_id,
                        "lastSeenFailedUserMsgId",
                        wire_value_from_json(&json!(trimmed))?,
                    ));
                }
            }
        }

        if ops.is_empty() {
            return Ok(json!({}));
        }
        let pre = WritePrecondition::Cas {
            expected_room_tx_id: scan.room_tx_id,
        };
        match ns.meta().batch(ops, Some(pre)).await {
            Ok(_) => {
                coord.flush_after_mutation().await?;
                return Ok(json!({}));
            }
            Err(err) if is_precondition_failed(&err) && attempt + 1 < S1_META_CAS_RETRIES => {
                continue;
            }
            Err(err) => return Err(map_client_err(err)),
        }
    }

    Err(PortError::new(
        PortErrorKind::Conflict,
        "markSessionRead exceeded CAS retry budget",
    ))
}

pub(super) async fn handle_mark_session_unread(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let parsed: MarkSessionUnreadParams = decode_params("markSessionUnread", params)?;
    validate_non_empty_session_id(&parsed.session_id)?;
    let (ws, ns, coord) = resolve_workspace_ctx(runtime, effective_workspace).await?;
    let doc_id = session_doc_id(&SessionId(parsed.session_id.clone()));

    for attempt in 0..S1_META_CAS_RETRIES {
        let scan = scan_flock_room_all(runtime.repo_client(), &ws, RoomKey::meta()).await?;
        let meta_rows = map_to_flock_rows(&scan.rows);
        if !session_present(&meta_rows, &doc_id) {
            return Err(PortError::new(
                PortErrorKind::NotFound,
                format!("session_not_found: {}", parsed.session_id),
            ));
        }
        let fields = doc_fields_from_meta(&meta_rows, &doc_id);
        let target: Value = match fields.get("lastMessageAt").and_then(Value::as_u64) {
            Some(ts) => json!(ts.saturating_sub(1)),
            None => match fields.get("lastMessageAt").and_then(Value::as_f64) {
                Some(ts) if ts.is_finite() => json!((ts - 1.0).max(0.0)),
                _ => json!(0),
            },
        };
        let ops = vec![set_doc_meta_field(
            &doc_id,
            "lastReadAt",
            wire_value_from_json(&target)?,
        )];
        let pre = WritePrecondition::Cas {
            expected_room_tx_id: scan.room_tx_id,
        };
        match ns.meta().batch(ops, Some(pre)).await {
            Ok(_) => {
                coord.flush_after_mutation().await?;
                return Ok(json!({}));
            }
            Err(err) if is_precondition_failed(&err) && attempt + 1 < S1_META_CAS_RETRIES => {
                continue;
            }
            Err(err) => return Err(map_client_err(err)),
        }
    }

    Err(PortError::new(
        PortErrorKind::Conflict,
        "markSessionUnread exceeded CAS retry budget",
    ))
}

pub(super) async fn handle_creation_options(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let parsed: CreationOptionsParams = decode_params("creationOptions", params)?;
    let (_ws, _ns, coord) = resolve_workspace_ctx(runtime, effective_workspace).await?;
    let snap = coord.ensure_snapshot(!runtime.read_only_offline()).await?;
    let user_id = runtime.resolved_user_id().await;
    let include_offline = parsed.include_offline.unwrap_or(false);
    let session_id = random_uuid_v4()?;

    let result = build_creation_options(
        parsed.project_id.as_deref(),
        session_id,
        &snap.meta_rows,
        &snap.machine_rows,
        user_id.as_deref(),
        &snap.presence,
        include_offline,
        false,
    )
    .map_err(|err| match err {
        CreationOptionsBuildError::ProjectUnavailable => {
            PortError::new(PortErrorKind::NotFound, "project_unavailable")
        }
    })?;

    encode_result("creationOptions", result)
}

pub(super) async fn handle_local_projects(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let action = params.get("action").and_then(Value::as_str);
    if action.is_none() {
        let (ws, _ns, coord) = resolve_workspace_ctx(runtime, effective_workspace).await?;
        let snap = coord.ensure_snapshot(!runtime.read_only_offline()).await?;
        let user_id = runtime.resolved_user_id().await.unwrap_or_default();
        let is_e2ee = runtime.is_workspace_e2ee(&ws);
        let machines = build_local_projects_machines(
            &ws.0,
            &user_id,
            runtime.read_only_offline(),
            is_e2ee,
            &snap.meta_rows,
            &snap.presence,
        );
        return Ok(json!({
            "outcome": "machines",
            "machines": machines,
        }));
    }

    let parsed: LocalProjectsParams = decode_params("localProjects", params)?;
    match parsed {
        LocalProjectsParams::Cancel { .. } => Ok(json!({ "outcome": "cancelled" })),
        LocalProjectsParams::Machines { user_id, .. } => {
            let (ws, _ns, coord) = resolve_workspace_ctx(runtime, effective_workspace).await?;
            let snap = coord.ensure_snapshot(!runtime.read_only_offline()).await?;
            let resolved_user = match user_id {
                Some(id) => id,
                None => runtime.resolved_user_id().await.unwrap_or_default(),
            };
            let is_e2ee = runtime.is_workspace_e2ee(&ws);
            let machines = build_local_projects_machines(
                &ws.0,
                &resolved_user,
                runtime.read_only_offline(),
                is_e2ee,
                &snap.meta_rows,
                &snap.presence,
            );
            Ok(json!({
                "outcome": "machines",
                "machines": machines,
            }))
        }
        action => {
            let (ws, _, _) = resolve_workspace_ctx(runtime, effective_workspace).await?;
            let (mid, outcome, mut request) = match action {
                LocalProjectsParams::Roots { machine_id, .. } => (
                    machine_id,
                    "roots",
                    json!({"type":"local-project/list-roots"}),
                ),
                LocalProjectsParams::Browse {
                    machine_id,
                    path,
                    cursor,
                    ..
                } => {
                    let mut req = json!({"type":"local-project/browse-dir","workspaceId":ws.0});
                    if let Some(path) = path {
                        req["absolutePath"] = json!(path);
                    }
                    if let Some(cursor) = cursor {
                        req["cursor"] = json!(cursor);
                    }
                    (machine_id, "directory", req)
                }
                LocalProjectsParams::CreateDirectory {
                    machine_id,
                    path,
                    name,
                    ..
                } => {
                    require_writable(runtime)?;
                    (
                        machine_id,
                        "directoryCreated",
                        json!({"type":"local-project/create-directory","workspaceId":ws.0,"parentPath":path,"name":name}),
                    )
                }
                LocalProjectsParams::Add {
                    machine_id, path, ..
                } => {
                    require_writable(runtime)?;
                    (
                        machine_id,
                        "project",
                        json!({"type":"local-project/add","rootPath":path,"workspace":ws.0}),
                    )
                }
                _ => unreachable!(),
            };
            request["machineId"] = json!(mid);
            let mut result = best_effort_feature_rpc(
                runtime,
                &ws,
                &mid,
                "local-project/control",
                json!({"request":request}),
            )
            .await?;
            if !result.is_object() {
                return Err(PortError::new(
                    PortErrorKind::Unavailable,
                    "invalid_project_result",
                ));
            }
            if outcome == "project" {
                return Ok(
                    json!({"outcome":outcome,"project":{"id":result["localProjectId"],"name":result["name"],"kind":"local","machineId":mid,"rootPath":result["rootPath"]}}),
                );
            }
            result["outcome"] = json!(outcome);
            Ok(result)
        }
    }
}

pub(super) async fn handle_project_groups(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let _parsed: ProjectGroupsParams = decode_params("projectGroups", params)?;
    let (_ws, _ns, coord) = resolve_workspace_ctx(runtime, effective_workspace).await?;
    let snap = coord.ensure_snapshot(!runtime.read_only_offline()).await?;
    let result = build_project_groups(&snap.workspace_rows, &snap.machine_rows);
    encode_result("projectGroups", result)
}

pub(super) async fn handle_agent_providers(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    if let Some(action) = params.get("action").and_then(Value::as_str)
        && action != "list"
    {
        return Err(PortError::new(
            PortErrorKind::CapabilityUnavailable,
            format!("unsupported_action: agentProviders.{action}"),
        ));
    }
    let user_id = match params
        .get("userId")
        .and_then(Value::as_str)
        .map(ToOwned::to_owned)
    {
        Some(id) => Some(id),
        None => runtime.resolved_user_id().await,
    };
    let machine_id = params
        .get("machineId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let (_ws, _ns, coord) = resolve_workspace_ctx(runtime, effective_workspace).await?;
    let snap = coord.ensure_snapshot(!runtime.read_only_offline()).await?;
    let result = build_agent_providers_list(
        &snap.meta_rows,
        &snap.machine_rows,
        user_id.as_deref(),
        &snap.presence,
        machine_id,
    )
    .map_err(|code| PortError::new(PortErrorKind::NotFound, code))?;
    encode_result("agentProviders", result)
}

pub(super) async fn handle_agent_roles(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let action = params
        .get("action")
        .and_then(Value::as_str)
        .unwrap_or("list")
        .to_string();
    let user_id = match params
        .get("userId")
        .and_then(Value::as_str)
        .map(ToOwned::to_owned)
    {
        Some(id) => id,
        None => runtime.resolved_user_id().await.unwrap_or_default(),
    };
    let (ws, ns, coord) = resolve_workspace_ctx(runtime, effective_workspace).await?;
    let snapshot = |snap: &crate::catalog_sync::CatalogSyncSnapshot| {
        build_agent_role_snapshot(
            &snap.workspace_rows,
            &snap.meta_rows,
            &snap.machine_rows,
            &user_id,
            &snap.presence,
        )
    };
    let snap = coord.ensure_snapshot(!runtime.read_only_offline()).await?;
    match action.as_str() {
        "list" => return encode_result("agentRoles", snapshot(&snap)),
        "save" | "delete" => {}
        other => {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!("invalid_params: agentRoles.{other}"),
            ));
        }
    }
    require_writable(runtime)?;
    if user_id.trim().is_empty() {
        return Err(role_error("role_invalid"));
    }
    let before = snapshot(&snap);
    let flock = ns.flock(workspace_flock_id(&ws));
    let role_id = if action == "save" {
        params.get("id").and_then(Value::as_str)
    } else {
        params
            .get("base")
            .and_then(|b| b.get("id"))
            .and_then(Value::as_str)
    }
    .filter(|id| is_role_identifier(id))
    .ok_or_else(|| role_error("role_invalid"))?
    .to_string();
    let raw = flock
        .get(flock_key(&["agentRole", &role_id]), ReadMode::PullOnce)
        .await
        .map_err(map_client_err)?;
    let raw = if raw.found {
        Some(json_from_wire_value(WireValue(raw.value))?)
    } else {
        None
    };
    let current = before.roles.iter().find(|r| r.id == role_id);
    let base = params.get("base").filter(|b| !b.is_null());
    if let Some(base) = base {
        let Some(current) = current.filter(|c| c.owner_user_id == user_id) else {
            return Err(role_error("role_read_only"));
        };
        let current_json = serde_json::to_value(current)
            .map_err(|e| PortError::new(PortErrorKind::Internal, format!("encode role: {e}")))?;
        let same = [
            "id",
            "name",
            "description",
            "promptPrefix",
            "visibility",
            "ownerUserId",
            "revision",
            "updatedAt",
        ]
        .iter()
        .all(|f| current_json.get(*f) == base.get(*f))
            && role_targets_signature(&current_json["targets"])
                == role_targets_signature(&base["targets"]);
        if !same {
            return Err(role_error("role_conflict"));
        }
    } else if raw.is_some() {
        return Err(role_error("role_conflict"));
    }

    let op = if action == "delete" {
        if base.is_none() {
            return Err(role_error("role_invalid"));
        }
        flock_delete(&["agentRole", &role_id])
    } else {
        let value = plan_role_save(
            &params,
            &before,
            current,
            raw.as_ref(),
            &role_id,
            &user_id,
            now_ms(runtime),
        )?;
        let Some(value) = value else {
            return encode_result("agentRoles", before);
        };
        flock_put(&["agentRole", &role_id], &value)?
    };
    flock.batch(vec![op], None).await.map_err(map_client_err)?;
    coord.flush_after_mutation().await?;
    coord.emit_workspace_event("agentRolesChanged", json!({}));
    let snap = coord.ensure_snapshot(false).await?;
    encode_result("agentRoles", snapshot(&snap))
}

fn role_error(code: &str) -> PortError {
    let kind = match code {
        "role_conflict" | "role_duplicate" => PortErrorKind::Conflict,
        "role_read_only" => PortErrorKind::Forbidden,
        _ => PortErrorKind::InvalidInput,
    };
    PortError::new(kind, code)
}

fn now_ms(runtime: &LodyClientRuntime) -> i64 {
    i64::try_from(runtime.clock_ref().now_epoch_ms().as_u64()).unwrap_or(i64::MAX)
}

fn is_role_identifier(s: &str) -> bool {
    !s.trim().is_empty()
        && s.len() <= 4096
        && !s
            .chars()
            .any(|c| c.is_control() || c.is_whitespace() || c == '@')
}

/// `roleSlug` in `protocol/agent-roles.ts`: names and aliases share one namespace.
fn role_slug(value: &str) -> String {
    let mut out = String::new();
    let mut prev_dash = false;
    for ch in value.trim().trim_start_matches('@').chars() {
        if ch.is_control() {
            continue;
        }
        if ch.is_whitespace() {
            if !prev_dash && !out.is_empty() {
                out.push('-');
                prev_dash = true;
            }
        } else {
            out.push(ch);
            prev_dash = ch == '-';
        }
    }
    out.trim_matches('-').chars().take(40).collect()
}

fn role_targets_signature(targets: &Value) -> String {
    let rows: Vec<Value> = targets
        .as_array()
        .into_iter()
        .flatten()
        .map(|t| {
            json!([
                t["machineId"],
                t["agentConfigId"],
                t.get("alias"),
                t.get("runConfig")
            ])
        })
        .collect();
    Value::Array(rows).to_string()
}

fn public_role_run_config(value: Option<&Value>) -> serde_json::Map<String, Value> {
    let mut out = serde_json::Map::new();
    let Some(obj) = value.and_then(Value::as_object) else {
        return out;
    };
    for key in ["modelId", "modeId"] {
        if let Some(v) = obj
            .get(key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            out.insert(key.to_string(), json!(v));
        }
    }
    let opts: serde_json::Map<String, Value> = obj
        .get("configOptionValues")
        .and_then(Value::as_object)
        .into_iter()
        .flatten()
        .filter(|(k, v)| {
            !k.trim().is_empty()
                && !sensitive_role_option_key(k.trim())
                && (v.is_string() || v.is_boolean())
        })
        .map(|(k, v)| (k.trim().to_string(), v.clone()))
        .collect();
    if !opts.is_empty() {
        out.insert("configOptionValues".to_string(), Value::Object(opts));
    }
    out
}

/// Port of `roleSettings` save in `runtime/role-settings.ts`. Returns `None` when
/// the request changes nothing.
fn plan_role_save(
    params: &Value,
    before: &lody_mobile_projection::AgentRoleSnapshot,
    current: Option<&lody_mobile_projection::AgentRoleItem>,
    raw: Option<&Value>,
    role_id: &str,
    user_id: &str,
    now: i64,
) -> PortResult<Option<Value>> {
    let fields = &params["fields"];
    let name = fields["name"].as_str().unwrap_or_default();
    let description = fields["description"].as_str();
    let prompt_prefix = fields["promptPrefix"].as_str();
    let visibility = fields["visibility"].as_str().unwrap_or_default();
    let emoji = fields.get("emoji").filter(|v| !v.is_null());
    let slug = role_slug(name);
    if slug.is_empty()
        || name.trim().chars().count() > 60
        || name.chars().any(char::is_control)
        || description.is_none_or(|d| d.chars().count() > 140)
        || prompt_prefix.is_none_or(|p| p.len() > 32_000 || p.contains('\0'))
        || !matches!(visibility, "private" | "workspace")
        || emoji.is_some_and(|e| {
            e.as_str()
                .is_none_or(|e| e.trim().is_empty() || e.chars().count() > 8)
        })
    {
        return Err(role_error("role_invalid"));
    }
    let mut other_slugs = BTreeSet::new();
    for role in before.roles.iter().filter(|r| r.id != role_id) {
        other_slugs.insert(role_slug(&role.name));
        for t in &role.targets {
            if let Some(alias) = &t.alias {
                other_slugs.insert(role_slug(alias));
            }
        }
    }
    if other_slugs.contains(&slug) {
        return Err(role_error("role_duplicate"));
    }
    let raw_obj = raw.and_then(Value::as_object);
    let mut value = match (current, raw_obj) {
        (Some(_), Some(obj)) => obj.clone(),
        _ => serde_json::Map::from_iter([
            ("v".to_string(), json!(1)),
            ("id".to_string(), json!(role_id)),
            ("ownerUserId".to_string(), json!(user_id)),
            ("createdAt".to_string(), json!(now)),
        ]),
    };
    let mut switched = false;
    if let Some(inputs) = params.get("targets").filter(|t| !t.is_null()) {
        let inputs = inputs
            .as_array()
            .filter(|a| !a.is_empty() && a.len() <= 64)
            .ok_or_else(|| role_error("role_invalid"))?;
        let existing: BTreeMap<String, Value> = raw_role_targets(raw)
            .into_iter()
            .filter_map(|t| Some((t["machineId"].as_str()?.to_string(), t)))
            .collect();
        let multi = inputs.len() > 1;
        let mut seen = BTreeSet::new();
        let mut own_slugs = BTreeSet::from([slug.clone()]);
        let mut built = Vec::new();
        for input in inputs {
            let (Some(machine_id), Some(agent_config_id)) = (
                input["machineId"]
                    .as_str()
                    .filter(|s| is_role_identifier(s)),
                input["agentConfigId"]
                    .as_str()
                    .filter(|s| is_role_identifier(s)),
            ) else {
                return Err(role_error("role_invalid"));
            };
            if !seen.insert(machine_id) {
                return Err(role_error("role_invalid"));
            }
            let prior = existing.get(machine_id);
            let binding_changed =
                prior.is_none_or(|p| p["agentConfigId"].as_str() != Some(agent_config_id));
            if binding_changed
                && !before
                    .agents
                    .iter()
                    .any(|a| a.machine_id == machine_id && a.id == agent_config_id)
            {
                return Err(role_error("role_target_unavailable"));
            }
            let mut run_config = public_role_run_config(input.get("runConfig"));
            if let Some(memory) = prior.and_then(|p| p["runConfig"].get("memory")) {
                run_config.insert("memory".to_string(), memory.clone());
            }
            let mut entry = serde_json::Map::new();
            for (k, v) in prior.and_then(Value::as_object).into_iter().flatten() {
                if !ROOT_ONLY_ROLE_KEYS.contains(&k.as_str()) {
                    entry.insert(k.clone(), v.clone());
                }
            }
            entry.insert("machineId".to_string(), json!(machine_id));
            entry.insert("agentConfigId".to_string(), json!(agent_config_id));
            entry.insert("runConfig".to_string(), Value::Object(run_config));
            if multi
                && let Some(alias) = input["alias"]
                    .as_str()
                    .map(|a| a.trim().chars().take(60).collect::<String>())
                    .filter(|a| !a.is_empty() && !role_slug(a).is_empty())
            {
                let alias_slug = role_slug(&alias);
                if other_slugs.contains(&alias_slug) || !own_slugs.insert(alias_slug) {
                    return Err(role_error("role_duplicate"));
                }
                entry.insert("alias".to_string(), json!(alias));
            }
            built.push(Value::Object(entry));
        }
        for key in [
            "targets",
            "additionalTargets",
            "alias",
            "machineId",
            "agentConfigId",
            "runConfig",
        ] {
            value.remove(key);
        }
        if let [single] = built.as_slice() {
            value.extend(single.as_object().cloned().unwrap_or_default());
            value.insert("v".to_string(), json!(1));
        } else {
            value.insert("v".to_string(), json!(2));
            value.insert("targets".to_string(), Value::Array(built.clone()));
        }
        let current_targets = current
            .map(|c| serde_json::to_value(&c.targets).unwrap_or(Value::Null))
            .unwrap_or(Value::Null);
        switched = current.is_none()
            || role_targets_signature(&current_targets)
                != role_targets_signature(&Value::Array(built));
    } else if current.is_none() || raw_obj.is_none() {
        return Err(role_error("role_invalid"));
    } else if current.is_some_and(|c| {
        c.targets
            .iter()
            .any(|t| t.alias.as_deref().is_some_and(|a| role_slug(a) == slug))
    }) {
        return Err(role_error("role_duplicate"));
    }
    let name = name.trim();
    let description = description.unwrap_or_default();
    let prompt_prefix = prompt_prefix.unwrap_or_default().trim();
    let emoji = emoji.and_then(Value::as_str).map(|e| {
        e.chars()
            .filter(|c| !c.is_control() && !c.is_whitespace())
            .take(8)
            .collect::<String>()
    });
    if let Some(c) = current
        && !switched
        && c.name == name
        && c.description == description
        && c.prompt_prefix == prompt_prefix
        && c.visibility == visibility
        && emoji.as_ref().is_none_or(|e| c.emoji.as_ref() == Some(e))
    {
        return Ok(None);
    }
    value.insert("name".to_string(), json!(name));
    value.insert("description".to_string(), json!(description));
    value.insert("promptPrefix".to_string(), json!(prompt_prefix));
    value.insert("visibility".to_string(), json!(visibility));
    if let Some(emoji) = emoji.filter(|e| !e.is_empty()) {
        value.insert("emoji".to_string(), json!(emoji));
    }
    value.insert(
        "revision".to_string(),
        json!(current.map_or(0, |c| c.revision) + 1),
    );
    value.insert("updatedAt".to_string(), json!(now));
    Ok(Some(Value::Object(value)))
}

const ROOT_ONLY_ROLE_KEYS: [&str; 17] = [
    "v",
    "id",
    "ownerUserId",
    "visibility",
    "name",
    "description",
    "promptPrefix",
    "emoji",
    "revision",
    "createdAt",
    "updatedAt",
    "machineId",
    "agentConfigId",
    "alias",
    "runConfig",
    "additionalTargets",
    "targets",
];

/// Stored targets of a raw v1 (inline + `additionalTargets`) or v2 (`targets[]`) row.
fn raw_role_targets(raw: Option<&Value>) -> Vec<Value> {
    let Some(raw) = raw else {
        return Vec::new();
    };
    if raw["v"] == 2 {
        return raw["targets"].as_array().cloned().unwrap_or_default();
    }
    let mut out = vec![raw.clone()];
    out.extend(
        raw["additionalTargets"]
            .as_array()
            .cloned()
            .unwrap_or_default(),
    );
    out
}

pub(super) async fn handle_mcp_catalog(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
) -> PortResult<Value> {
    let (_ws, _ns, coord) = resolve_workspace_ctx(runtime, effective_workspace).await?;
    let snap = coord.ensure_snapshot(!runtime.read_only_offline()).await?;
    let result = build_mcp_catalog(&snap.workspace_rows, snap.workspace_synced);
    encode_result("mcpCatalog", result)
}

/// Port of `runOperation` in `runtime/provider-rpc.ts`: one machine-owned provider
/// operation over the Streams RPC lane. Network or daemon failures are reported as
/// `success: false` without replay.
pub(super) async fn handle_agent_provider_operation(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let action = params["action"].as_str().unwrap_or_default().to_string();
    let machine_id = params["machineId"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| PortError::new(PortErrorKind::InvalidInput, "invalid_params: machineId"))?
        .to_string();
    let config_id = params["id"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let (ws, _ns, _coord) = resolve_workspace_ctx(runtime, effective_workspace).await?;
    let config = match config_id {
        Some(id) => super::read_machine_rows(runtime, &ws, &machine_id)
            .await
            .and_then(|rows| {
                rows.into_iter().find_map(|r| {
                    (r.key.len() == 2
                        && r.key[0].as_str() == Some("agentConfig")
                        && r.key[1].as_str() == Some(id))
                    .then_some(r.value)
                    .flatten()
                })
            })
            .ok_or_else(|| PortError::new(PortErrorKind::NotFound, "provider_not_found"))?,
        None => json!({ "cliType": params["cliType"], "agentType": params["agentType"] }),
    };
    let agent_type = config["agentType"].as_str().unwrap_or_default().to_string();
    let (method, rpc_params) = match action.as_str() {
        "binary-status" | "binary-install" => {
            if !matches!(config["cliType"].as_str(), Some("builtin" | "registry"))
                || agent_type.is_empty()
            {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "provider_binary_unsupported",
                ));
            }
            (
                format!("machine/acp-{action}"),
                json!({ "agentType": agent_type }),
            )
        }
        "pi-extension-scan" => (
            "machine/pi-extensions".to_string(),
            config_id.map_or_else(|| json!({}), |id| json!({ "configId": id })),
        ),
        "rate-limits-refresh" => {
            let id = config_id
                .ok_or_else(|| PortError::new(PortErrorKind::NotFound, "provider_not_found"))?;
            (
                "machine/provider-rate-limits-refresh".to_string(),
                json!({ "configId": id }),
            )
        }
        other => {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!("invalid_params: agentProviderOperation.{other}"),
            ));
        }
    };
    let Ok(value) = best_effort_feature_rpc(runtime, &ws, &machine_id, &method, rpc_params).await
    else {
        return Ok(json!({
            "action": action, "success": false, "errorCode": "provider_operation_unknown",
        }));
    };
    if action != "pi-extension-scan" {
        let bound = if action == "rate-limits-refresh" {
            value["configId"].as_str() == config_id
        } else {
            value["agentType"].as_str() == Some(agent_type.as_str())
        };
        if value["type"].as_str() != Some(&format!("{method}_response"))
            || value["machineId"].as_str() != Some(machine_id.as_str())
            || !bound
        {
            return Err(PortError::new(
                PortErrorKind::Internal,
                "provider_response_mismatch",
            ));
        }
    }
    let success = value["success"] == true;
    let mut result = json!({ "action": action, "success": success });
    if !success {
        result["errorCode"] = json!("provider_operation_failed");
    }
    match action.as_str() {
        "binary-status" => {
            const STATUSES: [&str; 6] = [
                "installed",
                "not-applicable",
                "not-installed",
                "unsupported-platform",
                "incompatible-host",
                "error",
            ];
            let status = value["status"].as_str().filter(|s| STATUSES.contains(s));
            let status = status.ok_or_else(|| {
                PortError::new(PortErrorKind::Internal, "provider_response_mismatch")
            })?;
            result["status"] = json!(status);
        }
        "binary-install" if success => result["status"] = json!("installed"),
        "pi-extension-scan" => {
            let extensions: Vec<Value> = value["discovery"]["extensions"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|e| e["path"].as_str().is_some_and(|p| !p.is_empty()))
                .map(|e| {
                    json!({ "path": e["path"], "name": e["name"].as_str().unwrap_or_default(),
                            "source": e["source"].as_str().unwrap_or_default() })
                })
                .collect();
            result["extensions"] = Value::Array(extensions);
        }
        _ => {}
    }
    for name in ["version", "current", "required"] {
        if let Some(v) = value[name].as_str() {
            result[name] = json!(v);
        }
    }
    Ok(result)
}
