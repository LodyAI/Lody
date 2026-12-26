//! HTTP `/machine-rpc` entry validation and dispatch for `machine/agent-config`.

use crate::host::dispatch_machine_rpc_value;
use crate::ipc::ServerState;
use crate::machine_rpc_ipc::{rpc_err_200, rpc_ok, rpc_port_err, validate_strict_outer_envelope};
use axum::response::Response;
use lody_app::{PortError, PortErrorKind, PortResult, UserId, VerifiedPrincipal, WorkspaceId};
use serde_json::Value;
use std::sync::Arc;

fn validate_outer_envelope(
    st: &ServerState,
    payload: &Value,
    explicit_workspace_id: Option<&str>,
    owner_session_id: Option<&str>,
) -> PortResult<String> {
    validate_strict_outer_envelope(payload, &["userId"])?;
    if owner_session_id.is_some() {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "ownerSessionId cannot invoke machine/agent-config",
        ));
    }
    if let Some(user_val) = payload.get("userId")
        && !user_val.is_null()
    {
        let Some(raw) = user_val.as_str() else {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "userId must be a string",
            ));
        };
        if raw.trim() != st.user_id_in(explicit_workspace_id.unwrap_or_default()) {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "caller user does not own this machine",
            ));
        }
    }
    explicit_workspace_id
        .map(str::to_string)
        .ok_or_else(|| PortError::new(PortErrorKind::InvalidInput, "missing workspaceId"))
}

pub(crate) async fn handle_agent_config_rpc(
    st: &Arc<ServerState>,
    payload: &Value,
    explicit_workspace_id: Option<&str>,
    owner_session_id: Option<&str>,
    params: &Value,
) -> Response {
    let workspace_id =
        match validate_outer_envelope(st, payload, explicit_workspace_id, owner_session_id) {
            Ok(ws) => ws,
            Err(err) => return rpc_port_err(&err),
        };

    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: None,
        account_id: Some(UserId(st.user_id_in(&workspace_id))),
    };

    match dispatch_machine_rpc_value(
        Arc::clone(&st.service),
        &st.machine_id,
        caller,
        WorkspaceId(workspace_id),
        "machine/agent-config",
        None,
        params,
    )
    .await
    {
        Ok(val) => rpc_ok(val),
        Err(err)
            if err.kind == PortErrorKind::CapabilityUnavailable
                && err.message == "e2ee_feature_unavailable" =>
        {
            rpc_err_200("e2ee_feature_unavailable")
        }
        Err(err) => rpc_port_err(&err),
    }
}
