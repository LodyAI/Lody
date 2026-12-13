use std::sync::Arc;

use lody_app::{
    AppQuery, AppResponse, ApplicationService, McpCatalogOutcome, McpCatalogScheduleAction,
    McpErrorEnvelope, McpStructuredError, ParsedMcpCatalogCall, PortError, PortErrorKind,
    SessionId, VerifiedPrincipal, WorkspaceId, parse_lody_catalog_call,
};
use serde::Serialize;
use serde_json::{Map, Value};

#[derive(Serialize)]
struct ScheduleTruncated {
    #[serde(rename = "promptCharsOmitted")]
    prompt_chars_omitted: usize,
}

#[derive(Serialize)]
struct ScheduleShowPayload<T> {
    schedule: T,
    truncated: ScheduleTruncated,
}

fn mcp_raw_text_result(text: String, is_error: bool) -> Value {
    let mut text_block = Map::new();
    text_block.insert("type".to_string(), Value::String("text".to_string()));
    text_block.insert("text".to_string(), Value::String(text));

    let mut root = Map::new();
    root.insert(
        "content".to_string(),
        Value::Array(vec![Value::Object(text_block)]),
    );
    root.insert("isError".to_string(), Value::Bool(is_error));
    Value::Object(root)
}

fn mcp_envelope_result<T: Serialize>(payload: &T, is_error: bool) -> Value {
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
        | PortErrorKind::Timeout => (crate::error_map::mcp_tool_error_code(err), true),
        PortErrorKind::EntitlementReadOnly | PortErrorKind::Internal => {
            (crate::error_map::mcp_tool_error_code(err), false)
        }
    };
    mcp_structured_error_result(code, err.message.clone(), retryable)
}

async fn handle_schedule_action(
    service: Arc<dyn ApplicationService>,
    caller: VerifiedPrincipal,
    workspace_id: WorkspaceId,
    session_id: SessionId,
    schedule_action: McpCatalogScheduleAction,
) -> Value {
    match schedule_action {
        McpCatalogScheduleAction::Get { schedule_id } => {
            let query = AppQuery::GetSchedule {
                workspace_id,
                invoking_session_id: Some(session_id),
                schedule_id,
            };
            match tokio::task::spawn_blocking(move || service.query(&caller, query)).await {
                Ok(Ok(AppResponse::ScheduleRead {
                    schedule: Some(rec),
                })) => mcp_envelope_result(
                    &ScheduleShowPayload {
                        schedule: rec,
                        truncated: ScheduleTruncated {
                            prompt_chars_omitted: 0,
                        },
                    },
                    false,
                ),
                Ok(Ok(AppResponse::ScheduleRead { schedule: None })) => {
                    mcp_structured_error_result("NOT_FOUND", "Schedule not found", false)
                }
                Ok(Ok(_)) => {
                    mcp_structured_error_result("INTERNAL_ERROR", "unexpected response", false)
                }
                Ok(Err(err)) => port_error_to_mcp_result(&err),
                Err(err) => mcp_structured_error_result("INTERNAL_ERROR", err.to_string(), true),
            }
        }
        McpCatalogScheduleAction::List {
            query,
            limit,
            offset,
        } => {
            let app_query = AppQuery::ListSchedules {
                workspace_id,
                invoking_session_id: Some(session_id),
                filter_query: query,
                limit,
                offset,
            };
            match tokio::task::spawn_blocking(move || service.query(&caller, app_query)).await {
                Ok(Ok(AppResponse::SchedulesListed { result })) => {
                    mcp_envelope_result(&result, false)
                }
                Ok(Ok(_)) => {
                    mcp_structured_error_result("INTERNAL_ERROR", "unexpected response", false)
                }
                Ok(Err(err)) => port_error_to_mcp_result(&err),
                Err(err) => mcp_structured_error_result("INTERNAL_ERROR", err.to_string(), true),
            }
        }
    }
}

pub(crate) async fn handle_catalog(
    service: Arc<dyn ApplicationService>,
    caller: VerifiedPrincipal,
    workspace_id: WorkspaceId,
    session_id: SessionId,
    args: &Value,
) -> Value {
    let parsed = match parse_lody_catalog_call(args) {
        Ok(call) => call,
        Err(err) => return mcp_envelope_result(&McpErrorEnvelope::from_error(err), true),
    };

    match parsed {
        ParsedMcpCatalogCall::Schedule(schedule_action) => {
            handle_schedule_action(service, caller, workspace_id, session_id, schedule_action).await
        }
        ParsedMcpCatalogCall::Catalog(params) => {
            let query = AppQuery::McpCatalog {
                workspace_id,
                params,
            };
            match tokio::task::spawn_blocking(move || service.query(&caller, query)).await {
                Ok(Ok(AppResponse::McpCatalog(outcome))) => match outcome {
                    McpCatalogOutcome::Json { payload } => mcp_envelope_result(&payload, false),
                    McpCatalogOutcome::Error { error } => {
                        mcp_envelope_result(&McpErrorEnvelope::from_error(error), true)
                    }
                },
                Ok(Ok(_)) => mcp_structured_error_result(
                    "INTERNAL_ERROR",
                    "unexpected application response for lody_catalog",
                    false,
                ),
                Ok(Err(err)) => port_error_to_mcp_result(&err),
                Err(err) => mcp_structured_error_result(
                    "INTERNAL_ERROR",
                    format!("lody_catalog task failed: {err}"),
                    true,
                ),
            }
        }
    }
}
