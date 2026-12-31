use crate::session_history_sink::{
    SILENT_TURN_FAILURE_MESSAGE, SessionHistorySink, terminal_outcome_from_kernel,
};
use lody_kernel::{
    CANCEL_TAIL, FinalizationContext, FinalizationStage, TurnOutcome, TurnTerminalReason,
    plan_finalization,
};
use lody_ports::{ClockPort, DiffCaptureScope, DiffStorePort, SessionId, TurnId, WorkspaceId};
use lody_telemetry::{ParityTraceEvent, ResultObserveExt as _, emit_parity_event};
use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;
use tokio_util::sync::CancellationToken;

#[derive(Debug, Clone)]
pub(crate) struct FinalizationStageBudgets {
    pub default_stage: Duration,
    pub drain_acp: Duration,
    pub diff_capture: Duration,
    pub sync_git: Duration,
    pub native_work_settlement: Duration,
    pub notification: Duration,
}

impl Default for FinalizationStageBudgets {
    fn default() -> Self {
        Self {
            default_stage: Duration::from_secs(5),
            drain_acp: Duration::from_secs(5),
            diff_capture: Duration::from_secs(15),
            sync_git: Duration::from_secs(15),
            native_work_settlement: Duration::from_secs(60),
            notification: Duration::from_secs(30),
        }
    }
}

impl FinalizationStageBudgets {
    pub fn for_stage(&self, stage: FinalizationStage) -> Duration {
        match stage {
            FinalizationStage::DrainAcpTurn => self.drain_acp,
            FinalizationStage::CaptureTurnDiff => self.diff_capture,
            FinalizationStage::SyncGitState => self.sync_git,
            FinalizationStage::AwaitNativeWorkSettlement => self.native_work_settlement,
            FinalizationStage::PublishCompletionNotification => self.notification,
            _ => self.default_stage,
        }
    }
}

pub(crate) type StageFuture<'a> = Pin<Box<dyn Future<Output = ()> + Send + 'a>>;

#[derive(Default)]
pub(crate) struct FinalizationHooks<'a> {
    pub cancel_pending_permissions: Option<Box<dyn FnMut() -> StageFuture<'a> + Send + 'a>>,
    pub drain_acp_turn: Option<Box<dyn FnMut() -> StageFuture<'a> + Send + 'a>>,
    pub capture_turn_diff: Option<Box<dyn FnMut() -> StageFuture<'a> + Send + 'a>>,
    pub record_completed_input: Option<Box<dyn FnOnce() -> StageFuture<'a> + Send + 'a>>,
    pub release_turn_slot: Option<Box<dyn FnOnce() + Send + 'a>>,
    pub await_native_work: Option<Box<dyn FnMut() -> StageFuture<'a> + Send + 'a>>,
    pub notify_completion: Option<Box<dyn FnMut(bool) -> StageFuture<'a> + Send + 'a>>,
}

pub(crate) struct FinalizationRunnerInput<'a> {
    pub workspace_id: &'a WorkspaceId,
    pub session_id: &'a str,
    pub turn_id: &'a str,
    pub assistant_id: &'a str,
    pub outcome: TurnOutcome,
    pub reason: &'a TurnTerminalReason,
    pub finalization_ctx: FinalizationContext,
    pub error_text: Option<String>,
    pub error_failure: Option<lody_ports::AcpFailure>,
    pub workdir: Option<PathBuf>,
    pub diff_scope: DiffCaptureScope,
    pub diff_store: &'a Arc<dyn DiffStorePort>,
    pub clock: &'a Arc<dyn ClockPort>,
    pub sink: &'a dyn SessionHistorySink,
    pub cancel_signal: Option<&'a CancellationToken>,
    pub phase_before: &'static str,
    pub phase_after: &'static str,
    pub budgets: FinalizationStageBudgets,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct FinalizationReport {
    pub executed_stages: Vec<FinalizationStage>,
    pub cancelled_mid_flight: bool,
    pub native_work_interrupted: bool,
    pub history_persist_failed: bool,
}

/// Logs a single structured transition event for `kernel::session::step()`.
pub(crate) fn trace_kernel_step(
    session_id: &str,
    turn_id: Option<&str>,
    phase_before: &'static str,
    phase_after: &'static str,
    stage: &'static str,
    outcome: &'static str,
    duration_ms: u64,
) {
    lody_telemetry::tracing::debug!(
        session_id = session_id,
        turn_id = turn_id.unwrap_or(""),
        phase_before = phase_before,
        phase_after = phase_after,
        stage = stage,
        outcome = outcome,
        duration_ms = duration_ms,
        "session_kernel_step"
    );
}

fn outcome_label(outcome: TurnOutcome) -> &'static str {
    match outcome {
        TurnOutcome::Completed => "completed",
        TurnOutcome::Silent => "silent_no_output",
        TurnOutcome::Canceled => "canceled",
        TurnOutcome::Failed => "failed",
        TurnOutcome::Interrupted => "interrupted",
    }
}

/// Executes the kernel-planned `TurnFinalizationPipeline` with per-stage timeout
/// containment, structured tracing, mid-flight cancel-tail preemption, and
/// guaranteed post-release completion ordering.
pub(crate) async fn run_finalization_pipeline<'a>(
    input: FinalizationRunnerInput<'a>,
    mut hooks: FinalizationHooks<'a>,
) -> FinalizationReport {
    let planned = plan_finalization(input.outcome, input.finalization_ctx.clone());
    let mut executed_stages = Vec::with_capacity(planned.len());
    let mut cancelled_mid_flight = false;
    let mut native_work_interrupted = false;
    let mut history_persist_failed = false;
    let mut finished_ended_ms: Option<u64> = None;

    let mut idx = 0usize;
    let mut active_plan = planned;

    while idx < active_plan.len() {
        let stage = active_plan[idx];
        idx += 1;

        if input.outcome != TurnOutcome::Canceled
            && !matches!(
                stage,
                FinalizationStage::SyncGitState
                    | FinalizationStage::SetIdle
                    | FinalizationStage::ReleaseTurnSlot
            )
            && input
                .cancel_signal
                .is_some_and(CancellationToken::is_cancelled)
            && !cancelled_mid_flight
        {
            cancelled_mid_flight = true;
            lody_telemetry::tracing::info!(
                session_id = input.session_id,
                turn_id = input.turn_id,
                phase_before = input.phase_before,
                phase_after = input.phase_after,
                stage = stage.name(),
                outcome = "preempted_to_cancel_tail",
                duration_ms = 0u64,
                "turn finalization preempted to cancel tail"
            );
            let mut tail = Vec::new();
            if input.finalization_ctx.has_worktree_or_project {
                tail.push(CANCEL_TAIL[0]);
            }
            tail.push(CANCEL_TAIL[1]);
            tail.push(FinalizationStage::ReleaseTurnSlot);
            active_plan = tail;
            idx = 0;
            continue;
        }

        let started_mono = input.clock.now_monotonic_ms().as_u64();
        let budget = input.budgets.for_stage(stage);

        let stage_res: Result<(), &'static str> = match stage {
            FinalizationStage::EvaluateVisibleOutput => Ok(()),
            FinalizationStage::CancelPendingPermissions => {
                if let Some(cb) = hooks.cancel_pending_permissions.as_mut() {
                    tokio::time::timeout(budget, cb())
                        .await
                        .map_err(|_| "stage_timeout")
                } else {
                    Ok(())
                }
            }
            FinalizationStage::PersistCancelOutcome => match tokio::time::timeout(
                budget,
                input
                    .sink
                    .persist_user_turn_outcome(input.turn_id, "canceled", false),
            )
            .await
            {
                Ok(true) => Ok(()),
                Ok(false) => {
                    history_persist_failed = true;
                    Err("history_persist_failed")
                }
                Err(_) => {
                    history_persist_failed = true;
                    Err("stage_timeout")
                }
            },
            FinalizationStage::PersistFailedOutcome => match tokio::time::timeout(
                budget,
                input
                    .sink
                    .persist_user_turn_outcome(input.turn_id, "failed", true),
            )
            .await
            {
                Ok(true) => Ok(()),
                Ok(false) => {
                    history_persist_failed = true;
                    Err("history_persist_failed")
                }
                Err(_) => {
                    history_persist_failed = true;
                    Err("stage_timeout")
                }
            },
            FinalizationStage::RecordSilentFailure => {
                let notice_id = format!("system-notice-{}-agent_no_output", input.turn_id);
                let fut = async {
                    let notice_ok = input
                        .sink
                        .record_chat_failed_notice(
                            input.turn_id,
                            input.assistant_id,
                            &notice_id,
                            "agent_no_output",
                            SILENT_TURN_FAILURE_MESSAGE,
                            None,
                        )
                        .await;
                    let outcome_ok = input
                        .sink
                        .persist_user_turn_outcome(input.turn_id, "failed", true)
                        .await;
                    notice_ok && outcome_ok
                };
                match tokio::time::timeout(budget, fut).await {
                    Ok(true) => Ok(()),
                    Ok(false) => {
                        history_persist_failed = true;
                        Err("history_persist_failed")
                    }
                    Err(_) => {
                        history_persist_failed = true;
                        Err("stage_timeout")
                    }
                }
            }
            FinalizationStage::RecoverInterruptedTurn => match tokio::time::timeout(
                budget,
                input
                    .sink
                    .persist_user_turn_outcome(input.turn_id, "failed", true),
            )
            .await
            {
                Ok(true) => Ok(()),
                Ok(false) => {
                    history_persist_failed = true;
                    Err("history_persist_failed")
                }
                Err(_) => {
                    history_persist_failed = true;
                    Err("stage_timeout")
                }
            },
            FinalizationStage::DrainAcpTurn => {
                if let Some(cb) = hooks.drain_acp_turn.as_mut() {
                    tokio::time::timeout(budget, cb())
                        .await
                        .map_err(|_| "stage_timeout")
                } else {
                    Ok(())
                }
            }
            FinalizationStage::EndAcpState => {
                let mut persist_ok = input.sink.flush().await;
                let ended_ms = input.clock.now_epoch_ms().as_u64();
                let mut err_to_write = input.error_text.clone();
                if matches!(input.outcome, TurnOutcome::Completed)
                    && input.finalization_ctx.has_visible_output
                {
                    match tokio::time::timeout(
                        budget,
                        input
                            .sink
                            .persist_user_turn_outcome(input.turn_id, "handled", false),
                    )
                    .await
                    {
                        Ok(true) => {}
                        Ok(false) | Err(_) => persist_ok = false,
                    }
                } else if matches!(input.outcome, TurnOutcome::Failed)
                    && let Some(msg) = err_to_write.as_deref()
                    && !msg.trim().is_empty()
                {
                    let notice_id = format!("system-notice-{}-failed", input.turn_id);
                    match tokio::time::timeout(
                        budget,
                        input.sink.record_chat_failed_notice(
                            input.turn_id,
                            input.assistant_id,
                            &notice_id,
                            "session_chat_failed",
                            msg,
                            input.error_failure.as_ref(),
                        ),
                    )
                    .await
                    {
                        Ok(true) => {}
                        Ok(false) | Err(_) => persist_ok = false,
                    }
                }
                if matches!(input.outcome, TurnOutcome::Silent | TurnOutcome::Canceled) {
                    err_to_write = None;
                }
                match tokio::time::timeout(
                    budget,
                    input.sink.end_assistant_turn(
                        input.turn_id,
                        input.assistant_id,
                        ended_ms,
                        err_to_write,
                    ),
                )
                .await
                {
                    Ok(true) if persist_ok => {
                        if !input.assistant_id.is_empty() && !cancelled_mid_flight {
                            finished_ended_ms = Some(ended_ms);
                        }
                        if input.outcome == TurnOutcome::Completed
                            && input.finalization_ctx.has_visible_output
                            && let Some(record) = hooks.record_completed_input.take()
                        {
                            tokio::time::timeout(budget, record())
                                .await
                                .map_err(|_| "inbox_completion_timeout")
                        } else {
                            Ok(())
                        }
                    }
                    Ok(_) => {
                        history_persist_failed = true;
                        Err("history_persist_failed")
                    }
                    Err(_) => {
                        history_persist_failed = true;
                        Err("stage_timeout")
                    }
                }
            }
            FinalizationStage::CaptureTurnDiff => {
                if let Some(cb) = hooks.capture_turn_diff.as_mut() {
                    tokio::time::timeout(budget, cb())
                        .await
                        .map_err(|_| "stage_timeout")
                } else if let Some(dir) = input.workdir.clone() {
                    let diff_store = Arc::clone(input.diff_store);
                    let ws = input.workspace_id.clone();
                    let sid = SessionId(input.session_id.to_string());
                    let tid = TurnId(input.turn_id.to_string());
                    let scope = input.diff_scope.clone();
                    let now_ms = input.clock.now_epoch_ms().as_i64();
                    let fut = async move {
                        if let Some(res) = tokio::task::spawn_blocking(move || {
                            diff_store.capture_turn_snapshot(&ws, &sid, &tid, &dir, &scope, now_ms)
                        })
                        .await
                        .warn_on_err("finalize_runner.diff_capture_join")
                        {
                            res.log_debug_if_err("finalize_runner.diff_capture");
                        }
                    };
                    tokio::time::timeout(budget, fut)
                        .await
                        .map_err(|_| "stage_timeout")
                } else {
                    Ok(())
                }
            }
            FinalizationStage::SyncGitState => {
                if let Some(dir) = input.workdir.clone() {
                    tokio::time::timeout(budget, input.sink.sync_workspace_git_state(&dir))
                        .await
                        .map_err(|_| "stage_timeout")
                } else {
                    Ok(())
                }
            }
            FinalizationStage::SetIdle => {
                let publish_last_msg = !input.finalization_ctx.has_native_background_work
                    && matches!(
                        input.outcome,
                        TurnOutcome::Completed | TurnOutcome::Silent | TurnOutcome::Failed
                    );
                let ended_ms = if publish_last_msg && !cancelled_mid_flight {
                    finished_ended_ms.unwrap_or_else(|| input.clock.now_epoch_ms().as_u64())
                } else {
                    input.clock.now_epoch_ms().as_u64()
                };
                tokio::time::timeout(
                    budget,
                    input
                        .sink
                        .set_idle_meta_and_presence(ended_ms, publish_last_msg),
                )
                .await
                .map_err(|_| "stage_timeout")
            }
            FinalizationStage::ReleaseTurnSlot => {
                if let Some(release) = hooks.release_turn_slot.take() {
                    release();
                }
                Ok(())
            }
            FinalizationStage::AwaitNativeWorkSettlement => {
                if let Some(cb) = hooks.await_native_work.as_mut() {
                    tokio::time::timeout(budget, cb())
                        .await
                        .map_err(|_| "stage_timeout")
                } else {
                    Ok(())
                }
            }
            FinalizationStage::PublishCompletionNotification => {
                if let Some(cb) = hooks.notify_completion.as_mut() {
                    tokio::time::timeout(budget, cb(native_work_interrupted))
                        .await
                        .map_err(|_| "stage_timeout")
                } else {
                    Ok(())
                }
            }
        };

        let duration_ms = input
            .clock
            .now_monotonic_ms()
            .as_u64()
            .saturating_sub(started_mono);
        executed_stages.push(stage);

        match stage_res {
            Ok(()) => {
                lody_telemetry::tracing::info!(
                    session_id = input.session_id,
                    turn_id = input.turn_id,
                    phase_before = input.phase_before,
                    phase_after = input.phase_after,
                    stage = stage.name(),
                    outcome = outcome_label(input.outcome),
                    duration_ms = duration_ms,
                    "turn finalization stage completed"
                );
            }
            Err(err) => {
                if matches!(stage, FinalizationStage::AwaitNativeWorkSettlement) {
                    native_work_interrupted = true;
                }
                lody_telemetry::tracing::warn!(
                    session_id = input.session_id,
                    turn_id = input.turn_id,
                    phase_before = input.phase_before,
                    phase_after = input.phase_after,
                    stage = stage.name(),
                    outcome = err,
                    duration_ms = duration_ms,
                    "turn finalization stage failed or timed out; continuing pipeline"
                );
            }
        }
    }

    let term_outcome = terminal_outcome_from_kernel(input.reason);
    emit_parity_event(&ParityTraceEvent::TurnFinished {
        workspace_id: input.workspace_id.0.clone(),
        session_id: input.session_id.to_string(),
        turn_id: input.turn_id.to_string(),
        outcome: format!("{term_outcome:?}").to_ascii_lowercase(),
    });

    FinalizationReport {
        executed_stages,
        cancelled_mid_flight,
        native_work_interrupted,
        history_persist_failed,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::session_history_sink::{PermissionPromptInput, ToolCallDetailInput};
    use crate::test_support::NoopDiff;
    use async_trait::async_trait;
    use lody_ports::VirtualClock;
    use serde_json::Value;

    use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

    struct RecordingHistorySink {
        end_ok: bool,
        advance_after_end: Option<(Arc<VirtualClock>, u64)>,
        end_called: AtomicBool,
        end_ms: AtomicU64,
        idle_called: AtomicBool,
        idle_ms: AtomicU64,
        idle_publish: AtomicBool,
    }

    impl RecordingHistorySink {
        fn new(end_ok: bool, advance_after_end: Option<(Arc<VirtualClock>, u64)>) -> Self {
            Self {
                end_ok,
                advance_after_end,
                end_called: AtomicBool::new(false),
                end_ms: AtomicU64::new(0),
                idle_called: AtomicBool::new(false),
                idle_ms: AtomicU64::new(0),
                idle_publish: AtomicBool::new(false),
            }
        }
    }

    #[async_trait]
    impl SessionHistorySink for RecordingHistorySink {
        async fn mark_turn_processing(&self, _: &str, _: &str, _: u64, _: &str, _: Option<Value>) {}
        async fn append_assistant_text(&self, _: &str, _: &str, _: &str) {}
        async fn append_assistant_thought(&self, _: &str, _: &str, _: &str) {}
        async fn upsert_tool_status(&self, _: &str, _: &str, _: &str, _: &str, _: &str, _: u64) {}
        async fn upsert_tool_detail(&self, _: &str, _: &str, _: ToolCallDetailInput) {}
        async fn upsert_plan(&self, _: &str, _: &str, _: Vec<Value>) {}
        async fn publish_permission_prompt(&self, _: &str, _: &str, _: PermissionPromptInput) {}
        async fn resolve_permission_outcome(
            &self,
            _: &str,
            _: &str,
            _: &str,
            _: Option<&str>,
            _: &[Value],
            _: Option<&str>,
            _: bool,
            _: u64,
        ) {
        }
        async fn persist_user_turn_outcome(&self, _: &str, _: &str, _: bool) -> bool {
            true
        }
        async fn record_chat_failed_notice(
            &self,
            _: &str,
            _: &str,
            _: &str,
            _: &str,
            _: &str,
            _: Option<&lody_ports::AcpFailure>,
        ) -> bool {
            true
        }
        async fn end_assistant_turn(
            &self,
            _: &str,
            _: &str,
            ended_ms: u64,
            _: Option<String>,
        ) -> bool {
            self.end_called.store(true, Ordering::SeqCst);
            self.end_ms.store(ended_ms, Ordering::SeqCst);
            if let Some((clock, delta)) = &self.advance_after_end {
                clock.advance_ms(*delta);
            }
            self.end_ok
        }
        async fn set_idle_meta_and_presence(&self, ended_ms: u64, publish_last_message_at: bool) {
            self.idle_called.store(true, Ordering::SeqCst);
            self.idle_ms.store(ended_ms, Ordering::SeqCst);
            self.idle_publish
                .store(publish_last_message_at, Ordering::SeqCst);
        }
        async fn publish_last_message_at(&self, _: u64) {}
        async fn persist_runtime_config(&self, _: Option<Value>, _: Option<Value>) {}
        async fn append_interrupted_continuation(
            &self,
            _: &str,
            _: &str,
            _: Option<&str>,
            _: &str,
        ) {
        }
        async fn flush(&self) -> bool {
            true
        }
    }

    struct CaseSpec {
        assistant_id: &'static str,
        outcome: TurnOutcome,
        reason: TurnTerminalReason,
        has_native_bg: bool,
        has_worktree: bool,
        start_ms: u64,
        end_ok: bool,
        advance_after_end_ms: u64,
        capture_delay_ms: u64,
        mid_flight_cancel_delay_ms: u64,
        native_timeout_flag: Option<Arc<AtomicBool>>,
        budgets: FinalizationStageBudgets,
    }

    impl CaseSpec {
        fn completed(start_ms: u64) -> Self {
            Self {
                assistant_id: "a-1",
                outcome: TurnOutcome::Completed,
                reason: TurnTerminalReason::Completed,
                has_native_bg: false,
                has_worktree: false,
                start_ms,
                end_ok: true,
                advance_after_end_ms: 0,
                capture_delay_ms: 0,
                mid_flight_cancel_delay_ms: 0,
                native_timeout_flag: None,
                budgets: FinalizationStageBudgets::default(),
            }
        }
    }

    async fn run_case(spec: CaseSpec) -> (FinalizationReport, RecordingHistorySink) {
        let ws = WorkspaceId("ws-finalize-test".to_string());
        let diff_store: Arc<dyn DiffStorePort> = Arc::new(NoopDiff);
        let virtual_clock = Arc::new(VirtualClock::new(spec.start_ms));
        let clock: Arc<dyn ClockPort> = Arc::clone(&virtual_clock) as Arc<dyn ClockPort>;
        let advance = (spec.advance_after_end_ms > 0)
            .then(|| (Arc::clone(&virtual_clock), spec.advance_after_end_ms));
        let sink = RecordingHistorySink::new(spec.end_ok, advance);
        let cancel = (spec.mid_flight_cancel_delay_ms > 0).then(CancellationToken::new);
        let mut hooks = FinalizationHooks::default();
        if spec.capture_delay_ms > 0 {
            let c = Arc::clone(&virtual_clock);
            let delay = spec.capture_delay_ms;
            hooks.capture_turn_diff = Some(Box::new(move || {
                let c = Arc::clone(&c);
                Box::pin(async move { c.advance_ms(delay) })
            }));
        }
        if let Some(tok) = cancel.as_ref() {
            let c = Arc::clone(&virtual_clock);
            let tok = tok.clone();
            let delay = spec.mid_flight_cancel_delay_ms;
            hooks.record_completed_input = Some(Box::new(move || {
                Box::pin(async move {
                    c.advance_ms(delay);
                    tok.cancel();
                })
            }));
        }
        if let Some(flag) = spec.native_timeout_flag {
            hooks.await_native_work = Some(Box::new(|| Box::pin(std::future::pending::<()>())));
            hooks.notify_completion = Some(Box::new(move |interrupted| {
                let flag = Arc::clone(&flag);
                Box::pin(async move { flag.store(interrupted, Ordering::SeqCst) })
            }));
        }
        let report = run_finalization_pipeline(
            FinalizationRunnerInput {
                workspace_id: &ws,
                session_id: "s-1",
                turn_id: "t-1",
                assistant_id: spec.assistant_id,
                outcome: spec.outcome,
                reason: &spec.reason,
                finalization_ctx: FinalizationContext {
                    has_visible_output: spec.outcome != TurnOutcome::Canceled,
                    prompt_started: true,
                    has_pending_permissions: false,
                    has_native_background_work: spec.has_native_bg,
                    has_worktree_or_project: spec.has_worktree,
                    is_delegated_child: false,
                    is_encrypted_workspace: false,
                    cancel_outcome_already_persisted: false,
                },
                error_text: None,
                error_failure: None,
                workdir: None,
                diff_scope: DiffCaptureScope::UncommittedOnly,
                diff_store: &diff_store,
                clock: &clock,
                sink: &sink,
                cancel_signal: cancel.as_ref(),
                phase_before: "running",
                phase_after: "idle",
                budgets: spec.budgets,
            },
            hooks,
        )
        .await;
        (report, sink)
    }

    #[tokio::test(flavor = "current_thread", start_paused = true)]
    async fn await_native_work_settlement_times_out_and_continues_to_notification() {
        let notified = Arc::new(AtomicBool::new(false));
        let mut spec = CaseSpec::completed(10_000);
        spec.has_native_bg = true;
        spec.native_timeout_flag = Some(Arc::clone(&notified));
        spec.budgets.native_work_settlement = Duration::from_millis(50);
        let (report, _) = run_case(spec).await;
        assert!(report.native_work_interrupted);
        assert!(notified.load(Ordering::SeqCst));
        assert!(
            report
                .executed_stages
                .contains(&FinalizationStage::AwaitNativeWorkSettlement)
        );
        assert!(
            report
                .executed_stages
                .contains(&FinalizationStage::PublishCompletionNotification)
        );
    }

    #[tokio::test(flavor = "current_thread", start_paused = true)]
    async fn set_idle_shares_ended_ms_only_for_persisted_normal_completion() {
        let mut shared = CaseSpec::completed(10_000);
        shared.has_worktree = true;
        shared.capture_delay_ms = 15_000;
        let (report, sink) = run_case(shared).await;
        assert!(!report.history_persist_failed);
        assert!(sink.end_called.load(Ordering::SeqCst) && sink.idle_called.load(Ordering::SeqCst));
        assert!(sink.idle_publish.load(Ordering::SeqCst));
        assert_eq!(
            (
                sink.end_ms.load(Ordering::SeqCst),
                sink.idle_ms.load(Ordering::SeqCst)
            ),
            (10_000, 10_000)
        );

        let mut failed = CaseSpec::completed(10_000);
        failed.end_ok = false;
        failed.advance_after_end_ms = 12_000;
        let (report, sink) = run_case(failed).await;
        assert!(report.history_persist_failed);
        assert_eq!(
            (
                sink.end_ms.load(Ordering::SeqCst),
                sink.idle_ms.load(Ordering::SeqCst)
            ),
            (10_000, 22_000)
        );

        let mut empty = CaseSpec::completed(20_000);
        empty.assistant_id = "";
        empty.advance_after_end_ms = 5_000;
        assert_eq!(
            run_case(empty).await.1.idle_ms.load(Ordering::SeqCst),
            25_000
        );

        let mut bg = CaseSpec::completed(10_000);
        bg.has_native_bg = true;
        bg.advance_after_end_ms = 7_000;
        let (_, sink) = run_case(bg).await;
        assert!(!sink.idle_publish.load(Ordering::SeqCst));
        assert_eq!(sink.idle_ms.load(Ordering::SeqCst), 17_000);

        let mut canceled = CaseSpec::completed(30_000);
        canceled.outcome = TurnOutcome::Canceled;
        canceled.reason = TurnTerminalReason::Canceled;
        canceled.advance_after_end_ms = 4_000;
        let (_, sink) = run_case(canceled).await;
        assert!(!sink.idle_publish.load(Ordering::SeqCst));
        assert_eq!(sink.idle_ms.load(Ordering::SeqCst), 34_000);

        let mut mid = CaseSpec::completed(40_000);
        mid.has_worktree = true;
        mid.advance_after_end_ms = 3_000;
        mid.mid_flight_cancel_delay_ms = 6_000;
        let (report, sink) = run_case(mid).await;
        assert!(report.cancelled_mid_flight);
        assert_eq!(
            (
                sink.end_ms.load(Ordering::SeqCst),
                sink.idle_ms.load(Ordering::SeqCst)
            ),
            (40_000, 49_000)
        );
    }
}
