use std::collections::BTreeMap;
use std::sync::Arc;

use lody_mobile_projection::{ControlTurnParams, ControlTurnResult, mq_item_matches_id};
use lody_ports::{PortError, PortErrorKind, PortResult, SessionId, WorkspaceId};
use loro_repo_client::loro_repo_types::RoomKey;
use loro_repo_client::loro_repo_types::repo_meta::set_doc_meta_field;
use loro_repo_client::{DocHandle, Namespace, ReadMode};
use serde_json::{Map, Value, json};

use super::roost_access::{assert_roost_write_allowed, is_roost_session};
use super::roost_write::{
    ROOST_UPLOAD_ACK_TIMEOUT_MS, RoostUploadOutcome, RoostUserEntryInput,
    atomic_write_and_seal_roost_turn, build_lody_message_envelope, build_roost_user_entry,
    confirm_room_upload_bounded, load_roost_writer_identity, normalize_roost_input_config,
    persist_roost_control_receipt, remove_mq_item_doc_cas, resolve_promoted_mq_turn_identity,
    resolve_roost_e2ee_intent, roost_binding_key_b64, session_roost_and_doc_rooms,
};
use super::{
    S3_S4_CAS_RETRIES, apply_doc_patch_cas, batch_session_meta_cas, best_effort_feature_rpc,
    load_session_meta_fields_cas, now_epoch_ms, now_iso, read_session_doc_root, require_user_id,
    trimmed_str,
};
use crate::rooms::{session_doc_id, wire_value_from_json};
use crate::runtime::LodyClientRuntime;
use crate::session_sync::WorkspaceSessionCoordinator;

pub(super) struct SteerDocPreWrite {
    pub doc_val: Value,
    inserted_history: bool,
    inserted_steer_link: bool,
    inserted_receipt: bool,
}

pub(super) struct SteerUserRowInput<'a> {
    pub turn_id: &'a str,
    pub user_id: &'a str,
    pub timestamp: &'a str,
    pub input_config: &'a Value,
    pub fallback_prompt: &'a str,
    pub author: Option<&'a Value>,
    pub user_name: Option<&'a str>,
    pub e2ee_intent: Option<&'a str>,
    pub derived_from: Option<&'a Value>,
    pub meta_fields: &'a BTreeMap<String, Value>,
}

pub(super) fn build_steer_user_row(input: SteerUserRowInput<'_>) -> Value {
    let mut input_config = input.input_config.as_object().cloned().unwrap_or_default();
    if !input_config.contains_key("prompt") {
        input_config.insert("prompt".to_string(), json!(input.fallback_prompt));
    }
    for key in ["cliType", "agentType"] {
        if !input_config.contains_key(key)
            && let Some(val) = trimmed_str(input.meta_fields.get(key))
        {
            input_config.insert(key.to_string(), Value::String(val));
        }
    }
    let items = history_items_from_input_config(&input_config, input.fallback_prompt);
    let resolved_author = input
        .author
        .filter(|v| v.is_object())
        .cloned()
        .unwrap_or_else(|| build_human_author(input.user_id, input.user_name));
    let mut row = json!({
        "id": input.turn_id,
        "role": "user",
        "status": "pending_apply",
        "timestamp": input.timestamp,
        "userId": input.user_id,
        "author": resolved_author,
        "items": items,
        "inputConfig": Value::Object(input_config),
        "read": false,
        "fileDiff": [],
        "finished": true,
    });
    if let Some(intent) = input.e2ee_intent.map(str::trim).filter(|s| !s.is_empty()) {
        row["e2eeIntent"] = json!(intent);
    }
    if let Some(derived) = input.derived_from.filter(|v| v.is_object()) {
        row["derivedFrom"] = derived.clone();
    }
    row
}

pub(super) fn build_human_author(user_id: &str, user_name: Option<&str>) -> Value {
    let mut map = Map::new();
    map.insert("v".to_string(), json!(1));
    map.insert("kind".to_string(), json!("human"));
    map.insert("userId".to_string(), json!(user_id));
    if let Some(name) = user_name {
        let normalized: String = name.split_whitespace().collect::<Vec<_>>().join(" ");
        if !normalized.is_empty() {
            let truncated: String = normalized.chars().take(256).collect();
            map.insert("name".to_string(), json!(truncated));
        }
    }
    Value::Object(map)
}

pub(super) fn history_items_from_input_config(
    input_config: &Map<String, Value>,
    fallback_prompt: &str,
) -> Vec<Value> {
    let mut items = Vec::new();
    if let Some(blocks) = input_config.get("inputBlocks").and_then(Value::as_array) {
        for block in blocks {
            let Some(kind) = block.get("type").and_then(Value::as_str) else {
                continue;
            };
            match kind {
                "text" => {
                    let Some(text) = block.get("text").and_then(Value::as_str) else {
                        continue;
                    };
                    if text.trim().is_empty() {
                        continue;
                    }
                    let mut out = Map::new();
                    out.insert("type".to_string(), json!("text"));
                    out.insert("text".to_string(), json!(text));
                    if let Some(spans) = block
                        .get("spans")
                        .and_then(Value::as_array)
                        .filter(|s| !s.is_empty())
                    {
                        out.insert("spans".to_string(), Value::Array(spans.clone()));
                    }
                    items.push(Value::Object(out));
                }
                "image"
                | "file"
                | "local_attachment"
                | "comment_reference"
                | "visual_annotation_reference" => {
                    items.push(block.clone());
                }
                _ => {}
            }
        }
    }
    if items.is_empty() {
        let prompt = input_config
            .get("prompt")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .unwrap_or(fallback_prompt);
        if !prompt.trim().is_empty() {
            items.push(json!({ "type": "text", "text": prompt }));
        }
    }
    items
}

pub(super) async fn append_steer_turn_doc_cas(
    doc: &DocHandle,
    mode: ReadMode,
    turn_id: &str,
    target_id: &str,
    user_id: &str,
    user_row: &Value,
) -> PortResult<SteerDocPreWrite> {
    for _attempt in 0..S3_S4_CAS_RETRIES {
        let (room_tx_id, root_val) = read_session_doc_root(doc, mode).await?;
        let history = root_val
            .get("history")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let has_history = history.iter().any(|e| {
            e.get("role").and_then(Value::as_str) == Some("user")
                && e.get("id").and_then(Value::as_str) == Some(turn_id)
        });
        let has_link = root_val
            .get("lodySteerLinks")
            .and_then(|m| m.get(turn_id))
            .is_some();
        let has_receipt = root_val
            .get("humanInputReceipts")
            .and_then(|m| m.get(turn_id))
            .is_some();

        let mut ops = Vec::new();
        if !has_history {
            if root_val.get("history").and_then(Value::as_array).is_some() {
                ops.push(json!({
                    "op": "arr_splice",
                    "path": ["history"],
                    "at": history.len(),
                    "del": 0,
                    "items": [user_row.clone()],
                }));
            } else {
                ops.push(json!({
                    "op": "set",
                    "path": ["history"],
                    "value": [user_row.clone()],
                }));
            }
        }
        if !has_link {
            push_map_entry_set_op(
                &mut ops,
                &root_val,
                "lodySteerLinks",
                turn_id,
                json!({ "targetId": target_id, "mode": "native" }),
            );
        }
        if !has_receipt {
            push_map_entry_set_op(
                &mut ops,
                &root_val,
                "humanInputReceipts",
                turn_id,
                json!({ "userId": user_id }),
            );
        }
        if ops.is_empty() {
            return Ok(SteerDocPreWrite {
                doc_val: root_val,
                inserted_history: false,
                inserted_steer_link: false,
                inserted_receipt: false,
            });
        }
        if (apply_doc_patch_cas(doc, ops, room_tx_id).await?).is_ok() {
            let (_, fresh) = read_session_doc_root(doc, mode).await?;
            return Ok(SteerDocPreWrite {
                doc_val: fresh,
                inserted_history: !has_history,
                inserted_steer_link: !has_link,
                inserted_receipt: !has_receipt,
            });
        }
    }
    Err(PortError::new(
        PortErrorKind::Conflict,
        "steer append conflicted after CAS retries",
    ))
}

pub(super) fn push_map_entry_set_op(
    ops: &mut Vec<Value>,
    root_val: &Value,
    root_key: &str,
    entry_key: &str,
    entry_val: Value,
) {
    if root_val.get(root_key).and_then(Value::as_object).is_some() {
        ops.push(json!({
            "op": "set",
            "path": [root_key, entry_key],
            "value": entry_val,
        }));
    } else {
        ops.push(json!({
            "op": "set",
            "path": [root_key],
            "value": { (entry_key): entry_val },
        }));
    }
}

pub(super) async fn upsert_steer_turn_status_meta_cas(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    ns: &Namespace,
    sid: &SessionId,
    turn_id: &str,
    status: &str,
    now_ms: u64,
) -> PortResult<()> {
    let doc_id = session_doc_id(sid);
    for _attempt in 0..S3_S4_CAS_RETRIES {
        let (room_tx_id, fields) = load_session_meta_fields_cas(runtime, ws, sid).await?;
        let mut statuses = fields
            .get("steerTurnStatuses")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        statuses.insert(turn_id.to_string(), Value::String(status.to_string()));
        let ops = vec![
            set_doc_meta_field(
                &doc_id,
                "steerTurnStatuses",
                wire_value_from_json(&Value::Object(statuses))?,
            ),
            set_doc_meta_field(
                &doc_id,
                "lastUserActivityAt",
                wire_value_from_json(&json!(now_ms))?,
            ),
        ];
        if (batch_session_meta_cas(ns, room_tx_id, ops).await?).is_ok() {
            return Ok(());
        }
    }
    Err(PortError::new(
        PortErrorKind::Conflict,
        "steerTurnStatuses meta update conflicted",
    ))
}

fn interrupt_target<'a>(
    root: &'a Value,
    parsed: &ControlTurnParams,
    current: Option<&str>,
    machine: &str,
) -> Result<(usize, &'a Value), &'static str> {
    if parsed.turn_id.trim().is_empty() || current != Some(parsed.turn_id.trim()) {
        return Err("stale_turn");
    }
    if machine.is_empty() || parsed.machine_id.trim() != machine {
        return Err("machine_unavailable");
    }
    let id = parsed.message_id.as_deref().unwrap_or_default().trim();
    let (index, item) = root["mq"]
        .as_array()
        .into_iter()
        .flatten()
        .enumerate()
        // A positional fallback can name a different row after reordering.
        .find(|(_, item)| {
            !id.is_empty()
                && (lody_mobile_projection::mq_item_turn_id(item) == Some(id)
                    || item.get("$cid").and_then(Value::as_str) == Some(id))
        })
        .ok_or("message_not_queued")?;
    if item["isEditing"] == true || (index != 0 && item["paused"] != true) {
        return Err("message_not_first");
    }
    if !item["acpSessionConfig"].is_object()
        || lody_mobile_projection::mq_item_turn_id(item).is_none()
    {
        return Err("invalid_queue");
    }
    Ok((index, item))
}

/// A forced follow-up stays in the queue. Only the daemon that owns the exact
/// assistant may release it and promote the row. Never fall back to a guide.
#[allow(clippy::too_many_arguments)]
pub(super) async fn interrupt_queued_input(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    ns: &Namespace,
    sid: &SessionId,
    doc: &DocHandle,
    tx: super::TxId,
    root: &Value,
    meta: &BTreeMap<String, Value>,
    parsed: &ControlTurnParams,
    current: Option<&str>,
) -> PortResult<ControlTurnResult> {
    let refused = |reason: &str| ControlTurnResult::NotApplied {
        reason: Some(reason.to_owned()),
    };
    let machine = trimmed_str(meta.get("machineId")).unwrap_or_default();
    let (idx, item) = match interrupt_target(root, parsed, current, &machine) {
        Ok(target) => target,
        Err(reason) => return Ok(refused(reason)),
    };
    let now = now_epoch_ms(runtime);
    let mut identity = resolve_promoted_mq_turn_identity(runtime, item, "", now).await?;
    // An earlier resend can itself have been paused by a later Stop. Derive
    // this attempt from the currently retired ID, as the native JS client does.
    if item["paused"] == true
        && let Some(retired) = lody_mobile_projection::mq_item_turn_id(item)
    {
        identity.turn_id = format!("queue-resend:{retired}");
    }
    let id = &identity.turn_id;
    if root["history"]
        .as_array()
        .into_iter()
        .flatten()
        .any(|row| row["id"] == *id)
        || root["mq"]
            .as_array()
            .into_iter()
            .flatten()
            .enumerate()
            .any(|(i, row)| i != idx && mq_item_matches_id(row, i, id))
    {
        return Ok(refused("message_not_queued"));
    }
    let mut ops = Vec::new();
    if item["paused"] == true {
        // Stop tombstoned the old ID. Re-author and sign the resumed draft,
        // atomically with the move, against the snapshot validated above.
        let mut config = item["acpSessionConfig"].clone();
        if let Some(fields) = config.as_object_mut() {
            for key in [
                "_lodyDeliveryKind",
                "_lodySteerTarget",
                "_lodySteerMode",
                "e2eeIntent",
            ] {
                fields.remove(key);
            }
        }
        let intent =
            super::turns_helpers::sign_member_turn(runtime, ws, &machine, sid, id, &config).await?;
        if super::turns_helpers::is_encrypted_workspace(runtime, ws) && intent.is_none() {
            return Ok(refused("missing_intent"));
        }
        for (field, value) in [
            ("userTurnId", json!(id)),
            ("operationId", json!(format!("queue:{id}"))),
            ("userId", json!(identity.user_id)),
            ("timestamp", json!(identity.timestamp)),
            ("acpSessionConfig", config),
            ("paused", json!(false)),
            ("e2eeIntent", json!(intent)),
            ("author", Value::Null),
            ("derivedFrom", Value::Null),
            ("userName", Value::Null),
        ] {
            if !value.is_null() {
                ops.push(json!({"op":"set", "path":["mq",idx,field],"value":value}));
            } else if item.get(field).is_some() {
                ops.push(json!({"op":"unset", "path":["mq",idx,field]}));
            }
        }
        if idx > 0 {
            ops.push(json!({"op":"move","from":["mq",idx],"to":["mq",0]}));
        }
    }
    // A human queue created before receipts were supported may still need
    // one to resume the Inbox. Never claim another user's or derived input.
    if item["paused"] == true
        || (root["humanInputReceipts"].get(id).is_none()
            && item["derivedFrom"].is_null()
            && item["author"]
                .get("kind")
                .is_none_or(|kind| kind == "human")
            && item["userId"] == identity.user_id
            && identity.user_id == require_user_id(runtime, None).await?)
    {
        push_map_entry_set_op(
            &mut ops,
            root,
            "humanInputReceipts",
            id,
            json!({"userId": identity.user_id}),
        );
    }
    if root["meta"]["queuePaused"] == true {
        ops.push(json!({"op":"set","path":["meta","queuePaused"],"value":false}));
    }
    if !ops.is_empty() && apply_doc_patch_cas(doc, ops, tx).await?.is_err() {
        return Ok(refused("queue_changed"));
    }
    super::turns_helpers::publish_send_meta_cas(runtime, ws, ns, sid, id, now, false).await?;
    let cancel = best_effort_feature_rpc(
        runtime,
        ws,
        &machine,
        "session/cancel",
        json!({"sessionId":sid.0,"turnId": parsed.turn_id.trim(),"pauseInbox":false}),
    );
    match tokio::time::timeout(std::time::Duration::from_secs(5), cancel).await {
        Ok(Ok(reply))
            if reply["success"] == true && reply.get("sessionId").is_none_or(|v| v == &sid.0) =>
        {
            Ok(ControlTurnResult::Applied)
        }
        _ => Ok(refused("steer_unconfirmed")),
    }
}

/// Steers the queued input `messageId` into the running turn. Steering never cancels:
/// only the daemon's `applied` answer removes the queued input, and every refusal or
/// transport failure rolls back the provisional history write instead of claiming success.
#[allow(clippy::too_many_arguments)]
pub(super) async fn steer_queued_input(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    ns: &Namespace,
    sid: &SessionId,
    doc: &DocHandle,
    mode: ReadMode,
    root_val: &Value,
    meta_fields: &BTreeMap<String, Value>,
    session_coord: &Arc<WorkspaceSessionCoordinator>,
    parsed: &ControlTurnParams,
    active_turn_id: Option<&str>,
) -> PortResult<ControlTurnResult> {
    let not_applied = |reason: &str| ControlTurnResult::NotApplied {
        reason: Some(reason.to_string()),
    };
    let is_roost = is_roost_session(meta_fields);
    if is_roost {
        assert_roost_write_allowed(runtime, ws, meta_fields, None).await?;
    }
    let Some(message_id) = parsed
        .message_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "invalid_params: messageId is required to steer",
        ));
    };
    let mq = root_val
        .get("mq")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    let Some(item) = mq
        .iter()
        .enumerate()
        .find_map(|(i, item)| mq_item_matches_id(item, i, message_id).then_some(item))
    else {
        return Ok(not_applied("message_not_queued"));
    };
    let Some(expected_turn_id) = active_turn_id else {
        return Ok(not_applied("no-active-turn"));
    };
    let machine_id = Some(parsed.machine_id.trim())
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .or_else(|| trimmed_str(meta_fields.get("machineId")))
        .ok_or_else(|| PortError::new(PortErrorKind::InvalidInput, "machine_unavailable"))?;
    let user_id = match trimmed_str(item.get("userId")) {
        Some(id) => id,
        None => require_user_id(runtime, None).await?,
    };
    let now_ms = now_epoch_ms(runtime);
    let timestamp = trimmed_str(item.get("timestamp")).unwrap_or_else(|| now_iso(now_ms));
    let rpc_input_config = item
        .get("acpSessionConfig")
        .cloned()
        .unwrap_or_else(|| json!({}));
    let fallback_prompt = item.get("task").and_then(Value::as_str).unwrap_or("");

    if is_roost {
        if !super::roost_steer::mq_item_matches_explicit_id(item, message_id) {
            return Ok(not_applied("message_not_queued"));
        }
        let identity = resolve_promoted_mq_turn_identity(runtime, item, message_id, now_ms).await?;
        let normalized_input_config =
            normalize_roost_input_config(&rpc_input_config, fallback_prompt, meta_fields);
        let e2ee_intent = resolve_roost_e2ee_intent(
            runtime,
            ws,
            &machine_id,
            sid,
            &identity.turn_id,
            &rpc_input_config,
            &normalized_input_config,
            identity.existing_intent,
        )
        .await?;
        let (writer_seed_b64, _owner_hex) = load_roost_writer_identity(runtime).await?;
        let receipt_doc = persist_roost_control_receipt(
            doc,
            mode,
            &identity.turn_id,
            &identity.user_id,
            Some(expected_turn_id),
        )
        .await?;
        // Human steer omits `derivedFrom` so member-signed entries pass TS/Rust E2EE verification.
        let roost_entry = build_roost_user_entry(RoostUserEntryInput {
            turn_id: &identity.turn_id,
            user_id: &identity.user_id,
            timestamp: &identity.timestamp,
            input_config: &normalized_input_config,
            fallback_prompt,
            author: identity.author.as_ref(),
            user_name: identity.user_name.as_deref(),
            e2ee_intent: e2ee_intent.as_deref(),
            derived_from: None,
            background_task_id: item.get("backgroundTaskId").and_then(Value::as_str),
            is_steer: true,
            meta_fields,
        });
        let envelope = build_lody_message_envelope(&identity.turn_id, "primary", &roost_entry);
        let key_b64 = roost_binding_key_b64("message", &identity.turn_id, "primary");
        atomic_write_and_seal_roost_turn(ns, ws, sid, &writer_seed_b64, &key_b64, &envelope)
            .await?;

        // Never delete `mq` before the daemon confirms ownership (`applied || recoveryOwned`),
        // and never write daemon-owned `:meta` `steerTurnStatuses` from the client. Keeping `mq`
        // intact on RPC unavailability, upload refusal, or non-`recoveryOwned` rejection prevents
        // silent message loss because `atomic_write_and_seal_roost_turn` is idempotent on retries
        // and later `manageMessageQueue(send)` / daemon drain promotes the turn via `:meta`.
        session_coord.set_steer_receipt(
            sid,
            identity.turn_id.clone(),
            expected_turn_id.to_string(),
            "pending",
        );
        session_coord.set_doc_value_and_flush(sid, receipt_doc);

        // Immediately dispatch `session/steer` RPC concurrently with bounded `[roost_room, doc_room]`
        // upload push, without blocking the RPC on cloud upload ACK (`session-send-delivery.ts:708-744`).
        let remote_configured = session_coord.is_remote_configured();
        let rpc_fut = best_effort_feature_rpc(
            runtime,
            ws,
            &machine_id,
            "session/steer",
            json!({
                "sessionId": sid.0,
                "expectedTurnId": expected_turn_id,
                "userTurnId": identity.turn_id,
                "userId": identity.user_id,
                "timestamp": identity.timestamp,
                "inputConfig": normalized_input_config,
            }),
        );
        let target_rooms = session_roost_and_doc_rooms(ws, sid);
        let upload_fut = confirm_room_upload_bounded(
            runtime,
            ns,
            ws,
            sid,
            &target_rooms,
            remote_configured,
            ROOST_UPLOAD_ACK_TIMEOUT_MS,
        );
        let (rpc_res, upload) = tokio::join!(rpc_fut, upload_fut);
        let reply = match rpc_res {
            Ok(reply) => reply,
            Err(_) => {
                session_coord.clear_steer_receipt(sid, &identity.turn_id);
                drop(session_coord.refresh_session(sid, false, true).await);
                if let RoostUploadOutcome::Terminal { reason }
                | RoostUploadOutcome::WriteBlocked { reason, .. } = upload
                {
                    return Ok(not_applied(&reason));
                }
                return Ok(not_applied("rpc_unavailable"));
            }
        };
        let applied = reply.get("applied").and_then(Value::as_bool) == Some(true);
        let recovery_owned = reply.get("recoveryOwned").and_then(Value::as_bool) == Some(true);
        if applied || recovery_owned {
            let post_mq_doc = remove_mq_item_doc_cas(doc, mode, message_id, false).await?;
            if applied {
                session_coord.set_steer_receipt(
                    sid,
                    identity.turn_id.clone(),
                    expected_turn_id.to_string(),
                    "accepted",
                );
                session_coord.mark_rpc_delivered(sid, identity.turn_id);
            } else {
                session_coord.clear_steer_receipt(sid, &identity.turn_id);
            }
            session_coord.set_doc_value_and_flush(sid, post_mq_doc);
            let doc_upload = confirm_room_upload_bounded(
                runtime,
                ns,
                ws,
                sid,
                &[RoomKey::doc(session_doc_id(sid))],
                remote_configured,
                ROOST_UPLOAD_ACK_TIMEOUT_MS,
            )
            .await;
            match doc_upload {
                RoostUploadOutcome::Confirmed => {}
                RoostUploadOutcome::Terminal { reason }
                | RoostUploadOutcome::WriteBlocked { reason, .. } => {
                    drop(session_coord.refresh_session(sid, false, true).await);
                    return Ok(not_applied(&reason));
                }
                RoostUploadOutcome::OfflineOrTimeout { reason } => {
                    drop(session_coord.refresh_session(sid, false, true).await);
                    return Ok(not_applied(
                        reason.as_deref().unwrap_or("roost_upload_unconfirmed"),
                    ));
                }
            }
            drop(session_coord.refresh_session(sid, false, true).await);
            if applied {
                return Ok(ControlTurnResult::Applied);
            }
        } else {
            session_coord.clear_steer_receipt(sid, &identity.turn_id);
            drop(session_coord.refresh_session(sid, false, true).await);
        }
        let reason = trimmed_str(reply.get("disposition"))
            .or_else(|| trimmed_str(reply.get("error")))
            .unwrap_or_else(|| "not_applied".to_string());
        return Ok(not_applied(&reason));
    }

    let user_row = build_steer_user_row(SteerUserRowInput {
        turn_id: message_id,
        user_id: &user_id,
        timestamp: &timestamp,
        input_config: &rpc_input_config,
        fallback_prompt,
        author: item.get("author"),
        user_name: item.get("userName").and_then(Value::as_str),
        e2ee_intent: item.get("e2eeIntent").and_then(Value::as_str),
        derived_from: item.get("derivedFrom"),
        meta_fields,
    });

    let pre =
        append_steer_turn_doc_cas(doc, mode, message_id, expected_turn_id, &user_id, &user_row)
            .await?;
    session_coord.set_steer_receipt(
        sid,
        message_id.to_string(),
        expected_turn_id.to_string(),
        "pending",
    );
    session_coord.set_doc_value_and_flush(sid, pre.doc_val.clone());

    let reply = match best_effort_feature_rpc(
        runtime,
        ws,
        &machine_id,
        "session/steer",
        json!({
            "sessionId": sid.0,
            "expectedTurnId": expected_turn_id,
            "userTurnId": message_id,
            "userId": user_id,
            "timestamp": timestamp,
            "inputConfig": rpc_input_config,
        }),
    )
    .await
    {
        Ok(reply) => reply,
        Err(err) => {
            drop(
                rollback_steer_turn_doc_cas(doc, mode, sid, message_id, &pre, session_coord).await,
            );
            return Err(err);
        }
    };

    if reply.get("applied").and_then(Value::as_bool) != Some(true) {
        rollback_steer_turn_doc_cas(doc, mode, sid, message_id, &pre, session_coord).await?;
        let reason = trimmed_str(reply.get("disposition"))
            .or_else(|| trimmed_str(reply.get("error")))
            .unwrap_or_else(|| "not_applied".to_string());
        return Ok(not_applied(&reason));
    }

    let committed_doc = commit_applied_steer_doc_cas(
        doc,
        mode,
        message_id,
        expected_turn_id,
        &user_id,
        &user_row,
        true,
    )
    .await?;
    session_coord.set_doc_value_and_flush(sid, committed_doc);
    session_coord.set_steer_receipt(
        sid,
        message_id.to_string(),
        expected_turn_id.to_string(),
        "accepted",
    );
    session_coord.mark_rpc_delivered(sid, message_id.to_string());
    Ok(ControlTurnResult::Applied)
}

async fn commit_applied_steer_doc_cas(
    doc: &DocHandle,
    mode: ReadMode,
    turn_id: &str,
    target_id: &str,
    user_id: &str,
    user_row: &Value,
    write_history: bool,
) -> PortResult<Value> {
    for _attempt in 0..S3_S4_CAS_RETRIES {
        let (room_tx_id, fresh) = read_session_doc_root(doc, mode).await?;
        let ops = plan_commit_applied_steer_ops(
            &fresh,
            turn_id,
            target_id,
            user_id,
            user_row,
            write_history,
        );
        if ops.is_empty() {
            return Ok(fresh);
        }
        if (apply_doc_patch_cas(doc, ops, room_tx_id).await?).is_ok() {
            return read_session_doc_root(doc, mode).await.map(|(_, d)| d);
        }
    }
    Err(PortError::new(
        PortErrorKind::Conflict,
        "steer commit conflicted after CAS retries",
    ))
}

fn plan_commit_applied_steer_ops(
    root_val: &Value,
    turn_id: &str,
    target_id: &str,
    user_id: &str,
    user_row: &Value,
    write_history: bool,
) -> Vec<Value> {
    let mut ops = Vec::new();
    if let Some(mq) = root_val.get("mq").and_then(Value::as_array)
        && let Some(idx) = mq
            .iter()
            .enumerate()
            .find_map(|(i, item)| mq_item_matches_id(item, i, turn_id).then_some(i))
    {
        ops.push(json!({
            "op": "arr_splice",
            "path": ["mq"],
            "at": idx,
            "del": 1,
            "items": [],
        }));
    }
    if !write_history {
        return ops;
    }

    let history = root_val.get("history").and_then(Value::as_array);
    if let Some(h_arr) = history
        && let Some(h_idx) = h_arr.iter().rposition(|e| {
            e.get("role").and_then(Value::as_str) == Some("user")
                && e.get("id").and_then(Value::as_str) == Some(turn_id)
        })
    {
        let entry = &h_arr[h_idx];
        let cur_status = entry.get("status").and_then(Value::as_str);
        if cur_status.is_none() || cur_status == Some("pending_apply") {
            ops.push(json!({
                "op": "set",
                "path": ["history", h_idx, "status"],
                "value": "processing",
            }));
            ops.push(json!({
                "op": "set",
                "path": ["history", h_idx, "read"],
                "value": true,
            }));
        }
        if entry
            .get("inputConfig")
            .and_then(Value::as_object)
            .is_some()
        {
            if entry
                .pointer("/inputConfig/_lodyDeliveryKind")
                .and_then(Value::as_str)
                != Some("steer")
            {
                ops.push(json!({
                    "op": "set",
                    "path": ["history", h_idx, "inputConfig", "_lodyDeliveryKind"],
                    "value": "steer",
                }));
            }
        } else {
            let mut ic = user_row
                .get("inputConfig")
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default();
            ic.insert("_lodyDeliveryKind".to_string(), json!("steer"));
            ops.push(json!({
                "op": "set",
                "path": ["history", h_idx, "inputConfig"],
                "value": Value::Object(ic),
            }));
        }
    } else {
        let mut committed = user_row.clone();
        committed["status"] = json!("processing");
        committed["read"] = json!(true);
        if let Some(ic) = committed
            .get_mut("inputConfig")
            .and_then(Value::as_object_mut)
        {
            ic.insert("_lodyDeliveryKind".to_string(), json!("steer"));
        }
        match history {
            Some(arr) => ops.push(json!({
                "op": "arr_splice",
                "path": ["history"],
                "at": arr.len(),
                "del": 0,
                "items": [committed],
            })),
            None => ops.push(json!({
                "op": "set",
                "path": ["history"],
                "value": [committed],
            })),
        }
    }

    if root_val
        .get("lodySteerLinks")
        .and_then(|m| m.get(turn_id))
        .is_none()
    {
        push_map_entry_set_op(
            &mut ops,
            root_val,
            "lodySteerLinks",
            turn_id,
            json!({ "targetId": target_id, "mode": "native" }),
        );
    }
    if root_val
        .get("humanInputReceipts")
        .and_then(|m| m.get(turn_id))
        .is_none()
    {
        push_map_entry_set_op(
            &mut ops,
            root_val,
            "humanInputReceipts",
            turn_id,
            json!({ "userId": user_id }),
        );
    }
    ops
}

async fn rollback_steer_turn_doc_cas(
    doc: &DocHandle,
    mode: ReadMode,
    sid: &SessionId,
    turn_id: &str,
    pre_write: &SteerDocPreWrite,
    session_coord: &Arc<WorkspaceSessionCoordinator>,
) -> PortResult<()> {
    if !pre_write.inserted_history && !pre_write.inserted_steer_link && !pre_write.inserted_receipt
    {
        session_coord.clear_steer_receipt(sid, turn_id);
        return Ok(());
    }
    for _attempt in 0..S3_S4_CAS_RETRIES {
        let (room_tx_id, fresh) = read_session_doc_root(doc, mode).await?;
        let ops = plan_rollback_steer_ops(&fresh, turn_id, pre_write);
        if ops.is_empty() {
            session_coord.clear_steer_receipt(sid, turn_id);
            session_coord.set_doc_value_and_flush(sid, fresh);
            return Ok(());
        }
        if (apply_doc_patch_cas(doc, ops, room_tx_id).await?).is_ok() {
            if let Ok((_, after)) = read_session_doc_root(doc, mode).await {
                session_coord.set_doc_value_and_flush(sid, after);
            }
            session_coord.clear_steer_receipt(sid, turn_id);
            return Ok(());
        }
    }
    Err(PortError::new(
        PortErrorKind::Conflict,
        "steer rollback conflicted after CAS retries",
    ))
}

fn plan_rollback_steer_ops(
    root_val: &Value,
    turn_id: &str,
    pre_write: &SteerDocPreWrite,
) -> Vec<Value> {
    let mut ops = Vec::new();
    if pre_write.inserted_history
        && let Some(history) = root_val.get("history").and_then(Value::as_array)
    {
        let has_reply = history.iter().any(|e| {
            e.get("role").and_then(Value::as_str) == Some("assistant")
                && e.get("userTurnId").and_then(Value::as_str) == Some(turn_id)
        });
        if !has_reply
            && let Some(idx) = history.iter().rposition(|e| {
                e.get("role").and_then(Value::as_str) == Some("user")
                    && e.get("id").and_then(Value::as_str) == Some(turn_id)
                    && e.get("status").and_then(Value::as_str) == Some("pending_apply")
            })
        {
            ops.push(json!({
                "op": "arr_splice",
                "path": ["history"],
                "at": idx,
                "del": 1,
                "items": [],
            }));
        }
    }
    if pre_write.inserted_steer_link
        && root_val
            .get("lodySteerLinks")
            .and_then(|m| m.get(turn_id))
            .is_some()
    {
        ops.push(json!({
            "op": "unset",
            "path": ["lodySteerLinks", turn_id],
        }));
    }
    if pre_write.inserted_receipt
        && root_val
            .get("humanInputReceipts")
            .and_then(|m| m.get(turn_id))
            .is_some()
    {
        ops.push(json!({
            "op": "unset",
            "path": ["humanInputReceipts", turn_id],
        }));
    }
    ops
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn interrupt_only_targets_current_turn_and_head_or_paused_draft() {
        let mut root = json!({"mq":[
            {"userTurnId":"a","acpSessionConfig":{}},
            {"userTurnId":"b","acpSessionConfig":{}}
        ],"history":[{"id":"old","role":"assistant"},{"id":"current","role":"assistant"}]});
        let mut args: ControlTurnParams = serde_json::from_value(json!({
            "action":"steer","interrupt":true,"turnId":"current","sessionId":"s","machineId":"m","messageId":"a"
        })).unwrap();
        let current = |doc: &Value| {
            super::super::turns_helpers::find_active_assistant_turn_id(
                Some(doc),
                &[],
                &Default::default(),
            )
        };
        assert_eq!(
            interrupt_target(&root, &args, current(&root).as_deref(), "m")
                .unwrap()
                .0,
            0
        );
        assert!(interrupt_target(&root, &args, Some("new"), "m").is_err());
        assert!(interrupt_target(&root, &args, Some("current"), "other").is_err());
        args.message_id = Some("b".into());
        assert!(interrupt_target(&root, &args, Some("current"), "m").is_err());
        root["mq"][1]["paused"] = json!(true);
        assert_eq!(
            interrupt_target(&root, &args, Some("current"), "m")
                .unwrap()
                .0,
            1
        );
        root["mq"][1]["isEditing"] = json!(true);
        assert!(interrupt_target(&root, &args, Some("current"), "m").is_err());
        root["history"][1]["finished"] = json!(true);
        assert_eq!(current(&root), None);
    }

    #[test]
    fn queued_steer_user_row_matches_webview_history_schema() {
        let meta = BTreeMap::from([
            ("cliType".to_string(), json!("builtin")),
            ("agentType".to_string(), json!("claude")),
        ]);
        let input_cfg = json!({
            "prompt": "Steer into the running turn",
            "inputBlocks": [
                { "type": "text", "text": "Steer into the running turn" },
                { "type": "image", "imageId": "img-1", "mimeType": "image/png", "sizeBytes": 123 }
            ],
            "chainDepth": 0
        });
        let row = build_steer_user_row(SteerUserRowInput {
            turn_id: "turn-steer-1",
            user_id: "user-1",
            timestamp: "2026-12-17T00:00:00.000Z",
            input_config: &input_cfg,
            fallback_prompt: "Steer into the running turn",
            author: None,
            user_name: Some("Alice"),
            e2ee_intent: Some("sig-1"),
            derived_from: None,
            meta_fields: &meta,
        });
        assert_eq!(row["id"], "turn-steer-1");
        assert_eq!(row["role"], "user");
        assert_eq!(row["status"], "pending_apply");
        assert_eq!(row["read"], false);
        assert_eq!(row["finished"], true);
        assert_eq!(row["fileDiff"], json!([]));
        assert_eq!(row["e2eeIntent"], "sig-1");
        assert_eq!(
            row["author"],
            json!({ "v": 1, "kind": "human", "userId": "user-1", "name": "Alice" })
        );
        assert_eq!(row["items"].as_array().map(Vec::len), Some(2));
        assert_eq!(row["inputConfig"]["cliType"], "builtin");
        assert_eq!(row["inputConfig"]["agentType"], "claude");
    }

    #[test]
    fn commit_applied_steer_preserves_terminal_status_and_marks_steer_delivery() {
        let input_cfg = json!({ "prompt": "go", "cliType": "custom", "agentType": "scripted-acp" });
        let empty_meta = BTreeMap::new();
        let user_row = build_steer_user_row(SteerUserRowInput {
            turn_id: "steer-1",
            user_id: "user-1",
            timestamp: "2026-12-17T00:00:00.000Z",
            input_config: &input_cfg,
            fallback_prompt: "go",
            author: None,
            user_name: None,
            e2ee_intent: None,
            derived_from: None,
            meta_fields: &empty_meta,
        });
        let root_handled = json!({
            "history": [{ "id": "steer-1", "role": "user", "status": "handled", "read": true, "inputConfig": { "prompt": "go" } }],
            "mq": [{ "userTurnId": "steer-1", "task": "go" }],
            "lodySteerLinks": { "steer-1": { "targetId": "asst-1", "mode": "native" } },
            "humanInputReceipts": { "steer-1": { "userId": "user-1" } }
        });
        let ops = plan_commit_applied_steer_ops(
            &root_handled,
            "steer-1",
            "asst-1",
            "user-1",
            &user_row,
            true,
        );
        assert!(
            !ops.iter()
                .any(|op| op["path"] == json!(["history", 0, "status"])),
            "already-handled steer must not regress to processing: {ops:?}"
        );
        assert!(
            ops.iter()
                .any(|op| op["op"] == "arr_splice" && op["path"] == json!(["mq"]))
        );
        assert!(ops.iter().any(|op| {
            op["path"] == json!(["history", 0, "inputConfig", "_lodyDeliveryKind"])
                && op["value"] == "steer"
        }));
    }

    #[test]
    fn rollback_removes_only_unstarted_pending_apply_entries_inserted_by_this_attempt() {
        let pre = SteerDocPreWrite {
            doc_val: Value::Null,
            inserted_history: true,
            inserted_steer_link: true,
            inserted_receipt: true,
        };
        let root_pending = json!({
            "history": [
                { "id": "u-0", "role": "user", "status": "handled" },
                { "id": "steer-1", "role": "user", "status": "pending_apply" }
            ],
            "lodySteerLinks": { "steer-1": { "targetId": "asst-0", "mode": "native" } },
            "humanInputReceipts": { "steer-1": { "userId": "user-1" } }
        });
        let ops = plan_rollback_steer_ops(&root_pending, "steer-1", &pre);
        assert_eq!(ops.len(), 3);
        assert_eq!(ops[0]["op"], "arr_splice");
        assert_eq!(ops[0]["at"], 1);

        let root_already_replied = json!({
            "history": [
                { "id": "steer-1", "role": "user", "status": "pending_apply" },
                { "id": "asst-1", "role": "assistant", "userTurnId": "steer-1" }
            ],
            "lodySteerLinks": { "steer-1": { "targetId": "asst-0", "mode": "native" } },
            "humanInputReceipts": { "steer-1": { "userId": "user-1" } }
        });
        let ops_replied = plan_rollback_steer_ops(&root_already_replied, "steer-1", &pre);
        assert!(
            !ops_replied.iter().any(|op| op["op"] == "arr_splice"),
            "must never delete user history once assistant reply exists: {ops_replied:?}"
        );
    }
}
