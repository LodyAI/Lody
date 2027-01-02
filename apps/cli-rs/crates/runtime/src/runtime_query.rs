use crate::mcp_session_read::TranscriptQuery;
use crate::*;

impl DaemonRuntime {
    pub async fn query_async(
        &self,
        caller: &VerifiedPrincipal,
        query: AppQuery,
    ) -> PortResult<AppResponse> {
        enforce_query_policy(caller, &query)?;

        match query {
            AppQuery::GetSessionStatuses {
                workspace_id,
                session_ids,
            } => {
                let now_ms = self.deps.clock.now_epoch_ms().as_u64();
                let mut statuses = Vec::with_capacity(session_ids.len());
                for sid in session_ids {
                    if let Some(handle) = self.session_handle(&workspace_id, &sid)
                        && let Ok((phase, live_out_of_turn)) = handle.inspect_status(now_ms).await
                    {
                        let (exec_state, phase_str, active_turn_id) = match phase {
                            SessionPhase::Idle { .. } if live_out_of_turn => {
                                ("busy", "running", None)
                            }
                            SessionPhase::Idle { .. } => ("idle", "idle", None),
                            SessionPhase::Preparing { invocation, .. } => {
                                ("busy", "initializing", Some(TurnId(invocation.turn_id)))
                            }
                            SessionPhase::Running(running) => {
                                let p = if running.pending_permissions.is_empty() {
                                    "running"
                                } else {
                                    "waiting_permission"
                                };
                                ("busy", p, Some(TurnId(running.invocation.turn_id)))
                            }
                            SessionPhase::Settling { invocation, .. } => {
                                ("busy", "settling", Some(TurnId(invocation.turn_id)))
                            }
                            SessionPhase::Archived => ("idle", "archived", None),
                        };
                        statuses.push(SessionRuntimeStatus {
                            session_id: sid,
                            execution_state: exec_state.to_string(),
                            phase: phase_str.to_string(),
                            active_turn_id,
                        });
                    } else if let Some(runner) = &self.loro_runner {
                        let live = runner.live_status(&workspace_id, &sid.0, false);
                        let (exec_state, phase_str) = match live.state.as_str() {
                            "initializing" => ("busy", "initializing"),
                            "running" => ("busy", "running"),
                            "waiting" => ("busy", "waiting_permission"),
                            "settling" => ("busy", "settling"),
                            _ if runner.is_session_archived(&workspace_id, &sid.0) => {
                                ("idle", "archived")
                            }
                            _ => ("idle", "idle"),
                        };
                        statuses.push(SessionRuntimeStatus {
                            session_id: sid,
                            execution_state: exec_state.to_string(),
                            phase: phase_str.to_string(),
                            active_turn_id: None,
                        });
                    } else {
                        statuses.push(SessionRuntimeStatus {
                            session_id: sid,
                            execution_state: "idle".to_string(),
                            phase: "idle".to_string(),
                            active_turn_id: None,
                        });
                    }
                }
                Ok(AppResponse::SessionStatuses { statuses })
            }
            AppQuery::McpListSessions {
                workspace_id,
                params,
            } => self.mcp_list_sessions(caller, workspace_id, params).await,
            AppQuery::McpGetSessionStatuses {
                workspace_id,
                session_ids,
            } => {
                self.mcp_get_session_statuses(caller, workspace_id, session_ids)
                    .await
            }
            AppQuery::CliSessionHistory {
                workspace_id,
                session_id,
                window,
            } => {
                self.read_session_history(
                    caller,
                    workspace_id,
                    TranscriptQuery::Cli(session_id, window),
                )
                .await
            }
            AppQuery::McpGetSessionHistory {
                workspace_id,
                params,
            } => {
                self.read_session_history(caller, workspace_id, TranscriptQuery::Mcp(params))
                    .await
            }
            AppQuery::McpListSessionQueue {
                workspace_id,
                invoking_session_id,
                session_id,
            } => {
                self.mcp_list_session_queue(caller, workspace_id, invoking_session_id, session_id)
                    .await
            }
            AppQuery::McpCatalog {
                workspace_id,
                params,
            } => self.mcp_catalog(caller, workspace_id, params).await,
            AppQuery::McpOperationGet { req } => self.mcp_operation_get(caller, req).await,
            AppQuery::McpOperationList { req } => self.mcp_operation_list(caller, req).await,
            AppQuery::McpSessionCreateOptions { req } => {
                self.mcp_session_create_options(caller, req).await
            }
            AppQuery::ListSchedules {
                workspace_id,
                invoking_session_id,
                filter_query,
                limit,
                offset,
            } => {
                let _author = self
                    .authorize_schedule_caller(caller, &workspace_id, invoking_session_id.as_ref())
                    .await?;
                let result = self.deps.schedule_repo.list_schedule_page(
                    &workspace_id,
                    filter_query.as_deref(),
                    limit,
                    offset,
                )?;
                Ok(AppResponse::SchedulesListed { result })
            }
            AppQuery::GetSchedule {
                workspace_id,
                invoking_session_id,
                schedule_id,
            } => {
                let _author = self
                    .authorize_schedule_caller(caller, &workspace_id, invoking_session_id.as_ref())
                    .await?;
                let valid_id = validate_schedule_identifier("scheduleId", &schedule_id)?;
                let schedule = self
                    .deps
                    .schedule_repo
                    .get_schedule(&workspace_id, &valid_id)?;
                Ok(AppResponse::ScheduleRead { schedule })
            }
            AppQuery::AutomationSettings {
                workspace_id,
                invoking_session_id,
                target_session_id,
            } => {
                let (_, sid_opt) = self
                    .authorize_automation_context(
                        caller,
                        &workspace_id,
                        invoking_session_id.as_ref(),
                        target_session_id.as_ref(),
                        true,
                    )
                    .await?;
                let session_id = sid_opt.ok_or_else(|| {
                    lody_telemetry::tracing::error!("require_target returned no session_id");
                    PortError::new(PortErrorKind::Internal, "missing_target_session_id")
                })?;
                let scope = AutomationWorkspaceScope {
                    machine_id: self.deps.machine_id.clone(),
                    workspace_id,
                };
                let deps = Arc::clone(&self.deps);
                let payload = tokio::task::spawn_blocking(move || {
                    deps.automation_store
                        .read_session_settings(&scope, &session_id)
                })
                .await
                .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??;
                Ok(AppResponse::AutomationResult { payload })
            }
            AppQuery::AutomationList {
                workspace_id,
                invoking_session_id,
                target_session_id,
            } => {
                let (principal_uid, sid_opt) = self
                    .authorize_automation_context(
                        caller,
                        &workspace_id,
                        invoking_session_id.as_ref(),
                        target_session_id.as_ref(),
                        false,
                    )
                    .await?;
                let scope = AutomationWorkspaceScope {
                    machine_id: self.deps.machine_id.clone(),
                    workspace_id,
                };
                let rt = self.clone();
                let items = tokio::task::spawn_blocking(move || -> PortResult<Vec<Value>> {
                    let owner_filter = sid_opt.is_none().then_some(&principal_uid);
                    let waits = rt.deps.automation_store.list_waits(
                        &scope,
                        owner_filter,
                        sid_opt.as_ref(),
                    )?;
                    let mut items = Vec::with_capacity(waits.len());
                    for w in &waits {
                        items.push(rt.public_wait_json(&scope, w)?);
                    }
                    Ok(items)
                })
                .await
                .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??;
                Ok(AppResponse::AutomationResult {
                    payload: Value::Array(items),
                })
            }
            AppQuery::AutomationShow {
                workspace_id,
                invoking_session_id: _,
                item_id,
            } => {
                let principal_uid = self.resolve_session_dispatch_requester(caller).await?;
                let scope = AutomationWorkspaceScope {
                    machine_id: self.deps.machine_id.clone(),
                    workspace_id: workspace_id.clone(),
                };
                let deps = Arc::clone(&self.deps);
                let scope_lookup = scope.clone();
                let Some(wait) = tokio::task::spawn_blocking(move || {
                    deps.automation_store.get_wait(&scope_lookup, &item_id)
                })
                .await
                .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??
                else {
                    return Err(PortError::new(
                        PortErrorKind::NotFound,
                        "AUTOMATION_NOT_FOUND",
                    ));
                };
                if wait.owner_machine_id != self.deps.machine_id {
                    return Err(PortError::new(
                        PortErrorKind::NotFound,
                        "AUTOMATION_NOT_FOUND",
                    ));
                }
                self.verify_owned_automation_session(
                    &workspace_id,
                    &wait.session_id,
                    &principal_uid,
                )
                .await?;
                let rt = self.clone();
                let payload =
                    tokio::task::spawn_blocking(move || rt.public_wait_json(&scope, &wait))
                        .await
                        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??;
                Ok(AppResponse::AutomationResult { payload })
            }
            AppQuery::AutomationActivities {
                workspace_id,
                invoking_session_id,
                target_session_id,
                limit,
                before,
            } => {
                let (principal_uid, sid_opt) = self
                    .authorize_automation_context(
                        caller,
                        &workspace_id,
                        invoking_session_id.as_ref(),
                        target_session_id.as_ref(),
                        false,
                    )
                    .await?;
                let scope = AutomationWorkspaceScope {
                    machine_id: self.deps.machine_id.clone(),
                    workspace_id,
                };
                let deps = Arc::clone(&self.deps);
                let page = tokio::task::spawn_blocking(move || {
                    let owner_filter = sid_opt.is_none().then_some(&principal_uid);
                    deps.automation_store.list_activities(
                        &scope,
                        owner_filter,
                        sid_opt.as_ref(),
                        limit,
                        before.as_ref(),
                    )
                })
                .await
                .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??;
                let payload = serde_json::to_value(&page)
                    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
                Ok(AppResponse::AutomationResult { payload })
            }
            AppQuery::ListWorktreeFiles {
                workspace_id,
                repo_key,
                session_id,
                max_files,
            } => {
                let wt_root = match self.session_handle(&workspace_id, &session_id) {
                    Some(h) => match h.inspect_workdir().await {
                        Ok(Some(dir)) => dir,
                        _ => self
                            .deps
                            .worktree
                            .resolve_session_worktree_path(&repo_key, &session_id)?,
                    },
                    None => self
                        .deps
                        .worktree
                        .resolve_session_worktree_path(&repo_key, &session_id)?,
                };
                let res = self.deps.worktree.list_project_files(&wt_root, max_files)?;
                Ok(AppResponse::ProjectFilesListed(res))
            }
            AppQuery::ReadWorktreeFile {
                workspace_id,
                repo_key,
                session_id,
                relative_path,
                max_bytes,
            } => {
                let wt_root_opt = match self.session_handle(&workspace_id, &session_id) {
                    Some(h) => match h.inspect_workdir().await {
                        Ok(Some(dir)) => Some(dir),
                        _ => self
                            .deps
                            .worktree
                            .resolve_session_worktree_path(&repo_key, &session_id)
                            .ok(),
                    },
                    None => self
                        .deps
                        .worktree
                        .resolve_session_worktree_path(&repo_key, &session_id)
                        .ok(),
                };
                let file = match wt_root_opt {
                    Some(wt_root) => self.deps.worktree.read_project_file(
                        &wt_root,
                        &relative_path,
                        max_bytes,
                        false,
                    )?,
                    None => None,
                };
                Ok(AppResponse::ProjectFileRead { file })
            }
            other @ (AppQuery::DaemonStatus
            | AppQuery::MachineIdentity
            | AppQuery::ListAttachedWorkspaces
            | AppQuery::ListTerminals { .. }
            | AppQuery::ListPreviewCandidates { .. }) => self.query_sync(caller, other),
            other => {
                let rt = self.clone();
                let caller = caller.clone();
                tokio::task::spawn_blocking(move || rt.query_sync(&caller, other))
                    .await
                    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?
            }
        }
    }
}
