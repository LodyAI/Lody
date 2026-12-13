//! Stdout JSON-RPC reader loop dispatching responses, notifications, and inbound requests.

use super::process::SignalOnDrop;
use super::router::route_session_update;
use super::rpc::{
    JSONRPC_INVALID_PARAMS_CODE, JSONRPC_INVALID_REQUEST_CODE, RpcChannel, RpcId, SteerWaiter,
};
use super::terminal::{TerminalRpcError, TerminalWaitRegistration, terminate_pid_tree};
use super::{ConnEffect, ConnEvent, ConnPhase, classify_prompt_rpc_error, execute_effects};
use crate::extensions::{normalize_lody_extension_method, parse_session_activity_update};
use lody_ports::{AcpFailure, AcpInboundEvent, AcpProtocolVersion, SteerVerdict};
use lody_telemetry::ResultObserveExt as _;
use serde_json::{Value, json};
use std::io::{BufRead, BufReader};
use std::process::ChildStdout;
use std::sync::Arc;
use std::thread::{self, JoinHandle};
use std::time::Duration;

const LIVENESS_WATCHDOG_INTERVAL: Duration = Duration::from_millis(25);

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

#[derive(Default, Clone)]
pub(crate) struct ReaderCallbacks {
    pub on_elicitation: Option<ElicitationHandler>,
    pub on_remote_cancel: Option<CancelHandler>,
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

fn is_jsonrpc_invalid_request(err: &Value) -> bool {
    err.get("code").and_then(Value::as_i64) == Some(JSONRPC_INVALID_REQUEST_CODE)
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
                let verdict = if is_jsonrpc_invalid_request(err) {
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
            let failure = AcpFailure::from_rpc_error(waiter.method, code, message, data);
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
                st.apply(ConnEvent::FinishTurn {
                    rpc_id: Some(id_num),
                    outcome: Ok(sr.to_string()),
                })
                .ok()
            } else if is_v2 {
                st.apply(ConnEvent::V2PromptAccepted { rpc_id: id_num })
                    .ok()
            } else {
                st.apply(ConnEvent::FinishTurn {
                    rpc_id: Some(id_num),
                    outcome: Ok("end_turn".to_string()),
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
        let (active_sid, is_v2, in_turn_can_finish) = match &st.phase {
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

        if let (Some(got), Some(expected)) = (update_sid, active_sid)
            && got != expected
        {
            if is_v2 && !got.trim().is_empty() {
                st.v2_child_session_ids.insert(got.to_string());
            }
            return;
        }

        let sid_owned = active_sid.unwrap_or("").to_string();
        let routed = {
            let super::ConnState {
                ref mut quirks,
                ref mut router_obs,
                ..
            } = *st;
            route_session_update(quirks, router_obs, &sid_owned, update, is_v2)
        };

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
    let auto_outcome = rpc
        .state
        .lock()
        .quirks
        .auto_permission_outcome(params, false);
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

fn handle_terminal_request(rpc: &Arc<RpcChannel>, method: &str, raw_id: Value, params: Value) {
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
                    TerminalRpcError::invalid_params("ACP session is closing or closed"),
                );
                return;
            }
            _ => {
                drop(st);
                write_terminal_err(
                    rpc,
                    raw_id,
                    TerminalRpcError::invalid_params("ACP session is not active yet."),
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
            thread::spawn(move || match tm.create(&params) {
                Ok(terminal_id) => {
                    write_terminal_ok(&rpc_clone, raw_id, json!({ "terminalId": terminal_id }))
                }
                Err(err) => write_terminal_err(&rpc_clone, raw_id, err),
            });
        }
        "terminal/output" => {
            let rpc_clone = Arc::clone(rpc);
            thread::spawn(move || match tm.output(&params) {
                Ok(res) => match serde_json::to_value(res) {
                    Ok(val) => write_terminal_ok(&rpc_clone, raw_id, val),
                    Err(e) => write_terminal_err(
                        &rpc_clone,
                        raw_id,
                        TerminalRpcError::internal(e.to_string()),
                    ),
                },
                Err(err) => write_terminal_err(&rpc_clone, raw_id, err),
            });
        }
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
            match tm.register_wait_for_exit(&params, rpc_id) {
                Ok(TerminalWaitRegistration::Immediate(status)) => {
                    match serde_json::to_value(status) {
                        Ok(val) => write_terminal_ok(rpc, raw_id, val),
                        Err(e) => write_terminal_err(
                            rpc,
                            raw_id,
                            TerminalRpcError::internal(e.to_string()),
                        ),
                    }
                }
                Ok(TerminalWaitRegistration::Pending(rx)) => {
                    let rpc_clone = Arc::clone(rpc);
                    thread::spawn(move || match rx.recv() {
                        Ok(Ok(status)) => match serde_json::to_value(status) {
                            Ok(val) => write_terminal_ok(&rpc_clone, raw_id, val),
                            Err(e) => write_terminal_err(
                                &rpc_clone,
                                raw_id,
                                TerminalRpcError::internal(e.to_string()),
                            ),
                        },
                        Ok(Err(err)) => write_terminal_err(&rpc_clone, raw_id, err),
                        Err(_) => write_terminal_err(
                            &rpc_clone,
                            raw_id,
                            TerminalRpcError::internal("Terminal wait disconnected"),
                        ),
                    });
                }
                Err(err) => write_terminal_err(rpc, raw_id, err),
            }
        }
        "terminal/kill" => match tm.prepare_kill(&params) {
            Ok(Some(pid)) => {
                let rpc_clone = Arc::clone(rpc);
                thread::spawn(move || {
                    terminate_pid_tree(pid);
                    write_terminal_ok(&rpc_clone, raw_id, json!({}));
                });
            }
            Ok(None) => write_terminal_ok(rpc, raw_id, json!({})),
            Err(err) => write_terminal_err(rpc, raw_id, err),
        },
        "terminal/release" => match tm.prepare_release(&params) {
            Ok(Some(pid)) => {
                let rpc_clone = Arc::clone(rpc);
                thread::spawn(move || {
                    terminate_pid_tree(pid);
                    write_terminal_ok(&rpc_clone, raw_id, json!({}));
                });
            }
            Ok(None) => write_terminal_ok(rpc, raw_id, json!({})),
            Err(err) => write_terminal_err(rpc, raw_id, err),
        },
        _ => rpc.reply_method_not_found(raw_id, method),
    }
}

fn handle_mcp_message(rpc: &Arc<RpcChannel>, raw_id: Value, params: Value) {
    let server_id = params
        .get("serverId")
        .and_then(Value::as_str)
        .unwrap_or("lody")
        .to_string();
    let target = rpc.state.lock().mcp_http_bridges.get(&server_id).cloned();
    let rpc_clone = Arc::clone(rpc);

    thread::spawn(move || {
        let outcome = match target {
            Some(t) => rpc_clone.mcp_client.forward(&t, &params),
            None => json!({
                "error": {
                    "code": -32602,
                    "message": format!("Unknown MCP bridge serverId: {server_id}"),
                }
            }),
        };
        let mut reply = serde_json::Map::new();
        reply.insert("jsonrpc".to_string(), json!("2.0"));
        reply.insert("id".to_string(), raw_id);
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
    });
}

fn run_stdout_reader(stdout: ChildStdout, rpc: Arc<RpcChannel>, callbacks: ReaderCallbacks) {
    let _stop_watchdog = SignalOnDrop(rpc.supervisor.watchdog_stop_signal());
    let mut reader = BufReader::new(stdout);
    loop {
        if matches!(rpc.state.lock().phase, ConnPhase::Closed { .. }) {
            break;
        }
        let mut line_bytes = Vec::new();
        match reader.read_until(b'\n', &mut line_bytes) {
            Ok(0) | Err(_) => break,
            Ok(_) => {}
        }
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
            handle_rpc_response(&rpc, &msg);
            continue;
        }

        let method = msg.get("method").and_then(Value::as_str).unwrap_or("");
        let params = msg.get("params").cloned().unwrap_or(Value::Null);

        if method == "$/cancel_request" {
            handle_remote_cancel_request(&rpc, &params, &callbacks);
            continue;
        }

        let normalized_method = normalize_lody_extension_method(method);
        if try_apply_steer_notification(&rpc, normalized_method, &params) {
            continue;
        }

        match normalized_method {
            "session/update" => handle_session_update(&rpc, &params),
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
            "mcp/message" => {
                if let Some(raw_id) = msg.get("id").filter(|id| !id.is_null()).cloned() {
                    handle_mcp_message(&rpc, raw_id, params);
                }
            }
            "session/request_permission" => {
                if let Some(raw_id) = msg.get("id").filter(|id| !id.is_null()).cloned() {
                    handle_permission_request(&rpc, raw_id, &params);
                }
            }
            "elicitation/create" => {
                if let Some(raw_id) = msg.get("id").filter(|id| !id.is_null()).cloned() {
                    if let Some(handler) = &callbacks.on_elicitation {
                        let handler_clone = Arc::clone(handler);
                        let rpc_clone = Arc::clone(&rpc);
                        thread::spawn(move || handler_clone(raw_id, params, rpc_clone));
                    } else {
                        rpc.write_json(&json!({
                            "jsonrpc": "2.0",
                            "id": raw_id,
                            "result": { "action": "decline" },
                        }))
                        .log_warn_if_err("acp.elicitation_decline_reply_write");
                    }
                }
            }
            "terminal/create"
            | "terminal/output"
            | "terminal/release"
            | "terminal/wait_for_exit"
            | "terminal/kill" => {
                if let Some(raw_id) = msg.get("id").filter(|id| !id.is_null()).cloned() {
                    handle_terminal_request(&rpc, normalized_method, raw_id, params);
                }
            }
            _ => {
                if let Some(raw_id) = msg.get("id").filter(|id| !id.is_null()).cloned() {
                    rpc.reply_method_not_found(raw_id, method);
                }
            }
        }
    }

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
    finalize_leader_exit(&rpc, exit_code, stderr_tail);
}
