use crate::hub::{LoroEngineHub, flock_key, value_to_wire, wire_to_value};
use crate::session_loro::{meta_scan, parse_meta_session_info};
use lody_ports::{LoroMetaSessionInfo, PortError, PortErrorKind, PortResult, WorkspaceId};
use loro_repo_engine::{ClientRequest, RoomKey, RpcResult};
use loro_repo_types::{FlockOp, WritePrecondition};
use serde_json::{Value, json};
use std::collections::BTreeMap;

const META_SESSION_CAS_RETRIES: usize = 8;

fn preserves_explicit_null_meta_field(field: &str) -> bool {
    matches!(field, "parentConversationId" | "unreadMessageAt")
}

fn build_session_meta_field_ops(
    room_id: &str,
    fields: &BTreeMap<String, Value>,
) -> PortResult<Vec<FlockOp>> {
    let mut ops = Vec::with_capacity(fields.len());
    for (k, v) in fields {
        if v.is_null() && !preserves_explicit_null_meta_field(k) {
            ops.push(FlockOp::Delete {
                key: flock_key(&["m", room_id, k]),
            });
        } else {
            ops.push(FlockOp::Put {
                key: flock_key(&["m", room_id, k]),
                value: value_to_wire(v)?,
            });
        }
    }
    Ok(ops)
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
    for attempt in 0..META_SESSION_CAS_RETRIES {
        let RpcResult::FlockValue {
            found,
            value,
            room_tx_id,
            ..
        } = hub.execute(ClientRequest::FlockGet {
            namespace: workspace_id.0.clone(),
            room: meta_room.clone(),
            key: flock_key(&["e", &room_id]),
        })?
        else {
            return Err(PortError::new(
                PortErrorKind::Internal,
                "unexpected rpc result for flock_get on session meta",
            ));
        };
        let existing_exists = if found {
            wire_to_value(&value)?.as_bool()
        } else {
            None
        };
        if existing_exists == Some(false) {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                format!("session '{session_id}' has been deleted"),
            ));
        }
        let mut ops = Vec::with_capacity(fields.len() + usize::from(existing_exists.is_none()));
        // Only write `e = true` when the row is absent. Rewriting `true` on an
        // already-live row refreshes its LWW clock and can beat a concurrent
        // deletion from another replica.
        if existing_exists.is_none() {
            ops.push(FlockOp::Put {
                key: flock_key(&["e", &room_id]),
                value: value_to_wire(&json!(true))?,
            });
        }
        ops.extend(build_session_meta_field_ops(&room_id, fields)?);
        if ops.is_empty() {
            return Ok(());
        }
        match hub.execute(ClientRequest::FlockBatch {
            namespace: workspace_id.0.clone(),
            room: meta_room.clone(),
            ops,
            precondition: Some(WritePrecondition::Cas {
                expected_room_tx_id: room_tx_id,
            }),
            writer: None,
        }) {
            Ok(_) => return Ok(()),
            Err(err)
                if err.kind == PortErrorKind::Conflict
                    && attempt + 1 < META_SESSION_CAS_RETRIES =>
            {
                continue;
            }
            Err(err) => return Err(err),
        }
    }
    Err(PortError::new(
        PortErrorKind::Conflict,
        format!("session '{session_id}' meta write conflicted after bounded CAS retries"),
    ))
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
    hub.ensure_room(workspace_id, &meta_room, BTreeMap::new())?;
    let room_id = format!("session-{session_id}");
    for attempt in 0..META_SESSION_CAS_RETRIES {
        let RpcResult::FlockValue {
            found,
            value,
            room_tx_id,
            ..
        } = hub.execute(ClientRequest::FlockGet {
            namespace: workspace_id.0.clone(),
            room: meta_room.clone(),
            key: flock_key(&["e", &room_id]),
        })?
        else {
            return Err(PortError::new(
                PortErrorKind::Internal,
                "unexpected rpc result for flock_get on session meta",
            ));
        };
        if found && wire_to_value(&value)?.as_bool() == Some(false) {
            return Ok(());
        }
        let ops = build_session_meta_field_ops(&room_id, fields)?;
        match hub.execute(ClientRequest::FlockBatch {
            namespace: workspace_id.0.clone(),
            room: meta_room.clone(),
            ops,
            precondition: Some(WritePrecondition::Cas {
                expected_room_tx_id: room_tx_id,
            }),
            writer: None,
        }) {
            Ok(_) => return Ok(()),
            Err(err)
                if err.kind == PortErrorKind::Conflict
                    && attempt + 1 < META_SESSION_CAS_RETRIES =>
            {
                continue;
            }
            Err(err) => return Err(err),
        }
    }
    Err(PortError::new(
        PortErrorKind::Conflict,
        format!("session '{session_id}' meta field update conflicted after bounded CAS retries"),
    ))
}
