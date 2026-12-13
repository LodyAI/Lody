use crate::loro_session_runner::LoroTurnSettlement;
use crate::mcp_session_read_helpers::{
    NormalizedSessionMeta, iso_from_ms, non_empty_str, resolve_logical_parent_id,
    resolve_root_conversation_id,
};
use crate::{DaemonDependencies, DaemonRuntime};

#[path = "mcp_chat_recovery.rs"]
mod mcp_chat_recovery;
#[path = "mcp_operation_reconcile.rs"]
mod mcp_operation_reconcile;
use lody_app::{
    AppCommand, AppResponse, McpChatRequest, McpCreateRequest, McpOperationCancelRequest,
    McpOperationGetRequest, McpOperationListRequest, McpOrchestrationOutcome, McpStructuredError,
};
use lody_kernel::{FrozenTurnInvocation, SessionPhase, TurnSourceKind};
use lody_ports::{
    AcceptOperationOutcome, AcceptOperationRequest, CHAIN_DEPTH_MAX, DataPlaneRoom,
    DataPlaneSyncPort, LoroSessionDocMutation, OPERATION_DEFAULT_DEADLINE_MS,
    OPERATION_MAX_DEADLINE_MS, OPERATION_MIN_DEADLINE_MS, OperationItemError, OperationItemRecord,
    OperationItemStatus, OperationKind, OperationState, PortError, PortErrorKind, PortResult,
    SessionId, SteerVerdict, TurnId, UserId, VerifiedPrincipal, WorkspaceId,
};
use lody_telemetry::ResultObserveExt as _;
use mcp_operation_reconcile::find_assistant_preview_in_entries;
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

fn reused_operation_error(operation_id: &str) -> AppResponse {
    err_resp(
        "OPERATION_ID_REUSED",
        format!("operationId '{operation_id}' was already used with different parameters"),
        false,
    )
}

fn derive_session_title(prompt: &str) -> String {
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

fn sha256_hex(input: &str) -> String {
    hex::encode(Sha256::digest(input.as_bytes()))
}

fn deterministic_uuid_v4(namespace: &str) -> String {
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

fn canonicalize_json(val: &Value) -> Value {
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

fn parse_deadline_ms(raw: Option<&Value>) -> Result<i64, McpStructuredError> {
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

fn non_empty_trimmed(opt: Option<&str>) -> Option<String> {
    opt.map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
}

fn is_valid_operation_id(raw: &str) -> bool {
    let trimmed = raw.trim();
    !trimmed.is_empty() && trimmed.len() <= 128 && !trimmed.chars().any(char::is_control)
}

fn validate_unsupported_create_fields(req: &McpCreateRequest) -> Result<(), McpStructuredError> {
    if req.wait == Some(true) {
        return Err(err_struct(
            "UNSUPPORTED",
            "wait=true is not supported; omit wait and inspect progress via lody_operation",
            false,
        ));
    }
    if req.items.as_ref().is_some_and(|v| !v.is_null())
        || req.defaults.as_ref().is_some_and(|v| !v.is_null())
    {
        return Err(err_struct(
            "UNSUPPORTED",
            "Batch mode (items/defaults) is not supported; pass single-session parameters",
            false,
        ));
    }
    if req
        .attachments
        .as_ref()
        .is_some_and(|v| !v.is_null() && !v.as_array().is_some_and(Vec::is_empty))
    {
        return Err(err_struct(
            "UNSUPPORTED",
            "attachments are not supported in local orchestration",
            false,
        ));
    }
    if non_empty_trimmed(req.agent_role_id.as_deref()).is_some()
        || non_empty_trimmed(req.agent_role_machine_id.as_deref()).is_some()
    {
        return Err(err_struct(
            "UNSUPPORTED",
            "agentRoleId/agentRoleMachineId are not supported; use agentConfigId",
            false,
        ));
    }
    if non_empty_trimmed(req.session_id.as_deref()).is_some() {
        return Err(err_struct(
            "UNSUPPORTED",
            "Specifying sessionId on lody_session_create is not supported",
            false,
        ));
    }
    Ok(())
}

fn validate_unsupported_chat_fields(req: &McpChatRequest) -> Result<(), McpStructuredError> {
    if req.wait == Some(true) {
        return Err(err_struct(
            "UNSUPPORTED",
            "wait=true is not supported; omit wait and inspect progress via lody_operation",
            false,
        ));
    }
    if req.items.as_ref().is_some_and(|v| !v.is_null())
        || req.defaults.as_ref().is_some_and(|v| !v.is_null())
    {
        return Err(err_struct(
            "UNSUPPORTED",
            "Batch mode (items/defaults) is not supported; pass single-turn parameters",
            false,
        ));
    }
    if req
        .attachments
        .as_ref()
        .is_some_and(|v| !v.is_null() && !v.as_array().is_some_and(Vec::is_empty))
    {
        return Err(err_struct(
            "UNSUPPORTED",
            "attachments are not supported in local orchestration",
            false,
        ));
    }
    if req
        .quotes
        .as_ref()
        .is_some_and(|v| !v.is_null() && !v.as_array().is_some_and(Vec::is_empty))
    {
        return Err(err_struct(
            "UNSUPPORTED",
            "quotes are not supported in local orchestration",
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

fn is_ancestor_of(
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

fn last_user_input_defaults(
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

fn build_delegated_author(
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
) -> crate::loro_session_runner::TurnSettlementHook {
    Arc::new(move |event: LoroTurnSettlement| {
        let deps = Arc::clone(&deps);
        let data_plane = Arc::clone(&data_plane);
        let settle_fut = async move {
            let now_ms = deps.clock.now_epoch_ms().as_i64();
            let mut output_text: Option<String> = None;
            let mut found_aid: Option<String> = None;
            if event.succeeded {
                let meta_backend = data_plane
                    .read_session_meta_entry(&event.workspace_id, &event.session_id)
                    .ok()
                    .flatten()
                    .and_then(|m| m.history_backend);
                let entries = if meta_backend.as_deref() == Some("roost") {
                    data_plane
                        .roost_read_raw_entries(&event.workspace_id, &event.session_id)
                        .unwrap_or_default()
                } else {
                    data_plane
                        .read_loro_session_history_entries(&event.workspace_id, &event.session_id)
                        .unwrap_or_default()
                };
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
                deps.inbox
                    .settle_operation_by_target(
                        &event.session_id,
                        tid,
                        status,
                        assistant_opt,
                        output_text.as_deref(),
                        error.as_ref(),
                        skip_receipt,
                        now_ms,
                    )
                    .log_warn_if_err("mcp_orchestration.settle_operation");
            }
        };
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            drop(handle.spawn(settle_fut));
        }
    })
}

impl DaemonRuntime {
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
        let metas = self
            .load_workspace_session_metas(workspace_id)
            .await
            .map_err(map_port_err)?;
        let raw_fields = data_plane
            .list_workspace_session_meta_fields(workspace_id)
            .unwrap_or_default()
            .into_iter()
            .collect::<BTreeMap<_, _>>();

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

        let (entries, _) = if let Some(meta) = loro_meta {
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
        let legacy_no_loro_fields = req.operation_id.is_none()
            && req.resume != Some(true)
            && req.work_context.is_none()
            && req.agent_config_id.is_none()
            && req.standalone.is_none()
            && req.parent_conversation_id.is_none()
            && req.use_current_session_as_parent.is_none()
            && req.delivery_mode.is_none()
            && req.machine_id.is_none()
            && req.title.is_none()
            && req.mode_id.is_none()
            && req.model_id.is_none()
            && req.config_option_values.is_none()
            && req.mcp_server_ids.is_none()
            && req.deadline_seconds.is_none();
        if legacy_no_loro_fields
            && self
                .session_handle(&req.workspace_id, &req.invoking_session_id)
                .is_some()
        {
            let prompt = req.prompt.unwrap_or_default();
            if prompt.trim().is_empty() {
                return Ok(err_resp(
                    "INVALID_INPUT",
                    "prompt must be a non-empty string",
                    false,
                ));
            }
            let seq = self.deps.ids.next_uuid();
            let child_sid = SessionId(format!("{}-child-{seq}", req.invoking_session_id.0));
            let turn_id = TurnId(format!("turn-child-{seq}"));
            let op_id = format!("op-{}-{seq}", req.invoking_session_id.0);
            let adapter_id = req.adapter_id.unwrap_or_else(|| "default".to_string());
            let delegate_cmd = AppCommand::DelegateChildSession {
                workspace_id: req.workspace_id,
                parent_session_id: req.invoking_session_id,
                child_session_id: child_sid.clone(),
                turn_id: turn_id.clone(),
                operation_id: Some(op_id.clone()),
                adapter_id,
                custom_acp: None,
                prompt,
            };
            drop(Box::pin(self.execute_async(caller, delegate_cmd)).await?);
            return Ok(ok_json(json!({
                "accepted": true,
                "operationId": op_id,
                "sessionId": child_sid.0,
                "turnId": turn_id.0,
            })));
        }

        if let Err(err) = validate_unsupported_create_fields(&req) {
            return Ok(AppResponse::McpOrchestration(
                McpOrchestrationOutcome::Error { error: err },
            ));
        }

        let Some(operation_id) = non_empty_trimmed(req.operation_id.as_deref()) else {
            return Ok(err_resp("INVALID_INPUT", "operationId is required", false));
        };
        if !is_valid_operation_id(&operation_id) {
            return Ok(err_resp(
                "INVALID_INPUT",
                "operationId must be a non-empty string under 128 characters without control chars",
                false,
            ));
        }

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

        let Some(prompt) = non_empty_trimmed(req.prompt.as_deref()) else {
            return Ok(err_resp(
                "INVALID_INPUT",
                "prompt must be a non-empty string",
                false,
            ));
        };

        let deadline_ms = match parse_deadline_ms(req.deadline_seconds.as_ref()) {
            Ok(ms) => ms,
            Err(err) => {
                return Ok(AppResponse::McpOrchestration(
                    McpOrchestrationOutcome::Error { error: err },
                ));
            }
        };

        let (requester_uid, data_plane, metas, _raw_fields, invoking_active_tid, chain_depth) =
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
            non_empty_trimmed(req.source_turn_id.as_deref()).or(invoking_active_tid);

        if chain_depth >= CHAIN_DEPTH_MAX {
            return Ok(err_resp(
                "CHAIN_DEPTH_EXCEEDED",
                format!("Maximum delegation chain depth ({CHAIN_DEPTH_MAX}) exceeded"),
                false,
            ));
        }

        let local_machine_id = self.deps.machine_id.0.clone();
        let target_machine_id = non_empty_trimmed(req.machine_id.as_deref())
            .unwrap_or_else(|| local_machine_id.clone());
        let is_remote = target_machine_id != local_machine_id;

        let Some(work_context_val) = req.work_context.as_ref() else {
            return Ok(err_resp("INVALID_INPUT", "workContext is required", false));
        };
        let Some(wc_obj) = work_context_val.as_object() else {
            return Ok(err_resp(
                "INVALID_INPUT",
                "workContext must be an object",
                false,
            ));
        };
        let wc_kind = wc_obj.get("kind").and_then(Value::as_str).map(str::trim);

        let invoking_meta = metas.get(&req.invoking_session_id.0);
        let standalone = req.standalone == Some(true);
        if standalone
            && (req.use_current_session_as_parent == Some(true)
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
        if req.use_current_session_as_parent == Some(true) {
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
            if wc_kind == Some("local")
                || wc_obj.get("projectId").is_some_and(|v| !v.is_null())
                || wc_obj.get("localProjectId").is_some_and(|v| !v.is_null())
                || wc_obj.get("worktree").is_some_and(|v| !v.is_null())
                || wc_obj.get("branch").is_some_and(|v| !v.is_null())
            {
                return Ok(err_resp(
                    "INVALID_INPUT",
                    "useCurrentSessionAsParent=true cannot be combined with local projectId, worktree, or branch",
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
                if req.use_current_session_as_parent == Some(true) {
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

        let agent_cfg_selector = non_empty_trimmed(req.agent_config_id.as_deref())
            .or_else(|| invoking_meta.and_then(|m| m.agent_config_id.clone()));
        let Some(agent_cfg_selector) = agent_cfg_selector else {
            return Ok(err_resp(
                "INVALID_INPUT",
                "agentConfigId is required when invoking session has no agentConfigId",
                false,
            ));
        };

        let mut deferred_retry_mismatch = false;
        let precheck_op = match self
            .deps
            .inbox
            .get_operation_for_requester(&req.invoking_session_id.0, &operation_id)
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
        if let Some(existing_op) = precheck_op {
            if !mcp_operation_reconcile::existing_operation_matches_retry_identity(
                &existing_op,
                &req.workspace_id.0,
                OperationKind::SessionCreate,
                &requester_uid.0,
                trusted_source_turn_id.as_deref(),
            ) {
                return Ok(reused_operation_error(&operation_id));
            }
            let candidate_cmd = canonicalize_json(&json!({
                "kind": "session_create",
                "workspaceId": req.workspace_id.0,
                "requesterSessionId": req.invoking_session_id.0,
                "machineId": target_machine_id,
                "prompt": prompt,
                "workContext": work_context_val,
                "agentConfigId": agent_cfg_selector,
                "title": non_empty_trimmed(req.title.as_deref()),
                "standalone": standalone,
                "parentConversationId": req.parent_conversation_id,
                "useCurrentSessionAsParent": req.use_current_session_as_parent,
                "deliveryMode": non_empty_trimmed(req.delivery_mode.as_deref()),
                "modeId": non_empty_trimmed(req.mode_id.as_deref()),
                "modelId": non_empty_trimmed(req.model_id.as_deref()),
                "configOptionValues": req.config_option_values,
                "mcpServerIds": req.mcp_server_ids,
                "deadlineSeconds": req.deadline_seconds,
            }));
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
                            Ok(Some(resolved)) => return Ok(ok_json(resolved.to_snapshot_json())),
                            Ok(None) => {}
                            Err(err) => {
                                return Ok(AppResponse::McpOrchestration(
                                    McpOrchestrationOutcome::Error { error: err },
                                ));
                            }
                        }
                    }
                } else {
                    let stored_cmd =
                        serde_json::from_str::<Value>(&existing_op.canonical_command_json).ok();
                    let stored_machine = stored_cmd.as_ref().and_then(|v| {
                        non_empty_trimmed(v.get("machineId").and_then(Value::as_str))
                    });
                    let stored_agent_cfg = stored_cmd.as_ref().and_then(|v| {
                        non_empty_trimmed(v.get("agentConfigId").and_then(Value::as_str))
                    });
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
                    if branch.is_some() && !use_worktree {
                        return Ok(err_resp(
                            "INVALID_INPUT",
                            "workContext.branch requires workContext.worktree=true",
                            false,
                        ));
                    }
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
                        if let Some(ref b) = branch {
                            proj_map.insert("branch".to_string(), json!(b));
                        }
                    }
                    Some(Value::Object(proj_map))
                }
                Some("github") => {
                    return Ok(err_resp(
                        "UNSUPPORTED",
                        "workContext.kind='github' is not supported in local orchestration",
                        false,
                    ));
                }
                _ => {
                    return Ok(err_resp(
                        "INVALID_INPUT",
                        "workContext.kind must be 'chat' or 'local'",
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

        let canonical_command = canonicalize_json(&json!({
            "kind": "session_create",
            "workspaceId": req.workspace_id.0,
            "requesterSessionId": req.invoking_session_id.0,
            "machineId": target_machine_id,
            "prompt": prompt,
            "workContext": work_context_val,
            "agentConfigId": resolved_agent_config_id,
            "title": non_empty_trimmed(req.title.as_deref()),
            "standalone": standalone,
            "parentConversationId": req.parent_conversation_id,
            "useCurrentSessionAsParent": req.use_current_session_as_parent,
            "deliveryMode": non_empty_trimmed(req.delivery_mode.as_deref()),
            "modeId": non_empty_trimmed(req.mode_id.as_deref()),
            "modelId": non_empty_trimmed(req.model_id.as_deref()),
            "configOptionValues": req.config_option_values,
            "mcpServerIds": mcp_server_ids,
            "deadlineSeconds": req.deadline_seconds,
        }));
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

        let existing_or_created = match self.deps.inbox.accept_or_match_operation(&accept_req)? {
            AcceptOperationOutcome::Created(op) => op,
            AcceptOperationOutcome::MatchedExisting(op) => {
                if !lody_ports::operation_retry_identity_matches(
                    &op,
                    &req.workspace_id.0,
                    OperationKind::SessionCreate,
                    &accept_req.fingerprint,
                    &requester_uid.0,
                    trusted_source_turn_id.as_deref(),
                ) {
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
                    Ok(Some(resolved)) => return Ok(ok_json(resolved.to_snapshot_json())),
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
        let now_iso = iso_from_ms(now_ms);
        let title = non_empty_trimmed(req.title.as_deref())
            .unwrap_or_else(|| derive_session_title(&prompt));
        let history_backend = if is_remote {
            Some("loro".to_string())
        } else {
            invoking_meta.and_then(|m| m.history_backend.clone())
        };
        let is_roost = !is_remote && history_backend.as_deref() == Some("roost");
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
        if !standalone {
            match parent_conv_explicit_id {
                Some(Some(pid)) => {
                    meta_fields.insert("parentConversationId".to_string(), json!(pid));
                }
                Some(None) => {
                    meta_fields.insert("parentConversationId".to_string(), Value::Null);
                }
                None if req.use_current_session_as_parent == Some(true) => {
                    meta_fields.insert(
                        "parentSessionId".to_string(),
                        json!(req.invoking_session_id.0),
                    );
                }
                None => {}
            }
        }
        if let Some(m) = non_empty_trimmed(req.mode_id.as_deref()) {
            meta_fields.insert("modeId".to_string(), json!(m));
        }
        if let Some(m) = non_empty_trimmed(req.model_id.as_deref()) {
            meta_fields.insert("modelId".to_string(), json!(m));
        }

        let mut cfg_obj = serde_json::Map::new();
        cfg_obj.insert("prompt".to_string(), json!(prompt));
        cfg_obj.insert("cliType".to_string(), json!(cli_type));
        cfg_obj.insert("agentType".to_string(), json!(agent_type));
        cfg_obj.insert("agentConfigId".to_string(), json!(resolved_agent_config_id));
        cfg_obj.insert("chainDepth".to_string(), json!(child_chain_depth));
        if let Some(m) = non_empty_trimmed(req.mode_id.as_deref()) {
            cfg_obj.insert("modeId".to_string(), json!(m));
        }
        if let Some(m) = non_empty_trimmed(req.model_id.as_deref()) {
            cfg_obj.insert("modelId".to_string(), json!(m));
        }
        if let Some(cov) = req.config_option_values {
            cfg_obj.insert("configOptionValues".to_string(), json!(cov));
        }
        if let Some(ids) = mcp_server_ids {
            cfg_obj.insert("mcpServerIds".to_string(), json!(ids));
        }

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
        let materialize_res = (|| -> PortResult<()> {
            if existing_target_meta.is_none() {
                data_plane.create_loro_session_meta(
                    &req.workspace_id,
                    &target_sid,
                    &meta_fields,
                )?;
            }
            let already_has_turn = data_plane
                .read_loro_session_history_entries(&req.workspace_id, &target_sid)
                .unwrap_or_default()
                .iter()
                .any(|e| {
                    e.get("role").and_then(Value::as_str) == Some("user")
                        && e.get("id").and_then(Value::as_str) == Some(user_turn_id.as_str())
                });
            if !already_has_turn {
                data_plane.mutate_loro_session_doc(
                    &req.workspace_id,
                    &target_sid,
                    is_roost,
                    &LoroSessionDocMutation::AppendUserTurn {
                        turn_id: user_turn_id.clone(),
                        user_id: requester_uid.0.clone(),
                        author: Some(author),
                        status: "pending".to_string(),
                        text: prompt.clone(),
                        items: None,
                        input_config: Value::Object(cfg_obj),
                        timestamp: now_iso,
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
            self.deps
                .inbox
                .settle_operation_direct(
                    &req.invoking_session_id.0,
                    &operation_id,
                    OperationItemStatus::Failed,
                    Some(&target_sid),
                    Some(&user_turn_id),
                    None,
                    None,
                    Some(&op_err),
                    standalone,
                    false,
                    self.deps.clock.now_epoch_ms().as_i64(),
                )
                .log_warn_if_err("mcp_orchestration.fail_create_materialize");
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
                self.deps
                    .inbox
                    .settle_operation_direct(
                        &req.invoking_session_id.0,
                        &operation_id,
                        OperationItemStatus::Failed,
                        Some(&target_sid),
                        Some(&user_turn_id),
                        None,
                        None,
                        Some(&op_err),
                        standalone,
                        false,
                        self.deps.clock.now_epoch_ms().as_i64(),
                    )
                    .log_warn_if_err("mcp_orchestration.fail_no_runner");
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
        Ok(ok_json(snapshot))
    }

    pub(crate) async fn mcp_session_chat(
        &self,
        caller: &VerifiedPrincipal,
        req: McpChatRequest,
    ) -> PortResult<AppResponse> {
        if let Err(err) = validate_unsupported_chat_fields(&req) {
            return Ok(AppResponse::McpOrchestration(
                McpOrchestrationOutcome::Error { error: err },
            ));
        }
        let Some(operation_id) = non_empty_trimmed(req.operation_id.as_deref()) else {
            return Ok(err_resp("INVALID_INPUT", "operationId is required", false));
        };
        if !is_valid_operation_id(&operation_id) {
            return Ok(err_resp(
                "INVALID_INPUT",
                "operationId must be a non-empty string under 128 characters without control chars",
                false,
            ));
        }
        let prompt = req.prompt.trim().to_string();
        if prompt.is_empty() {
            return Ok(err_resp(
                "INVALID_INPUT",
                "prompt must be a non-empty string",
                false,
            ));
        }
        let selector = req.session_id.trim();
        if selector.is_empty() {
            return Ok(err_resp(
                "INVALID_INPUT",
                "sessionId must be a non-empty string",
                false,
            ));
        }
        let delivery_mode = match req.delivery_mode.as_deref().map(str::trim) {
            None | Some("") => {
                if req.steer_active_turn == Some(true) {
                    "steer"
                } else {
                    "queue"
                }
            }
            Some("queue") => "queue",
            Some("steer") => "steer",
            Some("interrupt") => "interrupt",
            Some(other) => {
                return Ok(err_resp(
                    "INVALID_INPUT",
                    format!(
                        "Unsupported deliveryMode '{other}'; expected queue, steer, or interrupt"
                    ),
                    false,
                ));
            }
        };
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
            non_empty_trimmed(req.source_turn_id.as_deref()).or(invoking_active_tid);

        if chain_depth >= CHAIN_DEPTH_MAX {
            return Ok(err_resp(
                "CHAIN_DEPTH_EXCEEDED",
                format!("Maximum delegation chain depth ({CHAIN_DEPTH_MAX}) exceeded"),
                false,
            ));
        }

        let target_sid = match self.resolve_session_selector(
            Some(selector),
            &req.workspace_id,
            &req.invoking_session_id,
            &requester_uid,
            &metas,
        ) {
            Ok(sid) => sid,
            Err(e) => {
                return Ok(AppResponse::McpOrchestration(
                    McpOrchestrationOutcome::Error { error: e },
                ));
            }
        };

        if target_sid == req.invoking_session_id.0 {
            return Ok(err_resp(
                "SELF_CHAT_FORBIDDEN",
                "Cannot send lody_session_chat to the invoking session itself",
                false,
            ));
        }

        let Some(target_meta) = metas.get(&target_sid) else {
            return Ok(err_resp(
                "SESSION_NOT_FOUND",
                format!("Target session '{target_sid}' not found"),
                false,
            ));
        };
        if target_meta.archived
            || self.is_session_archived(&req.workspace_id, &SessionId(target_sid.clone()))
        {
            return Ok(err_resp(
                "SESSION_ARCHIVED",
                format!("Target session '{target_sid}' is archived"),
                false,
            ));
        }
        if target_meta.has_explicit_owner && target_meta.owner_user_id != requester_uid.0 {
            return Ok(err_resp(
                "SESSION_PERMISSION_DENIED",
                "Target session belongs to another user",
                false,
            ));
        }
        let local_machine_id = self.deps.machine_id.0.clone();
        let is_remote =
            !target_meta.machine_id.is_empty() && target_meta.machine_id != local_machine_id;
        let target_machine_id = if is_remote {
            target_meta.machine_id.clone()
        } else {
            local_machine_id.clone()
        };
        if is_ancestor_of(&target_sid, &req.invoking_session_id.0, &metas) {
            return Ok(err_resp(
                "REVERSE_CHAT_FORBIDDEN",
                "Cannot send lody_session_chat upstream to an ancestor session",
                false,
            ));
        }
        if has_collaboration_stopped(&target_sid, &metas, &raw_fields) {
            return Ok(err_resp(
                "COLLABORATION_STOPPED",
                "Delegated orchestration has been stopped for the target conversation tree",
                false,
            ));
        }

        let precheck_op = match self
            .deps
            .inbox
            .get_operation_for_requester(&req.invoking_session_id.0, &operation_id)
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
        if let Some(existing_op) = precheck_op {
            if !mcp_operation_reconcile::existing_operation_matches_retry_identity(
                &existing_op,
                &req.workspace_id.0,
                OperationKind::SessionChat,
                &requester_uid.0,
                trusted_source_turn_id.as_deref(),
            ) {
                return Ok(reused_operation_error(&operation_id));
            }
            let candidate_cmd = canonicalize_json(&json!({
                "kind": "session_chat",
                "workspaceId": req.workspace_id.0,
                "requesterSessionId": req.invoking_session_id.0,
                "targetSessionId": target_sid,
                "prompt": prompt,
                "deliveryMode": delivery_mode,
                "modeId": non_empty_trimmed(req.mode_id.as_deref()),
                "modelId": non_empty_trimmed(req.model_id.as_deref()),
                "configOptionValues": req.config_option_values,
                "mcpServerIds": req.mcp_server_ids,
                "deadlineSeconds": req.deadline_seconds,
            }));
            if let Ok(candidate_json) = serde_json::to_string(&candidate_cmd) {
                let candidate_fp = sha256_hex(&candidate_json);
                if candidate_fp != existing_op.fingerprint {
                    return Ok(reused_operation_error(&operation_id));
                }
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
                                expected_kind: OperationKind::SessionChat,
                                expected_fingerprint: &candidate_fp,
                                requester_uid: &requester_uid,
                                source_turn_id: trusted_source_turn_id.as_deref(),
                                is_remote,
                                ack_label: "mcp_orchestration.ack_chat_retry",
                                now_ms,
                            },
                        )
                        .await
                    {
                        Ok(Some(resolved)) => return Ok(ok_json(resolved.to_snapshot_json())),
                        Ok(None) => {}
                        Err(err) => {
                            return Ok(AppResponse::McpOrchestration(
                                McpOrchestrationOutcome::Error { error: err },
                            ));
                        }
                    }
                }
            }
        }

        let target_raw_fields = raw_fields.get(&target_sid);
        let Some(agent_config_id) = target_meta.agent_config_id.clone() else {
            return Ok(err_resp(
                "INVALID_INPUT",
                format!("Target session '{target_sid}' has no agentConfigId"),
                false,
            ));
        };

        let (
            target_machine_id,
            local_runner_opt,
            entries,
            agent_cfg,
            mcp_server_ids,
            remote_target_busy,
        ) = if is_remote {
            let prepared = match self
                .prepare_remote_chat_target(
                    &data_plane,
                    &req.workspace_id,
                    &requester_uid,
                    &target_sid,
                    target_meta,
                    delivery_mode,
                    req.mcp_server_ids.as_deref(),
                )
                .await
            {
                Ok(p) => p,
                Err(e) => {
                    return Ok(AppResponse::McpOrchestration(
                        McpOrchestrationOutcome::Error { error: e },
                    ));
                }
            };
            if prepared.target_machine_id != target_machine_id {
                return Ok(err_resp(
                    "SESSION_PERMISSION_DENIED",
                    "Prepared remote target machine does not match target session machineId",
                    false,
                ));
            }
            (
                prepared.target_machine_id,
                None,
                prepared.entries,
                prepared.agent_config,
                prepared.mcp_server_ids,
                Some(prepared.target_busy),
            )
        } else {
            let Some(runner) = &self.loro_runner else {
                return Ok(err_resp(
                    "UNAVAILABLE",
                    "Loro session runner is not running on this daemon",
                    true,
                ));
            };
            let (entries, _) = self
                .read_session_raw_history_entries(
                    &req.workspace_id,
                    &target_sid,
                    target_meta.history_backend.as_deref(),
                )
                .await
                .unwrap_or_default();
            let agent_cfg = match resolve_agent_config(
                &data_plane,
                &req.workspace_id,
                &local_machine_id,
                &agent_config_id,
            ) {
                Ok(cfg) => cfg,
                Err(e) => {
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
                        return Ok(AppResponse::McpOrchestration(
                            McpOrchestrationOutcome::Error { error: e },
                        ));
                    }
                },
                None => None,
            };
            (
                target_machine_id,
                Some(runner),
                entries,
                agent_cfg,
                mcp_server_ids,
                None,
            )
        };

        let (last_mode, last_model, last_cov, last_mcp) = last_user_input_defaults(&entries);
        let cli_type = target_raw_fields
            .and_then(|f| non_empty_str(f, "cliType"))
            .or_else(|| agent_cfg.get("cliType").and_then(Value::as_str))
            .unwrap_or("")
            .to_string();
        let agent_type = target_raw_fields
            .and_then(|f| non_empty_str(f, "agentType"))
            .or_else(|| agent_cfg.get("agentType").and_then(Value::as_str))
            .unwrap_or("")
            .to_string();
        let mcp_server_ids = mcp_server_ids.or(last_mcp);
        let mode_id = non_empty_trimmed(req.mode_id.as_deref())
            .or_else(|| {
                target_raw_fields.and_then(|f| non_empty_str(f, "modeId").map(ToOwned::to_owned))
            })
            .or(last_mode);
        let model_id = non_empty_trimmed(req.model_id.as_deref())
            .or_else(|| {
                target_raw_fields.and_then(|f| non_empty_str(f, "modelId").map(ToOwned::to_owned))
            })
            .or(last_model);
        let config_option_values = req
            .config_option_values
            .as_ref()
            .and_then(|m| serde_json::to_value(m).ok())
            .or(last_cov);

        let canonical_command = canonicalize_json(&json!({
            "kind": "session_chat",
            "workspaceId": req.workspace_id.0,
            "requesterSessionId": req.invoking_session_id.0,
            "targetSessionId": target_sid,
            "prompt": prompt,
            "deliveryMode": delivery_mode,
            "modeId": non_empty_trimmed(req.mode_id.as_deref()),
            "modelId": non_empty_trimmed(req.model_id.as_deref()),
            "configOptionValues": req.config_option_values,
            "mcpServerIds": req.mcp_server_ids,
            "deadlineSeconds": req.deadline_seconds,
        }));
        let canonical_command_json = serde_json::to_string(&canonical_command)
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
        let fingerprint = sha256_hex(&canonical_command_json);

        let deterministic_turn_id = format!(
            "turn-{}",
            &sha256_hex(&format!(
                "lody-op-chat:{}:{}:{}:{}",
                req.workspace_id.0, req.invoking_session_id.0, target_sid, operation_id
            ))[..24]
        );
        let now_ms = self.deps.clock.now_epoch_ms().as_i64();
        let accept_req = AcceptOperationRequest {
            workspace_id: req.workspace_id.clone(),
            owner_machine_id: local_machine_id,
            requester_session_id: req.invoking_session_id.clone(),
            requester_user_id: requester_uid.clone(),
            operation_id: operation_id.clone(),
            kind: OperationKind::SessionChat,
            fingerprint,
            canonical_command_json,
            frozen_config_json: mcp_operation_reconcile::build_frozen_config_json(
                json!({
                    "targetMachineId": target_machine_id,
                    "agentConfigId": agent_config_id,
                    "deliveryMode": delivery_mode,
                }),
                trusted_source_turn_id.as_deref(),
            ),
            initiator_chain_depth: chain_depth,
            created_at_ms: now_ms,
            deadline_at_ms: now_ms.saturating_add(deadline_ms),
            initial_items: vec![OperationItemRecord {
                index: 0,
                key: "chat".to_string(),
                status: OperationItemStatus::Accepted,
                target_session_id: Some(target_sid.clone()),
                user_turn_id: Some(deterministic_turn_id.clone()),
                assistant_turn_id: None,
                output_text: None,
                error: None,
                standalone: false,
                input_durable: false,
            }],
        };

        let _op_guard = self
            .acquire_mcp_op_lock(&req.invoking_session_id.0, &operation_id)
            .await;

        let op_record = match self.deps.inbox.accept_or_match_operation(&accept_req)? {
            AcceptOperationOutcome::Created(op) => op,
            AcceptOperationOutcome::MatchedExisting(op) => {
                if !lody_ports::operation_retry_identity_matches(
                    &op,
                    &req.workspace_id.0,
                    OperationKind::SessionChat,
                    &accept_req.fingerprint,
                    &requester_uid.0,
                    trusted_source_turn_id.as_deref(),
                ) {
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
                        "mcp_orchestration.ack_chat_retry",
                        now_ms,
                    )
                    .await
                {
                    Ok(Some(resolved)) => return Ok(ok_json(resolved.to_snapshot_json())),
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

        let user_turn_id = op_record
            .items
            .first()
            .and_then(|i| i.user_turn_id.clone())
            .unwrap_or(deterministic_turn_id);
        let is_roost = target_meta.history_backend.as_deref() == Some("roost");
        let target_chain_depth = chain_depth + 1;

        let mut cfg_obj = serde_json::Map::new();
        cfg_obj.insert("prompt".to_string(), json!(prompt));
        cfg_obj.insert("cliType".to_string(), json!(cli_type));
        cfg_obj.insert("agentType".to_string(), json!(agent_type));
        cfg_obj.insert("agentConfigId".to_string(), json!(agent_config_id));
        cfg_obj.insert("chainDepth".to_string(), json!(target_chain_depth));
        if let Some(ref m) = mode_id {
            cfg_obj.insert("modeId".to_string(), json!(m));
        }
        if let Some(ref m) = model_id {
            cfg_obj.insert("modelId".to_string(), json!(m));
        }
        if let Some(ref cov) = config_option_values {
            cfg_obj.insert("configOptionValues".to_string(), cov.clone());
        }
        if let Some(ref ids) = mcp_server_ids {
            cfg_obj.insert("mcpServerIds".to_string(), json!(ids));
        }
        let input_config = Value::Object(cfg_obj);

        let invoking_meta = metas.get(&req.invoking_session_id.0);
        let author = build_delegated_author(
            &req.invoking_session_id.0,
            invoking_meta,
            trusted_source_turn_id.as_deref(),
        );
        let now_iso = iso_from_ms(now_ms);
        let observed_active_tid = local_runner_opt
            .and_then(|runner| runner.observed_active_turn_id(&req.workspace_id, &target_sid));
        let target_busy = remote_target_busy.unwrap_or_else(|| observed_active_tid.is_some());
        let has_ready_mq = data_plane
            .has_ready_loro_mq_entry(&req.workspace_id, &target_sid)
            .unwrap_or(false);

        let delivery_label: String;
        let persist_turn_ordinarily = |use_mq: bool| -> PortResult<()> {
            if use_mq {
                data_plane.mutate_loro_session_doc(
                    &req.workspace_id,
                    &target_sid,
                    is_roost,
                    &LoroSessionDocMutation::EnqueueMqMessage {
                        item: json!({
                            "task": prompt,
                            "userTurnId": user_turn_id,
                            "operationId": operation_id,
                            "userId": requester_uid.0,
                            "author": author,
                            "acpSessionConfig": input_config,
                            "paused": false,
                            "createdAt": now_ms,
                        }),
                    },
                )?;
                let mut meta_patch = BTreeMap::new();
                meta_patch.insert("lastMessageAt".to_string(), json!(now_ms));
                meta_patch.insert("lastActivityAt".to_string(), json!(now_ms));
                data_plane.update_loro_session_meta_fields(
                    &req.workspace_id,
                    &target_sid,
                    &meta_patch,
                )?;
            } else {
                data_plane.mutate_loro_session_doc(
                    &req.workspace_id,
                    &target_sid,
                    is_roost,
                    &LoroSessionDocMutation::AppendUserTurn {
                        turn_id: user_turn_id.clone(),
                        user_id: requester_uid.0.clone(),
                        author: Some(author.clone()),
                        status: "pending".to_string(),
                        text: prompt.clone(),
                        items: None,
                        input_config: input_config.clone(),
                        timestamp: now_iso.clone(),
                    },
                )?;
                let mut meta_patch = BTreeMap::new();
                meta_patch.insert("latestUserMsgId".to_string(), json!(user_turn_id));
                meta_patch.insert("lastMessageAt".to_string(), json!(now_ms));
                meta_patch.insert("lastActivityAt".to_string(), json!(now_ms));
                data_plane.update_loro_session_meta_fields(
                    &req.workspace_id,
                    &target_sid,
                    &meta_patch,
                )?;
            }
            Ok(())
        };

        let (
            already_delivery_unknown,
            already_progressed,
            entry_status,
            entry_input_config,
            already_has_user_entry,
            is_latest_user_turn,
        ) = {
            let entries = if is_roost {
                data_plane
                    .roost_read_raw_entries(&req.workspace_id, &target_sid)
                    .unwrap_or_default()
            } else {
                data_plane
                    .read_loro_session_history_entries(&req.workspace_id, &target_sid)
                    .unwrap_or_default()
            };
            let is_latest_user_turn = entries
                .iter()
                .rev()
                .find(|e| e.get("role").and_then(Value::as_str) == Some("user"))
                .and_then(|e| e.get("id").and_then(Value::as_str))
                == Some(user_turn_id.as_str());
            let entry = entries.iter().rev().find(|e| {
                e.get("role").and_then(Value::as_str) == Some("user")
                    && e.get("id").and_then(Value::as_str) == Some(user_turn_id.as_str())
            });
            let already_has_user_entry = entry.is_some();
            let entry_status = entry
                .and_then(|e| e.get("status").and_then(Value::as_str))
                .map(ToOwned::to_owned);
            let entry_input_config = entry.and_then(|e| e.get("inputConfig")).cloned();
            let is_steer_delivery_kind = entry
                .and_then(|e| e.get("inputConfig"))
                .and_then(|cfg| cfg.get("_lodyDeliveryKind"))
                .and_then(Value::as_str)
                == Some("steer");
            let meta_steer_status = if is_roost {
                target_raw_fields
                    .and_then(|f| f.get("steerTurnStatuses"))
                    .and_then(|s| s.get(&user_turn_id))
                    .and_then(Value::as_str)
            } else {
                None
            };
            let ledger_key = format!("steer:{user_turn_id}");
            let ledger_decided = if is_roost {
                target_raw_fields
                    .and_then(|f| f.get("steerOperationLedger"))
                    .and_then(|l| l.get(&ledger_key))
                    .filter(|op| op.get("phase").and_then(Value::as_str) != Some("prepared"))
            } else {
                None
            };
            let ledger_delivery = ledger_decided.and_then(|op| op.get("delivery")?.as_str());
            let unknown = entry_status.as_deref() == Some("delivery_unknown")
                || meta_steer_status == Some("delivery_unknown")
                || ledger_delivery == Some("unknown");
            let progressed = matches!(
                entry_status.as_deref(),
                Some("processing" | "handled" | "completed" | "failed" | "canceled" | "cancelled")
            ) || is_steer_delivery_kind
                || matches!(
                    meta_steer_status,
                    Some(
                        "processing"
                            | "handled"
                            | "completed"
                            | "failed"
                            | "canceled"
                            | "cancelled"
                    )
                )
                || ledger_delivery == Some("applied");
            (
                unknown,
                progressed,
                entry_status,
                entry_input_config,
                already_has_user_entry,
                is_latest_user_turn,
            )
        };
        let meta_latest_matches = target_raw_fields
            .and_then(|f| f.get("latestUserMsgId"))
            .and_then(Value::as_str)
            == Some(user_turn_id.as_str());

        if already_delivery_unknown {
            if is_roost && let Some(runner) = local_runner_opt {
                runner
                    .record_roost_steer_delivery_unknown(
                        &req.workspace_id,
                        &target_sid,
                        None,
                        &user_turn_id,
                    )
                    .await;
            }
            let op_err = OperationItemError {
                code: "STEER_DELIVERY_UNKNOWN".to_string(),
                message: "Steer delivery outcome is unknown; refusing automatic replay".to_string(),
                retryable: false,
            };
            self.deps
                .inbox
                .settle_operation_direct(
                    &req.invoking_session_id.0,
                    &operation_id,
                    OperationItemStatus::Failed,
                    Some(&target_sid),
                    Some(&user_turn_id),
                    None,
                    None,
                    Some(&op_err),
                    false,
                    false,
                    self.deps.clock.now_epoch_ms().as_i64(),
                )
                .log_warn_if_err("mcp_orchestration.fail_steer_unknown_retry");
            return Ok(err_resp(
                "STEER_DELIVERY_UNKNOWN",
                "Steer delivery outcome is unknown; refusing automatic replay",
                false,
            ));
        }

        if already_progressed {
            if is_roost
                && entry_status.as_deref() == Some("pending_apply")
                && let Some(runner) = local_runner_opt
            {
                runner
                    .record_roost_steer_applied(&req.workspace_id, &target_sid, None, &user_turn_id)
                    .await;
            }
            delivery_label = if delivery_mode == "steer" {
                "steered".to_string()
            } else if target_busy || has_ready_mq {
                "queued".to_string()
            } else {
                "dispatched".to_string()
            };
        } else if delivery_mode == "steer"
            && target_busy
            && !has_ready_mq
            && !already_has_user_entry
            && let Some(runner) = local_runner_opt
        {
            let _roost_steer_guard = if is_roost {
                let lock = runner.steer_lock_for(&req.workspace_id, &target_sid);
                Some(lock.lock_owned().await)
            } else {
                None
            };
            if let Err(err) = data_plane.mutate_loro_session_doc(
                &req.workspace_id,
                &target_sid,
                is_roost,
                &LoroSessionDocMutation::AppendUserTurn {
                    turn_id: user_turn_id.clone(),
                    user_id: requester_uid.0.clone(),
                    author: Some(author.clone()),
                    status: "pending_apply".to_string(),
                    text: prompt.clone(),
                    items: None,
                    input_config: input_config.clone(),
                    timestamp: now_iso.clone(),
                },
            ) {
                let op_err = OperationItemError {
                    code: "CHAT_WRITE_FAILED".to_string(),
                    message: err.message().to_string(),
                    retryable: true,
                };
                self.deps
                    .inbox
                    .settle_operation_direct(
                        &req.invoking_session_id.0,
                        &operation_id,
                        OperationItemStatus::Failed,
                        Some(&target_sid),
                        Some(&user_turn_id),
                        None,
                        None,
                        Some(&op_err),
                        false,
                        false,
                        now_ms,
                    )
                    .log_warn_if_err("mcp_orchestration.fail_steer_write");
                return Ok(AppResponse::McpOrchestration(
                    McpOrchestrationOutcome::Error {
                        error: map_port_err(err),
                    },
                ));
            }

            let (steer_adapter_id, steer_mcp_digest) = if req.mcp_server_ids.is_none()
                && let Some((adapter_id, digest)) =
                    runner.running_invocation_digests(&req.workspace_id, &target_sid)
            {
                (adapter_id, digest)
            } else {
                let ids = mcp_server_ids.clone().unwrap_or_default();
                let mounts = crate::mcp_mounts::resolve_external_mcp(
                    Some(Arc::clone(&data_plane)),
                    &req.workspace_id,
                    &SessionId(target_sid.clone()),
                    ids,
                )
                .await;
                (
                    agent_config_id.clone(),
                    crate::mcp_mounts::external_mcp_digest(&mounts),
                )
            };
            let invocation = FrozenTurnInvocation {
                turn_id: user_turn_id.clone(),
                requester_user_id: requester_uid.0.clone(),
                prompt_text: prompt.clone(),
                source: TurnSourceKind::AgentDelegationChat,
                adapter_id: steer_adapter_id,
                mcp_selection_digest: steer_mcp_digest,
                signed_intent_verified: true,
                from_inbox: false,
            };
            let steer_res = runner
                .steer_session(&req.workspace_id, &target_sid, invocation)
                .await;
            if let Ok(SteerVerdict::Applied) = steer_res {
                if is_roost {
                    runner
                        .record_roost_steer_applied(
                            &req.workspace_id,
                            &target_sid,
                            None,
                            &user_turn_id,
                        )
                        .await;
                } else {
                    data_plane
                        .mutate_loro_session_doc(
                            &req.workspace_id,
                            &target_sid,
                            false,
                            &LoroSessionDocMutation::SetUserTurnStatus {
                                turn_id: user_turn_id.clone(),
                                status: "processing".to_string(),
                                mark_read: false,
                            },
                        )
                        .log_warn_if_err("mcp_orchestration.steer_status");
                }
                let mut meta_patch = BTreeMap::new();
                meta_patch.insert("latestUserMsgId".to_string(), json!(user_turn_id));
                meta_patch.insert("lastMessageAt".to_string(), json!(now_ms));
                meta_patch.insert("lastActivityAt".to_string(), json!(now_ms));
                data_plane
                    .update_loro_session_meta_fields(&req.workspace_id, &target_sid, &meta_patch)
                    .log_warn_if_err("mcp_orchestration.steer_meta");
                delivery_label = "steered".to_string();
            } else if matches!(steer_res, Ok(SteerVerdict::NotApplied))
                || matches!(&steer_res, Err(err) if err.kind() == PortErrorKind::NotFound)
            {
                data_plane.mutate_loro_session_doc(
                    &req.workspace_id,
                    &target_sid,
                    is_roost,
                    &LoroSessionDocMutation::SetUserTurnStatus {
                        turn_id: user_turn_id.clone(),
                        status: "pending".to_string(),
                        mark_read: false,
                    },
                )?;
                if is_roost {
                    runner
                        .record_roost_steer_not_applied(
                            &req.workspace_id,
                            &target_sid,
                            None,
                            &user_turn_id,
                        )
                        .await;
                }
                let mut meta_patch = BTreeMap::new();
                meta_patch.insert("latestUserMsgId".to_string(), json!(user_turn_id));
                meta_patch.insert("lastMessageAt".to_string(), json!(now_ms));
                meta_patch.insert("lastActivityAt".to_string(), json!(now_ms));
                data_plane.update_loro_session_meta_fields(
                    &req.workspace_id,
                    &target_sid,
                    &meta_patch,
                )?;
                delivery_label = if target_busy {
                    "queued".to_string()
                } else {
                    "dispatched".to_string()
                };
            } else if let Err(err) = steer_res
                && err.kind() == PortErrorKind::Conflict
            {
                return Ok(err_resp("CONFLICT", err.message(), true));
            } else {
                if is_roost {
                    runner
                        .record_roost_steer_delivery_unknown(
                            &req.workspace_id,
                            &target_sid,
                            None,
                            &user_turn_id,
                        )
                        .await;
                }
                let op_err = OperationItemError {
                    code: "STEER_DELIVERY_UNKNOWN".to_string(),
                    message: "Steer delivery outcome is unknown; refusing automatic replay"
                        .to_string(),
                    retryable: false,
                };
                self.deps
                    .inbox
                    .settle_operation_direct(
                        &req.invoking_session_id.0,
                        &operation_id,
                        OperationItemStatus::Failed,
                        Some(&target_sid),
                        Some(&user_turn_id),
                        None,
                        None,
                        Some(&op_err),
                        false,
                        false,
                        self.deps.clock.now_epoch_ms().as_i64(),
                    )
                    .log_warn_if_err("mcp_orchestration.fail_steer_unknown");
                return Ok(err_resp(
                    "STEER_DELIVERY_UNKNOWN",
                    "Steer delivery outcome is unknown; refusing automatic replay",
                    false,
                ));
            }
        } else {
            let write_res = if !already_has_user_entry {
                persist_turn_ordinarily(has_ready_mq)
            } else {
                self.recover_existing_chat_entry(mcp_chat_recovery::ExistingChatRecoveryParams {
                    data_plane: &data_plane,
                    workspace_id: &req.workspace_id,
                    target_sid: &target_sid,
                    user_turn_id: &user_turn_id,
                    requester_uid: &requester_uid,
                    prompt: &prompt,
                    agent_config_id: &agent_config_id,
                    cli_type: &cli_type,
                    agent_type: &agent_type,
                    mode_id: mode_id.as_deref(),
                    model_id: model_id.as_deref(),
                    config_option_values: config_option_values.as_ref(),
                    mcp_server_ids: mcp_server_ids.as_deref(),
                    entry_input_config: entry_input_config.as_ref(),
                    entry_status: entry_status.as_deref(),
                    is_remote,
                    is_roost,
                    is_latest_user_turn,
                    meta_latest_matches,
                    now_ms,
                    local_runner_opt,
                })
                .await
            };
            if let Err(err) = write_res {
                let op_err = OperationItemError {
                    code: "CHAT_WRITE_FAILED".to_string(),
                    message: err.message().to_string(),
                    retryable: true,
                };
                self.deps
                    .inbox
                    .settle_operation_direct(
                        &req.invoking_session_id.0,
                        &operation_id,
                        OperationItemStatus::Failed,
                        Some(&target_sid),
                        Some(&user_turn_id),
                        None,
                        None,
                        Some(&op_err),
                        false,
                        false,
                        now_ms,
                    )
                    .log_warn_if_err("mcp_orchestration.fail_chat_write");
                return Ok(AppResponse::McpOrchestration(
                    McpOrchestrationOutcome::Error {
                        error: map_port_err(err),
                    },
                ));
            }
            delivery_label = if has_ready_mq || target_busy {
                "queued".to_string()
            } else {
                "dispatched".to_string()
            };
        }

        if is_roost {
            self.roost_history
                .notify_external_change(&req.workspace_id, &SessionId(target_sid.clone()));
        }
        if let Some(runner) = local_runner_opt {
            runner.notify_room_changed(&req.workspace_id, &DataPlaneRoom::Meta);
            runner.schedule_session_drain(req.workspace_id.clone(), target_sid.clone());
        }

        let updated = self
            .finalize_session_write_operation(
                &req.invoking_session_id.0,
                &operation_id,
                &req.workspace_id,
                &target_sid,
                &user_turn_id,
                is_remote,
                false,
            )
            .await?;

        let mut final_delivery = delivery_label;
        if delivery_mode == "interrupt"
            && let Some(ref obs_tid) = observed_active_tid
            && let Some(runner) = local_runner_opt
        {
            let still_observed = runner
                .observed_active_turn_id(&req.workspace_id, &target_sid)
                .as_deref()
                == Some(obs_tid.as_str());
            let same_owner = target_meta.owner_user_id == requester_uid.0;
            if still_observed
                && same_owner
                && target_sid != req.invoking_session_id.0
                && let Ok(cancel_out) = runner
                    .cancel_session_targeted(
                        &req.workspace_id,
                        &target_sid,
                        Some(obs_tid),
                        None,
                        Some(&format!("interrupt-{operation_id}")),
                        false,
                    )
                    .await
                && cancel_out.applied
            {
                final_delivery = "interrupt_requested".to_string();
            }
        }

        let mut snapshot = updated
            .map(|o| o.to_snapshot_json())
            .unwrap_or_else(|| op_record.to_snapshot_json());
        if let Some(obj) = snapshot.as_object_mut() {
            obj.insert("delivery".to_string(), json!(final_delivery));
        }
        Ok(ok_json(snapshot))
    }

    pub(crate) async fn mcp_operation_get(
        &self,
        caller: &VerifiedPrincipal,
        req: McpOperationGetRequest,
    ) -> PortResult<AppResponse> {
        let (_uid, _data_plane, _metas, _raw, _active_tid, _depth) = match self
            .resolve_invoking_state(caller, &req.workspace_id, &req.invoking_session_id, false)
            .await
        {
            Ok(state) => state,
            Err(err) => {
                return Ok(AppResponse::McpOrchestration(
                    McpOrchestrationOutcome::Error { error: err },
                ));
            }
        };

        let op_id = req.operation_id.trim();
        if op_id.is_empty() {
            return Ok(err_resp("INVALID_INPUT", "operationId is required", false));
        }
        let now_ms = self.deps.clock.now_epoch_ms().as_i64();
        self.deps
            .inbox
            .expire_overdue_operations(now_ms)
            .log_warn_if_err("mcp_orchestration.expire_overdue");
        self.sync_held_delegated_operation_watches();

        let Some(mut op) = self
            .deps
            .inbox
            .get_operation_for_requester(&req.invoking_session_id.0, op_id)?
        else {
            return Ok(err_resp(
                "OPERATION_NOT_FOUND",
                format!("Operation '{op_id}' not found"),
                false,
            ));
        };

        if op.state == OperationState::Active {
            op = self.recover_or_sync_operation_on_get(op).await;
        }
        self.sync_held_delegated_operation_watches();

        if op.state == OperationState::Finished {
            self.deps
                .inbox
                .acknowledge_operation_receipt(&req.invoking_session_id.0, op_id, now_ms)
                .log_warn_if_err("mcp_orchestration.ack_get");
        }
        Ok(ok_json(op.to_snapshot_json()))
    }

    pub(crate) async fn mcp_operation_list(
        &self,
        caller: &VerifiedPrincipal,
        req: McpOperationListRequest,
    ) -> PortResult<AppResponse> {
        let (_uid, _data_plane, _metas, _raw, _active_tid, _depth) = match self
            .resolve_invoking_state(caller, &req.workspace_id, &req.invoking_session_id, false)
            .await
        {
            Ok(state) => state,
            Err(err) => {
                return Ok(AppResponse::McpOrchestration(
                    McpOrchestrationOutcome::Error { error: err },
                ));
            }
        };

        let state_filter = match req
            .state
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            None => None,
            Some("active") => Some(OperationState::Active),
            Some("finished") => Some(OperationState::Finished),
            Some(other) => {
                return Ok(err_resp(
                    "INVALID_INPUT",
                    format!(
                        "Unsupported operation state filter '{other}'; expected active or finished"
                    ),
                    false,
                ));
            }
        };
        let limit = req.limit.unwrap_or(20).clamp(1, 100);
        let now_ms = self.deps.clock.now_epoch_ms().as_i64();
        self.deps
            .inbox
            .expire_overdue_operations(now_ms)
            .log_warn_if_err("mcp_orchestration.expire_overdue");
        self.sync_held_delegated_operation_watches();

        let (ops, next_cursor) = self.deps.inbox.list_operations_for_requester(
            &req.invoking_session_id.0,
            state_filter,
            limit,
            req.cursor.as_deref(),
        )?;
        let items: Vec<Value> = ops.into_iter().map(|o| o.to_snapshot_json()).collect();
        let mut obj = serde_json::Map::new();
        obj.insert("operations".to_string(), Value::Array(items));
        if let Some(c) = next_cursor {
            obj.insert("nextCursor".to_string(), json!(c));
        }
        Ok(ok_json(Value::Object(obj)))
    }

    pub(crate) async fn mcp_operation_cancel(
        &self,
        caller: &VerifiedPrincipal,
        req: McpOperationCancelRequest,
    ) -> PortResult<AppResponse> {
        let (_uid, _data_plane, _metas, _raw, _active_tid, _depth) = match self
            .resolve_invoking_state_with_collab_check(
                caller,
                &req.workspace_id,
                &req.invoking_session_id,
                false,
                false,
            )
            .await
        {
            Ok(state) => state,
            Err(err) => {
                return Ok(AppResponse::McpOrchestration(
                    McpOrchestrationOutcome::Error { error: err },
                ));
            }
        };

        let op_id = req.operation_id.trim();
        if op_id.is_empty() {
            return Ok(err_resp("INVALID_INPUT", "operationId is required", false));
        }
        let (before, updated, did_cancel) = {
            let _op_guard = self
                .acquire_mcp_op_lock(&req.invoking_session_id.0, op_id)
                .await;
            let now_ms = self.deps.clock.now_epoch_ms().as_i64();
            let Some(before) = self
                .deps
                .inbox
                .get_operation_for_requester(&req.invoking_session_id.0, op_id)?
            else {
                return Ok(err_resp(
                    "OPERATION_NOT_FOUND",
                    format!("Operation '{op_id}' not found"),
                    false,
                ));
            };
            let Some((updated, did_cancel)) = self.deps.inbox.cancel_operation_for_requester(
                &req.invoking_session_id.0,
                op_id,
                now_ms,
            )?
            else {
                return Ok(err_resp(
                    "OPERATION_NOT_FOUND",
                    format!("Operation '{op_id}' not found"),
                    false,
                ));
            };
            if did_cancel || updated.state != OperationState::Active {
                self.release_delegated_operation_watch(&req.invoking_session_id.0, op_id);
            }
            (before, updated, did_cancel)
        };

        if did_cancel && before.state == OperationState::Active {
            for item in &before.items {
                if item.status == OperationItemStatus::Accepted
                    && item.input_durable
                    && let (Some(target_sid), Some(user_turn_id)) =
                        (&item.target_session_id, &item.user_turn_id)
                {
                    let target_turn = format!("assistant:{user_turn_id}");
                    self.execute_cancel_session_core(
                        &req.workspace_id,
                        &SessionId(target_sid.clone()),
                        Some(&target_turn),
                        None,
                        None,
                        false,
                    )
                    .await
                    .log_debug_if_err("mcp_orchestration.cancel_operation_target");
                }
            }
        }

        Ok(ok_json(updated.to_snapshot_json()))
    }
}

#[cfg(test)]
#[path = "mcp_session_orchestration_cancel_tests.rs"]
mod cancel_race_tests;
