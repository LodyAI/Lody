//! Cancel only the inspected wait in the default local plaintext workspace.

use crate::DaemonRuntime;
use lody_app::VerifiedPrincipal;
use lody_ports::{
    AutomationWaitState, AutomationWorkspaceScope, MachineId, PortError, PortErrorKind, PortResult,
    SessionId, SessionRunStatus, WorkspaceId,
};
use serde_json::Value;

/// Stable wait identity and state displayed before the user chose Cancel.
pub struct LocalWaitCancellation {
    pub session_id: SessionId,
    pub wait_id: String,
    pub state: AutomationWaitState,
    pub updated_at: i64,
    pub invocation_id: Option<String>,
}

impl DaemonRuntime {
    /// Recheck the authenticated local owner and atomically withdraw only
    /// pending work. A receipt ID cannot be used as a wait ID.
    pub async fn cancel_local_automation_wait(
        &self,
        caller: &VerifiedPrincipal,
        machine: &MachineId,
        workspace_id: &WorkspaceId,
        expected: LocalWaitCancellation,
    ) -> PortResult<Value> {
        let (owner, _) = self.authorize_local_roost(caller, machine, workspace_id)?;
        let owner = owner.to_owned();
        let scope = AutomationWorkspaceScope {
            machine_id: machine.clone(),
            workspace_id: workspace_id.clone(),
        };
        let runtime = self.clone();
        let (stop_run, result) = tokio::task::spawn_blocking(move || {
            let missing = || PortError::new(PortErrorKind::NotFound, "AUTOMATION_NOT_FOUND");
            let store = &runtime.deps.automation_store;
            let wait = store
                .get_wait(&scope, &expected.wait_id)?
                .ok_or_else(missing)?;
            if wait.id != expected.wait_id
                || wait.workspace_id != scope.workspace_id
                || wait.owner_machine_id != scope.machine_id
                || wait.owner_user_id.0 != owner
                || wait.session_id != expected.session_id
            {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "AUTOMATION_PERMISSION_DENIED",
                ));
            }
            if wait.state != expected.state
                || wait.updated_at != expected.updated_at
                || wait.invocation_id != expected.invocation_id
            {
                return Err(PortError::new(
                    PortErrorKind::Conflict,
                    "AUTOMATION_WAIT_CHANGED",
                ));
            }
            // Local cancellation requires the current owner. Machine sharing
            // and an existing runtime handle are insufficient for this action.
            let meta = runtime
                .deps
                .engine
                .read_session_meta(&scope.workspace_id, &wait.session_id)?
                .ok_or_else(missing)?;
            if meta.deleted
                || meta.status == SessionRunStatus::Archived
                || meta.workspace_id != scope.workspace_id
                || meta.session_id != wait.session_id
                || meta.owner_machine_id != scope.machine_id
                || meta.owner_user_id.0 != owner
            {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "AUTOMATION_PERMISSION_DENIED",
                ));
            }
            let now_ms = runtime.deps.clock.now_epoch_ms().as_i64();
            let updated = store
                .cancel_wait_if_matches(&scope, &wait, now_ms)?
                .ok_or_else(missing)?;
            let stop_run = (updated.state == AutomationWaitState::Cancelled
                && updated.run.is_some())
            .then_some(expected.wait_id);
            Ok((stop_run, runtime.public_wait_json(&scope, &updated)))
        })
        .await
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??;

        if let Some(wait_id) = stop_run
            && let Some((_, runs, _, _)) = self.managed_runs_for_workspace(workspace_id)
        {
            runs.stop_and_wait(&wait_id).await;
        }
        self.wake_workspace_supervisor(workspace_id);
        result
    }
}
