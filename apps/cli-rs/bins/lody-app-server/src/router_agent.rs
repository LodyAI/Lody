use crate::router::ConnectionSession;
use lody_app_protocol::{
    APP_PROTOCOL_VERSION, ClientRole, FileResolveLocalParams, JsonRpcResponse,
    METHOD_FILE_RESOLVE_LOCAL, METHOD_MACHINE_RPC, METHOD_MCP_CALL_TOOL, METHOD_MCP_INITIALIZE,
    METHOD_MCP_LIST_TOOLS, METHOD_PREVIEW_ENDPOINT_REPORT, METHOD_PREVIEW_ENDPOINT_REVOKE,
    METHOD_PREVIEW_ENDPOINT_STATUS, METHOD_SESSION_CALL_TOOL, MachineRpcParams, McpCallToolParams,
    McpListToolsParams, PreviewEndpointReportParams, PreviewEndpointRevokeParams,
    PreviewEndpointStatusParams, RequestId, SessionCallToolParams,
    authorize_agent_runner_machine_rpc, error_codes,
};
use lody_ports::{PortError, PortErrorKind, PortResult};
use serde_json::{Value, json};

impl ConnectionSession {
    pub(crate) async fn dispatch_agent_runner(
        &mut self,
        id: RequestId,
        req_id_str: &str,
        method: &str,
        params: Value,
        workspace_id: Option<&str>,
        req_start_ms: i64,
    ) {
        if !self.server.agent_subsystem.is_enabled() {
            let err = PortError::new(
                PortErrorKind::Unavailable,
                "agentSubsystem is disabled; AgentRunner access unavailable",
            );
            self.record_and_send_port_err(
                Some(ClientRole::AgentRunner),
                req_id_str,
                method,
                workspace_id,
                req_start_ms,
                id,
                &err,
            );
            return;
        }
        match method {
            METHOD_MACHINE_RPC => {
                let Ok(mut parsed) = self.parse_rpc_params::<MachineRpcParams>(
                    ClientRole::AgentRunner,
                    req_id_str,
                    method,
                    workspace_id,
                    req_start_ms,
                    &id,
                    params,
                ) else {
                    return;
                };
                if let Err(err) = authorize_agent_runner_machine_rpc(&parsed.method) {
                    self.record_and_send_port_err(
                        Some(ClientRole::AgentRunner),
                        req_id_str,
                        method,
                        workspace_id,
                        req_start_ms,
                        id,
                        &err,
                    );
                    return;
                }
                if let Err(err) = self.enforce_runner_scope(
                    parsed.workspace_id.as_deref(),
                    parsed.session_id.as_deref(),
                    parsed.turn_id.as_deref(),
                ) {
                    self.record_and_send_port_err(
                        Some(ClientRole::AgentRunner),
                        req_id_str,
                        method,
                        workspace_id,
                        req_start_ms,
                        id,
                        &err,
                    );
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
                let res = self.server.ports.agent_port.machine_rpc(parsed).await;
                self.finish_rpc_result(
                    ClientRole::AgentRunner,
                    req_id_str,
                    method,
                    ws_eff.as_deref(),
                    req_start_ms,
                    id,
                    res,
                );
            }
            METHOD_MCP_INITIALIZE => {
                self.record_rpc_debug(
                    ClientRole::AgentRunner,
                    req_id_str,
                    method,
                    workspace_id,
                    req_start_ms,
                );
                self.send_response(JsonRpcResponse::ok(
                    id,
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
                let Ok(parsed) = self.parse_rpc_params::<McpListToolsParams>(
                    ClientRole::AgentRunner,
                    req_id_str,
                    method,
                    workspace_id,
                    req_start_ms,
                    &id,
                    params,
                ) else {
                    return;
                };
                if let Err(err) = self.enforce_runner_scope(
                    parsed.workspace_id.as_deref(),
                    parsed.session_id.as_deref(),
                    None,
                ) {
                    self.record_and_send_port_err(
                        Some(ClientRole::AgentRunner),
                        req_id_str,
                        method,
                        workspace_id,
                        req_start_ms,
                        id,
                        &err,
                    );
                    return;
                }
                let res = self.server.ports.agent_port.mcp_list_tools(parsed).await;
                self.finish_rpc_result(
                    ClientRole::AgentRunner,
                    req_id_str,
                    method,
                    workspace_id,
                    req_start_ms,
                    id,
                    res,
                );
            }
            METHOD_MCP_CALL_TOOL => {
                let Ok(mut parsed) = self.parse_rpc_params::<McpCallToolParams>(
                    ClientRole::AgentRunner,
                    req_id_str,
                    method,
                    workspace_id,
                    req_start_ms,
                    &id,
                    params,
                ) else {
                    return;
                };
                if let Err(err) = self.enforce_runner_scope(
                    parsed.workspace_id.as_deref(),
                    parsed.session_id.as_deref(),
                    parsed.turn_id.as_deref(),
                ) {
                    self.record_and_send_port_err(
                        Some(ClientRole::AgentRunner),
                        req_id_str,
                        method,
                        workspace_id,
                        req_start_ms,
                        id,
                        &err,
                    );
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
                self.finish_rpc_result(
                    ClientRole::AgentRunner,
                    req_id_str,
                    method,
                    ws_eff.as_deref(),
                    req_start_ms,
                    id,
                    res,
                );
            }
            METHOD_SESSION_CALL_TOOL => {
                let Ok(parsed) = self.parse_rpc_params::<SessionCallToolParams>(
                    ClientRole::AgentRunner,
                    req_id_str,
                    method,
                    workspace_id,
                    req_start_ms,
                    &id,
                    params,
                ) else {
                    return;
                };
                if let Err(err) = self.enforce_runner_scope(
                    Some(&parsed.workspace_id),
                    Some(&parsed.session_id),
                    parsed.turn_id.as_deref(),
                ) {
                    self.record_and_send_port_err(
                        Some(ClientRole::AgentRunner),
                        req_id_str,
                        method,
                        Some(&parsed.workspace_id),
                        req_start_ms,
                        id,
                        &err,
                    );
                    return;
                }
                let ws_eff = parsed.workspace_id.clone();
                let res = self.server.ports.agent_port.session_call_tool(parsed).await;
                self.finish_rpc_result(
                    ClientRole::AgentRunner,
                    req_id_str,
                    method,
                    Some(&ws_eff),
                    req_start_ms,
                    id,
                    res,
                );
            }
            METHOD_FILE_RESOLVE_LOCAL => {
                let Ok(parsed) = self.parse_rpc_params::<FileResolveLocalParams>(
                    ClientRole::AgentRunner,
                    req_id_str,
                    method,
                    workspace_id,
                    req_start_ms,
                    &id,
                    params,
                ) else {
                    return;
                };
                if let Err(err) = self.enforce_runner_scope(
                    Some(&parsed.workspace_id),
                    Some(&parsed.session_id),
                    None,
                ) {
                    self.record_and_send_port_err(
                        Some(ClientRole::AgentRunner),
                        req_id_str,
                        method,
                        Some(&parsed.workspace_id),
                        req_start_ms,
                        id,
                        &err,
                    );
                    return;
                }
                let ws_eff = parsed.workspace_id.clone();
                let res = self
                    .server
                    .ports
                    .agent_port
                    .file_resolve_local(parsed)
                    .await;
                self.finish_rpc_result(
                    ClientRole::AgentRunner,
                    req_id_str,
                    method,
                    Some(&ws_eff),
                    req_start_ms,
                    id,
                    res,
                );
            }
            METHOD_PREVIEW_ENDPOINT_REPORT => {
                let Ok(parsed) = self.parse_rpc_params::<PreviewEndpointReportParams>(
                    ClientRole::AgentRunner,
                    req_id_str,
                    method,
                    workspace_id,
                    req_start_ms,
                    &id,
                    params,
                ) else {
                    return;
                };
                if let Err(err) = self.enforce_runner_scope(
                    Some(&parsed.workspace_id),
                    Some(&parsed.session_id),
                    None,
                ) {
                    self.record_and_send_port_err(
                        Some(ClientRole::AgentRunner),
                        req_id_str,
                        method,
                        Some(&parsed.workspace_id),
                        req_start_ms,
                        id,
                        &err,
                    );
                    return;
                }
                let ws_eff = parsed.workspace_id.clone();
                let res = self
                    .server
                    .ports
                    .agent_port
                    .preview_endpoint_report(parsed)
                    .await;
                self.finish_rpc_result(
                    ClientRole::AgentRunner,
                    req_id_str,
                    method,
                    Some(&ws_eff),
                    req_start_ms,
                    id,
                    res,
                );
            }
            METHOD_PREVIEW_ENDPOINT_STATUS => {
                let Ok(parsed) = self.parse_rpc_params::<PreviewEndpointStatusParams>(
                    ClientRole::AgentRunner,
                    req_id_str,
                    method,
                    workspace_id,
                    req_start_ms,
                    &id,
                    params,
                ) else {
                    return;
                };
                if let Err(err) = self.enforce_runner_scope(
                    Some(&parsed.workspace_id),
                    Some(&parsed.session_id),
                    None,
                ) {
                    self.record_and_send_port_err(
                        Some(ClientRole::AgentRunner),
                        req_id_str,
                        method,
                        Some(&parsed.workspace_id),
                        req_start_ms,
                        id,
                        &err,
                    );
                    return;
                }
                let ws_eff = parsed.workspace_id.clone();
                let res = self
                    .server
                    .ports
                    .agent_port
                    .preview_endpoint_status(parsed)
                    .await;
                self.finish_rpc_result(
                    ClientRole::AgentRunner,
                    req_id_str,
                    method,
                    Some(&ws_eff),
                    req_start_ms,
                    id,
                    res,
                );
            }
            METHOD_PREVIEW_ENDPOINT_REVOKE => {
                let Ok(parsed) = self.parse_rpc_params::<PreviewEndpointRevokeParams>(
                    ClientRole::AgentRunner,
                    req_id_str,
                    method,
                    workspace_id,
                    req_start_ms,
                    &id,
                    params,
                ) else {
                    return;
                };
                if let Err(err) = self.enforce_runner_scope(
                    Some(&parsed.workspace_id),
                    Some(&parsed.session_id),
                    None,
                ) {
                    self.record_and_send_port_err(
                        Some(ClientRole::AgentRunner),
                        req_id_str,
                        method,
                        Some(&parsed.workspace_id),
                        req_start_ms,
                        id,
                        &err,
                    );
                    return;
                }
                let ws_eff = parsed.workspace_id.clone();
                let res = self
                    .server
                    .ports
                    .agent_port
                    .preview_endpoint_revoke(parsed)
                    .await;
                self.finish_rpc_result(
                    ClientRole::AgentRunner,
                    req_id_str,
                    method,
                    Some(&ws_eff),
                    req_start_ms,
                    id,
                    res,
                );
            }
            _ => {
                self.record_rpc_error(
                    Some(ClientRole::AgentRunner),
                    req_id_str,
                    method,
                    workspace_id,
                    req_start_ms,
                    error_codes::METHOD_NOT_FOUND,
                    "unknown AgentRunner method",
                );
                self.send_response(JsonRpcResponse::err(
                    id,
                    error_codes::METHOD_NOT_FOUND,
                    format!("unknown AgentRunner method '{method}'"),
                    None,
                ));
            }
        }
    }

    fn enforce_runner_scope(
        &self,
        workspace_id: Option<&str>,
        session_id: Option<&str>,
        turn_id: Option<&str>,
    ) -> PortResult<()> {
        let Some(scope) = &self.runner_scope else {
            return Ok(());
        };
        if let Some(ws) = workspace_id
            && ws != scope.workspace_id
        {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "AgentRunner invocation_token workspace mismatch",
            ));
        }
        if let Some(sid) = session_id
            && sid != scope.session_id
        {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "AgentRunner invocation_token session mismatch",
            ));
        }
        if let Some(bound_turn) = &scope.turn_id
            && let Some(tid) = turn_id
            && tid != bound_turn
        {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "AgentRunner invocation_token turn mismatch",
            ));
        }
        Ok(())
    }
}
