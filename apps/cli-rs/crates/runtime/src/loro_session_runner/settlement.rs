use super::LoroSessionRunner;
use crate::kernel_action_exec::SessionSlot;
use crate::session_history_sink::{
    LoroHistorySink, SessionHistorySink, finish_loro_simple_failure,
};
use lody_kernel::{SessionPhase, TurnOutcome, TurnTerminalReason, turn_id_matches_target};
use lody_ports::WorkspaceId;
use parking_lot::Mutex;
use std::sync::Arc;

#[derive(Debug, Clone)]
pub(crate) struct LoroTurnSettlement {
    pub workspace_id: WorkspaceId,
    pub session_id: String,
    pub turn_ids: Vec<String>,
    pub assistant_id: String,
    pub succeeded: bool,
    pub cancelled: bool,
    pub user_stop: bool,
    pub error_message: Option<String>,
    pub latest_usage: Option<serde_json::Value>,
}

impl LoroTurnSettlement {
    pub(crate) fn failed(
        workspace_id: &WorkspaceId,
        session_id: &str,
        turn_ids: Vec<String>,
        assistant_id: &str,
        error_message: impl Into<String>,
    ) -> Self {
        Self {
            workspace_id: workspace_id.clone(),
            session_id: session_id.to_string(),
            turn_ids,
            assistant_id: assistant_id.to_string(),
            succeeded: false,
            cancelled: false,
            user_stop: false,
            error_message: Some(error_message.into()),
            latest_usage: None,
        }
    }

    pub(crate) fn canceled(
        workspace_id: &WorkspaceId,
        session_id: &str,
        turn_ids: Vec<String>,
        assistant_id: &str,
        user_stop: bool,
        reason: &str,
    ) -> Self {
        Self {
            workspace_id: workspace_id.clone(),
            session_id: session_id.to_string(),
            turn_ids,
            assistant_id: assistant_id.to_string(),
            succeeded: false,
            cancelled: true,
            user_stop,
            error_message: Some(reason.to_string()),
            latest_usage: None,
        }
    }
}

pub(crate) type TurnSettlementHook = Arc<dyn Fn(LoroTurnSettlement) + Send + Sync>;

pub(crate) fn take_settled_turn_ids(slot: &Arc<Mutex<SessionSlot>>, primary: &str) -> Vec<String> {
    let mut ids = vec![primary.to_string()];
    let absorbed = std::mem::take(&mut slot.lock().absorbed_turn_ids);
    for id in absorbed {
        if !ids.contains(&id) {
            ids.push(id);
        }
    }
    ids
}

pub(super) fn terminal_status(outcome: TurnOutcome) -> (&'static str, bool) {
    match outcome {
        TurnOutcome::Completed => ("handled", false),
        TurnOutcome::Canceled => ("canceled", false),
        TurnOutcome::Silent | TurnOutcome::Failed | TurnOutcome::Interrupted => ("failed", true),
    }
}

impl LoroSessionRunner {
    pub(crate) fn set_turn_settlement_hook(&self, hook: TurnSettlementHook) {
        *self.settlement_hook.write() = Some(hook);
    }

    pub(super) fn release_rejected_steer_inbox_turn_locked(
        guard: &mut SessionSlot,
        steer_turn_id: &str,
    ) {
        guard
            .state
            .inbox
            .entries
            .retain(|entry| entry.invocation.turn_id != steer_turn_id);
        guard.state.inbox.known_turn_ids.remove(steer_turn_id);
    }

    pub(super) fn emit_turn_settlement(&self, event: LoroTurnSettlement) {
        if let Some(hook) = self.settlement_hook.read().clone() {
            hook(event);
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) fn emit_settling_outcome(
        &self,
        ws: &WorkspaceId,
        session_id: &str,
        turn_id: &str,
        assistant_id: &str,
        outcome: TurnOutcome,
        error_message: Option<String>,
        slot: &Arc<Mutex<SessionSlot>>,
    ) {
        let (was_interrupt, ownership_lost, port) = {
            let guard = slot.lock();
            (
                guard.interrupt_cancel,
                guard.ownership_lost,
                guard.warm.as_ref().map(|w| Arc::clone(&w.port)),
            )
        };
        let latest_usage = port.and_then(|p| p.latest_usage());
        let turn_ids = take_settled_turn_ids(slot, turn_id);
        if !ownership_lost {
            let (status, failed) = terminal_status(outcome);
            for tid in &turn_ids {
                self.record_terminal_turn(ws, session_id, tid, status, failed);
            }
        }
        self.emit_turn_settlement(LoroTurnSettlement {
            workspace_id: ws.clone(),
            session_id: session_id.to_string(),
            turn_ids,
            assistant_id: assistant_id.to_string(),
            succeeded: matches!(outcome, TurnOutcome::Completed | TurnOutcome::Silent),
            cancelled: matches!(outcome, TurnOutcome::Canceled),
            user_stop: matches!(outcome, TurnOutcome::Canceled) && !was_interrupt,
            error_message,
            latest_usage,
        });
    }

    pub(crate) fn has_active_or_warm_retained_turn(&self, ws: &WorkspaceId, sid: &str) -> bool {
        self.existing_targets(ws, sid).into_iter().any(|(_, slot)| {
            let guard = slot.lock();
            matches!(
                guard.state.phase,
                SessionPhase::Preparing { .. }
                    | SessionPhase::Running(_)
                    | SessionPhase::Settling { .. }
                    | SessionPhase::Idle {
                        retained_turn: Some(_),
                        ..
                    }
            )
        })
    }

    /// The Desktop displays processingUserMsgId. Capture its assistant while
    /// holding the same slot lock, before any follow-up can be admitted.
    pub(crate) fn observed_assistant(
        &self,
        ws: &WorkspaceId,
        sid: &str,
        expected: &str,
    ) -> Option<(String, String)> {
        self.existing_targets(ws, sid)
            .into_iter()
            .find_map(|(_, slot)| {
                let guard = slot.lock();
                if guard.ownership_lost || guard.stopping || guard.turn_cancel.is_cancelled() {
                    return None;
                }
                let active = match &guard.state.phase {
                    SessionPhase::Preparing { invocation, .. } => &invocation.turn_id,
                    SessionPhase::Running(running) if !running.cancelling => {
                        &running.invocation.turn_id
                    }
                    _ => return None,
                };
                let assistant = guard.active_assistant_id.as_ref()?;
                // Applied steers replace the kernel invocation. The assistant
                // and the original processingUserMsgId still denote this run.
                (turn_id_matches_target(active, expected)
                    || turn_id_matches_target(assistant, expected)
                    || guard
                        .in_flight_turn_id
                        .as_deref()
                        .is_some_and(|in_flight| turn_id_matches_target(in_flight, expected)))
                .then(|| (assistant.clone(), active.clone()))
            })
    }

    pub(crate) fn observed_active_turn_id(&self, ws: &WorkspaceId, sid: &str) -> Option<String> {
        self.existing_targets(ws, sid)
            .into_iter()
            .find_map(|(_, slot)| {
                let guard = slot.lock();
                match &guard.state.phase {
                    SessionPhase::Preparing { invocation, .. } => Some(invocation.turn_id.clone()),
                    SessionPhase::Running(running) => Some(running.invocation.turn_id.clone()),
                    SessionPhase::Settling { invocation, .. } => Some(invocation.turn_id.clone()),
                    SessionPhase::Idle { .. } | SessionPhase::Archived => None,
                }
            })
    }

    pub(crate) fn running_mcp_selection_matches(
        &self,
        ws: &WorkspaceId,
        sid: &str,
        requested_mcp_server_ids: &[String],
    ) -> bool {
        let req_set: std::collections::BTreeSet<&str> = requested_mcp_server_ids
            .iter()
            .map(String::as_str)
            .collect();
        self.existing_targets(ws, sid).into_iter().any(|(_, slot)| {
            let guard = slot.lock();
            if !matches!(guard.state.phase, SessionPhase::Running(_)) {
                return false;
            }
            match guard.active_turn_config.as_ref() {
                Some(active) => {
                    req_set.len() == active.mcp_server_ids.len()
                        && req_set.iter().all(|id| active.mcp_server_ids.contains(*id))
                }
                None => req_set.is_empty(),
            }
        })
    }

    /// The owner records one outcome for the execution. Legacy readers also
    /// need every absorbed user row updated before the final history pointer.
    pub(super) async fn settle_execution_inputs(
        &self,
        sink: &LoroHistorySink,
        slot: &Arc<Mutex<SessionSlot>>,
        turn_id: &str,
        assistant_id: &str,
        outcome: TurnOutcome,
    ) {
        let status = terminal_status(outcome).0;
        self.finish_owned_execution(
            &sink.workspace_id,
            &sink.session_id,
            slot,
            assistant_id,
            status,
        );
        let absorbed = {
            let guard = slot.lock();
            if guard.ownership_lost || guard.absorbed_turn_ids.len() < 2 {
                return;
            }
            guard.absorbed_turn_ids.clone()
        };
        sink.settle_absorbed_inputs(
            &absorbed,
            turn_id,
            status,
            super::FinalizationStageBudgets::default().default_stage,
        )
        .await;
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) async fn finalize_turn_step(
        &self,
        turn_id: &str,
        assistant_id: &str,
        reason: &TurnTerminalReason,
        outcome: TurnOutcome,
        fallback_msg: &str,
        slot: &Arc<Mutex<SessionSlot>>,
        sink: &LoroHistorySink,
    ) {
        if outcome == TurnOutcome::Canceled {
            self.finish_canceled(turn_id, assistant_id, Some(fallback_msg), slot, sink)
                .await;
        } else {
            let msg = match reason {
                TurnTerminalReason::AgentFailed { code } => code.as_str(),
                _ => fallback_msg,
            };
            self.finish_simple_failure(turn_id, assistant_id, msg, slot, sink)
                .await;
        }
    }

    pub(super) async fn finish_canceled(
        &self,
        turn_id: &str,
        assistant_id: &str,
        submitted_reason: Option<&str>,
        slot: &Arc<Mutex<SessionSlot>>,
        sink: &LoroHistorySink,
    ) {
        let (ws, session_id) = (&sink.workspace_id, sink.session_id.as_str());
        if slot.lock().ownership_lost {
            slot.lock().resolve_cancel_waiters();
            return;
        }
        self.settle_execution_inputs(sink, slot, turn_id, assistant_id, TurnOutcome::Canceled)
            .await;
        let user_stop = !slot.lock().interrupt_cancel;
        let now_ms = self.deps.clock.now_epoch_ms().as_u64();
        let outcome_ok = sink
            .persist_user_turn_outcome(turn_id, "canceled", submitted_reason.is_some())
            .await;
        let end_ok = sink
            .end_assistant_turn(turn_id, assistant_id, now_ms, None)
            .await;
        slot.lock().in_flight_turn_settled = true;
        sink.set_idle_meta_and_presence(now_ms, outcome_ok).await;
        let turn_ids = take_settled_turn_ids(slot, turn_id);
        if outcome_ok && end_ok {
            for tid in &turn_ids {
                self.record_terminal_turn(ws, session_id, tid, "canceled", false);
            }
        } else {
            lody_telemetry::tracing::error!(
                workspace_id = %ws.0,
                session_id = %session_id,
                turn_id = %turn_id,
                "loro_session_runner.finish_canceled history persistence failed; withholding terminal turn record"
            );
        }
        slot.lock().resolve_cancel_waiters();
        if submitted_reason.is_some() {
            self.diff_stats.schedule_for_session_turn(ws, session_id);
        }
        self.emit_turn_settlement(LoroTurnSettlement::canceled(
            ws,
            session_id,
            turn_ids,
            assistant_id,
            user_stop,
            submitted_reason.unwrap_or("Turn cancelled before start"),
        ));
    }

    pub(super) async fn finish_simple_failure(
        &self,
        turn_id: &str,
        assistant_id: &str,
        msg: &str,
        slot: &Arc<Mutex<SessionSlot>>,
        sink: &LoroHistorySink,
    ) {
        if slot.lock().ownership_lost {
            slot.lock().resolve_cancel_waiters();
            return;
        }
        let (workspace_id, session_id) = (&sink.workspace_id, sink.session_id.as_str());
        self.settle_execution_inputs(sink, slot, turn_id, assistant_id, TurnOutcome::Failed)
            .await;
        slot.lock().in_flight_turn_settled = true;
        let persisted =
            finish_loro_simple_failure(sink, &self.deps.clock, turn_id, assistant_id, msg).await;
        let turn_ids = take_settled_turn_ids(slot, turn_id);
        if persisted {
            for tid in &turn_ids {
                self.record_terminal_turn(workspace_id, session_id, tid, "failed", true);
            }
        } else {
            lody_telemetry::tracing::error!(
                workspace_id = %workspace_id.0,
                session_id = %session_id,
                turn_id = %turn_id,
                "loro_session_runner.finish_simple_failure history persistence failed; withholding terminal turn record"
            );
        }
        slot.lock().resolve_cancel_waiters();
        self.emit_turn_settlement(LoroTurnSettlement::failed(
            workspace_id,
            session_id,
            turn_ids,
            assistant_id,
            msg,
        ));
    }

    pub(super) async fn finish_prepare_start_failed(
        &self,
        sink: &LoroHistorySink,
        turn_id: &str,
        assistant_id: &str,
        reason: &str,
        slot: &Arc<Mutex<SessionSlot>>,
    ) {
        let (ownership_lost, archived) = {
            let guard = slot.lock();
            (guard.ownership_lost, guard.state.is_archived())
        };
        let (workspace_id, session_id) = (&sink.workspace_id, sink.session_id.as_str());
        if !ownership_lost && !archived {
            self.settle_execution_inputs(sink, slot, turn_id, assistant_id, TurnOutcome::Failed)
                .await;
        }
        let settled_ids = take_settled_turn_ids(slot, turn_id);
        if !ownership_lost && !archived {
            for tid in &settled_ids {
                self.record_terminal_turn(workspace_id, session_id, tid, "failed", true);
            }
        }
        slot.lock().in_flight_turn_settled = true;
        self.emit_turn_settlement(LoroTurnSettlement::failed(
            workspace_id,
            session_id,
            settled_ids,
            assistant_id,
            reason,
        ));
        super::roost_steer::clear_slot_active_assistant_id(slot);
    }
}
