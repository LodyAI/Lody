use crate::router_dispatch::{ReadySessionContext, RpcCall, RpcReplyPolicy};
use lody_app_protocol::{
    APP_PROTOCOL_VERSION, FileResolveLocalParams, JsonRpcResponse, METHOD_FILE_RESOLVE_LOCAL,
    METHOD_MACHINE_RPC, METHOD_MCP_CALL_TOOL, METHOD_MCP_INITIALIZE, METHOD_MCP_LIST_TOOLS,
    METHOD_PREVIEW_ENDPOINT_REPORT, METHOD_PREVIEW_ENDPOINT_REVOKE, METHOD_PREVIEW_ENDPOINT_STATUS,
    METHOD_SESSION_CALL_TOOL, MachineRpcParams, McpCallToolParams, McpListToolsParams,
    PreviewEndpointReportParams, PreviewEndpointRevokeParams, PreviewEndpointStatusParams,
    RequestId, RunnerInvocationScope, SessionCallToolParams, authorize_agent_runner_machine_rpc,
};
use lody_ports::{PortError, PortErrorKind, PortResult};
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};

impl ReadySessionContext {
    pub(crate) async fn dispatch_agent_runner(
        &self,
        id: RequestId,
        req_id_str: &str,
        method: &str,
        params: Value,
        workspace_id: Option<&str>,
        req_start_ms: i64,
    ) {
        let call = RpcCall {
            id,
            req_id_str,
            method,
            workspace_id,
            start_ms: req_start_ms,
        };
        if !self.server.agent_subsystem.is_enabled() {
            let err = PortError::new(
                PortErrorKind::Unavailable,
                "agentSubsystem is disabled; AgentRunner access unavailable",
            );
            self.finish_rpc::<Value>(call, RpcReplyPolicy::STANDARD, Err(err));
            return;
        }
        match method {
            METHOD_MACHINE_RPC => {
                let Ok(mut parsed) = self.parse_rpc_params::<MachineRpcParams>(&call, params)
                else {
                    return;
                };
                if let Err(err) =
                    authorize_agent_runner_machine_rpc(&parsed.method).and_then(|()| {
                        self.enforce_runner_scope_with_params(
                            parsed.workspace_id.as_deref(),
                            parsed.session_id.as_deref(),
                            parsed.turn_id.as_deref(),
                            Some(&parsed.params),
                        )
                    })
                {
                    self.finish_rpc::<Value>(call, RpcReplyPolicy::STANDARD, Err(err));
                    return;
                }
                if let Some(scope) = &self.runner_scope {
                    if parsed.workspace_id.is_none() {
                        parsed.workspace_id = Some(scope.workspace_id.clone());
                    }
                    if parsed.session_id.is_none() {
                        parsed.session_id = Some(scope.session_id.clone());
                    }
                    if parsed.turn_id.is_none() {
                        parsed.turn_id = scope.turn_id.clone();
                    }
                }
                let ws_eff = parsed.workspace_id.clone();
                let res = self
                    .server
                    .ports
                    .agent_port
                    .machine_rpc(parsed, self.runner_scope.as_ref())
                    .await;
                self.finish_rpc(
                    RpcCall {
                        workspace_id: ws_eff.as_deref(),
                        ..call
                    },
                    RpcReplyPolicy::STANDARD,
                    res,
                );
            }
            METHOD_MCP_INITIALIZE => {
                self.record_rpc_debug(
                    self.role,
                    call.req_id_str,
                    call.method,
                    call.workspace_id,
                    call.start_ms,
                );
                self.send_response(JsonRpcResponse::ok(
                    call.id,
                    json!({
                        "protocolVersion": APP_PROTOCOL_VERSION,
                        "serverInfo": {
                            "name": self.server.server_name,
                            "version": self.server.server_version,
                        },
                        "capabilities": { "tools": {} }
                    }),
                ));
            }
            METHOD_MCP_LIST_TOOLS => {
                let Ok(parsed) = self.parse_rpc_params::<McpListToolsParams>(&call, params) else {
                    return;
                };
                if let Err(err) = self.enforce_runner_scope(
                    parsed.workspace_id.as_deref(),
                    parsed.session_id.as_deref(),
                    None,
                ) {
                    self.finish_rpc::<Value>(call, RpcReplyPolicy::STANDARD, Err(err));
                    return;
                }
                let res = self.server.ports.agent_port.mcp_list_tools(parsed).await;
                self.finish_rpc(call, RpcReplyPolicy::STANDARD, res);
            }
            METHOD_MCP_CALL_TOOL => {
                let Ok(mut parsed) = self.parse_rpc_params::<McpCallToolParams>(&call, params)
                else {
                    return;
                };
                if let Err(err) = self.enforce_runner_scope(
                    parsed.workspace_id.as_deref(),
                    parsed.session_id.as_deref(),
                    parsed.turn_id.as_deref(),
                ) {
                    self.finish_rpc::<Value>(call, RpcReplyPolicy::STANDARD, Err(err));
                    return;
                }
                if let Some(scope) = &self.runner_scope {
                    if parsed.workspace_id.is_none() {
                        parsed.workspace_id = Some(scope.workspace_id.clone());
                    }
                    if parsed.session_id.is_none() {
                        parsed.session_id = Some(scope.session_id.clone());
                    }
                }
                let ws_eff = parsed.workspace_id.clone();
                let res = self.server.ports.agent_port.mcp_call_tool(parsed).await;
                self.finish_rpc(
                    RpcCall {
                        workspace_id: ws_eff.as_deref(),
                        ..call
                    },
                    RpcReplyPolicy::STANDARD,
                    res,
                );
            }
            METHOD_SESSION_CALL_TOOL => {
                let Ok(mut parsed) = self.parse_rpc_params::<SessionCallToolParams>(&call, params)
                else {
                    return;
                };
                let ws_eff = parsed.workspace_id.clone();
                let scoped_call = RpcCall {
                    workspace_id: Some(&ws_eff),
                    ..call
                };
                if let Err(err) = self.enforce_runner_scope(
                    Some(&parsed.workspace_id),
                    Some(&parsed.session_id),
                    parsed.turn_id.as_deref(),
                ) {
                    self.finish_rpc::<Value>(scoped_call, RpcReplyPolicy::STANDARD, Err(err));
                    return;
                }
                if parsed.turn_id.is_none()
                    && let Some(scope) = &self.runner_scope
                {
                    parsed.turn_id = scope.turn_id.clone();
                }
                let res = self
                    .server
                    .ports
                    .agent_port
                    .session_call_tool(parsed, self.runner_scope.as_ref())
                    .await;
                self.finish_rpc(scoped_call, RpcReplyPolicy::STANDARD, res);
            }
            METHOD_FILE_RESOLVE_LOCAL => {
                self.dispatch_scoped_agent_rpc(
                    call,
                    params,
                    |p: &FileResolveLocalParams| (&p.workspace_id, &p.session_id),
                    |p| self.server.ports.agent_port.file_resolve_local(p),
                )
                .await;
            }
            METHOD_PREVIEW_ENDPOINT_REPORT => {
                self.dispatch_scoped_agent_rpc(
                    call,
                    params,
                    |p: &PreviewEndpointReportParams| (&p.workspace_id, &p.session_id),
                    |p| self.server.ports.agent_port.preview_endpoint_report(p),
                )
                .await;
            }
            METHOD_PREVIEW_ENDPOINT_STATUS => {
                self.dispatch_scoped_agent_rpc(
                    call,
                    params,
                    |p: &PreviewEndpointStatusParams| (&p.workspace_id, &p.session_id),
                    |p| self.server.ports.agent_port.preview_endpoint_status(p),
                )
                .await;
            }
            METHOD_PREVIEW_ENDPOINT_REVOKE => {
                self.dispatch_scoped_agent_rpc(
                    call,
                    params,
                    |p: &PreviewEndpointRevokeParams| (&p.workspace_id, &p.session_id),
                    |p| self.server.ports.agent_port.preview_endpoint_revoke(p),
                )
                .await;
            }
            _ => {
                self.finish_unknown_method(call);
            }
        }
    }

    async fn dispatch_scoped_agent_rpc<P, R, ScopeFn, CallFn, Fut>(
        &self,
        call: RpcCall<'_>,
        params: Value,
        scope_fields: ScopeFn,
        handler: CallFn,
    ) where
        P: DeserializeOwned,
        R: Serialize,
        ScopeFn: FnOnce(&P) -> (&str, &str),
        CallFn: FnOnce(P) -> Fut,
        Fut: std::future::Future<Output = PortResult<R>>,
    {
        let Ok(parsed) = self.parse_rpc_params::<P>(&call, params) else {
            return;
        };
        let (ws_id, session_id) = scope_fields(&parsed);
        let ws_eff = ws_id.to_owned();
        let scoped_call = RpcCall {
            workspace_id: Some(&ws_eff),
            ..call
        };
        if let Err(err) = self.enforce_runner_scope(Some(ws_id), Some(session_id), None) {
            self.finish_rpc::<R>(scoped_call, RpcReplyPolicy::STANDARD, Err(err));
            return;
        }
        let res = handler(parsed).await;
        self.finish_rpc(scoped_call, RpcReplyPolicy::STANDARD, res);
    }

    fn enforce_runner_scope(
        &self,
        workspace_id: Option<&str>,
        session_id: Option<&str>,
        turn_id: Option<&str>,
    ) -> PortResult<()> {
        self.enforce_runner_scope_with_params(workspace_id, session_id, turn_id, None)
    }

    fn enforce_runner_scope_with_params(
        &self,
        workspace_id: Option<&str>,
        session_id: Option<&str>,
        turn_id: Option<&str>,
        params: Option<&Value>,
    ) -> PortResult<()> {
        let Some(scope) = &self.runner_scope else {
            return Ok(());
        };
        if let Some(ws) = workspace_id {
            if ws.trim().is_empty() {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "AgentRunner workspaceId must not be empty",
                ));
            }
            if ws != scope.workspace_id {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "AgentRunner invocation_token workspace mismatch",
                ));
            }
        }
        if let Some(sid) = session_id {
            if sid.trim().is_empty() {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "AgentRunner sessionId must not be empty",
                ));
            }
            if sid != scope.session_id {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "AgentRunner invocation_token session mismatch",
                ));
            }
        }
        if let Some(tid) = turn_id {
            if tid.trim().is_empty() {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "AgentRunner turnId must not be empty",
                ));
            }
            if let Some(bound_turn) = &scope.turn_id
                && tid != bound_turn
            {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "AgentRunner invocation_token turn mismatch",
                ));
            }
        }
        if let Some(val) = params {
            enforce_params_scope_recursive(scope, val)?;
        }
        Ok(())
    }
}

fn check_scope_field(
    field: &str,
    expected: &str,
    val: &Value,
    mismatch_msg: &'static str,
) -> PortResult<()> {
    if val.is_null() {
        return Ok(());
    }
    let Some(raw) = val.as_str() else {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("machine/rpc params.{field} must be a string"),
        ));
    };
    if raw.trim().is_empty() {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("machine/rpc params.{field} must not be empty"),
        ));
    }
    if raw != expected {
        return Err(PortError::new(PortErrorKind::Forbidden, mismatch_msg));
    }
    Ok(())
}

fn enforce_params_scope_recursive(scope: &RunnerInvocationScope, value: &Value) -> PortResult<()> {
    match value {
        Value::Object(map) => {
            for (k, v) in map {
                match k.as_str() {
                    "workspaceId" | "workspace_id" => check_scope_field(
                        k,
                        &scope.workspace_id,
                        v,
                        "AgentRunner machine/rpc params workspace mismatch",
                    )?,
                    "sessionId" | "session_id" => check_scope_field(
                        k,
                        &scope.session_id,
                        v,
                        "AgentRunner machine/rpc params session mismatch",
                    )?,
                    "turnId" | "turn_id" => {
                        if let Some(bound_turn) = &scope.turn_id {
                            check_scope_field(
                                k,
                                bound_turn,
                                v,
                                "AgentRunner machine/rpc params turn mismatch",
                            )?;
                        }
                    }
                    _ => {}
                }
                enforce_params_scope_recursive(scope, v)?;
            }
            Ok(())
        }
        Value::Array(items) => {
            for item in items {
                enforce_params_scope_recursive(scope, item)?;
            }
            Ok(())
        }
        _ => Ok(()),
    }
}
