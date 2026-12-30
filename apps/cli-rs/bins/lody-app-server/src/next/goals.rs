//! S3 session goal control and on-demand title generation for Lody Next.
//!
//! Reuses `DaemonRuntime`'s `SessionTitleGoalPort` on the authenticated local
//! owner window. Rejects unknown fields, non-`UiClient` callers, cross-owner or
//! archived mutations, and oversized/control-bearing payloads and errors.

use super::{CAPS, Host, list, parse, port, wire};
use lody_app::{ApplicationService, local_roost};
use lody_app_protocol::next::{ClientRole, Error, SessionId};
use lody_ports::{
    SessionGenerateTitleErrorCode, SessionGenerateTitleOutcome, SessionGenerateTitleRequest,
    SessionGoalDisposition, SessionGoalOutcome, SessionGoalRequest, SessionTitleGoalPort,
};
use serde::Deserialize;
use serde_json::{Map, Value, json};
use std::sync::Arc;

const MAX_SESSION_ID_BYTES: usize = 128;
const MAX_OBJECTIVE_BYTES: usize = 1024;
const MAX_OBJECTIVE_CHARS: usize = 512;
const MAX_THREAD_ID_BYTES: usize = 128;
const MAX_TITLE_BYTES: usize = 256;
const MAX_ERROR_BYTES: usize = 256;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
enum GoalAction {
    Set,
    Pause,
    Resume,
    Clear,
}

impl GoalAction {
    const fn as_str(self) -> &'static str {
        match self {
            Self::Set => "set",
            Self::Pause => "pause",
            Self::Resume => "resume",
            Self::Clear => "clear",
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(
    tag = "op",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum GoalRequest {
    Get {
        session_id: SessionId,
    },
    Control {
        session_id: SessionId,
        action: GoalAction,
        #[serde(default)]
        objective: Option<String>,
    },
    GenerateTitle {
        session_id: SessionId,
    },
}

enum ValidatedGoalOp {
    Get,
    Control {
        action: GoalAction,
        objective: Option<String>,
    },
    GenerateTitle,
}

impl GoalRequest {
    fn validate(self) -> Result<(SessionId, ValidatedGoalOp), Error> {
        let (session_id, op) = match self {
            Self::Get { session_id } => (session_id, ValidatedGoalOp::Get),
            Self::Control {
                session_id,
                action,
                objective,
            } => {
                let objective = validate_objective(action, objective)?;
                (session_id, ValidatedGoalOp::Control { action, objective })
            }
            Self::GenerateTitle { session_id } => (session_id, ValidatedGoalOp::GenerateTitle),
        };
        validate_session_id(&session_id)?;
        Ok((session_id, op))
    }
}

fn validate_session_id(id: &SessionId) -> Result<(), Error> {
    if id.0.is_empty()
        || id.0.len() > MAX_SESSION_ID_BYTES
        || id.0.trim() != id.0
        || id.0.chars().any(char::is_control)
    {
        return Err(Error::InvalidRequest);
    }
    Ok(())
}

fn validate_objective(action: GoalAction, raw: Option<String>) -> Result<Option<String>, Error> {
    match action {
        GoalAction::Set => {
            let text = raw.ok_or(Error::InvalidRequest)?;
            let trimmed = text.trim();
            if trimmed.is_empty()
                || trimmed.len() > MAX_OBJECTIVE_BYTES
                || trimmed.chars().count() > MAX_OBJECTIVE_CHARS
                || trimmed.chars().any(|c| c.is_control() && c != '\n')
            {
                return Err(Error::InvalidRequest);
            }
            Ok(Some(trimmed.to_owned()))
        }
        GoalAction::Pause | GoalAction::Resume | GoalAction::Clear => {
            if raw.is_some() {
                return Err(Error::InvalidRequest);
            }
            Ok(None)
        }
    }
}

fn truncate_utf8(raw: &str, max_bytes: usize) -> String {
    if raw.len() <= max_bytes {
        return raw.to_owned();
    }
    let mut end = max_bytes;
    while end > 0 && !raw.is_char_boundary(end) {
        end -= 1;
    }
    raw[..end].to_owned()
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

fn sanitize_multiline(raw: &str, max_bytes: usize) -> String {
    let cleaned: String = raw
        .chars()
        .filter(|c| !c.is_control() || *c == '\n')
        .collect();
    truncate_utf8(cleaned.trim(), max_bytes)
}

fn normalize_goal_status(raw: &str) -> Option<&'static str> {
    match raw {
        "active" => Some("active"),
        "paused" => Some("paused"),
        "completed" => Some("completed"),
        "blocked" | "limited" => Some("blocked"),
        "cleared" => Some("cleared"),
        "failed" => Some("failed"),
        _ => None,
    }
}

fn project_goal_snapshot(meta: &Map<String, Value>) -> Option<Value> {
    let obj = meta.get("latestGoal")?.as_object()?;
    let status = normalize_goal_status(obj.get("status").and_then(Value::as_str)?)?;
    let objective = sanitize_multiline(
        obj.get("objective").and_then(Value::as_str)?,
        MAX_OBJECTIVE_BYTES,
    );
    if objective.is_empty() {
        return None;
    }
    let mut out = Map::new();
    out.insert("objective".to_owned(), json!(objective));
    out.insert("status".to_owned(), json!(status));
    if let Some(tid) = obj
        .get("threadId")
        .and_then(Value::as_str)
        .map(|s| sanitize_single_line(s, MAX_THREAD_ID_BYTES))
        .filter(|s| !s.is_empty())
    {
        out.insert("threadId".to_owned(), json!(tid));
    }
    out.insert(
        "tokenBudget".to_owned(),
        match obj.get("tokenBudget").and_then(Value::as_u64) {
            Some(budget) => json!(budget),
            None => Value::Null,
        },
    );
    for key in ["tokensUsed", "timeUsedSeconds", "createdAt", "updatedAt"] {
        if let Some(num) = obj.get(key).and_then(Value::as_u64) {
            out.insert(key.to_owned(), json!(num));
        }
    }
    Some(Value::Object(out))
}

fn project_goal_outcome(sid: &str, action: GoalAction, outcome: SessionGoalOutcome) -> Value {
    let accepted = matches!(
        outcome.disposition,
        SessionGoalDisposition::Applied
            | SessionGoalDisposition::TurnStarted
            | SessionGoalDisposition::Queued
    );
    let mut out = Map::new();
    out.insert("op".to_owned(), json!("control"));
    out.insert("sessionId".to_owned(), json!(sid));
    out.insert("action".to_owned(), json!(action.as_str()));
    out.insert("accepted".to_owned(), json!(accepted));
    out.insert(
        "disposition".to_owned(),
        json!(outcome.disposition.as_str()),
    );
    if let Some(err) = outcome
        .error
        .as_deref()
        .map(|s| sanitize_single_line(s, MAX_ERROR_BYTES))
        .filter(|s| !s.is_empty())
    {
        out.insert("error".to_owned(), json!(err));
    }
    Value::Object(out)
}

fn project_title_outcome(sid: &str, outcome: SessionGenerateTitleOutcome) -> Value {
    match outcome {
        SessionGenerateTitleOutcome::Ok { title, .. } => {
            let clean = sanitize_single_line(&title, MAX_TITLE_BYTES);
            if clean.is_empty() {
                return json!({
                    "op": "generateTitle",
                    "sessionId": sid,
                    "success": false,
                    "errorCode": SessionGenerateTitleErrorCode::GenerationFailed.as_str(),
                    "error": "Agent did not return a valid title.",
                });
            }
            json!({
                "op": "generateTitle",
                "sessionId": sid,
                "success": true,
                "title": clean,
            })
        }
        SessionGenerateTitleOutcome::Err { code, message, .. } => {
            let err = sanitize_single_line(&message, MAX_ERROR_BYTES);
            let err = if err.is_empty() {
                "Title generation failed.".to_owned()
            } else {
                err
            };
            json!({
                "op": "generateTitle",
                "sessionId": sid,
                "success": false,
                "errorCode": code.as_str(),
                "error": err,
            })
        }
    }
}

fn ensure_writable_session(meta: &Map<String, Value>, expected_machine: &str) -> Result<(), Error> {
    if meta.get("machineId").and_then(Value::as_str) != Some(expected_machine) {
        return Err(Error::Unauthorized);
    }
    if local_roost::archived(meta) {
        return Err(Error::InvalidRequest);
    }
    Ok(())
}

struct GoalCaller<'a> {
    role: ClientRole,
    ws: &'a lody_app_protocol::next::WorkspaceId,
    user_id: &'a str,
    machine_id: &'a str,
}

fn dispatch_port_blocking(
    caller: GoalCaller<'_>,
    sid: &SessionId,
    op: ValidatedGoalOp,
    port_impl: &dyn SessionTitleGoalPort,
    recheck: impl FnOnce() -> Result<Map<String, Value>, Error>,
) -> Result<Value, Error> {
    if caller.role != ClientRole::UiClient {
        return Err(Error::Unauthorized);
    }
    let meta = recheck()?;
    if !list::visible(&sid.0, &meta, caller.user_id, caller.machine_id) {
        return Err(Error::Unauthorized);
    }
    if !matches!(op, ValidatedGoalOp::Get) {
        ensure_writable_session(&meta, caller.machine_id)?;
    }
    match op {
        ValidatedGoalOp::Get => Ok(json!({
            "op": "get",
            "sessionId": sid.0,
            "goal": project_goal_snapshot(&meta),
        })),
        ValidatedGoalOp::Control { action, objective } => {
            let outcome = port_impl
                .control_session_goal(SessionGoalRequest {
                    workspace_id: caller.ws.clone(),
                    session_id: sid.clone(),
                    action: action.as_str().to_owned(),
                    objective,
                    user_id: caller.user_id.to_owned(),
                })
                .map_err(port)?;
            Ok(project_goal_outcome(&sid.0, action, outcome))
        }
        ValidatedGoalOp::GenerateTitle => {
            let outcome = port_impl
                .generate_session_title(SessionGenerateTitleRequest {
                    workspace_id: caller.ws.clone(),
                    session_id: sid.clone(),
                    requested_by_user_id: caller.user_id.to_owned(),
                })
                .map_err(port)?;
            Ok(project_title_outcome(&sid.0, outcome))
        }
    }
}

impl Host {
    /// Handles `nextGoals` (`get` | `control` | `generateTitle`) over the
    /// daemon's `SessionTitleGoalPort` on the authenticated local window.
    pub(super) async fn goals(&self, request: Value) -> Result<Value, Error> {
        if CAPS.role != ClientRole::UiClient {
            return Err(Error::Unauthorized);
        }
        let req: GoalRequest = parse(request)?;
        let (sid, op) = req.validate()?;
        self.verify().await?;
        let meta = self.session(&sid)?;

        if matches!(op, ValidatedGoalOp::Get) {
            return wire(json!({
                "op": "get",
                "sessionId": sid.0,
                "goal": project_goal_snapshot(&meta),
            }));
        }

        ensure_writable_session(&meta, &self.owner.machine.0)?;
        let runtime = self
            .server
            .agent_subsystem
            .active_runtime()
            .ok_or(Error::Busy)?;
        let goal_port = runtime.session_title_goal().ok_or(Error::Unsupported)?;

        let server = Arc::clone(&self.server);
        let cancel = self.cancel.clone();
        let next_meta = self.meta.clone();
        let ws = self.owner.ws.clone();
        let user_id = self.owner.user.0.clone();
        let machine_id = self.owner.machine.0.clone();
        let sid_task = sid.clone();
        let runtime_check = Arc::clone(&runtime);

        let result = tokio::task::spawn_blocking(move || {
            dispatch_port_blocking(
                GoalCaller {
                    role: CAPS.role,
                    ws: &ws,
                    user_id: &user_id,
                    machine_id: &machine_id,
                },
                &sid_task,
                op,
                goal_port.as_ref(),
                || {
                    if cancel.is_cancelled() {
                        return Err(Error::Closed);
                    }
                    if !server
                        .agent_subsystem
                        .active_runtime()
                        .is_some_and(|active| Arc::ptr_eq(&active, &runtime_check))
                    {
                        return Err(Error::Unauthorized);
                    }
                    let (_, fresh) = next_meta.session(&sid_task.0).map_err(port)?;
                    fresh.ok_or(Error::Unauthorized)
                },
            )
        })
        .await
        .map_err(|_| Error::Unconfirmed)??;

        self.verify().await?;
        if self.cancel.is_cancelled() {
            return Err(Error::Closed);
        }
        wire(result)
    }
}

#[cfg(test)]
#[path = "goals_tests.rs"]
mod tests;
