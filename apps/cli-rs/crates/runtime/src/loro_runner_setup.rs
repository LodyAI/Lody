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
        let dp_for_plugin = Arc::clone(&data_plane);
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
        .with_diff_stats(Arc::clone(&self.diff_stats))
        .with_local_e2ee_control(Arc::clone(&self.local_e2ee_control))
        .with_tonbo_hold(Arc::clone(&self.tonbo_hold))
        .with_git_identity_cache(Arc::clone(&self.git_identity_cache))
        .with_git_cred_brokers(Arc::clone(&self.git_cred_brokers));
        runner.mcp_workspace_trust = Some(self.mcp_workspace_trust());
        // Weak: the data plane holds the sampler.
        let (slots, data_plane) = (Arc::downgrade(&runner.slots), Arc::downgrade(&dp_for_hook));
        self.machine_monitor
            .set_agent_source(Box::new(move |workspace_id| {
                match (slots.upgrade(), data_plane.upgrade()) {
                    (Some(slots), Some(data_plane)) => {
                        loro_session_runner::resident_agents(&slots, &*data_plane, workspace_id)
                    }
                    _ => Vec::new(),
                }
            }));
        runner.e2ee_gateway = Some(Arc::downgrade(&self.e2ee_gateway));
        runner.mcp_http_relay = Some(crate::mcp_auth::build_http_relay_preparer(&self.mcp_auth));
        runner.set_archived_sessions(Arc::clone(&self.archived_sessions));
        runner.set_provider_quota_updates(Arc::clone(&self.provider_quota_updates));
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
        runner.set_host_instance(self.code_collab_v3_host_instance.clone());
        let preview_worker = Arc::downgrade(&self.preview_worker);
        let preview_ctx = crate::web_preview::LaunchContext::from_runtime(self);
        let preview_engine = Arc::clone(&self.deps.engine);
        let preview_connected = self.is_connected_composition();
        let preview_artifacts = self.deps.artifacts.source().clone();
        runner.set_preview_cleanup_callback(Arc::new(move |ws, sid, reason, data_dir, hold| {
            let Some(worker) = preview_worker.upgrade() else {
                return;
            };
            let mut ctx = preview_ctx.clone();
            if data_dir.is_some() {
                ctx.project_catalog_data_dir = data_dir;
            }
            ctx.tonbo_hold = hold;
            let ordinary = matches!(
                preview_engine.read_workspace_security_mode(ws),
                Ok(lody_ports::WorkspaceSecurityMode::Plaintext)
            );
            let runtime_base_url = match &preview_artifacts {
                lody_ports::ManagedArtifactSource::PublicDefault { base_url }
                | lody_ports::ManagedArtifactSource::Mirror { base_url }
                    if ordinary && preview_connected =>
                {
                    Some(base_url.clone())
                }
                _ => None,
            };
            worker.close_session_with_ctx(&ctx, ws, sid, reason, runtime_base_url);
        }));
        let plugin_worker = Arc::downgrade(&self.plugin_worker);
        let plugin_ctx = crate::plugin_worker::PluginLaunchContext::from_runtime(self);
        let plugin_dp = Arc::clone(&dp_for_hook);
        let plugin_e2ee = Arc::downgrade(&self.e2ee_gateway);
        let plugin_enc_roots = Arc::clone(&self.encrypted_plugin_root_resolver);
        let plugin_machine_id = self.deps.machine_id.0.clone();
        let plugin_deps_for_interaction = Arc::clone(&self.deps);
        runner.set_interaction_resolved_callback(Arc::new(
            move |ws, sid, turn_id, req_id, options, selected_opt, cancelled| {
                let Some(worker) = plugin_worker.upgrade() else {
                    return;
                };
                let ctx = plugin_ctx.clone();
                let dp = Arc::clone(&plugin_dp);
                let e2ee = plugin_e2ee.upgrade();
                let enc_roots = Arc::clone(&plugin_enc_roots);
                let machine_id = plugin_machine_id.clone();
                let daemon_account_id = plugin_deps_for_interaction
                    .backend
                    .as_ref()
                    .and_then(|b| b.control_plane().cached_authenticated_user_id())
                    .map(|u| u.0);
                let ws_owned = ws.clone();
                let sid_owned = sid.to_string();
                let turn_owned = turn_id.map(ToOwned::to_owned);
                let req_owned = req_id.to_string();
                let opts_owned = options.to_vec();
                let sel_owned = selected_opt.map(ToOwned::to_owned);
                if let Ok(handle) = tokio::runtime::Handle::try_current() {
                    drop(handle.spawn_blocking(move || {
                        crate::plugin_session_events::dispatch_interaction_resolved_event(
                            &worker,
                            &ctx,
                            &dp,
                            e2ee.as_ref(),
                            &enc_roots,
                            &ws_owned,
                            &machine_id,
                            daemon_account_id.as_deref(),
                            &sid_owned,
                            turn_owned.as_deref(),
                            &req_owned,
                            &opts_owned,
                            sel_owned.as_deref(),
                            cancelled,
                        );
                    }));
                }
            },
        ));
        let mcp_plugin_worker = Arc::downgrade(&self.plugin_worker);
        let mcp_plugin_ctx = crate::plugin_worker::PluginLaunchContext::from_runtime(self);
        let mcp_plugin_e2ee = Arc::downgrade(&self.e2ee_gateway);
        let mcp_plugin_enc_roots = Arc::clone(&self.encrypted_plugin_root_resolver);
        let mcp_plugin_worker_rel = Arc::downgrade(&self.plugin_worker);
        let mcp_plugin_ctx_rel = mcp_plugin_ctx.clone();
        let mcp_plugin_mid_rel = self.deps.machine_id.0.clone();
        runner.set_plugin_mcp_callbacks(
            Arc::new(move |req| {
                let (Some(worker), Some(e2ee)) =
                    (mcp_plugin_worker.upgrade(), mcp_plugin_e2ee.upgrade())
                else {
                    return Ok(Vec::new());
                };
                crate::plugin_mcp::resolve_plugin_mcp_for_runner_turn(
                    &worker,
                    &mcp_plugin_ctx,
                    &e2ee,
                    &mcp_plugin_enc_roots,
                    &req,
                )
            }),
            Arc::new(move |ws, sid, turn_only| {
                let Some(worker) = mcp_plugin_worker_rel.upgrade() else {
                    return;
                };
                let ctx = mcp_plugin_ctx_rel.clone();
                let ws_owned = ws.clone();
                let mid = mcp_plugin_mid_rel.clone();
                let sid_owned = sid.to_owned();
                if let Ok(handle) = tokio::runtime::Handle::try_current() {
                    drop(handle.spawn_blocking(move || {
                        worker.release_session_mcp_mounts(
                            &ctx, &ws_owned, &mid, &sid_owned, turn_only,
                        );
                    }));
                } else {
                    worker.release_session_mcp_mounts(&ctx, &ws_owned, &mid, &sid_owned, turn_only);
                }
            }),
        );
        let wp_worker = Arc::downgrade(&self.plugin_worker);
        let wp_ctx = crate::plugin_worker::PluginLaunchContext::from_runtime(self);
        let wp_e2ee = Arc::clone(&self.e2ee_gateway);
        let wp_enc_roots = Arc::clone(&self.encrypted_plugin_root_resolver);
        let wp_worker_rel = Arc::downgrade(&self.plugin_worker);
        let wp_ctx_rel = wp_ctx.clone();
        runner.set_workflow_provider_callbacks(
            Arc::new(move |req| {
                let Some(worker) = wp_worker.upgrade() else {
                    return Err(lody_ports::PortError::new(
                        lody_ports::PortErrorKind::Unavailable,
                        "Workflow provider unavailable",
                    ));
                };
                crate::plugin_workflow_provider::resolve_workflow_provider_for_runner_turn(
                    &worker,
                    &wp_ctx,
                    &wp_e2ee,
                    &wp_enc_roots,
                    &req,
                )
            }),
            Arc::new(move |lease_id| {
                let Some(worker) = wp_worker_rel.upgrade() else {
                    return;
                };
                let ctx = wp_ctx_rel.clone();
                let lid = lease_id.to_owned();
                if let Ok(handle) = tokio::runtime::Handle::try_current() {
                    drop(handle.spawn_blocking(move || {
                        worker.release_workflow_provider(&ctx, &lid);
                    }));
                } else {
                    worker.release_workflow_provider(&ctx, &lid);
                }
            }),
        );
        let runner_for_revoke = runner.clone();
        let mut revoke_tokio_handle = None;
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            revoke_tokio_handle = Some(handle);
        }
        self.plugin_worker
            .set_workflow_provider_revoke_hook(Arc::new(move |lease_id, ws_id, sid| {
                runner_for_revoke.revoke_workflow_provider_lease(
                    lease_id,
                    &lody_ports::WorkspaceId(ws_id.to_owned()),
                    sid,
                    revoke_tokio_handle.as_ref(),
                );
            }));
        let mcp_settlement_hook = crate::mcp_session_orchestration::build_turn_settlement_hook(
            Arc::clone(&self.deps),
            dp_for_hook,
            Arc::clone(&wake),
            Arc::clone(&self.remote_sync_handle),
        );
        // Never capture `self` (`DaemonRuntime`) inside the settlement hook: `roost_history`
        // holds a strong `LoroSessionRunner` notifier, so capturing `DaemonRuntime` (which
        // owns `roost_history`) creates a reference cycle that leaks `LoroEngineHub` (`files.lock`).
        let auto_title_ctx =
            crate::title_generator::AutoTitleContext::from_runtime(self, dp_for_auto_title);
        let backfill_for_settlement = Arc::downgrade(&self.attachment_backfill);
        let plugin_worker_weak = Arc::downgrade(&self.plugin_worker);
        let wake_for_settlement = Arc::clone(&wake);
        let plugin_ctx_for_settlement =
            crate::plugin_worker::PluginLaunchContext::from_runtime(self);
        let plugin_e2ee_for_settlement = Arc::downgrade(&self.e2ee_gateway);
        let plugin_enc_roots_for_settlement = Arc::clone(&self.encrypted_plugin_root_resolver);
        let plugin_machine_id_for_settlement = self.deps.machine_id.0.clone();
        let plugin_deps = Arc::clone(&self.deps);
        let bot_trigger_store_for_settlement = Arc::clone(&self.bot_trigger_store);
        let roost_for_bot_settlement = Arc::downgrade(&self.roost_history);
        let push_sink_for_bot_settlement = Arc::clone(&self.push_sink_slot);
        runner.set_turn_settlement_hook(Arc::new(move |settlement| {
            if let Some(worker) = plugin_worker_weak.upgrade()
                && let Ok(handle) = tokio::runtime::Handle::try_current()
            {
                let ctx = plugin_ctx_for_settlement.clone();
                let dp = Arc::clone(&dp_for_plugin);
                let e2ee = plugin_e2ee_for_settlement.upgrade();
                let enc_roots = Arc::clone(&plugin_enc_roots_for_settlement);
                let machine_id = plugin_machine_id_for_settlement.clone();
                let daemon_account_id = plugin_deps
                    .backend
                    .as_ref()
                    .and_then(|b| b.control_plane().cached_authenticated_user_id())
                    .map(|u| u.0);
                let settlement_owned = settlement.clone();
                drop(handle.spawn_blocking(move || {
                    worker.release_session_mcp_mounts(
                        &ctx,
                        &settlement_owned.workspace_id,
                        &machine_id,
                        &settlement_owned.session_id,
                        true,
                    );
                    crate::conversation_parity::maybe_emit_turn_completed_from_settlement(
                        &worker,
                        &ctx,
                        &dp,
                        e2ee.as_ref(),
                        &enc_roots,
                        &machine_id,
                        daemon_account_id.as_deref(),
                        &settlement_owned,
                    );
                }));
            }
            crate::bot_triggers::on_bot_trigger_turn_settled(
                &plugin_deps,
                &bot_trigger_store_for_settlement,
                &dp_for_plugin,
                &roost_for_bot_settlement,
                &push_sink_for_bot_settlement,
                wake_for_settlement.as_ref(),
                &settlement,
            );
            crate::automation_compact::on_turn_settled(
                &plugin_deps,
                wake_for_settlement.as_ref(),
                &settlement,
            );
            if crate::automation_capacity::maybe_handle_turn_settlement_for_capacity(
                &plugin_deps,
                dp_for_plugin.as_ref(),
                &settlement,
            ) {
                wake_for_settlement(&settlement.workspace_id);
            }
            crate::title_generator::maybe_spawn_auto_title_with_ctx(&auto_title_ctx, &settlement);
            if let Some(bf) = backfill_for_settlement.upgrade() {
                bf.enqueue_session_scan(&settlement.workspace_id, &settlement.session_id);
            }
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
        if self.deps.storage_lease_mode == lody_ports::StorageLeaseMode::OnlineHost {
            if let Ok(h) = tokio::runtime::Handle::try_current() {
                runner.start_idle_gc_loop(&h);
            } else if let Some(rt) = &self.owned_tokio {
                runner.start_idle_gc_loop(rt.handle());
            }
        }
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
        self.permission_timeout = Some(timeout);
        if let Some(runner) = &self.loro_runner {
            runner.set_permission_timeout(Some(timeout));
        }
        self
    }

    pub fn set_history_sync_timeout(&self, timeout: Duration) {
        if let Some(runner) = &self.loro_runner {
            runner.set_history_sync_timeout(timeout);
        }
    }

    pub fn set_degraded_retry_delay(&self, delay: Duration) {
        if let Some(runner) = &self.loro_runner {
            runner.set_degraded_retry_delay(delay);
        }
    }

    /// How long a turn offered ahead of its message waits for that message.
    pub fn set_offered_message_wait(&self, wait: Duration) {
        if let Some(runner) = &self.loro_runner {
            runner.set_offered_message_wait(wait);
        }
    }

    /// Sets Sorbet's user-level data directory resolved by the host (`SORBET_DATA_DIR` or `~/.sorbet`).
    pub fn with_sorbet_data_dir(mut self, data_dir: PathBuf) -> Self {
        self.sorbet_data_dir = Some(data_dir);
        self
    }

    pub fn with_data_dir(mut self, data_dir: PathBuf) -> Self {
        self.attachments.set_data_dir(data_dir.clone());
        self.workspace_bundle.set_data_dir(data_dir.clone());
        self.diff_stats.set_data_dir(Some(data_dir.clone()));
        self.mcp_auth.set_data_dir(Some(data_dir.clone()));
        self.project_catalog_data_dir = Some(data_dir.clone());
        self.code_collab_v3_files
            .init_save_ledger(self.deps.worktree.code_collab_files(), &data_dir);
        if let Some(runner) = self.loro_runner.take() {
            self.loro_runner = Some(runner.with_data_dir(Some(data_dir)));
        }
        self
    }

    pub fn with_local_workspaces(
        mut self,
        workspaces: Arc<dyn lody_ports::LocalWorkspacesPort>,
    ) -> Self {
        self.attachments
            .set_local_workspaces(Arc::clone(&workspaces));
        self.local_workspaces = Some(workspaces);
        self
    }

    pub fn with_sorbet_control(self, sorbet: Arc<dyn lody_agent::SorbetControlPort>) -> Self {
        self.e2ee_gateway.set_sorbet_control(sorbet);
        self
    }

    pub fn with_e2ee_trust(self, trust: Arc<dyn E2eeWorkspaceTrustPort>) -> Self {
        self.workspace_bundle.set_trust_port(Arc::clone(&trust));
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
