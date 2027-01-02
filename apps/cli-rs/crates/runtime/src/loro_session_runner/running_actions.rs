use super::*;

impl LoroSessionRunner {
    #[allow(clippy::too_many_arguments)]
    pub(super) async fn apply_running_actions_checking_exit(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        assistant_id: &str,
        slot: &Arc<Mutex<SessionSlot>>,
        sink: &LoroHistorySink,
        port_opt: Option<&Arc<dyn AcpSessionPort>>,
        actions: Vec<KernelAction>,
        text_buf: &mut String,
        thought_buf: &mut String,
    ) -> Option<LoroTurnLoopExit> {
        let mut exit_decision: Option<LoroTurnLoopExit> = None;
        let mut retry_actions = Vec::new();
        for action in actions {
            match action {
                KernelAction::BeginSettling {
                    turn_id: tid,
                    generation: g,
                    reason,
                    outcome,
                    finalization_ctx,
                } => {
                    exit_decision = Some(LoroTurnLoopExit::Settling {
                        turn_id: tid,
                        generation: g,
                        reason,
                        outcome,
                        finalization_ctx,
                        acp_already_ended: true,
                    });
                }
                act @ KernelAction::PrepareNewAgent { .. } => {
                    retry_actions.push(act);
                }
                other => {
                    self.execute_running_action(
                        workspace_id,
                        session_id,
                        assistant_id,
                        slot,
                        sink,
                        port_opt,
                        other,
                        text_buf,
                        thought_buf,
                    )
                    .await;
                }
            }
        }
        if !retry_actions.is_empty() && exit_decision.is_none() {
            exit_decision = Some(LoroTurnLoopExit::RetryPrepare(retry_actions));
        }
        exit_decision
    }

    async fn drain_grok_always_approve_if_config(
        &self,
        slot: &Arc<Mutex<SessionSlot>>,
        sink: &LoroHistorySink,
        port_override: Option<&Arc<dyn AcpSessionPort>>,
        opts: &Value,
    ) {
        let (to_resolve, warm_port) =
            crate::kernel_action_exec::collect_grok_always_approve_permissions(slot, opts);
        if to_resolve.is_empty() {
            return;
        }
        let port = port_override.cloned().or(warm_port);
        let now_ms = self.deps.clock.now_epoch_ms().as_u64();
        let mut publish_reasons = Vec::new();
        for item in to_resolve {
            let kernel_actions = self.step_slot(
                slot,
                &sink.session_id,
                KernelEvent::UserRepliedPermission {
                    request_id: item.request_id.clone(),
                    selected_option_id: item.selected_option_id.clone(),
                    cancelled: item.cancelled,
                },
                "grok_always_approve",
            );
            for act in kernel_actions {
                if let KernelAction::PublishRunningPresence { reason } = act {
                    publish_reasons.push(reason);
                }
            }
            let _replied = crate::kernel_action_exec::forward_loro_permission_reply(
                sink,
                &item.perm_meta,
                port.as_ref(),
                &sink.workspace_id,
                &sink.session_id,
                true,
                item.request_id,
                item.selected_option_id,
                item.cancelled,
                None,
                None,
                now_ms,
            )
            .await;
        }
        for reason in publish_reasons {
            publish_running_presence_for_slot(sink, &self.deps.clock, slot, reason, None).await;
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) async fn execute_running_action(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        assistant_id: &str,
        slot: &Arc<Mutex<SessionSlot>>,
        sink: &LoroHistorySink,
        port: Option<&Arc<dyn AcpSessionPort>>,
        action: KernelAction,
        text_buf: &mut String,
        thought_buf: &mut String,
    ) {
        let config_opts = match &action {
            KernelAction::PersistSessionRuntimeConfig {
                config_options: Some(opts),
                ..
            } => Some(opts.clone()),
            _ => None,
        };
        execute_running_loro_action(
            &self.deps,
            workspace_id,
            session_id,
            assistant_id,
            slot,
            sink,
            port,
            action,
            text_buf,
            thought_buf,
        )
        .await;
        if let Some(opts) = config_opts {
            self.drain_grok_always_approve_if_config(slot, sink, port, &opts)
                .await;
        }
    }

    pub(super) async fn execute_background_or_config_action(
        &self,
        slot: &Arc<Mutex<SessionSlot>>,
        sink: &LoroHistorySink,
        action: &KernelAction,
    ) {
        let config_opts = match action {
            KernelAction::PersistSessionRuntimeConfig {
                config_options: Some(opts),
                ..
            } => Some(opts.clone()),
            _ => None,
        };
        execute_background_or_config_loro_action(&self.deps, slot, sink, action).await;
        if let Some(opts) = config_opts {
            self.drain_grok_always_approve_if_config(slot, sink, None, &opts)
                .await;
        }
        if let KernelAction::CompleteNativeBackgroundWork {
            turn_id,
            interrupted,
        } = action
        {
            let pending = {
                let mut guard = slot.lock();
                if guard
                    .pending_native_completion
                    .as_ref()
                    .is_some_and(|p| p.turn_id == *turn_id)
                {
                    guard.pending_native_completion.take()
                } else {
                    None
                }
            };
            if let Some(pending) = pending {
                self.notifications.spawn_turn_outcome(
                    sink.workspace_id.clone(),
                    sink.session_id.clone(),
                    pending.turn_id,
                    pending.assistant_id,
                    pending.outcome,
                    *interrupted,
                );
            }
        }
    }
}
