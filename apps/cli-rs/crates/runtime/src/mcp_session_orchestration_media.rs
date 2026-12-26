use super::{err_resp, err_struct, map_port_err, ok_json};
use crate::DaemonRuntime;
use crate::mcp_catalog_helpers::{
    readable_acp_capability_for_config, resolve_named_or_prefixed_index,
};
use crate::mcp_session_read_helpers::{NormalizedSessionMeta, non_empty_str};
use crate::text::non_empty_trimmed_owned;
use lody_app::{AppResponse, McpStructuredError};
use lody_ports::names_local_workspace;
use lody_ports::{
    DataPlaneRoom, DataPlaneSyncPort, LocalImageSource, OperationItemStatus, OperationState,
    PortError, PortErrorKind, PortResult, PrepareLocalImageRequest, SESSION_FILE_MAX_COUNT,
    SESSION_FILE_MAX_SIZE_BYTES, SESSION_IMAGE_MAX_SIZE_BYTES, SendLocalFilesRequest,
    SessionAttachmentPort, SessionId, StoredOperationRecord, UserId, WorkspaceId,
    WorkspaceSecurityMode,
};
use lody_telemetry::ResultObserveExt as _;
use serde_json::{Map, Value, json};
use std::collections::BTreeMap;
use std::fs;
use std::io::Read as _;
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};
use std::time::Duration;
use tokio::sync::watch;

pub(super) const MAX_MCP_SESSION_WAIT_TIMEOUT_SECONDS: i64 = 3_600;
pub(super) const DEFAULT_MCP_SESSION_WAIT_TIMEOUT_SECONDS: i64 = 600;
pub(super) const MAX_CHAT_QUOTES: usize = 3;
pub(super) const MAX_QUOTE_CHARS: usize = 2_000;

type WaitNotifierMap = parking_lot::Mutex<BTreeMap<(String, String), watch::Sender<u64>>>;
static WAIT_OP_NOTIFIERS: OnceLock<WaitNotifierMap> = OnceLock::new();

fn wait_notifiers() -> &'static WaitNotifierMap {
    WAIT_OP_NOTIFIERS.get_or_init(|| parking_lot::Mutex::new(BTreeMap::new()))
}

pub(super) fn has_waiter(requester: &str, operation: &str) -> bool {
    wait_notifiers()
        .lock()
        .contains_key(&(requester.to_owned(), operation.to_owned()))
}

fn register_wait_notifier(
    requester_session_id: &str,
    operation_id: &str,
) -> (watch::Sender<u64>, watch::Receiver<u64>) {
    let key = (requester_session_id.to_string(), operation_id.to_string());
    let mut guard = wait_notifiers().lock();
    if let Some(existing) = guard.get(&key) {
        return (existing.clone(), existing.subscribe());
    }
    let (tx, rx) = watch::channel(0u64);
    guard.insert(key, tx.clone());
    (tx, rx)
}

pub(crate) fn notify_wait_operation(requester_session_id: &str, operation_id: &str) {
    let key = (requester_session_id.to_string(), operation_id.to_string());
    let sender = wait_notifiers().lock().get(&key).cloned();
    if let Some(tx) = sender {
        tx.send_modify(|v| *v = v.saturating_add(1));
    }
}

struct WaitNotifierCleanup {
    key: (String, String),
    tx: watch::Sender<u64>,
}

impl Drop for WaitNotifierCleanup {
    fn drop(&mut self) {
        let mut guard = wait_notifiers().lock();
        if let Some(cur) = guard.get(&self.key)
            && cur.same_channel(&self.tx)
        {
            guard.remove(&self.key);
        }
    }
}

#[derive(Debug, Clone, Default)]
pub(super) struct McpExtraCallMeta {
    pub(super) timeout_seconds: Option<Value>,
    pub(super) reasoning_effort: Option<Value>,
    pub(super) fast_mode: Option<Value>,
    pub(super) speed_tier: Option<Value>,
    pub(super) plan_mode: Option<Value>,
    pub(super) caller_workdir: Option<String>,
}

impl McpExtraCallMeta {
    /// Whether the call names settings that [`resolve_run_config_for_agent`] turns into the target
    /// agent's own option ids.
    pub(super) fn selects_run_settings(&self) -> bool {
        self.reasoning_effort.is_some()
            || self.fast_mode.is_some()
            || self.speed_tier.is_some()
            || self.plan_mode.is_some()
    }

    pub(super) fn from_obj(obj: &Map<String, Value>) -> Self {
        Self {
            timeout_seconds: obj.get("timeoutSeconds").filter(|v| !v.is_null()).cloned(),
            reasoning_effort: obj.get("reasoningEffort").filter(|v| !v.is_null()).cloned(),
            fast_mode: obj.get("fastMode").filter(|v| !v.is_null()).cloned(),
            speed_tier: obj.get("speedTier").filter(|v| !v.is_null()).cloned(),
            plan_mode: obj.get("planMode").filter(|v| !v.is_null()).cloned(),
            caller_workdir: non_empty_trimmed_owned(
                obj.get("callerWorkdir").and_then(Value::as_str),
            ),
        }
    }

    pub(super) fn has_semantic_run_config(&self) -> bool {
        self.reasoning_effort.is_some()
            || self.fast_mode.is_some()
            || self.speed_tier.is_some()
            || self.plan_mode.is_some()
    }
}

/// Unpacks the internal `__lodyMeta` carrier inserted by `lody-entry` while preserving
/// caller-supplied batch `defaults` unchanged (and leaving direct runtime calls untouched).
pub(super) fn unpack_defaults_and_meta(raw: Option<&Value>) -> (Option<Value>, McpExtraCallMeta) {
    let Some(val) = raw.filter(|v| !v.is_null()) else {
        return (None, McpExtraCallMeta::default());
    };
    let Some(obj) = val.as_object() else {
        return (Some(val.clone()), McpExtraCallMeta::default());
    };
    if obj.contains_key("__lodyMeta") || obj.contains_key("__lodyRawDefaults") {
        let meta = obj
            .get("__lodyMeta")
            .and_then(Value::as_object)
            .map(McpExtraCallMeta::from_obj)
            .unwrap_or_default();
        let raw_defaults = obj
            .get("__lodyRawDefaults")
            .filter(|v| !v.is_null())
            .cloned();
        return (raw_defaults, meta);
    }
    (Some(val.clone()), McpExtraCallMeta::default())
}

pub(super) fn parse_wait_timeout_ms(
    wait: Option<bool>,
    raw_timeout: Option<&Value>,
) -> Result<Option<i64>, McpStructuredError> {
    if let Some(v) = raw_timeout.filter(|v| !v.is_null()) {
        let Some(secs) = v
            .as_i64()
            .or_else(|| v.as_u64().and_then(|u| i64::try_from(u).ok()))
        else {
            return Err(err_struct(
                "INVALID_INPUT",
                "timeoutSeconds must be an integer between 1 and 3600",
                false,
            ));
        };
        if !(1..=MAX_MCP_SESSION_WAIT_TIMEOUT_SECONDS).contains(&secs) {
            return Err(err_struct(
                "INVALID_INPUT",
                format!(
                    "timeoutSeconds must be between 1 and {MAX_MCP_SESSION_WAIT_TIMEOUT_SECONDS}"
                ),
                false,
            ));
        }
        if wait == Some(true) {
            return Ok(Some(secs.saturating_mul(1_000)));
        }
        return Ok(None);
    }
    if wait == Some(true) {
        return Ok(Some(DEFAULT_MCP_SESSION_WAIT_TIMEOUT_SECONDS * 1_000));
    }
    Ok(None)
}

impl DaemonRuntime {
    pub(crate) async fn wait_for_mcp_operation(
        &self,
        workspace_id: &WorkspaceId,
        invoking_session_id: &str,
        operation_id: &str,
        target_machine_id: Option<&str>,
        timeout_ms: i64,
        fallback_snapshot: Value,
    ) -> PortResult<AppResponse> {
        let key = (invoking_session_id.to_string(), operation_id.to_string());
        let (tx, mut rx) = register_wait_notifier(invoking_session_id, operation_id);
        let cleanup = WaitNotifierCleanup { key, tx };
        let started_mono_ms = self.deps.clock.now_monotonic_ms().as_u64();
        let timeout_u64 = timeout_ms.max(1) as u64;
        let mut deadline_fut =
            std::pin::pin!(tokio::time::sleep(Duration::from_millis(timeout_u64)));
        let mut clock_timed_out = false;

        loop {
            let deps_c = Arc::clone(&self.deps);
            let req_sid = invoking_session_id.to_string();
            let op_id = operation_id.to_string();
            let current = tokio::task::spawn_blocking(move || {
                deps_c.inbox.get_operation_for_requester(&req_sid, &op_id)
            })
            .await
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??;

            if let Some(ref op) = current {
                if op.state == OperationState::Finished {
                    let now_ms = self.deps.clock.now_epoch_ms().as_i64();
                    let deps_ack = Arc::clone(&self.deps);
                    let req_ack = invoking_session_id.to_string();
                    let op_ack = operation_id.to_string();
                    match tokio::task::spawn_blocking(move || {
                        deps_ack
                            .inbox
                            .acknowledge_operation_receipt(&req_ack, &op_ack, now_ms)
                    })
                    .await
                    {
                        Ok(res) => res.log_warn_if_err("mcp_orchestration.wait_ack"),
                        Err(err) => {
                            Err::<(), _>(PortError::new(PortErrorKind::Internal, err.to_string()))
                                .log_warn_if_err("mcp_orchestration.wait_ack_join");
                        }
                    }
                    let duration_ms = self
                        .deps
                        .clock
                        .now_monotonic_ms()
                        .as_u64()
                        .saturating_sub(started_mono_ms);
                    return Ok(build_wait_completed_response(
                        op,
                        workspace_id,
                        target_machine_id,
                        duration_ms,
                    ));
                }
                if let Some(dp) = &self.data_plane {
                    let runtime_c = self.clone();
                    let dp_c = Arc::clone(dp);
                    let op_c = op.clone();
                    if let Err(err) = tokio::task::spawn_blocking(move || {
                        let reconciled =
                            runtime_c.reconcile_single_active_operation(&dp_c, &op_c, false);
                        if reconciled
                            .as_ref()
                            .is_some_and(|r| r.state == OperationState::Finished)
                        {
                            notify_wait_operation(&op_c.requester_session_id, &op_c.operation_id);
                        }
                    })
                    .await
                    {
                        Err::<(), _>(PortError::new(PortErrorKind::Internal, err.to_string()))
                            .log_warn_if_err("mcp_orchestration.wait_reconcile_join");
                    }
                }
            }

            let clock_elapsed = self
                .deps
                .clock
                .now_monotonic_ms()
                .as_u64()
                .saturating_sub(started_mono_ms);
            if clock_timed_out || clock_elapsed >= timeout_u64 {
                drop(cleanup);
                self.wake_workspace_supervisor(workspace_id);
                let final_snapshot = current
                    .as_ref()
                    .map(StoredOperationRecord::to_snapshot_json)
                    .unwrap_or(fallback_snapshot);
                let sid = current
                    .as_ref()
                    .and_then(|o| o.items.first())
                    .and_then(|it| it.target_session_id.as_deref())
                    .or_else(|| {
                        final_snapshot
                            .get("items")
                            .and_then(Value::as_array)
                            .and_then(|a| a.first())
                            .and_then(|it| it.get("target"))
                            .and_then(|t| t.get("sessionId"))
                            .and_then(Value::as_str)
                    })
                    .unwrap_or("");
                let tid = current
                    .as_ref()
                    .and_then(|o| o.items.first())
                    .and_then(|it| it.user_turn_id.as_deref())
                    .or_else(|| {
                        final_snapshot
                            .get("items")
                            .and_then(Value::as_array)
                            .and_then(|a| a.first())
                            .and_then(|it| it.get("target"))
                            .and_then(|t| t.get("userTurnId"))
                            .and_then(Value::as_str)
                    })
                    .unwrap_or("");
                return Ok(err_resp(
                    "TIMEOUT",
                    format!(
                        "Timed out waiting after {timeout_ms}ms for operation '{operation_id}' (sessionId='{sid}', userTurnId='{tid}')"
                    ),
                    true,
                ));
            }

            tokio::select! {
                _ = &mut deadline_fut => {
                    clock_timed_out = true;
                }
                _ = rx.changed() => {}
                _ = tokio::time::sleep(Duration::from_millis(25)) => {}
            }
        }
    }

    pub(super) fn resolve_machine_selector(
        &self,
        data_plane: &dyn DataPlaneSyncPort,
        workspace_id: &WorkspaceId,
        requester_uid: &UserId,
        selector: Option<&str>,
    ) -> Result<String, McpStructuredError> {
        let local_mid = self.deps.machine_id.0.clone();
        let Some(raw) = non_empty_trimmed_owned(selector) else {
            return Ok(local_mid);
        };
        if raw == local_mid {
            return Ok(local_mid);
        }

        let all_machines = self
            .load_workspace_machines(data_plane, workspace_id)
            .map_err(map_port_err)?;
        if let Some(exact) = all_machines.iter().find(|m| m.id == raw) {
            return Ok(exact.id.clone());
        }
        let local_project_id = self
            .deps
            .projects
            .for_workspace(workspace_id)
            .and_then(|s| s.list_projects().ok())
            .and_then(|all| all.into_iter().next().map(|p| p.project_id.0));

        let mut accessible: Vec<(String, String)> = Vec::new();
        let mut saw_local = false;
        let mut denied_exact = false;
        for m in &all_machines {
            if m.id == local_mid {
                saw_local = true;
            }
            let allowed = self
                .can_access_machine(workspace_id, requester_uid, m, local_project_id.as_deref())
                .map_err(|err| {
                    if matches!(
                        err.kind(),
                        PortErrorKind::Unavailable | PortErrorKind::Timeout
                    ) {
                        err_struct(
                            "MACHINE_ACCESS_UNAVAILABLE",
                            err.message().to_string(),
                            true,
                        )
                    } else {
                        map_port_err(err)
                    }
                })?;
            if allowed {
                accessible.push((m.id.clone(), m.name.trim().to_string()));
            } else if m.id == raw || m.name.trim().eq_ignore_ascii_case(&raw) {
                denied_exact = true;
            }
        }
        if !saw_local {
            accessible.push((local_mid.clone(), String::new()));
        }

        if let Some((exact_id, _)) = accessible.iter().find(|(id, _)| id == &raw) {
            return Ok(exact_id.clone());
        }

        match resolve_named_or_prefixed_index(
            &raw,
            accessible.len(),
            |idx| accessible[idx].0.as_str(),
            |idx| accessible[idx].1.as_str(),
            "MACHINE_AMBIGUOUS",
            "Machine",
        )? {
            Some(idx) => Ok(accessible[idx].0.clone()),
            None if denied_exact => Err(err_struct(
                "SESSION_PERMISSION_DENIED",
                format!("Access denied for target machine '{raw}'"),
                false,
            )),
            None => Err(err_struct(
                "MACHINE_NOT_FOUND",
                format!("Machine '{raw}' not found in workspace"),
                false,
            )),
        }
    }
}

fn build_wait_completed_response(
    op: &StoredOperationRecord,
    workspace_id: &WorkspaceId,
    target_machine_id: Option<&str>,
    duration_ms: u64,
) -> AppResponse {
    if let Some(first) = op.items.first() {
        match first.status {
            OperationItemStatus::Succeeded => {
                let mut map = match op.to_snapshot_json() {
                    Value::Object(m) => m,
                    _ => Map::new(),
                };
                map.insert("ok".to_string(), json!(true));
                map.insert("operationId".to_string(), json!(op.operation_id));
                map.insert("workspaceId".to_string(), json!(workspace_id.0));
                if let Some(sid) = &first.target_session_id {
                    map.insert("sessionId".to_string(), json!(sid));
                }
                if let Some(mid) = target_machine_id {
                    map.insert("machineId".to_string(), json!(mid));
                }
                if let Some(tid) = &first.user_turn_id {
                    map.insert("userTurnId".to_string(), json!(tid));
                }
                if let Some(aid) = &first.assistant_turn_id {
                    map.insert("turnId".to_string(), json!(aid));
                }
                if let Some(text) = &first.output_text {
                    map.insert("content".to_string(), json!(text));
                }
                map.insert("durationMs".to_string(), json!(duration_ms));
                return ok_json(Value::Object(map));
            }
            OperationItemStatus::Failed
            | OperationItemStatus::TimedOut
            | OperationItemStatus::Cancelled => {
                let code = first
                    .error
                    .as_ref()
                    .map(|e| e.code.as_str())
                    .unwrap_or_else(|| match first.status {
                        OperationItemStatus::TimedOut => "TARGET_TIMEOUT",
                        OperationItemStatus::Cancelled => "OPERATION_CANCELLED",
                        _ => "TURN_FAILED",
                    });
                let msg = first
                    .error
                    .as_ref()
                    .map(|e| e.message.as_str())
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or("Target turn did not succeed");
                let retryable = first.error.as_ref().is_some_and(|e| e.retryable);
                return err_resp(code, msg, retryable);
            }
            OperationItemStatus::Accepted => {}
        }
    }
    ok_json(op.to_snapshot_json())
}

// ---------------------------------------------------------------------------
// Semantic RunConfig resolution (mirroring packages/shared/src/acp-run-config)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Default)]
pub(super) struct ResolvedRunConfig {
    pub(super) mode_id: Option<String>,
    pub(super) model_id: Option<String>,
    pub(super) config_option_values: Option<Value>,
}

fn parse_optional_bool_field(
    val: Option<&Value>,
    field: &str,
) -> Result<Option<bool>, McpStructuredError> {
    let Some(v) = val.filter(|v| !v.is_null()) else {
        return Ok(None);
    };
    v.as_bool()
        .map(Some)
        .ok_or_else(|| err_struct("INVALID_INPUT", format!("{field} must be a boolean"), false))
}

fn parse_optional_non_empty_string_field(
    val: Option<&Value>,
    field: &str,
) -> Result<Option<String>, McpStructuredError> {
    let Some(v) = val.filter(|v| !v.is_null()) else {
        return Ok(None);
    };
    let Some(s) = v.as_str() else {
        return Err(err_struct(
            "INVALID_INPUT",
            format!("{field} must be a non-empty string"),
            false,
        ));
    };
    let trimmed = s.trim();
    if trimmed.is_empty() {
        return Err(err_struct(
            "INVALID_INPUT",
            format!("{field} must be a non-empty string"),
            false,
        ));
    }
    Ok(Some(trimmed.to_string()))
}

fn normalize_speed_tier_value(val: &Value) -> Result<&'static str, McpStructuredError> {
    if let Some(b) = val.as_bool() {
        return Ok(if b { "fast" } else { "off" });
    }
    let Some(raw) = val.as_str() else {
        return Err(err_struct(
            "INVALID_INPUT",
            "speedTier must be one of: normal, fast, ultrafast",
            false,
        ));
    };
    match raw.trim().to_ascii_lowercase().as_str() {
        "off" | "normal" | "standard" | "default" => Ok("off"),
        "fast" | "on" | "priority" => Ok("fast"),
        "ultrafast" => Ok("ultrafast"),
        other => Err(err_struct(
            "INVALID_INPUT",
            format!("Invalid speed tier: {other}. Allowed values: normal, fast, ultrafast."),
            false,
        )),
    }
}

fn option_id(opt: &Value) -> &str {
    opt.get("id").and_then(Value::as_str).unwrap_or("")
}

fn option_type(opt: &Value) -> &str {
    opt.get("type").and_then(Value::as_str).unwrap_or("")
}

fn option_category(opt: &Value) -> &str {
    opt.get("category").and_then(Value::as_str).unwrap_or("")
}

fn option_values(opt: &Value) -> Vec<String> {
    opt.get("options")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|c| {
                    c.get("value")
                        .and_then(Value::as_str)
                        .map(ToOwned::to_owned)
                })
                .collect()
        })
        .unwrap_or_default()
}

fn is_fast_mode_config_id(id: &str) -> bool {
    matches!(id, "fast-mode" | "fast")
}

fn is_on_off_select(opt: &Value) -> bool {
    if option_type(opt) != "select" {
        return false;
    }
    let vals = option_values(opt);
    vals.iter().any(|v| v == "on") && vals.iter().any(|v| v == "off")
}

fn is_speed_tier_select(opt: &Value) -> bool {
    if !is_fast_mode_config_id(option_id(opt))
        || option_type(opt) != "select"
        || is_on_off_select(opt)
    {
        return false;
    }
    option_values(opt)
        .iter()
        .any(|v| v == "fast" || v == "ultrafast")
}

fn toggle_option_value(opt: &Value, enabled: bool) -> Value {
    if option_type(opt) == "boolean" {
        json!(enabled)
    } else if is_speed_tier_select(opt) {
        json!(if enabled { "fast" } else { "off" })
    } else {
        json!(if enabled { "on" } else { "off" })
    }
}

fn speed_tier_option_value(opt: &Value, normalized_tier: &str) -> Value {
    match normalized_tier {
        "off" => toggle_option_value(opt, false),
        "fast" => toggle_option_value(opt, true),
        _ => json!("ultrafast"),
    }
}

fn capability_options_for_model(cap: &Value, model_id: Option<&str>) -> Vec<Value> {
    if let Some(mid) = model_id
        && let Some(arr) = cap
            .get("observedModelConfigOptions")
            .and_then(Value::as_object)
            .and_then(|m| m.get(mid))
            .and_then(Value::as_array)
    {
        return arr.clone();
    }
    cap.get("configOptions")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
}

fn find_reasoning_effort_option(options: &[Value]) -> Option<&Value> {
    options.iter().find(|opt| {
        option_type(opt) == "select"
            && (option_category(opt) == "thought_level"
                || option_id(opt) == "reasoning_effort"
                || option_id(opt) == "effort")
    })
}

fn find_fast_mode_option(options: &[Value]) -> Option<&Value> {
    options.iter().find(|opt| {
        is_fast_mode_config_id(option_id(opt))
            && (option_type(opt) == "boolean" || is_on_off_select(opt) || is_speed_tier_select(opt))
    })
}

fn find_plan_mode_option(options: &[Value]) -> Option<&Value> {
    options
        .iter()
        .find(|opt| option_id(opt) == "plan_mode" && option_type(opt) == "boolean")
        .or_else(|| {
            options.iter().find(|opt| {
                option_id(opt) != "plan_mode"
                    && matches!(option_id(opt), "collaboration_mode" | "mode")
                    && option_type(opt) == "select"
                    && {
                        let vals = option_values(opt);
                        vals.iter().any(|v| v == "default") && vals.iter().any(|v| v == "plan")
                    }
            })
        })
}

fn find_plan_permission_mode_id(cap: &Value, options: &[Value]) -> Option<String> {
    for opt in options {
        if option_category(opt) == "mode"
            && option_type(opt) == "select"
            && option_values(opt).iter().any(|v| v == "plan")
        {
            return Some("plan".to_string());
        }
    }
    cap.get("modes")
        .and_then(Value::as_array)
        .and_then(|modes| {
            modes.iter().find_map(|m| {
                (m.get("id").and_then(Value::as_str) == Some("plan")).then(|| "plan".to_string())
            })
        })
}

fn declared_model_controls<'a>(
    cap: &'a Value,
    model_id: Option<&str>,
) -> Option<&'a Map<String, Value>> {
    let mid = model_id?;
    cap.get("declaredModelControls")
        .and_then(Value::as_object)
        .and_then(|m| m.get(mid))
        .and_then(Value::as_object)
}

fn declared_model_efforts(cap: &Value, model_id: Option<&str>) -> Option<Vec<String>> {
    let mid = model_id?;
    if let Some(arr) = declared_model_controls(cap, Some(mid))
        .and_then(|c| c.get("reasoningEfforts"))
        .and_then(Value::as_array)
    {
        return Some(
            arr.iter()
                .filter_map(Value::as_str)
                .map(ToOwned::to_owned)
                .collect(),
        );
    }
    cap.get("modelReasoningEfforts")
        .and_then(Value::as_object)
        .and_then(|m| m.get(mid))
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(ToOwned::to_owned)
                .collect()
        })
}

fn declared_model_speed_tiers(cap: &Value, model_id: Option<&str>) -> Option<Vec<String>> {
    declared_model_controls(cap, model_id)
        .and_then(|c| c.get("speedTiers"))
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(ToOwned::to_owned)
                .collect()
        })
}

fn declared_model_fast_support(cap: &Value, model_id: Option<&str>) -> Option<bool> {
    let controls = declared_model_controls(cap, model_id)?;
    if let Some(tiers) = controls.get("speedTiers").and_then(Value::as_array) {
        return Some(!tiers.is_empty());
    }
    controls.get("fastMode").and_then(Value::as_bool)
}

fn builtin_effort_config_id(cli_type: &str, agent_type: &str) -> Option<&'static str> {
    match (cli_type, agent_type) {
        ("builtin", "codex") => Some("reasoning_effort"),
        ("builtin", "claude-code") => Some("effort"),
        _ => None,
    }
}

fn builtin_fast_config_id(cli_type: &str, agent_type: &str) -> Option<&'static str> {
    match (cli_type, agent_type) {
        ("builtin", "codex") => Some("fast-mode"),
        ("builtin", "claude-code") => Some("fast"),
        _ => None,
    }
}

#[allow(clippy::too_many_arguments)]
pub(super) fn resolve_run_config_for_agent(
    data_plane: &dyn DataPlaneSyncPort,
    workspace_id: &WorkspaceId,
    target_machine_id: &str,
    agent_cfg: &Value,
    explicit_mode_id: Option<&str>,
    explicit_model_id: Option<&str>,
    explicit_cov: Option<&BTreeMap<String, Value>>,
    meta: &McpExtraCallMeta,
) -> Result<ResolvedRunConfig, McpStructuredError> {
    let mut mode_id = non_empty_trimmed_owned(explicit_mode_id);
    let model_id = non_empty_trimmed_owned(explicit_model_id);
    let mut merged_cov: Map<String, Value> = Map::new();
    if let Some(cov) = explicit_cov {
        for (k, v) in cov {
            if !(v.is_string() || v.is_boolean()) {
                return Err(err_struct(
                    "INVALID_INPUT",
                    format!("configOptionValues.{k} must be a string or boolean"),
                    false,
                ));
            }
            merged_cov.insert(k.clone(), v.clone());
        }
    }

    let reasoning_effort =
        parse_optional_non_empty_string_field(meta.reasoning_effort.as_ref(), "reasoningEffort")?;
    let fast_mode = parse_optional_bool_field(meta.fast_mode.as_ref(), "fastMode")?;
    let speed_tier = match meta.speed_tier.as_ref().filter(|v| !v.is_null()) {
        Some(v) => Some(normalize_speed_tier_value(v)?),
        None => None,
    };
    let plan_mode = parse_optional_bool_field(meta.plan_mode.as_ref(), "planMode")?;

    if let (Some(fm), Some(st)) = (fast_mode, speed_tier) {
        let tier_implies_fast = st != "off";
        if tier_implies_fast != fm {
            return Err(err_struct(
                "INVALID_INPUT",
                format!("Conflicting fastMode ({fm}) and speedTier ({st}) selections."),
                false,
            ));
        }
    }

    let wants_semantic = reasoning_effort.is_some()
        || fast_mode.is_some()
        || speed_tier.is_some()
        || plan_mode.is_some();

    if !wants_semantic {
        return Ok(ResolvedRunConfig {
            mode_id,
            model_id,
            config_option_values: (!merged_cov.is_empty()).then_some(Value::Object(merged_cov)),
        });
    }

    let cfg_id = agent_cfg.get("id").and_then(Value::as_str).unwrap_or("");
    let cli_type = agent_cfg
        .get("cliType")
        .and_then(Value::as_str)
        .unwrap_or("");
    let agent_type = agent_cfg
        .get("agentType")
        .and_then(Value::as_str)
        .unwrap_or("");
    let mf_room = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:mf:{target_machine_id}", workspace_id.0),
    };
    let raw_cap = data_plane
        .flock_get_value(workspace_id, &mf_room, &["acpCapability", cfg_id])
        .map_err(map_port_err)?;
    let Some(cap) = readable_acp_capability_for_config(
        raw_cap.as_ref(),
        cli_type,
        agent_type,
        agent_cfg.get("runtimeOverrides"),
    ) else {
        return Err(err_struct(
            "ACP_CAPABILITY_UNAVAILABLE",
            "ACP capabilities are unavailable for the selected agent, so reasoningEffort, fastMode, speedTier, and planMode cannot be selected.",
            false,
        ));
    };

    let options = capability_options_for_model(cap, model_id.as_deref());
    let target_model_label = model_id.as_deref().unwrap_or("current");

    if let Some(effort) = reasoning_effort {
        let option = find_reasoning_effort_option(&options);
        let target_efforts = declared_model_efforts(cap, model_id.as_deref());
        if option.is_none() && target_efforts.is_none() {
            return Err(err_struct(
                "INVALID_INPUT",
                "The selected agent does not offer a reasoning effort option.",
                false,
            ));
        }
        if let Some(ref allowed) = target_efforts {
            if allowed.is_empty() {
                return Err(err_struct(
                    "INVALID_INPUT",
                    format!("Model {target_model_label} does not offer a reasoning effort option."),
                    false,
                ));
            }
            if !allowed.iter().any(|v| v == &effort) {
                return Err(err_struct(
                    "INVALID_INPUT",
                    format!(
                        "Invalid reasoning effort for model {target_model_label}: {effort}. Allowed values: {}.",
                        allowed.join(", ")
                    ),
                    false,
                ));
            }
        } else if let Some(opt) = option {
            let opt_vals = option_values(opt);
            if !opt_vals.is_empty() && !opt_vals.iter().any(|v| v == &effort) {
                return Err(err_struct(
                    "INVALID_INPUT",
                    format!(
                        "Invalid reasoning effort for model {target_model_label}: {effort}. Allowed values: {}.",
                        opt_vals.join(", ")
                    ),
                    false,
                ));
            }
        }
        let config_id = option
            .map(option_id)
            .filter(|id| !id.is_empty())
            .or_else(|| builtin_effort_config_id(cli_type, agent_type))
            .unwrap_or("reasoning_effort");
        merged_cov
            .entry(config_id.to_string())
            .or_insert_with(|| json!(effort));
    }

    if let Some(tier) = speed_tier {
        let option = find_fast_mode_option(&options);
        let declared_tiers = declared_model_speed_tiers(cap, model_id.as_deref());
        let builtin_fast = builtin_fast_config_id(cli_type, agent_type);
        if let Some(ref tiers) = declared_tiers {
            if tiers.is_empty() {
                if tier != "off" {
                    return Err(err_struct(
                        "INVALID_INPUT",
                        format!("Model {target_model_label} does not offer {tier} speed tier."),
                        false,
                    ));
                }
            } else {
                if tier != "off" && !tiers.iter().any(|t| t == tier) {
                    return Err(err_struct(
                        "INVALID_INPUT",
                        format!(
                            "Model {target_model_label} does not offer speed tier {tier}. Allowed values: normal, {}.",
                            tiers.join(", ")
                        ),
                        false,
                    ));
                }
                let config_id = option
                    .map(option_id)
                    .filter(|id| !id.is_empty())
                    .or(builtin_fast)
                    .ok_or_else(|| {
                        err_struct(
                            "INVALID_INPUT",
                            "The selected agent does not offer a speed tier option.",
                            false,
                        )
                    })?;
                let val = if let Some(opt) = option {
                    speed_tier_option_value(opt, tier)
                } else if tier == "off" {
                    json!(false)
                } else if tier == "ultrafast" {
                    json!("ultrafast")
                } else if tiers.len() > 1 {
                    json!("fast")
                } else {
                    json!(true)
                };
                merged_cov.entry(config_id.to_string()).or_insert(val);
            }
        } else if let Some(opt) = option {
            let opt_vals = option_values(opt);
            if tier != "off"
                && !opt_vals.is_empty()
                && !opt_vals
                    .iter()
                    .any(|v| v == tier || (tier == "fast" && v == "on"))
            {
                return Err(err_struct(
                    "INVALID_INPUT",
                    format!("Model {target_model_label} does not offer speed tier {tier}."),
                    false,
                ));
            }
            let val = speed_tier_option_value(opt, tier);
            merged_cov.entry(option_id(opt).to_string()).or_insert(val);
        } else {
            return Err(err_struct(
                "INVALID_INPUT",
                "The selected agent does not offer a speed tier option.",
                false,
            ));
        }
    } else if let Some(fm) = fast_mode {
        let option = find_fast_mode_option(&options);
        let declared_fast = declared_model_fast_support(cap, model_id.as_deref());
        let builtin_fast = builtin_fast_config_id(cli_type, agent_type);
        if declared_fast == Some(false) {
            if fm {
                return Err(err_struct(
                    "INVALID_INPUT",
                    format!("Model {target_model_label} does not offer fast mode."),
                    false,
                ));
            }
        } else if let Some(opt) = option {
            merged_cov
                .entry(option_id(opt).to_string())
                .or_insert_with(|| toggle_option_value(opt, fm));
        } else if declared_fast == Some(true)
            && let Some(id) = builtin_fast
        {
            merged_cov
                .entry(id.to_string())
                .or_insert_with(|| json!(fm));
        } else {
            return Err(err_struct(
                "INVALID_INPUT",
                "The selected agent does not offer a fast mode option.",
                false,
            ));
        }
    }

    if let Some(pm) = plan_mode {
        if let Some(opt) = find_plan_mode_option(&options) {
            let val = if option_type(opt) == "boolean" {
                json!(pm)
            } else if pm {
                json!("plan")
            } else {
                json!("default")
            };
            merged_cov.entry(option_id(opt).to_string()).or_insert(val);
        } else if pm {
            let Some(plan_perm_mode) = find_plan_permission_mode_id(cap, &options) else {
                return Err(err_struct(
                    "INVALID_INPUT",
                    "The selected agent does not offer a plan mode.",
                    false,
                ));
            };
            if mode_id.is_none() {
                mode_id = Some(plan_perm_mode);
            }
        }
    }

    Ok(ResolvedRunConfig {
        mode_id,
        model_id,
        config_option_values: (!merged_cov.is_empty()).then_some(Value::Object(merged_cov)),
    })
}

// ---------------------------------------------------------------------------
// Attachments validation & materialization
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
pub(super) struct ValidatedAttachmentInput {
    pub(super) resolved_path: PathBuf,
    pub(super) file_name: String,
    pub(super) mime_type: String,
    pub(super) is_image: bool,
}

fn infer_mime_type_and_is_image(path: &Path) -> (&'static str, bool) {
    if let Some(mime) = lody_ports::SessionImageMime::from_path(path) {
        return (mime.as_str(), true);
    }
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_ascii_lowercase)
        .unwrap_or_default();
    match ext.as_str() {
        "bmp" => ("image/bmp", false),
        "svg" => ("image/svg+xml", false),
        "ico" => ("image/x-icon", false),
        "heic" => ("image/heic", false),
        "heif" => ("image/heif", false),
        "avif" => ("image/avif", false),
        "tif" | "tiff" => ("image/tiff", false),
        "txt" | "log" => ("text/plain", false),
        "md" | "markdown" => ("text/markdown", false),
        "json" => ("application/json", false),
        "csv" => ("text/csv", false),
        "pdf" => ("application/pdf", false),
        _ => ("application/octet-stream", false),
    }
}

pub(super) fn validate_and_resolve_attachments(
    raw_attachments: Option<&Value>,
    base_dir: &Path,
) -> Result<Vec<ValidatedAttachmentInput>, McpStructuredError> {
    let Some(raw) = raw_attachments.filter(|v| !v.is_null()) else {
        return Ok(Vec::new());
    };
    let Some(arr) = raw.as_array() else {
        return Err(err_struct(
            "INVALID_INPUT",
            "attachments must be an array of file paths",
            false,
        ));
    };
    if arr.len() > SESSION_FILE_MAX_COUNT {
        return Err(err_struct(
            "INVALID_INPUT",
            format!("At most {SESSION_FILE_MAX_COUNT} attachments are allowed"),
            false,
        ));
    }

    let mut out = Vec::with_capacity(arr.len());
    for entry in arr {
        let (path_str, override_name, override_mime, override_is_image) = match entry {
            Value::String(s) => (s.trim(), None, None, None),
            Value::Object(obj) => {
                let p = obj
                    .get("path")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .unwrap_or("");
                let name = non_empty_trimmed_owned(
                    obj.get("fileName")
                        .or_else(|| obj.get("name"))
                        .and_then(Value::as_str),
                );
                let mime = non_empty_trimmed_owned(obj.get("mimeType").and_then(Value::as_str));
                let kind_img = obj
                    .get("kind")
                    .or_else(|| obj.get("type"))
                    .and_then(Value::as_str)
                    .map(|k| matches!(k.trim(), "image" | "images"));
                (p, name, mime, kind_img)
            }
            _ => ("", None, None, None),
        };
        if path_str.is_empty() {
            return Err(err_struct(
                "INVALID_INPUT",
                "Each attachment entry must be a non-empty file path string",
                false,
            ));
        }
        let candidate = Path::new(path_str);
        let joined = if candidate.is_absolute() {
            candidate.to_path_buf()
        } else {
            base_dir.join(candidate)
        };
        let meta = fs::symlink_metadata(&joined).map_err(|err| {
            err_struct(
                "INVALID_INPUT",
                format!("Attachment path '{path_str}' is unreadable: {err}"),
                false,
            )
        })?;
        if meta.file_type().is_symlink() {
            return Err(err_struct(
                "INVALID_INPUT",
                format!("Attachment path '{path_str}' must not be a symlink"),
                false,
            ));
        }
        if !meta.is_file() {
            return Err(err_struct(
                "INVALID_INPUT",
                format!("Attachment path '{path_str}' must point to a regular file"),
                false,
            ));
        }
        if meta.len() == 0 {
            return Err(err_struct(
                "INVALID_INPUT",
                format!("Attachment '{path_str}' must not be empty"),
                false,
            ));
        }
        if meta.len() > SESSION_FILE_MAX_SIZE_BYTES {
            return Err(err_struct(
                "INVALID_INPUT",
                format!(
                    "Attachment '{path_str}' exceeds size limit of {} bytes",
                    SESSION_FILE_MAX_SIZE_BYTES
                ),
                false,
            ));
        }
        let canonical = fs::canonicalize(&joined).unwrap_or(joined);
        let (guessed_mime, guessed_img) = infer_mime_type_and_is_image(&canonical);
        // Supported images up to the relay image limit become image blocks; larger images
        // (up to SESSION_FILE_MAX_SIZE_BYTES) fall back to file blocks per spec.
        let is_image =
            override_is_image.unwrap_or(guessed_img) && meta.len() <= SESSION_IMAGE_MAX_SIZE_BYTES;
        let mime_type = override_mime.unwrap_or_else(|| guessed_mime.to_string());
        let file_name = override_name.unwrap_or_else(|| {
            canonical
                .file_name()
                .and_then(|n| n.to_str())
                .map(ToOwned::to_owned)
                .unwrap_or_else(|| "attachment".to_string())
        });
        out.push(ValidatedAttachmentInput {
            resolved_path: canonical,
            file_name,
            mime_type,
            is_image,
        });
    }
    Ok(out)
}

impl DaemonRuntime {
    pub(super) async fn stage_attachments_for_target(
        &self,
        workspace_id: &WorkspaceId,
        target_session_id: &str,
        is_remote: bool,
        attachments: &[ValidatedAttachmentInput],
    ) -> Result<Vec<Value>, McpStructuredError> {
        if attachments.is_empty() {
            return Ok(Vec::new());
        }
        let mode = self
            .resolve_workspace_mode(workspace_id)
            .map_err(map_port_err)?;
        if let WorkspaceSecurityMode::Encrypted { genesis_hash } = &mode {
            if is_remote {
                self.verify_remote_workspace_security_mode(workspace_id, "Remote attachments")?;
            } else if !self
                .e2ee_gateway
                .has_verified_workspace_trust(workspace_id, genesis_hash)
            {
                return Err(err_struct(
                    "UNSUPPORTED",
                    "Encrypted attachments require an unlocked, ledger-verified E2EE workspace",
                    false,
                ));
            }
            let Some(ctrl) = self.local_e2ee_control() else {
                return Err(err_struct(
                    "UNAVAILABLE",
                    "E2EE attachment control is unavailable for encrypted workspace",
                    false,
                ));
            };
            if !ctrl.is_workspace_encrypted(&workspace_id.0) {
                return Err(err_struct(
                    "UNSUPPORTED",
                    "E2EE controller is not encrypted for workspace",
                    false,
                ));
            }
            let ws = workspace_id.clone();
            let sid = SessionId(target_session_id.to_string());
            let items = attachments.to_vec();
            return tokio::task::spawn_blocking(move || {
                let mut blocks = Vec::with_capacity(items.len());
                for item in &items {
                    let kind = if item.is_image { "image" } else { "file" };
                    let validated_mime;
                    let mime_type = if item.is_image {
                        let mut file = fs::File::open(&item.resolved_path).map_err(|e| {
                            err_struct(
                                "INVALID_INPUT",
                                format!("Attachment path '{}' is unreadable: {e}", item.file_name),
                                false,
                            )
                        })?;
                        let mut header = Vec::new();
                        file.by_ref()
                            .take(4096)
                            .read_to_end(&mut header)
                            .map_err(|e| {
                                err_struct(
                                    "INVALID_INPUT",
                                    format!(
                                        "Attachment path '{}' is unreadable: {e}",
                                        item.file_name
                                    ),
                                    false,
                                )
                            })?;
                        validated_mime = lody_ports::SessionImageMime::validate_for_upload(
                            &header,
                            Some(&item.resolved_path),
                            Some(&item.mime_type),
                        )
                        .map_err(map_port_err)?;
                        validated_mime.as_str()
                    } else {
                        item.mime_type.as_str()
                    };
                    let mut record = ctrl
                        .upload_encrypted_file(
                            &ws.0,
                            &sid.0,
                            kind,
                            &item.resolved_path,
                            &item.file_name,
                            mime_type,
                        )
                        .map_err(map_port_err)?;
                    if let Some(obj) = record.as_object_mut() {
                        if obj.get("transport").and_then(Value::as_str) == Some("e2ee") {
                            obj.insert("transport".to_string(), json!("r2"));
                        }
                        obj.insert("storageSessionId".to_string(), json!(sid.0));
                        if item.is_image {
                            obj.insert("type".to_string(), json!("image"));
                            if !obj.contains_key("imageId")
                                && let Some(fid) = obj.get("fileId").cloned()
                            {
                                obj.insert("imageId".to_string(), fid);
                            }
                            obj.remove("fileId");
                            obj.remove("textPreview");
                            obj.remove("sha256");
                            obj.remove("uploadedAt");
                        } else {
                            obj.insert("type".to_string(), json!("file"));
                        }
                    }
                    blocks.push(record);
                }
                Ok(blocks)
            })
            .await
            .map_err(|e| err_struct("INTERNAL_ERROR", e.to_string(), false))?;
        }
        let use_cloud_relay = is_remote
            || (!names_local_workspace(&workspace_id.0)
                && matches!(mode, WorkspaceSecurityMode::Plaintext)
                && self
                    .deps
                    .backend
                    .as_ref()
                    .and_then(|b| b.cloud_attachment_upload())
                    .is_some());
        if use_cloud_relay {
            if !matches!(mode, WorkspaceSecurityMode::Plaintext) {
                return Err(err_struct(
                    "UNSUPPORTED",
                    "Remote attachments require a plaintext cloud workspace",
                    false,
                ));
            }
            let Some(backend) = self.deps.backend.as_ref().map(Arc::clone) else {
                return Err(err_struct(
                    "UNAVAILABLE",
                    "Cloud attachment upload is unavailable for remote session attachments",
                    false,
                ));
            };
            if backend.cloud_attachment_upload().is_none() {
                return Err(err_struct(
                    "UNAVAILABLE",
                    "Cloud attachment upload is unavailable for remote session attachments",
                    false,
                ));
            }
            let ws = workspace_id.clone();
            let sid = SessionId(target_session_id.to_string());
            let items = attachments.to_vec();
            return tokio::task::spawn_blocking(move || {
                let uploader = backend.cloud_attachment_upload().ok_or_else(|| {
                    err_struct(
                        "UNAVAILABLE",
                        "Cloud attachment upload is unavailable for remote session attachments",
                        false,
                    )
                })?;
                let mut blocks = Vec::with_capacity(items.len());
                for item in &items {
                    if item.is_image {
                        let up = uploader
                            .upload_session_image(
                                &ws,
                                &sid,
                                &item.resolved_path,
                                Some(&item.mime_type),
                            )
                            .map_err(map_port_err)?;
                        blocks.push(json!({
                            "type": "image",
                            "imageId": up.image_id,
                            "mimeType": up.mime_type,
                            "fileName": up.file_name.unwrap_or_else(|| item.file_name.clone()),
                            "sizeBytes": up.size_bytes,
                            "storageSessionId": up.storage_session_id.unwrap_or_else(|| sid.0.clone()),
                            "transport": up.transport.unwrap_or_else(|| "r2".to_string()),
                        }));
                    } else {
                        let up = uploader
                            .upload_session_file(
                                &ws,
                                &sid,
                                &item.resolved_path,
                                Some(&item.mime_type),
                            )
                            .map_err(map_port_err)?;
                        blocks.push(json!({
                            "type": "file",
                            "fileId": up.file_id,
                            "fileName": up.file_name,
                            "mimeType": up.mime_type,
                            "sizeBytes": up.size_bytes,
                            "sha256": up.sha256,
                            "storageSessionId": up.storage_session_id.unwrap_or_else(|| sid.0.clone()),
                            "transport": up.transport.unwrap_or_else(|| "r2".to_string()),
                        }));
                    }
                }
                Ok(blocks)
            })
            .await
            .map_err(|e| err_struct("INTERNAL_ERROR", e.to_string(), false))?;
        }

        let port = Arc::clone(&self.attachments) as Arc<dyn SessionAttachmentPort>;
        let ws = workspace_id.clone();
        let sid = SessionId(target_session_id.to_string());
        let ids = Arc::clone(&self.deps.ids);
        let items = attachments.to_vec();
        tokio::task::spawn_blocking(move || {
            let mut blocks = Vec::with_capacity(items.len());
            let mut file_paths = Vec::new();
            for item in &items {
                if item.is_image {
                    let prepared = port
                        .prepare_local_image(&PrepareLocalImageRequest {
                            workspace_id: ws.clone(),
                            session_id: sid.clone(),
                            image_id: ids.next_prefixed("img"),
                            source: LocalImageSource::Path {
                                path: item.resolved_path.clone(),
                            },
                            file_name: item.file_name.clone(),
                            mime_type: item.mime_type.clone(),
                        })
                        .map_err(map_port_err)?;
                    blocks.push(json!({
                        "type": "image",
                        "imageId": prepared.image_id,
                        "localImageId": prepared.local_image_id,
                        "machineId": prepared.machine_id,
                        "mimeType": prepared.mime_type,
                        "fileName": prepared.file_name.unwrap_or_else(|| item.file_name.clone()),
                        "sizeBytes": prepared.size_bytes,
                        "storageSessionId": prepared.storage_session_id.unwrap_or_else(|| sid.0.clone()),
                        "transport": prepared.transport,
                    }));
                } else {
                    file_paths.push(item.resolved_path.clone());
                }
            }
            if !file_paths.is_empty() {
                let sent = port
                    .send_local_files(&SendLocalFilesRequest {
                        workspace_id: ws.clone(),
                        session_id: sid.clone(),
                        paths: file_paths,
                    })
                    .map_err(map_port_err)?;
                for rec in sent {
                    blocks.push(json!({
                        "type": "file",
                        "fileId": rec.file_id,
                        "fileName": rec.file_name,
                        "mimeType": rec.mime_type,
                        "sizeBytes": rec.size_bytes,
                        "sha256": rec.sha256,
                        "transport": rec.transport,
                        "machineId": rec.machine_id,
                        "storageSessionId": sid.0,
                    }));
                }
            }
            Ok(blocks)
        })
        .await
        .map_err(|e| err_struct("INTERNAL_ERROR", e.to_string(), false))?
    }
}

pub(super) fn build_user_turn_items_with_attachments(
    prompt: &str,
    attachment_blocks: &[Value],
) -> Option<Vec<Value>> {
    if attachment_blocks.is_empty() {
        return None;
    }
    let mut items = Vec::with_capacity(attachment_blocks.len() + 1);
    if !prompt.trim().is_empty() {
        items.push(json!({
            "type": "text",
            "text": prompt,
        }));
    }
    items.extend(attachment_blocks.iter().cloned());
    Some(items)
}

// ---------------------------------------------------------------------------
// Quotes resolution (mirroring TS appendQuotedMessages)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
pub(super) struct QuoteRefInput {
    pub(super) session_id: String,
    pub(super) message_id: String,
}

fn extract_entry_text_for_quote(entry: &Value) -> Option<String> {
    if let Some(items) = entry.get("items").and_then(Value::as_array) {
        let mut parts = Vec::new();
        for item in items {
            let kind = item.get("type").and_then(Value::as_str).unwrap_or("");
            match kind {
                "text" | "thought" => {
                    if let Some(t) = item.get("text").and_then(Value::as_str)
                        && !t.trim().is_empty()
                    {
                        parts.push(t.trim().to_string());
                    }
                }
                _ => {
                    if let Some(t) = item.get("text").and_then(Value::as_str)
                        && !t.trim().is_empty()
                    {
                        parts.push(t.trim().to_string());
                    }
                }
            }
        }
        if !parts.is_empty() {
            return Some(parts.join("\n"));
        }
    }
    if let Some(t) = entry.as_object().and_then(|obj| non_empty_str(obj, "text")) {
        return Some(t.to_string());
    }
    if let Some(cfg_prompt) = entry
        .get("inputConfig")
        .and_then(|c| c.get("prompt"))
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
    {
        return Some(cfg_prompt.trim().to_string());
    }
    None
}

fn format_quote_author_label(entry: &Value) -> String {
    if let Some(author) = entry.get("author").and_then(Value::as_object) {
        match author.get("kind").and_then(Value::as_str) {
            Some("human") => {
                if let Some(uid) = author.get("userId").and_then(Value::as_str)
                    && !uid.trim().is_empty()
                {
                    return format!("human user {}", uid.trim());
                }
            }
            Some("agent") => {
                if let Some(sid) = author.get("sessionId").and_then(Value::as_str)
                    && !sid.trim().is_empty()
                {
                    return format!("agent in Session {}", sid.trim());
                }
            }
            Some("external") => {
                if let Some(name) = author
                    .get("displayName")
                    .or_else(|| author.get("source"))
                    .and_then(Value::as_str)
                    .filter(|s| !s.trim().is_empty())
                {
                    return name.trim().to_string();
                }
            }
            _ => {}
        }
    }
    entry
        .get("role")
        .and_then(Value::as_str)
        .unwrap_or("message")
        .to_string()
}

pub(super) async fn resolve_chat_quotes(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
    invoking_session_id: &SessionId,
    requester_uid: &UserId,
    metas: &BTreeMap<String, NormalizedSessionMeta>,
    raw_quotes: Option<&Value>,
) -> Result<(Vec<String>, Option<Vec<QuoteRefInput>>), McpStructuredError> {
    let Some(raw) = raw_quotes.filter(|v| !v.is_null()) else {
        return Ok((Vec::new(), None));
    };
    let Some(arr) = raw.as_array() else {
        return Err(err_struct(
            "INVALID_INPUT",
            "quotes must be an array of { sessionId?, messageId } objects",
            false,
        ));
    };
    if arr.len() > MAX_CHAT_QUOTES {
        return Err(err_struct(
            "INVALID_INPUT",
            format!("At most {MAX_CHAT_QUOTES} quotes are allowed"),
            false,
        ));
    }
    if arr.is_empty() {
        return Ok((Vec::new(), None));
    }

    let mut refs = Vec::with_capacity(arr.len());
    for item in arr {
        let Some(obj) = item.as_object() else {
            return Err(err_struct(
                "INVALID_INPUT",
                "Each quote must be an object with messageId",
                false,
            ));
        };
        let Some(message_id) =
            non_empty_trimmed_owned(obj.get("messageId").and_then(Value::as_str))
        else {
            return Err(err_struct(
                "INVALID_INPUT",
                "Each quote requires a non-empty messageId",
                false,
            ));
        };
        let raw_sid = non_empty_trimmed_owned(obj.get("sessionId").and_then(Value::as_str))
            .unwrap_or_else(|| invoking_session_id.0.clone());
        let resolved_sid = runtime
            .resolve_session_selector(
                Some(&raw_sid),
                workspace_id,
                invoking_session_id,
                requester_uid,
                metas,
            )
            .unwrap_or(raw_sid);
        refs.push(QuoteRefInput {
            session_id: resolved_sid,
            message_id,
        });
    }

    let mut blocks = Vec::with_capacity(refs.len());
    for qref in &refs {
        let reference = format!("{}/{}", qref.session_id, qref.message_id);
        let Some(meta) = metas.get(&qref.session_id) else {
            blocks.push(format!(
                "[Lody] Quoted message {reference} could not be read; treat it as an unverified relay."
            ));
            continue;
        };
        if meta.has_explicit_owner && meta.owner_user_id != requester_uid.0 {
            blocks.push(format!(
                "[Lody] Quoted message {reference} could not be read; treat it as an unverified relay."
            ));
            continue;
        }
        let (entries, _) = runtime
            .read_session_raw_history_entries(
                workspace_id,
                &qref.session_id,
                meta.history_backend.as_deref(),
            )
            .await
            .unwrap_or_default();
        let entry = entries
            .iter()
            .rev()
            .find(|e| e.get("id").and_then(Value::as_str) == Some(qref.message_id.as_str()));
        let text = entry.and_then(extract_entry_text_for_quote);
        let (Some(entry), Some(text)) = (entry, text) else {
            blocks.push(format!(
                "[Lody] Quoted message {reference} could not be read; treat it as an unverified relay."
            ));
            continue;
        };
        let from = format_quote_author_label(entry);
        let title = meta
            .title
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|t| format!(" \"{t}\""))
            .unwrap_or_default();
        let ts = entry.get("timestamp").and_then(Value::as_str).unwrap_or("");
        let truncated: String = text.chars().take(MAX_QUOTE_CHARS).collect();
        let mut lines = vec![format!(
            "[Lody] Quoted from {from}, Session{title} ({}), {ts}:",
            qref.session_id
        )];
        for line in truncated.split('\n') {
            lines.push(format!("> {line}"));
        }
        blocks.push(lines.join("\n"));
    }

    Ok((blocks, Some(refs)))
}

pub(super) fn append_quote_blocks_to_prompt(prompt: &str, quote_blocks: &[String]) -> String {
    if quote_blocks.is_empty() {
        return prompt.to_string();
    }
    let mut parts = Vec::with_capacity(quote_blocks.len() + 1);
    if !prompt.trim().is_empty() {
        parts.push(prompt.to_string());
    }
    parts.extend(quote_blocks.iter().cloned());
    parts.join("\n\n")
}

#[cfg(test)]
mod media_tests {
    use super::*;

    #[test]
    fn validate_attachments_rejects_empty_and_symlinks_and_falls_back_unsupported_images_to_files()
    {
        let dir = tempfile::tempdir().unwrap();
        let png = dir.path().join("shot.png");
        fs::write(&png, b"\x89PNG\r\n\x1a\n1234").unwrap();
        let svg = dir.path().join("icon.svg");
        fs::write(&svg, b"<svg/>").unwrap();
        let empty = dir.path().join("empty.png");
        fs::write(&empty, b"").unwrap();

        let empty_err = validate_and_resolve_attachments(Some(&json!(["empty.png"])), dir.path())
            .expect_err("empty file must be rejected");
        assert_eq!(empty_err.code, "INVALID_INPUT");

        #[cfg(unix)]
        {
            let link = dir.path().join("link.png");
            std::os::unix::fs::symlink(&png, &link).unwrap();
            let link_err = validate_and_resolve_attachments(Some(&json!(["link.png"])), dir.path())
                .expect_err("symlink must be rejected");
            assert_eq!(link_err.code, "INVALID_INPUT");
        }

        let validated = validate_and_resolve_attachments(
            Some(&json!(["shot.png", "icon.svg", "shot.png"])),
            dir.path(),
        )
        .expect("supported png + svg + duplicate entry");
        assert_eq!(validated.len(), 3);
        assert!(validated[0].is_image);
        assert_eq!(validated[0].mime_type, "image/png");
        assert!(!validated[1].is_image);
        assert_eq!(validated[1].mime_type, "image/svg+xml");
        assert!(validated[2].is_image);
    }
}
