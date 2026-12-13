use super::LoroSessionRunner;
use crate::kernel_action_exec::{SessionSlot, dp_read_session_control};
use crate::loro_cancel::{
    DocCancelResolution, resolve_doc_cancel_async, resolve_meta_cancel_async,
};
use crate::loro_local_project_delete::process_delete_local_project_commands;
use crate::loro_session_lifecycle::{
    clear_archive_tombstone, dp_discard_legacy_flock_commands, dp_list_machine_sessions_checked,
    dp_read_session_meta_entry, evict_archived_idle_slot, evict_slot_and_take_rescan,
    evict_slot_if_same, wait_for_slot_drain_finish, workspace_slot_session_ids,
};
use lody_kernel::{KernelEvent, SessionPhase};
use lody_ports::{DataPlaneRoom, WorkspaceId};
use std::collections::BTreeSet;
use std::sync::Arc;
use std::time::Duration;

impl LoroSessionRunner {
    pub(crate) async fn archive_session(&self, workspace_id: &WorkspaceId, session_id: &str) {
        self.clear_all_rpc_pending_turns(&workspace_id.0, session_id);
        self.clear_startup_recovery_for_session(&workspace_id.0, session_id);
        let slot_opt = self
            .slots
            .lock()
            .get(&(workspace_id.0.clone(), session_id.to_string()))
            .cloned();
        if let Some(slot) = slot_opt {
            let (is_roost, port) = {
                let mut guard = slot.lock();
                guard.turn_cancel.cancel();
                guard.resolve_cancel_waiters();
                guard.drain_wake.notify_one();
                guard.resolved_workdir = None;
                (
                    guard.is_roost,
                    guard.warm.as_ref().map(|w| Arc::clone(&w.port)),
                )
            };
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
            if evict_slot_if_same(&self.slots, workspace_id, session_id, &slot) {
                self.push_presence(&workspace_id.0, session_id, None);
            }
        }
    }

    fn has_local_session_runtime_state(&self, workspace_id: &str, session_id: &str) -> bool {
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

    pub(super) async fn handle_room_changed(&self, workspace_id: WorkspaceId, room: DataPlaneRoom) {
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
                                flock_doc_id: expected_mf,
                            },
                        );
                    }
                    process_delete_local_project_commands(self, &workspace_id).await;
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
                let Ok(sessions) = dp_list_machine_sessions_checked(
                    Arc::clone(&self.data_plane),
                    workspace_id.clone(),
                    mid.clone(),
                )
                .await
                else {
                    return;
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

                for info in sessions {
                    if info.machine_id != mid {
                        continue;
                    }
                    if info.is_deleted {
                        if self.has_local_session_runtime_state(&workspace_id.0, &info.session_id) {
                            self.release_foreign_session(&workspace_id, &info.session_id)
                                .await;
                        }
                        continue;
                    }
                    if info.is_archived {
                        if self.has_local_session_runtime_state(&workspace_id.0, &info.session_id) {
                            self.archive_session(&workspace_id, &info.session_id).await;
                        }
                        continue;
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
                        needs_check = self.has_pending_roost_steer(&workspace_id, &info).await;
                    }
                    if needs_check {
                        self.schedule_session_drain(workspace_id.clone(), info.session_id.clone());
                    }
                    self.wake_history_sync_slot(&workspace_id, &info.session_id);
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
                    if self.has_local_session_runtime_state(&workspace_id.0, &session_id) {
                        self.release_foreign_session(&workspace_id, &session_id)
                            .await;
                    }
                    return;
                }
                if meta.is_archived {
                    if self.has_local_session_runtime_state(&workspace_id.0, &session_id) {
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
                        if self.has_local_session_runtime_state(&workspace_id.0, &session_id) {
                            self.release_foreign_session(&workspace_id, &session_id)
                                .await;
                        }
                        return;
                    }
                    if meta.is_archived {
                        if self.has_local_session_runtime_state(&workspace_id.0, &session_id) {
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
        let sink = self.history_sink_for(workspace_id, session_id, is_roost);
        for owner in owners {
            for (tool, decision) in sink.permission_replies(&owner).await {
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
}
