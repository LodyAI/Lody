//! Helper functions extracted from `rpc/turns.rs` to keep both files well under the
//! 3000-line architecture ceiling (`REQ-WRITE-23`) and share quota resolution across
//! `checkTurnQuota`, `sendTurn`, and `editSession(Send)` (`REQ-CONS-02`).

use std::collections::{BTreeMap, HashSet};

use lody_mobile_projection::roost_history::{
    RawRoostTurn, RoostProjectionOptions, reconstruct_roost_entries_with_options,
};
use lody_mobile_projection::{
    BillingEntitlement, ClearableString, CreateSessionRejectReason, FlockRow,
    ManageMessageQueueParams, ManageMessageQueueResult, ManageMessageQueueResultState,
    MessageReference, QuotaReason, SendTurnParams, append_message_quotes, apply_run_config_options,
    build_queue_task_preview, check_turn_quota_reason, count_billable_turns, doc_fields_from_meta,
    mq_item_matches_id, mq_item_turn_id, normalize_and_validate_attachments,
    validate_config_option_values,
};
use lody_ports::{
    PortError, PortErrorKind, PortResult, SessionId, WorkspaceId, WorkspaceSecurityMode,
};
use loro_repo_client::loro_repo_types::repo_meta::set_doc_meta_field;
use loro_repo_client::loro_repo_types::{RepoError, RoomKey};
use loro_repo_client::{ClientError, Namespace, ReadMode};
use serde_json::{Map, Value, json};

use super::roost_access::{
    assert_roost_write_allowed, canonical_e2ee_prefix_reason, canonicalize_forbidden_code,
    check_mid_call_local_write_block_reason, count_roost_billable_user_turns, is_roost_session,
    pregate_workspace_write, read_session_doc_root_strict, resolve_canonical_forbidden_reason,
    resolve_e2ee_and_role_block_reason, resolve_terminal_receive_halted_reason, roost_read_sync,
};
use super::roost_ops::{
    ROOST_RECOVERY_PULL_TIMEOUT_MS, map_roost_read_error, pull_room_strict_bounded,
};
use super::roost_write::{
    RoostSendExistingTurn, inspect_roost_existing_user_turn_for_send, meta_turn_delivery_unknown,
    meta_turn_settled_exact, user_turn_status_settled_or_in_progress,
};
use super::steer::push_map_entry_set_op;
use super::{
    S3_S4_CAS_RETRIES, apply_doc_patch_cas, batch_session_meta_cas, encode_result,
    load_session_meta_fields_cas, read_session_doc_root, trimmed_str,
};
use crate::e2ee_runtime::SIGN_MEMBER_TURN;
use crate::error::map_client_err;
use crate::rooms::{
    flock_key, json_from_wire_value, session_doc_id, wire_value_from_json, workspace_flock_id,
};
use crate::runtime::LodyClientRuntime;
use crate::session_sync::WorkspaceSessionCoordinator;

/// Maps cold hydration / pre-write transient pull failures to `"session_not_ready"` so
/// iOS `OutboxDispatcher.swift` auto-retries them while preserving canonical `Forbidden` codes
/// (`workspace_read_only`, `e2ee_*`) (`REQ-WRITE-01`).
fn map_cold_send_not_sent_reason(err: PortError) -> String {
    match err.kind {
        PortErrorKind::Unavailable | PortErrorKind::Timeout => "session_not_ready".to_string(),
        PortErrorKind::Forbidden => {
            if let Some(reason) = canonical_e2ee_prefix_reason(&err.message) {
                reason.to_string()
            } else {
                canonicalize_forbidden_code(&err.message, false)
            }
        }
        PortErrorKind::CapabilityUnavailable => match err.message.trim() {
            "roost_input_unsupported" => "roost_input_unsupported".to_string(),
            _ => "session_not_ready".to_string(),
        },
        _ => match err.message.trim() {
            "roost_input_unsupported"
            | "workspace_read_only"
            | "e2ee_upgrade_required"
            | "e2ee_device_revoked"
            | "e2ee_workspace_locked"
            | "e2ee_sealing_held"
            | "session_not_ready"
            | "metadata_not_ready"
            | "free_session_turn_limit_reached"
            | "workspace_payment_required" => err.message.trim().to_string(),
            _ => "session_not_ready".to_string(),
        },
    }
}

/// Resolves pre-write `sendTurn` errors to canonical `SendTurnResult::NotSent` reasons while
/// consulting live E2EE custody state and post-`.await` `ReceiveHalted` / `ReadOnlyRole` state
/// so mid-send transitions are never degraded to `"forbidden"` or retryable `"session_not_ready"`
/// (`REQ-E2EE-25`, `REQ-WRITE-01`, `#543` P1-3).
pub(crate) async fn resolve_cold_send_not_sent_reason(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    err: PortError,
) -> String {
    let prefix_src = (err.kind == PortErrorKind::Forbidden).then_some(err.message.as_str());
    if let Some(reason) = resolve_e2ee_and_role_block_reason(runtime, ws, prefix_src).await {
        return reason;
    }
    map_cold_send_not_sent_reason(err)
}

/// Resolves a structured `manageMessageQueue` `Forbidden` failure via
/// `resolve_canonical_forbidden_reason` and encodes `Unknown` (when a prior durable write occurred)
/// or `Rejected`.
pub(super) async fn encode_mq_forbidden(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    raw_msg: &str,
    unknown: bool,
) -> PortResult<Value> {
    let reason = resolve_canonical_forbidden_reason(runtime, ws, raw_msg, false).await;
    encode_result(
        "manageMessageQueue",
        ManageMessageQueueResult {
            state: if unknown {
                ManageMessageQueueResultState::Unknown
            } else {
                ManageMessageQueueResultState::Rejected
            },
            reason: Some(reason),
        },
    )
}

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
    // A terminal newer assistant supersedes any older abandoned entry.
    entries
        .iter()
        .rev()
        .find(|entry| entry["role"] == "assistant")
        .filter(|entry| history_entry_in_flight(entry))
        .and_then(|entry| trimmed_str(entry.get("id")))
}

/// A user turn the agent has not finished with, or an assistant turn still running.
pub(super) fn history_entry_in_flight(entry: &Value) -> bool {
    let role = entry.get("role").and_then(Value::as_str);
    let st = entry.get("status").and_then(Value::as_str);
    (role == Some("user") && matches!(st, Some("pending" | "processing" | "seen")))
        || (role == Some("assistant")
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
/// Fails closed on `WorkspaceSecurityMode::Unknown`, missing `e2eeIntent`, and mid-call
/// E2EE custody transitions (`REQ-WRITE-01`, `INV-1`, `INV-2`).
pub(super) async fn sign_member_turn(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    target_machine_id: &str,
    sid: &SessionId,
    turn_id: &str,
    input_config: &Value,
) -> PortResult<Option<String>> {
    match runtime.e2ee_engine().workspace_security_mode(ws) {
        WorkspaceSecurityMode::Plaintext => return Ok(None),
        WorkspaceSecurityMode::Unknown => {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "e2ee_workspace_locked",
            ));
        }
        WorkspaceSecurityMode::Encrypted { .. } => {}
    }
    let reply = match runtime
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
        .await
    {
        Ok(reply) => reply,
        Err(err) if err.kind == PortErrorKind::InvalidInput => return Err(err),
        Err(err) => {
            if let Some(reason) =
                resolve_e2ee_and_role_block_reason(runtime, ws, Some(&err.message)).await
            {
                return Err(PortError::new(PortErrorKind::Forbidden, reason));
            }
            if err.kind == PortErrorKind::Forbidden {
                let canonical = canonicalize_forbidden_code(&err.message, false);
                return Err(PortError::new(PortErrorKind::Forbidden, canonical));
            }
            return Err(err);
        }
    };
    match trimmed_str(reply.get("e2eeIntent")) {
        Some(intent) => Ok(Some(intent)),
        None => Err(PortError::new(
            PortErrorKind::Forbidden,
            "e2ee_workspace_locked",
        )),
    }
}

/// Re-signs queued inputs whose configuration a `save` rewrites, binding to
/// `effective_turn_id_override` when a burned primary rotated the turn ID (`REQ-WRITE-07`, `REQ-WRITE-10`).
pub(super) async fn sign_saved_queue_input(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    sid: &SessionId,
    mq: &[Value],
    effective_turn_id_override: Option<&str>,
    ops: &mut Vec<Value>,
) -> PortResult<()> {
    match runtime.e2ee_engine().workspace_security_mode(ws) {
        WorkspaceSecurityMode::Plaintext => return Ok(()),
        WorkspaceSecurityMode::Unknown => {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "e2ee_workspace_locked",
            ));
        }
        WorkspaceSecurityMode::Encrypted { .. } => {}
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
        let Some(turn_id) =
            effective_turn_id_override.or_else(|| mq.get(idx).and_then(mq_item_turn_id))
        else {
            continue;
        };
        let Some(intent) = sign_member_turn(runtime, ws, &machine_id, sid, turn_id, &cfg).await?
        else {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "e2ee_workspace_locked",
            ));
        };
        ops.push(json!({ "op": "set", "path": ["mq", idx, "e2eeIntent"], "value": intent }));
    }
    Ok(())
}

/// Pre-send duplicate-ID classification for Loro `sendTurn` (`INV-6` symmetry with Roost).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum LoroSendExistingTurn {
    /// Absent from Loro `history` and not settled in `:meta` — proceed normally.
    Proceed,
    /// Already present & settled/superseded/processing/seen in Loro `history` (or settled in `:meta`)
    /// — short-circuit with 0 `:s:<sid>`/`:meta` writes and 0 RPCs, returning
    /// `Accepted { id, rpc_accepted: Some(false) }`.
    AlreadySettledOrSuperseded,
    /// Already present in Loro `history` with `status == "delivery_unknown"` — fail closed with
    /// 0 writes and 0 RPCs, returning `Unknown { id, reason: Some("steer_outcome_unknown") }`.
    AlreadyDeliveryUnknown,
    /// Already present in Loro `history` as active non-superseded `"pending"` (or unset status) —
    /// skip `active_target` (`guide` bypass) and force `is_queued = false`.
    AlreadyInHistoryActive,
    /// Already present in Loro `history` as active non-superseded `"pending_apply"` — only route
    /// to `send_loro_guide_turn` when `guide == Some(true)` with an active target; otherwise
    /// promote `pending_apply -> pending` without appending to `mq`.
    AlreadyInHistoryPendingApply,
}

fn loro_turn_in_doc_pos(session_root: &Value, turn_id: &str) -> Option<(bool, usize)> {
    let history = session_root
        .get("history")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    if let Some(pos) = history.iter().rposition(|entry| {
        entry.get("role").and_then(Value::as_str) == Some("user")
            && entry.get("id").and_then(Value::as_str) == Some(turn_id)
    }) {
        return Some((false, pos));
    }
    let mq = session_root
        .get("mq")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    mq.iter()
        .enumerate()
        .find(|(idx, item)| mq_item_matches_id(item, *idx, turn_id))
        .map(|(idx, _)| (true, idx))
}

/// Returns `true` when `:meta.latestUserMsgId` names a turn strictly later than `turn_id`
/// in Loro order (`history` indices precede `mq` indices, and higher indices are strictly later).
pub(super) fn loro_meta_latest_strictly_later(
    session_root: &Value,
    meta_fields: &BTreeMap<String, Value>,
    turn_id: &str,
) -> bool {
    let Some(latest) =
        trimmed_str(meta_fields.get("latestUserMsgId")).filter(|latest| latest != turn_id)
    else {
        return false;
    };
    let Some(turn_pos) = loro_turn_in_doc_pos(session_root, turn_id) else {
        return false;
    };
    loro_turn_in_doc_pos(session_root, &latest).is_some_and(|latest_pos| latest_pos > turn_pos)
}

/// Symmetric Loro duplicate-ID pre-inspection executed BEFORE `active_target` (`INV-6`).
pub(super) fn inspect_loro_existing_user_turn_for_send(
    session_root: &Value,
    meta_fields: &BTreeMap<String, Value>,
    turn_id: &str,
) -> LoroSendExistingTurn {
    let meta_settled = meta_turn_settled_exact(meta_fields, turn_id);
    let meta_delivery_unknown = meta_turn_delivery_unknown(meta_fields, turn_id);
    let history = session_root
        .get("history")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    let Some(pos) = history.iter().rposition(|entry| {
        entry.get("role").and_then(Value::as_str) == Some("user")
            && entry.get("id").and_then(Value::as_str) == Some(turn_id)
    }) else {
        if meta_settled {
            return LoroSendExistingTurn::AlreadySettledOrSuperseded;
        }
        if meta_delivery_unknown {
            return LoroSendExistingTurn::AlreadyDeliveryUnknown;
        }
        return LoroSendExistingTurn::Proceed;
    };
    let status = history[pos]
        .get("status")
        .and_then(Value::as_str)
        .unwrap_or("");
    if meta_settled
        || user_turn_status_settled_or_in_progress(status)
        || history_entry_has_assistant_reply(history, turn_id)
    {
        return LoroSendExistingTurn::AlreadySettledOrSuperseded;
    }
    if meta_delivery_unknown || status == "delivery_unknown" {
        return LoroSendExistingTurn::AlreadyDeliveryUnknown;
    }
    if status == "pending_apply" {
        return LoroSendExistingTurn::AlreadyInHistoryPendingApply;
    }
    if history_entry_is_terminal_or_superseded(history, pos, turn_id)
        || loro_meta_latest_strictly_later(session_root, meta_fields, turn_id)
    {
        return LoroSendExistingTurn::AlreadySettledOrSuperseded;
    }
    LoroSendExistingTurn::AlreadyInHistoryActive
}

/// Pre-send duplicate-ID outcome shared across Roost and Loro `sendTurn` (`INV-6`).
pub(super) enum SendTurnPreInspection {
    ShortCircuit(lody_mobile_projection::SendTurnResult),
    Continue {
        roost_confirmed_primary: Option<String>,
        roost_pending_upload_primary: Option<String>,
        roost_is_pending_apply: bool,
        roost_has_primary: bool,
        loro_existing: LoroSendExistingTurn,
        already_in_mq: bool,
    },
}

/// Runs symmetric Roost/Loro duplicate-ID pre-inspection BEFORE `active_target` (`INV-6`).
#[allow(clippy::too_many_arguments)]
pub(super) async fn inspect_send_turn_existing_state(
    runtime: &LodyClientRuntime,
    ns: &Namespace,
    ws: &WorkspaceId,
    sid: &SessionId,
    doc: &loro_repo_client::DocHandle,
    session_coord: &crate::session_sync::WorkspaceSessionCoordinator,
    session_root: &Value,
    meta_fields: &BTreeMap<String, Value>,
    turn_id: &str,
    is_roost: bool,
    has_explicit_turn_id: bool,
    encrypted: bool,
) -> PortResult<SendTurnPreInspection> {
    if !has_explicit_turn_id {
        return Ok(SendTurnPreInspection::Continue {
            roost_confirmed_primary: None,
            roost_pending_upload_primary: None,
            roost_is_pending_apply: false,
            roost_has_primary: false,
            loro_existing: LoroSendExistingTurn::Proceed,
            already_in_mq: false,
        });
    }
    let doc_root = read_session_doc_root(doc, ReadMode::LocalOnly)
        .await
        .map(|(_, r)| r)
        .unwrap_or_else(|_| session_root.clone());
    let already_in_mq = doc_root
        .get("mq")
        .and_then(Value::as_array)
        .is_some_and(|mq| {
            mq.iter()
                .enumerate()
                .any(|(idx, item)| mq_item_matches_id(item, idx, turn_id))
        });
    if is_roost {
        let existing_roost = match inspect_roost_existing_user_turn_for_send(
            runtime,
            ns,
            ws,
            sid,
            turn_id,
            meta_fields,
            session_coord.is_remote_configured(),
            encrypted,
        )
        .await
        {
            Ok(RoostSendExistingTurn::AlreadySettledOrSuperseded) => {
                session_coord.clear_uncertain_input(sid, turn_id);
                return Ok(SendTurnPreInspection::ShortCircuit(
                    lody_mobile_projection::SendTurnResult::Accepted {
                        id: turn_id.to_string(),
                        rpc_accepted: Some(false),
                    },
                ));
            }
            Ok(RoostSendExistingTurn::AlreadyDeliveryUnknown) => {
                return Ok(SendTurnPreInspection::ShortCircuit(
                    lody_mobile_projection::SendTurnResult::Unknown {
                        id: turn_id.to_string(),
                        reason: Some("steer_outcome_unknown".to_string()),
                    },
                ));
            }
            Ok(other) => other,
            Err(err)
                if matches!(
                    err.kind,
                    PortErrorKind::Unavailable | PortErrorKind::Timeout | PortErrorKind::Forbidden
                ) =>
            {
                return Ok(SendTurnPreInspection::ShortCircuit(
                    lody_mobile_projection::SendTurnResult::NotSent {
                        reason: resolve_cold_send_not_sent_reason(runtime, ws, err).await,
                        id: Some(turn_id.to_string()),
                    },
                ));
            }
            Err(err) => return Err(err),
        };
        let (confirmed, pending_upload, is_pending_apply, has_primary) = match existing_roost {
            RoostSendExistingTurn::AlreadyConfirmedActive {
                primary_turn_id,
                is_pending_apply,
            } => (Some(primary_turn_id), None, is_pending_apply, true),
            RoostSendExistingTurn::AlreadyPendingUploadActive {
                primary_turn_id,
                is_pending_apply,
            } => (None, Some(primary_turn_id), is_pending_apply, true),
            _ => (None, None, false, false),
        };
        return Ok(SendTurnPreInspection::Continue {
            roost_confirmed_primary: confirmed,
            roost_pending_upload_primary: pending_upload,
            roost_is_pending_apply: is_pending_apply,
            roost_has_primary: has_primary,
            loro_existing: LoroSendExistingTurn::Proceed,
            already_in_mq,
        });
    }

    match inspect_loro_existing_user_turn_for_send(&doc_root, meta_fields, turn_id) {
        LoroSendExistingTurn::AlreadySettledOrSuperseded => {
            session_coord.clear_uncertain_input(sid, turn_id);
            Ok(SendTurnPreInspection::ShortCircuit(
                lody_mobile_projection::SendTurnResult::Accepted {
                    id: turn_id.to_string(),
                    rpc_accepted: Some(false),
                },
            ))
        }
        LoroSendExistingTurn::AlreadyDeliveryUnknown => Ok(SendTurnPreInspection::ShortCircuit(
            lody_mobile_projection::SendTurnResult::Unknown {
                id: turn_id.to_string(),
                reason: Some("steer_outcome_unknown".to_string()),
            },
        )),
        other => Ok(SendTurnPreInspection::Continue {
            roost_confirmed_primary: None,
            roost_pending_upload_primary: None,
            roost_is_pending_apply: false,
            roost_has_primary: false,
            loro_existing: other,
            already_in_mq,
        }),
    }
}

pub(super) struct AppendMqTurnOutcome {
    pub(super) doc: Value,
    pub(super) had_items_ahead: bool,
    pub(super) had_pending: bool,
    pub(super) already_in_history: bool,
    pub(super) history_terminal_or_superseded: bool,
}

fn history_entry_has_assistant_reply(history: &[Value], turn_id: &str) -> bool {
    history.iter().any(|item| {
        item.get("role").and_then(Value::as_str) == Some("assistant")
            && item.get("userTurnId").and_then(Value::as_str) == Some(turn_id)
    })
}

fn history_entry_is_terminal_or_superseded(history: &[Value], pos: usize, turn_id: &str) -> bool {
    let Some(entry) = history.get(pos) else {
        return false;
    };
    let status = entry.get("status").and_then(Value::as_str).unwrap_or("");
    if user_turn_status_settled_or_in_progress(status)
        || history_entry_has_assistant_reply(history, turn_id)
    {
        return true;
    }
    if matches!(status, "delivery_unknown" | "pending_apply") {
        return false;
    }
    history
        .get(pos.saturating_add(1)..)
        .unwrap_or(&[])
        .iter()
        .any(|later| {
            let role = later.get("role").and_then(Value::as_str);
            role == Some("assistant")
                || (role == Some("user")
                    && later.get("id").and_then(Value::as_str) != Some(turn_id))
        })
}

pub(super) async fn append_mq_turn_doc_cas(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    doc: &loro_repo_client::DocHandle,
    turn_id: &str,
    user_id: &str,
    mq_item: &Value,
) -> PortResult<AppendMqTurnOutcome> {
    for _attempt in 0..S3_S4_CAS_RETRIES {
        let (room_tx_id, root_val) = read_session_doc_root(doc, ReadMode::LocalOnly).await?;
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
        let had_pending = history.iter().any(|entry| {
            entry.get("id").and_then(Value::as_str) != Some(turn_id)
                && history_entry_in_flight(entry)
        });
        let has_receipt = root_val
            .get("humanInputReceipts")
            .and_then(|m| m.get(turn_id))
            .is_some();

        let matching_history_pos = history.iter().rposition(|entry| {
            entry.get("role").and_then(Value::as_str) == Some("user")
                && entry.get("id").and_then(Value::as_str) == Some(turn_id)
        });
        let already_in_history = matching_history_pos.is_some();
        let history_terminal_or_superseded = matching_history_pos
            .is_some_and(|pos| history_entry_is_terminal_or_superseded(history, pos, turn_id));
        let already_in_mq = mq
            .iter()
            .enumerate()
            .any(|(idx, entry)| mq_item_matches_id(entry, idx, turn_id));
        if (already_in_history && history_terminal_or_superseded)
            || ((already_in_mq || already_in_history) && has_receipt)
        {
            return Ok(AppendMqTurnOutcome {
                doc: root_val,
                had_items_ahead: already_in_mq && mq.len() > 1,
                had_pending,
                already_in_history,
                history_terminal_or_superseded,
            });
        }

        let had_items_ahead = if already_in_history && !already_in_mq {
            false
        } else if already_in_mq {
            mq.len() > 1
        } else {
            !mq.is_empty()
        };
        let mut ops = Vec::new();
        if !already_in_mq && !already_in_history {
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
        if let Some(block_reason) = check_mid_call_local_write_block_reason(runtime, ws).await {
            return Err(PortError::new(PortErrorKind::Forbidden, block_reason));
        }
        if (apply_doc_patch_cas(doc, ops, room_tx_id).await?).is_ok() {
            let (_, fresh) = read_session_doc_root(doc, ReadMode::LocalOnly).await?;
            return Ok(AppendMqTurnOutcome {
                doc: fresh,
                had_items_ahead,
                had_pending,
                already_in_history,
                history_terminal_or_superseded,
            });
        }
    }
    Err(PortError::new(
        PortErrorKind::Conflict,
        "mq append conflicted after CAS retries",
    ))
}

/// Strictly monotonically bumps `:meta.messageQueueUpdatedAt` to
/// `max(now_ms, prev_updated + 1)` under CAS so TS daemon `shouldWatchSession`
/// (`messageQueueUpdatedAt > messageQueueCheckedAt`) never stalls under clock skew or same-ms calls.
pub(super) async fn bump_meta_message_queue_updated_at_cas(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    ns: &loro_repo_client::Namespace,
    sid: &SessionId,
    now_ms: u64,
) -> PortResult<()> {
    let doc_id = session_doc_id(sid);
    for _attempt in 0..S3_S4_CAS_RETRIES {
        let (room_tx_id, fields) = load_session_meta_fields_cas(runtime, ws, sid).await?;
        let prev_updated = fields
            .get("messageQueueUpdatedAt")
            .and_then(Value::as_u64)
            .unwrap_or(0);
        let next_updated = now_ms.max(prev_updated.saturating_add(1));
        let ops = vec![set_doc_meta_field(
            &doc_id,
            "messageQueueUpdatedAt",
            wire_value_from_json(&json!(next_updated))?,
        )];
        if let Some(block_reason) = check_mid_call_local_write_block_reason(runtime, ws).await {
            return Err(PortError::new(PortErrorKind::Forbidden, block_reason));
        }
        if (batch_session_meta_cas(ns, room_tx_id, ops).await?).is_ok() {
            return Ok(());
        }
    }
    Err(PortError::new(
        PortErrorKind::Conflict,
        "messageQueueUpdatedAt update conflicted after CAS retries",
    ))
}

/// Monotonically publishes `:meta` pointers on Loro (`INV-6` / `REQ-WRITE-20`, symmetric with
/// `publish_roost_latest_user_msg_cas`), returning `Ok(true)` when `latestUserMsgId` was set to
/// `turn_id` and `Ok(false)` when preserved or skipped.
pub(super) async fn publish_send_meta_cas(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    ns: &loro_repo_client::Namespace,
    sid: &SessionId,
    turn_id: &str,
    now_ms: u64,
    set_latest_pointer: bool,
) -> PortResult<bool> {
    let doc_id = session_doc_id(sid);
    let doc = crate::rooms::session_doc(ns, sid);
    let mut pulled_doc_once = false;
    let mut pulled_for_latest: Option<String> = None;
    let mut pull_failed = false;

    for _attempt in 0..S3_S4_CAS_RETRIES {
        let (room_tx_id, fields) = load_session_meta_fields_cas(runtime, ws, sid).await?;
        let prev_updated = fields
            .get("messageQueueUpdatedAt")
            .and_then(Value::as_u64)
            .unwrap_or(0);
        let next_updated = now_ms.max(prev_updated.saturating_add(1));
        let prev_activity = fields
            .get("lastUserActivityAt")
            .and_then(Value::as_u64)
            .unwrap_or(0);
        let next_activity = prev_activity.max(now_ms);

        let cur_latest = trimmed_str(fields.get("latestUserMsgId"));
        let turn_already_settled_in_meta = meta_turn_settled_exact(&fields, turn_id);
        let should_set_latest = if !set_latest_pointer || turn_already_settled_in_meta {
            false
        } else {
            match cur_latest {
                None => true,
                Some(ref id) if id == turn_id => false,
                Some(other_id) => {
                    let mut doc_root = read_session_doc_root(&doc, ReadMode::LocalOnly)
                        .await
                        .map(|(_, root)| root)
                        .unwrap_or(Value::Null);
                    let missing_locally = loro_turn_in_doc_pos(&doc_root, &other_id).is_none();
                    let mut unverified_missing = false;
                    let cloud_synced =
                        runtime.namespace_has_remote(ws) || runtime.remote_streams_configured();
                    if missing_locally && cloud_synced {
                        if runtime.read_only_offline() {
                            unverified_missing = true;
                        } else if !runtime.namespace_has_remote(ws) {
                            pull_failed = true;
                            unverified_missing = true;
                        } else if !pulled_doc_once {
                            pulled_doc_once = true;
                            pulled_for_latest = Some(other_id.clone());
                            let doc_room = RoomKey::doc(doc_id.clone());
                            match pull_room_strict_bounded(
                                runtime,
                                ns,
                                ws,
                                sid,
                                doc_room,
                                is_encrypted_workspace(runtime, ws),
                                ROOST_RECOVERY_PULL_TIMEOUT_MS,
                                "loro_meta_cas_pull_timeout",
                            )
                            .await
                            {
                                Ok(()) => {
                                    if let Ok((_, refreshed)) =
                                        read_session_doc_root(&doc, ReadMode::LocalOnly).await
                                    {
                                        doc_root = refreshed;
                                    }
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
                            || pulled_for_latest.as_deref() != Some(other_id.as_str())
                        {
                            unverified_missing = true;
                        }
                    }

                    let turn_pos = loro_turn_in_doc_pos(&doc_root, turn_id);
                    let other_pos = loro_turn_in_doc_pos(&doc_root, &other_id);
                    match (turn_pos, other_pos) {
                        (Some(t_pos), Some(o_pos)) => o_pos < t_pos,
                        (None, Some(_)) => false,
                        (_, None) => !unverified_missing && prev_activity <= now_ms,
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
        if let Some(block_reason) = check_mid_call_local_write_block_reason(runtime, ws).await {
            return Err(PortError::new(PortErrorKind::Forbidden, block_reason));
        }
        if (batch_session_meta_cas(ns, room_tx_id, ops).await?).is_ok() {
            return Ok(should_set_latest);
        }
    }
    Err(PortError::new(
        PortErrorKind::Conflict,
        "publish_send_meta_cas conflicted after CAS retries",
    ))
}

/// Returns `true` when best-effort `session/dispatch-turn` should fire for Loro `turn_id`
/// (symmetric with `roost_steer_write.rs` `should_dispatch`).
pub(super) async fn should_dispatch_loro_turn(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    sid: &SessionId,
    turn_id: &str,
    published_latest: bool,
) -> bool {
    if published_latest {
        return true;
    }
    if let Ok((_, fresh_meta)) = load_session_meta_fields_cas(runtime, ws, sid).await {
        trimmed_str(fresh_meta.get("latestUserMsgId")).as_deref() == Some(turn_id)
            && !meta_turn_settled_exact(&fresh_meta, turn_id)
    } else {
        false
    }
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
    /// `original:{n}` or `kept:{n}` ids of the queued item's existing attachments to keep.
    #[serde(default)]
    retained_ids: Option<Vec<String>>,
    #[serde(default)]
    fast_mode: Option<bool>,
    #[serde(default)]
    speed_tier: Option<String>,
    #[serde(default)]
    plan_mode: Option<bool>,
}

/// Validated workspace Agent Role snapshot + optional `memory` binding for `manageMessageQueue(save)`.
#[derive(Debug, Clone, PartialEq)]
pub(super) struct ResolvedRoleForSave {
    pub id: String,
    pub revision: u64,
    pub name: String,
    pub emoji: String,
    pub memory: Option<Value>,
}

/// Context passed into `plan_mq_mutation_with_context` from the async `manageMessageQueue` handler.
#[derive(Default)]
pub(super) struct MqSaveContext<'a> {
    pub meta_fields: Option<&'a BTreeMap<String, Value>>,
    pub resolved_role: Option<&'a ResolvedRoleForSave>,
    pub rotated_turn_id: Option<&'a str>,
    pub caller_user_id: Option<&'a str>,
}

const DEFAULT_ROLE_EMOJI: &str = "🪼";

fn normalize_role_emoji_for_save(val: Option<&Value>) -> String {
    val.and_then(Value::as_str)
        .map(|raw| {
            raw.chars()
                .filter(|c| !c.is_control() && !c.is_whitespace())
                .take(8)
                .collect::<String>()
        })
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| DEFAULT_ROLE_EMOJI.to_string())
}

fn normalize_role_memory_binding(val: Option<&Value>) -> Option<Value> {
    let obj = val?.as_object()?;
    let provider_id = obj
        .get("providerId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    let memory_id = obj
        .get("memoryId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    Some(json!({
        "providerId": provider_id,
        "memoryId": memory_id,
    }))
}

/// Parses and validates a raw `{ws}:wf:workspace` `["agentRole", role_id]` record (v1 or v2)
/// for readability (`ownerUserId == user_id || visibility == "workspace"`) and exact target
/// `(machineId, agentConfigId)` binding (`REQ-WRITE-10`).
pub(super) fn parse_agent_role_for_save(
    raw_role: &Value,
    role_id: &str,
    user_id: &str,
    target_machine_id: &str,
    target_agent_config_id: &str,
) -> Option<ResolvedRoleForSave> {
    if role_id.is_empty() || target_machine_id.is_empty() || target_agent_config_id.is_empty() {
        return None;
    }
    let val = raw_role.as_object()?;
    if val.get("id").and_then(Value::as_str) != Some(role_id) {
        return None;
    }
    let owner_user_id = val
        .get("ownerUserId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    let visibility = val
        .get("visibility")
        .and_then(Value::as_str)
        .filter(|v| matches!(*v, "private" | "workspace"))?;
    let trimmed_uid = user_id.trim();
    if visibility != "workspace" && (trimmed_uid.is_empty() || owner_user_id != trimmed_uid) {
        return None;
    }
    let name = val
        .get("name")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    let revision = val
        .get("revision")
        .and_then(Value::as_u64)
        .or_else(|| {
            val.get("revision")
                .and_then(Value::as_f64)
                .filter(|n| n.is_finite() && *n >= 1.0 && n.fract() == 0.0)
                .map(|n| n as u64)
        })
        .filter(|&r| r >= 1)?;

    let raw_targets: Vec<&Value> = match val.get("v").and_then(Value::as_i64) {
        Some(2) => val
            .get("targets")
            .and_then(Value::as_array)?
            .iter()
            .collect(),
        Some(1) => {
            let mut list = vec![raw_role];
            if let Some(extra) = val.get("additionalTargets") {
                list.extend(extra.as_array()?.iter());
            }
            list
        }
        _ => return None,
    };

    let matched_target = raw_targets.into_iter().find(|t| {
        t.get("machineId").and_then(Value::as_str) == Some(target_machine_id)
            && t.get("agentConfigId").and_then(Value::as_str) == Some(target_agent_config_id)
    })?;
    let memory = normalize_role_memory_binding(
        matched_target
            .get("runConfig")
            .and_then(|rc| rc.get("memory")),
    );

    Some(ResolvedRoleForSave {
        id: role_id.to_string(),
        revision,
        name: name.to_string(),
        emoji: normalize_role_emoji_for_save(val.get("emoji")),
        memory,
    })
}

/// Strictly reads `{ws}:wf:workspace` `["agentRole", role_id]` (NEVER `ReadMode::PullOnce`,
/// `INV-2`) and validates readability + target `(machineId, agentConfigId)` (`REQ-WRITE-10`).
#[allow(clippy::too_many_arguments)]
pub(super) async fn resolve_workspace_agent_role_for_save(
    runtime: &LodyClientRuntime,
    ns: &Namespace,
    ws: &WorkspaceId,
    sid: &SessionId,
    role_id: &str,
    user_id: &str,
    target_machine_id: &str,
    target_agent_config_id: &str,
) -> PortResult<Option<ResolvedRoleForSave>> {
    if role_id.is_empty()
        || role_id
            .chars()
            .any(|c| c.is_control() || c.is_whitespace() || c == '@')
        || target_machine_id.is_empty()
        || target_agent_config_id.is_empty()
    {
        return Ok(None);
    }
    let wf_id = workspace_flock_id(ws);
    if super::roost_access::require_attached_remote_if_cloud_online(runtime, ws)? {
        let encrypted = is_encrypted_workspace(runtime, ws);
        pull_room_strict_bounded(
            runtime,
            ns,
            ws,
            sid,
            RoomKey::flock(wf_id.clone()),
            encrypted,
            ROOST_RECOVERY_PULL_TIMEOUT_MS,
            "workspace_role_sync_timeout",
        )
        .await?;
    }
    let flock = ns.flock(wf_id);
    let raw = match flock
        .get(flock_key(&["agentRole", role_id]), ReadMode::LocalOnly)
        .await
    {
        Ok(res) if res.found => {
            json_from_wire_value(loro_repo_client::loro_repo_types::WireValue(res.value))?
        }
        Ok(_) => return Ok(None),
        Err(ClientError::Rpc(RepoError::ReceiveHalted { .. })) => {
            runtime.mark_workspace_receive_halted(ws);
            let reason = resolve_terminal_receive_halted_reason(runtime, ws).await;
            return Err(PortError::new(PortErrorKind::Forbidden, reason));
        }
        Err(err) => {
            let mapped = map_client_err(err);
            if mapped.kind == PortErrorKind::NotFound {
                return Ok(None);
            }
            return Err(mapped);
        }
    };
    Ok(parse_agent_role_for_save(
        &raw,
        role_id,
        user_id,
        target_machine_id,
        target_agent_config_id,
    ))
}

/// Keeps the retained subset of a queued item's attachments, accepting both `original:{i}` and
/// `kept:{i}` ids and rejecting unknown/duplicate ids (`REQ-WRITE-10`).
fn retain_queued_attachments(original: Vec<Value>, retained: &[String]) -> PortResult<Vec<Value>> {
    let invalid = || PortError::new(PortErrorKind::InvalidInput, "invalid_attachment");
    let mut keep = vec![false; original.len()];
    for rid in retained {
        let idx = rid
            .strip_prefix("original:")
            .or_else(|| rid.strip_prefix("kept:"))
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

#[cfg(test)]
pub(super) fn plan_mq_mutation(
    parsed: &ManageMessageQueueParams,
    save_extras: &SaveExtras,
    mq: &[Value],
    now_ms: u64,
    root_val: &Value,
) -> PortResult<MqMutationPlan> {
    plan_mq_mutation_with_context(
        parsed,
        save_extras,
        mq,
        now_ms,
        root_val,
        &MqSaveContext::default(),
    )
}

/// Outcome of write admission + fresh `:meta` reload across a Roost capability pull (`#598` P1-3).
pub(super) enum SessionWriteAdmission {
    Admitted {
        is_roost: bool,
        meta_fields: BTreeMap<String, Value>,
    },
    Refused(String),
}

/// Runs write admission for `sendTurn` and `manageMessageQueue`, reloading `:meta` after
/// `assert_roost_write_allowed` pulls remote metadata and re-verifying Roost capabilities
/// whenever `machineId` changed across the pull.
pub(super) async fn admit_session_write_with_fresh_meta(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    sid: &SessionId,
    mut meta_fields: BTreeMap<String, Value>,
) -> PortResult<SessionWriteAdmission> {
    let mut is_roost = is_roost_session(&meta_fields);
    if is_roost {
        let prev_machine_id = trimmed_str(meta_fields.get("machineId"));
        if let Err(err) = assert_roost_write_allowed(runtime, ws, &meta_fields, None).await {
            return Ok(SessionWriteAdmission::Refused(
                resolve_cold_send_not_sent_reason(runtime, ws, err).await,
            ));
        }
        match super::load_session_meta_fields_cas(runtime, ws, sid).await {
            Ok((_, refreshed)) => {
                meta_fields = refreshed;
            }
            Err(err)
                if matches!(
                    err.kind,
                    PortErrorKind::Unavailable | PortErrorKind::Timeout | PortErrorKind::Forbidden
                ) =>
            {
                return Ok(SessionWriteAdmission::Refused(
                    resolve_cold_send_not_sent_reason(runtime, ws, err).await,
                ));
            }
            Err(err) => return Err(err),
        }
        is_roost = is_roost_session(&meta_fields);
        if is_roost {
            let next_machine_id = trimmed_str(meta_fields.get("machineId"));
            if next_machine_id != prev_machine_id
                && let Err(err) = assert_roost_write_allowed(runtime, ws, &meta_fields, None).await
            {
                return Ok(SessionWriteAdmission::Refused(
                    resolve_cold_send_not_sent_reason(runtime, ws, err).await,
                ));
            }
            if runtime.read_only_offline() {
                return Ok(SessionWriteAdmission::Refused(
                    "workspace_read_only".to_string(),
                ));
            }
        } else if let Err(err) = pregate_workspace_write(runtime, ws).await {
            return Ok(SessionWriteAdmission::Refused(
                resolve_cold_send_not_sent_reason(runtime, ws, err).await,
            ));
        }
    } else if let Err(err) = pregate_workspace_write(runtime, ws).await {
        return Ok(SessionWriteAdmission::Refused(
            resolve_cold_send_not_sent_reason(runtime, ws, err).await,
        ));
    }
    Ok(SessionWriteAdmission::Admitted {
        is_roost,
        meta_fields,
    })
}

pub(super) fn plan_mq_mutation_with_context(
    parsed: &ManageMessageQueueParams,
    save_extras: &SaveExtras,
    mq: &[Value],
    now_ms: u64,
    root_val: &Value,
    save_ctx: &MqSaveContext<'_>,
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
            let mut seen_orig: HashSet<usize> = HashSet::with_capacity(ordered_ids.len());
            let mut ops = Vec::new();
            let mut target_pos = 0usize;
            for desired_id in ordered_ids {
                let Some((found_pos, orig)) = cur_indices
                    .iter()
                    .copied()
                    .enumerate()
                    .find(|&(_, orig)| mq_item_matches_id(&mq[orig], orig, desired_id))
                else {
                    continue;
                };
                if !seen_orig.insert(orig) {
                    continue;
                }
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
            user_id,
            user_name,
            text,
            quotes,
            retained_ids,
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
            cfg.remove("e2eeIntent");
            cfg.remove("_lodyDeliveryKind");
            cfg.remove("_lodySteerTarget");
            cfg.remove("_lodySteerMode");
            if let Some(meta_fields) = save_ctx.meta_fields {
                for key in ["cliType", "agentType"] {
                    if !cfg.contains_key(key)
                        && let Some(val) = trimmed_str(meta_fields.get(key))
                    {
                        cfg.insert(key.to_string(), Value::String(val));
                    }
                }
            }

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
            let effective_retained = retained_ids.as_ref().or(save_extras.retained_ids.as_ref());
            let mut effective_attachments = match effective_retained {
                Some(retained) => {
                    let mut kept = retain_queued_attachments(original_attachments, retained)?;
                    kept.extend(validated_att);
                    kept
                }
                None => {
                    let mut kept = original_attachments;
                    kept.extend(validated_att);
                    kept
                }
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
                if next_role.is_null() {
                    cfg.remove("agentRoleRevision");
                    cfg.remove("agentRoleSnapshot");
                    cfg.remove("memory");
                } else if let Some(resolved) = save_ctx.resolved_role {
                    cfg.insert("agentRoleRevision".to_string(), json!(resolved.revision));
                    cfg.insert(
                        "agentRoleSnapshot".to_string(),
                        json!({
                            "id": resolved.id,
                            "revision": resolved.revision,
                            "name": resolved.name,
                            "emoji": resolved.emoji,
                        }),
                    );
                    if let Some(ref mem) = resolved.memory {
                        cfg.insert("memory".to_string(), mem.clone());
                    } else {
                        cfg.remove("memory");
                    }
                } else if role_changed {
                    cfg.remove("agentRoleRevision");
                    cfg.remove("agentRoleSnapshot");
                    cfg.remove("memory");
                }
            }
            if cfg.get("agentRoleId").is_none_or(Value::is_null) {
                cfg.remove("agentRoleRevision");
                cfg.remove("agentRoleSnapshot");
                cfg.remove("memory");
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

            let mut ops = vec![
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
            ];
            let has_derived_from = existing.get("derivedFrom").is_some_and(|v| !v.is_null());
            if existing.get("derivedFrom").is_some() {
                ops.push(json!({
                    "op": "unset",
                    "path": ["mq", idx, "derivedFrom"],
                }));
            }
            if let Some(new_tid) = save_ctx.rotated_turn_id {
                ops.push(json!({
                    "op": "set",
                    "path": ["mq", idx, "userTurnId"],
                    "value": new_tid,
                }));
                ops.push(json!({
                    "op": "set",
                    "path": ["mq", idx, "operationId"],
                    "value": format!("queue:{new_tid}"),
                }));
            }
            let effective_uid = save_ctx
                .caller_user_id
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .or_else(|| {
                    let trimmed = user_id.trim();
                    (!trimmed.is_empty()).then_some(trimmed)
                });
            if (effective_uid.is_some() || has_derived_from) && existing.get("author").is_some() {
                ops.push(json!({
                    "op": "unset",
                    "path": ["mq", idx, "author"],
                }));
            }
            if let Some(uid) = effective_uid {
                ops.push(json!({
                    "op": "set",
                    "path": ["mq", idx, "userId"],
                    "value": uid,
                }));
                if let Some(uname) = user_name
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    ops.push(json!({
                        "op": "set",
                        "path": ["mq", idx, "userName"],
                        "value": uname,
                    }));
                } else if (trimmed_str(existing.get("userId")).as_deref() != Some(uid)
                    || has_derived_from)
                    && existing.get("userName").is_some()
                {
                    ops.push(json!({
                        "op": "unset",
                        "path": ["mq", idx, "userName"],
                    }));
                }
                let effective_turn_id = save_ctx
                    .rotated_turn_id
                    .or_else(|| mq_item_turn_id(existing))
                    .unwrap_or(item_id);
                push_map_entry_set_op(
                    &mut ops,
                    root_val,
                    "humanInputReceipts",
                    effective_turn_id,
                    json!({ "userId": uid }),
                );
            } else if has_derived_from && existing.get("userName").is_some() {
                ops.push(json!({
                    "op": "unset",
                    "path": ["mq", idx, "userName"],
                }));
            }

            Ok((ops, ManageMessageQueueResultState::Ok, None, None))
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

#[allow(clippy::too_many_arguments)]
pub(super) async fn init_new_session_doc_cas(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    doc: &loro_repo_client::DocHandle,
    sid: &SessionId,
    parent_session_id: Option<&str>,
    initial_mq_item: Option<&Value>,
    initial_receipt: Option<(&str, &str)>,
) -> PortResult<()> {
    for _attempt in 0..S3_S4_CAS_RETRIES {
        let (room_tx_id, root_val) = read_session_doc_root(doc, ReadMode::LocalOnly).await?;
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

        if let Some(block_reason) = check_mid_call_local_write_block_reason(runtime, ws).await {
            return Err(PortError::new(PortErrorKind::Forbidden, block_reason));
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
            let role = entry.get("role").and_then(Value::as_str);
            let finished = entry.get("finished").and_then(Value::as_bool) == Some(true);
            let has_ended = entry.get("endedAt").is_some_and(Value::is_number);
            if role == Some("assistant")
                && !finished
                && !has_ended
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
                && payload.get("finished").and_then(Value::as_bool) != Some(true)
                && !payload.get("endedAt").is_some_and(Value::is_number)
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

    /// Regression for `#543` P1-1, P1-3, and P1-4:
    /// 1. Unified E2EE/role precedence (`e2ee_upgrade_required > e2ee_device_revoked >
    ///    e2ee_workspace_locked > workspace_read_only > e2ee_sealing_held`) across
    ///    `resolve_canonical_forbidden_reason`, `resolve_cold_send_not_sent_reason`, and
    ///    `sign_member_turn` (including Plaintext/Unlocked `ReadOnlyRole` -> `"workspace_read_only"`).
    /// 2. `createSession` preloads `load_roost_writer_identity` before `init_new_session_doc_cas`
    ///    (0 writes on failure, canonicalized `Forbidden`) and returns `Unknown { session: Some(_) }`
    ///    on post-doc mid-call block.
    /// 3. `manageMessageQueue` post-supersession CAS retry `Forbidden` -> `Unknown`,
    ///    `resolve_workspace_agent_role_for_save` `ReceiveHalted` latch, and canonicalized
    ///    `editSession`/`manageMessageQueue` `Forbidden`.
    #[tokio::test]
    async fn r14_p1_1_3_4_precedence_create_session_preload_and_post_supersession_unknown() {
        use std::sync::Arc;
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

        use async_trait::async_trait;
        use base64::Engine as _;
        use lody_core::{
            AuthAndAccessPort, BackendCapabilities, BackendNetworkPolicy, LodyControlBackend,
            ServerId, ServerProfile, StreamsTokenPort, WellKnownDiscoveryDoc,
        };
        use lody_mobile_projection::{
            CreateSessionResult, EditSessionResult, ManageMessageQueueResult,
            ManageMessageQueueResultState,
        };
        use lody_ports::{
            MachineAccessCheck, MachineAccessDecision, MachineId, StreamsSyncToken, UserId,
            VirtualClock,
        };
        use loro_repo_client::loro_repo_types::{
            ClientEnvelope, ClientRequest, FlockEntry, FlockKey, FlockReadPage, FlockStateEntry,
            RoostQuery, RoostUpdateRef, RpcResult, ServerMessage, TxId, decode_json_body,
            encode_length_prefixed,
        };
        use loro_repo_client::{ClientOptions, FramedStreamTransport, RepoClient};
        use parking_lot::{Mutex, RwLock};
        use tokio::io::{AsyncReadExt, AsyncWriteExt, duplex};

        use crate::ClientStartConfig;
        use crate::e2ee::{
            ClientE2eeEngine, E2EE_REASON_AWAITING_KEYS, E2EE_REASON_PENDING_WIPE,
            E2EE_REASON_SEALING_HELD, E2eeStateV2,
        };
        use crate::host_bridge::ClientHostBridge;
        use crate::port::{LodyClientPort, WorkspaceRolePolicy};

        struct DummyBackend {
            profile: ServerProfile,
        }
        #[async_trait]
        impl AuthAndAccessPort for DummyBackend {
            async fn verify_machine_access(
                &self,
                _c: &MachineAccessCheck,
            ) -> PortResult<MachineAccessDecision> {
                Ok(MachineAccessDecision::Allowed)
            }
            async fn verify_delegated_machine_access(
                &self,
                _c: &MachineAccessCheck,
            ) -> PortResult<MachineAccessDecision> {
                Ok(MachineAccessDecision::Allowed)
            }
            async fn register_machine(&self, _w: &WorkspaceId, _m: &MachineId) -> PortResult<()> {
                Ok(())
            }
            async fn current_user_id(&self) -> PortResult<Option<UserId>> {
                Ok(Some(UserId("u-test".to_string())))
            }
        }
        #[async_trait]
        impl StreamsTokenPort for DummyBackend {
            async fn mint_streams_sync_token(
                &self,
                _w: &WorkspaceId,
            ) -> PortResult<StreamsSyncToken> {
                Err(PortError::capability_unavailable("offline"))
            }
            async fn mint_streams_sync_token_with_host_auth(
                &self,
                _w: &WorkspaceId,
                _t: &str,
            ) -> PortResult<StreamsSyncToken> {
                Err(PortError::capability_unavailable("offline"))
            }
        }
        impl LodyControlBackend for DummyBackend {
            fn profile(&self) -> &ServerProfile {
                &self.profile
            }
            fn auth_and_access(&self) -> &dyn AuthAndAccessPort {
                self
            }
            fn streams_tokens(&self) -> &dyn StreamsTokenPort {
                self
            }
        }
        struct DummyBridge;
        #[async_trait]
        impl ClientHostBridge for DummyBridge {
            async fn current_auth_token(&self, _s: &ServerId) -> PortResult<Option<String>> {
                Ok(None)
            }
        }

        struct R14E2eeEngine {
            modes: RwLock<BTreeMap<WorkspaceId, WorkspaceSecurityMode>>,
            states_v2: RwLock<BTreeMap<WorkspaceId, PortResult<Option<E2eeStateV2>>>>,
            seed_res: Mutex<PortResult<Value>>,
            sign_res: Mutex<PortResult<Value>>,
            flip_ro_on_seed: AtomicBool,
            rt_slot: Mutex<Option<Arc<LodyClientRuntime>>>,
            ws_for_flip: WorkspaceId,
        }
        #[async_trait]
        impl ClientE2eeEngine for R14E2eeEngine {
            fn pinned_mode(&self, ws: &WorkspaceId) -> Option<WorkspaceSecurityMode> {
                self.modes.read().get(ws).cloned()
            }
            fn verify_and_pin_mode(
                &self,
                ws: &WorkspaceId,
                m: &WorkspaceSecurityMode,
            ) -> PortResult<()> {
                self.modes.write().insert(ws.clone(), m.clone());
                Ok(())
            }
            fn workspace_security_mode(&self, ws: &WorkspaceId) -> WorkspaceSecurityMode {
                self.modes
                    .read()
                    .get(ws)
                    .cloned()
                    .unwrap_or(WorkspaceSecurityMode::Unknown)
            }
            async fn open_inbound_bytes(&self, _ws: &WorkspaceId, b: &[u8]) -> PortResult<Vec<u8>> {
                Ok(b.to_vec())
            }
            async fn seal_outbound_bytes(
                &self,
                _ws: &WorkspaceId,
                b: &[u8],
            ) -> PortResult<Vec<u8>> {
                Ok(b.to_vec())
            }
            async fn state_v2(&self, ws: &WorkspaceId) -> PortResult<Option<E2eeStateV2>> {
                match self.states_v2.read().get(ws) {
                    Some(Ok(st)) => Ok(st.clone()),
                    Some(Err(e)) => Err(PortError::new(e.kind, e.message.clone())),
                    None => Ok(None),
                }
            }
            async fn execute_s5_rpc(&self, method: &str, _params: Value) -> PortResult<Value> {
                if method == crate::e2ee_runtime::ROOST_WRITER_SEED {
                    if self.flip_ro_on_seed.swap(false, Ordering::SeqCst)
                        && let Some(rt) = self.rt_slot.lock().clone()
                    {
                        rt.set_workspace_role_policy(
                            &self.ws_for_flip,
                            WorkspaceRolePolicy::ReadOnlyRole,
                        );
                    }
                    return match &*self.seed_res.lock() {
                        Ok(v) => Ok(v.clone()),
                        Err(e) => Err(PortError::new(e.kind, e.message.clone())),
                    };
                }
                if method == SIGN_MEMBER_TURN {
                    return match &*self.sign_res.lock() {
                        Ok(v) => Ok(v.clone()),
                        Err(e) => Err(PortError::new(e.kind, e.message.clone())),
                    };
                }
                Ok(json!({ "ok": true }))
            }
        }

        let dir = std::env::temp_dir().join(format!(
            "lody-r14-th-{}",
            crate::util::random_uuid_v4().expect("uuid")
        ));
        std::fs::create_dir_all(&dir).expect("mkdir");
        let ws = WorkspaceId("ws-r14-all".to_string());
        let sid = SessionId("a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a101".to_string());
        let loro_sid = SessionId("b2b2b2b2-b2b2-4b2b-8b2b-b2b2b2b2b202".to_string());
        let gen_hash = "e".repeat(64);
        let seed_b64 = base64::engine::general_purpose::STANDARD.encode([7u8; 32]);

        let doc_apply_count = Arc::new(AtomicUsize::new(0));
        let meta_batch_count = Arc::new(AtomicUsize::new(0));
        let flip_ro_on_doc_apply = Arc::new(AtomicBool::new(false));
        let fail_doc_read_forbidden = Arc::new(AtomicBool::new(false));
        let fail_flock_get_receive_halted = Arc::new(AtomicBool::new(false));
        let conflict_doc_apply_corrupt_sign = Arc::new(AtomicBool::new(false));
        let srv_rt_slot: Arc<Mutex<Option<Arc<LodyClientRuntime>>>> = Arc::new(Mutex::new(None));
        let srv_e2ee_slot: Arc<Mutex<Option<Arc<R14E2eeEngine>>>> = Arc::new(Mutex::new(None));

        let mq_doc_val = json!({
            "history": [],
            "mq": [{
                "userTurnId": "mq-burn-1",
                "operationId": "queue:mq-burn-1",
                "task": "old",
                "timestamp": "2026-01-01T00:00:00.000Z",
                "userId": "u-test",
                "acpSessionConfig": { "prompt": "old", "promptBlocks": [{ "type": "text", "text": "old" }] }
            }]
        });
        let burned_turn_hex = "11".repeat(16);
        let burned_idx_b64 = base64::engine::general_purpose::STANDARD.encode(
            serde_json::to_vec(&crate::roost_index_client::BurnedPrimaryRecord {
                logical_turn_id: "mq-burn-1".to_string(),
                physical_turn_id: burned_turn_hex.clone(),
                sealed_hash: "ab".repeat(32),
                burned_at_ms: 1_760_000_000_000,
            })
            .expect("encode burned"),
        );
        let (client_io, server_io) = duplex(128 * 1024);
        let srv = {
            let doc_apply_count = Arc::clone(&doc_apply_count);
            let meta_batch_count = Arc::clone(&meta_batch_count);
            let flip_ro_on_doc_apply = Arc::clone(&flip_ro_on_doc_apply);
            let fail_doc_read_forbidden = Arc::clone(&fail_doc_read_forbidden);
            let fail_flock_get_receive_halted = Arc::clone(&fail_flock_get_receive_halted);
            let conflict_doc_apply_corrupt_sign = Arc::clone(&conflict_doc_apply_corrupt_sign);
            let srv_rt_slot = Arc::clone(&srv_rt_slot);
            let srv_e2ee_slot = Arc::clone(&srv_e2ee_slot);
            let ws_srv = ws.clone();
            let sid_doc_id = session_doc_id(&sid);
            let loro_doc_id = session_doc_id(&loro_sid);
            let mq_doc_val = mq_doc_val.clone();
            tokio::spawn(async move {
                let (mut reader, mut writer) = tokio::io::split(server_io);
                let mut len_buf = [0u8; 4];
                while reader.read_exact(&mut len_buf).await.is_ok() {
                    let len = u32::from_be_bytes(len_buf) as usize;
                    let mut body = vec![0u8; len];
                    if reader.read_exact(&mut body).await.is_err() {
                        break;
                    }
                    let Ok(env) = decode_json_body::<ClientEnvelope>(&body) else {
                        break;
                    };
                    let req_id = env.req_id;
                    let reply = match env.request {
                        ClientRequest::FlockScan { .. } | ClientRequest::FlockScanPage { .. } => {
                            let fe = |parts: &[&str], v: Value| FlockEntry {
                                key: serde_json::from_value::<FlockKey>(json!(parts)).expect("fk"),
                                value: serde_json::from_value(v).expect("fv"),
                            };
                            let entries = vec![
                                fe(&["e", "machine-m-1"], json!(true)),
                                fe(
                                    &["m", "machine-m-1", "protocolCapabilities"],
                                    json!({"sessionHistory": 5, "e2eeRoostStreams": 1}),
                                ),
                                fe(
                                    &["m", "machine-m-1", "agentConfigs"],
                                    json!([{"id": "cfg-1", "cliType": "builtin", "agentType": "claude", "enabled": true}]),
                                ),
                                fe(&["e", &sid_doc_id], json!(true)),
                                fe(&["m", &sid_doc_id, "historyBackend"], json!("roost")),
                                fe(&["m", &sid_doc_id, "machineId"], json!("m-1")),
                                fe(&["m", &sid_doc_id, "agentConfigId"], json!("cfg-1")),
                                fe(&["e", &loro_doc_id], json!(true)),
                                fe(&["m", &loro_doc_id, "historyBackend"], json!("loro")),
                                fe(&["m", &loro_doc_id, "machineId"], json!("m-1")),
                            ];
                            if matches!(env.request, ClientRequest::FlockScanPage { .. }) {
                                let state_entries: Vec<FlockStateEntry> = entries
                                    .into_iter()
                                    .map(|e| FlockStateEntry {
                                        key: e.key,
                                        value: e.value,
                                        deleted: false,
                                    })
                                    .collect();
                                let examined_rows = state_entries.len();
                                ServerMessage::Ok {
                                    req_id,
                                    data: RpcResult::FlockPage {
                                        tx_id: TxId(1),
                                        room_tx_id: TxId(1),
                                        page: FlockReadPage {
                                            entries: state_entries,
                                            cursor: None,
                                            eof: true,
                                            examined_rows,
                                            examined_bytes: 0,
                                        },
                                    },
                                }
                            } else {
                                ServerMessage::Ok {
                                    req_id,
                                    data: RpcResult::FlockEntries {
                                        tx_id: TxId(1),
                                        room_tx_id: TxId(1),
                                        entries,
                                    },
                                }
                            }
                        }
                        ClientRequest::FlockGet { .. } => {
                            if fail_flock_get_receive_halted.swap(false, Ordering::SeqCst) {
                                ServerMessage::Err {
                                    req_id,
                                    error: RepoError::ReceiveHalted {
                                        namespace: ws_srv.0.clone(),
                                    },
                                }
                            } else {
                                ServerMessage::Ok {
                                    req_id,
                                    data: RpcResult::FlockValue {
                                        tx_id: TxId(1),
                                        room_tx_id: TxId(1),
                                        found: false,
                                        value: serde_json::from_value(json!(null)).expect("v"),
                                    },
                                }
                            }
                        }
                        ClientRequest::FlockBatch { .. } => {
                            meta_batch_count.fetch_add(1, Ordering::SeqCst);
                            ServerMessage::Ok {
                                req_id,
                                data: RpcResult::Ack {
                                    tx_id: TxId(2),
                                    room_tx_id: TxId(2),
                                },
                            }
                        }
                        ClientRequest::DocRead { .. } => {
                            if fail_doc_read_forbidden.swap(false, Ordering::SeqCst) {
                                ServerMessage::Err {
                                    req_id,
                                    error: RepoError::CryptoAuthFailed(format!(
                                        "{}device_revoked",
                                        E2EE_REASON_PENDING_WIPE
                                    )),
                                }
                            } else {
                                ServerMessage::Ok {
                                    req_id,
                                    data: RpcResult::DocSnapshot {
                                        tx_id: TxId(1),
                                        room_tx_id: TxId(1),
                                        value: serde_json::from_value(mq_doc_val.clone())
                                            .expect("doc"),
                                    },
                                }
                            }
                        }
                        ClientRequest::DocApplyPatch { .. } => {
                            doc_apply_count.fetch_add(1, Ordering::SeqCst);
                            if flip_ro_on_doc_apply.swap(false, Ordering::SeqCst)
                                && let Some(rt) = srv_rt_slot.lock().clone()
                            {
                                rt.set_workspace_role_policy(
                                    &ws_srv,
                                    WorkspaceRolePolicy::ReadOnlyRole,
                                );
                            }
                            if conflict_doc_apply_corrupt_sign.swap(false, Ordering::SeqCst) {
                                if let Some(e2ee) = srv_e2ee_slot.lock().clone() {
                                    *e2ee.sign_res.lock() = Err(PortError::new(
                                        PortErrorKind::Forbidden,
                                        format!("{E2EE_REASON_SEALING_HELD}epoch=1"),
                                    ));
                                }
                                ServerMessage::Err {
                                    req_id,
                                    error: RepoError::PreconditionFailed {
                                        expected: TxId(1),
                                        actual: TxId(2),
                                    },
                                }
                            } else {
                                ServerMessage::Ok {
                                    req_id,
                                    data: RpcResult::Ack {
                                        tx_id: TxId(2),
                                        room_tx_id: TxId(2),
                                    },
                                }
                            }
                        }
                        ClientRequest::RoostRead { query, .. } => {
                            let val = match query {
                                RoostQuery::IndexRead { .. } => {
                                    json!({ "data": { "values_b64": [burned_idx_b64] } })
                                }
                                RoostQuery::Header { .. } => {
                                    json!({ "data": { "status": "found", "header": {
                                        "turn_id": burned_turn_hex,
                                        "sealed": true,
                                        "sealed_hash": "ab".repeat(32)
                                    } } })
                                }
                                _ => json!({ "data": { "headers": [], "has_more": false } }),
                            };
                            ServerMessage::Ok {
                                req_id,
                                data: RpcResult::DocSnapshot {
                                    tx_id: TxId(1),
                                    room_tx_id: TxId(1),
                                    value: serde_json::from_value(val).expect("roost"),
                                },
                            }
                        }
                        ClientRequest::RoostWriteBatch { .. } => ServerMessage::Ok {
                            req_id,
                            data: RpcResult::RoostBatch {
                                tx_id: TxId(2),
                                updates: vec![RoostUpdateRef {
                                    turn_id_hex: "22".repeat(16).to_ascii_uppercase(),
                                    seq: 0,
                                }],
                                before: "0".to_string(),
                                through: "1".to_string(),
                                metadata_attached: false,
                                derived_indexes_applied: false,
                                once_results: Vec::new(),
                                replayed: Vec::new(),
                            },
                        },
                        _ => ServerMessage::Ok {
                            req_id,
                            data: RpcResult::Ack {
                                tx_id: TxId(1),
                                room_tx_id: TxId(1),
                            },
                        },
                    };
                    if let Ok(frame) = encode_length_prefixed(&reply) {
                        drop(writer.write_all(&frame).await);
                    }
                }
            })
        };

        let profile = ServerProfile {
            server_id: ServerId::official_cloud(),
            server_origin: "https://api.lody.ai".to_string(),
            discovery: WellKnownDiscoveryDoc {
                schema_version: 1,
                instance_id: "inst-r14".to_string(),
                control_api_url: "https://api.lody.ai/api".to_string(),
                auth_issuer_url: "https://api.lody.ai".to_string(),
                site_origin: None,
                auth_methods: Vec::new(),
                streams_sync_url: None,
                blob_service_url: None,
                artifact_mirror_url: None,
                preview_tunnel_url: None,
                iroh_relays: None,
                capabilities: BackendCapabilities::local_only(),
            },
            network: BackendNetworkPolicy::default(),
        };
        let repo_client = RepoClient::new(
            Box::new(FramedStreamTransport::new(client_io)),
            ClientOptions::default(),
        );
        let e2ee = Arc::new(R14E2eeEngine {
            modes: RwLock::new(BTreeMap::new()),
            states_v2: RwLock::new(BTreeMap::new()),
            seed_res: Mutex::new(Ok(json!({ "seedB64": seed_b64 }))),
            sign_res: Mutex::new(Ok(json!({ "e2eeIntent": "intent-sig-1" }))),
            flip_ro_on_seed: AtomicBool::new(false),
            rt_slot: Mutex::new(None),
            ws_for_flip: ws.clone(),
        });
        let runtime = Arc::new(LodyClientRuntime::new(
            repo_client,
            Arc::new(DummyBackend {
                profile: profile.clone(),
            }),
            Arc::new(DummyBridge),
            Arc::clone(&e2ee) as Arc<dyn ClientE2eeEngine>,
            Arc::new(VirtualClock::new(1_760_000_000_000)),
        ));
        *e2ee.rt_slot.lock() = Some(Arc::clone(&runtime));
        *srv_rt_slot.lock() = Some(Arc::clone(&runtime));
        *srv_e2ee_slot.lock() = Some(Arc::clone(&e2ee));
        runtime
            .start(ClientStartConfig {
                server_profile: profile,
                base_data_dir: dir.clone(),
                initial_workspace_id: None,
                read_only_offline: false,
            })
            .await
            .expect("start");
        e2ee.verify_and_pin_mode(
            &ws,
            &WorkspaceSecurityMode::Encrypted {
                genesis_hash: gen_hash.clone(),
            },
        )
        .expect("pin encrypted");

        // 1. `#543` P1-3: unified precedence across all 3 resolvers.
        let unlocked_rw = E2eeStateV2::Unlocked {
            workspace_id: ws.clone(),
            genesis_hash: gen_hash.clone(),
            epoch: Some(1),
            can_seal_writes: true,
            installed_epochs: vec![1],
            write_grace_deadline_ms: None,
        };
        let unlocked_no_seal = E2eeStateV2::Unlocked {
            workspace_id: ws.clone(),
            genesis_hash: gen_hash,
            epoch: Some(1),
            can_seal_writes: false,
            installed_epochs: vec![1],
            write_grace_deadline_ms: None,
        };
        e2ee.states_v2.write().insert(
            ws.clone(),
            Ok(Some(E2eeStateV2::UpgradeRequired {
                workspace_id: ws.clone(),
                upgrade_required: "v2".to_string(),
            })),
        );
        let stale_locked_prefix = format!("{E2EE_REASON_AWAITING_KEYS}epoch=1");
        let stale_sealing_prefix = format!("{E2EE_REASON_SEALING_HELD}epoch=1");
        assert_eq!(
            crate::rpc::roost_access::resolve_canonical_forbidden_reason(
                &runtime,
                &ws,
                &stale_locked_prefix,
                false
            )
            .await,
            "e2ee_upgrade_required"
        );
        assert_eq!(
            resolve_cold_send_not_sent_reason(
                &runtime,
                &ws,
                PortError::new(PortErrorKind::Forbidden, stale_sealing_prefix.clone()),
            )
            .await,
            "e2ee_upgrade_required"
        );
        e2ee.states_v2.write().insert(
            ws.clone(),
            Ok(Some(E2eeStateV2::PendingWipe {
                workspace_id: ws.clone(),
                wiped_reason: "revoked".to_string(),
            })),
        );
        *e2ee.sign_res.lock() = Err(PortError::new(
            PortErrorKind::Forbidden,
            stale_sealing_prefix,
        ));
        let sign_revoked =
            sign_member_turn(&runtime, &ws, "m-1", &sid, "t-1", &json!({"prompt": "hi"}))
                .await
                .expect_err("revoked custody beats stale sealing_held prefix");
        assert_eq!(
            (sign_revoked.kind, sign_revoked.message.as_str()),
            (PortErrorKind::Forbidden, "e2ee_device_revoked")
        );

        e2ee.states_v2
            .write()
            .insert(ws.clone(), Ok(Some(unlocked_rw.clone())));
        runtime.set_workspace_role_policy(&ws, WorkspaceRolePolicy::ReadOnlyRole);
        assert_eq!(
            resolve_cold_send_not_sent_reason(
                &runtime,
                &ws,
                PortError::new(PortErrorKind::Unavailable, "pull_failed"),
            )
            .await,
            "workspace_read_only"
        );
        *e2ee.sign_res.lock() = Err(PortError::new(PortErrorKind::Unavailable, "raw_sign_err"));
        e2ee.states_v2.write().insert(
            ws.clone(),
            Ok(Some(E2eeStateV2::SealingHeld {
                workspace_id: ws.clone(),
                epoch: Some(1),
            })),
        );
        let sign_guest_sh =
            sign_member_turn(&runtime, &ws, "m-1", &sid, "t-1", &json!({"prompt": "hi"}))
                .await
                .expect_err("guest SealingHeld normalizes to workspace_read_only");
        assert_eq!(
            (sign_guest_sh.kind, sign_guest_sh.message.as_str()),
            (PortErrorKind::Forbidden, "workspace_read_only")
        );

        e2ee.states_v2
            .write()
            .insert(ws.clone(), Ok(Some(unlocked_no_seal)));
        runtime.set_workspace_role_policy(&ws, WorkspaceRolePolicy::ReadWrite);
        let sign_no_seal =
            sign_member_turn(&runtime, &ws, "m-1", &sid, "t-1", &json!({"prompt": "hi"}))
                .await
                .expect_err(
                    "Unlocked(can_seal_writes=false) ReadWrite normalizes to e2ee_workspace_locked",
                );
        assert_eq!(
            (sign_no_seal.kind, sign_no_seal.message.as_str()),
            (PortErrorKind::Forbidden, "e2ee_workspace_locked")
        );

        e2ee.states_v2
            .write()
            .insert(ws.clone(), Ok(Some(unlocked_rw)));
        let sign_transient =
            sign_member_turn(&runtime, &ws, "m-1", &sid, "t-1", &json!({"prompt": "hi"}))
                .await
                .expect_err("writable transient sign error preserves Unavailable");
        assert_eq!(sign_transient.kind, PortErrorKind::Unavailable);

        // 2. `#543` P1-1: `createSession` preloads writer seed before doc write & returns Unknown on post-doc block.
        *e2ee.sign_res.lock() = Ok(json!({ "e2eeIntent": "intent-sig-1" }));
        *e2ee.seed_res.lock() = Err(PortError::new(PortErrorKind::Forbidden, "raw_seed_denied"));
        let create_params = json!({
            "machineId": "m-1",
            "agentConfigId": "cfg-1",
            "prompt": "hello roost",
            "preferRoost": true
        });
        let err_seed = runtime
            .runtime_call(Some(&ws), "createSession", create_params.clone())
            .await
            .expect_err("writer seed Forbidden must fail before init_new_session_doc_cas");
        assert_eq!(
            (err_seed.kind, err_seed.message.as_str()),
            (PortErrorKind::Forbidden, "forbidden")
        );
        assert_eq!(doc_apply_count.load(Ordering::SeqCst), 0);

        *e2ee.seed_res.lock() = Ok(json!({ "seedB64": seed_b64 }));
        e2ee.flip_ro_on_seed.store(true, Ordering::SeqCst);
        let err_mid_seed = runtime
            .runtime_call(Some(&ws), "createSession", create_params.clone())
            .await
            .expect_err("mid-seed ReadOnlyRole flip must fail before init_new_session_doc_cas");
        assert_eq!(
            (err_mid_seed.kind, err_mid_seed.message.as_str()),
            (PortErrorKind::Forbidden, "workspace_read_only")
        );
        assert_eq!(doc_apply_count.load(Ordering::SeqCst), 0);

        runtime.set_workspace_role_policy(&ws, WorkspaceRolePolicy::ReadWrite);
        flip_ro_on_doc_apply.store(true, Ordering::SeqCst);
        let unknown_val = runtime
            .runtime_call(Some(&ws), "createSession", create_params)
            .await
            .expect("post-doc mid-call block must return structured Unknown");
        let parsed_create: CreateSessionResult =
            serde_json::from_value(unknown_val).expect("decode");
        assert!(matches!(
            parsed_create,
            CreateSessionResult::Unknown { session: Some(_) }
        ));
        assert_eq!(meta_batch_count.load(Ordering::SeqCst), 0);

        // 3. `#543` P1-4: post-supersession CAS retry Forbidden -> Unknown; canonical editSession Forbidden; role ReceiveHalted.
        runtime.set_workspace_role_policy(&ws, WorkspaceRolePolicy::ReadWrite);
        conflict_doc_apply_corrupt_sign.store(true, Ordering::SeqCst);
        let mq_res: ManageMessageQueueResult = serde_json::from_value(
            runtime.runtime_call(Some(&ws), "manageMessageQueue", json!({
                "action": "save", "sessionId": sid.0, "itemId": "mq-burn-1", "userId": "u-test", "text": "updated"
            })).await.expect("post-supersession retry failure returns structured Unknown"),
        ).expect("decode mq");
        assert_eq!(mq_res.state, ManageMessageQueueResultState::Unknown);
        assert_eq!(mq_res.reason.as_deref(), Some("e2ee_sealing_held"));

        *e2ee.sign_res.lock() = Ok(json!({ "e2eeIntent": "intent-sig-1" }));
        fail_doc_read_forbidden.store(true, Ordering::SeqCst);
        let edit_res: EditSessionResult = serde_json::from_value(
            runtime.runtime_call(Some(&ws), "editSession", json!({
                "action": "read", "sessionId": loro_sid.0, "userId": "u-test", "expectedUserTurnId": "t-1"
            })).await.expect("editSession Forbidden doc read returns canonical NotSent"),
        ).expect("decode edit");
        assert_eq!(
            edit_res,
            EditSessionResult::NotSent {
                reason: "e2ee_device_revoked".to_string()
            }
        );

        fail_flock_get_receive_halted.store(true, Ordering::SeqCst);
        let role_halt: ManageMessageQueueResult = serde_json::from_value(
            runtime.runtime_call(Some(&ws), "manageMessageQueue", json!({
                "action": "save", "sessionId": sid.0, "itemId": "mq-burn-1", "userId": "u-test",
                "text": "with role", "agentRoleId": { "value": "role-1" }
            })).await.expect("ReceiveHalted on agentRole lookup returns Rejected"),
        ).expect("decode role halt");
        assert_eq!(role_halt.state, ManageMessageQueueResultState::Rejected);
        assert_eq!(role_halt.reason.as_deref(), Some("e2ee_upgrade_required"));
        assert!(runtime.is_workspace_receive_halted(&ws));

        drop(runtime.stop().await);
        srv.abort();
        drop(std::fs::remove_dir_all(&dir));
    }
}
