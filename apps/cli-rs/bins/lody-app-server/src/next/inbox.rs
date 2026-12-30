//! Bounded, owner-scoped inbox operations and automation inspection/cancel for
//! Lody Next Desktop. Reuses the existing `DaemonRuntime` owners directly:
//! never writes parallel storage, never pulls all rows to paginate in memory,
//! never registers or executes new automations, and preserves unknown statuses.

use super::{CAPS, Host, parse, port, wire};
use lody_app::{
    AppCommand, AppQuery, AppResponse, ApplicationService, McpOperationCancelRequest,
    McpOperationGetRequest, McpOperationListRequest, McpOrchestrationOutcome, local_roost,
};
use lody_app_protocol::next::{ClientRole, Error, SessionId, WorkspaceId};
use lody_ports::AutomationActivityCursor;
use serde::Deserialize;
use serde_json::{Map, Value, json};
use std::sync::Arc;

const DEFAULT_LIMIT: usize = 20;
const MAX_LIMIT: usize = 50;
const MAX_ID_BYTES: usize = 128;
const MAX_CURSOR_BYTES: usize = 512;
const MAX_TEXT_BYTES: usize = 1024;
const MAX_ERROR_BYTES: usize = 256;
const MAX_STATUS_BYTES: usize = 64;
const MAX_OP_ITEMS: usize = 20;
const MAX_JSON_DEPTH: usize = 6;
const MAX_OBJECT_KEYS: usize = 32;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
enum OperationStateFilter {
    Active,
    Finished,
}

impl OperationStateFilter {
    const fn as_str(self) -> &'static str {
        match self {
            Self::Active => "active",
            Self::Finished => "finished",
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ActivityCursorInput {
    updated_at: i64,
    id: String,
}

#[derive(Debug, Deserialize)]
#[serde(
    tag = "op",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum InboxRequest {
    OperationsList {
        session_id: SessionId,
        #[serde(default)]
        state: Option<OperationStateFilter>,
        #[serde(default)]
        limit: Option<u16>,
        #[serde(default)]
        cursor: Option<String>,
    },
    OperationGet {
        session_id: SessionId,
        operation_id: String,
    },
    OperationCancel {
        session_id: SessionId,
        operation_id: String,
    },
    ActivitiesList {
        #[serde(default)]
        session_id: Option<SessionId>,
        #[serde(default)]
        limit: Option<u16>,
        #[serde(default)]
        before: Option<ActivityCursorInput>,
    },
    AutomationShow {
        item_id: String,
    },
    AutomationCancel {
        item_id: String,
    },
    AutomationSettings {
        session_id: SessionId,
    },
}

enum ValidatedOp {
    OperationsList {
        session_id: SessionId,
        state: Option<OperationStateFilter>,
        limit: usize,
        cursor: Option<String>,
    },
    OperationGet {
        session_id: SessionId,
        operation_id: String,
    },
    OperationCancel {
        session_id: SessionId,
        operation_id: String,
    },
    ActivitiesList {
        session_id: Option<SessionId>,
        limit: usize,
        before: Option<AutomationActivityCursor>,
    },
    AutomationShow {
        item_id: String,
    },
    AutomationCancel {
        item_id: String,
    },
    AutomationSettings {
        session_id: SessionId,
    },
}

impl ValidatedOp {
    const fn name(&self) -> &'static str {
        match self {
            Self::OperationsList { .. } => "operationsList",
            Self::OperationGet { .. } => "operationGet",
            Self::OperationCancel { .. } => "operationCancel",
            Self::ActivitiesList { .. } => "activitiesList",
            Self::AutomationShow { .. } => "automationShow",
            Self::AutomationCancel { .. } => "automationCancel",
            Self::AutomationSettings { .. } => "automationSettings",
        }
    }

    fn target_session(&self) -> Option<&SessionId> {
        match self {
            Self::OperationsList { session_id, .. }
            | Self::OperationGet { session_id, .. }
            | Self::OperationCancel { session_id, .. }
            | Self::AutomationSettings { session_id } => Some(session_id),
            Self::ActivitiesList { session_id, .. } => session_id.as_ref(),
            Self::AutomationShow { .. } | Self::AutomationCancel { .. } => None,
        }
    }

    const fn requires_writable(&self) -> bool {
        matches!(
            self,
            Self::OperationCancel { .. } | Self::AutomationCancel { .. }
        )
    }
}

fn validate_id(raw: &str, max_bytes: usize) -> Result<String, Error> {
    if raw.is_empty()
        || raw.len() > max_bytes
        || raw.trim() != raw
        || raw.chars().any(char::is_control)
    {
        return Err(Error::InvalidRequest);
    }
    Ok(raw.to_owned())
}

fn validate_limit(raw: Option<u16>) -> Result<usize, Error> {
    match raw {
        None => Ok(DEFAULT_LIMIT),
        Some(n) if (1..=MAX_LIMIT as u16).contains(&n) => Ok(usize::from(n)),
        Some(_) => Err(Error::InvalidRequest),
    }
}

impl InboxRequest {
    fn validate(self) -> Result<ValidatedOp, Error> {
        match self {
            Self::OperationsList {
                session_id,
                state,
                limit,
                cursor,
            } => {
                let sid = SessionId(validate_id(&session_id.0, MAX_ID_BYTES)?);
                let cursor = cursor
                    .map(|raw| validate_id(&raw, MAX_CURSOR_BYTES))
                    .transpose()?;
                Ok(ValidatedOp::OperationsList {
                    session_id: sid,
                    state,
                    limit: validate_limit(limit)?,
                    cursor,
                })
            }
            Self::OperationGet {
                session_id,
                operation_id,
            } => Ok(ValidatedOp::OperationGet {
                session_id: SessionId(validate_id(&session_id.0, MAX_ID_BYTES)?),
                operation_id: validate_id(&operation_id, MAX_ID_BYTES)?,
            }),
            Self::OperationCancel {
                session_id,
                operation_id,
            } => Ok(ValidatedOp::OperationCancel {
                session_id: SessionId(validate_id(&session_id.0, MAX_ID_BYTES)?),
                operation_id: validate_id(&operation_id, MAX_ID_BYTES)?,
            }),
            Self::ActivitiesList {
                session_id,
                limit,
                before,
            } => {
                let sid = session_id
                    .map(|s| validate_id(&s.0, MAX_ID_BYTES).map(SessionId))
                    .transpose()?;
                let before = before
                    .map(|c| {
                        Ok(AutomationActivityCursor {
                            updated_at: c.updated_at,
                            id: validate_id(&c.id, MAX_ID_BYTES)?,
                        })
                    })
                    .transpose()?;
                Ok(ValidatedOp::ActivitiesList {
                    session_id: sid,
                    limit: validate_limit(limit)?,
                    before,
                })
            }
            Self::AutomationShow { item_id } => Ok(ValidatedOp::AutomationShow {
                item_id: validate_id(&item_id, MAX_ID_BYTES)?,
            }),
            Self::AutomationCancel { item_id } => Ok(ValidatedOp::AutomationCancel {
                item_id: validate_id(&item_id, MAX_ID_BYTES)?,
            }),
            Self::AutomationSettings { session_id } => Ok(ValidatedOp::AutomationSettings {
                session_id: SessionId(validate_id(&session_id.0, MAX_ID_BYTES)?),
            }),
        }
    }
}

fn sanitize_single_line(raw: &str, max_bytes: usize) -> String {
    let mut out = String::with_capacity(raw.len().min(max_bytes));
    let mut last_space = true;
    for ch in raw.chars() {
        let mapped = if ch.is_control() || ch.is_whitespace() {
            ' '
        } else {
            ch
        };
        if mapped == ' ' {
            if last_space {
                continue;
            }
            last_space = true;
        } else {
            last_space = false;
        }
        if out.len() + mapped.len_utf8() > max_bytes {
            break;
        }
        out.push(mapped);
    }
    out.trim_end().to_owned()
}

fn sanitize_value(value: &Value, depth: usize) -> Value {
    if depth >= MAX_JSON_DEPTH {
        return Value::Null;
    }
    match value {
        Value::Null | Value::Bool(_) | Value::Number(_) => value.clone(),
        Value::String(s) => Value::String(sanitize_single_line(s, MAX_TEXT_BYTES)),
        Value::Array(items) => Value::Array(
            items
                .iter()
                .take(MAX_LIMIT)
                .map(|item| sanitize_value(item, depth + 1))
                .collect(),
        ),
        Value::Object(map) => {
            let mut out = Map::new();
            for (k, v) in map.iter().take(MAX_OBJECT_KEYS) {
                let key = sanitize_single_line(k, MAX_ID_BYTES);
                if key.is_empty() {
                    continue;
                }
                // Preserve stored status/state strings verbatim within bounds.
                let clean = if matches!(key.as_str(), "status" | "state") {
                    v.as_str()
                        .map(|s| Value::String(sanitize_single_line(s, MAX_STATUS_BYTES)))
                        .unwrap_or_else(|| sanitize_value(v, depth + 1))
                } else {
                    sanitize_value(v, depth + 1)
                };
                out.insert(key, clean);
            }
            Value::Object(out)
        }
    }
}

fn project_operation_item(item: &Value) -> Value {
    let Some(obj) = item.as_object() else {
        return Value::Null;
    };
    let mut out = Map::new();
    if let Some(status) = obj.get("status").and_then(Value::as_str) {
        out.insert(
            "status".to_owned(),
            json!(sanitize_single_line(status, MAX_STATUS_BYTES)),
        );
    }
    if let Some(target) = obj.get("target").and_then(Value::as_object) {
        let mut t = Map::new();
        for key in ["sessionId", "userTurnId"] {
            if let Some(val) = target.get(key).and_then(Value::as_str) {
                t.insert(
                    key.to_owned(),
                    json!(sanitize_single_line(val, MAX_ID_BYTES)),
                );
            }
        }
        if !t.is_empty() {
            out.insert("target".to_owned(), Value::Object(t));
        }
    }
    for key in ["inputDurable", "standalone"] {
        if let Some(flag) = obj.get(key).and_then(Value::as_bool) {
            out.insert(key.to_owned(), json!(flag));
        }
    }
    if let Some(aid) = obj.get("assistantTurnId").and_then(Value::as_str) {
        out.insert(
            "assistantTurnId".to_owned(),
            json!(sanitize_single_line(aid, MAX_ID_BYTES)),
        );
    }
    if let Some(text) = obj
        .get("output")
        .and_then(|v| v.get("text"))
        .and_then(Value::as_str)
    {
        out.insert(
            "output".to_owned(),
            json!({ "text": sanitize_single_line(text, MAX_TEXT_BYTES) }),
        );
    }
    if let Some(err) = obj.get("error").and_then(Value::as_object) {
        let mut e = Map::new();
        if let Some(code) = err.get("code").and_then(Value::as_str) {
            e.insert(
                "code".to_owned(),
                json!(sanitize_single_line(code, MAX_STATUS_BYTES)),
            );
        }
        if let Some(msg) = err.get("message").and_then(Value::as_str) {
            e.insert(
                "message".to_owned(),
                json!(sanitize_single_line(msg, MAX_ERROR_BYTES)),
            );
        }
        if let Some(retryable) = err.get("retryable").and_then(Value::as_bool) {
            e.insert("retryable".to_owned(), json!(retryable));
        }
        out.insert("error".to_owned(), Value::Object(e));
    }
    Value::Object(out)
}

fn project_operation(raw: &Value) -> Value {
    let Some(obj) = raw.as_object() else {
        return Value::Null;
    };
    let mut out = Map::new();
    for (key, max_bytes) in [
        ("id", MAX_ID_BYTES),
        ("kind", MAX_STATUS_BYTES),
        ("state", MAX_STATUS_BYTES),
        ("createdAt", MAX_STATUS_BYTES),
        ("deadlineAt", MAX_STATUS_BYTES),
        ("finishedAt", MAX_STATUS_BYTES),
    ] {
        if let Some(s) = obj.get(key).and_then(Value::as_str) {
            out.insert(key.to_owned(), json!(sanitize_single_line(s, max_bytes)));
        }
    }
    if let Some(items) = obj.get("items").and_then(Value::as_array) {
        out.insert(
            "items".to_owned(),
            Value::Array(
                items
                    .iter()
                    .take(MAX_OP_ITEMS)
                    .map(project_operation_item)
                    .collect(),
            ),
        );
    }
    if let Some(items) = obj
        .get("completion")
        .and_then(|v| v.get("value"))
        .and_then(|v| v.get("items"))
        .and_then(Value::as_array)
    {
        let projected: Vec<Value> = items
            .iter()
            .take(MAX_OP_ITEMS)
            .map(project_operation_item)
            .collect();
        out.insert(
            "completion".to_owned(),
            json!({ "type": "result", "value": { "items": projected } }),
        );
    }
    Value::Object(out)
}

fn project_orchestration_response(op: &str, response: AppResponse) -> Result<Value, Error> {
    let AppResponse::McpOrchestration(outcome) = response else {
        return Err(Error::Unconfirmed);
    };
    match outcome {
        McpOrchestrationOutcome::Error { error } => Ok(json!({
            "op": op,
            "ok": false,
            "errorCode": sanitize_single_line(&error.code, MAX_STATUS_BYTES),
            "error": sanitize_single_line(&error.message, MAX_ERROR_BYTES),
            "retryable": error.retryable,
        })),
        McpOrchestrationOutcome::Json { payload } => {
            if op == "operationsList" {
                let ops = payload
                    .get("operations")
                    .and_then(Value::as_array)
                    .map(|arr| arr.iter().take(MAX_LIMIT).map(project_operation).collect())
                    .unwrap_or_else(Vec::new);
                let mut out = Map::new();
                out.insert("op".to_owned(), json!(op));
                out.insert("ok".to_owned(), json!(true));
                out.insert("operations".to_owned(), Value::Array(ops));
                if let Some(cursor) = payload
                    .get("nextCursor")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty() && s.len() <= MAX_CURSOR_BYTES)
                {
                    out.insert("nextCursor".to_owned(), json!(cursor));
                }
                Ok(Value::Object(out))
            } else {
                Ok(json!({
                    "op": op,
                    "ok": true,
                    "operation": project_operation(&payload),
                }))
            }
        }
    }
}

fn project_automation_response(
    op: &str,
    sid: Option<&SessionId>,
    response: AppResponse,
) -> Result<Value, Error> {
    let AppResponse::AutomationResult { payload } = response else {
        return Err(Error::Unconfirmed);
    };
    match op {
        "activitiesList" => {
            let items = payload
                .get("items")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .take(MAX_LIMIT)
                        .map(|v| sanitize_value(v, 0))
                        .collect()
                })
                .unwrap_or_else(Vec::new);
            let mut out = Map::new();
            out.insert("op".to_owned(), json!(op));
            out.insert("items".to_owned(), Value::Array(items));
            if let Some(cursor) = payload.get("nextCursor").and_then(Value::as_object)
                && let (Some(updated_at), Some(id)) = (
                    cursor.get("updatedAt").and_then(Value::as_i64),
                    cursor.get("id").and_then(Value::as_str),
                )
                && !id.is_empty()
                && id.len() <= MAX_ID_BYTES
            {
                out.insert(
                    "nextCursor".to_owned(),
                    json!({ "updatedAt": updated_at, "id": id }),
                );
            }
            Ok(Value::Object(out))
        }
        "automationShow" => Ok(json!({
            "op": op,
            "item": sanitize_value(&payload, 0),
        })),
        "automationCancel" => Ok(json!({
            "op": op,
            "result": sanitize_value(&payload, 0),
        })),
        "automationSettings" => Ok(json!({
            "op": op,
            "sessionId": sid.map(|s| s.0.as_str()).unwrap_or_default(),
            "settings": sanitize_value(&payload, 0),
        })),
        _ => Err(Error::Unsupported),
    }
}

fn check_session_writable(meta: &Map<String, Value>, machine_id: &str) -> Result<(), Error> {
    if meta.get("machineId").and_then(Value::as_str) != Some(machine_id) {
        return Err(Error::Unauthorized);
    }
    if local_roost::archived(meta) {
        return Err(Error::InvalidRequest);
    }
    Ok(())
}

fn build_query_or_command(ws: &WorkspaceId, op: &ValidatedOp) -> Result<Option<AppQuery>, Error> {
    match op {
        ValidatedOp::OperationsList {
            session_id,
            state,
            limit,
            cursor,
        } => Ok(Some(AppQuery::McpOperationList {
            req: McpOperationListRequest {
                workspace_id: ws.clone(),
                invoking_session_id: session_id.clone(),
                state: state.map(|s| s.as_str().to_owned()),
                limit: Some(*limit),
                cursor: cursor.clone(),
                batch_id: None,
            },
        })),
        ValidatedOp::OperationGet {
            session_id,
            operation_id,
        } => Ok(Some(AppQuery::McpOperationGet {
            req: McpOperationGetRequest {
                workspace_id: ws.clone(),
                invoking_session_id: session_id.clone(),
                operation_id: operation_id.clone(),
            },
        })),
        ValidatedOp::ActivitiesList {
            session_id,
            limit,
            before,
        } => Ok(Some(AppQuery::AutomationActivities {
            workspace_id: ws.clone(),
            invoking_session_id: None,
            target_session_id: session_id.clone(),
            limit: *limit,
            before: before.clone(),
        })),
        ValidatedOp::AutomationShow { item_id } => Ok(Some(AppQuery::AutomationShow {
            workspace_id: ws.clone(),
            invoking_session_id: None,
            item_id: item_id.clone(),
        })),
        ValidatedOp::AutomationSettings { session_id } => Ok(Some(AppQuery::AutomationSettings {
            workspace_id: ws.clone(),
            invoking_session_id: None,
            target_session_id: Some(session_id.clone()),
        })),
        ValidatedOp::OperationCancel { .. } | ValidatedOp::AutomationCancel { .. } => Ok(None),
    }
}

fn build_command(ws: &WorkspaceId, op: &ValidatedOp) -> Option<AppCommand> {
    match op {
        ValidatedOp::OperationCancel {
            session_id,
            operation_id,
        } => Some(AppCommand::McpOperationCancel {
            req: McpOperationCancelRequest {
                workspace_id: ws.clone(),
                invoking_session_id: session_id.clone(),
                operation_id: operation_id.clone(),
            },
        }),
        ValidatedOp::AutomationCancel { item_id } => Some(AppCommand::AutomationCancel {
            workspace_id: ws.clone(),
            invoking_session_id: None,
            item_id: item_id.clone(),
        }),
        _ => None,
    }
}

fn extract_returned_session_id(response: &AppResponse) -> Option<SessionId> {
    let AppResponse::AutomationResult { payload } = response else {
        return None;
    };
    payload
        .get("sessionId")
        .or_else(|| payload.get("targetSessionId"))
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .map(|s| SessionId(s.to_owned()))
}

impl Host {
    /// Handles `nextInbox` reads and cancels against the daemon's real Inbox
    /// and Automation owners on the authenticated local window.
    pub(super) async fn inbox(&self, data: Value) -> Result<Value, Error> {
        if CAPS.role != ClientRole::UiClient {
            return Err(Error::Unauthorized);
        }
        let req: InboxRequest = parse(data)?;
        let op = req.validate()?;
        self.verify().await?;
        if let Some(sid) = op.target_session() {
            let meta = self.session(sid)?;
            if op.requires_writable() {
                check_session_writable(&meta, &self.owner.machine.0)?;
            }
        }

        let runtime = self
            .server
            .agent_subsystem
            .active_runtime()
            .ok_or(Error::Busy)?;
        let caller = self.caller();
        let ws = self.owner.ws.clone();
        let response = if let Some(query) = build_query_or_command(&ws, &op)? {
            runtime.query_async(&caller, query).await.map_err(port)?
        } else if let Some(cmd) = build_command(&ws, &op) {
            if self.cancel.is_cancelled() {
                return Err(Error::Closed);
            }
            if !self
                .server
                .agent_subsystem
                .active_runtime()
                .is_some_and(|active| Arc::ptr_eq(&active, &runtime))
            {
                return Err(Error::Unauthorized);
            }
            runtime.execute(&caller, cmd).map_err(port)?
        } else {
            return Err(Error::Unsupported);
        };

        self.verify().await?;
        if let Some(sid) = op.target_session() {
            self.session(sid)?;
        } else if let Some(sid) = extract_returned_session_id(&response) {
            self.session(&sid)?;
        }

        let out = match op.name() {
            "operationsList" | "operationGet" | "operationCancel" => {
                project_orchestration_response(op.name(), response)?
            }
            name => project_automation_response(name, op.target_session(), response)?,
        };
        wire(out)
    }
}

#[cfg(test)]
#[path = "inbox_tests.rs"]
mod tests;
