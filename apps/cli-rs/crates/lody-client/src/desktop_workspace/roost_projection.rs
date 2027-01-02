//! Pure projection, validation, and `applyHistoryAction` helpers for desktop Roost history.
//!
//! Keeps exact TypeScript contract shapes from:
//! - `packages/shared/src/session-data/directory.ts`
//! - `packages/shared/src/session-data/roost.ts`
//! - `packages/shared/src/session-data/read.ts`
//! - `packages/shared/src/session-data/history-actions.ts`

use lody_core::{ExecutionIntentV2, IntentKind};
use lody_ports::{PortError, PortErrorKind, PortResult};
use serde_json::{Map, Value, json};

pub(super) const MAX_ROOST_PAYLOAD_BYTES: usize = 4 * 1024 * 1024;
pub(super) const SESSION_HISTORY_READ_MAX_PAGE: usize = 500;

const VALID_DIRECTORY_ROLES: [&str; 3] = ["user", "assistant", "system"];
const VALID_DIRECTORY_STATUSES: [&str; 9] = [
    "prepared",
    "pending",
    "pending_apply",
    "delivery_unknown",
    "seen",
    "processing",
    "handled",
    "failed",
    "canceled",
];
const DIRECTORY_INPUT_CONFIG_KEYS: [&str; 13] = [
    "_lodyDeliveryKind",
    "_lodyStandaloneCreate",
    "agentConfigId",
    "agentRoleId",
    "agentRoleRevision",
    "agentRoleSnapshot",
    "modeId",
    "modelId",
    "cliType",
    "agentType",
    "memory",
    "mcpServerIds",
    "configOptionValues",
];

pub(super) fn invalid_input(msg: impl Into<String>) -> PortError {
    PortError::new(PortErrorKind::InvalidInput, msg.into())
}

pub(super) fn validate_workspace_id(workspace_id: &str) -> PortResult<()> {
    if workspace_id.is_empty() || workspace_id.len() > 512 {
        return Err(invalid_input("invalid workspaceId"));
    }
    Ok(())
}

pub(super) fn validate_roost_session_id(session_id: &str) -> PortResult<()> {
    if session_id.is_empty()
        || session_id.len() > 256
        || session_id.contains(':')
        || session_id.contains('\0')
        || session_id.starts_with("comment-")
    {
        return Err(invalid_input("invalid roost session id"));
    }
    Ok(())
}

/// Iteratively checks for unsafe `"__proto__"` keys anywhere in a JSON value.
pub(super) fn has_unsafe_proto_keys(value: &Value) -> bool {
    let mut stack = vec![value];
    while let Some(curr) = stack.pop() {
        match curr {
            Value::Object(map) => {
                for (k, v) in map {
                    if k == "__proto__" {
                        return true;
                    }
                    stack.push(v);
                }
            }
            Value::Array(arr) => {
                for item in arr {
                    stack.push(item);
                }
            }
            _ => {}
        }
    }
    false
}

/// Validates a bounded JSON object payload (non-array object, <= 4 MiB, no `__proto__`).
pub(super) fn validate_bounded_record(value: &Value, label: &str) -> PortResult<()> {
    if !value.is_object() {
        return Err(invalid_input(format!("{label} must be an object")));
    }
    if has_unsafe_proto_keys(value) {
        return Err(invalid_input(format!("unsafe {label}")));
    }
    let serialized = serde_json::to_vec(value)
        .map_err(|err| invalid_input(format!("{label} not serializable: {err}")))?;
    if serialized.len() > MAX_ROOST_PAYLOAD_BYTES {
        return Err(invalid_input(format!("{label} too large")));
    }
    Ok(())
}

/// Validates that `outcome` matches `PermissionOutcomeSchema` (`cancelled` | `selected`).
pub(super) fn is_valid_permission_outcome(value: &Value) -> bool {
    let Some(obj) = value.as_object() else {
        return false;
    };
    if has_unsafe_proto_keys(value) {
        return false;
    }
    match obj.get("outcome").and_then(Value::as_str) {
        Some("cancelled") => true,
        Some("selected") => obj
            .get("optionId")
            .and_then(Value::as_str)
            .is_some_and(|s| !s.is_empty()),
        _ => false,
    }
}

/// Checks that `value.e2eeIntent` is a valid v2 execution intent record of `expected_kind`.
pub(super) fn has_valid_e2ee_intent(value: &Value, expected_kind: IntentKind) -> bool {
    let Some(raw) = value.get("e2eeIntent").and_then(Value::as_str) else {
        return false;
    };
    ExecutionIntentV2::decode_base64url(raw).is_ok_and(|rec| rec.kind == expected_kind)
}

/// Deep JSON equality matching JS `jsonValueEqual` (comparing numbers by value).
pub(super) fn json_value_equal(left: &Value, right: &Value) -> bool {
    match (left, right) {
        (Value::Null, Value::Null) => true,
        (Value::Bool(a), Value::Bool(b)) => a == b,
        (Value::String(a), Value::String(b)) => a == b,
        (Value::Number(a), Value::Number(b)) => {
            if a == b {
                return true;
            }
            match (a.as_f64(), b.as_f64()) {
                (Some(fa), Some(fb)) => fa == fb,
                _ => false,
            }
        }
        (Value::Array(a), Value::Array(b)) => {
            a.len() == b.len() && a.iter().zip(b.iter()).all(|(x, y)| json_value_equal(x, y))
        }
        (Value::Object(a), Value::Object(b)) => {
            a.len() == b.len()
                && a.iter()
                    .all(|(k, v)| b.get(k).is_some_and(|bv| json_value_equal(v, bv)))
        }
        _ => false,
    }
}

/// Strips mutable user turn fields matching `stripMutableUserTurnFields` in TS.
pub(super) fn strip_mutable_user_turn_fields(value: &Value) -> Value {
    let Some(obj) = value.as_object() else {
        return value.clone();
    };
    let mut out = obj.clone();
    out.remove("status");
    out.remove("cancellationReason");
    out.remove("read");
    if out
        .get("fileDiff")
        .is_some_and(|v| v.as_array().is_some_and(Vec::is_empty))
    {
        out.remove("fileDiff");
    }
    if let Some(cfg) = out.get("inputConfig").and_then(Value::as_object) {
        let mut next_cfg = cfg.clone();
        next_cfg.remove("_lodyDeliveryKind");
        if next_cfg.is_empty() {
            out.remove("inputConfig");
        } else {
            out.insert("inputConfig".to_string(), Value::Object(next_cfg));
        }
    }
    Value::Object(out)
}

/// Extracts `SessionDirectoryScalars` matching `pickDirectoryScalars`.
pub(super) fn pick_directory_scalars(source: &Value) -> Option<Map<String, Value>> {
    let obj = source.as_object()?;
    let id = obj.get("id").and_then(Value::as_str)?;
    let role = obj.get("role").and_then(Value::as_str)?;
    if !VALID_DIRECTORY_ROLES.contains(&role) {
        return None;
    }
    let timestamp = obj
        .get("timestamp")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let mut scalars = Map::new();
    scalars.insert("id".to_string(), Value::String(id.to_string()));
    scalars.insert("role".to_string(), Value::String(role.to_string()));
    scalars.insert("timestamp".to_string(), Value::String(timestamp));

    if let Some(status) = obj.get("status").and_then(Value::as_str)
        && VALID_DIRECTORY_STATUSES.contains(&status)
    {
        scalars.insert("status".to_string(), Value::String(status.to_string()));
    }
    if let Some(read) = obj.get("read").and_then(Value::as_bool) {
        scalars.insert("read".to_string(), Value::Bool(read));
    }
    if let Some(reason) = obj.get("cancellationReason").and_then(Value::as_str)
        && matches!(reason, "user_stop" | "machine_update")
    {
        scalars.insert(
            "cancellationReason".to_string(),
            Value::String(reason.to_string()),
        );
    }
    if let Some(finished) = obj.get("finished").and_then(Value::as_bool) {
        scalars.insert("finished".to_string(), Value::Bool(finished));
    }
    if let Some(ended_at) = obj.get("endedAt").filter(|v| is_finite_number(v)) {
        scalars.insert("endedAt".to_string(), ended_at.clone());
    }
    if obj.get("sendStatus").and_then(Value::as_str) == Some("timeout") {
        scalars.insert("sendStatus".to_string(), json!("timeout"));
    }
    if let Some(user_turn_id) = obj.get("userTurnId").and_then(Value::as_str) {
        scalars.insert(
            "userTurnId".to_string(),
            Value::String(user_turn_id.to_string()),
        );
    }
    if let Some(acp_turn_id) = obj.get("acpTurnId").and_then(Value::as_str) {
        scalars.insert(
            "acpTurnId".to_string(),
            Value::String(acp_turn_id.to_string()),
        );
    }
    if let Some(started_at) = obj.get("startedAt").filter(|v| is_finite_number(v)) {
        scalars.insert("startedAt".to_string(), started_at.clone());
    }
    if let Some(perm_wait) = obj.get("permissionWaitMs").filter(|v| is_finite_number(v)) {
        scalars.insert("permissionWaitMs".to_string(), perm_wait.clone());
    }
    if let Some(thread_roots) = obj
        .get("threadRoots")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    {
        scalars.insert(
            "threadRoots".to_string(),
            Value::String(thread_roots.to_string()),
        );
    }
    Some(scalars)
}

fn is_finite_number(value: &Value) -> bool {
    value.as_f64().is_some_and(f64::is_finite)
}

/// Extracts body-independent send config matching `pickDirectoryInputConfig`.
pub(super) fn pick_directory_input_config(source: Option<&Value>) -> Option<Value> {
    let obj = source?.as_object()?;
    let mut picked = Map::new();
    for key in DIRECTORY_INPUT_CONFIG_KEYS {
        if let Some(val) = obj.get(key)
            && !val.is_null()
        {
            if key == "memory" && !is_valid_memory_binding(val) {
                continue;
            }
            picked.insert(key.to_string(), val.clone());
        }
    }
    Some(Value::Object(picked))
}

fn is_valid_memory_binding(value: &Value) -> bool {
    let Some(obj) = value.as_object() else {
        return false;
    };
    obj.get("providerId")
        .and_then(Value::as_str)
        .is_some_and(|s| !s.trim().is_empty())
        && obj
            .get("memoryId")
            .and_then(Value::as_str)
            .is_some_and(|s| !s.trim().is_empty())
}

/// Builds a `SessionDirectoryRow` matching `createRoostDirectoryRow`.
pub(super) fn build_directory_row(
    position: Option<usize>,
    turn: &Value,
    cursor: Option<&str>,
) -> Value {
    let Some(scalars) = pick_directory_scalars(turn) else {
        let mut row = Map::new();
        if let Some(pos) = position {
            row.insert("position".to_string(), json!(pos));
        }
        if let Some(cur) = cursor {
            row.insert("cursor".to_string(), Value::String(cur.to_string()));
        }
        row.insert("state".to_string(), json!("invalid"));
        return Value::Object(row);
    };
    let turn_id = scalars
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let is_user = scalars.get("role").and_then(Value::as_str) == Some("user");

    let mut row = Map::new();
    row.insert("metadataVersion".to_string(), json!(1));
    if let Some(pos) = position {
        row.insert("position".to_string(), json!(pos));
    }
    if let Some(cur) = cursor {
        row.insert("cursor".to_string(), Value::String(cur.to_string()));
    }
    row.insert("state".to_string(), json!("ready"));
    row.insert("turnId".to_string(), Value::String(turn_id));
    row.insert("scalars".to_string(), Value::Object(scalars));

    if let Some(uid) = turn.get("userId").and_then(Value::as_str) {
        row.insert("userId".to_string(), Value::String(uid.to_string()));
    }
    if let Some(schedule_run) = turn.get("scheduleRun").filter(|v| !v.is_null()) {
        row.insert("scheduleRun".to_string(), schedule_run.clone());
    }
    if is_user && let Some(input_config) = pick_directory_input_config(turn.get("inputConfig")) {
        row.insert("inputConfig".to_string(), input_config);
    }
    if let Some(items) = turn.get("items").and_then(Value::as_array) {
        row.insert("itemCount".to_string(), json!(items.len()));
    }
    if let Some(plan) = turn.get("plan").and_then(Value::as_array) {
        row.insert("planCount".to_string(), json!(plan.len()));
    }
    Value::Object(row)
}

/// Builds `SessionHistoryMetadata[]` matching `readSessionHistoryMetadata`.
pub(super) fn build_history_metadata(entries: &[Value]) -> Vec<Value> {
    let mut out = Vec::with_capacity(entries.len());
    for entry in entries {
        let Some(mut meta) = pick_directory_scalars(entry) else {
            continue;
        };
        if entry.get("role").and_then(Value::as_str) == Some("user")
            && let Some(cfg) = pick_directory_input_config(entry.get("inputConfig"))
        {
            meta.insert("inputConfig".to_string(), cfg);
        }
        if let Some(uid) = entry.get("userId").and_then(Value::as_str) {
            meta.insert("userId".to_string(), Value::String(uid.to_string()));
        }
        if let Some(schedule_run) = entry.get("scheduleRun").filter(|v| !v.is_null()) {
            meta.insert("scheduleRun".to_string(), schedule_run.clone());
        }
        out.push(Value::Object(meta));
    }
    out
}

/// Selects a user turn's output matching `selectTurnOutput` in `session-data/read.ts`.
pub(super) fn select_turn_output(entries: &[Value], user_turn_id: &str) -> Vec<Value> {
    let Some(user_idx) = entries.iter().position(|entry| {
        entry.get("id").and_then(Value::as_str) == Some(user_turn_id)
            && entry.get("role").and_then(Value::as_str) == Some("user")
    }) else {
        return Vec::new();
    };
    let Some(mut user_scalars) = entries.get(user_idx).and_then(pick_directory_scalars) else {
        return Vec::new();
    };
    let user_failed = user_scalars.get("status").and_then(Value::as_str) == Some("failed");
    user_scalars.insert("role".to_string(), json!("user"));
    user_scalars.insert("items".to_string(), json!([]));
    user_scalars.insert("fileDiff".to_string(), json!([]));

    let mut selected = vec![Value::Object(user_scalars)];
    let mut assistant_found = false;
    for entry in entries.get(user_idx.saturating_add(1)..).unwrap_or(&[]) {
        let role = entry.get("role").and_then(Value::as_str);
        let is_assistant = !assistant_found
            && role == Some("assistant")
            && entry.get("userTurnId").and_then(Value::as_str) == Some(user_turn_id);
        let is_failure_notice = user_failed && role == Some("system");
        if is_assistant || is_failure_notice {
            selected.push(entry.clone());
            if is_assistant {
                assistant_found = true;
            }
        }
        if assistant_found && !user_failed {
            break;
        }
    }
    selected
}

/// Planned mutation for `roostApplyHistoryAction`.
pub(super) enum PlannedHistoryAction {
    NoOp { matched: bool },
    ReplaceTurn { turn_id: String, turn: Value },
    AppendPrimary { turn_id: String, turn: Value },
}

const REQUEUEABLE_USER_STATUSES: [&str; 3] = ["pending_apply", "pending", "seen"];
const STEER_PROJECTABLE_USER_STATUSES: [&str; 2] = ["pending_apply", "processing"];

/// Plans a `user-status` action on an existing projected user turn.
pub(super) fn plan_user_status_action(
    existing: Option<&Value>,
    action: &Map<String, Value>,
) -> PortResult<PlannedHistoryAction> {
    let turn_id = action
        .get("turnId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| invalid_input("user-status action requires turnId"))?;
    let status = action
        .get("status")
        .and_then(Value::as_str)
        .filter(|s| VALID_DIRECTORY_STATUSES.contains(s))
        .ok_or_else(|| invalid_input("user-status action requires valid status"))?;
    let requeue_undelivered = action
        .get("requeueUndelivered")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let only_pending_apply = action
        .get("onlyPendingApply")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let only_awaiting_start = action
        .get("onlyAwaitingStart")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let steer_projection = action
        .get("steerProjection")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let delivered_steer = action
        .get("deliveredSteer")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let cancellation_reason = action
        .get("cancellationReason")
        .and_then(Value::as_str)
        .filter(|r| matches!(*r, "user_stop" | "machine_update"));

    let Some(entry) = existing.filter(|e| e.get("role").and_then(Value::as_str) == Some("user"))
    else {
        return Ok(PlannedHistoryAction::NoOp {
            matched: requeue_undelivered,
        });
    };

    let current_status = entry.get("status").and_then(Value::as_str);
    if steer_projection {
        if !current_status.is_some_and(|s| STEER_PROJECTABLE_USER_STATUSES.contains(&s)) {
            return Ok(PlannedHistoryAction::NoOp { matched: false });
        }
    } else if only_awaiting_start {
        if !matches!(current_status, Some("pending" | "seen")) {
            return Ok(PlannedHistoryAction::NoOp { matched: false });
        }
    } else if requeue_undelivered || only_pending_apply {
        if let Some(s) = current_status
            && !REQUEUEABLE_USER_STATUSES.contains(&s)
        {
            return Ok(PlannedHistoryAction::NoOp { matched: false });
        }
        if only_pending_apply && current_status != Some("pending_apply") {
            return Ok(PlannedHistoryAction::NoOp { matched: false });
        }
        if current_status != Some("pending_apply") {
            return Ok(PlannedHistoryAction::NoOp { matched: true });
        }
    }

    let mut next = entry.as_object().cloned().unwrap_or_default();
    next.insert("status".to_string(), Value::String(status.to_string()));
    if status == "canceled"
        && let Some(reason) = cancellation_reason
    {
        next.insert(
            "cancellationReason".to_string(),
            Value::String(reason.to_string()),
        );
    }
    next.insert(
        "read".to_string(),
        Value::Bool(status != "pending" && status != "pending_apply"),
    );
    if delivered_steer {
        let mut cfg = next
            .get("inputConfig")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        cfg.insert("_lodyDeliveryKind".to_string(), json!("steer"));
        next.insert("inputConfig".to_string(), Value::Object(cfg));
    }
    Ok(PlannedHistoryAction::ReplaceTurn {
        turn_id: turn_id.to_string(),
        turn: Value::Object(next),
    })
}

/// Plans a `bot-action-resolved` action on an existing assistant or system turn.
pub(super) fn plan_bot_action_resolved(
    existing: Option<&Value>,
    action: &Map<String, Value>,
) -> PortResult<PlannedHistoryAction> {
    let turn_id = action
        .get("turnId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| invalid_input("bot-action-resolved requires turnId"))?;
    let bubble_id = action
        .get("bubbleId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| invalid_input("bot-action-resolved requires bubbleId"))?;
    let action_id = action
        .get("actionId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| invalid_input("bot-action-resolved requires actionId"))?;
    let resolution = action
        .get("resolution")
        .filter(|v| v.is_object())
        .ok_or_else(|| invalid_input("bot-action-resolved requires resolution"))?;

    let Some(entry) = existing.filter(|e| {
        matches!(
            e.get("role").and_then(Value::as_str),
            Some("assistant" | "system")
        )
    }) else {
        return Ok(PlannedHistoryAction::NoOp { matched: false });
    };

    let mut next = entry.as_object().cloned().unwrap_or_default();
    let Some(items) = next.get_mut("items").and_then(Value::as_array_mut) else {
        return Ok(PlannedHistoryAction::NoOp { matched: false });
    };

    let res_status = resolution.get("status");
    let res_summary = resolution.get("summary");

    for item in items.iter_mut() {
        let Some(item_obj) = item.as_object_mut() else {
            continue;
        };
        let item_type = item_obj.get("type").and_then(Value::as_str);
        if item_type == Some("bot_message")
            && item_obj.get("id").and_then(Value::as_str) == Some(bubble_id)
        {
            if let Some(cur) = item_obj
                .get("actionResolutions")
                .and_then(|m| m.get(action_id))
                && cur.get("status") == res_status
                && cur.get("summary") == res_summary
            {
                return Ok(PlannedHistoryAction::NoOp { matched: true });
            }
            let resolutions = item_obj
                .entry("actionResolutions".to_string())
                .or_insert_with(|| Value::Object(Map::new()));
            if !resolutions.is_object() {
                *resolutions = Value::Object(Map::new());
            }
            if let Some(map) = resolutions.as_object_mut() {
                map.insert(action_id.to_string(), resolution.clone());
            }
            return Ok(PlannedHistoryAction::ReplaceTurn {
                turn_id: turn_id.to_string(),
                turn: Value::Object(next),
            });
        }
        if item_type == Some("system_notice")
            && item_obj.get("name").and_then(Value::as_str) == Some("bot_trigger_receipt")
            && item_obj
                .get("meta")
                .and_then(|m| m.get("receiptId"))
                .and_then(Value::as_str)
                == Some(bubble_id)
        {
            if let Some(cur) = item_obj
                .get("meta")
                .and_then(|m| m.get("actionResolutions"))
                .and_then(|m| m.get(action_id))
                && cur.get("status") == res_status
                && cur.get("summary") == res_summary
            {
                return Ok(PlannedHistoryAction::NoOp { matched: true });
            }
            let meta = item_obj
                .entry("meta".to_string())
                .or_insert_with(|| Value::Object(Map::new()));
            if let Some(meta_obj) = meta.as_object_mut() {
                let resolutions = meta_obj
                    .entry("actionResolutions".to_string())
                    .or_insert_with(|| Value::Object(Map::new()));
                if !resolutions.is_object() {
                    *resolutions = Value::Object(Map::new());
                }
                if let Some(map) = resolutions.as_object_mut() {
                    map.insert(action_id.to_string(), resolution.clone());
                }
            }
            return Ok(PlannedHistoryAction::ReplaceTurn {
                turn_id: turn_id.to_string(),
                turn: Value::Object(next),
            });
        }
    }
    Ok(PlannedHistoryAction::NoOp { matched: false })
}

/// Plans a `bot-output` action on an unfinished assistant turn.
pub(super) fn plan_bot_output_action(
    existing: Option<&Value>,
    action: &Map<String, Value>,
) -> PortResult<PlannedHistoryAction> {
    let output = action
        .get("output")
        .and_then(Value::as_object)
        .ok_or_else(|| invalid_input("bot-output requires output object"))?;
    let Some(entry) = existing.filter(|e| {
        e.get("role").and_then(Value::as_str) == Some("assistant")
            && e.get("finished").and_then(Value::as_bool) != Some(true)
            && !e.get("endedAt").is_some_and(is_finite_number)
    }) else {
        return Ok(PlannedHistoryAction::NoOp { matched: false });
    };
    let Some(turn_id) = entry.get("id").and_then(Value::as_str) else {
        return Ok(PlannedHistoryAction::NoOp { matched: false });
    };
    let mut next = entry.as_object().cloned().unwrap_or_default();
    let mut items = next
        .get("items")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();

    match output.get("kind").and_then(Value::as_str) {
        Some("message") => {
            let mut msg = Map::new();
            msg.insert("type".to_string(), json!("bot_message"));
            for key in [
                "id",
                "body",
                "images",
                "files",
                "replyTo",
                "linkedSessionIds",
                "card",
                "createdAt",
            ] {
                if let Some(val) = output.get(key) {
                    if matches!(key, "images" | "files" | "linkedSessionIds")
                        && val.as_array().is_some_and(Vec::is_empty)
                    {
                        continue;
                    }
                    if !val.is_null() {
                        msg.insert(key.to_string(), val.clone());
                    }
                }
            }
            items.push(Value::Object(msg));
            if let Some(thread_root_id) = output
                .get("replyTo")
                .and_then(|r| r.get("threadRootId"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                let mut roots: Vec<String> = next
                    .get("threadRoots")
                    .and_then(Value::as_str)
                    .map(|s| {
                        s.split(',')
                            .map(str::trim)
                            .filter(|r| !r.is_empty())
                            .map(ToOwned::to_owned)
                            .collect()
                    })
                    .unwrap_or_default();
                if !roots.iter().any(|r| r == thread_root_id) {
                    roots.push(thread_root_id.to_string());
                }
                next.insert("threadRoots".to_string(), Value::String(roots.join(",")));
            }
        }
        Some("reaction") => {
            let emoji = output
                .get("emoji")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("");
            let target_turn_id = output
                .get("targetTurnId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            items.retain(|item| {
                if item.get("type").and_then(Value::as_str) != Some("bot_reaction") {
                    return true;
                }
                let item_target = item
                    .get("targetTurnId")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                item_target != target_turn_id
            });
            if !emoji.is_empty() {
                let mut reaction = Map::new();
                reaction.insert("type".to_string(), json!("bot_reaction"));
                reaction.insert("emoji".to_string(), Value::String(emoji.to_string()));
                if let Some(tid) = target_turn_id {
                    reaction.insert("targetTurnId".to_string(), Value::String(tid.to_string()));
                }
                if let Some(created_at) = output.get("createdAt") {
                    reaction.insert("createdAt".to_string(), created_at.clone());
                }
                items.push(Value::Object(reaction));
            }
        }
        Some("status") => {
            items.retain(|item| item.get("type").and_then(Value::as_str) != Some("bot_status"));
            let status_text = output
                .get("status")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("");
            if !status_text.is_empty() {
                let mut st = Map::new();
                st.insert("type".to_string(), json!("bot_status"));
                st.insert("status".to_string(), Value::String(status_text.to_string()));
                if let Some(updated_at) = output.get("updatedAt") {
                    st.insert("updatedAt".to_string(), updated_at.clone());
                }
                items.push(Value::Object(st));
            }
        }
        _ => return Err(invalid_input("invalid bot-output kind")),
    }

    next.insert("items".to_string(), Value::Array(items));
    Ok(PlannedHistoryAction::ReplaceTurn {
        turn_id: turn_id.to_string(),
        turn: Value::Object(next),
    })
}
