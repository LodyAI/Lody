use crate::hub::{LoroEngineHub, flock_key, flock_key_strings, value_to_wire, wire_to_value};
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
const META_CREATE_READ_BUDGET: FlockReadBudget = FlockReadBudget {
    max_rows: 128,
    max_bytes: 64 * 1024,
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

fn positive_int_ms(value: &Value) -> Option<u64> {
    const MAX_SAFE_INT_U64: u64 = 1u64 << 53;
    value
        .as_u64()
        .filter(|v| (1..=MAX_SAFE_INT_U64).contains(v))
}

fn completed_idle_last_message_at(fields: &BTreeMap<String, Value>) -> Option<u64> {
    let status_is_idle = fields
        .get("status")
        .and_then(|v| v.get("type"))
        .and_then(Value::as_str)
        == Some("idle");
    let clears_processing = matches!(fields.get("processingUserMsgId"), Some(Value::Null));
    if !status_is_idle || !clears_processing {
        return None;
    }
    fields.get("lastMessageAt").and_then(positive_int_ms)
}

fn existing_last_message_at_newer_than(
    rows: &[FlockStateEntry],
    incoming_ms: u64,
) -> PortResult<bool> {
    let Some(entry) = rows.iter().find(|row| !row.deleted) else {
        return Ok(false);
    };
    let val = wire_to_value(&entry.value)?;
    Ok(if let Some(cur) = val.as_u64() {
        cur > incoming_ms
    } else if let Some(cur) = val.as_f64() {
        cur.is_finite() && cur > 0.0 && (cur.ceil() as u64) > incoming_ms
    } else {
        false
    })
}

fn decode_meta_rows(
    rows: &[FlockStateEntry],
) -> PortResult<(bool, bool, serde_json::Map<String, Value>)> {
    let mut has_live = false;
    let mut has_deleted = false;
    let mut legacy = Vec::new();
    let mut per_field = Vec::new();
    for entry in rows {
        if entry.deleted {
            has_deleted = true;
            continue;
        }
        has_live = true;
        let key = flock_key_strings(&entry.key);
        let value = wire_to_value(&entry.value)?;
        if key.len() == 2 {
            if let Some(obj) = value.as_object() {
                legacy.push(obj.clone());
            }
        } else if let Some(field) = key.get(2) {
            per_field.push((field.clone(), value));
        }
    }
    let mut fields = serde_json::Map::new();
    for obj in legacy {
        for (k, v) in obj {
            fields.insert(k, v);
        }
    }
    for (k, v) in per_field {
        fields.insert(k, v);
    }
    Ok((has_live, has_deleted, fields))
}

const MAX_GUARDED_EXTRA_SESSIONS: usize = 4;
const META_GUARDED_READ_BUDGET: FlockReadBudget = FlockReadBudget {
    max_rows: 256,
    max_bytes: 128 * 1024,
};

fn build_guarded_session_selectors(
    session_id: &str,
    extra_session_ids: &[String],
) -> PortResult<Vec<FlockReadSelector>> {
    if extra_session_ids.len() > MAX_GUARDED_EXTRA_SESSIONS
        || extra_session_ids.iter().any(|id| id == session_id)
    {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "invalid guarded session meta ids",
        ));
    }
    let mut selectors = Vec::with_capacity((1 + extra_session_ids.len()) * 2);
    let mut push_session = |id: &str| {
        let doc_id = format!("session-{id}");
        selectors.push(FlockReadSelector::Key {
            key: flock_key(&["e", &doc_id]),
        });
        selectors.push(FlockReadSelector::Prefix {
            prefix: flock_key(&["m", &doc_id]),
        });
    };
    push_session(session_id);
    for id in extra_session_ids {
        push_session(id);
    }
    Ok(selectors)
}

fn decode_guard_session_entry(
    id: &str,
    e_rows: &[FlockStateEntry],
    m_rows: &[FlockStateEntry],
) -> PortResult<Option<serde_json::Map<String, Value>>> {
    if let Some(entry) = e_rows.iter().find(|row| !row.deleted) {
        return match wire_to_value(&entry.value)?.as_bool() {
            Some(true) => {
                let (_, _, fields) = decode_meta_rows(m_rows)?;
                Ok(Some(fields))
            }
            Some(false) => Ok(None),
            None => Err(PortError::new(
                PortErrorKind::Conflict,
                format!("session '{id}' has non-boolean meta existence marker"),
            )),
        };
    }
    Ok(None)
}

/// Atomically creates `e[session-<id>] = true` and `fields` only when both
/// `e` and `m` for this session are strictly absent. Returns `Ok(None)` when
/// newly created, `Ok(Some(existing_fields))` without mutating when `e == true`,
/// `SessionDeleted` when `e == false` or tombstoned, and `Conflict` for partial
/// or corrupt existing data.
pub(crate) fn create_session_meta_if_absent(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
    fields: &BTreeMap<String, Value>,
) -> PortResult<Option<serde_json::Map<String, Value>>> {
    create_session_meta_if_absent_guarded(hub, workspace_id, session_id, &[], fields, &|_| Ok(()))
}

fn check_session_snapshot<T>(
    session_id: &str,
    target: Option<serde_json::Map<String, Value>>,
    extra_session_ids: &[String],
    results: &[Vec<FlockStateEntry>],
    check: &lody_ports::data_plane::SessionMetaGuard<'_, T>,
) -> PortResult<T> {
    let mut snapshot = BTreeMap::from([(session_id.to_owned(), target)]);
    for (idx, id) in extra_session_ids.iter().enumerate() {
        let offset = (idx + 1) * 2;
        let entry = results.get(offset).map(Vec::as_slice).unwrap_or_default();
        let fields = results
            .get(offset + 1)
            .map(Vec::as_slice)
            .unwrap_or_default();
        snapshot.insert(id.clone(), decode_guard_session_entry(id, entry, fields)?);
    }
    check(&snapshot)
}

/// Atomically creates `session_id` only when `e[session-<id>]` and `m[session-<id>]`
/// are strictly absent and `check` succeeds over `extra_session_ids` read inside the
/// same `FlockBatchConditional` `read_set`. On `e[session-<id>] == true` replay,
/// `check` also runs against the same snapshot before returning existing fields.
pub(crate) fn create_session_meta_if_absent_guarded(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
    extra_session_ids: &[String],
    fields: &BTreeMap<String, Value>,
    check: &lody_ports::data_plane::SessionMetaGuard<'_, ()>,
) -> PortResult<Option<serde_json::Map<String, Value>>> {
    let meta_room = RoomKey::meta();
    hub.ensure_room(workspace_id, &meta_room, BTreeMap::new())?;
    let room_id = format!("session-{session_id}");
    let selectors = build_guarded_session_selectors(session_id, extra_session_ids)?;
    for attempt in 0..META_SESSION_CONDITIONAL_RETRIES {
        let RpcResult::FlockReadMany {
            results, read_set, ..
        } = hub.execute(ClientRequest::FlockReadMany {
            namespace: workspace_id.0.clone(),
            room: meta_room.clone(),
            selectors: selectors.clone(),
            budget: if extra_session_ids.is_empty() {
                META_CREATE_READ_BUDGET
            } else {
                META_GUARDED_READ_BUDGET
            },
        })?
        else {
            return Err(PortError::new(
                PortErrorKind::Internal,
                "unexpected rpc result for flock_read_many on session meta create",
            ));
        };
        let e_rows = results.first().map(Vec::as_slice).unwrap_or(&[]);
        let m_rows = results.get(1).map(Vec::as_slice).unwrap_or(&[]);
        let (has_live_m, has_deleted_m, existing_fields) = decode_meta_rows(m_rows)?;
        if let Some(entry) = e_rows.iter().find(|row| !row.deleted) {
            return match wire_to_value(&entry.value)?.as_bool() {
                Some(true) => {
                    check_session_snapshot(
                        session_id,
                        Some(existing_fields.clone()),
                        extra_session_ids,
                        &results,
                        check,
                    )?;
                    Ok(Some(existing_fields))
                }
                Some(false) => Err(PortError::session_deleted(session_id)),
                None => Err(PortError::new(
                    PortErrorKind::Conflict,
                    format!("session '{session_id}' has non-boolean meta existence marker"),
                )),
            };
        }
        if e_rows.iter().any(|row| row.deleted) {
            return Err(PortError::session_deleted(session_id));
        }
        if has_live_m || has_deleted_m {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                format!("session '{session_id}' already has metadata without existence marker"),
            ));
        }
        check_session_snapshot(session_id, None, extra_session_ids, &results, check)?;
        let mut ops = Vec::with_capacity(fields.len() + 1);
        ops.push(FlockOp::Put {
            key: flock_key(&["e", &room_id]),
            value: value_to_wire(&json!(true))?,
        });
        ops.extend(build_session_meta_field_ops(&room_id, fields)?);
        match hub.execute(ClientRequest::FlockBatchConditional {
            namespace: workspace_id.0.clone(),
            room: meta_room.clone(),
            ops,
            read_set,
            writer: None,
        }) {
            Ok(_) => return Ok(None),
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
        format!("session '{session_id}' meta create conflicted after bounded conditional retries"),
    ))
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
    let completed_idle_last_msg = completed_idle_last_message_at(fields);
    let last_msg_key =
        completed_idle_last_msg.map(|_| flock_key(&["m", &room_id, "lastMessageAt"]));
    let mut selectors = vec![FlockReadSelector::Key {
        key: flock_key(&["e", &room_id]),
    }];
    if let Some(ref key) = last_msg_key {
        selectors.push(FlockReadSelector::Key { key: key.clone() });
    }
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
        let mut ops = build_session_meta_field_ops(&room_id, fields)?;
        if let (Some(incoming_ms), Some(last_msg_key)) =
            (completed_idle_last_msg, last_msg_key.as_ref())
        {
            let last_msg_rows = results.get(1).map(Vec::as_slice).unwrap_or(&[]);
            if existing_last_message_at_newer_than(last_msg_rows, incoming_ms)? {
                ops.retain(|op| !matches!(op, FlockOp::Put { key, .. } if key == last_msg_key));
            }
        }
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

/// Atomically reads `session_id` and `extra_session_ids` inside one
/// `FlockReadMany` / `FlockBatchConditional` read set, runs `check`, and only
/// applies `fields` when `check` returns `Ok(true)`.
pub(crate) fn update_loro_session_meta_fields_guarded(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
    extra_session_ids: &[String],
    fields: &BTreeMap<String, Value>,
    check: &lody_ports::data_plane::SessionMetaGuard<'_, bool>,
) -> PortResult<bool> {
    if fields.is_empty() {
        return Ok(false);
    }
    let meta_room = RoomKey::meta();
    hub.ensure_room(workspace_id, &meta_room, BTreeMap::new())?;
    let room_id = format!("session-{session_id}");
    let selectors = build_guarded_session_selectors(session_id, extra_session_ids)?;
    for attempt in 0..META_SESSION_CONDITIONAL_RETRIES {
        let RpcResult::FlockReadMany {
            results, read_set, ..
        } = hub.execute(ClientRequest::FlockReadMany {
            namespace: workspace_id.0.clone(),
            room: meta_room.clone(),
            selectors: selectors.clone(),
            budget: META_GUARDED_READ_BUDGET,
        })?
        else {
            return Err(PortError::new(
                PortErrorKind::Internal,
                "unexpected rpc result for flock_read_many on guarded session meta update",
            ));
        };
        let e_rows = results.first().map(Vec::as_slice).unwrap_or(&[]);
        let m_rows = results.get(1).map(Vec::as_slice).unwrap_or(&[]);
        let Some(entry) = e_rows.iter().find(|row| !row.deleted) else {
            return if e_rows.iter().any(|row| row.deleted) {
                Err(PortError::session_deleted(session_id))
            } else {
                Err(PortError::new(
                    PortErrorKind::NotFound,
                    format!("session '{session_id}' meta not found"),
                ))
            };
        };
        match wire_to_value(&entry.value)?.as_bool() {
            Some(true) => {}
            Some(false) => return Err(PortError::session_deleted(session_id)),
            None => {
                return Err(PortError::new(
                    PortErrorKind::Conflict,
                    format!("session '{session_id}' has non-boolean meta existence marker"),
                ));
            }
        }
        let (_, _, session_fields) = decode_meta_rows(m_rows)?;
        if !check_session_snapshot(
            session_id,
            Some(session_fields),
            extra_session_ids,
            &results,
            check,
        )? {
            return Ok(false);
        }
        let ops = build_session_meta_field_ops(&room_id, fields)?;
        match hub.execute(ClientRequest::FlockBatchConditional {
            namespace: workspace_id.0.clone(),
            room: meta_room.clone(),
            ops,
            read_set,
            writer: None,
        }) {
            Ok(_) => return Ok(true),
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
            "session '{session_id}' guarded meta update conflicted after bounded conditional retries"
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
