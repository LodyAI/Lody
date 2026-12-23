use super::LoroSessionRunner;
use crate::kernel_action_exec::{SessionSlot, dp_read_session_control};
use crate::loro_cancel::{
    DocCancelResolution, resolve_doc_cancel_async, resolve_meta_cancel_async,
};
use crate::loro_local_project_delete::process_delete_local_project_commands;
use crate::loro_session_lifecycle::{
    clear_archive_tombstone, dp_discard_legacy_flock_commands, dp_list_machine_sessions_checked,
    dp_read_session_meta_entry, dp_scan_machine_session_lifecycle, evict_archived_idle_slot,
    evict_slot_and_take_rescan, wait_for_slot_drain_finish, workspace_slot_session_ids,
};
use crate::loro_workdir::ts_local_repo_keys;
use crate::session_history_sink::active_turn_id;
use lody_kernel::{KernelEvent, SessionPhase};
use lody_ports::{
    DataPlaneRoom, LocalProjectId, LoroMetaSessionInfo, SessionId, WorkspaceId, WorktreeLease,
};
use lody_telemetry::ResultObserveExt as _;
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

impl LoroSessionRunner {
    pub(crate) async fn archive_session(&self, workspace_id: &WorkspaceId, session_id: &str) {
        self.close_session_all_resources(workspace_id, session_id, true)
            .await;
        self.schedule_native_session_archive(workspace_id, session_id, true);
    }

    /// Cancels this Session's turn, stops its agent process and drops its runtime slot.
    /// The next message starts them again. Returns whether a change arrived meanwhile,
    /// which the caller must schedule if the Session goes on.
    pub(crate) async fn stop_session_runtime(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
    ) -> bool {
        self.clear_all_rpc_pending_turns(&workspace_id.0, session_id);
        self.clear_startup_recovery_for_session(&workspace_id.0, session_id);
        let slot_opt = self
            .slots
            .lock()
            .get(&(workspace_id.0.clone(), session_id.to_string()))
            .cloned();
        if let Some(slot) = slot_opt {
            let (is_roost, port, turn_id) = {
                let mut guard = slot.lock();
                let turn_id = active_turn_id(&guard.state).map(ToOwned::to_owned);
                // Set before the cancel, so the drain that sees the turn end does not
                // treat it as one a crashed process left behind.
                guard.stopping = true;
                guard.turn_cancel.cancel();
                guard.resolve_cancel_waiters();
                guard.drain_wake.notify_one();
                guard.resolved_workdir = None;
                (
                    guard.is_roost,
                    guard.warm.as_ref().map(|w| Arc::clone(&w.port)),
                    turn_id,
                )
            };
            // The agent is retired before the interrupted reply settles: keep its boundary.
            if let (Some(turn_id), Some(acp_turn_id)) = (
                turn_id,
                port.as_ref().and_then(|port| port.last_adapter_turn_id()),
            ) {
                self.history_sink_for(workspace_id, session_id, is_roost)
                    .record_adapter_turn_id(&format!("assistant-{turn_id}"), &acp_turn_id)
                    .await;
            }
            let actions = self.step_slot(
                &slot,
                session_id,
                KernelEvent::ArchiveRequested,
                "archive_requested",
            );
            SessionSlot::stop_idle_pump(&slot).await;
            let sink = self.history_sink_for(workspace_id, session_id, is_roost);
            self.execute_cancel_action_sequence(
                workspace_id,
                session_id,
                &slot,
                &sink,
                port.as_ref(),
                actions,
            )
            .await;
            SessionSlot::retire_warm_from_slot(&slot, None).await;
            let drain_wait =
                self.cancel_drain_timeout + self.settling_timeout + Duration::from_secs(2);
            wait_for_slot_drain_finish(&slot, drain_wait).await;
            {
                let mut guard = slot.lock();
                guard.resolved_workdir = None;
                // TS preserves session worktrees on archive (deferred to grace-window GC);
                // drop the lease handle without calling `release_worktree`.
                drop(guard.worktree_lease.take());
            }
            let (evicted, rescan_requested) =
                evict_slot_and_take_rescan(&self.slots, workspace_id, session_id, &slot);
            if evicted {
                self.push_presence(&workspace_id.0, session_id, None);
            }
            return rescan_requested;
        }
        false
    }

    pub(crate) async fn reschedule_if_owned_in_meta(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
    ) {
        if self.shutdown_token.is_cancelled() {
            return;
        }
        let restored = dp_read_session_meta_entry(
            Arc::clone(&self.data_plane),
            workspace_id.clone(),
            session_id.to_string(),
        )
        .await
        .ok()
        .flatten()
        .is_some_and(|info| {
            info.machine_id == self.deps.machine_id.0 && !info.is_archived && !info.is_deleted
        });
        if restored {
            self.schedule_session_drain(workspace_id.clone(), session_id.to_string());
        }
    }

    pub(crate) fn has_local_session_runtime_state(
        &self,
        workspace_id: &str,
        session_id: &str,
    ) -> bool {
        self.slots
            .lock()
            .contains_key(&(workspace_id.to_string(), session_id.to_string()))
            || self.has_rpc_pending_turn(workspace_id, session_id)
            || self
                .startup_recovered_sessions
                .lock()
                .iter()
                .any(|(ws, sid, _)| ws == workspace_id && sid == session_id)
    }

    /// Tears down local runtime state for a session that belongs to another machine or was deleted,
    /// without writing `idle` / `canceled` / `lastHandledUserMsgId` into shared Loro Meta or Doc.
    pub(crate) async fn release_foreign_session(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
    ) {
        self.close_session_all_resources(workspace_id, session_id, false)
            .await;
    }

    pub(crate) async fn release_foreign_session_runtime(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
    ) {
        self.clear_all_rpc_pending_turns(&workspace_id.0, session_id);
        self.clear_startup_recovery_for_session(&workspace_id.0, session_id);
        let slot_opt = self
            .slots
            .lock()
            .get(&(workspace_id.0.clone(), session_id.to_string()))
            .cloned();
        if let Some(slot) = slot_opt {
            let retire_lock = {
                let mut guard = slot.lock();
                guard.ownership_lost = true;
                guard.turn_cancel.cancel();
                guard.resolve_cancel_waiters();
                guard.drain_wake.notify_one();
                guard.resolved_workdir = None;
                Arc::clone(&guard.retire_lock)
            };
            let _retire_guard = retire_lock.lock().await;
            drop(self.step_slot(
                &slot,
                session_id,
                KernelEvent::ShutdownRequested,
                "ownership_released",
            ));
            SessionSlot::stop_idle_pump(&slot).await;
            SessionSlot::retire_warm_from_slot(&slot, None).await;
            let drain_wait =
                self.cancel_drain_timeout + self.settling_timeout + Duration::from_secs(2);
            wait_for_slot_drain_finish(&slot, drain_wait).await;
            {
                let mut guard = slot.lock();
                guard.resolved_workdir = None;
                drop(guard.worktree_lease.take());
            }
            let (evicted, rescan_requested) =
                evict_slot_and_take_rescan(&self.slots, workspace_id, session_id, &slot);
            if evicted {
                self.push_presence(&workspace_id.0, session_id, None);
                if rescan_requested {
                    self.reschedule_if_owned_in_meta(workspace_id, session_id)
                        .await;
                }
            }
        }
    }

    pub(super) fn clear_startup_recovery_for_session(&self, workspace_id: &str, session_id: &str) {
        self.startup_recovered_sessions
            .lock()
            .retain(|(ws, sid, _)| !(ws == workspace_id && sid == session_id));
    }

    pub(crate) async fn handle_room_changed(&self, workspace_id: WorkspaceId, room: DataPlaneRoom) {
        if self.shutdown_token.is_cancelled() {
            return;
        }
        let mid = self.deps.machine_id.0.clone();
        match room {
            DataPlaneRoom::FlockDoc { flock_doc_id } => {
                let expected_mf = format!("{}:mf:{mid}", workspace_id.0);
                let expected_wf = format!("{}:wf:workspace", workspace_id.0);
                if flock_doc_id == expected_mf {
                    let discarded = dp_discard_legacy_flock_commands(
                        Arc::clone(&self.data_plane),
                        workspace_id.clone(),
                        mid,
                    )
                    .await;
                    if discarded > 0 {
                        self.notify_room(
                            &workspace_id.0,
                            DataPlaneRoom::FlockDoc {
                                flock_doc_id: expected_mf.clone(),
                            },
                        );
                    }
                    {
                        let dp_a = Arc::clone(&self.data_plane);
                        let ws_a = workspace_id.clone();
                        if let Ok(Ok(true)) = tokio::task::spawn_blocking(move || {
                            dp_a.republish_machine_agents(&ws_a)
                        })
                        .await
                        {
                            self.notify_room(
                                &workspace_id.0,
                                DataPlaneRoom::FlockDoc {
                                    flock_doc_id: expected_mf,
                                },
                            );
                        }
                    }
                    process_delete_local_project_commands(self, &workspace_id).await;
                    {
                        let deps_p = Arc::clone(&self.deps);
                        let dp_p = Arc::clone(&self.data_plane);
                        let data_dir_p = self.data_dir.clone();
                        let push_p = self.push_sink.read().clone();
                        let ws_p = workspace_id.clone();
                        let verify_identity = self.is_workspace_encrypted(&workspace_id);
                        drop(tokio::task::spawn_blocking(move || {
                            let _updated =
                                crate::project_ops::reconcile_missing_local_project_git_summaries(
                                    &deps_p,
                                    dp_p.as_ref(),
                                    data_dir_p.as_deref(),
                                    push_p.as_deref(),
                                    &ws_p,
                                    verify_identity,
                                );
                        }));
                    }
                    crate::managed_profile::schedule_workspace_profile_reconcile_parts(
                        Arc::clone(&self.data_plane),
                        Arc::clone(&self.deps),
                        self.data_dir.clone(),
                        workspace_id.clone(),
                        self.shutdown_token.clone(),
                    );
                } else if flock_doc_id == expected_wf {
                    process_delete_local_project_commands(self, &workspace_id).await;
                }
            }
            DataPlaneRoom::Meta => {
                let meta_lock = self.meta_lifecycle.lock_for(&workspace_id.0);
                let _meta_guard = meta_lock.lock().await;
                if self.shutdown_token.is_cancelled() {
                    return;
                }
                {
                    let dp_r = Arc::clone(&self.data_plane);
                    let ws_r = workspace_id.clone();
                    let mid_r = mid.clone();
                    if let Ok(Ok(true)) = tokio::task::spawn_blocking(move || {
                        dp_r.restore_machine_document(&ws_r, &mid_r)
                    })
                    .await
                    {
                        self.notify_room(&workspace_id.0, DataPlaneRoom::Meta);
                    }
                }
                if self
                    .meta_lifecycle
                    .take_legacy_discard_token(&workspace_id.0)
                {
                    let discarded = dp_discard_legacy_flock_commands(
                        Arc::clone(&self.data_plane),
                        workspace_id.clone(),
                        mid.clone(),
                    )
                    .await;
                    if discarded > 0 {
                        self.notify_room(
                            &workspace_id.0,
                            DataPlaneRoom::FlockDoc {
                                flock_doc_id: format!("{}:mf:{mid}", workspace_id.0),
                            },
                        );
                    }
                }
                let (sessions, tombstoned_opt) = match dp_scan_machine_session_lifecycle(
                    Arc::clone(&self.data_plane),
                    workspace_id.clone(),
                    mid.clone(),
                )
                .await
                {
                    Ok(Some(scan)) => (scan.active, Some(scan.tombstoned)),
                    Ok(None) => {
                        let Ok(sessions) = dp_list_machine_sessions_checked(
                            Arc::clone(&self.data_plane),
                            workspace_id.clone(),
                            mid.clone(),
                        )
                        .await
                        else {
                            return;
                        };
                        (sessions, None)
                    }
                    Err(_) => return,
                };

                let owned_ids: BTreeSet<&str> = sessions
                    .iter()
                    .filter(|s| s.machine_id == mid)
                    .map(|s| s.session_id.as_str())
                    .collect();
                for sid in workspace_slot_session_ids(&self.slots, &workspace_id) {
                    if owned_ids.contains(sid.as_str()) {
                        continue;
                    }
                    let meta_res = dp_read_session_meta_entry(
                        Arc::clone(&self.data_plane),
                        workspace_id.clone(),
                        sid.clone(),
                    )
                    .await;
                    match meta_res {
                        Ok(Some(info)) if info.machine_id == mid && info.is_archived => {
                            self.archive_session(&workspace_id, &sid).await;
                        }
                        Ok(Some(_)) => {
                            self.release_foreign_session(&workspace_id, &sid).await;
                        }
                        Ok(None) => {
                            let established_slot = self
                                .slots
                                .lock()
                                .get(&(workspace_id.0.clone(), sid.clone()))
                                .is_some_and(|slot| {
                                    let guard = slot.lock();
                                    guard.warm.is_some()
                                        || guard.state.is_busy()
                                        || guard.idle_pump.is_some()
                                        || guard.in_flight_turn_id.is_some()
                                });
                            if established_slot {
                                self.release_foreign_session(&workspace_id, &sid).await;
                            }
                        }
                        Err(err) => {
                            lody_telemetry::tracing::warn!(
                                workspace_id = %workspace_id.0,
                                session_id = %sid,
                                error = %err,
                                "keep local slot while session meta lookup failed"
                            );
                        }
                    }
                }
                self.reconcile_moved_sessions(&workspace_id, &owned_ids, &sessions)
                    .await;
                for sid in self.rpc_pending_session_ids_for_workspace(&workspace_id.0) {
                    if owned_ids.contains(sid.as_str()) {
                        continue;
                    }
                    if let Ok(Some(info)) = dp_read_session_meta_entry(
                        Arc::clone(&self.data_plane),
                        workspace_id.clone(),
                        sid.clone(),
                    )
                    .await
                        && (info.machine_id != mid || info.is_archived || info.is_deleted)
                    {
                        self.clear_all_rpc_pending_turns(&workspace_id.0, &sid);
                    }
                }

                for info in &sessions {
                    if info.machine_id != mid {
                        continue;
                    }
                    if info.is_deleted {
                        if self.needs_session_cleanup(&workspace_id.0, &info.session_id) {
                            self.close_session_all_resources_with_sessions(
                                &workspace_id,
                                &info.session_id,
                                false,
                                Some(&sessions),
                            )
                            .await;
                        }
                        self.cleanup_deleted_session_worktree(&workspace_id, info)
                            .await;
                        continue;
                    }
                    if info.is_archived {
                        if self.needs_session_cleanup(&workspace_id.0, &info.session_id) {
                            self.close_session_all_resources_with_sessions(
                                &workspace_id,
                                &info.session_id,
                                true,
                                Some(&sessions),
                            )
                            .await;
                            self.schedule_native_session_archive(
                                &workspace_id,
                                &info.session_id,
                                true,
                            );
                        } else {
                            self.observe_native_archive_state(
                                &workspace_id,
                                &info.session_id,
                                true,
                            );
                        }
                        continue;
                    }
                    self.observe_native_archive_state(&workspace_id, &info.session_id, false);
                    if self.record_active_session_observed(
                        &workspace_id.0,
                        &info.session_id,
                        info.owner_user_id.as_deref(),
                    ) {
                        self.close_session_all_resources_with_sessions(
                            &workspace_id,
                            &info.session_id,
                            false,
                            Some(&sessions),
                        )
                        .await;
                    }
                    if let Some(tombstones) = self.archived_sessions.read().as_ref() {
                        clear_archive_tombstone(tombstones, &workspace_id, &info.session_id);
                    }
                    evict_archived_idle_slot(&self.slots, &workspace_id, &info.session_id);
                    if let Some(cancel_marker) = info
                        .last_canceled_turn
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    {
                        let res = resolve_meta_cancel_async(
                            Arc::clone(&self.data_plane),
                            workspace_id.clone(),
                            info.session_id.clone(),
                            cancel_marker,
                        )
                        .await;
                        self.apply_resolved_doc_cancel(&workspace_id, &info.session_id, res)
                            .await;
                    }
                    let mut needs_check = (info.latest_user_msg_id.is_some()
                        && info.latest_user_msg_id != info.last_handled_user_msg_id)
                        || info.processing_user_msg_id.is_some()
                        || info.message_queue_updated_at.is_some()
                        || self.has_rpc_pending_turn(&workspace_id.0, &info.session_id);
                    if !needs_check {
                        needs_check = self.has_pending_roost_steer(&workspace_id, info).await;
                    }
                    if needs_check {
                        self.schedule_session_drain(workspace_id.clone(), info.session_id.clone());
                    }
                    self.wake_history_sync_slot(&workspace_id, &info.session_id);
                }
                self.reconcile_collaboration_stops(&workspace_id).await;
                if let Some(tombstoned) = tombstoned_opt {
                    self.apply_tombstoned_deleted_sessions(&workspace_id, tombstoned, &sessions)
                        .await;
                } else {
                    self.reconcile_tombstoned_deleted_sessions(&workspace_id, &mid, &sessions)
                        .await;
                }
                drop(_meta_guard);
                process_delete_local_project_commands(self, &workspace_id).await;
            }
            DataPlaneRoom::Doc { doc_id } => {
                let Some(session_id) = doc_id.strip_prefix("session-").map(ToOwned::to_owned)
                else {
                    return;
                };
                let meta = match dp_read_session_meta_entry(
                    Arc::clone(&self.data_plane),
                    workspace_id.clone(),
                    session_id.clone(),
                )
                .await
                {
                    Ok(Some(meta)) => meta,
                    Ok(None) | Err(_) => return,
                };
                if meta.machine_id != mid || meta.is_deleted {
                    if self.needs_session_cleanup(&workspace_id.0, &session_id) {
                        self.release_foreign_session(&workspace_id, &session_id)
                            .await;
                    }
                    if meta.machine_id == mid && meta.is_deleted {
                        self.cleanup_deleted_session_worktree(&workspace_id, &meta)
                            .await;
                    }
                    return;
                }
                if meta.is_archived {
                    if self.needs_session_cleanup(&workspace_id.0, &session_id) {
                        self.archive_session(&workspace_id, &session_id).await;
                    }
                    return;
                }
                self.wake_history_sync_slot(&workspace_id, &session_id);
                if let Some(ctrl) = dp_read_session_control(
                    Arc::clone(&self.data_plane),
                    workspace_id.clone(),
                    session_id.clone(),
                )
                .await
                {
                    if let Some(slot) = self
                        .slots
                        .lock()
                        .get(&(workspace_id.0.clone(), session_id.clone()))
                        .cloned()
                    {
                        slot.lock().queued_inputs = ctrl.queued_count;
                    }
                    let res = resolve_doc_cancel_async(
                        Arc::clone(&self.data_plane),
                        workspace_id.clone(),
                        session_id.clone(),
                        mid.clone(),
                        &ctrl,
                    )
                    .await;
                    self.apply_resolved_doc_cancel(&workspace_id, &session_id, res)
                        .await;
                }
                self.check_permission_replies(&workspace_id, &session_id)
                    .await;
                self.slot_for(&workspace_id, &session_id)
                    .lock()
                    .doc_repair_requested = true;
                self.schedule_session_drain(workspace_id, session_id);
            }
            DataPlaneRoom::RoostStream { session_id } => {
                if let Ok(Some(meta)) = dp_read_session_meta_entry(
                    Arc::clone(&self.data_plane),
                    workspace_id.clone(),
                    session_id.clone(),
                )
                .await
                {
                    if meta.machine_id != mid || meta.is_deleted {
                        if self.needs_session_cleanup(&workspace_id.0, &session_id) {
                            self.release_foreign_session(&workspace_id, &session_id)
                                .await;
                        }
                        if meta.machine_id == mid && meta.is_deleted {
                            self.cleanup_deleted_session_worktree(&workspace_id, &meta)
                                .await;
                        }
                        return;
                    }
                    if meta.is_archived {
                        if self.needs_session_cleanup(&workspace_id.0, &session_id) {
                            self.archive_session(&workspace_id, &session_id).await;
                        }
                        return;
                    }
                }
                self.wake_history_sync_slot(&workspace_id, &session_id);
                self.check_permission_replies(&workspace_id, &session_id)
                    .await;
                self.slot_for(&workspace_id, &session_id)
                    .lock()
                    .doc_repair_requested = true;
                self.schedule_session_drain(workspace_id, session_id);
            }
        }
    }

    pub(super) async fn check_permission_replies(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
    ) {
        let (owners, is_roost) = {
            let slots = self.slots.lock();
            let Some(slot) = slots.get(&(workspace_id.0.clone(), session_id.to_string())) else {
                return;
            };
            let guard = slot.lock();
            let SessionPhase::Running(running) = &guard.state.phase else {
                return;
            };
            let owners: BTreeSet<_> = running
                .pending_permissions
                .keys()
                .filter_map(|request_id| guard.pending_perm_meta.get(request_id))
                .filter(|meta| meta.owner.generation == running.generation)
                .map(|meta| meta.owner.clone())
                .collect();
            if owners.is_empty() {
                return;
            }
            (owners, guard.is_roost)
        };
        let encrypted = self.is_workspace_encrypted(workspace_id);
        let gateway = if encrypted {
            self.e2ee_gateway
                .as_ref()
                .and_then(std::sync::Weak::upgrade)
        } else {
            None
        };
        let meta_fields = if encrypted {
            let dp = Arc::clone(&self.data_plane);
            let ws = workspace_id.clone();
            let sid = session_id.to_owned();
            tokio::task::spawn_blocking(move || dp.read_session_meta_fields_map(&ws, &sid))
                .await
                .ok()
                .and_then(Result::ok)
                .flatten()
        } else {
            None
        };
        let sink = self.history_sink_for(workspace_id, session_id, is_roost);
        for owner in owners {
            for (tool, item, decision) in sink.permission_replies(&owner).await {
                if encrypted {
                    let Some(gw) = gateway.as_ref() else {
                        continue;
                    };
                    let outcome = &item["permissionRequest"]["outcome"];
                    if !crate::machine_input_intent::verify_synced_permission_response(
                        gw.as_ref(),
                        workspace_id,
                        &self.deps.machine_id,
                        session_id,
                        &decision.request_id,
                        outcome,
                        &item,
                        meta_fields.as_ref(),
                    )
                    .await
                    {
                        lody_telemetry::tracing::debug!(
                            workspace_id = %workspace_id.0,
                            session_id,
                            request_id = %decision.request_id,
                            "ignoring unverified encrypted synced permission response"
                        );
                        continue;
                    }
                }
                self.apply_permission_reply(
                    workspace_id,
                    session_id,
                    &decision,
                    Some((&owner, &tool)),
                )
                .await;
            }
        }
    }

    async fn apply_resolved_doc_cancel(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        res: DocCancelResolution,
    ) {
        if let DocCancelResolution::Apply(resolved) = res {
            let _outcome = self
                .apply_cancel_event_targeted(
                    workspace_id,
                    session_id,
                    resolved.target_turn_id.as_deref(),
                    resolved.pause_inbox,
                    Some(resolved.marker),
                    false,
                )
                .await;
        }
    }

    /// Scans Flock Meta for sessions owned by `mid` whose existence flag (`e["session-<id>"]`)
    /// was removed or set to `false` by permanent deletion (`deleteDoc`), ensuring their runtime
    /// state and owned git worktrees are cleaned up even if they were previously archived.
    async fn reconcile_tombstoned_deleted_sessions(
        &self,
        workspace_id: &WorkspaceId,
        mid: &str,
        scanned_sessions: &[LoroMetaSessionInfo],
    ) {
        let dp = Arc::clone(&self.data_plane);
        let ws = workspace_id.clone();
        let mid_owned = mid.to_string();
        let Ok(Ok(tombstoned)) = tokio::task::spawn_blocking(move || {
            let existence_rows = dp.flock_scan_prefix(&ws, &DataPlaneRoom::Meta, &["e"])?;
            let mut active_rooms: BTreeSet<String> = BTreeSet::new();
            for (mut key, val) in existence_rows {
                if key.len() == 2 && key[1].starts_with("session-") && val.as_bool() == Some(true) {
                    active_rooms.insert(key.swap_remove(1));
                }
            }
            let meta_rows = dp.flock_scan_prefix(&ws, &DataPlaneRoom::Meta, &["m"])?;
            let mut deleted_fields: BTreeMap<String, serde_json::Map<String, Value>> =
                BTreeMap::new();
            for (key, val) in meta_rows {
                if key.len() < 2
                    || !key[1].starts_with("session-")
                    || active_rooms.contains(&key[1])
                {
                    continue;
                }
                let fields = deleted_fields.entry(key[1].clone()).or_default();
                if key.len() == 2
                    && let Some(obj) = val.as_object()
                {
                    for (k, v) in obj {
                        fields.insert(k.clone(), v.clone());
                    }
                } else if key.len() >= 3 {
                    fields.insert(key[2].clone(), val);
                }
            }
            let mut out = Vec::new();
            for (room_id, fields) in deleted_fields {
                let Some(sid) = room_id.strip_prefix("session-") else {
                    continue;
                };
                let info = parse_deleted_meta_info(sid, &fields);
                if info.machine_id == mid_owned {
                    out.push(info);
                }
            }
            Ok::<_, lody_ports::PortError>(out)
        })
        .await
        else {
            return;
        };

        self.apply_tombstoned_deleted_sessions(workspace_id, tombstoned, scanned_sessions)
            .await;
    }

    async fn apply_tombstoned_deleted_sessions(
        &self,
        workspace_id: &WorkspaceId,
        tombstoned: Vec<LoroMetaSessionInfo>,
        scanned_sessions: &[LoroMetaSessionInfo],
    ) {
        for info in tombstoned {
            if self.needs_session_cleanup(&workspace_id.0, &info.session_id) {
                self.close_session_all_resources_with_sessions(
                    workspace_id,
                    &info.session_id,
                    false,
                    Some(scanned_sessions),
                )
                .await;
            }
            self.cleanup_deleted_session_worktree(workspace_id, &info)
                .await;
        }
    }

    /// Cleans up requester-private operation rows and legacy `sessionLaunchConfig`
    /// Flock rows at most once per `(workspace, session)` per process once both
    /// deletions succeed; retries on the next Meta change if either failed.
    async fn cleanup_deleted_session_rows_once(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
    ) {
        let key = (workspace_id.0.clone(), session_id.to_string());
        if self.cleaned_deleted_session_rows.lock().contains(&key) {
            return;
        }
        let inbox = Arc::clone(&self.deps.inbox);
        let dp = Arc::clone(&self.data_plane);
        let ws = workspace_id.clone();
        let mid = self.deps.machine_id.0.clone();
        let sid = session_id.to_string();
        let res = tokio::task::spawn_blocking(move || {
            let ops_res = inbox.delete_requester_session_operations(&sid);
            if let Err(ref err) = ops_res {
                lody_telemetry::tracing::debug!(
                    session_id = %sid,
                    error = %err,
                    "loro_runner.deleted_session_operations_cleanup"
                );
            }
            let flock_res = dp.delete_machine_flock_session_launch_config(&ws, &mid, &sid);
            (ops_res.is_ok(), flock_res)
        })
        .await;
        if let Ok((ops_ok, flock_res)) = res {
            match flock_res {
                Ok(deleted_launch_cfg) => {
                    if deleted_launch_cfg {
                        self.notify_room(
                            &workspace_id.0,
                            DataPlaneRoom::FlockDoc {
                                flock_doc_id: format!(
                                    "{}:mf:{}",
                                    workspace_id.0, self.deps.machine_id.0
                                ),
                            },
                        );
                    }
                    if ops_ok {
                        self.cleaned_deleted_session_rows.lock().insert(key);
                    }
                }
                Err(err) => {
                    lody_telemetry::tracing::debug!(
                        workspace_id = %workspace_id.0,
                        session_id = %session_id,
                        error = %err,
                        "loro_runner.deleted_session_launch_config_cleanup"
                    );
                }
            }
        }
    }

    /// Idempotently removes leftover requester operation rows, legacy
    /// `sessionLaunchConfig` Flock rows, and the on-disk git worktree owned by
    /// a permanently deleted session.
    async fn cleanup_deleted_session_worktree(
        &self,
        workspace_id: &WorkspaceId,
        info: &LoroMetaSessionInfo,
    ) {
        if info.machine_id != self.deps.machine_id.0 {
            return;
        }
        self.cleanup_deleted_session_rows_once(workspace_id, &info.session_id)
            .await;
        // Child sessions inherit their parent's worktree and never own one.
        if info.parent_session_id.is_some() {
            return;
        }
        if !info.use_worktree && !info.is_worktree {
            return;
        }
        if !is_safe_worktree_segment(&info.session_id) {
            return;
        }
        let sid = SessionId(info.session_id.clone());
        let mut candidate_keys: Vec<String> = Vec::new();
        if let Some(pid) = info
            .local_project_id
            .as_deref()
            .filter(|p| is_safe_worktree_segment(p))
        {
            candidate_keys.push(pid.to_string());
        }
        if let Some(project_root) = self
            .resolve_local_project_root_for_cleanup(workspace_id, info)
            .await
        {
            for ts_key in ts_local_repo_keys(&project_root) {
                if !candidate_keys.contains(&ts_key) {
                    candidate_keys.push(ts_key);
                }
            }
        }
        if let Some(repo) = info.repo_full_name.as_deref() {
            let sanitized = repo.trim().replace('/', "---");
            if is_safe_worktree_segment(&sanitized) {
                let key = format!("github---{sanitized}");
                if !candidate_keys.contains(&key) {
                    candidate_keys.push(key);
                }
            }
        }

        let mut seen_paths: BTreeSet<PathBuf> = BTreeSet::new();
        for repo_key in candidate_keys {
            let Ok(wt_path) = self
                .deps
                .worktree
                .resolve_session_worktree_path(&repo_key, &sid)
            else {
                continue;
            };
            if !wt_path.exists() || !seen_paths.insert(wt_path.clone()) {
                continue;
            }
            let lease = WorktreeLease {
                session_id: sid.clone(),
                project_id: LocalProjectId(repo_key),
                branch_name: info.branch_name.clone().unwrap_or_default(),
                base_branch: info
                    .base_branch
                    .clone()
                    .or_else(|| info.project_branch.clone()),
                worktree_path: wt_path,
            };
            let wt_port = Arc::clone(&self.deps.worktree);
            match tokio::task::spawn_blocking(move || wt_port.release_worktree(&lease)).await {
                Ok(res) => res.log_warn_if_err("loro_runner.cleanup_deleted_worktree"),
                Err(err) => {
                    lody_telemetry::tracing::warn!(
                        workspace_id = %workspace_id.0,
                        session_id = %info.session_id,
                        error = %err,
                        "loro_runner.cleanup_deleted_worktree join failed"
                    );
                }
            }
        }
    }

    async fn resolve_local_project_root_for_cleanup(
        &self,
        workspace_id: &WorkspaceId,
        info: &LoroMetaSessionInfo,
    ) -> Option<PathBuf> {
        if let Some(pid) = &info.local_project_id {
            let dp = Arc::clone(&self.data_plane);
            let ws = workspace_id.clone();
            let mid = self.deps.machine_id.0.clone();
            let pid_owned = pid.clone();
            if let Ok(Ok(Some(root))) = tokio::task::spawn_blocking(move || {
                dp.read_local_project_root(&ws, &mid, &pid_owned)
            })
            .await
            {
                return Some(root);
            }
            let deps_clone = Arc::clone(&self.deps);
            let ws_clone = workspace_id.clone();
            let project_id = LocalProjectId(pid.clone());
            if let Ok(Ok(Some(rec))) = tokio::task::spawn_blocking(move || {
                crate::project_ops::get_session_project(&deps_clone, &ws_clone, &project_id)
            })
            .await
            {
                return Some(rec.root_path);
            }
        }
        info.local_project_path.as_deref().map(PathBuf::from)
    }
}

fn is_safe_worktree_segment(raw: &str) -> bool {
    !raw.is_empty()
        && raw.trim() == raw
        && raw != "."
        && raw != ".."
        && !raw.contains(['/', '\\', '\0'])
        && !raw.contains("..")
}

fn non_empty_trimmed_str(val: Option<&Value>) -> Option<String> {
    val.and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
}

fn parse_deleted_meta_info(
    session_id: &str,
    fields: &serde_json::Map<String, Value>,
) -> LoroMetaSessionInfo {
    let project_obj = fields.get("project").and_then(Value::as_object);
    let project_kind = project_obj
        .and_then(|p| non_empty_trimmed_str(p.get("kind")))
        .or_else(|| non_empty_trimmed_str(fields.get("projectKind")));
    let local_project_id = project_obj
        .and_then(|p| non_empty_trimmed_str(p.get("localProjectId")))
        .or_else(|| non_empty_trimmed_str(fields.get("localProjectId")));
    let local_project_path = project_obj
        .and_then(|p| non_empty_trimmed_str(p.get("path")))
        .or_else(|| non_empty_trimmed_str(fields.get("localProjectPath")));
    let use_worktree = project_obj
        .and_then(|p| p.get("useWorktree").and_then(Value::as_bool))
        .or_else(|| fields.get("useWorktree").and_then(Value::as_bool))
        .unwrap_or(false);
    let is_worktree = fields
        .get("isWorktree")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let project_branch = project_obj.and_then(|p| non_empty_trimmed_str(p.get("branch")));
    let base_branch = non_empty_trimmed_str(fields.get("baseBranch"));
    let branch_name = non_empty_trimmed_str(fields.get("branchName"));
    let parent_session_id = non_empty_trimmed_str(fields.get("parentSessionId"));
    let is_gitlab_project = project_kind.as_deref() == Some("gitlab");
    let repo_full_name = if is_gitlab_project {
        None
    } else {
        project_obj
            .and_then(|p| non_empty_trimmed_str(p.get("repoFullName")))
            .or_else(|| non_empty_trimmed_str(fields.get("repoFullName")))
    };
    let gitlab_remote = is_gitlab_project
        .then(|| {
            project_obj
                .and_then(|p| p.get("remoteRepo"))
                .and_then(Value::as_object)
        })
        .flatten();
    let gitlab_base_url = gitlab_remote.and_then(|r| non_empty_trimmed_str(r.get("baseUrl")));
    let gitlab_repo_path = gitlab_remote.and_then(|r| non_empty_trimmed_str(r.get("repoPath")));
    LoroMetaSessionInfo {
        session_id: session_id.to_string(),
        machine_id: fields
            .get("machineId")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        owner_user_id: non_empty_trimmed_str(fields.get("userId")),
        agent_config_id: non_empty_trimmed_str(fields.get("agentConfigId")),
        cli_type: fields
            .get("cliType")
            .and_then(Value::as_str)
            .unwrap_or("builtin")
            .to_string(),
        agent_type: fields
            .get("agentType")
            .and_then(Value::as_str)
            .unwrap_or("codex")
            .to_string(),
        project_kind,
        local_project_id,
        local_project_path,
        use_worktree,
        is_worktree,
        project_branch,
        base_branch,
        branch_name,
        parent_session_id,
        repo_full_name,
        gitlab_base_url,
        gitlab_repo_path,
        acp_session_id: None,
        history_backend: non_empty_trimmed_str(fields.get("historyBackend")),
        message_queue_updated_at: None,
        latest_user_msg_id: None,
        last_handled_user_msg_id: None,
        processing_user_msg_id: None,
        last_canceled_turn: None,
        is_archived: true,
        is_deleted: true,
    }
}

#[cfg(test)]
mod deleted_row_cleanup_tests {
    use super::*;
    use crate::DaemonDependencies;
    use crate::attachments::LocalSessionAttachmentStore;
    use crate::test_support::{
        NoopAcp, NoopArtifacts, NoopDiff, NoopHistory, NoopProjects, NoopWorktree,
    };
    use crate::{SystemClock, SystemIdGenerator};
    use lody_ports::{
        ClockPort, DataPlaneDelta, DataPlaneSyncPort, DataPlaneSyncResult, EnginePort,
        EpochKeyMaterial, IdGeneratorPort, InboxStorePort, MachineId, ManagedArtifactSource,
        PortError, PortErrorKind, PortResult, QueuedDraftItem, SessionAttachmentPort,
        SessionMetaSnapshot, StaticMachineIdentity, StorageLeaseMode, UnavailableAutomationSandbox,
        UnavailableAutomationStore, UnavailableGithubPollerClient, UnavailablePrPollerStore,
        UnavailablePtyPort, UnavailableScheduleLedger, UnavailableScheduleRepo,
        WorkspaceSecurityMode,
    };
    use parking_lot::RwLock;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

    struct StubEngine;
    impl EnginePort for StubEngine {
        fn is_connected(&self) -> bool {
            false
        }
        fn read_workspace_security_mode(
            &self,
            _: &WorkspaceId,
        ) -> PortResult<WorkspaceSecurityMode> {
            Ok(WorkspaceSecurityMode::Plaintext)
        }
        fn read_session_meta(
            &self,
            _: &WorkspaceId,
            _: &SessionId,
        ) -> PortResult<Option<SessionMetaSnapshot>> {
            Ok(None)
        }
        fn upsert_session_meta(&self, _: &SessionMetaSnapshot) -> PortResult<()> {
            Ok(())
        }
        fn promote_next_queued_draft(
            &self,
            _: &WorkspaceId,
            _: &SessionId,
        ) -> PortResult<Option<QueuedDraftItem>> {
            Ok(None)
        }
        fn set_message_queue_paused(
            &self,
            _: &WorkspaceId,
            _: &SessionId,
            _: bool,
        ) -> PortResult<()> {
            Ok(())
        }
        fn install_workspace_epoch_keys(
            &self,
            _: &WorkspaceId,
            _: &[EpochKeyMaterial],
        ) -> PortResult<()> {
            Ok(())
        }
    }

    struct CountingInbox {
        calls: AtomicUsize,
        fail_next: AtomicBool,
    }
    impl InboxStorePort for CountingInbox {
        fn store_name(&self) -> &'static str {
            "counting"
        }
        fn admit_turn(
            &self,
            _: &lody_ports::AdmittedTurnInput,
        ) -> PortResult<lody_ports::AdmissionVerdict> {
            unreachable!()
        }
        fn claim_next_runnable(
            &self,
            _: &WorkspaceId,
            _: &SessionId,
        ) -> PortResult<Option<lody_ports::AdmittedTurnInput>> {
            Ok(None)
        }
        fn update_submission_stage(
            &self,
            _: &WorkspaceId,
            _: &SessionId,
            _: &lody_ports::TurnId,
            _: lody_ports::SubmissionStage,
        ) -> PortResult<()> {
            Ok(())
        }
        fn is_inbox_paused(&self, _: &WorkspaceId, _: &SessionId) -> PortResult<bool> {
            Ok(false)
        }
        fn set_inbox_paused(&self, _: &WorkspaceId, _: &SessionId, _: bool) -> PortResult<()> {
            Ok(())
        }
        fn delete_requester_session_operations(&self, _: &str) -> PortResult<usize> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            if self.fail_next.swap(false, Ordering::SeqCst) {
                return Err(PortError::new(PortErrorKind::Unavailable, "transient"));
            }
            Ok(1)
        }
    }

    struct CountingDataPlane {
        calls: AtomicUsize,
        fail_next: AtomicBool,
    }
    impl DataPlaneSyncPort for CountingDataPlane {
        fn export_room_delta(
            &self,
            _: &WorkspaceId,
            _: &DataPlaneRoom,
            _: Option<&str>,
        ) -> PortResult<DataPlaneSyncResult> {
            Ok(DataPlaneSyncResult {
                server_version: None,
                payload: None,
            })
        }
        fn import_room_delta(
            &self,
            _: &WorkspaceId,
            _: &DataPlaneRoom,
            _: DataPlaneDelta,
        ) -> PortResult<Option<String>> {
            Ok(None)
        }
        fn delete_machine_flock_session_launch_config(
            &self,
            _: &WorkspaceId,
            _: &str,
            _: &str,
        ) -> PortResult<bool> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            if self.fail_next.swap(false, Ordering::SeqCst) {
                return Err(PortError::new(PortErrorKind::Unavailable, "transient"));
            }
            Ok(false)
        }
    }

    #[tokio::test]
    async fn deleted_session_row_cleanup_runs_once_per_session_and_retries_after_failure() {
        let dir = tempfile::tempdir().expect("tempdir");
        let clock: Arc<dyn ClockPort> = Arc::new(SystemClock::new());
        let ids: Arc<dyn IdGeneratorPort> = Arc::new(SystemIdGenerator::new());
        let mid = MachineId("m-clean".to_string());
        let inbox = Arc::new(CountingInbox {
            calls: AtomicUsize::new(0),
            fail_next: AtomicBool::new(false),
        });
        let dp = Arc::new(CountingDataPlane {
            calls: AtomicUsize::new(0),
            fail_next: AtomicBool::new(false),
        });
        let attachments: Arc<dyn SessionAttachmentPort> =
            Arc::new(LocalSessionAttachmentStore::new(
                mid.0.clone(),
                dir.path().to_path_buf(),
                Arc::clone(&clock),
                Arc::clone(&ids),
            ));
        let deps = Arc::new(DaemonDependencies {
            machine_id: mid.clone(),
            identity: Arc::new(StaticMachineIdentity(mid)),
            default_cwd: dir.path().to_path_buf(),
            shell_command: ("/bin/sh".to_string(), Vec::new()),
            agent_env_builder: Arc::new(|_| BTreeMap::new()),
            terminal_env_builder: Arc::new(|_| BTreeMap::new()),
            storage_lease_mode: StorageLeaseMode::OnlineHost,
            storage_lease: None,
            engine: Arc::new(StubEngine),
            history: Arc::new(NoopHistory),
            inbox: Arc::clone(&inbox) as Arc<dyn InboxStorePort>,
            projects: Arc::new(NoopProjects),
            schedule_repo: Arc::new(UnavailableScheduleRepo),
            schedule_ledger: Arc::new(UnavailableScheduleLedger),
            automation_store: Arc::new(UnavailableAutomationStore),
            automation_sandbox: Arc::new(UnavailableAutomationSandbox),
            pr_poller_store: Arc::new(UnavailablePrPollerStore),
            github_poller: Arc::new(UnavailableGithubPollerClient),
            diff_store: Arc::new(NoopDiff),
            artifacts: Arc::new(NoopArtifacts(ManagedArtifactSource::Disabled)),
            acp: Arc::new(NoopAcp),
            pty: Arc::new(UnavailablePtyPort),
            worktree: Arc::new(NoopWorktree),
            backend: None,
            clock,
            ids,
        });
        let runner = LoroSessionRunner::new(
            deps,
            Arc::clone(&dp) as Arc<dyn DataPlaneSyncPort>,
            attachments,
            Arc::new(RwLock::new(None)),
            None,
            Duration::from_secs(5),
            Duration::from_secs(5),
            Duration::from_secs(5),
        );
        let ws = WorkspaceId("ws-del".to_string());

        // Succeeds on first call; second Meta change must not touch either store again.
        runner
            .cleanup_deleted_session_rows_once(&ws, "sess-1")
            .await;
        runner
            .cleanup_deleted_session_rows_once(&ws, "sess-1")
            .await;
        assert_eq!(inbox.calls.load(Ordering::SeqCst), 1);
        assert_eq!(dp.calls.load(Ordering::SeqCst), 1);

        // If one deletion fails, the next Meta change retries; once both succeed, it stops.
        dp.fail_next.store(true, Ordering::SeqCst);
        runner
            .cleanup_deleted_session_rows_once(&ws, "sess-2")
            .await;
        assert_eq!(inbox.calls.load(Ordering::SeqCst), 2);
        assert_eq!(dp.calls.load(Ordering::SeqCst), 2);

        runner
            .cleanup_deleted_session_rows_once(&ws, "sess-2")
            .await;
        assert_eq!(inbox.calls.load(Ordering::SeqCst), 3);
        assert_eq!(dp.calls.load(Ordering::SeqCst), 3);

        runner
            .cleanup_deleted_session_rows_once(&ws, "sess-2")
            .await;
        assert_eq!(inbox.calls.load(Ordering::SeqCst), 3);
        assert_eq!(dp.calls.load(Ordering::SeqCst), 3);
    }
}
