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
                    Ok(true) if persist_ok => Ok(()),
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
                    let fut = tokio::task::spawn_blocking(move || {
                        let out = std::process::Command::new("git")
                            .args(["status", "--porcelain"])
                            .current_dir(&dir)
                            .output();
                        if let Err(err) = out {
                            lody_telemetry::tracing::debug!(error = %err, "finalize_runner.git_status");
                        }
                    });
                    tokio::time::timeout(budget, async move {
                        fut.await.log_debug_if_err("finalize_runner.sync_git_join");
                    })
                    .await
                    .map_err(|_| "stage_timeout")
                } else {
                    Ok(())
                }
            }
            FinalizationStage::SetIdle => {
                let ended_ms = input.clock.now_epoch_ms().as_u64();
                let publish_last_msg = !input.finalization_ctx.has_native_background_work
                    && matches!(
                        input.outcome,
                        TurnOutcome::Completed | TurnOutcome::Silent | TurnOutcome::Failed
                    );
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
    use async_trait::async_trait;
    use lody_ports::{PortResult, TurnDiffSummary, VirtualClock};
    use serde_json::Value;
    use std::path::Path;
    use std::sync::atomic::{AtomicBool, Ordering};

    struct NoopHistorySink;

    #[async_trait]
    impl SessionHistorySink for NoopHistorySink {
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
        ) -> bool {
            true
        }
        async fn end_assistant_turn(&self, _: &str, _: &str, _: u64, _: Option<String>) -> bool {
            true
        }
        async fn set_idle_meta_and_presence(&self, _: u64, _: bool) {}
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

    struct NoopDiffStore;

    impl DiffStorePort for NoopDiffStore {
        fn capture_turn_snapshot(
            &self,
            _: &WorkspaceId,
            sid: &SessionId,
            tid: &TurnId,
            _: &Path,
            _: &DiffCaptureScope,
            _: i64,
        ) -> PortResult<TurnDiffSummary> {
            Ok(TurnDiffSummary {
                session_id: sid.clone(),
                turn_id: tid.clone(),
                files: Vec::new(),
            })
        }

        fn read_turn_diff(
            &self,
            _: &WorkspaceId,
            _: &SessionId,
            _: &TurnId,
            _: i64,
        ) -> PortResult<Option<TurnDiffSummary>> {
            Ok(None)
        }
    }

    #[tokio::test(flavor = "current_thread", start_paused = true)]
    async fn await_native_work_settlement_times_out_and_continues_to_notification() {
        let ws = WorkspaceId("ws-finalize-timeout".to_string());
        let diff_store: Arc<dyn DiffStorePort> = Arc::new(NoopDiffStore);
        let clock: Arc<dyn ClockPort> = Arc::new(VirtualClock::new(10_000));
        let sink = NoopHistorySink;
        let notified_interrupted = Arc::new(AtomicBool::new(false));
        let notified_flag = Arc::clone(&notified_interrupted);

        let budgets = FinalizationStageBudgets {
            native_work_settlement: Duration::from_millis(50),
            ..Default::default()
        };

        let report = run_finalization_pipeline(
            FinalizationRunnerInput {
                workspace_id: &ws,
                session_id: "s-1",
                turn_id: "t-1",
                assistant_id: "a-1",
                outcome: TurnOutcome::Completed,
                reason: &TurnTerminalReason::Completed,
                finalization_ctx: FinalizationContext {
                    has_visible_output: true,
                    prompt_started: true,
                    has_pending_permissions: false,
                    has_native_background_work: true,
                    has_worktree_or_project: false,
                    is_delegated_child: false,
                    is_encrypted_workspace: false,
                    cancel_outcome_already_persisted: false,
                },
                error_text: None,
                workdir: None,
                diff_scope: DiffCaptureScope::UncommittedOnly,
                diff_store: &diff_store,
                clock: &clock,
                sink: &sink,
                cancel_signal: None,
                phase_before: "running",
                phase_after: "idle",
                budgets,
            },
            FinalizationHooks {
                await_native_work: Some(Box::new(|| Box::pin(std::future::pending::<()>()))),
                notify_completion: Some(Box::new(move |interrupted| {
                    let flag = Arc::clone(&notified_flag);
                    Box::pin(async move {
                        flag.store(interrupted, Ordering::SeqCst);
                    })
                })),
                ..Default::default()
            },
        )
        .await;

        assert!(report.native_work_interrupted);
        assert!(notified_interrupted.load(Ordering::SeqCst));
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
}
