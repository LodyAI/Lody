//! Helper functions extracted from `rpc/turns.rs` to keep both files well under the
//! 3000-line architecture ceiling (`REQ-WRITE-23`) and share quota resolution across
//! `checkTurnQuota`, `sendTurn`, and `editSession(Send)` (`REQ-CONS-02`).

use std::collections::BTreeMap;

use lody_mobile_projection::roost_history::{
    RawRoostTurn, RoostProjectionOptions, reconstruct_roost_entries_with_options,
};
use lody_mobile_projection::{
    BillingEntitlement, ClearableString, CreateSessionRejectReason, CreateSessionResult, FlockRow,
    ManageMessageQueueParams, ManageMessageQueueResultState, MessageReference, QuotaReason,
    RetryPendingInputState, SendTurnParams, append_message_quotes, apply_run_config_options,
    build_queue_task_preview, check_turn_quota_reason, doc_fields_from_meta, mq_item_matches_id,
    mq_item_turn_id, normalize_and_validate_attachments, validate_config_option_values,
};
use lody_ports::{
    PortError, PortErrorKind, PortResult, SessionId, WorkspaceId, WorkspaceSecurityMode,
};
use loro_repo_client::loro_repo_types::repo_meta::set_doc_meta_field;
use serde_json::{Map, Value, json};

use super::steer::push_map_entry_set_op;
use super::{
    S3_S4_CAS_RETRIES, apply_doc_patch_cas, batch_session_meta_cas, encode_result,
    load_session_meta_fields_cas, read_session_doc_root, trimmed_str,
};
use crate::e2ee_runtime::SIGN_MEMBER_TURN;
use crate::rooms::{session_doc_id, wire_value_from_json};
use crate::runtime::LodyClientRuntime;

/// Evaluates turn-send billing admission across `checkTurnQuota`, `sendTurn`,
/// and `editSession(Send)`:
/// - `checkout_pending == true` rejects immediately with `WorkspacePaymentRequired`.
/// - Free and paid workspaces have no per-session turn limit and are allowed in O(1).
pub(super) fn resolve_turn_quota_reason(
    entitlement: Option<&BillingEntitlement>,
) -> Option<QuotaReason> {
    check_turn_quota_reason(entitlement, None)
}

pub(crate) fn build_turn_input_config(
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

    let blocks =
        lody_mobile_projection::input_blocks(composed_text, spans, attachments.iter().cloned());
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
pub(super) fn apply_full_run_config(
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

/// A guide that lost its original target can follow ordinary pre-submit
/// routing. Hydration must never retarget it to the next running assistant.
pub(super) fn guide_target(
    request: &SendTurnParams,
    doc: Option<&Value>,
    roost_turns: &[RawRoostTurn],
    options: &RoostProjectionOptions,
) -> Option<String> {
    if request.guide != Some(true) {
        return None;
    }
    find_active_assistant_turn_id(doc, roost_turns, options).filter(|active| {
        request
            .steer_target
            .as_ref()
            .is_none_or(|selected| selected == active)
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
        .find(|entry| entry.get("role").unwrap_or(&serde_json::Value::Null) == "assistant")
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
            let [p0, p1, p2] = path.as_slice() else {
                return None;
            };
            (op.get("op")?.as_str()? == "set" && p0 == "mq" && p2 == "acpSessionConfig")
                .then(|| {
                    Some((
                        usize::try_from(p1.as_u64()?).ok()?,
                        op.get("value")?.clone(),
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

/// Marks all unpaused legacy `mq` items in `session-<sid>` doc with `paused = true` via CAS.
/// Returns `Ok(Some(updated_root))` when any row changed, or `Ok(None)` when no unpaused rows
/// exist (zero writes on empty or already-paused queues).
pub(crate) async fn pause_unpaused_mq_items_doc_cas(
    doc: &loro_repo_client::DocHandle,
    mode: loro_repo_client::ReadMode,
) -> PortResult<Option<Value>> {
    for _attempt in 0..S3_S4_CAS_RETRIES {
        let (room_tx_id, root_val) = read_session_doc_root(doc, mode).await?;
        let mq = root_val
            .get("mq")
            .and_then(Value::as_array)
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        let ops: Vec<Value> = mq
            .iter()
            .enumerate()
            .filter(|(_, item)| {
                item.is_object() && item.get("paused").and_then(Value::as_bool) != Some(true)
            })
            .map(|(idx, _)| {
                json!({
                    "op": "set",
                    "path": ["mq", idx, "paused"],
                    "value": true,
                })
            })
            .collect();
        if ops.is_empty() {
            return Ok(None);
        }
        if (apply_doc_patch_cas(doc, ops, room_tx_id).await?).is_ok() {
            let (_, fresh) =
                read_session_doc_root(doc, loro_repo_client::ReadMode::LocalOnly).await?;
            return Ok(Some(fresh));
        }
    }
    Err(PortError::new(
        PortErrorKind::Conflict,
        "pause_unpaused_mq_items_doc_cas conflicted after CAS retries",
    ))
}

pub(crate) async fn append_mq_turn_doc_cas(
    doc: &loro_repo_client::DocHandle,
    mode: loro_repo_client::ReadMode,
    turn_id: &str,
    user_id: &str,
    mq_item: &Value,
) -> PortResult<(Value, bool, bool, bool)> {
    for _attempt in 0..S3_S4_CAS_RETRIES {
        let (room_tx_id, root_val) = read_session_doc_root(doc, mode).await?;
        if super::owned_input::offered(&root_val, turn_id) {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "input_owner_changed",
            ));
        }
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

pub(crate) async fn publish_send_meta_cas(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    ns: &loro_repo_client::Namespace,
    sid: &SessionId,
    turn_id: &str,
    now_ms: u64,
    set_latest_pointer: bool,
) -> PortResult<()> {
    let doc_id = session_doc_id(sid);
    for _attempt in 0..S3_S4_CAS_RETRIES {
        let (room_tx_id, fields) = load_session_meta_fields_cas(runtime, ws, sid).await?;
        let prev_updated = fields
            .get("messageQueueUpdatedAt")
            .and_then(Value::as_u64)
            .unwrap_or(0);
        let next_updated = prev_updated.max(now_ms);
        let prev_activity = fields
            .get("lastUserActivityAt")
            .and_then(Value::as_u64)
            .unwrap_or(0);
        let next_activity = prev_activity.max(now_ms);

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
        if set_latest_pointer {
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

pub(super) fn apply_queue_edit(
    parsed: &ManageMessageQueueParams,
    cfg: &mut Map<String, Value>,
    replace_blocks: bool,
) -> PortResult<String> {
    let ManageMessageQueueParams::Save {
        text,
        quotes,
        retained_ids,
        attachment_blocks,
        attachments,
        config_changed,
        model_id,
        mode_id,
        reasoning_effort,
        reasoning_effort_config_id,
        fast_mode,
        speed_tier,
        plan_mode,
        config_option_values,
        ..
    } = parsed
    else {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "expected queue edit",
        ));
    };
    let invalid = |code: &'static str| PortError::new(PortErrorKind::InvalidInput, code);
    if let Some(opts) = config_option_values {
        validate_config_option_values(opts).map_err(invalid)?;
    }
    if text.trim().chars().count() > 32_000 {
        return Err(invalid("invalid_message"));
    }
    let added = normalize_and_validate_attachments(
        attachment_blocks.as_deref(),
        attachments.as_deref(),
        None,
        None,
    )
    .map_err(invalid)?;
    let mut original = match cfg.remove("inputBlocks") {
        Some(Value::Array(blocks)) => blocks,
        _ => Vec::new(),
    };
    original.retain(|block| {
        block.is_object() && block.get("type").unwrap_or(&serde_json::Value::Null) != "text"
    });
    let mut files = if let Some(ids) = retained_ids {
        // The editor orders its selection. Take each source once, even across ID aliases.
        let mut selected = Vec::with_capacity(ids.len());
        for id in ids {
            let block = id
                .strip_prefix("kept:")
                .or_else(|| id.strip_prefix("original:"))
                .and_then(|raw| raw.parse::<usize>().ok())
                .and_then(|idx| original.get_mut(idx))
                .filter(|block| !block.is_null())
                .ok_or_else(|| invalid("invalid_attachment"))?;
            selected.push(block.take());
        }
        selected
    } else if replace_blocks && attachment_blocks.is_some() {
        Vec::new()
    } else {
        original
    };
    files.extend(added);
    for file in &mut files {
        lody_mobile_projection::strip_null_optional_attachment_keys(file);
    }
    lody_mobile_projection::check_attachment_limits(&files).map_err(invalid)?;
    let (prompt, spans) = append_message_quotes(
        text.trim(),
        Vec::new(),
        quotes.as_deref().unwrap_or_default(),
    );
    if prompt.is_empty() && files.is_empty() {
        return Err(invalid("empty_message"));
    }
    let task = build_queue_task_preview(&prompt, &files);
    let blocks = lody_mobile_projection::input_blocks(&prompt, &spans, files);
    cfg.insert("prompt".to_string(), Value::String(prompt));
    cfg.insert("inputBlocks".to_string(), Value::Array(blocks));
    if *config_changed != Some(false) {
        apply_full_run_config(
            cfg,
            model_id.as_ref(),
            mode_id.as_deref(),
            reasoning_effort.as_ref(),
            reasoning_effort_config_id.as_deref(),
            *fast_mode,
            speed_tier.as_deref(),
            *plan_mode,
            config_option_values.as_ref(),
        );
    }
    Ok(task)
}

pub(super) fn edited_queue_body(
    parsed: &ManageMessageQueueParams,
    existing: &Value,
) -> PortResult<lody_ports::input_queue::QueueBody> {
    let mut cfg = existing
        .get("acpSessionConfig")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let task = apply_queue_edit(parsed, &mut cfg, true)?;
    if let ManageMessageQueueParams::Save {
        agent_role_id: Some(role),
        config_changed,
        ..
    } = parsed
        && *config_changed != Some(false)
    {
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
    Ok(lody_ports::input_queue::QueueBody {
        task,
        acp_session_config: Value::Object(cfg),
        user_name: existing
            .get("userName")
            .and_then(serde_json::Value::as_str)
            .map(String::from),
    })
}

pub(super) fn queue_remove_ops(idx: usize, mq: &[Value], root: &Value) -> Vec<Value> {
    let mut ops = vec![json!({
        "op": "arr_splice", "path": ["mq"], "at": idx, "del": 1, "items": []
    })];
    if root
        .get("meta")
        .and_then(|v| v.get("queuePaused"))
        .unwrap_or(&serde_json::Value::Null)
        == true
        && !mq.iter().enumerate().any(|(i, item)| {
            i != idx && item.get("paused").unwrap_or(&serde_json::Value::Null) == true
        })
    {
        ops.push(json!({"op":"set", "path":["meta","queuePaused"], "value":false}));
    }
    ops
}

pub(super) fn queue_order_ops(
    mq: &[Value],
    ordered_ids: &[String],
    matches: impl Fn(&Value, usize, &str) -> bool,
) -> Vec<Value> {
    // IDs are resolved against the initial list. Moves refer to its evolving positions.
    let mut order: Vec<_> = (0..mq.len()).collect();
    let mut used = vec![false; mq.len()];
    let mut ops = Vec::new();
    let mut to = 0;
    for id in ordered_ids {
        let Some(from) = order
            .iter()
            .position(|&idx| mq.get(idx).is_some_and(|item| matches(item, idx, id)))
        else {
            continue;
        };
        let Some(&orig_idx) = order.get(from) else {
            continue;
        };
        let Some(slot) = used.get_mut(orig_idx) else {
            continue;
        };
        if std::mem::replace(slot, true) {
            continue;
        }
        if from != to {
            ops.push(json!({"op":"move", "from":["mq",from], "to":["mq",to]}));
            if from < order.len() {
                let idx = order.remove(from);
                order.insert(to.min(order.len()), idx);
            }
        }
        to = to.saturating_add(1);
    }
    ops
}

pub(super) fn queue_edit_ops(idx: usize, started_at: Option<u64>) -> [Value; 2] {
    [
        json!({"op":"set", "path":["mq",idx,"isEditing"], "value":started_at.is_some()}),
        match started_at {
            Some(at) => json!({"op":"set", "path":["mq",idx,"editingStartedAt"], "value":at}),
            None => json!({"op":"unset", "path":["mq",idx,"editingStartedAt"]}),
        },
    ]
}

pub(super) fn queue_save_ops(idx: usize, task: &str, config: &Value) -> Vec<Value> {
    let mut ops = vec![
        json!({"op":"set", "path":["mq",idx,"task"], "value":task}),
        json!({"op":"set", "path":["mq",idx,"acpSessionConfig"], "value":config}),
    ];
    ops.extend(queue_edit_ops(idx, None));
    ops
}

pub(super) fn plan_mq_mutation(
    parsed: &ManageMessageQueueParams,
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
            let ops = queue_remove_ops(idx, mq, root_val);
            Ok((ops, ManageMessageQueueResultState::Ok, None, None))
        }
        ManageMessageQueueParams::Reorder { ordered_ids, .. } => {
            let ops = queue_order_ops(mq, ordered_ids, mq_item_matches_id);
            Ok((ops, ManageMessageQueueResultState::Ok, None, None))
        }
        ManageMessageQueueParams::Lock { item_id, .. } => {
            let Some(idx) = find_idx(item_id) else {
                return Ok((vec![], ManageMessageQueueResultState::Gone, None, None));
            };
            Ok((
                queue_edit_ops(idx, Some(now_ms)).to_vec(),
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
                queue_edit_ops(idx, None).to_vec(),
                ManageMessageQueueResultState::Ok,
                None,
                None,
            ))
        }
        ManageMessageQueueParams::Save { item_id, .. } => {
            let Some(existing) = find_idx(item_id).and_then(|idx| mq.get(idx).map(|e| (idx, e)))
            else {
                return Ok((vec![], ManageMessageQueueResultState::Gone, None, None));
            };
            let (idx, existing) = existing;
            let body = edited_queue_body(parsed, existing)?;
            Ok((
                queue_save_ops(idx, &body.task, &body.acp_session_config),
                ManageMessageQueueResultState::Ok,
                None,
                None,
            ))
        }
        ManageMessageQueueParams::Send { item_id, .. } => {
            let Some(idx) = find_idx(item_id) else {
                return Ok((vec![], ManageMessageQueueResultState::Gone, None, None));
            };
            let turn_id = mq.get(idx).and_then(mq_item_turn_id).map(ToOwned::to_owned);
            let mut ops = vec![json!({"op":"set", "path":["mq",idx,"paused"], "value":false})];
            ops.extend(queue_edit_ops(idx, None));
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
    }
}

pub(crate) fn resolve_agent_identity(
    rows: &[FlockRow],
    machine_id: &str,
    agent_config_id: &str,
) -> Option<(String, String)> {
    // Match creationOptions: current machine flocks store one keyed row per provider.
    // Omitting either field makes the daemon interpret a custom session as builtin/codex.
    let fields;
    let config = if let Some(row) = rows.iter().find(|row| {
        matches!(row.key.as_slice(), [k0, k1] if k0 == "agentConfig" && k1 == agent_config_id)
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

pub(crate) fn resolve_project_object(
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

pub(crate) async fn init_new_session_doc_cas(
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
    let meta_val = if is_lody {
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
    if let Some(obj) = outcome.as_object_mut() {
        obj.insert("_meta".to_owned(), meta_val);
    }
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

pub(super) fn create_rejected(
    method: &str,
    reason: Option<CreateSessionRejectReason>,
) -> PortResult<Value> {
    encode_result(method, CreateSessionResult::Rejected { reason })
}

pub(super) fn map_pre_meta_create_err(
    method: &str,
    err: &PortError,
    transient_reason: CreateSessionRejectReason,
) -> PortResult<Value> {
    let transient = matches!(
        err.kind,
        PortErrorKind::Unavailable | PortErrorKind::Timeout
    );
    create_rejected(method, transient.then_some(transient_reason))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_guide_cannot_cross_turns_during_loro_or_roost_hydration() {
        let request: SendTurnParams = serde_json::from_value(json!({
            "sessionId":"s","id":"guide-b","guide":true,"steerTarget":"a","text":"steer"
        }))
        .unwrap();
        let opts = RoostProjectionOptions::default();
        for id in ["a", "newer"] {
            let entry = json!({"role":"assistant","id":id,"timestamp":"2026-12-18T00:00:00Z",
                "status":"streaming","finished":false,"items":[]});
            let request_target = (id == "a").then(|| "a".to_string());
            let doc = json!({"history":[entry]});
            assert_eq!(
                guide_target(&request, Some(&doc), &[], &opts),
                request_target
            );
            let roost:RawRoostTurn=serde_json::from_value(json!({
                "turnId":"d".repeat(32),"ownerHex":"d".repeat(64),
                "content":{"lodyHistory":{"version":"1","kind":"message","businessId":id,"segmentId":"primary"},"content":entry}
            })).unwrap();
            assert_eq!(
                guide_target(&request, None, &[roost], &opts),
                request_target
            );
        }
    }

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
