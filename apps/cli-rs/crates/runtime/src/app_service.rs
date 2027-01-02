#[path = "git_hosts/mod.rs"]
pub mod git_hosts;
#[path = "mcp_feedback_runtime.rs"]
mod mcp_feedback_runtime;
#[path = "mcp_simulator_runtime.rs"]
pub(crate) mod mcp_simulator_runtime;
#[path = "mcp_today_runtime.rs"]
mod mcp_today_runtime;
#[path = "session_edit.rs"]
pub(crate) mod session_edit;

use crate::invocation_context::{
    resolve_active_invocation_context, resolve_session_exists_in_workspace,
    revoke_preview_candidate_in_workspace,
};
use crate::loro_session_runner::OfferAuthority;
use crate::{
    DaemonRuntime, acp_helpers, code_collab_rpc, machine_agent_config, startup_supervisors,
    ts_schedule_sync_gate,
};
use lody_app::{
    AppCommand, AppQuery, AppResponse, ApplicationService, ErrorCode, LocalProjectId,
    McpHttpEndpointConfig, PortError, PortErrorKind, PortResult, SessionId, TerminalEventSink,
    UserId, VerifiedPrincipal, WorkspaceId, WorkspaceSecurityMode, enforce_command_policy,
};
use lody_ports::{
    AcpAuthenticateOutcome, AcpAuthenticateRequest, AcpAuthenticationProgress, AcpBinaryProgress,
    AcpCapabilityRefreshOutcome, AcpCapabilityRefreshRequest, ClockPort, IdGeneratorPort,
    MachineMonitorSampler, SessionAttachmentPort, SessionHistoryRpcPort, SessionLiveStatus,
    WorkspaceBundlePort,
};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Arc;

fn e2ee_pairing_unavailable() -> PortError {
    PortError::with_code(ErrorCode::CapabilityUnavailable, "e2ee_pairing_unavailable")
}

impl ApplicationService for DaemonRuntime {
    fn verify_session_machine_access(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        requester_user_id: &str,
    ) -> PortResult<bool> {
        let requester = requester_user_id.trim();
        if requester.is_empty() {
            return Ok(false);
        }
        let local_project_id = self
            .data_plane
            .as_ref()
            .and_then(|dp| {
                dp.read_session_meta_entry(workspace_id, &session_id.0)
                    .ok()
                    .flatten()
            })
            .and_then(|meta| meta.local_project_id)
            .map(|pid| pid.trim().to_string())
            .filter(|pid| !pid.is_empty())
            .map(LocalProjectId);
        let backend = self.deps.backend.as_ref().ok_or_else(|| {
            PortError::new(
                PortErrorKind::Unavailable,
                "Machine access verification is unavailable.",
            )
        })?;
        match backend
            .control_plane()
            .verify_machine_access(&lody_ports::MachineAccessCheck {
                workspace_id: workspace_id.clone(),
                requester_user_id: UserId(requester.to_string()),
                machine_id: Some(self.deps.machine_id.clone()),
                local_project_id,
            }) {
            Ok(lody_ports::MachineAccessDecision::Allowed) => Ok(true),
            Ok(lody_ports::MachineAccessDecision::Denied { .. }) => Ok(false),
            Err(err) => Err(err),
        }
    }

    fn verified_session_control(
        &self,
        caller: &VerifiedPrincipal,
        ws: &WorkspaceId,
        method: &str,
        params: Value,
    ) -> PortResult<Value> {
        self.ensure_connected_member_plaintext_workspace(caller, ws)?;
        use crate::e2ee_gateway::e2ee_gateway_dispatch as rpc;
        match method {
            "session/queue-operation" => self.session_queue_operation(caller, ws, params),
            "session/dispatch-turn" => rpc::session_dispatch_turn(self, caller, ws, &params),
            "session/cancel" => rpc::session_cancel(self, caller, ws, &params),
            "session/steer" => rpc::session_steer(self, caller, ws, &params),
            "session/withdraw-input" if params.get("queueItemId").is_some() => {
                let runner = self
                    .loro_runner
                    .as_ref()
                    .ok_or_else(|| PortError::capability_unavailable("sessionInputWithdraw"))?;
                session_edit::withdraw_user_draft(runner, caller, ws, params)
            }
            "session/withdraw-input" => rpc::session_withdraw_input(self, caller, ws, &params),
            "session/terminate" => session_edit::session_terminate(self, caller, ws, params),
            "session/edit-and-resend" => {
                session_edit::session_edit_and_resend(self, caller, ws, params)
            }
            _ => Err(PortError::new(
                PortErrorKind::Forbidden,
                "unsupported session control",
            )),
        }
    }

    fn cancel_active_turns_for_workspace(&self, workspace_id: &WorkspaceId) {
        let ws = workspace_id.clone();
        let loro_runner = self.loro_runner.clone();
        let handles: Vec<crate::actor::SessionHandle> = self
            .workspaces
            .read()
            .get(workspace_id)
            .map(|mount| mount.session_handles())
            .unwrap_or_default();
        let fut = async move {
            if let Some(runner) = loro_runner {
                runner.cancel_active_turns_in_workspace(&ws).await;
            }
            for handle in handles {
                lody_telemetry::ResultObserveExt::log_debug_if_err(
                    handle.cancel(false).await,
                    "runtime.cancel_active_turns_for_workspace",
                );
            }
        };
        if let Ok(rt) = tokio::runtime::Handle::try_current() {
            drop(rt.spawn(fut));
        } else if let Some(rt) = &self.owned_tokio {
            drop(rt.spawn(fut));
        }
    }

    fn execute(&self, caller: &VerifiedPrincipal, cmd: AppCommand) -> PortResult<AppResponse> {
        if matches!(cmd, AppCommand::DeliverSessionInbox { .. }) {
            enforce_command_policy(caller, &cmd)?;
            let AppCommand::DeliverSessionInbox { req } = cmd else {
                unreachable!();
            };
            let owner_user_id = caller
                .effective_user_id()
                .map(|u| u.0.clone())
                .unwrap_or_default();
            return Ok(AppResponse::SessionInboxDelivered(
                self.deliver_session_inbox_blocking(&owner_user_id, req)?,
            ));
        }
        self.block_on_sync("tokio runtime unavailable", self.execute_async(caller, cmd))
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

    fn clear_mcp_http_endpoint(&self, expected_url: &str) {
        let mut guard = self.mcp_endpoint.write();
        if guard.as_ref().is_some_and(|ep| ep.url == expected_url) {
            *guard = None;
        }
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

    fn memory_provider_rpc(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        relayed: bool,
        params: &Value,
    ) -> PortResult<Value> {
        let registry = self.memory_providers_registry();
        let host: Option<Arc<dyn crate::memory_providers::MemoryProviderHost>> =
            self.data_plane.as_ref().map(|dp| {
                let runtime = self.clone();
                let caller_owned = caller.clone();
                let ws_owned = workspace_id.clone();
                let mid = self.deps.machine_id.0.clone();
                let dp_for_unselect = Arc::clone(dp);
                let unselect_fn: crate::memory_providers::UnselectPiExtensionsFn =
                    Arc::new(move |paths: &[String]| {
                        let dropped: std::collections::HashSet<&str> =
                            paths.iter().map(String::as_str).collect();
                        let configs =
                            dp_for_unselect.list_machine_agent_configs(&ws_owned, &mid)?;
                        for mut cfg in configs {
                            if cfg.get("agentType").and_then(Value::as_str) != Some("pi") {
                                continue;
                            }
                            let Some(selected) = cfg
                                .get("runtimeOverrides")
                                .and_then(|o| o.get("piExtensions"))
                                .and_then(Value::as_array)
                            else {
                                continue;
                            };
                            let kept: Vec<Value> = selected
                                .iter()
                                .filter(|v| v.as_str().is_none_or(|path| !dropped.contains(path)))
                                .cloned()
                                .collect();
                            if kept.len() == selected.len() {
                                continue;
                            }
                            if let Some(overrides) = cfg
                                .get_mut("runtimeOverrides")
                                .and_then(Value::as_object_mut)
                            {
                                if kept.is_empty() {
                                    overrides.remove("piExtensions");
                                } else {
                                    overrides
                                        .insert("piExtensions".to_string(), Value::Array(kept));
                                }
                                if overrides.is_empty()
                                    && let Some(obj) = cfg.as_object_mut()
                                {
                                    obj.remove("runtimeOverrides");
                                }
                            }
                            machine_agent_config::control_machine_agent_config(
                                &runtime,
                                &caller_owned,
                                &ws_owned,
                                serde_json::json!({
                                    "action": "upsert",
                                    "config": cfg,
                                }),
                            )?;
                        }
                        Ok(())
                    });
                Arc::new(crate::memory_providers::WorkspaceMemoryProviderHost::new(
                    Arc::clone(dp),
                    workspace_id.clone(),
                    self.deps.machine_id.0.clone(),
                    unselect_fn,
                )) as Arc<dyn crate::memory_providers::MemoryProviderHost>
            });
        let params_owned = params.clone();
        self.block_on_sync("tokio runtime unavailable for machine/memory", async move {
            Ok(registry.handle_request(&params_owned, relayed, host).await)
        })
    }

    fn list_machine_pi_extensions(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        config_id: Option<&str>,
    ) -> PortResult<Value> {
        if matches!(caller, VerifiedPrincipal::AgentSession { .. }) {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "agent session principal cannot scan Pi extensions",
            ));
        }
        let provider_env = if let Some(cid) = config_id {
            let dp = self
                .data_plane
                .clone()
                .or_else(|| self.data_plane_slot.read().clone())
                .ok_or_else(|| {
                    PortError::new(
                        PortErrorKind::Unavailable,
                        "Provider config is not a builtin Pi provider on this machine.",
                    )
                })?;
            let Some(cfg) = dp.read_agent_config(workspace_id, &self.deps.machine_id.0, cid)?
            else {
                return Ok(serde_json::json!({
                    "success": false,
                    "error": "Provider config is not a builtin Pi provider on this machine.",
                }));
            };
            if cfg["cliType"].as_str() != Some("builtin") || cfg["agentType"].as_str() != Some("pi")
            {
                return Ok(serde_json::json!({
                    "success": false,
                    "error": "Provider config is not a builtin Pi provider on this machine.",
                }));
            }
            let env_map: std::collections::BTreeMap<String, String> = cfg
                .get("env")
                .and_then(|v| v.as_object())
                .map(|obj| {
                    obj.iter()
                        .filter_map(|(k, v)| v.as_str().map(|s| (k.clone(), s.to_string())))
                        .collect()
                })
                .unwrap_or_default();
            Some(env_map)
        } else {
            None
        };
        match self
            .deps
            .artifacts
            .discover_pi_extensions(provider_env.as_ref())
        {
            Ok(discovery) => Ok(serde_json::json!({
                "success": true,
                "discovery": discovery,
            })),
            Err(err) => Ok(serde_json::json!({
                "success": false,
                "error": err.message,
            })),
        }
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
        acp_helpers::run_authenticate_acp(self, caller, request, on_progress)
    }

    fn refresh_provider_rate_limits(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        config_id: &str,
    ) -> PortResult<bool> {
        self.refresh_provider_rate_limits_impl(caller, workspace_id, config_id)
    }

    fn set_data_plane_push_sink(&self, sink: Arc<dyn lody_ports::DataPlanePushSink>) {
        self.attach_data_plane_push_sink(sink);
    }

    fn set_remote_sync_handle(&self, handle: Arc<dyn lody_ports::RemoteSyncHandle>) {
        self.attach_remote_sync_handle(handle);
    }

    fn mcp_list_tools(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        requester_user_id: Option<&UserId>,
        params: &serde_json::Value,
    ) -> PortResult<serde_json::Value> {
        if !matches!(caller, VerifiedPrincipal::LocalHost { .. }) {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "mcp/list-tools is local-only",
            ));
        }
        if let Some(data_plane) = self.data_plane.as_deref()
            && !matches!(
                data_plane.workspace_bundle_security_mode(workspace_id),
                Ok(WorkspaceSecurityMode::Plaintext)
            )
            && let Some(item) = crate::mcp_auth::stdio_server_approval_item(params)?
        {
            crate::mcp_mounts::require_owner_approval(data_plane, workspace_id, &item)
                .map_err(|reason| PortError::new(PortErrorKind::Forbidden, reason))?;
        }
        let svc = Arc::clone(&self.mcp_auth);
        let ws = workspace_id.clone();
        let req = requester_user_id.cloned();
        let params = params.clone();
        self.block_on_sync("tokio runtime unavailable for mcp/list-tools", async move {
            svc.list_tools(&ws, req.as_ref(), &params).await
        })
    }

    fn mcp_authentication(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        requester_user_id: &UserId,
        params: &serde_json::Value,
    ) -> PortResult<serde_json::Value> {
        if !matches!(caller, VerifiedPrincipal::LocalHost { .. }) {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "mcp/authentication is local-only",
            ));
        }
        let svc = Arc::clone(&self.mcp_auth);
        let ws = workspace_id.clone();
        let req = requester_user_id.clone();
        let params = params.clone();
        self.block_on_sync(
            "tokio runtime unavailable for mcp/authentication",
            async move { svc.handle_authentication(&ws, &req, &params).await },
        )
    }

    fn cloud_diagnostics(&self) -> Option<lody_ports::RemoteCloudDiagnostics> {
        self.remote_sync_handle_cloned()
            .and_then(|rh| rh.cloud_diagnostics())
    }

    fn trigger_cloud_recheck(&self) -> bool {
        self.remote_sync_handle_cloned()
            .is_some_and(|rh| rh.trigger_cloud_recheck())
    }

    fn proxy_remote_machine_rpc(
        &self,
        input: lody_ports::RemoteMachineRpcProxyInput,
    ) -> PortResult<Value> {
        let Some(rh) = self.remote_sync_handle_cloned() else {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "remote_rpc_unavailable",
            ));
        };
        rh.proxy_remote_machine_rpc(input)
    }

    fn notify_data_plane_room_changed(
        &self,
        workspace_id: &WorkspaceId,
        room: &lody_ports::DataPlaneRoom,
    ) {
        self.handle_data_plane_room_changed(workspace_id, room);
        ts_schedule_sync_gate::handle_schedule_room_changed(self, workspace_id, room);
        if matches!(room, lody_ports::DataPlaneRoom::Meta) {
            self.maybe_publish_machine_device_note(workspace_id);
        }
    }

    fn refresh_local_project_git_metadata(&self) {
        Self::refresh_local_project_git_metadata(self);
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
        Some(self.machine_monitor.clone())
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

    fn session_interactions(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        command: &lody_app::SessionInteractionCommand,
    ) -> PortResult<Value> {
        self.ensure_connected_member_plaintext_workspace(caller, workspace_id)?;
        let runner = self.loro_runner.as_ref().ok_or_else(|| {
            PortError::new(PortErrorKind::Unavailable, "Session runner unavailable")
        })?;
        self.block_on_sync(
            "Session runner unavailable",
            runner.session_interactions(workspace_id, &session_id.0, command),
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
        caller: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        turn: lody_ports::LoroPendingUserTurn,
    ) -> PortResult<String> {
        self.dispatch_session_turn_with_origin(caller, workspace_id, session_id, turn, None)
    }

    fn dispatch_session_turn_with_origin(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        turn: lody_ports::LoroPendingUserTurn,
        input_origin: Option<&str>,
    ) -> PortResult<String> {
        self.tonbo_hold.mark_activity("rpc:session/dispatch-turn");
        self.ensure_connected_member_plaintext_workspace(caller, workspace_id)?;
        let authority = match caller {
            VerifiedPrincipal::EncryptedMember {
                device_pubkey_hex, ..
            } => OfferAuthority::Device(device_pubkey_hex.clone()),
            _ => OfferAuthority::Unverified,
        };
        if let Some(runner) = &self.loro_runner {
            return runner.offer_rpc_turn_with_verification(
                workspace_id,
                &session_id.0,
                turn,
                input_origin,
                authority,
            );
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

    fn project_history(&self) -> Option<Arc<dyn lody_app::ProjectHistoryPort>> {
        Some(Arc::new(
            crate::history_import::service::RuntimeProjectHistory::new(self.clone()),
        ))
    }

    fn session_fork(&self) -> Option<Arc<dyn lody_app::SessionForkPort>> {
        Some(Arc::new(crate::session_fork::RuntimeSessionFork::new(
            self.clone(),
        )))
    }

    fn code_collab_rpc(&self) -> Option<Arc<dyn lody_app::CodeCollabRpcPort>> {
        Some(Arc::new(code_collab_rpc::RuntimeCodeCollabRpc::new(
            self.clone(),
        )))
    }

    fn session_title_goal(&self) -> Option<Arc<dyn lody_app::SessionTitleGoalPort>> {
        Some(Arc::new(
            crate::session_goal::RuntimeSessionTitleGoalPort::new(self.clone()),
        ))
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

    fn local_workspaces(&self) -> Option<Arc<dyn lody_ports::LocalWorkspacesPort>> {
        self.local_workspaces.clone()
    }

    fn is_workspace_busy(&self, workspace_id: &WorkspaceId) -> bool {
        self.loro_runner
            .as_ref()
            .is_some_and(|runner| runner.is_workspace_busy(workspace_id))
    }

    fn copy_workspace_files(&self, source: &WorkspaceId, target: &WorkspaceId) -> PortResult<()> {
        self.deps.diff_store.copy_workspace_diffs(source, target)?;
        let root = self.attachments.root_dir();
        let folder = self
            .local_workspaces
            .as_ref()
            .and_then(|port| port.directory(source));
        let from = folder.as_deref().unwrap_or(&root);
        crate::workspace_move_files::copy_workspace_files(from, &root, source, target)
    }

    fn upload_workspace_files(&self, workspace_id: &WorkspaceId) {
        self.maybe_enable_attachment_backfill(workspace_id);
    }

    fn clock(&self) -> Arc<dyn ClockPort> {
        Arc::clone(&self.deps.clock)
    }

    fn ids(&self) -> Arc<dyn IdGeneratorPort> {
        Arc::clone(&self.deps.ids)
    }

    fn local_e2ee_pairing(&self, payload: Value) -> PortResult<Value> {
        let handler = self
            .local_e2ee_control()
            .ok_or_else(e2ee_pairing_unavailable)?;
        let res = handler.handle_local_e2ee_pairing(payload)?;
        crate::cloud_mounts::reconcile_cloud_catalog_mounts(self);
        Ok(res)
    }

    fn local_e2ee_reset_identity(&self, payload: Value) -> PortResult<Value> {
        let handler = self
            .local_e2ee_control()
            .ok_or_else(e2ee_pairing_unavailable)?;
        let res = handler.handle_local_e2ee_reset_identity(payload)?;
        crate::cloud_mounts::reconcile_cloud_catalog_mounts(self);
        Ok(res)
    }

    fn pair_remote_machine_offer(&self, offer_token: &str, json_output: bool) -> PortResult<Value> {
        let handler = self
            .local_e2ee_control()
            .ok_or_else(e2ee_pairing_unavailable)?;
        let res = handler.pair_remote_machine_offer(offer_token, json_output)?;
        crate::cloud_mounts::reconcile_cloud_catalog_mounts(self);
        Ok(res)
    }

    fn e2ee_doctor_summary(&self) -> Value {
        self.local_e2ee_control()
            .map(|handler| handler.e2ee_doctor_summary())
            .unwrap_or_else(|| json!({ "enabled": false, "workspaces": [] }))
    }

    fn storage_write_failure(&self) -> Option<lody_ports::StorageWriteFailureSnapshot> {
        self.data_plane
            .as_ref()
            .and_then(|dp| dp.storage_write_failure())
    }

    fn is_workspace_encrypted(&self, workspace_id: &str) -> bool {
        self.local_e2ee_control()
            .is_some_and(|handler| handler.is_workspace_encrypted(workspace_id))
    }

    fn upload_encrypted_file(
        &self,
        workspace_id: &str,
        session_id: &str,
        kind: &str,
        file_path: &std::path::Path,
        file_name: &str,
        mime_type: &str,
    ) -> PortResult<Value> {
        let handler = self
            .local_e2ee_control()
            .ok_or_else(e2ee_pairing_unavailable)?;
        handler.upload_encrypted_file(
            workspace_id,
            session_id,
            kind,
            file_path,
            file_name,
            mime_type,
        )
    }

    fn download_encrypted_file(
        &self,
        workspace_id: &str,
        session_id: &str,
        manifest: &Value,
        dest_path: &std::path::Path,
    ) -> PortResult<Value> {
        let handler = self
            .local_e2ee_control()
            .ok_or_else(e2ee_pairing_unavailable)?;
        handler.download_encrypted_file(workspace_id, session_id, manifest, dest_path)
    }

    fn execute_remote_e2ee_rpc(
        &self,
        request: lody_app::RemoteE2eeRpcEnvelope,
    ) -> PortResult<Value> {
        self.block_on_sync(
            "tokio runtime unavailable for remote E2EE RPC",
            self.execute_remote_e2ee_rpc_async(request),
        )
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

    fn owns_local_session(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        owner: &UserId,
    ) -> PortResult<bool> {
        if !lody_ports::is_local_workspace_id(&workspace_id.0) {
            return Ok(false);
        }
        Ok(self
            .deps
            .engine
            .read_session_meta(workspace_id, session_id)?
            .is_some_and(|meta| {
                !meta.deleted
                    && meta.owner_machine_id == self.deps.machine_id
                    && meta.owner_user_id == *owner
            }))
    }

    fn has_web_preview(&self) -> bool {
        self.preview_worker.has_worker_override()
            || lody_agent::node_runtime::EMBEDDED
            || std::env::current_exe()
                .is_ok_and(|p| p.with_file_name("lody-preview-worker.mjs").is_file())
    }
    fn web_preview(
        &self,
        caller: &VerifiedPrincipal,
        ws: &WorkspaceId,
        method: &str,
        params: serde_json::Value,
    ) -> PortResult<serde_json::Value> {
        let _hold = self
            .tonbo_hold
            .enter_work(format!("preview:{method}:{}", self.deps.ids.next_uuid()));
        self.tonbo_hold.mark_activity("web-preview");
        self.request_preview(caller, ws, method, params)
    }

    fn plugin_machine_rpc(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        scope_grant: Option<Value>,
        method: &str,
        params: &Value,
    ) -> PortResult<Value> {
        if matches!(caller, VerifiedPrincipal::AgentSession { .. }) {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "agent session principal cannot invoke plugin RPCs",
            ));
        }
        let user_id = caller
            .effective_user_id()
            .map(|u| u.0.clone())
            .unwrap_or_else(|| "local-host".to_string());
        self.plugin_worker.call_machine_rpc(
            &crate::plugin_worker::PluginLaunchContext::from_runtime(self),
            workspace_id,
            &self.deps.machine_id.0,
            &user_id,
            !caller.is_remote(),
            scope_grant,
            method,
            params,
        )
    }

    fn plugin_machine_rpc_encrypted(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        machine_owner: bool,
        scope_grant: Option<Value>,
        workflow_ctx: Option<&lody_app::EncryptedPluginWorkflowContext>,
        method: &str,
        params: &Value,
    ) -> PortResult<Value> {
        if matches!(caller, VerifiedPrincipal::AgentSession { .. }) {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "agent session principal cannot invoke plugin RPCs",
            ));
        }
        let resolver = self
            .encrypted_plugin_root_resolver
            .read()
            .clone()
            .ok_or_else(|| {
                PortError::new(
                    PortErrorKind::Unavailable,
                    "Encrypted workspace not running",
                )
            })?;
        let encrypted_root = resolver
            .encrypted_plugin_root(workspace_id)?
            .ok_or_else(|| {
                PortError::new(
                    PortErrorKind::Unavailable,
                    "Encrypted workspace not running",
                )
            })?;
        let user_id = caller
            .effective_user_id()
            .map(|u| u.0.clone())
            .unwrap_or_else(|| "local-host".to_string());
        self.plugin_worker.call_encrypted_machine_rpc(
            &crate::plugin_worker::PluginLaunchContext::from_runtime(self),
            workspace_id,
            &self.deps.machine_id.0,
            &user_id,
            machine_owner,
            &encrypted_root,
            scope_grant,
            workflow_ctx,
            method,
            params,
        )
    }

    fn plugin_control_http(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        body: &Value,
    ) -> PortResult<Value> {
        if caller.is_remote() || matches!(caller, VerifiedPrincipal::AgentSession { .. }) {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "only local host may call /plugin/control",
            ));
        }
        let user_id = caller
            .effective_user_id()
            .map(|u| u.0.clone())
            .unwrap_or_else(|| "local-host".to_string());
        if let Some(enc_ws_id) = body
            .get("encryptedWorkspaceId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let target_ws = WorkspaceId(enc_ws_id.to_string());
            let resolver = self
                .encrypted_plugin_root_resolver
                .read()
                .clone()
                .ok_or_else(|| {
                    PortError::new(
                        PortErrorKind::Unavailable,
                        "Encrypted workspace not running",
                    )
                })?;
            let encrypted_root = resolver.encrypted_plugin_root(&target_ws)?.ok_or_else(|| {
                PortError::new(
                    PortErrorKind::Unavailable,
                    "Encrypted workspace not running",
                )
            })?;
            return self.plugin_worker.call_encrypted_plugin_control(
                &crate::plugin_worker::PluginLaunchContext::from_runtime(self),
                &target_ws,
                &self.deps.machine_id.0,
                &user_id,
                &encrypted_root,
                body,
            );
        }
        self.plugin_worker.call_plugin_control(
            &crate::plugin_worker::PluginLaunchContext::from_runtime(self),
            workspace_id,
            &self.deps.machine_id.0,
            &user_id,
            body,
        )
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
        workspace_id: &WorkspaceId,
    ) -> PortResult<lody_app::SessionToolAccountBinding> {
        self.resolve_session_tool_account_binding_sync(workspace_id)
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

    fn control_sorbet(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        method: &str,
        params: &Value,
    ) -> PortResult<Value> {
        crate::sorbet_rpc::control_sorbet(self, caller, workspace_id, method, params)
    }

    fn cloud_attachment_upload(&self) -> Option<&dyn lody_ports::CloudAttachmentUploadPort> {
        self.deps
            .backend
            .as_deref()
            .and_then(|b| b.cloud_attachment_upload())
    }

    fn record_uploaded_session_attachments(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        kind: &str,
        items: &[Value],
    ) -> PortResult<Option<(String, String)>> {
        let Some(runner) = &self.loro_runner else {
            return Ok(None);
        };
        let cb = runner.roost_mutated.read().clone();
        let sink = runner.push_sink.read().clone();
        crate::attachments::record_uploaded_session_attachments_with(
            &self.deps,
            &runner.data_plane,
            cb.as_ref(),
            sink.as_ref(),
            workspace_id,
            session_id,
            kind,
            items,
        )
    }

    fn today_read(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        action: &str,
        args: Value,
    ) -> PortResult<Value> {
        mcp_today_runtime::handle_today_read(self, caller, workspace_id, action, args)
    }

    fn today_edit(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        action: &str,
        args: Value,
    ) -> PortResult<Value> {
        mcp_today_runtime::handle_today_edit(self, caller, workspace_id, action, args)
    }

    fn submit_agent_feedback(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        feedback: &str,
        cli_version: &str,
    ) -> PortResult<Value> {
        mcp_feedback_runtime::handle_submit_agent_feedback(
            self,
            caller,
            workspace_id,
            session_id,
            feedback,
            cli_version,
        )
    }

    fn simulator_preview_control(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        platform: &str,
        command: Value,
    ) -> PortResult<Value> {
        mcp_simulator_runtime::handle_simulator_preview_control(
            self,
            caller,
            workspace_id,
            session_id,
            platform,
            command,
        )
    }

    fn ios_simulator_control(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        params: Value,
        path: lody_app::DevicePreviewCallerPath,
    ) -> PortResult<Value> {
        mcp_simulator_runtime::handle_ios_simulator_control(
            self,
            caller,
            workspace_id,
            params,
            path,
        )
    }

    fn android_emulator_control(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        params: Value,
        path: lody_app::DevicePreviewCallerPath,
    ) -> PortResult<Value> {
        mcp_simulator_runtime::handle_android_emulator_control(
            self,
            caller,
            workspace_id,
            params,
            path,
        )
    }

    fn propose_schedule_with_options(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        invoking_session_id: &SessionId,
        request_id: String,
        title: String,
        prompt_text: String,
        rule: Value,
        destination: Option<Value>,
        target: Option<Value>,
    ) -> PortResult<lody_ports::ScheduleProposalOutcome> {
        self.block_on_sync(
            "tokio runtime unavailable for schedule proposal",
            self.handle_propose_schedule_with_options(
                caller,
                workspace_id,
                invoking_session_id,
                request_id,
                title,
                prompt_text,
                rule,
                destination,
                target,
            ),
        )
    }

    fn list_dsh_providers(
        &self,
        _caller: &VerifiedPrincipal,
        workspace_id: Option<&WorkspaceId>,
    ) -> PortResult<Vec<(String, String)>> {
        crate::machine_agent_config::list_dsh_providers(self, workspace_id)
    }

    fn code_collab_extended_rpc(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        owner_session_id_hint: Option<&str>,
        method: &str,
        params: &Value,
    ) -> PortResult<Value> {
        crate::code_collab_rpc::RuntimeCodeCollabRpc::new(self.clone()).dispatch_extended_rpc(
            caller,
            workspace_id,
            owner_session_id_hint,
            method,
            params,
        )
    }

    fn control_machine_git_host(
        &self,
        caller: &VerifiedPrincipal,
        _workspace_id: &WorkspaceId,
        params: Value,
    ) -> PortResult<Value> {
        let data_dir = match self.project_catalog_data_dir.clone() {
            Some(dir) => dir,
            None => lody_env::HostEnv::from_process()
                .map(|env| env.data_dir)
                .map_err(|err| {
                    PortError::new(
                        PortErrorKind::Unavailable,
                        format!("Lody data directory is not configured: {err}"),
                    )
                })?,
        };
        let service = git_host_service_for_dir(data_dir, Arc::clone(&self.deps.clock));
        let local_projects = match self.query(caller, AppQuery::ListProjects {}) {
            Ok(AppResponse::ProjectsListed { projects }) => projects
                .into_iter()
                .map(|p| git_hosts::types::LocalProjectDiscoveryHint {
                    name: p.name,
                    root_path: p.root_path.display().to_string(),
                })
                .collect(),
            _ => Vec::new(),
        };
        let allow_machine_owner_gh = matches!(
            caller,
            VerifiedPrincipal::LocalHost { .. } | VerifiedPrincipal::EncryptedMember { .. }
        );
        self.block_on_sync(
            "tokio runtime unavailable for git-host-control",
            async move {
                Ok(service
                    .execute_control_operation(params, &local_projects, allow_machine_owner_gh)
                    .await)
            },
        )
    }

    fn mcp_unread_inbox_notice(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
    ) -> Option<String> {
        let requester_uid = caller.effective_user_id().cloned()?;
        if session_id.0.trim().is_empty() || requester_uid.0.trim().is_empty() {
            return None;
        }
        let items = self
            .deps
            .inbox
            .list_unread_completed_items(workspace_id, session_id, &requester_uid, 6)
            .ok()?;
        if items.is_empty() {
            return None;
        }
        let total = items.len();
        let listed: Vec<String> = items
            .iter()
            .take(5)
            .map(|item| {
                let status = match item.status {
                    lody_ports::OperationItemStatus::Succeeded => "succeeded",
                    lody_ports::OperationItemStatus::Failed => "failed",
                    lody_ports::OperationItemStatus::Cancelled => "cancelled",
                    lody_ports::OperationItemStatus::TimedOut => "timed_out",
                    _ => "completed",
                };
                match item.completed_at.as_deref() {
                    Some(at) if !at.is_empty() => {
                        format!("{} ({status}, completedAt={at})", item.operation_id)
                    }
                    _ => format!("{} ({status})", item.operation_id),
                }
            })
            .collect();
        let hidden = total.saturating_sub(listed.len());
        let more = if hidden > 0 {
            format!(" (+{hidden} more)")
        } else {
            String::new()
        };
        let plural = if total == 1 { "" } else { "s" };
        Some(format!(
            "[Lody Inbox] {total} completed operation{plural} unread: {}{more}. Available via lody_operation (action \"get\").",
            listed.join("; ")
        ))
    }

    fn resolve_bot_tools_exposure(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
    ) -> lody_ports::BotToolsExposure {
        self.resolve_bot_tools_exposure_for_caller(caller, workspace_id, session_id)
    }

    fn mcp_bot_tool(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        workdir: &str,
        source_turn_id: Option<&str>,
        tool_name: &str,
        args: Value,
    ) -> PortResult<Value> {
        let caller = caller.clone();
        let workspace_id = workspace_id.clone();
        let session_id = session_id.clone();
        let workdir = workdir.to_string();
        let source_turn_id = source_turn_id.map(ToOwned::to_owned);
        let tool_name = tool_name.to_string();
        self.block_on_sync("tokio runtime unavailable for Bot MCP tool", async move {
            self.execute_mcp_bot_tool_async(
                &caller,
                &workspace_id,
                &session_id,
                &workdir,
                source_turn_id.as_deref(),
                &tool_name,
                args,
            )
            .await
        })
    }

    fn control_machine_bot_triggers(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        params: Value,
    ) -> PortResult<Value> {
        let caller = caller.clone();
        let workspace_id = workspace_id.clone();
        self.block_on_sync(
            "tokio runtime unavailable for machine/bot-triggers",
            async move {
                self.handle_bot_triggers_control_async(&caller, &workspace_id, params)
                    .await
            },
        )
    }
}

pub(crate) fn git_host_service_for_dir(
    data_dir: std::path::PathBuf,
    clock: Arc<dyn ClockPort>,
) -> Arc<git_hosts::GitHostService> {
    static SERVICES: std::sync::OnceLock<
        parking_lot::Mutex<
            std::collections::HashMap<std::path::PathBuf, Arc<git_hosts::GitHostService>>,
        >,
    > = std::sync::OnceLock::new();
    let map = SERVICES.get_or_init(|| parking_lot::Mutex::new(std::collections::HashMap::new()));
    let mut guard = map.lock();
    Arc::clone(
        guard
            .entry(data_dir.clone())
            .or_insert_with(|| Arc::new(git_hosts::GitHostService::new(data_dir, clock))),
    )
}

impl DaemonRuntime {
    pub(crate) fn run_acp_capability_refresh(
        &self,
        request: &AcpCapabilityRefreshRequest,
        on_progress: &(dyn Fn(AcpBinaryProgress) + Send + Sync),
    ) -> PortResult<AcpCapabilityRefreshOutcome> {
        let (cfg, profile) = self.resolve_agent_config_with_profile(
            &request.workspace_id,
            &request.config_id,
            true,
        )?;
        self.probe_config(request, on_progress, cfg, None, profile.as_ref())
    }

    pub(crate) fn memory_providers_registry(
        &self,
    ) -> Arc<crate::memory_providers::MemoryProviderRegistry> {
        Arc::clone(self.memory_providers.get_or_init(|| {
            Arc::new(crate::memory_providers::MemoryProviderRegistry::production(
                self.project_catalog_data_dir.as_deref(),
                Arc::clone(&self.deps.clock),
            ))
        }))
    }

    pub(crate) fn block_on_sync<T>(
        &self,
        unavailable_msg: &str,
        fut: impl std::future::Future<Output = PortResult<T>>,
    ) -> PortResult<T> {
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            if handle.runtime_flavor() == tokio::runtime::RuntimeFlavor::MultiThread {
                tokio::task::block_in_place(|| handle.block_on(fut))
            } else if let Some(rt) = &self.owned_tokio {
                rt.block_on(fut)
            } else {
                Err(PortError::new(
                    PortErrorKind::Internal,
                    "single-threaded tokio runtime cannot block_in_place",
                ))
            }
        } else if let Some(rt) = &self.owned_tokio {
            rt.block_on(fut)
        } else {
            Err(PortError::new(PortErrorKind::Internal, unavailable_msg))
        }
    }

    pub(crate) fn resolve_project_root_for_query(
        &self,
        workspace_id: &WorkspaceId,
        local_project_id: Option<&LocalProjectId>,
        explicit_root: Option<PathBuf>,
    ) -> PortResult<PathBuf> {
        if let Some(root) = explicit_root {
            return Ok(root);
        }
        if let Some(pid) = local_project_id {
            match crate::project_ops::with_project_store(&self.deps, workspace_id, |store| {
                store.get_project(pid)
            }) {
                Ok(Some(rec)) => return Ok(rec.root_path),
                Ok(None) => {
                    return Err(PortError::new(
                        PortErrorKind::NotFound,
                        format!("local project '{}' not found", pid.0),
                    ));
                }
                Err(err) => return Err(err),
            }
        }
        Err(PortError::new(
            PortErrorKind::InvalidInput,
            "missing localProjectId or rootPath",
        ))
    }

    pub(crate) fn probe_local_project_member_query(
        &self,
        workspace_id: &WorkspaceId,
        local_project_id: &LocalProjectId,
    ) -> PortResult<AppResponse> {
        let resolved_root =
            self.resolve_project_root_for_query(workspace_id, Some(local_project_id), None)?;
        if matches!(
            self.resolve_workspace_mode(workspace_id)?,
            WorkspaceSecurityMode::Encrypted { .. }
        ) {
            let canonical =
                std::fs::canonicalize(&resolved_root).unwrap_or_else(|_| resolved_root.clone());
            let raw = canonical.to_string_lossy();
            let normalized = if cfg!(windows) && raw.len() == 3 && raw.ends_with(":\\") {
                raw.into_owned()
            } else {
                raw.trim_end_matches(['/', '\\']).to_string()
            };
            let digest = <sha2::Sha256 as sha2::Digest>::digest(normalized.as_bytes());
            if format!("local-project-{}", &hex::encode(digest)[..24]) != local_project_id.0 {
                return Err(PortError::new(
                    PortErrorKind::NotFound,
                    "Project group member is unavailable",
                ));
            }
        }
        Ok(AppResponse::ProjectLocalMemberProbe(
            self.deps
                .worktree
                .probe_local_project_member(&resolved_root),
        ))
    }
}
