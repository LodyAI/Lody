//! Helper functions extracted from `rpc/turns.rs` to keep both files well under the
//! 3000-line architecture ceiling (`REQ-WRITE-23`) and share quota resolution across
//! `checkTurnQuota`, `sendTurn`, and `editSession(Send)` (`REQ-CONS-02`).

use std::collections::BTreeMap;

use lody_mobile_projection::roost_history::{
    RawRoostTurn, RoostProjectionOptions, reconstruct_roost_entries_with_options,
};
use lody_mobile_projection::{
    BillingEntitlement, ClearableString, CreateSessionRejectReason, FlockRow,
    ManageMessageQueueParams, ManageMessageQueueResultState, MessageReference, QuotaReason,
    RetryPendingInputState, SendTurnParams, append_message_quotes, apply_run_config_options,
    build_queue_task_preview, check_turn_quota_reason, count_billable_turns, doc_fields_from_meta,
    mq_item_matches_id, mq_item_turn_id, normalize_and_validate_attachments,
    validate_config_option_values,
};
use lody_ports::{
    PortError, PortErrorKind, PortResult, SessionId, WorkspaceId, WorkspaceSecurityMode,
};
use loro_repo_client::loro_repo_types::RoomKey;
use loro_repo_client::loro_repo_types::repo_meta::set_doc_meta_field;
use serde_json::{Map, Value, json};

use super::roost_access::{
    count_roost_billable_user_turns, read_session_doc_root_strict, roost_read_sync,
};
use super::roost_ops::{
    ROOST_RECOVERY_PULL_TIMEOUT_MS, map_roost_read_error, pull_room_strict_bounded,
};
use super::steer::push_map_entry_set_op;
use super::{
    S3_S4_CAS_RETRIES, apply_doc_patch_cas, batch_session_meta_cas, load_session_meta_fields_cas,
    read_session_doc_root, trimmed_str,
};
use crate::e2ee_runtime::SIGN_MEMBER_TURN;
use crate::rooms::{session_doc, session_doc_id, wire_value_from_json};
use crate::runtime::LodyClientRuntime;
use crate::session_sync::WorkspaceSessionCoordinator;

/// Evaluates the free-tier 30-turn session quota across `checkTurnQuota`, `sendTurn`,
/// and `editSession(Send)` (`REQ-CONS-02`):
/// - `checkout_pending == true` rejects immediately with `WorkspacePaymentRequired`.
/// - `!checkout_pending && tier != "free"` skips in O(1) without touching Roost or Loro.
/// - Free-tier Roost calls `count_roost_billable_user_turns` + `mq.len()` without inflating
///   the session's 40-turn UI window, failing closed on `ReceiveHalted` and read errors.
#[allow(clippy::too_many_arguments)]
pub(super) async fn resolve_turn_quota_reason(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    ns: &loro_repo_client::Namespace,
    sid: &SessionId,
    session_coord: &WorkspaceSessionCoordinator,
    is_roost: bool,
    entitlement: Option<&BillingEntitlement>,
    cached_doc_root: Option<&Value>,
) -> PortResult<Option<QuotaReason>> {
    if entitlement.is_some_and(|e| e.checkout_pending) {
        return Ok(Some(QuotaReason::WorkspacePaymentRequired));
    }
    if entitlement.map(|e| e.effective_plan_tier.as_str()) != Some("free") {
        return Ok(None);
    }

    if is_roost {
        let encrypted = is_encrypted_workspace(runtime, ws);
        if encrypted {
            session_coord.ensure_local_owner_hex().await;
        }
        let local_owner_hex = session_coord.roost_projection_options().local_owner_hex;
        let roost_user_count = match count_roost_billable_user_turns(
            ns,
            ws,
            sid,
            roost_read_sync(runtime, ws),
            encrypted,
            local_owner_hex,
            Some(runtime.billable_count_cache()),
        )
        .await
        {
            Ok(n) => n,
            Err(err) => return Err(map_roost_read_error(runtime, ws, err).await),
        };
        let mq_len = match cached_doc_root {
            Some(root) => root.get("mq").and_then(Value::as_array).map_or(0, Vec::len),
            None => match read_session_doc_root_strict(runtime, ns, ws, sid).await {
                Ok((_, root)) => root.get("mq").and_then(Value::as_array).map_or(0, Vec::len),
                Err(err) if err.kind == PortErrorKind::NotFound => 0,
                Err(err) => return Err(err),
            },
        };
        let total = roost_user_count.saturating_add(mq_len);
        return Ok(check_turn_quota_reason(entitlement, Some(total)));
    }

    let count = match session_coord.billable_turn_count(sid) {
        Some(n) => Some(n),
        None => match cached_doc_root {
            Some(root) => Some(count_billable_from_doc_root(root)),
            None => match read_session_doc_root_strict(runtime, ns, ws, sid).await {
                Ok((_, root)) => Some(count_billable_from_doc_root(&root)),
                Err(err) if err.kind == PortErrorKind::NotFound => Some(0),
                Err(err) => return Err(err),
            },
        },
    };
    Ok(check_turn_quota_reason(entitlement, count))
}

fn count_billable_from_doc_root(root: &Value) -> usize {
    let history = root
        .get("history")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    let mq = root
        .get("mq")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    count_billable_turns(history, mq)
}

pub(super) fn build_turn_input_config(
    meta_fields: &BTreeMap<String, Value>,
    parsed: &SendTurnParams,
    composed_text: &str,
    spans: &[MessageReference],
    attachments: &[Value],
) -> Value {
    let mut cfg = Map::new();
    cfg.insert(
        "prompt".to_string(),
        Value::String(composed_text.to_string()),
    );
    cfg.insert("chainDepth".to_string(), json!(0));

    let mut blocks = Vec::new();
    if !composed_text.is_empty() {
        let mut text_blk = Map::new();
        text_blk.insert("type".to_string(), json!("text"));
        text_blk.insert("text".to_string(), json!(composed_text));
        if !spans.is_empty()
            && let Ok(spans_val) = serde_json::to_value(spans)
        {
            text_blk.insert("spans".to_string(), spans_val);
        }
        blocks.push(Value::Object(text_blk));
    }
    blocks.extend(attachments.iter().cloned());
    cfg.insert("inputBlocks".to_string(), Value::Array(blocks));

    if let Some(v) = parsed
        .cli_type
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .or_else(|| trimmed_str(meta_fields.get("cliType")))
    {
        cfg.insert("cliType".to_string(), Value::String(v));
    }
    if let Some(v) = parsed
        .agent_type
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .or_else(|| trimmed_str(meta_fields.get("agentType")))
    {
        cfg.insert("agentType".to_string(), Value::String(v));
    }
    if let Some(v) = parsed
        .switch_agent_config_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        cfg.insert("agentConfigId".to_string(), Value::String(v.to_string()));
    } else if let Some(v) = trimmed_str(meta_fields.get("agentConfigId")) {
        cfg.insert("agentConfigId".to_string(), Value::String(v));
    }
    if let Some(v) = parsed
        .resume
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        cfg.insert("resume".to_string(), Value::String(v.to_string()));
    }
    // `{ value: null }` clears the session Role for this turn; an absent field inherits it.
    if let Some(ref role) = parsed.agent_role_id {
        cfg.insert(
            "agentRoleId".to_string(),
            role.as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map_or(Value::Null, |id| Value::String(id.to_string())),
        );
    }
    if let Some(ref mcp_ids) = parsed.mcp_server_ids {
        cfg.insert("mcpServerIds".to_string(), json!(mcp_ids));
    }

    apply_full_run_config(
        &mut cfg,
        parsed.model_id.as_ref(),
        parsed.mode_id.as_deref(),
        parsed.reasoning_effort.as_ref(),
        parsed.reasoning_effort_config_id.as_deref(),
        parsed.fast_mode,
        parsed.speed_tier.as_deref(),
        parsed.plan_mode,
        parsed.config_option_values.as_ref(),
    );
    Value::Object(cfg)
}

#[allow(clippy::too_many_arguments)]
fn apply_full_run_config(
    cfg: &mut Map<String, Value>,
    model_id: Option<&ClearableString>,
    mode_id: Option<&str>,
    reasoning_effort: Option<&ClearableString>,
    reasoning_effort_config_id: Option<&str>,
    fast_mode: Option<bool>,
    speed_tier: Option<&str>,
    plan_mode: Option<bool>,
    config_option_values: Option<&Map<String, Value>>,
) {
    if let Some(m) = model_id {
        match m.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            Some(id) => {
                cfg.insert("modelId".to_string(), Value::String(id.to_string()));
            }
            None => {
                cfg.remove("modelId");
            }
        }
    }
    if let Some(mode) = mode_id.map(str::trim).filter(|s| !s.is_empty()) {
        cfg.insert("modeId".to_string(), Value::String(mode.to_string()));
    }
    let mut cov = cfg
        .get("configOptionValues")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    cov.remove("$cid");
    if let Some(incoming) = config_option_values {
        for (k, v) in incoming {
            if v.is_null() {
                cov.remove(k);
            } else {
                cov.insert(k.clone(), v.clone());
            }
        }
    }
    apply_run_config_options(
        &mut cov,
        reasoning_effort,
        reasoning_effort_config_id,
        fast_mode,
        speed_tier,
        plan_mode,
    );
    if cov.is_empty() {
        cfg.remove("configOptionValues");
    } else {
        cfg.insert("configOptionValues".to_string(), Value::Object(cov));
    }
}

fn is_linked_user_turn_canceled(entries: &[Value], assistant_entry: &Value) -> bool {
    let Some(user_turn_id) = trimmed_str(assistant_entry.get("userTurnId")) else {
        return false;
    };
    entries
        .iter()
        .rev()
        .find(|entry| {
            entry.get("role").and_then(Value::as_str) == Some("user")
                && entry.get("id").and_then(Value::as_str) == Some(user_turn_id.as_str())
        })
        .is_some_and(|user| {
            matches!(
                user.get("status").and_then(Value::as_str),
                Some("canceled" | "cancelled")
            )
        })
}

pub(super) fn entries_have_in_flight(entries: &[Value], exclude_turn_id: Option<&str>) -> bool {
    entries.iter().any(|entry| {
        if let Some(excl) = exclude_turn_id
            && entry.get("id").and_then(Value::as_str) == Some(excl)
        {
            return false;
        }
        if !history_entry_in_flight(entry) {
            return false;
        }
        !(entry.get("role").and_then(Value::as_str) == Some("assistant")
            && is_linked_user_turn_canceled(entries, entry))
    })
}

pub(super) fn find_active_assistant_turn_id(
    doc: Option<&Value>,
    roost_turns: &[RawRoostTurn],
    roost_opts: &RoostProjectionOptions,
) -> Option<String> {
    let history = doc
        .and_then(|d| d.get("history"))
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or_default();
    let merged;
    let entries = if roost_turns.is_empty() {
        history
    } else {
        let reconstructed = reconstruct_roost_entries_with_options(roost_turns, roost_opts);
        merged = lody_mobile_projection::roost_history::merge_loro_and_roost_entries(
            history,
            &reconstructed,
        );
        merged.as_slice()
    };
    // A terminal newer assistant supersedes any older abandoned entry, and an assistant
    // whose linked user turn (`U1`) was marked `canceled` is no longer active.
    entries
        .iter()
        .rev()
        .find(|entry| entry["role"] == "assistant")
        .filter(|entry| {
            history_entry_in_flight(entry) && !is_linked_user_turn_canceled(entries, entry)
        })
        .and_then(|entry| trimmed_str(entry.get("id")))
}

/// A user turn the agent has not finished with (excluding applied `_lodyDeliveryKind: "steer"`
/// entries, which share their parent turn's lifecycle), or an assistant turn still running.
pub(super) fn history_entry_in_flight(entry: &Value) -> bool {
    let role = entry.get("role").and_then(Value::as_str);
    let st = entry.get("status").and_then(Value::as_str);
    (role == Some("user")
        && entry
            .get("inputConfig")
            .and_then(|ic| ic.get("_lodyDeliveryKind"))
            .and_then(Value::as_str)
            != Some("steer")
        && matches!(st, Some("pending" | "processing" | "seen")))
        || (role == Some("assistant")
            && !matches!(st, Some("canceled" | "cancelled"))
            && entry.get("finished").and_then(Value::as_bool) != Some(true)
            && entry.get("endedAt").is_none_or(Value::is_null))
}

pub(super) fn is_encrypted_workspace(runtime: &LodyClientRuntime, ws: &WorkspaceId) -> bool {
    matches!(
        runtime.e2ee_engine().workspace_security_mode(ws),
        WorkspaceSecurityMode::Encrypted { .. }
    )
}

/// Signs a member turn's input in an encrypted workspace; `None` in plaintext ones.
/// The receiving machine refuses an unsigned encrypted turn, so failures surface.
pub(super) async fn sign_member_turn(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    target_machine_id: &str,
    sid: &SessionId,
    turn_id: &str,
    input_config: &Value,
) -> PortResult<Option<String>> {
    if !is_encrypted_workspace(runtime, ws) {
        return Ok(None);
    }
    let reply = runtime
        .e2ee_engine()
        .execute_s5_rpc(
            SIGN_MEMBER_TURN,
            json!({
                "workspaceId": ws.0,
                "targetMachineId": target_machine_id,
                "sessionId": sid.0,
                "messageId": turn_id,
                "inputConfig": input_config,
            }),
        )
        .await?;
    Ok(trimmed_str(reply.get("e2eeIntent")))
}

/// Re-signs queued inputs whose configuration a `save` rewrites.
pub(super) async fn sign_saved_queue_input(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    sid: &SessionId,
    mq: &[Value],
    ops: &mut Vec<Value>,
) -> PortResult<()> {
    if !is_encrypted_workspace(runtime, ws) {
        return Ok(());
    }
    let rewritten: Vec<(usize, Value)> = ops
        .iter()
        .filter_map(|op| {
            let path = op.get("path")?.as_array()?;
            (op.get("op")?.as_str()? == "set"
                && path.len() == 3
                && path[0] == "mq"
                && path[2] == "acpSessionConfig")
                .then(|| {
                    Some((
                        usize::try_from(path[1].as_u64()?).ok()?,
                        op["value"].clone(),
                    ))
                })
                .flatten()
        })
        .collect();
    if rewritten.is_empty() {
        return Ok(());
    }
    let (_tx, meta) = load_session_meta_fields_cas(runtime, ws, sid).await?;
    let machine_id = trimmed_str(meta.get("machineId")).unwrap_or_default();
    for (idx, cfg) in rewritten {
        let Some(turn_id) = mq.get(idx).and_then(mq_item_turn_id) else {
            continue;
        };
        if let Some(intent) = sign_member_turn(runtime, ws, &machine_id, sid, turn_id, &cfg).await?
        {
            ops.push(json!({ "op": "set", "path": ["mq", idx, "e2eeIntent"], "value": intent }));
        }
    }
    Ok(())
}

pub(super) async fn append_mq_turn_doc_cas(
    doc: &loro_repo_client::DocHandle,
    mode: loro_repo_client::ReadMode,
    turn_id: &str,
    user_id: &str,
    mq_item: &Value,
) -> PortResult<(Value, bool, bool, bool)> {
    for _attempt in 0..S3_S4_CAS_RETRIES {
        let (room_tx_id, root_val) = read_session_doc_root(doc, mode).await?;
        let mq = root_val
            .get("mq")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let history = root_val
            .get("history")
            .and_then(Value::as_array)
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        let had_pending = entries_have_in_flight(history, Some(turn_id));
        let has_receipt = root_val
            .get("humanInputReceipts")
            .and_then(|m| m.get(turn_id))
            .is_some();

        let existing_mq_idx = mq
            .iter()
            .enumerate()
            .find_map(|(idx, entry)| mq_item_matches_id(entry, idx, turn_id).then_some(idx));
        let already_in_mq = existing_mq_idx.is_some();
        let already_in_history = history.iter().any(|entry| {
            entry.get("role").and_then(Value::as_str) == Some("user")
                && entry.get("id").and_then(Value::as_str) == Some(turn_id)
        });
        // Never resurrect a turn that has already been promoted/settled in `history`, promoted
        // into Roost, or explicitly removed from `mq` (`humanInputReceipts[turn_id]` persists
        // across removal/promotion while `!already_in_mq`).
        if !already_in_mq && (already_in_history || has_receipt) {
            return Ok((root_val, !mq.is_empty(), had_pending, true));
        }
        if let Some(idx) = existing_mq_idx
            && has_receipt
        {
            return Ok((root_val, idx > 0, had_pending, false));
        }

        let had_items_ahead = match existing_mq_idx {
            Some(idx) => idx > 0,
            None => !mq.is_empty(),
        };
        let mut ops = Vec::new();
        if !already_in_mq {
            if root_val.get("meta").and_then(Value::as_object).is_none() {
                ops.push(json!({
                    "op": "set",
                    "path": ["meta"],
                    "value": { "queuePaused": false },
                }));
            }
            if root_val.get("mq").and_then(Value::as_array).is_some() {
                ops.push(json!({
                    "op": "arr_splice",
                    "path": ["mq"],
                    "at": mq.len(),
                    "del": 0,
                    "items": [mq_item.clone()],
                }));
            } else {
                ops.push(json!({
                    "op": "set",
                    "path": ["mq"],
                    "value": [mq_item.clone()],
                }));
            }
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
        if (apply_doc_patch_cas(doc, ops, room_tx_id).await?).is_ok() {
            let (_, fresh) = read_session_doc_root(doc, mode).await?;
            return Ok((fresh, had_items_ahead, had_pending, false));
        }
    }
    Err(PortError::new(
        PortErrorKind::Conflict,
        "mq append conflicted after CAS retries",
    ))
}

/// Conditionally transitions a Loro `history` user turn from `pending_apply` to `processing`
/// (`read = true`, `inputConfig._lodyDeliveryKind = "steer"`) under CAS after `session/steer`
/// returns `applied: true` (`INV-6`, aligned with TS `session-send-delivery.ts:756-766` and
/// `history-actions.ts:140-166`).
///
/// Mirrors `onlyPendingApply: true`: no-ops without mutating if any copy already progressed past
/// `pending`/`seen`/`pending_apply` or the canonical copy is no longer `pending_apply`.
pub(super) async fn mark_loro_pending_apply_applied_doc_cas(
    doc: &loro_repo_client::DocHandle,
    mode: loro_repo_client::ReadMode,
    turn_id: &str,
) -> PortResult<(bool, Value)> {
    for _attempt in 0..S3_S4_CAS_RETRIES {
        let (room_tx_id, root_val) = read_session_doc_root(doc, mode).await?;
        let history = root_val
            .get("history")
            .and_then(Value::as_array)
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        let copies: Vec<(usize, &Value)> = history
            .iter()
            .enumerate()
            .filter(|(_, entry)| {
                entry.get("role").and_then(Value::as_str) == Some("user")
                    && entry.get("id").and_then(Value::as_str) == Some(turn_id)
            })
            .collect();
        let Some(&(_, canonical)) = copies.last() else {
            return Ok((false, root_val));
        };
        if copies.iter().any(|(_, c)| {
            !matches!(
                c.get("status").and_then(Value::as_str),
                Some("pending" | "seen" | "pending_apply")
            )
        }) {
            return Ok((false, root_val));
        }
        if canonical.get("status").and_then(Value::as_str) != Some("pending_apply") {
            return Ok((false, root_val));
        }
        let mut ops = Vec::new();
        for &(idx, copy) in &copies {
            if copy.get("status").and_then(Value::as_str) != Some("pending_apply") {
                continue;
            }
            ops.push(json!({
                "op": "set",
                "path": ["history", idx, "status"],
                "value": "processing",
            }));
            ops.push(json!({
                "op": "set",
                "path": ["history", idx, "read"],
                "value": true,
            }));
            if copy.get("inputConfig").and_then(Value::as_object).is_some() {
                ops.push(json!({
                    "op": "set",
                    "path": ["history", idx, "inputConfig", "_lodyDeliveryKind"],
                    "value": "steer",
                }));
            } else {
                ops.push(json!({
                    "op": "set",
                    "path": ["history", idx, "inputConfig"],
                    "value": { "_lodyDeliveryKind": "steer" },
                }));
            }
        }
        if ops.is_empty() {
            return Ok((false, root_val));
        }
        if (apply_doc_patch_cas(doc, ops, room_tx_id).await?).is_ok() {
            let (_, fresh) = read_session_doc_root(doc, mode).await?;
            return Ok((true, fresh));
        }
    }
    Err(PortError::new(
        PortErrorKind::Conflict,
        "loro mark pending_apply applied conflicted after CAS retries",
    ))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum LoroPromotePendingApplyOutcome {
    Promoted,
    AlreadyPending,
    AlreadyProgressed(String),
    DeliveryUnknown,
    NotFound,
}

/// Conditionally promotes a Loro `history` user turn from `pending_apply` to `pending`
/// (`read = false`) under CAS, obeying any remote daemon progression or assistant reply.
pub(super) async fn promote_loro_pending_apply_doc_cas(
    doc: &loro_repo_client::DocHandle,
    mode: loro_repo_client::ReadMode,
    turn_id: &str,
) -> PortResult<(LoroPromotePendingApplyOutcome, Value)> {
    for _attempt in 0..S3_S4_CAS_RETRIES {
        let (room_tx_id, root_val) = read_session_doc_root(doc, mode).await?;
        let history = root_val
            .get("history")
            .and_then(Value::as_array)
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        let copies: Vec<(usize, &Value)> = history
            .iter()
            .enumerate()
            .filter(|(_, entry)| {
                entry.get("role").and_then(Value::as_str) == Some("user")
                    && entry.get("id").and_then(Value::as_str) == Some(turn_id)
            })
            .collect();
        // Evaluate explicit user-row outcomes (`delivery_unknown`, `canceled`, `cancelled`,
        // `failed`, `processing`, `handled`) strictly BEFORE assistant replies: the real Rust
        // daemon finalizes assistant `A1` (`finished: true`) even when `U1` is canceled/failed!
        if copies
            .iter()
            .any(|(_, c)| c.get("status").and_then(Value::as_str) == Some("delivery_unknown"))
        {
            return Ok((LoroPromotePendingApplyOutcome::DeliveryUnknown, root_val));
        }
        if let Some(progressed) = copies.iter().find_map(|(_, c)| {
            let st = c.get("status").and_then(Value::as_str).unwrap_or("");
            (!matches!(st, "pending_apply" | "pending" | "seen")).then(|| st.to_string())
        }) {
            return Ok((
                LoroPromotePendingApplyOutcome::AlreadyProgressed(progressed),
                root_val,
            ));
        }
        let has_reply = history.iter().any(|entry| {
            entry.get("role").and_then(Value::as_str) == Some("assistant")
                && entry.get("userTurnId").and_then(Value::as_str) == Some(turn_id)
        });
        if has_reply {
            return Ok((
                LoroPromotePendingApplyOutcome::AlreadyProgressed("handled".to_string()),
                root_val,
            ));
        }
        let Some(&(idx, canonical)) = copies.last() else {
            return Ok((LoroPromotePendingApplyOutcome::NotFound, root_val));
        };
        let cur_status = canonical
            .get("status")
            .and_then(Value::as_str)
            .unwrap_or("");
        if matches!(cur_status, "pending" | "seen") {
            return Ok((LoroPromotePendingApplyOutcome::AlreadyPending, root_val));
        }
        if cur_status != "pending_apply" {
            return Ok((
                LoroPromotePendingApplyOutcome::AlreadyProgressed(cur_status.to_string()),
                root_val,
            ));
        }
        let ops = vec![
            json!({
                "op": "set",
                "path": ["history", idx, "status"],
                "value": "pending",
            }),
            json!({
                "op": "set",
                "path": ["history", idx, "read"],
                "value": false,
            }),
        ];
        if (apply_doc_patch_cas(doc, ops, room_tx_id).await?).is_ok() {
            let (_, fresh) = read_session_doc_root(doc, mode).await?;
            return Ok((LoroPromotePendingApplyOutcome::Promoted, fresh));
        }
    }
    Err(PortError::new(
        PortErrorKind::Conflict,
        "loro promote pending_apply conflicted after CAS retries",
    ))
}

/// Policy controlling `:meta.latestUserMsgId` updates inside `publish_send_meta_cas_with_policy`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum LatestUserMsgPolicy {
    /// Never modify `latestUserMsgId` (e.g., queued sends behind an active turn).
    Preserve,
    /// Monotonically advance `latestUserMsgId` without regressing behind a newer active turn.
    Monotonic,
    /// Monotonic advancement for freshly promoted Loro guide turns (`history` band 0): advances
    /// over older/equal-timestamp or paused `mq` items while still preserving strictly newer
    /// concurrent `history` or `mq` turns.
    MonotonicGuidePromote,
    /// Unconditionally point `latestUserMsgId` to `turn_id` (explicit `manageMessageQueue(send)`
    /// reordering `item_id` to `mq[0]`).
    ForceActivate,
}

struct LoroDocTurnInfo {
    band: u8,
    idx: usize,
    paused: bool,
    timestamp_iso: Option<String>,
}

/// Inspects `target_id` inside `:s:<sid>` (`history` user rows in band 0, `mq` items in band 1)
/// so monotonic Loro `:meta.latestUserMsgId` CAS never regresses from a newer turn `u2` back to
/// an older `u1` (`INV-6`, `REQ-WRITE-20`).
fn loro_doc_turn_info(doc_root: &Value, target_id: &str) -> Option<LoroDocTurnInfo> {
    if let Some(history) = doc_root.get("history").and_then(Value::as_array)
        && let Some((idx, row)) = history.iter().enumerate().rev().find(|(_, entry)| {
            entry.get("role").and_then(Value::as_str) == Some("user")
                && entry.get("id").and_then(Value::as_str) == Some(target_id)
        })
    {
        return Some(LoroDocTurnInfo {
            band: 0,
            idx,
            paused: false,
            timestamp_iso: trimmed_str(row.get("timestamp")),
        });
    }
    if let Some(mq) = doc_root.get("mq").and_then(Value::as_array)
        && let Some((idx, item)) = mq
            .iter()
            .enumerate()
            .rev()
            .find(|(i, item)| mq_item_matches_id(item, *i, target_id))
    {
        let queue_paused = doc_root
            .get("meta")
            .and_then(|m| m.get("queuePaused"))
            .and_then(Value::as_bool)
            == Some(true);
        let item_paused = item.get("paused").and_then(Value::as_bool) == Some(true);
        return Some(LoroDocTurnInfo {
            band: 1,
            idx,
            paused: queue_paused || item_paused,
            timestamp_iso: trimmed_str(item.get("timestamp")),
        });
    }
    None
}

pub(super) async fn publish_send_meta_cas(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    ns: &loro_repo_client::Namespace,
    sid: &SessionId,
    turn_id: &str,
    now_ms: u64,
    set_latest_pointer: bool,
) -> PortResult<()> {
    let policy = if set_latest_pointer {
        LatestUserMsgPolicy::Monotonic
    } else {
        LatestUserMsgPolicy::Preserve
    };
    publish_send_meta_cas_with_policy(runtime, ws, ns, sid, turn_id, now_ms, policy).await
}

pub(super) async fn publish_send_meta_cas_with_policy(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    ns: &loro_repo_client::Namespace,
    sid: &SessionId,
    turn_id: &str,
    now_ms: u64,
    policy: LatestUserMsgPolicy,
) -> PortResult<()> {
    let doc_id = session_doc_id(sid);
    let doc = session_doc(ns, sid);
    let remote_configured = runtime.namespace_has_remote(ws) || runtime.remote_streams_configured();
    let encrypted = is_encrypted_workspace(runtime, ws);
    let mut pulled_doc_once = false;
    let mut pulled_for_biz: Option<String> = None;
    let mut pull_failed = false;

    for _attempt in 0..S3_S4_CAS_RETRIES {
        let (room_tx_id, fields) = load_session_meta_fields_cas(runtime, ws, sid).await?;
        let prev_updated = fields
            .get("messageQueueUpdatedAt")
            .and_then(Value::as_u64)
            .unwrap_or(0);
        let next_updated = if prev_updated > 0 {
            now_ms.max(prev_updated.saturating_add(1))
        } else {
            now_ms
        };
        let prev_activity = fields
            .get("lastUserActivityAt")
            .and_then(Value::as_u64)
            .unwrap_or(0);
        let next_activity = prev_activity.max(now_ms);

        let should_set_latest = match policy {
            LatestUserMsgPolicy::Preserve => false,
            LatestUserMsgPolicy::ForceActivate => true,
            LatestUserMsgPolicy::Monotonic | LatestUserMsgPolicy::MonotonicGuidePromote => {
                match trimmed_str(fields.get("latestUserMsgId")) {
                    None => true,
                    Some(ref cur) if cur == turn_id => false,
                    Some(other_biz) => {
                        let other_settled_in_meta = trimmed_str(fields.get("lastHandledUserMsgId"))
                            .as_deref()
                            == Some(other_biz.as_str())
                            || trimmed_str(fields.get("settledActivationUserMsgId")).as_deref()
                                == Some(other_biz.as_str())
                            || trimmed_str(fields.get("lastCanceledTurn")).as_deref()
                                == Some(other_biz.as_str())
                            || trimmed_str(fields.get("lastFailedUserMsgId")).as_deref()
                                == Some(other_biz.as_str())
                            || super::roost_ops::meta_marks_missing_history(&fields, &other_biz);
                        if other_settled_in_meta {
                            true
                        } else {
                            let mut doc_root = match read_session_doc_root(
                                &doc,
                                loro_repo_client::ReadMode::LocalOnly,
                            )
                            .await
                            {
                                Ok((_, root)) => root,
                                Err(err) if err.kind == PortErrorKind::NotFound => Value::Null,
                                Err(err) => return Err(err),
                            };
                            let mut unverified_missing = false;
                            if loro_doc_turn_info(&doc_root, &other_biz).is_none()
                                && remote_configured
                            {
                                if runtime.read_only_offline() {
                                    unverified_missing = true;
                                } else if !pulled_doc_once {
                                    pulled_doc_once = true;
                                    pulled_for_biz = Some(other_biz.clone());
                                    match Box::pin(pull_room_strict_bounded(
                                        runtime,
                                        ns,
                                        ws,
                                        sid,
                                        RoomKey::doc(doc_id.clone()),
                                        encrypted,
                                        ROOST_RECOVERY_PULL_TIMEOUT_MS,
                                        "loro_meta_cas_pull_timeout",
                                    ))
                                    .await
                                    {
                                        Ok(()) => {
                                            doc_root = match read_session_doc_root(
                                                &doc,
                                                loro_repo_client::ReadMode::LocalOnly,
                                            )
                                            .await
                                            {
                                                Ok((_, root)) => root,
                                                Err(err) if err.kind == PortErrorKind::NotFound => {
                                                    Value::Null
                                                }
                                                Err(err) => return Err(err),
                                            };
                                        }
                                        Err(err) if err.kind == PortErrorKind::Forbidden => {
                                            return Err(err);
                                        }
                                        Err(_) => {
                                            pull_failed = true;
                                            unverified_missing = true;
                                        }
                                    }
                                } else if pull_failed
                                    || pulled_for_biz.as_deref() != Some(other_biz.as_str())
                                {
                                    unverified_missing = true;
                                }
                            }

                            let doc_history = doc_root
                                .get("history")
                                .and_then(Value::as_array)
                                .map(Vec::as_slice)
                                .unwrap_or(&[]);
                            match loro_doc_turn_info(&doc_root, &other_biz) {
                                Some(cur) => {
                                    if (cur.band == 0
                                        && super::roost_write::turn_is_terminal_in_history(
                                            &[doc_history],
                                            &other_biz,
                                        ))
                                        || (cur.band == 1 && cur.paused)
                                    {
                                        true
                                    } else if let Some(new) = loro_doc_turn_info(&doc_root, turn_id)
                                    {
                                        if cur.band == new.band {
                                            new.idx >= cur.idx
                                        } else if cur.band == 0 && new.band == 1 {
                                            true
                                        } else {
                                            // `cur` is an unpaused `mq` item (band 1) while `new`
                                            // is in `history` (band 0): compare timestamps; fresh
                                            // Branch (c2) promotion also advances when `cur` is
                                            // older-or-equal (or untimestamped).
                                            match (&new.timestamp_iso, &cur.timestamp_iso) {
                                                (Some(new_ts), Some(cur_ts)) => {
                                                    if policy
                                                        == LatestUserMsgPolicy::MonotonicGuidePromote
                                                    {
                                                        new_ts >= cur_ts
                                                    } else {
                                                        new_ts > cur_ts
                                                    }
                                                }
                                                _ => policy
                                                    == LatestUserMsgPolicy::MonotonicGuidePromote,
                                            }
                                        }
                                    } else {
                                        false
                                    }
                                }
                                None => !unverified_missing && prev_activity <= now_ms,
                            }
                        }
                    }
                }
            }
        };

        let mut ops = vec![
            set_doc_meta_field(
                &doc_id,
                "messageQueueUpdatedAt",
                wire_value_from_json(&json!(next_updated))?,
            ),
            set_doc_meta_field(
                &doc_id,
                "lastUserActivityAt",
                wire_value_from_json(&json!(next_activity))?,
            ),
        ];
        if should_set_latest {
            ops.push(set_doc_meta_field(
                &doc_id,
                "latestUserMsgId",
                wire_value_from_json(&Value::String(turn_id.to_string()))?,
            ));
        }
        if (batch_session_meta_cas(ns, room_tx_id, ops).await?).is_ok() {
            return Ok(());
        }
    }
    Err(PortError::new(
        PortErrorKind::Conflict,
        "publish_send_meta_cas conflicted after CAS retries",
    ))
}

pub(super) type MqMutationPlan = (
    Vec<Value>,
    ManageMessageQueueResultState,
    Option<String>,
    Option<String>,
);

/// `manageMessageQueue.save` fields the shared params type does not model yet.
#[derive(Debug, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct SaveExtras {
    /// `original:{n}` ids of the queued item's existing attachments to keep.
    #[serde(default)]
    retained_ids: Option<Vec<String>>,
    #[serde(default)]
    fast_mode: Option<bool>,
    #[serde(default)]
    speed_tier: Option<String>,
    #[serde(default)]
    plan_mode: Option<bool>,
}

/// Keeps the retained subset of a queued item's attachments, rejecting unknown ids.
fn retain_queued_attachments(original: Vec<Value>, retained: &[String]) -> PortResult<Vec<Value>> {
    let invalid = || PortError::new(PortErrorKind::InvalidInput, "invalid_attachment");
    let mut keep = vec![false; original.len()];
    for rid in retained {
        let idx = rid
            .strip_prefix("original:")
            .and_then(|n| n.parse::<usize>().ok())
            .filter(|&n| n < original.len())
            .ok_or_else(invalid)?;
        if std::mem::replace(&mut keep[idx], true) {
            return Err(invalid());
        }
    }
    Ok(original
        .into_iter()
        .zip(keep)
        .filter_map(|(block, k)| k.then_some(block))
        .collect())
}

pub(super) fn plan_mq_mutation(
    parsed: &ManageMessageQueueParams,
    save_extras: &SaveExtras,
    mq: &[Value],
    now_ms: u64,
    root_val: &Value,
) -> PortResult<MqMutationPlan> {
    let find_idx = |target_id: &str| -> Option<usize> {
        mq.iter()
            .enumerate()
            .find_map(|(i, item)| mq_item_matches_id(item, i, target_id).then_some(i))
    };

    match parsed {
        ManageMessageQueueParams::Remove { item_id, .. } => {
            let Some(idx) = find_idx(item_id) else {
                return Ok((vec![], ManageMessageQueueResultState::Gone, None, None));
            };
            Ok((
                vec![json!({
                    "op": "arr_splice",
                    "path": ["mq"],
                    "at": idx,
                    "del": 1,
                    "items": [],
                })],
                ManageMessageQueueResultState::Ok,
                None,
                None,
            ))
        }
        ManageMessageQueueParams::Reorder { ordered_ids, .. } => {
            if mq.is_empty() || ordered_ids.is_empty() {
                return Ok((vec![], ManageMessageQueueResultState::Ok, None, None));
            }
            let mut cur_indices: Vec<usize> = (0..mq.len()).collect();
            let mut ops = Vec::new();
            let mut target_pos = 0usize;
            for desired_id in ordered_ids {
                let Some(found_pos) = cur_indices
                    .iter()
                    .position(|&orig| mq_item_matches_id(&mq[orig], orig, desired_id))
                else {
                    continue;
                };
                if found_pos != target_pos {
                    ops.push(json!({
                        "op": "move",
                        "from": ["mq", found_pos],
                        "to": ["mq", target_pos],
                    }));
                    let moved = cur_indices.remove(found_pos);
                    cur_indices.insert(target_pos, moved);
                }
                target_pos += 1;
            }
            Ok((ops, ManageMessageQueueResultState::Ok, None, None))
        }
        ManageMessageQueueParams::Lock { item_id, .. } => {
            let Some(idx) = find_idx(item_id) else {
                return Ok((vec![], ManageMessageQueueResultState::Gone, None, None));
            };
            Ok((
                vec![
                    json!({
                        "op": "set",
                        "path": ["mq", idx, "isEditing"],
                        "value": true,
                    }),
                    json!({
                        "op": "set",
                        "path": ["mq", idx, "editingStartedAt"],
                        "value": now_ms,
                    }),
                ],
                ManageMessageQueueResultState::Ok,
                None,
                None,
            ))
        }
        ManageMessageQueueParams::Unlock { item_id, .. } => {
            let Some(idx) = find_idx(item_id) else {
                return Ok((vec![], ManageMessageQueueResultState::Gone, None, None));
            };
            Ok((
                vec![
                    json!({
                        "op": "set",
                        "path": ["mq", idx, "isEditing"],
                        "value": false,
                    }),
                    json!({
                        "op": "unset",
                        "path": ["mq", idx, "editingStartedAt"],
                    }),
                ],
                ManageMessageQueueResultState::Ok,
                None,
                None,
            ))
        }
        ManageMessageQueueParams::Save {
            item_id,
            text,
            quotes,
            attachment_blocks,
            model_id,
            mode_id,
            reasoning_effort,
            reasoning_effort_config_id,
            config_option_values,
            agent_role_id,
            ..
        } => {
            let Some(idx) = find_idx(item_id) else {
                return Ok((vec![], ManageMessageQueueResultState::Gone, None, None));
            };
            let existing = &mq[idx];
            if let Some(opts) = config_option_values
                && let Err(err) = validate_config_option_values(opts)
            {
                return Err(PortError::new(PortErrorKind::InvalidInput, err));
            }
            let validated_att =
                normalize_and_validate_attachments(attachment_blocks.as_deref(), None, None, None)
                    .map_err(|code| PortError::new(PortErrorKind::InvalidInput, code))?;

            let mut cfg = existing
                .get("acpSessionConfig")
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default();

            let quotes_slice = quotes.as_deref().unwrap_or(&[]);
            let (composed, spans) = append_message_quotes(text.trim(), Vec::new(), quotes_slice);
            let original_attachments = existing
                .pointer("/acpSessionConfig/inputBlocks")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter(|b| b.get("type").and_then(Value::as_str) != Some("text"))
                        .cloned()
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default();
            let mut effective_attachments = match &save_extras.retained_ids {
                Some(retained) => {
                    let mut kept = retain_queued_attachments(original_attachments, retained)?;
                    kept.extend(validated_att);
                    kept
                }
                None if validated_att.is_empty() && attachment_blocks.is_none() => {
                    original_attachments
                }
                None => validated_att,
            };
            for blk in &mut effective_attachments {
                lody_mobile_projection::strip_null_optional_attachment_keys(blk);
            }
            lody_mobile_projection::check_attachment_limits(&effective_attachments)
                .map_err(|code| PortError::new(PortErrorKind::InvalidInput, code))?;
            if composed.is_empty() && effective_attachments.is_empty() {
                return Err(PortError::new(PortErrorKind::InvalidInput, "empty_message"));
            }
            let mut blocks = Vec::new();
            if !composed.is_empty() {
                let mut tb = Map::new();
                tb.insert("type".to_string(), json!("text"));
                tb.insert("text".to_string(), json!(composed));
                if !spans.is_empty()
                    && let Ok(spans_val) = serde_json::to_value(&spans)
                {
                    tb.insert("spans".to_string(), spans_val);
                }
                blocks.push(Value::Object(tb));
            }
            blocks.extend(effective_attachments.iter().cloned());
            cfg.insert("prompt".to_string(), Value::String(composed.clone()));
            cfg.insert("inputBlocks".to_string(), Value::Array(blocks));
            let current_task = build_queue_task_preview(&composed, &effective_attachments);

            if let Some(role) = agent_role_id {
                let next_role = role
                    .as_deref()
                    .map(lody_core::js_trim)
                    .filter(|s| !s.is_empty())
                    .map_or(Value::Null, |id| Value::String(id.to_string()));
                let role_changed = cfg.get("agentRoleId") != Some(&next_role);
                cfg.insert("agentRoleId".to_string(), next_role.clone());
                if role_changed || next_role.is_null() {
                    cfg.remove("agentRoleRevision");
                    cfg.remove("agentRoleSnapshot");
                }
            }
            if cfg.get("agentRoleId").is_none_or(Value::is_null) {
                cfg.remove("agentRoleRevision");
                cfg.remove("agentRoleSnapshot");
            }
            apply_full_run_config(
                &mut cfg,
                model_id.as_ref(),
                mode_id.as_deref(),
                reasoning_effort.as_ref(),
                reasoning_effort_config_id.as_deref(),
                save_extras.fast_mode,
                save_extras.speed_tier.as_deref(),
                save_extras.plan_mode,
                config_option_values.as_ref(),
            );

            Ok((
                vec![
                    json!({
                        "op": "set",
                        "path": ["mq", idx, "task"],
                        "value": current_task,
                    }),
                    json!({
                        "op": "set",
                        "path": ["mq", idx, "acpSessionConfig"],
                        "value": Value::Object(cfg),
                    }),
                    json!({
                        "op": "set",
                        "path": ["mq", idx, "isEditing"],
                        "value": false,
                    }),
                    json!({
                        "op": "unset",
                        "path": ["mq", idx, "editingStartedAt"],
                    }),
                ],
                ManageMessageQueueResultState::Ok,
                None,
                None,
            ))
        }
        ManageMessageQueueParams::Send { item_id, .. } => {
            let Some(idx) = find_idx(item_id) else {
                return Ok((vec![], ManageMessageQueueResultState::Gone, None, None));
            };
            let turn_id = mq_item_turn_id(&mq[idx]).map(ToOwned::to_owned);
            let mut ops = vec![
                json!({
                    "op": "set",
                    "path": ["mq", idx, "paused"],
                    "value": false,
                }),
                json!({
                    "op": "set",
                    "path": ["mq", idx, "isEditing"],
                    "value": false,
                }),
                json!({
                    "op": "unset",
                    "path": ["mq", idx, "editingStartedAt"],
                }),
            ];
            if idx > 0 {
                ops.push(json!({
                    "op": "move",
                    "from": ["mq", idx],
                    "to": ["mq", 0],
                }));
            }
            if root_val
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
            Ok((ops, ManageMessageQueueResultState::Ok, None, turn_id))
        }
    }
}

pub(super) fn map_quota_reject(reason: QuotaReason) -> CreateSessionRejectReason {
    match reason {
        QuotaReason::WorkspacePaymentRequired => {
            CreateSessionRejectReason::WorkspacePaymentRequired
        }
        QuotaReason::FreeSessionLimitReached => CreateSessionRejectReason::FreeSessionLimitReached,
        QuotaReason::FreeSessionTurnLimitReached => {
            CreateSessionRejectReason::FreeSessionTurnLimitReached
        }
    }
}

pub(super) fn resolve_agent_identity(
    rows: &[FlockRow],
    machine_id: &str,
    agent_config_id: &str,
) -> Option<(String, String)> {
    // Match creationOptions: current machine flocks store one keyed row per provider.
    // Omitting either field makes the daemon interpret a custom session as builtin/codex.
    let fields;
    let config = if let Some(row) = rows.iter().find(|row| {
        row.key.len() == 2 && row.key[0] == "agentConfig" && row.key[1] == agent_config_id
    }) {
        let value = row.value.as_ref()?;
        if value.get("machineId")?.as_str()? != machine_id
            || value.get("id")?.as_str()? != agent_config_id
        {
            return None;
        }
        value
    } else {
        fields = doc_fields_from_meta(rows, &format!("machine-{machine_id}"))
            .into_iter()
            .collect::<BTreeMap<_, _>>();
        fields
            .get("agentConfigs")
            .or_else(|| fields.get("agents"))?
            .as_array()?
            .iter()
            .find(|item| {
                trimmed_str(item.get("id").or_else(|| item.get("agentConfigId"))).as_deref()
                    == Some(agent_config_id)
            })?
    };
    if config.get("needsReview") == Some(&Value::Bool(true)) {
        return None;
    }
    let cli = trimmed_str(config.get("cliType"))?;
    matches!(cli.as_str(), "builtin" | "registry" | "custom")
        .then_some((cli, trimmed_str(config.get("agentType"))?))
}

pub(super) fn resolve_project_object(
    workspace_rows: &[FlockRow],
    meta_rows: &[FlockRow],
    project_id: Option<&str>,
    branch: Option<&str>,
    use_worktree: Option<bool>,
    tab_owner: Option<&(String, BTreeMap<String, Value>)>,
) -> Option<Value> {
    if let Some((_, parent)) = tab_owner
        && let Some(proj) = parent.get("project").filter(|v| v.is_object())
    {
        return Some(proj.clone());
    }
    let pid = project_id.map(str::trim).filter(|s| !s.is_empty())?;
    for row in workspace_rows {
        let is_proj = row.key.first().and_then(Value::as_str) == Some("project");
        if is_proj
            && row.key.get(1).and_then(Value::as_str) == Some(pid)
            && let Some(val) = &row.value
            && val.is_object()
        {
            return Some(val.clone());
        }
    }
    for row in meta_rows {
        if let Some(proj) = row.value.as_ref().and_then(|v| v.get("project"))
            && proj.is_object()
        {
            let matches_id = proj.get("id").and_then(Value::as_str) == Some(pid)
                || row
                    .value
                    .as_ref()
                    .and_then(|v| v.get("projectId"))
                    .and_then(Value::as_str)
                    == Some(pid);
            if matches_id {
                return Some(proj.clone());
            }
        }
    }
    let mut obj = Map::new();
    obj.insert("id".to_string(), Value::String(pid.to_string()));
    if let Some(repo) = pid.strip_prefix("github:") {
        obj.insert("kind".to_string(), json!("github"));
        obj.insert("repoFullName".to_string(), json!(repo));
    } else if let Some(local) = pid.strip_prefix("local:") {
        obj.insert("kind".to_string(), json!("local"));
        obj.insert("localProjectId".to_string(), json!(local));
    }
    if let Some(b) = branch.map(str::trim).filter(|s| !s.is_empty()) {
        obj.insert("branch".to_string(), json!(b));
    }
    if let Some(wt) = use_worktree {
        obj.insert("useWorktree".to_string(), json!(wt));
    }
    Some(Value::Object(obj))
}

pub(super) async fn init_new_session_doc_cas(
    doc: &loro_repo_client::DocHandle,
    mode: loro_repo_client::ReadMode,
    sid: &SessionId,
    parent_session_id: Option<&str>,
    initial_mq_item: Option<&Value>,
    initial_receipt: Option<(&str, &str)>,
) -> PortResult<()> {
    for _attempt in 0..S3_S4_CAS_RETRIES {
        let (room_tx_id, root_val) = read_session_doc_root(doc, mode).await?;
        let mut meta_obj = root_val
            .get("meta")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        meta_obj.insert("sessionId".to_string(), json!(sid.0));
        meta_obj
            .entry("queuePaused".to_string())
            .or_insert_with(|| json!(false));
        if let Some(parent) = parent_session_id.map(str::trim).filter(|s| !s.is_empty()) {
            meta_obj.insert("parentSessionId".to_string(), json!(parent));
        }

        let mut ops = vec![json!({
            "op": "set",
            "path": ["meta"],
            "value": Value::Object(meta_obj),
        })];
        if root_val.get("history").and_then(Value::as_array).is_none() {
            ops.push(json!({ "op": "set", "path": ["history"], "value": [] }));
        }
        if root_val.get("control").and_then(Value::as_object).is_none() {
            ops.push(json!({ "op": "set", "path": ["control"], "value": {} }));
        }
        if let Some(item) = initial_mq_item {
            let existing_mq = root_val.get("mq").and_then(Value::as_array);
            let turn_id = mq_item_turn_id(item);
            let already_in_mq = turn_id.is_some_and(|tid| {
                existing_mq.is_some_and(|arr| {
                    arr.iter()
                        .enumerate()
                        .any(|(i, existing)| mq_item_matches_id(existing, i, tid))
                })
            });
            if !already_in_mq {
                match existing_mq {
                    Some(arr) => ops.push(json!({
                        "op": "arr_splice",
                        "path": ["mq"],
                        "at": arr.len(),
                        "del": 0,
                        "items": [item.clone()],
                    })),
                    None => ops.push(json!({
                        "op": "set",
                        "path": ["mq"],
                        "value": [item.clone()],
                    })),
                }
            }
        } else if root_val.get("mq").and_then(Value::as_array).is_none() {
            ops.push(json!({ "op": "set", "path": ["mq"], "value": [] }));
        }
        if let Some((turn_id, user_id)) = initial_receipt
            && root_val
                .get("humanInputReceipts")
                .and_then(|m| m.get(turn_id))
                .is_none()
        {
            push_map_entry_set_op(
                &mut ops,
                &root_val,
                "humanInputReceipts",
                turn_id,
                json!({ "userId": user_id }),
            );
        }

        if (apply_doc_patch_cas(doc, ops, room_tx_id).await?).is_ok() {
            return Ok(());
        }
    }
    Err(PortError::new(
        PortErrorKind::Conflict,
        "init session doc conflicted after CAS retries",
    ))
}

pub(super) fn resolve_active_turn_id_for_cancel(
    root_val: &Value,
    roost_turns: &[RawRoostTurn],
    meta_fields: &BTreeMap<String, Value>,
    roost_opts: &RoostProjectionOptions,
) -> Option<String> {
    if let Some(history) = root_val.get("history").and_then(Value::as_array) {
        for entry in history.iter().rev() {
            if entry.get("role").and_then(Value::as_str) == Some("assistant")
                && history_entry_in_flight(entry)
                && !is_linked_user_turn_canceled(history, entry)
                && let Some(id) = trimmed_str(entry.get("id"))
            {
                return Some(id);
            }
        }
    }
    if !roost_turns.is_empty() {
        let entries = reconstruct_roost_entries_with_options(roost_turns, roost_opts);
        for payload in entries.iter().rev() {
            if payload.get("role").and_then(Value::as_str) == Some("assistant")
                && history_entry_in_flight(payload)
                && !is_linked_user_turn_canceled(&entries, payload)
                && let Some(id) = trimmed_str(payload.get("id"))
            {
                return Some(id);
            }
        }
    }
    trimmed_str(meta_fields.get("latestUserMsgId"))
}

/// Builds a selected outcome; question answers go where the request's provider reads
/// them (`createAskUserQuestionPermissionOutcome`): Core `_meta.lody.elicitation`,
/// Codex `_meta.codex.requestUserInput` (each answer a list), else Claude
/// `_meta.claudeCode.askUserQuestion`.
pub(super) fn build_permission_outcome(
    option_id: &str,
    answers: Option<&Value>,
    request_meta: Option<&Value>,
) -> Value {
    let mut outcome = json!({ "outcome": "selected", "optionId": option_id });
    let Some(answers) = answers.filter(|a| a.as_object().is_some_and(|m| !m.is_empty())) else {
        return outcome;
    };
    let meta = request_meta.unwrap_or(&Value::Null);
    let lody_elicitation = meta.pointer("/lody/elicitation");
    let is_lody = lody_elicitation.is_some_and(|e| e.get("version") == Some(&json!(1)));
    let is_codex = !is_lody
        && meta.get("claudeCode").is_none()
        && meta.pointer("/codex/requestUserInput").is_some();
    outcome["_meta"] = if is_lody {
        json!({ "lody": { "elicitation": { "version": 1, "answers": answers } } })
    } else if is_codex {
        let wrapped: Map<String, Value> = answers
            .as_object()
            .into_iter()
            .flatten()
            .map(|(k, v)| {
                let list = if v.is_array() { v.clone() } else { json!([v]) };
                (k.clone(), json!({ "answers": list }))
            })
            .collect();
        json!({ "codex": { "requestUserInput": { "answers": wrapped } } })
    } else {
        json!({ "claudeCode": { "askUserQuestion": { "answers": answers } } })
    };
    outcome
}

pub(super) fn same_permission_outcome(a: &Value, b: &Value) -> bool {
    a.get("outcome") == b.get("outcome")
        && a.get("optionId") == b.get("optionId")
        && a.get("answers") == b.get("answers")
        && a.get("_meta") == b.get("_meta")
}

/// Reads the daemon-owned `steerTurnStatuses[input_id]` value from `:meta`
/// (`'pending' | 'processing' | 'handled' | 'failed' | 'canceled' | 'delivery_unknown'`).
pub(super) fn meta_steer_turn_status<'a>(
    meta_fields: &'a BTreeMap<String, Value>,
    input_id: &str,
) -> Option<&'a str> {
    meta_fields
        .get("steerTurnStatuses")
        .and_then(Value::as_object)
        .and_then(|m| m.get(input_id))
        .and_then(Value::as_str)
}

/// Returns `true` when `:meta` already marks `input_id` retired/terminal for `retryPendingInput`.
pub(super) fn meta_fields_retire_retry_input(
    meta_fields: &BTreeMap<String, Value>,
    input_id: &str,
) -> bool {
    trimmed_str(meta_fields.get("lastHandledUserMsgId")).as_deref() == Some(input_id)
        || trimmed_str(meta_fields.get("settledActivationUserMsgId")).as_deref() == Some(input_id)
        || trimmed_str(meta_fields.get("lastCanceledTurn")).as_deref() == Some(input_id)
        || trimmed_str(meta_fields.get("lastFailedUserMsgId")).as_deref() == Some(input_id)
        || matches!(
            meta_steer_turn_status(meta_fields, input_id),
            Some("handled" | "canceled" | "cancelled" | "failed")
        )
}

/// Classifies a turn absent from history/Roost and `mq` against fresh `:meta` bookkeeping so
/// already-handled, processing, recovery-owned, or `delivery_unknown` turns never degrade to `NotSaved`.
pub(super) fn classify_missing_retry_input_from_meta(
    meta_fields: &BTreeMap<String, Value>,
    input_id: &str,
) -> Option<RetryPendingInputState> {
    if meta_fields_retire_retry_input(meta_fields, input_id) {
        return Some(RetryPendingInputState::Settled);
    }
    let steer_st = meta_steer_turn_status(meta_fields, input_id);
    if trimmed_str(meta_fields.get("processingUserMsgId")).as_deref() == Some(input_id)
        || matches!(steer_st, Some("processing" | "pending"))
    {
        return Some(RetryPendingInputState::Accepted);
    }
    if steer_st == Some("delivery_unknown") {
        return Some(RetryPendingInputState::Pending);
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    // Each agent reads question answers only from its own namespace; answers anywhere
    // else are silently ignored and the agent sees an unanswered question.
    #[test]
    fn question_answers_land_where_the_requesting_agent_reads_them() {
        let answers = json!({ "Which?": "A" });
        let lody = json!({ "lody": { "elicitation": { "version": 1, "questions": [] } } });
        let codex = json!({ "codex": { "requestUserInput": { "questions": [] } } });
        let claude = json!({ "claudeCode": { "askUserQuestion": { "questions": [] } } });

        let out = build_permission_outcome("allow", Some(&answers), Some(&lody));
        assert_eq!(out["_meta"]["lody"]["elicitation"]["answers"], answers);
        assert_eq!(out["_meta"]["lody"]["elicitation"]["version"], 1);
        let out = build_permission_outcome("allow", Some(&answers), Some(&codex));
        assert_eq!(
            out["_meta"]["codex"]["requestUserInput"]["answers"]["Which?"]["answers"],
            json!(["A"])
        );
        let out = build_permission_outcome("allow", Some(&answers), Some(&claude));
        assert_eq!(
            out["_meta"]["claudeCode"]["askUserQuestion"]["answers"],
            answers
        );
        assert!(
            out.get("answers").is_none(),
            "answers never sit at the top level"
        );

        let plain = build_permission_outcome("allow", None, Some(&claude));
        assert_eq!(plain, json!({ "outcome": "selected", "optionId": "allow" }));
    }
}
