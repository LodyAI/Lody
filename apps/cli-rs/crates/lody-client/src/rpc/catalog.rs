//! Catalog, workspace, project, agent, and session-list runtime RPC handlers.

use crate::catalog_sync::WorkspaceCatalogCoordinator;
use crate::error::map_client_err;
use crate::rooms::{
    flock_delete, flock_key, flock_put, json_from_wire_value, session_doc_id, wire_value_from_json,
    workspace_flock_id,
};
use crate::runtime::LodyClientRuntime;
use crate::util::json_get;
use lody_mobile_projection::{
    ArchiveSessionParams, CreationOptionsBuildError, CreationOptionsParams, DeleteSessionParams,
    DeleteSessionResult, LocalProjectsParams, MarkSessionReadParams, MarkSessionUnreadParams,
    PinSessionParams, ProjectGroupsParams, RenameSessionParams, RestoreSessionsParams,
    build_agent_providers_list, build_agent_role_snapshot, build_creation_options,
    build_local_projects_machines, build_mcp_catalog, build_project_groups, doc_fields_from_meta,
    lifecycle_session_ids, sensitive_role_option_key, session_present,
};
use lody_ports::{PortError, PortErrorKind, PortResult, SessionId, WorkspaceId};
use loro_repo_client::ReadMode;
use loro_repo_client::loro_repo_types::repo_meta::{mark_doc_deleted, set_doc_meta_field};
use loro_repo_client::loro_repo_types::{FlockOp, WireValue};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

use super::roost_access::{is_doc_soft_deleted, pregate_workspace_write};
use super::{
    best_effort_feature_rpc, decode_params, encode_result, require_writable, resolve_s1_ctx,
};
use crate::util::random_uuid_v4;

fn validate_non_empty_session_id(session_id: &str) -> PortResult<()> {
    if session_id.trim().is_empty() {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "invalid_session: sessionId must not be empty",
        ));
    }
    Ok(())
}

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
    validate_non_empty_session_id(&parsed.session_id)?;
    let trimmed = parsed.title.trim().to_string();
    if trimmed.is_empty() || trimmed.chars().count() > 200 {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "invalid_session: title must be between 1 and 200 characters",
        ));
    }
    let Some(ref ws_for_gate) = effective_workspace else {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "invalid_params: workspaceId is required",
        ));
    };
    pregate_workspace_write(runtime, ws_for_gate).await?;
    let (_ws, _ns, coord) = resolve_s1_ctx(runtime, effective_workspace).await?;
    let doc_id = session_doc_id(&SessionId(parsed.session_id.clone()));

    coord
        .mutate_meta_cas("renameSession", |meta_rows| {
            if !session_present(meta_rows, &doc_id) {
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
            Ok((ops, ()))
        })
        .await?;

    Ok(json!({}))
}

pub(super) async fn handle_pin_session(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let parsed: PinSessionParams = decode_params("pinSession", params)?;
    validate_non_empty_session_id(&parsed.session_id)?;
    let Some(ref ws_for_gate) = effective_workspace else {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "invalid_params: workspaceId is required",
        ));
    };
    pregate_workspace_write(runtime, ws_for_gate).await?;
    let (_ws, _ns, coord) = resolve_s1_ctx(runtime, effective_workspace).await?;
    let doc_id = session_doc_id(&SessionId(parsed.session_id.clone()));

    coord
        .mutate_meta_cas("pinSession", |meta_rows| {
            if !session_present(meta_rows, &doc_id) {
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
            Ok((ops, ()))
        })
        .await?;

    Ok(json!({}))
}

pub(super) async fn handle_archive_session(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let parsed: ArchiveSessionParams = decode_params("archiveSession", params)?;
    validate_non_empty_session_id(&parsed.session_id)?;
    let Some(ref ws_for_gate) = effective_workspace else {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "invalid_params: workspaceId is required",
        ));
    };
    pregate_workspace_write(runtime, ws_for_gate).await?;
    let (_ws, _ns, coord) = resolve_s1_ctx(runtime, effective_workspace).await?;
    let doc_id = session_doc_id(&SessionId(parsed.session_id.clone()));

    coord
        .mutate_meta_cas("archiveSession", |meta_rows| {
            if !session_present(meta_rows, &doc_id) {
                return Err(PortError::new(
                    PortErrorKind::NotFound,
                    format!("session_not_found: {}", parsed.session_id),
                ));
            }
            let target_ids = if parsed.archived {
                lifecycle_session_ids(meta_rows, &parsed.session_id)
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
            Ok((ops, ()))
        })
        .await?;

    Ok(json!({}))
}

pub(super) async fn handle_delete_session(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let parsed: DeleteSessionParams = decode_params("deleteSession", params)?;
    validate_non_empty_session_id(&parsed.session_id)?;
    let Some(ref ws_for_gate) = effective_workspace else {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "invalid_params: workspaceId is required",
        ));
    };
    pregate_workspace_write(runtime, ws_for_gate).await?;
    let (ws, _ns, coord) = resolve_s1_ctx(runtime, effective_workspace).await?;

    let expected_ids: Option<BTreeSet<String>> = if parsed.session_ids.is_empty() {
        None
    } else {
        Some(parsed.session_ids.iter().cloned().collect())
    };
    let writer = super::session_delete::resolve_meta_writer(runtime, &ws)?;

    // Initial local discovery (paged `["e"]` scan + chunked `parentSessionId` reads; never hits
    // the 128-selector `FlockReadMany` cap or 4,096-row `Prefix(["e"])` budget).
    let initial_tabs =
        super::session_delete::discover_live_child_tabs(runtime, &ws, &parsed.session_id).await?;
    let mut hint_target_ids = initial_tabs;
    hint_target_ids.push(parsed.session_id.clone());
    let (machine_ids_hint, machines_in_meta_hint) =
        super::session_delete::collect_local_machine_hints(runtime, &ws, &hint_target_ids).await?;

    // Fetch all remote role and visibility facts ONCE before entering the local commit loop.
    let auth_snapshot = super::session_delete::fetch_session_delete_auth_snapshot(
        runtime,
        &ws,
        &machine_ids_hint,
        &machines_in_meta_hint,
    )
    .await?;

    // Helper: builds the 7 target selectors (`e`, `userId`, `parentSessionId`, `machineId`,
    // `project`, `status`, `isArchived`) + optional parent selectors (`e`, `userId`) for a chunk
    // of at most 17 targets (`17 * 7 + 2 = 121 <= 128` selectors).
    const TARGET_SELECTOR_STRIDE: usize = 7;
    const MAX_TARGETS_PER_CONDITIONAL_COMMIT: usize = 17;
    const MAX_DELETE_RETRIES: usize = 8;

    let build_chunk_selectors = |chunk: &[String], parent_id: Option<&str>| {
        let mut selectors = Vec::with_capacity(
            chunk.len() * TARGET_SELECTOR_STRIDE + if parent_id.is_some() { 2 } else { 0 },
        );
        for id in chunk {
            let doc = session_doc_id(&SessionId(id.clone()));
            selectors.push(loro_repo_client::loro_repo_types::FlockReadSelector::Key {
                key: flock_key(&["e", &doc]),
            });
            for field in [
                "userId",
                "parentSessionId",
                "machineId",
                "project",
                "status",
                "isArchived",
            ] {
                selectors.push(loro_repo_client::loro_repo_types::FlockReadSelector::Key {
                    key: flock_key(&["m", &doc, field]),
                });
            }
        }
        if let Some(pid) = parent_id {
            let pdoc = session_doc_id(&SessionId(pid.to_owned()));
            selectors.push(loro_repo_client::loro_repo_types::FlockReadSelector::Key {
                key: flock_key(&["e", &pdoc]),
            });
            selectors.push(loro_repo_client::loro_repo_types::FlockReadSelector::Key {
                key: flock_key(&["m", &pdoc, "userId"]),
            });
        }
        selectors
    };

    // 1. Paged discovery of current child tabs; order targets with tabs FIRST and the main
    //    conversation LAST so that if a multi-chunk commit fails part way, the main conversation
    //    is never deleted while its tabs remain live.
    let child_tabs =
        super::session_delete::discover_live_child_tabs(runtime, &ws, &parsed.session_id).await?;
    let mut candidate_targets = child_tabs;
    candidate_targets.push(parsed.session_id.clone());

    if let Some(ref expected) = expected_ids {
        let actual: BTreeSet<String> = candidate_targets.iter().cloned().collect();
        if &actual != expected {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "session_delete_targets_changed",
            ));
        }
    }

    // Probe the main target's own `parentSessionId` (in case we are deleting a single tab/side chat).
    let main_doc = session_doc_id(&SessionId(parsed.session_id.clone()));
    let (main_probe, _) = super::session_delete::read_meta_selectors(
        runtime,
        &ws,
        vec![
            loro_repo_client::loro_repo_types::FlockReadSelector::Key {
                key: flock_key(&["e", &main_doc]),
            },
            loro_repo_client::loro_repo_types::FlockReadSelector::Key {
                key: flock_key(&["m", &main_doc, "parentSessionId"]),
            },
        ],
    )
    .await?;
    let slot_json = |slots: &[Vec<loro_repo_client::loro_repo_types::FlockStateEntry>],
                     idx: usize| {
        slots
            .get(idx)
            .and_then(|rows| super::session_delete::live_slot_json(rows))
    };
    let main_exists = slot_json(&main_probe, 0).and_then(|v| v.as_bool()) == Some(true);
    if !main_exists {
        return Err(PortError::new(
            PortErrorKind::NotFound,
            format!("session_not_found: {}", parsed.session_id),
        ));
    }
    let governing_parent_id = slot_json(&main_probe, 1)
        .and_then(|v| v.as_str().map(str::trim).map(ToOwned::to_owned))
        .filter(|p| !p.is_empty());

    // 2. Pre-write full check across ALL targets (chunked <= 17 targets per `FlockReadMany`):
    //    every target must pass permission and `!busy` BEFORE any write happens, so a refused or
    //    busy target among many deletes nothing.
    let mut all_records = Vec::with_capacity(candidate_targets.len());
    let mut all_parents = std::collections::HashMap::new();
    let mut main_record_for_sweep = None;
    let mut any_busy_preflight = false;
    for chunk in candidate_targets.chunks(MAX_TARGETS_PER_CONDITIONAL_COMMIT) {
        let selectors = build_chunk_selectors(chunk, governing_parent_id.as_deref());
        let (results, _) =
            super::session_delete::read_meta_selectors(runtime, &ws, selectors).await?;
        if let Some(ref pid) = governing_parent_id {
            let p_base = chunk.len().saturating_mul(TARGET_SELECTOR_STRIDE);
            let parent_live = slot_json(&results, p_base).and_then(|v| v.as_bool()) == Some(true);
            if parent_live {
                let p_user_id = slot_json(&results, p_base.saturating_add(1));
                all_parents.insert(
                    pid.clone(),
                    super::session_delete::session_record_from_slots(
                        pid.clone(),
                        p_user_id,
                        None,
                        None,
                        None,
                    ),
                );
            }
        }
        for (idx, id) in chunk.iter().enumerate() {
            let base = idx.saturating_mul(TARGET_SELECTOR_STRIDE);
            let live = slot_json(&results, base).and_then(|v| v.as_bool()) == Some(true);
            if !live {
                if id == &parsed.session_id {
                    return Err(PortError::new(
                        PortErrorKind::NotFound,
                        format!("session_not_found: {}", parsed.session_id),
                    ));
                }
                continue;
            }
            let user_id = slot_json(&results, base.saturating_add(1));
            let parent_session_id = slot_json(&results, base.saturating_add(2));
            let machine_id = slot_json(&results, base.saturating_add(3));
            let project = slot_json(&results, base.saturating_add(4));
            let status = slot_json(&results, base.saturating_add(5));
            let archived = slot_json(&results, base.saturating_add(6))
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            if !archived && is_meta_status_busy(status.as_ref()) {
                any_busy_preflight = true;
            }
            let rec = super::session_delete::session_record_from_slots(
                id.clone(),
                user_id,
                parent_session_id,
                machine_id,
                project,
            );
            if id == &parsed.session_id {
                all_parents.insert(id.clone(), rec.clone());
                main_record_for_sweep = Some(rec.clone());
            }
            all_records.push(rec);
        }
    }
    super::session_delete::check_session_delete_targets_local(
        &auth_snapshot,
        &all_records,
        &all_parents,
    )?;
    if any_busy_preflight {
        return Err(PortError::new(PortErrorKind::Conflict, "session_busy"));
    }

    // 3. Row-conditioned commit (ZERO network calls, ZERO `Prefix(["e"])` in `read_set`).
    //    For <= 17 targets this is a single atomic `FlockBatchConditional`. For > 17 targets,
    //    tabs commit in earlier chunks and the main conversation commits in the final chunk.
    let mut deleted_ids: Vec<String> = Vec::with_capacity(candidate_targets.len());
    for chunk in candidate_targets.chunks(MAX_TARGETS_PER_CONDITIONAL_COMMIT) {
        let mut chunk_committed = false;
        let chunk_parent_id = governing_parent_id.as_deref().or_else(|| {
            if chunk.iter().any(|id| id == &parsed.session_id) {
                None
            } else {
                Some(parsed.session_id.as_str())
            }
        });
        for _attempt in 0..MAX_DELETE_RETRIES {
            let selectors = build_chunk_selectors(chunk, chunk_parent_id);
            let (results, read_set) =
                super::session_delete::read_meta_selectors(runtime, &ws, selectors).await?;

            let mut parents_by_id = std::collections::HashMap::new();
            if let Some(pid) = chunk_parent_id {
                let p_base = chunk.len().saturating_mul(TARGET_SELECTOR_STRIDE);
                let parent_live =
                    slot_json(&results, p_base).and_then(|v| v.as_bool()) == Some(true);
                if parent_live {
                    let p_user_id = slot_json(&results, p_base.saturating_add(1));
                    parents_by_id.insert(
                        pid.to_owned(),
                        super::session_delete::session_record_from_slots(
                            pid.to_owned(),
                            p_user_id,
                            None,
                            None,
                            None,
                        ),
                    );
                }
            }

            let mut live_chunk_ids = Vec::with_capacity(chunk.len());
            let mut chunk_records = Vec::with_capacity(chunk.len());
            let mut any_busy = false;
            for (idx, id) in chunk.iter().enumerate() {
                let base = idx.saturating_mul(TARGET_SELECTOR_STRIDE);
                let live = slot_json(&results, base).and_then(|v| v.as_bool()) == Some(true);
                if !live {
                    if id == &parsed.session_id && deleted_ids.is_empty() {
                        return Err(PortError::new(
                            PortErrorKind::NotFound,
                            format!("session_not_found: {}", parsed.session_id),
                        ));
                    }
                    continue;
                }
                let user_id = slot_json(&results, base.saturating_add(1));
                let parent_session_id = slot_json(&results, base.saturating_add(2));
                let machine_id = slot_json(&results, base.saturating_add(3));
                let project = slot_json(&results, base.saturating_add(4));
                let status = slot_json(&results, base.saturating_add(5));
                let archived = slot_json(&results, base.saturating_add(6))
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                if !archived && is_meta_status_busy(status.as_ref()) {
                    any_busy = true;
                }
                let rec = super::session_delete::session_record_from_slots(
                    id.clone(),
                    user_id,
                    parent_session_id,
                    machine_id,
                    project,
                );
                if id == &parsed.session_id {
                    parents_by_id.insert(id.clone(), rec.clone());
                }
                live_chunk_ids.push(id.clone());
                chunk_records.push(rec);
            }

            if live_chunk_ids.is_empty() {
                chunk_committed = true;
                break;
            }

            super::session_delete::check_session_delete_targets_local(
                &auth_snapshot,
                &chunk_records,
                &parents_by_id,
            )?;
            if any_busy {
                return Err(PortError::new(PortErrorKind::Conflict, "session_busy"));
            }

            let ops: Vec<FlockOp> = live_chunk_ids
                .iter()
                .map(|id| mark_doc_deleted(session_doc_id(&SessionId(id.clone()))))
                .collect();
            let write_res = runtime
                .repo_client()
                .raw_call(
                    loro_repo_client::loro_repo_types::ClientRequest::FlockBatchConditional {
                        namespace: ws.0.clone(),
                        room: loro_repo_client::loro_repo_types::RoomKey::meta(),
                        ops: ops.clone(),
                        read_set,
                        writer: writer.clone(),
                    },
                )
                .await;

            match write_res {
                Ok(loro_repo_client::loro_repo_types::RpcResult::Ack { room_tx_id, .. }) => {
                    coord.publish_committed_meta_ops(ops, room_tx_id).await?;
                    deleted_ids.extend(live_chunk_ids);
                    chunk_committed = true;
                    break;
                }
                Ok(other) => {
                    return Err(PortError::new(
                        PortErrorKind::Internal,
                        format!("expected Ack for deleteSession, got {other:?}"),
                    ));
                }
                Err(err) if super::session_delete::is_conditional_precondition_failed(&err) => {
                    continue;
                }
                Err(err) => return Err(map_client_err(err)),
            }
        }
        if !chunk_committed {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "deleteSession conflicted after conditional retries",
            ));
        }
    }

    // 4. Post-commit sweep: if a new tab was created for `parsed.session_id` between the initial
    //    discovery scan and the commit, sweep and delete it so no child tab is silently orphaned.
    for _sweep in 0..3 {
        let late_tabs =
            super::session_delete::discover_live_child_tabs(runtime, &ws, &parsed.session_id)
                .await?;
        if late_tabs.is_empty() {
            break;
        }
        let mut sweep_parents = std::collections::HashMap::new();
        if let Some(ref main_rec) = main_record_for_sweep {
            sweep_parents.insert(parsed.session_id.clone(), main_rec.clone());
        }
        for chunk in late_tabs.chunks(MAX_TARGETS_PER_CONDITIONAL_COMMIT) {
            for _attempt in 0..MAX_DELETE_RETRIES {
                let selectors = build_chunk_selectors(chunk, None);
                let (results, read_set) =
                    super::session_delete::read_meta_selectors(runtime, &ws, selectors).await?;
                let mut live_ids = Vec::with_capacity(chunk.len());
                let mut recs = Vec::with_capacity(chunk.len());
                for (idx, id) in chunk.iter().enumerate() {
                    let base = idx.saturating_mul(TARGET_SELECTOR_STRIDE);
                    let live = slot_json(&results, base).and_then(|v| v.as_bool()) == Some(true);
                    if !live {
                        continue;
                    }
                    let user_id = slot_json(&results, base.saturating_add(1));
                    let parent_session_id = slot_json(&results, base.saturating_add(2));
                    let machine_id = slot_json(&results, base.saturating_add(3));
                    let project = slot_json(&results, base.saturating_add(4));
                    live_ids.push(id.clone());
                    recs.push(super::session_delete::session_record_from_slots(
                        id.clone(),
                        user_id,
                        parent_session_id,
                        machine_id,
                        project,
                    ));
                }
                if live_ids.is_empty() {
                    break;
                }
                super::session_delete::check_session_delete_targets_local(
                    &auth_snapshot,
                    &recs,
                    &sweep_parents,
                )?;
                let ops: Vec<FlockOp> = live_ids
                    .iter()
                    .map(|id| mark_doc_deleted(session_doc_id(&SessionId(id.clone()))))
                    .collect();
                let write_res = runtime
                    .repo_client()
                    .raw_call(
                        loro_repo_client::loro_repo_types::ClientRequest::FlockBatchConditional {
                            namespace: ws.0.clone(),
                            room: loro_repo_client::loro_repo_types::RoomKey::meta(),
                            ops: ops.clone(),
                            read_set,
                            writer: writer.clone(),
                        },
                    )
                    .await;
                match write_res {
                    Ok(loro_repo_client::loro_repo_types::RpcResult::Ack {
                        room_tx_id, ..
                    }) => {
                        coord.publish_committed_meta_ops(ops, room_tx_id).await?;
                        deleted_ids.extend(live_ids);
                        break;
                    }
                    Ok(other) => {
                        return Err(PortError::new(
                            PortErrorKind::Internal,
                            format!("expected Ack for deleteSession sweep, got {other:?}"),
                        ));
                    }
                    Err(err) if super::session_delete::is_conditional_precondition_failed(&err) => {
                        continue;
                    }
                    Err(err) => return Err(map_client_err(err)),
                }
            }
        }
    }

    let target_ids = deleted_ids;

    encode_result(
        "deleteSession",
        DeleteSessionResult {
            session_ids: target_ids,
        },
    )
}

fn is_meta_status_busy(status: Option<&Value>) -> bool {
    let status_type = status
        .and_then(|v| v.as_str().or_else(|| v.get("type").and_then(Value::as_str)))
        .unwrap_or("idle");
    !matches!(status_type, "idle" | "pending" | "completed" | "error")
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
    let Some(ref ws_for_gate) = effective_workspace else {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "invalid_params: workspaceId is required",
        ));
    };
    pregate_workspace_write(runtime, ws_for_gate).await?;
    let (_ws, _ns, coord) = resolve_s1_ctx(runtime, effective_workspace).await?;
    let doc_id = session_doc_id(&SessionId(parsed.session_id.clone()));
    let now_ms = runtime.clock().now_epoch_ms().as_u64();

    coord
        .mutate_meta_cas("markSessionRead", |meta_rows| {
            if !session_present(meta_rows, &doc_id) {
                return Err(PortError::new(
                    PortErrorKind::NotFound,
                    format!("session_not_found: {}", parsed.session_id),
                ));
            }
            let fields = doc_fields_from_meta(meta_rows, &doc_id);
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
            Ok((ops, ()))
        })
        .await?;

    Ok(json!({}))
}

pub(super) async fn handle_mark_session_unread(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let parsed: MarkSessionUnreadParams = decode_params("markSessionUnread", params)?;
    validate_non_empty_session_id(&parsed.session_id)?;
    let Some(ref ws_for_gate) = effective_workspace else {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "invalid_params: workspaceId is required",
        ));
    };
    pregate_workspace_write(runtime, ws_for_gate).await?;
    let (_ws, _ns, coord) = resolve_s1_ctx(runtime, effective_workspace).await?;
    let doc_id = session_doc_id(&SessionId(parsed.session_id.clone()));

    coord
        .mutate_meta_cas("markSessionUnread", |meta_rows| {
            if !session_present(meta_rows, &doc_id) {
                return Err(PortError::new(
                    PortErrorKind::NotFound,
                    format!("session_not_found: {}", parsed.session_id),
                ));
            }
            let fields = doc_fields_from_meta(meta_rows, &doc_id);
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
            Ok((ops, ()))
        })
        .await?;

    Ok(json!({}))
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
            if matches!(
                action,
                LocalProjectsParams::CreateDirectory { .. } | LocalProjectsParams::Add { .. }
            ) {
                let Some(ref ws_for_gate) = effective_workspace else {
                    return Err(PortError::new(
                        PortErrorKind::InvalidInput,
                        "invalid_params: workspaceId is required",
                    ));
                };
                pregate_workspace_write(runtime, ws_for_gate).await?;
            }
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
                        crate::util::json_set(&mut req, "absolutePath", json!(path))?;
                    }
                    if let Some(cursor) = cursor {
                        crate::util::json_set(&mut req, "cursor", json!(cursor))?;
                    }
                    (machine_id, "directory", req)
                }
                LocalProjectsParams::CreateDirectory {
                    machine_id,
                    path,
                    name,
                    ..
                } => (
                    machine_id,
                    "directoryCreated",
                    json!({"type":"local-project/create-directory","workspaceId":ws.0,"parentPath":path,"name":name}),
                ),
                LocalProjectsParams::Add {
                    machine_id, path, ..
                } => (
                    machine_id,
                    "project",
                    json!({"type":"local-project/add","rootPath":path,"workspace":ws.0}),
                ),
                LocalProjectsParams::Cancel { .. } | LocalProjectsParams::Machines { .. } => {
                    lody_telemetry::tracing::error!(
                        "unexpected local-project action after dispatch"
                    );
                    return Err(PortError::new(
                        PortErrorKind::Internal,
                        "unexpected_local_project_action",
                    ));
                }
            };
            crate::util::json_set(&mut request, "machineId", json!(mid))?;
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
                    json!({"outcome":outcome,"project":{"id":json_get(&result, "localProjectId"),"name":json_get(&result, "name"),"kind":"local","machineId":mid,"rootPath":json_get(&result, "rootPath")}}),
                );
            }
            crate::util::json_set(&mut result, "outcome", json!(outcome))?;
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

    let action = params.get("action").and_then(Value::as_str);
    if !matches!(action, None | Some("list" | "reviewRead")) {
        let Some(ref ws_for_gate) = effective_workspace else {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "invalid_params: workspaceId is required",
            ));
        };
        pregate_workspace_write(runtime, ws_for_gate).await?;
    }

    let (ws, _ns, coord) = resolve_s1_ctx(runtime, effective_workspace).await?;
    let snap = coord.ensure_snapshot(!runtime.read_only_offline()).await?;
    if action.is_some_and(|a| a != "list") {
        let result =
            agent_providers_change(runtime, &ws, &coord, &snap, user_id.as_deref(), &params)
                .await?;
        return encode_result("agentProviders", result);
    }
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
    if matches!(action.as_str(), "save" | "delete") {
        let Some(ref ws_for_gate) = effective_workspace else {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "invalid_params: workspaceId is required",
            ));
        };
        pregate_workspace_write(runtime, ws_for_gate).await?;
    }
    let user_id = match params
        .get("userId")
        .and_then(Value::as_str)
        .map(ToOwned::to_owned)
    {
        Some(id) => id,
        None => runtime.resolved_user_id().await.unwrap_or_default(),
    };
    let (ws, ns, coord) = resolve_s1_ctx(runtime, effective_workspace).await?;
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
    require_writable(runtime, &ws)?;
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
            && role_targets_signature(json_get(&current_json, "targets"))
                == role_targets_signature(json_get(base, "targets"));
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
                json_get(t, "machineId"),
                json_get(t, "agentConfigId"),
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
    let fields = json_get(params, "fields");
    let name = fields
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let description = fields.get("description").and_then(Value::as_str);
    let prompt_prefix = fields.get("promptPrefix").and_then(Value::as_str);
    let visibility = fields
        .get("visibility")
        .and_then(Value::as_str)
        .unwrap_or_default();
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
            .filter_map(|t| Some((t.get("machineId").and_then(Value::as_str)?.to_string(), t)))
            .collect();
        let multi = inputs.len() > 1;
        let mut seen = BTreeSet::new();
        let mut own_slugs = BTreeSet::from([slug.clone()]);
        let mut built = Vec::new();
        for input in inputs {
            let (Some(machine_id), Some(agent_config_id)) = (
                json_get(input, "machineId")
                    .as_str()
                    .filter(|s| is_role_identifier(s)),
                json_get(input, "agentConfigId")
                    .as_str()
                    .filter(|s| is_role_identifier(s)),
            ) else {
                return Err(role_error("role_invalid"));
            };
            if !seen.insert(machine_id) {
                return Err(role_error("role_invalid"));
            }
            let prior = existing.get(machine_id);
            let binding_changed = prior.is_none_or(|p| {
                p.get("agentConfigId").and_then(Value::as_str) != Some(agent_config_id)
            });
            if binding_changed
                && !before
                    .agents
                    .iter()
                    .any(|a| a.machine_id == machine_id && a.id == agent_config_id)
            {
                return Err(role_error("role_target_unavailable"));
            }
            let mut run_config = public_role_run_config(input.get("runConfig"));
            if let Some(memory) = prior.and_then(|p| json_get(p, "runConfig").get("memory")) {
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
                && let Some(alias) = json_get(input, "alias")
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
    if json_get(raw, "v") == 2 {
        return raw
            .get("targets")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
    }
    let mut out = vec![raw.clone()];
    out.extend(
        json_get(raw, "additionalTargets")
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
    let (ws, ns, coord) = resolve_s1_ctx(runtime, effective_workspace).await?;
    let ws_sync =
        super::collab::sync_workspace_flock_rows(runtime, &ws, &ns, &coord, false).await?;
    let result = build_mcp_catalog(&ws_sync.rows, ws_sync.synced);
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
    let action = params
        .get("action")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let machine_id = json_get(&params, "machineId")
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| PortError::new(PortErrorKind::InvalidInput, "invalid_params: machineId"))?
        .to_string();
    let config_id = json_get(&params, "id")
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let Some(ref ws_for_gate) = effective_workspace else {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "invalid_params: workspaceId is required",
        ));
    };
    pregate_workspace_write(runtime, ws_for_gate).await?;
    let (ws, _ns, _coord) = resolve_s1_ctx(runtime, effective_workspace).await?;
    let config = match config_id {
        Some(id) => super::read_machine_rows(runtime, &ws, &machine_id)
            .await
            .and_then(|rows| {
                rows.into_iter().find_map(|r| {
                    matches!(r.key.as_slice(), [k0, k1] if k0.as_str() == Some("agentConfig") && k1.as_str() == Some(id))
                    .then_some(r.value)
                    .flatten()
                })
            })
            .ok_or_else(|| PortError::new(PortErrorKind::NotFound, "provider_not_found"))?,
        None => json!({ "cliType": json_get(&params, "cliType"), "agentType": json_get(&params, "agentType") }),
    };
    let agent_type = config
        .get("agentType")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let (method, rpc_params) = match action.as_str() {
        "binary-status" | "binary-install" => {
            if !matches!(
                config.get("cliType").and_then(Value::as_str),
                Some("builtin" | "registry")
            ) || agent_type.is_empty()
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
            value.get("configId").and_then(Value::as_str) == config_id
        } else {
            value.get("agentType").and_then(Value::as_str) == Some(agent_type.as_str())
        };
        if value.get("type").and_then(Value::as_str) != Some(&format!("{method}_response"))
            || value.get("machineId").and_then(Value::as_str) != Some(machine_id.as_str())
            || !bound
        {
            return Err(PortError::new(
                PortErrorKind::Internal,
                "provider_response_mismatch",
            ));
        }
    }
    let success = json_get(&value, "success") == true;
    let mut result = json!({ "action": action, "success": success });
    if !success {
        crate::util::json_set(&mut result, "errorCode", json!("provider_operation_failed"))?;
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
            let status = value
                .get("status")
                .and_then(Value::as_str)
                .filter(|s| STATUSES.contains(s));
            let status = status.ok_or_else(|| {
                PortError::new(PortErrorKind::Internal, "provider_response_mismatch")
            })?;
            crate::util::json_set(&mut result, "status", json!(status))?;
        }
        "binary-install" if success => {
            crate::util::json_set(&mut result, "status", json!("installed"))?;
        }
        "pi-extension-scan" => {
            let extensions: Vec<Value> = value
                .get("discovery")
                .and_then(|v| v.get("extensions"))
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter(|e| {
                    e.get("path")
                        .and_then(Value::as_str)
                        .is_some_and(|p| !p.is_empty())
                })
                .map(|e| {
                    json!({
                        "path": json_get(e, "path"),
                        "name": e.get("name").and_then(Value::as_str).unwrap_or_default(),
                        "source": e.get("source").and_then(Value::as_str).unwrap_or_default(),
                    })
                })
                .collect();
            crate::util::json_set(&mut result, "extensions", Value::Array(extensions))?;
        }
        _ => {}
    }
    for name in ["version", "current", "required"] {
        if let Some(v) = value.get(name).and_then(Value::as_str)
            && let Some(obj) = result.as_object_mut()
        {
            obj.insert(name.to_owned(), json!(v));
        }
    }
    Ok(result)
}

// ---------------------------------------------------------------------------
// Agent changes through the machine (`runtime/provider-machine-change.ts`,
// `runtime/provider-detail.ts`, `runtime/provider-rpc.ts`).
// ---------------------------------------------------------------------------

const BUILTIN_AGENT_TYPES: [&str; 10] = [
    "deepseek", "sorbet", "claude", "codex", "kimi", "grok", "devin", "pi", "bub", "dimcode",
];
const PROVIDER_OVERRIDE_KEYS: [&str; 7] = [
    "codexPath",
    "claudeCodeExecutable",
    "kimiPath",
    "grokPath",
    "devinPath",
    "piPath",
    "piExtensions",
];
const PROVIDER_ENDPOINT_KEYS: [&str; 3] =
    ["ANTHROPIC_BASE_URL", "DEEPSEEK_BASE_URL", "OPENAI_BASE_URL"];
const MAX_PROVIDER_AUTH_FLOWS: usize = 32;

fn provider_error(code: &str) -> PortError {
    let kind = match code {
        "provider_conflict" | "provider_auth_running" | "provider_auth_busy" => {
            PortErrorKind::Conflict
        }
        "provider_not_found" | "provider_auth_not_found" => PortErrorKind::NotFound,
        "setting_read_only" | "provider_auth_scope_mismatch" => PortErrorKind::Forbidden,
        "machine_unavailable" | "provider_refresh_unknown" | "machine_outdated" => {
            PortErrorKind::Unavailable
        }
        "provider_setup_unsupported"
        | "provider_auth_unsupported"
        | "provider_auth_method_unsupported"
        | "provider_auth_key_missing"
        | "provider_not_supported" => PortErrorKind::CapabilityUnavailable,
        _ => PortErrorKind::InvalidInput,
    };
    PortError::new(kind, code)
}

fn text_of(value: &Value) -> &str {
    value.as_str().unwrap_or_default()
}

pub(super) fn is_uuid(id: &str) -> bool {
    let bytes = id.as_bytes();
    bytes.len() == 36
        && bytes.iter().enumerate().all(|(i, b)| match i {
            8 | 13 | 18 | 23 => *b == b'-',
            14 => (b'1'..=b'8').contains(b),
            19 => matches!(b.to_ascii_lowercase(), b'8' | b'9' | b'a' | b'b'),
            _ => b.is_ascii_hexdigit(),
        })
}

/// The selected machine as the Agent list shows it.
struct ProviderMachine {
    item: lody_mobile_projection::ProviderMachineItem,
}

fn protocol_number(protocol: &Value, key: &str) -> f64 {
    protocol[key].as_f64().unwrap_or(0.0)
}

fn provider_machine(
    listed: &lody_mobile_projection::AgentProvidersResult,
    machine_id: &str,
) -> PortResult<ProviderMachine> {
    let item = listed
        .machines
        .iter()
        .find(|m| m.id == machine_id)
        .cloned()
        .ok_or_else(|| provider_error("machine_unavailable"))?;
    Ok(ProviderMachine { item })
}

/// One sealed `machine/agent-config` exchange; answers the machine's `ok` outcome.
async fn agent_config_call(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    machine_id: &str,
    operation: &str,
    mut payload: Value,
) -> PortResult<Value> {
    crate::util::json_set(&mut payload, "machineId", json!(machine_id))?;
    crate::util::json_set(&mut payload, "operation", json!(operation))?;
    crate::util::json_set(&mut payload, "isOwner", json!(true))?;
    let reply = runtime
        .e2ee_engine()
        .agent_config_rpc_typed(ws, machine_id, operation, payload)
        .await
        .map_err(|_| provider_error("machine_unavailable"))?;
    if json_get(&reply, "blocked") == true {
        return Err(provider_error(
            if json_get(&reply, "agentBlock") == "outdated" {
                "machine_outdated"
            } else {
                "setting_read_only"
            },
        ));
    }
    let outcome = reply.get("outcome").cloned().unwrap_or(Value::Null);
    if json_get(&outcome, "ok") == true {
        return Ok(outcome);
    }
    Err(provider_error(
        match outcome.get("code").and_then(Value::as_str) {
            Some("conflict") => "provider_conflict",
            Some("not-found") => "provider_not_found",
            Some("invalid") => "invalid_provider",
            _ => "machine_unavailable",
        },
    ))
}

async fn agent_config_view(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    machine_id: &str,
    id: &str,
) -> PortResult<Value> {
    let listed = agent_config_call(runtime, ws, machine_id, "list", json!({})).await?;
    json_get(&listed, "configs")
        .as_array()
        .into_iter()
        .flatten()
        .find(|c| json_get(c, "id") == id)
        .cloned()
        .ok_or_else(|| provider_error("provider_conflict"))
}

/// `sameProvider` in `provider-machine-change.ts`: the user's edit started from `base`.
fn same_machine_provider(view: &Value, base: &Value) -> PortResult<()> {
    let launch = json_get(view, "customAcp");
    let base_command = text_of(json_get(base, "command"));
    let args = launch.get("args").cloned().unwrap_or_else(|| json!([]));
    let same = json_get(view, "id") == json_get(base, "id")
        && json_get(view, "machineId") == json_get(base, "machineId")
        && text_of(json_get(view, "name")) == text_of(json_get(base, "name"))
        && text_of(json_get(view, "prompt")) == text_of(json_get(base, "prompt"))
        && json_get(view, "cliType") == json_get(base, "cliType")
        && json_get(view, "agentType") == json_get(base, "agentType")
        && (base_command.is_empty()
            || (text_of(json_get(launch, "command")) == base_command
                && &args == json_get(base, "args")));
    if same {
        Ok(())
    } else {
        Err(provider_error("provider_conflict"))
    }
}

/// `sameProvider` in `provider-settings.ts`: a refresh acts on the displayed row.
fn same_displayed_provider(
    current: Option<&lody_mobile_projection::ProviderItem>,
    base: &Value,
) -> PortResult<()> {
    let Some(current) = current else {
        return Err(provider_error("provider_conflict"));
    };
    let shown = serde_json::to_value(current)
        .map_err(|e| PortError::new(PortErrorKind::Internal, format!("encode provider: {e}")))?;
    let same = [
        "id",
        "machineId",
        "name",
        "prompt",
        "cliType",
        "agentType",
        "command",
        "args",
    ]
    .iter()
    .all(|k| shown.get(k) == base.get(k));
    if same {
        Ok(())
    } else {
        Err(provider_error("provider_conflict"))
    }
}

fn provider_review(view: &Value) -> Value {
    let launch = json_get(view, "customAcp");
    let mut review = json!({
        "id": json_get(view, "id"), "name": text_of(json_get(view, "name")), "revision": json_get(view, "revision"),
        "cliType": text_of(json_get(view, "cliType")), "agentType": text_of(json_get(view, "agentType")),
        "runtime": view.get("runtimeOverrides").and_then(Value::as_object).into_iter().flatten().map(|(k, v)| {
            v.as_str().map_or_else(|| format!("{k}: {v}"), |s| format!("{k}: {s}"))
        }).collect::<Vec<_>>(),
        "env": view.get("env").and_then(Value::as_object).into_iter().flatten().map(|(name, entry)| {
            entry.get("value").and_then(Value::as_str).map_or_else(|| json!({ "name": name }),
                |v| json!({ "name": name, "value": v }))
        }).collect::<Vec<_>>(),
    });
    let command = text_of(json_get(launch, "command"));
    if !command.is_empty() {
        let mut parts = vec![command.to_string()];
        parts.extend(
            json_get(launch, "args")
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .map(ToOwned::to_owned),
        );
        if let Some(obj) = review.as_object_mut() {
            obj.insert("command".to_owned(), json!(parts.join(" ")));
        }
    }
    if view
        .get("codexAuth")
        .and_then(|v| v.get("mode"))
        .unwrap_or(&Value::Null)
        == "api-key"
        && !text_of(
            view.get("codexAuth")
                .and_then(|v| v.get("baseUrl"))
                .unwrap_or(&Value::Null),
        )
        .is_empty()
    {
        if let Some(obj) = review.as_object_mut() {
            obj.insert(
                "endpoint".to_owned(),
                view.get("codexAuth")
                    .and_then(|v| v.get("baseUrl"))
                    .cloned()
                    .unwrap_or(Value::Null),
            );
        }
    }
    if !text_of(json_get(view, "magpieGatewayUrl")).is_empty() {
        if let Some(obj) = review.as_object_mut() {
            obj.insert(
                "gateway".to_owned(),
                view.get("magpieGatewayUrl").cloned().unwrap_or(Value::Null),
            );
        }
    }
    if !text_of(json_get(view, "prompt")).is_empty() {
        if let Some(obj) = review.as_object_mut() {
            obj.insert(
                "prompt".to_owned(),
                view.get("prompt").cloned().unwrap_or(Value::Null),
            );
        }
    }
    review
}

/// What the shared document shows once the machine republishes; applied to the reply now.
#[derive(Default)]
struct AgentChange {
    provider: Option<lody_mobile_projection::ProviderItem>,
    setup: Option<lody_mobile_projection::ProviderSetup>,
    remove_provider: Option<String>,
    remove_setup: Option<String>,
    kept: Option<String>,
    review: Option<Value>,
}

/// `changeThroughMachine`: add, edit and remove Agents through `machine/agent-config`.
/// Launch fields live only on the machine; nothing here writes the workspace document.
async fn change_through_machine(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    machine: &ProviderMachine,
    listed: &lody_mobile_projection::AgentProvidersResult,
    params: &Value,
) -> PortResult<AgentChange> {
    if !machine.item.online {
        return Err(provider_error("machine_unavailable"));
    }
    let mid = machine.item.id.as_str();
    let call = |op: &'static str, payload: Value| agent_config_call(runtime, ws, mid, op, payload);
    let action = text_of(json_get(params, "action"));
    match action {
        "reviewRead" => {
            let id = text_of(json_get(params, "id"));
            let listed = call("list", json!({})).await?;
            let view = json_get(&listed, "pendingReview")
                .as_array()
                .into_iter()
                .flatten()
                .find(|v| json_get(v, "id") == id)
                .ok_or_else(|| provider_error("provider_conflict"))?;
            return Ok(AgentChange {
                review: Some(provider_review(view)),
                ..AgentChange::default()
            });
        }
        "review" => {
            let id = text_of(json_get(params, "id")).to_string();
            let decision = text_of(json_get(params, "decision"));
            call(
                "review",
                json!({ "id": id, "expectedRevision": json_get(params, "revision"), "decision": decision }),
            )
            .await?;
            return Ok(if decision == "keep" {
                AgentChange {
                    kept: Some(id),
                    ..AgentChange::default()
                }
            } else {
                AgentChange {
                    remove_provider: Some(id),
                    ..AgentChange::default()
                }
            });
        }
        "retrySetup" | "deleteSetup" => {
            if !machine.item.supports_setup {
                return Err(provider_error("provider_setup_unsupported"));
            }
            let setup = json_get(params, "setup");
            let id = text_of(json_get(setup, "id")).to_string();
            let retry = action == "retrySetup";
            let mut change = AgentChange {
                remove_setup: Some(id.clone()),
                remove_provider: Some(id.clone()),
                ..AgentChange::default()
            };
            if retry {
                let current = listed
                    .setups
                    .iter()
                    .find(|s| s.id == id)
                    .filter(|s| {
                        s.can_retry
                            && Some(s.attempt) == setup.get("attempt").and_then(Value::as_u64)
                            && s.status == text_of(json_get(setup, "status"))
                    })
                    .ok_or_else(|| provider_error("provider_conflict"))?;
                let mut next = current.clone();
                next.failure_code = None;
                next.status = "queued".to_string();
                next.attempt += 1;
                next.can_retry = false;
                change = AgentChange {
                    setup: Some(next),
                    ..AgentChange::default()
                };
            }
            call(
                if retry { "setup_retry" } else { "setup_cancel" },
                json!({ "id": id }),
            )
            .await?;
            return Ok(change);
        }
        "delete" => {
            let base = json_get(params, "base");
            let view = agent_config_view(runtime, ws, mid, text_of(json_get(base, "id"))).await?;
            same_machine_provider(&view, base)?;
            call(
                "delete",
                json!({ "id": json_get(&view, "id"), "expectedRevision": json_get(&view, "revision") }),
            )
            .await?;
            return Ok(AgentChange {
                remove_provider: Some(text_of(json_get(&view, "id")).to_string()),
                ..AgentChange::default()
            });
        }
        "save" => {}
        other => {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!("invalid_params: agentProviders.{other}"),
            ));
        }
    }

    let fields = json_get(params, "fields");
    let id = text_of(json_get(params, "id")).to_string();
    let base = params.get("base").filter(|b| !b.is_null());
    let name = text_of(json_get(fields, "name")).trim().to_string();
    let field_args: Vec<String> = json_get(fields, "args")
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(ToOwned::to_owned)
        .collect();
    let has_nul = fields
        .as_object()
        .into_iter()
        .flatten()
        .any(|(_, v)| v.as_str().is_some_and(|s| s.contains('\0')))
        || field_args.iter().any(|a| a.contains('\0'));
    if has_nul || name.is_empty() {
        return Err(provider_error("invalid_provider"));
    }
    let cli_type = text_of(json_get(fields, "cliType")).to_string();
    let agent_type = text_of(json_get(fields, "agentType")).to_string();
    let mut hidden = BTreeSet::new();
    let mut view_revision = None;
    let mut config = if let Some(base) = base {
        if json_get(base, "machineId") != mid || json_get(base, "id") != id.as_str() {
            return Err(provider_error("provider_conflict"));
        }
        let view = agent_config_view(runtime, ws, mid, &id).await?;
        same_machine_provider(&view, base)?;
        if cli_type != text_of(json_get(base, "cliType"))
            || agent_type != text_of(json_get(base, "agentType"))
        {
            return Err(provider_error("provider_identity_immutable"));
        }
        view_revision = view.get("revision").and_then(Value::as_u64);
        let mut config = view.clone();
        let mut readable = serde_json::Map::new();
        for (key, entry) in view
            .get("env")
            .and_then(Value::as_object)
            .into_iter()
            .flatten()
        {
            match entry.get("value").and_then(Value::as_str) {
                Some(v) => {
                    readable.insert(key.clone(), json!(v));
                }
                None => {
                    hidden.insert(key.clone());
                }
            }
        }
        if let Some(obj) = config.as_object_mut() {
            obj.remove("revision");
        }
        crate::util::json_set(&mut config, "env", Value::Object(readable))?;
        config
    } else {
        if !is_uuid(&id) {
            return Err(provider_error("invalid_provider"));
        }
        let supported = match cli_type.as_str() {
            "custom" => true,
            "registry" => listed
                .catalog
                .iter()
                .any(|c| c.cli_type == "registry" && c.agent_type == agent_type),
            _ => false,
        };
        if cli_type == "builtin" {
            if !BUILTIN_AGENT_TYPES.contains(&agent_type.as_str()) {
                return Err(provider_error("provider_setup_unsupported"));
            }
        } else if !supported {
            return Err(provider_error("provider_not_supported"));
        }
        json!({
            "id": id, "machineId": mid, "cliType": cli_type,
            "agentType": if cli_type == "custom" { format!("custom-{id}") } else { agent_type.clone() },
            "env": {},
        })
    };
    let advanced = ["description", "envPatch", "runtimeOverrides"];
    if base.is_some()
        && advanced.iter().any(|k| !fields[*k].is_null())
        && fields.get("detailRevision").and_then(Value::as_str)
            != view_revision.map(|r| r.to_string()).as_deref()
    {
        return Err(provider_error("provider_conflict"));
    }
    if let Some(description) = fields.get("description").and_then(Value::as_str) {
        crate::util::json_set(&mut config, "description", json!(description))?;
    }
    let patch = fields
        .get("envPatch")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    for (key, value) in &patch {
        match value {
            Value::Null => {
                if let Some(env) = config.get_mut("env").and_then(Value::as_object_mut) {
                    env.remove(key);
                }
            }
            Value::String(s) if !s.contains('\0') => {
                let Some(env) = config.get_mut("env").and_then(Value::as_object_mut) else {
                    return Err(provider_error("invalid_provider_env"));
                };
                env.insert(key.clone(), json!(s));
            }
            _ => return Err(provider_error("invalid_provider_env")),
        }
    }
    if let Some(overrides) = fields.get("runtimeOverrides").and_then(Value::as_object) {
        let kept: serde_json::Map<String, Value> = overrides
            .iter()
            .filter(|(k, v)| PROVIDER_OVERRIDE_KEYS.contains(&k.as_str()) && !v.is_null())
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();
        crate::util::json_set(&mut config, "runtimeOverrides", Value::Object(kept))?;
    }
    crate::util::json_set(&mut config, "name", json!(name))?;
    crate::util::json_set(
        &mut config,
        "prompt",
        json!(text_of(json_get(fields, "prompt"))),
    )?;
    let command = text_of(json_get(fields, "command")).trim().to_string();
    if cli_type == "custom" {
        if !command.is_empty() {
            let mut launch = config
                .get("customAcp")
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default();
            launch.insert("command".to_string(), json!(command));
            launch.insert("args".to_string(), json!(field_args));
            crate::util::json_set(&mut config, "customAcp", Value::Object(launch))?;
        } else if base.is_none()
            || text_of(
                config
                    .get("customAcp")
                    .and_then(|v| v.get("command"))
                    .unwrap_or(&Value::Null),
            )
            .is_empty()
        {
            return Err(provider_error("invalid_provider_command"));
        }
    } else if !command.is_empty() || !field_args.is_empty() {
        return Err(provider_error("invalid_provider_command"));
    }
    let mut env = serde_json::Map::new();
    for (key, value) in config
        .get("env")
        .and_then(Value::as_object)
        .into_iter()
        .flatten()
    {
        env.insert(key.clone(), json!(text_of(value)));
    }
    for key in &hidden {
        if !env.contains_key(key) && patch.get(key).is_none_or(|v| !v.is_null()) {
            env.insert(key.clone(), Value::Null);
        }
    }
    crate::util::json_set(&mut config, "env", Value::Object(env))?;
    let has_override = json_get(&config, "runtimeOverrides")
        .as_object()
        .into_iter()
        .flatten()
        .any(|(_, v)| {
            v.as_array().map_or(
                v.as_str().is_some_and(|s| !s.is_empty()) || v.as_bool() == Some(true),
                |a| !a.is_empty(),
            )
        });
    let setup = base.is_none()
        && cli_type == "builtin"
        && machine.item.supports_setup
        && agent_type != "deepseek"
        && (!has_override || !config.get("codexAuth").is_none_or(Value::is_null));
    let expected_revision = match base {
        Some(_) => json_get(fields, "detailRevision")
            .as_str()
            .and_then(|r| r.parse::<u64>().ok())
            .filter(|r| *r > 0)
            .or(view_revision)
            .map_or(Value::Null, |r| json!(r)),
        None => Value::Null,
    };
    let mut payload = json!({ "expectedRevision": expected_revision, "config": config });
    if setup {
        crate::util::json_set(&mut payload, "setup", json!(true))?;
    }
    call("save", payload).await?;
    let launch = json_get(&config, "customAcp");
    let provider = lody_mobile_projection::ProviderItem {
        id: id.clone(),
        machine_id: mid.to_string(),
        name: name.clone(),
        prompt: text_of(json_get(&config, "prompt")).to_string(),
        cli_type,
        agent_type: text_of(json_get(&config, "agentType")).to_string(),
        command: text_of(json_get(launch, "command")).to_string(),
        args: json_get(launch, "args")
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .map(ToOwned::to_owned)
            .collect(),
        read_only: false,
        needs_review: None,
    };
    Ok(if setup {
        AgentChange {
            setup: Some(lody_mobile_projection::ProviderSetup {
                id,
                machine_id: mid.to_string(),
                name,
                agent_type: provider.agent_type,
                status: "queued".to_string(),
                attempt: 1,
                can_retry: false,
                can_delete: true,
                failure_code: None,
            }),
            ..AgentChange::default()
        }
    } else {
        AgentChange {
            provider: Some(provider),
            ..AgentChange::default()
        }
    })
}

fn apply_agent_change(
    result: &mut lody_mobile_projection::AgentProvidersResult,
    change: AgentChange,
) {
    let removed: BTreeSet<String> = change
        .remove_provider
        .iter()
        .chain(change.provider.as_ref().map(|p| &p.id))
        .cloned()
        .collect();
    result.providers.retain(|p| !removed.contains(&p.id));
    if let Some(kept) = &change.kept {
        for p in &mut result.providers {
            if &p.id == kept {
                p.needs_review = None;
            }
        }
    }
    result.providers.extend(change.provider);
    result.setups.retain(|s| {
        Some(&s.id) != change.remove_setup.as_ref()
            && Some(&s.id) != change.setup.as_ref().map(|n| &n.id)
    });
    result.setups.extend(change.setup);
    result.review = change.review;
}

/// `agentProviders` actions other than `list`.
async fn agent_providers_change(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    coord: &WorkspaceCatalogCoordinator,
    snap: &crate::catalog_sync::CatalogSyncSnapshot,
    user_id: Option<&str>,
    params: &Value,
) -> PortResult<lody_mobile_projection::AgentProvidersResult> {
    let action = text_of(json_get(params, "action"));
    if action != "reviewRead" {
        require_writable(runtime, ws)?;
    }
    let selected = match action {
        "delete" | "refresh" => text_of(
            params
                .get("base")
                .and_then(|v| v.get("machineId"))
                .unwrap_or(&Value::Null),
        ),
        "retrySetup" | "deleteSetup" => text_of(
            params
                .get("setup")
                .and_then(|v| v.get("machineId"))
                .unwrap_or(&Value::Null),
        ),
        _ => text_of(json_get(params, "machineId")),
    }
    .to_string();
    let mut rows = snap.machine_rows.clone();
    if let Some(fresh) = super::read_machine_rows(runtime, ws, &selected).await {
        rows.insert(selected.clone(), fresh);
    }
    let mut result = build_agent_providers_list(
        &snap.meta_rows,
        &rows,
        user_id,
        &snap.presence,
        Some(&selected),
    )
    .map_err(provider_error)?;
    let machine = provider_machine(&result, &selected)?;
    if machine.item.read_only {
        return Err(provider_error("setting_read_only"));
    }
    if action == "refresh" {
        if !machine.item.online {
            return Err(provider_error("machine_unavailable"));
        }
        let base = json_get(params, "base");
        same_displayed_provider(
            result
                .providers
                .iter()
                .find(|p| p.id == text_of(json_get(base, "id"))),
            base,
        )?;
        let value = best_effort_feature_rpc(
            runtime,
            ws,
            &selected,
            "machine/acp-capabilities-refresh",
            json!({ "configId": json_get(base, "id"), "force": true }),
        )
        .await
        .map_err(|_| provider_error("provider_refresh_unknown"))?;
        if json_get(&value, "machineId") != selected.as_str()
            || json_get(&value, "configId") != json_get(base, "id")
            || json_get(&value, "cliType") != json_get(base, "cliType")
            || json_get(&value, "agentType") != json_get(base, "agentType")
        {
            return Err(provider_error("provider_refresh_failed"));
        }
        let auth_required = json_get(&value, "authRequired") == true;
        if json_get(&value, "success") != true && !auth_required {
            return Err(provider_error("provider_refresh_failed"));
        }
        result.auth_required = Some(auth_required);
        return Ok(result);
    }
    if machine.item.agent_block.as_deref() == Some("outdated") {
        return Err(provider_error("machine_outdated"));
    }
    let change = change_through_machine(runtime, ws, &machine, &result, params).await?;
    apply_agent_change(&mut result, change);
    coord.emit_workspace_event("agentProvidersChanged", json!({ "machineId": selected }));
    Ok(result)
}

/// The Agent a detail, probe or sign-in names: its machine fields and stored settings.
struct ProviderTarget {
    ws: WorkspaceId,
    coord: Arc<WorkspaceCatalogCoordinator>,
    machine_id: String,
    id: String,
    online: bool,
    protocol: Value,
    config: Value,
    pending: bool,
    capability: Value,
    rate_limits_query: bool,
}

async fn read_provider_target(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: &Value,
) -> PortResult<ProviderTarget> {
    let machine_id = super::trimmed_str(params.get("machineId"))
        .ok_or_else(|| PortError::new(PortErrorKind::InvalidInput, "invalid_params: machineId"))?;
    let id = super::trimmed_str(params.get("id"))
        .ok_or_else(|| PortError::new(PortErrorKind::InvalidInput, "invalid_params: id"))?;
    let user_id = match super::trimmed_str(params.get("userId")) {
        Some(id) => Some(id),
        None => runtime.resolved_user_id().await,
    };
    let (ws, _ns, coord) = resolve_s1_ctx(runtime, effective_workspace).await?;
    let snap = coord.ensure_snapshot(!runtime.read_only_offline()).await?;
    let machine_doc_id = format!("machine-{machine_id}");
    if is_doc_soft_deleted(&snap.meta_rows, &machine_doc_id) {
        return Err(provider_error("machine_unavailable"));
    }
    let fields = doc_fields_from_meta(&snap.meta_rows, &machine_doc_id);
    if fields.is_empty() {
        return Err(provider_error("machine_unavailable"));
    }
    if user_id.is_none() || fields.get("ownerUserId").and_then(Value::as_str) != user_id.as_deref()
    {
        return Err(provider_error("setting_read_only"));
    }
    let rows = match super::read_machine_rows(runtime, &ws, &machine_id).await {
        Some(rows) => rows,
        None => snap
            .machine_rows
            .get(&machine_id)
            .cloned()
            .unwrap_or_default(),
    };
    let row = |kind: &str| {
        rows.iter()
            .find(|r| matches!(r.key.as_slice(), [k0, k1] if k0 == kind && k1 == id.as_str()))
            .and_then(|r| r.value.clone())
            .unwrap_or(Value::Null)
    };
    let direct = row("agentConfig");
    let pending = json_get(&direct, "id") != id.as_str();
    let config = if pending {
        row("providerSetup")
            .get("config")
            .cloned()
            .unwrap_or(Value::Null)
    } else {
        direct
    };
    if json_get(&config, "id") != id.as_str()
        || json_get(&config, "machineId") != machine_id.as_str()
        || !row("providerSetupCancellation").is_null()
    {
        return Err(provider_error("provider_not_found"));
    }
    let capability = row("acpCapability");
    let online = snap.presence.state == lody_mobile_projection::MachinePresenceState::Live
        && snap.presence.online_machine_ids.contains(&machine_id);
    Ok(ProviderTarget {
        ws,
        coord,
        rate_limits_query: capability
            .get("rateLimits")
            .and_then(|v| v.get("query"))
            .unwrap_or(&Value::Null)
            == true,
        capability,
        machine_id,
        id,
        online,
        protocol: fields
            .get("protocolCapabilities")
            .cloned()
            .unwrap_or_else(|| json!({})),
        config,
        pending,
    })
}

/// `capabilityProjection` in `provider-detail.ts`; sensitive option ids never cross.
fn provider_capabilities(raw: &Value, config: &Value) -> Value {
    let sensitive = |id: &str| {
        let lower = id.to_ascii_lowercase();
        ["secret", "password", "token", "authorization"]
            .iter()
            .any(|w| lower.contains(w))
            || lower.match_indices("api").any(|(i, _)| {
                let Some(rest) = lower.get(i.saturating_add(3)..) else {
                    return false;
                };
                rest.starts_with("key") || rest.get(1..).is_some_and(|r| r.starts_with("key"))
            })
    };
    let choices = |raw: &Value, id_key: &str| -> Vec<Value> {
        raw.as_array()
            .into_iter()
            .flatten()
            .filter_map(|item| {
                let id = item[id_key]
                    .as_str()
                    .or_else(|| item.get("value").and_then(Value::as_str))?;
                (!id.is_empty()).then(|| {
                    let name = json_get(item, "name")
                        .as_str()
                        .or_else(|| item.get("label").and_then(Value::as_str))
                        .filter(|n| !n.is_empty())
                        .unwrap_or(id);
                    json!({ "id": id, "name": name })
                })
            })
            .collect()
    };
    let auth_methods: Vec<Value> = json_get(raw, "authMethods")
        .as_array()
        .into_iter()
        .flatten()
        .filter(|m| json_get(m, "type") == "agent" && !text_of(json_get(m, "id")).is_empty())
        .map(|m| {
            let id = text_of(json_get(m, "id"));
            let name = m
                .get("name")
                .and_then(Value::as_str)
                .filter(|n| !n.is_empty())
                .unwrap_or(id);
            json!({ "id": id.chars().take(1024).collect::<String>(),
                    "name": name.chars().take(4096).collect::<String>() })
        })
        .collect();
    let options: Vec<Value> = json_get(raw, "configOptions")
        .as_array()
        .into_iter()
        .flatten()
        .filter(|o| !text_of(json_get(o, "id")).is_empty() && !sensitive(text_of(json_get(o, "id"))))
        .map(|o| {
            let id = text_of(json_get(o, "id"));
            let mut option = json!({
                "id": id,
                "name": o.get("name").and_then(Value::as_str).filter(|n| !n.is_empty()).unwrap_or(id),
                "type": if json_get(o, "type") == "boolean" { "boolean" } else { "select" },
                "choices": o.get("options").and_then(Value::as_array).into_iter().flatten().flat_map(|item| {
                    if item.get("options").is_some_and(Value::is_array) {
                        choices(json_get(item, "options"), "id")
                    } else {
                        choices(&json!([item]), "id")
                    }
                }).collect::<Vec<_>>(),
            });
            if o.get("currentValue").is_some_and(Value::is_string) || o.get("currentValue").is_some_and(Value::is_boolean) {
                if let Some(obj) = option.as_object_mut() {
        obj.insert(
            "value".to_owned(),
            o.get("currentValue").cloned().unwrap_or(Value::Null),
        );
    }
            }
            option
        })
        .collect();
    json!({
        "models": choices(json_get(raw, "models"), "modelId"),
        "modes": choices(json_get(raw, "modes"), "id"),
        "sessionTitle": json_get(raw, "sessionTitle") == true
            && !(json_get(config, "cliType") == "builtin" && json_get(config, "agentType") == "codex"),
        "authMethods": auth_methods,
        "options": options,
    })
}

/// `providerDetail`: the machine's stored view wins over the published display row.
pub(super) async fn handle_agent_provider_detail(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let target = read_provider_target(runtime, effective_workspace, &params).await?;
    let mut config = target.config.clone();
    let mut revision = None;
    let mut env_keys = None;
    if target.online
        && protocol_number(&target.protocol, "machineAgentConfig") >= 1.0
        && let Ok(view) =
            agent_config_view(runtime, &target.ws, &target.machine_id, &target.id).await
    {
        revision = view
            .get("revision")
            .and_then(Value::as_u64)
            .map(|r| r.to_string());
        let names = view
            .get("env")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        env_keys = Some(
            names
                .keys()
                .map(|k| json!({ "key": k, "hasValue": true }))
                .collect::<Vec<_>>(),
        );
        let readable: serde_json::Map<String, Value> = names
            .iter()
            .filter_map(|(k, e)| {
                e.get("value")
                    .and_then(Value::as_str)
                    .map(|v| (k.clone(), json!(v)))
            })
            .collect();
        config = view;
        crate::util::json_set(&mut config, "env", Value::Object(readable))?;
    }
    let env = config
        .get("env")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let endpoints: Vec<Value> = env
        .iter()
        .filter(|(k, _)| PROVIDER_ENDPOINT_KEYS.contains(&k.as_str()))
        .filter_map(|(k, v)| {
            let url = text_of(v).trim();
            let local = ["http://localhost", "http://127.0.0.1", "http://[::1]"]
                .iter()
                .any(|p| url.starts_with(p));
            let safe = (url.starts_with("https://") || local)
                && !url.contains('@')
                && !url.contains('?')
                && !url.contains('#');
            safe.then(|| json!({ "key": k, "value": url.trim_end_matches('/') }))
        })
        .collect();
    let mut overrides = serde_json::Map::new();
    for key in PROVIDER_OVERRIDE_KEYS {
        let value = config
            .get("runtimeOverrides")
            .and_then(|v| v.get(key))
            .unwrap_or(&Value::Null);
        if !(value.is_null() || key == "codexPath" && text_of(value).starts_with('\0')) {
            overrides.insert(key.to_string(), value.clone());
        }
    }
    let cli_type = text_of(json_get(&config, "cliType"));
    let agent_type = text_of(json_get(&config, "agentType"));
    let protocol = &target.protocol;
    let supports_rate_limits =
        protocol_number(protocol, "providerRateLimitsRefresh") >= 1.0 && target.rate_limits_query;
    let mut unavailable = Vec::new();
    if !supports_rate_limits {
        unavailable.push(json!({ "action": "rate-limits-refresh",
            "reason": "provider_quota_capability_missing" }));
    }
    if cli_type == "custom"
        || (cli_type == "builtin"
            && !["kimi", "devin", "grok", "claude", "codex", "pi"].contains(&agent_type))
    {
        for action in ["binary-status", "binary-install"] {
            unavailable.push(json!({ "action": action, "reason": "provider_runtime_not_managed" }));
        }
    }
    if cli_type != "builtin"
        || agent_type != "pi"
        || protocol_number(protocol, "piExtensions") < 1.0
    {
        unavailable.push(json!({ "action": "pi-extension-scan",
            "reason": "machine_capability_missing" }));
    }
    if agent_type == "sorbet" {
        for action in ["sorbetCredentials", "sorbetProviders"] {
            let reason = if protocol_number(protocol, &format!("{action}Remote")) >= 1.0 {
                "encrypted_feature_transport_unavailable"
            } else {
                "machine_capability_missing"
            };
            unavailable.push(json!({ "action": action, "reason": reason }));
        }
    }
    let title = json_get(&config, "titleGeneration");
    let title_generation = if title.is_null() {
        Value::Null
    } else {
        let values: serde_json::Map<String, Value> = json_get(title, "configOptionValues")
            .as_object()
            .into_iter()
            .flatten()
            .filter(|(k, v)| {
                let lower = k.to_ascii_lowercase();
                ![
                    "secret",
                    "password",
                    "token",
                    "apikey",
                    "api_key",
                    "api-key",
                    "authorization",
                ]
                .iter()
                .any(|w| lower.contains(w))
                    && (v.is_string() || v.is_boolean())
            })
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();
        json!({ "configOptionValues": values })
    };
    let mut detail = json!({
        "id": target.id,
        "machineId": target.machine_id,
        "revision": revision.unwrap_or_else(|| {
            use sha2::Digest;
            hex::encode(sha2::Sha256::digest(config.to_string().as_bytes()))
        }),
        "description": text_of(json_get(&config, "description")),
        "env": env_keys.unwrap_or_else(|| env.iter()
            .map(|(k, v)| json!({ "key": k, "hasValue": !text_of(v).is_empty() })).collect()),
        "endpoints": endpoints,
        "runtimeOverrides": overrides,
        "titleGeneration": title_generation,
        "capabilities": provider_capabilities(&target.capability, &config),
        "supportsAuthentication": cli_type == "builtin"
            || protocol_number(protocol, "acpProtocolAuthentication") >= 2.0,
        "supportsMethodSelection": protocol_number(protocol, "acpAuthenticationMethodSelection") >= 1.0,
        "supportsCodexProfiles": protocol_number(protocol, "codexAuthProfiles") >= 1.0,
        "supportsPiExtensions": protocol_number(protocol, "piExtensions") >= 1.0,
        "supportsRateLimitsRefresh": supports_rate_limits,
        "unavailableActions": unavailable,
    });
    let codex = json_get(&config, "codexAuth");
    if codex.is_object()
        && (json_get(codex, "mode") != "api-key"
            || text_of(json_get(codex, "baseUrl")).starts_with("https://"))
    {
        crate::util::json_set(&mut detail, "codexAuth", codex.clone())?;
    }
    Ok(detail)
}

/// `probeProvider`: refreshes the Agent's ACP capabilities on its machine.
pub(super) async fn handle_agent_provider_probe(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let Some(ref ws_for_gate) = effective_workspace else {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "invalid_params: workspaceId is required",
        ));
    };
    pregate_workspace_write(runtime, ws_for_gate).await?;
    let target = read_provider_target(runtime, effective_workspace, &params).await?;
    if target.pending {
        return Err(provider_error("provider_setup_busy"));
    }
    let value = best_effort_feature_rpc(
        runtime,
        &target.ws,
        &target.machine_id,
        "machine/acp-capabilities-refresh",
        json!({ "configId": target.id, "force": true }),
    )
    .await
    .map_err(|_| provider_error("provider_refresh_unknown"))?;
    if json_get(&value, "machineId") != target.machine_id.as_str()
        || json_get(&value, "configId") != target.id.as_str()
        || json_get(&value, "cliType") != json_get(&target.config, "cliType")
        || json_get(&value, "agentType") != json_get(&target.config, "agentType")
    {
        return Err(provider_error("provider_refresh_failed"));
    }
    let mut capability = value.get("capability").cloned().unwrap_or(Value::Null);
    if !capability.is_object() {
        capability = json!({});
    }
    if !value.get("authMethods").is_none_or(Value::is_null) {
        crate::util::json_set(
            &mut capability,
            "authMethods",
            value.get("authMethods").cloned().unwrap_or(Value::Null),
        )?;
    }
    Ok(json!({
        "success": json_get(&value, "success") == true,
        "authRequired": json_get(&value, "authRequired") == true,
        "capabilities": provider_capabilities(&capability, &target.config),
    }))
}

fn auth_state(flow_id: &str, status: &str) -> Value {
    json!({
        "flowId": flow_id, "status": status, "methods": [], "fields": [],
        "acceptsAuthorizationCode": false, "requiresAuthorizationConsent": false,
    })
}

fn auth_terminal(state: &Value) -> bool {
    matches!(
        state.get("status").and_then(Value::as_str),
        Some("authenticated" | "cancelled" | "error")
    )
}

/// The final `machine/acp-authenticate` reply as the flow's state (`accept` with `final`).
fn auth_final_state(flow_id: &str, value: &Value) -> Option<Value> {
    if json_get(value, "disposition") == "input-accepted" {
        return None;
    }
    let status = match value.get("disposition").and_then(Value::as_str) {
        Some("authenticated")
            if json_get(value, "success") == true
                && json_get(value, "authRequired") != true
                && json_get(value, "capabilitiesRefreshed") != false =>
        {
            "authenticated"
        }
        Some("cancelled" | "not-running") => "cancelled",
        Some("method-required") => "method-required",
        _ => "error",
    };
    let mut state = auth_state(flow_id, status);
    let methods = provider_capabilities(
        &json!({ "authMethods": json_get(value, "authMethods") }),
        &json!({}),
    )
    .get("authMethods")
    .cloned()
    .unwrap_or(Value::Null);
    if let Some(obj) = state.as_object_mut() {
        obj.insert("methods".to_owned(), methods);
        if status == "error" {
            obj.insert(
                "errorCode".to_owned(),
                json!(if json_get(value, "authRequired") == true {
                    "provider_auth_required"
                } else {
                    "provider_auth_failed"
                }),
            );
        }
    }
    Some(state)
}

/// `auth` in `provider-rpc.ts`. The start reply settles the flow in the background and
/// publishes `agentProviderAuthChanged`. Interactive `submit` needs the sealing key the
/// machine sends as progress, which the single-reply Streams RPC lane does not deliver.
pub(super) async fn handle_agent_provider_auth(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let flow_id = super::trimmed_str(params.get("flowId"))
        .ok_or_else(|| PortError::new(PortErrorKind::InvalidInput, "invalid_params: flowId"))?;
    let action = text_of(json_get(&params, "action")).to_string();
    let Some(ref ws_for_gate) = effective_workspace else {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "invalid_params: workspaceId is required",
        ));
    };
    pregate_workspace_write(runtime, ws_for_gate).await?;
    let target = read_provider_target(runtime, effective_workspace, &params).await?;
    if json_get(&target.config, "cliType") != "builtin"
        && protocol_number(&target.protocol, "acpProtocolAuthentication") < 2.0
    {
        return Err(provider_error("provider_auth_unsupported"));
    }
    let scope = json!([target.ws.0, target.machine_id, target.id]).to_string();
    let flows = runtime.provider_auth_flows();
    let existing = flows.lock().get(&flow_id).cloned();
    if let Some((flow_scope, _)) = &existing
        && flow_scope != &scope
    {
        return Err(provider_error("provider_auth_scope_mismatch"));
    }
    match action.as_str() {
        "start" => {
            if let Some((_, state)) = existing {
                return Ok(state);
            }
            if !params.get("methodId").is_none_or(Value::is_null)
                && protocol_number(&target.protocol, "acpAuthenticationMethodSelection") < 1.0
            {
                return Err(provider_error("provider_auth_method_unsupported"));
            }
            if !target.online {
                return Err(provider_error("machine_unavailable"));
            }
            let state = auth_state(&flow_id, "starting");
            {
                let mut guard = flows.lock();
                if guard.values().any(|(s, st)| {
                    s == &scope
                        && !auth_terminal(st)
                        && !(json_get(st, "status") == "method-required"
                            && st.get("interactionId").is_none_or(Value::is_null))
                }) {
                    return Err(provider_error("provider_auth_running"));
                }
                if guard.len() >= MAX_PROVIDER_AUTH_FLOWS {
                    let old = guard
                        .iter()
                        .find(|(_, (_, st))| auth_terminal(st))
                        .map(|(k, _)| k.clone())
                        .ok_or_else(|| provider_error("provider_auth_capacity"))?;
                    guard.remove(&old);
                }
                guard.insert(flow_id.clone(), (scope.clone(), state.clone()));
            }
            let mut request = json!({ "action": "start", "requestId": flow_id,
                "configId": target.id, "rpcSecretVersion": 2 });
            if let Some(method) = params.get("methodId").and_then(Value::as_str) {
                crate::util::json_set(&mut request, "methodId", json!(method))?;
            }
            let rpc = runtime.host_bridge_arc();
            let ws = target.ws.clone();
            let machine_id = target.machine_id.clone();
            let agent_type = target
                .config
                .get("agentType")
                .cloned()
                .unwrap_or(Value::Null);
            let coord = Arc::clone(&target.coord);
            lody_task_scope::spawn_named("rpc_catalog.remote_machine_rpc", async move {
                let reply = match rpc.remote_machine_rpc() {
                    Some(port) => match crate::util::random_uuid_v4() {
                        Ok(req) => port
                            .send_feature_rpc(
                                &ws,
                                &lody_ports::MachineId(machine_id.clone()),
                                &req,
                                "machine/acp-authenticate",
                                request,
                                None,
                            )
                            .await
                            .map(|r| r.result),
                        Err(err) => Err(err),
                    },
                    None => Err(PortError::capability_unavailable("remote_machine_rpc")),
                };
                let next = match reply {
                    Ok(value)
                        if json_get(&value, "machineId") == machine_id.as_str()
                            && json_get(&value, "agentType") == &agent_type
                            && json_get(&value, "requestId") == flow_id.as_str()
                            && json_get(&value, "type") == "machine/acp-authenticate_response" =>
                    {
                        auth_final_state(&flow_id, &value)
                    }
                    _ => {
                        let mut state = auth_state(&flow_id, "error");
                        if let Some(obj) = state.as_object_mut() {
                            obj.insert("errorCode".to_owned(), json!("provider_auth_unknown"));
                        }
                        Some(state)
                    }
                };
                let Some(next) = next else { return };
                let mut guard = flows.lock();
                let Some((_, current)) = guard.get_mut(&flow_id) else {
                    return;
                };
                if auth_terminal(current) {
                    return;
                }
                *current = next.clone();
                drop(guard);
                coord.emit_workspace_event("agentProviderAuthChanged", next);
            });
            Ok(state)
        }
        "status" => existing
            .map(|(_, state)| state)
            .ok_or_else(|| provider_error("provider_auth_not_found")),
        "cancel" => {
            let Some((_, state)) = existing else {
                return Err(provider_error("provider_auth_not_found"));
            };
            if auth_terminal(&state) {
                return Ok(state);
            }
            let request = json!({ "requestId": crate::util::random_uuid_v4()?,
                "authenticationRequestId": flow_id, "action": "cancel" });
            let next = match best_effort_feature_rpc(
                runtime,
                &target.ws,
                &target.machine_id,
                "machine/acp-authenticate",
                request,
            )
            .await
            {
                Ok(value) => auth_final_state(&flow_id, &value).unwrap_or(state),
                Err(_) => {
                    let mut state = auth_state(&flow_id, "error");
                    if let Some(obj) = state.as_object_mut() {
                        obj.insert("errorCode".to_owned(), json!("provider_auth_unknown"));
                    }
                    state
                }
            };
            if let Some((_, current)) = flows.lock().get_mut(&flow_id) {
                *current = next.clone();
            }
            target
                .coord
                .emit_workspace_event("agentProviderAuthChanged", next.clone());
            Ok(next)
        }
        "submit" => {
            if existing.is_none() {
                return Err(provider_error("provider_auth_not_found"));
            }
            Err(provider_error("provider_auth_key_missing"))
        }
        other => Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("invalid_params: agentProviderAuth.{other}"),
        )),
    }
}
