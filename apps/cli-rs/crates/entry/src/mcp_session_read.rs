use std::sync::Arc;

use lody_app::{
    AppCommand, AppQuery, AppResponse, ApplicationService, MAX_MCP_STATUS_BATCH_SIZE,
    McpErrorEnvelope, McpSessionCancelOutcome, McpSessionHistoryQuery, McpSessionListQuery,
    McpSessionReadOutcome, McpStructuredError, PortError, PortErrorKind, SessionId,
    VerifiedPrincipal, WorkspaceId,
};
use serde::Deserialize;
use serde_json::Value;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SessionStatusManyArgs {
    session_ids: Vec<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SessionCancelArgs {
    session_id: String,
}

fn mcp_raw_text_result(text: String, is_error: bool) -> Value {
    let mut text_block = serde_json::Map::new();
    text_block.insert("type".to_string(), Value::String("text".to_string()));
    text_block.insert("text".to_string(), Value::String(text));

    let mut root = serde_json::Map::new();
    root.insert(
        "content".to_string(),
        Value::Array(vec![Value::Object(text_block)]),
    );
    root.insert("isError".to_string(), Value::Bool(is_error));
    Value::Object(root)
}

fn mcp_envelope_result<T: serde::Serialize>(payload: &T, is_error: bool) -> Value {
    let text = serde_json::to_string(payload).unwrap_or_else(|_| "{}".to_string());
    mcp_raw_text_result(text, is_error)
}

fn mcp_structured_error_result(code: &str, message: impl Into<String>, retryable: bool) -> Value {
    mcp_envelope_result(
        &McpErrorEnvelope::from_error(McpStructuredError::new(code, message, retryable)),
        true,
    )
}

fn port_error_to_mcp_result(err: &PortError) -> Value {
    let (code, retryable) = match err.kind {
        PortErrorKind::Unauthorized | PortErrorKind::Forbidden => ("FORBIDDEN", false),
        PortErrorKind::NotFound => ("NOT_FOUND", false),
        PortErrorKind::Conflict => ("CONFLICT", false),
        PortErrorKind::InvalidInput => ("INVALID_INPUT", false),
        PortErrorKind::Unavailable
        | PortErrorKind::CapabilityUnavailable
        | PortErrorKind::Timeout => ("UNAVAILABLE", true),
        PortErrorKind::EntitlementReadOnly | PortErrorKind::Internal => {
            (crate::error_map::mcp_tool_error_code(err), false)
        }
    };
    mcp_structured_error_result(code, err.message.clone(), retryable)
}

fn normalize_object_args(args: &Value) -> Result<Value, Value> {
    match args {
        Value::Null => Ok(Value::Object(serde_json::Map::new())),
        Value::Object(_) => Ok(args.clone()),
        _ => Err(mcp_structured_error_result(
            "INVALID_INPUT",
            "tool arguments must be a JSON object",
            false,
        )),
    }
}

async fn run_session_read_query(
    service: Arc<dyn ApplicationService>,
    caller: VerifiedPrincipal,
    query: AppQuery,
) -> Value {
    match tokio::task::spawn_blocking(move || service.query(&caller, query)).await {
        Ok(Ok(AppResponse::McpSessionRead(outcome))) => match outcome {
            McpSessionReadOutcome::Json { payload } => mcp_envelope_result(&payload, false),
            McpSessionReadOutcome::Text { text } => mcp_raw_text_result(text, false),
            McpSessionReadOutcome::Error { error } => {
                mcp_envelope_result(&McpErrorEnvelope::from_error(error), true)
            }
        },
        Ok(Ok(_)) => mcp_structured_error_result(
            "INTERNAL_ERROR",
            "unexpected application response for MCP session read",
            false,
        ),
        Ok(Err(err)) => port_error_to_mcp_result(&err),
        Err(err) => mcp_structured_error_result(
            "INTERNAL_ERROR",
            format!("MCP session read task failed: {err}"),
            true,
        ),
    }
}

pub(crate) async fn handle_session_list(
    service: Arc<dyn ApplicationService>,
    caller: VerifiedPrincipal,
    workspace_id: WorkspaceId,
    args: &Value,
) -> Value {
    let obj = match normalize_object_args(args) {
        Ok(obj) => obj,
        Err(err_val) => return err_val,
    };
    let query: McpSessionListQuery = match serde_json::from_value(obj) {
        Ok(parsed) => parsed,
        Err(err) => {
            return mcp_structured_error_result(
                "INVALID_INPUT",
                format!("invalid lody_session_list arguments: {err}"),
                false,
            );
        }
    };
    run_session_read_query(
        service,
        caller,
        AppQuery::McpListSessions {
            workspace_id,
            params: query,
        },
    )
    .await
}

pub(crate) async fn handle_session_status_many(
    service: Arc<dyn ApplicationService>,
    caller: VerifiedPrincipal,
    workspace_id: WorkspaceId,
    args: &Value,
) -> Value {
    let obj = match normalize_object_args(args) {
        Ok(obj) => obj,
        Err(err_val) => return err_val,
    };
    let parsed: SessionStatusManyArgs = match serde_json::from_value(obj) {
        Ok(parsed) => parsed,
        Err(err) => {
            return mcp_structured_error_result(
                "INVALID_INPUT",
                format!("invalid lody_session_status_many arguments: {err}"),
                false,
            );
        }
    };
    if parsed.session_ids.is_empty() || parsed.session_ids.len() > MAX_MCP_STATUS_BATCH_SIZE {
        return mcp_structured_error_result(
            "INVALID_INPUT",
            format!(
                "sessionIds must contain between 1 and {MAX_MCP_STATUS_BATCH_SIZE} non-empty session IDs"
            ),
            false,
        );
    }
    if parsed.session_ids.iter().any(|id| id.trim().is_empty()) {
        return mcp_structured_error_result(
            "INVALID_INPUT",
            "sessionIds entries must be non-empty strings",
            false,
        );
    }
    run_session_read_query(
        service,
        caller,
        AppQuery::McpGetSessionStatuses {
            workspace_id,
            session_ids: parsed.session_ids,
        },
    )
    .await
}

pub(crate) async fn handle_session_history(
    service: Arc<dyn ApplicationService>,
    caller: VerifiedPrincipal,
    workspace_id: WorkspaceId,
    default_session_id: &SessionId,
    args: &Value,
) -> Value {
    let obj = match normalize_object_args(args) {
        Ok(obj) => obj,
        Err(err_val) => return err_val,
    };
    let mut query: McpSessionHistoryQuery = match serde_json::from_value(obj) {
        Ok(parsed) => parsed,
        Err(err) => {
            return mcp_structured_error_result(
                "INVALID_INPUT",
                format!("invalid lody_session_history arguments: {err}"),
                false,
            );
        }
    };
    if query
        .session_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "current")
        .is_none()
        && !default_session_id.0.trim().is_empty()
    {
        query.session_id = Some(default_session_id.0.clone());
    }
    run_session_read_query(
        service,
        caller,
        AppQuery::McpGetSessionHistory {
            workspace_id,
            params: query,
        },
    )
    .await
}

pub(crate) async fn handle_session_cancel(
    service: Arc<dyn ApplicationService>,
    caller: VerifiedPrincipal,
    workspace_id: WorkspaceId,
    default_session_id: &SessionId,
    args: &Value,
) -> Value {
    let obj = match normalize_object_args(args) {
        Ok(obj) => obj,
        Err(err_val) => return err_val,
    };
    let parsed: SessionCancelArgs = match serde_json::from_value(obj) {
        Ok(parsed) => parsed,
        Err(err) => {
            return mcp_structured_error_result(
                "INVALID_INPUT",
                format!("invalid lody_session_cancel arguments: {err}"),
                false,
            );
        }
    };
    if parsed.session_id.trim().is_empty() {
        return mcp_structured_error_result(
            "INVALID_INPUT",
            "sessionId must be a non-empty string",
            false,
        );
    }
    let invoking_session_id =
        (!default_session_id.0.trim().is_empty()).then(|| default_session_id.clone());
    let cmd = AppCommand::McpCancelSession {
        workspace_id,
        invoking_session_id,
        session_id: parsed.session_id,
        turn_id: None,
        subagent_task_id: None,
    };
    match tokio::task::spawn_blocking(move || service.execute(&caller, cmd)).await {
        Ok(Ok(AppResponse::McpSessionCancel(outcome))) => match outcome {
            McpSessionCancelOutcome::Json { payload } => mcp_envelope_result(&payload, false),
            McpSessionCancelOutcome::Error { error } => {
                mcp_envelope_result(&McpErrorEnvelope::from_error(error), true)
            }
        },
        Ok(Ok(AppResponse::SessionCancelled {
            session_id,
            applied,
        })) => {
            if applied {
                mcp_envelope_result(
                    &serde_json::json!({
                        "ok": true,
                        "sessionId": session_id.0,
                        "applied": true,
                    }),
                    false,
                )
            } else {
                mcp_envelope_result(
                    &serde_json::json!({
                        "ok": true,
                        "sessionId": session_id.0,
                        "applied": false,
                        "alreadyStopped": true,
                    }),
                    false,
                )
            }
        }
        Ok(Ok(_)) => mcp_structured_error_result(
            "INTERNAL_ERROR",
            "unexpected application response for MCP session cancel",
            false,
        ),
        Ok(Err(err)) => port_error_to_mcp_result(&err),
        Err(err) => mcp_structured_error_result(
            "INTERNAL_ERROR",
            format!("MCP session cancel task failed: {err}"),
            true,
        ),
    }
}
