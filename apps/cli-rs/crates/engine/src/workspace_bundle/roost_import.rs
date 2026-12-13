use super::{flock_meta_field_value, merge_import_fence, open_flock_from_bytes};
use crate::hub::{LoroEngineHub, flock_key, value_to_wire};
use crate::session_loro::{json_to_loro_value, loro_to_json, roost_read_stored_entries};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use lody_ports::{
    PortError, PortErrorKind, PortResult, WorkspaceBundleApplyRoomRequest, WorkspaceId,
};
use loro::{ExportMode, LoroDoc, LoroList, LoroMap, LoroText};
use loro_repo_engine::{ClientRequest, DocRootContainerKind, RoomKey};
use loro_repo_types::FlockOp;
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, BTreeSet};

const VALID_TURN_ROLES: &[&str] = &["user", "assistant", "system"];
const VALID_TURN_STATUSES: &[&str] = &[
    "prepared",
    "pending",
    "pending_apply",
    "delivery_unknown",
    "seen",
    "processing",
    "handled",
    "failed",
    "canceled",
];

fn invalid_input(msg: impl Into<String>) -> PortError {
    PortError::new(PortErrorKind::InvalidInput, msg)
}

fn internal_err<E: std::fmt::Display>(err: E) -> PortError {
    PortError::new(PortErrorKind::Internal, err.to_string())
}

fn session_root_containers() -> BTreeMap<String, DocRootContainerKind> {
    BTreeMap::from([
        ("session".to_string(), DocRootContainerKind::Map),
        ("history".to_string(), DocRootContainerKind::List),
        ("mq".to_string(), DocRootContainerKind::MovableList),
        ("meta".to_string(), DocRootContainerKind::Map),
    ])
}

fn validate_item(room_id: &str, turn_idx: usize, item_idx: usize, item: &Value) -> PortResult<()> {
    let Some(obj) = item.as_object() else {
        return Err(invalid_input(format!(
            "invalid Roost turn item {turn_idx}.{item_idx} in {room_id}: expected object"
        )));
    };
    let Some(item_type) = obj
        .get("type")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return Err(invalid_input(format!(
            "invalid Roost turn item {turn_idx}.{item_idx} in {room_id}: missing type"
        )));
    };
    match item_type {
        "text" | "thought" => {
            if !obj.get("text").is_some_and(Value::is_string) {
                return Err(invalid_input(format!(
                    "invalid Roost {item_type} item {turn_idx}.{item_idx} in {room_id}: missing text"
                )));
            }
        }
        "file" => {
            let valid_id = obj
                .get("fileId")
                .and_then(Value::as_str)
                .is_some_and(|s| !s.trim().is_empty());
            if !valid_id {
                return Err(invalid_input(format!(
                    "invalid Roost file item {turn_idx}.{item_idx} in {room_id}: missing fileId"
                )));
            }
            if let Some(transport) = obj.get("transport")
                && !matches!(transport.as_str(), Some("local" | "r2"))
            {
                return Err(invalid_input(format!(
                    "invalid Roost file item {turn_idx}.{item_idx} in {room_id}: invalid transport"
                )));
            }
        }
        "image_group" => {
            if !obj.get("images").is_some_and(Value::is_array) {
                return Err(invalid_input(format!(
                    "invalid Roost image_group item {turn_idx}.{item_idx} in {room_id}: missing images"
                )));
            }
        }
        "plan" => {
            if !obj.get("entries").is_some_and(Value::is_array) {
                return Err(invalid_input(format!(
                    "invalid Roost plan item {turn_idx}.{item_idx} in {room_id}: missing entries"
                )));
            }
        }
        "tool_call" => {
            let valid_id = obj.get("toolCallId").is_some_and(Value::is_string);
            let valid_status = obj.get("status").is_some_and(Value::is_string);
            if !valid_id || !valid_status {
                return Err(invalid_input(format!(
                    "invalid Roost tool_call item {turn_idx}.{item_idx} in {room_id}: missing toolCallId or status"
                )));
            }
        }
        "system_notice" => {
            if !obj.get("name").is_some_and(Value::is_string) {
                return Err(invalid_input(format!(
                    "invalid Roost system_notice item {turn_idx}.{item_idx} in {room_id}: missing name"
                )));
            }
        }
        _ => {}
    }
    Ok(())
}

fn validate_turn_entry(room_id: &str, idx: usize, entry: &Value) -> PortResult<()> {
    let Some(obj) = entry.as_object() else {
        return Err(invalid_input(format!(
            "invalid Roost turn {idx} in {room_id}: expected JSON object"
        )));
    };
    if obj.contains_key("rawEntry") || obj.contains_key("lodyHistory") {
        return Err(invalid_input(format!(
            "invalid Roost turn {idx} in {room_id}: unprojected Roost envelope is not supported in bundle"
        )));
    }
    let has_id = obj
        .get("id")
        .and_then(Value::as_str)
        .is_some_and(|s| !s.trim().is_empty());
    if !has_id {
        return Err(invalid_input(format!(
            "invalid Roost turn {idx} in {room_id}: missing non-empty id"
        )));
    }
    let valid_role = obj
        .get("role")
        .and_then(Value::as_str)
        .is_some_and(|r| VALID_TURN_ROLES.contains(&r));
    if !valid_role {
        return Err(invalid_input(format!(
            "invalid Roost turn {idx} in {room_id}: invalid role"
        )));
    }
    if !obj.get("timestamp").is_some_and(Value::is_string) {
        return Err(invalid_input(format!(
            "invalid Roost turn {idx} in {room_id}: missing string timestamp"
        )));
    }
    if let Some(status) = obj.get("status")
        && !status
            .as_str()
            .is_some_and(|s| VALID_TURN_STATUSES.contains(&s))
    {
        return Err(invalid_input(format!(
            "invalid Roost turn {idx} in {room_id}: invalid status"
        )));
    }
    if let Some(items_val) = obj.get("items") {
        let Some(items) = items_val.as_array() else {
            return Err(invalid_input(format!(
                "invalid Roost turn {idx} in {room_id}: items must be an array"
            )));
        };
        for (item_idx, item) in items.iter().enumerate() {
            validate_item(room_id, idx, item_idx, item)?;
        }
    }
    for array_of_objects_key in ["plan", "fileDiff"] {
        if let Some(val) = obj.get(array_of_objects_key) {
            let Some(arr) = val.as_array() else {
                return Err(invalid_input(format!(
                    "invalid Roost turn {idx} in {room_id}: {array_of_objects_key} must be an array"
                )));
            };
            if !arr.iter().all(Value::is_object) {
                return Err(invalid_input(format!(
                    "invalid Roost turn {idx} in {room_id}: {array_of_objects_key} entries must be objects"
                )));
            }
        }
    }
    for object_key in [
        "inputConfig",
        "scheduleRun",
        "derivedFrom",
        "author",
        "modelInfo",
        "tokenUsage",
    ] {
        if let Some(val) = obj.get(object_key)
            && !val.is_object()
        {
            return Err(invalid_input(format!(
                "invalid Roost turn {idx} in {room_id}: {object_key} must be an object"
            )));
        }
    }
    for number_key in ["startedAt", "endedAt", "permissionWaitMs"] {
        if let Some(val) = obj.get(number_key)
            && !val.is_number()
        {
            return Err(invalid_input(format!(
                "invalid Roost turn {idx} in {room_id}: {number_key} must be a number"
            )));
        }
    }
    for bool_key in ["read", "finished", "queuedInput"] {
        if let Some(val) = obj.get(bool_key)
            && !val.is_boolean()
        {
            return Err(invalid_input(format!(
                "invalid Roost turn {idx} in {room_id}: {bool_key} must be a boolean"
            )));
        }
    }
    for string_key in [
        "userTurnId",
        "acpTurnId",
        "userId",
        "e2eeIntent",
        "cancellationReason",
        "sendStatus",
    ] {
        if let Some(val) = obj.get(string_key)
            && !val.is_string()
        {
            return Err(invalid_input(format!(
                "invalid Roost turn {idx} in {room_id}: {string_key} must be a string"
            )));
        }
    }
    Ok(())
}

/// Validates and decodes a `roost-turns/v1` JSON payload according to the TS bundle contract.
pub(super) fn parse_and_validate_roost_turns(
    room_id: &str,
    bytes: &[u8],
) -> PortResult<Vec<Value>> {
    let parsed: Value = serde_json::from_slice(bytes)
        .map_err(|e| invalid_input(format!("invalid Roost turns JSON for {room_id}: {e}")))?;
    let Some(turns) = parsed.as_array() else {
        return Err(invalid_input(format!(
            "Roost turns payload for {room_id} must be a JSON array"
        )));
    };
    for (idx, entry) in turns.iter().enumerate() {
        validate_turn_entry(room_id, idx, entry)?;
    }
    Ok(turns.clone())
}

/// Checks whether a bundled `session/v1` LoroDoc already contains non-empty `history`.
pub(super) fn bundled_session_doc_has_history(room_id: &str, bytes: &[u8]) -> PortResult<bool> {
    if bytes.is_empty() {
        return Ok(false);
    }
    let doc = LoroDoc::new();
    doc.import(bytes)
        .map_err(|e| invalid_input(format!("invalid Loro room {room_id}: {e}")))?;
    Ok(!doc.get_list("history").is_empty())
}

/// Checks whether a target `session-*` LoroDoc already has stored `history` entries without creating a room.
pub(super) fn target_session_doc_has_history(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    target_doc_id: &str,
) -> PortResult<bool> {
    let Some(raw_bytes) = hub.export_raw_bytes_if_exists(
        workspace_id,
        &RoomKey::doc(target_doc_id.to_string()),
        false,
    )?
    else {
        return Ok(false);
    };
    let doc = LoroDoc::new();
    doc.import(&raw_bytes).map_err(|e| {
        PortError::new(
            PortErrorKind::Internal,
            format!("failed to decode target LoroDoc {target_doc_id}: {e}"),
        )
    })?;
    Ok(!doc.get_list("history").is_empty())
}

fn write_loro_text_field(map: &LoroMap, key: &str, text: &str) -> PortResult<()> {
    let lt = map
        .insert_container(key, LoroText::new())
        .map_err(internal_err)?;
    if !text.is_empty() {
        lt.push_str(text).map_err(internal_err)?;
    }
    Ok(())
}

fn write_any_value_to_map(map: &LoroMap, key: &str, value: &Value) -> PortResult<()> {
    match value {
        Value::Object(obj) => {
            let child = map
                .insert_container(key, LoroMap::new())
                .map_err(internal_err)?;
            for (k, v) in obj {
                if k == "$cid" {
                    continue;
                }
                write_any_value_to_map(&child, k, v)?;
            }
            Ok(())
        }
        Value::Array(arr) => {
            let child = map
                .insert_container(key, LoroList::new())
                .map_err(internal_err)?;
            for item in arr {
                write_any_value_to_list(&child, item)?;
            }
            Ok(())
        }
        _ => map
            .insert(key, json_to_loro_value(value))
            .map_err(internal_err),
    }
}

fn write_any_value_to_list(list: &LoroList, value: &Value) -> PortResult<()> {
    match value {
        Value::Object(obj) => {
            let child = list.push_container(LoroMap::new()).map_err(internal_err)?;
            for (k, v) in obj {
                if k == "$cid" {
                    continue;
                }
                write_any_value_to_map(&child, k, v)?;
            }
            Ok(())
        }
        Value::Array(arr) => {
            let child = list.push_container(LoroList::new()).map_err(internal_err)?;
            for item in arr {
                write_any_value_to_list(&child, item)?;
            }
            Ok(())
        }
        _ => list.push(json_to_loro_value(value)).map_err(internal_err),
    }
}

fn write_tool_content_item(list: &LoroList, item: &Value) -> PortResult<()> {
    let Some(obj) = item.as_object() else {
        return write_any_value_to_list(list, item);
    };
    let map = list.push_container(LoroMap::new()).map_err(internal_err)?;
    for (k, v) in obj {
        if k == "$cid" {
            continue;
        }
        if matches!(k.as_str(), "text" | "output")
            && let Some(text) = v.as_str()
        {
            write_loro_text_field(&map, k, text)?;
        } else if k == "content"
            && let Some(nested_obj) = v.as_object()
        {
            let nested = map
                .insert_container("content", LoroMap::new())
                .map_err(internal_err)?;
            for (nk, nv) in nested_obj {
                if nk == "$cid" {
                    continue;
                }
                if nk == "text"
                    && let Some(text) = nv.as_str()
                {
                    write_loro_text_field(&nested, nk, text)?;
                } else {
                    write_any_value_to_map(&nested, nk, nv)?;
                }
            }
        } else {
            write_any_value_to_map(&map, k, v)?;
        }
    }
    Ok(())
}

fn write_script_step_item(list: &LoroList, item: &Value) -> PortResult<()> {
    let Some(obj) = item.as_object() else {
        return write_any_value_to_list(list, item);
    };
    let map = list.push_container(LoroMap::new()).map_err(internal_err)?;
    for (k, v) in obj {
        if k == "$cid" {
            continue;
        }
        if k == "output"
            && let Some(text) = v.as_str()
        {
            write_loro_text_field(&map, k, text)?;
        } else {
            write_any_value_to_map(&map, k, v)?;
        }
    }
    Ok(())
}

fn write_history_item(items: &LoroList, item: &Value, allow_run: bool) -> PortResult<()> {
    let Some(obj) = item.as_object() else {
        return write_any_value_to_list(items, item);
    };
    let map = items.push_container(LoroMap::new()).map_err(internal_err)?;
    for (k, v) in obj {
        if k == "$cid" {
            continue;
        }
        match k.as_str() {
            "text" | "markdown" if v.is_string() => {
                if let Some(text) = v.as_str() {
                    write_loro_text_field(&map, k, text)?;
                }
            }
            "content" if v.is_array() => {
                let list = map
                    .insert_container("content", LoroList::new())
                    .map_err(internal_err)?;
                if let Some(arr) = v.as_array() {
                    for entry in arr {
                        write_tool_content_item(&list, entry)?;
                    }
                }
            }
            "steps" if v.is_array() => {
                let list = map
                    .insert_container("steps", LoroList::new())
                    .map_err(internal_err)?;
                if let Some(arr) = v.as_array() {
                    for step in arr {
                        write_script_step_item(&list, step)?;
                    }
                }
            }
            "run" if allow_run && v.is_object() => {
                let run_map = map
                    .insert_container("run", LoroMap::new())
                    .map_err(internal_err)?;
                if let Some(run_obj) = v.as_object() {
                    for (rk, rv) in run_obj {
                        if rk == "$cid" {
                            continue;
                        }
                        if rk == "items"
                            && let Some(sub_items) = rv.as_array()
                        {
                            let sub_list = run_map
                                .insert_container("items", LoroList::new())
                                .map_err(internal_err)?;
                            for sub in sub_items {
                                write_history_item(&sub_list, sub, false)?;
                            }
                        } else {
                            write_any_value_to_map(&run_map, rk, rv)?;
                        }
                    }
                }
            }
            _ => write_any_value_to_map(&map, k, v)?,
        }
    }
    Ok(())
}

/// Materializes a turn into `history` matching TS `sessionDocSchema` container layout.
fn write_roost_turn_to_history(history: &LoroList, turn: &Value) -> PortResult<()> {
    let Some(obj) = turn.as_object() else {
        return Err(invalid_input("Roost turn must be a JSON object"));
    };
    let map = history
        .push_container(LoroMap::new())
        .map_err(internal_err)?;
    for (k, v) in obj {
        if k == "$cid" || v.is_null() {
            continue;
        }
        if k == "items"
            && let Some(arr) = v.as_array()
        {
            let items = map
                .insert_container("items", LoroList::new())
                .map_err(internal_err)?;
            for item in arr {
                write_history_item(&items, item, true)?;
            }
        } else {
            write_any_value_to_map(&map, k, v)?;
        }
    }
    Ok(())
}

fn materialize_expected_history_json(turns: &[Value]) -> PortResult<Value> {
    let temp = LoroDoc::new();
    let history = temp.get_list("history");
    for turn in turns {
        write_roost_turn_to_history(&history, turn)?;
    }
    temp.commit();
    Ok(loro_to_json(&history.get_deep_value()))
}

fn build_roost_import_fence(
    turns: &[Value],
    source_meta_bytes: &[u8],
    target_doc_id: &str,
    target_workspace_id: &str,
    actor_user_id: &str,
    peer_id: &str,
) -> PortResult<Value> {
    let mut turn_ids = BTreeSet::new();
    for turn in turns {
        if turn.get("role").and_then(Value::as_str) == Some("user")
            && let Some(id) = turn.get("id").and_then(Value::as_str)
            && !id.is_empty()
        {
            turn_ids.insert(id.to_string());
        }
    }

    if !source_meta_bytes.is_empty() {
        let mut source_meta = open_flock_from_bytes(Some(source_meta_bytes), peer_id)?;
        for field in ["latestUserMsgId", "processingUserMsgId"] {
            if let Some(Value::String(id)) =
                flock_meta_field_value(&mut source_meta, target_doc_id, field)
                && !id.is_empty()
            {
                turn_ids.insert(id);
            }
        }
        for field in ["steerTurnStatuses", "queuePromotionLedger"] {
            if let Some(Value::Object(map)) =
                flock_meta_field_value(&mut source_meta, target_doc_id, field)
            {
                for (id, record) in map {
                    turn_ids.insert(id);
                    if let Some(user_turn_id) = record.get("userTurnId").and_then(Value::as_str)
                        && !user_turn_id.is_empty()
                    {
                        turn_ids.insert(user_turn_id.to_string());
                    }
                }
            }
        }
    }

    let mut obj = Map::new();
    obj.insert("workspaceId".to_string(), json!(target_workspace_id));
    obj.insert(
        "turnIds".to_string(),
        Value::Array(turn_ids.into_iter().map(Value::String).collect()),
    );
    obj.insert("queueItemIds".to_string(), Value::Array(Vec::new()));
    if !actor_user_id.trim().is_empty() {
        obj.insert("importedBy".to_string(), json!(actor_user_id));
    }
    Ok(Value::Object(obj))
}

/// Rewrites bundled `roost-turns/v1` turns into the target session's Loro history, and
/// atomically commits `historyBackend = "loro"` together with any cross-workspace `importFence`.
pub(super) fn apply_roost_turns_import(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    request: &WorkspaceBundleApplyRoomRequest<'_>,
) -> PortResult<()> {
    apply_roost_turns_import_with(hub, workspace_id, request, |meta_room, ops| {
        hub.ensure_room(workspace_id, meta_room, BTreeMap::new())?;
        drop(hub.execute(ClientRequest::FlockBatch {
            namespace: workspace_id.0.clone(),
            room: meta_room.clone(),
            ops,
            precondition: None,
            writer: None,
        })?);
        Ok(())
    })
}

fn apply_roost_turns_import_with<F>(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    request: &WorkspaceBundleApplyRoomRequest<'_>,
    commit_meta: F,
) -> PortResult<()>
where
    F: FnOnce(&RoomKey, Vec<FlockOp>) -> PortResult<()>,
{
    let session_id = request
        .target_id
        .strip_prefix("session-")
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            invalid_input(format!(
                "invalid Roost target room id '{}'",
                request.target_id
            ))
        })?;
    let turns = parse_and_validate_roost_turns(request.source_room_id, request.bytes)?;
    if !roost_read_stored_entries(hub, workspace_id, session_id)?.is_empty() {
        return Err(PortError::new(
            PortErrorKind::Conflict,
            format!(
                "target session '{}' already has Roost turns that would be hidden by Loro rewrite",
                request.target_id
            ),
        ));
    }

    let doc_lock = hub.session_doc_lock(workspace_id, session_id);
    let _doc_guard = doc_lock.lock();
    let room = RoomKey::doc(request.target_id.to_string());
    hub.ensure_room(workspace_id, &room, session_root_containers())?;

    let doc = hub.load_doc_replica(workspace_id, &room)?;
    doc.set_peer_id(hub.session_peer_id())
        .map_err(internal_err)?;
    let before_vv = doc.oplog_vv();
    let history = doc.get_list("history");

    if history.is_empty() {
        let session_map = doc.get_map("session");
        if session_map.get("id").is_none() {
            session_map.insert("id", session_id).map_err(internal_err)?;
        }
        for turn in &turns {
            write_roost_turn_to_history(&history, turn)?;
        }
        doc.commit();
        let delta = doc
            .export(ExportMode::updates(&before_vv))
            .map_err(internal_err)?;
        if !delta.is_empty() {
            drop(hub.execute(ClientRequest::LoroImportRaw {
                namespace: workspace_id.0.clone(),
                room,
                bytes_b64: STANDARD.encode(delta),
                writer: None,
            })?);
        }
    } else {
        let existing_json = loro_to_json(&history.get_deep_value());
        let expected_json = materialize_expected_history_json(&turns)?;
        if existing_json != expected_json {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                format!(
                    "target session '{}' already has conflicting Loro history",
                    request.target_id
                ),
            ));
        }
    }

    let meta_room = RoomKey::meta();
    let mut meta_ops = vec![FlockOp::Put {
        key: flock_key(&["m", request.target_id, "historyBackend"]),
        value: value_to_wire(&json!("loro"))?,
    }];

    let target_ws = &workspace_id.0;
    let cross_workspace = request.source_workspace_id != target_ws;
    if cross_workspace && request.state != Some("unchanged") {
        let peer_id = hub.machine_id().0.clone();
        let next_fence = build_roost_import_fence(
            &turns,
            request.source_meta_bytes,
            request.target_id,
            target_ws,
            request.actor_user_id,
            &peer_id,
        )?;
        let previous = hub.flock_get_optional(
            workspace_id,
            &meta_room,
            &["m", request.target_id, "importFence"],
        )?;
        let merged = merge_import_fence(previous.as_ref(), next_fence);
        meta_ops.push(FlockOp::Put {
            key: flock_key(&["m", request.target_id, "importFence"]),
            value: value_to_wire(&merged)?,
        });
    }

    commit_meta(&meta_room, meta_ops)
}

#[cfg(test)]
mod tests {
    use super::*;
    use flock::{Flock, FormatConfig};
    use lody_ports::{
        DataPlaneDelta, DataPlaneRoom, DataPlaneSyncPort, MachineId,
        WorkspaceBundleImportPlanRequest, WorkspaceBundleImportRoomInput, WorkspaceBundleRoomModel,
    };
    use loro::ValueOrContainer;

    fn meta_bytes_for(entries: &[(&[&str], Value)]) -> Vec<u8> {
        let mut meta = Flock::create(FormatConfig::v1(), "p-meta").expect("flock");
        for (idx, (key, val)) in entries.iter().enumerate() {
            let key_vals = key
                .iter()
                .map(|s| Value::String((*s).to_string()))
                .collect();
            meta.put(key_vals, val.clone(), Some(1_000 + idx as i64))
                .expect("put meta");
        }
        meta.export_file_bytes().expect("export meta")
    }

    #[test]
    fn validates_roost_turns_and_rejects_malformed_or_unprojected_envelopes() {
        assert!(parse_and_validate_roost_turns("roost:session-s1", b"[]").is_ok());

        for bad in [
            b"not-json".as_slice(),
            br#"{"id":"u1"}"#.as_slice(),
            br#"[{"role":"user","timestamp":"2026-11-19T00:00:00.000Z"}]"#.as_slice(),
            br#"[{"id":"u1","role":"tool","timestamp":"2026-11-19T00:00:00.000Z"}]"#.as_slice(),
            br#"[{"id":"u1","role":"user"}]"#.as_slice(),
            br#"[{"id":"u1","role":"user","timestamp":"2026-11-19T00:00:00.000Z","status":"bogus"}]"#.as_slice(),
            br#"[{"id":"u1","role":"user","timestamp":"2026-11-19T00:00:00.000Z","items":[{"type":"text"}]}]"#.as_slice(),
            br#"[{"rawEntry":{"id":"u1","role":"user","timestamp":"2026-11-19T00:00:00.000Z"}}]"#.as_slice(),
            br#"[{"lodyHistory":{"version":"1"},"id":"u1","role":"user","timestamp":"2026-11-19T00:00:00.000Z"}]"#.as_slice(),
        ] {
            let err = parse_and_validate_roost_turns("roost:session-s1", bad)
                .expect_err("malformed roost payload must fail preflight");
            assert_eq!(err.kind, PortErrorKind::InvalidInput);
        }
    }

    #[test]
    fn cross_workspace_roost_import_materializes_loro_containers_preserves_roles_and_fences() {
        let hub = LoroEngineHub::in_memory(MachineId("m-dst".to_string()));
        let ws_a = "ws_a";
        let ws_b = WorkspaceId("ws_b".to_string());

        let meta_bytes = meta_bytes_for(&[
            (&["e", "session-r1"], json!(true)),
            (&["m", "session-r1", "title"], json!("TS Roost Chat")),
            (&["m", "session-r1", "historyBackend"], json!("roost")),
            (&["m", "session-r1", "latestUserMsgId"], json!("u-pending")),
        ]);

        let turns = json!([
            {
                "id": "u1",
                "role": "user",
                "timestamp": "2026-11-19T00:00:00.000Z",
                "status": "handled",
                "userId": "ts-user-1",
                "author": { "v": 1, "kind": "user", "name": "Alice" },
                "items": [{ "type": "text", "text": "check role" }],
                "inputConfig": {
                    "prompt": "check role",
                    "agentRoleId": null,
                    "agentRoleRevision": 2,
                    "agentRoleSnapshot": { "name": "Reviewer" }
                }
            },
            {
                "id": "a1",
                "role": "assistant",
                "userTurnId": "u1",
                "timestamp": "2026-11-19T00:00:01.000Z",
                "finished": true,
                "items": [
                    { "type": "thought", "text": "thinking" },
                    {
                        "type": "tool_call",
                        "toolCallId": "tc-1",
                        "status": "completed",
                        "content": [{ "type": "content", "content": { "type": "text", "text": "ok" } }]
                    },
                    { "type": "text", "text": "done" }
                ],
                "modelInfo": { "modelId": "m-1", "name": "Model One", "description": null }
            },
            {
                "id": "sys-1",
                "role": "system",
                "userTurnId": "u1",
                "timestamp": "2026-11-19T00:00:02.000Z",
                "items": [{ "type": "system_notice", "name": "task_proposal", "meta": { "proposalId": "p1" } }]
            }
        ]);
        let roost_bytes = serde_json::to_vec(&turns).expect("json");

        let plan_res = hub
            .plan_workspace_bundle_import_impl(
                &ws_b,
                &WorkspaceBundleImportPlanRequest {
                    digest: "1".repeat(64),
                    source_workspace_id: ws_a.to_string(),
                    actor_user_id: "local-oss".to_string(),
                    rooms: vec![
                        WorkspaceBundleImportRoomInput {
                            id: "meta".to_string(),
                            model: WorkspaceBundleRoomModel::Meta,
                            codec: "meta/v1".to_string(),
                            encoding: "flock-file/v1".to_string(),
                            bytes: meta_bytes.clone(),
                        },
                        WorkspaceBundleImportRoomInput {
                            id: "roost:session-r1".to_string(),
                            model: WorkspaceBundleRoomModel::Roost,
                            codec: "roost-turns/v1".to_string(),
                            encoding: "json/v1".to_string(),
                            bytes: roost_bytes.clone(),
                        },
                    ],
                    gaps: Vec::new(),
                    resume_roost_room_ids: BTreeSet::new(),
                },
            )
            .expect("plan");

        assert!(!plan_res.has_unsupported_roost_writes);
        assert!(plan_res.plan.gaps.is_empty());
        assert_eq!(plan_res.ordered_rooms.len(), 2);
        // Meta (rank 2) must run before Roost (rank 3).
        assert_eq!(plan_res.ordered_rooms[0].plan.id, "meta");
        assert_eq!(plan_res.ordered_rooms[1].plan.id, "roost:session-r1");
        assert_eq!(plan_res.ordered_rooms[1].plan.action, "merge");
        assert_eq!(plan_res.ordered_rooms[1].plan.state.as_deref(), Some("new"));
        assert_eq!(
            plan_res.ordered_rooms[1].plan.label.as_deref(),
            Some("TS Roost Chat")
        );

        for planned in &plan_res.ordered_rooms {
            let bytes = if planned.model == WorkspaceBundleRoomModel::Meta {
                meta_bytes.as_slice()
            } else {
                roost_bytes.as_slice()
            };
            hub.apply_workspace_bundle_room_impl(
                &ws_b,
                &WorkspaceBundleApplyRoomRequest {
                    source_room_id: &planned.plan.id,
                    target_id: &planned.target_id,
                    model: planned.model,
                    codec: &planned.codec,
                    state: planned.plan.state.as_deref(),
                    bytes,
                    source_workspace_id: ws_a,
                    source_meta_bytes: &meta_bytes,
                    withheld_meta_ids: &plan_res.withheld_meta_ids,
                    actor_user_id: "local-oss",
                },
            )
            .expect("apply room");
        }

        let dp: &dyn DataPlaneSyncPort = hub.as_ref();
        let meta_entry = dp
            .read_session_meta_entry(&ws_b, "r1")
            .expect("meta")
            .expect("present");
        assert_eq!(meta_entry.history_backend.as_deref(), Some("loro"));

        let stored = dp
            .read_loro_session_history_entries(&ws_b, "r1")
            .expect("read history");
        assert_eq!(stored.len(), 3);
        assert_eq!(stored[0]["id"], "u1");
        assert_eq!(stored[0]["role"], "user");
        assert_eq!(stored[0]["inputConfig"]["agentRoleId"], Value::Null);
        assert_eq!(stored[0]["inputConfig"]["agentRoleRevision"], 2);
        assert_eq!(stored[1]["role"], "assistant");
        assert_eq!(stored[1]["items"][1]["content"][0]["content"]["text"], "ok");
        assert_eq!(stored[2]["role"], "system");

        // Verify LoroText container is used for streaming text fields.
        let doc = hub
            .load_doc_replica(&ws_b, &RoomKey::doc("session-r1".to_string()))
            .expect("doc");
        let u1_map = doc
            .get_list("history")
            .get(0)
            .expect("u1")
            .into_container()
            .expect("container")
            .into_map()
            .expect("map");
        let u1_items = u1_map
            .get("items")
            .expect("items")
            .into_container()
            .expect("container")
            .into_list()
            .expect("list");
        let text_item = u1_items
            .get(0)
            .expect("item 0")
            .into_container()
            .expect("container")
            .into_map()
            .expect("map");
        assert!(matches!(
            text_item.get("text"),
            Some(ValueOrContainer::Container(c)) if c.clone().into_text().is_ok()
        ));

        // Cross-workspace fence covers user turn u1 and pending latestUserMsgId u-pending.
        let fence = dp
            .flock_get_value(
                &ws_b,
                &DataPlaneRoom::Meta,
                &["m", "session-r1", "importFence"],
            )
            .expect("get fence")
            .expect("fence present");
        assert_eq!(fence["workspaceId"], "ws_b");
        assert_eq!(fence["importedBy"], "local-oss");
        let fenced_ids: BTreeSet<String> = fence["turnIds"]
            .as_array()
            .expect("turnIds")
            .iter()
            .filter_map(|v| v.as_str().map(str::to_string))
            .collect();
        assert_eq!(
            fenced_ids,
            BTreeSet::from(["u-pending".to_string(), "u1".to_string()])
        );

        // Retrying apply_roost_turns_import before journal update must be idempotent without duplicating turns.
        hub.apply_workspace_bundle_room_impl(
            &ws_b,
            &WorkspaceBundleApplyRoomRequest {
                source_room_id: "roost:session-r1",
                target_id: "session-r1",
                model: WorkspaceBundleRoomModel::Roost,
                codec: "roost-turns/v1",
                state: Some("new"),
                bytes: &roost_bytes,
                source_workspace_id: ws_a,
                source_meta_bytes: &meta_bytes,
                withheld_meta_ids: &plan_res.withheld_meta_ids,
                actor_user_id: "local-oss",
            },
        )
        .expect("idempotent retry");
        assert_eq!(
            dp.read_loro_session_history_entries(&ws_b, "r1")
                .expect("history after retry")
                .len(),
            3
        );
    }

    #[test]
    fn protects_existing_target_loro_session_with_newer_source_meta_clock_on_roost_exists() {
        let hub = LoroEngineHub::in_memory(MachineId("m-dst".to_string()));
        let ws = WorkspaceId("ws_same".to_string());
        let dp: &dyn DataPlaneSyncPort = hub.as_ref();

        // Target already has an active Loro session-r2 with existing turns.
        dp.flock_put_batch(
            &ws,
            &DataPlaneRoom::Meta,
            &[
                (&["e", "session-r2"], &json!(true)),
                (&["m", "session-r2", "title"], &json!("Target Loro")),
                (&["m", "session-r2", "historyBackend"], &json!("loro")),
            ],
        )
        .expect("seed target meta");
        let existing_doc = LoroDoc::new();
        let entry = existing_doc
            .get_list("history")
            .push_container(LoroMap::new())
            .expect("push");
        entry.insert("id", "existing-1").expect("id");
        entry.insert("role", "user").expect("role");
        existing_doc.commit();
        dp.import_room_delta(
            &ws,
            &DataPlaneRoom::Doc {
                doc_id: "session-r2".to_string(),
            },
            DataPlaneDelta::DocUpdate {
                data_base64: STANDARD
                    .encode(existing_doc.export(ExportMode::Snapshot).expect("snapshot")),
            },
        )
        .expect("seed target doc");

        // Bundle carries roost:session-r2 (without session-r2 doc) and a newer Meta HLC claiming roost.
        let mut src_meta = Flock::create(FormatConfig::v1(), "p-src-meta").expect("flock");
        for (field, val) in [
            (
                vec![
                    Value::String("e".into()),
                    Value::String("session-r2".into()),
                ],
                json!(true),
            ),
            (
                vec![
                    Value::String("m".into()),
                    Value::String("session-r2".into()),
                    Value::String("historyBackend".into()),
                ],
                json!("roost"),
            ),
            (
                vec![
                    Value::String("m".into()),
                    Value::String("session-r2".into()),
                    Value::String("title".into()),
                ],
                json!("Bundle Roost"),
            ),
        ] {
            src_meta
                .put(field, val, Some(9_999_999_999_999))
                .expect("put");
        }
        let meta_bytes = src_meta.export_file_bytes().expect("export");
        let roost_bytes = br#"[{"id":"u1","role":"user","timestamp":"2026-11-19T00:00:00.000Z"}]"#;

        let plan_res = hub
            .plan_workspace_bundle_import_impl(
                &ws,
                &WorkspaceBundleImportPlanRequest {
                    digest: "2".repeat(64),
                    source_workspace_id: ws.0.clone(),
                    actor_user_id: "local-oss".to_string(),
                    rooms: vec![
                        WorkspaceBundleImportRoomInput {
                            id: "meta".to_string(),
                            model: WorkspaceBundleRoomModel::Meta,
                            codec: "meta/v1".to_string(),
                            encoding: "flock-file/v1".to_string(),
                            bytes: meta_bytes.clone(),
                        },
                        WorkspaceBundleImportRoomInput {
                            id: "roost:session-r2".to_string(),
                            model: WorkspaceBundleRoomModel::Roost,
                            codec: "roost-turns/v1".to_string(),
                            encoding: "json/v1".to_string(),
                            bytes: roost_bytes.to_vec(),
                        },
                    ],
                    gaps: Vec::new(),
                    resume_roost_room_ids: BTreeSet::new(),
                },
            )
            .expect("plan");

        let roost_plan = plan_res
            .ordered_rooms
            .iter()
            .find(|r| r.plan.id == "roost:session-r2")
            .expect("roost plan");
        assert_eq!(roost_plan.plan.action, "skip");
        assert_eq!(roost_plan.plan.reason.as_deref(), Some("roost-exists"));
        assert!(
            plan_res
                .withheld_meta_ids
                .contains(&"session-r2".to_string()),
            "target session-r2 meta must be withheld when roost-exists protects existing Loro session"
        );

        hub.apply_workspace_bundle_room_impl(
            &ws,
            &WorkspaceBundleApplyRoomRequest {
                source_room_id: "meta",
                target_id: "meta",
                model: WorkspaceBundleRoomModel::Meta,
                codec: "meta/v1",
                state: Some("unchanged"),
                bytes: &meta_bytes,
                source_workspace_id: &ws.0,
                source_meta_bytes: &meta_bytes,
                withheld_meta_ids: &plan_res.withheld_meta_ids,
                actor_user_id: "local-oss",
            },
        )
        .expect("apply meta");

        assert_eq!(
            dp.flock_get_value(
                &ws,
                &DataPlaneRoom::Meta,
                &["m", "session-r2", "historyBackend"]
            )
            .expect("backend"),
            Some(json!("loro"))
        );
        assert_eq!(
            dp.flock_get_value(&ws, &DataPlaneRoom::Meta, &["m", "session-r2", "title"])
                .expect("title"),
            Some(json!("Target Loro"))
        );
        let history = dp
            .read_loro_session_history_entries(&ws, "r2")
            .expect("history");
        assert_eq!(history.len(), 1);
        assert_eq!(history[0]["id"], "existing-1");
    }

    #[test]
    fn meta_write_failure_keeps_backend_roost_and_atomic_retry_fences_pending_turns() {
        let hub = LoroEngineHub::in_memory(MachineId("m-fail".to_string()));
        let ws_a = "ws_a";
        let ws_b = WorkspaceId("ws_b".to_string());
        let dp: &dyn DataPlaneSyncPort = hub.as_ref();

        let meta_bytes = meta_bytes_for(&[
            (&["e", "session-rfail"], json!(true)),
            (&["m", "session-rfail", "title"], json!("Pending Roost")),
            (&["m", "session-rfail", "historyBackend"], json!("roost")),
        ]);
        let roost_bytes = serde_json::to_vec(&json!([
            {
                "id": "u-pending-1",
                "role": "user",
                "timestamp": "2026-11-19T00:00:00.000Z",
                "status": "pending",
                "items": [{ "type": "text", "text": "must not auto-run" }],
                "inputConfig": { "prompt": "must not auto-run" }
            }
        ]))
        .expect("json");

        // Apply Meta room (sets historyBackend="roost").
        hub.apply_workspace_bundle_room_impl(
            &ws_b,
            &WorkspaceBundleApplyRoomRequest {
                source_room_id: "meta",
                target_id: "meta",
                model: WorkspaceBundleRoomModel::Meta,
                codec: "meta/v1",
                state: Some("new"),
                bytes: &meta_bytes,
                source_workspace_id: ws_a,
                source_meta_bytes: &meta_bytes,
                withheld_meta_ids: &[],
                actor_user_id: "local-oss",
            },
        )
        .expect("apply meta");

        // Inject failure at the atomic Meta batch commit step after LoroImportRaw succeeds.
        let req = WorkspaceBundleApplyRoomRequest {
            source_room_id: "roost:session-rfail",
            target_id: "session-rfail",
            model: WorkspaceBundleRoomModel::Roost,
            codec: "roost-turns/v1",
            state: Some("new"),
            bytes: &roost_bytes,
            source_workspace_id: ws_a,
            source_meta_bytes: &meta_bytes,
            withheld_meta_ids: &[],
            actor_user_id: "local-oss",
        };
        let err = apply_roost_turns_import_with(&hub, &ws_b, &req, |_, _| {
            Err(PortError::new(
                PortErrorKind::Unavailable,
                "injected meta commit failure",
            ))
        })
        .expect_err("injected meta write failure must fail room apply");
        assert_eq!(err.kind, PortErrorKind::Unavailable);

        // Backend must stay "roost", fence must not be half-written, and pending turns stay empty.
        assert_eq!(
            dp.flock_get_value(
                &ws_b,
                &DataPlaneRoom::Meta,
                &["m", "session-rfail", "historyBackend"]
            )
            .expect("read backend"),
            Some(json!("roost"))
        );
        assert!(
            dp.flock_get_value(
                &ws_b,
                &DataPlaneRoom::Meta,
                &["m", "session-rfail", "importFence"]
            )
            .expect("read fence")
            .is_none()
        );
        assert!(
            dp.read_pending_loro_session_turns(&ws_b, "rfail")
                .expect("pending before retry")
                .is_empty()
        );

        // Retry completes atomically with both historyBackend="loro" and importFence, and pending turns remain fenced.
        apply_roost_turns_import(&hub, &ws_b, &req).expect("retry succeeds");
        assert_eq!(
            dp.flock_get_value(
                &ws_b,
                &DataPlaneRoom::Meta,
                &["m", "session-rfail", "historyBackend"]
            )
            .expect("read backend after retry"),
            Some(json!("loro"))
        );
        let fence = dp
            .flock_get_value(
                &ws_b,
                &DataPlaneRoom::Meta,
                &["m", "session-rfail", "importFence"],
            )
            .expect("read fence after retry")
            .expect("fence present");
        assert_eq!(fence["workspaceId"], "ws_b");
        assert!(
            fence["turnIds"]
                .as_array()
                .expect("turnIds")
                .iter()
                .any(|v| v == "u-pending-1")
        );
        assert!(
            dp.read_pending_loro_session_turns(&ws_b, "rfail")
                .expect("pending after retry")
                .is_empty()
        );
        assert_eq!(
            dp.read_loro_session_history_entries(&ws_b, "rfail")
                .expect("history after retry")
                .len(),
            1
        );
    }

    #[test]
    fn rejects_same_id_sequence_with_different_content_without_mutating_target() {
        let hub = LoroEngineHub::in_memory(MachineId("m-sameid".to_string()));
        let ws_a = "ws_a";
        let ws_b = WorkspaceId("ws_b".to_string());
        let dp: &dyn DataPlaneSyncPort = hub.as_ref();

        dp.flock_put_batch(
            &ws_b,
            &DataPlaneRoom::Meta,
            &[
                (&["e", "session-same"], &json!(true)),
                (&["m", "session-same", "historyBackend"], &json!("loro")),
            ],
        )
        .expect("seed meta");
        let existing_doc = LoroDoc::new();
        let item = existing_doc
            .get_list("history")
            .push_container(LoroMap::new())
            .expect("push")
            .insert_container("items", LoroList::new())
            .expect("items")
            .push_container(LoroMap::new())
            .expect("item");
        item.insert("type", "text").expect("type");
        item.insert_container("text", LoroText::new())
            .expect("text")
            .push_str("target original")
            .expect("push_str");
        let entry = existing_doc
            .get_list("history")
            .get(0)
            .expect("0")
            .into_container()
            .expect("c")
            .into_map()
            .expect("m");
        entry.insert("id", "u1").expect("id");
        entry.insert("role", "user").expect("role");
        entry
            .insert("timestamp", "2026-11-19T00:00:00.000Z")
            .expect("ts");
        existing_doc.commit();
        dp.import_room_delta(
            &ws_b,
            &DataPlaneRoom::Doc {
                doc_id: "session-same".to_string(),
            },
            DataPlaneDelta::DocUpdate {
                data_base64: STANDARD
                    .encode(existing_doc.export(ExportMode::Snapshot).expect("snapshot")),
            },
        )
        .expect("seed target doc");

        let meta_bytes = meta_bytes_for(&[(&["e", "session-same"], json!(true))]);
        let different_roost = serde_json::to_vec(&json!([
            {
                "id": "u1",
                "role": "user",
                "timestamp": "2026-11-19T00:00:00.000Z",
                "items": [{ "type": "text", "text": "bundle DIFFERENT" }]
            }
        ]))
        .expect("json");

        let err = apply_roost_turns_import(
            &hub,
            &ws_b,
            &WorkspaceBundleApplyRoomRequest {
                source_room_id: "roost:session-same",
                target_id: "session-same",
                model: WorkspaceBundleRoomModel::Roost,
                codec: "roost-turns/v1",
                state: Some("new"),
                bytes: &different_roost,
                source_workspace_id: ws_a,
                source_meta_bytes: &meta_bytes,
                withheld_meta_ids: &[],
                actor_user_id: "local-oss",
            },
        )
        .expect_err("same turn IDs with different content must conflict");
        assert_eq!(err.kind, PortErrorKind::Conflict);
        assert!(
            dp.flock_get_value(
                &ws_b,
                &DataPlaneRoom::Meta,
                &["m", "session-same", "importFence"]
            )
            .expect("read fence")
            .is_none()
        );
        let history = dp
            .read_loro_session_history_entries(&ws_b, "same")
            .expect("history");
        assert_eq!(history.len(), 1);
        assert_eq!(history[0]["items"][0]["text"], "target original");
    }
}
