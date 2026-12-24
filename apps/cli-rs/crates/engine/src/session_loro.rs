#[path = "session_loro/token_usage.rs"]
mod token_usage;

use crate::hub::{LoroEngineHub, map_v2_err, wire_to_value};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use lody_ports::{
    LoroMetaSessionInfo, LoroSessionControlSnapshot, LoroSessionDocMutation,
    MachineFlockSessionCommand, PortError, PortErrorKind, PortResult, WorkspaceId,
    encode_uri_component,
};
use loro::awareness::EphemeralStore;
use loro::{ExportMode, LoroDoc, LoroList, LoroMap, LoroText, LoroValue, ValueOrContainer};
use loro_json_patch::{JsonPath, JsonValue, PathSeg};
use loro_repo_engine::{ClientRequest, DocRootContainerKind, RepoError, RoomKey, RpcResult};
use loro_repo_types::{ListFieldSpec, WirePath};
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;

mod backfill;

const LODY_PRESENCE_TTL_MS: i64 = 90_000;

pub(crate) fn json_to_loro_value(val: &Value) -> LoroValue {
    match val {
        Value::Null => LoroValue::Null,
        Value::Bool(b) => LoroValue::Bool(*b),
        Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                LoroValue::I64(i)
            } else if let Some(u) = n.as_u64() {
                if let Ok(i) = i64::try_from(u) {
                    LoroValue::I64(i)
                } else {
                    LoroValue::Double(u as f64)
                }
            } else {
                LoroValue::Double(n.as_f64().unwrap_or(0.0))
            }
        }
        Value::String(s) => LoroValue::String(s.clone().into()),
        Value::Array(arr) => LoroValue::List(arr.iter().map(json_to_loro_value).collect()),
        Value::Object(obj) => {
            let mut map = HashMap::with_capacity(obj.len());
            for (k, v) in obj {
                map.insert(k.clone(), json_to_loro_value(v));
            }
            LoroValue::Map(map.into())
        }
    }
}

pub(crate) fn loro_to_json(val: &LoroValue) -> Value {
    match val {
        LoroValue::Null => Value::Null,
        LoroValue::Bool(b) => Value::Bool(*b),
        LoroValue::I64(i) => json!(i),
        LoroValue::Double(f) => json!(f),
        LoroValue::String(s) => Value::String(s.to_string()),
        LoroValue::Binary(b) => Value::String(STANDARD.encode(b.as_slice())),
        LoroValue::List(arr) => Value::Array(arr.iter().map(loro_to_json).collect()),
        LoroValue::Map(map) => {
            let mut obj = serde_json::Map::new();
            for (k, v) in map.iter() {
                obj.insert(k.clone(), loro_to_json(v));
            }
            Value::Object(obj)
        }
        LoroValue::Container(_) => Value::Null,
    }
}

pub(crate) fn session_preview(
    hub: &LoroEngineHub,
    ws: &WorkspaceId,
    sid: &str,
    state: Option<&Value>,
) -> PortResult<Value> {
    let lock = hub.session_doc_lock(ws, sid);
    let _guard = lock.lock();
    let (room, doc) = load_session_doc(hub, ws, sid)?;
    let map = doc.get_map("preview");
    if let Some(value) = state {
        let before = doc.oplog_vv();
        for k in ["candidate", "connection"] {
            if let Some(v) = value.get(k) {
                map.insert(k, json_to_loro_value(v))
                    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
            }
        }
        commit_session_doc_delta(hub, ws, &room, &doc, &before)?;
    }
    Ok(loro_to_json(&map.get_deep_value()))
}

pub(crate) fn publish_terminal_notification(
    hub: &LoroEngineHub,
    ws: &WorkspaceId,
    sid: &str,
    notification: &Value,
) -> PortResult<()> {
    let Some(obj) = notification.as_object() else {
        return Ok(());
    };
    let lock = hub.session_doc_lock(ws, sid);
    let _guard = lock.lock();
    let (room, doc) = load_session_doc(hub, ws, sid)?;
    let before = doc.oplog_vv();
    let map = doc.get_map("notification");
    let existing_keys: Vec<String> = map.keys().map(|k| k.to_string()).collect();
    for k in existing_keys {
        if !obj.contains_key(&k) {
            map.delete(&k)
                .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
        }
    }
    for (k, v) in obj {
        if v.is_null() {
            map.delete(k)
                .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
        } else {
            map.insert(k, json_to_loro_value(v))
                .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
        }
    }
    commit_session_doc_delta(hub, ws, &room, &doc, &before)
}

pub(crate) fn read_terminal_notification(
    hub: &LoroEngineHub,
    ws: &WorkspaceId,
    sid: &str,
) -> PortResult<Option<Value>> {
    let lock = hub.session_doc_lock(ws, sid);
    let _guard = lock.lock();
    let (_, doc) = load_session_doc(hub, ws, sid)?;
    let map = doc.get_map("notification");
    let val = loro_to_json(&map.get_deep_value());
    if val.as_object().is_some_and(|m| !m.is_empty()) {
        Ok(Some(val))
    } else {
        Ok(None)
    }
}

fn load_session_doc(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
) -> PortResult<(RoomKey, LoroDoc)> {
    let room = RoomKey::doc(format!("session-{session_id}"));
    let doc = hub.load_doc_replica(workspace_id, &room)?;
    doc.set_peer_id(hub.session_peer_id())
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
    Ok((room, doc))
}

fn commit_session_doc_delta(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    room: &RoomKey,
    doc: &LoroDoc,
    before_vv: &loro::VersionVector,
) -> PortResult<()> {
    doc.commit();
    let delta = doc
        .export(ExportMode::updates(before_vv))
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
    if delta.is_empty() {
        return Ok(());
    }
    drop(
        hub.engine()
            .execute(ClientRequest::LoroImportRaw {
                namespace: workspace_id.0.clone(),
                room: room.clone(),
                bytes_b64: STANDARD.encode(delta),
                writer: None,
            })
            .map_err(map_v2_err)?,
    );
    Ok(())
}

fn find_history_entry_index_and_map(
    history: &LoroList,
    target_id: &str,
) -> Option<(usize, LoroMap)> {
    let len = history.len();
    for idx in (0..len).rev() {
        if let Some(ValueOrContainer::Container(c)) = history.get(idx)
            && let Some(map) = c.into_map().ok()
            && let Some(ValueOrContainer::Value(LoroValue::String(id))) = map.get("id")
            && id.as_str() == target_id
        {
            return Some((idx, map));
        }
    }
    None
}

fn find_history_entry_map(history: &LoroList, target_id: &str) -> Option<LoroMap> {
    find_history_entry_index_and_map(history, target_id).map(|(_, map)| map)
}

fn write_history_entry_map_from_json(map: &LoroMap, entry: &Value) -> PortResult<()> {
    let Some(obj) = entry.as_object() else {
        return Err(PortError::new(
            PortErrorKind::Internal,
            "history entry must be a JSON object",
        ));
    };
    for (key, value) in obj {
        if key == "items" || key == "fileDiff" {
            let list = map
                .insert_container(key.as_str(), LoroList::new())
                .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
            if let Some(arr) = value.as_array() {
                for item in arr {
                    list.push(json_to_loro_value(item))
                        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
                }
            }
        } else if !value.is_null() {
            map.insert(key.as_str(), json_to_loro_value(value))
                .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
        }
    }
    Ok(())
}

fn get_or_create_items_list(entry_map: &LoroMap) -> PortResult<LoroList> {
    if let Some(ValueOrContainer::Container(c)) = entry_map.get("items")
        && let Ok(list) = c.into_list()
    {
        return Ok(list);
    }
    entry_map
        .insert_container("items", LoroList::new())
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))
}

fn append_streaming_text_item(entry_map: &LoroMap, item_type: &str, chunk: &str) -> PortResult<()> {
    if chunk.is_empty() {
        return Ok(());
    }
    let items = get_or_create_items_list(entry_map)?;
    if !items.is_empty()
        && let Some(ValueOrContainer::Container(c)) = items.get(items.len() - 1)
        && let Ok(last_map) = c.into_map()
        && let Some(ValueOrContainer::Value(LoroValue::String(kind))) = last_map.get("type")
        && kind.as_str() == item_type
    {
        if let Some(ValueOrContainer::Container(tc)) = last_map.get("text")
            && let Ok(lt) = tc.into_text()
        {
            lt.push_str(chunk)
                .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
            return Ok(());
        }
        let existing = match last_map.get("text") {
            Some(ValueOrContainer::Value(LoroValue::String(s))) => s.to_string(),
            _ => String::new(),
        };
        let lt = last_map
            .insert_container("text", LoroText::new())
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
        if !existing.is_empty() {
            lt.push_str(&existing)
                .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
        }
        lt.push_str(chunk)
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
        return Ok(());
    }

    let item_map = items
        .push_container(LoroMap::new())
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
    item_map
        .insert("type", item_type)
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
    let lt = item_map
        .insert_container("text", LoroText::new())
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
    lt.push_str(chunk)
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
    Ok(())
}

/// Appends a standalone text item without merging into a preceding streamed text block,
/// preserving exact pre-crash assistant output when recording a terminal error.
fn push_separate_text_item(entry_map: &LoroMap, item_type: &str, text: &str) -> PortResult<()> {
    if text.is_empty() {
        return Ok(());
    }
    let items = get_or_create_items_list(entry_map)?;
    let item_map = items
        .push_container(LoroMap::new())
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
    item_map
        .insert("type", item_type)
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
    let lt = item_map
        .insert_container("text", LoroText::new())
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
    lt.push_str(text)
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
    Ok(())
}

fn non_empty_trimmed_str(value: Option<&Value>) -> Option<String> {
    value
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
}

pub(crate) fn parse_meta_session_info(
    session_id: &str,
    fields: &serde_json::Map<String, Value>,
) -> LoroMetaSessionInfo {
    let owner_mid = fields
        .get("machineId")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let is_archived = fields
        .get("isArchived")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let is_deleted = fields
        .get("deleted")
        .or_else(|| fields.get("isDeleted"))
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let latest = fields
        .get("latestUserMsgId")
        .and_then(Value::as_str)
        .map(ToOwned::to_owned);
    let handled = fields
        .get("lastHandledUserMsgId")
        .and_then(Value::as_str)
        .map(ToOwned::to_owned);
    let canceled = fields
        .get("lastCanceledTurn")
        .and_then(Value::as_str)
        .map(ToOwned::to_owned);
    let project_obj = fields.get("project");
    let project_kind =
        non_empty_trimmed_str(project_obj.and_then(|p| p.get("kind").or_else(|| p.get("type"))));
    let is_local_project = project_kind.as_deref() == Some("local");
    let local_project_id = if is_local_project {
        non_empty_trimmed_str(
            project_obj.and_then(|p| p.get("localProjectId").or_else(|| p.get("id"))),
        )
    } else {
        None
    };
    let local_project_path = if is_local_project {
        non_empty_trimmed_str(project_obj.and_then(|p| p.get("path").or_else(|| p.get("rootPath"))))
    } else {
        None
    };
    let use_worktree = project_obj
        .and_then(|p| p.get("useWorktree"))
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let is_worktree = fields
        .get("isWorktree")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let project_branch = non_empty_trimmed_str(project_obj.and_then(|p| p.get("branch")));
    let base_branch = non_empty_trimmed_str(fields.get("baseBranch"));
    let branch_name = non_empty_trimmed_str(fields.get("branchName"));
    let parent_session_id = non_empty_trimmed_str(fields.get("parentSessionId"));
    let is_gitlab_project = project_kind.as_deref() == Some("gitlab");
    let repo_full_name = if is_gitlab_project {
        None
    } else {
        non_empty_trimmed_str(fields.get("repoFullName").or_else(|| {
            project_obj.and_then(|p| {
                p.get("repoFullName")
                    .or_else(|| p.get("githubRepoFullName"))
            })
        }))
    };
    let gitlab_remote = is_gitlab_project
        .then(|| project_obj.and_then(|p| p.get("remoteRepo")))
        .flatten();
    let gitlab_base_url = gitlab_remote.and_then(|r| non_empty_trimmed_str(r.get("baseUrl")));
    let gitlab_repo_path = gitlab_remote.and_then(|r| non_empty_trimmed_str(r.get("repoPath")));
    let acp_session_id = external_history::resumable_acp_session_id(fields);
    let history_backend = non_empty_trimmed_str(fields.get("historyBackend"));
    let message_queue_updated_at = fields
        .get("messageQueueUpdatedAt")
        .and_then(|v| v.as_u64().or_else(|| v.as_f64().map(|f| f as u64)));
    let owner_user_id = non_empty_trimmed_str(fields.get("userId"));
    LoroMetaSessionInfo {
        session_id: session_id.to_string(),
        machine_id: owner_mid,
        owner_user_id,
        agent_config_id: fields
            .get("agentConfigId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned),
        cli_type: fields
            .get("cliType")
            .and_then(Value::as_str)
            .unwrap_or("builtin")
            .to_string(),
        agent_type: fields
            .get("agentType")
            .and_then(Value::as_str)
            .unwrap_or("codex")
            .to_string(),
        project_kind,
        local_project_id,
        local_project_path,
        use_worktree,
        is_worktree,
        project_branch,
        base_branch,
        branch_name,
        parent_session_id,
        repo_full_name,
        gitlab_base_url,
        gitlab_repo_path,
        acp_session_id,
        history_backend,
        message_queue_updated_at,
        latest_user_msg_id: latest,
        last_handled_user_msg_id: handled,
        processing_user_msg_id: fields
            .get("processingUserMsgId")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned),
        last_canceled_turn: canceled,
        is_archived,
        is_deleted,
    }
}

pub(crate) fn read_session_meta_fields(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
) -> PortResult<Option<serde_json::Map<String, Value>>> {
    let meta_room = RoomKey::meta();
    hub.ensure_room(workspace_id, &meta_room, BTreeMap::new())?;
    let room_id = format!("session-{session_id}");
    let exists = hub
        .flock_get_optional(workspace_id, &meta_room, &["e", &room_id])?
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    if !exists {
        return Ok(None);
    }
    let rows = hub.flock_scan_prefix(workspace_id, &meta_room, &["m", &room_id])?;
    let mut fields = serde_json::Map::new();
    for (key, val) in rows {
        if key.len() == 2
            && let Some(obj) = val.as_object()
        {
            for (k, v) in obj {
                fields.insert(k.clone(), v.clone());
            }
        } else if key.len() >= 3 {
            fields.insert(key[2].clone(), val);
        }
    }
    Ok(Some(fields))
}

pub(crate) fn list_session_meta_fields(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
) -> PortResult<Vec<(String, serde_json::Map<String, Value>)>> {
    meta_scan::list_active_session_meta_fields_paged(hub, workspace_id)
}

pub(crate) fn write_session_meta_entry(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
    exists: bool,
    fields: &BTreeMap<String, Value>,
) -> PortResult<()> {
    let meta_room = RoomKey::meta();
    hub.ensure_room(workspace_id, &meta_room, BTreeMap::new())?;
    let room_id = format!("session-{session_id}");
    if !exists {
        return hub.flock_put(workspace_id, &meta_room, &["e", &room_id], &json!(false));
    }
    hub.flock_put(workspace_id, &meta_room, &["e", &room_id], &json!(true))?;
    update_loro_session_meta_fields(hub, workspace_id, session_id, fields)
}

pub(crate) fn read_session_meta_entry(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
) -> PortResult<Option<LoroMetaSessionInfo>> {
    let Some(fields) = read_session_meta_fields(hub, workspace_id, session_id)? else {
        return Ok(None);
    };
    Ok(Some(parse_meta_session_info(session_id, &fields)))
}

/// Checks whether Meta explicitly marks `doc_id` deleted (`e[doc_id] == false`) without
/// creating missing rooms. Absent `e` rows return `Ok(false)` regardless of `m[doc_id]`,
/// matching TS `deleteDoc` / `isLoroRepoDocDeleted` so partially synced Meta never deletes
/// a live session.
pub(crate) fn is_meta_doc_deleted(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    doc_id: &str,
) -> PortResult<bool> {
    if !hub.has_namespace_loaded_or_on_disk(workspace_id) {
        return Ok(false);
    }
    let meta_room = RoomKey::meta();
    Ok(matches!(
        hub.flock_get_optional(workspace_id, &meta_room, &["e", doc_id])?,
        Some(Value::Bool(false))
    ))
}

pub(crate) use meta_scan::{
    list_diff_children, list_machine_pr_poll_sessions, list_machine_sessions_needing_dispatch,
    list_session_meta_snapshots_paged, meta_fields_to_snapshot, resolve_session_pull_request_links,
    scan_machine_session_lifecycle,
};

pub(crate) fn read_local_project_root(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    machine_id: &str,
    local_project_id: &str,
) -> PortResult<Option<PathBuf>> {
    let mut candidate_workspaces = vec![workspace_id.clone()];
    if workspace_id.0 != "local" {
        candidate_workspaces.push(WorkspaceId("local".to_string()));
    }
    for ws in candidate_workspaces {
        let machine_flock_id = format!("{}:mf:{machine_id}", ws.0);
        let machine_flock = RoomKey::flock(machine_flock_id);
        if let Some(proj) =
            hub.flock_get_optional(&ws, &machine_flock, &["localProject", local_project_id])?
        {
            let root = proj
                .get("rootPath")
                .or_else(|| proj.get("path"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            if let Some(p) = root {
                return Ok(Some(PathBuf::from(p)));
            }
        }
        let registry_room = RoomKey::flock("lody-local-projects".to_string());
        if let Some(proj) =
            hub.flock_get_optional(&ws, &registry_room, &["project", local_project_id])?
        {
            let root = proj
                .get("rootPath")
                .or_else(|| proj.get("path"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            if let Some(p) = root {
                return Ok(Some(PathBuf::from(p)));
            }
        }
    }
    Ok(None)
}

pub(crate) fn read_loro_session_history_entries(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
) -> PortResult<Vec<Value>> {
    let (_, doc) = load_session_doc(hub, workspace_id, session_id)?;
    let mut root = loro_to_json(&doc.get_deep_value());
    Ok(match root.get_mut("history").map(Value::take) {
        Some(Value::Array(entries)) => entries,
        _ => Vec::new(),
    })
}

pub(crate) fn read_loro_session_history_entry(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
    turn_id: &str,
) -> PortResult<Option<Value>> {
    let (_, doc) = load_session_doc(hub, workspace_id, session_id)?;
    Ok(find_history_entry_map(&doc.get_list("history"), turn_id)
        .map(|entry| loro_to_json(&entry.get_deep_value())))
}

mod roost;
pub(crate) use roost::{
    RoostExportRead, RoostStoredEntry, resolve_roost_active_room, roost_append_raw_entry,
    roost_export_visible_entries, roost_read_raw_entries, roost_read_raw_entry_records,
    roost_read_stored_entries, roost_replace_raw_entries, roost_upsert_raw_entry,
    roost_upsert_raw_entry_with_seal,
};
#[cfg(test)]
pub(in crate::session_loro) use roost::{
    canonical_roost_room, legacy_roost_room, roost_append_raw_entry_with_seal,
    roost_test_append_cancel_state_with_owner, roost_test_create_turn_with_owner,
    roost_test_edit_turn_at_seq, roost_test_repair_with_after_read_hook,
    roost_test_repair_with_conditional_write_override, roost_test_room_exists,
    roost_test_seed_legacy_raw_turn, roost_test_turn_next_seq, roost_test_turn_sealed,
    roost_test_update_entry_with_after_read_hook,
};
use roost::{
    retry_roost_locked_write, roost_append_raw_entry_locked, roost_find_queued_turn_status,
    roost_promote_pending_apply_user_turn_locked, roost_replace_tail_locked,
    roost_update_entry_by_id_locked, roost_upsert_raw_entry_locked,
};

mod admission;
pub(crate) mod external_history;
mod file_diff;
mod late_repair;
mod meta_scan;
pub(crate) use meta_scan::LifecycleScans;
pub(crate) use meta_scan::visit_active_sessions_once;
mod prepared_history;
mod queue;
mod subagent_events;
mod system_notice;
mod worktree_script;
mod write;

pub(crate) use admission::{read_pending_loro_session_turns, rpc_turn_state};
pub(crate) use late_repair::repair_user_turn_status_if_matches;
use prepared_history::prepared_entry_conflicts;
use system_notice::{
    build_system_notice_json, loro_system_notice_duplicate_or_insert_pos,
    roost_system_notice_exists, write_loro_system_notice_map,
};
pub(crate) use write::{has_ready_mq_entry, interrupt_queued_turn, read_mq_entries};

enum DrainList {
    History,
    Queue,
}

// The drain loop rechecks both lists after every turn. When there is nothing
// to do, it need not export the session or copy previous assistant replies.
fn needs_full_read(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    room: &RoomKey,
    list: DrainList,
) -> PortResult<bool> {
    hub.ensure_room(workspace_id, room, BTreeMap::new())?;
    let path = |key: &str| WirePath(JsonPath::from(vec![PathSeg::Key(key.to_owned())]));
    let (root, keys, end): (_, &[&str], _) = match list {
        DrainList::History => ("history", &["role", "status", "read"], None),
        // An empty range returns the list length without reading queued input.
        DrainList::Queue => ("mq", &[], Some(0)),
    };
    let result = hub.engine().execute(ClientRequest::DocReadListFields {
        namespace: workspace_id.0.clone(),
        room: room.clone(),
        list: path(root),
        start: 0,
        end,
        fields: keys
            .iter()
            .map(|key| ListFieldSpec {
                path: path(key),
                shape: false,
                item_filter: None,
                omit: vec![],
            })
            .collect(),
        max_bytes: None,
    });
    match result {
        // The fieldless mq query has no field filters to validate. Its only
        // InvalidQuery is a missing/non-list root, common before the first queue.
        Err(RepoError::InvalidQuery(_)) if matches!(list, DrainList::Queue) => Ok(false),
        Err(RepoError::InvalidQuery(_)) => Ok(true),
        Err(err) => Err(map_v2_err(err)),
        Ok(RpcResult::DocListFields { len, .. }) if matches!(list, DrainList::Queue) => {
            Ok(len != 0)
        }
        Ok(RpcResult::DocListFields { len, rows, .. }) => {
            let Some(rows) = rows.0.as_array() else {
                return Ok(true);
            };
            // The projection may be byte-limited. Fall back to a full read on
            // partial results, unexpected cells or any possible pending turn.
            Ok(rows.len() as u64 != len
                || rows.iter().any(|row| {
                    let Some([role, status, read]) = row.as_array() else {
                        return true;
                    };
                    // Each projected cell is [] for missing or [value] for present.
                    let (Some([role]), Some(status), Some(read)) =
                        (role.as_array(), status.as_array(), read.as_array())
                    else {
                        return true;
                    };
                    status.len() > 1
                        || read.len() > 1
                        || (role.as_str() == Some("user")
                            && match status.first().and_then(JsonValue::as_str) {
                                Some(s) => {
                                    matches!(s, "pending" | "prepared" | "seen" | "pending_apply")
                                }
                                None => read.first().and_then(JsonValue::as_bool) != Some(true),
                            })
                }))
        }
        Ok(_) => Ok(true),
    }
}

pub(crate) fn read_session_doc_mq_rows(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
) -> PortResult<Option<Vec<Value>>> {
    if !hub.has_namespace_loaded_or_on_disk(workspace_id) {
        return Ok(None);
    }
    let room = RoomKey::doc(format!("session-{session_id}"));
    let mq_path = WirePath(JsonPath::from(vec![PathSeg::Key("mq".to_string())]));
    match hub.engine().execute(ClientRequest::DocReadListFields {
        namespace: workspace_id.0.clone(),
        room: room.clone(),
        list: mq_path.clone(),
        start: 0,
        end: Some(0),
        fields: Vec::new(),
        max_bytes: None,
    }) {
        Err(RepoError::RoomNotFound(_)) => return Ok(None),
        Err(RepoError::InvalidQuery(_)) => return Ok(Some(Vec::new())),
        Err(err) => return Err(map_v2_err(err)),
        Ok(RpcResult::DocListFields { len: 0, .. }) => return Ok(Some(Vec::new())),
        Ok(RpcResult::DocListFields { .. }) => {}
        Ok(_) => return Ok(Some(Vec::new())),
    }
    match hub.engine().execute(ClientRequest::DocRead {
        namespace: workspace_id.0.clone(),
        room,
        path: mq_path,
    }) {
        Ok(RpcResult::DocSnapshot { value, .. }) => {
            let val = wire_to_value(&value)?;
            Ok(Some(match val {
                Value::Array(rows) => rows,
                _ => Vec::new(),
            }))
        }
        Ok(_) => Ok(Some(Vec::new())),
        Err(RepoError::RoomNotFound(_)) => Ok(None),
        Err(RepoError::InvalidPatch(_)) => Ok(Some(Vec::new())),
        Err(err) => Err(map_v2_err(err)),
    }
}

pub(crate) fn read_loro_session_control(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
) -> PortResult<LoroSessionControlSnapshot> {
    let Some(raw_rows) = read_session_doc_mq_rows(hub, workspace_id, session_id)? else {
        return Ok(LoroSessionControlSnapshot::default());
    };
    let room = RoomKey::doc(format!("session-{session_id}"));
    let cancel = match hub.engine().execute(ClientRequest::DocRead {
        namespace: workspace_id.0.clone(),
        room,
        path: WirePath(JsonPath::from(vec![PathSeg::Key(
            "cancelRequest".to_string(),
        )])),
    }) {
        Ok(RpcResult::DocSnapshot { value, .. }) => wire_to_value(&value)?,
        Ok(_) => Value::Null,
        Err(RepoError::RoomNotFound(_)) => return Ok(LoroSessionControlSnapshot::default()),
        Err(RepoError::InvalidPatch(_)) => Value::Null,
        Err(err) => return Err(map_v2_err(err)),
    };
    let cancel_request_id = cancel
        .get("id")
        .and_then(Value::as_str)
        .map(ToOwned::to_owned);
    let cancel_turn_id = cancel
        .get("turnId")
        .and_then(Value::as_str)
        .map(ToOwned::to_owned);
    let cancel_pause_inbox = cancel.get("pauseInbox").and_then(Value::as_bool);
    let queue: Vec<Value> = raw_rows.into_iter().filter(Value::is_object).collect();
    let queued_count = queue
        .iter()
        .filter(|item| {
            item.get("isEditing").and_then(Value::as_bool) != Some(true)
                && item.get("paused").and_then(Value::as_bool) != Some(true)
        })
        .count();
    Ok(LoroSessionControlSnapshot {
        cancel_request_id,
        cancel_turn_id,
        cancel_pause_inbox,
        has_queued_drafts: !queue.is_empty(),
        queued_count,
    })
}

/// Tri-state session metadata fields where JSON `null` has distinct semantics from an
/// absent (`undefined`) key and must be persisted verbatim rather than deleted:
/// - `parentConversationId`: `null` detaches as standalone; absent falls back to `openedBySessionId`.
/// - `unreadMessageAt`: `null` suppresses human unread; absent falls back to `lastMessageAt`.
fn preserves_explicit_null_meta_field(field: &str) -> bool {
    matches!(field, "parentConversationId" | "unreadMessageAt")
}

pub(crate) fn update_loro_session_meta_fields(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
    fields: &BTreeMap<String, Value>,
) -> PortResult<()> {
    if fields.is_empty() {
        return Ok(());
    }
    let meta_room = RoomKey::meta();
    let room_id = format!("session-{session_id}");
    for (k, v) in fields {
        if v.is_null() && !preserves_explicit_null_meta_field(k) {
            lody_telemetry::ResultObserveExt::log_debug_if_err(
                hub.flock_delete(workspace_id, &meta_room, &["m", &room_id, k]),
                "engine.session_meta_delete_field",
            );
        } else {
            hub.flock_put(workspace_id, &meta_room, &["m", &room_id, k], v)?;
        }
    }
    Ok(())
}

fn merge_json_objects(existing: &mut Value, incoming: &Value) {
    if let (Some(dst), Some(src)) = (existing.as_object_mut(), incoming.as_object()) {
        for (k, v) in src {
            if let Some(existing_child) = dst.get_mut(k)
                && existing_child.is_object()
                && v.is_object()
            {
                merge_json_objects(existing_child, v);
            } else {
                dst.insert(k.clone(), v.clone());
            }
        }
    } else {
        *existing = incoming.clone();
    }
}

// A replay can refresh the options after the client has already replied.
// Only the same request on this tool and assistant row owns that reply.
fn permission_for_write(previous: Option<Value>, incoming: &Value) -> Value {
    if let Some(mut stored) = previous
        && stored["requestId"].is_string()
        && stored["requestId"] == incoming["requestId"]
        && incoming.get("outcome").is_none()
        && !stored["outcome"].is_null()
    {
        merge_json_objects(&mut stored, incoming);
        return stored;
    }
    incoming.clone()
}

fn append_json_streaming_text(entry: &mut Value, item_type: &str, text: &str) {
    if text.is_empty() {
        return;
    }
    let Some(obj) = entry.as_object_mut() else {
        return;
    };
    let items_val = obj
        .entry("items".to_string())
        .or_insert_with(|| Value::Array(Vec::new()));
    if !items_val.is_array() {
        *items_val = Value::Array(Vec::new());
    }
    let Some(items) = items_val.as_array_mut() else {
        return;
    };
    if let Some(last) = items.last_mut()
        && last.get("type").and_then(Value::as_str) == Some(item_type)
        && let Some(prev) = last.get("text").and_then(Value::as_str)
    {
        let mut combined = String::with_capacity(prev.len() + text.len());
        combined.push_str(prev);
        combined.push_str(text);
        if let Some(last_obj) = last.as_object_mut() {
            last_obj.insert("text".to_string(), Value::String(combined));
            return;
        }
    }
    items.push(json!({ "type": item_type, "text": text }));
}

fn push_json_separate_text_item(entry: &mut Value, item_type: &str, text: &str) {
    if text.is_empty() {
        return;
    }
    let Some(obj) = entry.as_object_mut() else {
        return;
    };
    let items_val = obj
        .entry("items".to_string())
        .or_insert_with(|| Value::Array(Vec::new()));
    if !items_val.is_array() {
        *items_val = Value::Array(Vec::new());
    }
    if let Some(items) = items_val.as_array_mut() {
        items.push(json!({ "type": item_type, "text": text }));
    }
}

/// A continuation is a new system input. Only the interrupted agent's
/// configuration carries over. In particular, old blocks must never win over
/// the continuation text when assembling the ACP prompt.
fn continuation_input_config(previous: Option<&Value>, text: &str) -> Value {
    let mut result = json!({"prompt": text, "inputBlocks": [{"type":"text", "text":text}]});
    if let Some(config) = previous.and_then(Value::as_object) {
        for key in [
            "agentConfigId",
            "cliType",
            "agentType",
            "modeId",
            "modelId",
            "configOptionValues",
            "memory",
            "mcpServerIds",
            "agentRoleId",
            "agentRoleRevision",
            "agentRoleSnapshot",
        ] {
            if let Some(value) = config.get(key) {
                result[key] = value.clone();
            }
        }
    }
    result
}

fn mutate_roost_session_entries_locked(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
    mutation: &LoroSessionDocMutation,
    doc_guard: &parking_lot::MutexGuard<'_, ()>,
) -> PortResult<Option<String>> {
    match mutation {
        LoroSessionDocMutation::SetAssistantAcpTurnId {
            assistant_id,
            acp_turn_id,
        } => {
            roost_update_entry_by_id_locked(
                hub,
                workspace_id,
                session_id,
                assistant_id,
                |found| {
                    found.as_object_mut().is_some_and(|entry| {
                        entry
                            .insert("acpTurnId".to_string(), json!(acp_turn_id))
                            .as_ref()
                            .and_then(Value::as_str)
                            != Some(acp_turn_id)
                    })
                },
                doc_guard,
            )?;
            Ok(None)
        }
        LoroSessionDocMutation::SetAssistantFileDiff {
            assistant_id,
            file_diff,
        } => {
            file_diff::set_assistant_file_diff_in_roost(
                hub,
                workspace_id,
                session_id,
                assistant_id,
                file_diff,
                doc_guard,
            )?;
            Ok(None)
        }
        LoroSessionDocMutation::ReplaceEditableTail {
            from_turn_id,
            turn_id,
            user_id,
            text,
            input_config,
            timestamp,
            e2ee_intent,
        } => {
            let entry = write::user_turn_entry(
                turn_id,
                user_id,
                None,
                "pending",
                text,
                None,
                input_config,
                timestamp,
                e2ee_intent.as_deref(),
                None,
            );
            roost_replace_tail_locked(hub, workspace_id, session_id, from_turn_id, &entry)?;
            Ok(None)
        }
        LoroSessionDocMutation::SetUserTurnStatus {
            turn_id,
            status,
            mark_read,
        } => {
            let _updated = roost_update_entry_by_id_locked(
                hub,
                workspace_id,
                session_id,
                turn_id,
                |found| {
                    let Some(obj) = found.as_object_mut() else {
                        return false;
                    };
                    obj.insert("status".to_string(), json!(status));
                    if *mark_read {
                        obj.insert("read".to_string(), json!(true));
                    }
                    true
                },
                doc_guard,
            )?;
            Ok(None)
        }
        LoroSessionDocMutation::PromotePendingApplyUserTurn { turn_id } => {
            roost_promote_pending_apply_user_turn_locked(
                hub,
                workspace_id,
                session_id,
                turn_id,
                doc_guard,
            )
        }
        LoroSessionDocMutation::SetUserTurnStatusIfPendingApply { turn_id, status } => {
            let _updated = roost_update_entry_by_id_locked(
                hub,
                workspace_id,
                session_id,
                turn_id,
                |found| {
                    let Some(obj) = found.as_object_mut() else {
                        return false;
                    };
                    if obj.get("status").and_then(Value::as_str) != Some("pending_apply") {
                        return false;
                    }
                    obj.insert("status".to_string(), json!(status));
                    true
                },
                doc_guard,
            )?;
            Ok(None)
        }
        LoroSessionDocMutation::EnsureAssistantTurn {
            assistant_id,
            user_turn_id,
            timestamp,
            started_at,
            model_info,
        } => retry_roost_locked_write(
            || {
                let entries = roost_read_raw_entries(hub, workspace_id, session_id)?;
                if !entries
                    .iter()
                    .any(|e| e.get("id").and_then(Value::as_str) == Some(assistant_id.as_str()))
                {
                    let mut map = serde_json::Map::new();
                    map.insert("id".to_string(), json!(assistant_id));
                    map.insert("userTurnId".to_string(), json!(user_turn_id));
                    map.insert("role".to_string(), json!("assistant"));
                    map.insert("timestamp".to_string(), json!(timestamp));
                    map.insert("startedAt".to_string(), json!(started_at));
                    map.insert("finished".to_string(), json!(false));
                    map.insert("items".to_string(), json!([]));
                    map.insert("fileDiff".to_string(), json!([]));
                    if let Some(mi) = model_info {
                        map.insert("modelInfo".to_string(), mi.clone());
                    }
                    roost_upsert_raw_entry_locked(
                        hub,
                        workspace_id,
                        session_id,
                        &Value::Object(map),
                        doc_guard,
                    )?;
                }
                Ok(None)
            },
            doc_guard,
        ),
        LoroSessionDocMutation::AppendAssistantText { assistant_id, text } => {
            if !text.is_empty() {
                let _updated = roost_update_entry_by_id_locked(
                    hub,
                    workspace_id,
                    session_id,
                    assistant_id,
                    |found| {
                        append_json_streaming_text(found, "text", text);
                        true
                    },
                    doc_guard,
                )?;
            }
            Ok(None)
        }
        LoroSessionDocMutation::AppendAssistantThought { assistant_id, text } => {
            if !text.is_empty() {
                let _updated = roost_update_entry_by_id_locked(
                    hub,
                    workspace_id,
                    session_id,
                    assistant_id,
                    |found| {
                        append_json_streaming_text(found, "thought", text);
                        true
                    },
                    doc_guard,
                )?;
            }
            Ok(None)
        }
        LoroSessionDocMutation::AppendAssistantItems {
            assistant_id,
            items,
        } => {
            if items.is_empty() {
                return Ok(None);
            }
            let updated = roost_update_entry_by_id_locked(
                hub,
                workspace_id,
                session_id,
                assistant_id,
                |found| {
                    let Some(obj) = found.as_object_mut() else {
                        return false;
                    };
                    let items_val = obj
                        .entry("items".to_string())
                        .or_insert_with(|| Value::Array(Vec::new()));
                    if !items_val.is_array() {
                        *items_val = Value::Array(Vec::new());
                    }
                    if let Some(arr) = items_val.as_array_mut() {
                        arr.extend(items.iter().cloned());
                        return true;
                    }
                    false
                },
                doc_guard,
            )?;
            Ok(updated.then(|| "matched".to_string()))
        }
        LoroSessionDocMutation::FlipLocalFileToR2 {
            file_id,
            relay_file_id,
            machine_id,
            encryption,
        } => {
            let entries = roost_read_stored_entries(hub, workspace_id, session_id)?;
            let mut flipped = false;
            for stored in &entries {
                let Some(entry_id) = stored.entry.get("id").and_then(Value::as_str) else {
                    continue;
                };
                let mut probe = stored.entry.clone();
                if backfill::flip_local_file_in_entry(
                    &mut probe,
                    file_id,
                    relay_file_id,
                    machine_id,
                    encryption.as_ref(),
                ) && roost_update_entry_by_id_locked(
                    hub,
                    workspace_id,
                    session_id,
                    entry_id,
                    |found| {
                        backfill::flip_local_file_in_entry(
                            found,
                            file_id,
                            relay_file_id,
                            machine_id,
                            encryption.as_ref(),
                        )
                    },
                    doc_guard,
                )? {
                    flipped = true;
                }
            }
            Ok(flipped.then(|| "flipped".to_string()))
        }
        LoroSessionDocMutation::PromoteLocalImageToR2 {
            local_image_id,
            machine_id,
            image_id,
            size_bytes,
            width,
            height,
        } => {
            let entries = roost_read_stored_entries(hub, workspace_id, session_id)?;
            let mut promoted = false;
            for stored in &entries {
                let Some(entry_id) = stored.entry.get("id").and_then(Value::as_str) else {
                    continue;
                };
                let mut probe = stored.entry.clone();
                if backfill::promote_local_image_in_entry(
                    &mut probe,
                    local_image_id,
                    machine_id,
                    image_id,
                    *size_bytes,
                    *width,
                    *height,
                ) && roost_update_entry_by_id_locked(
                    hub,
                    workspace_id,
                    session_id,
                    entry_id,
                    |found| {
                        backfill::promote_local_image_in_entry(
                            found,
                            local_image_id,
                            machine_id,
                            image_id,
                            *size_bytes,
                            *width,
                            *height,
                        )
                    },
                    doc_guard,
                )? {
                    promoted = true;
                }
            }
            Ok(promoted.then(|| "promoted".to_string()))
        }
        LoroSessionDocMutation::UpsertAssistantToolCall {
            assistant_id,
            tool_call_id,
            title,
            status,
            kind,
            raw_input,
            raw_output,
            content,
            meta,
            locations,
            tool_name,
            permission_request,
            now_ms,
        } => {
            let _updated = roost_update_entry_by_id_locked(
                hub,
                workspace_id,
                session_id,
                assistant_id,
                |found| {
                    let Some(obj) = found.as_object_mut() else {
                        return false;
                    };
                    let items_val = obj
                        .entry("items".to_string())
                        .or_insert_with(|| Value::Array(Vec::new()));
                    if !items_val.is_array() {
                        *items_val = Value::Array(Vec::new());
                    }
                    if let Some(items) = items_val.as_array_mut() {
                        let existing_idx = items.iter().rposition(|it| {
                            it.get("type").and_then(Value::as_str) == Some("tool_call")
                                && it.get("toolCallId").and_then(Value::as_str)
                                    == Some(tool_call_id.as_str())
                        });
                        let item_val = match existing_idx {
                            Some(idx) => &mut items[idx],
                            None => {
                                items.push(json!({
                                    "type": "tool_call",
                                    "toolCallId": tool_call_id,
                                    "startedAtMs": now_ms,
                                }));
                                let last_idx = items.len().saturating_sub(1);
                                &mut items[last_idx]
                            }
                        };
                        if let Some(item_obj) = item_val.as_object_mut() {
                            item_obj.insert("status".to_string(), json!(status));
                            if matches!(status.as_str(), "completed" | "failed") {
                                item_obj
                                    .entry("endedAtMs".to_string())
                                    .or_insert_with(|| json!(now_ms));
                            }
                            if let Some(t) = title
                                && !t.is_empty()
                            {
                                item_obj.insert("title".to_string(), json!(t));
                            }
                            if let Some(k) = kind
                                && !k.is_empty()
                            {
                                item_obj.insert("kind".to_string(), json!(k));
                            }
                            if let Some(ri) = raw_input {
                                item_obj.insert("rawInput".to_string(), ri.clone());
                            }
                            if let Some(ro) = raw_output {
                                item_obj.insert("rawOutput".to_string(), ro.clone());
                            }
                            if let Some(ct) = content {
                                item_obj.insert("content".to_string(), ct.clone());
                            }
                            if let Some(incoming_meta) = meta {
                                if let Some(existing_meta) = item_obj.get_mut("_meta") {
                                    merge_json_objects(existing_meta, incoming_meta);
                                } else {
                                    item_obj.insert("_meta".to_string(), incoming_meta.clone());
                                }
                            }
                            if !locations.is_empty() {
                                item_obj.insert("locations".to_string(), json!(locations));
                            }
                            if let Some(tn) = tool_name
                                && !tn.trim().is_empty()
                            {
                                item_obj.insert("toolName".to_string(), json!(tn));
                            }
                            if let Some(pr) = permission_request {
                                let request =
                                    permission_for_write(item_obj.remove("permissionRequest"), pr);
                                item_obj.insert("permissionRequest".to_string(), request);
                            }
                        }
                    }
                    true
                },
                doc_guard,
            )?;
            Ok(None)
        }
        LoroSessionDocMutation::UpsertAssistantPlan {
            assistant_id,
            entries: plan_entries,
        } => {
            let _updated = roost_update_entry_by_id_locked(
                hub,
                workspace_id,
                session_id,
                assistant_id,
                |found| {
                    let Some(obj) = found.as_object_mut() else {
                        return false;
                    };
                    let items_val = obj
                        .entry("items".to_string())
                        .or_insert_with(|| Value::Array(Vec::new()));
                    if !items_val.is_array() {
                        *items_val = Value::Array(Vec::new());
                    }
                    if let Some(items) = items_val.as_array_mut() {
                        let plan_item = json!({
                            "type": "plan",
                            "entries": plan_entries,
                        });
                        if let Some(idx) = items
                            .iter()
                            .rposition(|it| it.get("type").and_then(Value::as_str) == Some("plan"))
                        {
                            items[idx] = plan_item;
                        } else {
                            items.push(plan_item);
                        }
                    }
                    true
                },
                doc_guard,
            )?;
            Ok(None)
        }
        LoroSessionDocMutation::AddAssistantTokenUsage { assistant_id, add } => {
            let _updated = roost_update_entry_by_id_locked(
                hub,
                workspace_id,
                session_id,
                assistant_id,
                |found| {
                    let Some(obj) = found.as_object_mut() else {
                        return false;
                    };
                    let Some(next) =
                        token_usage::add_session_turn_token_usage(obj.get("tokenUsage"), add)
                    else {
                        return false;
                    };
                    obj.insert("tokenUsage".to_string(), next);
                    true
                },
                doc_guard,
            )?;
            Ok(None)
        }
        LoroSessionDocMutation::ApplySubagentEvent {
            assistant_id,
            event,
            now_ms,
        } => {
            let mut entries: Vec<Value> = roost_read_stored_entries(hub, workspace_id, session_id)?
                .into_iter()
                .map(|stored| stored.entry)
                .collect();
            if let Some((target_idx, _)) = subagent_events::apply_subagent_event_to_entries(
                &mut entries,
                assistant_id.as_deref(),
                event,
                *now_ms,
            ) && let Some(target_id) = entries
                .get(target_idx)
                .and_then(|e| e.get("id"))
                .and_then(Value::as_str)
                .map(ToOwned::to_owned)
                && let Some(updated_items) = entries
                    .get(target_idx)
                    .and_then(|e| e.get("items"))
                    .cloned()
            {
                let _updated = roost_update_entry_by_id_locked(
                    hub,
                    workspace_id,
                    session_id,
                    &target_id,
                    |found| {
                        if let Some(obj) = found.as_object_mut() {
                            obj.insert("items".to_string(), updated_items.clone());
                            true
                        } else {
                            false
                        }
                    },
                    doc_guard,
                )?;
            }
            Ok(None)
        }
        LoroSessionDocMutation::FinishAssistantTurn {
            assistant_id,
            ended_at,
            error_text,
        } => {
            let _updated = roost_update_entry_by_id_locked(
                hub,
                workspace_id,
                session_id,
                assistant_id,
                |found| {
                    if let Some(err) = error_text
                        && !err.trim().is_empty()
                    {
                        push_json_separate_text_item(found, "text", err);
                    }
                    if let Some(obj) = found.as_object_mut() {
                        obj.insert("finished".to_string(), json!(true));
                        obj.insert("endedAt".to_string(), json!(ended_at));
                    }
                    true
                },
                doc_guard,
            )?;
            Ok(None)
        }
        LoroSessionDocMutation::PromoteFirstQueuedMessage { .. }
        | LoroSessionDocMutation::EnqueueMqMessage { .. }
        | LoroSessionDocMutation::WithdrawMqMessage { .. } => {
            unreachable!(
                "PromoteFirstQueuedMessage/EnqueueMqMessage/WithdrawMqMessage handled before session_doc_lock"
            )
        }
        LoroSessionDocMutation::AppendUserTurn {
            turn_id,
            user_id,
            author,
            status,
            text,
            items,
            input_config,
            timestamp,
        } => {
            let existing_status = write::append_user_turn_to_roost_locked(
                hub,
                workspace_id,
                session_id,
                turn_id,
                user_id,
                author.as_ref(),
                status,
                text,
                items.as_deref(),
                input_config,
                timestamp,
                None,
                None,
                doc_guard,
            )?;
            Ok(Some(existing_status))
        }
        LoroSessionDocMutation::AppendSignedUserTurn {
            turn_id,
            user_id,
            author,
            status,
            text,
            items,
            input_config,
            timestamp,
            e2ee_intent,
            derived_from,
        } => {
            let existing_status = write::append_user_turn_to_roost_locked(
                hub,
                workspace_id,
                session_id,
                turn_id,
                user_id,
                author.as_ref(),
                status,
                text,
                items.as_deref(),
                input_config,
                timestamp,
                e2ee_intent.as_deref(),
                derived_from.as_ref(),
                doc_guard,
            )?;
            Ok(Some(existing_status))
        }
        LoroSessionDocMutation::AppendInterruptedContinuation {
            interrupted_turn_id,
            continuation_turn_id,
            user_id,
            text,
            timestamp,
        } => retry_roost_locked_write(
            || {
                let entries = roost_read_raw_entries(hub, workspace_id, session_id)?;
                if !entries.iter().any(|e| {
                    e.get("id").and_then(Value::as_str) == Some(continuation_turn_id.as_str())
                }) {
                    let mut map = serde_json::Map::new();
                    map.insert("id".to_string(), json!(continuation_turn_id));
                    map.insert("role".to_string(), json!("user"));
                    map.insert("status".to_string(), json!("pending"));
                    map.insert("finished".to_string(), json!(true));
                    map.insert("read".to_string(), json!(false));
                    map.insert("timestamp".to_string(), json!(timestamp));
                    map.insert("author".to_string(), json!({ "v": 1, "kind": "system" }));
                    map.insert("fileDiff".to_string(), json!([]));
                    if let Some(uid) = user_id {
                        map.insert("userId".to_string(), json!(uid));
                    }
                    let previous = entries
                        .iter()
                        .rev()
                        .find(|e| {
                            e.get("id").and_then(Value::as_str)
                                == Some(interrupted_turn_id.as_str())
                        })
                        .and_then(|e| e.get("inputConfig"));
                    map.insert(
                        "inputConfig".to_string(),
                        continuation_input_config(previous, text),
                    );
                    let mut entry = Value::Object(map);
                    append_json_streaming_text(&mut entry, "text", text);
                    roost_upsert_raw_entry_locked(
                        hub,
                        workspace_id,
                        session_id,
                        &entry,
                        doc_guard,
                    )?;
                }
                Ok(Some(continuation_turn_id.clone()))
            },
            doc_guard,
        ),
        LoroSessionDocMutation::UpsertWorktreeScript { entry, .. } => {
            roost_upsert_raw_entry_locked(hub, workspace_id, session_id, entry, doc_guard)?;
            Ok(None)
        }
        LoroSessionDocMutation::UpsertSystemNotice {
            notice_id, entry, ..
        } => retry_roost_locked_write(
            || {
                let entries = roost_read_raw_entries(hub, workspace_id, session_id)?;
                if !entries.iter().any(|e| {
                    e.get("id")
                        .or_else(|| e.get("lodyTurnId"))
                        .and_then(Value::as_str)
                        == Some(notice_id.as_str())
                }) {
                    roost_upsert_raw_entry_locked(hub, workspace_id, session_id, entry, doc_guard)?;
                }
                Ok(Some(notice_id.clone()))
            },
            doc_guard,
        ),
        LoroSessionDocMutation::UpsertTurnSystemNotice {
            notice_id,
            user_turn_id,
            timestamp,
            name,
            meta,
        } => retry_roost_locked_write(
            || {
                let entries = roost_read_raw_entries(hub, workspace_id, session_id)?;
                if roost_system_notice_exists(&entries, notice_id, user_turn_id.as_deref(), name) {
                    return Ok(None);
                }
                let entry = build_system_notice_json(
                    notice_id,
                    user_turn_id.as_deref(),
                    timestamp,
                    name,
                    meta,
                );
                roost_upsert_raw_entry_locked(hub, workspace_id, session_id, &entry, doc_guard)?;
                Ok(Some(notice_id.clone()))
            },
            doc_guard,
        ),
        LoroSessionDocMutation::UpsertThreadGoal {
            goal,
            target_turn_id,
            fallback_id,
            timestamp,
        } => retry_roost_locked_write(
            || {
                let mut entries = roost_read_raw_entries(hub, workspace_id, session_id)?;
                let changed = apply_upsert_thread_goal_entries(
                    &mut entries,
                    goal,
                    target_turn_id.as_deref(),
                    fallback_id,
                    timestamp,
                );
                for entry in changed {
                    roost_upsert_raw_entry_locked(
                        hub,
                        workspace_id,
                        session_id,
                        &entry,
                        doc_guard,
                    )?;
                }
                Ok(goal
                    .get("threadId")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned))
            },
            doc_guard,
        ),
        LoroSessionDocMutation::ClearThreadGoal {
            thread_id,
            updated_at,
        } => retry_roost_locked_write(
            || {
                let mut entries = roost_read_raw_entries(hub, workspace_id, session_id)?;
                let changed = apply_clear_thread_goal_entries(&mut entries, thread_id, *updated_at);
                let matched = !changed.is_empty();
                for entry in changed {
                    roost_upsert_raw_entry_locked(
                        hub,
                        workspace_id,
                        session_id,
                        &entry,
                        doc_guard,
                    )?;
                }
                Ok(matched.then(|| thread_id.clone()))
            },
            doc_guard,
        ),
        LoroSessionDocMutation::EnsurePreparedHistoryEntries { entries } => {
            retry_roost_locked_write(
                || {
                    let existing = roost_read_raw_entries(hub, workspace_id, session_id)?;
                    let mut last_inserted = None;
                    for entry in entries {
                        let id = entry
                            .get("id")
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .ok_or_else(|| {
                                PortError::new(
                                    PortErrorKind::InvalidInput,
                                    "prepared entry missing id",
                                )
                            })?;
                        if let Some(prior) = existing.iter().rev().find(|e| {
                            e.get("id")
                                .or_else(|| e.get("lodyTurnId"))
                                .and_then(Value::as_str)
                                == Some(id)
                        }) {
                            if prepared_entry_conflicts(prior, entry) {
                                return Err(PortError::new(
                                    PortErrorKind::Conflict,
                                    "Prepared Session Turn identity conflict",
                                ));
                            }
                        } else {
                            roost_upsert_raw_entry_locked(
                                hub,
                                workspace_id,
                                session_id,
                                entry,
                                doc_guard,
                            )?;
                            last_inserted = Some(id.to_string());
                        }
                    }
                    Ok(last_inserted)
                },
                doc_guard,
            )
        }
        // Imports always create Loro histories, in both engines.
        LoroSessionDocMutation::ImportExternalHistory { .. } => Err(PortError::new(
            PortErrorKind::InvalidInput,
            "History import needs a Loro session.",
        )),
    }
}

pub(crate) fn mutate_loro_session_doc(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
    is_roost: bool,
    mutation: &LoroSessionDocMutation,
    replica: Option<&parking_lot::Mutex<Option<LoroDoc>>>,
) -> PortResult<Option<String>> {
    if let LoroSessionDocMutation::PromoteFirstQueuedMessage {
        new_turn_id,
        timestamp,
        now_ms,
    } = mutation
    {
        return queue::promote_first_queued_message(
            hub,
            workspace_id,
            session_id,
            is_roost,
            new_turn_id,
            timestamp,
            *now_ms,
        );
    }
    if let LoroSessionDocMutation::EnqueueMqMessage { item } = mutation {
        return write::commit_mq_enqueue_only(hub, workspace_id, session_id, is_roost, item);
    }
    if let LoroSessionDocMutation::WithdrawMqMessage {
        operation_id,
        turn_id,
    } = mutation
    {
        return write::commit_mq_withdraw_only(
            hub,
            workspace_id,
            session_id,
            is_roost,
            operation_id,
            turn_id,
        );
    }
    let doc_lock = hub.session_doc_lock(workspace_id, session_id);
    let _doc_guard = doc_lock.lock();
    if is_roost {
        return mutate_roost_session_entries_locked(
            hub,
            workspace_id,
            session_id,
            mutation,
            &_doc_guard,
        );
    }
    let key = RoomKey::doc(format!("session-{session_id}"));
    if matches!(
        mutation,
        LoroSessionDocMutation::EnsurePreparedHistoryEntries { .. }
            | LoroSessionDocMutation::ImportExternalHistory { .. }
    ) {
        hub.ensure_room(
            workspace_id,
            &key,
            BTreeMap::from([
                ("history".to_string(), DocRootContainerKind::List),
                ("mq".to_string(), DocRootContainerKind::MovableList),
                ("meta".to_string(), DocRootContainerKind::Map),
            ]),
        )?;
    }
    // Never put a partially written document back on error. A different writer
    // (including sync) may have changed the history between successive chunks.
    let cached = replica.and_then(|slot| slot.lock().take());
    let reusable = replica.filter(|_| {
        matches!(
            mutation,
            LoroSessionDocMutation::AppendAssistantText { .. }
                | LoroSessionDocMutation::AppendAssistantThought { .. }
        ) && hub.encryption_policy(workspace_id) == loro_repo_engine::EncryptionPolicy::Plaintext
    });
    let (room, doc) = if let Some(doc) = cached
        && hub.encryption_policy(workspace_id) == loro_repo_engine::EncryptionPolicy::Plaintext
        && hub.doc_version(workspace_id, &key)?.1 == doc.oplog_vv()
    {
        (key, doc)
    } else {
        load_session_doc(hub, workspace_id, session_id)?
    };
    let before_vv = doc.oplog_vv();
    let history = doc.get_list("history");
    let mut returned_id = None;

    match mutation {
        LoroSessionDocMutation::SetUserTurnStatus {
            turn_id,
            status,
            mark_read,
        } => {
            if let Some(map) = find_history_entry_map(&history, turn_id) {
                map.insert("status", status.as_str())
                    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
                if *mark_read {
                    map.insert("read", true)
                        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
                }
            }
        }
        LoroSessionDocMutation::PromotePendingApplyUserTurn { turn_id } => {
            let mut copies: Vec<(LoroMap, Option<String>)> = Vec::new();
            for idx in 0..history.len() {
                if let Some(ValueOrContainer::Container(c)) = history.get(idx)
                    && let Ok(map) = c.into_map()
                {
                    let entry = loro_to_json(&map.get_deep_value());
                    if entry.get("role").and_then(Value::as_str) == Some("user")
                        && entry.get("id").and_then(Value::as_str) == Some(turn_id.as_str())
                    {
                        let status = entry
                            .get("status")
                            .and_then(Value::as_str)
                            .map(ToOwned::to_owned);
                        copies.push((map, status));
                    }
                }
            }
            let all_requeueable = copies
                .iter()
                .all(|(_, st)| matches!(st.as_deref(), Some("pending_apply" | "pending" | "seen")));
            let canonical_is_pending_apply = copies
                .last()
                .is_some_and(|(_, st)| st.as_deref() == Some("pending_apply"));
            if all_requeueable && canonical_is_pending_apply {
                for (map, st) in copies {
                    if st.as_deref() == Some("pending_apply") {
                        map.insert("status", "pending")
                            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
                        map.insert("read", false)
                            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
                    }
                }
                returned_id = Some("promoted".to_string());
            }
        }
        LoroSessionDocMutation::SetUserTurnStatusIfPendingApply { turn_id, status } => {
            if let Some(map) = find_history_entry_map(&history, turn_id) {
                let entry = loro_to_json(&map.get_deep_value());
                if entry.get("role").and_then(Value::as_str) == Some("user")
                    && entry.get("status").and_then(Value::as_str) == Some("pending_apply")
                {
                    map.insert("status", status.as_str())
                        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
                }
            }
        }
        LoroSessionDocMutation::EnsureAssistantTurn {
            assistant_id,
            user_turn_id,
            timestamp,
            started_at,
            model_info,
        } => {
            if find_history_entry_map(&history, assistant_id).is_none() {
                let map = history
                    .push_container(LoroMap::new())
                    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
                map.insert("id", assistant_id.as_str())
                    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
                map.insert("userTurnId", user_turn_id.as_str())
                    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
                map.insert("role", "assistant")
                    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
                map.insert("timestamp", timestamp.as_str())
                    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
                map.insert("startedAt", *started_at as i64)
                    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
                map.insert("finished", false)
                    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
                map.insert_container("items", LoroList::new())
                    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
                map.insert_container("fileDiff", LoroList::new())
                    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
                if let Some(mi) = model_info {
                    map.insert("modelInfo", json_to_loro_value(mi))
                        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
                }
            }
        }
        LoroSessionDocMutation::AppendAssistantText { assistant_id, text } => {
            if let Some(map) = find_history_entry_map(&history, assistant_id) {
                append_streaming_text_item(&map, "text", text)?;
            }
        }
        LoroSessionDocMutation::AppendAssistantThought { assistant_id, text } => {
            if let Some(map) = find_history_entry_map(&history, assistant_id) {
                append_streaming_text_item(&map, "thought", text)?;
            }
        }
        LoroSessionDocMutation::AppendAssistantItems {
            assistant_id,
            items,
        } => {
            if !items.is_empty()
                && let Some(map) = find_history_entry_map(&history, assistant_id)
            {
                let list = get_or_create_items_list(&map)?;
                for item in items {
                    list.push(json_to_loro_value(item))
                        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
                }
                returned_id = Some("matched".to_string());
            }
        }
        LoroSessionDocMutation::FlipLocalFileToR2 {
            file_id,
            relay_file_id,
            machine_id,
            encryption,
        } => {
            if backfill::flip_local_file_in_loro_history(
                &history,
                file_id,
                relay_file_id,
                machine_id,
                encryption.as_ref(),
            )? {
                returned_id = Some("flipped".to_string());
            }
        }
        LoroSessionDocMutation::PromoteLocalImageToR2 {
            local_image_id,
            machine_id,
            image_id,
            size_bytes,
            width,
            height,
        } => {
            if backfill::promote_local_image_in_loro_doc(
                &doc,
                &history,
                local_image_id,
                machine_id,
                image_id,
                *size_bytes,
                *width,
                *height,
            )? {
                returned_id = Some("promoted".to_string());
            }
        }
        LoroSessionDocMutation::UpsertAssistantToolCall {
            assistant_id,
            tool_call_id,
            title,
            status,
            kind,
            raw_input,
            raw_output,
            content,
            meta,
            locations,
            tool_name,
            permission_request,
            now_ms,
        } => {
            if let Some(map) = find_history_entry_map(&history, assistant_id) {
                let items = get_or_create_items_list(&map)?;
                let mut target_map = None;
                for idx in (0..items.len()).rev() {
                    if let Some(ValueOrContainer::Container(c)) = items.get(idx)
                        && let Ok(im) = c.into_map()
                        && let Some(ValueOrContainer::Value(LoroValue::String(t))) = im.get("type")
                        && t.as_str() == "tool_call"
                        && let Some(ValueOrContainer::Value(LoroValue::String(tcid))) =
                            im.get("toolCallId")
                        && tcid.as_str() == tool_call_id
                    {
                        target_map = Some(im);
                        break;
                    }
                }
                let item_map = match target_map {
                    Some(existing) => existing,
                    None => {
                        let created = items
                            .push_container(LoroMap::new())
                            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
                        created
                            .insert("type", "tool_call")
                            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
                        created
                            .insert("toolCallId", tool_call_id.as_str())
                            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
                        created
                            .insert("startedAtMs", *now_ms as i64)
                            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
                        created
                    }
                };
                item_map
                    .insert("status", status.as_str())
                    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
                if matches!(status.as_str(), "completed" | "failed")
                    && item_map.get("endedAtMs").is_none()
                {
                    item_map
                        .insert("endedAtMs", *now_ms as i64)
                        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
                }
                if let Some(t) = title
                    && !t.is_empty()
                {
                    item_map
                        .insert("title", t.as_str())
                        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
                }
                if let Some(k) = kind
                    && !k.is_empty()
                {
                    item_map
                        .insert("kind", k.as_str())
                        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
                }
                if let Some(ri) = raw_input {
                    item_map
                        .insert("rawInput", json_to_loro_value(ri))
                        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
                }
                if let Some(ro) = raw_output {
                    item_map
                        .insert("rawOutput", json_to_loro_value(ro))
                        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
                }
                if let Some(ct) = content {
                    item_map
                        .insert("content", json_to_loro_value(ct))
                        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
                }
                if let Some(incoming_meta) = meta {
                    let merged = match item_map.get("_meta") {
                        Some(ValueOrContainer::Value(v)) => {
                            let mut existing = loro_to_json(&v);
                            merge_json_objects(&mut existing, incoming_meta);
                            existing
                        }
                        Some(ValueOrContainer::Container(c)) => match c.into_map() {
                            Ok(m) => {
                                let mut existing = loro_to_json(&m.get_deep_value());
                                merge_json_objects(&mut existing, incoming_meta);
                                existing
                            }
                            Err(_) => incoming_meta.clone(),
                        },
                        None => incoming_meta.clone(),
                    };
                    item_map
                        .insert("_meta", json_to_loro_value(&merged))
                        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
                }
                if !locations.is_empty() {
                    item_map
                        .insert(
                            "locations",
                            json_to_loro_value(&Value::Array(locations.clone())),
                        )
                        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
                }
                if let Some(tn) = tool_name
                    && !tn.trim().is_empty()
                {
                    item_map
                        .insert("toolName", tn.as_str())
                        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
                }
                if let Some(pr) = permission_request {
                    let previous = item_map
                        .get("permissionRequest")
                        .map(|value| loro_to_json(&value.get_deep_value()));
                    let request = permission_for_write(previous, pr);
                    item_map
                        .insert("permissionRequest", json_to_loro_value(&request))
                        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
                }
            }
        }
        LoroSessionDocMutation::UpsertAssistantPlan {
            assistant_id,
            entries: plan_entries,
        } => {
            if let Some(map) = find_history_entry_map(&history, assistant_id) {
                let items = get_or_create_items_list(&map)?;
                let mut target_map = None;
                for idx in (0..items.len()).rev() {
                    if let Some(ValueOrContainer::Container(c)) = items.get(idx)
                        && let Ok(im) = c.into_map()
                        && let Some(ValueOrContainer::Value(LoroValue::String(t))) = im.get("type")
                        && t.as_str() == "plan"
                    {
                        target_map = Some(im);
                        break;
                    }
                }
                let plan_map = match target_map {
                    Some(existing) => existing,
                    None => {
                        let created = items
                            .push_container(LoroMap::new())
                            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
                        created
                            .insert("type", "plan")
                            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
                        created
                    }
                };
                plan_map
                    .insert(
                        "entries",
                        json_to_loro_value(&Value::Array(plan_entries.clone())),
                    )
                    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
            }
        }
        LoroSessionDocMutation::AddAssistantTokenUsage { assistant_id, add } => {
            if let Some(map) = find_history_entry_map(&history, assistant_id) {
                let existing = map
                    .get("tokenUsage")
                    .map(|val| loro_to_json(&val.get_deep_value()));
                if let Some(next) =
                    token_usage::add_session_turn_token_usage(existing.as_ref(), add)
                {
                    map.insert("tokenUsage", json_to_loro_value(&next))
                        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
                }
            }
        }
        LoroSessionDocMutation::ApplySubagentEvent {
            assistant_id,
            event,
            now_ms,
        } => {
            let mut entries: Vec<Value> = (0..history.len())
                .filter_map(|idx| history.get(idx))
                .map(|val| loro_to_json(&val.get_deep_value()))
                .collect();
            if let Some((target_idx, item_idx)) = subagent_events::apply_subagent_event_to_entries(
                &mut entries,
                assistant_id.as_deref(),
                event,
                *now_ms,
            ) && let Some(updated_item) = entries
                .get(target_idx)
                .and_then(|e| e.get("items"))
                .and_then(Value::as_array)
                .and_then(|arr| arr.get(item_idx))
                && let Some(ValueOrContainer::Container(c)) = history.get(target_idx)
                && let Ok(map) = c.into_map()
            {
                let items = get_or_create_items_list(&map)?;
                let val = json_to_loro_value(updated_item);
                if item_idx < items.len() {
                    items
                        .delete(item_idx, 1)
                        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
                    items
                        .insert(item_idx, val)
                        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
                } else {
                    items
                        .push(val)
                        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
                }
            }
        }
        LoroSessionDocMutation::SetAssistantAcpTurnId {
            assistant_id,
            acp_turn_id,
        } => {
            if let Some(map) = find_history_entry_map(&history, assistant_id) {
                map.insert("acpTurnId", acp_turn_id.as_str())
                    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
            }
        }
        LoroSessionDocMutation::SetAssistantFileDiff {
            assistant_id,
            file_diff,
        } => {
            file_diff::set_assistant_file_diff_in_loro(&history, assistant_id, file_diff)?;
        }
        LoroSessionDocMutation::ReplaceEditableTail {
            from_turn_id,
            turn_id,
            user_id,
            text,
            input_config,
            timestamp,
            e2ee_intent,
        } => {
            let (start, _) =
                find_history_entry_index_and_map(&history, from_turn_id).ok_or_else(|| {
                    PortError::new(PortErrorKind::Conflict, "the edited turn is gone")
                })?;
            let later_user = (start + 1..history.len()).any(|index| {
                history
                    .get(index)
                    .is_some_and(|entry| loro_to_json(&entry.get_deep_value())["role"] == "user")
            });
            if later_user {
                return Err(PortError::new(
                    PortErrorKind::Conflict,
                    "a newer message arrived during the edit",
                ));
            }
            history
                .delete(start, history.len() - start)
                .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
            write::append_user_turn_to_loro_history(
                &history,
                turn_id,
                user_id,
                None,
                "pending",
                text,
                None,
                input_config,
                timestamp,
                e2ee_intent.as_deref(),
                None,
            )?;
        }
        LoroSessionDocMutation::FinishAssistantTurn {
            assistant_id,
            ended_at,
            error_text,
        } => {
            if let Some(map) = find_history_entry_map(&history, assistant_id) {
                if let Some(err) = error_text
                    && !err.trim().is_empty()
                {
                    push_separate_text_item(&map, "text", err)?;
                }
                map.insert("finished", true)
                    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
                map.insert("endedAt", *ended_at as i64)
                    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
            }
        }
        LoroSessionDocMutation::PromoteFirstQueuedMessage { .. }
        | LoroSessionDocMutation::EnqueueMqMessage { .. }
        | LoroSessionDocMutation::WithdrawMqMessage { .. } => {
            unreachable!(
                "PromoteFirstQueuedMessage/EnqueueMqMessage/WithdrawMqMessage handled above"
            )
        }
        LoroSessionDocMutation::AppendUserTurn {
            turn_id,
            user_id,
            author,
            status,
            text,
            items,
            input_config,
            timestamp,
        } => {
            let (inserted, existing_status) = write::append_user_turn_to_loro_history(
                &history,
                turn_id,
                user_id,
                author.as_ref(),
                status,
                text,
                items.as_deref(),
                input_config,
                timestamp,
                None,
                None,
            )?;
            if !inserted {
                if let Some(slot) = reusable {
                    *slot.lock() = Some(doc);
                }
                return Ok(Some(existing_status));
            }
            returned_id = Some(existing_status);
        }
        LoroSessionDocMutation::AppendSignedUserTurn {
            turn_id,
            user_id,
            author,
            status,
            text,
            items,
            input_config,
            timestamp,
            e2ee_intent,
            derived_from,
        } => {
            let (inserted, existing_status) = write::append_user_turn_to_loro_history(
                &history,
                turn_id,
                user_id,
                author.as_ref(),
                status,
                text,
                items.as_deref(),
                input_config,
                timestamp,
                e2ee_intent.as_deref(),
                derived_from.as_ref(),
            )?;
            if !inserted {
                if let Some(slot) = reusable {
                    *slot.lock() = Some(doc);
                }
                return Ok(Some(existing_status));
            }
            returned_id = Some(existing_status);
        }
        LoroSessionDocMutation::AppendInterruptedContinuation {
            interrupted_turn_id,
            continuation_turn_id,
            user_id,
            text,
            timestamp,
        } => {
            if find_history_entry_map(&history, continuation_turn_id).is_none() {
                let previous = find_history_entry_map(&history, interrupted_turn_id)
                    .map(|m| loro_to_json(&m.get_deep_value()));
                let cfg = continuation_input_config(
                    previous.as_ref().and_then(|entry| entry.get("inputConfig")),
                    text,
                );
                let map = history
                    .push_container(LoroMap::new())
                    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
                map.insert("id", continuation_turn_id.as_str())
                    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
                map.insert("role", "user")
                    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
                map.insert("status", "pending")
                    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
                map.insert("finished", true)
                    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
                map.insert("read", false)
                    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
                map.insert("timestamp", timestamp.as_str())
                    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
                map.insert(
                    "author",
                    json_to_loro_value(&json!({ "v": 1, "kind": "system" })),
                )
                .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
                if let Some(uid) = user_id {
                    map.insert("userId", uid.as_str())
                        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
                }
                map.insert("inputConfig", json_to_loro_value(&cfg))
                    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
                map.insert_container("fileDiff", LoroList::new())
                    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
                append_streaming_text_item(&map, "text", text)?;
                returned_id = Some(continuation_turn_id.clone());
            }
        }
        LoroSessionDocMutation::UpsertWorktreeScript {
            entry,
            before_turn_id,
        } => {
            worktree_script::upsert(&history, entry, before_turn_id.as_deref())?;
        }
        LoroSessionDocMutation::UpsertSystemNotice {
            notice_id,
            entry,
            before_turn_id,
        } => {
            if find_history_entry_map(&history, notice_id).is_none() {
                let insert_idx = before_turn_id
                    .as_deref()
                    .and_then(|target_id| find_history_entry_index_and_map(&history, target_id))
                    .map(|(idx, _)| idx);
                let map = if let Some(idx) = insert_idx {
                    history.insert_container(idx, LoroMap::new())
                } else {
                    history.push_container(LoroMap::new())
                }
                .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
                write_history_entry_map_from_json(&map, entry)?;
            }
            returned_id = Some(notice_id.clone());
        }
        LoroSessionDocMutation::UpsertTurnSystemNotice {
            notice_id,
            user_turn_id,
            timestamp,
            name,
            meta,
        } => {
            let (duplicate, insert_at) = loro_system_notice_duplicate_or_insert_pos(
                &history,
                notice_id,
                user_turn_id.as_deref(),
                name,
            );
            if !duplicate {
                write_loro_system_notice_map(
                    &history,
                    insert_at,
                    notice_id,
                    user_turn_id.as_deref(),
                    timestamp,
                    name,
                    meta,
                )?;
                returned_id = Some(notice_id.clone());
            }
        }
        LoroSessionDocMutation::UpsertThreadGoal {
            goal,
            target_turn_id,
            fallback_id,
            timestamp,
        } => {
            let Some(thread_id) = goal.get("threadId").and_then(Value::as_str) else {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "goal missing threadId",
                ));
            };
            let mut replaced = false;
            let mut target_idx: Option<usize> = None;
            let mut fallback_idx: Option<usize> = None;
            for idx in 0..history.len() {
                if let Some(ValueOrContainer::Container(c)) = history.get(idx)
                    && let Ok(map) = c.into_map()
                {
                    let role = map.get("role").and_then(|v| match v {
                        ValueOrContainer::Value(LoroValue::String(s)) => Some(s.to_string()),
                        _ => None,
                    });
                    if role.as_deref() == Some("assistant") {
                        let entry_id = map.get("id").and_then(|v| match v {
                            ValueOrContainer::Value(LoroValue::String(s)) => Some(s.to_string()),
                            _ => None,
                        });
                        if target_turn_id.is_some()
                            && target_turn_id.as_deref() == entry_id.as_deref()
                        {
                            target_idx = Some(idx);
                        }
                        let finished = matches!(
                            map.get("finished"),
                            Some(ValueOrContainer::Value(LoroValue::Bool(true)))
                        );
                        let has_ended_at = matches!(
                            map.get("endedAt"),
                            Some(ValueOrContainer::Value(
                                LoroValue::I64(_) | LoroValue::Double(_)
                            ))
                        );
                        if !finished && !has_ended_at {
                            fallback_idx = Some(idx);
                        }
                    }
                    // Mutate only goal items in place so sibling LoroText/LoroMap containers
                    // stay intact for in-flight streaming text and tool-call updates.
                    if let Some(ValueOrContainer::Container(ic)) = map.get("items")
                        && let Ok(items_list) = ic.into_list()
                    {
                        let mut ops: Vec<(usize, bool)> = Vec::new();
                        for item_idx in 0..items_list.len() {
                            let item_json = match items_list.get(item_idx) {
                                Some(ValueOrContainer::Value(v)) => loro_to_json(&v),
                                Some(ValueOrContainer::Container(c)) => match c.into_map() {
                                    Ok(item_map) => loro_to_json(&item_map.get_deep_value()),
                                    Err(_) => continue,
                                },
                                None => continue,
                            };
                            if item_json.get("type").and_then(Value::as_str) == Some("goal") {
                                if item_json.get("threadId").and_then(Value::as_str)
                                    == Some(thread_id)
                                {
                                    ops.push((item_idx, true));
                                } else if item_json.get("status").and_then(Value::as_str)
                                    == Some("cleared")
                                {
                                    ops.push((item_idx, false));
                                }
                            }
                        }
                        for (item_idx, is_match) in ops.into_iter().rev() {
                            items_list.delete(item_idx, 1).map_err(|e| {
                                PortError::new(PortErrorKind::Internal, e.to_string())
                            })?;
                            if is_match {
                                items_list
                                    .insert(item_idx, json_to_loro_value(goal))
                                    .map_err(|e| {
                                        PortError::new(PortErrorKind::Internal, e.to_string())
                                    })?;
                                replaced = true;
                            }
                        }
                    }
                }
            }
            if !replaced {
                if let Some(idx) = target_idx.or(fallback_idx)
                    && let Some(ValueOrContainer::Container(c)) = history.get(idx)
                    && let Ok(map) = c.into_map()
                {
                    let list = get_or_create_items_list(&map)?;
                    list.push(json_to_loro_value(goal))
                        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
                } else {
                    let fb = json!({
                        "id": fallback_id,
                        "role": "assistant",
                        "timestamp": timestamp,
                        "finished": true,
                        "fileDiff": [],
                        "items": [goal],
                    });
                    let map = history
                        .push_container(LoroMap::new())
                        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
                    write_history_entry_map_from_json(&map, &fb)?;
                }
            }
            returned_id = Some(thread_id.to_owned());
        }
        LoroSessionDocMutation::ClearThreadGoal {
            thread_id,
            updated_at,
        } => {
            let mut matched = false;
            for idx in 0..history.len() {
                if let Some(ValueOrContainer::Container(c)) = history.get(idx)
                    && let Ok(map) = c.into_map()
                    && let Some(ValueOrContainer::Container(ic)) = map.get("items")
                    && let Ok(items_list) = ic.into_list()
                {
                    let mut to_replace: Vec<(usize, Value)> = Vec::new();
                    for item_idx in 0..items_list.len() {
                        match items_list.get(item_idx) {
                            Some(ValueOrContainer::Container(c)) => {
                                if let Ok(item_map) = c.into_map() {
                                    let item_json = loro_to_json(&item_map.get_deep_value());
                                    if item_json.get("type").and_then(Value::as_str) == Some("goal")
                                        && item_json.get("threadId").and_then(Value::as_str)
                                            == Some(thread_id)
                                        && item_json.get("status").and_then(Value::as_str)
                                            != Some("cleared")
                                    {
                                        item_map.insert("status", "cleared").map_err(|e| {
                                            PortError::new(PortErrorKind::Internal, e.to_string())
                                        })?;
                                        item_map.insert("updatedAt", *updated_at as f64).map_err(
                                            |e| {
                                                PortError::new(
                                                    PortErrorKind::Internal,
                                                    e.to_string(),
                                                )
                                            },
                                        )?;
                                        matched = true;
                                    }
                                }
                            }
                            Some(ValueOrContainer::Value(v)) => {
                                let mut item_json = loro_to_json(&v);
                                if item_json.get("type").and_then(Value::as_str) == Some("goal")
                                    && item_json.get("threadId").and_then(Value::as_str)
                                        == Some(thread_id)
                                    && item_json.get("status").and_then(Value::as_str)
                                        != Some("cleared")
                                    && let Some(obj) = item_json.as_object_mut()
                                {
                                    obj.insert("status".to_owned(), json!("cleared"));
                                    obj.insert("updatedAt".to_owned(), json!(updated_at));
                                    to_replace.push((item_idx, item_json));
                                }
                            }
                            None => {}
                        }
                    }
                    for (item_idx, updated) in to_replace.into_iter().rev() {
                        items_list
                            .delete(item_idx, 1)
                            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
                        items_list
                            .insert(item_idx, json_to_loro_value(&updated))
                            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
                        matched = true;
                    }
                }
            }
            if matched {
                returned_id = Some(thread_id.clone());
            }
        }
        LoroSessionDocMutation::EnsurePreparedHistoryEntries { entries } => {
            for entry in entries {
                let id = entry
                    .get("id")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| {
                        PortError::new(PortErrorKind::InvalidInput, "prepared entry missing id")
                    })?;
                if let Some(existing) = find_history_entry_map(&history, id) {
                    let stored = loro_to_json(&existing.get_deep_value());
                    if prepared_entry_conflicts(&stored, entry) {
                        return Err(PortError::new(
                            PortErrorKind::Conflict,
                            "Prepared Session Turn identity conflict",
                        ));
                    }
                } else {
                    let map = history
                        .push_container(LoroMap::new())
                        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
                    write_history_entry_map_from_json(&map, entry)?;
                    returned_id = Some(id.to_string());
                }
            }
        }
        LoroSessionDocMutation::ImportExternalHistory {
            expected_turns,
            replace,
            turns,
            cursor,
            runtime_config,
        } => {
            external_history::write(
                &doc,
                *expected_turns,
                *replace,
                turns,
                cursor,
                runtime_config.as_ref(),
            )?;
        }
    }

    commit_session_doc_delta(hub, workspace_id, &room, &doc, &before_vv)?;
    if let Some(slot) = reusable {
        *slot.lock() = Some(doc);
    }
    Ok(returned_id)
}

pub(crate) fn discard_legacy_machine_flock_session_commands(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    machine_id: &str,
) -> PortResult<usize> {
    let machine_flock_id = format!("{}:mf:{machine_id}", workspace_id.0);
    let machine_flock = RoomKey::flock(machine_flock_id);
    let meta_room = RoomKey::meta();
    let mut discarded_flock_rows = 0usize;

    for cmd_kind in ["archiveSession", "deleteSession"] {
        let rows = hub.flock_scan_prefix(workspace_id, &machine_flock, &["cmd", cmd_kind])?;
        for (key, _) in rows {
            if key.len() == 3 && !key[2].trim().is_empty() {
                let sid = &key[2];
                let res = hub.flock_delete(workspace_id, &machine_flock, &["cmd", cmd_kind, sid]);
                if res.is_ok() {
                    discarded_flock_rows += 1;
                }
                lody_telemetry::ResultObserveExt::log_warn_if_err(
                    res,
                    "engine.legacy_session_command_clear",
                );
            }
        }
    }

    let machine_room_id = format!("machine-{machine_id}");
    for legacy_field in ["needToArchiveSessions", "needToDeleteSessions"] {
        if let Ok(Some(val)) = hub.flock_get_optional(
            workspace_id,
            &meta_room,
            &["m", &machine_room_id, legacy_field],
        ) && val.as_object().is_some_and(|obj| !obj.is_empty())
        {
            lody_telemetry::ResultObserveExt::log_warn_if_err(
                hub.flock_put(
                    workspace_id,
                    &meta_room,
                    &["m", &machine_room_id, legacy_field],
                    &json!({}),
                ),
                "engine.legacy_machine_meta_queue_clear",
            );
        }
    }

    Ok(discarded_flock_rows)
}

pub(crate) fn drain_machine_flock_session_commands(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    machine_id: &str,
) -> PortResult<Vec<MachineFlockSessionCommand>> {
    discard_legacy_machine_flock_session_commands(hub, workspace_id, machine_id)
        .map(|_count| Vec::new())
}

pub(crate) fn encode_session_presence(
    machine_id: &str,
    instance_id: &str,
    session_id: &str,
    status: Option<&Value>,
    now_ms: u64,
) -> PortResult<Option<String>> {
    let store = EphemeralStore::new(LODY_PRESENCE_TTL_MS);
    let key = format!(
        "session:{}:{}",
        encode_uri_component(session_id),
        encode_uri_component(instance_id),
    );
    match status {
        Some(status_val) => {
            let mut state = HashMap::new();
            state.insert("kind".to_string(), LoroValue::String("session".into()));
            state.insert(
                "sessionId".to_string(),
                LoroValue::String(session_id.to_string().into()),
            );
            state.insert(
                "machineId".to_string(),
                LoroValue::String(machine_id.to_string().into()),
            );
            state.insert(
                "instanceId".to_string(),
                LoroValue::String(instance_id.to_string().into()),
            );
            state.insert("status".to_string(), json_to_loro_value(status_val));
            state.insert("updatedAt".to_string(), LoroValue::Double(now_ms as f64));
            store.set(&key, LoroValue::Map(state.into()));
            let bytes = store.encode(&key);
            Ok(Some(STANDARD.encode(bytes)))
        }
        None => {
            store.delete(&key);
            let bytes = store.encode(&key);
            Ok(Some(STANDARD.encode(bytes)))
        }
    }
}

fn apply_upsert_thread_goal_entries(
    entries: &mut [Value],
    goal: &Value,
    target_turn_id: Option<&str>,
    fallback_id: &str,
    timestamp: &str,
) -> Vec<Value> {
    let Some(thread_id) = goal.get("threadId").and_then(Value::as_str) else {
        return Vec::new();
    };
    let mut replaced = false;
    let mut changed = Vec::new();
    for entry in entries.iter_mut() {
        let Some(items) = entry.get_mut("items").and_then(Value::as_array_mut) else {
            continue;
        };
        let mut entry_changed = false;
        let mut next_items = Vec::with_capacity(items.len());
        for item in items.iter() {
            if item.get("type").and_then(Value::as_str) == Some("goal") {
                if item.get("threadId").and_then(Value::as_str) == Some(thread_id) {
                    next_items.push(goal.clone());
                    replaced = true;
                    entry_changed = true;
                    continue;
                }
                if item.get("status").and_then(Value::as_str) == Some("cleared") {
                    entry_changed = true;
                    continue;
                }
            }
            next_items.push(item.clone());
        }
        if entry_changed {
            *items = next_items;
            changed.push(entry.clone());
        }
    }
    if !replaced {
        let target_idx = target_turn_id
            .and_then(|tid| {
                entries.iter().position(|e| {
                    e.get("role").and_then(Value::as_str) == Some("assistant")
                        && e.get("id").and_then(Value::as_str) == Some(tid)
                })
            })
            .or_else(|| {
                entries.iter().rposition(|e| {
                    e.get("role").and_then(Value::as_str) == Some("assistant")
                        && e.get("finished").and_then(Value::as_bool) != Some(true)
                        && !e.get("endedAt").is_some_and(Value::is_number)
                })
            });
        if let Some(idx) = target_idx {
            let entry = &mut entries[idx];
            if let Some(obj) = entry.as_object_mut() {
                let items = obj
                    .entry("items".to_owned())
                    .or_insert_with(|| Value::Array(Vec::new()));
                if let Some(arr) = items.as_array_mut() {
                    arr.push(goal.clone());
                } else {
                    *items = Value::Array(vec![goal.clone()]);
                }
            }
            changed.push(entry.clone());
        } else {
            changed.push(json!({
                "id": fallback_id,
                "role": "assistant",
                "timestamp": timestamp,
                "finished": true,
                "fileDiff": [],
                "items": [goal],
            }));
        }
    }
    changed
}

fn apply_clear_thread_goal_entries(
    entries: &mut [Value],
    thread_id: &str,
    updated_at: u64,
) -> Vec<Value> {
    let mut changed = Vec::new();
    for entry in entries.iter_mut() {
        let Some(items) = entry.get_mut("items").and_then(Value::as_array_mut) else {
            continue;
        };
        let mut entry_changed = false;
        for item in items.iter_mut() {
            if item.get("type").and_then(Value::as_str) == Some("goal")
                && item.get("threadId").and_then(Value::as_str) == Some(thread_id)
                && item.get("status").and_then(Value::as_str) != Some("cleared")
                && let Some(obj) = item.as_object_mut()
            {
                obj.insert("status".to_owned(), json!("cleared"));
                obj.insert("updatedAt".to_owned(), json!(updated_at));
                entry_changed = true;
            }
        }
        if entry_changed {
            changed.push(entry.clone());
        }
    }
    changed
}

#[cfg(test)]
mod goal_tests;
#[cfg(test)]
mod tests;
