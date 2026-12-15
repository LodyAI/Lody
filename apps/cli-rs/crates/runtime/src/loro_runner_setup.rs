use crate::{DaemonRuntime, E2eeWorkspaceTrustPort, loro_session_runner};
use lody_app::SessionId;
use lody_ports::{DataPlaneSyncPort, SessionAttachmentPort};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

impl DaemonRuntime {
    pub(super) fn build_loro_runner(
        &self,
        data_plane: Arc<dyn DataPlaneSyncPort>,
    ) -> loro_session_runner::LoroSessionRunner {
        let dp_for_hook = Arc::clone(&data_plane);
        let mut runner = loro_session_runner::LoroSessionRunner::new(
            Arc::clone(&self.deps),
            data_plane,
            Arc::clone(&self.attachments) as Arc<dyn SessionAttachmentPort>,
            Arc::clone(&self.mcp_endpoint),
            self.mcp_stdio_mount_builder.clone(),
            self.settling_timeout,
            self.permission_timeout,
            self.cancel_drain_timeout,
        )
        .with_data_dir(self.project_catalog_data_dir.clone())
        .with_local_e2ee_control(Arc::clone(&self.local_e2ee_control))
        .with_tonbo_hold(Arc::clone(&self.tonbo_hold));
        runner.mcp_workspace_trust = Some(self.mcp_workspace_trust());
        runner.set_archived_sessions(Arc::clone(&self.archived_sessions));
        let dp_for_auto_title = Arc::clone(&dp_for_hook);
        let workspaces_for_wake = Arc::clone(&self.workspaces);
        let wake: crate::loro_session_lifecycle::SupervisorWakeCallback = Arc::new(move |ws| {
            if let Some(wake) = workspaces_for_wake
                .read()
                .get(ws)
                .and_then(|m| m.supervisor_wake().cloned())
            {
                wake.notify_one();
            }
        });
        runner.set_supervisor_wake_callback(Arc::clone(&wake));
        let mcp_settlement_hook = crate::mcp_session_orchestration::build_turn_settlement_hook(
            Arc::clone(&self.deps),
            dp_for_hook,
            wake,
        );
        // Never capture `self` (`DaemonRuntime`) inside the settlement hook: `roost_history`
        // holds a strong `LoroSessionRunner` notifier, so capturing `DaemonRuntime` (which
        // owns `roost_history`) creates a reference cycle that leaks `LoroEngineHub` (`files.lock`).
        let auto_title_ctx =
            crate::title_generator::AutoTitleContext::from_runtime(self, dp_for_auto_title);
        runner.set_turn_settlement_hook(Arc::new(move |settlement| {
            crate::title_generator::maybe_spawn_auto_title_with_ctx(&auto_title_ctx, &settlement);
            mcp_settlement_hook(settlement);
        }));
        // Use a weak ref to break the `LoroSessionRunner -> RoostHistoryService -> LoroSessionRunner`
        // cycle so dropping `DaemonRuntime` releases `LoroEngineHub` (`loro/files.lock`) and `FileStorageLease`.
        let roost_cb = Arc::downgrade(&self.roost_history);
        runner.set_roost_mutated_callback(Arc::new(move |ws, sid| {
            if let Some(roost) = roost_cb.upgrade() {
                roost.notify_external_change(ws, &SessionId(sid.to_string()));
            }
        }));
        let runner_for_roost = runner.clone();
        self.roost_history
            .attach_dispatch_notifier(Arc::new(move |ws, sid| {
                runner_for_roost.notify_room_changed(
                    ws,
                    &lody_ports::DataPlaneRoom::Doc {
                        doc_id: format!("session-{sid}"),
                    },
                );
            }));
        runner
    }

    pub(super) fn mcp_workspace_trust(&self) -> crate::mcp_mounts::McpWorkspaceTrust {
        let gateway = Arc::downgrade(&self.e2ee_gateway);
        Arc::new(move |workspace, genesis| {
            gateway
                .upgrade()
                .is_some_and(|gateway| gateway.has_verified_workspace_trust(workspace, genesis))
        })
    }

    pub fn with_launch_mode(mut self, launch_mode: impl Into<String>) -> Self {
        self.launch_mode = launch_mode.into();
        self
    }

    pub fn with_permission_timeout(mut self, timeout: Duration) -> Self {
        self.permission_timeout = timeout;
        if let Some(runner) = &self.loro_runner {
            runner.set_permission_timeout(timeout);
        }
        self
    }

    pub fn set_history_sync_timeout(&self, timeout: Duration) {
        if let Some(runner) = &self.loro_runner {
            runner.set_history_sync_timeout(timeout);
        }
    }

    pub fn with_data_dir(mut self, data_dir: PathBuf) -> Self {
        self.attachments.set_data_dir(data_dir.clone());
        self.workspace_bundle.set_data_dir(data_dir.clone());
        self.project_catalog_data_dir = Some(data_dir.clone());
        if let Some(runner) = self.loro_runner.take() {
            self.loro_runner = Some(runner.with_data_dir(Some(data_dir)));
        }
        self
    }

    pub fn with_sorbet_control(self, sorbet: Arc<dyn lody_agent::SorbetControlPort>) -> Self {
        self.e2ee_gateway.set_sorbet_control(sorbet);
        self
    }

    pub fn with_e2ee_trust(self, trust: Arc<dyn E2eeWorkspaceTrustPort>) -> Self {
        self.e2ee_gateway.set_trust_port(trust);
        self
    }

    pub fn with_e2ee_remote_control(self, enabled: bool) -> Self {
        self.e2ee_gateway.set_remote_control_enabled(enabled);
        self
    }

    pub fn with_data_plane(mut self, data_plane: Arc<dyn DataPlaneSyncPort>) -> Self {
        self.roost_history
            .attach_data_plane(Arc::clone(&data_plane));
        self.workspace_bundle
            .attach_data_plane(Arc::clone(&data_plane));
        *self.data_plane_slot.write() = Some(Arc::clone(&data_plane));
        let runner = self.build_loro_runner(Arc::clone(&data_plane));
        self.data_plane = Some(data_plane);
        self.loro_runner = Some(runner);
        self.reconcile_active_operations_from_history();
        self
    }
}
