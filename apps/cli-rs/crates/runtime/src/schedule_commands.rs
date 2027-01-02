use crate::DaemonRuntime;
use crate::ts_schedule_sync_gate::{
    TsWorkspaceExecutionGate, evaluate_ts_workspace_gate, handle_schedule_room_changed,
    is_ts_schedule_doc_synced_for_runtime, verify_connected_schedule_member_access,
};
use lody_app::AppResponse;
use lody_kernel::{KernelScheduleTrigger, validate_trigger};
use lody_ports::{
    DataPlaneRoom, LocalProjectId, LoroSessionDocMutation, PortError, PortErrorKind, PortResult,
    ScheduleDefinitionView, ScheduleEditExpectation, ScheduleProposalInput,
    ScheduleProposalOutcome, SessionId, VerifiedPrincipal, WorkspaceId, WorkspaceSecurityMode,
    validate_schedule_identifier, validate_schedule_prompt, validate_schedule_rule,
    validate_schedule_title,
};
use serde_json::{Map, Value, json};

pub(crate) fn ensure_human_schedule_action(
    caller: &VerifiedPrincipal,
    invoking_session_id: Option<&SessionId>,
) -> PortResult<()> {
    if matches!(caller, VerifiedPrincipal::AgentSession { .. }) || invoking_session_id.is_some() {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "Schedule enablement requires a human action",
        ));
    }
    if !caller.has_local_host_authority() {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "Schedule enablement requires a local host principal",
        ));
    }
    Ok(())
}

fn validate_draft_trigger(draft: &Value) -> PortResult<()> {
    let Some(trigger_val) = draft.get("trigger") else {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "draft.trigger is required",
        ));
    };
    let parsed: KernelScheduleTrigger =
        serde_json::from_value(trigger_val.clone()).map_err(|e| {
            PortError::new(
                PortErrorKind::InvalidInput,
                format!("invalid schedule trigger: {e}"),
            )
        })?;
    validate_trigger(&parsed).map_err(|e| PortError::new(PortErrorKind::InvalidInput, e))
}

fn draft_local_project_id(draft: &Value) -> Option<LocalProjectId> {
    let project = draft.get("project")?.as_object()?;
    if project.get("kind").and_then(Value::as_str) != Some("local") {
        return None;
    }
    project
        .get("localProjectId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| LocalProjectId(s.to_string()))
}

async fn verify_target_member_access(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
    target_machine_id: Option<&str>,
    author: &lody_app::UserId,
    local_project_id: Option<LocalProjectId>,
) -> PortResult<()> {
    if let Some(mid) = target_machine_id
        && crate::ts_schedule_cloud_wake::is_cloud_target_machine_for_runtime(
            runtime,
            workspace_id,
            mid,
        )
    {
        return crate::ts_schedule_cloud_wake::verify_cloud_requester_access(
            runtime,
            workspace_id,
            mid,
            author,
            local_project_id,
        )
        .await;
    }
    if !verify_connected_schedule_member_access(runtime, workspace_id, author, local_project_id)
        .await
    {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "Schedules can run only for an authorized workspace member",
        ));
    }
    Ok(())
}

impl DaemonRuntime {
    /// A mobile acceptance uploads two rooms. The next turn can overtake either
    /// watch, so catch up a missing record before the repository validates the edit.
    pub(crate) async fn catch_up_schedule_for_edit(
        &self,
        workspace_id: &WorkspaceId,
        schedule_id: &str,
    ) -> PortResult<()> {
        let Some(remote) = self.remote_sync_handle_cloned() else {
            return Ok(());
        };
        if lody_ports::names_local_workspace(&workspace_id.0)
            || self
                .deps
                .schedule_repo
                .get_schedule(workspace_id, schedule_id)?
                .is_some()
            || self.is_schedule_tombstoned_in_registry(workspace_id, schedule_id)
        {
            return Ok(());
        }
        let Some(dp) = self
            .data_plane_slot
            .read()
            .clone()
            .or_else(|| self.data_plane.clone())
        else {
            return Ok(());
        };
        let ws = workspace_id.clone();
        let id = schedule_id.to_owned();
        tokio::task::spawn_blocking(move || {
            // The session read hook only follows session-* documents. Use the
            // engine's one-shot pull for both the registry and the definition.
            let pull = |room| {
                remote.sync_bundle_room_for_read_blocking(
                    &ws.0,
                    room,
                    crate::remote_read_sync::REMOTE_READ_SYNC_TIMEOUT_MS,
                )
            };
            let registry = DataPlaneRoom::FlockDoc {
                flock_doc_id: format!("{}:sr", ws.0),
            };
            pull(registry.clone())?;
            if dp
                .flock_get_value(&ws, &registry, &["tombstone", &id])?
                .is_none()
                && dp
                    .flock_get_value(&ws, &registry, &["schedule", &id])?
                    .is_some()
            {
                pull(DataPlaneRoom::Doc {
                    doc_id: format!("schedule-{id}"),
                })?;
            }
            Ok(())
        })
        .await
        .map_err(|err| PortError::new(PortErrorKind::Internal, err.to_string()))?
    }

    fn notify_schedule_rooms_updated(&self, workspace_id: &WorkspaceId, schedule_id: &str) {
        let registry = DataPlaneRoom::FlockDoc {
            flock_doc_id: format!("{}:sr", workspace_id.0),
        };
        handle_schedule_room_changed(self, workspace_id, &registry);
        if let Some(sink) = self.push_sink_slot.read().clone() {
            sink.notify_room_updated(&workspace_id.0, registry);
            sink.notify_room_updated(
                &workspace_id.0,
                DataPlaneRoom::Doc {
                    doc_id: format!("schedule-{schedule_id}"),
                },
            );
        }
    }

    fn schedule_row_local_project_id(
        &self,
        workspace_id: &WorkspaceId,
        schedule_id: &str,
    ) -> Option<LocalProjectId> {
        let dp = self
            .data_plane_slot
            .read()
            .clone()
            .or_else(|| self.data_plane.clone())?;
        let registry = DataPlaneRoom::FlockDoc {
            flock_doc_id: format!("{}:sr", workspace_id.0),
        };
        let row = dp
            .flock_get_value(workspace_id, &registry, &["schedule", schedule_id])
            .ok()
            .flatten()?;
        if row.get("projectKind").and_then(Value::as_str) != Some("local") {
            return None;
        }
        row.get("projectKey")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| LocalProjectId(s.to_string()))
    }

    fn is_schedule_tombstoned_in_registry(
        &self,
        workspace_id: &WorkspaceId,
        schedule_id: &str,
    ) -> bool {
        let Some(dp) = self
            .data_plane_slot
            .read()
            .clone()
            .or_else(|| self.data_plane.clone())
        else {
            return false;
        };
        let registry = DataPlaneRoom::FlockDoc {
            flock_doc_id: format!("{}:sr", workspace_id.0),
        };
        dp.flock_get_value(workspace_id, &registry, &["tombstone", schedule_id])
            .ok()
            .flatten()
            .is_some()
    }

    pub(crate) async fn handle_pause_schedule(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: WorkspaceId,
        invoking_session_id: Option<SessionId>,
        schedule_id: String,
        request_id: String,
    ) -> PortResult<AppResponse> {
        let valid_sched = validate_schedule_identifier("scheduleId", &schedule_id)?;
        let valid_req = validate_schedule_identifier("requestId", &request_id)?;
        crate::ts_schedule_cloud_wake::ensure_pause_allowed_for_cloud_target(
            self,
            &workspace_id,
            caller,
            invoking_session_id.as_ref(),
            &valid_sched,
        )?;
        let author = self
            .authorize_schedule_caller(caller, &workspace_id, invoking_session_id.as_ref())
            .await?;
        let target_machine_id = crate::ts_schedule_cloud_wake::read_schedule_machine_id(
            self,
            &workspace_id,
            &valid_sched,
        );
        if self.deps.backend.is_some() {
            match evaluate_ts_workspace_gate(self, &workspace_id) {
                TsWorkspaceExecutionGate::ConnectedSyncPending => {
                    return Err(PortError::new(
                        PortErrorKind::Unavailable,
                        "schedule registry is still syncing; wait for sync and retry",
                    ));
                }
                TsWorkspaceExecutionGate::ConnectedReady { .. }
                    if !is_ts_schedule_doc_synced_for_runtime(
                        self,
                        &workspace_id,
                        &valid_sched,
                    ) =>
                {
                    return Err(PortError::new(
                        PortErrorKind::Unavailable,
                        "schedule definition is still syncing and cannot be paused yet",
                    ));
                }
                TsWorkspaceExecutionGate::ConnectedReady { .. } => {
                    if let Some(mid) = target_machine_id.as_deref()
                        && crate::ts_schedule_cloud_wake::is_cloud_target_machine_for_runtime(
                            self,
                            &workspace_id,
                            mid,
                        )
                    {
                        let local_project_id =
                            self.schedule_row_local_project_id(&workspace_id, &valid_sched);
                        crate::ts_schedule_cloud_wake::verify_cloud_requester_access(
                            self,
                            &workspace_id,
                            mid,
                            &author,
                            local_project_id,
                        )
                        .await?;
                    }
                }
                TsWorkspaceExecutionGate::PureLocal { .. } | TsWorkspaceExecutionGate::Blocked => {}
            }
        }
        let alarm_guard = crate::ts_schedule_cloud_wake::prepare_cloud_pause_alarm(
            self,
            &workspace_id,
            &author,
            &valid_sched,
        )
        .await?;
        let changed = match self.deps.schedule_repo.pause_schedule(
            &workspace_id,
            invoking_session_id.as_ref(),
            &author,
            &valid_sched,
            &valid_req,
        ) {
            Ok(changed) => changed,
            Err(err) => {
                crate::ts_schedule_cloud_wake::rollback_cloud_alarms(
                    self,
                    &workspace_id,
                    &valid_sched,
                    alarm_guard,
                )
                .await;
                return Err(err);
            }
        };
        self.notify_schedule_rooms_updated(&workspace_id, &valid_sched);
        Ok(AppResponse::SchedulePaused {
            schedule_id: valid_sched,
            changed,
        })
    }

    pub(crate) async fn handle_create_schedule(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: WorkspaceId,
        invoking_session_id: Option<SessionId>,
        schedule_id: String,
        request_id: String,
        draft: Value,
    ) -> PortResult<AppResponse> {
        ensure_human_schedule_action(caller, invoking_session_id.as_ref())?;
        let author = self
            .authorize_schedule_caller(caller, &workspace_id, None)
            .await?;
        let valid_sched = validate_schedule_identifier("scheduleId", &schedule_id)?;
        let valid_req = validate_schedule_identifier("requestId", &request_id)?;
        validate_draft_trigger(&draft)?;
        if matches!(
            self.resolve_workspace_mode(&workspace_id),
            Ok(WorkspaceSecurityMode::Encrypted { .. } | WorkspaceSecurityMode::Unknown)
        ) {
            return Err(PortError::capability_unavailable(
                "e2eeScheduleAuthorization",
            ));
        }
        match evaluate_ts_workspace_gate(self, &workspace_id) {
            TsWorkspaceExecutionGate::PureLocal { owner_user_id } => {
                if owner_user_id != author.0 {
                    return Err(PortError::new(
                        PortErrorKind::Forbidden,
                        "Schedules can run only on a machine owned by the creator",
                    ));
                }
            }
            TsWorkspaceExecutionGate::ConnectedReady {
                auth_user_id,
                is_service_principal,
                ..
            } => {
                if is_service_principal {
                    return Err(PortError::new(
                        PortErrorKind::Forbidden,
                        "Schedules must belong to a workspace member",
                    ));
                }
                if auth_user_id != author.0 {
                    return Err(PortError::new(
                        PortErrorKind::Forbidden,
                        "Schedules can run only on a machine owned by the creator",
                    ));
                }
                let target_machine_id =
                    crate::ts_schedule_cloud_wake::extract_draft_machine_id(&draft);
                verify_target_member_access(
                    self,
                    &workspace_id,
                    target_machine_id.as_deref(),
                    &author,
                    draft_local_project_id(&draft),
                )
                .await?;
            }
            TsWorkspaceExecutionGate::ConnectedSyncPending => {
                return Err(PortError::new(
                    PortErrorKind::Unavailable,
                    "schedule registry is still syncing; wait for sync and retry",
                ));
            }
            TsWorkspaceExecutionGate::Blocked => {
                return Err(PortError::new(
                    PortErrorKind::Unavailable,
                    "creating TS schedules is unavailable in this workspace",
                ));
            }
        }
        self.deps.schedule_repo.validate_schedule_draft(
            &workspace_id,
            &author,
            &valid_sched,
            &draft,
        )?;
        if self.is_schedule_tombstoned_in_registry(&workspace_id, &valid_sched) {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "Schedule was deleted",
            ));
        }
        let now_ms = i64::try_from(self.deps.clock.now_server_epoch_ms().as_u64()).unwrap_or(0);
        let alarm_guard = if crate::ts_schedule_cloud_wake::schedule_exists_in_store(
            self,
            &workspace_id,
            &valid_sched,
        ) {
            crate::ts_schedule_cloud_wake::CloudAlarmSyncGuard::default()
        } else {
            crate::ts_schedule_cloud_wake::prepare_cloud_create_alarm(
                self,
                &workspace_id,
                &valid_sched,
                &draft,
                now_ms,
            )
            .await?
        };
        if let Err(err) = self.deps.schedule_repo.create_schedule(
            &workspace_id,
            &author,
            &valid_sched,
            &valid_req,
            &draft,
        ) {
            crate::ts_schedule_cloud_wake::rollback_cloud_alarms(
                self,
                &workspace_id,
                &valid_sched,
                alarm_guard,
            )
            .await;
            return Err(err);
        }
        self.notify_schedule_rooms_updated(&workspace_id, &valid_sched);
        Ok(AppResponse::ScheduleMutated {
            schedule_id: valid_sched,
        })
    }

    /// Reads a full schedule definition strictly for the verified local human owner.
    pub async fn get_local_schedule_definition(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: WorkspaceId,
        schedule_id: String,
    ) -> PortResult<Option<ScheduleDefinitionView>> {
        ensure_human_schedule_action(caller, None)?;
        let author = self
            .authorize_schedule_caller(caller, &workspace_id, None)
            .await?;
        let valid_sched = validate_schedule_identifier("scheduleId", &schedule_id)?;
        let Some(view) = self
            .deps
            .schedule_repo
            .get_schedule_definition(&workspace_id, &valid_sched)?
        else {
            return Ok(None);
        };
        if view.record.workspace_id != workspace_id
            || view.record.author_user_id != author
            || view.record.machine_id != self.deps.machine_id
        {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "only the Schedule owner on this machine can read its definition",
            ));
        }
        Ok(Some(view))
    }

    /// Edits a local schedule strictly for the verified local human owner under
    /// an immutable version precondition (replay checked before version match).
    pub async fn edit_local_schedule_expected(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: WorkspaceId,
        schedule_id: String,
        request_id: String,
        draft: Value,
        expected: ScheduleEditExpectation,
    ) -> PortResult<AppResponse> {
        ensure_human_schedule_action(caller, None)?;
        let draft_machine = draft
            .get("machineId")
            .and_then(Value::as_str)
            .map(str::trim);
        if draft_machine != Some(self.deps.machine_id.0.as_str()) {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "local schedule edits require the local machine target",
            ));
        }
        self.handle_edit_schedule_inner(
            caller,
            workspace_id,
            None,
            schedule_id,
            request_id,
            draft,
            Some(expected),
        )
        .await
    }

    pub(crate) async fn handle_edit_schedule(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: WorkspaceId,
        invoking_session_id: Option<SessionId>,
        schedule_id: String,
        request_id: String,
        draft: Value,
    ) -> PortResult<AppResponse> {
        self.handle_edit_schedule_inner(
            caller,
            workspace_id,
            invoking_session_id,
            schedule_id,
            request_id,
            draft,
            None,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    async fn handle_edit_schedule_inner(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: WorkspaceId,
        invoking_session_id: Option<SessionId>,
        schedule_id: String,
        request_id: String,
        draft: Value,
        expected: Option<ScheduleEditExpectation>,
    ) -> PortResult<AppResponse> {
        ensure_human_schedule_action(caller, invoking_session_id.as_ref())?;
        let author = self
            .authorize_schedule_caller(caller, &workspace_id, None)
            .await?;
        let valid_sched = validate_schedule_identifier("scheduleId", &schedule_id)?;
        let valid_req = validate_schedule_identifier("requestId", &request_id)?;
        validate_draft_trigger(&draft)?;
        if matches!(
            self.resolve_workspace_mode(&workspace_id),
            Ok(WorkspaceSecurityMode::Encrypted { .. } | WorkspaceSecurityMode::Unknown)
        ) {
            return Err(PortError::capability_unavailable(
                "e2eeScheduleAuthorization",
            ));
        }
        if self.deps.backend.is_some() {
            match evaluate_ts_workspace_gate(self, &workspace_id) {
                TsWorkspaceExecutionGate::ConnectedReady {
                    auth_user_id,
                    is_service_principal,
                    ..
                } => {
                    if !is_ts_schedule_doc_synced_for_runtime(self, &workspace_id, &valid_sched) {
                        return Err(PortError::new(
                            PortErrorKind::Unavailable,
                            "schedule definition is still syncing and cannot be edited yet",
                        ));
                    }
                    if is_service_principal {
                        return Err(PortError::new(
                            PortErrorKind::Forbidden,
                            "Schedules must belong to a workspace member",
                        ));
                    }
                    if auth_user_id != author.0 {
                        return Err(PortError::new(
                            PortErrorKind::Forbidden,
                            "Schedules can run only on a machine owned by the creator",
                        ));
                    }
                    let target_machine_id =
                        crate::ts_schedule_cloud_wake::extract_draft_machine_id(&draft);
                    verify_target_member_access(
                        self,
                        &workspace_id,
                        target_machine_id.as_deref(),
                        &author,
                        draft_local_project_id(&draft),
                    )
                    .await?;
                }
                TsWorkspaceExecutionGate::ConnectedSyncPending => {
                    return Err(PortError::new(
                        PortErrorKind::Unavailable,
                        "schedule registry is still syncing; wait for sync and retry",
                    ));
                }
                TsWorkspaceExecutionGate::PureLocal { .. } | TsWorkspaceExecutionGate::Blocked => {
                    return Err(PortError::new(
                        PortErrorKind::Unavailable,
                        "editing TS schedules is unavailable in this workspace",
                    ));
                }
            }
        }
        self.deps.schedule_repo.validate_schedule_draft(
            &workspace_id,
            &author,
            &valid_sched,
            &draft,
        )?;
        let now_ms = i64::try_from(self.deps.clock.now_server_epoch_ms().as_u64()).unwrap_or(0);
        let alarm_guard = crate::ts_schedule_cloud_wake::prepare_cloud_edit_alarm(
            self,
            &workspace_id,
            &author,
            &valid_sched,
            &draft,
            now_ms,
        )
        .await?;
        let edit_result = match expected.as_ref() {
            Some(exp) => self.deps.schedule_repo.edit_schedule_expected(
                &workspace_id,
                &author,
                &valid_sched,
                &valid_req,
                &draft,
                exp,
            ),
            None => self.deps.schedule_repo.edit_schedule(
                &workspace_id,
                &author,
                &valid_sched,
                &valid_req,
                &draft,
            ),
        };
        if let Err(err) = edit_result {
            crate::ts_schedule_cloud_wake::rollback_cloud_alarms(
                self,
                &workspace_id,
                &valid_sched,
                alarm_guard,
            )
            .await;
            return Err(err);
        }
        self.notify_schedule_rooms_updated(&workspace_id, &valid_sched);
        Ok(AppResponse::ScheduleMutated {
            schedule_id: valid_sched,
        })
    }

    pub(crate) async fn handle_resume_schedule(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: WorkspaceId,
        invoking_session_id: Option<SessionId>,
        schedule_id: String,
        request_id: String,
    ) -> PortResult<AppResponse> {
        ensure_human_schedule_action(caller, invoking_session_id.as_ref())?;
        let author = self
            .authorize_schedule_caller(caller, &workspace_id, None)
            .await?;
        let valid_sched = validate_schedule_identifier("scheduleId", &schedule_id)?;
        let valid_req = validate_schedule_identifier("requestId", &request_id)?;
        if matches!(
            self.resolve_workspace_mode(&workspace_id),
            Ok(WorkspaceSecurityMode::Encrypted { .. } | WorkspaceSecurityMode::Unknown)
        ) {
            return Err(PortError::capability_unavailable(
                "e2eeScheduleAuthorization",
            ));
        }
        match evaluate_ts_workspace_gate(self, &workspace_id) {
            TsWorkspaceExecutionGate::PureLocal { owner_user_id } => {
                if owner_user_id != author.0 {
                    if let Some(existing) = self
                        .deps
                        .schedule_repo
                        .get_schedule(&workspace_id, &valid_sched)?
                        && existing.author_user_id != author
                    {
                        return Err(PortError::new(
                            PortErrorKind::Forbidden,
                            "only the Schedule owner can resume it",
                        ));
                    }
                    return Err(PortError::new(
                        PortErrorKind::Forbidden,
                        "Schedules can run only on a machine owned by the creator",
                    ));
                }
            }
            TsWorkspaceExecutionGate::ConnectedReady {
                auth_user_id,
                is_service_principal,
                ..
            } => {
                if !is_ts_schedule_doc_synced_for_runtime(self, &workspace_id, &valid_sched) {
                    return Err(PortError::new(
                        PortErrorKind::Unavailable,
                        "schedule definition is still syncing and cannot be resumed yet",
                    ));
                }
                if is_service_principal {
                    return Err(PortError::new(
                        PortErrorKind::Forbidden,
                        "Schedules must belong to a workspace member",
                    ));
                }
                if let Some(existing) = self
                    .deps
                    .schedule_repo
                    .get_schedule(&workspace_id, &valid_sched)?
                    && existing.author_user_id != author
                {
                    return Err(PortError::new(
                        PortErrorKind::Forbidden,
                        "only the Schedule owner can resume it",
                    ));
                }
                if auth_user_id != author.0 {
                    return Err(PortError::new(
                        PortErrorKind::Forbidden,
                        "Schedules can run only on a machine owned by the creator",
                    ));
                }
                let local_project_id =
                    self.schedule_row_local_project_id(&workspace_id, &valid_sched);
                let target_machine_id = crate::ts_schedule_cloud_wake::read_schedule_machine_id(
                    self,
                    &workspace_id,
                    &valid_sched,
                );
                verify_target_member_access(
                    self,
                    &workspace_id,
                    target_machine_id.as_deref(),
                    &author,
                    local_project_id,
                )
                .await?;
            }
            TsWorkspaceExecutionGate::ConnectedSyncPending => {
                return Err(PortError::new(
                    PortErrorKind::Unavailable,
                    "schedule registry is still syncing; wait for sync and retry",
                ));
            }
            TsWorkspaceExecutionGate::Blocked => {
                if let Some(existing) = self
                    .deps
                    .schedule_repo
                    .get_schedule(&workspace_id, &valid_sched)?
                    && existing.author_user_id != author
                {
                    return Err(PortError::new(
                        PortErrorKind::Forbidden,
                        "only the Schedule owner can resume it",
                    ));
                }
                return Err(PortError::new(
                    PortErrorKind::Unavailable,
                    "resuming TS schedules is unavailable in this workspace",
                ));
            }
        }
        let now_ms = i64::try_from(self.deps.clock.now_server_epoch_ms().as_u64()).unwrap_or(0);
        let alarm_guard = crate::ts_schedule_cloud_wake::prepare_cloud_resume_alarm(
            self,
            &workspace_id,
            &author,
            &valid_sched,
            now_ms,
        )
        .await?;
        let _changed = match self.deps.schedule_repo.resume_schedule(
            &workspace_id,
            &author,
            &valid_sched,
            &valid_req,
        ) {
            Ok(changed) => changed,
            Err(err) => {
                crate::ts_schedule_cloud_wake::rollback_cloud_alarms(
                    self,
                    &workspace_id,
                    &valid_sched,
                    alarm_guard,
                )
                .await;
                return Err(err);
            }
        };
        self.notify_schedule_rooms_updated(&workspace_id, &valid_sched);
        Ok(AppResponse::ScheduleMutated {
            schedule_id: valid_sched,
        })
    }

    pub(crate) async fn handle_delete_schedule(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: WorkspaceId,
        invoking_session_id: Option<SessionId>,
        schedule_id: String,
    ) -> PortResult<AppResponse> {
        ensure_human_schedule_action(caller, invoking_session_id.as_ref())?;
        let author = self
            .authorize_schedule_caller(caller, &workspace_id, None)
            .await?;
        let valid_sched = validate_schedule_identifier("scheduleId", &schedule_id)?;
        if self.deps.backend.is_some() {
            if matches!(
                self.resolve_workspace_mode(&workspace_id),
                Ok(WorkspaceSecurityMode::Encrypted { .. } | WorkspaceSecurityMode::Unknown)
            ) {
                return Err(PortError::capability_unavailable(
                    "e2eeScheduleAuthorization",
                ));
            }
            match evaluate_ts_workspace_gate(self, &workspace_id) {
                TsWorkspaceExecutionGate::ConnectedReady {
                    auth_user_id,
                    is_service_principal,
                    encrypted_genesis_hex,
                } => {
                    if encrypted_genesis_hex.is_some() {
                        return Err(PortError::capability_unavailable(
                            "e2eeScheduleAuthorization",
                        ));
                    }
                    if !self.is_schedule_tombstoned_in_registry(&workspace_id, &valid_sched)
                        && !is_ts_schedule_doc_synced_for_runtime(self, &workspace_id, &valid_sched)
                    {
                        return Err(PortError::new(
                            PortErrorKind::Unavailable,
                            "schedule definition is still syncing and cannot be deleted yet",
                        ));
                    }
                    if !is_service_principal
                        && auth_user_id == author.0
                        && let Some(mid) = crate::ts_schedule_cloud_wake::read_schedule_machine_id(
                            self,
                            &workspace_id,
                            &valid_sched,
                        )
                        && crate::ts_schedule_cloud_wake::is_cloud_target_machine_for_runtime(
                            self,
                            &workspace_id,
                            &mid,
                        )
                    {
                        let local_project_id =
                            self.schedule_row_local_project_id(&workspace_id, &valid_sched);
                        crate::ts_schedule_cloud_wake::verify_cloud_requester_access(
                            self,
                            &workspace_id,
                            &mid,
                            &author,
                            local_project_id,
                        )
                        .await?;
                    }
                }
                TsWorkspaceExecutionGate::ConnectedSyncPending => {
                    return Err(PortError::new(
                        PortErrorKind::Unavailable,
                        "schedule registry is still syncing; wait for sync and retry",
                    ));
                }
                TsWorkspaceExecutionGate::PureLocal { .. } | TsWorkspaceExecutionGate::Blocked => {
                    return Err(PortError::new(
                        PortErrorKind::Unavailable,
                        "deleting TS schedules is unavailable in this workspace",
                    ));
                }
            }
        }
        let alarm_guard = crate::ts_schedule_cloud_wake::prepare_cloud_delete_alarm(
            self,
            &workspace_id,
            &author,
            &valid_sched,
        )
        .await?;
        if let Err(err) =
            self.deps
                .schedule_repo
                .delete_schedule(&workspace_id, &author, &valid_sched)
        {
            crate::ts_schedule_cloud_wake::rollback_cloud_alarms(
                self,
                &workspace_id,
                &valid_sched,
                alarm_guard,
            )
            .await;
            return Err(err);
        }
        self.notify_schedule_rooms_updated(&workspace_id, &valid_sched);
        Ok(AppResponse::ScheduleMutated {
            schedule_id: valid_sched,
        })
    }

    pub(crate) async fn handle_run_schedule(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: WorkspaceId,
        invoking_session_id: Option<SessionId>,
        schedule_id: String,
        manual_run_id: String,
    ) -> PortResult<AppResponse> {
        ensure_human_schedule_action(caller, invoking_session_id.as_ref())?;
        let author = self
            .authorize_schedule_caller(caller, &workspace_id, None)
            .await?;
        let valid_sched = validate_schedule_identifier("scheduleId", &schedule_id)?;
        let valid_req = validate_schedule_identifier("requestId", &manual_run_id)?;
        if matches!(
            self.resolve_workspace_mode(&workspace_id),
            Ok(WorkspaceSecurityMode::Encrypted { .. } | WorkspaceSecurityMode::Unknown)
        ) {
            return Err(PortError::capability_unavailable(
                "e2eeScheduleAuthorization",
            ));
        }
        match evaluate_ts_workspace_gate(self, &workspace_id) {
            TsWorkspaceExecutionGate::PureLocal { owner_user_id } => {
                if let Some(existing) = self.deps.schedule_repo.get_ts_executable_schedule_for_run(
                    &workspace_id,
                    &valid_sched,
                    true,
                )? && existing.record.author_user_id != author
                {
                    return Err(PortError::new(
                        PortErrorKind::Forbidden,
                        "only the Schedule owner can run it",
                    ));
                }
                if owner_user_id != author.0 {
                    return Err(PortError::new(
                        PortErrorKind::Forbidden,
                        "Schedules can run only on a machine owned by the creator",
                    ));
                }
            }
            TsWorkspaceExecutionGate::ConnectedReady {
                auth_user_id,
                is_service_principal,
                ..
            } => {
                if !is_ts_schedule_doc_synced_for_runtime(self, &workspace_id, &valid_sched) {
                    return Err(PortError::new(
                        PortErrorKind::Unavailable,
                        "schedule definition is still syncing and cannot be run yet",
                    ));
                }
                if is_service_principal {
                    return Err(PortError::new(
                        PortErrorKind::Forbidden,
                        "Schedules must belong to a workspace member",
                    ));
                }
                if let Some(existing) = self.deps.schedule_repo.get_ts_executable_schedule_for_run(
                    &workspace_id,
                    &valid_sched,
                    true,
                )? && existing.record.author_user_id != author
                {
                    return Err(PortError::new(
                        PortErrorKind::Forbidden,
                        "only the Schedule owner can run it",
                    ));
                }
                if auth_user_id != author.0 {
                    return Err(PortError::new(
                        PortErrorKind::Forbidden,
                        "Schedules can run only on a machine owned by the creator",
                    ));
                }
                let local_project_id =
                    self.schedule_row_local_project_id(&workspace_id, &valid_sched);
                let target_machine_id = crate::ts_schedule_cloud_wake::read_schedule_machine_id(
                    self,
                    &workspace_id,
                    &valid_sched,
                );
                verify_target_member_access(
                    self,
                    &workspace_id,
                    target_machine_id.as_deref(),
                    &author,
                    local_project_id,
                )
                .await?;
            }
            TsWorkspaceExecutionGate::ConnectedSyncPending => {
                return Err(PortError::new(
                    PortErrorKind::Unavailable,
                    "schedule registry is still syncing; wait for sync and retry",
                ));
            }
            TsWorkspaceExecutionGate::Blocked => {
                return Err(PortError::new(
                    PortErrorKind::Unavailable,
                    "running TS schedules is unavailable in this workspace",
                ));
            }
        }
        self.deps
            .schedule_repo
            .request_run(&workspace_id, &author, &valid_sched, &valid_req)?;
        self.notify_schedule_rooms_updated(&workspace_id, &valid_sched);
        Ok(AppResponse::ScheduleMutated {
            schedule_id: valid_sched,
        })
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn handle_propose_schedule_with_options(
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
    ) -> PortResult<ScheduleProposalOutcome> {
        let author = self
            .authorize_schedule_caller(caller, workspace_id, Some(invoking_session_id))
            .await?;
        let valid_req = validate_schedule_identifier("requestId", &request_id)?;
        let valid_title = validate_schedule_title(&title)?;
        validate_schedule_prompt(&prompt_text)?;
        validate_proposal_rule(&rule)?;
        let normalized_destination = match destination {
            None | Some(Value::Null) => None,
            Some(raw) => Some(validate_proposal_destination(&raw)?),
        };
        let normalized_target = match target {
            None | Some(Value::Null) => None,
            Some(raw) => Some(validate_proposal_target(&raw)?),
        };

        let mut outcome = self
            .deps
            .schedule_repo
            .propose_schedule(&ScheduleProposalInput {
                workspace_id: workspace_id.clone(),
                invoking_session_id: invoking_session_id.clone(),
                author: author.clone(),
                request_id: valid_req.clone(),
                title: valid_title.clone(),
                prompt_text: prompt_text.clone(),
                rule: rule.clone(),
            })?;

        if (normalized_destination.is_some() || normalized_target.is_some())
            && let Some(dp) = self
                .data_plane_slot
                .read()
                .clone()
                .or_else(|| self.data_plane.clone())
        {
            let registry_room = DataPlaneRoom::FlockDoc {
                flock_doc_id: format!("{}:sr", workspace_id.0),
            };
            let existing = dp.flock_get_value(
                workspace_id,
                &registry_room,
                &["proposal", &outcome.proposal_id],
            )?;
            let mut card = match existing {
                Some(Value::Object(map)) => map,
                _ => {
                    let mut map = Map::new();
                    map.insert("kind".into(), json!("schedule_proposal"));
                    map.insert("proposalId".into(), json!(outcome.proposal_id));
                    map.insert("workspaceId".into(), json!(workspace_id.0));
                    map.insert("invokingSessionId".into(), json!(invoking_session_id.0));
                    map.insert("authorUserId".into(), json!(author.0));
                    map.insert("requestId".into(), json!(valid_req));
                    map.insert("title".into(), json!(valid_title));
                    map.insert("promptText".into(), json!(prompt_text));
                    map.insert("rule".into(), rule);
                    map.insert("status".into(), json!(outcome.status));
                    map
                }
            };
            let mut changed = false;
            if let Some(dest) = normalized_destination
                && !card.contains_key("destination")
            {
                card.insert("destination".into(), dest);
                changed = true;
            }
            if let Some(tgt) = normalized_target
                && !card.contains_key("target")
            {
                card.insert("target".into(), tgt);
                changed = true;
            }
            if changed {
                let card_val = Value::Object(card);
                dp.flock_put_batch(
                    workspace_id,
                    &registry_room,
                    &[(&["proposal", &outcome.proposal_id], &card_val)],
                )?;
                if let Some(sink) = self.push_sink_slot.read().clone() {
                    sink.notify_room_updated(&workspace_id.0, registry_room);
                }
            }
        }

        self.publish_schedule_proposal(workspace_id, invoking_session_id, &mut outcome)?;
        Ok(outcome)
    }

    pub(crate) fn publish_schedule_proposal(
        &self,
        ws: &WorkspaceId,
        sid: &SessionId,
        outcome: &mut ScheduleProposalOutcome,
    ) -> PortResult<()> {
        let Some(dp) = self
            .data_plane_slot
            .read()
            .clone()
            .or_else(|| self.data_plane.clone())
        else {
            return Ok(());
        };
        // A retry must publish the original proposal even after a partially completed write.
        let registry = DataPlaneRoom::FlockDoc {
            flock_doc_id: format!("{}:sr", ws.0),
        };
        let card = dp
            .flock_get_value(ws, &registry, &["proposal", &outcome.proposal_id])?
            .ok_or_else(|| {
                PortError::new(PortErrorKind::Unavailable, "missing schedule proposal")
            })?;
        let fields = dp
            .read_session_meta_fields_map(ws, &sid.0)?
            .unwrap_or_default();
        let roost = fields.get("historyBackend").and_then(Value::as_str) == Some("roost");
        let mut actor = json!({"kind": "agent"});
        if let Some(id) = fields
            .get("agentConfigId")
            .and_then(Value::as_str)
            .filter(|id| !id.is_empty())
        {
            actor["agentConfigId"] = json!(id);
        }
        let mut meta =
            json!({"proposalId": outcome.request_id, "title": card["title"], "proposedBy": actor});
        let name = if let Some(schedule_id) = &outcome.schedule_id {
            meta["scheduleId"] = json!(schedule_id);
            meta["baseActivityId"] = json!(card["baseActivityId"].as_str().unwrap_or_default());
            let mut patch = json!({});
            for (key, dest) in [
                ("title", "title"),
                ("promptText", "prompt"),
                ("rule", "rule"),
            ] {
                if let Some(value) = card["patch"].get(key).filter(|v| !v.is_null()) {
                    patch[dest] = value.clone();
                }
            }
            if let Some(rule) = patch.get_mut("rule") {
                normalize_proposal_rule(rule);
            }
            meta["patch"] = patch;
            "schedule_edit_proposal"
        } else {
            meta["prompt"] = card["promptText"].clone();
            meta["rule"] = card["rule"].clone();
            normalize_proposal_rule(&mut meta["rule"]);
            if let Some(dest) = card.get("destination") {
                meta["destination"] = dest.clone();
            }
            if let Some(mut target) = card.get("target").and_then(Value::as_object).cloned() {
                if let Some(project) = target.remove("projectId") {
                    target
                        .entry("project")
                        .or_insert_with(|| json!({"kind":"local","localProjectId":project}));
                }
                meta["target"] = Value::Object(target);
            }
            "schedule_proposal"
        };
        let notice_id = format!("{}-{}", name.replace('_', "-"), outcome.request_id);
        let existing = if roost {
            lody_telemetry::tracing::debug!(
                caller = "schedule_commands",
                "roost_read_raw_entries caller"
            );
            dp.roost_read_raw_entries(ws, &sid.0)?
                .into_iter()
                .find(|entry| entry["id"] == notice_id)
        } else {
            dp.read_loro_session_history_entry(ws, &sid.0, &notice_id)?
        };
        if let Some(existing) = existing {
            let current = &existing["items"][0]["meta"];
            if let Some(response @ ("created" | "dismissed" | "applied")) =
                current["outcome"].as_str()
            {
                outcome.status = response.to_string();
                if response == "created" {
                    outcome.schedule_id = current["scheduleId"].as_str().map(str::to_string);
                }
            }
        } else {
            let entry = json!({
                "id": notice_id, "role": "system", "finished": true, "fileDiff": [],
                "timestamp": crate::mcp_session_read_helpers::format_iso_millis(self.deps.clock.now_epoch_ms().as_i64()),
                "items": [{"type":"system_notice", "name":name, "meta":meta}]
            });
            dp.mutate_loro_session_doc(
                ws,
                &sid.0,
                roost,
                &LoroSessionDocMutation::UpsertSystemNotice {
                    notice_id,
                    entry,
                    before_turn_id: None,
                },
            )?;
        }
        if let Some(sink) = self.push_sink_slot.read().clone() {
            let room = if roost {
                DataPlaneRoom::RoostStream {
                    session_id: sid.0.clone(),
                }
            } else {
                DataPlaneRoom::Doc {
                    doc_id: format!("session-{}", sid.0),
                }
            };
            sink.notify_room_updated(&ws.0, room);
        }
        Ok(())
    }
}

fn normalize_proposal_rule(rule: &mut Value) {
    if rule["kind"] == "interval" {
        *rule = json!({"kind":"minutes", "every":rule["everyMinutes"]});
    }
}

pub(crate) fn validate_proposal_rule(rule: &Value) -> PortResult<()> {
    validate_schedule_rule(rule)?;
    let valid_step = |step: &Value| matches!(step.as_u64(), Some(1..=2_147_483_647));
    let valid = match rule["kind"].as_str() {
        Some("minutes" | "hours") => valid_step(&rule["every"]),
        Some("interval") => valid_step(&rule["everyMinutes"]),
        Some(kind @ ("daily" | "weekly" | "weekdays" | "monthly")) => {
            let days_ok = match kind {
                "weekly" => rule["weekdays"].as_array().is_some_and(|days| {
                    (1..=7).contains(&days.len())
                        && days.iter().all(|v| matches!(v.as_u64(), Some(0..=6)))
                }),
                "monthly" => rule["days"].as_array().is_some_and(|days| {
                    (1..=31).contains(&days.len())
                        && days.iter().all(|v| matches!(v.as_u64(), Some(1..=31)))
                }),
                _ => true,
            };
            days_ok
                && matches!(rule["hour"].as_u64(), Some(0..=23))
                && matches!(rule["minute"].as_u64(), Some(0..=59))
        }
        Some("manual") => true,
        Some("once") => rule["at"]
            .as_str()
            .and_then(crate::mcp_session_read_helpers::parse_iso_ms)
            .is_some(),
        _ => false,
    };
    if valid {
        Ok(())
    } else {
        Err(PortError::new(
            PortErrorKind::InvalidInput,
            "invalid schedule proposal rule",
        ))
    }
}

fn validate_proposal_destination(raw: &Value) -> PortResult<Value> {
    let Some(obj) = raw.as_object() else {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "destination must be an object",
        ));
    };
    let kind = obj.get("kind").and_then(Value::as_str).ok_or_else(|| {
        PortError::new(PortErrorKind::InvalidInput, "destination.kind is required")
    })?;
    match kind {
        "new_session" | "own_session" => {
            if obj.len() != 1 {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    format!("destination.{kind} does not accept extra fields"),
                ));
            }
            Ok(json!({ "kind": kind }))
        }
        "existing_session" => {
            for key in obj.keys() {
                if !matches!(key.as_str(), "kind" | "sessionId") {
                    return Err(PortError::new(
                        PortErrorKind::InvalidInput,
                        format!("Unrecognized key in destination: '{key}'"),
                    ));
                }
            }
            let session_id = obj
                .get("sessionId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    PortError::new(
                        PortErrorKind::InvalidInput,
                        "destination.sessionId is required for existing_session",
                    )
                })?;
            Ok(json!({ "kind": "existing_session", "sessionId": session_id }))
        }
        other => Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!(
                "Invalid destination.kind '{other}': expected new_session, own_session, or existing_session"
            ),
        )),
    }
}

fn validate_proposal_target(raw: &Value) -> PortResult<Value> {
    let Some(obj) = raw.as_object() else {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "target must be an object",
        ));
    };
    let mut out = Map::new();
    for (key, val) in obj {
        match key.as_str() {
            "agentConfigId" | "agentRoleId" | "machineId" | "projectId" => {
                let s = val.as_str().filter(|s| !s.is_empty()).ok_or_else(|| {
                    PortError::new(
                        PortErrorKind::InvalidInput,
                        format!("target.{key} must be a non-empty string"),
                    )
                })?;
                out.insert(key.clone(), json!(s));
            }
            "project" => {
                if !val.is_object() {
                    return Err(PortError::new(
                        PortErrorKind::InvalidInput,
                        "target.project must be an object",
                    ));
                }
                out.insert("project".into(), val.clone());
            }
            other => {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    format!("Unrecognized key in target: '{other}'"),
                ));
            }
        }
    }
    Ok(Value::Object(out))
}
