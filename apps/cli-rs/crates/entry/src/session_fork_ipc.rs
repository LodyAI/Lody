//! Local `/machine-rpc` `session/fork` route, answering with `session/fork_response`.

use crate::error_map;
use crate::ipc::ServerState;
use crate::machine_rpc_ipc::{rpc_err_200, rpc_ok};
use lody_app::{
    PortError, PortErrorKind, SessionForkErrorCode, SessionForkResponse, SessionForkSpec,
    VerifiedPrincipal, WorkspaceId,
};
use serde_json::Value;
use std::sync::Arc;

pub(crate) async fn handle_session_fork_machine_rpc(
    st: &Arc<ServerState>,
    caller: VerifiedPrincipal,
    workspace_id: WorkspaceId,
    params: &Value,
) -> axum::response::Response {
    let spec = match SessionForkSpec::parse(params) {
        Ok(spec) => spec,
        Err(msg) => {
            return error_map::http_json_error(&PortError::new(
                PortErrorKind::InvalidInput,
                format!("invalid session/fork params: {msg}"),
            ));
        }
    };
    let Some(port) = st.service.session_fork() else {
        return rpc_ok(SessionForkResponse::failure(
            &spec.source_session_id,
            &spec.target_session_id,
            SessionForkErrorCode::ForkUnavailable,
            "Session fork is unavailable on this machine.",
        ));
    };
    let fork_spec = spec.clone();
    match tokio::task::spawn_blocking(move || port.fork_session(&caller, &workspace_id, &fork_spec))
        .await
    {
        Ok(Ok(response)) => rpc_ok(response),
        Ok(Err(err)) => rpc_ok(SessionForkResponse::failure(
            &spec.source_session_id,
            &spec.target_session_id,
            SessionForkErrorCode::InternalError,
            err.message().to_string(),
        )),
        Err(join_err) => rpc_err_200(join_err.to_string()),
    }
}
