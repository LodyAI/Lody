use crate::acp_helpers::prompt_failure_kernel_events;
use crate::finalize_runner::{
    FinalizationHooks, FinalizationRunnerInput, FinalizationStageBudgets,
    run_finalization_pipeline, trace_kernel_step,
};
use crate::kernel_action_exec::{
    execute_shared_sink_action, spawn_background_port_terminate, terminate_port_blocking,
};
use crate::loro_cancel::{CancelOutcome, execute_subagent_cancel, normalize_cancel_id_marker};
use crate::mcp_mounts::{
    HttpRelayPreparer, McpMachineAccount, McpTurnAdmission, McpTurnContext, McpWorkspaceTrust,
    build_session_mcp_mounts, external_mcp_digest, resolve_external_mcp_for_turn_with_leases,
};
use crate::session_history_sink::{
    BoundedFlushOutcome, BufferedPortTurn, PermissionPromptInput, PortHistorySink,
    SessionHistorySink, UnsavedTurnSummary,
};
use crate::task_scope::TaskSpawner;
use crate::tonbo_hold::TonboHoldManager;
use crate::{DaemonDependencies, McpStdioMountBuilder};
use lody_app::McpHttpEndpointConfig;
use lody_kernel::{
    DEFAULT_CANCEL_DRAIN_TIMEOUT_MS, FrozenTurnInvocation, Generation, KernelAction, KernelEvent,
    NativeSessionActivity, SessionPhase, SessionState, SteerFlightState, SteerOutcome, TurnOutcome,
    TurnSourceKind, TurnTerminalReason, WarmAgentHandle, step, turn_id_matches_target,
};
use lody_ports::{
    AcpEventSink, AcpFailure, AcpInboundEvent, AcpNativeActivity, AcpSessionPort, AcpSpawnSpec,
    AdmittedTurnInput, ClockPort, CustomCommandSpec, DataPlaneSyncPort, DiffCaptureScope,
    HistoryTurnRecord, InboxCategory, LocalProjectId, McpServerMount, PermissionDecision,
    PortError, PortErrorKind, PortResult, SessionId, SteerVerdict, SubmissionStage, TurnId,
    TurnTerminalOutcome, UserId, WorkspaceId, WorktreeLease,
};
use lody_telemetry::{
    ParityTraceEvent, ResultObserveExt as _, ResultOpaqueObserveExt as _, emit_parity_event,
    session_turn_span,
};
use parking_lot::{Mutex, RwLock};
use serde_json::Value;
use std::collections::BTreeMap;
use std::collections::VecDeque;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::Duration;
use tokio::sync::{Semaphore, mpsc, oneshot};
use tokio::task::AbortHandle;
use tokio::time::MissedTickBehavior;
use tokio_util::sync::CancellationToken;

const STREAM_FLUSH_INTERVAL: Duration = Duration::from_millis(150);
const PRESENCE_RECONCILE_INTERVAL: Duration = Duration::from_secs(1);
const SHUTDOWN_FLUSH_BUDGET: Duration = Duration::from_secs(5);

pub enum ControlCommand {
    Cancel {
        target_turn_id: Option<String>,
        subagent_task_id: Option<String>,
        cancel_id: Option<String>,
        pause_inbox: bool,
        reply: oneshot::Sender<PortResult<CancelOutcome>>,
    },
    ReplyPermission {
        decision: PermissionDecision,
        reply: oneshot::Sender<()>,
    },
    Steer {
        invocation: FrozenTurnInvocation,
        reply: oneshot::Sender<PortResult<SteerVerdict>>,
    },
    Archive {
        reply: oneshot::Sender<PortResult<()>>,
    },
    InspectPhase {
        reply: oneshot::Sender<SessionPhase>,
    },
    InspectStatus {
        now_ms: u64,
        reply: oneshot::Sender<(SessionPhase, bool)>,
    },
    InspectWorkdir {
        reply: oneshot::Sender<Option<PathBuf>>,
    },
    InspectDrivingUser {
        reply: oneshot::Sender<Option<UserId>>,
    },
    InspectInboxPaused {
        reply: oneshot::Sender<bool>,
    },
    InspectActiveInvocation {
        reply: oneshot::Sender<Option<lody_ports::ActiveInvocationContext>>,
    },
    InspectLiveAgentPid {
        reply: oneshot::Sender<Option<u32>>,
    },
    Shutdown {
        reply: oneshot::Sender<()>,
    },
}

enum ActorEvent {
    WakeInbox,
    Kernel(KernelEvent),
    AcpPromptFailed {
        generation: Generation,
        message: String,
        failure: Option<lody_ports::AcpFailure>,
    },
    SubagentEvent {
        event: Value,
    },
    PrepareCompleted {
        generation: Generation,
        adapter_id: String,
        mcp_selection_digest: String,
        spawn_spec: AcpSpawnSpec,
        active_generation: Arc<AtomicU64>,
        exited: Arc<AtomicBool>,
        result: PortResult<Box<dyn AcpSessionPort>>,
    },
    SteerCompleted {
        generation: Generation,
        outcome: SteerOutcome,
        verdict: SteerVerdict,
        reply: Option<oneshot::Sender<PortResult<SteerVerdict>>>,
    },
}

#[derive(Clone)]
pub struct SessionHandle {
    control_tx: mpsc::Sender<ControlCommand>,
    event_tx: mpsc::Sender<ActorEvent>,
    active_turn: Arc<Mutex<Option<BufferedPortTurn>>>,
}

impl SessionHandle {
    /// Returns `true` if the actor's control channel has closed (e.g. exited or panicked).
    pub fn is_closed(&self) -> bool {
        self.control_tx.is_closed()
    }

    /// Returns a summary of any dirty, unconfirmed turn history still buffered
    /// by this actor (remains observable even after bounded shutdown).
    pub fn unsaved_turn_summary(&self) -> Option<UnsavedTurnSummary> {
        self.active_turn
            .lock()
            .as_ref()
            .and_then(BufferedPortTurn::unsaved_summary)
    }

    pub async fn wake_inbox(&self) -> PortResult<()> {
        self.event_tx
            .send(ActorEvent::WakeInbox)
            .await
            .map_err(|_| PortError::new(PortErrorKind::Unavailable, "session actor closed"))
    }

    pub async fn send_event(&self, event: KernelEvent) -> PortResult<()> {
        self.event_tx
            .send(ActorEvent::Kernel(event))
            .await
            .map_err(|_| PortError::new(PortErrorKind::Unavailable, "session actor closed"))
    }

    pub fn try_send_event(&self, event: KernelEvent) -> PortResult<()> {
        self.event_tx
            .try_send(ActorEvent::Kernel(event))
            .map_err(|_| PortError::new(PortErrorKind::Unavailable, "session event queue full"))
    }

    pub async fn cancel(&self, pause_inbox: bool) -> PortResult<()> {
        let _outcome = self.cancel_targeted(None, None, None, pause_inbox).await?;
        Ok(())
    }

    pub(crate) async fn cancel_targeted(
        &self,
        target_turn_id: Option<&str>,
        subagent_task_id: Option<&str>,
        cancel_id: Option<&str>,
        pause_inbox: bool,
    ) -> PortResult<CancelOutcome> {
        let (tx, rx) = oneshot::channel();
        self.control_tx
            .send(ControlCommand::Cancel {
                target_turn_id: target_turn_id.map(ToOwned::to_owned),
                subagent_task_id: subagent_task_id.map(ToOwned::to_owned),
                cancel_id: cancel_id.map(ToOwned::to_owned),
                pause_inbox,
                reply: tx,
            })
            .await
            .map_err(|_| PortError::new(PortErrorKind::Unavailable, "session actor closed"))?;
        match rx.await {
            Ok(res) => res,
            Err(_) => Ok(CancelOutcome::default()),
        }
    }

    pub async fn reply_permission(&self, decision: PermissionDecision) -> PortResult<()> {
        let (tx, rx) = oneshot::channel();
        self.control_tx
            .send(ControlCommand::ReplyPermission {
                decision,
                reply: tx,
            })
            .await
            .map_err(|_| PortError::new(PortErrorKind::Unavailable, "session actor closed"))?;
        rx.await.log_trace_if_err("actor.reply_permission_ack");
        Ok(())
    }

    pub async fn steer(&self, invocation: FrozenTurnInvocation) -> PortResult<SteerVerdict> {
        let (tx, rx) = oneshot::channel();
        self.control_tx
            .send(ControlCommand::Steer {
                invocation,
                reply: tx,
            })
            .await
            .map_err(|_| PortError::new(PortErrorKind::Unavailable, "session actor closed"))?;
        rx.await.map_err(|_| {
            PortError::new(PortErrorKind::Unavailable, "session actor dropped reply")
        })?
    }

    pub async fn archive(&self) -> PortResult<()> {
        let (tx, rx) = oneshot::channel();
        self.control_tx
            .send(ControlCommand::Archive { reply: tx })
            .await
            .map_err(|_| PortError::new(PortErrorKind::Unavailable, "session actor closed"))?;
        rx.await.map_err(|_| {
            PortError::new(PortErrorKind::Unavailable, "session actor dropped reply")
        })?
    }

    pub async fn inspect_phase(&self) -> PortResult<SessionPhase> {
        let (tx, rx) = oneshot::channel();
        self.control_tx
            .send(ControlCommand::InspectPhase { reply: tx })
            .await
            .map_err(|_| PortError::new(PortErrorKind::Unavailable, "session actor closed"))?;
        rx.await
            .map_err(|_| PortError::new(PortErrorKind::Unavailable, "session actor dropped reply"))
    }

    pub async fn inspect_status(&self, now_ms: u64) -> PortResult<(SessionPhase, bool)> {
        let (tx, rx) = oneshot::channel();
        self.control_tx
            .send(ControlCommand::InspectStatus { now_ms, reply: tx })
            .await
            .map_err(|_| PortError::new(PortErrorKind::Unavailable, "session actor closed"))?;
        rx.await
            .map_err(|_| PortError::new(PortErrorKind::Unavailable, "session actor dropped reply"))
    }

    pub async fn inspect_workdir(&self) -> PortResult<Option<PathBuf>> {
        let (tx, rx) = oneshot::channel();
        self.control_tx
            .send(ControlCommand::InspectWorkdir { reply: tx })
            .await
            .map_err(|_| PortError::new(PortErrorKind::Unavailable, "session actor closed"))?;
        rx.await
            .map_err(|_| PortError::new(PortErrorKind::Unavailable, "session actor dropped reply"))
    }

    pub async fn inspect_driving_user(&self) -> PortResult<Option<UserId>> {
        let (tx, rx) = oneshot::channel();
        self.control_tx
            .send(ControlCommand::InspectDrivingUser { reply: tx })
            .await
            .map_err(|_| PortError::new(PortErrorKind::Unavailable, "session actor closed"))?;
        rx.await
            .map_err(|_| PortError::new(PortErrorKind::Unavailable, "session actor dropped reply"))
    }

    pub async fn inspect_inbox_paused(&self) -> PortResult<bool> {
        let (tx, rx) = oneshot::channel();
        self.control_tx
            .send(ControlCommand::InspectInboxPaused { reply: tx })
            .await
            .map_err(|_| PortError::new(PortErrorKind::Unavailable, "session actor closed"))?;
        rx.await
            .map_err(|_| PortError::new(PortErrorKind::Unavailable, "session actor dropped reply"))
    }

    pub async fn inspect_active_invocation(
        &self,
    ) -> PortResult<Option<lody_ports::ActiveInvocationContext>> {
        let (tx, rx) = oneshot::channel();
        self.control_tx
            .send(ControlCommand::InspectActiveInvocation { reply: tx })
            .await
            .map_err(|_| PortError::new(PortErrorKind::Unavailable, "session actor closed"))?;
        rx.await
            .map_err(|_| PortError::new(PortErrorKind::Unavailable, "session actor dropped reply"))
    }

    pub async fn inspect_live_agent_pid(&self) -> PortResult<Option<u32>> {
        let (tx, rx) = oneshot::channel();
        self.control_tx
            .send(ControlCommand::InspectLiveAgentPid { reply: tx })
            .await
            .map_err(|_| PortError::new(PortErrorKind::Unavailable, "session actor closed"))?;
        rx.await
            .map_err(|_| PortError::new(PortErrorKind::Unavailable, "session actor dropped reply"))
    }

    pub async fn shutdown(&self) {
        let (tx, rx) = oneshot::channel();
        if self
            .control_tx
            .send(ControlCommand::Shutdown { reply: tx })
            .await
            .is_ok()
        {
            rx.await.log_trace_if_err("actor.shutdown_reply");
        }
    }
}

/// Converts a relative `autoResolveAfterSeconds` carried in bridged elicitation `_meta`
/// into absolute `autoResolveAtEpochSeconds` (and Codex millisecond `autoResolveAt`) using
/// the injected clock, removing the temporary relative field so stored history matches TS.
pub(crate) fn materialize_elicitation_deadline(meta: Option<&mut Value>, now_ms: u64) {
    let Some(root) = meta.and_then(Value::as_object_mut) else {
        return;
    };
    let already_absolute = root
        .get("lody")
        .and_then(|l| l.get("elicitation"))
        .and_then(|e| e.get("autoResolveAtEpochSeconds"))
        .and_then(Value::as_u64)
        .is_some();
    if already_absolute {
        return;
    }
    let Some(after_sec) = root
        .get("lody")
        .and_then(|l| l.get("elicitation"))
        .and_then(|e| e.get("autoResolveAfterSeconds"))
        .and_then(Value::as_u64)
    else {
        return;
    };
    let deadline_ms = now_ms.saturating_add(after_sec.saturating_mul(1_000));
    let epoch_sec = deadline_ms / 1_000;
    if let Some(lody_elic) = root
        .get_mut("lody")
        .and_then(|l| l.get_mut("elicitation"))
        .and_then(Value::as_object_mut)
    {
        drop(lody_elic.remove("autoResolveAfterSeconds"));
        lody_elic.insert(
            "autoResolveAtEpochSeconds".to_owned(),
            serde_json::json!(epoch_sec),
        );
    }
    if let Some(v2_elic) = root
        .get_mut("ai.lody/elicitation")
        .and_then(Value::as_object_mut)
    {
        drop(v2_elic.remove("autoResolveAfterSeconds"));
        v2_elic.insert(
            "autoResolveAtEpochSeconds".to_owned(),
            serde_json::json!(epoch_sec),
        );
    }
    if let Some(codex_req) = root
        .get_mut("codex")
        .and_then(|c| c.get_mut("requestUserInput"))
        .and_then(Value::as_object_mut)
    {
        codex_req.insert(
            "autoResolveAt".to_owned(),
            serde_json::json!(epoch_sec.saturating_mul(1_000)),
        );
    }
}

pub(crate) fn extract_auto_resolve_at_ms(
    options: &[Value],
    meta: Option<&Value>,
    now_ms: u64,
) -> Option<u64> {
    for opt in options {
        if let Some(ts) = opt
            .get("autoResolveAt")
            .or_else(|| opt.pointer("/_meta/autoResolveAt"))
            .and_then(Value::as_u64)
        {
            return Some(ts);
        }
    }
    if let Some(m) = meta {
        if let Some(sec) = m
            .pointer("/lody/elicitation/autoResolveAtEpochSeconds")
            .or_else(|| m.pointer("/ai.lody~1elicitation/autoResolveAtEpochSeconds"))
            .and_then(Value::as_u64)
        {
            return Some(sec.saturating_mul(1_000));
        }
        if let Some(after_sec) = m
            .pointer("/lody/elicitation/autoResolveAfterSeconds")
            .and_then(Value::as_u64)
        {
            return Some(now_ms.saturating_add(after_sec.saturating_mul(1_000)));
        }
        if let Some(ms) = m
            .pointer("/codex/requestUserInput/autoResolveAt")
            .and_then(Value::as_u64)
        {
            return Some(ms);
        }
    }
    None
}

struct ActorAcpSink {
    event_tx: mpsc::Sender<ActorEvent>,
    overflow: Arc<Mutex<(std::collections::VecDeque<ActorEvent>, bool)>>,
    active_generation: Arc<AtomicU64>,
    clock: Arc<dyn ClockPort>,
    prompt_in_flight: Arc<AtomicBool>,
    exited: Arc<AtomicBool>,
    spawner: TaskSpawner,
}

impl ActorAcpSink {
    fn send_ordered(&self, ev: ActorEvent) {
        if tokio::runtime::Handle::try_current().is_ok() {
            let mut guard = self.overflow.lock();
            if guard.1 || !guard.0.is_empty() {
                guard.0.push_back(ev);
                return;
            }
            match self.event_tx.try_send(ev) {
                Ok(()) => {}
                Err(tokio::sync::mpsc::error::TrySendError::Full(msg)) => {
                    guard.0.push_back(msg);
                    guard.1 = true;
                    let tx = self.event_tx.clone();
                    let overflow = Arc::clone(&self.overflow);
                    self.spawner.spawn(async move {
                        loop {
                            let next = {
                                let mut g = overflow.lock();
                                match g.0.pop_front() {
                                    Some(item) => item,
                                    None => {
                                        g.1 = false;
                                        break;
                                    }
                                }
                            };
                            if tx.send(next).await.is_err() {
                                let mut g = overflow.lock();
                                g.0.clear();
                                g.1 = false;
                                break;
                            }
                        }
                    });
                }
                Err(tokio::sync::mpsc::error::TrySendError::Closed(_)) => {
                    lody_telemetry::tracing::debug!("actor.acp_event_send_closed");
                }
            }
        } else {
            self.event_tx
                .blocking_send(ev)
                .log_debug_if_err("actor.acp_event_send");
        }
    }
}

impl AcpEventSink for ActorAcpSink {
    fn on_acp_event(&self, event: AcpInboundEvent) {
        let generation = Generation(self.active_generation.load(Ordering::SeqCst));
        let now_ms = self.clock.now_epoch_ms().as_u64();
        let mapped = match event {
            AcpInboundEvent::MessageChunk { text }
            | AcpInboundEvent::PhasedMessageChunk { text, .. } => {
                Some(KernelEvent::AgentOutputChunk {
                    generation,
                    text,
                    observed_at_ms: now_ms,
                })
            }
            AcpInboundEvent::ThoughtChunk { text } => Some(KernelEvent::AgentThoughtChunk {
                generation,
                text,
                observed_at_ms: now_ms,
            }),
            AcpInboundEvent::ToolStatus {
                tool_call_id,
                title,
                status,
            } => Some(KernelEvent::AgentToolStatus {
                generation,
                tool_call_id,
                title,
                status,
            }),
            AcpInboundEvent::ToolCallDetail {
                tool_call_id,
                title,
                status,
                kind,
                raw_input,
                raw_output,
                content,
                meta,
                locations,
                tool_name,
            } => Some(KernelEvent::AgentToolCallDetail {
                generation,
                tool_call_id,
                title,
                status,
                kind,
                raw_input,
                raw_output,
                content,
                meta,
                locations,
                tool_name,
                observed_at_ms: now_ms,
            }),
            AcpInboundEvent::PlanUpdated { entries } => Some(KernelEvent::AgentPlanUpdated {
                generation,
                entries,
                observed_at_ms: now_ms,
            }),
            AcpInboundEvent::PermissionRequest {
                request_id,
                tool_call_id,
                options,
                meta,
                ..
            } => Some(KernelEvent::AgentRequestedPermission {
                generation,
                request_id,
                tool_call_id,
                requested_at_ms: now_ms,
                auto_resolve_at_ms: extract_auto_resolve_at_ms(&options, meta.as_ref(), now_ms),
            }),
            AcpInboundEvent::SessionActivity { activity } => {
                let mapped_act = match activity {
                    AcpNativeActivity::Idle => NativeSessionActivity::Idle,
                    AcpNativeActivity::Running => NativeSessionActivity::Running,
                    AcpNativeActivity::RequiresAction => NativeSessionActivity::RequiresAction,
                    AcpNativeActivity::Background => NativeSessionActivity::Background,
                };
                Some(KernelEvent::AgentNativeActivityUpdated {
                    generation,
                    activity: mapped_act,
                })
            }
            AcpInboundEvent::AvailableCommandsUpdated { commands } => {
                Some(KernelEvent::AgentAvailableCommandsUpdated {
                    generation,
                    commands: Value::Array(commands),
                })
            }
            AcpInboundEvent::ConfigOptionsUpdated { config_options } => {
                Some(KernelEvent::AgentConfigOptionsUpdated {
                    generation,
                    config_options: Value::Array(config_options),
                })
            }
            AcpInboundEvent::GoalUpdated { .. }
            | AcpInboundEvent::SessionTitleUpdated { .. }
            | AcpInboundEvent::ContextWindowUsageUpdated { .. }
            | AcpInboundEvent::SessionUsageUpdated { .. }
            | AcpInboundEvent::RateLimitsUpdated { .. } => None,
            AcpInboundEvent::PromptAccepted
            | AcpInboundEvent::ImageGenerationBegin { .. }
            | AcpInboundEvent::ImageGenerationEnd { .. }
            | AcpInboundEvent::InlineImageChunk { .. } => {
                Some(KernelEvent::AgentPromptAccepted { generation })
            }
            AcpInboundEvent::SubagentEvent { event } => {
                self.send_ordered(ActorEvent::SubagentEvent { event });
                return;
            }
            AcpInboundEvent::PromptFinished { .. } => {
                self.prompt_in_flight.store(false, Ordering::SeqCst);
                Some(KernelEvent::AgentPromptFinished { generation })
            }
            AcpInboundEvent::PromptFailed { message, failure } => {
                self.prompt_in_flight.store(false, Ordering::SeqCst);
                self.send_ordered(ActorEvent::AcpPromptFailed {
                    generation,
                    message,
                    failure,
                });
                return;
            }
            AcpInboundEvent::ProcessExited {
                exit_code,
                prompt_was_in_flight,
            } => {
                self.exited.store(true, Ordering::SeqCst);
                let was_in_flight =
                    self.prompt_in_flight.swap(false, Ordering::SeqCst) || prompt_was_in_flight;
                if was_in_flight {
                    Some(KernelEvent::AgentCrashed {
                        generation,
                        code: format!("exit_{}", exit_code.unwrap_or(-1)),
                    })
                } else {
                    Some(KernelEvent::NativeWorkProcessExited {
                        generation,
                        exit_code,
                    })
                }
            }
        };
        if let Some(ev) = mapped {
            self.send_ordered(ActorEvent::Kernel(ev));
        }
    }
}

pub struct SessionSpawnOptions {
    pub workspace_id: WorkspaceId,
    pub session_id: SessionId,
    pub workspace_encrypted: bool,
    pub initial_inbox_paused: bool,
    pub depth: u8,
    pub local_project_id: Option<LocalProjectId>,
    pub project_root: Option<PathBuf>,
    pub base_branch: Option<String>,
    pub use_worktree: bool,
    pub custom_acp: Option<CustomCommandSpec>,
    pub session_config: Option<lody_ports::AcpSessionStartupConfig>,
    pub settling_timeout: Duration,
    pub permission_timeout: Option<Duration>,
    pub cancel_drain_timeout: Duration,
    pub supervisor_wake: Option<Arc<tokio::sync::Notify>>,
    pub tonbo_hold: Option<Arc<TonboHoldManager>>,
    pub data_dir: Option<PathBuf>,
}

type RelayLeaseHandle = Arc<dyn std::any::Any + Send + Sync>;

struct LiveAgentSlot {
    instance_id: String,
    active_generation: Arc<AtomicU64>,
    prompt_in_flight: Arc<AtomicBool>,
    exited: Arc<AtomicBool>,
    port: Arc<dyn AcpSessionPort>,
    _mcp_relay_leases: Vec<RelayLeaseHandle>,
}

struct SessionActor {
    opts: SessionSpawnOptions,
    deps: Arc<DaemonDependencies>,
    spawner: TaskSpawner,
    mcp_endpoint: Arc<RwLock<Option<McpHttpEndpointConfig>>>,
    mcp_stdio_mount_builder: Option<Arc<McpStdioMountBuilder>>,
    data_plane: Option<Arc<dyn DataPlaneSyncPort>>,
    mcp_workspace_trust: Option<McpWorkspaceTrust>,
    mcp_http_relay: Option<HttpRelayPreparer>,
    claimed_mcp_mounts: Option<(String, Vec<McpServerMount>, Vec<RelayLeaseHandle>)>,
    acp_start_semaphore: Arc<Semaphore>,
    state: SessionState,
    live_agent: Option<LiveAgentSlot>,
    turn_input_configs: BTreeMap<String, Value>,
    last_acp_archive_target: Option<(AcpSpawnSpec, String)>,
    prepare_abort: Option<AbortHandle>,
    worktree_lease: Option<WorktreeLease>,
    active_turn: Arc<Mutex<Option<BufferedPortTurn>>>,
    history_sink: Arc<PortHistorySink>,
    pending_settlement_turn_id: Option<String>,
    terminal_flush_attempted: bool,
    turn_cancel: CancellationToken,
    cancel_drain_deadline_ms: Option<u64>,
    pending_cancel_replies: Vec<(oneshot::Sender<PortResult<CancelOutcome>>, CancelOutcome)>,
    /// A completed turn left native background work running.
    pending_native_work: bool,
    last_acp_failure: Option<lody_ports::AcpFailure>,
    pending_perm_tool_calls: BTreeMap<String, String>,
    event_tx: mpsc::Sender<ActorEvent>,
    control_rx: mpsc::Receiver<ControlCommand>,
    event_rx: mpsc::Receiver<ActorEvent>,
    next_agent_seq: u64,
    tonbo_hold: Arc<TonboHoldManager>,
    active_work_hold_id: Option<String>,
    diff_stats: Option<Arc<crate::turn_diff_stats::DiffStatsCoordinator>>,
    subagent_batcher: crate::subagent_batcher::SubagentEventBatcher,
}

pub fn spawn_session_actor(
    opts: SessionSpawnOptions,
    deps: Arc<DaemonDependencies>,
    spawner: &TaskSpawner,
    mcp_endpoint: Arc<RwLock<Option<McpHttpEndpointConfig>>>,
    mcp_stdio_mount_builder: Option<Arc<McpStdioMountBuilder>>,
    acp_start_semaphore: Arc<Semaphore>,
    data_plane: Option<Arc<dyn DataPlaneSyncPort>>,
) -> SessionHandle {
    spawn_session_actor_with_mcp_trust(
        opts,
        deps,
        spawner,
        mcp_endpoint,
        mcp_stdio_mount_builder,
        acp_start_semaphore,
        data_plane,
        None,
        None,
        None,
    )
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn spawn_session_actor_with_mcp_trust(
    opts: SessionSpawnOptions,
    deps: Arc<DaemonDependencies>,
    spawner: &TaskSpawner,
    mcp_endpoint: Arc<RwLock<Option<McpHttpEndpointConfig>>>,
    mcp_stdio_mount_builder: Option<Arc<McpStdioMountBuilder>>,
    acp_start_semaphore: Arc<Semaphore>,
    data_plane: Option<Arc<dyn DataPlaneSyncPort>>,
    mcp_workspace_trust: Option<McpWorkspaceTrust>,
    mcp_http_relay: Option<HttpRelayPreparer>,
    diff_stats: Option<Arc<crate::turn_diff_stats::DiffStatsCoordinator>>,
) -> SessionHandle {
    let (control_tx, control_rx) = mpsc::channel(64);
    let (event_tx, event_rx) = mpsc::channel(512);
    let mut state = SessionState::new(
        opts.session_id.0.clone(),
        opts.workspace_encrypted,
        opts.depth,
    );
    state.inbox.paused = opts.initial_inbox_paused;
    state.permission_timeout_ms = opts
        .permission_timeout
        .map(|d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX));
    state.has_worktree_or_project = opts.use_worktree || opts.project_root.is_some();
    let active_turn = Arc::new(Mutex::new(None));
    let history_sink = Arc::new(PortHistorySink::new(
        Arc::clone(&deps),
        opts.workspace_id.clone(),
        opts.session_id.clone(),
        Arc::clone(&active_turn),
    ));

    let tonbo_hold = opts
        .tonbo_hold
        .clone()
        .unwrap_or_else(|| Arc::new(TonboHoldManager::noop(Arc::clone(&deps.clock))));
    let actor = SessionActor {
        opts,
        deps,
        spawner: spawner.clone(),
        mcp_endpoint,
        mcp_stdio_mount_builder,
        data_plane,
        mcp_workspace_trust,
        mcp_http_relay,
        claimed_mcp_mounts: None,
        acp_start_semaphore,
        state,
        live_agent: None,
        turn_input_configs: BTreeMap::new(),
        last_acp_archive_target: None,
        prepare_abort: None,
        worktree_lease: None,
        active_turn: Arc::clone(&active_turn),
        history_sink,
        pending_settlement_turn_id: None,
        terminal_flush_attempted: false,
        turn_cancel: CancellationToken::new(),
        cancel_drain_deadline_ms: None,
        pending_cancel_replies: Vec::new(),
        pending_native_work: false,
        last_acp_failure: None,
        pending_perm_tool_calls: BTreeMap::new(),
        event_tx: event_tx.clone(),
        control_rx,
        event_rx,
        next_agent_seq: 0,
        tonbo_hold,
        active_work_hold_id: None,
        diff_stats,
        subagent_batcher: crate::subagent_batcher::SubagentEventBatcher::default(),
    };

    drop(spawner.spawn_cooperative(move |cancel| actor.run(cancel)));
    SessionHandle {
        control_tx,
        event_tx,
        active_turn,
    }
}

fn busy_turn_id_of_state(state: &SessionState) -> Option<&str> {
    match &state.phase {
        SessionPhase::Preparing { invocation, .. } => Some(invocation.turn_id.as_str()),
        SessionPhase::Running(r) => Some(r.invocation.turn_id.as_str()),
        SessionPhase::Settling { invocation, .. } => Some(invocation.turn_id.as_str()),
        SessionPhase::Idle { .. } | SessionPhase::Archived => None,
    }
}

fn active_turn_id_of_state(state: &SessionState) -> Option<&str> {
    match &state.phase {
        SessionPhase::Preparing { invocation, .. } => Some(invocation.turn_id.as_str()),
        SessionPhase::Running(r) => Some(r.invocation.turn_id.as_str()),
        SessionPhase::Settling { invocation, .. } => Some(invocation.turn_id.as_str()),
        SessionPhase::Idle {
            retained_turn: Some(r),
            ..
        } => Some(r.invocation.turn_id.as_str()),
        _ => None,
    }
}

impl SessionActor {
    fn has_dirty_turn(&self) -> bool {
        self.active_turn.lock().as_ref().is_some_and(|b| b.dirty)
    }

    async fn flush_active_turn(&mut self) -> bool {
        if let Some(ev) = self.subagent_batcher.flush() {
            let now_ms = self.deps.clock.now_epoch_ms().as_u64();
            self.history_sink
                .apply_subagent_event(None, ev, now_ms)
                .await;
        }
        self.flush_active_turn_and_settle(None, "").await
    }

    async fn flush_active_turn_and_settle(
        &mut self,
        extra_turn_id: Option<&str>,
        extra_op_label: &'static str,
    ) -> bool {
        if self.terminal_flush_attempted {
            let clean = !self.has_dirty_turn();
            if clean && let Some(tid) = extra_turn_id {
                let deps = Arc::clone(&self.deps);
                let ws = self.opts.workspace_id.clone();
                let sid = self.opts.session_id.clone();
                let tid = tid.to_string();
                if let Some(res) = tokio::task::spawn_blocking(move || {
                    deps.inbox.update_submission_stage(
                        &ws,
                        &sid,
                        &TurnId(tid),
                        SubmissionStage::Settled,
                    )
                })
                .await
                .warn_on_err("actor.mark_settled_join")
                {
                    res.log_warn_if_err(extra_op_label);
                }
            }
            return clean;
        }
        let sink = Arc::clone(&self.history_sink);
        let deps = Arc::clone(&self.deps);
        let ws = self.opts.workspace_id.clone();
        let sid = self.opts.session_id.clone();
        let pending_turn_id = self.pending_settlement_turn_id.clone();
        let extra_tid = extra_turn_id.map(ToOwned::to_owned);
        let (flushed, settled_deferred) = tokio::task::spawn_blocking(move || {
            let flushed = sink.flush_sync();
            let mut settled_deferred = false;
            if flushed {
                if let Some(turn_id) = pending_turn_id {
                    deps.inbox
                        .update_submission_stage(
                            &ws,
                            &sid,
                            &TurnId(turn_id),
                            SubmissionStage::Settled,
                        )
                        .log_warn_if_err("actor.mark_settled_deferred");
                    settled_deferred = true;
                }
                if let Some(turn_id) = extra_tid {
                    deps.inbox
                        .update_submission_stage(
                            &ws,
                            &sid,
                            &TurnId(turn_id),
                            SubmissionStage::Settled,
                        )
                        .log_warn_if_err(extra_op_label);
                }
            }
            (flushed, settled_deferred)
        })
        .await
        .warn_on_err("actor.flush_active_turn_join")
        .unwrap_or((false, false));

        if settled_deferred {
            self.pending_settlement_turn_id = None;
            self.event_tx
                .try_send(ActorEvent::WakeInbox)
                .log_trace_if_err("actor.wake_inbox_after_deferred_flush");
        }
        flushed
    }

    async fn flush_active_turn_bounded(&mut self, reason: &'static str) -> bool {
        self.terminal_flush_attempted = true;
        let budget = self.opts.settling_timeout.min(SHUTDOWN_FLUSH_BUDGET);
        match self.history_sink.flush_with_budget(budget).await {
            BoundedFlushOutcome::Clean | BoundedFlushOutcome::Flushed => {
                if let Some(turn_id) = self.pending_settlement_turn_id.take() {
                    let deps = Arc::clone(&self.deps);
                    let ws = self.opts.workspace_id.clone();
                    let sid = self.opts.session_id.clone();
                    if let Some(res) = tokio::task::spawn_blocking(move || {
                        deps.inbox.update_submission_stage(
                            &ws,
                            &sid,
                            &TurnId(turn_id),
                            SubmissionStage::Settled,
                        )
                    })
                    .await
                    .warn_on_err("actor.mark_settled_shutdown_join")
                    {
                        res.log_warn_if_err("actor.mark_settled_shutdown");
                    }
                }
                true
            }
            BoundedFlushOutcome::Failed(unsaved) => {
                lody_telemetry::tracing::error!(
                    workspace_id = %self.opts.workspace_id.0,
                    session_id = %self.opts.session_id.0,
                    turn_id = %unsaved.turn_id.0,
                    unflushed_bytes = unsaved.unflushed_bytes,
                    error = unsaved.last_error.as_deref().unwrap_or("unknown"),
                    reason,
                    "actor terminal history flush failed; leaving turn unsettled with unsaved buffer"
                );
                false
            }
            BoundedFlushOutcome::TimedOut(unsaved) => {
                lody_telemetry::tracing::error!(
                    workspace_id = %self.opts.workspace_id.0,
                    session_id = %self.opts.session_id.0,
                    turn_id = %unsaved.turn_id.0,
                    unflushed_bytes = unsaved.unflushed_bytes,
                    budget_ms = budget.as_millis() as u64,
                    reason,
                    "actor terminal history flush exceeded shutdown budget; leaving turn unsettled with unsaved buffer"
                );
                false
            }
        }
    }

    fn abort_pending_prepare(&mut self) {
        if let Some(abort) = self.prepare_abort.take() {
            abort.abort();
        }
    }

    fn has_pending_late_activity_timer(&self) -> bool {
        matches!(
            &self.state.phase,
            SessionPhase::Idle {
                retained_turn: Some(retained),
                ..
            } if retained.late_activity_until_ms.is_some()
        )
    }

    fn next_deadline_sleep(&self) -> Option<(u64, bool)> {
        let perm_dl = self.state.earliest_permission_deadline_ms();
        let cancel_dl = self.cancel_drain_deadline_ms;
        match (perm_dl, cancel_dl) {
            (Some(p), Some(c)) => {
                if c <= p {
                    Some((c, true))
                } else {
                    Some((p, false))
                }
            }
            (Some(p), None) => Some((p, false)),
            (None, Some(c)) => Some((c, true)),
            (None, None) => None,
        }
    }

    fn resolve_cancel_waiters_if_idle(&mut self) {
        if !self.state.is_busy() && !self.pending_cancel_replies.is_empty() {
            self.cancel_drain_deadline_ms = None;
            for (reply, outcome) in self.pending_cancel_replies.drain(..) {
                reply
                    .send(Ok(outcome))
                    .log_trace_opaque("actor.cancel_reply_send");
            }
        }
    }

    async fn run(mut self, cancel: CancellationToken) {
        let mut flush_interval = tokio::time::interval(STREAM_FLUSH_INTERVAL);
        flush_interval.set_missed_tick_behavior(MissedTickBehavior::Delay);
        flush_interval.tick().await;

        let mut presence_interval = tokio::time::interval(PRESENCE_RECONCILE_INTERVAL);
        presence_interval.set_missed_tick_behavior(MissedTickBehavior::Delay);
        presence_interval.tick().await;

        loop {
            if cancel.is_cancelled() {
                self.turn_cancel.cancel();
                self.abort_pending_prepare();
                self.process_event_loop(KernelEvent::ShutdownRequested)
                    .await;
                for (r, outcome) in self.pending_cancel_replies.drain(..) {
                    r.send(Ok(outcome))
                        .log_trace_opaque("actor.shutdown_cancel_reply");
                }
                break;
            }
            let dirty = self.has_dirty_turn();
            let late_timer = self.has_pending_late_activity_timer();
            let deadline = self.next_deadline_sleep();
            let now_ms = self.deps.clock.now_epoch_ms().as_u64();
            // Fire already-expired deadlines before entering the biased select! so
            // rapid control_rx polling (e.g. InspectActiveInvocation) cannot starve
            // Settling -> Idle or CancelDrainTimedOut transitions.
            if let Some((dl_ms, is_cancel_drain)) = deadline
                && now_ms >= dl_ms
            {
                self.handle_deadline(dl_ms, is_cancel_drain).await;
                self.resolve_cancel_waiters_if_idle();
                if self.state.is_archived() {
                    break;
                }
                continue;
            }
            let deadline_dur = deadline
                .map(|(dl, _)| Duration::from_millis(dl.saturating_sub(now_ms)))
                .unwrap_or(Duration::from_secs(86_400));

            tokio::select! {
                biased;
                _ = cancel.cancelled() => {
                    self.turn_cancel.cancel();
                    self.abort_pending_prepare();
                    self.process_event_loop(KernelEvent::ShutdownRequested).await;
                    let _flushed = self.flush_active_turn_bounded("cancel").await;
                    for (r, outcome) in self.pending_cancel_replies.drain(..) {
                        r.send(Ok(outcome)).log_trace_opaque("actor.shutdown_cancel_reply");
                    }
                    break;
                }
                ctrl = self.control_rx.recv() => {
                    match ctrl {
                        Some(cmd) => {
                            if self.handle_control(cmd).await {
                                break;
                            }
                        }
                        None => break,
                    }
                }
                ev = self.event_rx.recv() => {
                    match ev {
                        Some(actor_ev) => self.handle_actor_event(actor_ev).await,
                        None => break,
                    }
                }
                _ = tokio::time::sleep(deadline_dur), if deadline.is_some() => {
                    if let Some((dl_ms, is_cancel_drain)) = deadline {
                        self.handle_deadline(dl_ms, is_cancel_drain).await;
                    }
                }
                _ = flush_interval.tick(), if dirty || self.subagent_batcher.has_pending() => {
                    self.flush_active_turn().await;
                }
                _ = presence_interval.tick(), if late_timer => {
                    self.process_event_loop(KernelEvent::AdvanceClock {
                        now_ms: self.deps.clock.now_epoch_ms().as_u64(),
                    })
                    .await;
                    self.maybe_claim_from_durable_inbox().await;
                }
            }
            self.resolve_cancel_waiters_if_idle();
            if self.state.is_archived() {
                break;
            }
        }
        self.flush_active_turn().await;
        self.cleanup_resources().await;
        if self.state.is_archived() {
            self.notify_acp_session_archived().await;
            drop(self.worktree_lease.take());
            self.control_rx.close();
            while let Ok(cmd) = self.control_rx.try_recv() {
                if let ControlCommand::Archive { reply } = cmd {
                    reply
                        .send(Ok(()))
                        .log_trace_opaque("actor.drain_archive_reply_send");
                }
            }
        }
    }

    async fn handle_deadline(&mut self, dl_ms: u64, is_cancel_drain: bool) {
        if is_cancel_drain {
            self.cancel_drain_deadline_ms = None;
            if let SessionPhase::Running(ref running) = self.state.phase {
                let active_gen = running.generation;
                self.process_event_loop(KernelEvent::CancelDrainTimedOut {
                    generation: active_gen,
                })
                .await;
            }
        } else {
            let effective_now = dl_ms.max(self.deps.clock.now_epoch_ms().as_u64());
            self.process_event_loop(KernelEvent::AdvanceClock {
                now_ms: effective_now,
            })
            .await;
        }
        self.maybe_claim_from_durable_inbox().await;
    }

    async fn notify_acp_session_archived(&mut self) {
        if let Some((spec, native_sid)) = self.last_acp_archive_target.take() {
            let deps_for_arch = Arc::clone(&self.deps);
            if let Some(res) = tokio::task::spawn_blocking(move || {
                deps_for_arch
                    .acp
                    .set_session_archived(&spec, &native_sid, true)
            })
            .await
            .warn_on_err("actor.acp_archive_join")
            {
                res.log_debug_if_err("actor.acp_set_session_archived");
            }
        }
    }

    fn can_retry_prompt(&self, generation: Generation, failure: Option<&AcpFailure>) -> bool {
        !matches!(failure, Some(AcpFailure::SessionNotFound { .. }))
            && matches!(&self.state.phase, SessionPhase::Running(r) if r.generation == generation && r.can_retry_stale_acp_before_events(self.state.workspace_encrypted))
    }

    async fn handle_actor_event(&mut self, actor_ev: ActorEvent) {
        match actor_ev {
            ActorEvent::WakeInbox => {
                self.maybe_claim_from_durable_inbox().await;
            }
            ActorEvent::Kernel(ev) => {
                self.process_event_loop(ev).await;
                self.maybe_claim_from_durable_inbox().await;
            }
            ActorEvent::AcpPromptFailed {
                generation,
                message,
                failure,
            } => {
                self.last_acp_failure = failure.clone();
                let can_retry = self.can_retry_prompt(generation, failure.as_ref());
                let (_, events) = prompt_failure_kernel_events(
                    failure.as_ref(),
                    &message,
                    can_retry,
                    self.state.is_cancelling(),
                    generation,
                    &self.opts.workspace_id.0,
                    &self.opts.session_id.0,
                    "actor.acp_prompt_failed",
                );
                for ev in events {
                    self.process_event_loop(ev).await;
                }
                self.maybe_claim_from_durable_inbox().await;
            }
            ActorEvent::SubagentEvent { event } => {
                let ready = self.subagent_batcher.push(event);
                if !ready.is_empty() {
                    let now_ms = self.deps.clock.now_epoch_ms().as_u64();
                    for ev in ready {
                        self.history_sink
                            .apply_subagent_event(None, ev, now_ms)
                            .await;
                    }
                }
            }
            ActorEvent::PrepareCompleted {
                generation,
                adapter_id,
                mcp_selection_digest,
                spawn_spec,
                active_generation,
                exited,
                result,
            } => {
                self.prepare_abort = None;
                let expected = matches!(
                    &self.state.phase,
                    SessionPhase::Preparing { generation: g, .. } if *g == generation
                );
                if !expected {
                    if let Ok(stale_port) = result {
                        spawn_background_port_terminate(
                            Arc::from(stale_port),
                            "actor.terminate_stale_prepare_join",
                            "actor.terminate_stale_prepare",
                        );
                    }
                    return;
                }
                match result {
                    Ok(port) => {
                        self.next_agent_seq += 1;
                        let instance_id = format!("agent-{}", self.next_agent_seq);
                        let advertises_session_activity = port.advertises_session_activity();
                        let native_sid = port.acp_session_id().to_string();
                        self.last_acp_archive_target = Some((spawn_spec, native_sid));
                        let handle = WarmAgentHandle {
                            agent_instance_id: instance_id.clone(),
                            adapter_id,
                            mcp_selection_digest,
                            owner_user_id: self.state.default_requester_user_id.clone(),
                            advertises_session_activity,
                            reuse_policy: lody_kernel::WarmAgentReusePolicy::Reusable,
                        };
                        let relay_leases = self
                            .claimed_mcp_mounts
                            .as_ref()
                            .map(|(_, _, leases)| leases.clone())
                            .unwrap_or_default();
                        self.live_agent = Some(LiveAgentSlot {
                            instance_id,
                            active_generation,
                            prompt_in_flight: Arc::new(AtomicBool::new(false)),
                            exited,
                            port: Arc::from(port),
                            _mcp_relay_leases: relay_leases,
                        });
                        self.process_event_loop(KernelEvent::AgentPrepared {
                            generation,
                            agent: handle,
                        })
                        .await;
                    }
                    Err(err) => {
                        self.process_event_loop(KernelEvent::AgentPrepareFailed {
                            generation,
                            code: err.message,
                        })
                        .await;
                    }
                }
                self.maybe_claim_from_durable_inbox().await;
            }
            ActorEvent::SteerCompleted {
                generation,
                outcome,
                verdict,
                reply,
            } => {
                let applied_steer = if outcome == SteerOutcome::Applied {
                    match &self.state.phase {
                        SessionPhase::Running(r) if r.generation == generation => {
                            match &r.steer_flight {
                                SteerFlightState::WaitingVerdict { replacement } => {
                                    Some((r.invocation.turn_id.clone(), replacement.clone()))
                                }
                                SteerFlightState::None => None,
                            }
                        }
                        _ => None,
                    }
                } else {
                    None
                };

                if let Some((old_turn_id, _)) = &applied_steer {
                    {
                        let mut guard = self.active_turn.lock();
                        if let Some(buf) = &mut *guard
                            && buf.record.turn_id.0 == *old_turn_id
                            && buf.record.outcome.is_none()
                        {
                            buf.record.outcome = Some(TurnTerminalOutcome::Finished);
                            buf.mark_dirty();
                        }
                    }
                    if !self
                        .flush_active_turn_and_settle(
                            Some(old_turn_id),
                            "actor.steer_settle_replaced_turn",
                        )
                        .await
                    {
                        lody_telemetry::tracing::error!(
                            workspace_id = %self.opts.workspace_id.0,
                            session_id = %self.opts.session_id.0,
                            turn_id = %old_turn_id,
                            "actor.steer_replace history flush failed; leaving replaced turn unsettled"
                        );
                    }
                }

                self.process_event_loop(KernelEvent::SteerVerdictReceived {
                    generation,
                    outcome,
                })
                .await;

                if let Some((_, replacement)) = applied_steer
                    && self.admit_turn_record_with_stage(&replacement, true).await
                {
                    self.process_event_loop(KernelEvent::UserTurnBecameDurable {
                        turn_id: replacement.turn_id,
                    })
                    .await;
                }

                self.maybe_claim_from_durable_inbox().await;
                if let Some(tx) = reply {
                    tx.send(Ok(verdict))
                        .log_trace_opaque("actor.steer_reply_send");
                }
            }
        }
    }

    async fn maybe_claim_from_durable_inbox(&mut self) {
        let deps = Arc::clone(&self.deps);
        let ws = self.opts.workspace_id.clone();
        let sid = self.opts.session_id.clone();
        if let Some(Ok(ended_claims)) =
            tokio::task::spawn_blocking(move || deps.inbox.find_ended_active_claims(&ws, &sid))
                .await
                .warn_on_err("actor.find_ended_active_claims_join")
        {
            for tid in ended_claims {
                self.process_event_loop(KernelEvent::ReconcileEndedInboxClaim { turn_id: tid.0 })
                    .await;
            }
        }

        if !matches!(self.state.phase, SessionPhase::Idle { .. }) {
            return;
        }
        if self.has_dirty_turn() && !self.flush_active_turn().await {
            return;
        }
        enum ClaimStepOutcome {
            Archived,
            Empty,
            Claimed {
                admitted: Box<AdmittedTurnInput>,
                became_durable: bool,
            },
        }
        let deps = Arc::clone(&self.deps);
        let ws = self.opts.workspace_id.clone();
        let sid = self.opts.session_id.clone();
        let active_turn = Arc::clone(&self.active_turn);
        let Some(outcome) = tokio::task::spawn_blocking(move || {
            if deps
                .engine
                .read_session_meta(&ws, &sid)
                .ok()
                .flatten()
                .is_some_and(|m| m.deleted || m.status == lody_ports::SessionRunStatus::Archived)
            {
                return ClaimStepOutcome::Archived;
            }
            let Ok(Some(admitted)) = deps.inbox.claim_next_runnable(&ws, &sid) else {
                return ClaimStepOutcome::Empty;
            };
            let claimed_record = HistoryTurnRecord {
                turn_id: admitted.turn_id.clone(),
                author_user_id: Some(admitted.verified_requester.clone()),
                user_prompt: admitted.prompt_text.clone(),
                assistant_blocks: Vec::new(),
                outcome: None,
            };
            {
                let mut guard = active_turn.lock();
                *guard = Some(BufferedPortTurn::new(claimed_record.clone()));
            }
            let became_durable =
                match deps
                    .history
                    .is_user_turn_durable(&ws, &sid, &admitted.turn_id)
                {
                    Ok(true) => true,
                    Ok(false) => {
                        match deps.history.upsert_turn_record(&ws, &sid, &claimed_record) {
                            Ok(()) => true,
                            Err(err) => {
                                lody_telemetry::tracing::warn!(
                                    workspace_id = %ws.0,
                                    session_id = %sid.0,
                                    turn_id = %admitted.turn_id.0,
                                    error = %err,
                                    "actor.claim_upsert_turn_record"
                                );
                                false
                            }
                        }
                    }
                    Err(err) => {
                        lody_telemetry::tracing::warn!(
                            workspace_id = %ws.0,
                            session_id = %sid.0,
                            turn_id = %admitted.turn_id.0,
                            error = %err,
                            "actor.check_turn_durable"
                        );
                        false
                    }
                };
            ClaimStepOutcome::Claimed {
                admitted: Box::new(admitted),
                became_durable,
            }
        })
        .await
        .warn_on_err("actor.claim_next_runnable_join") else {
            return;
        };

        let admitted = match outcome {
            ClaimStepOutcome::Archived => {
                self.process_event_loop(KernelEvent::ArchiveRequested).await;
                return;
            }
            ClaimStepOutcome::Empty => return,
            ClaimStepOutcome::Claimed {
                admitted,
                became_durable,
            } => {
                let admitted = *admitted;
                self.turn_cancel = CancellationToken::new();
                if let Some(custom) = admitted.custom_acp.clone() {
                    self.opts.custom_acp = Some(custom);
                }
                if became_durable {
                    self.state
                        .durable_user_turn_ids
                        .insert(admitted.turn_id.0.clone());
                }
                admitted
            }
        };

        let source = match admitted.category {
            InboxCategory::Human => TurnSourceKind::Human,
            InboxCategory::DelegatedReceiptBatch => TurnSourceKind::DelegatedReceiptBatch,
            InboxCategory::Schedule => TurnSourceKind::Schedule,
            InboxCategory::Automation => TurnSourceKind::HostAutomation,
        };
        let effective_adapter_id = if admitted.adapter_id == "default" {
            if self.opts.custom_acp.is_some() {
                "custom".to_string()
            } else if !self.state.default_adapter_id.is_empty() {
                self.state.default_adapter_id.clone()
            } else {
                admitted.adapter_id
            }
        } else {
            admitted.adapter_id
        };
        let from_inbox = !matches!(
            source,
            TurnSourceKind::Human | TurnSourceKind::AgentDelegationChat
        );
        let input_cfg = crate::invocation_context::sanitize_admitted_turn_input_config(
            &admitted.mcp_server_ids,
        );
        crate::invocation_context::record_turn_input_config(
            &mut self.turn_input_configs,
            &admitted.turn_id.0,
            input_cfg,
        );
        let external_mcp = resolve_external_mcp_for_turn_with_leases(
            self.data_plane.clone(),
            &self.opts.workspace_id,
            &self.opts.session_id,
            admitted.mcp_server_ids,
            McpTurnContext {
                admission: Some(McpTurnAdmission {
                    engine: Arc::clone(&self.deps.engine),
                    was_encrypted: self.state.workspace_encrypted,
                    trust: self.mcp_workspace_trust.clone(),
                    turn_verified: admitted.signed_intent_verified,
                }),
                machine_account: self.deps.backend.as_ref().and_then(|backend| {
                    admitted.signed_intent_verified.then(|| McpMachineAccount {
                        machine: self.deps.machine_id.clone(),
                        requester: admitted.verified_requester.clone(),
                        backend: Arc::clone(backend),
                        clock: Arc::clone(&self.deps.clock),
                        data_dir: self.opts.data_dir.clone(),
                        http_relay: self.mcp_http_relay.clone(),
                    })
                }),
            },
        )
        .await;
        let mcp_selection_digest = external_mcp_digest(&external_mcp.mounts);
        self.claimed_mcp_mounts = Some((
            admitted.turn_id.0.clone(),
            external_mcp.mounts,
            external_mcp.relay_leases,
        ));
        let invocation = FrozenTurnInvocation {
            turn_id: admitted.turn_id.0,
            requester_user_id: admitted.verified_requester.0,
            prompt_text: admitted.prompt_text,
            source,
            adapter_id: effective_adapter_id,
            mcp_selection_digest,
            signed_intent_verified: admitted.signed_intent_verified,
            from_inbox,
        };
        self.process_event_loop(KernelEvent::SubmitInput { invocation })
            .await;
    }

    async fn handle_control(&mut self, cmd: ControlCommand) -> bool {
        match cmd {
            ControlCommand::Cancel {
                target_turn_id,
                subagent_task_id,
                cancel_id,
                pause_inbox,
                reply,
            } => {
                if let Some(task_id) = subagent_task_id {
                    let active_matches =
                        busy_turn_id_of_state(&self.state).is_some_and(|active_tid| {
                            target_turn_id
                                .as_deref()
                                .is_none_or(|req| turn_id_matches_target(active_tid, req))
                        });
                    if !active_matches {
                        reply
                            .send(Err(PortError::new(
                                PortErrorKind::Conflict,
                                "The parent turn is no longer active.",
                            )))
                            .log_trace_opaque("actor.cancel_subagent_inactive");
                        return false;
                    }
                    let port = self.live_agent.as_ref().map(|slot| Arc::clone(&slot.port));
                    tokio::spawn(async move {
                        let res = execute_subagent_cancel(port, task_id).await;
                        reply
                            .send(res)
                            .log_trace_opaque("actor.cancel_subagent_reply");
                    });
                    return false;
                }

                let marker = normalize_cancel_id_marker(cancel_id.as_deref());
                if let Some(m) = marker.as_deref()
                    && self.state.seen_cancel_markers.contains(m)
                {
                    reply
                        .send(Ok(CancelOutcome::default()))
                        .log_trace_opaque("actor.cancel_reply_dup");
                    return false;
                }

                let now_ms = self.deps.clock.now_epoch_ms().as_u64();
                self.state.last_observed_clock_ms = now_ms;
                if let Some(req_tid) = target_turn_id.as_deref() {
                    let is_busy_match =
                        self.state.is_busy() && self.state.cancel_target_matches(req_tid);
                    let is_live_out_of_turn_match = !self.state.is_busy()
                        && self.state.has_live_out_of_turn_work(now_ms)
                        && self.state.cancel_target_matches(req_tid);
                    if !is_busy_match && !is_live_out_of_turn_match {
                        if let Some(m) = marker {
                            self.state.seen_cancel_markers.insert(m);
                        }
                        let paused_inbox = if !self.state.is_busy()
                            && !self.state.is_archived()
                            && pause_inbox
                            && matches!(
                                &self.state.phase,
                                SessionPhase::Idle { retained_turn: Some(r), .. }
                                if turn_id_matches_target(&r.invocation.turn_id, req_tid)
                            ) {
                            self.state.inbox.paused = true;
                            let deps = Arc::clone(&self.deps);
                            let ws = self.opts.workspace_id.clone();
                            let sid = self.opts.session_id.clone();
                            if let Some(res) = tokio::task::spawn_blocking(move || {
                                deps.inbox.set_inbox_paused(&ws, &sid, true)
                            })
                            .await
                            .warn_on_err("actor.set_inbox_paused_join")
                            {
                                res.log_warn_if_err("actor.set_inbox_paused");
                            }
                            true
                        } else {
                            false
                        };
                        reply
                            .send(Ok(CancelOutcome {
                                applied: false,
                                paused_inbox,
                            }))
                            .log_trace_opaque("actor.cancel_reply_stale");
                        return false;
                    }
                }

                let should_interrupt =
                    self.state.is_busy() || self.state.has_live_out_of_turn_work(now_ms);
                if should_interrupt {
                    self.turn_cancel.cancel();
                    self.abort_pending_prepare();
                }
                if pause_inbox && !self.state.is_archived() {
                    let deps = Arc::clone(&self.deps);
                    let ws = self.opts.workspace_id.clone();
                    let sid = self.opts.session_id.clone();
                    if let Some(res) = tokio::task::spawn_blocking(move || {
                        deps.inbox.set_inbox_paused(&ws, &sid, true)
                    })
                    .await
                    .warn_on_err("actor.set_inbox_paused_join")
                    {
                        res.log_warn_if_err("actor.set_inbox_paused");
                    }
                }
                self.process_event_loop(KernelEvent::CancelRequested {
                    target_turn_id,
                    pause_inbox,
                    marker,
                })
                .await;
                self.flush_active_turn().await;
                let outcome = CancelOutcome {
                    applied: should_interrupt,
                    paused_inbox: pause_inbox && !self.state.is_archived(),
                };
                if self.state.is_busy() {
                    if matches!(self.state.phase, SessionPhase::Running(_))
                        && self.cancel_drain_deadline_ms.is_none()
                    {
                        let drain_ms = u64::try_from(self.opts.cancel_drain_timeout.as_millis())
                            .unwrap_or(DEFAULT_CANCEL_DRAIN_TIMEOUT_MS);
                        let now_ms = self.deps.clock.now_epoch_ms().as_u64();
                        self.cancel_drain_deadline_ms = Some(now_ms.saturating_add(drain_ms));
                    }
                    self.pending_cancel_replies.push((reply, outcome));
                } else {
                    self.maybe_claim_from_durable_inbox().await;
                    reply
                        .send(Ok(outcome))
                        .log_trace_opaque("actor.cancel_reply_send");
                }
                false
            }
            ControlCommand::ReplyPermission { decision, reply } => {
                self.tonbo_hold.mark_activity("permission-resolved");
                let turn_id = active_turn_id_of_state(&self.state)
                    .unwrap_or("")
                    .to_string();
                let now_ms = self.deps.clock.now_epoch_ms().as_u64();
                self.history_sink
                    .resolve_permission_outcome(
                        &turn_id,
                        "",
                        &decision.request_id,
                        None,
                        &[],
                        decision.selected_option_id.as_deref(),
                        decision.cancelled,
                        now_ms,
                    )
                    .await;
                self.process_event_loop(KernelEvent::UserRepliedPermission {
                    request_id: decision.request_id,
                    selected_option_id: decision.selected_option_id,
                    cancelled: decision.cancelled,
                })
                .await;
                reply
                    .send(())
                    .log_trace_opaque("actor.permission_reply_send");
                false
            }
            ControlCommand::Steer { invocation, reply } => {
                self.execute_steer(invocation, reply).await;
                false
            }
            ControlCommand::Archive { reply } => {
                self.turn_cancel.cancel();
                self.abort_pending_prepare();
                self.process_event_loop(KernelEvent::ArchiveRequested).await;
                self.flush_active_turn().await;
                self.cleanup_resources().await;
                self.notify_acp_session_archived().await;
                // Preserve worktree, ignored files, and session branch across archive (deferred
                // to grace-window GC like TS); drop only the in-memory lease holder.
                drop(self.worktree_lease.take());
                // Close control_rx before replying so `handle.is_closed()` is synchronously
                // true as soon as `handle.archive().await` returns.
                self.control_rx.close();
                reply
                    .send(Ok(()))
                    .log_trace_opaque("actor.archive_reply_send");
                true
            }
            ControlCommand::InspectPhase { reply } => {
                reply
                    .send(self.state.phase.clone())
                    .log_trace_opaque("actor.inspect_phase_send");
                false
            }
            ControlCommand::InspectStatus { now_ms, reply } => {
                let live_out_of_turn = self.state.has_live_out_of_turn_work(now_ms);
                reply
                    .send((self.state.phase.clone(), live_out_of_turn))
                    .log_trace_opaque("actor.inspect_status_send");
                false
            }
            ControlCommand::InspectWorkdir { reply } => {
                reply
                    .send(self.current_workdir())
                    .log_trace_opaque("actor.inspect_workdir_send");
                false
            }
            ControlCommand::InspectDrivingUser { reply } => {
                let uid = (!self.state.default_requester_user_id.is_empty())
                    .then(|| UserId(self.state.default_requester_user_id.clone()));
                reply
                    .send(uid)
                    .log_trace_opaque("actor.inspect_driving_user_send");
                false
            }
            ControlCommand::InspectInboxPaused { reply } => {
                reply
                    .send(self.state.inbox.paused)
                    .log_trace_opaque("actor.inspect_inbox_paused_send");
                false
            }
            ControlCommand::InspectActiveInvocation { reply } => {
                let ctx = if self.turn_cancel.is_cancelled() {
                    None
                } else {
                    let has_live_agent = self
                        .live_agent
                        .as_ref()
                        .is_some_and(|s| !s.exited.load(Ordering::SeqCst));
                    crate::invocation_context::extract_active_invocation_from_state(
                        &self.state,
                        has_live_agent,
                        &self.turn_input_configs,
                    )
                };
                reply
                    .send(ctx)
                    .log_trace_opaque("actor.inspect_active_invocation_send");
                false
            }
            ControlCommand::InspectLiveAgentPid { reply } => {
                let pid = self
                    .live_agent
                    .as_ref()
                    .filter(|s| !s.exited.load(Ordering::SeqCst))
                    .and_then(|s| s.port.process_id());
                reply
                    .send(pid)
                    .log_trace_opaque("actor.inspect_live_agent_pid_send");
                false
            }
            ControlCommand::Shutdown { reply } => {
                self.turn_cancel.cancel();
                self.abort_pending_prepare();
                self.process_event_loop(KernelEvent::ShutdownRequested)
                    .await;
                let _flushed = self.flush_active_turn_bounded("shutdown").await;
                self.cleanup_resources().await;
                for (r, outcome) in self.pending_cancel_replies.drain(..) {
                    r.send(Ok(outcome))
                        .log_trace_opaque("actor.shutdown_cancel_reply");
                }
                reply.send(()).log_trace_opaque("actor.shutdown_reply_send");
                true
            }
        }
    }

    fn step_with_trace(
        &mut self,
        event: KernelEvent,
        stage_label: &'static str,
    ) -> Vec<KernelAction> {
        let phase_before = self.state.phase.name();
        let turn_id_before = active_turn_id_of_state(&self.state).map(ToOwned::to_owned);
        let t0 = self.deps.clock.now_monotonic_ms().as_u64();
        let (_, actions) = step(&mut self.state, event);
        let phase_after = self.state.phase.name();
        let duration_ms = self
            .deps
            .clock
            .now_monotonic_ms()
            .as_u64()
            .saturating_sub(t0);
        trace_kernel_step(
            &self.opts.session_id.0,
            active_turn_id_of_state(&self.state).or(turn_id_before.as_deref()),
            phase_before,
            phase_after,
            stage_label,
            "ok",
            duration_ms,
        );
        self.sync_work_hold();
        actions
    }

    fn sync_work_hold(&mut self) {
        let sid = &self.opts.session_id.0;
        let desired = match &self.state.phase {
            SessionPhase::Preparing { invocation, .. }
            | SessionPhase::Settling { invocation, .. } => {
                Some(format!("turn:{sid}:{}", invocation.turn_id))
            }
            SessionPhase::Running(running) => running
                .pending_permissions
                .is_empty()
                .then(|| format!("turn:{sid}:{}", running.invocation.turn_id)),
            SessionPhase::Idle { .. } => self
                .state
                .has_live_out_of_turn_work(self.state.last_observed_clock_ms)
                .then(|| format!("out-of-turn:{sid}")),
            SessionPhase::Archived => None,
        };
        if self.active_work_hold_id == desired {
            return;
        }
        let prev = self.active_work_hold_id.take();
        if let Some(next) = desired {
            self.tonbo_hold.begin_work(next.clone());
            self.active_work_hold_id = Some(next);
        }
        if let Some(prev) = prev {
            self.tonbo_hold.end_work(&prev);
        }
    }

    async fn execute_steer(
        &mut self,
        invocation: FrozenTurnInvocation,
        reply: oneshot::Sender<PortResult<SteerVerdict>>,
    ) {
        let actions =
            self.step_with_trace(KernelEvent::RequestSteer { invocation }, "request_steer");

        let mut verdict = SteerVerdict::NotApplied;
        let mut follow_ups = VecDeque::new();
        let mut pending_reply = Some(reply);
        for action in actions {
            match action {
                KernelAction::SendAgentSteer {
                    generation,
                    prompt_text,
                    ..
                } => {
                    if let Some(slot) = &self.live_agent {
                        let port = Arc::clone(&slot.port);
                        let event_tx = self.event_tx.clone();
                        let reply_tx = pending_reply.take();
                        let session_id = self.opts.session_id.0.clone();
                        drop(self.spawner.spawn_cooperative(move |cancel| async move {
                            let steer_task =
                                tokio::task::spawn_blocking(move || port.steer(&prompt_text));
                            let res = tokio::select! {
                                biased;
                                _ = cancel.cancelled() => Ok(SteerVerdict::Unknown),
                                join_res = steer_task => match join_res {
                                    Ok(r) => r,
                                    Err(err) => {
                                        lody_telemetry::tracing::warn!(
                                            session_id = %session_id,
                                            error = %err,
                                            "actor.steer_join_failed"
                                        );
                                        Ok(SteerVerdict::Unknown)
                                    }
                                }
                            };
                            let (v, outcome) = match res {
                                Ok(SteerVerdict::Applied) => {
                                    (SteerVerdict::Applied, SteerOutcome::Applied)
                                }
                                Ok(SteerVerdict::NotApplied) => {
                                    (SteerVerdict::NotApplied, SteerOutcome::NotApplied)
                                }
                                Ok(SteerVerdict::Unknown) | Err(_) => {
                                    (SteerVerdict::Unknown, SteerOutcome::Unknown)
                                }
                            };
                            if let Err(tokio::sync::mpsc::error::SendError(
                                ActorEvent::SteerCompleted {
                                    verdict,
                                    reply: Some(tx),
                                    ..
                                },
                            )) = event_tx
                                .send(ActorEvent::SteerCompleted {
                                    generation,
                                    outcome,
                                    verdict: v,
                                    reply: reply_tx,
                                })
                                .await
                            {
                                tx.send(Ok(verdict))
                                    .log_trace_opaque("actor.steer_reply_send");
                            }
                        }));
                    } else {
                        verdict = SteerVerdict::NotApplied;
                        follow_ups.push_back(KernelEvent::SteerVerdictReceived {
                            generation,
                            outcome: SteerOutcome::NotApplied,
                        });
                    }
                }
                KernelAction::SteerRejected {
                    steer_turn_id,
                    reason,
                } => {
                    lody_telemetry::tracing::warn!(
                        session_id = %self.opts.session_id.0,
                        turn_id = %steer_turn_id,
                        reason = reason,
                        "steer rejected"
                    );
                    if let Some(tx) = pending_reply.take() {
                        tx.send(Err(PortError::new(PortErrorKind::Conflict, reason)))
                            .log_trace_opaque("actor.steer_reply_send");
                    }
                    return;
                }
                other => {
                    self.execute_single_action(other, &mut follow_ups).await;
                }
            }
        }
        while let Some(ev) = follow_ups.pop_front() {
            self.process_event_loop(ev).await;
        }
        if let Some(tx) = pending_reply {
            tx.send(Ok(verdict))
                .log_trace_opaque("actor.steer_reply_send");
        }
    }

    async fn process_event_loop(&mut self, initial: KernelEvent) {
        let mut queue = VecDeque::from([initial]);
        while let Some(event) = queue.pop_front() {
            if let KernelEvent::SubmitInput { invocation } = &event {
                let matches_active = self
                    .active_turn
                    .lock()
                    .as_ref()
                    .is_some_and(|b| b.record.turn_id.0 == invocation.turn_id);
                if !matches_active {
                    let _admitted = self.admit_turn_record(invocation).await;
                }
            }

            let is_cancel_or_stop = matches!(
                event,
                KernelEvent::CancelRequested { .. }
                    | KernelEvent::ArchiveRequested
                    | KernelEvent::ShutdownRequested
            );
            let prev_phase_was_preparing =
                matches!(self.state.phase, SessionPhase::Preparing { .. });
            let actions = self.step_with_trace(event, "kernel_event");

            if is_cancel_or_stop && (!actions.is_empty() || self.state.is_cancelling()) {
                self.turn_cancel.cancel();
            }

            if !prev_phase_was_preparing
                && let SessionPhase::Preparing { invocation, .. } = &self.state.phase
            {
                let matches_active = self
                    .active_turn
                    .lock()
                    .as_ref()
                    .is_some_and(|b| b.record.turn_id.0 == invocation.turn_id);
                if !matches_active {
                    let inv = invocation.clone();
                    let _admitted = self.admit_turn_record(&inv).await;
                }
            }

            for action in actions {
                self.execute_single_action(action, &mut queue).await;
            }
        }
    }

    async fn admit_turn_record(&mut self, invocation: &FrozenTurnInvocation) -> bool {
        self.admit_turn_record_with_stage(invocation, false).await
    }

    async fn admit_turn_record_with_stage(
        &mut self,
        invocation: &FrozenTurnInvocation,
        mark_submitted: bool,
    ) -> bool {
        if !matches!(self.state.phase, SessionPhase::Running(_)) {
            self.turn_cancel = CancellationToken::new();
        }
        let cat = match invocation.source {
            TurnSourceKind::DelegatedReceiptBatch => InboxCategory::DelegatedReceiptBatch,
            TurnSourceKind::Schedule => InboxCategory::Schedule,
            TurnSourceKind::HostAutomation => InboxCategory::Automation,
            _ => InboxCategory::Human,
        };
        let admitted = AdmittedTurnInput {
            mcp_server_ids: Vec::new(),
            workspace_id: self.opts.workspace_id.clone(),
            session_id: self.opts.session_id.clone(),
            turn_id: TurnId(invocation.turn_id.clone()),
            category: cat,
            verified_requester: UserId(invocation.requester_user_id.clone()),
            prompt_text: invocation.prompt_text.clone(),
            adapter_id: invocation.adapter_id.clone(),
            custom_acp: self.opts.custom_acp.clone(),
            signed_intent_verified: invocation.signed_intent_verified,
            signature_hex: None,
        };
        let rec = HistoryTurnRecord {
            turn_id: TurnId(invocation.turn_id.clone()),
            author_user_id: Some(UserId(invocation.requester_user_id.clone())),
            user_prompt: invocation.prompt_text.clone(),
            assistant_blocks: Vec::new(),
            outcome: None,
        };
        let deps = Arc::clone(&self.deps);
        let sink = Arc::clone(&self.history_sink);
        let active_turn = Arc::clone(&self.active_turn);
        let ws = self.opts.workspace_id.clone();
        let sid = self.opts.session_id.clone();
        let pending_turn_id = self.pending_settlement_turn_id.clone();
        let terminal_flush_attempted = self.terminal_flush_attempted;
        let turn_id_str = invocation.turn_id.clone();

        let Some((persisted, settled_deferred, clear_pending_settlement)) =
            tokio::task::spawn_blocking(move || {
                deps.inbox.admit_turn(&admitted).log_warn_if_err("actor.admit_turn");
                let mut settled_deferred = false;
                let mut clear_pending_settlement = false;
                let has_dirty = active_turn.lock().as_ref().is_some_and(|b| b.dirty);
                if has_dirty {
                    let flushed = if terminal_flush_attempted {
                        false
                    } else {
                        let ok = sink.flush_sync();
                        if ok && let Some(prev_tid) = pending_turn_id {
                            deps.inbox
                                .update_submission_stage(
                                    &ws,
                                    &sid,
                                    &TurnId(prev_tid),
                                    SubmissionStage::Settled,
                                )
                                .log_warn_if_err("actor.mark_settled_deferred");
                            settled_deferred = true;
                        }
                        ok
                    };
                    if !flushed {
                        if let Some(unsaved) = sink.unsaved_turn_summary() {
                            lody_telemetry::tracing::warn!(
                                workspace_id = %ws.0,
                                session_id = %sid.0,
                                previous_turn_id = %unsaved.turn_id.0,
                                next_turn_id = %turn_id_str,
                                unflushed_bytes = unsaved.unflushed_bytes,
                                error = unsaved.last_error.as_deref().unwrap_or("unknown"),
                                "actor.admit_turn_record replacing active turn while previous turn remains unsaved and unsettled"
                            );
                        }
                        clear_pending_settlement = true;
                    }
                }
                {
                    let mut guard = active_turn.lock();
                    *guard = Some(BufferedPortTurn::new(rec.clone()));
                }
                let persisted = match deps.history.upsert_turn_record(&ws, &sid, &rec) {
                    Ok(()) => true,
                    Err(err) => {
                        lody_telemetry::tracing::warn!(
                            workspace_id = %ws.0,
                            session_id = %sid.0,
                            turn_id = %turn_id_str,
                            error = %err,
                            "actor.upsert_turn_record"
                        );
                        matches!(
                            deps.history.is_user_turn_durable(
                                &ws,
                                &sid,
                                &TurnId(turn_id_str.clone()),
                            ),
                            Ok(true)
                        )
                    }
                };
                if persisted && mark_submitted {
                    deps.inbox
                        .update_submission_stage(
                            &ws,
                            &sid,
                            &TurnId(turn_id_str),
                            SubmissionStage::Submitted,
                        )
                        .log_warn_if_err("actor.steer_mark_submitted");
                }
                (persisted, settled_deferred, clear_pending_settlement)
            })
            .await
            .warn_on_err("actor.admit_turn_record_join")
        else {
            return false;
        };

        if settled_deferred {
            self.pending_settlement_turn_id = None;
            self.event_tx
                .try_send(ActorEvent::WakeInbox)
                .log_trace_if_err("actor.wake_inbox_after_deferred_flush");
        } else if clear_pending_settlement {
            self.pending_settlement_turn_id = None;
        }
        if persisted {
            self.state
                .durable_user_turn_ids
                .insert(invocation.turn_id.clone());
            if let SessionPhase::Preparing {
                invocation: prep_inv,
                user_turn_durable,
                ..
            } = &mut self.state.phase
                && prep_inv.turn_id == invocation.turn_id
            {
                *user_turn_durable = true;
            }
        }
        persisted
    }

    async fn execute_single_action(
        &mut self,
        action: KernelAction,
        follow_ups: &mut VecDeque<KernelEvent>,
    ) {
        match action {
            KernelAction::InputRejected { turn_id, outcome } => {
                lody_telemetry::tracing::warn!(
                    workspace_id = %self.opts.workspace_id.0,
                    session_id = %self.opts.session_id.0,
                    turn_id = %turn_id,
                    outcome = ?outcome,
                    "session input rejected"
                );
            }
            KernelAction::PrepareNewAgent {
                turn_id,
                adapter_id,
                mcp_selection_digest,
                generation,
            } => {
                self.abort_pending_prepare();
                let cwd = match self.ensure_working_directory() {
                    Ok(dir) => dir,
                    Err(err) => {
                        follow_ups.push_back(KernelEvent::AgentPrepareFailed {
                            generation,
                            code: err.message,
                        });
                        return;
                    }
                };
                let (command, args) = match &self.opts.custom_acp {
                    Some(custom) => (custom.command.clone(), custom.args.clone()),
                    None => (PathBuf::from(&adapter_id), Vec::new()),
                };
                let env = (self.deps.agent_env_builder)(&command);
                let external_mounts = self
                    .claimed_mcp_mounts
                    .as_ref()
                    .filter(|(id, _, _)| id == &turn_id)
                    .map_or(&[][..], |(_, mounts, _)| mounts.as_slice());
                let mcp_mounts = build_session_mcp_mounts(
                    &self.mcp_endpoint,
                    self.mcp_stdio_mount_builder.as_ref(),
                    &self.deps.machine_id,
                    &self.opts.workspace_id,
                    &self.opts.session_id,
                    &cwd,
                    external_mounts,
                );
                let spec = AcpSpawnSpec {
                    adapter_id: adapter_id.clone(),
                    command,
                    args,
                    cwd,
                    env,
                    mcp_mounts,
                    resume_session_id: None,
                    session_config: self.opts.session_config.clone(),
                };
                let spec_for_launch = spec.clone();
                let data_plane = self.data_plane.clone();
                let workspace = self.opts.workspace_id.clone();
                let custom = self.opts.custom_acp.is_some();
                let active_generation = Arc::new(AtomicU64::new(generation.0));
                let prompt_in_flight = Arc::new(AtomicBool::new(false));
                let exited = Arc::new(AtomicBool::new(false));
                let sink = Arc::new(ActorAcpSink {
                    event_tx: self.event_tx.clone(),
                    overflow: Arc::new(Mutex::new((std::collections::VecDeque::new(), false))),
                    active_generation: Arc::clone(&active_generation),
                    clock: Arc::clone(&self.deps.clock),
                    prompt_in_flight,
                    exited: Arc::clone(&exited),
                    spawner: self.spawner.clone(),
                });
                let sem = Arc::clone(&self.acp_start_semaphore);
                let deps = Arc::clone(&self.deps);
                let tx = self.event_tx.clone();
                let data_dir_opt = self.opts.data_dir.clone();
                let task = self.spawner.spawn_tracked(async move {
                    let permit = sem.acquire_owned().await;
                    let result = tokio::task::spawn_blocking(move || {
                        let _held_permit = permit;
                        let data_dir_for_launch = data_dir_opt.clone();
                        let (launch, profile, broker) = if custom {
                            (spec_for_launch, None, None)
                        } else {
                            resolve_local_agent(
                                &deps,
                                data_plane.as_deref(),
                                data_dir_for_launch.as_deref(),
                                &workspace,
                                spec_for_launch,
                            )?
                        };
                        let port = if let Some(ref p) = profile {
                            let mut lease = if p.uses_lease() {
                                Some(
                                    crate::managed_profile::process_lease::register_profile_process(
                                        p.profile_dir(),
                                        true,
                                        false,
                                        p.error_subject(),
                                    )?,
                                )
                            } else {
                                None
                            };
                            match deps.acp.launch_session(&launch, sink) {
                                Ok(port) => {
                                    Box::new(crate::managed_profile::LeasedAcpSessionPort::new(
                                        port, lease, broker,
                                    ))
                                        as Box<dyn AcpSessionPort>
                                }
                                Err(err) => {
                                    if let Some(ref mut l) = lease {
                                        l.abandon_before_spawn();
                                    }
                                    drop(broker);
                                    return Err(err);
                                }
                            }
                        } else {
                            deps.acp.launch_session(&launch, sink)?
                        };
                        Ok((port, launch))
                    })
                    .await
                    .unwrap_or_else(|e| {
                        Err(PortError::new(PortErrorKind::Internal, e.to_string()))
                    });
                    let (result, spec) = match result {
                        Ok((port, launch)) => (Ok(port), launch),
                        Err(err) => (Err(err), spec),
                    };
                    tx.send(ActorEvent::PrepareCompleted {
                        generation,
                        adapter_id,
                        mcp_selection_digest,
                        spawn_spec: spec,
                        active_generation,
                        exited,
                        result,
                    })
                    .await
                    .log_debug_if_err("actor.prepare_completed_send");
                });
                self.prepare_abort = Some(task.abort_handle());
            }
            KernelAction::ReuseWarmAgent {
                agent_instance_id,
                generation,
                ..
            } => {
                let advertises_session_activity = if let Some(slot) = &self.live_agent {
                    slot.active_generation.store(generation.0, Ordering::SeqCst);
                    slot.port.advertises_session_activity()
                } else {
                    false
                };
                let handle = WarmAgentHandle {
                    agent_instance_id,
                    adapter_id: self.state.default_adapter_id.clone(),
                    mcp_selection_digest: self.state.default_mcp_selection_digest.clone(),
                    owner_user_id: self.state.default_requester_user_id.clone(),
                    advertises_session_activity,
                    reuse_policy: lody_kernel::WarmAgentReusePolicy::Reusable,
                };
                follow_ups.push_back(KernelEvent::AgentPrepared {
                    generation,
                    agent: handle,
                });
            }
            KernelAction::RetireAgent { agent_instance_id } => {
                if self
                    .live_agent
                    .as_ref()
                    .is_some_and(|slot| slot.instance_id == agent_instance_id)
                    && let Some(slot) = self.live_agent.take()
                {
                    terminate_port_blocking(
                        slot.port,
                        "actor.retire_agent_terminate_join",
                        "actor.retire_agent_terminate",
                    )
                    .await;
                }
            }
            KernelAction::DetachAgentBackgroundCleanup { agent_instance_id } => {
                if self
                    .live_agent
                    .as_ref()
                    .is_some_and(|slot| slot.instance_id == agent_instance_id)
                    && let Some(slot) = self.live_agent.take()
                {
                    slot.active_generation.store(0, Ordering::SeqCst);
                    spawn_background_port_terminate(
                        slot.port,
                        "actor.detach_agent_terminate_join",
                        "actor.detach_agent_terminate",
                    );
                }
            }
            KernelAction::PublishRunningPresence { reason } => {
                lody_telemetry::tracing::debug!(
                    workspace_id = %self.opts.workspace_id.0,
                    session_id = %self.opts.session_id.0,
                    reason = ?reason,
                    "actor.publish_running_presence"
                );
                let turn_id = active_turn_id_of_state(&self.state)
                    .unwrap_or("")
                    .to_string();
                self.history_sink
                    .mark_turn_processing(&turn_id, "", 0, "", None)
                    .await;
            }
            KernelAction::ClearRunningPresence => {
                self.history_sink
                    .set_idle_meta_and_presence(self.deps.clock.now_epoch_ms().as_u64(), false)
                    .await;
            }
            KernelAction::StartAgentPrompt {
                turn_id,
                prompt_text,
                generation,
            } => {
                let span =
                    session_turn_span(&self.opts.workspace_id.0, &self.opts.session_id.0, &turn_id);
                span.in_scope(|| {
                    emit_parity_event(&ParityTraceEvent::TurnAdmitted {
                        workspace_id: self.opts.workspace_id.0.clone(),
                        session_id: self.opts.session_id.0.clone(),
                        turn_id: turn_id.clone(),
                    });
                });
                let deps = Arc::clone(&self.deps);
                let ws = self.opts.workspace_id.clone();
                let sid = self.opts.session_id.clone();
                let tid = TurnId(turn_id);
                if let Some(res) = tokio::task::spawn_blocking(move || {
                    deps.inbox
                        .update_submission_stage(&ws, &sid, &tid, SubmissionStage::Submitted)
                })
                .await
                .warn_on_err("actor.mark_submitted_join")
                {
                    res.log_warn_if_err("actor.mark_submitted");
                }
                if let Some(slot) = &self.live_agent {
                    slot.prompt_in_flight.store(true, Ordering::SeqCst);
                    if let Err(err) = slot.port.send_prompt(&prompt_text) {
                        slot.prompt_in_flight.store(false, Ordering::SeqCst);
                        self.last_acp_failure = err.acp_failure().cloned();
                        let can_retry = self.can_retry_prompt(generation, err.acp_failure());
                        let (_, events) = prompt_failure_kernel_events(
                            err.acp_failure(),
                            &err.message,
                            can_retry,
                            self.state.is_cancelling(),
                            generation,
                            &self.opts.workspace_id.0,
                            &self.opts.session_id.0,
                            "actor.send_prompt_failed",
                        );
                        follow_ups.extend(events);
                    }
                }
            }
            act @ (KernelAction::AppendAssistantOutput { .. }
            | KernelAction::AppendAssistantThought { .. }
            | KernelAction::RecordToolStatus { .. }
            | KernelAction::RecordToolCallDetail { .. }
            | KernelAction::RecordPlanUpdate { .. }
            | KernelAction::PersistSessionRuntimeConfig { .. }) => {
                let now_ms = self.deps.clock.now_epoch_ms().as_u64();
                drop(execute_shared_sink_action(self.history_sink.as_ref(), "", now_ms, act).await);
            }
            KernelAction::PublishPermissionPrompt {
                turn_id,
                request_id,
                tool_call_id,
                deadline_ms: _,
            } => {
                emit_parity_event(&ParityTraceEvent::PermissionRequested {
                    workspace_id: self.opts.workspace_id.0.clone(),
                    session_id: self.opts.session_id.0.clone(),
                    request_id: request_id.clone(),
                });
                let now_ms = self.deps.clock.now_epoch_ms().as_u64();
                self.pending_perm_tool_calls
                    .insert(request_id.clone(), tool_call_id.clone());
                self.history_sink
                    .publish_permission_prompt(
                        &turn_id,
                        "",
                        PermissionPromptInput {
                            request_id,
                            tool_call_id,
                            title: None,
                            options: Vec::new(),
                            meta: None,
                            now_ms,
                        },
                    )
                    .await;
            }
            KernelAction::ForwardPermissionReply {
                request_id,
                selected_option_id,
                cancelled,
                ..
            } => {
                emit_parity_event(&ParityTraceEvent::PermissionResolved {
                    workspace_id: self.opts.workspace_id.0.clone(),
                    session_id: self.opts.session_id.0.clone(),
                    request_id: request_id.clone(),
                    option_id: selected_option_id
                        .clone()
                        .unwrap_or_else(|| "cancelled".to_string()),
                });
                drop(self.pending_perm_tool_calls.remove(&request_id));
                if let Some(slot) = &self.live_agent {
                    slot.port
                        .reply_permission(&PermissionDecision {
                            request_id,
                            selected_option_id,
                            cancelled,
                            notes: None,
                            meta: None,
                        })
                        .log_warn_if_err("actor.reply_permission");
                }
            }
            KernelAction::CancelPendingPermission {
                turn_id,
                request_id,
                ..
            } => {
                let now_ms = self.deps.clock.now_epoch_ms().as_u64();
                let tc_id = self.pending_perm_tool_calls.remove(&request_id);
                self.history_sink
                    .resolve_permission_outcome(
                        &turn_id,
                        "",
                        &request_id,
                        tc_id.as_deref(),
                        &[],
                        None,
                        true,
                        now_ms,
                    )
                    .await;
                emit_parity_event(&ParityTraceEvent::PermissionResolved {
                    workspace_id: self.opts.workspace_id.0.clone(),
                    session_id: self.opts.session_id.0.clone(),
                    request_id: request_id.clone(),
                    option_id: "cancelled".to_string(),
                });
                if let Some(slot) = &self.live_agent {
                    slot.port
                        .reply_permission(&PermissionDecision {
                            request_id,
                            selected_option_id: None,
                            cancelled: true,
                            notes: None,
                            meta: None,
                        })
                        .log_warn_if_err("actor.cancel_pending_permission");
                }
            }
            KernelAction::InterruptAgent { .. } => {
                if let Some(slot) = &self.live_agent {
                    slot.port
                        .cancel_turn()
                        .log_debug_if_err("actor.interrupt_agent");
                }
            }
            KernelAction::PersistEarlyCancelOutcome { turn_id, .. } => {
                self.history_sink
                    .persist_user_turn_outcome(&turn_id, "canceled", false)
                    .await;
            }
            KernelAction::BeginSettling {
                turn_id,
                generation,
                reason,
                outcome,
                mut finalization_ctx,
            } => {
                self.cancel_drain_deadline_ms = None;
                finalization_ctx.has_worktree_or_project = self.current_workdir().is_some();

                let workdir = self.current_workdir();
                let diff_scope = match &self.worktree_lease {
                    Some(lease) => DiffCaptureScope::WorktreeBranch {
                        base_branch: lease
                            .base_branch
                            .clone()
                            .or_else(|| self.opts.base_branch.clone()),
                    },
                    None => DiffCaptureScope::UncommittedOnly,
                };
                let (error_text, error_failure) = match &reason {
                    TurnTerminalReason::AgentFailed { code } => {
                        (Some(code.clone()), self.last_acp_failure.take())
                    }
                    _ => {
                        self.last_acp_failure = None;
                        (None, None)
                    }
                };
                let budgets = FinalizationStageBudgets {
                    diff_capture: self.opts.settling_timeout,
                    drain_acp: self.opts.cancel_drain_timeout,
                    ..Default::default()
                };

                let has_native_bg = finalization_ctx.has_native_background_work;
                let sink_ref: &dyn SessionHistorySink = self.history_sink.as_ref();
                drop(
                    run_finalization_pipeline(
                        FinalizationRunnerInput {
                            workspace_id: &self.opts.workspace_id,
                            session_id: &self.opts.session_id.0,
                            turn_id: &turn_id,
                            assistant_id: "",
                            outcome,
                            reason: &reason,
                            finalization_ctx,
                            error_text,
                            error_failure,
                            workdir,
                            diff_scope,
                            diff_store: &self.deps.diff_store,
                            clock: &self.deps.clock,
                            sink: sink_ref,
                            cancel_signal: Some(&self.turn_cancel),
                            phase_before: "settling",
                            phase_after: "idle",
                            budgets,
                        },
                        FinalizationHooks::default(),
                    )
                    .await,
                );
                if !self.state.is_archived()
                    && let Some(diff_stats) = &self.diff_stats
                {
                    diff_stats.schedule_for_session_turn(
                        &self.opts.workspace_id,
                        &self.opts.session_id.0,
                    );
                }
                if has_native_bg && outcome == TurnOutcome::Completed {
                    self.pending_native_work = true;
                }
                follow_ups.push_back(KernelEvent::SettlingCompleted { generation });
            }
            KernelAction::FinalizeTurn { turn_id, .. } => {
                if self
                    .flush_active_turn_and_settle(Some(&turn_id), "actor.mark_settled")
                    .await
                {
                    self.pending_settlement_turn_id = None;
                } else {
                    self.pending_settlement_turn_id = Some(turn_id.clone());
                    let unsaved = self.history_sink.unsaved_turn_summary();
                    lody_telemetry::tracing::error!(
                        workspace_id = %self.opts.workspace_id.0,
                        session_id = %self.opts.session_id.0,
                        turn_id = %turn_id,
                        unflushed_bytes = unsaved.as_ref().map_or(0, |u| u.unflushed_bytes),
                        error = unsaved
                            .as_ref()
                            .and_then(|u| u.last_error.as_deref())
                            .unwrap_or("unknown"),
                        "actor.finalize_turn history flush failed; deferring inbox settlement and preserving dirty buffer"
                    );
                }
                if let Some(wake) = &self.opts.supervisor_wake {
                    wake.notify_one();
                }
            }
            KernelAction::CompleteNativeBackgroundWork {
                turn_id,
                interrupted,
            } => {
                if std::mem::take(&mut self.pending_native_work) && interrupted {
                    self.history_sink
                            .record_chat_failed_notice(
                                &turn_id,
                                "",
                                &format!("native-work-interrupted-{turn_id}"),
                                "native_work_interrupted",
                                "Background agent work ended before returning to idle; result is unknown.",
                                None,
                            )
                            .await;
                }
            }
            KernelAction::SendAgentSteer { .. }
            | KernelAction::SteerRejected { .. }
            | KernelAction::ChildSessionAdmitted { .. }
            | KernelAction::ChildSessionRejected { .. } => {}
        }
    }

    fn ensure_working_directory(&mut self) -> PortResult<PathBuf> {
        if let Some(lease) = &self.worktree_lease {
            return Ok(lease.worktree_path.clone());
        }
        if self.opts.use_worktree
            && let (Some(pid), Some(root)) = (&self.opts.local_project_id, &self.opts.project_root)
        {
            let restore_branch_name = self.data_plane.as_ref().and_then(|dp| {
                dp.read_session_meta_entry(&self.opts.workspace_id, &self.opts.session_id.0)
                    .ok()
                    .flatten()
                    .and_then(|meta| meta.branch_name)
            });
            let lease = self.deps.worktree.acquire_or_restore_worktree(
                pid,
                root,
                &self.opts.session_id,
                self.opts.base_branch.as_deref(),
                restore_branch_name.as_deref(),
            )?;
            let path = lease.worktree_path.clone();
            self.worktree_lease = Some(lease);
            return Ok(path);
        }
        Ok(self
            .opts
            .project_root
            .clone()
            .unwrap_or_else(|| self.deps.default_cwd.clone()))
    }

    fn current_workdir(&self) -> Option<PathBuf> {
        self.worktree_lease
            .as_ref()
            .map(|l| l.worktree_path.clone())
            .or_else(|| self.opts.project_root.clone())
    }

    async fn cleanup_resources(&mut self) {
        if let Some(id) = self.active_work_hold_id.take() {
            self.tonbo_hold.end_work(&id);
        }
        self.abort_pending_prepare();
        if let Some(slot) = self.live_agent.take() {
            terminate_port_blocking(
                slot.port,
                "actor.cleanup_terminate_join",
                "actor.cleanup_terminate",
            )
            .await;
        }
    }
}

impl Drop for SessionActor {
    fn drop(&mut self) {
        if let Some(id) = self.active_work_hold_id.take() {
            self.tonbo_hold.end_work(&id);
        }
        self.abort_pending_prepare();
        if let Some(slot) = self.live_agent.take() {
            spawn_background_port_terminate(
                slot.port,
                "actor.drop_terminate_join",
                "actor.drop_terminate",
            );
        }
    }
}

fn resolve_local_agent(
    deps: &DaemonDependencies,
    data_plane: Option<&dyn DataPlaneSyncPort>,
    data_dir: Option<&std::path::Path>,
    workspace: &WorkspaceId,
    spec: AcpSpawnSpec,
) -> PortResult<(
    AcpSpawnSpec,
    Option<crate::managed_profile::ResolvedManagedProfile>,
    Option<crate::managed_profile::codex_broker::CodexCredentialBroker>,
)> {
    let (agent, id) = if let Some(binding) = spec.adapter_id.strip_prefix("builtin:") {
        binding.split_once(':').unwrap_or((binding, ""))
    } else if deps.artifacts.is_builtin(&spec.adapter_id) {
        (spec.adapter_id.as_str(), "")
    } else {
        return Ok((spec, None, None));
    };
    let (mut cfg, raw_opt) = if id.is_empty() {
        (
            crate::parse_agent_config_record(
                &spec.adapter_id,
                &serde_json::json!({"cliType":"builtin", "agentType":agent}),
            ),
            None,
        )
    } else {
        let raw = data_plane
            .ok_or_else(|| {
                PortError::new(
                    PortErrorKind::Unavailable,
                    "Agent configuration store unavailable",
                )
            })?
            .read_agent_config(workspace, &deps.machine_id.0, id)?
            .ok_or_else(|| {
                PortError::new(
                    PortErrorKind::NotFound,
                    "Saved agent configuration not found on this machine",
                )
            })?;
        (crate::parse_agent_config_record(id, &raw), Some(raw))
    };
    if cfg.cli_type != "builtin"
        || (!agent.is_empty() && cfg.agent_type != agent)
        || !deps.artifacts.is_builtin(&cfg.agent_type)
    {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "Built-in agent does not match the saved configuration",
        ));
    }
    let (resolved_profile, broker) = if let Some(ref raw) = raw_opt {
        let binding = crate::managed_profile::parse_provider_account_binding(raw)?;
        if let Some(dir) = crate::managed_profile::resolve_profile_data_dir(data_dir) {
            let resolved = crate::managed_profile::resolve_profile_for_provider(
                &dir,
                &workspace.0,
                &deps.machine_id.0,
                &cfg,
                &binding,
                false,
            )?;
            let mut broker = None;
            if let Some(ref p) = resolved {
                if let crate::managed_profile::ResolvedManagedProfile::AgentOauth(agent) = p
                    && agent.agent_type == "claude"
                    && let Some(host_home) = lody_env::home_dir()
                {
                    crate::managed_profile::sync_claude_shared_assets(agent, &host_home);
                }
                if let crate::managed_profile::ResolvedManagedProfile::Codex(codex) = p
                    && let crate::managed_profile::codex_store::CodexAuthProfileSpec::ApiKey {
                        ref base_url,
                        ..
                    } = codex.profile
                {
                    let api_key =
                        crate::managed_profile::codex_store::CodexProfileStore::from_data_dir(&dir)
                            .api_key(codex)?;
                    broker = Some(
                        crate::managed_profile::codex_broker::CodexCredentialBroker::start(
                            base_url, &api_key,
                        )?,
                    );
                }
                p.apply_config_env(
                    &mut cfg.env,
                    broker.as_ref().map(|b| b.base_url.as_str()),
                    broker.as_ref().map(|b| b.capability.as_str()),
                );
            }
            (resolved, broker)
        } else if binding.account_profile.is_some() || binding.codex_auth.is_some() {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "Managed account profile data directory unavailable",
            ));
        } else {
            (None, None)
        }
    } else {
        (None, None)
    };
    let mut launch = deps
        .artifacts
        .resolve_acp_launch_spec(&cfg, &spec.cwd, spec.mcp_mounts)?;
    let env = (deps.agent_env_builder)(&launch.command);
    launch.env = crate::acp_helpers::merge_agent_spawn_env(&cfg, env, launch.env);
    if let Some(ref profile) = resolved_profile {
        launch.env = crate::managed_profile::prepare_managed_profile_env(
            profile,
            &launch.env,
            broker.as_ref().map(|b| b.base_url.as_str()),
            broker.as_ref().map(|b| b.capability.as_str()),
        );
    }
    launch.session_config = spec.session_config;
    Ok((launch, resolved_profile, broker))
}

#[cfg(test)]
mod elicitation_deadline_tests {
    use super::*;
    use crate::session_history_sink::{LoroHistorySink, SessionHistorySink};
    use lody_ports::{
        DataPlaneDelta, DataPlaneRoom, DataPlaneSyncResult, LoroSessionDocMutation, VirtualClock,
    };
    use serde_json::json;

    #[derive(Default)]
    struct CapturingDp {
        mutations: Mutex<Vec<LoroSessionDocMutation>>,
    }

    impl DataPlaneSyncPort for CapturingDp {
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
        fn mutate_loro_session_doc(
            &self,
            _: &WorkspaceId,
            _: &str,
            _: bool,
            mutation: &LoroSessionDocMutation,
        ) -> PortResult<Option<String>> {
            self.mutations.lock().push(mutation.clone());
            Ok(Some("ok".to_owned()))
        }
    }

    #[tokio::test]
    async fn stored_elicitation_history_item_has_absolute_deadline_matching_kernel() {
        let now_ms = 1_700_000_000_500u64;
        let expected_epoch_sec = (now_ms + 120_000) / 1_000;
        let expected_deadline_ms = expected_epoch_sec * 1_000;

        let mut meta = Some(json!({
            "lody": { "elicitation": { "version": 1, "questions": [], "autoResolveAfterSeconds": 120 } },
            "ai.lody/elicitation": { "version": 1, "questions": [] },
            "codex": { "requestUserInput": { "version": 1, "questions": [] } }
        }));
        materialize_elicitation_deadline(meta.as_mut(), now_ms);
        let kernel_deadline = extract_auto_resolve_at_ms(&[], meta.as_ref(), now_ms);
        assert_eq!(kernel_deadline, Some(expected_deadline_ms));

        let dp_raw = Arc::new(CapturingDp::default());
        let sink = LoroHistorySink {
            data_plane: Arc::clone(&dp_raw) as Arc<dyn DataPlaneSyncPort>,
            push_sink: Arc::new(RwLock::new(None)),
            roost_mutated: Arc::new(RwLock::new(None)),
            clock: Arc::new(VirtualClock::new(now_ms)),
            workspace_id: WorkspaceId("ws-1".to_owned()),
            session_id: "s-1".to_owned(),
            is_roost: false,
            writer: None,
            unconfirmed_write_error: Arc::new(Mutex::new(None)),
            pending_tool_details: Default::default(),
            worktree: None,
            data_dir: None,
        };
        sink.publish_permission_prompt(
            "t-1",
            "a-1",
            PermissionPromptInput {
                request_id: "req-1".to_owned(),
                tool_call_id: "tc-1".to_owned(),
                title: Some("Pick".to_owned()),
                options: vec![json!({ "optionId": "answer", "kind": "allow_once" })],
                meta,
                now_ms,
            },
        )
        .await;

        let mutations = dp_raw.mutations.lock();
        let stored_pr = mutations
            .iter()
            .find_map(|m| match m {
                LoroSessionDocMutation::UpsertAssistantToolCall {
                    permission_request: Some(pr),
                    ..
                } => Some(pr),
                _ => None,
            })
            .expect("stored permissionRequest mutation");
        let stored_meta = &stored_pr["_meta"];
        assert_eq!(
            stored_meta["lody"]["elicitation"]["autoResolveAtEpochSeconds"],
            expected_epoch_sec
        );
        assert_eq!(
            stored_meta["ai.lody/elicitation"]["autoResolveAtEpochSeconds"],
            expected_epoch_sec
        );
        assert_eq!(
            stored_meta["codex"]["requestUserInput"]["autoResolveAt"],
            expected_deadline_ms
        );
        assert!(
            stored_meta["lody"]["elicitation"]
                .get("autoResolveAfterSeconds")
                .is_none()
        );
    }
}
