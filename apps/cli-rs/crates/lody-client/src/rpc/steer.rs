use std::collections::BTreeMap;
use std::sync::Arc;

use lody_mobile_projection::{
    ControlTurnParams, ControlTurnResult, mq_item_matches_id, mq_item_turn_id,
};
use lody_ports::{
    PortError, PortErrorKind, PortResult, SessionId, WorkspaceId, WorkspaceSecurityMode,
};
use loro_repo_client::loro_repo_types::{RoomKey, RoomKind};
use loro_repo_client::{DocHandle, Namespace, ReadMode};
use serde_json::{Map, Value, json};

#[cfg(test)]
use super::loro_steer_write::plan_promote_loro_steer_to_pending_ops;
use super::loro_steer_write::{LoroSteerPromoteOutcome, promote_loro_steer_to_pending_doc_cas};
use super::roost_access::{
    assert_roost_write_allowed, check_mid_call_local_write_block_reason, is_roost_session,
    resolve_canonical_forbidden_reason,
};
use super::roost_ops::{ROOST_RECOVERY_PULL_TIMEOUT_MS, pull_room_strict_bounded};
#[cfg(test)]
use super::roost_steer_write::interrupt_target;
use super::roost_steer_write::{
    ClassifiedSteerRpc, RoostSteerFinish, RoostSteerFinishContext, apply_branch_c2_receipt_action,
    apply_daemon_recovery_receipt, classify_meta_before_branch_c2_promotion,
    classify_steer_rpc_outcome, clear_roost_burned_primary, finish_roost_steer_after_rpc,
    peek_roost_burned_primary, retire_burned_primary_supersession, steer_interrupt_queued_input,
};
use super::roost_write::{
    InFlightUploadGuard, PromotedMqIdentity, ROOST_UPLOAD_ACK_TIMEOUT_MS, RoostUploadOutcome,
    RoostUserEntryInput, atomic_write_and_seal_roost_turn, build_lody_message_envelope,
    build_roost_user_entry, clear_roost_unconfirmed_uploads, confirm_room_upload_bounded,
    load_roost_writer_identity, normalize_roost_input_config, persist_roost_control_receipt,
    record_roost_burned_primary, record_roost_unconfirmed_upload, remove_mq_item_doc_cas,
    resolve_promoted_mq_turn_identity, resolve_roost_e2ee_intent, roost_binding_key_b64,
};
use super::turns_helpers::{
    loro_meta_latest_strictly_later, publish_send_meta_cas, should_dispatch_loro_turn,
};
use super::{
    S3_S4_CAS_RETRIES, apply_doc_patch_cas, best_effort_feature_rpc, load_session_meta_fields_cas,
    now_epoch_ms, read_session_doc_root, require_user_id, trimmed_str,
};
use crate::catalog_sync::WorkspaceCatalogCoordinator;
use crate::rooms::{session_doc_id, session_roost_id};
use crate::runtime::LodyClientRuntime;
use crate::session_sync::WorkspaceSessionCoordinator;

#[derive(Debug)]
pub(super) struct SteerDocPreWrite {
    pub doc_val: Value,
    #[cfg(test)]
    pub(super) inserted_history: bool,
    #[cfg(test)]
    pub(super) inserted_steer_link: bool,
    #[cfg(test)]
    pub(super) inserted_receipt: bool,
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

#[allow(clippy::too_many_arguments)]
pub(super) async fn append_steer_turn_doc_cas(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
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
        #[cfg(test)]
        let had_any_receipt = root_val
            .get("humanInputReceipts")
            .and_then(|m| m.get(turn_id))
            .is_some();
        let has_matching_receipt = root_val
            .get("humanInputReceipts")
            .and_then(|m| m.get(turn_id))
            .and_then(|r| r.get("userId"))
            .and_then(Value::as_str)
            .map(str::trim)
            == Some(user_id.trim());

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
        if !has_matching_receipt {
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
                #[cfg(test)]
                inserted_history: false,
                #[cfg(test)]
                inserted_steer_link: false,
                #[cfg(test)]
                inserted_receipt: false,
            });
        }
        if let Some(block_reason) = check_mid_call_local_write_block_reason(runtime, ws).await {
            return Err(PortError::new(PortErrorKind::Forbidden, block_reason));
        }
        if (apply_doc_patch_cas(doc, ops, room_tx_id).await?).is_ok() {
            let (_, fresh) = read_session_doc_root(doc, mode).await?;
            return Ok(SteerDocPreWrite {
                doc_val: fresh,
                #[cfg(test)]
                inserted_history: !has_history,
                #[cfg(test)]
                inserted_steer_link: !has_link,
                #[cfg(test)]
                inserted_receipt: !had_any_receipt,
            });
        }
    }
    Err(PortError::new(
        PortErrorKind::Conflict,
        "steer append conflicted after CAS retries",
    ))
}

enum LoroMoveMqSteerOutcome {
    Committed(Value),
    NotApplied(&'static str),
}

struct LoroSteerCasExpectation<'a> {
    message_id: &'a str,
    base_id: &'a str,
    initial_paused: bool,
    initial_user_id: Option<&'a str>,
    initial_has_derived_from: bool,
    raw_cfg: &'a Value,
    initial_task: &'a str,
    turn_id: &'a str,
    target_id: &'a str,
    user_id: &'a str,
    user_row: &'a Value,
}

fn mq_item_matches_explicit_id(item: &Value, target_id: &str) -> bool {
    let trimmed = target_id.trim();
    !trimmed.is_empty()
        && (mq_item_turn_id(item) == Some(trimmed)
            || item.get("$cid").and_then(Value::as_str).map(str::trim) == Some(trimmed))
}

/// Atomically transfers `mq[message_id]` into `history[turn_id]` (`status: "pending_apply"`),
/// `lodySteerLinks[turn_id]`, and `humanInputReceipts[turn_id]` (clearing `meta.queuePaused`
/// when no paused queue items remain) in ONE CAS patch (`INV-6`, matching Roost Step C and
/// upstream TS `session.ts:4613-4635`).
///
/// Mirrors `steer_interrupt_queued_input`: rejects positional `idx:` fallback and verifies row
/// identity, `paused`, `derivedFrom`, `userId`, `acpSessionConfig`, and `task` inside the CAS
/// loop before mutating `mq` or `history`.
async fn move_mq_item_to_steer_history_doc_cas(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    doc: &DocHandle,
    mode: ReadMode,
    exp: &LoroSteerCasExpectation<'_>,
) -> PortResult<LoroMoveMqSteerOutcome> {
    for _attempt in 0..S3_S4_CAS_RETRIES {
        let (room_tx_id, root_val) = read_session_doc_root(doc, mode).await?;
        let Some(mq) = root_val.get("mq").and_then(Value::as_array) else {
            return Ok(LoroMoveMqSteerOutcome::NotApplied("message_not_queued"));
        };
        let Some((mq_idx, cur_item)) = mq
            .iter()
            .enumerate()
            .find(|(_, item)| mq_item_matches_explicit_id(item, exp.message_id))
        else {
            return Ok(LoroMoveMqSteerOutcome::NotApplied("message_not_queued"));
        };
        if mq_item_turn_id(cur_item) != Some(exp.base_id) {
            return Ok(LoroMoveMqSteerOutcome::NotApplied("steer_unconfirmed"));
        }
        let cur_paused = cur_item.get("paused").and_then(Value::as_bool) == Some(true);
        if cur_paused != exp.initial_paused {
            return Ok(LoroMoveMqSteerOutcome::NotApplied("steer_unconfirmed"));
        }
        let cur_has_derived_from = cur_item.get("derivedFrom").is_some_and(|v| !v.is_null());
        if cur_has_derived_from != exp.initial_has_derived_from {
            return Ok(LoroMoveMqSteerOutcome::NotApplied("steer_unconfirmed"));
        }
        let cur_user_id = trimmed_str(cur_item.get("userId"));
        if cur_user_id.as_deref() != exp.initial_user_id {
            return Ok(LoroMoveMqSteerOutcome::NotApplied("steer_unconfirmed"));
        }
        let cur_cfg = cur_item
            .get("acpSessionConfig")
            .cloned()
            .unwrap_or_else(|| json!({}));
        if &cur_cfg != exp.raw_cfg {
            return Ok(LoroMoveMqSteerOutcome::NotApplied("steer_unconfirmed"));
        }
        let cur_task = cur_item.get("task").and_then(Value::as_str).unwrap_or("");
        if cur_task != exp.initial_task {
            return Ok(LoroMoveMqSteerOutcome::NotApplied("steer_unconfirmed"));
        }
        let duplicate_in_other_mq = mq
            .iter()
            .enumerate()
            .any(|(i, item)| i != mq_idx && mq_item_matches_explicit_id(item, exp.turn_id));
        if duplicate_in_other_mq {
            return Ok(LoroMoveMqSteerOutcome::NotApplied("message_not_queued"));
        }
        let history = root_val
            .get("history")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let has_history = history.iter().any(|e| {
            e.get("role").and_then(Value::as_str) == Some("user")
                && e.get("id").and_then(Value::as_str) == Some(exp.turn_id)
        });
        if has_history && exp.turn_id != exp.message_id {
            return Ok(LoroMoveMqSteerOutcome::NotApplied("message_not_queued"));
        }
        let has_link = root_val
            .get("lodySteerLinks")
            .and_then(|m| m.get(exp.turn_id))
            .is_some();
        let has_matching_receipt = root_val
            .get("humanInputReceipts")
            .and_then(|m| m.get(exp.turn_id))
            .and_then(|r| r.get("userId"))
            .and_then(Value::as_str)
            .map(str::trim)
            == Some(exp.user_id.trim());

        let mut ops = vec![json!({
            "op": "arr_splice",
            "path": ["mq"],
            "at": mq_idx,
            "del": 1,
            "items": [],
        })];
        let remaining_has_paused = mq.iter().enumerate().any(|(i, item)| {
            i != mq_idx && item.get("paused").and_then(Value::as_bool) == Some(true)
        });
        if !remaining_has_paused
            && root_val
                .get("meta")
                .and_then(|m| m.get("queuePaused"))
                .and_then(Value::as_bool)
                == Some(true)
        {
            ops.push(json!({
                "op": "set",
                "path": ["meta", "queuePaused"],
                "value": false,
            }));
        }
        if !has_history {
            if root_val.get("history").and_then(Value::as_array).is_some() {
                ops.push(json!({
                    "op": "arr_splice",
                    "path": ["history"],
                    "at": history.len(),
                    "del": 0,
                    "items": [exp.user_row.clone()],
                }));
            } else {
                ops.push(json!({
                    "op": "set",
                    "path": ["history"],
                    "value": [exp.user_row.clone()],
                }));
            }
        }
        if !has_link {
            push_map_entry_set_op(
                &mut ops,
                &root_val,
                "lodySteerLinks",
                exp.turn_id,
                json!({ "targetId": exp.target_id, "mode": "native" }),
            );
        }
        if !has_matching_receipt {
            push_map_entry_set_op(
                &mut ops,
                &root_val,
                "humanInputReceipts",
                exp.turn_id,
                json!({ "userId": exp.user_id }),
            );
        }
        if let Some(block_reason) = check_mid_call_local_write_block_reason(runtime, ws).await {
            return Err(PortError::new(PortErrorKind::Forbidden, block_reason));
        }
        if (apply_doc_patch_cas(doc, ops, room_tx_id).await?).is_ok() {
            let (_, fresh) = read_session_doc_root(doc, mode).await?;
            return Ok(LoroMoveMqSteerOutcome::Committed(fresh));
        }
    }
    Err(PortError::new(
        PortErrorKind::Conflict,
        "steer mq transfer conflicted after CAS retries",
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

/// Checks whether `target_id` already exists as an authoritative Roost history turn in
/// `{ws}:sh:{sid}` using local caught-up state (`INV-6` symmetry with Loro `history` duplicate
/// checks in `steer.rs` and `roost_steer_write.rs`).
pub(super) async fn check_roost_steer_target_not_in_history(
    runtime: &LodyClientRuntime,
    ns: &Namespace,
    ws: &WorkspaceId,
    sid: &SessionId,
    session_coord: &WorkspaceSessionCoordinator,
    target_id: &str,
) -> PortResult<Option<ControlTurnResult>> {
    let encrypted = matches!(
        runtime.e2ee_engine().workspace_security_mode(ws),
        WorkspaceSecurityMode::Encrypted { .. }
    );
    session_coord.ensure_local_owner_hex().await;
    let local_owner_hex = session_coord.roost_projection_options().local_owner_hex;
    match super::roost_access::find_roost_turn_by_id(
        ns,
        ws,
        sid,
        target_id,
        super::roost_access::RoostReadSync::LocalOnly,
        encrypted,
        local_owner_hex,
    )
    .await
    {
        Ok(Some(_)) => Ok(Some(ControlTurnResult::NotApplied {
            reason: Some("message_not_queued".to_string()),
        })),
        Ok(None) => Ok(None),
        Err(err) => {
            let mapped = super::roost_ops::map_roost_read_error(runtime, ws, err).await;
            if mapped.kind == PortErrorKind::Forbidden {
                let reason =
                    resolve_canonical_forbidden_reason(runtime, ws, &mapped.message, false).await;
                return Ok(Some(ControlTurnResult::NotApplied {
                    reason: Some(reason),
                }));
            }
            Err(mapped)
        }
    }
}

/// Steers the queued input `messageId` into the running turn (`REQ-WRITE-04..07`).
#[allow(clippy::too_many_arguments)]
pub(super) async fn steer_queued_input(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    ns: &Namespace,
    sid: &SessionId,
    doc: &DocHandle,
    root_val: &Value,
    meta_fields: &BTreeMap<String, Value>,
    catalog_coord: &Arc<WorkspaceCatalogCoordinator>,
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
    if parsed.interrupt == Some(true) {
        return Box::pin(steer_interrupt_queued_input(
            runtime,
            ws,
            ns,
            sid,
            doc,
            root_val,
            meta_fields,
            catalog_coord,
            session_coord,
            is_roost,
            parsed,
            active_turn_id,
        ))
        .await;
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
    let Some((item_idx, item)) = mq
        .iter()
        .enumerate()
        .find(|(_, item)| mq_item_matches_explicit_id(item, message_id))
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

    let now_ms = now_epoch_ms(runtime);
    let rpc_input_config = item
        .get("acpSessionConfig")
        .cloned()
        .unwrap_or_else(|| json!({}));
    let fallback_prompt = item.get("task").and_then(Value::as_str).unwrap_or("");

    if is_roost {
        let stable_mq_key = mq_item_turn_id(item).unwrap_or(message_id).to_string();
        let burned_primary =
            peek_roost_burned_primary(runtime, ns, ws, sid, &stable_mq_key).await?;

        let normalized_input_config =
            normalize_roost_input_config(&rpc_input_config, fallback_prompt, meta_fields);
        let identity = resolve_promoted_mq_turn_identity(
            runtime,
            ws,
            root_val,
            item,
            message_id,
            burned_primary.is_some(),
            &rpc_input_config,
            &normalized_input_config,
            now_ms,
        )
        .await?;
        let duplicate_in_other_mq = mq
            .iter()
            .enumerate()
            .any(|(i, row)| i != item_idx && mq_item_matches_explicit_id(row, &identity.turn_id));
        if duplicate_in_other_mq {
            return Ok(not_applied("message_not_queued"));
        }
        if burned_primary.is_none()
            && identity.turn_id != stable_mq_key
            && let Some(early) = check_roost_steer_target_not_in_history(
                runtime,
                ns,
                ws,
                sid,
                session_coord,
                &identity.turn_id,
            )
            .await?
        {
            return Ok(early);
        }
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
        let (writer_seed_b64, owner_hex) = load_roost_writer_identity(runtime).await?;
        let remote_configured = session_coord.is_remote_configured();
        let encrypted = matches!(
            runtime.e2ee_engine().workspace_security_mode(ws),
            WorkspaceSecurityMode::Encrypted { .. }
        );
        let rpc_user_id = if encrypted {
            match require_user_id(runtime, None).await {
                Ok(uid) => uid,
                Err(err) if err.kind == PortErrorKind::Forbidden => {
                    let reason =
                        resolve_canonical_forbidden_reason(runtime, ws, &err.message, false).await;
                    return Ok(not_applied(&reason));
                }
                Err(err) => return Err(err),
            }
        } else {
            identity.user_id.clone()
        };
        let doc_room = RoomKey::doc(session_doc_id(sid));

        // Step A: Persist `:s:<sid>` receipt + steer link and confirm `[doc]` upload BEFORE
        // writing Roost, so workspace-level 403 / offline exits cleanly with 0 Roost writes.
        if let Some(block_reason) = check_mid_call_local_write_block_reason(runtime, ws).await {
            return Ok(not_applied(&block_reason));
        }
        let receipt_doc = match persist_roost_control_receipt(
            runtime,
            ws,
            doc,
            &identity.turn_id,
            &identity.user_id,
            Some(expected_turn_id),
        )
        .await
        {
            Ok(doc) => doc,
            Err(err) if err.kind == PortErrorKind::Forbidden => {
                let reason =
                    resolve_canonical_forbidden_reason(runtime, ws, &err.message, false).await;
                return Ok(not_applied(&reason));
            }
            Err(err) => return Err(err),
        };
        session_coord.set_doc_value_and_flush(sid, receipt_doc);
        let doc_pre_upload = Box::pin(confirm_room_upload_bounded(
            runtime,
            ns,
            ws,
            sid,
            std::slice::from_ref(&doc_room),
            remote_configured,
            ROOST_UPLOAD_ACK_TIMEOUT_MS,
        ))
        .await;
        match doc_pre_upload {
            RoostUploadOutcome::Confirmed => {}
            RoostUploadOutcome::Terminal { reason }
            | RoostUploadOutcome::WriteBlocked { reason, .. } => {
                return Ok(not_applied(&reason));
            }
            RoostUploadOutcome::OfflineOrTimeout { reason } => {
                return Ok(not_applied(
                    reason.as_deref().unwrap_or("roost_upload_unconfirmed"),
                ));
            }
        }

        // Step B: ONLY AFTER Step A `[doc]` upload confirms and custody/stop/role remain
        // writable, write & seal any idempotent `T_sup` retiring a burned primary, then
        // atomically write & seal `T_new`, track `UnconfirmedUpload`, and confirm `[roost]`.
        if let Some(block_reason) = check_mid_call_local_write_block_reason(runtime, ws).await {
            return Ok(not_applied(&block_reason));
        }
        if let Some(ref burned) = burned_primary {
            if let Err(err) =
                retire_burned_primary_supersession(ns, ws, sid, &writer_seed_b64, burned).await
            {
                let reason =
                    super::roost_access::resolve_post_commit_error_reason(runtime, ws, &err).await;
                drop(Box::pin(session_coord.refresh_session(sid, false, true)).await);
                return Ok(not_applied(&reason));
            }
            if let Some(block_reason) = check_mid_call_local_write_block_reason(runtime, ws).await {
                return Ok(not_applied(&block_reason));
            }
        }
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
        let write_res = match atomic_write_and_seal_roost_turn(
            ns,
            ws,
            sid,
            &writer_seed_b64,
            &key_b64,
            &envelope,
        )
        .await
        {
            Ok(res) => res,
            Err(err) => {
                let reason =
                    super::roost_access::resolve_post_commit_error_reason(runtime, ws, &err).await;
                drop(Box::pin(session_coord.refresh_session(sid, false, true)).await);
                return Ok(not_applied(&reason));
            }
        };

        let cloud_synced = remote_configured || runtime.remote_streams_configured();
        let in_flight_guard = cloud_synced.then(|| {
            InFlightUploadGuard::new(session_coord, sid, write_res.turn_id_hex.as_deref())
        });
        if cloud_synced
            && let Err(err) = record_roost_unconfirmed_upload(
                runtime,
                ns,
                ws,
                sid,
                write_res.turn_id_hex.as_deref(),
                "user_turn",
                &identity.turn_id,
                now_ms,
                false,
            )
            .await
        {
            drop(in_flight_guard);
            session_coord.mark_uncertain_input(sid, identity.turn_id.clone());
            session_coord.set_steer_receipt(
                sid,
                identity.turn_id,
                expected_turn_id.to_string(),
                "unknown",
            );
            let reason =
                super::roost_access::resolve_post_commit_error_reason(runtime, ws, &err).await;
            drop(Box::pin(session_coord.refresh_session(sid, false, true)).await);
            return Ok(not_applied(&reason));
        }

        let roost_room = RoomKey::new(RoomKind::RoostStream, session_roost_id(ws, sid));
        let roost_upload = Box::pin(confirm_room_upload_bounded(
            runtime,
            ns,
            ws,
            sid,
            &[roost_room],
            remote_configured,
            ROOST_UPLOAD_ACK_TIMEOUT_MS,
        ))
        .await;
        if let Some(guard) = in_flight_guard {
            guard.finish();
        }

        match roost_upload {
            RoostUploadOutcome::Terminal { reason }
            | RoostUploadOutcome::WriteBlocked { reason, .. } => {
                // Roost-only 403: keep `mq`, set `last_error_403 = true`, and record burned
                // primary keyed by `stable_mq_key` so subsequent save/remove/send/steer retires it.
                if let Err(err) = record_roost_unconfirmed_upload(
                    runtime,
                    ns,
                    ws,
                    sid,
                    write_res.turn_id_hex.as_deref(),
                    "user_turn",
                    &identity.turn_id,
                    now_ms,
                    true,
                )
                .await
                {
                    lody_telemetry::tracing::warn!(
                        session_id = %sid.0,
                        error = %err.message,
                        "record_roost_unconfirmed_upload(403) failed in roost controlTurn steer"
                    );
                }
                if let Err(err) = record_roost_burned_primary(
                    runtime,
                    ns,
                    ws,
                    sid,
                    &stable_mq_key,
                    &write_res,
                    now_ms,
                )
                .await
                {
                    lody_telemetry::tracing::warn!(
                        session_id = %sid.0,
                        error = %err.message,
                        "record_roost_burned_primary failed in roost controlTurn steer"
                    );
                }
                drop(Box::pin(session_coord.refresh_session(sid, false, true)).await);
                return Ok(not_applied(&reason));
            }
            RoostUploadOutcome::OfflineOrTimeout { reason } => {
                // Already durably staged in local outbox: mark uncertain + `"unknown"` receipt,
                // and skip local SQLite `mq`/burn mutations if custody/stop/role blocked writes
                // mid-call; otherwise CAS-remove `mq` by original `message_id` and clear any
                // retired burn entry.
                session_coord.mark_uncertain_input(sid, identity.turn_id.clone());
                session_coord.set_steer_receipt(
                    sid,
                    identity.turn_id,
                    expected_turn_id.to_string(),
                    "unknown",
                );
                if let Some(block_reason) =
                    check_mid_call_local_write_block_reason(runtime, ws).await
                {
                    drop(Box::pin(session_coord.refresh_session(sid, false, true)).await);
                    return Ok(not_applied(&block_reason));
                }
                match remove_mq_item_doc_cas(
                    runtime,
                    ws,
                    doc,
                    ReadMode::LocalOnly,
                    message_id,
                    false,
                )
                .await
                {
                    Ok(post_mq_doc) => {
                        if burned_primary.is_some()
                            && let Err(err) =
                                clear_roost_burned_primary(runtime, ns, ws, sid, &stable_mq_key)
                                    .await
                        {
                            let fail_reason =
                                super::roost_access::resolve_post_commit_error_reason(
                                    runtime, ws, &err,
                                )
                                .await;
                            session_coord.set_doc_value_and_flush(sid, post_mq_doc);
                            drop(Box::pin(session_coord.refresh_session(sid, false, true)).await);
                            return Ok(not_applied(&fail_reason));
                        }
                        session_coord.set_doc_value_and_flush(sid, post_mq_doc);
                    }
                    Err(err) if err.kind == PortErrorKind::Forbidden => {
                        let reason =
                            resolve_canonical_forbidden_reason(runtime, ws, &err.message, false)
                                .await;
                        drop(Box::pin(session_coord.refresh_session(sid, false, true)).await);
                        return Ok(not_applied(&reason));
                    }
                    Err(err) => {
                        lody_telemetry::tracing::debug!(
                            session_id = %sid.0,
                            error = %err.message,
                            "mq item cleanup after offline/timeout steer skipped"
                        );
                    }
                }
                drop(Box::pin(session_coord.refresh_session(sid, false, true)).await);
                return Ok(not_applied(
                    reason.as_deref().unwrap_or("roost_upload_unconfirmed"),
                ));
            }
            RoostUploadOutcome::Confirmed => {
                if cloud_synced
                    && let Err(err) =
                        clear_roost_unconfirmed_uploads(runtime, ns, ws, sid, session_coord).await
                {
                    session_coord.mark_uncertain_input(sid, identity.turn_id.clone());
                    session_coord.set_steer_receipt(
                        sid,
                        identity.turn_id,
                        expected_turn_id.to_string(),
                        "unknown",
                    );
                    let fail_reason =
                        super::roost_access::resolve_post_commit_error_reason(runtime, ws, &err)
                            .await;
                    drop(Box::pin(session_coord.refresh_session(sid, false, true)).await);
                    return Ok(not_applied(&fail_reason));
                }
            }
        }

        // Step C: Transfer ownership BEFORE `session/steer` RPC by CAS-removing `mq` (by original
        // `message_id`), clearing any retired burn entry, and confirming `[doc]` upload.
        if let Some(block_reason) = check_mid_call_local_write_block_reason(runtime, ws).await {
            session_coord.mark_uncertain_input(sid, identity.turn_id.clone());
            session_coord.set_steer_receipt(
                sid,
                identity.turn_id,
                expected_turn_id.to_string(),
                "unknown",
            );
            drop(Box::pin(session_coord.refresh_session(sid, false, true)).await);
            return Ok(not_applied(&block_reason));
        }
        let post_mq_doc =
            match remove_mq_item_doc_cas(runtime, ws, doc, ReadMode::LocalOnly, message_id, false)
                .await
            {
                Ok(doc_val) => doc_val,
                Err(err) => {
                    session_coord.mark_uncertain_input(sid, identity.turn_id.clone());
                    session_coord.set_steer_receipt(
                        sid,
                        identity.turn_id,
                        expected_turn_id.to_string(),
                        "unknown",
                    );
                    drop(Box::pin(session_coord.refresh_session(sid, false, true)).await);
                    let fail_reason = if err.kind == PortErrorKind::Forbidden {
                        resolve_canonical_forbidden_reason(runtime, ws, &err.message, false).await
                    } else {
                        "steer_outcome_unknown".to_string()
                    };
                    return Ok(not_applied(&fail_reason));
                }
            };
        if burned_primary.is_some()
            && let Err(err) = clear_roost_burned_primary(runtime, ns, ws, sid, &stable_mq_key).await
        {
            session_coord.set_doc_value_and_flush(sid, post_mq_doc);
            session_coord.mark_uncertain_input(sid, identity.turn_id.clone());
            session_coord.set_steer_receipt(
                sid,
                identity.turn_id,
                expected_turn_id.to_string(),
                "unknown",
            );
            let fail_reason =
                super::roost_access::resolve_post_commit_error_reason(runtime, ws, &err).await;
            drop(Box::pin(session_coord.refresh_session(sid, false, true)).await);
            return Ok(not_applied(&fail_reason));
        }
        session_coord.set_doc_value_and_flush(sid, post_mq_doc);
        let doc_remove_upload = Box::pin(confirm_room_upload_bounded(
            runtime,
            ns,
            ws,
            sid,
            &[doc_room],
            remote_configured,
            ROOST_UPLOAD_ACK_TIMEOUT_MS,
        ))
        .await;
        match doc_remove_upload {
            RoostUploadOutcome::Confirmed => {}
            RoostUploadOutcome::Terminal { reason }
            | RoostUploadOutcome::WriteBlocked { reason, .. } => {
                session_coord.mark_uncertain_input(sid, identity.turn_id.clone());
                session_coord.set_steer_receipt(
                    sid,
                    identity.turn_id,
                    expected_turn_id.to_string(),
                    "unknown",
                );
                drop(Box::pin(session_coord.refresh_session(sid, false, true)).await);
                return Ok(not_applied(&reason));
            }
            RoostUploadOutcome::OfflineOrTimeout { reason } => {
                session_coord.mark_uncertain_input(sid, identity.turn_id.clone());
                session_coord.set_steer_receipt(
                    sid,
                    identity.turn_id,
                    expected_turn_id.to_string(),
                    "unknown",
                );
                drop(Box::pin(session_coord.refresh_session(sid, false, true)).await);
                return Ok(not_applied(
                    reason.as_deref().unwrap_or("roost_upload_unconfirmed"),
                ));
            }
        }

        // Step D: Mark `"confirming"`, send `session/steer` (strictly NO `e2eeIntent`), and
        // reuse the shared `REQ-WRITE-03` 4-branch / 5-sub-branch state machine.
        session_coord.set_steer_receipt(
            sid,
            identity.turn_id.clone(),
            expected_turn_id.to_string(),
            "confirming",
        );
        session_coord.mark_uncertain_input(sid, identity.turn_id.clone());
        let rpc_res = best_effort_feature_rpc(
            runtime,
            ws,
            &machine_id,
            "session/steer",
            json!({
                "sessionId": sid.0,
                "expectedTurnId": expected_turn_id,
                "userTurnId": identity.turn_id,
                "userId": rpc_user_id,
                "timestamp": identity.timestamp,
                "inputConfig": normalized_input_config,
            }),
        )
        .await;

        let finish_ctx = RoostSteerFinishContext {
            runtime,
            ws,
            ns,
            sid,
            catalog_coord,
            session_coord,
            writer_seed_b64: &writer_seed_b64,
            owner_hex: &owner_hex,
            target_machine_id: &machine_id,
            target_assistant_id: expected_turn_id,
            turn_id: &identity.turn_id,
            primary_turn_id: write_res.turn_id_hex.as_deref(),
            user_id: &identity.user_id,
            iso: &identity.timestamp,
            now_ms,
            normalized_input_config: &normalized_input_config,
            remote_configured,
            encrypted,
            track_primary_unconfirmed: false,
            doc: None,
            require_target_inactive: false,
            ensure_control_receipt_before_promote: false,
        };
        let finish = Box::pin(finish_roost_steer_after_rpc(
            &finish_ctx,
            rpc_res,
            RoostUploadOutcome::Confirmed,
        ))
        .await?;
        return Ok(match finish {
            RoostSteerFinish::Applied => ControlTurnResult::Applied,
            RoostSteerFinish::DaemonRecoveryOwned { reason }
            | RoostSteerFinish::PromotedToPending { reason, .. } => ControlTurnResult::NotApplied {
                reason: reason.or_else(|| Some("not_applied".to_string())),
            },
            RoostSteerFinish::Unknown { reason } => ControlTurnResult::NotApplied {
                reason: reason.or_else(|| Some("steer_outcome_unknown".to_string())),
            },
        });
    }

    // Loro `controlTurn(action=steer)` (`REQ-WRITE-06`):
    // supports `paused -> queue-resend:{base_id}` + re-sign, `"confirming"` receipt, separated
    // `mq_item_id` vs `steer_turn_id`, and `recoveryOwned == true` keeping `:s:<sid>` history.
    let Some(base_id) = mq_item_turn_id(item) else {
        return Ok(not_applied("message_not_queued"));
    };
    let initial_paused = item.get("paused").and_then(Value::as_bool) == Some(true);
    let initial_user_id = trimmed_str(item.get("userId"));
    let initial_has_derived_from = item.get("derivedFrom").is_some_and(|v| !v.is_null());
    let normalized_input_config =
        normalize_roost_input_config(&rpc_input_config, fallback_prompt, meta_fields);
    let mut identity = resolve_promoted_mq_turn_identity(
        runtime,
        ws,
        root_val,
        item,
        message_id,
        false,
        &rpc_input_config,
        &normalized_input_config,
        now_ms,
    )
    .await?;
    let e2ee_intent = resolve_roost_e2ee_intent(
        runtime,
        ws,
        &machine_id,
        sid,
        &identity.turn_id,
        &rpc_input_config,
        &normalized_input_config,
        identity.existing_intent.take(),
    )
    .await?;
    let user_row = build_steer_user_row(SteerUserRowInput {
        turn_id: &identity.turn_id,
        user_id: &identity.user_id,
        timestamp: &identity.timestamp,
        input_config: &normalized_input_config,
        fallback_prompt,
        author: identity.author.as_ref(),
        user_name: identity.user_name.as_deref(),
        e2ee_intent: e2ee_intent.as_deref(),
        derived_from: None,
        meta_fields,
    });

    let encrypted = matches!(
        runtime.e2ee_engine().workspace_security_mode(ws),
        WorkspaceSecurityMode::Encrypted { .. }
    );
    let rpc_user_id = if encrypted {
        match require_user_id(runtime, None).await {
            Ok(uid) => uid,
            Err(err) if err.kind == PortErrorKind::Forbidden => {
                let reason =
                    resolve_canonical_forbidden_reason(runtime, ws, &err.message, false).await;
                return Ok(not_applied(&reason));
            }
            Err(err) => return Err(err),
        }
    } else {
        identity.user_id.clone()
    };

    if let Some(block_reason) = check_mid_call_local_write_block_reason(runtime, ws).await {
        return Ok(not_applied(&block_reason));
    }

    // Atomically transfer ownership BEFORE `session/steer` RPC (`INV-6`): remove `mq[message_id]`
    // and insert `history[identity.turn_id]` (`pending_apply`) + `lodySteerLinks` +
    // `humanInputReceipts` in ONE CAS patch, then confirm `[doc]` upload before sending RPC.
    let cas_expectation = LoroSteerCasExpectation {
        message_id,
        base_id,
        initial_paused,
        initial_user_id: initial_user_id.as_deref(),
        initial_has_derived_from,
        raw_cfg: &rpc_input_config,
        initial_task: fallback_prompt,
        turn_id: &identity.turn_id,
        target_id: expected_turn_id,
        user_id: &identity.user_id,
        user_row: &user_row,
    };
    let committed_doc = match move_mq_item_to_steer_history_doc_cas(
        runtime,
        ws,
        doc,
        ReadMode::LocalOnly,
        &cas_expectation,
    )
    .await
    {
        Ok(LoroMoveMqSteerOutcome::Committed(doc_val)) => doc_val,
        Ok(LoroMoveMqSteerOutcome::NotApplied(reason)) => return Ok(not_applied(reason)),
        Err(err) if err.kind == PortErrorKind::Forbidden => {
            let reason = resolve_canonical_forbidden_reason(runtime, ws, &err.message, false).await;
            return Ok(not_applied(&reason));
        }
        Err(err) => return Err(err),
    };
    session_coord.set_steer_receipt(
        sid,
        identity.turn_id.clone(),
        expected_turn_id.to_string(),
        "confirming",
    );
    session_coord.mark_uncertain_input(sid, identity.turn_id.clone());
    session_coord.set_doc_value_and_flush(sid, committed_doc);

    let remote_configured = session_coord.is_remote_configured();
    let doc_room = RoomKey::doc(session_doc_id(sid));
    let doc_pre_upload = Box::pin(confirm_room_upload_bounded(
        runtime,
        ns,
        ws,
        sid,
        std::slice::from_ref(&doc_room),
        remote_configured,
        ROOST_UPLOAD_ACK_TIMEOUT_MS,
    ))
    .await;
    match doc_pre_upload {
        RoostUploadOutcome::Confirmed => {}
        RoostUploadOutcome::WriteBlocked { reason, .. }
        | RoostUploadOutcome::Terminal { reason } => {
            // `mq` is already atomically removed and `history(pending_apply)` is locally committed
            // in SQLite outbox: NEVER delete `history` (would lose the prompt!). Preserve
            // `uncertain_input` + `"unknown"` receipt and return canonical `NotApplied`.
            session_coord.set_steer_receipt(
                sid,
                identity.turn_id,
                expected_turn_id.to_string(),
                "unknown",
            );
            drop(Box::pin(session_coord.refresh_session(sid, false, true)).await);
            return Ok(not_applied(&reason));
        }
        RoostUploadOutcome::OfflineOrTimeout { reason } => {
            session_coord.set_steer_receipt(
                sid,
                identity.turn_id,
                expected_turn_id.to_string(),
                "unknown",
            );
            drop(Box::pin(session_coord.refresh_session(sid, false, true)).await);
            return Ok(not_applied(
                reason.as_deref().unwrap_or("upload_unconfirmed"),
            ));
        }
    }

    let rpc_res = best_effort_feature_rpc(
        runtime,
        ws,
        &machine_id,
        "session/steer",
        json!({
            "sessionId": sid.0,
            "expectedTurnId": expected_turn_id,
            "userTurnId": identity.turn_id,
            "userId": rpc_user_id,
            "timestamp": identity.timestamp,
            "inputConfig": normalized_input_config,
        }),
    )
    .await;

    match classify_steer_rpc_outcome(rpc_res) {
        ClassifiedSteerRpc::Applied => {
            let commit_upload_confirmed = if check_mid_call_local_write_block_reason(runtime, ws)
                .await
                .is_none()
            {
                match commit_applied_steer_doc_cas(
                    runtime,
                    ws,
                    doc,
                    ReadMode::LocalOnly,
                    message_id,
                    &identity.turn_id,
                    expected_turn_id,
                    &identity.user_id,
                    &user_row,
                    true,
                )
                .await
                {
                    Ok(committed_doc) => {
                        session_coord.set_doc_value_and_flush(sid, committed_doc);
                        Box::pin(confirm_room_upload_bounded(
                            runtime,
                            ns,
                            ws,
                            sid,
                            std::slice::from_ref(&doc_room),
                            remote_configured,
                            ROOST_UPLOAD_ACK_TIMEOUT_MS,
                        ))
                        .await
                            == RoostUploadOutcome::Confirmed
                    }
                    Err(_) => false,
                }
            } else {
                false
            };
            session_coord.set_steer_receipt(
                sid,
                identity.turn_id.clone(),
                expected_turn_id.to_string(),
                "accepted",
            );
            session_coord.mark_rpc_delivered(sid, identity.turn_id.clone());
            if !commit_upload_confirmed {
                session_coord.mark_uncertain_input(sid, identity.turn_id);
            }
            drop(Box::pin(session_coord.refresh_session(sid, false, true)).await);
            Ok(ControlTurnResult::Applied)
        }
        ClassifiedSteerRpc::RecoveryOwned { disposition } => {
            // `mq` was already atomically removed and `[doc]` confirmed pre-RPC.
            session_coord.clear_uncertain_input(sid, &identity.turn_id);
            apply_daemon_recovery_receipt(
                session_coord,
                sid,
                &identity.turn_id,
                expected_turn_id,
                disposition.as_deref(),
            );
            drop(Box::pin(session_coord.refresh_session(sid, false, true)).await);
            Ok(not_applied(disposition.as_deref().unwrap_or("not_applied")))
        }
        ClassifiedSteerRpc::EligibleForPromotion { reason } => {
            Box::pin(finish_loro_control_steer_eligible_for_promotion(
                runtime,
                ws,
                ns,
                sid,
                doc,
                catalog_coord,
                session_coord,
                &doc_room,
                remote_configured,
                &identity,
                expected_turn_id,
                &machine_id,
                &normalized_input_config,
                now_ms,
                reason,
            ))
            .await
        }
        ClassifiedSteerRpc::TerminalRefusal {
            reason,
            is_forbidden_err,
        } => {
            let resolved_reason = if is_forbidden_err {
                let raw_reason = reason.as_deref().unwrap_or("");
                resolve_canonical_forbidden_reason(
                    runtime,
                    ws,
                    raw_reason,
                    raw_reason == "rpc_stream_http_403",
                )
                .await
            } else {
                reason.unwrap_or_else(|| "not_applied".to_string())
            };
            let is_canceled_or_archived = matches!(
                resolved_reason.as_str(),
                "canceled" | "cancelled" | "archived" | "session_archived"
            );
            if is_canceled_or_archived {
                session_coord.clear_steer_receipt(sid, &identity.turn_id);
                session_coord.clear_uncertain_input(sid, &identity.turn_id);
            } else {
                session_coord.mark_uncertain_input(sid, identity.turn_id.clone());
                session_coord.set_steer_receipt(
                    sid,
                    identity.turn_id,
                    expected_turn_id.to_string(),
                    "unknown",
                );
            }
            drop(Box::pin(session_coord.refresh_session(sid, false, true)).await);
            Ok(not_applied(&resolved_reason))
        }
        ClassifiedSteerRpc::Ambiguous => {
            session_coord.mark_uncertain_input(sid, identity.turn_id.clone());
            session_coord.set_steer_receipt(
                sid,
                identity.turn_id,
                expected_turn_id.to_string(),
                "unknown",
            );
            drop(Box::pin(session_coord.refresh_session(sid, false, true)).await);
            Ok(not_applied("steer_outcome_unknown"))
        }
    }
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn commit_applied_steer_doc_cas(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    doc: &DocHandle,
    mode: ReadMode,
    mq_item_id: &str,
    steer_turn_id: &str,
    target_id: &str,
    user_id: &str,
    user_row: &Value,
    write_history: bool,
) -> PortResult<Value> {
    for _attempt in 0..S3_S4_CAS_RETRIES {
        let (room_tx_id, fresh) = read_session_doc_root(doc, mode).await?;
        let ops = plan_commit_applied_steer_ops(
            &fresh,
            mq_item_id,
            steer_turn_id,
            target_id,
            user_id,
            user_row,
            write_history,
        );
        if ops.is_empty() {
            return Ok(fresh);
        }
        if let Some(block_reason) = check_mid_call_local_write_block_reason(runtime, ws).await {
            return Err(PortError::new(PortErrorKind::Forbidden, block_reason));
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
    mq_item_id: &str,
    steer_turn_id: &str,
    target_id: &str,
    user_id: &str,
    user_row: &Value,
    write_history: bool,
) -> Vec<Value> {
    let mut ops = Vec::new();
    if let Some(mq) = root_val.get("mq").and_then(Value::as_array)
        && let Some(idx) = mq.iter().enumerate().find_map(|(i, item)| {
            (mq_item_matches_id(item, i, mq_item_id) || mq_item_matches_id(item, i, steer_turn_id))
                .then_some(i)
        })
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
                && e.get("id").and_then(Value::as_str) == Some(steer_turn_id)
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
        .and_then(|m| m.get(steer_turn_id))
        .is_none()
    {
        push_map_entry_set_op(
            &mut ops,
            root_val,
            "lodySteerLinks",
            steer_turn_id,
            json!({ "targetId": target_id, "mode": "native" }),
        );
    }
    if root_val
        .get("humanInputReceipts")
        .and_then(|m| m.get(steer_turn_id))
        .and_then(|r| r.get("userId"))
        .and_then(Value::as_str)
        .map(str::trim)
        != Some(user_id.trim())
    {
        push_map_entry_set_op(
            &mut ops,
            root_val,
            "humanInputReceipts",
            steer_turn_id,
            json!({ "userId": user_id }),
        );
    }
    ops
}

fn upload_outcome_err(outcome: RoostUploadOutcome, fallback: &str) -> Result<(), String> {
    match outcome {
        RoostUploadOutcome::Confirmed => Ok(()),
        RoostUploadOutcome::Terminal { reason }
        | RoostUploadOutcome::WriteBlocked { reason, .. } => Err(reason),
        RoostUploadOutcome::OfflineOrTimeout { reason } => {
            Err(reason.unwrap_or_else(|| fallback.to_string()))
        }
    }
}

/// Handles `ClassifiedSteerRpc::EligibleForPromotion` (`no-active-turn`, `stale-turn`,
/// `unsupported`, `promotion-failed`, and pre-send RPC errors) on Loro `controlTurn(action=steer)`.
///
/// Mirrors Roost Branch (c2) (`INV-6`): because `mq` was already atomically removed pre-RPC,
/// NEVER roll back/delete `history`! Strictly pull `[:meta, doc]`, obey any remote `:meta`
/// verdict, and if untouched `pending_apply`, promote `pending_apply -> pending` via
/// `promote_loro_steer_to_pending_doc_cas`, confirm `[doc]`, publish `:meta.latestUserMsgId`,
/// confirm `[:meta]`, clear `uncertain_input`, and fire best-effort `session/dispatch-turn`.
#[allow(clippy::too_many_arguments)]
async fn finish_loro_control_steer_eligible_for_promotion(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    ns: &Namespace,
    sid: &SessionId,
    doc: &DocHandle,
    catalog_coord: &Arc<WorkspaceCatalogCoordinator>,
    session_coord: &Arc<WorkspaceSessionCoordinator>,
    doc_room: &RoomKey,
    remote_configured: bool,
    identity: &PromotedMqIdentity,
    expected_turn_id: &str,
    machine_id: &str,
    normalized_input_config: &Value,
    now_ms: u64,
    reason: Option<String>,
) -> PortResult<ControlTurnResult> {
    let not_applied = |r: &str| ControlTurnResult::NotApplied {
        reason: Some(r.to_string()),
    };
    let mark_unknown = |coord: &WorkspaceSessionCoordinator| {
        coord.mark_uncertain_input(sid, identity.turn_id.clone());
        coord.set_steer_receipt(
            sid,
            identity.turn_id.clone(),
            expected_turn_id.to_string(),
            "unknown",
        );
    };
    if let Some(block_reason) = check_mid_call_local_write_block_reason(runtime, ws).await {
        mark_unknown(session_coord);
        drop(Box::pin(session_coord.refresh_session(sid, false, true)).await);
        return Ok(not_applied(&block_reason));
    }
    let encrypted = matches!(
        runtime.e2ee_engine().workspace_security_mode(ws),
        WorkspaceSecurityMode::Encrypted { .. }
    );
    let pull_gate = if remote_configured {
        Ok(true)
    } else {
        super::roost_access::require_attached_remote_if_cloud_online(runtime, ws)
    };
    match pull_gate {
        Ok(true) => {
            for (room, timeout_code) in [
                (RoomKey::meta(), "meta_sync_timeout"),
                (doc_room.clone(), "session_doc_sync_timeout"),
            ] {
                if let Err(err) = Box::pin(pull_room_strict_bounded(
                    runtime,
                    ns,
                    ws,
                    sid,
                    room,
                    encrypted,
                    ROOST_RECOVERY_PULL_TIMEOUT_MS,
                    timeout_code,
                ))
                .await
                {
                    let fail_reason = if err.kind == PortErrorKind::Forbidden {
                        resolve_canonical_forbidden_reason(runtime, ws, &err.message, false).await
                    } else {
                        "steer_outcome_unknown".to_string()
                    };
                    mark_unknown(session_coord);
                    drop(Box::pin(session_coord.refresh_session(sid, false, true)).await);
                    return Ok(not_applied(&fail_reason));
                }
            }
        }
        Ok(false) => {}
        Err(err) => {
            mark_unknown(session_coord);
            drop(Box::pin(session_coord.refresh_session(sid, false, true)).await);
            return Ok(not_applied(&err.message));
        }
    }

    let (_, fresh_meta) = load_session_meta_fields_cas(runtime, ws, sid).await?;
    if let Some(decision) = classify_meta_before_branch_c2_promotion(
        &fresh_meta,
        machine_id,
        &identity.turn_id,
        reason.clone(),
    ) {
        apply_branch_c2_receipt_action(
            session_coord,
            sid,
            &identity.turn_id,
            expected_turn_id,
            decision.receipt,
        );
        let result = match decision.finish {
            RoostSteerFinish::Applied => ControlTurnResult::Applied,
            RoostSteerFinish::DaemonRecoveryOwned { reason: dec_reason }
            | RoostSteerFinish::PromotedToPending {
                reason: dec_reason, ..
            } => not_applied(dec_reason.as_deref().unwrap_or("not_applied")),
            RoostSteerFinish::Unknown { reason: dec_reason } => {
                not_applied(dec_reason.as_deref().unwrap_or("steer_outcome_unknown"))
            }
        };
        drop(Box::pin(session_coord.refresh_session(sid, false, true)).await);
        return Ok(result);
    }

    if let Some(block_reason) = check_mid_call_local_write_block_reason(runtime, ws).await {
        mark_unknown(session_coord);
        drop(Box::pin(session_coord.refresh_session(sid, false, true)).await);
        return Ok(not_applied(&block_reason));
    }

    let promote_outcome = match promote_loro_steer_to_pending_doc_cas(
        runtime,
        ws,
        doc,
        ReadMode::LocalOnly,
        &identity.turn_id,
    )
    .await
    {
        Ok(outcome) => outcome,
        Err(err) => {
            mark_unknown(session_coord);
            drop(Box::pin(session_coord.refresh_session(sid, false, true)).await);
            let fail_reason = if err.kind == PortErrorKind::Forbidden {
                resolve_canonical_forbidden_reason(runtime, ws, &err.message, false).await
            } else {
                "steer_outcome_unknown".to_string()
            };
            return Ok(not_applied(&fail_reason));
        }
    };

    let needs_meta_repair = match promote_outcome {
        LoroSteerPromoteOutcome::Missing => {
            session_coord.clear_steer_receipt(sid, &identity.turn_id);
            session_coord.clear_uncertain_input(sid, &identity.turn_id);
            drop(Box::pin(session_coord.refresh_session(sid, false, true)).await);
            return Ok(not_applied("canceled"));
        }
        LoroSteerPromoteOutcome::AlreadyProgressed { status, has_reply } => {
            if has_reply || matches!(status.as_deref(), Some("processing" | "handled")) {
                session_coord.set_steer_receipt(
                    sid,
                    identity.turn_id.clone(),
                    expected_turn_id.to_string(),
                    "accepted",
                );
                session_coord.mark_rpc_delivered(sid, identity.turn_id.clone());
                drop(Box::pin(session_coord.refresh_session(sid, false, true)).await);
                return Ok(ControlTurnResult::Applied);
            }
            if status.as_deref() == Some("seen") {
                session_coord.clear_uncertain_input(sid, &identity.turn_id);
                drop(Box::pin(session_coord.refresh_session(sid, false, true)).await);
                return Ok(not_applied(reason.as_deref().unwrap_or("not_applied")));
            }
            if status.as_deref() == Some("pending") {
                let latest_strictly_later = read_session_doc_root(doc, ReadMode::LocalOnly)
                    .await
                    .is_ok_and(|(_, root)| {
                        loro_meta_latest_strictly_later(&root, &fresh_meta, &identity.turn_id)
                    });
                !latest_strictly_later
                    && trimmed_str(fresh_meta.get("latestUserMsgId")).as_deref()
                        != Some(identity.turn_id.as_str())
            } else if status.as_deref() == Some("delivery_unknown") {
                mark_unknown(session_coord);
                drop(Box::pin(session_coord.refresh_session(sid, false, true)).await);
                return Ok(not_applied("steer_outcome_unknown"));
            } else {
                session_coord.clear_steer_receipt(sid, &identity.turn_id);
                session_coord.clear_uncertain_input(sid, &identity.turn_id);
                drop(Box::pin(session_coord.refresh_session(sid, false, true)).await);
                return Ok(not_applied(status.as_deref().unwrap_or("not_applied")));
            }
        }
        LoroSteerPromoteOutcome::Promoted(promoted_doc) => {
            session_coord.set_doc_value_and_flush(sid, promoted_doc);
            let doc_upload = Box::pin(confirm_room_upload_bounded(
                runtime,
                ns,
                ws,
                sid,
                std::slice::from_ref(doc_room),
                remote_configured,
                ROOST_UPLOAD_ACK_TIMEOUT_MS,
            ))
            .await;
            if let Err(up_reason) = upload_outcome_err(doc_upload, "upload_unconfirmed") {
                mark_unknown(session_coord);
                drop(Box::pin(session_coord.refresh_session(sid, false, true)).await);
                return Ok(not_applied(&up_reason));
            }
            true
        }
    };

    if !needs_meta_repair {
        session_coord.set_steer_receipt(
            sid,
            identity.turn_id.clone(),
            expected_turn_id.to_string(),
            "waiting",
        );
        session_coord.clear_uncertain_input(sid, &identity.turn_id);
        drop(Box::pin(session_coord.refresh_session(sid, false, true)).await);
        return Ok(not_applied(reason.as_deref().unwrap_or("not_applied")));
    }

    if let Some(block_reason) = check_mid_call_local_write_block_reason(runtime, ws).await {
        mark_unknown(session_coord);
        drop(Box::pin(session_coord.refresh_session(sid, false, true)).await);
        return Ok(not_applied(&block_reason));
    }

    let published_latest =
        match publish_send_meta_cas(runtime, ws, ns, sid, &identity.turn_id, now_ms, true).await {
            Ok(published) => published,
            Err(err) => {
                let fail_reason = if err.kind == PortErrorKind::Forbidden {
                    resolve_canonical_forbidden_reason(runtime, ws, &err.message, false).await
                } else {
                    err.message
                };
                mark_unknown(session_coord);
                drop(catalog_coord.flush_after_mutation().await);
                drop(Box::pin(session_coord.refresh_session(sid, false, true)).await);
                return Ok(not_applied(&fail_reason));
            }
        };
    let meta_upload = Box::pin(confirm_room_upload_bounded(
        runtime,
        ns,
        ws,
        sid,
        &[RoomKey::meta()],
        remote_configured,
        ROOST_UPLOAD_ACK_TIMEOUT_MS,
    ))
    .await;
    if let Err(up_reason) = upload_outcome_err(meta_upload, "upload_unconfirmed") {
        mark_unknown(session_coord);
        drop(catalog_coord.flush_after_mutation().await);
        drop(Box::pin(session_coord.refresh_session(sid, false, true)).await);
        return Ok(not_applied(&up_reason));
    }

    session_coord.set_steer_receipt(
        sid,
        identity.turn_id.clone(),
        expected_turn_id.to_string(),
        "waiting",
    );
    session_coord.clear_uncertain_input(sid, &identity.turn_id);
    let should_dispatch =
        should_dispatch_loro_turn(runtime, ws, sid, &identity.turn_id, published_latest).await;
    if should_dispatch
        && !machine_id.is_empty()
        && let Ok(reply) = best_effort_feature_rpc(
            runtime,
            ws,
            machine_id,
            "session/dispatch-turn",
            json!({
                "sessionId": sid.0,
                "userTurnId": identity.turn_id,
                "userId": identity.user_id,
                "timestamp": identity.timestamp,
                "inputConfig": normalized_input_config,
            }),
        )
        .await
        && reply.get("accepted").and_then(Value::as_bool) == Some(true)
    {
        session_coord.mark_rpc_delivered(sid, identity.turn_id.clone());
    }
    super::flush_catalog_after_mutation_best_effort(catalog_coord, "loro_steer.control_promote")
        .await;
    drop(Box::pin(session_coord.refresh_session(sid, false, true)).await);
    Ok(not_applied(reason.as_deref().unwrap_or("not_applied")))
}

#[cfg(test)]
fn history_contains_user_turn(root_val: &Value, turn_id: &str) -> bool {
    root_val
        .get("history")
        .and_then(Value::as_array)
        .is_some_and(|history| {
            history.iter().any(|e| {
                e.get("role").and_then(Value::as_str) == Some("user")
                    && e.get("id").and_then(Value::as_str) == Some(turn_id)
            })
        })
}

#[cfg(test)]
#[allow(clippy::too_many_arguments)]
pub(super) async fn rollback_steer_turn_doc_cas(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    doc: &DocHandle,
    mode: ReadMode,
    sid: &SessionId,
    turn_id: &str,
    pre_write: &SteerDocPreWrite,
    session_coord: &Arc<WorkspaceSessionCoordinator>,
) -> PortResult<bool> {
    if !pre_write.inserted_history && !pre_write.inserted_steer_link && !pre_write.inserted_receipt
    {
        let (_, fresh) = read_session_doc_root(doc, mode).await?;
        if history_contains_user_turn(&fresh, turn_id) {
            session_coord.set_doc_value_and_flush(sid, fresh);
            return Ok(false);
        }
        session_coord.clear_steer_receipt(sid, turn_id);
        return Ok(true);
    }
    for _attempt in 0..S3_S4_CAS_RETRIES {
        let (room_tx_id, fresh) = read_session_doc_root(doc, mode).await?;
        let ops = plan_rollback_steer_ops(&fresh, turn_id, pre_write);
        if ops.is_empty() {
            let history_present = history_contains_user_turn(&fresh, turn_id);
            session_coord.set_doc_value_and_flush(sid, fresh);
            if history_present {
                return Ok(false);
            }
            session_coord.clear_steer_receipt(sid, turn_id);
            return Ok(true);
        }
        if let Some(block_reason) = check_mid_call_local_write_block_reason(runtime, ws).await {
            return Err(PortError::new(PortErrorKind::Forbidden, block_reason));
        }
        if (apply_doc_patch_cas(doc, ops, room_tx_id).await?).is_ok() {
            let history_present = match read_session_doc_root(doc, mode).await {
                Ok((_, after)) => {
                    let present = history_contains_user_turn(&after, turn_id);
                    session_coord.set_doc_value_and_flush(sid, after);
                    present
                }
                Err(_) => !pre_write.inserted_history,
            };
            if history_present {
                return Ok(false);
            }
            session_coord.clear_steer_receipt(sid, turn_id);
            return Ok(true);
        }
    }
    Err(PortError::new(
        PortErrorKind::Conflict,
        "steer rollback conflicted after CAS retries",
    ))
}

#[cfg(test)]
fn plan_rollback_steer_ops(
    root_val: &Value,
    turn_id: &str,
    pre_write: &SteerDocPreWrite,
) -> Vec<Value> {
    let mut ops = Vec::new();
    let mut removed_history = false;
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
            removed_history = true;
        }
    }
    // Never strip `lodySteerLinks` / `humanInputReceipts` when this attempt inserted the
    // `history` row and that row was preserved (already executing or replied).
    let allow_unset_metadata = !pre_write.inserted_history || removed_history;
    if allow_unset_metadata
        && pre_write.inserted_steer_link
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
    if allow_unset_metadata
        && pre_write.inserted_receipt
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
#[path = "steer_tests.rs"]
mod tests;
