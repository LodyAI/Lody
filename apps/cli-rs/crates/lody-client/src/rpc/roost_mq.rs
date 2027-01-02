//! Pure-Roost `manageMessageQueue` handler covering all 6 actions (`remove`, `reorder`, `lock`,
//! `unlock`, `save`, `send`) (`REQ-WRITE-07`, `REQ-WRITE-10`).

use lody_ports::is_sensitive_acp_config_id;
use std::collections::{BTreeMap, HashSet};
use std::sync::Arc;

use lody_mobile_projection::{
    ManageMessageQueueParams, ManageMessageQueueResult, ManageMessageQueueResultState,
    mq_item_turn_id,
};
use lody_ports::{
    PortError, PortErrorKind, PortResult, SessionId, WorkspaceId, WorkspaceSecurityMode,
};
use loro_repo_client::loro_repo_types::repo_meta::set_doc_meta_field;
use loro_repo_client::loro_repo_types::{RepoError, RoomKey, RoomKind, WireValue};
use loro_repo_client::{ClientError, DocHandle, Namespace, ReadMode};
use serde_json::{Map, Value, json};

use super::roost_access::{
    assert_roost_write_allowed, check_mid_call_local_write_block_reason,
    read_session_doc_root_strict, resolve_canonical_forbidden_reason,
    resolve_post_commit_error_reason,
};
use super::roost_ops::{
    ROOST_RECOVERY_PULL_TIMEOUT_MS, map_roost_read_error, pull_room_strict_bounded,
};
use super::roost_steer::{
    ExistingPrimaryOwnership, clear_roost_burned_primary, inspect_roost_existing_primary_ownership,
    mq_item_matches_explicit_id, peek_roost_burned_primary, record_roost_burned_primary,
    resolve_authoritative_roost_machine_id, retire_burned_primary_supersession, stable_mq_item_key,
};
use super::roost_upload_confirm::{
    RoostPendingUploadTracker, RoostUploadOutcome, confirm_room_upload_bounded,
};
use super::roost_write::{
    AtomicRoostWriteResult, PromotedMqIdentity, ROOST_UPLOAD_ACK_TIMEOUT_MS, RoostUserEntryInput,
    build_lody_message_envelope, build_roost_user_entry, clear_pre_sync_roost_unconfirmed_uploads,
    load_roost_writer_identity, normalize_roost_input_config, persist_roost_control_receipt,
    publish_roost_latest_user_msg_cas, remove_mq_item_doc_cas, resolve_roost_e2ee_intent,
    resolve_roost_promoted_mq_turn_identity, roost_binding_key_b64,
    snapshot_pre_sync_suppressed_uploads,
};
use super::steer::push_map_entry_set_op;
use super::turns_helpers::{
    apply_queue_edit, is_encrypted_workspace, queue_edit_ops, queue_order_ops, queue_remove_ops,
    queue_save_ops,
};
use super::{
    S3_S4_CAS_RETRIES, apply_doc_patch_cas, batch_session_meta_cas, best_effort_feature_rpc,
    encode_result, load_session_meta_fields_cas, read_session_doc_root, require_user_id,
    trimmed_str,
};
use crate::catalog_sync::WorkspaceCatalogCoordinator;
use crate::error::map_client_err;
use crate::rooms::{
    flock_key, json_from_wire_value, session_doc_id, session_roost_id, wire_value_from_json,
    workspace_flock_id,
};
use crate::roost_index_client::{
    BurnedPrimaryRecord, PendingRoostDispatchRecord, remove_pending_roost_dispatch,
    upsert_pending_roost_dispatch,
};
use crate::runtime::LodyClientRuntime;
use crate::session_sync::WorkspaceSessionCoordinator;
use crate::util::random_uuid_v4;

const DEFAULT_ROLE_EMOJI: &str = "\u{1FAB8}";

#[derive(Debug, Clone, Default, PartialEq)]
struct RolePinnedRunConfig {
    model_id: Option<String>,
    mode_id: Option<String>,
    config_option_values: BTreeMap<String, Value>,
}

#[derive(Debug, Clone, PartialEq)]
struct ResolvedRoleForSave {
    id: String,
    revision: u64,
    name: String,
    emoji: String,
    memory: Option<Value>,
    pinned_run_config: RolePinnedRunConfig,
}

fn parse_role_pinned_run_config(val: Option<&Value>) -> RolePinnedRunConfig {
    let Some(obj) = val.and_then(Value::as_object) else {
        return RolePinnedRunConfig::default();
    };
    let model_id = obj
        .get("modelId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);
    let mode_id = obj
        .get("modeId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);
    let mut config_option_values = BTreeMap::new();
    if let Some(opts) = obj.get("configOptionValues").and_then(Value::as_object) {
        for (raw_key, opt_val) in opts {
            let key = raw_key.trim();
            if key.is_empty() || is_sensitive_acp_config_id(key) {
                continue;
            }
            match opt_val {
                Value::Bool(flag) => {
                    config_option_values.insert(key.to_string(), Value::Bool(*flag));
                }
                Value::String(s) => {
                    let trimmed = s.trim();
                    if !trimmed.is_empty() {
                        config_option_values
                            .insert(key.to_string(), Value::String(trimmed.to_string()));
                    }
                }
                _ => {}
            }
        }
    }
    RolePinnedRunConfig {
        model_id,
        mode_id,
        config_option_values,
    }
}

/// Checks whether the effective runConfig still satisfies every value pinned by `pinned`
/// (matching TS `protocol/agent-roles.ts:roleRunConfigApplied` and Swift `CreateSessionForm.applied`).
fn role_run_config_applied(pinned: &RolePinnedRunConfig, cfg: &Map<String, Value>) -> bool {
    if let Some(ref model_id) = pinned.model_id
        && trimmed_str(cfg.get("modelId")).as_deref() != Some(model_id.as_str())
    {
        return false;
    }
    if let Some(ref mode_id) = pinned.mode_id
        && trimmed_str(cfg.get("modeId")).as_deref() != Some(mode_id.as_str())
    {
        return false;
    }
    let selected_opts = cfg.get("configOptionValues").and_then(Value::as_object);
    for (key, pinned_val) in &pinned.config_option_values {
        let selected = selected_opts.and_then(|m| m.get(key));
        if key == "plan_mode" && pinned_val.is_boolean() && selected.is_some_and(Value::is_boolean)
        {
            continue;
        }
        if key == "collaboration_mode"
            && matches!(pinned_val.as_str(), Some("plan" | "default"))
            && matches!(selected.and_then(Value::as_str), Some("plan" | "default"))
        {
            continue;
        }
        if selected != Some(pinned_val) {
            return false;
        }
    }
    true
}

#[allow(clippy::too_many_arguments)]
async fn persist_pending_roost_dispatch(
    ns: &Namespace,
    ws: &WorkspaceId,
    sid: &SessionId,
    logical_turn_id: &str,
    physical_turn_id: Option<&str>,
    mq_item_id: Option<&str>,
    burned_mq_key: Option<&str>,
    now_ms: u64,
) {
    let roost = ns.roost(session_roost_id(ws, sid));
    let record = PendingRoostDispatchRecord {
        logical_turn_id: logical_turn_id.to_string(),
        physical_turn_id: physical_turn_id.map(str::to_ascii_lowercase),
        created_at_ms: i64::try_from(now_ms).unwrap_or(i64::MAX),
        mq_item_id: mq_item_id.map(ToOwned::to_owned),
        burned_mq_key: burned_mq_key.map(ToOwned::to_owned),
    };
    if let Err(err) = upsert_pending_roost_dispatch(&roost, &record).await {
        lody_telemetry::tracing::warn!(
            session_id = %sid.0,
            turn_id = logical_turn_id,
            error = ?err,
            "persist_pending_roost_dispatch failed"
        );
    }
}

async fn clear_pending_roost_dispatch(
    ns: &Namespace,
    ws: &WorkspaceId,
    sid: &SessionId,
    logical_turn_id: &str,
) {
    let roost = ns.roost(session_roost_id(ws, sid));
    if let Err(err) = remove_pending_roost_dispatch(&roost, logical_turn_id).await {
        lody_telemetry::tracing::debug!(
            session_id = %sid.0,
            turn_id = logical_turn_id,
            error = ?err,
            "clear_pending_roost_dispatch skipped"
        );
    }
}

fn rejected(reason: impl Into<String>) -> ManageMessageQueueResult {
    ManageMessageQueueResult {
        state: ManageMessageQueueResultState::Rejected,
        reason: Some(reason.into()),
    }
}

fn unknown(reason: Option<String>) -> ManageMessageQueueResult {
    ManageMessageQueueResult {
        state: ManageMessageQueueResultState::Unknown,
        reason,
    }
}

fn gone() -> ManageMessageQueueResult {
    ManageMessageQueueResult {
        state: ManageMessageQueueResultState::Gone,
        reason: None,
    }
}

fn ok_result() -> ManageMessageQueueResult {
    ManageMessageQueueResult {
        state: ManageMessageQueueResultState::Ok,
        reason: None,
    }
}

async fn encode_mq_forbidden(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    raw_msg: &str,
    already_mutated: bool,
) -> PortResult<Value> {
    let reason = resolve_canonical_forbidden_reason(runtime, ws, raw_msg, false).await;
    encode_result(
        "manageMessageQueue",
        ManageMessageQueueResult {
            state: if already_mutated {
                ManageMessageQueueResultState::Unknown
            } else {
                ManageMessageQueueResultState::Rejected
            },
            reason: Some(reason),
        },
    )
}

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

fn parse_agent_role_for_save(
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
    let raw_run_config = matched_target.get("runConfig");
    let memory = normalize_role_memory_binding(raw_run_config.and_then(|rc| rc.get("memory")));
    let pinned_run_config = parse_role_pinned_run_config(raw_run_config);

    Some(ResolvedRoleForSave {
        id: role_id.to_string(),
        revision,
        name: name.to_string(),
        emoji: normalize_role_emoji_for_save(val.get("emoji")),
        memory,
        pinned_run_config,
    })
}

/// Strictly reads `{ws}:wf:workspace` `["agentRole", role_id]` (never `ReadMode::PullOnce`) and
/// validates visibility + target `(machineId, agentConfigId)` (`REQ-WRITE-10`).
#[allow(clippy::too_many_arguments)]
async fn resolve_workspace_agent_role_for_save(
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
    if !runtime.read_only_offline() && runtime.namespace_has_remote(ws) {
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
        Ok(res) if res.found => json_from_wire_value(WireValue(res.value))?,
        Ok(_) => return Ok(None),
        Err(ClientError::Rpc(RepoError::ReceiveHalted { .. })) => {
            return Err(map_roost_read_error(
                runtime,
                ws,
                crate::session_sync_roost::RoostReadError::ReceiveHalted,
            )
            .await);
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

fn is_independent_plan_option(key: &str) -> bool {
    matches!(key, "plan_mode" | "collaboration_mode")
}

fn collect_non_plan_options(opts: Option<&Map<String, Value>>) -> BTreeMap<&str, &Value> {
    opts.into_iter()
        .flat_map(|m| m.iter())
        .filter(|(k, _)| !is_independent_plan_option(k) && k.as_str() != "$cid")
        .map(|(k, v)| (k.as_str(), v))
        .collect()
}

fn run_config_drifted_from_role(
    orig_cfg: &Map<String, Value>,
    next_cfg: &Map<String, Value>,
) -> bool {
    if next_cfg.get("modelId") != orig_cfg.get("modelId")
        || next_cfg.get("modeId") != orig_cfg.get("modeId")
    {
        return true;
    }
    let orig_opts = orig_cfg
        .get("configOptionValues")
        .and_then(Value::as_object);
    let next_opts = next_cfg
        .get("configOptionValues")
        .and_then(Value::as_object);
    collect_non_plan_options(orig_opts) != collect_non_plan_options(next_opts)
}

/// Strictly monotonically bumps `:meta.messageQueueUpdatedAt` to `max(now_ms, prev + 1)` under CAS
/// so TS/Rust daemons watching `messageQueueUpdatedAt > messageQueueCheckedAt` never stall.
async fn bump_meta_message_queue_updated_at_cas(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    ns: &Namespace,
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

fn meta_turn_settled_exact(fields: &BTreeMap<String, Value>, turn_id: &str) -> bool {
    trimmed_str(fields.get("lastHandledUserMsgId")).as_deref() == Some(turn_id)
        || trimmed_str(fields.get("settledActivationUserMsgId")).as_deref() == Some(turn_id)
        || trimmed_str(fields.get("lastCanceledTurn")).as_deref() == Some(turn_id)
}

/// Entrypoint for all 6 Roost `manageMessageQueue` actions (`REQ-WRITE-07`, `REQ-WRITE-10`).
#[allow(clippy::too_many_arguments)]
pub(crate) async fn handle_roost_manage_message_queue(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    ns: &Namespace,
    sid: &SessionId,
    doc: &DocHandle,
    mut meta_fields: BTreeMap<String, Value>,
    catalog_coord: &Arc<WorkspaceCatalogCoordinator>,
    session_coord: &Arc<WorkspaceSessionCoordinator>,
    parsed: &ManageMessageQueueParams,
    now_ms: u64,
) -> PortResult<Value> {
    let prev_machine_id = trimmed_str(meta_fields.get("machineId"));
    if let Err(err) = assert_roost_write_allowed(runtime, ws, &meta_fields, None).await {
        return encode_result("manageMessageQueue", rejected(err.message));
    }
    // Reload `:meta` after `assert_roost_write_allowed` (which may have pulled fresh remote `:meta`)
    // so archived state and machine capability downgrades are evaluated against the latest metadata.
    match load_session_meta_fields_cas(runtime, ws, sid).await {
        Ok((_, refreshed)) => {
            meta_fields = refreshed;
        }
        Err(err) if err.kind == PortErrorKind::Forbidden => {
            return encode_mq_forbidden(runtime, ws, &err.message, false).await;
        }
        Err(err) => {
            lody_telemetry::tracing::debug!(
                session_id = %sid.0,
                error = %err.message,
                "post-gate session :meta reload skipped; keeping previously loaded fields"
            );
        }
    }
    let next_machine_id = trimmed_str(meta_fields.get("machineId"));
    if next_machine_id != prev_machine_id
        && let Err(err) = assert_roost_write_allowed(runtime, ws, &meta_fields, None).await
    {
        return encode_result("manageMessageQueue", rejected(err.message));
    }
    if runtime.read_only_offline() {
        return encode_result("manageMessageQueue", rejected("workspace_read_only"));
    }
    if meta_fields.get("isArchived").and_then(Value::as_bool) == Some(true) {
        return encode_result("manageMessageQueue", rejected("session_archived"));
    }

    if let ManageMessageQueueParams::Send {
        item_id,
        machine_id,
        ..
    } = parsed
    {
        let result = Box::pin(promote_roost_queued_item_to_stream(
            runtime,
            ws,
            ns,
            sid,
            doc,
            &meta_fields,
            catalog_coord,
            session_coord,
            machine_id,
            item_id,
            now_ms,
        ))
        .await?;
        return encode_result("manageMessageQueue", result);
    }

    let initial_doc = match read_session_doc_root_strict(runtime, ns, ws, sid).await {
        Ok(pair) => Some(pair),
        Err(err) if err.kind == PortErrorKind::NotFound => None,
        Err(err) if err.kind == PortErrorKind::Forbidden => {
            return encode_mq_forbidden(runtime, ws, &err.message, false).await;
        }
        Err(err) => return Err(err),
    };

    // Pre-validate Save caller identity & workspace Agent Role BEFORE touching `:s:<sid>` or Roost.
    let mut caller_user_id: Option<String> = None;
    let mut resolved_role: Option<ResolvedRoleForSave> = None;
    if let ManageMessageQueueParams::Save {
        item_id,
        user_id,
        config_changed,
        agent_role_id,
        ..
    } = parsed
    {
        let item_exists = initial_doc
            .as_ref()
            .and_then(|(_, root)| root.get("mq"))
            .and_then(Value::as_array)
            .is_some_and(|mq| {
                mq.iter()
                    .any(|entry| mq_item_matches_explicit_id(entry, item_id))
            });
        if !item_exists {
            return encode_result("manageMessageQueue", gone());
        }
        let uid = match require_user_id(runtime, Some(user_id.as_str())).await {
            Ok(uid) => uid,
            Err(err) if err.kind == PortErrorKind::Forbidden => {
                return encode_mq_forbidden(runtime, ws, &err.message, false).await;
            }
            Err(err) => return encode_result("manageMessageQueue", rejected(err.message)),
        };
        if *config_changed != Some(false)
            && let Some(clearable) = agent_role_id
            && let Some(role_id) = clearable
                .as_deref()
                .map(lody_core::js_trim)
                .filter(|s| !s.is_empty())
        {
            let target_machine_id = trimmed_str(meta_fields.get("machineId")).unwrap_or_default();
            let target_agent_config_id =
                trimmed_str(meta_fields.get("agentConfigId")).unwrap_or_default();
            match resolve_workspace_agent_role_for_save(
                runtime,
                ns,
                ws,
                sid,
                role_id,
                &uid,
                &target_machine_id,
                &target_agent_config_id,
            )
            .await
            {
                Ok(Some(role)) => resolved_role = Some(role),
                Ok(None) => {
                    return encode_result("manageMessageQueue", rejected("role_unavailable"));
                }
                Err(err) if err.kind == PortErrorKind::Forbidden => {
                    return encode_mq_forbidden(runtime, ws, &err.message, false).await;
                }
                Err(err) => return Err(err),
            }
        }
        caller_user_id = Some(uid);
    }

    // Read-only `REQ-WRITE-07` burn peek before validation/signing/CAS.
    let mut burned_primary: Option<(String, BurnedPrimaryRecord)> = None;
    let mut rotated_turn_id: Option<String> = None;
    if let ManageMessageQueueParams::Save { item_id, .. }
    | ManageMessageQueueParams::Remove { item_id, .. } = parsed
        && let Some((_, ref root)) = initial_doc
        && let Some(mq) = root.get("mq").and_then(Value::as_array)
        && let Some(item) = mq
            .iter()
            .find(|entry| mq_item_matches_explicit_id(entry, item_id))
    {
        let stable_key = stable_mq_item_key(item, item_id);
        let burned_opt = match peek_roost_burned_primary(runtime, ns, ws, sid, &stable_key).await {
            Ok(rec) => rec,
            Err(err) if err.kind == PortErrorKind::Forbidden => {
                return encode_mq_forbidden(runtime, ws, &err.message, false).await;
            }
            Err(err) => return Err(err),
        };
        if let Some(burned) = burned_opt {
            if matches!(parsed, ManageMessageQueueParams::Save { .. }) {
                rotated_turn_id = Some(random_uuid_v4()?);
            }
            burned_primary = Some((stable_key, burned));
        }
    }

    let burned_owner_b64 = if burned_primary.is_some() {
        match load_roost_writer_identity(runtime).await {
            Ok((seed, _)) => Some(seed),
            Err(err) if err.kind == PortErrorKind::Forbidden => {
                return encode_mq_forbidden(runtime, ws, &err.message, false).await;
            }
            Err(err) => return Err(err),
        }
    } else {
        None
    };

    let machine_id = trimmed_str(meta_fields.get("machineId")).unwrap_or_default();
    let mut initial_doc = initial_doc;
    let mut applied_state = ManageMessageQueueResultState::Gone;
    let mut reject_reason: Option<String> = None;
    let mut updated_doc_val: Option<Value> = None;
    let mut mutated = false;
    let mut resolved = false;
    let mut supersession_written = false;
    let mut burned_retired = false;

    for _attempt in 0..S3_S4_CAS_RETRIES {
        let (room_tx_id, mut root_val) = match initial_doc.take() {
            Some(pair) => pair,
            None => match read_session_doc_root(doc, ReadMode::LocalOnly).await {
                Ok(pair) => pair,
                Err(err) if err.kind == PortErrorKind::Forbidden => {
                    return encode_mq_forbidden(
                        runtime,
                        ws,
                        &err.message,
                        supersession_written || mutated,
                    )
                    .await;
                }
                Err(err) => return Err(err),
            },
        };
        let mq = root_val
            .get("mq")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();

        let (mut ops, result_state, reason, save_sign_ctx) = match plan_roost_mq_mutation(
            parsed,
            &mq,
            now_ms,
            &root_val,
            &meta_fields,
            resolved_role.as_ref(),
            rotated_turn_id.as_deref(),
            caller_user_id.as_deref(),
        ) {
            Ok(plan) => plan,
            Err(err) if err.kind == PortErrorKind::InvalidInput => {
                return encode_result(
                    "manageMessageQueue",
                    ManageMessageQueueResult {
                        state: if supersession_written {
                            ManageMessageQueueResultState::Unknown
                        } else {
                            ManageMessageQueueResultState::Rejected
                        },
                        reason: Some(err.message),
                    },
                );
            }
            Err(err) => return Err(err),
        };

        if let Some((idx, effective_turn_id, normalized_cfg)) = save_sign_ctx {
            match resolve_roost_e2ee_intent(
                runtime,
                ws,
                &machine_id,
                sid,
                &effective_turn_id,
                &normalized_cfg,
                &normalized_cfg,
                None,
            )
            .await
            {
                Ok(Some(intent)) => {
                    ops.push(json!({
                        "op": "set",
                        "path": ["mq", idx, "e2eeIntent"],
                        "value": intent,
                    }));
                }
                Ok(None) => {
                    if mq.get(idx).and_then(|row| row.get("e2eeIntent")).is_some() {
                        ops.push(json!({
                            "op": "unset",
                            "path": ["mq", idx, "e2eeIntent"],
                        }));
                    }
                }
                Err(err) if err.kind == PortErrorKind::Forbidden => {
                    return encode_mq_forbidden(
                        runtime,
                        ws,
                        &err.message,
                        supersession_written || mutated,
                    )
                    .await;
                }
                Err(err) if err.kind == PortErrorKind::InvalidInput => {
                    return encode_result(
                        "manageMessageQueue",
                        ManageMessageQueueResult {
                            state: if supersession_written {
                                ManageMessageQueueResultState::Unknown
                            } else {
                                ManageMessageQueueResultState::Rejected
                            },
                            reason: Some(err.message),
                        },
                    );
                }
                Err(err) => return Err(err),
            }
        }

        if ops.is_empty() {
            if supersession_written
                && result_state == ManageMessageQueueResultState::Gone
                && let Some((ref stable_key, _)) = burned_primary
            {
                drop(clear_roost_burned_primary(runtime, ns, ws, sid, stable_key).await);
            }
            applied_state = result_state;
            reject_reason = reason;
            updated_doc_val = Some(root_val);
            resolved = true;
            break;
        }

        if let Some(block_reason) = check_mid_call_local_write_block_reason(runtime, ws).await {
            return encode_result(
                "manageMessageQueue",
                ManageMessageQueueResult {
                    state: if supersession_written {
                        ManageMessageQueueResultState::Unknown
                    } else {
                        ManageMessageQueueResultState::Rejected
                    },
                    reason: Some(block_reason),
                },
            );
        }

        if let Some((_, ref burned)) = burned_primary
            && !supersession_written
        {
            let owner_b64 = burned_owner_b64.as_deref().ok_or_else(|| {
                PortError::new(
                    PortErrorKind::Internal,
                    "missing preloaded roost owner for burned primary",
                )
            })?;
            if let Err(err) =
                retire_burned_primary_supersession(ns, ws, sid, owner_b64, burned).await
            {
                if err.kind == PortErrorKind::Forbidden {
                    return encode_mq_forbidden(
                        runtime,
                        ws,
                        &err.message,
                        supersession_written || mutated,
                    )
                    .await;
                }
                return Err(err);
            }
            supersession_written = true;
            if let Some(block_reason) = check_mid_call_local_write_block_reason(runtime, ws).await {
                return encode_result("manageMessageQueue", unknown(Some(block_reason)));
            }
        }

        match apply_doc_patch_cas(doc, ops, room_tx_id).await {
            Ok(Ok(_)) => {
                mutated = true;
                if let Some((ref stable_key, _)) = burned_primary {
                    if let Err(err) =
                        clear_roost_burned_primary(runtime, ns, ws, sid, stable_key).await
                    {
                        let reason = resolve_post_commit_error_reason(runtime, ws, &err).await;
                        drop(session_coord.refresh_session(sid, false, true).await);
                        return encode_result("manageMessageQueue", unknown(Some(reason)));
                    }
                    burned_retired = true;
                }
                if let Ok((_, fresh_root)) = read_session_doc_root(doc, ReadMode::LocalOnly).await {
                    root_val = fresh_root;
                }
                applied_state = result_state;
                reject_reason = reason;
                updated_doc_val = Some(root_val);
                resolved = true;
                break;
            }
            Ok(Err(())) => continue,
            Err(err) if err.kind == PortErrorKind::Forbidden => {
                return encode_mq_forbidden(
                    runtime,
                    ws,
                    &err.message,
                    supersession_written || mutated,
                )
                .await;
            }
            Err(err) => return Err(err),
        }
    }

    if !resolved {
        if supersession_written {
            drop(session_coord.refresh_session(sid, false, true).await);
            return encode_result(
                "manageMessageQueue",
                unknown(Some("session_doc_cas_conflict".to_string())),
            );
        }
        return Err(PortError::new(
            PortErrorKind::Conflict,
            "manageMessageQueue conflicted after CAS retries",
        ));
    }

    if let Some(doc_val) = updated_doc_val {
        session_coord.set_doc_value_and_flush(sid, doc_val);
    }

    let remote_configured = session_coord.is_remote_configured();
    let cloud_synced = remote_configured || runtime.remote_streams_configured();
    if applied_state == ManageMessageQueueResultState::Ok && (mutated || burned_retired) {
        let pre_sync_suppressed = if burned_retired && cloud_synced {
            match snapshot_pre_sync_suppressed_uploads(runtime, ns, ws, sid).await {
                Ok(set) => set,
                Err(err) => {
                    let reason = resolve_post_commit_error_reason(runtime, ws, &err).await;
                    drop(session_coord.refresh_session(sid, false, true).await);
                    return encode_result("manageMessageQueue", unknown(Some(reason)));
                }
            }
        } else {
            HashSet::new()
        };

        let mut pre_meta_rooms = vec![RoomKey::doc(session_doc_id(sid))];
        if burned_retired {
            pre_meta_rooms.push(RoomKey::new(
                RoomKind::RoostStream,
                session_roost_id(ws, sid),
            ));
        }
        let doc_upload = confirm_room_upload_bounded(
            runtime,
            ns,
            ws,
            sid,
            &pre_meta_rooms,
            remote_configured,
            ROOST_UPLOAD_ACK_TIMEOUT_MS,
        )
        .await;
        match doc_upload {
            RoostUploadOutcome::Confirmed => {
                if burned_retired
                    && cloud_synced
                    && let Err(err) = clear_pre_sync_roost_unconfirmed_uploads(
                        runtime,
                        ns,
                        ws,
                        sid,
                        session_coord,
                        &pre_sync_suppressed,
                    )
                    .await
                {
                    let reason = resolve_post_commit_error_reason(runtime, ws, &err).await;
                    drop(session_coord.refresh_session(sid, false, true).await);
                    return encode_result("manageMessageQueue", unknown(Some(reason)));
                }
            }
            RoostUploadOutcome::Terminal { reason }
            | RoostUploadOutcome::WriteBlocked { reason, .. } => {
                drop(session_coord.refresh_session(sid, false, true).await);
                return encode_result("manageMessageQueue", unknown(Some(reason)));
            }
            RoostUploadOutcome::OfflineOrTimeout { reason } => {
                drop(session_coord.refresh_session(sid, false, true).await);
                return encode_result("manageMessageQueue", unknown(reason));
            }
        }

        if let Err(err) = bump_meta_message_queue_updated_at_cas(runtime, ws, ns, sid, now_ms).await
        {
            let reason = resolve_post_commit_error_reason(runtime, ws, &err).await;
            drop(catalog_coord.flush_after_mutation().await);
            drop(session_coord.refresh_session(sid, false, true).await);
            return encode_result("manageMessageQueue", unknown(Some(reason)));
        }
        let meta_upload = confirm_room_upload_bounded(
            runtime,
            ns,
            ws,
            sid,
            &[RoomKey::meta()],
            remote_configured,
            ROOST_UPLOAD_ACK_TIMEOUT_MS,
        )
        .await;
        if let Some(reason) = meta_upload.failure_reason(None) {
            drop(catalog_coord.flush_after_mutation().await);
            drop(session_coord.refresh_session(sid, false, true).await);
            return encode_result("manageMessageQueue", unknown(reason));
        }
    }

    drop(catalog_coord.flush_after_mutation().await);
    drop(session_coord.refresh_session(sid, false, true).await);
    encode_result(
        "manageMessageQueue",
        ManageMessageQueueResult {
            state: applied_state,
            reason: reject_reason,
        },
    )
}

type RoostMqPlan = (
    Vec<Value>,
    ManageMessageQueueResultState,
    Option<String>,
    Option<(usize, String, Value)>,
);

#[allow(clippy::too_many_arguments)]
fn plan_roost_mq_mutation(
    parsed: &ManageMessageQueueParams,
    mq: &[Value],
    now_ms: u64,
    root_val: &Value,
    meta_fields: &BTreeMap<String, Value>,
    resolved_role: Option<&ResolvedRoleForSave>,
    rotated_turn_id: Option<&str>,
    caller_user_id: Option<&str>,
) -> PortResult<RoostMqPlan> {
    let find_idx = |target_id: &str| -> Option<usize> {
        mq.iter()
            .position(|item| mq_item_matches_explicit_id(item, target_id))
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
            if ordered_ids.is_empty() {
                return Ok((
                    vec![],
                    ManageMessageQueueResultState::Rejected,
                    Some("invalid_order".to_string()),
                    None,
                ));
            }
            let ops = queue_order_ops(mq, ordered_ids, |item, _, id| {
                mq_item_matches_explicit_id(item, id)
            });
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
            if mq
                .get(idx)
                .and_then(|item| item.get("isEditing"))
                .and_then(Value::as_bool)
                != Some(true)
            {
                return Ok((vec![], ManageMessageQueueResultState::Ok, None, None));
            }
            Ok((
                queue_edit_ops(idx, None).to_vec(),
                ManageMessageQueueResultState::Ok,
                None,
                None,
            ))
        }
        ManageMessageQueueParams::Save {
            item_id,
            user_id,
            user_name,
            config_changed,
            agent_role_id,
            ..
        } => {
            let Some(idx) = find_idx(item_id) else {
                return Ok((vec![], ManageMessageQueueResultState::Gone, None, None));
            };
            let Some(existing) = mq.get(idx) else {
                return Ok((vec![], ManageMessageQueueResultState::Gone, None, None));
            };
            let original = existing.get("acpSessionConfig").unwrap_or(&Value::Null);
            let Value::Object(mut cfg) = normalize_roost_input_config(original, "", meta_fields)
            else {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "invalid_queue_config",
                ));
            };
            let current_task = apply_queue_edit(parsed, &mut cfg, false)?;
            if *config_changed != Some(false) {
                if let Some(role_param) = agent_role_id {
                    let requested = role_param
                        .as_deref()
                        .map(lody_core::js_trim)
                        .filter(|s| !s.is_empty());
                    if requested.is_none() {
                        cfg.insert("agentRoleId".to_string(), Value::Null);
                    } else if let Some(role) = resolved_role {
                        if !role_run_config_applied(&role.pinned_run_config, &cfg) {
                            return Err(PortError::new(
                                PortErrorKind::InvalidInput,
                                "role_changed",
                            ));
                        }
                        cfg.insert("agentRoleId".to_string(), json!(role.id));
                        cfg.insert("agentRoleRevision".to_string(), json!(role.revision));
                        cfg.insert(
                            "agentRoleSnapshot".to_string(),
                            json!({
                                "id": role.id,
                                "revision": role.revision,
                                "name": role.name,
                                "emoji": role.emoji,
                            }),
                        );
                        if let Some(ref mem) = role.memory {
                            cfg.insert("memory".to_string(), mem.clone());
                        } else {
                            cfg.remove("memory");
                        }
                    }
                } else if *config_changed == Some(true)
                    && let Some(orig_cfg) = original.as_object()
                    && orig_cfg
                        .get("agentRoleId")
                        .and_then(Value::as_str)
                        .is_some_and(|s| !s.trim().is_empty())
                    && run_config_drifted_from_role(orig_cfg, &cfg)
                {
                    cfg.insert("agentRoleId".to_string(), Value::Null);
                }
                if cfg.get("agentRoleId").is_none_or(Value::is_null) {
                    cfg.remove("agentRoleRevision");
                    cfg.remove("agentRoleSnapshot");
                    cfg.remove("memory");
                }
            }

            let effective_uid = caller_user_id
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| user_id.trim());
            let prev_uid = trimmed_str(existing.get("userId"));
            let effective_turn_id = rotated_turn_id
                .map(ToOwned::to_owned)
                .or_else(|| mq_item_turn_id(existing).map(ToOwned::to_owned))
                .unwrap_or_else(|| item_id.clone());

            let cfg_val = Value::Object(cfg);
            let mut ops = queue_save_ops(idx, &current_task, &cfg_val);
            if !effective_uid.is_empty() {
                ops.push(json!({
                    "op": "set",
                    "path": ["mq", idx, "userId"],
                    "value": effective_uid,
                }));
                push_map_entry_set_op(
                    &mut ops,
                    root_val,
                    "humanInputReceipts",
                    &effective_turn_id,
                    json!({ "userId": effective_uid }),
                );
            }
            if let Some(name) = user_name
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                ops.push(json!({
                    "op": "set",
                    "path": ["mq", idx, "userName"],
                    "value": name,
                }));
            } else if prev_uid.as_deref() != Some(effective_uid)
                && existing.get("userName").is_some()
            {
                ops.push(json!({
                    "op": "unset",
                    "path": ["mq", idx, "userName"],
                }));
            }
            if prev_uid.as_deref() != Some(effective_uid) && existing.get("author").is_some() {
                ops.push(json!({
                    "op": "unset",
                    "path": ["mq", idx, "author"],
                }));
            }
            if existing.get("derivedFrom").is_some() {
                ops.push(json!({
                    "op": "unset",
                    "path": ["mq", idx, "derivedFrom"],
                }));
            }
            if let Some(rotated) = rotated_turn_id {
                ops.push(json!({
                    "op": "set",
                    "path": ["mq", idx, "userTurnId"],
                    "value": rotated,
                }));
                ops.push(json!({
                    "op": "set",
                    "path": ["mq", idx, "operationId"],
                    "value": format!("queue:{rotated}"),
                }));
            }

            Ok((
                ops,
                ManageMessageQueueResultState::Ok,
                None,
                Some((idx, effective_turn_id, cfg_val)),
            ))
        }
        ManageMessageQueueParams::Send { .. } => {
            Ok((vec![], ManageMessageQueueResultState::Ok, None, None))
        }
    }
}

/// Promotes a queued `:s:<sid>` `mq` item into `{ws}:sh:{sid}` for Roost `manageMessageQueue(send)`
/// (`REQ-WRITE-07`, `REQ-WRITE-10`).
///
/// Ordering:
/// 1. Step A: Persist `humanInputReceipts[turn_id]` in `:s:<sid>` and confirm `[doc]` upload first
///    so workspace-level 403 / offline exits cleanly with 0 Roost writes and `mq` intact.
/// 2. Step B: Write any `supersession` retiring a burned primary, seal `T_new`, track via
///    `RoostPendingUploadTracker`, and confirm `[roost]` upload:
///    - Roost-only 403 / Terminal: keep `mq`, set `last_error_403 = true`, record burned primary
///      keyed by `stable_mq_key` -> `Unknown`.
///    - `OfflineOrTimeout`: mark `uncertain_input`, clear any retired burn, CAS-remove `mq` -> `Unknown`.
///    - `Confirmed`: clear pre-sync suppression via `upload_tracker.finish`, clear retired burn, proceed.
/// 3. Step C (doc-before-meta): CAS-remove `mq` + clear `meta.queuePaused` and confirm `[doc]`
///    upload BEFORE publishing `:meta` so `:meta` never head-of-line blocks `mq` deletion.
/// 4. Step D: Monotonic `:meta` CAS (`publish_roost_latest_user_msg_cas`), confirm `[:meta]`, clear
///    `uncertain_input`, and fire best-effort `session/dispatch-turn` ONLY when `!replayed && should_dispatch`.
#[allow(clippy::too_many_arguments)]
async fn promote_roost_queued_item_to_stream(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    ns: &Namespace,
    sid: &SessionId,
    doc: &DocHandle,
    meta_fields: &BTreeMap<String, Value>,
    catalog_coord: &Arc<WorkspaceCatalogCoordinator>,
    session_coord: &Arc<WorkspaceSessionCoordinator>,
    caller_machine_id: &str,
    item_id: &str,
    now_ms: u64,
) -> PortResult<ManageMessageQueueResult> {
    let machine_id =
        match resolve_authoritative_roost_machine_id(meta_fields, caller_machine_id, false) {
            Ok(mid) => mid,
            Err(reason) => return Ok(rejected(reason)),
        };
    let (_, root_val) = match read_session_doc_root_strict(runtime, ns, ws, sid).await {
        Ok(pair) => pair,
        Err(err) if err.kind == PortErrorKind::NotFound => return Ok(gone()),
        Err(err) if err.kind == PortErrorKind::Forbidden => {
            let reason = resolve_canonical_forbidden_reason(runtime, ws, &err.message, false).await;
            return Ok(rejected(reason));
        }
        Err(err) => return Err(err),
    };
    let mq = root_val
        .get("mq")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    let Some((item_idx, item)) = mq
        .iter()
        .enumerate()
        .find(|(_, entry)| mq_item_matches_explicit_id(entry, item_id))
    else {
        return Ok(gone());
    };
    let Some(raw_input_config) = item
        .get("acpSessionConfig")
        .filter(|v| v.is_object())
        .cloned()
    else {
        return Ok(rejected("invalid_queue"));
    };

    let stable_mq_key = stable_mq_item_key(item, item_id);
    let burned_primary = match peek_roost_burned_primary(runtime, ns, ws, sid, &stable_mq_key).await
    {
        Ok(rec) => rec,
        Err(err) if err.kind == PortErrorKind::Forbidden => {
            let reason = resolve_canonical_forbidden_reason(runtime, ws, &err.message, false).await;
            return Ok(rejected(reason));
        }
        Err(err) => return Err(err),
    };

    let fallback_prompt = item.get("task").and_then(Value::as_str).unwrap_or("");
    let input_config =
        normalize_roost_input_config(&raw_input_config, fallback_prompt, meta_fields);

    let identity = match resolve_roost_promoted_mq_turn_identity(
        runtime,
        ws,
        &root_val,
        item,
        item_id,
        burned_primary.is_some(),
        &raw_input_config,
        &input_config,
        now_ms,
    )
    .await
    {
        Ok(identity) => identity,
        Err(err) if err.kind == PortErrorKind::Forbidden => {
            let reason = resolve_canonical_forbidden_reason(runtime, ws, &err.message, false).await;
            return Ok(rejected(reason));
        }
        Err(err) => return Err(err),
    };

    let duplicate_in_other_mq = mq
        .iter()
        .enumerate()
        .any(|(i, row)| i != item_idx && mq_item_matches_explicit_id(row, &identity.turn_id));
    if duplicate_in_other_mq {
        return Ok(rejected("message_not_queued"));
    }
    let (owner_b64, owner_hex) = match load_roost_writer_identity(runtime).await {
        Ok(pair) => pair,
        Err(err) if err.kind == PortErrorKind::Forbidden => {
            let reason = resolve_canonical_forbidden_reason(runtime, ws, &err.message, false).await;
            return Ok(rejected(reason));
        }
        Err(err) => return Err(err),
    };
    let existing_same_owner_primary = if burned_primary.is_none() {
        match inspect_roost_existing_primary_ownership(
            runtime,
            ns,
            ws,
            sid,
            session_coord,
            &identity.turn_id,
            &owner_hex,
        )
        .await
        {
            Ok(ExistingPrimaryOwnership::ForeignOwner) => {
                return Ok(rejected("message_not_queued"));
            }
            Ok(ExistingPrimaryOwnership::SameOwner { primary_turn_id }) => Some(primary_turn_id),
            Ok(ExistingPrimaryOwnership::Absent) => None,
            Err(err) if err.kind == PortErrorKind::Forbidden => {
                let reason =
                    resolve_canonical_forbidden_reason(runtime, ws, &err.message, false).await;
                return Ok(rejected(reason));
            }
            Err(err) => return Err(err),
        }
    } else {
        None
    };

    let e2ee_intent = match resolve_roost_e2ee_intent(
        runtime,
        ws,
        &machine_id,
        sid,
        &identity.turn_id,
        &raw_input_config,
        &input_config,
        identity.existing_intent.clone(),
    )
    .await
    {
        Ok(intent) => intent,
        Err(err) if err.kind == PortErrorKind::Forbidden => {
            let reason = resolve_canonical_forbidden_reason(runtime, ws, &err.message, false).await;
            return Ok(rejected(reason));
        }
        Err(err) if err.kind == PortErrorKind::InvalidInput => return Ok(rejected(err.message)),
        Err(err) => return Err(err),
    };
    let remote_configured = session_coord.is_remote_configured();
    let encrypted = matches!(
        runtime.e2ee_engine().workspace_security_mode(ws),
        WorkspaceSecurityMode::Encrypted { .. }
    );

    // Step A: Persist `humanInputReceipts` in `:s:<sid>` and confirm `[doc]` BEFORE writing Roost
    // so workspace-level 403 / offline exits cleanly with 0 Roost writes and `mq` intact.
    if let Some(block_reason) = check_mid_call_local_write_block_reason(runtime, ws).await {
        return Ok(rejected(block_reason));
    }
    let receipt_doc = match persist_roost_control_receipt(
        doc,
        ReadMode::LocalOnly,
        &identity.turn_id,
        &identity.user_id,
        None,
    )
    .await
    {
        Ok(doc_val) => doc_val,
        Err(err) if err.kind == PortErrorKind::Forbidden => {
            let reason = resolve_canonical_forbidden_reason(runtime, ws, &err.message, false).await;
            return Ok(rejected(reason));
        }
        Err(err) => return Err(err),
    };
    session_coord.set_doc_value_and_flush(sid, receipt_doc);
    let doc_room = RoomKey::doc(session_doc_id(sid));
    let doc_pre_upload = confirm_room_upload_bounded(
        runtime,
        ns,
        ws,
        sid,
        std::slice::from_ref(&doc_room),
        remote_configured,
        ROOST_UPLOAD_ACK_TIMEOUT_MS,
    )
    .await;
    if let Some(reason) = doc_pre_upload.failure_reason(None) {
        drop(session_coord.refresh_session(sid, false, true).await);
        return Ok(unknown(reason));
    }

    // Step B: Retire any burned primary via `supersession`, then seal `T_new`, track via
    // `RoostPendingUploadTracker`, and confirm `[roost]` upload.
    if let Some(block_reason) = check_mid_call_local_write_block_reason(runtime, ws).await {
        drop(session_coord.refresh_session(sid, false, true).await);
        return Ok(unknown(Some(block_reason)));
    }
    if let Some(ref burned) = burned_primary {
        if let Err(err) = retire_burned_primary_supersession(ns, ws, sid, &owner_b64, burned).await
        {
            let reason = resolve_post_commit_error_reason(runtime, ws, &err).await;
            drop(session_coord.refresh_session(sid, false, true).await);
            return Ok(unknown(Some(reason)));
        }
        if let Some(block_reason) = check_mid_call_local_write_block_reason(runtime, ws).await {
            drop(session_coord.refresh_session(sid, false, true).await);
            return Ok(unknown(Some(block_reason)));
        }
    }

    let track_owed = !lody_ports::is_local_workspace_id(&ws.0)
        && (remote_configured || runtime.remote_streams_configured());
    let owed_guard = if track_owed {
        match runtime.owed_owner().begin_session_write(ws, sid).await {
            Ok(guard) => Some(guard),
            Err(err) => {
                let reason = resolve_post_commit_error_reason(runtime, ws, &err).await;
                drop(session_coord.refresh_session(sid, false, true).await);
                return Ok(unknown(Some(reason)));
            }
        }
    } else {
        None
    };

    // Human promotion omits `derivedFrom` so member-signed entries pass TS/Rust E2EE verification.
    let roost = ns.roost(session_roost_id(ws, sid));
    let pending_burn_key_owned = burned_primary.as_ref().map(|_| stable_mq_key.clone());
    let write_res = if let Some(primary_turn_id) = existing_same_owner_primary {
        if track_owed {
            persist_pending_roost_dispatch(
                ns,
                ws,
                sid,
                &identity.turn_id,
                Some(&primary_turn_id),
                Some(&stable_mq_key),
                pending_burn_key_owned.as_deref(),
                now_ms,
            )
            .await;
        }
        AtomicRoostWriteResult {
            turn_id_hex: Some(primary_turn_id),
            sealed_hash: None,
            replayed: true,
        }
    } else {
        let roost_entry = build_roost_user_entry(RoostUserEntryInput {
            turn_id: &identity.turn_id,
            user_id: &identity.user_id,
            timestamp: &identity.timestamp,
            input_config: &input_config,
            fallback_prompt,
            author: identity.author.as_ref(),
            user_name: identity.user_name.as_deref(),
            e2ee_intent: e2ee_intent.as_deref(),
            derived_from: None,
            background_task_id: item.get("backgroundTaskId").and_then(Value::as_str),
            is_steer: false,
            meta_fields,
        });
        let envelope = build_lody_message_envelope(&identity.turn_id, "primary", &roost_entry);
        let key_b64 = roost_binding_key_b64("message", &identity.turn_id, "primary");
        let parents = super::roost_write::latest_sealed_parent(&roost).await;
        let extra_puts = if track_owed {
            let disp = PendingRoostDispatchRecord {
                logical_turn_id: identity.turn_id.clone(),
                physical_turn_id: None,
                created_at_ms: i64::try_from(now_ms).unwrap_or(i64::MAX),
                mq_item_id: Some(stable_mq_key.clone()),
                burned_mq_key: pending_burn_key_owned.clone(),
            };
            match crate::owed_dispatch::pending_dispatch_index_put(&disp) {
                Ok(put) => vec![put],
                Err(err) => {
                    drop(owed_guard);
                    runtime
                        .owed_owner()
                        .maybe_remove_session_index(ws, sid, ns)
                        .await;
                    let reason = resolve_post_commit_error_reason(runtime, ws, &err).await;
                    drop(session_coord.refresh_session(sid, false, true).await);
                    return Ok(unknown(Some(reason)));
                }
            }
        } else {
            Vec::new()
        };
        match super::roost_write::atomic_write_and_seal_roost_turn_with_parents_and_puts(
            ns, ws, sid, &owner_b64, &key_b64, &envelope, parents, extra_puts,
        )
        .await
        {
            Ok(res) => res,
            Err(err) => {
                drop(owed_guard);
                if track_owed {
                    runtime
                        .owed_owner()
                        .maybe_remove_session_index(ws, sid, ns)
                        .await;
                }
                let reason = resolve_post_commit_error_reason(runtime, ws, &err).await;
                drop(session_coord.refresh_session(sid, false, true).await);
                return Ok(unknown(Some(reason)));
            }
        }
    };

    Ok(Box::pin(finish_promote_roost_mq_item(SealedPromoteMqItem {
        runtime,
        ws,
        ns,
        sid,
        doc,
        catalog_coord,
        session_coord,
        machine_id,
        owner_b64,
        owner_hex,
        stable_mq_key,
        burned_primary,
        identity,
        input_config,
        write_res,
        now_ms,
        remote_configured,
        encrypted,
        track_owed,
        owed_guard,
    }))
    .await)
}

struct SealedPromoteMqItem<'a> {
    runtime: &'a LodyClientRuntime,
    ws: &'a WorkspaceId,
    ns: &'a Namespace,
    sid: &'a SessionId,
    doc: &'a DocHandle,
    catalog_coord: &'a Arc<WorkspaceCatalogCoordinator>,
    session_coord: &'a Arc<WorkspaceSessionCoordinator>,
    machine_id: String,
    owner_b64: String,
    owner_hex: String,
    stable_mq_key: String,
    burned_primary: Option<crate::roost_index_client::BurnedPrimaryRecord>,
    identity: PromotedMqIdentity,
    input_config: Value,
    write_res: AtomicRoostWriteResult,
    now_ms: u64,
    remote_configured: bool,
    encrypted: bool,
    track_owed: bool,
    owed_guard: Option<crate::owed_dispatch::OwedWriteGuard>,
}

/// Phase 2 (post-seal, infallible return type) for `manageMessageQueue(send)` Roost promotion.
async fn finish_promote_roost_mq_item(sealed: SealedPromoteMqItem<'_>) -> ManageMessageQueueResult {
    let SealedPromoteMqItem {
        runtime,
        ws,
        ns,
        sid,
        doc,
        catalog_coord,
        session_coord,
        machine_id,
        owner_b64,
        owner_hex,
        stable_mq_key,
        burned_primary,
        identity,
        input_config,
        write_res,
        now_ms,
        remote_configured,
        encrypted,
        track_owed,
        owed_guard,
    } = sealed;

    let doc_room = RoomKey::doc(session_doc_id(sid));
    let pending_burn_key = burned_primary.as_ref().map(|_| stable_mq_key.as_str());
    if track_owed && (write_res.turn_id_hex.is_some() || write_res.replayed) {
        persist_pending_roost_dispatch(
            ns,
            ws,
            sid,
            &identity.turn_id,
            write_res.turn_id_hex.as_deref(),
            Some(&stable_mq_key),
            pending_burn_key,
            now_ms,
        )
        .await;
    }
    drop(owed_guard);

    let upload_tracker = match RoostPendingUploadTracker::begin(
        runtime,
        ns,
        ws,
        sid,
        session_coord,
        &write_res,
        "user_turn",
        &identity.turn_id,
        now_ms,
        remote_configured,
    )
    .await
    {
        Ok(tracker) => tracker,
        Err(err) => {
            session_coord.mark_uncertain_input(sid, identity.turn_id.clone());
            if track_owed && err.kind != PortErrorKind::Forbidden {
                runtime.owed_owner().schedule_session(ws, sid);
            }
            let reason = resolve_post_commit_error_reason(runtime, ws, &err).await;
            drop(session_coord.refresh_session(sid, false, true).await);
            return unknown(Some(reason));
        }
    };

    let roost_room = RoomKey::new(RoomKind::RoostStream, session_roost_id(ws, sid));
    let roost_upload = confirm_room_upload_bounded(
        runtime,
        ns,
        ws,
        sid,
        &[roost_room],
        remote_configured,
        ROOST_UPLOAD_ACK_TIMEOUT_MS,
    )
    .await;
    if let Err(err) = upload_tracker.finish(runtime, ws, &roost_upload).await {
        session_coord.mark_uncertain_input(sid, identity.turn_id.clone());
        if track_owed {
            runtime.owed_owner().schedule_session(ws, sid);
        }
        let reason = resolve_post_commit_error_reason(runtime, ws, &err).await;
        drop(session_coord.refresh_session(sid, false, true).await);
        return unknown(Some(reason));
    }

    match roost_upload {
        RoostUploadOutcome::Terminal { reason }
        | RoostUploadOutcome::WriteBlocked { reason, .. } => {
            // Roost-only 403 / terminal: keep `mq`, `upload_tracker.finish` already persisted
            // `last_error_403 = true`, immediately seal compensating `supersession(T_old)` in
            // local SQLite, record `burn:`, and clear `disp:` so this burned primary is not
            // published to `:meta` (`REQ-WRITE-07`, `P0-1`).
            if track_owed {
                clear_pending_roost_dispatch(ns, ws, sid, &identity.turn_id).await;
                runtime
                    .owed_owner()
                    .maybe_remove_session_index(ws, sid, ns)
                    .await;
            }
            if let Err(err) = record_roost_burned_primary(
                runtime,
                ns,
                ws,
                sid,
                &owner_b64,
                &stable_mq_key,
                &write_res,
                now_ms,
            )
            .await
            {
                lody_telemetry::tracing::warn!(
                    session_id = %sid.0,
                    error = %err.message,
                    "record_roost_burned_primary failed in promote_roost_queued_item_to_stream"
                );
            }
            runtime.note_local_edit(
                ws,
                lody_ports::DataPlaneRoom::RoostStream {
                    session_id: sid.0.clone(),
                },
            );
            drop(session_coord.refresh_session(sid, false, true).await);
            return unknown(Some(reason));
        }
        RoostUploadOutcome::OfflineOrTimeout { reason } => {
            // `T_new` is durable in local SQLite outbox: mark uncertain, CAS-remove `mq` FIRST,
            // clear any retired `burn:` only AFTER `mq` removal commits, and keep durable `disp:`
            // so `OwedDispatchOwner` publishes `:meta.latestUserMsgId` once `[roost, doc]` reach
            // cloud (`P1-4`).
            session_coord.mark_uncertain_input(sid, identity.turn_id.clone());
            if let Some(block_reason) = check_mid_call_local_write_block_reason(runtime, ws).await {
                drop(session_coord.refresh_session(sid, false, true).await);
                return unknown(Some(block_reason));
            }
            match remove_mq_item_doc_cas(doc, ReadMode::LocalOnly, &stable_mq_key, false).await {
                Ok(post_mq_doc) => {
                    session_coord.set_doc_value_and_flush(sid, post_mq_doc);
                    let mut remaining_burn_key = pending_burn_key;
                    if burned_primary.is_some()
                        && clear_roost_burned_primary(runtime, ns, ws, sid, &stable_mq_key)
                            .await
                            .is_ok()
                    {
                        remaining_burn_key = None;
                    }
                    if track_owed {
                        persist_pending_roost_dispatch(
                            ns,
                            ws,
                            sid,
                            &identity.turn_id,
                            write_res.turn_id_hex.as_deref(),
                            None,
                            remaining_burn_key,
                            now_ms,
                        )
                        .await;
                    }
                }
                Err(err) => {
                    let retryable = track_owed && err.kind != PortErrorKind::Forbidden;
                    if retryable {
                        persist_pending_roost_dispatch(
                            ns,
                            ws,
                            sid,
                            &identity.turn_id,
                            write_res.turn_id_hex.as_deref(),
                            Some(&stable_mq_key),
                            pending_burn_key,
                            now_ms,
                        )
                        .await;
                    }
                    let fail_reason = if err.kind == PortErrorKind::Forbidden {
                        Some(
                            resolve_canonical_forbidden_reason(runtime, ws, &err.message, false)
                                .await,
                        )
                    } else {
                        reason.or(Some(err.message))
                    };
                    drop(session_coord.refresh_session(sid, false, true).await);
                    if retryable {
                        session_coord.schedule_pending_dispatch_retry(sid);
                        runtime.owed_owner().schedule_session(ws, sid);
                    }
                    return unknown(fail_reason);
                }
            }
            runtime.note_local_edit(
                ws,
                lody_ports::DataPlaneRoom::RoostStream {
                    session_id: sid.0.clone(),
                },
            );
            drop(session_coord.refresh_session(sid, false, true).await);
            if track_owed {
                session_coord.schedule_pending_dispatch_retry(sid);
                runtime.owed_owner().schedule_session(ws, sid);
            }
            return unknown(reason);
        }
        RoostUploadOutcome::Confirmed => {}
    }

    // Step C: `[roost]` is Confirmed — CAS-remove `mq` + clear `meta.queuePaused` FIRST, clear
    // any retired `burn:` only AFTER `mq` removal commits, and confirm `[doc]` upload BEFORE
    // writing `:meta` (doc-before-meta, `P1-4`).
    session_coord.mark_uncertain_input(sid, identity.turn_id.clone());
    if let Some(block_reason) = check_mid_call_local_write_block_reason(runtime, ws).await {
        drop(session_coord.refresh_session(sid, false, true).await);
        return unknown(Some(block_reason));
    }

    let post_mq_doc =
        match remove_mq_item_doc_cas(doc, ReadMode::LocalOnly, &stable_mq_key, true).await {
            Ok(doc_val) => doc_val,
            Err(err) => {
                let retryable = track_owed && err.kind != PortErrorKind::Forbidden;
                if retryable {
                    persist_pending_roost_dispatch(
                        ns,
                        ws,
                        sid,
                        &identity.turn_id,
                        write_res.turn_id_hex.as_deref(),
                        Some(&stable_mq_key),
                        pending_burn_key,
                        now_ms,
                    )
                    .await;
                }
                let fail_reason = resolve_post_commit_error_reason(runtime, ws, &err).await;
                drop(session_coord.refresh_session(sid, false, true).await);
                if retryable {
                    session_coord.schedule_pending_dispatch_retry(sid);
                    runtime.owed_owner().schedule_session(ws, sid);
                }
                return unknown(Some(fail_reason));
            }
        };
    session_coord.set_doc_value_and_flush(sid, post_mq_doc);
    let mut remaining_burn_key = pending_burn_key;
    if burned_primary.is_some() {
        match clear_roost_burned_primary(runtime, ns, ws, sid, &stable_mq_key).await {
            Ok(()) => {
                remaining_burn_key = None;
            }
            Err(err) => {
                let retryable = track_owed && err.kind != PortErrorKind::Forbidden;
                if retryable {
                    persist_pending_roost_dispatch(
                        ns,
                        ws,
                        sid,
                        &identity.turn_id,
                        write_res.turn_id_hex.as_deref(),
                        None,
                        remaining_burn_key,
                        now_ms,
                    )
                    .await;
                }
                let fail_reason = resolve_post_commit_error_reason(runtime, ws, &err).await;
                drop(session_coord.refresh_session(sid, false, true).await);
                if retryable {
                    session_coord.schedule_pending_dispatch_retry(sid);
                    runtime.owed_owner().schedule_session(ws, sid);
                }
                return unknown(Some(fail_reason));
            }
        }
    }
    if track_owed {
        persist_pending_roost_dispatch(
            ns,
            ws,
            sid,
            &identity.turn_id,
            write_res.turn_id_hex.as_deref(),
            None,
            remaining_burn_key,
            now_ms,
        )
        .await;
    }

    let doc_post_upload = confirm_room_upload_bounded(
        runtime,
        ns,
        ws,
        sid,
        std::slice::from_ref(&doc_room),
        remote_configured,
        ROOST_UPLOAD_ACK_TIMEOUT_MS,
    )
    .await;
    match doc_post_upload {
        RoostUploadOutcome::Confirmed => {}
        RoostUploadOutcome::Terminal { reason }
        | RoostUploadOutcome::WriteBlocked { reason, .. } => {
            if track_owed {
                clear_pending_roost_dispatch(ns, ws, sid, &identity.turn_id).await;
                runtime
                    .owed_owner()
                    .maybe_remove_session_index(ws, sid, ns)
                    .await;
            }
            drop(session_coord.refresh_session(sid, false, true).await);
            return unknown(Some(reason));
        }
        RoostUploadOutcome::OfflineOrTimeout { reason } => {
            drop(session_coord.refresh_session(sid, false, true).await);
            if track_owed {
                session_coord.schedule_pending_dispatch_retry(sid);
                runtime.owed_owner().schedule_session(ws, sid);
            }
            return unknown(reason);
        }
    }

    // Step D: Publish monotonic `:meta.latestUserMsgId`, confirm `[:meta]`, clear uncertain, and
    // fire best-effort `session/dispatch-turn` ONLY when `!write_res.replayed && should_dispatch`.
    if let Some(block_reason) = check_mid_call_local_write_block_reason(runtime, ws).await {
        drop(session_coord.refresh_session(sid, false, true).await);
        return unknown(Some(block_reason));
    }
    let published_latest = match Box::pin(publish_roost_latest_user_msg_cas(
        runtime,
        ws,
        ns,
        sid,
        &identity.turn_id,
        write_res.turn_id_hex.as_deref(),
        now_ms,
        remote_configured,
        encrypted,
        Some(owner_hex.as_str()),
    ))
    .await
    {
        Ok(published) => published,
        Err(err) => {
            let retryable = track_owed && err.kind != PortErrorKind::Forbidden;
            let reason = resolve_post_commit_error_reason(runtime, ws, &err).await;
            if let Err(flush_err) = catalog_coord.flush_after_mutation().await {
                lody_telemetry::tracing::warn!(
                    session_id = %sid.0,
                    error = %flush_err,
                    "catalog flush after mq promote meta CAS failure failed"
                );
            }
            drop(session_coord.refresh_session(sid, false, true).await);
            if retryable {
                session_coord.schedule_pending_dispatch_retry(sid);
                runtime.owed_owner().schedule_session(ws, sid);
            }
            return unknown(Some(reason));
        }
    };
    let meta_upload = confirm_room_upload_bounded(
        runtime,
        ns,
        ws,
        sid,
        &[RoomKey::meta()],
        remote_configured,
        ROOST_UPLOAD_ACK_TIMEOUT_MS,
    )
    .await;
    match meta_upload {
        RoostUploadOutcome::Confirmed => {
            clear_pending_roost_dispatch(ns, ws, sid, &identity.turn_id).await;
            if track_owed {
                runtime
                    .owed_owner()
                    .maybe_remove_session_index(ws, sid, ns)
                    .await;
            }
        }
        RoostUploadOutcome::Terminal { reason }
        | RoostUploadOutcome::WriteBlocked { reason, .. } => {
            if track_owed {
                clear_pending_roost_dispatch(ns, ws, sid, &identity.turn_id).await;
                runtime
                    .owed_owner()
                    .maybe_remove_session_index(ws, sid, ns)
                    .await;
            }
            if let Err(flush_err) = catalog_coord.flush_after_mutation().await {
                lody_telemetry::tracing::warn!(
                    session_id = %sid.0,
                    error = %flush_err,
                    "catalog flush after mq promote meta upload blocked failed"
                );
            }
            drop(session_coord.refresh_session(sid, false, true).await);
            return unknown(Some(reason));
        }
        RoostUploadOutcome::OfflineOrTimeout { reason } => {
            if let Err(flush_err) = catalog_coord.flush_after_mutation().await {
                lody_telemetry::tracing::warn!(
                    session_id = %sid.0,
                    error = %flush_err,
                    "catalog flush after mq promote meta upload timeout failed"
                );
            }
            drop(session_coord.refresh_session(sid, false, true).await);
            if track_owed {
                session_coord.schedule_pending_dispatch_retry(sid);
                runtime.owed_owner().schedule_session(ws, sid);
            }
            return unknown(reason);
        }
    }

    session_coord.clear_uncertain_input(sid, &identity.turn_id);
    let should_dispatch = if write_res.replayed {
        false
    } else if published_latest {
        true
    } else {
        load_session_meta_fields_cas(runtime, ws, sid)
            .await
            .ok()
            .is_some_and(|(_, fresh_meta)| {
                trimmed_str(fresh_meta.get("latestUserMsgId")).as_deref()
                    == Some(identity.turn_id.as_str())
                    && !meta_turn_settled_exact(&fresh_meta, &identity.turn_id)
            })
    };
    if should_dispatch
        && !machine_id.is_empty()
        && let Ok(reply) = best_effort_feature_rpc(
            runtime,
            ws,
            &machine_id,
            "session/dispatch-turn",
            json!({
                "sessionId": sid.0,
                "userTurnId": identity.turn_id,
                "userId": identity.user_id,
                "timestamp": identity.timestamp,
                "inputConfig": input_config,
            }),
        )
        .await
        && reply.get("accepted").and_then(Value::as_bool) == Some(true)
    {
        session_coord.mark_rpc_delivered(sid, identity.turn_id.clone());
    }
    if let Err(flush_err) = catalog_coord.flush_after_mutation().await {
        lody_telemetry::tracing::warn!(
            session_id = %sid.0,
            error = %flush_err,
            "catalog flush after confirmed mq promote failed"
        );
    }
    drop(session_coord.refresh_session(sid, false, true).await);
    ok_result()
}
