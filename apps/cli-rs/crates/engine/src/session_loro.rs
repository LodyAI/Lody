use crate::hub::{LoroEngineHub, map_v2_err, value_to_wire, wire_to_value};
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
use loro_repo_engine::{
    ClientRequest, DocRootContainerKind, RepoError, RoomKey, RoomKind, RoostWriteOp, RpcResult,
};
use loro_repo_types::{ListFieldSpec, RoostQuery, WirePath};
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::PathBuf;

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

fn non_empty_trimmed_str(value: Option<&Value>) -> Option<String> {
    value
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
}

fn parse_meta_session_info(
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
    let repo_full_name = non_empty_trimmed_str(fields.get("repoFullName").or_else(|| {
        project_obj.and_then(|p| {
            p.get("repoFullName")
                .or_else(|| p.get("githubRepoFullName"))
        })
    }));
    let acp_session_id = non_empty_trimmed_str(fields.get("acpSessionId"));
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
    let meta_room = RoomKey::meta();
    hub.ensure_room(workspace_id, &meta_room, BTreeMap::new())?;
    let existence_rows = hub.flock_scan_prefix(workspace_id, &meta_room, &["e"])?;
    let mut active_rooms: std::collections::BTreeSet<String> = std::collections::BTreeSet::new();
    for (key, val) in existence_rows {
        if key.len() == 2 && key[1].starts_with("session-") && val.as_bool() == Some(true) {
            active_rooms.insert(key[1].clone());
        }
    }
    if active_rooms.is_empty() {
        return Ok(Vec::new());
    }

    let meta_rows = hub.flock_scan_prefix(workspace_id, &meta_room, &["m"])?;
    let mut grouped: BTreeMap<String, serde_json::Map<String, Value>> = BTreeMap::new();
    for room_id in &active_rooms {
        grouped.insert(room_id.clone(), serde_json::Map::new());
    }
    for (key, val) in meta_rows {
        if key.len() < 2 || !active_rooms.contains(&key[1]) {
            continue;
        }
        let fields = grouped.entry(key[1].clone()).or_default();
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

    Ok(grouped
        .into_iter()
        .filter_map(|(room_id, fields)| {
            room_id
                .strip_prefix("session-")
                .map(|sid| (sid.to_string(), fields))
        })
        .collect())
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
        return hub.flock_delete(workspace_id, &meta_room, &["e", &room_id]);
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

pub(crate) fn list_machine_sessions_needing_dispatch(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    machine_id: &str,
) -> PortResult<Vec<LoroMetaSessionInfo>> {
    let mut out = Vec::new();
    for (session_id, fields) in list_session_meta_fields(hub, workspace_id)? {
        let info = parse_meta_session_info(&session_id, &fields);
        if info.machine_id != machine_id {
            continue;
        }
        out.push(info);
    }
    Ok(out)
}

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

pub(crate) struct RoostStoredEntry {
    pub(crate) roost_turn_id: String,
    pub(crate) next_seq: u64,
    pub(crate) sealed: bool,
    pub(crate) entry: Value,
}

pub(super) const ROOST_READ_PAGE_LIMIT: usize = 256;

pub(super) fn roost_read_query(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    room: &RoomKey,
    query: RoostQuery,
) -> PortResult<Option<Value>> {
    match hub.engine().execute(ClientRequest::RoostRead {
        namespace: workspace_id.0.clone(),
        room: room.clone(),
        query,
    }) {
        Ok(RpcResult::DocSnapshot { value, .. }) => {
            let val = wire_to_value(&value)?;
            Ok(Some(val.get("data").cloned().unwrap_or(val)))
        }
        Ok(_) => Ok(None),
        Err(RepoError::RoomNotFound(_)) => Ok(None),
        Err(err) => Err(map_v2_err(err)),
    }
}

pub(super) fn roost_read_turn_batch(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    room: &RoomKey,
    turn_ids: &[String],
    out: &mut Vec<RoostStoredEntry>,
) -> PortResult<()> {
    if turn_ids.is_empty() {
        return Ok(());
    }
    let snapshot = match roost_read_query(
        hub,
        workspace_id,
        room,
        RoostQuery::Turns {
            turn_ids: turn_ids.to_vec(),
        },
    ) {
        Ok(Some(v)) => v,
        Ok(None) => return Ok(()),
        Err(err) if turn_ids.len() > 1 && err.kind == PortErrorKind::InvalidInput => {
            let mid = turn_ids.len() / 2;
            roost_read_turn_batch(hub, workspace_id, room, &turn_ids[..mid], out)?;
            roost_read_turn_batch(hub, workspace_id, room, &turn_ids[mid..], out)?;
            return Ok(());
        }
        Err(err) => return Err(err),
    };
    let Some(items) = snapshot.get("turns").and_then(Value::as_array) else {
        return Ok(());
    };
    for item in items {
        let Some(turn) = item.get("turn").filter(|t| t.is_object()) else {
            continue;
        };
        let roost_turn_id = turn
            .get("turn_id")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let next_seq = turn
            .get("next_seq")
            .and_then(|v| {
                v.as_u64()
                    .or_else(|| v.as_str().and_then(|s| s.parse::<u64>().ok()))
            })
            .unwrap_or(1);
        let sealed = turn.get("sealed").and_then(Value::as_bool).unwrap_or(false);
        let parsed_content;
        let content = if let Some(raw_json) = turn.get("content_json").and_then(Value::as_str) {
            let Ok(val) = serde_json::from_str::<Value>(raw_json) else {
                continue;
            };
            parsed_content = val;
            Some(&parsed_content)
        } else {
            turn.get("content")
        };
        if let Some(content) = content {
            if let Some(raw_entry) = content.get("rawEntry") {
                out.push(RoostStoredEntry {
                    roost_turn_id,
                    next_seq,
                    sealed,
                    entry: raw_entry.clone(),
                });
            } else if (content.get("id").is_some() && content.get("role").is_some())
                || content.get("lodyTurnId").is_some()
            {
                out.push(RoostStoredEntry {
                    roost_turn_id,
                    next_seq,
                    sealed,
                    entry: content.clone(),
                });
            }
        }
    }
    Ok(())
}

pub(crate) fn roost_read_stored_entries(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
) -> PortResult<Vec<RoostStoredEntry>> {
    let room = RoomKey::new(RoomKind::RoostStream, format!("session-{session_id}"));
    let mut before: Option<String> = None;
    let mut turn_ids: Vec<String> = Vec::new();
    loop {
        let Some(snapshot) = roost_read_query(
            hub,
            workspace_id,
            &room,
            RoostQuery::Headers {
                before: before.clone(),
                after: None,
                limit: ROOST_READ_PAGE_LIMIT,
            },
        )?
        else {
            return Ok(Vec::new());
        };
        let Some(headers) = snapshot.get("headers").and_then(Value::as_array) else {
            break;
        };
        if headers.is_empty() {
            break;
        }
        let mut last_id: Option<String> = None;
        for item in headers {
            if let Some(id) = item
                .get("header")
                .and_then(|h| h.get("turn_id"))
                .or_else(|| item.get("turn_id"))
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            {
                let id_owned = id.to_string();
                last_id = Some(id_owned.clone());
                turn_ids.push(id_owned);
            }
        }
        if headers.len() < ROOST_READ_PAGE_LIMIT {
            break;
        }
        match last_id {
            Some(next_before) if before.as_deref() != Some(next_before.as_str()) => {
                before = Some(next_before);
            }
            _ => break,
        }
    }
    if turn_ids.is_empty() {
        return Ok(Vec::new());
    }
    turn_ids.reverse();

    let mut stored = Vec::with_capacity(turn_ids.len());
    for chunk in turn_ids.chunks(ROOST_READ_PAGE_LIMIT) {
        roost_read_turn_batch(hub, workspace_id, &room, chunk, &mut stored)?;
    }
    Ok(stored)
}

pub(crate) fn roost_read_raw_entries(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
) -> PortResult<Vec<Value>> {
    Ok(roost_read_stored_entries(hub, workspace_id, session_id)?
        .into_iter()
        .map(|s| s.entry)
        .collect())
}

pub(crate) fn roost_read_raw_entry_records(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
) -> PortResult<Vec<lody_ports::RoostRawEntryRecord>> {
    Ok(roost_read_stored_entries(hub, workspace_id, session_id)?
        .into_iter()
        .map(|s| lody_ports::RoostRawEntryRecord {
            roost_turn_id: s.roost_turn_id,
            entry: s.entry,
        })
        .collect())
}

pub(crate) enum RoostExportRead {
    Entries(Vec<Value>),
    Gap { reason: String },
}

enum RoostExportQueryError {
    RoomNotFound,
    InvalidInput(String),
    Reason(String),
}

impl RoostExportQueryError {
    fn into_reason(self, not_found_reason: &str) -> String {
        match self {
            Self::RoomNotFound => not_found_reason.to_string(),
            Self::InvalidInput(msg) | Self::Reason(msg) => msg,
        }
    }
}

fn roost_export_query(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    room: &RoomKey,
    query: RoostQuery,
) -> Result<Value, RoostExportQueryError> {
    match hub.engine().execute(ClientRequest::RoostRead {
        namespace: workspace_id.0.clone(),
        room: room.clone(),
        query,
    }) {
        Ok(RpcResult::DocSnapshot { value, .. }) => {
            let val = wire_to_value(&value)
                .map_err(|e| RoostExportQueryError::Reason(e.message().to_string()))?;
            Ok(val.get("data").cloned().unwrap_or(val))
        }
        Ok(_) => Err(RoostExportQueryError::Reason(
            "unexpected rpc result while reading Roost stream".to_string(),
        )),
        Err(RepoError::RoomNotFound(_)) => Err(RoostExportQueryError::RoomNotFound),
        Err(err) => {
            let mapped = map_v2_err(err);
            if mapped.kind == PortErrorKind::InvalidInput {
                Err(RoostExportQueryError::InvalidInput(
                    mapped.message().to_string(),
                ))
            } else {
                Err(RoostExportQueryError::Reason(mapped.message().to_string()))
            }
        }
    }
}

fn read_roost_export_cursor(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    room: &RoomKey,
) -> Result<String, RoostExportQueryError> {
    let data = roost_export_query(hub, workspace_id, room, RoostQuery::Changes)?;
    let Some(cursor) = data.get("cursor").and_then(Value::as_str) else {
        return Err(RoostExportQueryError::Reason(
            "Malformed Roost changes response missing cursor".to_string(),
        ));
    };
    if cursor.is_empty() {
        return Err(RoostExportQueryError::Reason(
            "Malformed Roost changes response with empty cursor".to_string(),
        ));
    }
    Ok(cursor.to_string())
}

fn verify_empty_roost_stream_has_no_pending_or_rejected_events(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    room: &RoomKey,
) -> Result<(), String> {
    let mut after = "0".to_string();
    loop {
        let data = roost_export_query(
            hub,
            workspace_id,
            room,
            RoostQuery::Events {
                after: after.clone(),
                limit: ROOST_READ_PAGE_LIMIT,
            },
        )
        .map_err(|e| e.into_reason("Roost conversation stream became unavailable"))?;
        let Some(events) = data.get("events").and_then(Value::as_array) else {
            return Err("Malformed Roost events response".to_string());
        };
        for ev in events {
            let kind = ev.pointer("/change/kind").and_then(Value::as_str);
            if !matches!(kind, Some("index_changed")) {
                return Err(
                    "Roost stream has events or rejected writes without complete turn headers"
                        .to_string(),
                );
            }
        }
        if data.get("has_more").and_then(Value::as_bool) != Some(true) {
            return Ok(());
        }
        let Some(next) = data
            .get("next_cursor")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty() && *s != after.as_str())
        else {
            return Err("Roost events pagination stalled without advancing cursor".to_string());
        };
        after = next.to_string();
    }
}

pub(crate) fn extract_roost_export_entry(expected_id: &str, item: &Value) -> Result<Value, String> {
    let status = item.get("status").and_then(Value::as_str);
    if status != Some("found") {
        return Err(format!(
            "Roost turn {expected_id} is {} and cannot be exported completely",
            status.unwrap_or("malformed")
        ));
    }
    let Some(turn) = item.get("turn").filter(|t| t.is_object()) else {
        return Err(format!("Roost turn {expected_id} is missing turn payload"));
    };
    if turn.get("turn_id").and_then(Value::as_str) != Some(expected_id) {
        return Err(format!("Roost turn response id mismatch for {expected_id}"));
    }
    let parsed_content;
    let content = if let Some(raw_json_val) = turn.get("content_json") {
        let Some(raw_json) = raw_json_val.as_str() else {
            return Err(format!(
                "Roost turn {expected_id} has non-string content_json"
            ));
        };
        parsed_content = serde_json::from_str::<Value>(raw_json)
            .map_err(|e| format!("Roost turn {expected_id} has corrupted content_json: {e}"))?;
        &parsed_content
    } else if let Some(direct) = turn.get("content") {
        direct
    } else {
        return Err(format!("Roost turn {expected_id} is missing content"));
    };

    let entry = if let Some(raw_entry) = content.get("rawEntry") {
        if !raw_entry.is_object() {
            return Err(format!("Roost turn {expected_id} has non-object rawEntry"));
        }
        raw_entry.clone()
    } else if content.get("lodyHistory").is_some() {
        return Err(format!(
            "Roost turn {expected_id} uses lodyHistory envelope which cannot be projected by Rust export"
        ));
    } else if content.is_object() && content.get("id").is_some() && content.get("role").is_some() {
        content.clone()
    } else {
        return Err(format!(
            "Roost turn {expected_id} has unrecognized content payload"
        ));
    };

    let has_id = entry
        .get("id")
        .and_then(Value::as_str)
        .is_some_and(|s| !s.trim().is_empty());
    if !has_id {
        return Err(format!(
            "Roost turn {expected_id} entry is missing a non-empty id"
        ));
    }
    if !matches!(
        entry.get("role").and_then(Value::as_str),
        Some("user" | "assistant" | "system")
    ) {
        return Err(format!(
            "Roost turn {expected_id} entry is missing a valid role"
        ));
    }
    if !entry.get("timestamp").is_some_and(Value::is_string) {
        return Err(format!(
            "Roost turn {expected_id} entry is missing a string timestamp"
        ));
    }
    Ok(entry)
}

fn read_roost_export_turn_batch(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    room: &RoomKey,
    turn_ids: &[String],
    out: &mut Vec<Value>,
) -> Result<(), String> {
    if turn_ids.is_empty() {
        return Ok(());
    }
    let snapshot = match roost_export_query(
        hub,
        workspace_id,
        room,
        RoostQuery::Turns {
            turn_ids: turn_ids.to_vec(),
        },
    ) {
        Ok(v) => v,
        Err(RoostExportQueryError::InvalidInput(_)) if turn_ids.len() > 1 => {
            let mid = turn_ids.len() / 2;
            read_roost_export_turn_batch(hub, workspace_id, room, &turn_ids[..mid], out)?;
            read_roost_export_turn_batch(hub, workspace_id, room, &turn_ids[mid..], out)?;
            return Ok(());
        }
        Err(err) => {
            return Err(err.into_reason("Roost conversation stream became unavailable"));
        }
    };
    let Some(items) = snapshot.get("turns").and_then(Value::as_array) else {
        return Err("Malformed Roost turns response".to_string());
    };
    if items.len() != turn_ids.len() {
        return Err(format!(
            "Roost turns response length mismatch: expected {}, got {}",
            turn_ids.len(),
            items.len()
        ));
    }
    for (expected_id, item) in turn_ids.iter().zip(items.iter()) {
        out.push(extract_roost_export_entry(expected_id, item)?);
    }
    Ok(())
}

pub(crate) fn roost_export_visible_entries(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
) -> RoostExportRead {
    const MAX_ATTEMPTS: usize = 3;
    let room = RoomKey::new(RoomKind::RoostStream, format!("session-{session_id}"));

    for attempt in 0..MAX_ATTEMPTS {
        let cursor_before = match read_roost_export_cursor(hub, workspace_id, &room) {
            Ok(cursor) => cursor,
            Err(err) => {
                return RoostExportRead::Gap {
                    reason: err.into_reason("Roost conversation stream does not exist"),
                };
            }
        };

        let mut before: Option<String> = None;
        let mut turn_ids: Vec<String> = Vec::new();
        let mut seen_turn_ids: HashSet<String> = HashSet::new();

        loop {
            let snapshot = match roost_export_query(
                hub,
                workspace_id,
                &room,
                RoostQuery::Headers {
                    before: before.clone(),
                    after: None,
                    limit: ROOST_READ_PAGE_LIMIT,
                },
            ) {
                Ok(v) => v,
                Err(err) => {
                    let not_found_msg = if before.is_none() {
                        "Roost conversation stream does not exist"
                    } else {
                        "Roost conversation stream became unavailable while paging headers"
                    };
                    return RoostExportRead::Gap {
                        reason: err.into_reason(not_found_msg),
                    };
                }
            };
            let Some(headers) = snapshot.get("headers").and_then(Value::as_array) else {
                return RoostExportRead::Gap {
                    reason: "Malformed Roost headers response".to_string(),
                };
            };
            if headers.is_empty() {
                if before.is_none()
                    && cursor_before != "0"
                    && let Err(reason) = verify_empty_roost_stream_has_no_pending_or_rejected_events(
                        hub,
                        workspace_id,
                        &room,
                    )
                {
                    return RoostExportRead::Gap { reason };
                }
                break;
            }
            let mut last_id: Option<String> = None;
            for item in headers {
                let status = item.get("status").and_then(Value::as_str);
                if status != Some("found") {
                    return RoostExportRead::Gap {
                        reason: format!(
                            "Roost turn header is unavailable or incomplete (status: {})",
                            status.unwrap_or("malformed")
                        ),
                    };
                }
                let Some(turn_id) = item
                    .get("header")
                    .and_then(|h| h.get("turn_id"))
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                else {
                    return RoostExportRead::Gap {
                        reason: "Malformed Roost turn header missing turn_id".to_string(),
                    };
                };
                if !seen_turn_ids.insert(turn_id.to_string()) {
                    return RoostExportRead::Gap {
                        reason: format!(
                            "Duplicate Roost turn header encountered while paging ({turn_id})"
                        ),
                    };
                }
                last_id = Some(turn_id.to_string());
                turn_ids.push(turn_id.to_string());
            }
            if headers.len() < ROOST_READ_PAGE_LIMIT {
                break;
            }
            match last_id {
                Some(next_before) if before.as_deref() != Some(next_before.as_str()) => {
                    before = Some(next_before);
                }
                _ => {
                    return RoostExportRead::Gap {
                        reason: "Roost header pagination stalled without advancing cursor"
                            .to_string(),
                    };
                }
            }
        }

        let mut entries = Vec::with_capacity(turn_ids.len());
        if !turn_ids.is_empty() {
            turn_ids.reverse();
            for chunk in turn_ids.chunks(ROOST_READ_PAGE_LIMIT) {
                if let Err(reason) =
                    read_roost_export_turn_batch(hub, workspace_id, &room, chunk, &mut entries)
                {
                    return RoostExportRead::Gap { reason };
                }
            }
        }

        match read_roost_export_cursor(hub, workspace_id, &room) {
            Ok(cursor_after) if cursor_after == cursor_before => {
                return RoostExportRead::Entries(entries);
            }
            Ok(_) if attempt + 1 < MAX_ATTEMPTS => continue,
            Ok(_) => {
                return RoostExportRead::Gap {
                    reason: "Roost conversation changed concurrently while exporting".to_string(),
                };
            }
            Err(err) => {
                return RoostExportRead::Gap {
                    reason: err.into_reason("Roost conversation stream became unavailable"),
                };
            }
        }
    }

    RoostExportRead::Gap {
        reason: "Roost conversation changed concurrently while exporting".to_string(),
    }
}

fn roost_append_raw_entry_with_seal(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
    entry: &Value,
    seal: bool,
) -> PortResult<RoostStoredEntry> {
    let room = RoomKey::new(RoomKind::RoostStream, format!("session-{session_id}"));
    hub.ensure_room(workspace_id, &room, BTreeMap::new())?;
    let seed = hub.roost_writer_seed_b64().to_string();
    let create_key = entry
        .get("id")
        .or_else(|| entry.get("lodyTurnId"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| STANDARD.encode(s.as_bytes()));
    let content = json!({ "rawEntry": entry });
    let res = hub.execute(ClientRequest::RoostCreateTurn {
        namespace: workspace_id.0.clone(),
        room: room.clone(),
        writer_seed_b64: seed.clone(),
        create_key_b64: create_key,
        content: value_to_wire(&content)?,
        writer: None,
    })?;
    let RpcResult::RoostTurn {
        turn_id_hex,
        mut next_seq,
        ..
    } = res
    else {
        return Err(PortError::new(
            PortErrorKind::Internal,
            "unexpected rpc result for roost_create_turn",
        ));
    };
    let mut sealed = false;
    if seal
        && let Ok(RpcResult::RoostTurn {
            next_seq: sealed_seq,
            ..
        }) = hub.execute(ClientRequest::RoostSealTurn {
            namespace: workspace_id.0.clone(),
            room,
            writer_seed_b64: seed,
            turn_id_hex: turn_id_hex.clone(),
            expected_next_seq: next_seq,
            writer: None,
        })
    {
        next_seq = sealed_seq;
        sealed = true;
    }
    Ok(RoostStoredEntry {
        roost_turn_id: turn_id_hex,
        next_seq,
        sealed,
        entry: entry.clone(),
    })
}

pub(crate) fn roost_append_raw_entry(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
    entry: &Value,
) -> PortResult<()> {
    drop(roost_append_raw_entry_with_seal(
        hub,
        workspace_id,
        session_id,
        entry,
        false,
    )?);
    Ok(())
}

fn roost_edit_stored_raw_entry(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
    roost_turn_id: &str,
    expected_next_seq: u64,
    entry: &Value,
) -> PortResult<u64> {
    let room = RoomKey::new(RoomKind::RoostStream, format!("session-{session_id}"));
    let seed = hub.roost_writer_seed_b64().to_string();
    let ops = vec![RoostWriteOp::Set {
        path: vec!["rawEntry".to_string()],
        value: value_to_wire(entry)?,
    }];
    let res = hub.execute(ClientRequest::RoostEditTurn {
        namespace: workspace_id.0.clone(),
        room,
        writer_seed_b64: seed,
        turn_id_hex: roost_turn_id.to_string(),
        expected_next_seq,
        ops,
        writer: None,
    })?;
    Ok(match res {
        RpcResult::RoostTurn { next_seq, .. } => next_seq,
        _ => expected_next_seq,
    })
}

pub(crate) fn roost_upsert_raw_entry_with_seal(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
    entry: &Value,
    seal: bool,
) -> PortResult<RoostStoredEntry> {
    let target_id = entry
        .get("id")
        .or_else(|| entry.get("lodyTurnId"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    if let Some(tid) = target_id {
        let existing = roost_read_stored_entries(hub, workspace_id, session_id)?;
        if let Some(found) = existing.into_iter().rev().find(|s| {
            s.entry
                .get("id")
                .or_else(|| s.entry.get("lodyTurnId"))
                .and_then(Value::as_str)
                == Some(tid)
        }) && !found.roost_turn_id.is_empty()
        {
            if found.sealed {
                return Ok(found);
            }
            let room = RoomKey::new(RoomKind::RoostStream, format!("session-{session_id}"));
            let seed = hub.roost_writer_seed_b64().to_string();
            let mut next_seq = roost_edit_stored_raw_entry(
                hub,
                workspace_id,
                session_id,
                &found.roost_turn_id,
                found.next_seq,
                entry,
            )?;
            let mut sealed = false;
            if seal
                && let Ok(RpcResult::RoostTurn {
                    next_seq: sealed_seq,
                    ..
                }) = hub.execute(ClientRequest::RoostSealTurn {
                    namespace: workspace_id.0.clone(),
                    room,
                    writer_seed_b64: seed,
                    turn_id_hex: found.roost_turn_id.clone(),
                    expected_next_seq: next_seq,
                    writer: None,
                })
            {
                next_seq = sealed_seq;
                sealed = true;
            }
            return Ok(RoostStoredEntry {
                roost_turn_id: found.roost_turn_id,
                next_seq,
                sealed,
                entry: entry.clone(),
            });
        }
    }
    roost_append_raw_entry_with_seal(hub, workspace_id, session_id, entry, seal)
}

pub(crate) fn roost_upsert_raw_entry(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
    entry: &Value,
) -> PortResult<()> {
    drop(roost_upsert_raw_entry_with_seal(
        hub,
        workspace_id,
        session_id,
        entry,
        false,
    )?);
    Ok(())
}

pub(crate) fn roost_replace_raw_entries(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
    entries: &[Value],
) -> PortResult<()> {
    for entry in entries {
        roost_upsert_raw_entry(hub, workspace_id, session_id, entry)?;
    }
    Ok(())
}

mod admission;
mod prepared_history;
mod queue;
mod system_notice;
mod write;
pub(crate) use admission::{read_pending_loro_session_turns, rpc_turn_state};
use prepared_history::prepared_entry_conflicts;
use system_notice::{
    build_system_notice_json, loro_system_notice_duplicate_or_insert_pos,
    roost_system_notice_exists, write_loro_system_notice_map,
};
pub(crate) use write::has_ready_mq_entry;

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

pub(crate) fn read_loro_session_control(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
) -> PortResult<LoroSessionControlSnapshot> {
    let (_, doc) = load_session_doc(hub, workspace_id, session_id)?;
    // The permission reader looks up the current assistant turn separately.
    // Control changes must not collect replies from the entire transcript.
    let cancel = doc
        .get_by_str_path("cancelRequest")
        .map(|value| loro_to_json(&value.get_deep_value()))
        .unwrap_or_default();
    let cancel_request_id = cancel
        .get("id")
        .and_then(Value::as_str)
        .map(ToOwned::to_owned);
    let cancel_turn_id = cancel
        .get("turnId")
        .and_then(Value::as_str)
        .map(ToOwned::to_owned);
    let cancel_pause_inbox = cancel.get("pauseInbox").and_then(Value::as_bool);
    let queue = doc
        .get_by_str_path("mq")
        .map(|value| loro_to_json(&value.get_deep_value()))
        .unwrap_or_default();
    let queued_count = queue
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter(|item| {
                    item.get("isEditing").and_then(Value::as_bool) != Some(true)
                        && item.get("paused").and_then(Value::as_bool) != Some(true)
                })
                .count()
        })
        .unwrap_or(0);
    Ok(LoroSessionControlSnapshot {
        cancel_request_id,
        cancel_turn_id,
        cancel_pause_inbox,
        has_queued_drafts: queue.as_array().is_some_and(|rows| !rows.is_empty()),
        queued_count,
    })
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
        if v.is_null() {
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

fn mutate_roost_session_entries(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
    mutation: &LoroSessionDocMutation,
) -> PortResult<Option<String>> {
    match mutation {
        LoroSessionDocMutation::SetUserTurnStatus {
            turn_id,
            status,
            mark_read,
        } => {
            let entries = roost_read_raw_entries(hub, workspace_id, session_id)?;
            if let Some(mut found) = entries
                .into_iter()
                .rev()
                .find(|e| e.get("id").and_then(Value::as_str) == Some(turn_id.as_str()))
            {
                if let Some(obj) = found.as_object_mut() {
                    obj.insert("status".to_string(), json!(status));
                    if *mark_read {
                        obj.insert("read".to_string(), json!(true));
                    }
                }
                roost_upsert_raw_entry(hub, workspace_id, session_id, &found)?;
            }
            Ok(None)
        }
        LoroSessionDocMutation::EnsureAssistantTurn {
            assistant_id,
            user_turn_id,
            timestamp,
            started_at,
            model_info,
        } => {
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
                roost_upsert_raw_entry(hub, workspace_id, session_id, &Value::Object(map))?;
            }
            Ok(None)
        }
        LoroSessionDocMutation::AppendAssistantText { assistant_id, text } => {
            let entries = roost_read_raw_entries(hub, workspace_id, session_id)?;
            if let Some(mut found) = entries
                .into_iter()
                .rev()
                .find(|e| e.get("id").and_then(Value::as_str) == Some(assistant_id.as_str()))
            {
                append_json_streaming_text(&mut found, "text", text);
                roost_upsert_raw_entry(hub, workspace_id, session_id, &found)?;
            }
            Ok(None)
        }
        LoroSessionDocMutation::AppendAssistantThought { assistant_id, text } => {
            let entries = roost_read_raw_entries(hub, workspace_id, session_id)?;
            if let Some(mut found) = entries
                .into_iter()
                .rev()
                .find(|e| e.get("id").and_then(Value::as_str) == Some(assistant_id.as_str()))
            {
                append_json_streaming_text(&mut found, "thought", text);
                roost_upsert_raw_entry(hub, workspace_id, session_id, &found)?;
            }
            Ok(None)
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
            let entries = roost_read_raw_entries(hub, workspace_id, session_id)?;
            if let Some(mut found) = entries
                .into_iter()
                .rev()
                .find(|e| e.get("id").and_then(Value::as_str) == Some(assistant_id.as_str()))
            {
                if let Some(obj) = found.as_object_mut() {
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
                }
                roost_upsert_raw_entry(hub, workspace_id, session_id, &found)?;
            }
            Ok(None)
        }
        LoroSessionDocMutation::UpsertAssistantPlan {
            assistant_id,
            entries: plan_entries,
        } => {
            let entries = roost_read_raw_entries(hub, workspace_id, session_id)?;
            if let Some(mut found) = entries
                .into_iter()
                .rev()
                .find(|e| e.get("id").and_then(Value::as_str) == Some(assistant_id.as_str()))
            {
                if let Some(obj) = found.as_object_mut() {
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
                }
                roost_upsert_raw_entry(hub, workspace_id, session_id, &found)?;
            }
            Ok(None)
        }
        LoroSessionDocMutation::FinishAssistantTurn {
            assistant_id,
            ended_at,
            error_text,
        } => {
            let entries = roost_read_raw_entries(hub, workspace_id, session_id)?;
            if let Some(mut found) = entries
                .into_iter()
                .rev()
                .find(|e| e.get("id").and_then(Value::as_str) == Some(assistant_id.as_str()))
            {
                if let Some(err) = error_text
                    && !err.trim().is_empty()
                {
                    append_json_streaming_text(&mut found, "text", err);
                }
                if let Some(obj) = found.as_object_mut() {
                    obj.insert("finished".to_string(), json!(true));
                    obj.insert("endedAt".to_string(), json!(ended_at));
                }
                roost_upsert_raw_entry(hub, workspace_id, session_id, &found)?;
            }
            Ok(None)
        }
        LoroSessionDocMutation::PromoteFirstQueuedMessage {
            new_turn_id,
            timestamp,
            now_ms,
        } => queue::promote_first_queued_message(
            hub,
            workspace_id,
            session_id,
            true,
            new_turn_id,
            timestamp,
            *now_ms,
        ),
        LoroSessionDocMutation::EnqueueMqMessage { .. } => {
            unreachable!("EnqueueMqMessage handled above")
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
            let existing_status = write::append_user_turn_to_roost(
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
            )?;
            Ok(Some(existing_status))
        }
        LoroSessionDocMutation::AppendInterruptedContinuation {
            interrupted_turn_id,
            continuation_turn_id,
            user_id,
            text,
            timestamp,
        } => {
            let entries = roost_read_raw_entries(hub, workspace_id, session_id)?;
            if !entries
                .iter()
                .any(|e| e.get("id").and_then(Value::as_str) == Some(continuation_turn_id.as_str()))
            {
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
                        e.get("id").and_then(Value::as_str) == Some(interrupted_turn_id.as_str())
                    })
                    .and_then(|e| e.get("inputConfig"));
                map.insert(
                    "inputConfig".to_string(),
                    continuation_input_config(previous, text),
                );
                let mut entry = Value::Object(map);
                append_json_streaming_text(&mut entry, "text", text);
                roost_upsert_raw_entry(hub, workspace_id, session_id, &entry)?;
            }
            Ok(Some(continuation_turn_id.clone()))
        }
        LoroSessionDocMutation::UpsertSystemNotice {
            notice_id, entry, ..
        } => {
            let entries = roost_read_raw_entries(hub, workspace_id, session_id)?;
            if !entries.iter().any(|e| {
                e.get("id")
                    .or_else(|| e.get("lodyTurnId"))
                    .and_then(Value::as_str)
                    == Some(notice_id.as_str())
            }) {
                roost_upsert_raw_entry(hub, workspace_id, session_id, entry)?;
            }
            Ok(Some(notice_id.clone()))
        }
        LoroSessionDocMutation::UpsertTurnSystemNotice {
            notice_id,
            user_turn_id,
            timestamp,
            name,
            meta,
        } => {
            let entries = roost_read_raw_entries(hub, workspace_id, session_id)?;
            if roost_system_notice_exists(&entries, notice_id, user_turn_id.as_deref(), name) {
                return Ok(None);
            }
            let entry =
                build_system_notice_json(notice_id, user_turn_id.as_deref(), timestamp, name, meta);
            roost_upsert_raw_entry(hub, workspace_id, session_id, &entry)?;
            Ok(Some(notice_id.clone()))
        }
        LoroSessionDocMutation::EnsurePreparedHistoryEntries { .. } => Err(PortError::new(
            PortErrorKind::InvalidInput,
            "EnsurePreparedHistoryEntries requires a Loro session history backend",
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
    if is_roost {
        return mutate_roost_session_entries(hub, workspace_id, session_id, mutation);
    }
    let doc_lock = hub.session_doc_lock(workspace_id, session_id);
    let _doc_guard = doc_lock.lock();
    let key = RoomKey::doc(format!("session-{session_id}"));
    if matches!(
        mutation,
        LoroSessionDocMutation::EnsurePreparedHistoryEntries { .. }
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
        LoroSessionDocMutation::FinishAssistantTurn {
            assistant_id,
            ended_at,
            error_text,
        } => {
            if let Some(map) = find_history_entry_map(&history, assistant_id) {
                if let Some(err) = error_text
                    && !err.trim().is_empty()
                {
                    append_streaming_text_item(&map, "text", err)?;
                }
                map.insert("finished", true)
                    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
                map.insert("endedAt", *ended_at as i64)
                    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
            }
        }
        LoroSessionDocMutation::PromoteFirstQueuedMessage { .. }
        | LoroSessionDocMutation::EnqueueMqMessage { .. } => {
            unreachable!("PromoteFirstQueuedMessage/EnqueueMqMessage handled above")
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
    }

    commit_session_doc_delta(hub, workspace_id, &room, &doc, &before_vv)?;
    if let Some(slot) = reusable {
        *slot.lock() = Some(doc);
    }
    Ok(returned_id)
}

/// Conditionally applies a late user-turn status repair when current Meta ownership/fences and
/// the stored row still satisfy `request` at the storage write point.
///
/// Cross-room boundary: Meta (`Meta`) and Doc (`session-<sid>`) / Roost live in separate rooms
/// without a single cross-room transaction, so Meta ownership and exclusions are rechecked right
/// before loading and committing Doc (under `session_doc_lock`) or updating Roost.
pub(crate) fn repair_user_turn_status_if_matches(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
    request: &lody_ports::LoroUserTurnStatusRepair,
) -> PortResult<lody_ports::LoroUserTurnRepairOutcome> {
    let doc_lock = hub.session_doc_lock(workspace_id, session_id);
    let _doc_guard = doc_lock.lock();
    let Some(fields) = read_session_meta_fields(hub, workspace_id, session_id)? else {
        return Ok(lody_ports::LoroUserTurnRepairOutcome::default());
    };
    let meta = parse_meta_session_info(session_id, &fields);
    if meta.machine_id != request.expected_machine_id
        || meta.is_archived
        || meta.is_deleted
        || meta.processing_user_msg_id.as_deref() == Some(request.turn_id.as_str())
        || lody_ports::is_meta_map_excluding_turn(&fields, &workspace_id.0, &request.turn_id)
    {
        return Ok(lody_ports::LoroUserTurnRepairOutcome::default());
    }
    let is_roost = meta.history_backend.as_deref() == Some("roost");
    if is_roost {
        let stored = roost_read_stored_entries(hub, workspace_id, session_id)?;
        let Some(mut found) = stored
            .into_iter()
            .rev()
            .find(|s| s.entry.get("id").and_then(Value::as_str) == Some(request.turn_id.as_str()))
        else {
            return Ok(lody_ports::LoroUserTurnRepairOutcome {
                applied: false,
                is_roost: true,
            });
        };
        if found.sealed
            || found.roost_turn_id.is_empty()
            || !lody_ports::is_user_turn_repair_candidate_entry(&found.entry, request)
        {
            return Ok(lody_ports::LoroUserTurnRepairOutcome {
                applied: false,
                is_roost: true,
            });
        }
        if let Some(obj) = found.entry.as_object_mut() {
            obj.insert("status".to_string(), json!(request.target_status));
            if request.mark_read {
                obj.insert("read".to_string(), json!(true));
            }
        }
        let target_turn_id_hex = found.roost_turn_id.clone();
        let expected_seq = found.next_seq;
        match roost_edit_stored_raw_entry(
            hub,
            workspace_id,
            session_id,
            &target_turn_id_hex,
            expected_seq,
            &found.entry,
        ) {
            Ok(_) => {
                return Ok(lody_ports::LoroUserTurnRepairOutcome {
                    applied: true,
                    is_roost: true,
                });
            }
            Err(err) => {
                if err.kind == PortErrorKind::Conflict {
                    return Ok(lody_ports::LoroUserTurnRepairOutcome {
                        applied: false,
                        is_roost: true,
                    });
                }
                if let Ok(latest) = roost_read_stored_entries(hub, workspace_id, session_id) {
                    let still_same_editable = latest
                        .into_iter()
                        .rev()
                        .find(|s| {
                            s.entry.get("id").and_then(Value::as_str)
                                == Some(request.turn_id.as_str())
                        })
                        .is_some_and(|s| {
                            !s.sealed
                                && s.roost_turn_id == target_turn_id_hex
                                && s.next_seq == expected_seq
                                && lody_ports::is_user_turn_repair_candidate_entry(
                                    &s.entry, request,
                                )
                        });
                    if !still_same_editable {
                        return Ok(lody_ports::LoroUserTurnRepairOutcome {
                            applied: false,
                            is_roost: true,
                        });
                    }
                }
                return Err(err);
            }
        }
    }

    let (room, doc) = load_session_doc(hub, workspace_id, session_id)?;
    let before_vv = doc.oplog_vv();
    let history = doc.get_list("history");
    let Some(map) = find_history_entry_map(&history, &request.turn_id) else {
        return Ok(lody_ports::LoroUserTurnRepairOutcome::default());
    };
    let current = loro_to_json(&map.get_deep_value());
    if !lody_ports::is_user_turn_repair_candidate_entry(&current, request) {
        return Ok(lody_ports::LoroUserTurnRepairOutcome::default());
    }
    map.insert("status", request.target_status.as_str())
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
    if request.mark_read {
        map.insert("read", true)
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
    }
    commit_session_doc_delta(hub, workspace_id, &room, &doc, &before_vv)?;
    Ok(lody_ports::LoroUserTurnRepairOutcome {
        applied: true,
        is_roost: false,
    })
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

#[cfg(test)]
mod tests {
    use super::admission::dispatchable_history_inputs;
    use super::*;
    use lody_ports::MachineId;

    #[test]
    fn drain_finds_legacy_and_prepared_turns_and_does_not_advance_empty_queues() {
        let hub = LoroEngineHub::in_memory(MachineId("m_drain".into()));
        let ws = WorkspaceId("ws".into());
        let sid = "drain";
        let (room, doc) = load_session_doc(&hub, &ws, sid).unwrap();
        let before = doc.oplog_vv();
        let history = doc.get_list("history");
        let user = |id: &str| {
            let map = history.push_container(LoroMap::new()).unwrap();
            map.insert("id", id).unwrap();
            map.insert("role", "user").unwrap();
            map
        };
        user("handled").insert("read", true).unwrap();
        let assistant = history.push_container(LoroMap::new()).unwrap();
        assistant.insert("role", "assistant").unwrap();
        append_streaming_text_item(&assistant, "text", &"x".repeat(128 * 1024)).unwrap();
        commit_session_doc_delta(&hub, &ws, &room, &doc, &before).unwrap();
        let pending = || {
            read_pending_loro_session_turns(&hub, &ws, sid)
                .unwrap()
                .into_iter()
                .map(|turn| turn.turn_id)
                .collect::<Vec<_>>()
        };
        let promote = || {
            mutate_loro_session_doc(
                &hub,
                &ws,
                sid,
                false,
                &LoroSessionDocMutation::PromoteFirstQueuedMessage {
                    new_turn_id: "next".into(),
                    timestamp: "2026-01-01T00:00:00Z".into(),
                    now_ms: None,
                },
                None,
            )
            .unwrap()
        };
        let head = hub.doc_version(&ws, &room).unwrap();
        assert!(pending().is_empty());
        assert_eq!(promote(), None);
        assert_eq!(hub.doc_version(&ws, &room).unwrap(), head);

        let before = doc.oplog_vv();
        user("legacy").insert("read", false).unwrap();
        user("seen").insert("status", "seen").unwrap();
        let prepared = user("prepared");
        prepared.insert("read", true).unwrap();
        prepared.insert("status", "prepared").unwrap();
        write_session_meta_entry(
            &hub,
            &ws,
            sid,
            true,
            &BTreeMap::from([("processingUserMsgId".into(), json!("prepared"))]),
        )
        .unwrap();
        let mq = doc.get_movable_list("mq");
        mq.push(json_to_loro_value(&json!({"task": "hold", "paused": true})))
            .unwrap();
        mq.push(json_to_loro_value(
            &json!({"task": "go", "userTurnId": "queued"}),
        ))
        .unwrap();
        commit_session_doc_delta(&hub, &ws, &room, &doc, &before).unwrap();
        assert_eq!(pending(), ["legacy", "seen", "prepared"]);
        assert_eq!(promote().as_deref(), Some("queued"));
        assert_eq!(pending(), ["legacy", "seen", "prepared", "queued"]);
        assert_eq!(promote(), None);
    }

    #[test]
    fn drain_recovers_activated_legacy_inputs_and_pending_steers_even_if_already_read() {
        let hub = LoroEngineHub::in_memory(MachineId("m_drain".into()));
        let ws = WorkspaceId("ws".into());
        for (sid, activation) in [
            ("latestUserMsgId", json!("task")),
            ("processingUserMsgId", json!("task")),
            ("steerTurnStatuses", json!({"task":"pending"})),
        ] {
            let (room, doc) = load_session_doc(&hub, &ws, sid).unwrap();
            let before = doc.oplog_vv();
            let user = doc
                .get_list("history")
                .push_container(LoroMap::new())
                .unwrap();
            user.insert("id", "task").unwrap();
            user.insert("role", "user").unwrap();
            user.insert("read", true).unwrap();
            if sid == "steerTurnStatuses" {
                user.insert("status", "pending_apply").unwrap();
            }
            commit_session_doc_delta(&hub, &ws, &room, &doc, &before).unwrap();
            let pending = || read_pending_loro_session_turns(&hub, &ws, sid).unwrap();
            assert!(pending().is_empty());
            write_session_meta_entry(
                &hub,
                &ws,
                sid,
                true,
                &BTreeMap::from([(sid.into(), activation)]),
            )
            .unwrap();
            assert!(
                matches!(pending().as_slice(), [turn] if turn.turn_id == "task"),
                "{sid}"
            );
        }
    }

    #[test]
    fn retrying_crash_recovery_sends_one_continuation_without_the_interrupted_text_or_files() {
        for is_roost in [false, true] {
            let hub = LoroEngineHub::in_memory(MachineId("m_continue".to_string()));
            let ws = WorkspaceId("ws_continue".to_string());
            let sid = "s_continue";
            let original = json!({
                "id":"old", "role":"user", "status":"stopped",
                "inputConfig":{
                    "agentConfigId":"agent-1","agentType":"custom-a", "cliType":"custom",
                    "mcpServerIds":["docs"],"modelId":"m","prompt":"original instruction",
                    "inputBlocks":[{"type":"text","text":"old command"},{"type":"local_attachment","fileName":"before.txt"}],
                    "_lodyDeliveryKind":"steer","issuePRMentions":[{"id":"issue-1"}]
                }
            });
            if is_roost {
                roost_append_raw_entry(&hub, &ws, sid, &original)
                    .expect("append previous user turn");
            } else {
                let (room, doc) = load_session_doc(&hub, &ws, sid).expect("open session");
                let before = doc.oplog_vv();
                let entry = doc
                    .get_list("history")
                    .push_container(LoroMap::new())
                    .expect("append");
                for (key, value) in original.as_object().expect("object") {
                    entry
                        .insert(key.as_str(), json_to_loro_value(value))
                        .expect("save previous user turn");
                }
                commit_session_doc_delta(&hub, &ws, &room, &doc, &before).expect("commit");
            }
            let op = LoroSessionDocMutation::AppendInterruptedContinuation {
                interrupted_turn_id: "old".to_string(),
                continuation_turn_id: "lody-continue-old".to_string(),
                user_id: Some("user-1".to_string()),
                text: "continue".to_string(),
                timestamp: "2026-01-01T00:00:00Z".to_string(),
            };
            for _ in 0..2 {
                mutate_loro_session_doc(&hub, &ws, sid, is_roost, &op, None).expect("recover");
            }
            let history = if is_roost {
                roost_read_raw_entries(&hub, &ws, sid)
            } else {
                read_loro_session_history_entries(&hub, &ws, sid)
            }
            .expect("read back");
            assert_eq!(history.len(), 2);
            assert_eq!(history[0]["inputConfig"], original["inputConfig"]);
            assert_eq!(history[1]["author"]["kind"], "system");
            let turns = dispatchable_history_inputs(&history, &json!({}), &ws.0);
            assert_eq!(turns.len(), 1);
            assert_eq!(
                turns[0].input_blocks,
                vec![json!({"type":"text","text":"continue"})]
            );
            assert_eq!(turns[0].prompt, "continue");
            assert_eq!(turns[0].mcp_server_ids, ["docs"]);
            assert_eq!(turns[0].model_id.as_deref(), Some("m"));
            let saved = &history[1]["inputConfig"];
            assert_eq!(saved["agentConfigId"], "agent-1");
            assert!(
                saved.get("issuePRMentions").is_none() && saved.get("_lodyDeliveryKind").is_none()
            );
        }
    }

    #[test]
    fn importing_or_syncing_history_cannot_submit_a_command_for_a_second_time() {
        let history = json!([
           {"role":"user","id":"draft","status":"prepared"},
           {"role":"user","id":"done","status":"pending"},
           {"role":"user","id":"done","status":"handled"},
           {"role":"user","id":"old","status":"pending"},
           {"role":"user","id":"late","status":"pending"},
           {"role":"user","id":"guide","status":"pending","inputConfig":{"_lodyDeliveryKind":"steer"}},
           {"role":"user","id":"builtin:a:old-session:turn:1","status":"pending"},
           {"role":"user","id":"send","status":"prepared"}
        ]);
        let mut meta = json!({
           "latestUserMsgId":"send", "missingHistoryUserMsgIds":{"late":true},
           "importFence":{"workspaceId":"here","turnIds":["old"]},
           "externalHistory":{"provider":{"cliType":"builtin","agentType":"a"},"sourceAcpSessionId":"old-session"}
        });
        let ids = |view: &Value, ws: &str| {
            dispatchable_history_inputs(history.as_array().expect("history"), view, ws)
                .into_iter()
                .map(|t| t.turn_id)
                .collect::<Vec<_>>()
        };
        assert_eq!(ids(&meta, "here"), ["send"]);
        assert_eq!(ids(&meta, "other"), ["old", "send"]);
        meta["lastHandledUserMsgId"] = json!("send");
        assert!(ids(&meta, "here").is_empty());
        meta["processingUserMsgId"] = json!("draft");
        assert_eq!(ids(&meta, "here"), ["draft"]);
        meta["settledActivationUserMsgId"] = json!("draft");
        assert!(ids(&meta, "here").is_empty());
    }

    #[test]
    fn late_rpc_cannot_replay_a_retired_input_or_replace_a_stored_draft() {
        use lody_ports::RpcTurnState;
        let hub = LoroEngineHub::in_memory(MachineId("machine".to_string()));
        let ws = WorkspaceId("workspace".to_string());
        let sid = "s-rpc";
        let state = |id| rpc_turn_state(&hub, &ws, sid, id).expect("classify input");
        assert_eq!(state("timed-out"), RpcTurnState::AwaitingHistory);
        write_session_meta_entry(
            &hub,
            &ws,
            sid,
            true,
            &BTreeMap::from([
                ("historyBackend".into(), json!("roost")),
                ("lastMissingHistoryUserMsgId".into(), json!("legacy")),
                ("missingHistoryUserMsgIds".into(), json!({"timed-out":true})),
                (
                    "importFence".into(),
                    json!({"workspaceId":ws.0,"turnIds":["imported"]}),
                ),
            ]),
        )
        .expect("sync receipts after the offer");
        for (id, status) in [
            ("draft", "prepared"),
            ("done", "handled"),
            ("late", "pending_apply"),
        ] {
            roost_append_raw_entry(
                &hub,
                &ws,
                sid,
                &json!({
                    "id":id, "role":"user", "status":status,
                    "inputConfig":{"prompt":"stored text"}
                }),
            )
            .expect("sync stored row");
        }
        for id in ["timed-out", "legacy", "imported", "done"] {
            assert_eq!(state(id), RpcTurnState::Retired);
        }
        assert_eq!(state("draft"), RpcTurnState::InHistory);
        assert_eq!(state("fresh"), RpcTurnState::AwaitingHistory);
        assert!(
            read_pending_loro_session_turns(&hub, &ws, sid)
                .expect("read")
                .is_empty()
        );
        update_loro_session_meta_fields(
            &hub,
            &ws,
            sid,
            &BTreeMap::from([
                ("latestUserMsgId".into(), json!("draft")),
                ("steerTurnStatuses".into(), json!({"late":"pending"})),
            ]),
        )
        .expect("commit draft and refuse steer");
        let turns = read_pending_loro_session_turns(&hub, &ws, sid).expect("read");
        assert_eq!(
            turns.iter().map(|t| t.turn_id.as_str()).collect::<Vec<_>>(),
            ["draft", "late"]
        );
        assert_eq!(turns[0].prompt, "stored text");
    }

    #[test]
    fn a_completed_rpc_turn_cannot_replay_after_a_newer_turn_and_late_history() {
        use lody_ports::RpcTurnState;
        for is_roost in [false, true] {
            let hub = LoroEngineHub::in_memory(MachineId("machine".into()));
            let ws = WorkspaceId("workspace".into());
            let sid = "late-rpc";
            let backend = if is_roost { "roost" } else { "loro" };
            write_session_meta_entry(
                &hub,
                &ws,
                sid,
                true,
                &BTreeMap::from([("historyBackend".into(), json!(backend))]),
            )
            .expect("create session");
            let apply = |op| {
                mutate_loro_session_doc(&hub, &ws, sid, is_roost, &op, None).expect("store turn");
            };
            let state = || rpc_turn_state(&hub, &ws, sid, "x").expect("check RPC");
            assert_eq!(state(), RpcTurnState::AwaitingHistory);
            for id in ["x", "y"] {
                let assistant_id = format!("reply-{id}");
                apply(LoroSessionDocMutation::EnsureAssistantTurn {
                    assistant_id: assistant_id.clone(),
                    user_turn_id: id.into(),
                    timestamp: "2026-01-01T00:00:00Z".into(),
                    started_at: 10,
                    model_info: None,
                });
                apply(LoroSessionDocMutation::FinishAssistantTurn {
                    assistant_id,
                    ended_at: 20,
                    error_text: None,
                });
                // No user entry yet. The status write cannot attach to any row.
                apply(LoroSessionDocMutation::SetUserTurnStatus {
                    turn_id: id.into(),
                    status: "handled".into(),
                    mark_read: true,
                });
                update_loro_session_meta_fields(
                    &hub,
                    &ws,
                    sid,
                    &BTreeMap::from([("lastHandledUserMsgId".into(), json!(id))]),
                )
                .expect("advance receipt");
            }
            let before_sync = state();
            let late = json!({"id":"x","role":"user","status":"pending","inputConfig":{"prompt":"run once"}});
            if is_roost {
                roost_append_raw_entry(&hub, &ws, sid, &late).expect("sync user input");
            } else {
                let (room, doc) = load_session_doc(&hub, &ws, sid).expect("open session");
                let before = doc.oplog_vv();
                doc.get_list("history")
                    .push(json_to_loro_value(&late))
                    .expect("sync user input");
                commit_session_doc_delta(&hub, &ws, &room, &doc, &before).expect("commit");
            }
            let turns = read_pending_loro_session_turns(&hub, &ws, sid).expect("scan history");
            assert!(turns.is_empty(), "{backend} replayed a completed RPC");
            assert_eq!(state(), RpcTurnState::Retired);
            assert_eq!(before_sync, RpcTurnState::Retired);
        }
    }

    #[test]
    fn only_a_completed_assistant_retires_its_exact_input_and_not_a_continuation() {
        let history = [
            json!({"role":"assistant","id":"a","userTurnId":"old","finished":true}),
            json!({"role":"user","id":"old","status":"seen"}),
            json!({"role":"user","id":"other","status":"pending"}),
            json!({"role":"assistant","id":"b","userTurnId":"other","endedAt":0}),
            json!({"role":"assistant","id":"c","userTurnId":"live","finished":false}),
            json!({"role":"user","id":"live","status":"pending","finished":true}),
            json!({"role":"user","id":"lody-continue-old","status":"pending","finished":true}),
        ];
        let turns =
            dispatchable_history_inputs(&history, &json!({"processingUserMsgId":"live"}), "ws");
        assert_eq!(
            turns.iter().map(|t| t.turn_id.as_str()).collect::<Vec<_>>(),
            ["live", "lody-continue-old"]
        );
    }

    #[test]
    fn pending_turns_preserve_only_their_own_mcp_selection() {
        let turns = dispatchable_history_inputs(
            &[
                json!({ "role": "user", "id": "handled", "status": "handled", "inputConfig": {
                    "mcpServerIds": ["old"],
                }}),
                json!({ "role": "user", "id": "selected", "status": "pending", "inputConfig": {
                    "mcpServerIds": ["search", "docs"],
                }}),
                json!({ "role": "user", "id": "cleared", "status": "pending", "inputConfig": {
                    "mcpServerIds": [],
                }}),
            ],
            &json!({}),
            "ws",
        );
        assert_eq!(turns.len(), 2);
        assert_eq!(turns[0].mcp_server_ids, ["search", "docs"]);
        assert!(turns[1].mcp_server_ids.is_empty());
    }

    #[test]
    fn roost_pagination_reads_over_4100_entries_and_upserts_via_edit_turn() {
        let hub = LoroEngineHub::in_memory(MachineId("m_roost_page".to_string()));
        let ws = WorkspaceId("ws_roost_page".to_string());
        let sid = "s_roost_page";
        let total = 4_105usize;

        for i in 0..total {
            roost_append_raw_entry(
                &hub,
                &ws,
                sid,
                &json!({
                    "id": format!("turn-{i:04}"),
                    "role": "user",
                    "seq": i,
                }),
            )
            .expect("append roost entry");
        }

        let stored = roost_read_stored_entries(&hub, &ws, sid).expect("read all roost entries");
        assert_eq!(
            stored.len(),
            total,
            "roost_read_stored_entries must paginate beyond 4096 without truncation"
        );
        let target_idx = 4_100usize;
        let target_before = stored
            .iter()
            .find(|s| s.entry.get("id").and_then(Value::as_str) == Some("turn-4100"))
            .expect("4100th entry must be present");
        let original_turn_id = target_before.roost_turn_id.clone();
        let original_next_seq = target_before.next_seq;

        let updated = roost_upsert_raw_entry_with_seal(
            &hub,
            &ws,
            sid,
            &json!({
                "id": "turn-4100",
                "role": "user",
                "seq": target_idx,
                "edited": true,
            }),
            false,
        )
        .expect("upsert 4100th entry");

        assert_eq!(
            updated.roost_turn_id, original_turn_id,
            "upsert of entry beyond 4096 must take RoostEditTurn path, not create a duplicate turn"
        );
        assert!(updated.next_seq > original_next_seq);

        let after = roost_read_stored_entries(&hub, &ws, sid).expect("re-read all entries");
        assert_eq!(after.len(), total, "upsert must not create duplicate entry");
        let matching: Vec<_> = after
            .iter()
            .filter(|s| s.entry.get("id").and_then(Value::as_str) == Some("turn-4100"))
            .collect();
        assert_eq!(matching.len(), 1);
        assert_eq!(matching[0].entry.get("edited"), Some(&json!(true)));
        assert_eq!(matching[0].roost_turn_id, original_turn_id);
    }

    #[test]
    fn roost_conditional_late_repair_updates_visible_status_and_rejects_sealed_and_stale_seq() {
        let hub = LoroEngineHub::in_memory(MachineId("m_roost_cas".to_string()));
        let ws = WorkspaceId("ws_roost_cas".to_string());
        let sid = "s_roost_cas";
        write_session_meta_entry(
            &hub,
            &ws,
            sid,
            true,
            &BTreeMap::from([
                ("id".to_string(), json!(sid)),
                ("machineId".to_string(), json!("m_roost_cas")),
                ("historyBackend".to_string(), json!("roost")),
                ("userId".to_string(), json!("u_roost")),
                ("cliType".to_string(), json!("custom")),
                ("agentType".to_string(), json!("ok")),
            ]),
        )
        .expect("seed roost meta");

        // 1. Unsealed pending turn repairs cleanly and updates visible status + read flag.
        roost_append_raw_entry(
            &hub,
            &ws,
            sid,
            &json!({
                "id": "t_roost_open",
                "role": "user",
                "status": "pending",
                "timestamp": "2026-01-01T00:00:01Z",
            }),
        )
        .expect("append open roost turn");
        let open_outcome = repair_user_turn_status_if_matches(
            &hub,
            &ws,
            sid,
            &lody_ports::LoroUserTurnStatusRepair {
                turn_id: "t_roost_open".to_string(),
                target_status: "handled".to_string(),
                mark_read: true,
                expected_machine_id: "m_roost_cas".to_string(),
                fallback_is_roost: true,
                expected_row_status: Some("pending".to_string()),
                exact_row_status: true,
                expected_turn_stamp: Some(json!("2026-01-01T00:00:01Z")),
                check_turn_stamp: true,
            },
        )
        .expect("repair unsealed roost turn");
        assert!(open_outcome.applied && open_outcome.is_roost);
        let stored_open = roost_read_stored_entries(&hub, &ws, sid)
            .expect("read open entries")
            .into_iter()
            .find(|s| s.entry.get("id").and_then(Value::as_str) == Some("t_roost_open"))
            .expect("open turn present");
        assert_eq!(stored_open.entry.get("status"), Some(&json!("handled")));
        assert_eq!(stored_open.entry.get("read"), Some(&json!(true)));

        // 2. Sealed pending turn must return `applied: false` and preserve original pending status.
        roost_append_raw_entry_with_seal(
            &hub,
            &ws,
            sid,
            &json!({
                "id": "t_roost_sealed",
                "role": "user",
                "status": "pending",
                "timestamp": "2026-01-01T00:00:02Z",
            }),
            true,
        )
        .expect("append sealed roost turn");
        let sealed_outcome = repair_user_turn_status_if_matches(
            &hub,
            &ws,
            sid,
            &lody_ports::LoroUserTurnStatusRepair {
                turn_id: "t_roost_sealed".to_string(),
                target_status: "handled".to_string(),
                mark_read: true,
                expected_machine_id: "m_roost_cas".to_string(),
                fallback_is_roost: true,
                expected_row_status: Some("pending".to_string()),
                exact_row_status: true,
                expected_turn_stamp: Some(json!("2026-01-01T00:00:02Z")),
                check_turn_stamp: true,
            },
        )
        .expect("sealed roost turn repair check");
        assert!(
            !sealed_outcome.applied && sealed_outcome.is_roost,
            "sealed Roost turn must not report applied=true"
        );
        let stored_sealed = roost_read_stored_entries(&hub, &ws, sid)
            .expect("read sealed entries")
            .into_iter()
            .find(|s| s.entry.get("id").and_then(Value::as_str) == Some("t_roost_sealed"))
            .expect("sealed turn present");
        assert!(stored_sealed.sealed);
        assert_eq!(stored_sealed.entry.get("status"), Some(&json!("pending")));

        // 3. Stale `expected_next_seq` against the physical turn_id is rejected rather than
        // overwriting a subsequent edit, and conditional repair sees the new status.
        roost_append_raw_entry(
            &hub,
            &ws,
            sid,
            &json!({
                "id": "t_roost_cas",
                "role": "user",
                "status": "pending",
                "timestamp": "2026-01-01T00:00:03Z",
            }),
        )
        .expect("append cas roost turn");
        let initial_cas = roost_read_stored_entries(&hub, &ws, sid)
            .expect("read initial cas")
            .into_iter()
            .find(|s| s.entry.get("id").and_then(Value::as_str) == Some("t_roost_cas"))
            .expect("cas turn present");
        roost_upsert_raw_entry(
            &hub,
            &ws,
            sid,
            &json!({
                "id": "t_roost_cas",
                "role": "user",
                "status": "canceled",
                "read": true,
                "timestamp": "2026-01-01T00:00:03Z",
            }),
        )
        .expect("concurrent cancel on roost turn");
        assert!(
            roost_edit_stored_raw_entry(
                &hub,
                &ws,
                sid,
                &initial_cas.roost_turn_id,
                initial_cas.next_seq,
                &json!({
                    "id": "t_roost_cas",
                    "role": "user",
                    "status": "handled",
                    "read": true,
                }),
            )
            .is_err(),
            "stale next_seq must be rejected by RoostEditTurn"
        );
        let cas_outcome = repair_user_turn_status_if_matches(
            &hub,
            &ws,
            sid,
            &lody_ports::LoroUserTurnStatusRepair {
                turn_id: "t_roost_cas".to_string(),
                target_status: "handled".to_string(),
                mark_read: true,
                expected_machine_id: "m_roost_cas".to_string(),
                fallback_is_roost: true,
                expected_row_status: Some("pending".to_string()),
                exact_row_status: true,
                expected_turn_stamp: Some(json!("2026-01-01T00:00:03Z")),
                check_turn_stamp: true,
            },
        )
        .expect("conditional repair after cancel");
        assert!(!cas_outcome.applied && cas_outcome.is_roost);
        let after_cas = roost_read_stored_entries(&hub, &ws, sid)
            .expect("read after cas")
            .into_iter()
            .find(|s| s.entry.get("id").and_then(Value::as_str) == Some("t_roost_cas"))
            .expect("cas turn present");
        assert_eq!(after_cas.entry.get("status"), Some(&json!("canceled")));
    }

    #[test]
    fn meta_session_info_parses_local_worktree_branch_and_routing_fields() {
        let mut fields = serde_json::Map::new();
        fields.insert("machineId".into(), json!("m1"));
        fields.insert("userId".into(), json!("user-1"));
        fields.insert(
            "project".into(),
            json!({
                "kind": "local",
                "localProjectId": "local-project-abc123",
                "path": "/tmp/proj",
                "useWorktree": true,
                "branch": "main",
            }),
        );
        fields.insert("isWorktree".into(), json!(true));
        fields.insert("baseBranch".into(), json!("main"));
        fields.insert("branchName".into(), json!("session/s-wt-1"));
        fields.insert("parentSessionId".into(), json!("s-parent"));
        fields.insert("repoFullName".into(), json!("LodyAI/Lody"));
        fields.insert("deleted".into(), json!(true));

        let parsed = parse_meta_session_info("s-wt-1", &fields);
        assert_eq!(parsed.project_kind.as_deref(), Some("local"));
        assert_eq!(
            parsed.local_project_id.as_deref(),
            Some("local-project-abc123")
        );
        assert_eq!(parsed.local_project_path.as_deref(), Some("/tmp/proj"));
        assert!(parsed.use_worktree);
        assert!(parsed.is_worktree);
        assert_eq!(parsed.project_branch.as_deref(), Some("main"));
        assert_eq!(parsed.base_branch.as_deref(), Some("main"));
        assert_eq!(parsed.branch_name.as_deref(), Some("session/s-wt-1"));
        assert_eq!(parsed.parent_session_id.as_deref(), Some("s-parent"));
        assert_eq!(parsed.repo_full_name.as_deref(), Some("LodyAI/Lody"));
        assert!(parsed.is_deleted);

        let mut legacy = serde_json::Map::new();
        legacy.insert(
            "project".into(),
            json!({
                "type": "local",
                "id": "legacy-pid",
                "rootPath": " /tmp/legacy ",
            }),
        );
        let parsed_legacy = parse_meta_session_info("s-leg-1", &legacy);
        assert_eq!(parsed_legacy.project_kind.as_deref(), Some("local"));
        assert_eq!(
            parsed_legacy.local_project_id.as_deref(),
            Some("legacy-pid")
        );
        assert_eq!(
            parsed_legacy.local_project_path.as_deref(),
            Some("/tmp/legacy")
        );
        assert!(!parsed_legacy.use_worktree);
        assert!(!parsed_legacy.is_worktree);
        assert!(!parsed_legacy.is_deleted);
    }
}
