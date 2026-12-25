use std::sync::Arc;

use crate::mcp_envelope::{
    mcp_envelope_result, mcp_structured_error_result, port_error_to_mcp_result,
};
use lody_app::{
    AppQuery, AppResponse, ApplicationService, McpCatalogOutcome, McpCatalogScheduleAction,
    McpErrorEnvelope, ParsedMcpCatalogCall, SessionId, VerifiedPrincipal, WorkspaceId,
    parse_lody_catalog_call,
};
use serde::Serialize;
use serde_json::Value;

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
