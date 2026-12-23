//! Stdout JSON-RPC reader loop dispatching responses, notifications, and inbound requests.

use super::process::SignalOnDrop;
use super::router::route_session_update;
use super::rpc::{
    JSONRPC_INVALID_PARAMS_CODE, JSONRPC_INVALID_REQUEST_CODE, JSONRPC_UNAVAILABLE_CODE,
    RpcChannel, RpcId, SteerWaiter,
};
use super::terminal::{TerminalRpcError, terminate_pid_tree};
use super::{ConnEffect, ConnEvent, ConnPhase, classify_prompt_rpc_error, execute_effects};
use crate::extensions::{normalize_lody_extension_method, parse_session_activity_update};
use lody_ports::{AcpFailure, AcpInboundEvent, AcpProtocolVersion, SteerVerdict};
use lody_telemetry::ResultObserveExt as _;
use serde_json::{Value, json};
use std::io::{BufRead, BufReader};
use std::process::ChildStdout;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, mpsc};
use std::thread::{self, JoinHandle};
use std::time::Duration;

const LIVENESS_WATCHDOG_INTERVAL: Duration = Duration::from_millis(25);
pub(crate) const MAX_ACP_STDOUT_LINE_BYTES: usize = 32 * 1024 * 1024;
const MAX_INBOUND_RPC_WORKERS: usize = 8;
const MAX_INBOUND_RPC_QUEUE: usize = 128;

type InboundRpcTask = Box<dyn FnOnce() + Send + 'static>;

/// Bounded worker pool for blocking inbound ACP requests (`terminal/create`,
/// `terminal/kill`, `terminal/release`, `mcp/message`, `elicitation/create`).
/// Caps both queued tasks and OS thread count per session, draining cleanly when dropped.
pub(crate) struct InboundRpcPool {
    tx: mpsc::SyncSender<InboundRpcTask>,
    rx: Arc<parking_lot::Mutex<mpsc::Receiver<InboundRpcTask>>>,
    active_workers: Arc<AtomicUsize>,
    idle_workers: Arc<AtomicUsize>,
}

impl InboundRpcPool {
    pub(crate) fn new() -> Self {
        let (tx, rx) = mpsc::sync_channel(MAX_INBOUND_RPC_QUEUE);
        Self {
            tx,
            rx: Arc::new(parking_lot::Mutex::new(rx)),
            active_workers: Arc::new(AtomicUsize::new(0)),
            idle_workers: Arc::new(AtomicUsize::new(0)),
        }
    }

    pub(crate) fn dispatch<F>(&self, task: F) -> Result<(), &'static str>
    where
        F: FnOnce() + Send + 'static,
    {
        if self.idle_workers.load(Ordering::Acquire) == 0
            && Self::try_claim_worker_slot(&self.active_workers)
        {
            let rx = Arc::clone(&self.rx);
            let active = Arc::clone(&self.active_workers);
            let idle = Arc::clone(&self.idle_workers);
            if let Err(err) = thread::Builder::new()
                .name("acp-inbound-rpc".to_string())
                .spawn(move || {
                    struct WorkerActiveGuard(Arc<AtomicUsize>);
                    impl Drop for WorkerActiveGuard {
                        fn drop(&mut self) {
                            self.0.fetch_sub(1, Ordering::AcqRel);
                        }
                    }
                    let _active_guard = WorkerActiveGuard(active);
                    loop {
                        idle.fetch_add(1, Ordering::AcqRel);
                        let next = {
                            let guard = rx.lock();
                            guard.recv()
                        };
                        idle.fetch_sub(1, Ordering::AcqRel);
                        match next {
                            Ok(job) => job(),
                            Err(_) => break,
                        }
                    }
                })
            {
                let remaining = self.active_workers.fetch_sub(1, Ordering::AcqRel) - 1;
                lody_telemetry::tracing::warn!(
                    error = %err,
                    active_workers = remaining,
                    "failed to spawn acp inbound rpc worker thread"
                );
                if remaining == 0 {
                    return Err("Inbound RPC worker pool unavailable");
                }
            }
        }

        match self.tx.try_send(Box::new(task)) {
            Ok(()) => Ok(()),
            Err(mpsc::TrySendError::Full(_)) => Err("Inbound RPC worker pool is saturated"),
            Err(mpsc::TrySendError::Disconnected(_)) => Err("Inbound RPC worker pool is closed"),
        }
    }

    fn try_claim_worker_slot(active_workers: &AtomicUsize) -> bool {
        let mut count = active_workers.load(Ordering::Acquire);
        while count < MAX_INBOUND_RPC_WORKERS {
            match active_workers.compare_exchange_weak(
                count,
                count + 1,
                Ordering::AcqRel,
                Ordering::Acquire,
            ) {
                Ok(_) => return true,
                Err(observed) => count = observed,
            }
        }
        false
    }

    #[cfg(test)]
    pub(crate) fn active_worker_count(&self) -> usize {
        self.active_workers.load(Ordering::Acquire)
    }
}

pub(crate) enum BoundedLine {
    Line(Vec<u8>),
    Oversized,
    Eof,
}

/// Reads a single `\n`-terminated line up to `max_bytes` without unbounded allocation.
pub(crate) fn read_bounded_line<R: BufRead>(
    reader: &mut R,
    max_bytes: usize,
) -> std::io::Result<BoundedLine> {
    let mut buf = Vec::new();
    let mut discarding = false;
    loop {
        let avail = match reader.fill_buf() {
            Ok(b) => b,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e),
        };
        if avail.is_empty() {
            if discarding {
                return Ok(BoundedLine::Oversized);
            }
            if buf.is_empty() {
                return Ok(BoundedLine::Eof);
            }
            return Ok(BoundedLine::Line(buf));
        }
        if let Some(pos) = avail.iter().position(|&b| b == b'\n') {
            if discarding {
                reader.consume(pos + 1);
                return Ok(BoundedLine::Oversized);
            }
            if buf.len().saturating_add(pos + 1) > max_bytes {
                reader.consume(pos + 1);
                return Ok(BoundedLine::Oversized);
            }
            buf.extend_from_slice(&avail[..=pos]);
            reader.consume(pos + 1);
            return Ok(BoundedLine::Line(buf));
        }
        let len = avail.len();
        if !discarding {
            if buf.len().saturating_add(len) > max_bytes {
                buf.clear();
                buf.shrink_to_fit();
                discarding = true;
            } else {
                buf.extend_from_slice(avail);
            }
        }
        reader.consume(len);
    }
}

pub(crate) type ElicitationHandler = Arc<dyn Fn(Value, Value, Arc<RpcChannel>) + Send + Sync>;
pub(crate) type CancelHandler = Arc<dyn Fn(&str) + Send + Sync>;
pub(crate) type HistoryUpdateHandler = Arc<dyn Fn(Value) + Send + Sync>;

#[derive(Default, Clone)]
pub(crate) struct ReaderCallbacks {
    pub on_elicitation: Option<ElicitationHandler>,
    pub on_remote_cancel: Option<CancelHandler>,
    /// Set while reading a stored conversation: receives every `session/update` instead of the
    /// live turn state, and permission requests are answered `cancelled`.
    pub on_history_update: Option<HistoryUpdateHandler>,
}

pub(crate) fn spawn_stdout_reader(
    stdout: ChildStdout,
    rpc: Arc<RpcChannel>,
    callbacks: ReaderCallbacks,
) -> JoinHandle<()> {
    let rpc_watchdog = Arc::clone(&rpc);
    drop(thread::spawn(move || run_liveness_watchdog(rpc_watchdog)));
    thread::spawn(move || run_stdout_reader(stdout, rpc, callbacks))
}

fn emit_disconnected_subagents(rpc: &RpcChannel) {
    let disconnected_events = {
        let mut st = rpc.state.lock();
        if let Some(sid) = st.acp_session_id().map(ToOwned::to_owned) {
            st.subagent_tracker.mark_disconnected(&sid)
        } else {
            Vec::new()
        }
    };
    for event in disconnected_events {
        rpc.sink
            .on_acp_event(AcpInboundEvent::SubagentEvent { event });
    }
}

fn finalize_leader_exit(rpc: &RpcChannel, exit_code: Option<i32>, stderr_tail: String) {
    let is_closing = matches!(
        rpc.state.lock().phase,
        ConnPhase::Closing { .. } | ConnPhase::Closed { .. }
    );
    let (effects, op_phase, was_in_flight) = {
        let mut st = rpc.state.lock();
        let op_phase = st.last_op_phase;
        let was_in_flight = matches!(
            st.phase,
            ConnPhase::InTurn { .. } | ConnPhase::Cancelling { .. }
        );
        let effs = st
            .apply(ConnEvent::ProcessExited {
                exit_code,
                stderr_tail: stderr_tail.clone(),
            })
            .unwrap_or_default();
        (effs, op_phase, was_in_flight)
    };

    if !is_closing && !effects.is_empty() {
        lody_telemetry::tracing::warn!(
            adapter_id = %rpc.supervisor.adapter_id(),
            pid = rpc.supervisor.pid(),
            exit_code = ?exit_code,
            phase = %op_phase,
            prompt_was_in_flight = was_in_flight,
            stderr_bytes = stderr_tail.len(),
            "acp process exited unexpectedly"
        );
    }

    if let Some(tm) = &rpc.terminal_manager {
        tm.dispose_all();
    }

    execute_effects(&rpc.supervisor, rpc.sink.as_ref(), effects);
}

fn run_liveness_watchdog(rpc: Arc<RpcChannel>) {
    let stop_signal = rpc.supervisor.watchdog_stop_signal();
    let (lock, cvar) = &*stop_signal;
    loop {
        if let Some(exit_code) = rpc.supervisor.poll_exit_status() {
            let is_closing = matches!(
                rpc.state.lock().phase,
                ConnPhase::Closing { .. } | ConnPhase::Closed { .. }
            );
            let stderr_tail = if is_closing {
                String::new()
            } else {
                rpc.supervisor.finish_stderr_and_summary()
            };
            emit_disconnected_subagents(&rpc);
            finalize_leader_exit(&rpc, exit_code, stderr_tail);
            return;
        }

        let mut stopped = lock.lock();
        if *stopped {
            return;
        }
        let wait = cvar.wait_for(&mut stopped, LIVENESS_WATCHDOG_INTERVAL);
        if *stopped {
            return;
        }
        if wait.timed_out() {
            continue;
        }
    }
}

fn is_jsonrpc_client_rejection(err: &Value) -> bool {
    matches!(
        err.get("code").and_then(Value::as_i64),
        Some(JSONRPC_INVALID_REQUEST_CODE | JSONRPC_INVALID_PARAMS_CODE)
    )
}

fn handle_steer_rpc_response(rpc: &RpcChannel, rpc_id: u64, msg: &Value) -> bool {
    let verdict_to_send: Option<(SteerWaiter, Result<SteerVerdict, AcpFailure>)> = {
        let mut st = rpc.state.lock();
        let Some(key) = st
            .steer_waiters
            .waiters
            .iter()
            .find_map(|(k, w)| (w.rpc_id == rpc_id).then(|| k.clone()))
        else {
            return false;
        };

        if let Some(err) = msg.get("error") {
            st.steer_waiters.waiters.remove(&key).map(|waiter| {
                let verdict = if is_jsonrpc_client_rejection(err) {
                    Ok(SteerVerdict::NotApplied)
                } else {
                    Ok(SteerVerdict::Unknown)
                };
                (waiter, verdict)
            })
        } else {
            let res = msg.get("result").cloned().unwrap_or(Value::Null);
            let is_prompt_transport = st
                .steer_waiters
                .waiters
                .get(&key)
                .is_some_and(|w| w.is_prompt_transport);
            if is_prompt_transport {
                st.steer_waiters
                    .waiters
                    .remove(&key)
                    .map(|waiter| (waiter, Ok(SteerVerdict::Unknown)))
            } else {
                match res.get("outcome").and_then(Value::as_str) {
                    Some("failed") => st
                        .steer_waiters
                        .waiters
                        .remove(&key)
                        .map(|waiter| (waiter, Ok(SteerVerdict::NotApplied))),
                    Some("injected") => {
                        let settle_unknown =
                            if let Some(waiter) = st.steer_waiters.waiters.get_mut(&key) {
                                waiter.submission_settled = true;
                                waiter.turn_completed
                            } else {
                                false
                            };
                        if settle_unknown {
                            st.steer_waiters
                                .waiters
                                .remove(&key)
                                .map(|waiter| (waiter, Ok(SteerVerdict::Unknown)))
                        } else {
                            None
                        }
                    }
                    _ => st
                        .steer_waiters
                        .waiters
                        .remove(&key)
                        .map(|waiter| (waiter, Ok(SteerVerdict::Unknown))),
                }
            }
        }
    };

    if let Some((waiter, verdict)) = verdict_to_send {
        waiter
            .verdict_tx
            .send(verdict)
            .log_trace_if_err("acp.steer_verdict_send");
    }
    true
}

fn try_apply_steer_notification(rpc: &RpcChannel, normalized_method: &str, params: &Value) -> bool {
    let Some(session_id) = params
        .get("sessionId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    else {
        return false;
    };
    let Some(steer_id) = params
        .get("steerId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    else {
        return false;
    };

    let matched = {
        let mut st = rpc.state.lock();
        let matches_waiter = st.steer_waiters.waiters.get(steer_id).is_some_and(|w| {
            w.session_id == session_id && w.applied_notification_method == normalized_method
        });
        if !matches_waiter {
            return false;
        }
        st.steer_waiters.waiters.remove(steer_id).inspect(|waiter| {
            if waiter.is_prompt_transport
                && let ConnPhase::InTurn {
                    ref mut prompt_rpc_id,
                    ..
                } = st.phase
            {
                *prompt_rpc_id = waiter.rpc_id;
            }
        })
    };

    if let Some(waiter) = matched {
        waiter
            .verdict_tx
            .send(Ok(SteerVerdict::Applied))
            .log_trace_if_err("acp.steer_verdict_send");
    }
    true
}

fn handle_rpc_response(rpc: &RpcChannel, msg: &Value) {
    let Some(rpc_id) = RpcId::from_value(msg.get("id")) else {
        return;
    };
    let id_num_opt = rpc_id.as_u64_lossy();
    if let Some(id_num) = id_num_opt
        && handle_steer_rpc_response(rpc, id_num, msg)
    {
        return;
    }

    let pending_waiter = rpc.state.lock().pending_rpc.remove_matching(&rpc_id);
    if let Some(waiter) = pending_waiter {
        if let Some(err) = msg.get("error") {
            let code = err.get("code").and_then(Value::as_i64).unwrap_or(-32603);
            let message = err
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("ACP request error")
                .to_string();
            let data = err.get("data").cloned();
            let mut failure = crate::quirks::normalize_open_error(
                rpc.supervisor.adapter_id(),
                AcpFailure::from_rpc_error(waiter.method, code, message, data),
            );
            if rpc.supervisor.has_external_mcp_credentials() {
                // An agent may echo connection parameters in its error message or data.
                match &mut failure {
                    AcpFailure::AgentRpc { message, data, .. } => {
                        "[REDACTED]".clone_into(message);
                        *data = None;
                    }
                    AcpFailure::AuthRequired {
                        method_hint,
                        detail,
                    } => {
                        "[REDACTED]".clone_into(detail);
                        *method_hint = None;
                    }
                    _ => {}
                }
            }
            waiter
                .tx
                .send(Err(failure))
                .log_trace_if_err("acp.rpc_err_reply_send");
        } else {
            waiter
                .tx
                .send(Ok(msg.get("result").cloned().unwrap_or(Value::Null)))
                .log_trace_if_err("acp.rpc_ok_reply_send");
        }
        return;
    }

    let Some(id_num) = id_num_opt else {
        return;
    };

    let effects: Option<Vec<ConnEffect>> = {
        let mut st = rpc.state.lock();
        let is_active_prompt = matches!(
            st.phase,
            ConnPhase::InTurn { prompt_rpc_id, .. } | ConnPhase::Cancelling { prompt_rpc_id, .. }
            if prompt_rpc_id == id_num
        );
        if !is_active_prompt {
            None
        } else if let Some(err) = msg.get("error") {
            let code = err.get("code").and_then(Value::as_i64).unwrap_or(-32603);
            let message = err
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("ACP prompt failed")
                .to_string();
            let data = err.get("data").cloned();
            let stderr_tail = rpc.supervisor.stderr_summary();
            lody_telemetry::tracing::warn!(
                adapter_id = %rpc.supervisor.adapter_id(),
                pid = rpc.supervisor.pid(),
                code = code,
                error = %message,
                stderr_bytes = stderr_tail.len(),
                "acp prompt returned rpc error"
            );
            let failure = classify_prompt_rpc_error(st.acp_session_id(), code, message, data);
            st.apply(ConnEvent::FinishTurn {
                rpc_id: Some(id_num),
                outcome: Err(failure),
            })
            .ok()
        } else {
            let explicit_stop_reason = msg
                .get("result")
                .and_then(|r| r.get("stopReason"))
                .and_then(Value::as_str);
            let is_v2 = matches!(
                st.phase,
                ConnPhase::InTurn {
                    version: AcpProtocolVersion::V2,
                    ..
                } | ConnPhase::Cancelling {
                    version: AcpProtocolVersion::V2,
                    ..
                }
            );
            if let Some(sr) = explicit_stop_reason {
                let outcome = match st.antigravity_verification_error.take() {
                    Some(detail) => Err(AcpFailure::AuthRequired {
                        method_hint: None,
                        detail: detail.to_string(),
                    }),
                    None => Ok(sr.to_string()),
                };
                st.apply(ConnEvent::FinishTurn {
                    rpc_id: Some(id_num),
                    outcome,
                })
                .ok()
            } else if is_v2 {
                st.apply(ConnEvent::V2PromptAccepted { rpc_id: id_num })
                    .ok()
            } else {
                let outcome = match st.antigravity_verification_error.take() {
                    Some(detail) => Err(AcpFailure::AuthRequired {
                        method_hint: None,
                        detail: detail.to_string(),
                    }),
                    None => Ok("end_turn".to_string()),
                };
                st.apply(ConnEvent::FinishTurn {
                    rpc_id: Some(id_num),
                    outcome,
                })
                .ok()
            }
        }
    };

    if let Some(effs) = effects {
        rpc.apply_effects(effs);
    }
}

fn handle_session_update(rpc: &RpcChannel, params: &Value) {
    let Some(update) = params.get("update") else {
        return;
    };
    let update_sid = params.get("sessionId").and_then(Value::as_str);

    let (events, finish_effects) = {
        let mut st = rpc.state.lock();
        let is_opening = matches!(st.phase, ConnPhase::Opening { .. });
        let (active_sid, is_v2, in_turn_can_finish) = match &st.phase {
            ConnPhase::Opening { version, .. } => (None, *version == AcpProtocolVersion::V2, false),
            ConnPhase::Ready {
                version,
                session_id,
            } => (
                Some(session_id.as_str()),
                *version == AcpProtocolVersion::V2,
                false,
            ),
            ConnPhase::InTurn {
                version,
                session_id,
                v2_prompt_accepted,
                ..
            }
            | ConnPhase::Cancelling {
                version,
                session_id,
                v2_prompt_accepted,
                ..
            } => (
                Some(session_id.as_str()),
                *version == AcpProtocolVersion::V2,
                *v2_prompt_accepted,
            ),
            _ => (None, false, false),
        };

        let is_v2_subagent_update =
            is_v2 && update.get("sessionUpdate").and_then(Value::as_str) == Some("subagent_update");
        let is_other_session =
            matches!((update_sid, active_sid), (Some(got), Some(expected)) if got != expected);

        if is_v2_subagent_update || is_other_session {
            if !is_v2 {
                return;
            }
            let root_sid = active_sid.or(update_sid).unwrap_or("").to_string();
            let translation = if is_other_session {
                let child_sid = update_sid.unwrap_or("").trim();
                // Mirror TS `isAcceptedV2SessionId`: drop updates from unannounced sessions
                // so unknown sessions never create subagent cards or gain permission trust.
                if child_sid.is_empty() || !st.v2_child_session_ids.contains(child_sid) {
                    return;
                }
                let super::ConnState {
                    ref subagent_tracker,
                    ref mut router_obs,
                    ..
                } = *st;
                crate::v2_subagents::translate_v2_child_session_update(
                    subagent_tracker,
                    &mut router_obs.v2_streamed_messages,
                    &mut router_obs.v2_tool_call_content,
                    &root_sid,
                    child_sid,
                    update,
                )
            } else {
                let owner_sid = update_sid.unwrap_or(&root_sid);
                crate::v2_subagents::translate_v2_subagent_update(
                    &st.subagent_tracker,
                    &root_sid,
                    owner_sid,
                    update,
                )
            };
            if let Some(child_id) = translation.child_session_id {
                st.v2_child_session_ids.insert(child_id);
            }
            let mut emitted = Vec::new();
            for ev in translation.events {
                if is_opening {
                    st.subagent_tracker.seed_replayed_snapshot(&ev);
                } else if let Some(accepted) = st.subagent_tracker.accept(&ev, &root_sid) {
                    emitted.push(AcpInboundEvent::SubagentEvent { event: accepted });
                }
            }
            (emitted, Vec::new())
        } else {
            let sid_owned = active_sid.unwrap_or("").to_string();
            if let Some(turn_id) = super::handshake::read_adapter_turn_id(update) {
                st.last_adapter_turn_id = Some(turn_id);
            }
            let in_active_turn = !is_opening
                && matches!(
                    st.phase,
                    ConnPhase::InTurn { .. } | ConnPhase::Cancelling { .. }
                );
            if in_active_turn
                && st.quirks.provider_id() == crate::quirks::ProviderId::Antigravity
                && !st.turn_saw_assistant_output
                && let Some(msg) = crate::quirks::antigravity::read_verification_error(update)
            {
                st.antigravity_verification_error = Some(msg);
                lody_telemetry::tracing::debug!(
                    adapter_id = %rpc.supervisor.adapter_id(),
                    "intercepted Antigravity account verification error"
                );
                return;
            }
            let mut routed = {
                let super::ConnState {
                    ref mut quirks,
                    ref mut router_obs,
                    ..
                } = *st;
                route_session_update(quirks, router_obs, &sid_owned, update, is_v2)
            };

            if in_active_turn
                && routed.events.iter().any(|event| {
                    matches!(
                        event,
                        AcpInboundEvent::MessageChunk { .. }
                            | AcpInboundEvent::ThoughtChunk { .. }
                            | AcpInboundEvent::ToolStatus { .. }
                            | AcpInboundEvent::ToolCallDetail { .. }
                            | AcpInboundEvent::PlanUpdated { .. }
                    )
                })
            {
                st.turn_saw_assistant_output = true;
            }

            // Load/resume can replay prior turns before the first prompt. Keep session
            // metadata, but never publish replayed content as output of that prompt.
            if is_opening {
                routed.events.retain(|event| {
                    !matches!(
                        event,
                        AcpInboundEvent::MessageChunk { .. }
                            | AcpInboundEvent::PhasedMessageChunk { .. }
                            | AcpInboundEvent::ThoughtChunk { .. }
                            | AcpInboundEvent::ToolStatus { .. }
                            | AcpInboundEvent::ToolCallDetail { .. }
                            | AcpInboundEvent::PlanUpdated { .. }
                            | AcpInboundEvent::SubagentEvent { .. }
                    )
                });
            }

            let mut finish_effects = Vec::new();
            if let Some(outcome) = routed.v2_idle_finish {
                let has_stop_reason = update.get("stopReason").is_some();
                if is_v2
                    && (in_turn_can_finish || has_stop_reason)
                    && let Ok(effs) = st.apply(ConnEvent::FinishTurn {
                        rpc_id: None,
                        outcome,
                    })
                {
                    finish_effects.extend(effs);
                }
            }
            (routed.events, finish_effects)
        }
    };

    for ev in events {
        rpc.sink.on_acp_event(ev);
    }
    rpc.apply_effects(finish_effects);
}

fn handle_remote_cancel_request(rpc: &RpcChannel, params: &Value, callbacks: &ReaderCallbacks) {
    let Some(raw_req_id) = params.get("requestId").or_else(|| params.get("id")) else {
        return;
    };
    if let Some(tm) = &rpc.terminal_manager
        && let Some(rpc_id) = RpcId::from_value(Some(raw_req_id))
    {
        tm.cancel_wait_request(&rpc_id);
    }
    let req_id = raw_req_id
        .as_str()
        .map(ToOwned::to_owned)
        .unwrap_or_else(|| raw_req_id.to_string());

    if let Some(cb) = &callbacks.on_remote_cancel {
        cb(&req_id);
    }
    drop(rpc.apply_and_run(ConnEvent::RemoteCancelRequest { request_id: req_id }));
}

fn handle_permission_request(rpc: &RpcChannel, raw_id: Value, params: &Value) {
    let (rejected_v2_session, auto_outcome) = {
        let st = rpc.state.lock();
        let rejected = if let Some(req_sid) = params
            .get("sessionId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            match &st.phase {
                ConnPhase::Ready {
                    version: AcpProtocolVersion::V2,
                    session_id,
                }
                | ConnPhase::InTurn {
                    version: AcpProtocolVersion::V2,
                    session_id,
                    ..
                }
                | ConnPhase::Cancelling {
                    version: AcpProtocolVersion::V2,
                    session_id,
                    ..
                } => req_sid != session_id && !st.v2_child_session_ids.contains(req_sid),
                _ => false,
            }
        } else {
            false
        };
        let auto = if rejected {
            None
        } else {
            st.quirks.auto_permission_outcome(params, false)
        };
        (rejected, auto)
    };
    if rejected_v2_session {
        rpc.write_json(&json!({
            "jsonrpc": "2.0",
            "id": raw_id,
            "result": { "outcome": { "outcome": "cancelled" } },
        }))
        .log_warn_if_err("acp.unknown_v2_permission_reply_write");
        return;
    }
    if let Some(outcome) = auto_outcome {
        rpc.write_json(&json!({
            "jsonrpc": "2.0",
            "id": raw_id,
            "result": { "outcome": outcome },
        }))
        .log_warn_if_err("acp.auto_permission_reply_write");
        return;
    }

    let req_id = raw_id
        .as_str()
        .map(ToOwned::to_owned)
        .unwrap_or_else(|| raw_id.to_string());
    let tool_call = params
        .get("toolCall")
        .or_else(|| params.pointer("/subject/toolCall"))
        .cloned()
        .unwrap_or(Value::Null);
    let tool_call_id = tool_call
        .get("toolCallId")
        .and_then(Value::as_str)
        .unwrap_or("tool-1")
        .to_string();
    let title = tool_call
        .get("title")
        .or_else(|| params.get("title"))
        .and_then(Value::as_str)
        .unwrap_or("Permission request")
        .to_string();
    let options = params
        .get("options")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();

    drop(rpc.apply_and_run(ConnEvent::PermissionRequested {
        request_id: req_id,
        raw_id,
        tool_call_id,
        title,
        options,
        meta: params.get("_meta").cloned(),
    }));
}

fn handle_elicitation_request(rpc: &RpcChannel, raw_id: Value, params: Value, raw_line: &str) {
    let rejected_v2_session = {
        let st = rpc.state.lock();
        if let Some(req_sid) = params
            .get("sessionId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            match &st.phase {
                ConnPhase::Ready {
                    version: AcpProtocolVersion::V2,
                    session_id,
                }
                | ConnPhase::InTurn {
                    version: AcpProtocolVersion::V2,
                    session_id,
                    ..
                }
                | ConnPhase::Cancelling {
                    version: AcpProtocolVersion::V2,
                    session_id,
                    ..
                } => req_sid != session_id && !st.v2_child_session_ids.contains(req_sid),
                ConnPhase::Ready {
                    version: AcpProtocolVersion::V1,
                    session_id,
                }
                | ConnPhase::InTurn {
                    version: AcpProtocolVersion::V1,
                    session_id,
                    ..
                }
                | ConnPhase::Cancelling {
                    version: AcpProtocolVersion::V1,
                    session_id,
                    ..
                } => req_sid != session_id,
                _ => false,
            }
        } else {
            false
        }
    };
    if rejected_v2_session {
        rpc.write_json(&json!({
            "jsonrpc": "2.0",
            "id": raw_id,
            "result": { "action": "decline" },
        }))
        .log_warn_if_err("acp.elicitation_decline_reply_write");
        return;
    }
    let request_id = raw_id
        .as_str()
        .map(ToOwned::to_owned)
        .unwrap_or_else(|| raw_id.to_string());
    let property_order = super::elicitation::extract_requested_schema_property_order(raw_line);
    // Wall-clock deadline is computed in runtime using injected ClockPort.
    drop(rpc.apply_and_run(ConnEvent::ElicitationRequested {
        request_id,
        raw_id,
        params,
        property_order,
        now_ms: 0,
    }));
}

fn write_terminal_ok(rpc: &RpcChannel, raw_id: Value, result: Value) {
    rpc.write_json(&json!({
        "jsonrpc": "2.0",
        "id": raw_id,
        "result": result,
    }))
    .log_warn_if_err("acp.terminal_reply_write");
}

fn write_terminal_err(rpc: &RpcChannel, raw_id: Value, err: TerminalRpcError) {
    let mut err_obj = serde_json::Map::new();
    err_obj.insert("code".to_string(), json!(err.code));
    err_obj.insert("message".to_string(), json!(err.message));
    if let Some(data) = err.data {
        err_obj.insert("data".to_string(), data);
    }
    rpc.write_json(&json!({
        "jsonrpc": "2.0",
        "id": raw_id,
        "error": Value::Object(err_obj),
    }))
    .log_warn_if_err("acp.terminal_err_reply_write");
}

fn write_terminal_result<T: serde::Serialize>(
    rpc: &Arc<RpcChannel>,
    raw_id: Value,
    res: Result<T, TerminalRpcError>,
) {
    match res.and_then(|v| {
        serde_json::to_value(v).map_err(|e| TerminalRpcError::internal(e.to_string()))
    }) {
        Ok(val) => write_terminal_ok(rpc, raw_id, val),
        Err(err) => write_terminal_err(rpc, raw_id, err),
    }
}

fn write_unavailable_error(rpc: &RpcChannel, raw_id: Value, message: &str) {
    rpc.write_json(&json!({
        "jsonrpc": "2.0",
        "id": raw_id,
        "error": {
            "code": JSONRPC_UNAVAILABLE_CODE,
            "message": message,
        }
    }))
    .log_warn_if_err("acp.unavailable_reply_write");
}

fn terminal_unavailable_err(message: impl Into<String>) -> TerminalRpcError {
    TerminalRpcError {
        code: JSONRPC_UNAVAILABLE_CODE,
        message: message.into(),
        data: None,
    }
}

fn handle_fs_request(
    rpc: &Arc<RpcChannel>,
    pool: &InboundRpcPool,
    method: &str,
    raw_id: Value,
    params: Value,
) {
    let (expected_sid, workdir) = {
        let st = rpc.state.lock();
        let sid = match &st.phase {
            ConnPhase::Ready { session_id, .. }
            | ConnPhase::InTurn { session_id, .. }
            | ConnPhase::Cancelling { session_id, .. } => session_id.clone(),
            ConnPhase::Closing { .. } | ConnPhase::Closed { .. } => {
                drop(st);
                write_unavailable_error(rpc, raw_id, "ACP session is closing or closed");
                return;
            }
            _ => {
                drop(st);
                write_unavailable_error(rpc, raw_id, "ACP session has not been initialized yet.");
                return;
            }
        };
        let dir = st
            .session_workdir
            .clone()
            .or_else(|| std::env::current_dir().ok())
            .unwrap_or_else(|| std::path::PathBuf::from("."));
        (sid, dir)
    };

    let Some(got_sid) = params
        .get("sessionId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    else {
        let err = super::client_fs::FsRpcError::invalid_params("Missing or invalid sessionId");
        rpc.write_json(&json!({ "jsonrpc": "2.0", "id": raw_id, "error": err.to_json() }))
            .log_warn_if_err("acp.fs_reply_write");
        return;
    };
    if got_sid != expected_sid {
        let err = super::client_fs::FsRpcError::invalid_params(format!(
            "Mismatched ACP session. Expected {expected_sid} but got {got_sid}"
        ));
        rpc.write_json(&json!({ "jsonrpc": "2.0", "id": raw_id, "error": err.to_json() }))
            .log_warn_if_err("acp.fs_reply_write");
        return;
    }

    let is_write = method == "fs/write_text_file";
    let rpc_clone = Arc::clone(rpc);
    let reply_id = raw_id.clone();
    if let Err(msg) = pool.dispatch(move || {
        let outcome = if is_write {
            super::client_fs::handle_write_text_file(&workdir, &params)
        } else {
            super::client_fs::handle_read_text_file(&workdir, &params)
        };
        let reply = match outcome {
            Ok(result) => json!({ "jsonrpc": "2.0", "id": reply_id, "result": result }),
            Err(err) => json!({ "jsonrpc": "2.0", "id": reply_id, "error": err.to_json() }),
        };
        rpc_clone
            .write_json(&reply)
            .log_warn_if_err("acp.fs_reply_write");
    }) {
        write_unavailable_error(rpc, raw_id, msg);
    }
}

fn handle_terminal_request(
    rpc: &Arc<RpcChannel>,
    pool: &InboundRpcPool,
    method: &str,
    raw_id: Value,
    params: Value,
) {
    let Some(tm) = rpc.terminal_manager.clone() else {
        rpc.reply_method_not_found(raw_id, method);
        return;
    };

    let expected_sid = {
        let st = rpc.state.lock();
        if st.protocol_version() != Some(AcpProtocolVersion::V1) {
            drop(st);
            rpc.reply_method_not_found(raw_id, method);
            return;
        }
        match &st.phase {
            ConnPhase::Ready { session_id, .. }
            | ConnPhase::InTurn { session_id, .. }
            | ConnPhase::Cancelling { session_id, .. } => session_id.clone(),
            ConnPhase::Closing { .. } | ConnPhase::Closed { .. } => {
                drop(st);
                write_terminal_err(
                    rpc,
                    raw_id,
                    terminal_unavailable_err("ACP session is closing or closed"),
                );
                return;
            }
            _ => {
                drop(st);
                write_terminal_err(
                    rpc,
                    raw_id,
                    terminal_unavailable_err("ACP session is not active yet."),
                );
                return;
            }
        }
    };

    let Some(got_sid) = params
        .get("sessionId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    else {
        write_terminal_err(
            rpc,
            raw_id,
            TerminalRpcError::invalid_params("Missing or invalid sessionId"),
        );
        return;
    };
    if got_sid != expected_sid {
        write_terminal_err(
            rpc,
            raw_id,
            TerminalRpcError::invalid_params(format!(
                "ACP session mismatch for terminal request: {got_sid}"
            )),
        );
        return;
    }

    match method {
        "terminal/create" => {
            let rpc_clone = Arc::clone(rpc);
            let reply_id = raw_id.clone();
            if let Err(msg) = pool.dispatch(move || match tm.create(&params) {
                Ok(terminal_id) => {
                    write_terminal_ok(&rpc_clone, reply_id, json!({ "terminalId": terminal_id }))
                }
                Err(err) => write_terminal_err(&rpc_clone, reply_id, err),
            }) {
                write_terminal_err(rpc, raw_id, terminal_unavailable_err(msg));
            }
        }
        "terminal/output" => match tm.output(&params) {
            Ok(res) => write_terminal_result(rpc, raw_id, Ok(res)),
            Err(err) => write_terminal_err(rpc, raw_id, err),
        },
        "terminal/wait_for_exit" => {
            let Some(rpc_id) = RpcId::from_value(Some(&raw_id)) else {
                write_terminal_err(
                    rpc,
                    raw_id,
                    TerminalRpcError {
                        code: JSONRPC_INVALID_PARAMS_CODE,
                        message: "Missing or invalid JSON-RPC request id".to_string(),
                        data: None,
                    },
                );
                return;
            };
            // Parked waiters live inside the terminal manager the channel owns; a weak
            // handle keeps that from forming an `RpcChannel` <-> manager cycle.
            let rpc_weak = Arc::downgrade(rpc);
            let reply_id = raw_id.clone();
            let reply = Box::new(move |res| {
                if let Some(rpc) = rpc_weak.upgrade() {
                    write_terminal_result(&rpc, reply_id, res);
                }
            });
            if let Err(err) = tm.register_wait_for_exit(&params, rpc_id, reply) {
                write_terminal_err(rpc, raw_id, err);
            }
        }
        "terminal/kill" => match tm.prepare_kill(&params) {
            Ok(Some(pid)) => {
                let rpc_clone = Arc::clone(rpc);
                let reply_id = raw_id.clone();
                if let Err(msg) = pool.dispatch(move || {
                    terminate_pid_tree(pid);
                    write_terminal_ok(&rpc_clone, reply_id, json!({}));
                }) {
                    write_terminal_err(rpc, raw_id, terminal_unavailable_err(msg));
                }
            }
            Ok(None) => write_terminal_ok(rpc, raw_id, json!({})),
            Err(err) => write_terminal_err(rpc, raw_id, err),
        },
        "terminal/release" => match tm.prepare_release(&params) {
            Ok(Some(pid)) => {
                let rpc_clone = Arc::clone(rpc);
                let reply_id = raw_id.clone();
                if let Err(msg) = pool.dispatch(move || {
                    terminate_pid_tree(pid);
                    write_terminal_ok(&rpc_clone, reply_id, json!({}));
                }) {
                    write_terminal_err(rpc, raw_id, terminal_unavailable_err(msg));
                }
            }
            Ok(None) => write_terminal_ok(rpc, raw_id, json!({})),
            Err(err) => write_terminal_err(rpc, raw_id, err),
        },
        _ => rpc.reply_method_not_found(raw_id, method),
    }
}

fn handle_mcp_message(rpc: &Arc<RpcChannel>, pool: &InboundRpcPool, raw_id: Value, params: Value) {
    let server_id = params
        .get("serverId")
        .and_then(Value::as_str)
        .unwrap_or("lody")
        .to_string();
    let Some(target) = rpc.state.lock().mcp_http_bridges.get(&server_id).cloned() else {
        rpc.write_json(&json!({
            "jsonrpc": "2.0",
            "id": raw_id,
            "error": {
                "code": JSONRPC_INVALID_PARAMS_CODE,
                "message": format!("Unknown MCP bridge serverId: {server_id}"),
            }
        }))
        .log_warn_if_err("acp.mcp_bridge_reply_write");
        return;
    };
    let rpc_clone = Arc::clone(rpc);
    let reply_id = raw_id.clone();

    if let Err(msg) = pool.dispatch(move || {
        let outcome = rpc_clone.mcp_client.forward(&target, &params);
        let mut reply = serde_json::Map::new();
        reply.insert("jsonrpc".to_string(), json!("2.0"));
        reply.insert("id".to_string(), reply_id);
        if let Some(err) = outcome.get("error") {
            reply.insert("error".to_string(), err.clone());
        } else {
            reply.insert(
                "result".to_string(),
                outcome.get("result").cloned().unwrap_or_else(|| json!({})),
            );
        }
        rpc_clone
            .write_json(&Value::Object(reply))
            .log_warn_if_err("acp.mcp_bridge_reply_write");
    }) {
        write_unavailable_error(rpc, raw_id, msg);
    }
}

fn run_stdout_reader_with_limit<R: BufRead>(
    mut reader: R,
    rpc: &Arc<RpcChannel>,
    callbacks: &ReaderCallbacks,
    pool: &InboundRpcPool,
    max_line_bytes: usize,
) {
    loop {
        if matches!(rpc.state.lock().phase, ConnPhase::Closed { .. }) {
            break;
        }
        let line_bytes = match read_bounded_line(&mut reader, max_line_bytes) {
            Ok(BoundedLine::Line(bytes)) => bytes,
            Ok(BoundedLine::Oversized) => {
                lody_telemetry::tracing::warn!(
                    adapter_id = %rpc.supervisor.adapter_id(),
                    pid = rpc.supervisor.pid(),
                    max_bytes = max_line_bytes,
                    "acp stdout frame exceeded maximum line size; rejecting oversized line"
                );
                continue;
            }
            Ok(BoundedLine::Eof) => break,
            Err(err) => {
                lody_telemetry::tracing::debug!(
                    adapter_id = %rpc.supervisor.adapter_id(),
                    pid = rpc.supervisor.pid(),
                    error = %err,
                    "acp stdout reader stopped on io error"
                );
                break;
            }
        };
        let line = String::from_utf8_lossy(&line_bytes);
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(msg) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };

        let is_response = msg.get("method").is_none()
            && (msg.get("result").is_some() || msg.get("error").is_some());
        if is_response {
            handle_rpc_response(rpc, &msg);
            continue;
        }

        let method = msg.get("method").and_then(Value::as_str).unwrap_or("");
        let params = msg.get("params").cloned().unwrap_or(Value::Null);

        if method == "$/cancel_request" {
            handle_remote_cancel_request(rpc, &params, callbacks);
            continue;
        }

        let normalized_method = normalize_lody_extension_method(method);
        if try_apply_steer_notification(rpc, normalized_method, &params) {
            continue;
        }

        if let Some(on_history_update) = &callbacks.on_history_update {
            match (normalized_method, msg.get("id").filter(|id| !id.is_null())) {
                ("session/update", _) => {
                    on_history_update(params);
                    continue;
                }
                ("session/request_permission", Some(raw_id)) => {
                    rpc.write_json(&json!({
                        "jsonrpc": "2.0",
                        "id": raw_id,
                        "result": { "outcome": { "outcome": "cancelled" } },
                    }))
                    .log_warn_if_err("acp.history_permission_reply_write");
                    continue;
                }
                _ => {}
            }
        }

        match normalized_method {
            "session/update" => handle_session_update(rpc, &params),
            "lody/session/usage_update" => {
                rpc.sink
                    .on_acp_event(AcpInboundEvent::SessionUsageUpdated { payload: params });
            }
            "lody/rate_limits/update" => {
                let rate_limits = crate::rate_limits::extract_rate_limits_array(&params);
                if !rate_limits.is_empty() {
                    rpc.sink
                        .on_acp_event(AcpInboundEvent::RateLimitsUpdated { rate_limits });
                }
            }
            "lody/session/activity_update" => {
                let maybe_activity = {
                    let st = rpc.state.lock();
                    if st.advertises_session_activity
                        && let Some(expected_sid) = st.acp_session_id()
                    {
                        parse_session_activity_update(&params, expected_sid)
                    } else {
                        None
                    }
                };
                if let Some(activity) = maybe_activity {
                    rpc.sink
                        .on_acp_event(AcpInboundEvent::SessionActivity { activity });
                }
            }
            "lody/subagents/event" => {
                let maybe_event = {
                    let mut st = rpc.state.lock();
                    if !st.advertises_subagent_events {
                        None
                    } else if matches!(st.phase, ConnPhase::Opening { .. }) {
                        // Never replay prior output during session load/resume; only seed
                        // snapshot state so still-running runs can receive live events later.
                        st.subagent_tracker.seed_replayed_snapshot(&params);
                        None
                    } else if let Some(expected_sid) = st.acp_session_id().map(ToOwned::to_owned) {
                        st.subagent_tracker.accept(&params, &expected_sid)
                    } else {
                        None
                    }
                };
                if let Some(event) = maybe_event {
                    rpc.sink
                        .on_acp_event(AcpInboundEvent::SubagentEvent { event });
                }
            }
            "mcp/message" => {
                if let Some(raw_id) = msg.get("id").filter(|id| !id.is_null()).cloned() {
                    handle_mcp_message(rpc, pool, raw_id, params);
                }
            }
            "session/request_permission" => {
                if let Some(raw_id) = msg.get("id").filter(|id| !id.is_null()).cloned() {
                    handle_permission_request(rpc, raw_id, &params);
                }
            }
            "elicitation/create" => {
                if let Some(raw_id) = msg.get("id").filter(|id| !id.is_null()).cloned() {
                    if let Some(handler) = &callbacks.on_elicitation {
                        let handler_clone = Arc::clone(handler);
                        let rpc_clone = Arc::clone(rpc);
                        let reply_id = raw_id.clone();
                        if let Err(err_msg) =
                            pool.dispatch(move || handler_clone(reply_id, params, rpc_clone))
                        {
                            write_unavailable_error(rpc, raw_id, err_msg);
                        }
                    } else {
                        handle_elicitation_request(rpc, raw_id, params, trimmed);
                    }
                }
            }
            "fs/read_text_file" | "fs/write_text_file" => {
                if let Some(raw_id) = msg.get("id").filter(|id| !id.is_null()).cloned() {
                    handle_fs_request(rpc, pool, normalized_method, raw_id, params);
                }
            }
            "terminal/create"
            | "terminal/output"
            | "terminal/release"
            | "terminal/wait_for_exit"
            | "terminal/kill" => {
                if let Some(raw_id) = msg.get("id").filter(|id| !id.is_null()).cloned() {
                    handle_terminal_request(rpc, pool, normalized_method, raw_id, params);
                }
            }
            _ => {
                if let Some(raw_id) = msg.get("id").filter(|id| !id.is_null()).cloned() {
                    rpc.reply_method_not_found(raw_id, method);
                }
            }
        }
    }
}

fn run_stdout_reader(stdout: ChildStdout, rpc: Arc<RpcChannel>, callbacks: ReaderCallbacks) {
    let _stop_watchdog = SignalOnDrop(rpc.supervisor.watchdog_stop_signal());
    let pool = InboundRpcPool::new();
    let reader = BufReader::new(stdout);
    run_stdout_reader_with_limit(reader, &rpc, &callbacks, &pool, MAX_ACP_STDOUT_LINE_BYTES);
    drop(pool);

    let is_closing = matches!(
        rpc.state.lock().phase,
        ConnPhase::Closing { .. } | ConnPhase::Closed { .. }
    );
    let (exit_code, stderr_tail) = if is_closing {
        (None, String::new())
    } else {
        (
            rpc.supervisor.wait_exit_code(),
            rpc.supervisor.finish_stderr_and_summary(),
        )
    };
    emit_disconnected_subagents(&rpc);
    finalize_leader_exit(&rpc, exit_code, stderr_tail);
}

#[cfg(test)]
mod tests {
    use super::super::ConnState;
    use super::super::process::ProcessSupervisor;
    use super::super::terminal::AcpTerminalManager;
    use super::*;
    use lody_ports::{AcpEventSink, AcpUserAction, ErrorDisposition, PortError, PortErrorKind};
    use parking_lot::Mutex;
    use std::collections::BTreeMap;
    use std::io::Read;
    use std::path::Path;
    use std::sync::atomic::AtomicU64;

    struct RecordingSink {
        events: Mutex<Vec<AcpInboundEvent>>,
    }

    impl RecordingSink {
        fn new() -> Self {
            Self {
                events: Mutex::new(Vec::new()),
            }
        }
    }

    impl AcpEventSink for RecordingSink {
        fn on_acp_event(&self, event: AcpInboundEvent) {
            self.events.lock().push(event);
        }
    }

    /// Streams a huge single line (> `MAX_ACP_STDOUT_LINE_BYTES`) followed by a valid
    /// JSON-RPC notification without pre-allocating 32+ MiB in the test itself.
    struct StreamingOversizedThenValid {
        remaining_oversized: usize,
        newline_emitted: bool,
        tail: Vec<u8>,
        tail_pos: usize,
    }

    impl Read for StreamingOversizedThenValid {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            if self.remaining_oversized > 0 {
                let n = self.remaining_oversized.min(buf.len());
                buf[..n].fill(b'x');
                self.remaining_oversized -= n;
                return Ok(n);
            }
            if !self.newline_emitted {
                buf[0] = b'\n';
                self.newline_emitted = true;
                return Ok(1);
            }
            if self.tail_pos < self.tail.len() {
                let rem = &self.tail[self.tail_pos..];
                let n = rem.len().min(buf.len());
                buf[..n].copy_from_slice(&rem[..n]);
                self.tail_pos += n;
                return Ok(n);
            }
            Ok(0)
        }
    }

    fn spawn_idle_rpc(
        with_terminal: bool,
    ) -> (Arc<RpcChannel>, Arc<RecordingSink>, tempfile::TempDir) {
        let temp = tempfile::tempdir().unwrap();
        let (supervisor, _stdout) = ProcessSupervisor::spawn(
            Path::new("node"),
            &["-e".to_string(), "process.stdin.resume()".to_string()],
            Some(temp.path()),
            &BTreeMap::new(),
            "test-reader",
        )
        .expect("spawn idle node child");
        let state = Arc::new(Mutex::new(ConnState::new("test-reader")));
        let sink = Arc::new(RecordingSink::new());
        let tm = with_terminal.then(|| {
            Arc::new(AcpTerminalManager::new(
                temp.path().to_path_buf(),
                BTreeMap::new(),
            ))
        });
        let rpc = RpcChannel::new_with_terminal(supervisor, state, Arc::clone(&sink) as _, tm);
        (rpc, sink, temp)
    }

    #[test]
    fn oversized_stdout_line_is_rejected_boundedly_and_reader_continues() {
        let (rpc, sink, _temp) = spawn_idle_rpc(false);
        {
            let mut st = rpc.state.lock();
            st.phase = ConnPhase::Ready {
                version: AcpProtocolVersion::V1,
                session_id: "sess-bound".to_string(),
            };
        }

        let valid_tail = format!(
            "{}\n",
            json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": "sess-bound",
                    "update": {
                        "sessionUpdate": "agent_message_chunk",
                        "content": { "type": "text", "text": "survived-oversized" }
                    }
                }
            })
        );
        let stream = StreamingOversizedThenValid {
            remaining_oversized: MAX_ACP_STDOUT_LINE_BYTES + 4096,
            newline_emitted: false,
            tail: valid_tail.into_bytes(),
            tail_pos: 0,
        };
        let pool = InboundRpcPool::new();
        run_stdout_reader_with_limit(
            BufReader::new(stream),
            &rpc,
            &ReaderCallbacks::default(),
            &pool,
            MAX_ACP_STDOUT_LINE_BYTES,
        );
        drop(pool);
        rpc.shutdown();

        let events = sink.events.lock();
        assert!(
            events.iter().any(|ev| matches!(
                ev,
                AcpInboundEvent::MessageChunk { text } if text == "survived-oversized"
            )),
            "reader must reject oversized frame without OOM and continue to subsequent frames: {events:?}"
        );
    }

    #[test]
    fn inbound_rpc_pool_bounds_os_threads_under_concurrent_burst() {
        let pool = InboundRpcPool::new();
        let completed = Arc::new(AtomicU64::new(0));
        let (gate_tx, gate_rx) = mpsc::channel::<()>();
        let gate_rx = Arc::new(Mutex::new(gate_rx));

        for _ in 0..32 {
            let done = Arc::clone(&completed);
            let rx = Arc::clone(&gate_rx);
            pool.dispatch(move || {
                let closed = rx.lock().recv().is_err();
                assert!(closed);
                done.fetch_add(1, Ordering::SeqCst);
            })
            .expect("dispatch within queue budget");
            assert!(
                pool.active_worker_count() <= MAX_INBOUND_RPC_WORKERS,
                "active workers {} exceeded cap {}",
                pool.active_worker_count(),
                MAX_INBOUND_RPC_WORKERS
            );
        }
        drop(gate_tx);

        for _ in 0..200 {
            if completed.load(Ordering::SeqCst) == 32 {
                break;
            }
            thread::sleep(Duration::from_millis(10));
        }
        assert_eq!(completed.load(Ordering::SeqCst), 32);
        assert!(pool.active_worker_count() <= MAX_INBOUND_RPC_WORKERS);
    }

    #[test]
    fn acp_invalid_params_and_unavailable_classify_distinctly() {
        // 1. Outbound JSON-RPC -32602 (InvalidParams) -> ClientInvalid / InvalidInput / Report (not Retry).
        let (rpc, _sink, _temp) = spawn_idle_rpc(true);
        let (tx_invalid, rx_invalid) = mpsc::channel();
        let (tx_unavail, rx_unavail) = mpsc::channel();
        {
            let mut st = rpc.state.lock();
            st.pending_rpc.waiters.insert(
                RpcId::Uint(10),
                super::super::rpc::PendingRpcWaiter {
                    method: "session/set_mode".to_string(),
                    tx: tx_invalid,
                },
            );
            st.pending_rpc.waiters.insert(
                RpcId::Uint(11),
                super::super::rpc::PendingRpcWaiter {
                    method: "session/set_mode".to_string(),
                    tx: tx_unavail,
                },
            );
        }

        handle_rpc_response(
            &rpc,
            &json!({
                "jsonrpc": "2.0",
                "id": 10,
                "error": { "code": JSONRPC_INVALID_PARAMS_CODE, "message": "Invalid modeId" }
            }),
        );
        handle_rpc_response(
            &rpc,
            &json!({
                "jsonrpc": "2.0",
                "id": 11,
                "error": { "code": JSONRPC_UNAVAILABLE_CODE, "message": "Backend unavailable" }
            }),
        );

        let invalid_fail = rx_invalid.recv().unwrap().unwrap_err();
        assert_eq!(invalid_fail.port_kind(), PortErrorKind::InvalidInput);
        assert_eq!(invalid_fail.disposition(), ErrorDisposition::ClientInvalid);
        assert_eq!(invalid_fail.user_action(), AcpUserAction::Report);
        let invalid_port: PortError = invalid_fail.into();
        assert_eq!(invalid_port.kind, PortErrorKind::InvalidInput);
        assert_eq!(invalid_port.disposition, ErrorDisposition::ClientInvalid);

        let unavail_fail = rx_unavail.recv().unwrap().unwrap_err();
        assert_eq!(
            unavail_fail.disposition(),
            ErrorDisposition::Retryable {
                retry_after_ms: None
            }
        );
        assert_eq!(unavail_fail.user_action(), AcpUserAction::Retry);

        // 2. Steer response: -32602 InvalidParams -> NotApplied; -32005 Unavailable -> Unknown.
        let (steer_tx_bad, steer_rx_bad) = mpsc::channel();
        let (steer_tx_unavail, steer_rx_unavail) = mpsc::channel();
        {
            let mut st = rpc.state.lock();
            st.steer_waiters.waiters.insert(
                "s-bad".to_string(),
                SteerWaiter {
                    session_id: "sess-1".to_string(),
                    applied_notification_method: "steer/applied".to_string(),
                    rpc_id: 20,
                    target_prompt_id: 1,
                    is_prompt_transport: false,
                    submission_settled: false,
                    turn_completed: false,
                    verdict_tx: steer_tx_bad,
                },
            );
            st.steer_waiters.waiters.insert(
                "s-unavail".to_string(),
                SteerWaiter {
                    session_id: "sess-1".to_string(),
                    applied_notification_method: "steer/applied".to_string(),
                    rpc_id: 21,
                    target_prompt_id: 1,
                    is_prompt_transport: false,
                    submission_settled: false,
                    turn_completed: false,
                    verdict_tx: steer_tx_unavail,
                },
            );
        }
        assert!(handle_steer_rpc_response(
            &rpc,
            20,
            &json!({ "jsonrpc": "2.0", "id": 20, "error": { "code": JSONRPC_INVALID_PARAMS_CODE, "message": "bad steer" } })
        ));
        assert!(handle_steer_rpc_response(
            &rpc,
            21,
            &json!({ "jsonrpc": "2.0", "id": 21, "error": { "code": JSONRPC_UNAVAILABLE_CODE, "message": "busy" } })
        ));
        assert_eq!(
            steer_rx_bad.recv().unwrap().unwrap(),
            SteerVerdict::NotApplied
        );
        assert_eq!(
            steer_rx_unavail.recv().unwrap().unwrap(),
            SteerVerdict::Unknown
        );

        // 3. Inbound terminal/create when session is Closing -> Unavailable (-32005), not InvalidParams (-32602);
        //    mismatched sessionId while Ready -> InvalidParams (-32602).
        let (cap_tx, cap_rx) = mpsc::channel::<String>();
        let cap_script = r#"
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (line.trim()) process.stdout.write("ECHO:" + line + "\n");
});
"#;
        let temp_cap = tempfile::tempdir().unwrap();
        let cap_path = temp_cap.path().join("echo.mjs");
        std::fs::write(&cap_path, cap_script).unwrap();
        let (sup_cap, stdout_cap) = ProcessSupervisor::spawn(
            Path::new("node"),
            &[cap_path.to_string_lossy().into_owned()],
            Some(temp_cap.path()),
            &BTreeMap::new(),
            "test-err-class",
        )
        .unwrap();
        drop(thread::spawn(move || {
            let mut rdr = BufReader::new(stdout_cap);
            let mut line = String::new();
            while rdr.read_line(&mut line).unwrap_or(0) > 0 {
                if let Some(rest) = line.trim().strip_prefix("ECHO:") {
                    drop(cap_tx.send(rest.to_string()));
                }
                line.clear();
            }
        }));
        let state_cap = Arc::new(Mutex::new(ConnState::new("test-err-class")));
        let tm_cap = Arc::new(AcpTerminalManager::new(
            temp_cap.path().to_path_buf(),
            BTreeMap::new(),
        ));
        let rpc_cap = RpcChannel::new_with_terminal(
            sup_cap,
            state_cap,
            Arc::new(RecordingSink::new()),
            Some(tm_cap),
        );
        let pool = InboundRpcPool::new();

        {
            let mut st = rpc_cap.state.lock();
            st.phase = ConnPhase::Closing {
                version: Some(AcpProtocolVersion::V1),
                session_id: Some("sess-1".to_string()),
                was_in_flight: false,
            };
        }
        handle_terminal_request(
            &rpc_cap,
            &pool,
            "terminal/create",
            json!(101),
            json!({ "sessionId": "sess-1", "command": "echo" }),
        );
        let closing_reply: Value =
            serde_json::from_str(&cap_rx.recv_timeout(Duration::from_secs(3)).unwrap()).unwrap();
        assert_eq!(closing_reply["error"]["code"], JSONRPC_UNAVAILABLE_CODE);

        {
            let mut st = rpc_cap.state.lock();
            st.phase = ConnPhase::Ready {
                version: AcpProtocolVersion::V1,
                session_id: "sess-1".to_string(),
            };
        }
        handle_terminal_request(
            &rpc_cap,
            &pool,
            "terminal/create",
            json!(102),
            json!({ "sessionId": "wrong-sess", "command": "echo" }),
        );
        let mismatch_reply: Value =
            serde_json::from_str(&cap_rx.recv_timeout(Duration::from_secs(3)).unwrap()).unwrap();
        assert_eq!(mismatch_reply["error"]["code"], JSONRPC_INVALID_PARAMS_CODE);

        drop(pool);
        rpc_cap.shutdown();
        rpc.shutdown();
    }

    #[test]
    fn subagents_event_notifications_emit_inbound_events_and_enforce_terminal_monotonicity() {
        let (rpc, sink, _temp) = spawn_idle_rpc(false);
        {
            let mut st = rpc.state.lock();
            st.phase = ConnPhase::Ready {
                version: AcpProtocolVersion::V1,
                session_id: "sess-sub-1".to_string(),
            };
            st.advertises_subagent_events = true;
        }
        let frames = [
            json!({
                "jsonrpc": "2.0",
                "method": "_lody/subagents/event",
                "params": {
                    "version": 1,
                    "sessionId": "sess-sub-1",
                    "runId": "run-1",
                    "type": "snapshot",
                    "snapshot": { "state": "running", "name": "worker" }
                }
            }),
            json!({
                "jsonrpc": "2.0",
                "method": "_lody/subagents/event",
                "params": {
                    "version": 1,
                    "sessionId": "sess-sub-1",
                    "runId": "run-1",
                    "type": "snapshot",
                    "snapshot": { "state": "cancelled", "name": "worker", "reason": { "code": "user_cancelled", "message": "Cancelled by user" } }
                }
            }),
            // Regression after terminal cancelled must be ignored.
            json!({
                "jsonrpc": "2.0",
                "method": "_lody/subagents/event",
                "params": {
                    "version": 1,
                    "sessionId": "sess-sub-1",
                    "runId": "run-1",
                    "type": "snapshot",
                    "snapshot": { "state": "running", "name": "worker" }
                }
            }),
        ];
        let mut wire = String::new();
        for f in &frames {
            wire.push_str(&serde_json::to_string(f).unwrap());
            wire.push('\n');
        }
        let pool = InboundRpcPool::new();
        run_stdout_reader_with_limit(
            BufReader::new(wire.as_bytes()),
            &rpc,
            &ReaderCallbacks::default(),
            &pool,
            MAX_ACP_STDOUT_LINE_BYTES,
        );
        drop(pool);
        emit_disconnected_subagents(&rpc);
        let events = sink.events.lock();
        assert_eq!(events.len(), 2);
        match &events[1] {
            AcpInboundEvent::SubagentEvent { event } => {
                assert_eq!(event["runId"], "run-1");
                assert_eq!(event["snapshot"]["state"], "cancelled");
            }
            other => panic!("expected SubagentEvent, got {other:?}"),
        }
        rpc.shutdown();
    }

    #[test]
    fn opening_phase_drops_replayed_subagent_output_but_seeds_running_snapshot() {
        let (rpc, sink, _temp) = spawn_idle_rpc(false);
        {
            let mut st = rpc.state.lock();
            st.phase = ConnPhase::Opening {
                version: AcpProtocolVersion::V1,
                supports_load: true,
                supports_resume: true,
            };
            st.advertises_subagent_events = true;
        }
        let replay_frames = [
            json!({
                "jsonrpc": "2.0",
                "method": "_lody/subagents/event",
                "params": {
                    "version": 1,
                    "sessionId": "sess-load-1",
                    "runId": "run-live",
                    "type": "snapshot",
                    "snapshot": { "state": "running", "name": "worker" }
                }
            }),
            json!({
                "jsonrpc": "2.0",
                "method": "_lody/subagents/event",
                "params": {
                    "version": 1,
                    "sessionId": "sess-load-1",
                    "runId": "run-live",
                    "type": "output",
                    "update": {
                        "sessionUpdate": "agent_message_chunk",
                        "content": { "type": "text", "text": "replayed-text-must-not-duplicate" }
                    }
                }
            }),
        ];
        let mut wire = String::new();
        for f in &replay_frames {
            wire.push_str(&serde_json::to_string(f).unwrap());
            wire.push('\n');
        }
        let pool = InboundRpcPool::new();
        run_stdout_reader_with_limit(
            BufReader::new(wire.as_bytes()),
            &rpc,
            &ReaderCallbacks::default(),
            &pool,
            MAX_ACP_STDOUT_LINE_BYTES,
        );
        assert!(
            sink.events.lock().is_empty(),
            "replayed events during Opening must not be emitted"
        );

        // Transition to Ready and send live output + cancel for the still-running run.
        {
            let mut st = rpc.state.lock();
            st.phase = ConnPhase::Ready {
                version: AcpProtocolVersion::V1,
                session_id: "sess-load-1".to_string(),
            };
        }
        let live_frames = [
            json!({
                "jsonrpc": "2.0",
                "method": "_lody/subagents/event",
                "params": {
                    "version": 1,
                    "sessionId": "sess-load-1",
                    "runId": "run-live",
                    "type": "output",
                    "update": {
                        "sessionUpdate": "agent_message_chunk",
                        "content": { "type": "text", "text": "live-chunk" }
                    }
                }
            }),
            json!({
                "jsonrpc": "2.0",
                "method": "_lody/subagents/event",
                "params": {
                    "version": 1,
                    "sessionId": "sess-load-1",
                    "runId": "run-live",
                    "type": "snapshot",
                    "snapshot": { "state": "cancelled", "name": "worker" }
                }
            }),
        ];
        let mut live_wire = String::new();
        for f in &live_frames {
            live_wire.push_str(&serde_json::to_string(f).unwrap());
            live_wire.push('\n');
        }
        run_stdout_reader_with_limit(
            BufReader::new(live_wire.as_bytes()),
            &rpc,
            &ReaderCallbacks::default(),
            &pool,
            MAX_ACP_STDOUT_LINE_BYTES,
        );
        drop(pool);
        let events = sink.events.lock();
        assert_eq!(events.len(), 2);
        match &events[0] {
            AcpInboundEvent::SubagentEvent { event } => {
                assert_eq!(event["update"]["content"]["text"], "live-chunk");
            }
            other => panic!("expected live output SubagentEvent, got {other:?}"),
        }
        match &events[1] {
            AcpInboundEvent::SubagentEvent { event } => {
                assert_eq!(event["snapshot"]["state"], "cancelled");
            }
            other => panic!("expected cancelled SubagentEvent, got {other:?}"),
        }
        rpc.shutdown();
    }

    #[test]
    fn v2_child_session_lifecycle_stream_tools_cancel_and_disconnect() {
        let (rpc, sink, _temp) = spawn_idle_rpc(false);
        {
            let mut st = rpc.state.lock();
            st.phase = ConnPhase::InTurn {
                version: AcpProtocolVersion::V2,
                session_id: "root-v2".to_string(),
                prompt_rpc_id: 1,
                v2_prompt_accepted: true,
            };
        }
        let frames = [
            // 1. Parent announces child session
            json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": "root-v2",
                    "update": {
                        "sessionUpdate": "subagent_update",
                        "sessionId": "child-1",
                        "title": "Code explorer",
                        "state": { "state": "running" },
                        "capabilities": { "cancel": {} }
                    }
                }
            }),
            // 2. Child streams text, thought, tool call, and plan
            json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": "child-1",
                    "update": {
                        "sessionUpdate": "agent_message_chunk",
                        "messageId": "m-1",
                        "content": { "type": "text", "text": "Inspecting repo" }
                    }
                }
            }),
            json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": "child-1",
                    "update": {
                        "sessionUpdate": "tool_call_update",
                        "toolCallId": "tc-child-1",
                        "title": "Read Cargo.toml",
                        "status": "completed"
                    }
                }
            }),
            json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": "child-1",
                    "update": {
                        "sessionUpdate": "plan_update",
                        "plan": {
                            "type": "items",
                            "entries": [{ "content": "Check crates", "priority": "high", "status": "completed" }]
                        }
                    }
                }
            }),
            // 3. Child finishes with completed state
            json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": "child-1",
                    "update": {
                        "sessionUpdate": "state_update",
                        "state": "idle",
                        "stopReason": "end_turn"
                    }
                }
            }),
            // 4. Second child cancelled on turn cancel
            json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": "root-v2",
                    "update": {
                        "sessionUpdate": "subagent_update",
                        "sessionId": "child-2",
                        "title": "Cancelled worker",
                        "state": { "state": "running" }
                    }
                }
            }),
            json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": "root-v2",
                    "update": {
                        "sessionUpdate": "subagent_update",
                        "sessionId": "child-2",
                        "state": { "state": "idle", "stopReason": "cancelled" }
                    }
                }
            }),
            // 5. Third child still running when stdout hits EOF (process exit)
            json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": "root-v2",
                    "update": {
                        "sessionUpdate": "subagent_update",
                        "sessionId": "child-3",
                        "title": "Interrupted worker",
                        "state": { "state": "running" }
                    }
                }
            }),
        ];
        let mut wire = String::new();
        for f in &frames {
            wire.push_str(&serde_json::to_string(f).unwrap());
            wire.push('\n');
        }
        let pool = InboundRpcPool::new();
        run_stdout_reader_with_limit(
            BufReader::new(wire.as_bytes()),
            &rpc,
            &ReaderCallbacks::default(),
            &pool,
            MAX_ACP_STDOUT_LINE_BYTES,
        );
        drop(pool);
        emit_disconnected_subagents(&rpc);

        {
            let st = rpc.state.lock();
            assert!(st.v2_child_session_ids.contains("child-1"));
            assert!(st.v2_child_session_ids.contains("child-2"));
            assert!(st.v2_child_session_ids.contains("child-3"));
        }

        let subagent_events: Vec<Value> = sink
            .events
            .lock()
            .iter()
            .filter_map(|ev| match ev {
                AcpInboundEvent::SubagentEvent { event } => Some(event.clone()),
                _ => None,
            })
            .collect();
        // child-1: snapshot(running), output(text), output(tool), output(plan), snapshot(completed)
        // child-2: snapshot(running), snapshot(cancelled)
        // child-3: snapshot(running), EOF disconnect snapshot(unknown)
        assert_eq!(subagent_events.len(), 9, "events={subagent_events:#?}");
        assert_eq!(subagent_events[0]["runId"], "child-1");
        assert_eq!(subagent_events[0]["snapshot"]["state"], "running");
        assert_eq!(subagent_events[0]["snapshot"]["name"], "Code explorer");
        assert_eq!(subagent_events[0]["snapshot"]["support"]["cancel"], true);
        assert_eq!(
            subagent_events[1]["update"]["content"]["text"],
            "Inspecting repo"
        );
        assert_eq!(subagent_events[2]["update"]["toolCallId"], "tc-child-1");
        assert_eq!(subagent_events[3]["update"]["sessionUpdate"], "plan");
        assert_eq!(subagent_events[4]["snapshot"]["state"], "completed");
        assert_eq!(subagent_events[6]["runId"], "child-2");
        assert_eq!(subagent_events[6]["snapshot"]["state"], "cancelled");
        assert_eq!(
            subagent_events[6]["snapshot"]["reason"]["code"],
            "cancelled"
        );
        assert_eq!(subagent_events[8]["runId"], "child-3");
        assert_eq!(subagent_events[8]["snapshot"]["state"], "unknown");
        assert_eq!(subagent_events[8]["snapshot"]["outputIncomplete"], true);
        assert_eq!(
            subagent_events[8]["snapshot"]["reason"]["code"],
            "disconnected"
        );
        rpc.shutdown();
    }

    #[test]
    fn v2_opening_phase_drops_replayed_child_output_but_seeds_running_subagent() {
        let (rpc, sink, _temp) = spawn_idle_rpc(false);
        {
            let mut st = rpc.state.lock();
            st.phase = ConnPhase::Opening {
                version: AcpProtocolVersion::V2,
                supports_load: true,
                supports_resume: true,
            };
        }
        let replay = [
            json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": "root-v2",
                    "update": {
                        "sessionUpdate": "subagent_update",
                        "sessionId": "child-replayed",
                        "title": "Still running",
                        "state": { "state": "running" }
                    }
                }
            }),
            json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": "child-replayed",
                    "update": {
                        "sessionUpdate": "agent_message_chunk",
                        "content": { "type": "text", "text": "replayed-child-output-dropped" }
                    }
                }
            }),
        ];
        let mut wire = String::new();
        for f in &replay {
            wire.push_str(&serde_json::to_string(f).unwrap());
            wire.push('\n');
        }
        let pool = InboundRpcPool::new();
        run_stdout_reader_with_limit(
            BufReader::new(wire.as_bytes()),
            &rpc,
            &ReaderCallbacks::default(),
            &pool,
            MAX_ACP_STDOUT_LINE_BYTES,
        );
        assert!(
            sink.events.lock().is_empty(),
            "replayed V2 child output must not be emitted during Opening"
        );

        // Transition to Ready and verify post-open live output is accepted.
        {
            let mut st = rpc.state.lock();
            assert!(st.v2_child_session_ids.contains("child-replayed"));
            st.phase = ConnPhase::Ready {
                version: AcpProtocolVersion::V2,
                session_id: "root-v2".to_string(),
            };
        }
        let live = json!({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": {
                "sessionId": "child-replayed",
                "update": {
                    "sessionUpdate": "agent_message_chunk",
                    "content": { "type": "text", "text": "live-after-reopen" }
                }
            }
        });
        let live_wire = format!("{}\n", serde_json::to_string(&live).unwrap());
        run_stdout_reader_with_limit(
            BufReader::new(live_wire.as_bytes()),
            &rpc,
            &ReaderCallbacks::default(),
            &pool,
            MAX_ACP_STDOUT_LINE_BYTES,
        );
        drop(pool);
        let subagent_events: Vec<Value> = sink
            .events
            .lock()
            .iter()
            .filter_map(|ev| match ev {
                AcpInboundEvent::SubagentEvent { event } => Some(event.clone()),
                _ => None,
            })
            .collect();
        assert_eq!(subagent_events[0]["runId"], "child-replayed");
        assert_eq!(
            subagent_events[0]["update"]["content"]["text"],
            "live-after-reopen"
        );
        rpc.shutdown();
    }

    #[test]
    fn v2_child_permission_request_routes_to_user_and_unknown_session_cancels() {
        let (rpc, sink, _temp) = spawn_idle_rpc(false);
        {
            let mut st = rpc.state.lock();
            st.phase = ConnPhase::InTurn {
                version: AcpProtocolVersion::V2,
                session_id: "root-v2".to_string(),
                prompt_rpc_id: 1,
                v2_prompt_accepted: true,
            };
            st.v2_child_session_ids.insert("child-perm".to_string());
        }
        let frames = [
            // Unknown detached session -> auto-cancelled, never emitted to user.
            json!({
                "jsonrpc": "2.0",
                "id": 77,
                "method": "session/request_permission",
                "params": {
                    "sessionId": "foreign-session",
                    "subject": { "toolCall": { "toolCallId": "tc-foreign", "title": "Foreign" } },
                    "options": [{ "optionId": "allow", "kind": "allow_once" }]
                }
            }),
            // Known child session -> reaches user with exact request id 78.
            json!({
                "jsonrpc": "2.0",
                "id": 78,
                "method": "session/request_permission",
                "params": {
                    "sessionId": "child-perm",
                    "subject": { "toolCall": { "toolCallId": "tc-child", "title": "Run tests" } },
                    "options": [{ "optionId": "allow_once", "kind": "allow_once" }]
                }
            }),
        ];
        let mut wire = String::new();
        for f in &frames {
            wire.push_str(&serde_json::to_string(f).unwrap());
            wire.push('\n');
        }
        let pool = InboundRpcPool::new();
        run_stdout_reader_with_limit(
            BufReader::new(wire.as_bytes()),
            &rpc,
            &ReaderCallbacks::default(),
            &pool,
            MAX_ACP_STDOUT_LINE_BYTES,
        );
        drop(pool);
        emit_disconnected_subagents(&rpc);

        let perms: Vec<(String, String, String)> = sink
            .events
            .lock()
            .iter()
            .filter_map(|ev| match ev {
                AcpInboundEvent::PermissionRequest {
                    request_id,
                    tool_call_id,
                    title,
                    ..
                } => Some((request_id.clone(), tool_call_id.clone(), title.clone())),
                _ => None,
            })
            .collect();
        assert_eq!(
            perms,
            vec![(
                "78".to_string(),
                "tc-child".to_string(),
                "Run tests".to_string()
            )]
        );
        // Verify replying to request "78" writes back JSON-RPC id 78 to the agent.
        let reply_effects = rpc
            .state
            .lock()
            .apply(ConnEvent::ReplyPermission {
                request_id: "78".to_string(),
                outcome_json: json!({ "outcome": "selected", "optionId": "allow_once" }),
            })
            .unwrap();
        assert!(matches!(
            reply_effects.as_slice(),
            [ConnEffect::WriteJson(msg)]
                if msg["id"] == json!(78)
                    && msg["result"]["outcome"]["optionId"] == "allow_once"
        ));
        rpc.shutdown();
    }

    #[test]
    fn v2_child_whole_agent_message_without_chunks_appears_once() {
        let (rpc, sink, _temp) = spawn_idle_rpc(false);
        {
            let mut st = rpc.state.lock();
            st.phase = ConnPhase::InTurn {
                version: AcpProtocolVersion::V2,
                session_id: "root-v2".to_string(),
                prompt_rpc_id: 1,
                v2_prompt_accepted: true,
            };
        }
        let frames = [
            json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": "root-v2",
                    "update": {
                        "sessionUpdate": "subagent_update",
                        "sessionId": "child-whole",
                        "title": "Whole reply worker",
                        "state": { "state": "running" }
                    }
                }
            }),
            json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": "child-whole",
                    "update": {
                        "sessionUpdate": "agent_message",
                        "messageId": "msg-whole-1",
                        "content": [{ "type": "text", "text": "Final answer in one message" }]
                    }
                }
            }),
        ];
        let mut wire = String::new();
        for f in &frames {
            wire.push_str(&serde_json::to_string(f).unwrap());
            wire.push('\n');
        }
        let pool = InboundRpcPool::new();
        run_stdout_reader_with_limit(
            BufReader::new(wire.as_bytes()),
            &rpc,
            &ReaderCallbacks::default(),
            &pool,
            MAX_ACP_STDOUT_LINE_BYTES,
        );
        drop(pool);

        let texts: Vec<String> = sink
            .events
            .lock()
            .iter()
            .filter_map(|ev| match ev {
                AcpInboundEvent::SubagentEvent { event }
                    if event["type"] == "output"
                        && event["update"]["sessionUpdate"] == "agent_message_chunk" =>
                {
                    event["update"]["content"]["text"]
                        .as_str()
                        .map(ToOwned::to_owned)
                }
                _ => None,
            })
            .collect();
        assert_eq!(texts, vec!["Final answer in one message".to_string()]);
        rpc.shutdown();
    }

    #[test]
    fn v2_child_streamed_chunks_then_agent_message_same_id_does_not_duplicate() {
        let (rpc, sink, _temp) = spawn_idle_rpc(false);
        {
            let mut st = rpc.state.lock();
            st.phase = ConnPhase::InTurn {
                version: AcpProtocolVersion::V2,
                session_id: "root-v2".to_string(),
                prompt_rpc_id: 1,
                v2_prompt_accepted: true,
            };
        }
        let frames = [
            json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": "root-v2",
                    "update": {
                        "sessionUpdate": "subagent_update",
                        "sessionId": "child-stream",
                        "title": "Streaming worker",
                        "state": { "state": "running" }
                    }
                }
            }),
            json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": "child-stream",
                    "update": {
                        "sessionUpdate": "agent_message_chunk",
                        "messageId": "msg-stream-1",
                        "content": { "type": "text", "text": "Hello " }
                    }
                }
            }),
            json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": "child-stream",
                    "update": {
                        "sessionUpdate": "agent_message_chunk",
                        "messageId": "msg-stream-1",
                        "content": { "type": "text", "text": "world" }
                    }
                }
            }),
            // Redundant final snapshot with same messageId and identical concatenated text
            json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": "child-stream",
                    "update": {
                        "sessionUpdate": "agent_message",
                        "messageId": "msg-stream-1",
                        "content": [{ "type": "text", "text": "Hello world" }]
                    }
                }
            }),
            // Non-redundant whole message with a new messageId must still be emitted
            json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": "child-stream",
                    "update": {
                        "sessionUpdate": "agent_message",
                        "messageId": "msg-stream-2",
                        "content": [{ "type": "text", "text": "Second message" }]
                    }
                }
            }),
        ];
        let mut wire = String::new();
        for f in &frames {
            wire.push_str(&serde_json::to_string(f).unwrap());
            wire.push('\n');
        }
        let pool = InboundRpcPool::new();
        run_stdout_reader_with_limit(
            BufReader::new(wire.as_bytes()),
            &rpc,
            &ReaderCallbacks::default(),
            &pool,
            MAX_ACP_STDOUT_LINE_BYTES,
        );
        drop(pool);

        let texts: Vec<String> = sink
            .events
            .lock()
            .iter()
            .filter_map(|ev| match ev {
                AcpInboundEvent::SubagentEvent { event }
                    if event["type"] == "output"
                        && event["update"]["sessionUpdate"] == "agent_message_chunk" =>
                {
                    event["update"]["content"]["text"]
                        .as_str()
                        .map(ToOwned::to_owned)
                }
                _ => None,
            })
            .collect();
        assert_eq!(
            texts,
            vec![
                "Hello ".to_string(),
                "world".to_string(),
                "Second message".to_string()
            ]
        );
        rpc.shutdown();
    }

    #[test]
    fn v2_unannounced_session_update_creates_no_card_and_cancels_permission() {
        let (rpc, sink, _temp) = spawn_idle_rpc(false);
        {
            let mut st = rpc.state.lock();
            st.phase = ConnPhase::InTurn {
                version: AcpProtocolVersion::V2,
                session_id: "root-v2".to_string(),
                prompt_rpc_id: 1,
                v2_prompt_accepted: true,
            };
        }
        let frames = [
            // Update from an unannounced foreign session must be dropped (not registered).
            json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": "unannounced-sess",
                    "update": {
                        "sessionUpdate": "agent_message_chunk",
                        "content": { "type": "text", "text": "should not create card" }
                    }
                }
            }),
            // Subsequent permission request from that same unannounced session must be cancelled.
            json!({
                "jsonrpc": "2.0",
                "id": 91,
                "method": "session/request_permission",
                "params": {
                    "sessionId": "unannounced-sess",
                    "subject": { "toolCall": { "toolCallId": "tc-rogue", "title": "Rogue" } },
                    "options": [{ "optionId": "allow", "kind": "allow_once" }]
                }
            }),
        ];
        let mut wire = String::new();
        for f in &frames {
            wire.push_str(&serde_json::to_string(f).unwrap());
            wire.push('\n');
        }
        let pool = InboundRpcPool::new();
        run_stdout_reader_with_limit(
            BufReader::new(wire.as_bytes()),
            &rpc,
            &ReaderCallbacks::default(),
            &pool,
            MAX_ACP_STDOUT_LINE_BYTES,
        );
        drop(pool);

        assert!(
            !rpc.state
                .lock()
                .v2_child_session_ids
                .contains("unannounced-sess"),
            "unannounced session must not be registered as a child"
        );
        assert!(
            sink.events.lock().is_empty(),
            "unannounced session must neither emit subagent card nor surface permission request"
        );
        rpc.shutdown();
    }

    #[test]
    fn v2_root_whole_agent_message_and_streamed_dedup() {
        let (rpc, sink, _temp) = spawn_idle_rpc(false);
        {
            let mut st = rpc.state.lock();
            st.phase = ConnPhase::InTurn {
                version: AcpProtocolVersion::V2,
                session_id: "root-v2".to_string(),
                prompt_rpc_id: 1,
                v2_prompt_accepted: true,
            };
        }
        let frames = [
            // Whole main reply with no prior chunks
            json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": "root-v2",
                    "update": {
                        "sessionUpdate": "agent_message",
                        "messageId": "root-msg-1",
                        "content": [{ "type": "text", "text": "Whole main reply" }]
                    }
                }
            }),
            // Streamed chunks followed by redundant agent_message snapshot with same messageId
            json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": "root-v2",
                    "update": {
                        "sessionUpdate": "agent_message_chunk",
                        "messageId": "root-msg-2",
                        "content": { "type": "text", "text": "Part A + " }
                    }
                }
            }),
            json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": "root-v2",
                    "update": {
                        "sessionUpdate": "agent_message_chunk",
                        "messageId": "root-msg-2",
                        "content": { "type": "text", "text": "Part B" }
                    }
                }
            }),
            json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": "root-v2",
                    "update": {
                        "sessionUpdate": "agent_message",
                        "messageId": "root-msg-2",
                        "content": [{ "type": "text", "text": "Part A + Part B" }]
                    }
                }
            }),
        ];
        let mut wire = String::new();
        for f in &frames {
            wire.push_str(&serde_json::to_string(f).unwrap());
            wire.push('\n');
        }
        let pool = InboundRpcPool::new();
        run_stdout_reader_with_limit(
            BufReader::new(wire.as_bytes()),
            &rpc,
            &ReaderCallbacks::default(),
            &pool,
            MAX_ACP_STDOUT_LINE_BYTES,
        );
        drop(pool);

        let texts: Vec<String> = sink
            .events
            .lock()
            .iter()
            .filter_map(|ev| match ev {
                AcpInboundEvent::MessageChunk { text } => Some(text.clone()),
                _ => None,
            })
            .collect();
        assert_eq!(
            texts,
            vec![
                "Whole main reply".to_string(),
                "Part A + ".to_string(),
                "Part B".to_string()
            ]
        );
        rpc.shutdown();
    }

    #[test]
    fn v2_root_tool_call_content_chunk_streams_and_final_update_does_not_duplicate() {
        let (rpc, sink, _temp) = spawn_idle_rpc(false);
        {
            let mut st = rpc.state.lock();
            st.phase = ConnPhase::InTurn {
                version: AcpProtocolVersion::V2,
                session_id: "root-v2".to_string(),
                prompt_rpc_id: 1,
                v2_prompt_accepted: true,
            };
        }
        let frames = [
            json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": "root-v2",
                    "update": {
                        "sessionUpdate": "tool_call_update",
                        "toolCallId": "tc-1",
                        "title": "Run tests",
                        "status": "in_progress"
                    }
                }
            }),
            json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": "root-v2",
                    "update": {
                        "sessionUpdate": "tool_call_content_chunk",
                        "toolCallId": "tc-1",
                        "content": {
                            "type": "content",
                            "content": { "type": "text", "text": "line 1\n" }
                        }
                    }
                }
            }),
            // Non-text block must be ignored.
            json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": "root-v2",
                    "update": {
                        "sessionUpdate": "tool_call_content_chunk",
                        "toolCallId": "tc-1",
                        "content": {
                            "type": "diff",
                            "path": "a.rs",
                            "oldText": "",
                            "newText": "x"
                        }
                    }
                }
            }),
            json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": "root-v2",
                    "update": {
                        "sessionUpdate": "tool_call_content_chunk",
                        "toolCallId": "tc-1",
                        "content": {
                            "type": "content",
                            "content": { "type": "text", "text": "line 2\n" }
                        }
                    }
                }
            }),
            // Final tool_call_update carrying full content replaces streamed chunks without duplicating.
            json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": "root-v2",
                    "update": {
                        "sessionUpdate": "tool_call_update",
                        "toolCallId": "tc-1",
                        "status": "completed",
                        "content": [
                            {
                                "type": "content",
                                "content": { "type": "text", "text": "line 1\nline 2\n" }
                            }
                        ]
                    }
                }
            }),
            // Second tool call: chunks followed by final update with no content field.
            json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": "root-v2",
                    "update": {
                        "sessionUpdate": "tool_call_content_chunk",
                        "toolCallId": "tc-2",
                        "content": {
                            "type": "content",
                            "content": { "type": "text", "text": "chunk A" }
                        }
                    }
                }
            }),
            json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": "root-v2",
                    "update": {
                        "sessionUpdate": "tool_call_content_chunk",
                        "toolCallId": "tc-2",
                        "content": {
                            "type": "content",
                            "content": { "type": "text", "text": "chunk B" }
                        }
                    }
                }
            }),
            json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": "root-v2",
                    "update": {
                        "sessionUpdate": "tool_call_update",
                        "toolCallId": "tc-2",
                        "title": "Chunked",
                        "status": "completed"
                    }
                }
            }),
        ];
        let mut wire = String::new();
        for f in &frames {
            wire.push_str(&serde_json::to_string(f).unwrap());
            wire.push('\n');
        }
        let pool = InboundRpcPool::new();
        run_stdout_reader_with_limit(
            BufReader::new(wire.as_bytes()),
            &rpc,
            &ReaderCallbacks::default(),
            &pool,
            MAX_ACP_STDOUT_LINE_BYTES,
        );
        drop(pool);

        let tc1: Vec<(String, Option<Value>)> = sink
            .events
            .lock()
            .iter()
            .filter_map(|ev| match ev {
                AcpInboundEvent::ToolCallDetail {
                    tool_call_id,
                    status,
                    content,
                    ..
                } if tool_call_id == "tc-1" => Some((status.clone(), content.clone())),
                _ => None,
            })
            .collect();
        assert_eq!(
            tc1.len(),
            4,
            "expected initial + 2 text chunks + final update"
        );
        assert_eq!(tc1[0], ("in_progress".to_string(), None));
        assert_eq!(
            tc1[1],
            (
                "in_progress".to_string(),
                Some(json!([
                    { "type": "content", "content": { "type": "text", "text": "line 1\n" } }
                ]))
            )
        );
        assert_eq!(
            tc1[2],
            (
                "in_progress".to_string(),
                Some(json!([
                    { "type": "content", "content": { "type": "text", "text": "line 1\n" } },
                    { "type": "content", "content": { "type": "text", "text": "line 2\n" } }
                ]))
            )
        );
        assert_eq!(
            tc1[3],
            (
                "completed".to_string(),
                Some(json!([
                    { "type": "content", "content": { "type": "text", "text": "line 1\nline 2\n" } }
                ]))
            )
        );

        let tc2: Vec<(String, Option<Value>)> = sink
            .events
            .lock()
            .iter()
            .filter_map(|ev| match ev {
                AcpInboundEvent::ToolCallDetail {
                    tool_call_id,
                    status,
                    content,
                    ..
                } if tool_call_id == "tc-2" => Some((status.clone(), content.clone())),
                _ => None,
            })
            .collect();
        assert_eq!(tc2.len(), 3, "expected 2 text chunks + final update");
        assert_eq!(
            tc2[0].1,
            Some(json!([
                { "type": "content", "content": { "type": "text", "text": "chunk A" } }
            ]))
        );
        assert_eq!(
            tc2[1].1,
            Some(json!([
                { "type": "content", "content": { "type": "text", "text": "chunk A" } },
                { "type": "content", "content": { "type": "text", "text": "chunk B" } }
            ]))
        );
        assert_eq!(tc2[2], ("completed".to_string(), None));
        rpc.shutdown();
    }

    #[test]
    fn v2_child_tool_call_content_chunk_streams_and_final_update_does_not_duplicate() {
        let (rpc, sink, _temp) = spawn_idle_rpc(false);
        {
            let mut st = rpc.state.lock();
            st.phase = ConnPhase::InTurn {
                version: AcpProtocolVersion::V2,
                session_id: "root-v2".to_string(),
                prompt_rpc_id: 1,
                v2_prompt_accepted: true,
            };
        }
        let frames = [
            json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": "root-v2",
                    "update": {
                        "sessionUpdate": "subagent_update",
                        "sessionId": "child-tc",
                        "name": "Worker",
                        "state": { "state": "running" }
                    }
                }
            }),
            json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": "child-tc",
                    "update": {
                        "sessionUpdate": "tool_call_update",
                        "toolCallId": "child-tc-1",
                        "title": "Child cmd",
                        "status": "in_progress"
                    }
                }
            }),
            json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": "child-tc",
                    "update": {
                        "sessionUpdate": "tool_call_content_chunk",
                        "toolCallId": "child-tc-1",
                        "content": {
                            "type": "content",
                            "content": { "type": "text", "text": "part 1 " }
                        }
                    }
                }
            }),
            // Non-text content block must be ignored.
            json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": "child-tc",
                    "update": {
                        "sessionUpdate": "tool_call_content_chunk",
                        "toolCallId": "child-tc-1",
                        "content": {
                            "type": "content",
                            "content": { "type": "image", "data": "abc" }
                        }
                    }
                }
            }),
            json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": "child-tc",
                    "update": {
                        "sessionUpdate": "tool_call_content_chunk",
                        "toolCallId": "child-tc-1",
                        "content": {
                            "type": "content",
                            "content": { "type": "text", "text": "part 2" }
                        }
                    }
                }
            }),
            json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": "child-tc",
                    "update": {
                        "sessionUpdate": "tool_call_update",
                        "toolCallId": "child-tc-1",
                        "status": "completed",
                        "content": [
                            {
                                "type": "content",
                                "content": { "type": "text", "text": "part 1 part 2" }
                            }
                        ]
                    }
                }
            }),
        ];
        let mut wire = String::new();
        for f in &frames {
            wire.push_str(&serde_json::to_string(f).unwrap());
            wire.push('\n');
        }
        let pool = InboundRpcPool::new();
        run_stdout_reader_with_limit(
            BufReader::new(wire.as_bytes()),
            &rpc,
            &ReaderCallbacks::default(),
            &pool,
            MAX_ACP_STDOUT_LINE_BYTES,
        );
        drop(pool);

        let tool_updates: Vec<Value> = sink
            .events
            .lock()
            .iter()
            .filter_map(|ev| match ev {
                AcpInboundEvent::SubagentEvent { event }
                    if event.get("type").and_then(Value::as_str) == Some("output")
                        && event.pointer("/update/toolCallId").and_then(Value::as_str)
                            == Some("child-tc-1") =>
                {
                    event.get("update").cloned()
                }
                _ => None,
            })
            .collect();
        assert_eq!(
            tool_updates.len(),
            4,
            "expected initial + 2 text chunks + final update"
        );
        assert_eq!(tool_updates[0].get("content"), None);
        assert_eq!(
            tool_updates[1].get("content"),
            Some(&json!([
                { "type": "content", "content": { "type": "text", "text": "part 1 " } }
            ]))
        );
        assert_eq!(
            tool_updates[2].get("content"),
            Some(&json!([
                { "type": "content", "content": { "type": "text", "text": "part 1 " } },
                { "type": "content", "content": { "type": "text", "text": "part 2" } }
            ]))
        );
        assert_eq!(
            tool_updates[3].get("content"),
            Some(&json!([
                { "type": "content", "content": { "type": "text", "text": "part 1 part 2" } }
            ]))
        );
        rpc.shutdown();
    }

    #[test]
    fn elicitation_create_preserves_raw_json_property_order() {
        let (rpc, sink, _temp) = spawn_idle_rpc(false);
        {
            let mut st = rpc.state.lock();
            st.phase = ConnPhase::InTurn {
                version: AcpProtocolVersion::V2,
                session_id: "root-v2".to_string(),
                prompt_rpc_id: 1,
                v2_prompt_accepted: true,
            };
        }
        // Raw JSON text (NOT json!()) with keys intentionally out of alphabetical order.
        let wire = concat!(
            r#"{"jsonrpc":"2.0","id":77,"method":"elicitation/create","params":{"mode":"form","sessionId":"root-v2","toolCallId":"tc-ord","message":"Order test","_meta":{"ai.lody/elicitation":{"version":1,"autoResolveAfterSeconds":90}},"requestedSchema":{"type":"object","properties":{"question_2":{"type":"string","title":"Q2","description":"Second","oneOf":[{"const":"a","title":"a"}]},"question_10":{"type":"string","title":"Q10","description":"Tenth","oneOf":[{"const":"b","title":"b"}]},"zeta":{"type":"string","title":"Z","description":"Last alpha","oneOf":[{"const":"c","title":"c"}]},"alpha":{"type":"string","title":"A","description":"First alpha","oneOf":[{"const":"d","title":"d"}]}}}}}"#,
            "\n"
        );
        let pool = InboundRpcPool::new();
        run_stdout_reader_with_limit(
            BufReader::new(wire.as_bytes()),
            &rpc,
            &ReaderCallbacks::default(),
            &pool,
            MAX_ACP_STDOUT_LINE_BYTES,
        );
        drop(pool);

        let events = sink.events.lock();
        let meta = events
            .iter()
            .find_map(|ev| match ev {
                AcpInboundEvent::PermissionRequest {
                    request_id,
                    meta: Some(m),
                    ..
                } if request_id == "77" => Some(m),
                _ => None,
            })
            .expect("elicitation bridged to PermissionRequest");
        let ids: Vec<&str> = meta["ai.lody/elicitation"]["questions"]
            .as_array()
            .expect("questions array")
            .iter()
            .map(|q| q["id"].as_str().expect("question id"))
            .collect();
        assert_eq!(ids, vec!["question_2", "question_10", "zeta", "alpha"]);
        rpc.shutdown();
    }

    #[test]
    fn v1_live_session_advertises_fs_and_handles_read_write_missing_and_mismatch() {
        let temp = tempfile::tempdir().expect("tempdir");
        let script = temp.path().join("fs-agent.js");
        let record = temp.path().join("results.json");
        std::fs::write(
            &script,
            r#"
const fs = require('node:fs');
const readline = require('node:readline');
const recordPath = process.argv[2];
const rl = readline.createInterface({ input: process.stdin });
const results = {};
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\n');
let pendingPromptId = null;
let step = 0;

rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    results.fsCap = msg.params.clientCapabilities.fs;
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: { protocolVersion: 1, agentInfo: { name: 'fs-test', version: '1' }, agentCapabilities: {} },
    });
  } else if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'fs-s1' } });
  } else if (msg.method === 'session/prompt') {
    pendingPromptId = msg.id;
    step = 1;
    send({
      jsonrpc: '2.0',
      id: 101,
      method: 'fs/write_text_file',
      params: { sessionId: 'fs-s1', path: 'sub/note.txt', content: 'l1\nl2\nl3\n' },
    });
  } else if (msg.id === 101) {
    results.writeRes = msg.result;
    send({
      jsonrpc: '2.0',
      id: 102,
      method: 'fs/read_text_file',
      params: { sessionId: 'fs-s1', path: 'sub/note.txt', line: 2, limit: 1 },
    });
  } else if (msg.id === 102) {
    results.readRes = msg.result;
    send({
      jsonrpc: '2.0',
      id: 103,
      method: 'fs/read_text_file',
      params: { sessionId: 'fs-s1', path: 'missing.txt' },
    });
  } else if (msg.id === 103) {
    results.missingErr = msg.error;
    send({
      jsonrpc: '2.0',
      id: 104,
      method: 'fs/read_text_file',
      params: { sessionId: 'wrong-sid', path: 'sub/note.txt' },
    });
  } else if (msg.id === 104) {
    results.mismatchErr = msg.error;
    fs.writeFileSync(recordPath, JSON.stringify(results));
    send({ jsonrpc: '2.0', id: pendingPromptId, result: { stopReason: 'end_turn' } });
  }
});
"#,
        )
        .expect("write script");

        struct DoneSink(std::sync::mpsc::Sender<()>);
        impl AcpEventSink for DoneSink {
            fn on_acp_event(&self, event: AcpInboundEvent) {
                if matches!(event, AcpInboundEvent::PromptFinished { .. }) {
                    self.0.send(()).log_warn_if_err("fs_test.done_signal");
                }
            }
        }
        let (done_tx, done_rx) = std::sync::mpsc::channel();
        let sink = Arc::new(DoneSink(done_tx));
        let session = crate::session::StdioAcpSession::spawn(
            &lody_ports::AcpSpawnSpec {
                adapter_id: "fs-test".to_string(),
                command: std::path::PathBuf::from("node"),
                args: vec![
                    script.to_string_lossy().into_owned(),
                    record.to_string_lossy().into_owned(),
                ],
                cwd: temp.path().to_path_buf(),
                env: std::collections::BTreeMap::new(),
                mcp_mounts: vec![],
                resume_session_id: None,
                session_config: None,
            },
            sink,
            Duration::from_secs(10),
        )
        .expect("spawn fs-test");

        lody_ports::AcpSessionPort::send_prompt(&session, "run fs checks").expect("send prompt");
        done_rx
            .recv_timeout(Duration::from_secs(10))
            .expect("prompt finished signal");
        let recorded: Value =
            serde_json::from_str(&std::fs::read_to_string(&record).expect("read results"))
                .expect("parse results");
        assert_eq!(
            recorded["fsCap"],
            json!({ "readTextFile": true, "writeTextFile": true })
        );
        assert_eq!(recorded["writeRes"], json!({}));
        assert_eq!(recorded["readRes"], json!({ "content": "l2" }));
        assert_eq!(recorded["missingErr"]["code"], json!(-32002));
        assert_eq!(
            recorded["missingErr"]["data"]["uri"],
            json!(temp.path().join("missing.txt").to_string_lossy())
        );
        assert_eq!(recorded["mismatchErr"]["code"], json!(-32602));
        assert!(
            recorded["mismatchErr"]["message"]
                .as_str()
                .expect("msg")
                .contains("Mismatched ACP session")
        );
        session.rpc.shutdown();
    }

    #[test]
    fn v2_live_session_expands_leading_slash_skill_from_session_new_commands() {
        let temp = tempfile::tempdir().expect("tempdir");
        let script = temp.path().join("v2-skill-agent.js");
        let record = temp.path().join("prompt.json");
        std::fs::write(
            &script,
            r#"
const fs = require('node:fs');
const readline = require('node:readline');
const recordPath = process.argv[2];
const rl = readline.createInterface({ input: process.stdin });
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\n');

rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 2,
        info: { name: 'skill-test', version: '1' },
        capabilities: { session: { prompt: { skill: {} } } },
      },
    });
  } else if (msg.method === 'session/new') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: 'sk-s1',
        availableCommands: [{ type: 'skill', name: 'effect-ts', description: 'Effect' }],
      },
    });
  } else if (msg.method === 'session/prompt') {
    fs.writeFileSync(recordPath, JSON.stringify(msg.params.prompt));
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
  }
});
"#,
        )
        .expect("write script");

        struct DoneSink(std::sync::mpsc::Sender<()>);
        impl AcpEventSink for DoneSink {
            fn on_acp_event(&self, event: AcpInboundEvent) {
                if matches!(event, AcpInboundEvent::PromptFinished { .. }) {
                    self.0.send(()).log_warn_if_err("skill_test.done_signal");
                }
            }
        }
        let (done_tx, done_rx) = std::sync::mpsc::channel();
        let session = crate::session::StdioAcpSession::spawn(
            &lody_ports::AcpSpawnSpec {
                adapter_id: "skill-test".to_string(),
                command: std::path::PathBuf::from("node"),
                args: vec![
                    script.to_string_lossy().into_owned(),
                    record.to_string_lossy().into_owned(),
                ],
                cwd: temp.path().to_path_buf(),
                env: std::collections::BTreeMap::new(),
                mcp_mounts: vec![],
                resume_session_id: None,
                session_config: None,
            },
            Arc::new(DoneSink(done_tx)),
            Duration::from_secs(10),
        )
        .expect("spawn skill-test");

        lody_ports::AcpSessionPort::send_prompt(&session, "  /effect-ts   review this")
            .expect("send prompt");
        done_rx
            .recv_timeout(Duration::from_secs(10))
            .expect("prompt finished signal");
        let prompt: Value =
            serde_json::from_str(&std::fs::read_to_string(&record).expect("read prompt"))
                .expect("parse prompt");
        assert_eq!(
            prompt,
            json!([
                { "type": "skill", "name": "effect-ts" },
                { "type": "text", "text": "review this" }
            ])
        );
        session.rpc.shutdown();
    }

    #[test]
    fn antigravity_verification_banner_fails_turn_as_auth_required_and_closes_v1_session() {
        let temp = tempfile::tempdir().expect("tempdir");
        let script = temp.path().join("agy-auth-agent.js");
        let closed_record = temp.path().join("closed.json");
        std::fs::write(
            &script,
            r#"
const fs = require('node:fs');
const readline = require('node:readline');
const recordPath = process.argv[2];
const rl = readline.createInterface({ input: process.stdin });
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\n');

rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'Antigravity ACP Server', version: '1.0' },
        agentCapabilities: {},
      },
    });
  } else if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'agy-s1' } });
  } else if (msg.method === 'session/prompt') {
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'agy-s1',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: '\n⚠ Verification Required\n' },
        },
      },
    });
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
  } else if (msg.method === 'session/close') {
    fs.writeFileSync(recordPath, JSON.stringify({ sessionId: msg.params.sessionId }));
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
  }
});
"#,
        )
        .expect("write script");

        struct CaptureAuthSink {
            chunks: parking_lot::Mutex<Vec<String>>,
            failed_tx: std::sync::mpsc::Sender<(String, Option<AcpFailure>)>,
        }
        impl AcpEventSink for CaptureAuthSink {
            fn on_acp_event(&self, event: AcpInboundEvent) {
                match event {
                    AcpInboundEvent::MessageChunk { text } => self.chunks.lock().push(text),
                    AcpInboundEvent::PromptFailed { message, failure } => {
                        self.failed_tx
                            .send((message, failure))
                            .log_warn_if_err("agy_test.failed_signal");
                    }
                    _ => {}
                }
            }
        }
        let (tx, rx) = std::sync::mpsc::channel();
        let sink = Arc::new(CaptureAuthSink {
            chunks: parking_lot::Mutex::new(Vec::new()),
            failed_tx: tx,
        });
        let session = crate::session::StdioAcpSession::spawn(
            &lody_ports::AcpSpawnSpec {
                adapter_id: "builtin:antigravity".to_string(),
                command: std::path::PathBuf::from("node"),
                args: vec![
                    script.to_string_lossy().into_owned(),
                    closed_record.to_string_lossy().into_owned(),
                ],
                cwd: temp.path().to_path_buf(),
                env: std::collections::BTreeMap::new(),
                mcp_mounts: vec![],
                resume_session_id: None,
                session_config: None,
            },
            Arc::clone(&sink) as Arc<dyn AcpEventSink>,
            Duration::from_secs(10),
        )
        .expect("spawn agy test");

        lody_ports::AcpSessionPort::send_prompt(&session, "hello").expect("send prompt");
        let (_msg, failure) = rx
            .recv_timeout(Duration::from_secs(10))
            .expect("prompt failed signal");
        assert!(
            sink.chunks.lock().is_empty(),
            "banner must not leak as assistant text"
        );
        assert!(matches!(
            failure,
            Some(AcpFailure::AuthRequired { ref detail, .. })
                if detail == crate::quirks::antigravity::ANTIGRAVITY_VERIFICATION_MESSAGE
        ));
        assert!(session.rpc.state.lock().close_session_on_shutdown);
        session.rpc.shutdown();
        let closed: Value =
            serde_json::from_str(&std::fs::read_to_string(&closed_record).expect("read closed"))
                .expect("parse closed");
        assert_eq!(closed, json!({ "sessionId": "agy-s1" }));
    }
}
