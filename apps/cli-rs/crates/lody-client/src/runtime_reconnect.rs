use crate::rooms::DEFAULT_REMOTE_ID;
use crate::runtime::{LodyClientRuntime, RuntimePhase, WorkspaceRemoteState};
use lody_ports::WorkspaceId;

impl LodyClientRuntime {
    pub(crate) fn reconnect_cloud_now_impl(&self) {
        let sync_targets: Vec<(WorkspaceId, loro_repo_client::Namespace)> = {
            let guard = self.state.lock();
            match &*guard {
                RuntimePhase::Running {
                    connectivity,
                    workspaces,
                    ..
                } if !connectivity.is_offline() => workspaces
                    .iter()
                    .filter_map(|(ws_id, entry)| {
                        if !entry.attached
                            || !matches!(entry.remote, WorkspaceRemoteState::Attached)
                        {
                            return None;
                        }
                        let (_, Some(_), ns) = entry.ns.as_ref()? else {
                            return None;
                        };
                        if ns.is_receive_halted()
                            || self.session_sync.is_workspace_receive_halted(ws_id)
                        {
                            return None;
                        }
                        Some((ws_id.clone(), ns.clone()))
                    })
                    .collect(),
                _ => return,
            }
        };

        self.catalog_sync.reconnect_all();
        self.session_sync.reconnect_all();
        self.owed_owner.scan_startup_and_wake();

        if tokio::runtime::Handle::try_current().is_ok() {
            for (ws_id, ns) in sync_targets {
                lody_task_scope::spawn_named("client.reconnect_cloud_now", async move {
                    if let Err(err) = ns.sync_all(Some(DEFAULT_REMOTE_ID)).await {
                        lody_telemetry::tracing::debug!(
                            workspace_id = %ws_id.0,
                            error = %err,
                            "client reconnect sync_all failed"
                        );
                    }
                });
            }
        }
    }
}
