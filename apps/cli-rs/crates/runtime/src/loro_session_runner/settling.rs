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

        let sink_ref: &dyn SessionHistorySink = sink;
        let hooks = FinalizationHooks {
            cancel_pending_permissions: if pending_perms.is_empty() {
                None
            } else {
                let tid = turn_id.to_string();
                let aid = assistant_id.to_string();
                let clock = Arc::clone(&self.deps.clock);
                Some(Box::new(move || {
                    let tid = tid.clone();
                    let aid = aid.clone();
                    let clock = Arc::clone(&clock);
                    let pending_perms = pending_perms.clone();
                    let port_for_cancel = port_for_cancel.clone();
                    Box::pin(async move {
                        cancel_pending_permissions_for_settling(
                            sink_ref,
                            &clock,
                            &tid,
                            &aid,
                            pending_perms,
                            port_for_cancel,
                        )
                        .await;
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
            release_turn_slot: Some(Box::new(move || {
                let started_mono = deps_owned.clock.now_monotonic_ms().as_u64();
                let mut guard = slot_for_release.lock();
                guard.turn_generation_active = None;
                let phase_before = guard.state.phase.name();
                let generation = settle_gen_or(generation, &guard.state.phase);
                let (_, _actions) = step(
                    &mut guard.state,
                    KernelEvent::SettlingCompleted { generation },
                );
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
            })),
            await_native_work: None,
            notify_completion: None,
        };

        let settled_error_text = error_text.clone();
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
                workdir,
                diff_scope: DiffCaptureScopeFallback::default_scope(),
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
        let Some((events_rx, generation, is_roost)) = ({
            let guard = slot.lock();
            if guard.idle_pump.is_some() || guard.state.is_archived() {
                return;
            }
            guard.warm.as_ref().and_then(|w| {
                if w.exited.load(Ordering::SeqCst) {
                    return None;
                }
                let active_gen = Generation(guard.state.next_generation.0.saturating_sub(1).max(1));
                Some((Arc::clone(&w.events_rx), active_gen, guard.is_roost))
            })
        }) else {
            return;
        };

        let stop_notify = Arc::new(Notify::new());
        let stop_wait = Arc::clone(&stop_notify);
        let runner = self.clone();
        let slot_for_task = Arc::clone(&slot);
        let join = tokio::spawn(async move {
            let sink = runner.history_sink_for(&workspace_id, &session_id, is_roost);
            let mut rx = events_rx.lock().await;
            loop {
                tokio::select! {
                    _ = stop_wait.notified() => break,
                    maybe_ev = rx.recv() => {
                        let Some((ev_gen, ev)) = maybe_ev.map(TaggedAcpEvent::into_parts) else {
                            let actions = runner.step_slot(
                                &slot_for_task,
                                &session_id,
                                KernelEvent::NativeWorkProcessExited {
                                    generation,
                                    exit_code: None,
                                },
                                "idle_acp_channel_closed",
                            );
                            for action in &actions {
                                runner.execute_background_or_config_action(
                                    &slot_for_task,
                                    &sink,
                                    action,
                                ).await;
                            }
                            break;
                        };
                        if ev_gen != generation && is_turn_scoped_acp_event(&ev) {
                            continue;
                        }
                        let now_ms = runner.deps.clock.now_epoch_ms().as_u64();
                        runner.current_tonbo_hold().mark_activity("acp-update");
                        if runner.handle_session_info_acp_event(
                            &workspace_id,
                            &session_id,
                            &ev,
                            now_ms,
                        ) {
                            continue;
                        }
                        let Some(kernel_ev) = map_idle_acp_event_to_kernel(ev, generation, now_ms, || {
                            if let Some(w) = slot_for_task.lock().warm.as_ref() {
                                w.exited.store(true, Ordering::SeqCst);
                            }
                        }) else {
                            continue;
                        };
                        let should_break = matches!(kernel_ev, KernelEvent::NativeWorkProcessExited { .. });
                        let actions = runner.step_slot(&slot_for_task, &session_id, kernel_ev, "idle_acp_pump");
                        for action in &actions {
                            runner.execute_background_or_config_action(
                                &slot_for_task,
                                &sink,
                                action,
                            ).await;
                        }
                        if should_break {
                            break;
                        }
                    }
                }
            }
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
        options: Vec<Value>,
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
        let auto_resolve_at_ms = extract_auto_resolve_at_ms(&options);
        let actions = {
            let mut guard = slot.lock();
            if !matches!(&guard.state.phase, SessionPhase::Running(running) if running.generation == generation)
            {
                return;
            }
            guard.pending_perm_meta.insert(
                request_id.clone(),
                PendingPermMeta {
                    owner: PermissionOwner {
                        generation,
                        user_turn_id: turn_id.to_owned(),
                        assistant_id: assistant_id.to_owned(),
                    },
                    tool_call_id: tool_call_id.clone(),
                    options: options.clone(),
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
                    sink.publish_permission_prompt(
                        turn_id,
                        assistant_id,
                        PermissionPromptInput {
                            request_id: req_id,
                            tool_call_id: tcid,
                            title: Some(title.clone()),
                            options: options.clone(),
                            now_ms,
                        },
                    )
                    .await;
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
