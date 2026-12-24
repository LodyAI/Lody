//! `/project-control` requests that list, import and refresh a project's agent conversations.

use crate::ipc::ServerState;
use lody_app::{
    ApplicationService, PortError, PortErrorKind, PortResult, ProjectHistoryRequest, UserId,
    VerifiedPrincipal, WorkspaceId,
};
use serde::Serialize;
use serde_json::Value;
use std::sync::Arc;

#[derive(Serialize)]
struct Reply {
    ok: bool,
    #[serde(rename = "type")]
    kind: Value,
    result: Value,
}

fn is_history_request(payload: &Value) -> bool {
    matches!(
        payload["type"].as_str().map(str::trim),
        Some(
            "local-project/sync-history"
                | "local-project/import-history"
                | "local-project/resolve-history-conflict"
        )
    )
}

/// The account of a request from this machine: imported sessions need an owner.
pub(crate) fn local_owner(st: &ServerState, payload: &Value) -> Option<UserId> {
    is_history_request(payload)
        .then(|| UserId(st.user_id_in(payload["workspaceId"].as_str().unwrap_or_default())))
}

/// The answer to `payload`, or why it could not be read.
pub(crate) async fn run(
    service: Arc<dyn ApplicationService>,
    caller: VerifiedPrincipal,
    payload: &Value,
) -> PortResult<PortResult<Value>> {
    let request: ProjectHistoryRequest =
        serde_json::from_value(payload.clone()).map_err(|error| {
            PortError::from_source(
                PortErrorKind::InvalidInput,
                "Invalid history request",
                error,
            )
        })?;
    let workspace = payload["workspaceId"]
        .as_str()
        .map(|id| WorkspaceId(id.to_owned()))
        .ok_or_else(|| PortError::new(PortErrorKind::InvalidInput, "workspaceId is required"))?;
    let kind = payload["type"].clone();
    let outcome = tokio::task::spawn_blocking(move || {
        let (workspace, _) =
            crate::resolve_project_workspace(service.as_ref(), &caller, Some(workspace))?;
        let user = caller.effective_user_id().cloned().ok_or_else(|| {
            PortError::new(PortErrorKind::Unauthorized, "requestedByUserId is required")
        })?;
        let history = service.project_history().ok_or_else(|| {
            PortError::new(PortErrorKind::Unavailable, "History import is unavailable.")
        })?;
        let result = history.run(&workspace, &user, &request)?;
        serde_json::to_value(Reply {
            ok: true,
            kind,
            result,
        })
        .map_err(|error| {
            PortError::from_source(PortErrorKind::Internal, "Invalid history reply", error)
        })
    })
    .await;
    Ok(outcome
        .unwrap_or_else(|error| Err(PortError::new(PortErrorKind::Internal, error.to_string()))))
}
