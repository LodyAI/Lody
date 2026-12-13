//! HTTP `/machine-rpc` entry validation and dispatch for `machine/agent-config`.

use crate::host::dispatch_machine_rpc_value;
use crate::ipc::ServerState;
use crate::machine_rpc_ipc::{rpc_err_200, rpc_ok, rpc_port_err};
use axum::response::Response;
use lody_app::{
    ParsedMachineAgentConfigRpc, PortError, PortErrorKind, PortResult, UserId, VerifiedPrincipal,
    WorkspaceId, parse_machine_agent_config_rpc_params,
};
use serde_json::Value;
use std::sync::Arc;

const ALLOWED_OUTER_KEYS: &[&str] = &[
    "machineId",
    "workspaceId",
    "ownerSessionId",
    "timeoutMs",
    "method",
    "params",
    "userId",
];

fn validate_outer_envelope(
    st: &ServerState,
    payload: &Value,
    explicit_machine_id: Option<&str>,
    explicit_workspace_id: Option<&str>,
    owner_session_id: Option<&str>,
) -> PortResult<String> {
    if explicit_machine_id.is_none() {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "missing machineId",
        ));
    }
    let Some(workspace_id) = explicit_workspace_id else {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "missing workspaceId",
        ));
    };
    if owner_session_id.is_some() {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "ownerSessionId cannot invoke machine/agent-config",
        ));
    }
    let Some(obj) = payload.as_object() else {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "request body must be a JSON object",
        ));
    };
    for key in obj.keys() {
        if !ALLOWED_OUTER_KEYS.contains(&key.as_str()) {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!("unexpected request field '{key}'"),
            ));
        }
    }
    if let Some(timeout_val) = obj.get("timeoutMs")
        && !timeout_val.as_u64().is_some_and(|n| n > 0)
    {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "timeoutMs must be a positive integer",
        ));
    }
    if let Some(user_val) = obj.get("userId")
        && !user_val.is_null()
    {
        let Some(raw) = user_val.as_str() else {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "userId must be a string",
            ));
        };
        if raw.trim() != st.local_user_id {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "caller user does not own this machine",
            ));
        }
    }
    Ok(workspace_id.to_string())
}

pub(crate) async fn handle_agent_config_rpc(
    st: &Arc<ServerState>,
    payload: &Value,
    explicit_machine_id: Option<&str>,
    explicit_workspace_id: Option<&str>,
    owner_session_id: Option<&str>,
    params: &Value,
) -> Response {
    let workspace_id = match validate_outer_envelope(
        st,
        payload,
        explicit_machine_id,
        explicit_workspace_id,
        owner_session_id,
    ) {
        Ok(ws) => ws,
        Err(err) => return rpc_port_err(&err),
    };

    match parse_machine_agent_config_rpc_params(params) {
        Ok(ParsedMachineAgentConfigRpc::Exchange { .. }) => {
            return rpc_err_200("e2ee_feature_unavailable");
        }
        Ok(ParsedMachineAgentConfigRpc::Operation { .. }) => {}
        Err(err) => return rpc_port_err(&err),
    }

    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: None,
        account_id: Some(UserId(st.local_user_id.clone())),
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
