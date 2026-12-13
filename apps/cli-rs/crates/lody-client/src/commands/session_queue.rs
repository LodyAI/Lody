use super::{
    SESSION_DOC_CAS_RETRIES, is_precondition_failed, json_reply, optional_str, require_str,
};
use crate::port::{CatalogEvent, ClientEventKind, ClientReply, SessionEvent};
use crate::rooms::{
    is_path_not_found_client_error, json_from_wire_value, session_doc, session_doc_id,
    wire_patch_from_ops, wire_path_from_segments, wire_value_from_json,
};
use crate::runtime::LodyClientRuntime;
use lody_ports::{PortError, PortErrorKind, PortResult, SessionId, TurnId, WorkspaceId};
use loro_repo_client::loro_repo_types::repo_meta::{
    RepoMetaSnapshot, set_doc_meta_field, upsert_doc,
};
use loro_repo_client::loro_repo_types::{
    ClientRequest, FlockEntry, FlockReadBudget, FlockReadSelector, RoomKey, RpcResult, TxId,
    WireValue, WritePrecondition,
};
use loro_repo_client::{DocHandle, Namespace, NamespaceConfig, ReadMode};
use serde_json::{Value, json};

struct SessionMetaState {
    tx_id: TxId,
    room_tx_id: TxId,
    deleted: bool,
    snapshot: RepoMetaSnapshot,
}

#[derive(Clone)]
struct PreEnqueueMetaReceipt {
    latest_user_msg_id: Option<String>,
    mq_updated_at: Option<u64>,
}

struct EnqueueMqOutcome {
    tx_id: TxId,
    should_check_meta_publish: bool,
    meta_pulled: bool,
    pre_enqueue_meta: Option<PreEnqueueMetaReceipt>,
}

fn non_empty_trimmed_str(val: Option<&Value>) -> Option<&str> {
    val.and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn mq_item_turn_id(item: &Value) -> Option<&str> {
    non_empty_trimmed_str(item.get("turnId"))
        .or_else(|| non_empty_trimmed_str(item.get("userTurnId")))
        .or_else(|| {
            non_empty_trimmed_str(item.get("operationId"))
                .and_then(|op| op.strip_prefix("queue:"))
                .map(str::trim)
                .filter(|s| !s.is_empty())
        })
}

fn mq_item_matches_turn_id(item: &Value, turn_id: &TurnId) -> bool {
    let tid = turn_id.0.trim();
    non_empty_trimmed_str(item.get("turnId")) == Some(tid)
        || non_empty_trimmed_str(item.get("userTurnId")) == Some(tid)
        || non_empty_trimmed_str(item.get("operationId"))
            .and_then(|op| op.strip_prefix("queue:"))
            .map(str::trim)
            == Some(tid)
}

fn mq_item_ids_consistent_with_turn(item: &Value, expected_turn_id: &str) -> bool {
    let tid = expected_turn_id.trim();
    if non_empty_trimmed_str(item.get("turnId")).is_some_and(|v| v != tid) {
        return false;
    }
    if non_empty_trimmed_str(item.get("userTurnId")).is_some_and(|v| v != tid) {
        return false;
    }
    if non_empty_trimmed_str(item.get("operationId"))
        .and_then(|op| op.strip_prefix("queue:"))
        .map(str::trim)
        .is_some_and(|v| v != tid)
    {
        return false;
    }
    true
}

fn mq_item_prompt(item: &Value) -> Option<&str> {
    match (
        non_empty_trimmed_str(item.get("prompt")),
        non_empty_trimmed_str(item.get("task")),
    ) {
        (Some(p), Some(t)) if p != t => None,
        (Some(p), _) => Some(p),
        (None, Some(t)) => Some(t),
        (None, None) => None,
    }
}

fn normalized_mq_author(item: &Value) -> Option<&str> {
    non_empty_trimmed_str(item.get("authorUserId"))
        .or_else(|| non_empty_trimmed_str(item.get("userId")))
        .or_else(|| non_empty_trimmed_str(item.get("author")))
        .or_else(|| {
            non_empty_trimmed_str(item.get("author").and_then(|author| author.get("userId")))
        })
}

fn mq_item_input_blocks(item: &Value) -> (Option<&Value>, bool) {
    if let Some(blocks) = item.get("inputBlocks").filter(|v| !v.is_null()) {
        return (Some(blocks), false);
    }
    if let Some(blocks) = item
        .get("acpSessionConfig")
        .and_then(|cfg| cfg.get("inputBlocks"))
        .filter(|v| !v.is_null())
    {
        return (Some(blocks), true);
    }
    (None, false)
}

fn is_canonical_prompt_text_block(blocks: &Value, prompt: &str) -> bool {
    let Some(arr) = blocks.as_array() else {
        return false;
    };
    if arr.len() != 1 {
        return false;
    }
    let Some(obj) = arr[0].as_object() else {
        return false;
    };
    obj.get("type").and_then(Value::as_str) == Some("text")
        && non_empty_trimmed_str(obj.get("text")) == Some(prompt)
        && obj.keys().all(|k| k == "type" || k == "text")
}

fn same_mq_user_input(existing: &Value, incoming: &Value) -> bool {
    let Some(incoming_turn_id) = mq_item_turn_id(incoming) else {
        return false;
    };
    if !mq_item_ids_consistent_with_turn(existing, incoming_turn_id) {
        return false;
    }
    let Some(existing_prompt) = mq_item_prompt(existing) else {
        return false;
    };
    let Some(incoming_prompt) = mq_item_prompt(incoming) else {
        return false;
    };
    if existing_prompt != incoming_prompt {
        return false;
    }
    let blocks_matches = match (
        mq_item_input_blocks(existing),
        mq_item_input_blocks(incoming),
    ) {
        ((Some(ex_blocks), _), (Some(in_blocks), _)) => ex_blocks == in_blocks,
        ((None, _), (None, _)) => true,
        ((Some(ex_blocks), true), (None, _)) => {
            is_canonical_prompt_text_block(ex_blocks, existing_prompt)
        }
        _ => false,
    };
    let author_matches = normalized_mq_author(existing) == normalized_mq_author(incoming);
    blocks_matches && author_matches
}

fn meta_doc_field_json(meta_snap: &RepoMetaSnapshot, doc_id: &str, field: &str) -> Option<Value> {
    let rec = meta_snap.docs.get(doc_id)?;
    if rec.deleted {
        return None;
    }
    let raw = rec.meta.get(field)?;
    serde_json::to_value(WireValue(raw.clone())).ok()
}

fn meta_doc_string_field(
    meta_snap: &RepoMetaSnapshot,
    doc_id: &str,
    field: &str,
) -> Option<String> {
    meta_doc_field_json(meta_snap, doc_id, field)?
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

fn meta_doc_u64_field(meta_snap: &RepoMetaSnapshot, doc_id: &str, field: &str) -> Option<u64> {
    meta_doc_field_json(meta_snap, doc_id, field)?.as_u64()
}

fn session_create_meta_selectors(doc_id: &str) -> PortResult<Vec<FlockReadSelector>> {
    Ok(vec![
        FlockReadSelector::Key {
            key: vec![
                wire_value_from_json(&json!("e"))?,
                wire_value_from_json(&json!(doc_id))?,
            ],
        },
        FlockReadSelector::Prefix {
            prefix: vec![
                wire_value_from_json(&json!("m"))?,
                wire_value_from_json(&json!(doc_id))?,
            ],
        },
    ])
}

fn session_mq_meta_selectors(doc_id: &str) -> PortResult<Vec<FlockReadSelector>> {
    Ok(vec![
        FlockReadSelector::Key {
            key: vec![
                wire_value_from_json(&json!("e"))?,
                wire_value_from_json(&json!(doc_id))?,
            ],
        },
        FlockReadSelector::Key {
            key: vec![
                wire_value_from_json(&json!("m"))?,
                wire_value_from_json(&json!(doc_id))?,
                wire_value_from_json(&json!("lastHandledUserMsgId"))?,
            ],
        },
        FlockReadSelector::Key {
            key: vec![
                wire_value_from_json(&json!("m"))?,
                wire_value_from_json(&json!(doc_id))?,
                wire_value_from_json(&json!("latestUserMsgId"))?,
            ],
        },
        FlockReadSelector::Key {
            key: vec![
                wire_value_from_json(&json!("m"))?,
                wire_value_from_json(&json!(doc_id))?,
                wire_value_from_json(&json!("messageQueueUpdatedAt"))?,
            ],
        },
    ])
}

async fn ensure_local_meta_room(
    runtime: &LodyClientRuntime,
    workspace_id: &WorkspaceId,
    ns: &Namespace,
) -> PortResult<()> {
    let encryption = runtime.workspace_encryption_policy(workspace_id)?;
    let res = runtime
        .repo_client()
        .raw_call(ClientRequest::CreateRoom {
            namespace: ns.id().to_owned(),
            room: RoomKey::meta(),
            encryption,
            root_containers: Default::default(),
            doc_schema: None,
        })
        .await
        .map_err(crate::error::map_client_err)?;
    match res {
        RpcResult::Ack { .. } => Ok(()),
        other => Err(PortError::new(
            PortErrorKind::Internal,
            format!("expected ack ensuring meta room, got {other:?}"),
        )),
    }
}

/// Ensures `RoomKey::meta()` exists locally, performs bounded fail-closed cold pull
/// restricted to `RoomKey::meta()` when online, and reads targeted `FlockReadMany` selectors.
async fn read_session_meta_keys(
    runtime: &LodyClientRuntime,
    workspace_id: &WorkspaceId,
    ns: &Namespace,
    doc_id: &str,
    selectors: Vec<FlockReadSelector>,
    pull_once: bool,
) -> PortResult<SessionMetaState> {
    if pull_once {
        ensure_local_meta_room(runtime, workspace_id, ns).await?;
        if !runtime.read_only_offline() {
            let timeout = NamespaceConfig::default().cold_pull_timeout;
            let report =
                tokio::time::timeout(timeout, ns.sync_rooms(vec![RoomKey::meta()], None, true))
                    .await
                    .map_err(|_elapsed| {
                        PortError::new(
                            PortErrorKind::Unavailable,
                            "timed out cold-pulling workspace meta room",
                        )
                    })?
                    .map_err(crate::error::map_client_err)?;
            if report.blocked_rooms > 0 {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "workspace meta room sync is blocked; refusing unverified metadata operation",
                ));
            }
        }
    }
    let res = runtime
        .repo_client()
        .raw_call(ClientRequest::FlockReadMany {
            namespace: ns.id().to_owned(),
            room: RoomKey::meta(),
            selectors,
            budget: FlockReadBudget {
                max_rows: 1024,
                max_bytes: 262_144,
            },
        })
        .await
        .map_err(crate::error::map_client_err)?;
    let existence_key = vec![
        wire_value_from_json(&json!("e"))?,
        wire_value_from_json(&json!(doc_id))?,
    ];
    match res {
        RpcResult::FlockReadMany {
            tx_id,
            room_tx_id,
            results,
            ..
        } => {
            let mut existence_tombstoned = false;
            let mut live_entries = Vec::new();
            for entry in results.into_iter().flatten() {
                if entry.deleted {
                    if entry.key == existence_key {
                        existence_tombstoned = true;
                    }
                    continue;
                }
                live_entries.push(FlockEntry {
                    key: entry.key,
                    value: entry.value,
                });
            }
            let snapshot = RepoMetaSnapshot::from_entries(&live_entries);
            let deleted =
                existence_tombstoned || snapshot.docs.get(doc_id).is_some_and(|rec| rec.deleted);
            Ok(SessionMetaState {
                tx_id,
                room_tx_id,
                deleted,
                snapshot,
            })
        }
        other => Err(PortError::new(
            PortErrorKind::Internal,
            format!("expected flock_read_many for meta, got {other:?}"),
        )),
    }
}

async fn ensure_session_doc_created(doc: &DocHandle, session_id: &SessionId) -> PortResult<TxId> {
    let root_path = wire_path_from_segments(&[])?.0;
    for attempt in 0..SESSION_DOC_CAS_RETRIES {
        let snap = doc
            .read(root_path.clone(), ReadMode::PullOnce)
            .await
            .map_err(crate::error::map_client_err)?;
        let root_val = json_from_wire_value(WireValue(snap.value))?;
        let mut ops = Vec::new();
        match root_val.get("meta").and_then(Value::as_object) {
            None => ops.push(json!({
                "op": "set",
                "path": ["meta"],
                "value": { "sessionId": session_id.0, "queuePaused": false }
            })),
            Some(meta) => {
                if meta.get("sessionId").is_none_or(Value::is_null) {
                    ops.push(json!({
                        "op": "set",
                        "path": ["meta", "sessionId"],
                        "value": session_id.0
                    }));
                }
                if meta.get("queuePaused").is_none_or(Value::is_null) {
                    ops.push(json!({
                        "op": "set",
                        "path": ["meta", "queuePaused"],
                        "value": false
                    }));
                }
            }
        }
        if root_val.get("mq").is_none_or(Value::is_null) {
            ops.push(json!({ "op": "set", "path": ["mq"], "value": [] }));
        }
        if root_val.get("control").is_none_or(Value::is_null) {
            ops.push(json!({ "op": "set", "path": ["control"], "value": {} }));
        }
        if ops.is_empty() {
            return Ok(snap.tx_id);
        }
        let patch = wire_patch_from_ops(Value::Array(ops))?;
        let pre = WritePrecondition::Cas {
            expected_room_tx_id: snap.room_tx_id,
        };
        match doc.apply_patch(patch.0, Some(pre)).await {
            Ok(ack) => return Ok(ack.tx_id),
            Err(err) if is_precondition_failed(&err) && attempt + 1 < SESSION_DOC_CAS_RETRIES => {
                continue;
            }
            Err(err) => return Err(crate::error::map_client_err(err)),
        }
    }
    Err(PortError::new(
        PortErrorKind::Conflict,
        "session create conflicted after bounded CAS retries",
    ))
}

async fn upsert_session_create_meta_cas(
    runtime: &LodyClientRuntime,
    workspace_id: &WorkspaceId,
    ns: &Namespace,
    sid: &SessionId,
    doc_id: &str,
    fields: &[(String, WireValue)],
    initial_meta: SessionMetaState,
) -> PortResult<(TxId, bool)> {
    let mut initial_meta = Some(initial_meta);
    for attempt in 0..SESSION_DOC_CAS_RETRIES {
        let meta_state = match initial_meta.take() {
            Some(state) => state,
            None => {
                read_session_meta_keys(
                    runtime,
                    workspace_id,
                    ns,
                    doc_id,
                    session_create_meta_selectors(doc_id)?,
                    false,
                )
                .await?
            }
        };
        if meta_state.deleted {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                format!("session '{}' has been deleted", sid.0),
            ));
        }
        let existing = meta_state.snapshot.docs.get(doc_id);
        let needs_existence = existing.is_none_or(|rec| rec.exists != Some(true));
        let missing_fields: Vec<(String, WireValue)> = match existing {
            Some(rec) => fields
                .iter()
                .filter(|(k, _)| !rec.meta.contains_key(k))
                .cloned()
                .collect(),
            None => fields.to_vec(),
        };
        let ops = if needs_existence {
            upsert_doc(doc_id, missing_fields, std::iter::empty::<String>())
        } else if missing_fields.is_empty() {
            return Ok((meta_state.tx_id, false));
        } else {
            missing_fields
                .into_iter()
                .map(|(k, v)| set_doc_meta_field(doc_id, k, v))
                .collect()
        };
        let pre = WritePrecondition::Cas {
            expected_room_tx_id: meta_state.room_tx_id,
        };
        match ns.meta().batch(ops, Some(pre)).await {
            Ok(ack) => return Ok((ack.tx_id, true)),
            Err(err) if is_precondition_failed(&err) && attempt + 1 < SESSION_DOC_CAS_RETRIES => {
                continue;
            }
            Err(err) => return Err(crate::error::map_client_err(err)),
        }
    }
    Err(PortError::new(
        PortErrorKind::Conflict,
        "session create meta update conflicted after bounded CAS retries",
    ))
}

async fn read_session_mq_state(doc: &DocHandle) -> PortResult<(TxId, TxId, Option<Vec<Value>>)> {
    let mq_path = wire_path_from_segments(&[json!("mq")])?.0;
    let root_path = wire_path_from_segments(&[])?.0;
    match doc.read(mq_path, ReadMode::PullOnce).await {
        Ok(snap) => {
            let items = json_from_wire_value(WireValue(snap.value))?
                .as_array()
                .cloned()
                .unwrap_or_default();
            Ok((snap.room_tx_id, snap.tx_id, Some(items)))
        }
        Err(err) if is_path_not_found_client_error(&err) => {
            let root_snap = doc
                .read(root_path, ReadMode::PullOnce)
                .await
                .map_err(crate::error::map_client_err)?;
            let root_val = json_from_wire_value(WireValue(root_snap.value))?;
            let maybe_items = root_val.get("mq").and_then(Value::as_array).cloned();
            Ok((root_snap.room_tx_id, root_snap.tx_id, maybe_items))
        }
        Err(err) => Err(crate::error::map_client_err(err)),
    }
}

struct SessionQueueContext<'a> {
    runtime: &'a LodyClientRuntime,
    workspace_id: &'a WorkspaceId,
    ns: &'a Namespace,
    doc: &'a DocHandle,
    doc_id: &'a str,
}

async fn enqueue_session_mq_item(
    ctx: &SessionQueueContext<'_>,
    turn_id: &TurnId,
    item: Value,
) -> PortResult<EnqueueMqOutcome> {
    let mut meta_pulled = false;
    for attempt in 0..SESSION_DOC_CAS_RETRIES {
        let (expected_room_tx_id, doc_tx_id, mq_state) = read_session_mq_state(ctx.doc).await?;
        let existing_in_mq = mq_state.as_ref().and_then(|items| {
            items
                .iter()
                .enumerate()
                .find(|(_, entry)| mq_item_matches_turn_id(entry, turn_id))
                .map(|(idx, entry)| (idx, entry, items.len()))
        });
        if let Some((idx, existing, len)) = existing_in_mq {
            if !same_mq_user_input(existing, &item) {
                return Err(PortError::new(
                    PortErrorKind::Conflict,
                    format!(
                        "turn '{}' already queued with conflicting payload",
                        turn_id.0
                    ),
                ));
            }
            let meta_state = read_session_meta_keys(
                ctx.runtime,
                ctx.workspace_id,
                ctx.ns,
                ctx.doc_id,
                session_mq_meta_selectors(ctx.doc_id)?,
                !meta_pulled,
            )
            .await?;
            meta_pulled = true;
            if meta_state.deleted {
                return Err(PortError::new(
                    PortErrorKind::Conflict,
                    format!("session '{}' has been deleted", ctx.doc_id),
                ));
            }
            return Ok(EnqueueMqOutcome {
                tx_id: doc_tx_id,
                should_check_meta_publish: idx + 1 == len,
                meta_pulled,
                pre_enqueue_meta: None,
            });
        }
        let meta_state = read_session_meta_keys(
            ctx.runtime,
            ctx.workspace_id,
            ctx.ns,
            ctx.doc_id,
            session_mq_meta_selectors(ctx.doc_id)?,
            !meta_pulled,
        )
        .await?;
        meta_pulled = true;
        if meta_state.deleted {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                format!("session '{}' has been deleted", ctx.doc_id),
            ));
        }
        // Boundary: without adding new persisted fields or protocol, only `lastHandledUserMsgId`
        // (proven terminal state) guards against re-enqueueing once a turn leaves `mq`; once later
        // turns advance `lastHandledUserMsgId` past it, re-enqueueing cannot be blocked reliably
        // from durable receipts alone. Never treat `latestUserMsgId` or missing records as settled.
        if meta_doc_string_field(&meta_state.snapshot, ctx.doc_id, "lastHandledUserMsgId")
            .as_deref()
            == Some(turn_id.0.as_str())
        {
            return Ok(EnqueueMqOutcome {
                tx_id: doc_tx_id,
                should_check_meta_publish: false,
                meta_pulled,
                pre_enqueue_meta: None,
            });
        }
        let pre_enqueue_receipt = PreEnqueueMetaReceipt {
            latest_user_msg_id: meta_doc_string_field(
                &meta_state.snapshot,
                ctx.doc_id,
                "latestUserMsgId",
            ),
            mq_updated_at: meta_doc_u64_field(
                &meta_state.snapshot,
                ctx.doc_id,
                "messageQueueUpdatedAt",
            ),
        };
        let patch = match mq_state {
            Some(items) => wire_patch_from_ops(json!([
                {
                    "op": "arr_splice",
                    "path": ["mq"],
                    "at": items.len(),
                    "del": 0,
                    "items": [item.clone()]
                }
            ]))?,
            None => wire_patch_from_ops(json!([
                {
                    "op": "set",
                    "path": ["mq"],
                    "value": [item.clone()]
                }
            ]))?,
        };
        let pre = WritePrecondition::Cas {
            expected_room_tx_id,
        };
        match ctx.doc.apply_patch(patch.0, Some(pre)).await {
            Ok(ack) => {
                return Ok(EnqueueMqOutcome {
                    tx_id: ack.tx_id,
                    should_check_meta_publish: true,
                    meta_pulled,
                    pre_enqueue_meta: Some(pre_enqueue_receipt),
                });
            }
            Err(err) if is_precondition_failed(&err) && attempt + 1 < SESSION_DOC_CAS_RETRIES => {
                continue;
            }
            Err(err) => return Err(crate::error::map_client_err(err)),
        }
    }
    Err(PortError::new(
        PortErrorKind::Conflict,
        "session enqueue conflicted after bounded CAS retries",
    ))
}

async fn publish_queued_meta_cas(
    ctx: &SessionQueueContext<'_>,
    turn_id: &TurnId,
    outcome: &EnqueueMqOutcome,
    now_ms: u64,
) -> PortResult<bool> {
    for attempt in 0..SESSION_DOC_CAS_RETRIES {
        let meta_state = read_session_meta_keys(
            ctx.runtime,
            ctx.workspace_id,
            ctx.ns,
            ctx.doc_id,
            session_mq_meta_selectors(ctx.doc_id)?,
            attempt == 0 && !outcome.meta_pulled,
        )
        .await?;
        if meta_state.deleted {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                format!("session '{}' has been deleted", ctx.doc_id),
            ));
        }
        let last_handled =
            meta_doc_string_field(&meta_state.snapshot, ctx.doc_id, "lastHandledUserMsgId");
        if last_handled.as_deref() == Some(turn_id.0.as_str()) {
            return Ok(false);
        }
        let cur_latest = meta_doc_string_field(&meta_state.snapshot, ctx.doc_id, "latestUserMsgId");
        let cur_mq_updated_at =
            meta_doc_u64_field(&meta_state.snapshot, ctx.doc_id, "messageQueueUpdatedAt");
        // Without a queue receipt (`messageQueueUpdatedAt`), a pre-seeded `latestUserMsgId=A`
        // before first enqueue cannot be treated as already notified if the first publish failed.
        // Note: without new schema/protocol, a pre-existing TS item with only `latestUserMsgId=A`
        // (and no `messageQueueUpdatedAt`) cannot be distinguished from an interrupted initial publish.
        let already_published = match outcome.pre_enqueue_meta.as_ref() {
            None => {
                cur_latest.as_deref() == Some(turn_id.0.as_str()) && cur_mq_updated_at.is_some()
            }
            Some(pre) => {
                cur_latest.as_deref() == Some(turn_id.0.as_str())
                    && cur_mq_updated_at.is_some()
                    && (pre.latest_user_msg_id.as_deref() != Some(turn_id.0.as_str())
                        || cur_mq_updated_at != pre.mq_updated_at)
            }
        };
        if already_published {
            return Ok(false);
        }
        let (_, _, mq_state) = read_session_mq_state(ctx.doc).await?;
        let is_still_tail = mq_state.is_some_and(|items| {
            items.last().and_then(mq_item_turn_id) == Some(turn_id.0.as_str())
        });
        if !is_still_tail {
            return Ok(false);
        }
        let pre = WritePrecondition::Cas {
            expected_room_tx_id: meta_state.room_tx_id,
        };
        match ctx
            .ns
            .meta()
            .batch(
                vec![
                    set_doc_meta_field(
                        ctx.doc_id,
                        "latestUserMsgId",
                        wire_value_from_json(&Value::String(turn_id.0.clone()))?,
                    ),
                    set_doc_meta_field(
                        ctx.doc_id,
                        "messageQueueUpdatedAt",
                        wire_value_from_json(&json!(now_ms))?,
                    ),
                ],
                Some(pre),
            )
            .await
        {
            Ok(_ack) => return Ok(true),
            Err(err) if is_precondition_failed(&err) && attempt + 1 < SESSION_DOC_CAS_RETRIES => {
                continue;
            }
            Err(err) => return Err(crate::error::map_client_err(err)),
        }
    }
    Err(PortError::new(
        PortErrorKind::Conflict,
        "session meta update conflicted after bounded CAS retries",
    ))
}

pub(super) async fn create_session(
    runtime: &LodyClientRuntime,
    workspace_id: &WorkspaceId,
    ns: &Namespace,
    sid: &SessionId,
    payload: &Value,
) -> PortResult<ClientReply> {
    let doc_id = session_doc_id(sid);
    let mut fields: Vec<(String, WireValue)> = Vec::new();
    if let Some(obj) = payload.as_object() {
        for (k, v) in obj {
            if k != "sessionId" {
                fields.push((k.clone(), wire_value_from_json(v)?));
            }
        }
    }
    let initial_meta = read_session_meta_keys(
        runtime,
        workspace_id,
        ns,
        &doc_id,
        session_create_meta_selectors(&doc_id)?,
        true,
    )
    .await?;
    if initial_meta.deleted {
        return Err(PortError::new(
            PortErrorKind::Conflict,
            format!("session '{}' has been deleted", sid.0),
        ));
    }

    let doc_tx_id = ensure_session_doc_created(&session_doc(ns, sid), sid).await?;
    let (meta_tx_id, meta_updated) = upsert_session_create_meta_cas(
        runtime,
        workspace_id,
        ns,
        sid,
        &doc_id,
        &fields,
        initial_meta,
    )
    .await?;
    runtime.ensure_session_observers(workspace_id, sid, ns);
    if meta_updated {
        drop(runtime.event_bus().emit(ClientEventKind::Catalog(
            CatalogEvent::SessionListUpdated {
                workspace_id: workspace_id.clone(),
            },
        )));
    }
    json_reply(json!({
        "workspaceId": workspace_id.0,
        "sessionId": sid.0,
        "docTxId": doc_tx_id.0,
        "metaTxId": meta_tx_id.0,
    }))
}

pub(super) async fn send_session_message(
    runtime: &LodyClientRuntime,
    workspace_id: &WorkspaceId,
    ns: &Namespace,
    sid: &SessionId,
    turn_id: Option<TurnId>,
    payload: &Value,
) -> PortResult<ClientReply> {
    let tid = turn_id
        .or_else(|| optional_str(payload, "turnId").map(|s| TurnId(s.to_string())))
        .ok_or_else(|| {
            PortError::new(
                PortErrorKind::InvalidInput,
                "turn_id or payload.turnId is required",
            )
        })?;
    let prompt =
        require_str(payload, "prompt").or_else(|err| optional_str(payload, "task").ok_or(err))?;
    let author_user_id = normalized_mq_author(payload);
    let input_blocks = mq_item_input_blocks(payload).0.cloned();
    let doc_id = session_doc_id(sid);
    let doc = session_doc(ns, sid);
    let mut item = json!({
        "turnId": tid.0,
        "prompt": prompt,
        "status": "queued",
        "createdAtMs": runtime.clock().now_epoch_ms().as_u64(),
    });
    if let Some(uid) = author_user_id {
        item["authorUserId"] = Value::String(uid.to_string());
    }
    if let Some(blocks) = input_blocks {
        item["inputBlocks"] = blocks;
    }
    let ctx = SessionQueueContext {
        runtime,
        workspace_id,
        ns,
        doc: &doc,
        doc_id: &doc_id,
    };
    let outcome = enqueue_session_mq_item(&ctx, &tid, item).await?;
    if outcome.should_check_meta_publish {
        let now_ms = runtime.clock().now_epoch_ms().as_u64();
        let published = publish_queued_meta_cas(&ctx, &tid, &outcome, now_ms).await?;
        if published {
            drop(runtime.event_bus().emit(ClientEventKind::Session(
                SessionEvent::ActivityChanged {
                    workspace_id: workspace_id.clone(),
                    session_id: sid.clone(),
                    state: "queued".to_string(),
                },
            )));
        }
    }
    json_reply(json!({
        "workspaceId": workspace_id.0,
        "sessionId": sid.0,
        "turnId": tid.0,
        "txId": outcome.tx_id.0,
    }))
}
