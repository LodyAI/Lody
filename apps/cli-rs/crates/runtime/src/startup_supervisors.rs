use crate::{DaemonRuntime, ignore_unwired};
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
