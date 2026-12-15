use crate::catalog_sync::{
    WorkspaceCatalogCoordinator, canonical_flock_key, map_to_flock_rows, scan_flock_room_all,
};
use crate::commands::is_precondition_failed;
use crate::error::map_client_err;
use crate::rooms::{session_doc_id, wire_value_from_json};
use crate::runtime::LodyClientRuntime;
use lody_mobile_projection::{
    ArchiveSessionParams, CatalogLabels, CreationOptionsBuildError, CreationOptionsParams,
    DeleteSessionParams, DeleteSessionResult, LocalProjectsParams, MarkSessionReadParams,
    MarkSessionUnreadParams, PinSessionParams, ProjectGroupsParams, RenameSessionParams,
    RestoreSessionsParams, build_agent_providers_list, build_agent_role_snapshot,
    build_creation_options, build_local_projects_machines, build_mcp_catalog, build_project_groups,
    doc_fields_from_meta, lifecycle_session_ids, project_rows, session_deletion_blocked,
    session_deletion_targets, session_present,
};
use lody_ports::{PortError, PortErrorKind, PortResult, SessionId, WorkspaceId};
use loro_repo_client::Namespace;
use loro_repo_client::loro_repo_types::repo_meta::{
    ensure_doc, mark_doc_deleted, set_doc_meta_field,
};
use loro_repo_client::loro_repo_types::{FlockOp, RoomKey, WritePrecondition};
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use std::collections::BTreeSet;
use std::sync::Arc;

pub(crate) fn random_uuid_v4() -> String {
    let mut b = [0u8; 16];
    if let Err(err) = getrandom::fill(&mut b) {
        return format!("fallback-{err:?}");
    }
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    format!(
        "{:02x}{:02x}{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
        b[0],
        b[1],
        b[2],
        b[3],
        b[4],
        b[5],
        b[6],
        b[7],
        b[8],
        b[9],
        b[10],
        b[11],
        b[12],
        b[13],
        b[14],
        b[15]
    )
}

const S1_META_CAS_RETRIES: usize = 8;

pub(crate) async fn handle_runtime_call(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    method: &str,
    params: Value,
) -> PortResult<Value> {
    match method {
        "requestCatalog" => handle_request_catalog(runtime, effective_workspace).await,
        "renameSession" => handle_rename_session(runtime, effective_workspace, params).await,
        "archiveSession" => handle_archive_session(runtime, effective_workspace, params).await,
        "deleteSession" => handle_delete_session(runtime, effective_workspace, params).await,
        "restoreSessions" => handle_restore_sessions(runtime, effective_workspace, params).await,
        "pinSession" => handle_pin_session(runtime, effective_workspace, params).await,
        "markSessionRead" => handle_mark_session_read(runtime, effective_workspace, params).await,
        "markSessionUnread" => {
            handle_mark_session_unread(runtime, effective_workspace, params).await
        }
        "creationOptions" => handle_creation_options(runtime, effective_workspace, params).await,
        "localProjects" => handle_local_projects(runtime, effective_workspace, params).await,
        "projectGroups" => handle_project_groups(runtime, effective_workspace, params).await,
        "agentProviders" => handle_agent_providers(runtime, effective_workspace, params).await,
        "agentRoles" => handle_agent_roles(runtime, effective_workspace, params).await,
        "mcpCatalog" => handle_mcp_catalog(runtime, effective_workspace).await,
        other => {
            crate::runtime_s2::handle_runtime_call(runtime, effective_workspace, other, params)
                .await
        }
    }
}

fn decode_params<T: DeserializeOwned>(method: &str, params: Value) -> PortResult<T> {
    serde_json::from_value(params).map_err(|err| {
        PortError::new(
            PortErrorKind::InvalidInput,
            format!("invalid_params: {method}: {err}"),
        )
    })
}

fn encode_result<T: Serialize>(method: &str, value: T) -> PortResult<Value> {
    serde_json::to_value(value).map_err(|err| {
        PortError::from_source(
            PortErrorKind::Internal,
            format!("serialize runtime {method} result: {err}"),
            err,
        )
    })
}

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

async fn handle_request_catalog(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
) -> PortResult<Value> {
    let (_ws, _ns, coord) = resolve_workspace_ctx(runtime, effective_workspace).await?;
    let pull_once = !runtime.read_only_offline();
    coord.request_catalog(pull_once).await?;
    Ok(json!({}))
}

async fn handle_rename_session(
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

async fn handle_pin_session(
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

async fn handle_archive_session(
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

async fn handle_delete_session(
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

async fn handle_restore_sessions(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let parsed: RestoreSessionsParams = decode_params("restoreSessions", params.clone())?;
    let target_ids = parsed.target_ids();
    let (ws, ns, coord) = resolve_workspace_ctx(runtime, effective_workspace.clone()).await?;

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

    crate::runtime_s2::handle_restore_session_subscriptions(runtime, effective_workspace, params)
        .await?;
    Ok(json!({}))
}

async fn handle_mark_session_read(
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

async fn handle_mark_session_unread(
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

async fn handle_creation_options(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let parsed: CreationOptionsParams = decode_params("creationOptions", params)?;
    let (_ws, _ns, coord) = resolve_workspace_ctx(runtime, effective_workspace).await?;
    let snap = coord.ensure_snapshot(!runtime.read_only_offline()).await?;
    let user_id = runtime.resolved_user_id().await;
    let include_offline = parsed.include_offline.unwrap_or(false);
    let session_id = random_uuid_v4();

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

async fn handle_local_projects(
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
                    crate::runtime_s3_s4::require_writable(runtime)?;
                    (
                        machine_id,
                        "created",
                        json!({"type":"local-project/create-directory","workspaceId":ws.0,"parentPath":path,"name":name}),
                    )
                }
                LocalProjectsParams::Add {
                    machine_id, path, ..
                } => {
                    crate::runtime_s3_s4::require_writable(runtime)?;
                    (
                        machine_id,
                        "project",
                        json!({"type":"local-project/add","rootPath":path,"workspace":ws.0}),
                    )
                }
                _ => unreachable!(),
            };
            request["machineId"] = json!(mid);
            let mut result = crate::runtime_s3_s4::best_effort_feature_rpc(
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

async fn handle_project_groups(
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

async fn handle_agent_providers(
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

async fn handle_agent_roles(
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
    let (_ws, _ns, coord) = resolve_workspace_ctx(runtime, effective_workspace).await?;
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

async fn handle_mcp_catalog(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
) -> PortResult<Value> {
    let (_ws, _ns, coord) = resolve_workspace_ctx(runtime, effective_workspace).await?;
    let snap = coord.ensure_snapshot(!runtime.read_only_offline()).await?;
    let result = build_mcp_catalog(&snap.workspace_rows, snap.workspace_synced);
    encode_result("mcpCatalog", result)
}
