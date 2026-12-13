use crate::DaemonRuntime;
use lody_app::AppResponse;
use lody_kernel::{KernelScheduleTrigger, validate_trigger};
use lody_ports::{
    PortError, PortErrorKind, PortResult, SessionId, VerifiedPrincipal, WorkspaceId,
    validate_schedule_identifier,
};
use serde_json::Value;

pub(crate) fn ensure_human_schedule_action(
    invoking_session_id: Option<&SessionId>,
) -> PortResult<()> {
    if invoking_session_id.is_some() {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "Schedule enablement requires a human action",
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
    pub(crate) async fn handle_create_schedule(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: WorkspaceId,
        invoking_session_id: Option<SessionId>,
        schedule_id: String,
        request_id: String,
        draft: Value,
    ) -> PortResult<AppResponse> {
        ensure_human_schedule_action(invoking_session_id.as_ref())?;
        let author = self
            .authorize_schedule_caller(caller, &workspace_id, None)
            .await?;
        let valid_sched = validate_schedule_identifier("scheduleId", &schedule_id)?;
        let valid_req = validate_schedule_identifier("requestId", &request_id)?;
        validate_draft_trigger(&draft)?;
        self.deps.schedule_repo.create_schedule(
            &workspace_id,
            &author,
            &valid_sched,
            &valid_req,
            &draft,
        )?;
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
        ensure_human_schedule_action(invoking_session_id.as_ref())?;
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
        ensure_human_schedule_action(invoking_session_id.as_ref())?;
        let author = self
            .authorize_schedule_caller(caller, &workspace_id, None)
            .await?;
        let valid_sched = validate_schedule_identifier("scheduleId", &schedule_id)?;
        let valid_req = validate_schedule_identifier("requestId", &request_id)?;
        let _changed = self.deps.schedule_repo.resume_schedule(
            &workspace_id,
            &author,
            &valid_sched,
            &valid_req,
        )?;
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
        ensure_human_schedule_action(invoking_session_id.as_ref())?;
        let author = self
            .authorize_schedule_caller(caller, &workspace_id, None)
            .await?;
        let valid_sched = validate_schedule_identifier("scheduleId", &schedule_id)?;
        self.deps
            .schedule_repo
            .delete_schedule(&workspace_id, &author, &valid_sched)?;
        Ok(AppResponse::ScheduleMutated {
            schedule_id: valid_sched,
        })
    }
}
