use crate::invocation_context::{
    resolve_active_invocation_context, resolve_session_exists_in_workspace,
    resolve_session_workdir, revoke_preview_candidate_in_workspace,
};
use crate::{DaemonRuntime, code_collab_rpc, machine_agent_config, startup_supervisors};
use lody_app::{
    AppCommand, AppQuery, AppResponse, ApplicationService, McpHttpEndpointConfig, PortError,
    PortErrorKind, PortResult, SessionId, TerminalEventSink, UserId, VerifiedPrincipal,
    WorkspaceId,
};
use lody_ports::{
    AcpAuthenticateAction, AcpAuthenticateOutcome, AcpAuthenticateRequest,
    AcpAuthenticationProgress, AcpBinaryProgress, AcpCapabilityRefreshOutcome,
    AcpCapabilityRefreshRequest, ClockPort, IdGeneratorPort, MachineMonitorSampler,
    SessionAttachmentPort, SessionHistoryRpcPort, SessionLiveStatus, WorkspaceBundlePort,
};
use serde_json::Value;
use std::collections::BTreeMap;
use std::sync::Arc;

impl ApplicationService for DaemonRuntime {
    fn execute(&self, caller: &VerifiedPrincipal, cmd: AppCommand) -> PortResult<AppResponse> {
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            if handle.runtime_flavor() == tokio::runtime::RuntimeFlavor::MultiThread {
                tokio::task::block_in_place(|| handle.block_on(self.execute_async(caller, cmd)))
            } else if let Some(rt) = &self.owned_tokio {
                rt.block_on(self.execute_async(caller, cmd))
            } else {
                Err(PortError::new(
                    PortErrorKind::Internal,
                    "single-threaded tokio runtime cannot block_in_place",
                ))
            }
        } else if let Some(rt) = &self.owned_tokio {
            rt.block_on(self.execute_async(caller, cmd))
        } else {
            Err(PortError::new(
                PortErrorKind::Internal,
                "tokio runtime unavailable",
            ))
        }
    }

    fn query(&self, caller: &VerifiedPrincipal, query: AppQuery) -> PortResult<AppResponse> {
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            if handle.runtime_flavor() == tokio::runtime::RuntimeFlavor::MultiThread {
                tokio::task::block_in_place(|| handle.block_on(self.query_async(caller, query)))
            } else if let Some(rt) = &self.owned_tokio {
                rt.block_on(self.query_async(caller, query))
            } else {
                self.query_sync(caller, query)
            }
        } else if let Some(rt) = &self.owned_tokio {
            rt.block_on(self.query_async(caller, query))
        } else {
            self.query_sync(caller, query)
        }
    }

    fn set_mcp_http_endpoint(&self, endpoint: McpHttpEndpointConfig) {
        *self.mcp_endpoint.write() = Some(endpoint);
    }

    fn register_terminal_sink(&self, sink_id: u64, sink: Arc<dyn TerminalEventSink>) {
        self.deps.pty.register_sink(sink_id, sink);
    }

    fn unregister_terminal_sink(&self, sink_id: u64) {
        self.deps.pty.unregister_sink(sink_id);
    }

    fn drain_for_shutdown(&self) {
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            if handle.runtime_flavor() == tokio::runtime::RuntimeFlavor::MultiThread {
                tokio::task::block_in_place(|| handle.block_on(self.shutdown()));
            } else if let Some(rt) = &self.owned_tokio {
                rt.block_on(self.shutdown());
            } else {
                lody_telemetry::tracing::warn!(
                    "single-threaded tokio runtime skipped sync drain_for_shutdown"
                );
            }
        } else if let Some(rt) = &self.owned_tokio {
            rt.block_on(self.shutdown());
        }
    }

    fn acp_binary_status(
        &self,
        caller: &VerifiedPrincipal,
        agent_type: &str,
    ) -> PortResult<lody_ports::AcpBinaryStatus> {
        if matches!(caller, VerifiedPrincipal::AgentSession { .. }) {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "agent session principal cannot query host ACP binaries",
            ));
        }
        self.deps.artifacts.acp_binary_status(agent_type)
    }

    fn install_acp_binary(
        &self,
        caller: &VerifiedPrincipal,
        agent_type: &str,
        on_progress: &(dyn Fn(lody_ports::AcpBinaryProgress) + Send + Sync),
    ) -> PortResult<lody_ports::AcpBinaryInstallOutcome> {
        if matches!(caller, VerifiedPrincipal::AgentSession { .. }) {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "agent session principal cannot install host ACP binaries",
            ));
        }
        self.deps
            .artifacts
            .acp_binary_install(agent_type, on_progress)
    }

    fn cloud_provider_check(
        &self,
        ws: &WorkspaceId,
        method: &str,
        params: &Value,
        host: &BTreeMap<String, String>,
        binary: &(dyn Fn(AcpBinaryProgress) + Send + Sync),
        auth: &(dyn Fn(AcpAuthenticationProgress) + Send + Sync),
    ) -> PortResult<Value> {
        self.provider_rpc(ws, method, params, host, binary, auth)
    }

    fn refresh_acp_capabilities(
        &self,
        caller: &VerifiedPrincipal,
        request: &AcpCapabilityRefreshRequest,
        on_progress: &(dyn Fn(AcpBinaryProgress) + Send + Sync),
    ) -> PortResult<AcpCapabilityRefreshOutcome> {
        if matches!(caller, VerifiedPrincipal::AgentSession { .. }) {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "agent session principal cannot refresh host ACP capabilities",
            ));
        }
        self.run_acp_capability_refresh(request, on_progress)
    }

    fn authenticate_acp(
        &self,
        caller: &VerifiedPrincipal,
        request: &AcpAuthenticateRequest,
        on_progress: &(dyn Fn(AcpAuthenticationProgress) + Send + Sync),
    ) -> PortResult<AcpAuthenticateOutcome> {
        if matches!(caller, VerifiedPrincipal::AgentSession { .. }) {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "agent session principal cannot authenticate host ACP providers",
            ));
        }
        let cfg = match &request.action {
            AcpAuthenticateAction::Start { config_id, .. } => {
                Some(self.resolve_agent_config(&request.workspace_id, config_id)?)
            }
            AcpAuthenticateAction::Cancel { .. }
            | AcpAuthenticateAction::SubmitCode { .. }
            | AcpAuthenticateAction::SubmitInput { .. } => None,
        };
        let mut outcome =
            self.deps
                .artifacts
                .authenticate_acp(cfg.as_ref(), request, on_progress)?;
        if outcome.disposition == "authenticated"
            && let AcpAuthenticateAction::Start { config_id, .. } = &request.action
        {
            let refresh_req = AcpCapabilityRefreshRequest {
                workspace_id: request.workspace_id.clone(),
                config_id: config_id.clone(),
                force: true,
                read_model_options: false,
            };
            let noop = |_prog: AcpBinaryProgress| {};
            let refreshed = self
                .run_acp_capability_refresh(&refresh_req, &noop)
                .map(|r| r.success)
                .unwrap_or(false);
            outcome.capabilities_refreshed = Some(refreshed);
        }
        Ok(outcome)
    }

    fn set_data_plane_push_sink(&self, sink: Arc<dyn lody_ports::DataPlanePushSink>) {
        *self.push_sink_slot.write() = Some(Arc::clone(&sink));
        self.roost_history.attach_push_sink(Arc::clone(&sink));
        if let Some(runner) = &self.loro_runner {
            runner.set_push_sink(sink);
        }
    }

    fn notify_data_plane_room_changed(
        &self,
        workspace_id: &WorkspaceId,
        room: &lody_ports::DataPlaneRoom,
    ) {
        if let lody_ports::DataPlaneRoom::RoostStream { session_id } = room {
            self.roost_history
                .notify_external_change(workspace_id, &lody_ports::SessionId(session_id.clone()));
        }
        if let Some(runner) = &self.loro_runner {
            runner.notify_room_changed(workspace_id, room);
        }
    }

    fn bootstrap_trusted_local_workspace_supervisor(
        &self,
        workspace_id: &WorkspaceId,
        owner_user_id: &UserId,
    ) -> PortResult<bool> {
        startup_supervisors::bootstrap_trusted_local_workspace_supervisor(
            self,
            workspace_id,
            owner_user_id,
        )
    }

    fn machine_monitor_sampler(&self) -> Option<Arc<dyn MachineMonitorSampler>> {
        Some(Arc::clone(&self.machine_monitor))
    }

    fn machine_status(
        &self,
        caller: &VerifiedPrincipal,
        include_disk: bool,
    ) -> PortResult<lody_ports::MachineStatusSnapshot> {
        if caller.is_remote() {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "remote principals cannot query local machine status directly",
            ));
        }
        self.machine_monitor.sample_machine_status(
            self.project_catalog_data_dir.as_deref(),
            include_disk,
            &self.launch_mode,
        )
    }

    fn session_live_status(
        &self,
        _caller: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        include_activity: bool,
    ) -> PortResult<SessionLiveStatus> {
        if let Some(runner) = &self.loro_runner {
            return Ok(runner.live_status(workspace_id, &session_id.0, include_activity));
        }
        Ok(SessionLiveStatus {
            state: "unknown".to_string(),
            observed_at_ms: self.deps.clock.now_epoch_ms().as_u64(),
            reason: None,
            activity: None,
        })
    }

    fn dispatch_session_turn(
        &self,
        _caller: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        turn: lody_ports::LoroPendingUserTurn,
    ) -> PortResult<String> {
        if let Some(runner) = &self.loro_runner {
            return runner.offer_rpc_turn(workspace_id, &session_id.0, turn);
        }
        Ok("not-owned".to_string())
    }

    fn steer_session_rpc(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        expected_turn_id: Option<&str>,
        turn: lody_ports::LoroPendingUserTurn,
    ) -> PortResult<lody_app::SessionSteerRpcOutcome> {
        self.steer_session_rpc_sync(caller, workspace_id, session_id, expected_turn_id, turn)
    }

    fn session_history_rpc(&self) -> Option<Arc<dyn SessionHistoryRpcPort>> {
        if self.data_plane.is_some() {
            Some(Arc::clone(&self.roost_history) as Arc<dyn SessionHistoryRpcPort>)
        } else {
            None
        }
    }

    fn code_collab_rpc(&self) -> Option<Arc<dyn lody_app::CodeCollabRpcPort>> {
        Some(Arc::new(code_collab_rpc::RuntimeCodeCollabRpc::new(
            self.clone(),
        )))
    }

    fn session_attachments(&self) -> Option<Arc<dyn SessionAttachmentPort>> {
        Some(Arc::clone(&self.attachments) as Arc<dyn SessionAttachmentPort>)
    }

    fn workspace_bundle(&self) -> Option<Arc<dyn WorkspaceBundlePort>> {
        if self.data_plane.is_some() {
            Some(Arc::clone(&self.workspace_bundle) as Arc<dyn WorkspaceBundlePort>)
        } else {
            None
        }
    }

    fn clock(&self) -> Arc<dyn ClockPort> {
        Arc::clone(&self.deps.clock)
    }

    fn ids(&self) -> Arc<dyn IdGeneratorPort> {
        Arc::clone(&self.deps.ids)
    }

    fn execute_remote_e2ee_rpc(
        &self,
        request: lody_app::RemoteE2eeRpcEnvelope,
    ) -> PortResult<Value> {
        if let Ok(handle) = tokio::runtime::Handle::try_current()
            && handle.runtime_flavor() == tokio::runtime::RuntimeFlavor::MultiThread
        {
            return tokio::task::block_in_place(|| {
                handle.block_on(self.execute_remote_e2ee_rpc_async(request))
            });
        }
        if let Some(rt) = &self.owned_tokio {
            return rt.block_on(self.execute_remote_e2ee_rpc_async(request));
        }
        Err(PortError::new(
            PortErrorKind::Internal,
            "tokio runtime unavailable for remote E2EE RPC",
        ))
    }

    fn active_invocation_context(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
    ) -> PortResult<Option<lody_ports::ActiveInvocationContext>> {
        resolve_active_invocation_context(self, caller, workspace_id, session_id)
    }

    fn session_exists_in_workspace(
        &self,
        _caller: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
    ) -> PortResult<bool> {
        resolve_session_exists_in_workspace(self, workspace_id, session_id)
    }

    fn session_workdir(
        &self,
        _caller: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
    ) -> PortResult<Option<String>> {
        resolve_session_workdir(self, workspace_id, session_id)
    }

    fn revoke_preview_candidate(
        &self,
        _caller: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        stop_process: bool,
    ) -> PortResult<bool> {
        revoke_preview_candidate_in_workspace(self, workspace_id, session_id, stop_process)
    }

    fn resolve_session_tool_account_binding(
        &self,
    ) -> PortResult<lody_app::SessionToolAccountBinding> {
        self.resolve_session_tool_account_binding_sync()
    }

    fn resolve_session_tool_invocation_context(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
    ) -> PortResult<lody_app::SessionToolInvocationContext> {
        self.resolve_session_tool_invocation_context_sync(caller, workspace_id, session_id)
    }

    fn control_machine_agent_config(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        params: Value,
    ) -> PortResult<Value> {
        machine_agent_config::control_machine_agent_config(self, caller, workspace_id, params)
    }
}
