//! Data-plane routing and turn admission for the human CLI `session chat` path.
//!
//! Sessions created via MCP carry an explicit `historyBackend` of `roost` or `loro` and are
//! executed by the Loro session runner over the shared data plane. The legacy SQLite-inbox
//! actor must not handle those turns, and a session owned by another machine, deleted, or of
//! unknown ownership must never be executed locally.

use crate::{DaemonRuntime, ignore_unwired};
use lody_app::{
    AppResponse, ErrorCode, PortError, PortErrorKind, PortResult, SessionId, TurnId,
    VerifiedPrincipal, WorkspaceId,
};
use lody_ports::{
    DataPlaneRoom, LoroMetaSessionInfo, LoroSessionDocMutation, MachineId, WorkspaceSecurityMode,
};
use lody_telemetry::ResultObserveExt as _;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::sync::Arc;

mod local_input;

/// Where a human CLI `session chat` / `session stop` turn must be routed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SessionStorageKind {
    /// Legacy session (no explicit `historyBackend`): route through the SQLite-inbox actor.
    Legacy,
    /// Data-plane session owned by this machine: route through the Loro session runner.
    LocalDataPlane,
    /// Data-plane session owned elsewhere, deleted, of unknown ownership, or whose meta read
    /// failed: never execute locally.
    NonLocal,
}

/// Exact identity of a live warm agent instance inside one `DaemonRuntime` lifetime.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LocalSessionRuntimeInstance {
    pub runtime_id: String,
    pub agent_instance_id: String,
    pub active_turn_id: Option<String>,
    pub stopping: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LocalTerminateOutcome {
    Stopped,
    StaleOrMismatch,
    Busy,
}

/// One admission attempt. Dropping it before commit abandons only this attempt.
pub struct LocalRoostSubmission<'a> {
    runtime: &'a DaemonRuntime,
    workspace: &'a WorkspaceId,
    session: &'a SessionId,
    permit: tokio::sync::OwnedMutexGuard<()>,
    frozen: Option<Value>,
    run_config_override: Option<Value>,
    blocks: Vec<Value>,
}

impl LocalRoostSubmission<'_> {
    /// Only the trusted local service supplies these resolved values. A
    /// renderer submits a manifest and cannot supply an execution config.
    pub fn bind_local_input(mut self, config: Value, blocks: Vec<Value>) -> Self {
        self.frozen = Some(config);
        self.blocks = blocks;
        self
    }

    pub async fn send(
        self,
        caller: &VerifiedPrincipal,
        machine: &MachineId,
        turn: &TurnId,
        text: &str,
    ) -> PortResult<AppResponse> {
        if (text.trim().is_empty() && self.blocks.is_empty()) || turn.0.is_empty() {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "missing turn or text",
            ));
        }
        self.runtime
            .admit_chat_turn_via_data_plane(
                caller,
                self.workspace,
                self.session,
                turn,
                text,
                None,
                None,
                Vec::new(),
                Some((machine, self)),
            )
            .await
    }
}

impl DaemonRuntime {
    /// Classifies a session for the human CLI `session chat` / `session stop` paths.
    ///
    /// An empty `machine_id` is NOT treated as local: ownership must be explicit. A deleted
    /// session and a read failure are also refused (with the read failure logged), so a known
    /// remote/deleted session can never fall back to local execution.
    pub(crate) fn session_storage_kind(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
    ) -> SessionStorageKind {
        if self.loro_runner.is_none() {
            return SessionStorageKind::Legacy;
        }
        let Some(dp) = self.data_plane.clone() else {
            return SessionStorageKind::Legacy;
        };
        let meta = match dp.read_session_meta_entry(workspace_id, &session_id.0) {
            Ok(Some(meta)) => meta,
            Ok(None) => return SessionStorageKind::Legacy,
            Err(err) => {
                lody_telemetry::tracing::warn!(
                    session_id = %session_id.0,
                    workspace_id = %workspace_id.0,
                    error = %err,
                    "session_storage_kind: session meta read failed; refusing local execution"
                );
                return SessionStorageKind::NonLocal;
            }
        };
        if meta.is_deleted
            || meta.machine_id.is_empty()
            || meta.machine_id.as_str() != self.deps.machine_id.0.as_str()
        {
            return SessionStorageKind::NonLocal;
        }
        if !matches!(
            meta.history_backend.as_deref(),
            Some("roost") | Some("loro")
        ) {
            return SessionStorageKind::Legacy;
        }
        SessionStorageKind::LocalDataPlane
    }

    /// The Desktop has authenticated a particular owner and machine. Pin the
    /// routing decision at admission so a changing catalog or missing data
    /// plane can never silently send to a legacy inbox or another backend.
    fn require_local_roost(
        &self,
        caller: &VerifiedPrincipal,
        machine: &MachineId,
        ws: &WorkspaceId,
        meta: &LoroMetaSessionInfo,
    ) -> PortResult<Value> {
        let owned = matches!(caller, VerifiedPrincipal::LocalHost{account_id:Some(uid),..}
            if !uid.0.is_empty() && meta.owner_user_id.as_deref()==Some(uid.0.as_str()));
        if !owned
            || !lody_ports::is_local_workspace_id(&ws.0)
            || meta.session_id.starts_with("ps1_")
            || meta.is_deleted
            || &self.deps.machine_id != machine
            || meta.machine_id != machine.0
            || meta.history_backend.as_deref() != Some("roost")
            || self.deps.engine.read_workspace_security_mode(ws)?
                != WorkspaceSecurityMode::Plaintext
        {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "local Roost session changed",
            ));
        }
        // The compact daemon record omits privacy, import fences and legacy
        // archive markers. Recheck the live row, never a renderer projection.
        let fields = self
            .data_plane
            .as_ref()
            .ok_or_else(|| PortError::capability_unavailable("local data plane"))?
            .read_session_meta_fields_map(ws, &meta.session_id)?
            .ok_or_else(|| PortError::with_code(ErrorCode::SessionNotFound, "session not found"))?;
        if !lody_app::local_roost::visible(
            &meta.session_id,
            &fields,
            meta.owner_user_id.as_deref().unwrap_or_default(),
            &machine.0,
        ) {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "local Roost access changed",
            ));
        }
        if meta.is_archived || lody_app::local_roost::archived(&fields) {
            return Err(PortError::session_archived(&meta.session_id));
        }
        if self.loro_runner.is_none() {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "local runner unavailable",
            ));
        }
        let mut config = json!({"cliType":meta.cli_type, "agentType":meta.agent_type});
        if let Some(id) = meta
            .agent_config_id
            .as_deref()
            .filter(|id| !id.trim().is_empty())
        {
            config["agentConfigId"] = json!(id);
        }
        for key in ["modelId", "modeId"] {
            if let Some(id) = fields
                .get(key)
                .and_then(Value::as_str)
                .filter(|id| !id.trim().is_empty())
            {
                config[key] = json!(id);
            }
        }
        if let Some(options) = fields.get("configOptionValues").and_then(Value::as_object)
            && !options.is_empty()
        {
            config["configOptionValues"] = json!(options);
        }
        Ok(config)
    }

    fn authorized_local_runner(
        &self,
        caller: &VerifiedPrincipal,
        machine: &MachineId,
        ws: &WorkspaceId,
        sid: &SessionId,
    ) -> PortResult<(
        &crate::loro_session_runner::LoroSessionRunner,
        lody_ports::UserId,
    )> {
        let (owner, data) = self.authorize_local_roost(caller, machine, ws)?;
        let meta = data
            .read_session_meta_entry(ws, &sid.0)?
            .filter(|meta| meta.session_id == sid.0)
            .ok_or_else(|| PortError::new(PortErrorKind::Forbidden, "session unavailable"))?;
        self.require_local_roost(caller, machine, ws, &meta)?;
        let runner = self
            .loro_runner
            .as_ref()
            .filter(|_| !self.root_cancel.is_cancelled())
            .ok_or_else(|| PortError::capability_unavailable("sessionTerminate"))?;
        Ok((runner, lody_ports::UserId(owner.to_owned())))
    }

    pub fn local_session_runtime_instance(
        &self,
        caller: &VerifiedPrincipal,
        machine: &MachineId,
        ws: &WorkspaceId,
        sid: &SessionId,
    ) -> PortResult<Option<LocalSessionRuntimeInstance>> {
        let (runner, _) = self.authorized_local_runner(caller, machine, ws, sid)?;
        Ok(runner
            .session_runtime_instance(ws, &sid.0)
            .map(|inst| LocalSessionRuntimeInstance {
                runtime_id: self.code_collab_v3_host_instance.clone(),
                agent_instance_id: inst.agent_instance_id,
                active_turn_id: inst.active_turn_id,
                stopping: inst.stopping,
            }))
    }

    /// A window can close or time out after the runner has marked a slot stopping.
    /// Once admitted, retirement and rescheduling belong to the daemon's scope.
    #[allow(clippy::too_many_arguments)]
    pub async fn terminate_local_session_instance(
        &self,
        caller: &VerifiedPrincipal,
        window_closed: tokio_util::sync::CancellationToken,
        machine: &MachineId,
        ws: &WorkspaceId,
        sid: &SessionId,
        expected_runtime_id: &str,
        expected_agent_instance_id: &str,
        expected_turn_id: Option<&str>,
    ) -> PortResult<LocalTerminateOutcome> {
        use crate::loro_session_runner::StopInstanceOutcome;

        let unavailable = || PortError::capability_unavailable("sessionTerminate");
        let spawner = self
            .root_scope
            .lock()
            .as_ref()
            .map(crate::TaskScope::spawner)
            .ok_or_else(unavailable)?;
        let (tx, rx) = tokio::sync::oneshot::channel();
        let runtime = self.clone();
        let caller = caller.clone();
        let machine = machine.clone();
        let ws = ws.clone();
        let sid = sid.clone();
        let runtime_id = expected_runtime_id.to_owned();
        let instance = expected_agent_instance_id.to_owned();
        let turn = expected_turn_id.map(str::to_owned);
        drop(spawner.spawn_cooperative(move |shutdown| async move {
            if tx.is_closed() || shutdown.is_cancelled() {
                return;
            }
            let result = async {
                let (runner, requester) =
                    runtime.authorized_local_runner(&caller, &machine, &ws, &sid)?;
                // A revoked window may have lost its grant while this daemon
                // task was queued. Once admitted, cleanup must still finish.
                if window_closed.is_cancelled() {
                    return Err(PortError::new(
                        PortErrorKind::Forbidden,
                        "local window closed",
                    ));
                }
                if runtime_id != runtime.code_collab_v3_host_instance || instance.is_empty() {
                    return Ok(LocalTerminateOutcome::StaleOrMismatch);
                }
                if tx.is_closed() || shutdown.is_cancelled() {
                    return Err(unavailable());
                }
                match runner
                    .stop_session_instance(&ws, &sid.0, &instance, turn.as_deref(), &requester)
                    .await
                {
                    StopInstanceOutcome::Stopped { rescan_requested } => {
                        if rescan_requested || runner.has_rpc_pending_turn(&ws.0, &sid.0) {
                            runner.reschedule_if_owned_in_meta(&ws, &sid.0).await;
                        }
                        Ok(LocalTerminateOutcome::Stopped)
                    }
                    StopInstanceOutcome::StaleOrMismatch => {
                        Ok(LocalTerminateOutcome::StaleOrMismatch)
                    }
                    StopInstanceOutcome::Busy => Ok(LocalTerminateOutcome::Busy),
                    StopInstanceOutcome::Unconfirmed => Err(PortError::new(
                        PortErrorKind::Internal,
                        "session termination unconfirmed",
                    )),
                }
            }
            .await;
            let _delivered = tx.send(result);
        }));
        rx.await.map_err(|_| unavailable())?
    }

    /// Serialize receipt lookup through local publication, across windows.
    pub async fn local_roost_submission<'a>(
        &'a self,
        workspace: &'a WorkspaceId,
        session: &'a SessionId,
    ) -> LocalRoostSubmission<'a> {
        let permit = self
            .roost_history
            .reserve_submission(workspace, session)
            .await;
        LocalRoostSubmission {
            runtime: self,
            workspace,
            session,
            permit,
            frozen: None,
            run_config_override: None,
            blocks: Vec::new(),
        }
    }

    pub async fn stop_local_roost(
        &self,
        caller: &VerifiedPrincipal,
        machine: &MachineId,
        ws: &WorkspaceId,
        sid: &SessionId,
        turn: &TurnId,
    ) -> PortResult<bool> {
        if turn.0.trim().is_empty() {
            return Err(PortError::new(PortErrorKind::InvalidInput, "missing turn"));
        }
        self.local_roost_submission(ws, sid)
            .await
            .stop(caller, machine, turn)
            .await
    }

    /// Admits a human CLI `session chat` turn into the shared data plane (Roost/Loro) so the
    /// Loro session runner consumes it, mirroring the local path of `mcp_session_chat`.
    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn admit_chat_turn_via_data_plane(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        turn_id: &TurnId,
        prompt: &str,
        mode_id: Option<String>,
        model_id: Option<String>,
        mcp_server_ids: Vec<String>,
        local_roost: Option<(&MachineId, LocalRoostSubmission<'_>)>,
    ) -> PortResult<AppResponse> {
        if !matches!(caller, VerifiedPrincipal::LocalHost { .. }) {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "human CLI data-plane chat requires local host authority",
            ));
        }
        let requester = self.resolve_session_dispatch_requester(caller).await?;
        let Some(dp) = self.data_plane.clone() else {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "session data plane is not available",
            ));
        };
        let Some(meta) = dp.read_session_meta_entry(workspace_id, &session_id.0)? else {
            return Err(PortError::with_code(
                ErrorCode::SessionNotFound,
                "session not found",
            ));
        };
        if meta.is_deleted
            || meta.machine_id.is_empty()
            || meta.machine_id != self.deps.machine_id.0
            || !matches!(meta.history_backend.as_deref(), Some("roost" | "loro"))
        {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "session no longer belongs to this runner",
            ));
        }
        if meta.is_archived {
            return Err(PortError::session_archived(&session_id.0));
        }
        let is_roost = meta.history_backend.as_deref() == Some("roost");
        let now_ms = self.deps.clock.now_epoch_ms().as_i64();
        let timestamp = self.deps.clock.now_iso_utc();

        let mut cfg = serde_json::Map::new();
        cfg.insert("prompt".to_string(), json!(prompt));
        cfg.insert("cliType".to_string(), json!(meta.cli_type.as_str()));
        cfg.insert("agentType".to_string(), json!(meta.agent_type.as_str()));
        if let Some(agent_config_id) = meta.agent_config_id.as_deref()
            && !agent_config_id.trim().is_empty()
        {
            cfg.insert("agentConfigId".to_string(), json!(agent_config_id));
        }
        if let Some(mode) = mode_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            cfg.insert("modeId".to_string(), json!(mode));
        }
        if let Some(model) = model_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            cfg.insert("modelId".to_string(), json!(model));
        }
        if !mcp_server_ids.is_empty() {
            cfg.insert(
                "mcpServerIds".to_string(),
                Value::Array(mcp_server_ids.into_iter().map(Value::String).collect()),
            );
        }
        let (input_config, items, permit) = match local_roost {
            Some((machine, submission)) => {
                let config = self.require_local_roost(caller, machine, workspace_id, &meta)?;
                let config = local_input::bind_with_override(
                    config,
                    submission.frozen,
                    submission.run_config_override.as_ref(),
                    prompt,
                    submission.blocks,
                    Some((dp.as_ref(), workspace_id, machine)),
                )?;
                let items = config.get("inputBlocks").and_then(Value::as_array).cloned();
                (config, items, Some(submission.permit))
            }
            None => (Value::Object(cfg), None, None),
        };
        let trust = self.e2ee_gateway.trust_port();
        self.tonbo_hold.mark_activity("user-turn");
        let e2ee_intent = crate::machine_input_intent::maybe_sign_machine_turn_input(
            self.deps.engine.as_ref(),
            trust.as_ref(),
            workspace_id,
            &self.deps.machine_id,
            &meta.machine_id,
            &session_id.0,
            &turn_id.0,
            &input_config,
            None,
            None,
            None,
        )?;

        let dp_write = Arc::clone(&dp);
        let ws = workspace_id.clone();
        let sid = session_id.clone();
        let tid = turn_id.clone();
        let prompt_owned = prompt.to_string();
        let user_id = requester.0.clone();
        // Dropping the IPC future cannot cancel an in-progress disk write.
        // Carry the permit and all post-commit work into the same worker so
        // the next lookup cannot run between the append and the Meta update.
        let runtime = self.clone();
        let meta_for_reserve = meta.clone();
        tokio::task::spawn_blocking(move || {
            if let Some(runner) = &runtime.loro_runner
                && runner.reserved_input(&ws, &meta_for_reserve, &tid.0)?
            {
                return Err(PortError::new(
                    PortErrorKind::Conflict,
                    "input id reserved by owned queue",
                ));
            }
            let persisted_status = dp_write.mutate_loro_session_doc(
                &ws,
                &sid.0,
                is_roost,
                &LoroSessionDocMutation::AppendSignedUserTurn {
                    turn_id: tid.0.clone(),
                    user_id,
                    author: None,
                    status: "pending".to_string(),
                    text: prompt_owned,
                    items,
                    input_config,
                    timestamp,
                    e2ee_intent,
                    derived_from: None,
                },
            )?;
            // Both Loro and Roost return the stored status on append or replay.
            // A port with no history writer must never publish a phantom activation.
            if persisted_status.is_none() {
                drop(permit);
                return Err(PortError::new(
                    PortErrorKind::Unavailable,
                    "Session history did not confirm the user turn",
                ));
            }
            let patch = BTreeMap::from([
                ("latestUserMsgId".to_string(), json!(tid.0)),
                ("lastMessageAt".to_string(), json!(now_ms)),
                ("lastActivityAt".to_string(), json!(now_ms)),
            ]);
            let activity = dp_write.update_loro_session_meta_fields(&ws, &sid.0, &patch);
            if permit.is_some() {
                activity
            } else {
                ignore_unwired(activity)
            }
            .log_warn_if_err("runtime.admit_chat_turn_meta");

            // A durable input must still wake its runner if publishing the
            // activity hint fails. This receipt confirms only the append.
            if is_roost {
                runtime.roost_history.notify_external_change(&ws, &sid);
            }
            if let Some(runner) = &runtime.loro_runner {
                runner.notify_room_changed(&ws, &DataPlaneRoom::Meta);
                runner.schedule_session_drain(ws, sid.0);
            }
            drop(permit);
            Ok::<_, PortError>(())
        })
        .await
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??;

        Ok(AppResponse::SessionAccepted {
            session_id: session_id.clone(),
            turn_id: turn_id.clone(),
        })
    }
}
