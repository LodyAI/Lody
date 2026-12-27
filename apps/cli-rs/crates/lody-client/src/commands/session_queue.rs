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

/// Queue promotion id for a canonical TS/engine `mq` row (`userTurnId`, else `operationId = queue:<id>`).
fn mq_item_turn_id(item: &Value) -> Option<&str> {
    non_empty_trimmed_str(item.get("userTurnId")).or_else(|| {
        non_empty_trimmed_str(item.get("operationId"))
            .and_then(|op| op.strip_prefix("queue:"))
            .map(str::trim)
            .filter(|s| !s.is_empty())
    })
}

fn mq_item_input_blocks(item: &Value) -> Option<&Value> {
    item.get("acpSessionConfig")
        .and_then(|cfg| cfg.get("inputBlocks"))
        .filter(|v| !v.is_null())
}

/// TS composers mirror a plain-text prompt as one `{ type: "text", text }` block; that block
/// carries no information beyond `task`, so a retry without blocks still matches it.
fn is_prompt_text_block(blocks: &Value, task: &str) -> bool {
    let Some([only]) = blocks.as_array().map(Vec::as_slice) else {
        return false;
    };
    only.as_object().is_some_and(|obj| {
        obj.get("type").and_then(Value::as_str) == Some("text")
            && non_empty_trimmed_str(obj.get("text")) == Some(task)
            && obj.keys().all(|k| k == "type" || k == "text")
    })
}

/// Whether a send retry (`incoming`, built by [`canonical_mq_item`]) repeats the queued row
/// `existing`, which may have been written by TS with a richer `acpSessionConfig`.
fn same_mq_user_input(existing: &Value, incoming: &Value) -> bool {
    let field =
        |item: &'_ Value, key: &str| non_empty_trimmed_str(item.get(key)).map(str::to_owned);
    if mq_item_turn_id(existing) != mq_item_turn_id(incoming)
        || field(existing, "task").is_none()
        || field(existing, "task") != field(incoming, "task")
        || field(existing, "userId") != field(incoming, "userId")
        // A retry may omit `author` (TS rows carry it, Rust sends often do not), but a
        // retry that names a different author is a different input.
        || incoming
            .get("author")
            .is_some_and(|author| existing.get("author") != Some(author))
    {
        return false;
    }
    match (
        mq_item_input_blocks(existing),
        mq_item_input_blocks(incoming),
    ) {
        (Some(ex), Some(inc)) => ex == inc,
        (None, None) => true,
        (Some(ex), None) => {
            field(existing, "task").is_some_and(|task| is_prompt_text_block(ex, &task))
        }
        (None, Some(_)) => false,
    }
}

/// Builds the `mq` row in the shared TS/engine shape (`messageQueueItemSchema`).
fn canonical_mq_item(turn_id: &TurnId, payload: &Value, timestamp_ms: u64) -> PortResult<Value> {
    let task =
        require_str(payload, "task").or_else(|err| optional_str(payload, "prompt").ok_or(err))?;
    let mut item = json!({
        "userTurnId": turn_id.0,
        "operationId": format!("queue:{}", turn_id.0),
        "task": task,
        "timestamp": lody_ports::format_iso_millis(i64::try_from(timestamp_ms).unwrap_or(i64::MAX)),
    });
    if let Some(uid) = non_empty_trimmed_str(payload.get("userId"))
        .or_else(|| non_empty_trimmed_str(payload.get("authorUserId")))
    {
        item["userId"] = json!(uid);
    }
    if let Some(author) = payload.get("author").filter(|v| v.is_object()) {
        item["author"] = author.clone();
    }
    if let Some(blocks) = payload
        .get("inputBlocks")
        .filter(|v| !v.is_null())
        .or_else(|| mq_item_input_blocks(payload))
    {
        item["acpSessionConfig"] = json!({ "inputBlocks": blocks });
    }
    Ok(item)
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

pub(crate) async fn ensure_local_meta_room(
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

fn existing_meta_fields_from_state(
    meta_state: &SessionMetaState,
    doc_id: &str,
) -> PortResult<Option<serde_json::Map<String, Value>>> {
    let Some(rec) = meta_state.snapshot.docs.get(doc_id) else {
        return Ok(None);
    };
    if rec.deleted || rec.exists == Some(false) {
        return Ok(None);
    }
    if rec.exists != Some(true) && rec.meta.is_empty() {
        return Ok(None);
    }
    let mut fields = serde_json::Map::with_capacity(rec.meta.len());
    for (k, v) in &rec.meta {
        fields.insert(k.clone(), json_from_wire_value(WireValue(v.clone()))?);
    }
    Ok(Some(fields))
}

#[allow(clippy::too_many_arguments)]
async fn upsert_session_create_meta_cas_checked<F, Fut>(
    runtime: &LodyClientRuntime,
    workspace_id: &WorkspaceId,
    ns: &Namespace,
    sid: &SessionId,
    doc_id: &str,
    fields: &[(String, WireValue)],
    initial_meta: SessionMetaState,
    authorize_existing_meta: &mut F,
) -> PortResult<(TxId, bool)>
where
    F: FnMut(Option<serde_json::Map<String, Value>>) -> Fut,
    Fut: std::future::Future<Output = PortResult<()>>,
{
    let mut initial_meta = Some(initial_meta);
    for attempt in 0..SESSION_DOC_CAS_RETRIES {
        let meta_state = match initial_meta.take() {
            Some(state) => state,
            None => {
                let refreshed = read_session_meta_keys(
                    runtime,
                    workspace_id,
                    ns,
                    doc_id,
                    session_create_meta_selectors(doc_id)?,
                    false,
                )
                .await?;
                if refreshed.deleted {
                    return Err(PortError::new(
                        PortErrorKind::Conflict,
                        format!("session '{}' has been deleted", sid.0),
                    ));
                }
                let existing_fields = existing_meta_fields_from_state(&refreshed, doc_id)?;
                authorize_existing_meta(existing_fields).await?;
                refreshed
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
                .find(|(_, entry)| mq_item_turn_id(entry) == Some(turn_id.0.trim()))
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

pub(crate) async fn create_session_checked<F, Fut>(
    runtime: &LodyClientRuntime,
    workspace_id: &WorkspaceId,
    ns: &Namespace,
    sid: &SessionId,
    payload: &Value,
    mut authorize_existing_meta: F,
) -> PortResult<ClientReply>
where
    F: FnMut(Option<serde_json::Map<String, Value>>) -> Fut,
    Fut: std::future::Future<Output = PortResult<()>>,
{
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
    let existing_fields = existing_meta_fields_from_state(&initial_meta, &doc_id)?;
    authorize_existing_meta(existing_fields).await?;

    let doc_tx_id = ensure_session_doc_created(&session_doc(ns, sid), sid).await?;
    let (meta_tx_id, meta_updated) = upsert_session_create_meta_cas_checked(
        runtime,
        workspace_id,
        ns,
        sid,
        &doc_id,
        &fields,
        initial_meta,
        &mut authorize_existing_meta,
    )
    .await?;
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

#[cfg(test)]
pub(crate) async fn run_session_create_meta_cas_retry_for_test<H, F, Fut>(
    runtime: &LodyClientRuntime,
    workspace_id: &WorkspaceId,
    ns: &Namespace,
    sid: &SessionId,
    payload: &Value,
    inject_concurrent_write: H,
    mut authorize_existing_meta: F,
) -> PortResult<(TxId, bool)>
where
    H: FnOnce(),
    F: FnMut(Option<serde_json::Map<String, Value>>) -> Fut,
    Fut: std::future::Future<Output = PortResult<()>>,
{
    let doc_id = session_doc_id(sid);
    let mut fields = Vec::new();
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
        false,
    )
    .await?;
    let existing = existing_meta_fields_from_state(&initial_meta, &doc_id)?;
    authorize_existing_meta(existing).await?;
    inject_concurrent_write();
    upsert_session_create_meta_cas_checked(
        runtime,
        workspace_id,
        ns,
        sid,
        &doc_id,
        &fields,
        initial_meta,
        &mut authorize_existing_meta,
    )
    .await
}

pub(super) async fn create_session(
    runtime: &LodyClientRuntime,
    workspace_id: &WorkspaceId,
    ns: &Namespace,
    sid: &SessionId,
    payload: &Value,
) -> PortResult<ClientReply> {
    create_session_checked(runtime, workspace_id, ns, sid, payload, |_| {
        std::future::ready(Ok(()))
    })
    .await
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
    let item = canonical_mq_item(&tid, payload, runtime.clock().now_epoch_ms().as_u64())?;
    let doc_id = session_doc_id(sid);
    let doc = session_doc(ns, sid);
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
