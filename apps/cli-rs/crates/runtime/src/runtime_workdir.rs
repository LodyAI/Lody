use crate::{DaemonRuntime, loro_session_runner, loro_workdir, project_ops};
use lody_app::{
    PortError, PortErrorKind, PortResult, SessionId, SessionToolAccountBinding,
    SessionToolInvocationContext, TurnId, UserId, VerifiedPrincipal, WorkspaceId,
    WorkspaceSecurityMode,
};
use lody_kernel::{SessionPhase, TurnOutcome};
use lody_ports::{ErrorCode, SessionRunStatus};
use serde_json::{Value, json};
use std::path::PathBuf;
use std::sync::Arc;

impl DaemonRuntime {
    pub(crate) async fn resolve_terminal_target(
        &self,
        session_id: &SessionId,
    ) -> PortResult<(
        PathBuf,
        Option<(WorkspaceId, lody_ports::LoroMetaSessionInfo)>,
    )> {
        let attached_views = self.workspaces.read().list_views();
        let loro_workspaces = self
            .loro_runner
            .as_ref()
            .map(loro_session_runner::LoroSessionRunner::known_workspace_ids)
            .unwrap_or_default();
        let candidates = loro_workdir::collect_terminal_candidate_workspaces(
            self.project_catalog_data_dir.as_deref(),
            attached_views,
            loro_workspaces,
        );
        if let Some(dp) = &self.data_plane
            && let Some(res) = loro_workdir::resolve_loro_terminal_target_from_data_plane(
                &self.deps,
                dp,
                self.project_catalog_data_dir.as_deref(),
                &candidates,
                session_id,
                |ws| {
                    self.loro_runner
                        .as_ref()
                        .is_some_and(|r| r.is_session_archived(ws, &session_id.0))
                },
                |ws| {
                    self.archived_sessions
                        .read()
                        .get(&(ws.clone(), session_id.clone()))
                        == Some(&false)
                },
            )
            .await
        {
            return res.map(|(ws, meta, cwd)| (cwd, Some((ws, meta))));
        }
        let handle_opt = self.workspaces.read().find_session_by_id(session_id);
        if let Some((ws, handle)) = handle_opt {
            if self.is_session_archived(&ws, session_id) {
                return Err(PortError::with_code(
                    ErrorCode::SessionArchived,
                    format!("Session '{}' is archived", session_id.0),
                ));
            }
            if let Ok(Some(dir)) = handle.inspect_workdir().await {
                if !dir.is_dir() {
                    return Err(PortError::with_code(
                        ErrorCode::WorkdirUnavailable,
                        format!(
                            "Session working directory is unavailable: {}",
                            dir.display()
                        ),
                    ));
                }
                return Ok((dir, None));
            }
        }
        if let Some(res) = loro_workdir::resolve_engine_terminal_cwd(
            &self.deps,
            self.project_catalog_data_dir.as_deref(),
            &candidates,
            session_id,
            |ws| self.is_session_archived(ws, session_id),
        )
        .await
        {
            return res.map(|cwd| (cwd, None));
        }
        Err(PortError::with_code(
            ErrorCode::SessionNotFound,
            format!("Session '{}' was not found", session_id.0),
        ))
    }

    pub(crate) async fn resolve_automation_session_workdir(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
    ) -> Option<PathBuf> {
        if let Some(handle) = self.session_handle(workspace_id, session_id)
            && let Ok(Some(dir)) = handle.inspect_workdir().await
        {
            return Some(dir);
        }
        if let Ok(Some(meta)) = self.deps.engine.read_session_meta(workspace_id, session_id)
            && let Some(pid) = &meta.local_project_id
            && let Ok(Some(proj)) = project_ops::get_session_project(&self.deps, workspace_id, pid)
        {
            return Some(proj.root_path);
        }
        Some(self.deps.default_cwd.clone())
    }

    pub(crate) async fn build_automation_session_snapshot(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        now_ms: i64,
    ) -> Value {
        if let Some(handle) = self.session_handle(workspace_id, session_id)
            && let Ok((phase, live_out_of_turn)) = handle.inspect_status(now_ms.max(0) as u64).await
        {
            let (exec_state, phase_str) = match phase {
                SessionPhase::Idle { .. } if live_out_of_turn => ("busy", "running"),
                SessionPhase::Idle { .. } => ("idle", "idle"),
                SessionPhase::Preparing { .. } => ("busy", "initializing"),
                SessionPhase::Archived => ("idle", "archived"),
                SessionPhase::Running(ref r) => {
                    if r.pending_permissions.is_empty() {
                        ("busy", "running")
                    } else {
                        ("busy", "waiting_permission")
                    }
                }
                SessionPhase::Settling { .. } => ("busy", "settling"),
            };
            return json!({
                "sessionId": session_id.0,
                "workspaceId": workspace_id.0,
                "executionState": exec_state,
                "phase": phase_str,
                "now": now_ms,
            });
        }
        if self
            .loro_runner
            .as_ref()
            .is_some_and(|runner| runner.is_session_busy_or_active(workspace_id, &session_id.0))
        {
            return json!({
                "sessionId": session_id.0,
                "workspaceId": workspace_id.0,
                "executionState": "busy",
                "phase": "running",
                "now": now_ms,
            });
        }
        if let Some(dp) = self.data_plane_slot.read().clone()
            && let Ok(Some(meta)) = dp.read_session_meta_entry(workspace_id, &session_id.0)
        {
            if meta.is_deleted || meta.is_archived {
                return json!({
                    "sessionId": session_id.0,
                    "workspaceId": workspace_id.0,
                    "executionState": "idle",
                    "phase": "archived",
                    "now": now_ms,
                });
            }
            let has_unhandled = meta.latest_user_msg_id.is_some()
                && meta.latest_user_msg_id != meta.last_handled_user_msg_id;
            if meta.processing_user_msg_id.is_some() || has_unhandled {
                return json!({
                    "sessionId": session_id.0,
                    "workspaceId": workspace_id.0,
                    "executionState": "busy",
                    "phase": "running",
                    "now": now_ms,
                });
            }
        }
        if let Ok(Some(meta)) = self.deps.engine.read_session_meta(workspace_id, session_id) {
            if meta.deleted || meta.status == lody_ports::SessionRunStatus::Archived {
                return json!({
                    "sessionId": session_id.0,
                    "workspaceId": workspace_id.0,
                    "executionState": "idle",
                    "phase": "archived",
                    "now": now_ms,
                });
            }
            let has_unhandled = meta.latest_user_msg_id.is_some()
                && meta.latest_user_msg_id != meta.last_handled_user_msg_id;
            if has_unhandled
                || matches!(
                    meta.status,
                    lody_ports::SessionRunStatus::Preparing
                        | lody_ports::SessionRunStatus::Running
                        | lody_ports::SessionRunStatus::Settling
                )
            {
                let phase_str = match meta.status {
                    lody_ports::SessionRunStatus::Preparing => "preparing",
                    lody_ports::SessionRunStatus::Settling => "settling",
                    _ => "running",
                };
                return json!({
                    "sessionId": session_id.0,
                    "workspaceId": workspace_id.0,
                    "executionState": "busy",
                    "phase": phase_str,
                    "now": now_ms,
                });
            }
        }
        json!({
            "sessionId": session_id.0,
            "workspaceId": workspace_id.0,
            "executionState": "idle",
            "phase": "idle",
            "now": now_ms,
        })
    }

    pub(crate) async fn resolve_session_tool_invocation_context_async(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
    ) -> PortResult<SessionToolInvocationContext> {
        if workspace_id.0.trim().is_empty() || session_id.0.trim().is_empty() {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "workspaceId and sessionId must not be empty",
            ));
        }
        if workspace_id.0.trim() == "*" {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "workspaceId must be an explicit non-wildcard workspace",
            ));
        }
        match caller {
            VerifiedPrincipal::LocalHost { .. } => {}
            VerifiedPrincipal::AgentSession {
                workspace_id: caller_ws,
                session_id: caller_sid,
                machine_id: caller_mid,
                ..
            } => {
                if caller_ws != workspace_id
                    || caller_sid != session_id
                    || caller_mid != &self.deps.machine_id
                {
                    return Err(PortError::new(
                        PortErrorKind::Forbidden,
                        "agent session principal does not match session/call-tool scope",
                    ));
                }
            }
            _ => {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "remote principals cannot invoke local session/call-tool",
                ));
            }
        }

        match crate::invocation_context::effective_workspace_security_mode(self, workspace_id) {
            WorkspaceSecurityMode::Plaintext => {}
            WorkspaceSecurityMode::Encrypted { genesis_hash } => {
                if !crate::invocation_context::caller_authorized_for_encrypted_workspace(
                    self,
                    caller,
                    workspace_id,
                    session_id,
                    &genesis_hash,
                ) {
                    return Err(PortError::new(
                        PortErrorKind::Forbidden,
                        "Requester workspace encryption trust is unverified",
                    ));
                }
            }
            WorkspaceSecurityMode::Unknown => {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "Requester workspace security mode is unknown",
                ));
            }
        }

        if self.is_session_archived(workspace_id, session_id) {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "Requester Session is archived",
            ));
        }

        if let Some(dp) = &self.data_plane
            && let Ok(Some(fields)) = dp.read_session_meta_fields_map(workspace_id, &session_id.0)
        {
            if fields.get("deleted").and_then(Value::as_bool) == Some(true) {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "Requester Session is deleted",
                ));
            }
            let archived = fields
                .get("isArchived")
                .and_then(Value::as_bool)
                .unwrap_or(false)
                || fields
                    .get("status")
                    .and_then(|s| s.get("type").or(Some(s)))
                    .and_then(Value::as_str)
                    == Some("archived");
            if archived {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "Requester Session is archived",
                ));
            }
            if let Some(mid) = fields
                .get("machineId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                && mid != self.deps.machine_id.0
            {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "Requester Session does not belong to this machine",
                ));
            }
        }

        if let Ok(Some(meta)) = self.deps.engine.read_session_meta(workspace_id, session_id) {
            if meta.deleted {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "Requester Session is deleted",
                ));
            }
            if &meta.workspace_id != workspace_id {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "Requester Session does not belong to this workspace",
                ));
            }
            if meta.owner_machine_id != self.deps.machine_id {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "Requester Session does not belong to this machine",
                ));
            }
            if meta.status == SessionRunStatus::Archived {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "Requester Session is archived",
                ));
            }
        }

        let now_ms = self.deps.clock.now_epoch_ms().as_u64();
        let mut active_invocation: Option<(String, String, Option<PathBuf>)> = None;

        if let Some(handle) = self.session_handle(workspace_id, session_id) {
            let (phase, live_out_of_turn) = handle.inspect_status(now_ms).await?;
            let found = match phase {
                SessionPhase::Preparing { invocation, .. } => {
                    Some((invocation.turn_id, invocation.requester_user_id))
                }
                SessionPhase::Running(r) if !r.cancelling => {
                    Some((r.invocation.turn_id, r.invocation.requester_user_id))
                }
                SessionPhase::Settling {
                    invocation,
                    outcome,
                    ..
                } if !matches!(outcome, TurnOutcome::Canceled) => {
                    Some((invocation.turn_id, invocation.requester_user_id))
                }
                SessionPhase::Idle {
                    retained_turn: Some(r),
                    warm_agent: Some(_),
                    ..
                } if live_out_of_turn => {
                    Some((r.invocation.turn_id, r.invocation.requester_user_id))
                }
                SessionPhase::Archived => {
                    return Err(PortError::new(
                        PortErrorKind::Forbidden,
                        "Requester Session is archived",
                    ));
                }
                _ => None,
            };
            if let Some((turn_id, mut req_uid)) = found {
                if req_uid.trim().is_empty()
                    && let Ok(Some(uid)) = handle.inspect_driving_user().await
                {
                    req_uid = uid.0;
                }
                let workdir = handle.inspect_workdir().await.ok().flatten();
                active_invocation = Some((turn_id, req_uid, workdir));
            }
        }

        if active_invocation.is_none()
            && let Some(runner) = &self.loro_runner
            && let Some((turn_id, req_uid, warm_cwd)) =
                runner.inspect_active_invocation(workspace_id, &session_id.0)
        {
            let workdir = if warm_cwd.is_some() {
                warm_cwd
            } else if let Ok(Some(meta)) =
                self.deps.engine.read_session_meta(workspace_id, session_id)
                && let Some(pid) = &meta.local_project_id
                && let Ok(Some(proj)) =
                    project_ops::get_session_project(&self.deps, workspace_id, pid)
            {
                Some(proj.root_path)
            } else {
                None
            };
            active_invocation = Some((turn_id, req_uid, workdir));
        }

        let Some((turn_id, requester_user_id, workdir)) = active_invocation else {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "Session tool requires an active Turn",
            ));
        };

        let trimmed_uid = requester_user_id.trim();
        if trimmed_uid.is_empty() {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "Session tool requires an authenticated Turn user",
            ));
        }

        let caller_account = match caller {
            VerifiedPrincipal::LocalHost { account_id, .. }
            | VerifiedPrincipal::AgentSession { account_id, .. } => account_id
                .as_ref()
                .map(|uid| uid.0.trim())
                .filter(|uid| !uid.is_empty()),
            _ => None,
        };
        let Some(caller_uid) = caller_account else {
            return Err(PortError::new(
                PortErrorKind::Unauthorized,
                "Session tool requires an established daemon account",
            ));
        };
        let verified_account_id = match self
            .resolve_session_tool_account_binding_async(workspace_id)
            .await?
        {
            SessionToolAccountBinding::Authenticated(login_uid) => {
                if caller_uid == "local-host" || caller_uid.starts_with("local:") {
                    return Err(PortError::new(
                        PortErrorKind::Unauthorized,
                        "Session tool requires an authenticated account",
                    ));
                }
                if caller_uid != login_uid.0 {
                    return Err(PortError::new(
                        PortErrorKind::Forbidden,
                        "Session tool caller does not match active login account",
                    ));
                }
                login_uid.0
            }
            SessionToolAccountBinding::Unauthenticated => {
                return Err(PortError::new(
                    PortErrorKind::Unauthorized,
                    "Session tool requires an authenticated account",
                ));
            }
            SessionToolAccountBinding::LocalOnly => caller_uid.to_string(),
        };
        // Fail closed on account mismatch in both local and connected modes until Rust
        // `McpDispatcher` implements per-tool delegated cloud machine access verification.
        if trimmed_uid != verified_account_id {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "Session tool caller does not match active Turn user",
            ));
        }

        Ok(SessionToolInvocationContext {
            workspace_id: workspace_id.clone(),
            session_id: session_id.clone(),
            machine_id: self.deps.machine_id.clone(),
            turn_id: (!turn_id.trim().is_empty()).then_some(TurnId(turn_id)),
            requester_user_id: UserId(trimmed_uid.to_string()),
            workdir,
            fallback_workdir: self.deps.default_cwd.clone(),
        })
    }

    pub(crate) async fn resolve_session_tool_account_binding_async(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<SessionToolAccountBinding> {
        if lody_ports::is_local_workspace_id(&workspace_id.0) {
            return Ok(SessionToolAccountBinding::LocalOnly);
        }
        let Some(backend) = &self.deps.backend else {
            return Ok(SessionToolAccountBinding::LocalOnly);
        };
        if backend.control_plane().has_authenticated_session() == Some(false) {
            return Ok(SessionToolAccountBinding::Unauthenticated);
        }
        let backend_owned = Arc::clone(backend);
        let auth_uid = tokio::task::spawn_blocking(move || {
            backend_owned.control_plane().authenticated_user_id()
        })
        .await
        .map_err(|e| {
            PortError::from_source(
                PortErrorKind::Internal,
                "session tool account resolution task failed",
                e,
            )
        })??;
        let Some(uid) = auth_uid
            .map(|u| u.0.trim().to_string())
            .filter(|u| !u.is_empty() && u != "local-host" && !u.starts_with("local:"))
        else {
            return Ok(SessionToolAccountBinding::Unauthenticated);
        };
        Ok(SessionToolAccountBinding::Authenticated(UserId(uid)))
    }

    pub(crate) fn resolve_session_tool_account_binding_sync(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<SessionToolAccountBinding> {
        crate::invocation_context::block_on_runtime(
            self,
            self.resolve_session_tool_account_binding_async(workspace_id),
        )
    }

    pub(crate) fn resolve_session_tool_invocation_context_sync(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
    ) -> PortResult<SessionToolInvocationContext> {
        crate::invocation_context::block_on_runtime(
            self,
            self.resolve_session_tool_invocation_context_async(caller, workspace_id, session_id),
        )
    }
}
