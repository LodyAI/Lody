//! Local `/machine-rpc` handlers for `session/generate-title` and `session/goal`.

use crate::ipc::ServerState;
use crate::machine_rpc_ipc::{rpc_ok, rpc_port_err};
use axum::response::Response;
use lody_app::{
    PortError, PortErrorKind, PortResult, SessionGenerateTitleErrorCode,
    SessionGenerateTitleOutcome, SessionGenerateTitleRequest, SessionGoalDisposition,
    SessionGoalOutcome, SessionGoalRequest, SessionId, WorkspaceId,
};
use serde::Deserialize;
use serde_json::Value;
use std::sync::Arc;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct GenerateTitleParams {
    session_id: String,
    requested_by_user_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SessionGoalParams {
    session_id: String,
    action: String,
    #[serde(default)]
    objective: Option<String>,
    user_id: String,
}

fn require_trimmed(raw: &str, field: &str) -> PortResult<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("params.{field} must not be empty"),
        ));
    }
    Ok(trimmed.to_string())
}

pub(crate) fn parse_generate_title_request(
    workspace_id: WorkspaceId,
    params: &Value,
) -> PortResult<SessionGenerateTitleRequest> {
    let parsed: GenerateTitleParams = serde_json::from_value(params.clone()).map_err(|e| {
        PortError::new(
            PortErrorKind::InvalidInput,
            format!("invalid session/generate-title params: {e}"),
        )
    })?;
    let session_id = require_trimmed(&parsed.session_id, "sessionId")?;
    let requested_by_user_id = require_trimmed(&parsed.requested_by_user_id, "requestedByUserId")?;
    Ok(SessionGenerateTitleRequest {
        workspace_id,
        session_id: SessionId(session_id),
        requested_by_user_id,
    })
}

pub(crate) fn parse_session_goal_request(
    workspace_id: WorkspaceId,
    params: &Value,
) -> PortResult<SessionGoalRequest> {
    let parsed: SessionGoalParams = serde_json::from_value(params.clone()).map_err(|e| {
        PortError::new(
            PortErrorKind::InvalidInput,
            format!("invalid session/goal params: {e}"),
        )
    })?;
    let session_id = require_trimmed(&parsed.session_id, "sessionId")?;
    let action = require_trimmed(&parsed.action, "action")?;
    if !matches!(action.as_str(), "set" | "pause" | "resume" | "clear") {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("invalid params.action '{action}'"),
        ));
    }
    let user_id = require_trimmed(&parsed.user_id, "userId")?;
    let objective = match parsed.objective {
        Some(raw) => Some(require_trimmed(&raw, "objective")?),
        None => None,
    };
    Ok(SessionGoalRequest {
        workspace_id,
        session_id: SessionId(session_id),
        action,
        objective,
        user_id,
    })
}

pub(crate) async fn handle_session_generate_title_rpc(
    st: &Arc<ServerState>,
    workspace_id: WorkspaceId,
    params: &Value,
) -> Response {
    let request = match parse_generate_title_request(workspace_id, params) {
        Ok(req) => req,
        Err(err) => return rpc_port_err(&err),
    };
    let session_id = request.session_id.0.clone();
    let Some(port) = st.service.session_title_goal() else {
        return rpc_ok(
            SessionGenerateTitleOutcome::err(
                session_id,
                SessionGenerateTitleErrorCode::Unsupported,
                "Session title generation is unavailable.",
            )
            .to_wire_json(),
        );
    };
    let res = tokio::task::spawn_blocking(move || port.generate_session_title(request)).await;
    match res {
        Ok(Ok(outcome)) => rpc_ok(outcome.to_wire_json()),
        Ok(Err(err)) => rpc_port_err(&err),
        Err(err) => rpc_port_err(&PortError::new(PortErrorKind::Internal, err.to_string())),
    }
}

pub(crate) async fn handle_session_goal_rpc(
    st: &Arc<ServerState>,
    workspace_id: WorkspaceId,
    params: &Value,
) -> Response {
    let request = match parse_session_goal_request(workspace_id, params) {
        Ok(req) => req,
        Err(err) => return rpc_port_err(&err),
    };
    let session_id = request.session_id.0.clone();
    let action = request.action.clone();
    let Some(port) = st.service.session_title_goal() else {
        return rpc_ok(
            SessionGoalOutcome::with_disposition(
                session_id,
                action,
                SessionGoalDisposition::Unsupported,
                Some("Session goal control is unavailable.".to_string()),
            )
            .to_wire_json(),
        );
    };
    let res = tokio::task::spawn_blocking(move || port.control_session_goal(request)).await;
    match res {
        Ok(Ok(outcome)) => rpc_ok(outcome.to_wire_json()),
        Ok(Err(err)) => rpc_port_err(&err),
        Err(err) => rpc_port_err(&PortError::new(PortErrorKind::Internal, err.to_string())),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parses_valid_generate_title_and_goal_params_strictly() {
        let gen_req = parse_generate_title_request(
            WorkspaceId("ws-1".to_string()),
            &json!({
                "sessionId": "sess-1",
                "requestedByUserId": "user-1"
            }),
        )
        .expect("parse generate-title");
        assert_eq!(gen_req.session_id.0, "sess-1");
        assert_eq!(gen_req.requested_by_user_id, "user-1");

        assert!(
            parse_generate_title_request(
                WorkspaceId("ws-1".to_string()),
                &json!({
                    "sessionId": "sess-1",
                    "requestedByUserId": "user-1",
                    "unexpected": true
                }),
            )
            .is_err()
        );

        let goal_req = parse_session_goal_request(
            WorkspaceId("ws-1".to_string()),
            &json!({
                "sessionId": "sess-1",
                "action": "set",
                "objective": "Ship B3",
                "userId": "user-1"
            }),
        )
        .expect("parse session/goal");
        assert_eq!(goal_req.action, "set");
        assert_eq!(goal_req.objective.as_deref(), Some("Ship B3"));

        assert!(
            parse_session_goal_request(
                WorkspaceId("ws-1".to_string()),
                &json!({
                    "sessionId": "sess-1",
                    "action": "invalid",
                    "userId": "user-1"
                }),
            )
            .is_err()
        );

        let title_ok =
            SessionGenerateTitleOutcome::ok("sess-1", "Synthetic session title").to_wire_json();
        assert_eq!(title_ok["type"], "session/generate-title_response");
        assert_eq!(title_ok["sessionId"], "sess-1");
        assert_eq!(title_ok["success"], true);
        assert_eq!(title_ok["title"], "Synthetic session title");

        let title_err = SessionGenerateTitleOutcome::err(
            "sess-1",
            SessionGenerateTitleErrorCode::EmptyHistory,
            "No history",
        )
        .to_wire_json();
        assert_eq!(title_err["success"], false);
        assert_eq!(title_err["error"]["code"], "EMPTY_HISTORY");

        let goal_applied = SessionGoalOutcome::with_disposition(
            "sess-1",
            "pause",
            SessionGoalDisposition::Applied,
            None,
        )
        .to_wire_json();
        assert_eq!(goal_applied["type"], "session/goal_response");
        assert_eq!(goal_applied["accepted"], true);
        assert_eq!(goal_applied["disposition"], "applied");
        assert!(goal_applied.get("error").is_none());
    }
}
