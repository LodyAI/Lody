use crate::{DaemonRuntime, ignore_unwired, workspace::spawn_workspace_supervisor};
use lody_ports::{
    AutomationWorkspaceScope, PortErrorKind, PortResult, StorageLeaseMode, UserId, WorkspaceId,
    WorkspaceSecurityMode,
};

pub(crate) fn has_active_local_supervisor_work(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
    owner_user_id: &UserId,
) -> PortResult<bool> {
    let scope = AutomationWorkspaceScope {
        machine_id: runtime.deps.machine_id.clone(),
        workspace_id: workspace_id.clone(),
    };
    match runtime
        .deps
        .automation_store
        .has_pending_supervisor_work(&scope, Some(owner_user_id))
    {
        Ok(true) => return Ok(true),
        Ok(false) => {}
        Err(err) => ignore_unwired(Err(err))?,
    }

    // Any unfinished schedule run keeps the supervisor alive; ownership is
    // re-checked by the TS runner when it dispatches.
    match runtime.deps.schedule_ledger.unfinished_runs(workspace_id) {
        Ok(runs) if !runs.is_empty() => return Ok(true),
        Ok(_) => {}
        Err(err) => ignore_unwired(Err(err))?,
    }

    // Nothing ticks schedules for unmounted workspaces, so mount whenever this
    // machine owns an enabled schedule (matching TS, which always starts the
    // schedule engine). Mount on non-Unavailable read errors rather than skipping.
    match has_enabled_owned_schedule(runtime, workspace_id, owner_user_id) {
        Ok(true) => return Ok(true),
        Ok(false) => {}
        Err(err) if err.kind == PortErrorKind::Unavailable => {}
        Err(_) => return Ok(true),
    }

    match runtime
        .deps
        .inbox
        .pending_operation_receipts(workspace_id, &runtime.deps.machine_id.0)
    {
        Ok(ops) if !ops.is_empty() => return Ok(true),
        Ok(_) => {}
        Err(err) => ignore_unwired(Err(err))?,
    }

    Ok(false)
}

fn has_enabled_owned_schedule(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
    owner_user_id: &UserId,
) -> PortResult<bool> {
    const PAGE_LIMIT: usize = 200;
    let mut offset = 0usize;
    loop {
        let rows = runtime.deps.schedule_repo.list_ts_executable_schedules(
            workspace_id,
            PAGE_LIMIT,
            offset,
        )?;
        if rows.iter().any(|s| {
            s.record.enabled
                && s.record.machine_id == runtime.deps.machine_id
                && s.record.author_user_id == *owner_user_id
        }) {
            return Ok(true);
        }
        if rows.len() < PAGE_LIMIT {
            return Ok(false);
        }
        offset = offset.saturating_add(rows.len());
    }
}

pub(crate) fn bootstrap_trusted_local_workspace_supervisor(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
    owner_user_id: &UserId,
) -> PortResult<bool> {
    if runtime.deps.storage_lease_mode != StorageLeaseMode::OnlineHost
        || runtime.root_cancel.is_cancelled()
        || tokio::runtime::Handle::try_current().is_err()
    {
        return Ok(false);
    }

    let mode = match runtime.resolve_workspace_mode(workspace_id) {
        Ok(WorkspaceSecurityMode::Plaintext) => WorkspaceSecurityMode::Plaintext,
        Ok(WorkspaceSecurityMode::Encrypted { .. } | WorkspaceSecurityMode::Unknown) => {
            return Ok(false);
        }
        Err(err) => match ignore_unwired(Err(err)) {
            Ok(()) => return Ok(false),
            Err(other) => return Err(other),
        },
    };

    {
        let guard = runtime.workspaces.read();
        if let Some(mount) = guard.get(workspace_id)
            && mount.supervisor_is_alive()
        {
            return Ok(true);
        }
    }

    if !has_active_local_supervisor_work(runtime, workspace_id, owner_user_id)? {
        return Ok(false);
    }

    match runtime.attach_workspace(workspace_id, Some(mode)) {
        Ok(_) => Ok(true),
        Err(err)
            if matches!(
                err.kind,
                PortErrorKind::Conflict | PortErrorKind::Unavailable
            ) =>
        {
            Ok(false)
        }
        Err(err) => Err(err),
    }
}

impl DaemonRuntime {
    pub(crate) fn ensure_workspace_supervisor(&self, workspace_id: &WorkspaceId) {
        if self.deps.storage_lease_mode != StorageLeaseMode::OnlineHost
            || tokio::runtime::Handle::try_current().is_err()
            || self.root_cancel.is_cancelled()
        {
            return;
        }
        let mut guard = self.workspaces.write();
        let Some(mount) = guard.get_mut(workspace_id) else {
            return;
        };
        // The supervisor's first Meta scan opens the workspace namespace.
        if matches!(mount.security_mode(), WorkspaceSecurityMode::Unknown)
            || mount.supervisor_is_alive()
        {
            return;
        }
        let Some(resources) = mount.supervisor_resources() else {
            return;
        };
        let abort = spawn_workspace_supervisor(self.clone(), workspace_id.clone(), resources);
        mount.set_supervisor_abort(abort);
    }

    pub(crate) fn wake_workspace_supervisor(&self, workspace_id: &WorkspaceId) {
        if self.workspaces.read().get(workspace_id).is_none() {
            return;
        }
        self.ensure_workspace_supervisor(workspace_id);
        let wake_opt = self
            .workspaces
            .read()
            .get(workspace_id)
            .and_then(|m| m.supervisor_wake().cloned());
        if let Some(wake) = wake_opt {
            wake.notify_one();
        }
    }

    /// Wakes an already-mounted workspace supervisor, or on-demand attaches a trusted
    /// pure-local plaintext workspace when its first automation work is registered.
    pub(crate) async fn wake_automation(&self, workspace_id: &WorkspaceId, owner_user_id: &UserId) {
        {
            let guard = self.workspaces.read();
            if guard.get(workspace_id).is_some() {
                drop(guard);
                self.wake_workspace_supervisor(workspace_id);
                return;
            }
            if guard.is_detaching(workspace_id) {
                return;
            }
        }
        if !lody_ports::is_local_workspace_id(&workspace_id.0) {
            return;
        }
        let rt = self.clone();
        let ws = workspace_id.clone();
        let owner = owner_user_id.clone();
        let res = tokio::task::spawn_blocking(move || {
            // Use the same machine-room and catalog proof as the local scheduler.
            if crate::ts_schedule_sync_gate::verify_pure_local_ts_workspace_owner(&rt, &ws)
                .as_deref()
                != Some(owner.0.as_str())
            {
                return Ok(false);
            }
            bootstrap_trusted_local_workspace_supervisor(&rt, &ws, &owner)
        })
        .await;
        match res {
            Ok(Ok(true)) => self.wake_workspace_supervisor(workspace_id),
            Ok(Ok(false)) => {}
            Ok(Err(err)) => {
                lody_telemetry::ResultObserveExt::log_warn_if_err(
                    Err::<(), _>(err),
                    "automation.bootstrap_local_supervisor",
                );
            }
            Err(err) => {
                lody_telemetry::tracing::warn!(
                    workspace_id = %workspace_id.0,
                    error = %err,
                    "automation.bootstrap_local_supervisor join failed"
                );
            }
        }
    }
}
