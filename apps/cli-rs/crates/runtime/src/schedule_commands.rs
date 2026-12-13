use crate::DaemonRuntime;
use lody_app::AppResponse;
use lody_kernel::{KernelScheduleTrigger, validate_trigger};
use lody_ports::{
    PortError, PortErrorKind, PortResult, SessionId, VerifiedPrincipal, WorkspaceId,
    WorkspaceSecurityMode, validate_schedule_identifier,
};
use serde_json::Value;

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

impl DaemonRuntime {
    fn notify_schedule_change(&self, workspace_id: &WorkspaceId) {
        if let Some(wake) = self
            .workspaces
            .read()
            .get(workspace_id)
            .and_then(|m| m.supervisor_wake().cloned())
        {
            wake.notify_one();
        }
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
        let Some(local_uid) =
            crate::ts_schedule_runner::verify_pure_local_ts_workspace_owner(self, &workspace_id)
        else {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "creating TS schedules is unavailable outside pure-local plaintext workspaces",
            ));
        };
        if local_uid != author.0 {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "Schedules can run only on a machine owned by the creator",
            ));
        }
        self.deps.schedule_repo.create_schedule(
            &workspace_id,
            &author,
            &valid_sched,
            &valid_req,
            &draft,
        )?;
        self.notify_schedule_change(&workspace_id);
        Ok(AppResponse::ScheduleMutated {
            schedule_id: valid_sched,
        })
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
        ensure_human_schedule_action(caller, invoking_session_id.as_ref())?;
        let author = self
            .authorize_schedule_caller(caller, &workspace_id, None)
            .await?;
        let valid_sched = validate_schedule_identifier("scheduleId", &schedule_id)?;
        let valid_req = validate_schedule_identifier("requestId", &request_id)?;
        validate_draft_trigger(&draft)?;
        self.deps.schedule_repo.edit_schedule(
            &workspace_id,
            &author,
            &valid_sched,
            &valid_req,
            &draft,
        )?;
        self.notify_schedule_change(&workspace_id);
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
        let is_rust_native = self
            .deps
            .schedule_repo
            .get_managed_schedule(&workspace_id, &valid_sched)?
            .is_some();
        if !is_rust_native {
            if matches!(
                self.resolve_workspace_mode(&workspace_id),
                Ok(WorkspaceSecurityMode::Encrypted { .. } | WorkspaceSecurityMode::Unknown)
            ) {
                return Err(PortError::capability_unavailable(
                    "e2eeScheduleAuthorization",
                ));
            }
            let owner_ok = crate::ts_schedule_runner::verify_pure_local_ts_workspace_owner(
                self,
                &workspace_id,
            );
            if owner_ok.as_deref() != Some(author.0.as_str()) {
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
                if owner_ok.is_some() {
                    return Err(PortError::new(
                        PortErrorKind::Forbidden,
                        "Schedules can run only on a machine owned by the creator",
                    ));
                }
                return Err(PortError::new(
                    PortErrorKind::Unavailable,
                    "resuming TS schedules is unavailable outside pure-local plaintext workspaces",
                ));
            }
        }
        let changed = self.deps.schedule_repo.resume_schedule(
            &workspace_id,
            &author,
            &valid_sched,
            &valid_req,
        )?;
        if changed {
            self.notify_schedule_change(&workspace_id);
        }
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
        self.deps
            .schedule_repo
            .delete_schedule(&workspace_id, &author, &valid_sched)?;
        self.notify_schedule_change(&workspace_id);
        Ok(AppResponse::ScheduleMutated {
            schedule_id: valid_sched,
        })
    }
}
