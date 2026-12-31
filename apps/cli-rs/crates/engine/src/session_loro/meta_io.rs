use crate::hub::{LoroEngineHub, flock_key, value_to_wire, wire_to_value};
use crate::session_loro::{meta_scan, parse_meta_session_info};
use lody_ports::{LoroMetaSessionInfo, PortError, PortErrorKind, PortResult, WorkspaceId};
use loro_repo_engine::{ClientRequest, RoomKey, RpcResult};
use loro_repo_types::{FlockOp, FlockReadBudget, FlockReadSelector, FlockStateEntry};
use serde_json::{Value, json};
use std::collections::BTreeMap;

const META_SESSION_CONDITIONAL_RETRIES: usize = 8;
const META_EXISTENCE_READ_BUDGET: FlockReadBudget = FlockReadBudget {
    max_rows: 16,
    max_bytes: 16 * 1024,
};

/// Tri-state session metadata fields where JSON `null` has distinct semantics from an
/// absent (`undefined`) key and must be persisted verbatim rather than deleted:
/// - `parentConversationId`: `null` detaches as standalone; absent falls back to `openedBySessionId`.
/// - `unreadMessageAt`: `null` suppresses human unread; absent falls back to `lastMessageAt`.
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

fn live_bool_from_read_many(results: &[Vec<FlockStateEntry>]) -> PortResult<Option<bool>> {
    let Some(entry) = results
        .first()
        .and_then(|rows| rows.iter().find(|row| !row.deleted))
    else {
        return Ok(None);
    };
    Ok(wire_to_value(&entry.value)?.as_bool())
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
    let selectors = vec![FlockReadSelector::Key {
        key: flock_key(&["e", &room_id]),
    }];
    for attempt in 0..META_SESSION_CONDITIONAL_RETRIES {
        let RpcResult::FlockReadMany {
            results, read_set, ..
        } = hub.execute(ClientRequest::FlockReadMany {
            namespace: workspace_id.0.clone(),
            room: meta_room.clone(),
            selectors: selectors.clone(),
            budget: META_EXISTENCE_READ_BUDGET,
        })?
        else {
            return Err(PortError::new(
                PortErrorKind::Internal,
                "unexpected rpc result for flock_read_many on session meta",
            ));
        };
        let existing_exists = live_bool_from_read_many(&results)?;
        if existing_exists == Some(false) {
            return Err(PortError::session_deleted(session_id));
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
        // Condition strictly on this session's `["e", "session-<id>"]` read set so
        // unrelated Meta writes never contend with live session updates.
        match hub.execute(ClientRequest::FlockBatchConditional {
            namespace: workspace_id.0.clone(),
            room: meta_room.clone(),
            ops,
            read_set,
            writer: None,
        }) {
            Ok(_) => return Ok(()),
            Err(err)
                if err.kind == PortErrorKind::Conflict
                    && attempt + 1 < META_SESSION_CONDITIONAL_RETRIES =>
            {
                continue;
            }
            Err(err) => return Err(err),
        }
    }
    Err(PortError::new(
        PortErrorKind::Conflict,
        format!("session '{session_id}' meta write conflicted after bounded conditional retries"),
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
    let selectors = vec![FlockReadSelector::Key {
        key: flock_key(&["e", &room_id]),
    }];
    for attempt in 0..META_SESSION_CONDITIONAL_RETRIES {
        let RpcResult::FlockReadMany {
            results, read_set, ..
        } = hub.execute(ClientRequest::FlockReadMany {
            namespace: workspace_id.0.clone(),
            room: meta_room.clone(),
            selectors: selectors.clone(),
            budget: META_EXISTENCE_READ_BUDGET,
        })?
        else {
            return Err(PortError::new(
                PortErrorKind::Internal,
                "unexpected rpc result for flock_read_many on session meta",
            ));
        };
        if live_bool_from_read_many(&results)? == Some(false) {
            return Ok(());
        }
        let ops = build_session_meta_field_ops(&room_id, fields)?;
        match hub.execute(ClientRequest::FlockBatchConditional {
            namespace: workspace_id.0.clone(),
            room: meta_room.clone(),
            ops,
            read_set,
            writer: None,
        }) {
            Ok(_) => return Ok(()),
            Err(err)
                if err.kind == PortErrorKind::Conflict
                    && attempt + 1 < META_SESSION_CONDITIONAL_RETRIES =>
            {
                continue;
            }
            Err(err) => return Err(err),
        }
    }
    Err(PortError::new(
        PortErrorKind::Conflict,
        format!(
            "session '{session_id}' meta field update conflicted after bounded conditional retries"
        ),
    ))
}

/// A queued activation and its evidence must be one write. The session lock
/// excludes a second queue claimant, but ordinary producers also write Flock.
/// Never retry a conditional failure against a newly selected activation here.
pub(super) fn publish_queue_activation(
    hub: &LoroEngineHub,
    ctx: &lody_ports::input_queue::QueueContext<'_>,
    meta: &Value,
    destination: &str,
    claim: &str,
    revision: &str,
) -> PortResult<bool> {
    // Older daemons execute any prepared row selected by latestUserMsgId.
    // Publishing both pointers would let a rollback bypass the submission fence.
    let fields = BTreeMap::from([(
        "queueActivation".into(),
        json!({"operationId": claim, "inputId": destination, "revisionId": revision}),
    )]);
    commit_input_meta(hub, ctx, meta, fields)
}

/// An ordinary follow-up after a refused Steer has no queueActivation write.
/// In both paths retain the preceding legacy pointer's own acknowledgement
/// before this run can advance lastHandledUserMsgId.
pub(super) fn commit_input_meta(
    hub: &LoroEngineHub,
    ctx: &lody_ports::input_queue::QueueContext<'_>,
    meta: &Value,
    mut fields: BTreeMap<String, Value>,
) -> PortResult<bool> {
    let latest = &meta["latestUserMsgId"];
    if latest.is_string()
        && latest == &meta["lastHandledUserMsgId"]
        && latest != &meta["settledActivationUserMsgId"]
    {
        fields.insert("settledActivationUserMsgId".into(), latest.clone());
    }
    if fields.is_empty() {
        return Ok(true);
    }
    let room_id = format!("session-{}", ctx.session_id);
    let keys = [
        "machineId",
        "userId",
        "isArchived",
        "isDeleted",
        "deleted",
        "deletedAt",
        "historyBackend",
        "latestUserMsgId",
        "processingUserMsgId",
        "processingOwnedInputId",
        "lastHandledUserMsgId",
        "lastCanceledTurn",
        "settledActivationUserMsgId",
        "lastMissingHistoryUserMsgId",
        "missingHistoryUserMsgIds",
        "steerTurnStatuses",
        "steerOperationLedger",
        "externalHistory",
        "importFence",
        "queueActivation",
    ];
    // Mobile creates one base object. Individual fields shadow it. Read
    // both layers in the same conditional read set, including absent keys.
    let selectors = ["e", "m"]
        .into_iter()
        .map(|root| FlockReadSelector::Key {
            key: flock_key(&[root, &room_id]),
        })
        .chain(keys.iter().map(|field| FlockReadSelector::Key {
            key: flock_key(&["m", &room_id, field]),
        }))
        .collect();
    let RpcResult::FlockReadMany {
        results, read_set, ..
    } = hub.execute(ClientRequest::FlockReadMany {
        namespace: ctx.workspace_id.0.clone(),
        room: RoomKey::meta(),
        selectors,
        budget: LoroEngineHub::DEFAULT_FLOCK_PAGE_BUDGET,
    })?
    else {
        return Err(PortError::new(
            PortErrorKind::Internal,
            "Invalid queue metadata read",
        ));
    };
    if live_bool_from_read_many(&results)? != Some(true) || results.len() != keys.len() + 2 {
        return Ok(false);
    }
    let live_value = |entries: &[FlockStateEntry]| {
        entries
            .iter()
            .find(|e| !e.deleted)
            .map(|e| wire_to_value(&e.value))
            .transpose()
    };
    let base = live_value(&results[1])?.unwrap_or(Value::Null);
    for (field, entries) in keys.iter().zip(&results[2..]) {
        let current = live_value(entries)?;
        if current.as_ref().unwrap_or(&base[*field]) != &meta[*field] {
            return Ok(false);
        }
    }
    let ops = build_session_meta_field_ops(&room_id, &fields)?;
    hub.execute(ClientRequest::FlockBatchConditional {
        namespace: ctx.workspace_id.0.clone(),
        room: RoomKey::meta(),
        ops,
        read_set,
        writer: None,
    })?;
    Ok(true)
}
