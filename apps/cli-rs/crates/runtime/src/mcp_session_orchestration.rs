use crate::loro_session_runner::LoroTurnSettlement;
use crate::mcp_session_read_helpers::{
    NormalizedSessionMeta, format_iso_millis, resolve_logical_parent_id,
    resolve_root_conversation_id,
};
use crate::text::non_empty_trimmed_owned;
use crate::{DaemonDependencies, DaemonRuntime};

#[path = "mcp_chat_recovery.rs"]
mod mcp_chat_recovery;
#[path = "mcp_inbox_delivery.rs"]
mod mcp_inbox_delivery;
#[path = "mcp_operation_queries.rs"]
mod mcp_operation_queries;
#[path = "mcp_operation_reconcile.rs"]
mod mcp_operation_reconcile;
#[path = "mcp_session_orchestration_batch.rs"]
mod mcp_session_orchestration_batch;
#[path = "mcp_session_orchestration_chat.rs"]
mod mcp_session_orchestration_chat;
#[path = "mcp_session_orchestration_media.rs"]
mod mcp_session_orchestration_media;
#[path = "mcp_session_role.rs"]
mod mcp_session_role;
use lody_app::{
    AppResponse, McpCreateRequest, McpOperationGetRequest, McpOrchestrationOutcome,
    McpStructuredError,
};
use lody_kernel::SessionPhase;
use lody_ports::{
    AcceptOperationOutcome, AcceptOperationRequest, CHAIN_DEPTH_MAX, DataPlaneRoom,
    DataPlaneSyncPort, LoroSessionDocMutation, OPERATION_DEFAULT_DEADLINE_MS,
    OPERATION_MAX_DEADLINE_MS, OPERATION_MIN_DEADLINE_MS, OperationItemError, OperationItemRecord,
    OperationItemStatus, OperationKind, OperationState, PortError, PortErrorKind, PortResult,
    SessionId, UserId, VerifiedPrincipal, WorkspaceId,
};
use lody_telemetry::ResultObserveExt as _;
use mcp_operation_reconcile::find_assistant_preview_in_entries;
pub(crate) use mcp_operation_reconcile::parse_canonical_command_object;
pub(crate) use mcp_session_orchestration_media::notify_wait_operation;
use mcp_session_orchestration_media::{
    build_user_turn_items_with_attachments, parse_wait_timeout_ms, resolve_run_config_for_agent,
    unpack_defaults_and_meta, validate_and_resolve_attachments,
};
use mcp_session_role::{
    McpCreateCanonicalInput, apply_role_work_context_inheritance,
    build_mcp_session_create_canonical_command, compose_agent_turn_prompt,
    resolve_mcp_session_create_role,
};
pub(crate) use mcp_session_role::{check_remote_gitlab_capability, resolve_gitlab_project};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

pub(crate) type McpOpLockMap =
    Arc<parking_lot::Mutex<BTreeMap<(String, String), std::sync::Weak<tokio::sync::Mutex<()>>>>>;

pub(super) fn ok_json(payload: Value) -> AppResponse {
    AppResponse::McpOrchestration(McpOrchestrationOutcome::Json { payload })
}

pub(super) fn err_resp(code: &str, message: impl Into<String>, retryable: bool) -> AppResponse {
    AppResponse::McpOrchestration(McpOrchestrationOutcome::Error {
        error: McpStructuredError::new(code, message, retryable),
    })
}

pub(super) fn err_struct(
    code: &str,
    message: impl Into<String>,
    retryable: bool,
) -> McpStructuredError {
    McpStructuredError::new(code, message, retryable)
}

pub(super) fn map_port_err(err: PortError) -> McpStructuredError {
    let code = match err.kind() {
        PortErrorKind::Forbidden | PortErrorKind::Unauthorized => "SESSION_PERMISSION_DENIED",
        PortErrorKind::NotFound => "SESSION_NOT_FOUND",
        PortErrorKind::InvalidInput => "INVALID_INPUT",
        PortErrorKind::Conflict => "CONFLICT",
        PortErrorKind::Unavailable | PortErrorKind::CapabilityUnavailable => "UNAVAILABLE",
        PortErrorKind::EntitlementReadOnly => "FORBIDDEN",
        PortErrorKind::Timeout => "TIMEOUT",
        PortErrorKind::Internal => "INTERNAL_ERROR",
    };
    McpStructuredError::new(code, err.message().to_string(), false)
}

fn is_target_selector_lookup_error(err: &McpStructuredError) -> bool {
    matches!(
        err.code.as_str(),
        "AGENT_CONFIG_NOT_FOUND"
            | "AGENT_CONFIG_DISABLED"
            | "AGENT_CONFIG_AMBIGUOUS"
            | "PROJECT_NOT_FOUND"
            | "MCP_SERVER_NOT_FOUND"
            | "INVALID_INPUT"
    )
}

pub(super) fn reused_operation_error(operation_id: &str) -> AppResponse {
    err_resp(
        "OPERATION_ID_REUSED",
        format!("operationId '{operation_id}' was already used with different parameters"),
        false,
    )
}

pub(super) fn derive_session_title(prompt: &str) -> String {
    let single_line = prompt.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut chars = single_line.chars();
    let head: String = chars.by_ref().take(72).collect();
    if chars.next().is_some() {
        format!("{head}…")
    } else if head.is_empty() {
        "Delegated session".to_string()
    } else {
        head
    }
}

pub(super) fn sha256_hex(input: &str) -> String {
    hex::encode(Sha256::digest(input.as_bytes()))
}

pub(super) fn deterministic_uuid_v4(namespace: &str) -> String {
    let hash = Sha256::digest(namespace.as_bytes());
    let mut b = [0u8; 16];
    b.copy_from_slice(&hash[..16]);
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    format!(
        "{:02x}{:02x}{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
        b[0],
        b[1],
        b[2],
        b[3],
        b[4],
        b[5],
        b[6],
        b[7],
        b[8],
        b[9],
        b[10],
        b[11],
        b[12],
        b[13],
        b[14],
        b[15]
    )
}

/// Recursively sorts object keys and drops `null` members for stable command hashing.
pub(crate) fn canonicalize_json(val: &Value) -> Value {
    match val {
        Value::Array(items) => Value::Array(items.iter().map(canonicalize_json).collect()),
        Value::Object(map) => {
            let mut sorted = BTreeMap::new();
            for (k, v) in map {
                if !v.is_null() {
                    sorted.insert(k.clone(), canonicalize_json(v));
                }
            }
            let mut out = serde_json::Map::new();
            for (k, v) in sorted {
                out.insert(k, v);
            }
            Value::Object(out)
        }
        other => other.clone(),
    }
}

pub(super) fn parse_deadline_ms(raw: Option<&Value>) -> Result<i64, McpStructuredError> {
    let Some(val) = raw else {
        return Ok(OPERATION_DEFAULT_DEADLINE_MS);
    };
    if val.is_null() {
        return Ok(OPERATION_DEFAULT_DEADLINE_MS);
    }
    let secs = val
        .as_i64()
        .or_else(|| val.as_f64().filter(|f| f.is_finite()).map(|f| f as i64))
        .ok_or_else(|| err_struct("INVALID_INPUT", "deadlineSeconds must be an integer", false))?;
    let ms = secs.saturating_mul(1000);
    if !(OPERATION_MIN_DEADLINE_MS..=OPERATION_MAX_DEADLINE_MS).contains(&ms) {
        return Err(err_struct(
            "INVALID_INPUT",
            "deadlineSeconds must be between 60 and 604800 seconds",
            false,
        ));
    }
    Ok(ms)
}

pub(super) fn is_valid_operation_id(raw: &str) -> bool {
    let trimmed = raw.trim();
    !trimmed.is_empty() && trimmed.len() <= 128 && !trimmed.chars().any(char::is_control)
}

fn validate_unsupported_create_fields(req: &McpCreateRequest) -> Result<(), McpStructuredError> {
    if non_empty_trimmed_owned(req.agent_role_machine_id.as_deref()).is_some()
        && non_empty_trimmed_owned(req.agent_role_id.as_deref()).is_none()
    {
        return Err(err_struct(
            "INVALID_INPUT",
            "agentRoleMachineId requires agentRoleId",
            false,
        ));
    }
    if non_empty_trimmed_owned(req.session_id.as_deref()).is_some() {
        return Err(err_struct(
            "UNSUPPORTED",
            "Specifying sessionId on lody_session_create is not supported",
            false,
        ));
    }
    Ok(())
}

fn agent_config_is_selectable(cfg: &Value) -> bool {
    if cfg.get("enabled").and_then(Value::as_bool) == Some(false)
        || cfg.get("needsReview").and_then(Value::as_bool) == Some(true)
    {
        return false;
    }
    let has_cli = cfg
        .get("cliType")
        .and_then(Value::as_str)
        .is_some_and(|s| !s.trim().is_empty());
    let has_agent = cfg
        .get("agentType")
        .and_then(Value::as_str)
        .is_some_and(|s| !s.trim().is_empty());
    has_cli && has_agent
}

pub(super) fn resolve_agent_config(
    data_plane: &Arc<dyn DataPlaneSyncPort>,
    workspace_id: &WorkspaceId,
    machine_id: &str,
    selector: &str,
) -> Result<Value, McpStructuredError> {
    let trimmed = selector.trim();
    if trimmed.is_empty() {
        return Err(err_struct(
            "INVALID_INPUT",
            "agentConfigId must be a non-empty string",
            false,
        ));
    }
    if let Ok(Some(exact)) = data_plane.read_agent_config(workspace_id, machine_id, trimmed)
        && agent_config_is_selectable(&exact)
    {
        let mut val = exact;
        if let Some(obj) = val.as_object_mut() {
            obj.entry("id".to_string())
                .or_insert_with(|| json!(trimmed));
        }
        return Ok(val);
    }

    let configs = data_plane
        .list_machine_agent_configs(workspace_id, machine_id)
        .unwrap_or_default();
    let selectable: Vec<Value> = configs
        .into_iter()
        .filter(agent_config_is_selectable)
        .collect();

    if let Some(found) = selectable.iter().find(|cfg| {
        cfg.get("id")
            .and_then(Value::as_str)
            .is_some_and(|id| id == trimmed)
    }) {
        return Ok(found.clone());
    }

    let lower = trimmed.to_ascii_lowercase();
    let by_name: Vec<Value> = selectable
        .iter()
        .filter(|cfg| {
            cfg.get("name")
                .and_then(Value::as_str)
                .is_some_and(|n| n.trim().to_ascii_lowercase() == lower)
        })
        .cloned()
        .collect();
    if by_name.len() == 1 {
        return Ok(by_name.into_iter().next().unwrap_or(Value::Null));
    }
    if by_name.len() > 1 {
        return Err(err_struct(
            "AGENT_CONFIG_AMBIGUOUS",
            format!("Multiple agent configs match name '{trimmed}'"),
            false,
        ));
    }

    if trimmed.len() >= 4 {
        let by_prefix: Vec<Value> = selectable
            .iter()
            .filter(|cfg| {
                cfg.get("id")
                    .and_then(Value::as_str)
                    .is_some_and(|id| id.starts_with(trimmed))
            })
            .cloned()
            .collect();
        if by_prefix.len() == 1 {
            return Ok(by_prefix.into_iter().next().unwrap_or(Value::Null));
        }
        if by_prefix.len() > 1 {
            return Err(err_struct(
                "AGENT_CONFIG_AMBIGUOUS",
                format!("Multiple agent configs match prefix '{trimmed}'"),
                false,
            ));
        }
    }

    Err(err_struct(
        "AGENT_CONFIG_NOT_FOUND",
        format!("Agent config '{trimmed}' not found on this machine"),
        false,
    ))
}

pub(super) fn normalize_mcp_server_ids(
    data_plane: &Arc<dyn DataPlaneSyncPort>,
    workspace_id: &WorkspaceId,
    machine_id: &str,
    ids: &[String],
) -> Result<Vec<String>, McpStructuredError> {
    let available = data_plane
        .list_machine_mcp_servers(workspace_id, machine_id)
        .map_err(map_port_err)?;
    let valid_ids: BTreeSet<String> = available
        .into_iter()
        .filter_map(|v| {
            v.get("id")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned)
        })
        .collect();
    let mut out = Vec::new();
    let mut seen = BTreeSet::new();
    for raw in ids {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        if !valid_ids.contains(trimmed) {
            return Err(err_struct(
                "MCP_SERVER_NOT_FOUND",
                format!("MCP server '{trimmed}' not found on this machine"),
                false,
            ));
        }
        if seen.insert(trimmed.to_string()) {
            out.push(trimmed.to_string());
        }
    }
    Ok(out)
}

fn read_turn_chain_depth(entries: &[Value], active_turn_id: Option<&str>) -> u32 {
    if let Some(tid) = active_turn_id
        && let Some(entry) = entries.iter().rev().find(|e| {
            e.get("role").and_then(Value::as_str) == Some("user")
                && e.get("id").and_then(Value::as_str) == Some(tid)
        })
    {
        return entry
            .get("inputConfig")
            .and_then(|c| c.get("chainDepth"))
            .and_then(Value::as_u64)
            .and_then(|d| u32::try_from(d).ok())
            .unwrap_or(0);
    }
    entries
        .iter()
        .rev()
        .find(|e| e.get("role").and_then(Value::as_str) == Some("user"))
        .and_then(|e| {
            e.get("inputConfig")
                .and_then(|c| c.get("chainDepth"))
                .and_then(Value::as_u64)
                .and_then(|d| u32::try_from(d).ok())
        })
        .unwrap_or(0)
}

pub(super) fn has_collaboration_stopped(
    session_id: &str,
    metas: &BTreeMap<String, NormalizedSessionMeta>,
    raw_fields_cache: &BTreeMap<String, serde_json::Map<String, Value>>,
) -> bool {
    let mut cur = Some(session_id.to_string());
    let mut visited = BTreeSet::new();
    while let Some(sid) = cur {
        if !visited.insert(sid.clone()) {
            break;
        }
        if let Some(fields) = raw_fields_cache.get(&sid)
            && fields.get("collaborationStopped").and_then(Value::as_bool) == Some(true)
        {
            return true;
        }
        cur = metas.get(&sid).and_then(|m| {
            m.parent_session_id
                .clone()
                .or_else(|| resolve_logical_parent_id(m))
        });
    }
    false
}

pub(super) fn is_ancestor_of(
    candidate_ancestor: &str,
    descendant_sid: &str,
    metas: &BTreeMap<String, NormalizedSessionMeta>,
) -> bool {
    let mut cur = metas.get(descendant_sid).and_then(|m| {
        m.parent_session_id
            .clone()
            .or_else(|| resolve_logical_parent_id(m))
            .or_else(|| m.opened_by_session_id.clone())
    });
    let mut visited = BTreeSet::new();
    while let Some(sid) = cur {
        if sid == candidate_ancestor {
            return true;
        }
        if !visited.insert(sid.clone()) {
            break;
        }
        cur = metas.get(&sid).and_then(|m| {
            m.parent_session_id
                .clone()
                .or_else(|| resolve_logical_parent_id(m))
                .or_else(|| m.opened_by_session_id.clone())
        });
    }
    false
}

pub(super) fn last_user_input_defaults(
    entries: &[Value],
) -> (
    Option<String>,
    Option<String>,
    Option<Value>,
    Option<Vec<String>>,
) {
    let Some(last_user) = entries
        .iter()
        .rev()
        .find(|e| e.get("role").and_then(Value::as_str) == Some("user"))
    else {
        return (None, None, None, None);
    };
    let cfg = last_user.get("inputConfig");
    let mode_id = cfg
        .and_then(|c| c.get("modeId"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);
    let model_id = cfg
        .and_then(|c| c.get("modelId"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);
    let config_option_values = cfg
        .and_then(|c| c.get("configOptionValues"))
        .filter(|v| v.is_object())
        .cloned();
    let mcp_server_ids = cfg
        .and_then(|c| c.get("mcpServerIds"))
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned)
                .collect()
        });
    (mode_id, model_id, config_option_values, mcp_server_ids)
}

/// Inherits `last_cov` only when this turn did not supply explicit `configOptionValues`.
/// Strips stale inherited effort keys when `explicit_model_id` embeds a legacy `[effort]`
/// selector so an inherited Turn-1 effort cannot overwrite a Turn-2 `model[effort]` switch.
pub(super) fn merge_chat_turn_config_option_values(
    resolved_cov: Option<Value>,
    last_cov: Option<Value>,
    explicit_model_id: Option<&str>,
) -> Option<Value> {
    if resolved_cov.is_some() {
        return resolved_cov;
    }
    let mut inherited = last_cov?;
    let has_bracketed_effort = explicit_model_id
        .and_then(lody_agent::extensions::parse_legacy_codex_bracketed_model_id)
        .is_some();
    if has_bracketed_effort && let Some(obj) = inherited.as_object_mut() {
        obj.remove("reasoning_effort");
        obj.remove("effort");
        obj.remove("thought_level");
        if obj.is_empty() {
            return None;
        }
    }
    Some(inherited)
}

pub(super) fn build_delegated_author(
    invoking_sid: &str,
    invoking_meta: Option<&NormalizedSessionMeta>,
    fallback_turn_id: Option<&str>,
) -> Value {
    let mut obj = serde_json::Map::new();
    obj.insert("v".to_string(), json!(1));
    obj.insert("kind".to_string(), json!("agent"));
    obj.insert("sessionId".to_string(), json!(invoking_sid));
    let name = invoking_meta
        .and_then(|m| m.title.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("Agent");
    obj.insert("name".to_string(), json!(name));
    let turn_id = fallback_turn_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(invoking_sid);
    obj.insert("turnId".to_string(), json!(turn_id));
    Value::Object(obj)
}

pub(crate) fn build_turn_settlement_hook(
    deps: Arc<DaemonDependencies>,
    data_plane: Arc<dyn DataPlaneSyncPort>,
    wake: crate::loro_session_lifecycle::SupervisorWakeCallback,
    remote_sync_handle: Arc<parking_lot::RwLock<Option<Arc<dyn lody_ports::RemoteSyncHandle>>>>,
) -> crate::loro_session_runner::TurnSettlementHook {
    Arc::new(move |event: LoroTurnSettlement| {
        let deps = Arc::clone(&deps);
        let data_plane = Arc::clone(&data_plane);
        let wake = Arc::clone(&wake);
        let remote_sync_handle = Arc::clone(&remote_sync_handle);
        let settle_fut = async move {
            let now_ms = deps.clock.now_epoch_ms().as_i64();
            let mut output_text: Option<String> = None;
            let mut found_aid: Option<String> = None;
            let entries = if event.succeeded || deps.backend.is_some() {
                let meta_backend = data_plane
                    .read_session_meta_entry(&event.workspace_id, &event.session_id)
                    .ok()
                    .flatten()
                    .and_then(|m| m.history_backend);
                if meta_backend.as_deref() == Some("roost") {
                    data_plane
                        .roost_read_raw_entries(&event.workspace_id, &event.session_id)
                        .unwrap_or_default()
                } else {
                    data_plane
                        .read_loro_session_history_entries(&event.workspace_id, &event.session_id)
                        .unwrap_or_default()
                }
            } else {
                Vec::new()
            };
            if event.succeeded {
                let (matched_aid, preview) = find_assistant_preview_in_entries(
                    &entries,
                    Some(event.assistant_id.as_str()),
                    &event.turn_ids,
                );
                found_aid = matched_aid;
                output_text = preview;
            }

            let (status, error, skip_receipt) = if event.cancelled {
                (
                    OperationItemStatus::Cancelled,
                    Some(OperationItemError {
                        code: if event.user_stop {
                            "USER_STOPPED".to_string()
                        } else {
                            "TARGET_CANCELLED".to_string()
                        },
                        message: event
                            .error_message
                            .clone()
                            .unwrap_or_else(|| "Target turn was cancelled".to_string()),
                        retryable: false,
                    }),
                    event.user_stop,
                )
            } else if event.succeeded {
                (OperationItemStatus::Succeeded, None, false)
            } else {
                (
                    OperationItemStatus::Failed,
                    Some(OperationItemError {
                        code: "TARGET_FAILED".to_string(),
                        message: event
                            .error_message
                            .clone()
                            .unwrap_or_else(|| "Target turn failed".to_string()),
                        retryable: true,
                    }),
                    false,
                )
            };

            let trimmed_aid = event.assistant_id.trim();
            let resolved_aid = (!trimmed_aid.is_empty())
                .then(|| trimmed_aid.to_string())
                .or(found_aid);
            let assistant_opt = resolved_aid.as_deref();
            for tid in &event.turn_ids {
                match deps.inbox.settle_operation_by_target(
                    &event.session_id,
                    tid,
                    status,
                    assistant_opt,
                    output_text.as_deref(),
                    error.as_ref(),
                    skip_receipt,
                    now_ms,
                ) {
                    Ok(notices) => {
                        // The runner can signal idle before this asynchronous commit finishes.
                        if !notices.is_empty() {
                            wake(&event.workspace_id);
                        }
                        for n in notices {
                            notify_wait_operation(&n.requester_session_id, &n.operation_id);
                        }
                    }
                    Err(err) => {
                        Err::<(), _>(err).log_warn_if_err("mcp_orchestration.settle_operation");
                    }
                }
            }
            if let Some(backend) = deps.backend.as_ref().map(Arc::clone) {
                crate::mcp_cloud_wake::spawn_delegated_completion_cloud_wakes(
                    backend,
                    data_plane,
                    remote_sync_handle,
                    &deps.machine_id.0,
                    &event.workspace_id,
                    &entries,
                    &event.turn_ids,
                );
            }
        };
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            drop(handle.spawn(settle_fut));
        }
    })
}

pub(crate) struct FailedOperationSettlement<'a> {
    pub requester_session_id: &'a str,
    pub operation_id: &'a str,
    pub target_sid: &'a str,
    pub user_turn_id: &'a str,
    pub op_err: OperationItemError,
    pub standalone: bool,
    pub now_ms: i64,
    pub log_label: &'static str,
}

impl DaemonRuntime {
    pub(crate) async fn settle_failed_operation_async(
        &self,
        params: FailedOperationSettlement<'_>,
    ) {
        let deps = Arc::clone(&self.deps);
        let req_sid = params.requester_session_id.to_string();
        let op_id = params.operation_id.to_string();
        let tgt = params.target_sid.to_string();
        let tid = params.user_turn_id.to_string();
        let op_err = params.op_err;
        let standalone = params.standalone;
        let now_ms = params.now_ms;
        let log_label = params.log_label;
        if let Some(res) = tokio::task::spawn_blocking(move || {
            let out = deps.inbox.settle_operation_direct(
                &req_sid,
                &op_id,
                OperationItemStatus::Failed,
                Some(&tgt),
                Some(&tid),
                None,
                None,
                Some(&op_err),
                standalone,
                false,
                now_ms,
            );
            notify_wait_operation(&req_sid, &op_id);
            out
        })
        .await
        .warn_on_err("mcp_orchestration.settle_failed_join")
        {
            match res {
                Ok(Some(settled)) => {
                    if !standalone && settled.state == OperationState::Finished {
                        self.wake_workspace_supervisor(&WorkspaceId(settled.workspace_id));
                    }
                }
                Ok(None) => {}
                Err(err) => Err::<(), _>(err).log_warn_if_err(log_label),
            }
        }
    }

    pub(crate) async fn acquire_mcp_op_lock(
        &self,
        requester_session_id: &str,
        operation_id: &str,
    ) -> tokio::sync::OwnedMutexGuard<()> {
        let lock = {
            let mut guard = self.mcp_op_locks.lock();
            guard.retain(|_, weak| weak.strong_count() > 0);
            let key = (requester_session_id.to_string(), operation_id.to_string());
            if let Some(existing) = guard.get(&key).and_then(std::sync::Weak::upgrade) {
                existing
            } else {
                let created = Arc::new(tokio::sync::Mutex::new(()));
                guard.insert(key, Arc::downgrade(&created));
                created
            }
        };
        lock.lock_owned().await
    }

    pub(crate) fn reconcile_active_operations_from_history(&self) {
        let Some(data_plane) = &self.data_plane else {
            return;
        };
        let active = match self.deps.inbox.list_active_operations() {
            Ok(list) => list,
            Err(err) => {
                Err::<(), _>(err).log_warn_if_err("mcp_orchestration.list_active_for_reconcile");
                return;
            }
        };
        for op in &active {
            drop(self.reconcile_single_active_operation(data_plane, op, true));
        }
    }

    pub(super) async fn resolve_invoking_state(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        invoking_session_id: &SessionId,
        require_active: bool,
    ) -> Result<
        (
            UserId,
            Arc<dyn DataPlaneSyncPort>,
            BTreeMap<String, NormalizedSessionMeta>,
            BTreeMap<String, serde_json::Map<String, Value>>,
            Option<String>,
            u32,
        ),
        McpStructuredError,
    > {
        self.resolve_invoking_state_with_collab_check(
            caller,
            workspace_id,
            invoking_session_id,
            require_active,
            true,
        )
        .await
    }

    pub(super) async fn resolve_invoking_state_with_collab_check(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        invoking_session_id: &SessionId,
        require_active: bool,
        enforce_collab_stopped: bool,
    ) -> Result<
        (
            UserId,
            Arc<dyn DataPlaneSyncPort>,
            BTreeMap<String, NormalizedSessionMeta>,
            BTreeMap<String, serde_json::Map<String, Value>>,
            Option<String>,
            u32,
        ),
        McpStructuredError,
    > {
        let (requester_uid, _auth_sid) = self
            .authorize_mcp_caller(caller, workspace_id)
            .await
            .map_err(map_port_err)?;
        let data_plane = self
            .data_plane
            .as_ref()
            .ok_or_else(|| err_struct("UNAVAILABLE", "Local data plane is not attached", true))?;
        let (metas, raw_fields) = self
            .load_workspace_session_metas_with_raw(data_plane.as_ref(), workspace_id)
            .await
            .map_err(map_port_err)?;

        let actor_handle = self.session_handle(workspace_id, invoking_session_id);
        let loro_meta = metas.get(&invoking_session_id.0);
        if loro_meta.is_none() && actor_handle.is_none() {
            return Err(err_struct(
                "SESSION_NOT_FOUND",
                format!("Invoking session '{}' not found", invoking_session_id.0),
                false,
            ));
        }

        if self.is_session_archived(workspace_id, invoking_session_id)
            || loro_meta.is_some_and(|m| m.archived)
        {
            return Err(err_struct(
                "SESSION_ARCHIVED",
                format!(
                    "Archived session '{}' cannot invoke orchestration tools",
                    invoking_session_id.0
                ),
                false,
            ));
        }

        if let Some(meta) = loro_meta {
            if meta.has_explicit_owner && meta.owner_user_id != requester_uid.0 {
                return Err(err_struct(
                    "SESSION_PERMISSION_DENIED",
                    "Caller does not own the invoking session",
                    false,
                ));
            }
            if !meta.machine_id.is_empty() && meta.machine_id != self.deps.machine_id.0 {
                return Err(err_struct(
                    "MACHINE_MISMATCH",
                    "Invoking session belongs to another machine",
                    false,
                ));
            }
        }

        if enforce_collab_stopped
            && has_collaboration_stopped(&invoking_session_id.0, &metas, &raw_fields)
        {
            return Err(err_struct(
                "COLLABORATION_STOPPED",
                "Delegated orchestration has been stopped for this conversation tree",
                false,
            ));
        }

        let mut active_turn_id = None;
        let mut is_active = false;
        if let Some(handle) = &actor_handle
            && let Ok(phase) = handle.inspect_phase().await
        {
            is_active = matches!(
                phase,
                SessionPhase::Preparing { .. }
                    | SessionPhase::Running(_)
                    | SessionPhase::Settling { .. }
                    | SessionPhase::Idle {
                        retained_turn: Some(_),
                        ..
                    }
            );
            active_turn_id = match &phase {
                SessionPhase::Preparing { invocation, .. } => Some(invocation.turn_id.clone()),
                SessionPhase::Running(r) => Some(r.invocation.turn_id.clone()),
                SessionPhase::Settling { invocation, .. } => Some(invocation.turn_id.clone()),
                SessionPhase::Idle {
                    retained_turn: Some(retained),
                    ..
                } => Some(retained.invocation.turn_id.clone()),
                _ => None,
            };
        }

        if !is_active
            && let Some(runner) = &self.loro_runner
            && runner.has_active_or_warm_retained_turn(workspace_id, &invoking_session_id.0)
        {
            is_active = true;
            active_turn_id = runner
                .observed_active_turn_id(workspace_id, &invoking_session_id.0)
                .or(active_turn_id);
        }

        if !is_active && let Some(meta) = loro_meta {
            let live = self
                .resolve_session_live_and_snapshot(workspace_id, meta, false)
                .await;
            if live.0.working {
                is_active = true;
                active_turn_id = live
                    .0
                    .active_turn_id
                    .or(meta.processing_user_msg_id.clone());
            }
        }

        if require_active && !is_active {
            return Err(err_struct(
                "SESSION_NOT_ACTIVE",
                format!("parent session '{}' is not active", invoking_session_id.0),
                false,
            ));
        }

        // Only create/chat (require_active) use the delegation chain depth; skip reading the
        // invoking session's history for every other tool call.
        let (entries, _) = if require_active && let Some(meta) = loro_meta {
            self.read_session_raw_history_entries(
                workspace_id,
                &invoking_session_id.0,
                meta.history_backend.as_deref(),
            )
            .await
            .unwrap_or_default()
        } else {
            (Vec::new(), 0)
        };
        let chain_depth = read_turn_chain_depth(&entries, active_turn_id.as_deref());

        Ok((
            requester_uid,
            Arc::clone(data_plane),
            metas,
            raw_fields,
            active_turn_id,
            chain_depth,
        ))
    }

    pub(crate) async fn mcp_session_create(
        &self,
        caller: &VerifiedPrincipal,
        req: McpCreateRequest,
    ) -> PortResult<AppResponse> {
        let (raw_defaults, extra_meta) = unpack_defaults_and_meta(req.defaults.as_ref());
        let has_batch_inputs = req.items.as_ref().is_some_and(|v| !v.is_null())
            || raw_defaults.as_ref().is_some_and(|v| !v.is_null());
        if has_batch_inputs {
            return self
                .mcp_session_create_many(caller, &req, raw_defaults.as_ref(), &extra_meta)
                .await;
        }

        if let Err(err) = validate_unsupported_create_fields(&req) {
            return Ok(AppResponse::McpOrchestration(
                McpOrchestrationOutcome::Error { error: err },
            ));
        }

        let wait_timeout_ms =
            match parse_wait_timeout_ms(req.wait, extra_meta.timeout_seconds.as_ref()) {
                Ok(ms) => ms,
                Err(err) => {
                    return Ok(AppResponse::McpOrchestration(
                        McpOrchestrationOutcome::Error { error: err },
                    ));
                }
            };

        let operation_id = match non_empty_trimmed_owned(req.operation_id.as_deref()) {
            Some(id) => {
                if !is_valid_operation_id(&id) {
                    return Ok(err_resp(
                        "INVALID_INPUT",
                        "operationId must be a non-empty string under 128 characters without control chars",
                        false,
                    ));
                }
                id
            }
            None if req.wait == Some(true) => self.deps.ids.next_prefixed("op-wait"),
            None => return Ok(err_resp("INVALID_INPUT", "operationId is required", false)),
        };

        if req.resume == Some(true) {
            return self
                .mcp_operation_get(
                    caller,
                    McpOperationGetRequest {
                        workspace_id: req.workspace_id,
                        invoking_session_id: req.invoking_session_id,
                        operation_id,
                    },
                )
                .await;
        }

        let base_workdir = extra_meta
            .caller_workdir
            .as_deref()
            .map(std::path::PathBuf::from)
            .unwrap_or_else(|| self.deps.default_cwd.clone());
        let validated_attachments =
            match validate_and_resolve_attachments(req.attachments.as_ref(), &base_workdir) {
                Ok(att) => att,
                Err(err) => {
                    return Ok(AppResponse::McpOrchestration(
                        McpOrchestrationOutcome::Error { error: err },
                    ));
                }
            };

        let prompt = non_empty_trimmed_owned(req.prompt.as_deref()).unwrap_or_default();
        if prompt.is_empty() && validated_attachments.is_empty() {
            return Ok(err_resp(
                "INVALID_INPUT",
                "prompt or attachments must be provided",
                false,
            ));
        }

        let deadline_ms = match parse_deadline_ms(req.deadline_seconds.as_ref()) {
            Ok(ms) => ms,
            Err(err) => {
                return Ok(AppResponse::McpOrchestration(
                    McpOrchestrationOutcome::Error { error: err },
                ));
            }
        };

        let (requester_uid, data_plane, metas, raw_fields, invoking_active_tid, chain_depth) =
            match self
                .resolve_invoking_state(caller, &req.workspace_id, &req.invoking_session_id, true)
                .await
            {
                Ok(state) => state,
                Err(err) => {
                    return Ok(AppResponse::McpOrchestration(
                        McpOrchestrationOutcome::Error { error: err },
                    ));
                }
            };
        let trusted_source_turn_id =
            non_empty_trimmed_owned(req.source_turn_id.as_deref()).or(invoking_active_tid);

        if chain_depth >= CHAIN_DEPTH_MAX {
            return Ok(err_resp(
                "CHAIN_DEPTH_EXCEEDED",
                format!("Maximum delegation chain depth ({CHAIN_DEPTH_MAX}) exceeded"),
                false,
            ));
        }

        let deps_pre = Arc::clone(&self.deps);
        let req_sid_pre = req.invoking_session_id.0.clone();
        let op_id_pre = operation_id.clone();
        let precheck_op = match tokio::task::spawn_blocking(move || {
            deps_pre
                .inbox
                .get_operation_for_requester(&req_sid_pre, &op_id_pre)
        })
        .await
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?
        {
            Ok(found) => found,
            Err(err) => {
                return Ok(AppResponse::McpOrchestration(
                    McpOrchestrationOutcome::Error {
                        error: Self::map_inbox_port_err(err),
                    },
                ));
            }
        };
        let prechecked_retry = if let Some(existing_op) = precheck_op {
            if !mcp_operation_reconcile::existing_operation_matches_retry_identity(
                &existing_op,
                &req.workspace_id.0,
                OperationKind::SessionCreate,
                &requester_uid.0,
                trusted_source_turn_id.as_deref(),
            ) {
                return Ok(reused_operation_error(&operation_id));
            }
            let Some(stored_cmd) = mcp_operation_reconcile::parse_canonical_command_object(
                &existing_op.canonical_command_json,
            ) else {
                return Ok(reused_operation_error(&operation_id));
            };
            Some((existing_op, stored_cmd))
        } else {
            None
        };

        let local_machine_id = self.deps.machine_id.0.clone();
        let resolved_role = match resolve_mcp_session_create_role(
            self,
            data_plane.as_ref(),
            &req.workspace_id,
            &requester_uid,
            &local_machine_id,
            &req,
        )? {
            Ok(role) => role,
            Err(e) => {
                return Ok(AppResponse::McpOrchestration(
                    McpOrchestrationOutcome::Error { error: e },
                ));
            }
        };

        let target_machine_id = if let Some(ref role) = resolved_role {
            role.target.machine_id.clone()
        } else {
            match self.resolve_machine_selector(
                data_plane.as_ref(),
                &req.workspace_id,
                &requester_uid,
                req.machine_id.as_deref(),
            ) {
                Ok(mid) => mid,
                Err(err) => {
                    if let Some((_, ref stored_cmd)) = prechecked_retry
                        && err.code == "MACHINE_NOT_FOUND"
                        && stored_cmd.get("machineId").and_then(Value::as_str)
                            != non_empty_trimmed_owned(req.machine_id.as_deref()).as_deref()
                    {
                        return Ok(reused_operation_error(&operation_id));
                    }
                    return Ok(AppResponse::McpOrchestration(
                        McpOrchestrationOutcome::Error { error: err },
                    ));
                }
            }
        };
        let is_remote = target_machine_id != local_machine_id;

        let standalone = req.standalone == Some(true);
        let invoking_raw_project = raw_fields
            .get(&req.invoking_session_id.0)
            .and_then(|m| m.get("project"));
        let (inherited_work_context, effective_use_current_session_as_parent) =
            if resolved_role.is_some() {
                apply_role_work_context_inheritance(
                    self,
                    &req.workspace_id,
                    &requester_uid,
                    &local_machine_id,
                    invoking_raw_project,
                    &target_machine_id,
                    req.use_current_session_as_parent,
                    req.work_context.as_ref(),
                    standalone,
                    req.parent_conversation_id.is_some(),
                )
                .await
            } else {
                (None, req.use_current_session_as_parent)
            };
        let default_work_context = json!({ "kind": "chat" });
        let work_context_val = req
            .work_context
            .as_ref()
            .or(inherited_work_context.as_ref())
            .unwrap_or(&default_work_context);
        let Some(wc_obj) = work_context_val.as_object() else {
            return Ok(err_resp(
                "INVALID_INPUT",
                "workContext must be an object",
                false,
            ));
        };
        let wc_kind = wc_obj.get("kind").and_then(Value::as_str).map(str::trim);

        let invoking_meta = metas.get(&req.invoking_session_id.0);
        if standalone
            && (effective_use_current_session_as_parent == Some(true)
                || req
                    .parent_conversation_id
                    .as_ref()
                    .is_some_and(|v| !v.is_null()))
        {
            return Ok(err_resp(
                "INVALID_INPUT",
                "standalone=true cannot be combined with parentConversationId or useCurrentSessionAsParent",
                false,
            ));
        }
        if effective_use_current_session_as_parent == Some(true) {
            if is_remote {
                return Ok(err_resp(
                    "INVALID_INPUT",
                    "useCurrentSessionAsParent=true requires the target session to run on the invoking machine",
                    false,
                ));
            }
            if invoking_meta.is_some_and(|m| m.parent_session_id.is_some()) {
                return Ok(err_resp(
                    "INVALID_INPUT",
                    "Cannot set useCurrentSessionAsParent=true from a child session that already has parentSessionId",
                    false,
                ));
            }
            if matches!(wc_kind, Some("local" | "github" | "gitlab"))
                || wc_obj.get("projectId").is_some_and(|v| !v.is_null())
                || wc_obj.get("localProjectId").is_some_and(|v| !v.is_null())
                || wc_obj.get("worktree").is_some_and(|v| !v.is_null())
                || wc_obj.get("branch").is_some_and(|v| !v.is_null())
            {
                return Ok(err_resp(
                    "INVALID_INPUT",
                    "useCurrentSessionAsParent=true cannot be combined with a project, worktree, or branch",
                    false,
                ));
            }
        }

        let parent_conv_explicit_id = match req.parent_conversation_id.as_ref() {
            Some(Value::Null) => Some(None),
            Some(Value::String(s)) => {
                let trimmed = s.trim();
                if trimmed.is_empty() {
                    return Ok(err_resp(
                        "INVALID_INPUT",
                        "parentConversationId cannot be empty",
                        false,
                    ));
                }
                if effective_use_current_session_as_parent == Some(true) {
                    return Ok(err_resp(
                        "INVALID_INPUT",
                        "Cannot specify both parentConversationId and useCurrentSessionAsParent=true",
                        false,
                    ));
                }
                match self.resolve_session_selector(
                    Some(trimmed),
                    &req.workspace_id,
                    &req.invoking_session_id,
                    &requester_uid,
                    &metas,
                ) {
                    Ok(resolved) => Some(Some(resolved)),
                    Err(e) => {
                        return Ok(AppResponse::McpOrchestration(
                            McpOrchestrationOutcome::Error { error: e },
                        ));
                    }
                }
            }
            Some(_) => {
                return Ok(err_resp(
                    "INVALID_INPUT",
                    "parentConversationId must be a string or null",
                    false,
                ));
            }
            None => None,
        };

        let agent_cfg_selector = if let Some(ref role) = resolved_role {
            role.target.agent_config_id.clone()
        } else if let Some(sel) = non_empty_trimmed_owned(req.agent_config_id.as_deref())
            .or_else(|| invoking_meta.and_then(|m| m.agent_config_id.clone()))
        {
            sel
        } else {
            return Ok(err_resp(
                "INVALID_INPUT",
                "agentConfigId is required when invoking session has no agentConfigId",
                false,
            ));
        };

        // Manual run-config overrides are stripped when `agentRoleId` is supplied so the
        // Role's frozen target runConfig remains authoritative.
        let (
            effective_mode_id,
            effective_model_id,
            effective_config_option_values,
            effective_memory,
        ) = if let Some(ref role) = resolved_role {
            (
                non_empty_trimmed_owned(
                    role.target.run_config.get("modeId").and_then(Value::as_str),
                ),
                non_empty_trimmed_owned(
                    role.target
                        .run_config
                        .get("modelId")
                        .and_then(Value::as_str),
                ),
                role.target
                    .run_config
                    .get("configOptionValues")
                    .and_then(Value::as_object)
                    .filter(|m| !m.is_empty())
                    .map(|m| Value::Object(m.clone())),
                role.target
                    .run_config
                    .get("memory")
                    .filter(|v| v.is_object())
                    .cloned(),
            )
        } else {
            (
                non_empty_trimmed_owned(req.mode_id.as_deref()),
                non_empty_trimmed_owned(req.model_id.as_deref()),
                req.config_option_values
                    .as_ref()
                    .and_then(|cov| serde_json::to_value(cov).ok()),
                None,
            )
        };
        let canonical_att_paths: Option<Vec<String>> =
            (!validated_attachments.is_empty()).then(|| {
                validated_attachments
                    .iter()
                    .map(|a| a.resolved_path.to_string_lossy().to_string())
                    .collect()
            });

        let mut deferred_retry_mismatch = false;
        if let Some((existing_op, stored_cmd)) = prechecked_retry {
            let candidate_cmd =
                build_mcp_session_create_canonical_command(&McpCreateCanonicalInput {
                    workspace_id: &req.workspace_id.0,
                    invoking_session_id: &req.invoking_session_id.0,
                    machine_id: &target_machine_id,
                    prompt: &prompt,
                    work_context: work_context_val,
                    agent_config_id: &agent_cfg_selector,
                    resolved_role: resolved_role.as_ref(),
                    title: non_empty_trimmed_owned(req.title.as_deref()),
                    standalone,
                    parent_conversation_id: &req.parent_conversation_id,
                    use_current_session_as_parent: effective_use_current_session_as_parent,
                    delivery_mode: non_empty_trimmed_owned(req.delivery_mode.as_deref()),
                    mode_id: effective_mode_id.as_deref(),
                    model_id: effective_model_id.as_deref(),
                    config_option_values: &effective_config_option_values,
                    mcp_server_ids: &req.mcp_server_ids,
                    deadline_seconds: &req.deadline_seconds,
                });
            if let Ok(candidate_json) = serde_json::to_string(&candidate_cmd) {
                let candidate_fp = sha256_hex(&candidate_json);
                if candidate_fp == existing_op.fingerprint {
                    if existing_op.state == OperationState::Finished
                        || existing_op.items.first().is_some_and(|it| it.input_durable)
                    {
                        let now_ms = self.deps.clock.now_epoch_ms().as_i64();
                        match self
                            .resolve_locked_mcp_operation_retry(
                                crate::mcp_remote_dispatch::LockedMcpRetryCheck {
                                    data_plane: &data_plane,
                                    workspace_id: &req.workspace_id,
                                    invoking_session_id: &req.invoking_session_id.0,
                                    operation_id: &operation_id,
                                    expected_kind: OperationKind::SessionCreate,
                                    expected_fingerprint: &candidate_fp,
                                    requester_uid: &requester_uid,
                                    source_turn_id: trusted_source_turn_id.as_deref(),
                                    is_remote,
                                    ack_label: "mcp_orchestration.ack_retry",
                                    now_ms,
                                },
                            )
                            .await
                        {
                            Ok(Some(resolved)) => {
                                let snap = resolved.to_snapshot_json();
                                if let Some(timeout_ms) = wait_timeout_ms {
                                    return self
                                        .wait_for_mcp_operation(
                                            &req.workspace_id,
                                            &req.invoking_session_id.0,
                                            &operation_id,
                                            Some(&target_machine_id),
                                            timeout_ms,
                                            snap,
                                        )
                                        .await;
                                }
                                return Ok(ok_json(snap));
                            }
                            Ok(None) => {}
                            Err(err) => {
                                return Ok(AppResponse::McpOrchestration(
                                    McpOrchestrationOutcome::Error { error: err },
                                ));
                            }
                        }
                    }
                } else {
                    let stored_machine = non_empty_trimmed_owned(
                        stored_cmd.get("machineId").and_then(Value::as_str),
                    );
                    let stored_agent_cfg = non_empty_trimmed_owned(
                        stored_cmd.get("agentConfigId").and_then(Value::as_str),
                    );
                    let machine_changed = stored_machine
                        .as_deref()
                        .is_some_and(|stored| stored != target_machine_id);
                    let selector_could_normalize = !machine_changed
                        && (stored_agent_cfg.as_deref() != Some(agent_cfg_selector.as_str())
                            || wc_kind == Some("local")
                            || req.mcp_server_ids.as_ref().is_some_and(|v| !v.is_empty()));
                    if !selector_could_normalize {
                        return Ok(reused_operation_error(&operation_id));
                    }
                    deferred_retry_mismatch = true;
                }
            }
        }

        let (target_machine_id, project_value, agent_cfg, mcp_server_ids) = if is_remote {
            let prepared = match self
                .prepare_remote_create_target(
                    &data_plane,
                    &req.workspace_id,
                    &requester_uid,
                    &target_machine_id,
                    wc_obj,
                    &agent_cfg_selector,
                    req.mcp_server_ids.as_deref(),
                    None,
                )
                .await
            {
                Ok(p) => p,
                Err(e) => {
                    if deferred_retry_mismatch && is_target_selector_lookup_error(&e) {
                        return Ok(reused_operation_error(&operation_id));
                    }
                    return Ok(AppResponse::McpOrchestration(
                        McpOrchestrationOutcome::Error { error: e },
                    ));
                }
            };
            if prepared.target_machine_id != target_machine_id {
                return Ok(err_resp(
                    "SESSION_PERMISSION_DENIED",
                    "Prepared remote target machine does not match requested machineId",
                    false,
                ));
            }
            (
                prepared.target_machine_id,
                prepared.project_value,
                prepared.agent_config,
                prepared.mcp_server_ids,
            )
        } else {
            let project_value: Option<Value> = match wc_kind {
                Some("chat") => {
                    if wc_obj.get("projectId").is_some_and(|v| !v.is_null())
                        || wc_obj.get("localProjectId").is_some_and(|v| !v.is_null())
                        || wc_obj.get("worktree").is_some_and(|v| !v.is_null())
                        || wc_obj.get("branch").is_some_and(|v| !v.is_null())
                    {
                        return Ok(err_resp(
                            "INVALID_INPUT",
                            "workContext.kind='chat' cannot specify projectId, worktree, or branch",
                            false,
                        ));
                    }
                    None
                }
                Some("local") => {
                    let Some(pid) = wc_obj
                        .get("projectId")
                        .or_else(|| wc_obj.get("localProjectId"))
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    else {
                        return Ok(err_resp(
                            "INVALID_INPUT",
                            "workContext.projectId is required when kind='local'",
                            false,
                        ));
                    };
                    let use_worktree = match wc_obj.get("worktree") {
                        None | Some(Value::Null) => false,
                        Some(Value::Bool(b)) => *b,
                        Some(_) => {
                            return Ok(err_resp(
                                "INVALID_INPUT",
                                "workContext.worktree must be a boolean",
                                false,
                            ));
                        }
                    };
                    let branch = match wc_obj.get("branch") {
                        None | Some(Value::Null) => None,
                        Some(Value::String(s)) => {
                            let trimmed = s.trim();
                            if trimmed.is_empty() {
                                return Ok(err_resp(
                                    "INVALID_INPUT",
                                    "workContext.branch cannot be empty",
                                    false,
                                ));
                            }
                            Some(trimmed.to_string())
                        }
                        Some(_) => {
                            return Ok(err_resp(
                                "INVALID_INPUT",
                                "workContext.branch must be a string",
                                false,
                            ));
                        }
                    };
                    let mut proj_map = match data_plane.read_local_project_entry(
                        &req.workspace_id,
                        &local_machine_id,
                        pid,
                    ) {
                        Ok(Some(proj)) => {
                            let name = proj.get("name").and_then(Value::as_str).unwrap_or(pid);
                            let root_path =
                                proj.get("rootPath").and_then(Value::as_str).unwrap_or("");
                            serde_json::Map::from_iter([
                                ("kind".to_string(), json!("local")),
                                ("localProjectId".to_string(), json!(pid)),
                                ("name".to_string(), json!(name)),
                                ("rootPath".to_string(), json!(root_path)),
                            ])
                        }
                        _ => {
                            let store_match = self
                                .deps
                                .projects
                                .for_workspace(&req.workspace_id)
                                .and_then(|s| s.list_projects().ok())
                                .and_then(|all| all.into_iter().find(|p| p.project_id.0 == pid));
                            match store_match {
                                Some(rec) => serde_json::Map::from_iter([
                                    ("kind".to_string(), json!("local")),
                                    ("localProjectId".to_string(), json!(rec.project_id.0)),
                                    ("name".to_string(), json!(rec.name)),
                                    ("rootPath".to_string(), json!(rec.root_path)),
                                ]),
                                None => {
                                    if deferred_retry_mismatch {
                                        return Ok(reused_operation_error(&operation_id));
                                    }
                                    return Ok(err_resp(
                                        "PROJECT_NOT_FOUND",
                                        format!("Local project '{pid}' not found on this machine"),
                                        false,
                                    ));
                                }
                            }
                        }
                    };
                    if use_worktree {
                        proj_map.insert("useWorktree".to_string(), json!(true));
                    }
                    if let Some(ref b) = branch {
                        proj_map.insert("branch".to_string(), json!(b));
                    }
                    Some(Value::Object(proj_map))
                }
                Some("github") => match self
                    .resolve_github_project(&req.workspace_id, &requester_uid, wc_obj)
                    .await
                {
                    Ok(project) => Some(project),
                    Err(error) => {
                        if deferred_retry_mismatch && is_target_selector_lookup_error(&error) {
                            return Ok(reused_operation_error(&operation_id));
                        }
                        return Ok(AppResponse::McpOrchestration(
                            McpOrchestrationOutcome::Error { error },
                        ));
                    }
                },
                Some("gitlab") => match resolve_gitlab_project(wc_obj) {
                    Ok(project) => Some(project),
                    Err(error) => {
                        return Ok(AppResponse::McpOrchestration(
                            McpOrchestrationOutcome::Error { error },
                        ));
                    }
                },
                _ => {
                    return Ok(err_resp(
                        "INVALID_INPUT",
                        "workContext.kind must be 'chat', 'local', 'github' or 'gitlab'",
                        false,
                    ));
                }
            };
            let agent_cfg = match resolve_agent_config(
                &data_plane,
                &req.workspace_id,
                &local_machine_id,
                &agent_cfg_selector,
            ) {
                Ok(cfg) => cfg,
                Err(e) => {
                    if deferred_retry_mismatch && is_target_selector_lookup_error(&e) {
                        return Ok(reused_operation_error(&operation_id));
                    }
                    return Ok(AppResponse::McpOrchestration(
                        McpOrchestrationOutcome::Error { error: e },
                    ));
                }
            };
            let mcp_server_ids = match req.mcp_server_ids.as_deref() {
                Some(ids) => match normalize_mcp_server_ids(
                    &data_plane,
                    &req.workspace_id,
                    &local_machine_id,
                    ids,
                ) {
                    Ok(v) => Some(v),
                    Err(e) => {
                        if deferred_retry_mismatch && is_target_selector_lookup_error(&e) {
                            return Ok(reused_operation_error(&operation_id));
                        }
                        return Ok(AppResponse::McpOrchestration(
                            McpOrchestrationOutcome::Error { error: e },
                        ));
                    }
                },
                None => None,
            };
            (target_machine_id, project_value, agent_cfg, mcp_server_ids)
        };
        let resolved_agent_config_id = agent_cfg
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or(&agent_cfg_selector)
            .to_string();
        let cli_type = agent_cfg
            .get("cliType")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let agent_type = agent_cfg
            .get("agentType")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();

        let (effective_mode_id, effective_model_id, effective_config_option_values) =
            if resolved_role.is_some() {
                (
                    effective_mode_id,
                    effective_model_id,
                    effective_config_option_values,
                )
            } else {
                match resolve_run_config_for_agent(
                    data_plane.as_ref(),
                    &req.workspace_id,
                    &target_machine_id,
                    &agent_cfg,
                    effective_mode_id.as_deref(),
                    effective_model_id.as_deref(),
                    req.config_option_values.as_ref(),
                    &extra_meta,
                ) {
                    Ok(rc) => (rc.mode_id, rc.model_id, rc.config_option_values),
                    Err(err) => {
                        if deferred_retry_mismatch && is_target_selector_lookup_error(&err) {
                            return Ok(reused_operation_error(&operation_id));
                        }
                        return Ok(AppResponse::McpOrchestration(
                            McpOrchestrationOutcome::Error { error: err },
                        ));
                    }
                }
            };

        let mut canonical_command =
            build_mcp_session_create_canonical_command(&McpCreateCanonicalInput {
                workspace_id: &req.workspace_id.0,
                invoking_session_id: &req.invoking_session_id.0,
                machine_id: &target_machine_id,
                prompt: &prompt,
                work_context: work_context_val,
                agent_config_id: &resolved_agent_config_id,
                resolved_role: resolved_role.as_ref(),
                title: non_empty_trimmed_owned(req.title.as_deref()),
                standalone,
                parent_conversation_id: &req.parent_conversation_id,
                use_current_session_as_parent: effective_use_current_session_as_parent,
                delivery_mode: non_empty_trimmed_owned(req.delivery_mode.as_deref()),
                mode_id: effective_mode_id.as_deref(),
                model_id: effective_model_id.as_deref(),
                config_option_values: &effective_config_option_values,
                mcp_server_ids: &mcp_server_ids,
                deadline_seconds: &req.deadline_seconds,
            });
        if let Some(ref att) = canonical_att_paths
            && let Some(obj) = canonical_command.as_object_mut()
        {
            obj.insert("attachments".to_string(), json!(att));
            canonical_command = canonicalize_json(&Value::Object(obj.clone()));
        }
        let canonical_command_json = serde_json::to_string(&canonical_command)
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
        let fingerprint = sha256_hex(&canonical_command_json);

        let deterministic_child_sid = deterministic_uuid_v4(&format!(
            "lody-op-session:{}:{}:{}",
            req.workspace_id.0, req.invoking_session_id.0, operation_id
        ));
        let deterministic_turn_id = format!(
            "turn-{}",
            &sha256_hex(&format!(
                "lody-op-turn:{}:{}:{}",
                req.workspace_id.0, req.invoking_session_id.0, operation_id
            ))[..24]
        );
        let now_ms = self.deps.clock.now_epoch_ms().as_i64();
        let accept_req = AcceptOperationRequest {
            workspace_id: req.workspace_id.clone(),
            owner_machine_id: local_machine_id.clone(),
            requester_session_id: req.invoking_session_id.clone(),
            requester_user_id: requester_uid.clone(),
            operation_id: operation_id.clone(),
            kind: OperationKind::SessionCreate,
            fingerprint: fingerprint.clone(),
            canonical_command_json,
            frozen_config_json: mcp_operation_reconcile::build_frozen_config_json(
                json!({
                    "targetMachineId": target_machine_id,
                    "agentConfigId": resolved_agent_config_id,
                    "cliType": cli_type,
                    "agentType": agent_type,
                }),
                trusted_source_turn_id.as_deref(),
            ),
            initiator_chain_depth: chain_depth,
            created_at_ms: now_ms,
            deadline_at_ms: now_ms.saturating_add(deadline_ms),
            initial_items: vec![OperationItemRecord {
                index: 0,
                key: "session".to_string(),
                status: OperationItemStatus::Accepted,
                target_session_id: Some(deterministic_child_sid.clone()),
                user_turn_id: Some(deterministic_turn_id.clone()),
                assistant_turn_id: None,
                output_text: None,
                error: None,
                standalone,
                input_durable: false,
            }],
        };

        let _op_guard = self
            .acquire_mcp_op_lock(&req.invoking_session_id.0, &operation_id)
            .await;

        let deps_acc = Arc::clone(&self.deps);
        let accept_req_c = accept_req.clone();
        let accept_outcome = tokio::task::spawn_blocking(move || {
            deps_acc.inbox.accept_or_match_operation(&accept_req_c)
        })
        .await
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??;
        let existing_or_created = match accept_outcome {
            AcceptOperationOutcome::Created(op) => op,
            AcceptOperationOutcome::MatchedExisting(op) => {
                if !lody_ports::operation_retry_identity_matches(
                    &op,
                    &req.workspace_id.0,
                    OperationKind::SessionCreate,
                    &accept_req.fingerprint,
                    &requester_uid.0,
                    trusted_source_turn_id.as_deref(),
                ) || mcp_operation_reconcile::parse_canonical_command_object(
                    &op.canonical_command_json,
                )
                .is_none()
                {
                    return Ok(reused_operation_error(&operation_id));
                }
                let fallback_op = op.clone();
                match self
                    .resolve_matched_mcp_operation_retry(
                        &data_plane,
                        &req.workspace_id,
                        op,
                        is_remote,
                        &requester_uid,
                        "mcp_orchestration.ack_retry",
                        now_ms,
                    )
                    .await
                {
                    Ok(Some(resolved)) => {
                        let snap = resolved.to_snapshot_json();
                        if let Some(timeout_ms) = wait_timeout_ms {
                            return self
                                .wait_for_mcp_operation(
                                    &req.workspace_id,
                                    &req.invoking_session_id.0,
                                    &operation_id,
                                    Some(&target_machine_id),
                                    timeout_ms,
                                    snap,
                                )
                                .await;
                        }
                        return Ok(ok_json(snap));
                    }
                    Ok(None) => fallback_op,
                    Err(err) => {
                        return Ok(AppResponse::McpOrchestration(
                            McpOrchestrationOutcome::Error { error: err },
                        ));
                    }
                }
            }
            AcceptOperationOutcome::ReusedConflict | AcceptOperationOutcome::Retired => {
                return Ok(err_resp(
                    "OPERATION_ID_REUSED",
                    format!(
                        "operationId '{operation_id}' was already used with different parameters"
                    ),
                    false,
                ));
            }
        };

        let target_sid = existing_or_created
            .items
            .first()
            .and_then(|it| it.target_session_id.clone())
            .unwrap_or(deterministic_child_sid);
        let user_turn_id = existing_or_created
            .items
            .first()
            .and_then(|it| it.user_turn_id.clone())
            .unwrap_or(deterministic_turn_id);

        let child_chain_depth = chain_depth + 1;
        let now_iso = format_iso_millis(now_ms);
        let title = non_empty_trimmed_owned(req.title.as_deref())
            .unwrap_or_else(|| derive_session_title(&prompt));
        let history_backend = if is_remote {
            self.resolve_remote_create_history_backend(
                &data_plane,
                &req.workspace_id,
                &target_machine_id,
                invoking_meta.and_then(|m| m.history_backend.as_deref()),
            )
        } else {
            invoking_meta.and_then(|m| m.history_backend.clone())
        };
        let is_roost = history_backend.as_deref() == Some("roost");
        let root_id = resolve_root_conversation_id(&req.invoking_session_id.0, &metas)
            .unwrap_or_else(|| req.invoking_session_id.0.clone());

        let mut meta_fields = BTreeMap::new();
        meta_fields.insert("id".to_string(), json!(target_sid));
        meta_fields.insert("machineId".to_string(), json!(target_machine_id));
        meta_fields.insert("userId".to_string(), json!(requester_uid.0));
        meta_fields.insert("agentConfigId".to_string(), json!(resolved_agent_config_id));
        meta_fields.insert("cliType".to_string(), json!(cli_type));
        meta_fields.insert("agentType".to_string(), json!(agent_type));
        meta_fields.insert("title".to_string(), json!(title));
        meta_fields.insert("createdAt".to_string(), json!(now_iso));
        meta_fields.insert("lastMessageAt".to_string(), json!(now_ms));
        meta_fields.insert("lastActivityAt".to_string(), json!(now_ms));
        meta_fields.insert("latestUserMsgId".to_string(), json!(user_turn_id));
        meta_fields.insert("status".to_string(), json!({ "type": "idle" }));
        meta_fields.insert("isArchived".to_string(), json!(false));
        meta_fields.insert(
            "openedBySessionId".to_string(),
            json!(req.invoking_session_id.0),
        );
        meta_fields.insert("openedByRootSessionId".to_string(), json!(root_id));
        if let Some(hb) = &history_backend {
            meta_fields.insert("historyBackend".to_string(), json!(hb));
        }
        if let Some(proj) = project_value {
            meta_fields.insert("project".to_string(), proj);
        }
        if standalone {
            meta_fields.insert("parentConversationId".to_string(), Value::Null);
        } else {
            match parent_conv_explicit_id {
                Some(Some(pid)) => {
                    meta_fields.insert("parentConversationId".to_string(), json!(pid));
                }
                Some(None) => {
                    meta_fields.insert("parentConversationId".to_string(), Value::Null);
                }
                None if effective_use_current_session_as_parent == Some(true) => {
                    meta_fields.insert(
                        "parentSessionId".to_string(),
                        json!(req.invoking_session_id.0),
                    );
                }
                None => {}
            }
        }
        if let Some(m) = effective_mode_id.as_deref() {
            meta_fields.insert("modeId".to_string(), json!(m));
        }
        if let Some(m) = effective_model_id.as_deref() {
            meta_fields.insert("modelId".to_string(), json!(m));
        }
        if let Some(ref role) = resolved_role {
            meta_fields.insert("agentRoleId".to_string(), json!(role.role_id));
            meta_fields.insert("agentRoleRevision".to_string(), json!(role.revision));
            meta_fields.insert("agentRoleSnapshot".to_string(), role.snapshot.clone());
        }

        let effective_prompt = compose_agent_turn_prompt(
            agent_cfg.get("prompt").and_then(Value::as_str),
            resolved_role
                .as_ref()
                .and_then(|r| r.prompt_prefix.as_deref()),
            &prompt,
        );

        let mut cfg_obj = serde_json::Map::new();
        cfg_obj.insert("prompt".to_string(), json!(effective_prompt));
        cfg_obj.insert("cliType".to_string(), json!(cli_type));
        cfg_obj.insert("agentType".to_string(), json!(agent_type));
        cfg_obj.insert("agentConfigId".to_string(), json!(resolved_agent_config_id));
        cfg_obj.insert("chainDepth".to_string(), json!(child_chain_depth));
        if standalone {
            cfg_obj.insert("_lodyStandaloneCreate".to_string(), json!(true));
        }
        if let Some(m) = effective_mode_id.as_deref() {
            cfg_obj.insert("modeId".to_string(), json!(m));
        }
        if let Some(m) = effective_model_id.as_deref() {
            cfg_obj.insert("modelId".to_string(), json!(m));
        }
        if let Some(cov) = effective_config_option_values {
            cfg_obj.insert("configOptionValues".to_string(), cov);
        }
        if let Some(mem) = effective_memory {
            cfg_obj.insert("memory".to_string(), mem);
        }
        if let Some(ids) = mcp_server_ids {
            cfg_obj.insert("mcpServerIds".to_string(), json!(ids));
        }
        if let Some(ref role) = resolved_role {
            cfg_obj.insert("agentRoleId".to_string(), json!(role.role_id));
            cfg_obj.insert("agentRoleRevision".to_string(), json!(role.revision));
            cfg_obj.insert("agentRoleSnapshot".to_string(), role.snapshot.clone());
        }

        let staged_blocks = match self
            .stage_attachments_for_target(
                &req.workspace_id,
                &target_sid,
                is_remote,
                &validated_attachments,
            )
            .await
        {
            Ok(b) => b,
            Err(err) => {
                let op_err = OperationItemError {
                    code: err.code.clone(),
                    message: err.message.clone(),
                    retryable: err.retryable,
                };
                self.settle_failed_operation_async(FailedOperationSettlement {
                    requester_session_id: &req.invoking_session_id.0,
                    operation_id: &operation_id,
                    target_sid: &target_sid,
                    user_turn_id: &user_turn_id,
                    op_err,
                    standalone,
                    now_ms,
                    log_label: "mcp_orchestration.fail_create_stage_attachments",
                })
                .await;
                return Ok(AppResponse::McpOrchestration(
                    McpOrchestrationOutcome::Error { error: err },
                ));
            }
        };
        if !staged_blocks.is_empty() {
            cfg_obj.insert("inputBlocks".to_string(), json!(staged_blocks));
        }
        let turn_items = build_user_turn_items_with_attachments(&effective_prompt, &staged_blocks);

        let author = build_delegated_author(
            &req.invoking_session_id.0,
            invoking_meta,
            trusted_source_turn_id.as_deref(),
        );
        let existing_target_meta = data_plane
            .read_session_meta_fields_map(&req.workspace_id, &target_sid)
            .ok()
            .flatten()
            .filter(|m| m.contains_key("createdAt") || m.contains_key("latestUserMsgId"));
        let target_machine_id = meta_fields
            .get("machineId")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        let target_local_projects =
            crate::machine_input_intent::extract_touched_local_project_ids_btree(
                Some(&meta_fields),
                None,
            );
        let local_derived_from = if target_machine_id == self.deps.machine_id.0 {
            self.resolve_encrypted_delegation_derived_from(
                &data_plane,
                &req.workspace_id,
                &req.invoking_session_id.0,
                trusted_source_turn_id.as_deref(),
                &target_local_projects,
            )
            .await
        } else {
            Ok(None)
        };
        let materialize_res = (|| -> PortResult<()> {
            let derived_from = local_derived_from?;
            if existing_target_meta.is_none() {
                data_plane.create_loro_session_meta(
                    &req.workspace_id,
                    &target_sid,
                    &meta_fields,
                )?;
            }
            let existing_entries = if is_roost {
                data_plane.roost_read_raw_entries(&req.workspace_id, &target_sid)
            } else {
                data_plane.read_loro_session_history_entries(&req.workspace_id, &target_sid)
            }
            .unwrap_or_default();
            let already_has_turn = existing_entries.iter().any(|e| {
                e.get("role").and_then(Value::as_str) == Some("user")
                    && e.get("id").and_then(Value::as_str) == Some(user_turn_id.as_str())
            });
            if !already_has_turn {
                let input_config = Value::Object(cfg_obj);
                let e2ee_intent = if target_machine_id == self.deps.machine_id.0 {
                    let trust = self.e2ee_gateway.trust_port();
                    crate::machine_input_intent::maybe_sign_machine_turn_input(
                        self.deps.engine.as_ref(),
                        trust.as_ref(),
                        &req.workspace_id,
                        &self.deps.machine_id,
                        &target_machine_id,
                        &target_sid,
                        &user_turn_id,
                        &input_config,
                        derived_from.as_ref(),
                        None,
                        None,
                    )?
                } else {
                    None
                };
                data_plane.mutate_loro_session_doc(
                    &req.workspace_id,
                    &target_sid,
                    is_roost,
                    &LoroSessionDocMutation::AppendSignedUserTurn {
                        turn_id: user_turn_id.clone(),
                        user_id: requester_uid.0.clone(),
                        author: Some(author),
                        status: "pending".to_string(),
                        text: prompt.clone(),
                        items: turn_items,
                        input_config,
                        timestamp: now_iso,
                        e2ee_intent,
                        derived_from,
                    },
                )?;
            }
            Ok(())
        })();

        if let Err(err) = materialize_res {
            let op_err = OperationItemError {
                code: "CREATE_MATERIALIZATION_FAILED".to_string(),
                message: err.message().to_string(),
                retryable: false,
            };
            self.settle_failed_operation_async(
                crate::mcp_session_orchestration::FailedOperationSettlement {
                    requester_session_id: &req.invoking_session_id.0,
                    operation_id: &operation_id,
                    target_sid: &target_sid,
                    user_turn_id: &user_turn_id,
                    op_err,
                    standalone,
                    now_ms: self.deps.clock.now_epoch_ms().as_i64(),
                    log_label: "mcp_orchestration.fail_create_materialize",
                },
            )
            .await;
            return Ok(AppResponse::McpOrchestration(
                McpOrchestrationOutcome::Error {
                    error: map_port_err(err),
                },
            ));
        }

        if is_roost {
            self.roost_history
                .notify_external_change(&req.workspace_id, &SessionId(target_sid.clone()));
        }
        if !is_remote {
            if let Some(runner) = &self.loro_runner {
                runner.notify_room_changed(&req.workspace_id, &DataPlaneRoom::Meta);
                runner.schedule_session_drain(req.workspace_id.clone(), target_sid.clone());
            } else {
                let op_err = OperationItemError {
                    code: "UNAVAILABLE".to_string(),
                    message: "Loro session runner is not running on this daemon".to_string(),
                    retryable: true,
                };
                self.settle_failed_operation_async(
                    crate::mcp_session_orchestration::FailedOperationSettlement {
                        requester_session_id: &req.invoking_session_id.0,
                        operation_id: &operation_id,
                        target_sid: &target_sid,
                        user_turn_id: &user_turn_id,
                        op_err,
                        standalone,
                        now_ms: self.deps.clock.now_epoch_ms().as_i64(),
                        log_label: "mcp_orchestration.fail_no_runner",
                    },
                )
                .await;
                return Ok(err_resp(
                    "UNAVAILABLE",
                    "Loro session runner is not running on this daemon",
                    true,
                ));
            }
        }

        let updated = self
            .finalize_session_write_operation(
                &req.invoking_session_id.0,
                &operation_id,
                &req.workspace_id,
                &target_sid,
                &user_turn_id,
                is_remote,
                standalone,
            )
            .await?;

        let snapshot = updated
            .map(|o| o.to_snapshot_json())
            .unwrap_or_else(|| existing_or_created.to_snapshot_json());
        if let Some(timeout_ms) = wait_timeout_ms {
            return self
                .wait_for_mcp_operation(
                    &req.workspace_id,
                    &req.invoking_session_id.0,
                    &operation_id,
                    Some(&target_machine_id),
                    timeout_ms,
                    snapshot,
                )
                .await;
        }
        Ok(ok_json(snapshot))
    }
}

#[cfg(test)]
#[path = "mcp_session_orchestration_cancel_tests.rs"]
mod cancel_race_tests;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn merge_chat_turn_config_option_values_strips_inherited_effort_for_bracketed_model() {
        let last_cov = Some(json!({
            "agent_preset": "minimal",
            "reasoning_effort": "medium",
            "effort": "high",
            "thought_level": "high"
        }));
        let merged = merge_chat_turn_config_option_values(None, last_cov, Some("gpt-6.2-sol[low]"));
        assert_eq!(merged, Some(json!({ "agent_preset": "minimal" })));

        // Non-bracketed follow-up keeps inherited reasoning_effort intact.
        let preserved = merge_chat_turn_config_option_values(
            None,
            Some(json!({ "reasoning_effort": "medium" })),
            Some("gpt-6.2-sol"),
        );
        assert_eq!(preserved, Some(json!({ "reasoning_effort": "medium" })));

        // Stripping only-effort inherited map yields None rather than an empty object.
        assert_eq!(
            merge_chat_turn_config_option_values(
                None,
                Some(json!({ "reasoning_effort": "medium" })),
                Some("gpt-6.2-sol[low]")
            ),
            None
        );
    }
}
