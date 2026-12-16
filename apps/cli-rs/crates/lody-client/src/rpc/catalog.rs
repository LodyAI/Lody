//! Catalog, workspace, projects, skills, and collaboration discovery RPC handlers.

use super::session::control::load_merged_history;
use super::{
    S3_S4_CAS_RETRIES, batch_session_meta_cas, best_effort_feature_rpc, decode_params,
    encode_result, load_session_meta_fields_cas, random_uuid_v4, read_machine_acp_capability,
    read_mode, read_session_doc_root, resolve_s1_ctx, resolve_s2_ctx,
    validate_non_empty_session_id,
};
use crate::catalog_sync::{canonical_flock_key, map_to_flock_rows, scan_flock_room_all};
use crate::error::map_client_err;
use crate::rooms::{
    flock_key, flock_put, json_from_wire_value, machine_flock_id, session_doc, session_doc_id,
    wire_value_from_json,
};
use crate::runtime::LodyClientRuntime;
use crate::util::is_precondition_failed;
use lody_core::SessionSharePublishRequest;
use lody_mobile_projection::*;
use lody_ports::{MachineId, PortError, PortErrorKind, PortResult, SessionId, WorkspaceId};
use loro_repo_client::ReadMode;
use loro_repo_client::loro_repo_types::repo_meta::{
    ensure_doc, mark_doc_deleted, set_doc_meta_field,
};
use loro_repo_client::loro_repo_types::{FlockOp, RoomKey, WritePrecondition};
use serde_json::{Value, json};
use std::collections::BTreeSet;

const S1_META_CAS_RETRIES: usize = 8;
pub(super) async fn handle_request_catalog(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
) -> PortResult<Value> {
    let (_ws, _ns, coord) = resolve_s1_ctx(runtime, effective_workspace).await?;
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
    drop(validate_non_empty_session_id(&parsed.session_id)?);
    let trimmed = parsed.title.trim().to_string();
    if trimmed.is_empty() || trimmed.chars().count() > 200 {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "invalid_session: title must be between 1 and 200 characters",
        ));
    }
    let (ws, ns, coord) = resolve_s1_ctx(runtime, effective_workspace).await?;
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
    drop(validate_non_empty_session_id(&parsed.session_id)?);
    let (ws, ns, coord) = resolve_s1_ctx(runtime, effective_workspace).await?;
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
    drop(validate_non_empty_session_id(&parsed.session_id)?);
    let (ws, ns, coord) = resolve_s1_ctx(runtime, effective_workspace).await?;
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
    drop(validate_non_empty_session_id(&parsed.session_id)?);
    let (ws, ns, coord) = resolve_s1_ctx(runtime, effective_workspace).await?;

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
    let parsed: RestoreSessionsParams = decode_params("restoreSessions", params.clone())?;
    let target_ids = parsed.target_ids();
    let (ws, ns, coord) = resolve_s1_ctx(runtime, effective_workspace.clone()).await?;

    if !target_ids.is_empty() {
        let mut restored_meta = false;
        for attempt in 0..S1_META_CAS_RETRIES {
            let scan = scan_flock_room_all(runtime.repo_client(), &ws, RoomKey::meta()).await?;
            let meta_rows = map_to_flock_rows(&scan.rows);
            let mut ops = Vec::new();
            for id in &target_ids {
                let doc_id = session_doc_id(&SessionId(id.clone()));
                let e_key = canonical_flock_key(&[
                    Value::String("e".into()),
                    Value::String(doc_id.clone()),
                ])?;
                let deleted_flag =
                    scan.rows.get(&e_key).map(|(_, v)| v) == Some(&Value::Bool(false));
                let fields = doc_fields_from_meta(&meta_rows, &doc_id);
                let archived_flag = fields.get("isArchived").and_then(Value::as_bool) == Some(true);
                if deleted_flag {
                    ops.push(ensure_doc(&doc_id));
                }
                if archived_flag {
                    ops.push(set_doc_meta_field(
                        &doc_id,
                        "isArchived",
                        wire_value_from_json(&json!(false))?,
                    ));
                }
            }
            if ops.is_empty() {
                restored_meta = true;
                break;
            }
            let pre = WritePrecondition::Cas {
                expected_room_tx_id: scan.room_tx_id,
            };
            match ns.meta().batch(ops, Some(pre)).await {
                Ok(_) => {
                    coord.flush_after_mutation().await?;
                    restored_meta = true;
                    break;
                }
                Err(err) if is_precondition_failed(&err) && attempt + 1 < S1_META_CAS_RETRIES => {
                    continue;
                }
                Err(err) => return Err(map_client_err(err)),
            }
        }
        if !restored_meta {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "restoreSessions exceeded CAS retry budget",
            ));
        }
    }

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
    drop(validate_non_empty_session_id(&parsed.session_id)?);
    let (ws, ns, coord) = resolve_s1_ctx(runtime, effective_workspace).await?;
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
    drop(validate_non_empty_session_id(&parsed.session_id)?);
    let (ws, ns, coord) = resolve_s1_ctx(runtime, effective_workspace).await?;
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
    let (_ws, _ns, coord) = resolve_s1_ctx(runtime, effective_workspace).await?;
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
        let (ws, _ns, coord) = resolve_s1_ctx(runtime, effective_workspace).await?;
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
            let (ws, _ns, coord) = resolve_s1_ctx(runtime, effective_workspace).await?;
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
            let (ws, _, _) = resolve_s1_ctx(runtime, effective_workspace).await?;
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
                    super::require_writable(runtime)?;
                    (
                        machine_id,
                        "created",
                        json!({"type":"local-project/create-directory","workspaceId":ws.0,"parentPath":path,"name":name}),
                    )
                }
                LocalProjectsParams::Add {
                    machine_id, path, ..
                } => {
                    super::require_writable(runtime)?;
                    (
                        machine_id,
                        "project",
                        json!({"type":"local-project/add","rootPath":path,"workspace":ws.0}),
                    )
                }
                _ => unreachable!(),
            };
            request["machineId"] = json!(mid);
            let mut result = super::best_effort_feature_rpc(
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
    let (_ws, _ns, coord) = resolve_s1_ctx(runtime, effective_workspace).await?;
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

    let (_ws, _ns, coord) = resolve_s1_ctx(runtime, effective_workspace).await?;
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
    if let Some(action) = params.get("action").and_then(Value::as_str)
        && action != "list"
    {
        return Err(PortError::new(
            PortErrorKind::CapabilityUnavailable,
            format!("unsupported_action: agentRoles.{action}"),
        ));
    }
    let user_id = match params
        .get("userId")
        .and_then(Value::as_str)
        .map(ToOwned::to_owned)
    {
        Some(id) => id,
        None => runtime.resolved_user_id().await.unwrap_or_default(),
    };
    let (_ws, _ns, coord) = resolve_s1_ctx(runtime, effective_workspace).await?;
    let snap = coord.ensure_snapshot(!runtime.read_only_offline()).await?;
    let result = build_agent_role_snapshot(
        &snap.workspace_rows,
        &snap.meta_rows,
        &snap.machine_rows,
        &user_id,
        &snap.presence,
    );
    encode_result("agentRoles", result)
}

pub(super) async fn handle_mcp_catalog(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
) -> PortResult<Value> {
    let (_ws, _ns, coord) = resolve_s1_ctx(runtime, effective_workspace).await?;
    let snap = coord.ensure_snapshot(!runtime.read_only_offline()).await?;
    let result = build_mcp_catalog(&snap.workspace_rows, snap.workspace_synced);
    encode_result("mcpCatalog", result)
}

fn shortcut_index_flock_id(ws: &WorkspaceId) -> String {
    format!("{}:shortcut-index", ws.0)
}

fn shortcut_body_doc_id(ws: &WorkspaceId, body_doc_id: &str) -> String {
    if body_doc_id.starts_with(&format!("{}:", ws.0)) {
        body_doc_id.to_string()
    } else {
        format!("{}:shortcut:{body_doc_id}", ws.0)
    }
}

fn capability_matches_filter(cap: &Value, p: &MentionCatalogParams) -> bool {
    let cli_ok = p
        .cli_type
        .as_deref()
        .is_none_or(|cli| cap.get("cliType").and_then(Value::as_str) == Some(cli));
    let agent_ok = p
        .agent_type
        .as_deref()
        .is_none_or(|agent| cap.get("agentType").and_then(Value::as_str) == Some(agent));
    cli_ok && agent_ok
}

async fn resolve_available_commands(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    p: &MentionCatalogParams,
) -> Vec<Value> {
    if let Some(sid) = p
        .session_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        && let Ok(ns) = runtime.open_namespace(ws).await
    {
        let doc = session_doc(&ns, &SessionId(sid.to_string()));
        if let Ok((_, root)) = read_session_doc_root(&doc, read_mode(runtime)).await
            && let Some(cmds) = root
                .get("acpRuntimeConfig")
                .and_then(|cfg| cfg.get("availableCommands"))
                .and_then(Value::as_array)
        {
            return cmds.clone();
        }
    }

    let Some(mid) = p
        .machine_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return Vec::new();
    };

    if let Some(cfg_id) = p
        .agent_config_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if let Some(cap) = read_machine_acp_capability(runtime, ws, mid, cfg_id, None).await
            && capability_matches_filter(&cap, p)
        {
            return cap
                .get("availableCommands")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
        }
        return Vec::new();
    }

    let mf_room = loro_repo_client::loro_repo_types::RoomKey::flock(machine_flock_id(
        ws,
        &MachineId(mid.to_string()),
    ));
    let Ok(scan) = scan_flock_room_all(runtime.repo_client(), ws, mf_room).await else {
        return Vec::new();
    };
    let rows = map_to_flock_rows(&scan.rows);
    let mut best: Option<(f64, Vec<Value>)> = None;
    for row in rows {
        if row.key.first().and_then(Value::as_str) != Some("acpCapability") {
            continue;
        }
        let Some(cap) = row.value.as_ref() else {
            continue;
        };
        if !capability_matches_filter(cap, p) {
            continue;
        }
        let Some(cmds) = cap.get("availableCommands").and_then(Value::as_array) else {
            continue;
        };
        let fetched_at = cap.get("fetchedAt").and_then(Value::as_f64).unwrap_or(0.0);
        if best
            .as_ref()
            .is_none_or(|(prev_at, _)| fetched_at >= *prev_at)
        {
            best = Some((fetched_at, cmds.clone()));
        }
    }
    best.map(|(_, cmds)| cmds).unwrap_or_default()
}

pub(super) async fn handle_parent_conversation_candidates(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let p: ParentConversationCandidatesParams =
        decode_params("parentConversationCandidates", params)?;
    let (_ws, _ns, coord) = resolve_s1_ctx(
        runtime,
        Some(effective_workspace.unwrap_or_else(|| WorkspaceId(p.workspace_id.clone()))),
    )
    .await?;
    let snap = coord.ensure_snapshot(!runtime.read_only_offline()).await?;
    let catalog = merge_workspace_catalog(
        &snap.meta_rows,
        &snap.machine_rows,
        &snap.workspace_rows,
        &[],
        &CatalogLabels::default(),
    );
    let ids = compute_parent_conversation_candidates(&p.session_id, &catalog.sessions);
    encode_result(
        "parentConversationCandidates",
        ParentConversationCandidatesResult { ids },
    )
}

pub(super) async fn handle_mention_catalog(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let p: MentionCatalogParams = decode_params("mentionCatalog", params)?;
    let ws = effective_workspace.unwrap_or_else(|| WorkspaceId(p.workspace_id.clone()));

    match p.category {
        MentionCatalogCategory::Session => {
            let (_ws, _ns, coord) = resolve_s1_ctx(runtime, Some(ws.clone())).await?;
            let snap = coord.ensure_snapshot(!runtime.read_only_offline()).await?;
            let catalog = merge_workspace_catalog(
                &snap.meta_rows,
                &snap.machine_rows,
                &snap.workspace_rows,
                &[],
                &CatalogLabels::default(),
            );
            let mut items: Vec<MentionCatalogItem> = catalog
                .sessions
                .iter()
                .filter(|s| !s.archived && s.parent_session_id.is_none())
                .map(|s| MentionCatalogItem {
                    path: s.id.clone(),
                    name: if s.title.trim().is_empty() {
                        s.id.clone()
                    } else {
                        s.title.clone()
                    },
                    kind: MentionCatalogItemKind::Session,
                    subtitle: s.project_id.clone(),
                    insert_text: Some(format!("@session:{}", s.id)),
                    role_name: None,
                    emoji: None,
                    revision: None,
                })
                .collect();
            items.sort_by(|a, b| a.name.cmp(&b.name));
            encode_result(
                "mentionCatalog",
                MentionCatalog {
                    items,
                    truncated: false,
                    incomplete: false,
                },
            )
        }
        MentionCatalogCategory::Role => {
            let (_ws, _ns, coord) = resolve_s1_ctx(runtime, Some(ws.clone())).await?;
            let snap = coord.ensure_snapshot(!runtime.read_only_offline()).await?;
            let mut items: Vec<MentionCatalogItem> = snap
                .workspace_rows
                .iter()
                .filter_map(|row| {
                    if row.key.len() == 2 && row.key[0].as_str() == Some("agentRole") {
                        let id = row.key[1].as_str()?;
                        let role = row.value.as_ref().filter(|v| !v.is_null())?;
                        Some((id, role))
                    } else {
                        None
                    }
                })
                .map(|(id, role)| {
                    let name = role
                        .get("name")
                        .and_then(Value::as_str)
                        .unwrap_or(id)
                        .to_string();
                    let desc = role
                        .get("description")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    let emoji = role
                        .get("emoji")
                        .and_then(Value::as_str)
                        .map(ToOwned::to_owned);
                    MentionCatalogItem {
                        path: id.to_string(),
                        name: name.clone(),
                        kind: MentionCatalogItemKind::Role,
                        subtitle: desc,
                        insert_text: Some(format!("@{name}")),
                        role_name: Some(name),
                        emoji,
                        revision: None,
                    }
                })
                .collect();
            items.sort_by(|a, b| a.name.cmp(&b.name));
            encode_result(
                "mentionCatalog",
                MentionCatalog {
                    items,
                    truncated: false,
                    incomplete: false,
                },
            )
        }
        MentionCatalogCategory::Pr | MentionCatalogCategory::Issue => {
            let (_ws, _ns, coord) = resolve_s1_ctx(runtime, Some(ws.clone())).await?;
            let snap = coord.ensure_snapshot(!runtime.read_only_offline()).await?;
            let catalog = merge_workspace_catalog(
                &snap.meta_rows,
                &snap.machine_rows,
                &snap.workspace_rows,
                &[],
                &CatalogLabels::default(),
            );
            let mut seen = BTreeSet::new();
            let mut items = Vec::new();
            for s in &catalog.sessions {
                for pr in &s.pull_requests {
                    if seen.insert(pr.url.clone()) {
                        items.push(MentionCatalogItem {
                            path: pr.url.clone(),
                            name: format!("{}#{}", pr.repository, pr.number),
                            kind: MentionCatalogItemKind::Pr,
                            subtitle: pr.status.clone(),
                            insert_text: Some(pr.url.clone()),
                            role_name: None,
                            emoji: None,
                            revision: None,
                        });
                    }
                }
            }
            encode_result(
                "mentionCatalog",
                MentionCatalog {
                    items,
                    truncated: false,
                    incomplete: false,
                },
            )
        }
        MentionCatalogCategory::Cmd => {
            let list = handle_prompt_shortcuts(
                runtime,
                Some(ws.clone()),
                json!({
                    "action":"list","workspaceId":ws.0,"userId":p.user_id
                }),
            )
            .await?;
            let mut seen_insert_texts = BTreeSet::new();
            let mut items: Vec<Value> = list["entries"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|entry| {
                    let scope = &entry["scope"];
                    scope["project"]["machineId"]
                        .as_str()
                        .is_none_or(|id| Some(id) == p.machine_id.as_deref())
                        && scope["machineId"]
                            .as_str()
                            .is_none_or(|id| Some(id) == p.machine_id.as_deref())
                        && scope["providerKey"]
                            .as_str()
                            .is_none_or(|id| Some(id) == p.agent_config_id.as_deref())
                        && (scope["project"].is_null()
                            || scope["project"]["id"]
                                .as_str()
                                .or_else(|| scope["project"]["repository"].as_str())
                                .is_some_and(|id| Some(id) == p.project_id.as_deref()))
                })
                .filter_map(|entry| {
                    let slug = entry["slug"].as_str().map(str::trim).unwrap_or_default();
                    if slug.is_empty() {
                        return None;
                    }
                    let insert_text = format!("/shortcut:{slug}");
                    seen_insert_texts.insert(insert_text.clone());
                    Some(json!({
                        "kind": "cmd",
                        "path": entry["id"],
                        "name": entry["name"],
                        "subtitle": entry["description"].as_str().unwrap_or_default(),
                        "insertText": insert_text,
                        "emoji": entry["emoji"],
                        "revision": entry["revision"],
                    }))
                })
                .collect();

            for cmd in resolve_available_commands(runtime, &ws, &p).await {
                let Some(raw_name) = cmd.get("name").and_then(Value::as_str) else {
                    continue;
                };
                let clean_name = raw_name.trim().trim_start_matches('/');
                if clean_name.is_empty() {
                    continue;
                }
                let insert_text = format!("/{clean_name}");
                if !seen_insert_texts.insert(insert_text.clone()) {
                    continue;
                }
                let subtitle = cmd
                    .get("description")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                items.push(json!({
                    "kind": "cmd",
                    "path": insert_text,
                    "name": clean_name,
                    "subtitle": subtitle,
                    "insertText": insert_text,
                }));
            }
            Ok(json!({"items":items,"incomplete":false,"truncated":false}))
        }
        MentionCatalogCategory::File | MentionCatalogCategory::Skill => {
            let (Some(mid), Some(pid)) = (p.machine_id, p.project_id) else {
                return Ok(json!({"items":[],"incomplete":true,"truncated":false}));
            };
            let skills = matches!(p.category, MentionCatalogCategory::Skill);
            let mut req = json!({"machineId":mid,"workspaceId":ws.0,"localProjectId":pid,"requestedByUserId":p.user_id});
            if skills {
                req["type"] = json!("local-project/list-skills");
                req["skillDirs"] = json!([]);
            } else {
                req["type"] = json!("local-project/list-files");
            }
            let reply = best_effort_feature_rpc(
                runtime,
                &ws,
                &mid,
                "local-project/control",
                json!({"request":req}),
            )
            .await?;
            let mut items = Vec::new();
            let mut truncated = reply["truncated"].as_bool().unwrap_or(false);
            if skills {
                for group in reply["groups"].as_array().into_iter().flatten() {
                    truncated |= group["truncated"].as_bool().unwrap_or(false);
                    for skill in group["skills"].as_array().into_iter().flatten() {
                        items.push(json!({"path":skill["relativePath"],"name":skill["name"],"kind":"skill","subtitle":skill["description"].as_str().unwrap_or_default()}));
                    }
                }
            } else {
                for path in reply["paths"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str)
                {
                    items.push(json!({"path":path,"name":path.rsplit('/').next(),"kind":"file","subtitle":path}));
                }
            }
            Ok(json!({"items":items,"incomplete":false,"truncated":truncated}))
        }
    }
}

async fn shortcut_entries(runtime: &LodyClientRuntime, ws: &WorkspaceId) -> PortResult<Vec<Value>> {
    let scan = scan_flock_room_all(
        runtime.repo_client(),
        ws,
        loro_repo_client::loro_repo_types::RoomKey::flock(shortcut_index_flock_id(ws)),
    )
    .await?;
    let mut deleted = BTreeSet::new();
    let mut entries = std::collections::BTreeMap::new();
    for (_, (key, mut row)) in scan.rows {
        let [Value::String(kind), Value::String(id)] = key.as_slice() else {
            continue;
        };
        match kind.as_str() {
            "deletedPromptShortcut" | "deleted" if !row.is_null() => {
                deleted.insert(id.clone());
            }
            "promptShortcut" if row["kind"] == "deleted" => {
                deleted.insert(id.clone());
            }
            "promptShortcut" if row["kind"] == "active" => {
                entries.insert(id.clone(), row["entry"].take());
            }
            // Preserve previously saved mobile-only entries until they are migrated.
            "entry" => {
                entries.entry(id.clone()).or_insert(row);
            }
            _ => {}
        }
    }
    let mut entries = entries
        .into_iter()
        .filter_map(|(id, entry)| {
            (!deleted.contains(&id)
                && entry["id"] == id
                && entry["workspaceId"] == ws.0
                && ["slug", "revision", "bodyDocId", "name"]
                    .iter()
                    .all(|field| entry[field].as_str().is_some_and(|v| !v.is_empty())))
            .then_some(entry)
        })
        .collect::<Vec<_>>();
    entries.sort_by(|a, b| a["slug"].as_str().cmp(&b["slug"].as_str()));
    Ok(entries)
}

async fn read_shortcut(
    ns: &loro_repo_client::Namespace,
    ws: &WorkspaceId,
    id: &str,
    revision: &str,
    body: &str,
    mode: ReadMode,
) -> PortResult<Value> {
    let doc = ns.doc(shortcut_body_doc_id(ws, body), None);
    let (_, root) = read_session_doc_root(&doc, mode).await?;
    let shortcut = if let Some(revisions) = root["revisions"].as_object() {
        // A concurrent save must not silently substitute another revision.
        let conflict = || PortError::new(PortErrorKind::Conflict, "shortcut_revision_conflict");
        let mut pending = vec![revision];
        let mut seen = BTreeSet::new();
        while let Some(key) = pending.pop() {
            if !seen.insert(key) {
                continue;
            }
            let parents = revisions
                .get(key)
                .and_then(|r| r["parents"].as_array())
                .ok_or_else(conflict)?;
            for parent in parents {
                let parent = parent.as_str().ok_or_else(conflict)?;
                if parent == revision {
                    return Err(conflict());
                }
                pending.push(parent);
            }
        }
        if seen.len() != revisions.len() {
            return Err(conflict());
        }
        &root["contents"][revision]
    } else {
        &root
    };
    if shortcut["workspaceId"] != ws.0 || shortcut["id"] != id || shortcut["revision"] != revision {
        return Err(PortError::new(
            PortErrorKind::NotFound,
            "shortcut_revision_unavailable",
        ));
    }
    Ok(json!({"action":"read","shortcut":shortcut}))
}

pub(super) async fn handle_prompt_shortcuts(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let p: PromptShortcutsParams = decode_params("promptShortcuts", params)?;
    let ws = match &p {
        PromptShortcutsParams::List { workspace_id, .. }
        | PromptShortcutsParams::Read { workspace_id, .. }
        | PromptShortcutsParams::Select { workspace_id, .. }
        | PromptShortcutsParams::Save { workspace_id, .. } => {
            effective_workspace.unwrap_or_else(|| WorkspaceId(workspace_id.clone()))
        }
    };
    let ns = runtime.open_namespace(&ws).await?;
    let idx_flock = ns.flock(shortcut_index_flock_id(&ws));

    match p {
        PromptShortcutsParams::List { .. } => {
            let entries = shortcut_entries(runtime, &ws).await?;
            Ok(json!({"action":"list","entries":entries}))
        }
        PromptShortcutsParams::Read { entry, .. } => {
            read_shortcut(
                &ns,
                &ws,
                &entry.id,
                &entry.revision,
                &entry.body_doc_id,
                read_mode(runtime),
            )
            .await
        }
        PromptShortcutsParams::Select { id, .. } => {
            let entry = shortcut_entries(runtime, &ws)
                .await?
                .into_iter()
                .find(|entry| entry["id"] == id)
                .ok_or_else(|| PortError::new(PortErrorKind::NotFound, "shortcut_not_found"))?;
            read_shortcut(
                &ns,
                &ws,
                &id,
                entry["revision"].as_str().unwrap_or_default(),
                entry["bodyDocId"].as_str().unwrap_or_default(),
                read_mode(runtime),
            )
            .await
        }
        PromptShortcutsParams::Save {
            workspace_id,
            entry,
            value,
            body_doc_id,
            ..
        } => {
            let mut next_value = *value;
            if next_value.workspace_id.is_empty() {
                next_value.workspace_id = workspace_id.clone();
            }
            let resolved_body = if body_doc_id.trim().is_empty() {
                format!("{}:shortcut:{}", ws.0, next_value.id)
            } else {
                shortcut_body_doc_id(&ws, &body_doc_id)
            };
            let doc = ns.doc(resolved_body.clone(), None);
            let val_json = serde_json::to_value(&next_value).map_err(|e| {
                PortError::new(PortErrorKind::Internal, format!("serialize shortcut: {e}"))
            })?;
            let patch = wire_value_from_json(&val_json)?;
            let mut ops = Vec::new();
            if let Some(obj) = val_json.as_object() {
                for (k, v) in obj {
                    ops.push(json!({ "op": "replace", "path": [k], "value": v }));
                }
            }
            drop(patch);
            // Set doc fields cleanly via patch add/replace at root keys.
            let add_ops: Vec<Value> = val_json
                .as_object()
                .map(|m| {
                    m.iter()
                        .map(|(k, v)| json!({ "op": "add", "path": [k], "value": v }))
                        .collect()
                })
                .unwrap_or_default();
            if let Ok(wp) = crate::rooms::wire_patch_from_ops(Value::Array(add_ops)) {
                doc.apply_patch(wp.0, None).await.map_err(map_client_err)?;
            }

            let saved_entry = entry.unwrap_or(PromptShortcutIndexEntry {
                v: next_value.v,
                id: next_value.id.clone(),
                workspace_id,
                owner_user_id: next_value.owner_user_id.clone(),
                name: next_value.name.clone(),
                emoji: next_value.emoji.clone(),
                slug: next_value.slug.clone(),
                description: next_value.description.clone(),
                scope: next_value.scope.clone(),
                revision: next_value.revision.clone(),
                created_at: next_value.created_at,
                updated_at: next_value.updated_at,
                body_doc_id: resolved_body,
                dependency_summary: next_value
                    .mentions
                    .iter()
                    .map(|m| m.target.clone())
                    .collect(),
            });
            let entry_json = serde_json::to_value(&saved_entry).map_err(|e| {
                PortError::new(
                    PortErrorKind::Internal,
                    format!("serialize shortcut entry: {e}"),
                )
            })?;
            idx_flock
                .batch(
                    vec![flock_put(&["entry", &saved_entry.id], &entry_json)?],
                    None,
                )
                .await
                .map_err(map_client_err)?;
            encode_result(
                "promptShortcuts",
                PromptShortcutsResult::Save { entry: saved_entry },
            )
        }
    }
}

pub(super) async fn handle_conversation_markdown(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let p: ConversationMarkdownParams = decode_params("conversationMarkdown", params)?;
    let (ws, ns, coord) = resolve_s2_ctx(
        runtime,
        Some(effective_workspace.unwrap_or_else(|| WorkspaceId(p.workspace_id.clone()))),
    )
    .await?;
    let sid = validate_non_empty_session_id(&p.session_id)?;
    let (_tx_id, meta_fields) = load_session_meta_fields_cas(runtime, &ws, &sid).await?;
    let doc = session_doc(&ns, &sid);
    let (_doc_tx, root_val) = read_session_doc_root(&doc, read_mode(runtime)).await?;
    let history = load_merged_history(&coord, &sid, &root_val).unwrap_or_default();

    let mut sliced = Vec::new();
    for entry in history {
        let eid = entry.get("id").and_then(Value::as_str);
        sliced.push(entry.clone());
        if let Some(ref target) = p.through_message_id
            && eid == Some(target.as_str())
        {
            break;
        }
    }
    if sliced.is_empty() {
        return encode_result("conversationMarkdown", ConversationMarkdownResult::Empty {});
    }

    let mut md = String::new();
    if let Some(title) = meta_fields
        .get("title")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        md.push_str(&format!("# {title}\n\n"));
    }
    for entry in &sliced {
        let role = entry.get("role").and_then(Value::as_str).unwrap_or("user");
        let label = p
            .participants
            .get(role)
            .map(String::as_str)
            .unwrap_or(if role == "user" { "User" } else { "Assistant" });
        let content_items = entry
            .get("items")
            .and_then(Value::as_array)
            .or_else(|| entry.get("content").and_then(Value::as_array));
        let text = entry
            .get("text")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned)
            .or_else(|| {
                content_items.map(|arr| {
                    arr.iter()
                        .filter_map(|it| it.get("text").and_then(Value::as_str))
                        .collect::<Vec<_>>()
                        .join("\n")
                })
            })
            .unwrap_or_default();
        let (cleaned, _refs, _err) = present_message_text(&text, None);
        md.push_str(&format!("## {label}\n\n{cleaned}\n\n"));
    }
    if let Some(last) = sliced.last()
        && last.get("role").and_then(Value::as_str) == Some("assistant")
        && last.get("finished").and_then(Value::as_bool) != Some(true)
        && !p.incomplete_notice.is_empty()
    {
        md.push_str(&format!("> {}\n", p.incomplete_notice));
    }
    let estimated_tokens = ((md.len() as f64) / 4.0).ceil();
    encode_result(
        "conversationMarkdown",
        ConversationMarkdownResult::Ready {
            markdown: md,
            estimated_tokens,
            over_budget: estimated_tokens > 100_000.0,
            tool_calls_collapsed: false,
            thinking_truncated: false,
            terminal_trimmed: false,
            tool_results_truncated: 0.0,
        },
    )
}

pub(super) async fn handle_conversation_share_messages(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let p: ConversationShareMessagesParams = decode_params("conversationShareMessages", params)?;
    let (ws, ns, coord) = resolve_s2_ctx(
        runtime,
        Some(effective_workspace.unwrap_or_else(|| WorkspaceId(p.workspace_id.clone()))),
    )
    .await?;
    let sid = validate_non_empty_session_id(&p.session_id)?;
    let (_tx_id, meta_fields) = load_session_meta_fields_cas(runtime, &ws, &sid).await?;
    let doc = session_doc(&ns, &sid);
    let (_doc_tx, root_val) = read_session_doc_root(&doc, read_mode(runtime)).await?;
    let history = load_merged_history(&coord, &sid, &root_val).unwrap_or_default();

    let mut messages = Vec::new();
    for (idx, entry) in history.iter().enumerate() {
        let role = match entry.get("role").and_then(Value::as_str) {
            Some("assistant") => ConversationShareMessageRole::Assistant,
            Some("user") => ConversationShareMessageRole::User,
            _ => continue,
        };
        let text = entry
            .get("text")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned)
            .unwrap_or_default();
        let estimated_tokens = ((text.len() as f64) / 4.0).ceil();
        messages.push(ConversationShareMessage {
            id: entry["id"]
                .as_str()
                .map(ToOwned::to_owned)
                .unwrap_or_else(|| format!("msg-{idx}")),
            role,
            text,
            references: None,
            estimated_tokens,
            model_name: entry["modelName"].as_str().map(ToOwned::to_owned),
            user_turn_id: entry["userTurnId"].as_str().map(ToOwned::to_owned),
        });
    }
    if messages.is_empty() {
        return encode_result(
            "conversationShareMessages",
            ConversationShareMessagesResult::Empty {},
        );
    }

    encode_result(
        "conversationShareMessages",
        ConversationShareMessagesResult::Ready {
            title: meta_fields
                .get("title")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned),
            created_at: meta_fields
                .get("createdAt")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned),
            cli_type: meta_fields
                .get("cliType")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned),
            agent_type: meta_fields
                .get("agentType")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned),
            agent_name: None,
            messages,
        },
    )
}

pub(super) async fn handle_session_sharing(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let p: SessionSharingParams = decode_params("sessionSharing", params)?;
    let ws = effective_workspace.unwrap_or_else(|| WorkspaceId(p.workspace_id.clone()));
    if runtime.is_workspace_e2ee(&ws) {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "e2ee_sharing_disabled",
        ));
    }
    if matches!(p.action, SessionSharingAction::Close) {
        return encode_result("sessionSharing", SessionSharingResult::Closed {});
    }

    let (_ws, _ns, coord) = resolve_s1_ctx(runtime, Some(ws.clone())).await?;
    let snap = coord.ensure_snapshot(!runtime.read_only_offline()).await?;
    let catalog = merge_workspace_catalog(
        &snap.meta_rows,
        &snap.machine_rows,
        &snap.workspace_rows,
        &[],
        &CatalogLabels::default(),
    );
    let candidates: Vec<SessionSharingCandidateItem> = catalog
        .sessions
        .iter()
        .filter(|s| {
            !s.archived
                && (s.id == p.session_id || s.parent_session_id.as_deref() == Some(&p.session_id))
        })
        .map(|s| SessionSharingCandidateItem {
            id: s.id.clone(),
            title: s.title.clone(),
        })
        .collect();
    let target_title = catalog
        .sessions
        .iter()
        .find(|s| s.id == p.session_id)
        .map(|s| s.title.clone())
        .filter(|t| !t.trim().is_empty());
    let existing_share_id = snap
        .meta_rows
        .iter()
        .find(|r| {
            r.key.first().and_then(Value::as_str) == Some("m")
                && r.key.get(1).and_then(Value::as_str)
                    == Some(session_doc_id(&SessionId(p.session_id.clone())).as_str())
                && r.key.get(2).and_then(Value::as_str) == Some("shareId")
        })
        .and_then(|r| r.value.as_ref().and_then(Value::as_str))
        .map(ToOwned::to_owned);
    let existing_share_url = snap
        .meta_rows
        .iter()
        .find(|r| {
            r.key.first().and_then(Value::as_str) == Some("m")
                && r.key.get(1).and_then(Value::as_str)
                    == Some(session_doc_id(&SessionId(p.session_id.clone())).as_str())
                && r.key.get(2).and_then(Value::as_str) == Some("shareUrl")
        })
        .and_then(|r| r.value.as_ref().and_then(Value::as_str))
        .map(ToOwned::to_owned);
    let sharing_port = runtime
        .control_backend()
        .session_sharing()
        .ok_or_else(|| PortError::capability_unavailable("session_sharing"))?;

    match p.action {
        SessionSharingAction::Read
        | SessionSharingAction::Reset
        | SessionSharingAction::Discard => {
            let entry = existing_share_id.as_ref().map(|sid| {
                json!({
                    "shareId": sid,
                    "shareUrl": existing_share_url.clone().unwrap_or_else(|| format!("https://lody.ai/share/{sid}")),
                })
            });
            let url = existing_share_url
                .or_else(|| existing_share_id.map(|sid| format!("https://lody.ai/share/{sid}")));
            encode_result(
                "sessionSharing",
                SessionSharingResult::State {
                    entry,
                    url,
                    candidates,
                    selected: p.selected.unwrap_or_else(|| vec![p.session_id]),
                    pending: false,
                },
            )
        }
        SessionSharingAction::Publish => {
            let selected = p.selected.unwrap_or_else(|| vec![p.session_id.clone()]);
            let record = sharing_port
                .publish_session_share(&SessionSharePublishRequest {
                    workspace_id: ws,
                    session_id: SessionId(p.session_id),
                    title: target_title,
                    expires_at_epoch_ms: None,
                })
                .await?;
            let url = Some(record.share_url.clone());
            let entry = match serde_json::to_value(&record) {
                Ok(val) => Some(val),
                Err(err) => {
                    drop(err);
                    None
                }
            };
            encode_result(
                "sessionSharing",
                SessionSharingResult::State {
                    entry,
                    url,
                    candidates,
                    selected,
                    pending: false,
                },
            )
        }
        SessionSharingAction::Revoke => {
            if let Some(sid) = existing_share_id {
                sharing_port.revoke_session_share(&ws, &sid).await?;
            }
            encode_result(
                "sessionSharing",
                SessionSharingResult::State {
                    entry: None,
                    url: None,
                    candidates,
                    selected: Vec::new(),
                    pending: false,
                },
            )
        }
        SessionSharingAction::Close => {
            encode_result("sessionSharing", SessionSharingResult::Closed {})
        }
    }
}

pub(super) async fn handle_session_automation(
    _runtime: &LodyClientRuntime,
    _effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let _: SessionAutomationParams = decode_params("sessionAutomation", params)?;
    // session/automation-control requires a target-verified operation proof and response key.
    Err(PortError::new(
        PortErrorKind::CapabilityUnavailable,
        "unsupported_method: sessionAutomation",
    ))
}

pub(super) async fn handle_session_preview(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let p: SessionPreviewParams = decode_params("sessionPreview", params)?;
    let (ws, _ns, _coord) = resolve_s1_ctx(runtime, effective_workspace).await?;
    let sid = validate_non_empty_session_id(&p.session_id)?;
    let (_tx_id, fields) = load_session_meta_fields_cas(runtime, &ws, &sid).await?;
    let machine_id = fields
        .get("machineId")
        .and_then(Value::as_str)
        .ok_or_else(|| PortError::new(PortErrorKind::NotFound, "session_not_ready"))?;
    let action = p.action.unwrap_or(SessionPreviewAction::Status);
    let mut payload = json!({"sessionId":p.session_id,"requestedByUserId":p.user_id});
    let method = match action {
        // The mobile DTO has no user-approved target. Do not fabricate consent.
        SessionPreviewAction::Create => {
            return Err(PortError::new(
                PortErrorKind::CapabilityUnavailable,
                "unsupported_method: sessionPreview.create",
            ));
        }
        SessionPreviewAction::Status => "session/preview-status",
        SessionPreviewAction::Revoke => {
            if let Some(stop) = p.stop_process {
                payload["stopProcess"] = json!(stop);
            }
            "session/preview-revoke"
        }
    };
    best_effort_feature_rpc(runtime, &ws, machine_id, method, payload).await
}

pub(super) async fn handle_session_workspace_path(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let p: SessionWorkspacePathParams = decode_params("sessionWorkspacePath", params)?;
    let ws = effective_workspace.unwrap_or_else(|| WorkspaceId(p.workspace_id.clone()));
    let sid = validate_non_empty_session_id(&p.session_id)?;
    let scan = scan_flock_room_all(
        runtime.repo_client(),
        &ws,
        loro_repo_client::loro_repo_types::RoomKey::meta(),
    )
    .await?;
    let rows = map_to_flock_rows(&scan.rows);
    let room = session_doc_id(&sid);
    if !lody_mobile_projection::session_present(&rows, &room) {
        return Err(PortError::new(
            PortErrorKind::NotFound,
            format!("session_not_found: {}", p.session_id),
        ));
    }
    let meta = lody_mobile_projection::doc_fields_from_meta(&rows, &room);
    let machine_id = meta
        .get("machineId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let project = meta.get("project");
    let local_id = project
        .filter(|pr| pr.get("kind").and_then(Value::as_str) == Some("local"))
        .and_then(|pr| pr.get("localProjectId").and_then(Value::as_str))
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let mut dotlody_path: Option<String> = None;
    let mut local_root: Option<String> = None;
    let mut legacy_ws_path: Option<String> = None;

    if let Some(mid) = machine_id {
        let machine_meta =
            lody_mobile_projection::doc_fields_from_meta(&rows, &format!("machine-{mid}"));
        legacy_ws_path = machine_meta
            .get("workspacePaths")
            .and_then(|wp| wp.get(&p.session_id))
            .and_then(Value::as_str)
            .map(ToOwned::to_owned);

        let ns = runtime.open_namespace(&ws).await?;
        let mf = ns.flock(machine_flock_id(&ws, &MachineId(mid.to_string())));
        if let Ok(dp) = mf
            .get(flock_key(&["dotlodyPath"]), ReadMode::LocalOnly)
            .await
            && dp.found
            && let Ok(v) =
                json_from_wire_value(loro_repo_client::loro_repo_types::WireValue(dp.value))
        {
            dotlody_path = v.as_str().map(ToOwned::to_owned);
        }
        if let Some(lid) = local_id
            && let Ok(lp) = mf
                .get(flock_key(&["localProject", lid]), ReadMode::LocalOnly)
                .await
            && lp.found
            && let Ok(v) =
                json_from_wire_value(loro_repo_client::loro_repo_types::WireValue(lp.value))
        {
            local_root = v["rootPath"].as_str().map(ToOwned::to_owned);
        }
    }

    let repo_full = project
        .and_then(|pr| {
            if pr.get("kind").and_then(Value::as_str) == Some("github") {
                pr.get("repoFullName").and_then(Value::as_str)
            } else {
                pr.get("githubRepoFullName").and_then(Value::as_str)
            }
        })
        .or_else(|| meta.get("repoFullName").and_then(Value::as_str));

    let path = resolve_session_workspace_path(
        &p.session_id,
        meta.get("parentSessionId").and_then(Value::as_str),
        meta.get("isWorktree").and_then(Value::as_bool) == Some(true),
        dotlody_path.as_deref(),
        local_root.as_deref(),
        repo_full,
        legacy_ws_path.as_deref(),
    );
    encode_result("sessionWorkspacePath", SessionWorkspacePathResult { path })
}

pub(super) async fn handle_unlink_pull_request(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let p: UnlinkPullRequestParams = decode_params("unlinkPullRequest", params)?;
    let (ws, ns, coord) = resolve_s1_ctx(
        runtime,
        Some(effective_workspace.unwrap_or_else(|| WorkspaceId(p.workspace_id.clone()))),
    )
    .await?;
    let sid = validate_non_empty_session_id(&p.session_id)?;
    let target_url = p.url.trim();
    if target_url.is_empty() {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "invalid_params: url must not be empty",
        ));
    }
    let doc_id = session_doc_id(&sid);

    for _attempt in 0..S3_S4_CAS_RETRIES {
        let (room_tx_id, fields) = load_session_meta_fields_cas(runtime, &ws, &sid).await?;
        let mut ops = Vec::new();
        if let Some(links) = fields.get("prLinks").and_then(Value::as_array) {
            let filtered: Vec<Value> = links
                .iter()
                .filter(|item| item.get("url").and_then(Value::as_str) != Some(target_url))
                .cloned()
                .collect();
            if filtered.len() != links.len() {
                ops.push(
                    loro_repo_client::loro_repo_types::repo_meta::set_doc_meta_field(
                        &doc_id,
                        "prLinks",
                        wire_value_from_json(&Value::Array(filtered))?,
                    ),
                );
            }
        }
        if fields.get("prUrl").and_then(Value::as_str) == Some(target_url) {
            ops.push(
                loro_repo_client::loro_repo_types::repo_meta::set_doc_meta_field(
                    &doc_id,
                    "prUrl",
                    wire_value_from_json(&Value::Null)?,
                ),
            );
            ops.push(
                loro_repo_client::loro_repo_types::repo_meta::set_doc_meta_field(
                    &doc_id,
                    "prNumber",
                    wire_value_from_json(&Value::Null)?,
                ),
            );
        }
        if ops.is_empty() {
            return Ok(json!({}));
        }
        match batch_session_meta_cas(&ns, room_tx_id, ops).await? {
            Ok(_) => {
                coord.flush_after_mutation().await?;
                return Ok(json!({}));
            }
            Err(()) => continue,
        }
    }

    Err(PortError::new(
        PortErrorKind::Conflict,
        "unlinkPullRequest exceeded CAS retry budget",
    ))
}
