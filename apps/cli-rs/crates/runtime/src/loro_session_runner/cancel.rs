//! Session cancellation and the lifecycle actions it produces.

use super::*;

impl LoroSessionRunner {
    pub(crate) async fn cancel_active_turns_in_workspace(&self, workspace_id: &WorkspaceId) {
        let session_ids: Vec<String> = self
            .slots
            .lock()
            .keys()
            .filter(|(ws, _)| ws == &workspace_id.0)
            .map(|(_, sid)| sid.clone())
            .collect();
        for session_id in session_ids {
            let _outcome = self
                .apply_cancel_event_targeted(workspace_id, &session_id, None, false, None, false)
                .await;
        }
    }

    pub(crate) async fn cancel_session_targeted(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        target_turn_id: Option<&str>,
        subagent_task_id: Option<&str>,
        cancel_id: Option<&str>,
        pause_inbox: bool,
    ) -> PortResult<CancelOutcome> {
        if let Some(task_id) = subagent_task_id {
            let port = find_active_subagent_port(
                self.existing_targets(workspace_id, session_id),
                target_turn_id,
            )?;
            return execute_subagent_cancel(port, task_id.to_string()).await;
        }
        let marker = normalize_cancel_id_marker(cancel_id);
        Ok(self
            .apply_cancel_event_targeted(
                workspace_id,
                session_id,
                target_turn_id,
                pause_inbox,
                marker,
                true,
            )
            .await)
    }

    pub(crate) async fn apply_cancel_event_targeted(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        target_turn_id: Option<&str>,
        pause_inbox: bool,
        marker: Option<String>,
        wait_for_release: bool,
    ) -> CancelOutcome {
        if let Some(m) = marker.as_deref()
            && is_cancel_marker_seen(&self.seen_cancel_markers, session_id, m)
        {
            return CancelOutcome::default();
        }
        let targets = self.existing_targets(workspace_id, session_id);
        if targets.is_empty() {
            return self
                .handle_empty_targets_targeted_cancel(
                    workspace_id,
                    session_id,
                    target_turn_id,
                    pause_inbox,
                    marker.as_deref(),
                )
                .await;
        }
        let mut any_applied = false;
        let mut paused_workspaces = Vec::new();
        let mut waiters = Vec::new();
        for (ws, slot) in targets {
            let step_res = {
                let mut guard = slot.lock();
                let now_ms = self.deps.clock.now_epoch_ms().as_u64();
                let ctx = SlotCancelCtx {
                    ws: &ws,
                    session_id,
                    target_turn_id,
                    pause_inbox,
                    marker: marker.as_deref(),
                    now_ms,
                };
                // Record pre-start cancellation before `precheck_slot_cancel` marks `marker` seen,
                // closing the window where a concurrent Meta handler/drain sees the marker as
                // already handled and launches the targeted pending turn.
                if let Some(req_tid) = target_turn_id
                    && !guard.state.is_archived()
                    && !guard.ownership_lost
                {
                    let has_live =
                        guard.state.is_busy() || guard.state.has_live_out_of_turn_work(now_ms);
                    let matches_live = has_live && guard.state.cancel_target_matches(req_tid);
                    let matches_pre_submit = !has_live
                        && !guard.in_flight_turn_settled
                        && guard
                            .in_flight_turn_id
                            .as_deref()
                            .is_some_and(|tid| lody_kernel::turn_id_matches_target(tid, req_tid));
                    if !matches_live
                        && !matches_pre_submit
                        && self
                            .settled_turn_outcome(&ws, session_id, req_tid)
                            .is_none()
                    {
                        self.record_pre_start_canceled(&ws, session_id, req_tid);
                    }
                }
                let precheck = precheck_slot_cancel(
                    &mut guard,
                    &self.seen_cancel_markers,
                    &ctx,
                    wait_for_release,
                    &mut any_applied,
                    &mut paused_workspaces,
                );
                let was_cancelling = match precheck {
                    SlotCancelPrecheck::Skip | SlotCancelPrecheck::IdleMatchedPause => continue,
                    SlotCancelPrecheck::InFlightPreSubmit { waiter } => {
                        guard.drain_wake.notify_one();
                        if let Some(rx) = waiter {
                            waiters.push(rx);
                        }
                        continue;
                    }
                    SlotCancelPrecheck::Proceed { was_cancelling } => was_cancelling,
                };
                let started_mono = self.deps.clock.now_monotonic_ms().as_u64();
                let phase_before = guard.state.phase.name();
                let turn_before = active_turn_id(&guard.state).map(ToOwned::to_owned);
                guard.state.last_observed_clock_ms = now_ms;
                guard.last_activity_ms = Some(now_ms);
                let (_, actions) = step(
                    &mut guard.state,
                    KernelEvent::CancelRequested {
                        target_turn_id: target_turn_id.map(ToOwned::to_owned),
                        pause_inbox,
                        marker: marker.clone(),
                    },
                );
                let phase_after = guard.state.phase.name();
                let dur = self
                    .deps
                    .clock
                    .now_monotonic_ms()
                    .as_u64()
                    .saturating_sub(started_mono);
                trace_kernel_step(
                    session_id,
                    turn_before.as_deref(),
                    phase_before,
                    phase_after,
                    "cancel_requested",
                    if actions.is_empty() { "noop" } else { "step" },
                    dur,
                );
                let waiter = apply_slot_post_cancel(
                    &mut guard,
                    &ws,
                    PostCancelArgs {
                        was_cancelling,
                        pause_inbox,
                        wait_for_release,
                        actions_non_empty: !actions.is_empty(),
                    },
                    &mut any_applied,
                    &mut paused_workspaces,
                );
                guard.arm_cancel_drain_deadline(
                    self.deps.clock.now_monotonic_ms().as_u64(),
                    self.cancel_drain_timeout,
                );
                guard.sync_work_hold(session_id);
                guard.drain_wake.notify_one();
                (
                    actions,
                    guard.is_roost,
                    Arc::clone(&guard.drain_wake),
                    guard.warm.as_ref().map(|w| Arc::clone(&w.port)),
                    waiter,
                    guard.active_assistant_id.clone().or(turn_before),
                )
            };
            let (actions, is_roost, wake, port, waiter_opt, target) = step_res;
            if let Some(target) = target {
                use lody_telemetry::ResultObserveExt as _;
                self.record_input_cancel(&ws, session_id, &target, false)
                    .log_warn_if_err("input.cancel");
            }
            if !actions.is_empty() {
                let sink = self.history_sink_for(&ws, session_id, is_roost);
                self.execute_cancel_action_sequence(
                    &ws,
                    session_id,
                    &slot,
                    &sink,
                    port.as_ref(),
                    actions,
                )
                .await;
            }
            wake.notify_one();
            if let Some(rx) = waiter_opt {
                waiters.push(rx);
            }
        }
        if let Some(req_tid) = target_turn_id
            && !any_applied
            && self
                .cancel_pending_or_queued_target(workspace_id, session_id, req_tid, pause_inbox)
                .await
        {
            any_applied = true;
        }
        for ws in &paused_workspaces {
            persist_pause_inbox_and_mq(&self.deps, ws, session_id);
            self.pause_owned_queue(ws, session_id);
        }
        if wait_for_release {
            let max_wait =
                self.cancel_drain_timeout + self.settling_timeout + Duration::from_secs(2);
            wait_cancel_waiters(waiters, max_wait).await;
        }
        CancelOutcome {
            applied: any_applied,
            paused_inbox: !paused_workspaces.is_empty(),
        }
    }

    pub(super) async fn execute_cancel_action_sequence(
        &self,
        ws: &WorkspaceId,
        session_id: &str,
        slot: &Arc<Mutex<SessionSlot>>,
        sink: &LoroHistorySink,
        port: Option<&Arc<dyn AcpSessionPort>>,
        actions: Vec<KernelAction>,
    ) {
        self.execute_lifecycle_actions(ws, session_id, None, None, None, slot, sink, port, actions)
            .await;
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) async fn execute_lifecycle_actions(
        &self,
        ws: &WorkspaceId,
        session_id: &str,
        assistant_override: Option<&str>,
        settling_guard: Option<&tokio::sync::MutexGuard<'_, ()>>,
        workdir: Option<PathBuf>,
        slot: &Arc<Mutex<SessionSlot>>,
        sink: &LoroHistorySink,
        port: Option<&Arc<dyn AcpSessionPort>>,
        actions: Vec<KernelAction>,
    ) {
        // Phase ordering invariant: CancelPendingPermission MUST precede InterruptAgent (session/cancel),
        // and PersistEarlyCancelOutcome persists canceled status before EndAcpState.
        for action in actions {
            match execute_or_classify_loro_action(
                sink,
                &self.deps.clock,
                assistant_override,
                false,
                action,
            )
            .await
            {
                LoroActionStep::CancelPendingPermission {
                    turn_id,
                    request_id,
                } => {
                    let (perm_meta, stale_owner_mismatch) = {
                        let mut guard = slot.lock();
                        match guard.pending_perm_meta.get(&request_id) {
                            Some(meta)
                                if meta.owner.user_turn_id != turn_id
                                    || assistant_override
                                        .is_some_and(|aid| meta.owner.assistant_id != aid) =>
                            {
                                (None, true)
                            }
                            Some(_) => (guard.pending_perm_meta.remove(&request_id), false),
                            None => (None, false),
                        }
                    };
                    if stale_owner_mismatch {
                        lody_telemetry::tracing::debug!(
                            workspace_id = %ws.0,
                            session_id,
                            turn_id = %turn_id,
                            request_id = %request_id,
                            "loro_runner.skip_stale_cancel_pending_permission"
                        );
                        continue;
                    }
                    let now_ms = self.deps.clock.now_epoch_ms().as_u64();
                    let owned_aid;
                    let aid = match assistant_override {
                        Some(a) => a,
                        None => {
                            owned_aid = format!("assistant-{turn_id}");
                            &owned_aid
                        }
                    };
                    let notify_turn_id = perm_meta
                        .as_ref()
                        .map_or_else(|| turn_id.clone(), |meta| meta.owner.user_turn_id.clone());
                    let notify_tool_call_id = perm_meta
                        .as_ref()
                        .map(|meta| meta.tool_call_id.clone())
                        .unwrap_or_default();
                    let notify_request_id = request_id.clone();
                    cancel_pending_permission_sink(
                        sink, ws, session_id, &turn_id, aid, request_id, perm_meta, port, now_ms,
                    )
                    .await;
                    self.notifications.spawn_permission_resolved_for_turn(
                        ws.clone(),
                        session_id.to_string(),
                        notify_turn_id,
                        notify_request_id,
                        notify_tool_call_id,
                    );
                }
                LoroActionStep::InterruptAgent => {
                    if let Some(p) = port {
                        let p_owned = Arc::clone(p);
                        if let Ok(res) =
                            tokio::task::spawn_blocking(move || p_owned.cancel_turn()).await
                        {
                            res.log_debug_if_err("loro_runner.interrupt_agent");
                        }
                    }
                }
                LoroActionStep::RetireAgent { agent_instance_id } => {
                    self.retire_warm_agent(slot, Some(&agent_instance_id)).await;
                }
                LoroActionStep::DetachAgentBackgroundCleanup { agent_instance_id } => {
                    self.detach_warm_agent_background(slot, &agent_instance_id);
                }
                LoroActionStep::BeginSettling {
                    turn_id,
                    generation,
                    reason,
                    outcome,
                    finalization_ctx,
                } => {
                    let owned_aid;
                    let aid = match assistant_override {
                        Some(a) => a,
                        None => {
                            owned_aid = format!("assistant-{turn_id}");
                            &owned_aid
                        }
                    };
                    let err_text = match &reason {
                        TurnTerminalReason::AgentFailed { code } => Some(code.clone()),
                        _ => None,
                    };
                    if let Some(sg) = settling_guard {
                        self.run_settling_locked(
                            sg,
                            ws,
                            session_id,
                            &turn_id,
                            aid,
                            generation,
                            reason,
                            outcome,
                            finalization_ctx,
                            err_text,
                            workdir.clone(),
                            slot,
                            sink,
                            true,
                        )
                        .await;
                    } else {
                        self.run_settling(
                            ws,
                            session_id,
                            &turn_id,
                            aid,
                            generation,
                            reason,
                            outcome,
                            finalization_ctx,
                            err_text,
                            workdir.clone(),
                            slot,
                            sink,
                            true,
                        )
                        .await;
                    }
                }
                LoroActionStep::PublishRunningPresence { reason } => {
                    publish_running_presence_for_slot(sink, &self.deps.clock, slot, reason, None)
                        .await;
                }
                LoroActionStep::FinalizeTurn {
                    turn_id,
                    reason,
                    outcome,
                } => {
                    let owned_aid;
                    let aid = match assistant_override {
                        Some(a) => a,
                        None => {
                            owned_aid = format!("assistant-{turn_id}");
                            &owned_aid
                        }
                    };
                    self.finalize_turn_step(
                        &turn_id,
                        aid,
                        &reason,
                        outcome,
                        "Turn cancelled before start",
                        slot,
                        sink,
                    )
                    .await;
                }
                LoroActionStep::Done
                | LoroActionStep::PrepareNewAgent { .. }
                | LoroActionStep::ReuseWarmAgent { .. }
                | LoroActionStep::StartAgentPrompt { .. }
                | LoroActionStep::AppendAssistantOutput { .. }
                | LoroActionStep::AppendAssistantThought { .. }
                | LoroActionStep::PublishPermissionPrompt
                | LoroActionStep::ForwardPermissionReply { .. }
                | LoroActionStep::SendAgentSteer { .. }
                | LoroActionStep::SteerRejected { .. } => {}
            }
        }
    }
}
