use super::*;

impl LoroSessionRunner {
    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn run_settling(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        turn_id: &str,
        assistant_id: &str,
        generation: Generation,
        reason: TurnTerminalReason,
        outcome: TurnOutcome,
        finalization_ctx: FinalizationContext,
        error_text: Option<String>,
        workdir: Option<PathBuf>,
        slot: &Arc<Mutex<SessionSlot>>,
        sink: &LoroHistorySink,
        acp_already_ended: bool,
    ) {
        let settling_mutex = slot.lock().settling_mutex.clone();
        let settling_guard = settling_mutex.lock().await;
        self.run_settling_locked(
            &settling_guard,
            workspace_id,
            session_id,
            turn_id,
            assistant_id,
            generation,
            reason,
            outcome,
            finalization_ctx,
            error_text,
            workdir,
            slot,
            sink,
            acp_already_ended,
        )
        .await;
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) async fn run_settling_locked(
        &self,
        _settling_guard: &tokio::sync::MutexGuard<'_, ()>,
        workspace_id: &WorkspaceId,
        session_id: &str,
        turn_id: &str,
        assistant_id: &str,
        generation: Generation,
        reason: TurnTerminalReason,
        outcome: TurnOutcome,
        finalization_ctx: FinalizationContext,
        error_text: Option<String>,
        workdir: Option<PathBuf>,
        slot: &Arc<Mutex<SessionSlot>>,
        sink: &LoroHistorySink,
        acp_already_ended: bool,
    ) {
        let still_settling_this_gen = !slot.lock().ownership_lost
            && matches!(
                &slot.lock().state.phase,
                SessionPhase::Settling { generation: g, .. } if *g == generation
            );
        if !still_settling_this_gen {
            slot.lock().resolve_cancel_waiters();
            return;
        }
        let budgets = FinalizationStageBudgets {
            diff_capture: self.settling_timeout,
            drain_acp: self.cancel_drain_timeout,
            ..Default::default()
        };

        let turn_cancel = { slot.lock().turn_cancel.clone() };
        // Drain any in-flight mid-turn `Apply` steer config RPC before releasing the warm ACP
        // session for reuse. Because the slot has already left `SessionPhase::Running`, the
        // worker's per-setter fence stops remaining options immediately; if an already-issued
        // RPC stays wedged past `cancel_drain_timeout`, mark the warm agent exited so it is
        // never reused by a subsequent turn.
        let steer_config_mutex = { slot.lock().steer_config_mutex.clone() };
        if tokio::time::timeout(self.cancel_drain_timeout, steer_config_mutex.lock())
            .await
            .is_err()
            && let Some(warm) = slot.lock().warm.as_ref()
        {
            warm.exited.store(true, Ordering::SeqCst);
        }
        let slot_for_release = Arc::clone(slot);
        let sid_owned = session_id.to_string();
        let deps_owned = Arc::clone(&self.deps);
        let cancel_drain_timeout = self.cancel_drain_timeout;

        let port_for_cancel = slot.lock().warm.as_ref().map(|w| Arc::clone(&w.port));
        if let Some(acp_turn_id) = port_for_cancel
            .as_ref()
            .and_then(|port| port.last_adapter_turn_id())
        {
            sink.record_adapter_turn_id(assistant_id, &acp_turn_id)
                .await;
        }
        let pending_perms: Vec<(String, Option<PendingPermMeta>)> = {
            let mut guard = slot.lock();
            if let SessionPhase::Settling { .. } = &guard.state.phase {
                guard.pending_perm_meta.drain_all_keys()
            } else {
                Vec::new()
            }
        };

        let (baseline_rx_for_diff, evidence_for_diff, fallback_diff_scope) = {
            let mut guard = slot.lock();
            let scope = match &guard.worktree_lease {
                Some(lease) => lody_ports::DiffCaptureScope::WorktreeBranch {
                    base_branch: lease.base_branch.clone(),
                },
                None => DiffCaptureScopeFallback::default_scope(),
            };
            (
                guard.turn_diff_baseline_rx.take(),
                guard.turn_file_evidence.take_events(),
                scope,
            )
        };
        let sink_for_diff = sink.clone();
        let diff_store_for_hook = Arc::clone(&self.deps.diff_store);
        let dp_for_diff = Arc::clone(&self.data_plane);
        let machine_id_for_diff = self.deps.machine_id.0.clone();
        let data_dir_for_diff = self.data_dir.clone();
        let clock_for_diff = Arc::clone(&self.deps.clock);
        let slot_for_diff = Arc::clone(slot);
        let ws_for_diff = workspace_id.clone();
        let sid_for_diff = session_id.to_string();
        let aid_for_diff = assistant_id.to_string();
        let workdir_for_diff = workdir.clone();
        let scope_for_diff = fallback_diff_scope.clone();
        let mut baseline_rx_slot = Some(baseline_rx_for_diff);
        let retire_agent_ids: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let sink_ref: &dyn SessionHistorySink = sink;
        let hooks = FinalizationHooks {
            // On rollback Node may see the pending row before its completion
            // syncs. Commit the same per-input receipt Node checks before idle.
            record_completed_input: Some(Box::new(move || {
                Box::pin(async move {
                    let requester = {
                        let guard = slot.lock();
                        if guard.ownership_lost
                            || guard.in_flight_turn_id.as_deref() != Some(turn_id)
                        {
                            return;
                        }
                        guard.in_flight_human_requester.clone()
                    };
                    let Some(requester) = requester else { return };
                    let inbox = Arc::clone(&self.deps.inbox);
                    let ws = workspace_id.clone();
                    let sid = SessionId(session_id.to_owned());
                    let tid = lody_ports::TurnId(turn_id.to_owned());
                    if let Some(result) = tokio::task::spawn_blocking(move || {
                        inbox.record_completed_human_input(&ws, &sid, &tid, &requester)
                    })
                    .await
                    .warn_on_err("loro_runner.record_completed_input_join")
                    {
                        result.log_warn_if_err("loro_runner.record_completed_input");
                    }
                })
            })),
            cancel_pending_permissions: if pending_perms.is_empty() {
                None
            } else {
                let tid = turn_id.to_string();
                let aid = assistant_id.to_string();
                let clock = Arc::clone(&self.deps.clock);
                let notifications = Arc::clone(&self.notifications);
                let ws_cancel = workspace_id.clone();
                let sid_cancel = session_id.to_string();
                Some(Box::new(move || {
                    let tid = tid.clone();
                    let aid = aid.clone();
                    let clock = Arc::clone(&clock);
                    let pending_perms = pending_perms.clone();
                    let port_for_cancel = port_for_cancel.clone();
                    let notifications = Arc::clone(&notifications);
                    let ws_cancel = ws_cancel.clone();
                    let sid_cancel = sid_cancel.clone();
                    Box::pin(async move {
                        let cancelled_ids: Vec<(String, String, String)> = pending_perms
                            .iter()
                            .map(|(req_id, meta)| {
                                (
                                    meta.as_ref().map_or_else(
                                        || tid.clone(),
                                        |m| m.owner.user_turn_id.clone(),
                                    ),
                                    req_id.clone(),
                                    meta.as_ref()
                                        .map(|m| m.tool_call_id.clone())
                                        .unwrap_or_default(),
                                )
                            })
                            .collect();
                        cancel_pending_permissions_for_settling(
                            sink_ref,
                            &clock,
                            &tid,
                            &aid,
                            pending_perms,
                            port_for_cancel,
                        )
                        .await;
                        for (perm_turn_id, req_id, tcid) in cancelled_ids {
                            notifications.spawn_permission_resolved_for_turn(
                                ws_cancel.clone(),
                                sid_cancel.clone(),
                                perm_turn_id,
                                req_id,
                                tcid,
                            );
                        }
                    })
                }))
            },
            drain_acp_turn: if acp_already_ended {
                None
            } else {
                let events_rx_opt = slot.lock().warm.as_ref().map(|w| Arc::clone(&w.events_rx));
                Some(Box::new(move || {
                    let events_rx_opt = events_rx_opt.clone();
                    Box::pin(async move {
                        if let Some(rx_arc) = events_rx_opt {
                            drain_loro_acp_turn(rx_arc, generation, cancel_drain_timeout).await;
                        }
                    })
                }))
            },
            capture_turn_diff: Some(Box::new(move || {
                let diff_store = Arc::clone(&diff_store_for_hook);
                let data_plane = Arc::clone(&dp_for_diff);
                let machine_id = machine_id_for_diff.clone();
                let data_dir = data_dir_for_diff.clone();
                let ws = ws_for_diff.clone();
                let sid = sid_for_diff.clone();
                let aid = aid_for_diff.clone();
                let workdir = workdir_for_diff.clone();
                let baseline_rx = baseline_rx_slot.take().flatten();
                let evidence = evidence_for_diff.clone();
                let scope = scope_for_diff.clone();
                let clock = Arc::clone(&clock_for_diff);
                let sink = sink_for_diff.clone();
                let slot = Arc::clone(&slot_for_diff);
                Box::pin(async move {
                    crate::turn_file_diff::capture_and_persist_turn_file_diff(
                        diff_store,
                        data_plane,
                        machine_id,
                        data_dir,
                        ws,
                        sid,
                        aid,
                        workdir,
                        baseline_rx,
                        evidence,
                        scope,
                        clock,
                        sink,
                        slot,
                    )
                    .await;
                })
            })),
            release_turn_slot: {
                let retire_ids = Arc::clone(&retire_agent_ids);
                Some(Box::new(move || {
                    let started_mono = deps_owned.clock.now_monotonic_ms().as_u64();
                    let mut guard = slot_for_release.lock();
                    guard.turn_generation_active = None;
                    let phase_before = guard.state.phase.name();
                    let generation = settle_gen_or(generation, &guard.state.phase);
                    let (_, actions) = step(
                        &mut guard.state,
                        KernelEvent::SettlingCompleted { generation },
                    );
                    guard.in_flight_turn_settled = true;
                    for action in actions {
                        if let KernelAction::RetireAgent { agent_instance_id } = action {
                            retire_ids.lock().push(agent_instance_id);
                        }
                    }
                    guard.sync_work_hold(&sid_owned);
                    let phase_after = guard.state.phase.name();
                    guard.resolve_cancel_waiters();
                    let duration_ms = deps_owned
                        .clock
                        .now_monotonic_ms()
                        .as_u64()
                        .saturating_sub(started_mono);
                    trace_kernel_step(
                        &sid_owned,
                        None,
                        phase_before,
                        phase_after,
                        "release_turn_slot",
                        "step",
                        duration_ms,
                    );
                }))
            },
            await_native_work: None,
            notify_completion: {
                let defer_for_native_work = outcome == TurnOutcome::Completed
                    && finalization_ctx.has_native_background_work;
                {
                    let mut guard = slot.lock();
                    guard.pending_native_completion = if defer_for_native_work {
                        Some(crate::kernel_action_exec::PendingNativeCompletion {
                            turn_id: turn_id.to_string(),
                            assistant_id: assistant_id.to_string(),
                            outcome,
                        })
                    } else {
                        None
                    };
                }
                if defer_for_native_work {
                    None
                } else {
                    let notifications = Arc::clone(&self.notifications);
                    let ws_notify = workspace_id.clone();
                    let sid_notify = session_id.to_string();
                    let tid_notify = turn_id.to_string();
                    let aid_notify = assistant_id.to_string();
                    Some(Box::new(move |interrupted| {
                        notifications.spawn_turn_outcome(
                            ws_notify.clone(),
                            sid_notify.clone(),
                            tid_notify.clone(),
                            aid_notify.clone(),
                            outcome,
                            interrupted,
                        );
                        Box::pin(async {})
                    }))
                }
            },
        };

        let settled_error_text = error_text.clone();
        let error_failure = if matches!(reason, TurnTerminalReason::AgentFailed { .. }) {
            slot.lock().last_acp_failure.take()
        } else {
            slot.lock().last_acp_failure = None;
            None
        };
        self.settle_execution_inputs(sink, slot, turn_id, assistant_id, outcome)
            .await;
        let report = run_finalization_pipeline(
            FinalizationRunnerInput {
                workspace_id,
                session_id,
                turn_id,
                assistant_id,
                outcome,
                reason: &reason,
                finalization_ctx,
                error_text,
                error_failure,
                workdir,
                diff_scope: fallback_diff_scope,
                diff_store: &self.deps.diff_store,
                clock: &self.deps.clock,
                sink: sink_ref,
                cancel_signal: Some(&turn_cancel),
                phase_before: "settling",
                phase_after: "idle",
                budgets,
            },
            hooks,
        )
        .await;
        if !slot.lock().ownership_lost {
            self.diff_stats
                .schedule_for_session_turn(workspace_id, session_id);
        }
        if report.history_persist_failed {
            let persist_err = sink.unconfirmed_write_error().unwrap_or_else(|| {
                "history persistence failed during turn finalization".to_string()
            });
            lody_telemetry::tracing::error!(
                workspace_id = %workspace_id.0,
                session_id = %session_id,
                turn_id = %turn_id,
                error = %persist_err,
                "loro_session_runner: history persistence failed; withholding handled turn settlement"
            );
            let turn_ids = take_settled_turn_ids(slot, turn_id);
            self.emit_turn_settlement(LoroTurnSettlement::failed(
                workspace_id,
                session_id,
                turn_ids,
                assistant_id,
                persist_err,
            ));
        } else {
            self.emit_settling_outcome(
                workspace_id,
                session_id,
                turn_id,
                assistant_id,
                outcome,
                settled_error_text,
                slot,
            );
        }
        let ids_to_retire = std::mem::take(&mut *retire_agent_ids.lock());
        for instance_id in ids_to_retire {
            self.retire_warm_agent_bounded(slot, Some(&instance_id), self.cancel_drain_timeout)
                .await;
        }
    }

    pub(super) async fn flush_text_thought(
        &self,
        sink: &LoroHistorySink,
        turn_id: &str,
        assistant_id: &str,
        thought_buf: &mut String,
        text_buf: &mut String,
    ) {
        flush_text_thought_buffers(sink, turn_id, assistant_id, thought_buf, text_buf).await;
    }

    pub(super) async fn drop_warm_agent(&self, slot: &Arc<Mutex<SessionSlot>>) {
        SessionSlot::retire_warm_from_slot(slot, None).await;
    }

    pub(super) async fn retire_warm_agent(
        &self,
        slot: &Arc<Mutex<SessionSlot>>,
        expected_instance_id: Option<&str>,
    ) {
        SessionSlot::retire_warm_from_slot(slot, expected_instance_id).await;
    }

    pub(super) async fn retire_warm_agent_bounded(
        &self,
        slot: &Arc<Mutex<SessionSlot>>,
        expected_instance_id: Option<&str>,
        timeout: Duration,
    ) {
        SessionSlot::retire_warm_from_slot_bounded(slot, expected_instance_id, timeout).await;
    }

    pub(super) fn detach_warm_agent_background(
        &self,
        slot: &Arc<Mutex<SessionSlot>>,
        agent_instance_id: &str,
    ) {
        SessionSlot::detach_warm_from_slot(slot, agent_instance_id);
    }

    pub(super) fn spawn_idle_pump_if_warm(
        &self,
        workspace_id: WorkspaceId,
        session_id: String,
        slot: Arc<Mutex<SessionSlot>>,
    ) {
        if self.shutdown_token.is_cancelled() {
            return;
        }
        let (pump_args, orphaned_completion) = {
            let mut guard = slot.lock();
            if guard.idle_pump.is_some() || guard.state.is_archived() {
                return;
            }
            let pump = guard.warm.as_ref().and_then(|w| {
                if w.exited.load(Ordering::SeqCst) {
                    return None;
                }
                let active_gen = Generation(guard.state.next_generation.0.saturating_sub(1).max(1));
                Some((Arc::clone(&w.events_rx), active_gen, guard.is_roost))
            });
            let orphaned = if pump.is_none() {
                guard
                    .pending_native_completion
                    .take()
                    .map(|pending| (pending, guard.is_roost))
            } else {
                None
            };
            (pump, orphaned)
        };
        if let Some((pending, is_roost)) = orphaned_completion {
            let runner = self.clone();
            let ws = workspace_id.clone();
            let sid = session_id.clone();
            lody_task_scope::spawn_named("runtime.loro_completion_sink", async move {
                let sink = runner.history_sink_for(&ws, &sid, is_roost);
                crate::session_history_sink::execute_native_completion_sink(
                    &sink,
                    &runner.deps.clock,
                    &pending.turn_id,
                    true,
                )
                .await;
                runner.notifications.spawn_turn_outcome(
                    ws,
                    sid,
                    pending.turn_id,
                    pending.assistant_id,
                    pending.outcome,
                    true,
                );
            });
            return;
        }
        let Some((events_rx, generation, is_roost)) = pump_args else {
            return;
        };

        let stop_notify = Arc::new(Notify::new());
        let stop_wait = Arc::clone(&stop_notify);
        let runner = self.clone();
        let slot_for_task = Arc::clone(&slot);
        let join = lody_task_scope::spawn_tracked_named("runtime.loro_idle_pump", async move {
            runner
                .run_idle_pump_loop(
                    workspace_id,
                    session_id,
                    slot_for_task,
                    events_rx,
                    generation,
                    is_roost,
                    stop_wait,
                )
                .await;
        });

        slot.lock().idle_pump = Some(IdlePumpHandle { stop_notify, join });
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) async fn handle_inbound_permission(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        generation: Generation,
        turn_id: &str,
        assistant_id: &str,
        request_id: String,
        tool_call_id: String,
        title: String,
        kind: Option<String>,
        options: Vec<Value>,
        meta: Option<Value>,
        slot: &Arc<Mutex<SessionSlot>>,
        sink: &LoroHistorySink,
        text_buf: &mut String,
        thought_buf: &mut String,
    ) {
        self.flush_text_thought(sink, turn_id, assistant_id, thought_buf, text_buf)
            .await;
        emit_parity_event(&ParityTraceEvent::PermissionRequested {
            workspace_id: workspace_id.0.clone(),
            session_id: session_id.to_string(),
            request_id: request_id.clone(),
        });
        let now_ms = self.deps.clock.now_epoch_ms().as_u64();
        let mut meta = meta;
        let is_async = meta
            .as_ref()
            .and_then(|m| m.pointer("/codex/delivery"))
            .and_then(Value::as_str)
            == Some("async");
        crate::actor::materialize_elicitation_deadline(meta.as_mut(), now_ms);
        let auto_resolve_at_ms = extract_auto_resolve_at_ms(&options, meta.as_ref(), now_ms);
        let owner = PermissionOwner {
            generation,
            user_turn_id: turn_id.to_owned(),
            assistant_id: assistant_id.to_owned(),
        };
        let prompt = PermissionPromptInput {
            request_id: request_id.clone(),
            tool_call_id: tool_call_id.clone(),
            title: Some(title.clone()),
            options: options.clone(),
            meta,
            now_ms,
        };
        // Older local clients may reply the instant the document changes.
        // Serialize them with the entire publication, including the history write.
        let gate = Arc::clone(&slot.lock().interaction_gate);
        let mut publishing = Some(gate.lock().await);
        // Commit the prompt first. Waiting is only advertised once the same
        // instance can also be obtained from the live owner.
        if !matches!(&slot.lock().state.phase, SessionPhase::Running(running) if running.generation == generation && !running.cancelling)
        {
            return;
        }
        if !sink.write_permission_prompt(assistant_id, &prompt).await {
            let port = {
                let guard = slot.lock();
                if !matches!(&guard.state.phase, SessionPhase::Running(running) if running.generation == generation)
                {
                    return;
                }
                guard.warm.as_ref().map(|w| Arc::clone(&w.port))
            };
            if let Some(port) = port {
                let decision = lody_ports::PermissionDecision {
                    request_id,
                    selected_option_id: None,
                    cancelled: true,
                    notes: None,
                    meta: None,
                };
                if let Some(result) =
                    tokio::task::spawn_blocking(move || port.reply_permission(&decision))
                        .await
                        .warn_on_err("interaction.cancel_join")
                {
                    result.warn_on_err("interaction.cancel_unpublished");
                }
            }
            return;
        }
        let entry = sink.permission_entry(&owner).await;
        let mut tool = entry
            .as_ref()
            .and_then(|row| row["items"].as_array())
            .and_then(|items| {
                items
                    .iter()
                    .find(|item| item["type"] == "tool_call" && item["toolCallId"] == tool_call_id)
            })
            .cloned()
            .unwrap_or_else(|| {
                json!({
                    "type": "tool_call",
                    "toolCallId": tool_call_id,
                    "title": title,
                    "status": "pending"
                })
            });
        if let Some(fields) = tool.as_object_mut() {
            fields.remove("rawOutput");
        }
        tool["permissionRequest"] = json!({"requestId":request_id,"options":options});
        if let Some(meta) = prompt.meta {
            tool["permissionRequest"]["_meta"] = meta;
        }
        let interaction = crate::session_history_sink::PendingInteraction {
            interaction_id: self.deps.ids.next_uuid(),
            turn_id: assistant_id.to_owned(),
            created_at: now_ms,
            tool_call: tool,
        };
        if is_async {
            let perm_meta = PendingPermMeta {
                interaction,
                owner,
                tool_call_id: tool_call_id.clone(),
                options,
                title: crate::sanitize_perm_title(Some(&title)),
                tool_kind: crate::sanitize_perm_kind(kind.as_deref()),
            };
            let mut async_sink = sink.clone();
            async_sink.writer = None;
            let (registered, live_agent) = {
                let mut guard = slot.lock();
                if let Some(warm) = guard
                    .warm
                    .as_ref()
                    .filter(|w| !w.exited.load(Ordering::SeqCst))
                {
                    let agent_instance_id = warm.instance_id.clone();
                    let port = Arc::clone(&warm.port);
                    guard.async_elicitations.insert(
                        request_id.clone(),
                        crate::session_history_sink::AsyncElicitationMeta {
                            agent_instance_id,
                            perm: perm_meta.clone(),
                            port: Arc::clone(&port),
                            sink: async_sink,
                        },
                    );
                    (true, Some(port))
                } else {
                    (false, guard.warm.as_ref().map(|w| Arc::clone(&w.port)))
                }
            };
            if !registered {
                cancel_pending_permission_sink(
                    sink,
                    workspace_id,
                    session_id,
                    turn_id,
                    assistant_id,
                    request_id,
                    Some(perm_meta),
                    live_agent.as_ref(),
                    self.deps.clock.now_epoch_ms().as_u64(),
                )
                .await;
                return;
            }
            sink.notify_doc_room();
            drop(publishing.take());
            self.check_permission_replies(workspace_id, session_id)
                .await;
            return;
        }
        let actions = {
            let mut guard = slot.lock();
            if !matches!(&guard.state.phase, SessionPhase::Running(running) if running.generation == generation && !running.cancelling)
            {
                return;
            }
            guard.pending_perm_meta.insert(
                request_id.clone(),
                PendingPermMeta {
                    interaction,
                    owner,
                    tool_call_id: tool_call_id.clone(),
                    options,
                    title: crate::sanitize_perm_title(Some(&title)),
                    tool_kind: crate::sanitize_perm_kind(kind.as_deref()),
                },
            );
            self.step_locked(
                &mut guard,
                session_id,
                KernelEvent::AgentRequestedPermission {
                    generation,
                    request_id,
                    tool_call_id,
                    requested_at_ms: now_ms,
                    auto_resolve_at_ms,
                },
                "permission_requested",
            )
        };
        let port_opt = slot.lock().warm.as_ref().map(|w| Arc::clone(&w.port));
        for action in actions {
            match action {
                KernelAction::PublishPermissionPrompt {
                    request_id: req_id,
                    tool_call_id: tcid,
                    ..
                } => {
                    let notify_req_id = req_id.clone();
                    let notify_tcid = tcid.clone();
                    sink.announce_permission(now_ms).await;
                    self.notifications.spawn_permission_requested(
                        workspace_id.clone(),
                        session_id.to_string(),
                        turn_id.to_string(),
                        assistant_id.to_string(),
                        notify_req_id,
                        notify_tcid,
                        Some(title.clone()),
                    );
                    drop(publishing.take());
                    self.check_permission_replies(workspace_id, session_id)
                        .await;
                }
                // The prompt sink already published the waiting state. Do not
                // overwrite a user's immediate reply with another waiting status.
                KernelAction::PublishRunningPresence {
                    reason: PresencePublishReason::WaitingPermission,
                } => {}
                other => {
                    self.execute_running_action(
                        workspace_id,
                        session_id,
                        assistant_id,
                        slot,
                        sink,
                        port_opt.as_ref(),
                        other,
                        text_buf,
                        thought_buf,
                    )
                    .await;
                }
            }
        }
    }
}
