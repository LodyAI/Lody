use super::LoroSessionRunner;
use crate::kernel_action_exec::{SessionSlot, dp_read_session_control};
use crate::loro_cancel::{
    DocCancelResolution, resolve_doc_cancel_async, resolve_meta_cancel_async,
};
use crate::loro_local_project_delete::process_delete_local_project_commands;
use crate::loro_session_lifecycle::{
    clear_archive_tombstone, dp_discard_legacy_flock_commands, dp_read_session_meta_entry,
    dp_scan_machine_session_lifecycle, evict_archived_idle_slot, evict_slot_and_take_rescan,
    wait_for_slot_drain_finish,
};
use crate::session_history_sink::active_turn_id;
use crate::worktree_archive::is_safe_worktree_segment;
use lody_kernel::{KernelEvent, SessionPhase};
use lody_ports::{
    DataPlaneRoom, LocalProjectId, LoroMetaSessionInfo, MachineSessionLifecycleScan, SessionId,
    UserId, WorkspaceId, WorktreeLease,
};
use lody_telemetry::ResultObserveExt as _;
use std::collections::BTreeSet;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;
use tokio::sync::Notify;

#[derive(Default)]
pub(crate) struct AgentRepublishWorkerSignal {
    pub(crate) dirty: AtomicBool,
    pub(crate) notify: Notify,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct SessionRuntimeInstance {
    pub agent_instance_id: String,
    pub active_turn_id: Option<String>,
    pub stopping: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum StopInstanceOutcome {
    /// Target matched under `slot.lock()`, was stopped and evicted.
    Stopped { rescan_requested: bool },
    /// Slot missing, ownership lost, archived, or instance/turn/requester did not match.
    /// No pending queue entries, cancel tokens, or slot state were modified.
    StaleOrMismatch,
    /// The slot is changing turns or already being retired.
    Busy,
    /// Retirement failed, ownership changed, or the drain did not finish.
    Unconfirmed,
}

impl LoroSessionRunner {
    pub(crate) fn session_runtime_instance(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
    ) -> Option<SessionRuntimeInstance> {
        let slot = self
            .slots
            .lock()
            .get(&(workspace_id.0.clone(), session_id.to_string()))
            .cloned()?;
        let guard = slot.lock();
        if guard.ownership_lost || guard.state.is_archived() {
            return None;
        }
        let warm = guard.warm.as_ref()?;
        Some(SessionRuntimeInstance {
            agent_instance_id: warm.instance_id.clone(),
            active_turn_id: active_turn_id(&guard.state).map(ToOwned::to_owned),
            stopping: guard.stopping,
        })
    }

    /// Atomically verifies `(agent_instance_id, active_turn_id, requester)` under `slot.lock()`
    /// before entering shutdown. Unlike `stop_session_runtime`, this never clears
    /// `rpc_pending_turns` or startup recovery records and never retires a different warm agent.
    pub(crate) async fn stop_session_instance(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        expected_instance_id: &str,
        expected_turn_id: Option<&str>,
        requester: &UserId,
    ) -> StopInstanceOutcome {
        let Some(slot) = self
            .slots
            .lock()
            .get(&(workspace_id.0.clone(), session_id.to_string()))
            .cloned()
        else {
            return StopInstanceOutcome::StaleOrMismatch;
        };
        let (is_roost, warm, turn_id, actions, retire_guard) = {
            let mut guard = slot.lock();
            if guard.ownership_lost {
                return StopInstanceOutcome::StaleOrMismatch;
            }
            if guard.stopping {
                return StopInstanceOutcome::Busy;
            }
            if guard.state.is_archived() {
                return StopInstanceOutcome::StaleOrMismatch;
            }
            let turn_id = active_turn_id(&guard.state).map(ToOwned::to_owned);
            if turn_id.as_deref() != expected_turn_id {
                return StopInstanceOutcome::StaleOrMismatch;
            }
            if turn_id.is_some() && guard.in_flight_human_requester.as_ref() != Some(requester) {
                return StopInstanceOutcome::StaleOrMismatch;
            }
            // The drain can claim a new turn before SubmitInput advances the
            // kernel. An idle snapshot must not be used to stop that turn.
            if turn_id.is_none() && (guard.drain_active || guard.in_flight_turn_id.is_some()) {
                return StopInstanceOutcome::Busy;
            }
            let Ok(retire_guard) = Arc::clone(&guard.retire_lock).try_lock_owned() else {
                return StopInstanceOutcome::Busy;
            };
            // Claim the exact port before interrupting the kernel. Background
            // retirement would swallow the acknowledgement of terminate().
            let Some(warm) = guard
                .warm
                .take_if(|warm| warm.instance_id == expected_instance_id)
            else {
                return StopInstanceOutcome::StaleOrMismatch;
            };
            guard.stopping = true;
            guard.turn_cancel.cancel();
            guard.resolve_cancel_waiters();
            guard.drain_wake.notify_one();
            guard
                .history_sync_tx
                .send_modify(|seq| *seq = seq.wrapping_add(1));
            guard.resolved_workdir = None;
            let actions = self.step_locked(
                &mut guard,
                session_id,
                KernelEvent::ArchiveRequested,
                "archive_requested",
            );
            (guard.is_roost, warm, turn_id, actions, retire_guard)
        };
        if let (Some(turn_id), Some(acp_turn_id)) = (turn_id, warm.port.last_adapter_turn_id()) {
            self.history_sink_for(workspace_id, session_id, is_roost)
                .record_adapter_turn_id(&format!("assistant-{turn_id}"), &acp_turn_id)
                .await;
        }
        let stopped = {
            SessionSlot::stop_idle_pump(&slot).await;
            let sink = self.history_sink_for(workspace_id, session_id, is_roost);
            self.execute_cancel_action_sequence(
                workspace_id,
                session_id,
                &slot,
                &sink,
                Some(&warm.port),
                actions,
            )
            .await;
            warm.active_generation
                .store(0, std::sync::atomic::Ordering::SeqCst);
            matches!(
                tokio::task::spawn_blocking(move || warm.port.terminate()).await,
                Ok(Ok(()))
            )
        };
        // An ownership handoff finishing the drain also needs this per-slot lock.
        drop(retire_guard);
        let drain_wait = self.cancel_drain_timeout + self.settling_timeout + Duration::from_secs(2);
        wait_for_slot_drain_finish(&slot, drain_wait).await;
        let drained = {
            let mut guard = slot.lock();
            guard.resolved_workdir = None;
            drop(guard.worktree_lease.take());
            !guard.drain_active && !guard.ownership_lost
        };
        let (evicted, rescan_requested) =
            evict_slot_and_take_rescan(&self.slots, workspace_id, session_id, &slot);
        if evicted {
            self.push_presence(&workspace_id.0, session_id, None);
        }
        if stopped && drained && evicted {
            StopInstanceOutcome::Stopped { rescan_requested }
        } else {
            StopInstanceOutcome::Unconfirmed
        }
    }

    pub(crate) async fn archive_session(&self, workspace_id: &WorkspaceId, session_id: &str) {
        self.close_session_all_resources(workspace_id, session_id, true)
            .await;
        self.schedule_native_session_archive(workspace_id, session_id, true);
        self.schedule_archived_worktree_removal(workspace_id, session_id);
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
                guard
                    .history_sync_tx
                    .send_modify(|seq| *seq = seq.wrapping_add(1));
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

    pub(crate) async fn release_foreign_session_with_seq(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        pre_meta_read_seq: u64,
    ) {
        // Guard against stale Doc/RoostStream reads racing with ownership returning A -> B -> A
        // and accepting a fresh RPC offer before teardown runs.
        if self.clear_rpc_pending_turns_before_ownership_loss(
            workspace_id,
            session_id,
            pre_meta_read_seq,
        ) {
            self.reschedule_if_owned_in_meta(workspace_id, session_id)
                .await;
            return;
        }
        self.close_session_all_resources(workspace_id, session_id, false)
            .await;
    }

    pub(crate) async fn release_foreign_session_runtime(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
    ) {
        let pre_read_seq = self.rpc_offer_seq.load(std::sync::atomic::Ordering::SeqCst);
        let retained_newer = self.clear_rpc_pending_turns_before_ownership_loss(
            workspace_id,
            session_id,
            pre_read_seq,
        );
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
                guard
                    .history_sync_tx
                    .send_modify(|seq| *seq = seq.wrapping_add(1));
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
                if rescan_requested || retained_newer {
                    self.reschedule_if_owned_in_meta(workspace_id, session_id)
                        .await;
                }
            }
        } else if retained_newer {
            self.reschedule_if_owned_in_meta(workspace_id, session_id)
                .await;
        }
    }

    pub(super) fn clear_startup_recovery_for_session(&self, workspace_id: &str, session_id: &str) {
        self.startup_recovered_sessions
            .lock()
            .retain(|(ws, sid, _)| !(ws == workspace_id && sid == session_id));
    }

    pub(crate) fn schedule_coalesced_machine_agent_republish(
        &self,
        workspace_id: WorkspaceId,
        expected_mf: String,
    ) {
        if self.shutdown_token.is_cancelled() {
            return;
        }
        let Ok(rt_handle) = tokio::runtime::Handle::try_current() else {
            return;
        };
        let ws_key = workspace_id.0.clone();
        let (signal, is_new) = {
            let mut workers = self.agent_republish_workers.lock();
            if let Some(existing) = workers.get(&ws_key) {
                (Arc::clone(existing), false)
            } else {
                let created = Arc::new(AgentRepublishWorkerSignal::default());
                workers.insert(ws_key.clone(), Arc::clone(&created));
                (created, true)
            }
        };
        signal.dirty.store(true, Ordering::Release);
        signal.notify.notify_one();
        if !is_new {
            return;
        }
        let runner = self.clone();
        let cancel = self.shutdown_token.clone();
        self.spawn_tracked_task(&rt_handle, async move {
            const COALESCE_DELAY_MS: u64 = 1_000;
            const ERROR_RETRY_DELAY_MS: u64 = 30_000;
            let mut coalesce_deadline_ms: Option<u64> = None;
            let mut probe_deadline_ms: Option<u64> = None;

            loop {
                if cancel.is_cancelled() {
                    break;
                }
                let now_ms = runner.deps.clock.now_monotonic_ms().as_u64();
                if signal.dirty.swap(false, Ordering::AcqRel) && coalesce_deadline_ms.is_none() {
                    // Fixed 1s coalesce window from the first event; later events do not reset it.
                    coalesce_deadline_ms = Some(now_ms.saturating_add(COALESCE_DELAY_MS));
                }
                let next_deadline_ms = match (coalesce_deadline_ms, probe_deadline_ms) {
                    (Some(a), Some(b)) => Some(a.min(b)),
                    (Some(a), None) => Some(a),
                    (None, Some(b)) => Some(b),
                    (None, None) => None,
                };
                match next_deadline_ms {
                    Some(deadline_ms) => {
                        let remaining_ms = deadline_ms.saturating_sub(now_ms);
                        tokio::select! {
                            biased;
                            () = cancel.cancelled() => break,
                            () = signal.notify.notified() => continue,
                            () = tokio::time::sleep(Duration::from_millis(remaining_ms)) => {}
                        }
                    }
                    None => {
                        tokio::select! {
                            biased;
                            () = cancel.cancelled() => break,
                            () = signal.notify.notified() => continue,
                        }
                    }
                }
                if cancel.is_cancelled() {
                    break;
                }
                let fired_ms = runner
                    .deps
                    .clock
                    .now_monotonic_ms()
                    .as_u64()
                    .max(next_deadline_ms.unwrap_or(0));
                if coalesce_deadline_ms.is_some_and(|d| fired_ms >= d) {
                    coalesce_deadline_ms = None;
                }
                if probe_deadline_ms.is_some_and(|d| fired_ms >= d) {
                    probe_deadline_ms = None;
                }
                let dp_a = Arc::clone(&runner.data_plane);
                let ws_a = workspace_id.clone();
                let res = tokio::task::spawn_blocking(move || {
                    dp_a.republish_machine_agents_scheduled(&ws_a)
                })
                .await;
                let after_ms = runner.deps.clock.now_monotonic_ms().as_u64();
                match res {
                    Ok(Ok(step)) => {
                        if step.published && !cancel.is_cancelled() {
                            runner.notify_room(
                                &workspace_id.0,
                                DataPlaneRoom::FlockDoc {
                                    flock_doc_id: expected_mf.clone(),
                                },
                            );
                        }
                        probe_deadline_ms =
                            step.next_timer_ms.map(|ms| after_ms.saturating_add(ms));
                    }
                    Ok(Err(_)) | Err(_) => {
                        // Preserve/re-arm probe retry on transient errors so OPEN/HALF_OPEN never stalls.
                        if probe_deadline_ms.is_none() {
                            probe_deadline_ms = Some(after_ms.saturating_add(ERROR_RETRY_DELAY_MS));
                        }
                    }
                }
            }
            runner.agent_republish_workers.lock().remove(&ws_key);
        });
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
                    self.schedule_coalesced_machine_agent_republish(
                        workspace_id.clone(),
                        expected_mf,
                    );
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
                let MachineSessionLifecycleScan {
                    active: sessions,
                    tombstoned,
                } = match dp_scan_machine_session_lifecycle(
                    Arc::clone(&self.data_plane),
                    workspace_id.clone(),
                    mid.clone(),
                )
                .await
                {
                    Ok(scan) => {
                        self.clear_meta_scan_backoff(&workspace_id);
                        scan
                    }
                    Err(err) => {
                        lody_telemetry::tracing::warn!(
                            workspace_id = %workspace_id.0,
                            machine_id = %mid,
                            error = %err,
                            "meta lifecycle scan failed; scheduling retry"
                        );
                        self.schedule_delayed_meta_scan_retry(workspace_id.clone());
                        return;
                    }
                };

                let mut sessions = sessions;
                self.reconcile_moved_sessions(&workspace_id, &mut sessions, &tombstoned)
                    .await;
                let owned_ids: BTreeSet<&str> = sessions
                    .iter()
                    .filter(|s| s.machine_id == mid)
                    .map(|s| s.session_id.as_str())
                    .collect();
                for sid in self.rpc_pending_session_ids_for_workspace(&workspace_id.0) {
                    if owned_ids.contains(sid.as_str()) {
                        continue;
                    }
                    let pre_meta_read_seq =
                        self.rpc_offer_seq.load(std::sync::atomic::Ordering::SeqCst);
                    match dp_read_session_meta_entry(
                        Arc::clone(&self.data_plane),
                        workspace_id.clone(),
                        sid.clone(),
                    )
                    .await
                    {
                        Ok(Some(info))
                            if info.machine_id != mid || info.is_archived || info.is_deleted =>
                        {
                            if self.clear_rpc_pending_turns_before_ownership_loss(
                                &workspace_id,
                                &sid,
                                pre_meta_read_seq,
                            ) {
                                self.schedule_session_drain(workspace_id.clone(), sid.clone());
                            }
                        }
                        Ok(None) => {
                            let dp_del = Arc::clone(&self.data_plane);
                            let ws_del = workspace_id.clone();
                            let doc_id = format!("session-{sid}");
                            if tokio::task::spawn_blocking(move || {
                                dp_del.is_meta_doc_deleted(&ws_del, &doc_id)
                            })
                            .await
                            .ok()
                            .and_then(Result::ok)
                                == Some(true)
                                && self.clear_rpc_pending_turns_before_ownership_loss(
                                    &workspace_id,
                                    &sid,
                                    pre_meta_read_seq,
                                )
                            {
                                self.schedule_session_drain(workspace_id.clone(), sid.clone());
                            }
                        }
                        _ => {}
                    }
                }

                let mut archive_worktree_candidates: Vec<String> = Vec::new();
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
                        if info.parent_session_id.is_none()
                            && (info.use_worktree || info.is_worktree)
                        {
                            archive_worktree_candidates.push(info.session_id.clone());
                        }
                        continue;
                    }
                    self.worktree_archive
                        .clear_retry(&workspace_id.0, &info.session_id);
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
                        if info.message_queue_updated_at.is_some() {
                            self.wake_active_handoff(&workspace_id, info);
                        }
                        self.schedule_session_drain(workspace_id.clone(), info.session_id.clone());
                    }
                    self.wake_history_sync_slot(&workspace_id, &info.session_id);
                }
                self.reconcile_collaboration_stops(&workspace_id).await;
                self.apply_tombstoned_deleted_sessions(&workspace_id, tombstoned, &sessions)
                    .await;
                self.worktree_archive
                    .mark_initial_meta_sync_done(&workspace_id.0);
                drop(_meta_guard);
                for sid in archive_worktree_candidates {
                    self.schedule_archived_worktree_removal(&workspace_id, &sid);
                }
                self.schedule_worktree_archive_sweep(&workspace_id);
                process_delete_local_project_commands(self, &workspace_id).await;
            }
            DataPlaneRoom::Doc { doc_id } => {
                let Some(session_id) = doc_id.strip_prefix("session-").map(ToOwned::to_owned)
                else {
                    return;
                };
                let pre_meta_read_seq =
                    self.rpc_offer_seq.load(std::sync::atomic::Ordering::SeqCst);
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
                        self.release_foreign_session_with_seq(
                            &workspace_id,
                            &session_id,
                            pre_meta_read_seq,
                        )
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
                    if ctrl.has_input_claim {
                        self.wake_active_handoff(&workspace_id, &meta);
                    }
                }
                self.check_permission_replies(&workspace_id, &session_id)
                    .await;
                self.slot_for(&workspace_id, &session_id)
                    .lock()
                    .doc_repair_requested = true;
                self.schedule_session_drain(workspace_id, session_id);
            }
            DataPlaneRoom::RoostStream { session_id } => {
                let pre_meta_read_seq =
                    self.rpc_offer_seq.load(std::sync::atomic::Ordering::SeqCst);
                if let Ok(Some(meta)) = dp_read_session_meta_entry(
                    Arc::clone(&self.data_plane),
                    workspace_id.clone(),
                    session_id.clone(),
                )
                .await
                {
                    if meta.machine_id != mid || meta.is_deleted {
                        if self.needs_session_cleanup(&workspace_id.0, &session_id) {
                            self.release_foreign_session_with_seq(
                                &workspace_id,
                                &session_id,
                                pre_meta_read_seq,
                            )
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
            let mut owners = BTreeSet::new();
            if let SessionPhase::Running(running) = &guard.state.phase {
                owners.extend(
                    running
                        .pending_permissions
                        .keys()
                        .filter_map(|request_id| guard.pending_perm_meta.get(request_id))
                        .filter(|meta| meta.owner.generation == running.generation)
                        .map(|meta| meta.owner.clone()),
                );
            }
            if let Some(warm) = guard
                .warm
                .as_ref()
                .filter(|w| !w.exited.load(Ordering::SeqCst))
            {
                owners.extend(
                    guard
                        .async_elicitations
                        .values()
                        .filter(|entry| entry.agent_instance_id == warm.instance_id)
                        .map(|entry| entry.perm.owner.clone()),
                );
            }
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
                    None,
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

    async fn apply_tombstoned_deleted_sessions(
        &self,
        workspace_id: &WorkspaceId,
        tombstoned: Vec<LoroMetaSessionInfo>,
        scanned_sessions: &[LoroMetaSessionInfo],
    ) {
        for info in tombstoned {
            self.clear_all_rpc_pending_turns(&workspace_id.0, &info.session_id);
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
        let candidate_keys = self.worktree_candidate_repo_keys(workspace_id, info).await;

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

    pub(crate) async fn resolve_local_project_root_for_cleanup(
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

#[cfg(test)]
mod deleted_row_cleanup_tests {
    use super::*;
    use crate::DaemonDependencies;
    use crate::attachments::LocalSessionAttachmentStore;

    use crate::{SystemClock, SystemIdGenerator};
    use lody_ports::{
        ClockPort, DataPlaneDelta, DataPlaneSyncPort, DataPlaneSyncResult, IdGeneratorPort,
        InboxStorePort, MachineId, PortError, PortErrorKind, PortResult, SessionAttachmentPort,
    };
    use parking_lot::RwLock;

    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

    struct CountingInbox {
        calls: AtomicUsize,
        fail_next: AtomicBool,
    }
    impl InboxStorePort for CountingInbox {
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
            default_cwd: dir.path().to_path_buf(),
            inbox: Arc::clone(&inbox) as Arc<dyn InboxStorePort>,
            clock,
            ids,
            ..crate::test_support::noop_deps(mid.clone())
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

    struct ScriptedRepublishDataPlane {
        calls: AtomicUsize,
        script: parking_lot::Mutex<
            std::collections::VecDeque<PortResult<lody_ports::AgentRepublishStep>>,
        >,
    }
    impl DataPlaneSyncPort for ScriptedRepublishDataPlane {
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
        fn republish_machine_agents_scheduled(
            &self,
            _: &WorkspaceId,
        ) -> PortResult<lody_ports::AgentRepublishStep> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            self.script
                .lock()
                .pop_front()
                .unwrap_or_else(|| Ok(lody_ports::AgentRepublishStep::default()))
        }
    }

    fn make_republish_test_runner(
        dp: Arc<ScriptedRepublishDataPlane>,
        clock: Arc<lody_ports::VirtualClock>,
    ) -> (tempfile::TempDir, LoroSessionRunner) {
        let dir = tempfile::tempdir().expect("tempdir");
        let clock_port: Arc<dyn ClockPort> = clock;
        let ids: Arc<dyn IdGeneratorPort> = Arc::new(SystemIdGenerator::new());
        let mid = MachineId("m-repub".to_string());
        let attachments: Arc<dyn SessionAttachmentPort> =
            Arc::new(LocalSessionAttachmentStore::new(
                mid.0.clone(),
                dir.path().to_path_buf(),
                Arc::clone(&clock_port),
                Arc::clone(&ids),
            ));
        let deps = Arc::new(DaemonDependencies {
            default_cwd: dir.path().to_path_buf(),
            clock: clock_port,
            ids,
            ..crate::test_support::noop_deps(mid)
        });
        let runner = LoroSessionRunner::new(
            deps,
            dp as Arc<dyn DataPlaneSyncPort>,
            attachments,
            Arc::new(RwLock::new(None)),
            None,
            Duration::from_secs(5),
            Duration::from_secs(5),
            Duration::from_secs(5),
        );
        (dir, runner)
    }

    // Sleeping (unlike `advance`) parks the paused runtime, and Tokio does not auto-advance
    // while a `spawn_blocking` step runs, so the worker re-arms before virtual time moves on.
    async fn advance_both(clock: &lody_ports::VirtualClock, dur: Duration) {
        clock.advance_ms(dur.as_millis() as u64);
        tokio::time::sleep(dur).await;
    }

    async fn wait_for_calls(
        clock: &lody_ports::VirtualClock,
        dp: &ScriptedRepublishDataPlane,
        expected: usize,
    ) {
        for _ in 0..100 {
            advance_both(clock, Duration::from_millis(1)).await;
            if dp.calls.load(Ordering::SeqCst) >= expected {
                return;
            }
        }
    }

    #[tokio::test(start_paused = true)]
    async fn machine_agent_republish_worker_coalesces_probes_retries_errors_and_stops_on_shutdown()
    {
        use lody_ports::{AgentRepublishStep, VirtualClock};
        use std::collections::VecDeque;

        let clock = Arc::new(VirtualClock::new(1_000_000));
        let dp = Arc::new(ScriptedRepublishDataPlane {
            calls: AtomicUsize::new(0),
            script: parking_lot::Mutex::new(VecDeque::from([
                // 1) Coalesced burst executes once and returns OPEN probe delay (5m).
                Ok(AgentRepublishStep {
                    published: false,
                    next_timer_ms: Some(5 * 60 * 1_000),
                }),
                // 2) Probe hits a transient error -> worker re-arms retry timer (30s) instead of stalling.
                Err(PortError::new(PortErrorKind::Unavailable, "transient")),
                // 3) Retry probe succeeds in HALF_OPEN -> returns 10m settle delay.
                Ok(AgentRepublishStep {
                    published: true,
                    next_timer_ms: Some(10 * 60 * 1_000),
                }),
                // 4) Settle timer fires -> transitions to CLOSED (next_timer_ms = None).
                Ok(AgentRepublishStep {
                    published: false,
                    next_timer_ms: None,
                }),
            ])),
        });
        let (_dir, runner) = make_republish_test_runner(Arc::clone(&dp), Arc::clone(&clock));
        let ws = WorkspaceId("ws-timer".to_string());
        let mf = "ws-timer:mf:m-repub".to_string();

        // 1) Burst of 5 events within 1s coalesces into ONE execution.
        for _ in 0..5 {
            runner.schedule_coalesced_machine_agent_republish(ws.clone(), mf.clone());
            advance_both(&clock, Duration::from_millis(100)).await;
        }
        assert_eq!(dp.calls.load(Ordering::SeqCst), 0);
        advance_both(&clock, Duration::from_millis(600)).await;
        wait_for_calls(&clock, &dp, 1).await;
        assert_eq!(dp.calls.load(Ordering::SeqCst), 1);

        // 2) Timer-only OPEN -> 5m probe fires and encounters transient error.
        advance_both(&clock, Duration::from_secs(5 * 60)).await;
        wait_for_calls(&clock, &dp, 2).await;
        assert_eq!(dp.calls.load(Ordering::SeqCst), 2);

        // 3) Error retry timer (30s) fires -> HALF_OPEN recovery executes.
        advance_both(&clock, Duration::from_secs(30)).await;
        wait_for_calls(&clock, &dp, 3).await;
        assert_eq!(dp.calls.load(Ordering::SeqCst), 3);

        // 4) 10m settle timer fires -> CLOSED, no further timer calls.
        advance_both(&clock, Duration::from_secs(10 * 60)).await;
        wait_for_calls(&clock, &dp, 4).await;
        assert_eq!(dp.calls.load(Ordering::SeqCst), 4);

        // 5) After shutdown, scheduling new events performs zero writes.
        runner.shutdown_token.cancel();
        tokio::task::yield_now().await;
        runner.schedule_coalesced_machine_agent_republish(ws, mf);
        advance_both(&clock, Duration::from_secs(60)).await;
        tokio::task::yield_now().await;
        assert_eq!(dp.calls.load(Ordering::SeqCst), 4);
    }
}
