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

fn spawn_idle_rpc(with_terminal: bool) -> (Arc<RpcChannel>, Arc<RecordingSink>, tempfile::TempDir) {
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

#[test]
fn external_mcp_redaction_preserves_session_and_auth_failures() {
    use super::super::rpc::PendingRpcWaiter;
    let (rpc, sink, _temp) = spawn_idle_rpc(true);
    rpc.supervisor.protect_external_mcp_credentials();
    let auth = json!({"code": -32002, "message": "Session not found",
        "data": {"details": "OAuth session expired", "methodId": "secret=mcp-token"}});
    let redacted = AcpFailure::AuthRequired {
        method_hint: None,
        detail: "[REDACTED]".into(),
    };
    let open = |method: &str, error: Value| {
        let (tx, rx) = mpsc::channel();
        let waiter = PendingRpcWaiter {
            method: method.into(),
            tx,
        };
        rpc.state
            .lock()
            .pending_rpc
            .waiters
            .insert(RpcId::Uint(30), waiter);
        handle_rpc_response(&rpc, &json!({"jsonrpc":"2.0","id":30,"error":error}));
        rx.try_recv().unwrap().unwrap_err()
    };
    let missing = json!({"code":-32002, "message":"Resource not found",
        "data":{"details":"Session not found: secret=mcp-token"}});
    assert_eq!(
        open("session/load", missing),
        AcpFailure::SessionNotFound {
            session_id: String::new(),
            detail: "Session not found".into()
        }
    );

    let prompt = |version, error: Value| {
        rpc.state.lock().phase = ConnPhase::InTurn {
            version,
            session_id: "s".into(),
            prompt_rpc_id: 31,
            v2_prompt_accepted: false,
        };
        if version == AcpProtocolVersion::V1 {
            handle_rpc_response(&rpc, &json!({"jsonrpc":"2.0","id":31,"error":error}));
        } else {
            handle_rpc_response(&rpc, &json!({"id":31,"result":{}}));
            assert!(matches!(
                sink.events.lock().pop(),
                Some(AcpInboundEvent::PromptAccepted)
            ));
            let update = json!({"sessionUpdate":"state_update","state":"idle","stopReason":"error","error":error});
            handle_session_update(&rpc, &json!({"sessionId":"s","update":update}));
        }
        let Some(AcpInboundEvent::PromptFailed { message, failure }) = sink.events.lock().pop()
        else {
            panic!("expected prompt failure");
        };
        assert!(!message.contains("secret"));
        failure.unwrap()
    };
    let other =
        json!({"code":-32603, "message":"secret=mcp-token", "data":{"details":"secret=mcp-token"}});
    assert!(matches!(prompt(AcpProtocolVersion::V1, other),
        AcpFailure::AgentRpc { message, data: None, .. } if message == "[REDACTED]"));
    assert_eq!(prompt(AcpProtocolVersion::V1, auth.clone()), redacted);
    assert_eq!(prompt(AcpProtocolVersion::V2, auth.clone()), redacted);
    assert_eq!(open("session/load", auth.clone()), redacted);
    assert_eq!(open("session/resume", auth), redacted);
}

#[test]
fn antigravity_silent_compact_emits_compaction_tool_call_only_when_checkpoint_appends() {
    let temp = tempfile::tempdir().expect("tempdir");
    let script = temp.path().join("agy-compact-agent.js");
    let brain_dir = temp.path().join("agy-home").join("agy-data").join("brain");
    let transcript_path = brain_dir
        .join("agy-c1")
        .join(".system_generated")
        .join("logs")
        .join("transcript.jsonl");
    std::fs::write(
        &script,
        r#"
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const transcriptPath = process.argv[2];
const rl = readline.createInterface({ input: process.stdin });
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\n');
let promptCount = 0;

rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'Antigravity ACP Server', version: '1.6.1' },
        agentCapabilities: {},
      },
    });
  } else if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'agy-c1' } });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'agy-c1',
        update: {
          sessionUpdate: 'available_commands_update',
          availableCommands: [{ name: 'compact', description: 'Compact now' }],
        },
      },
    });
  } else if (msg.method === 'session/prompt') {
    promptCount += 1;
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'agy-c1',
        update: { sessionUpdate: 'usage_update', used: 1000, size: 100000 },
      },
    });
    if (promptCount === 2) {
      fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
      fs.appendFileSync(
        transcriptPath,
        JSON.stringify({ step_index: 1, type: 'CHECKPOINT', summary: 'private summary' }) + '\n',
        'utf8'
      );
    }
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
  } else if (msg.method === 'session/close') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
  }
});
"#,
    )
    .expect("write script");

    struct CaptureSink {
        events: parking_lot::Mutex<Vec<AcpInboundEvent>>,
        done_tx: std::sync::mpsc::Sender<()>,
    }
    impl AcpEventSink for CaptureSink {
        fn on_acp_event(&self, event: AcpInboundEvent) {
            let is_done = matches!(event, AcpInboundEvent::PromptFinished { .. });
            self.events.lock().push(event);
            if is_done {
                self.done_tx.send(()).log_warn_if_err("agy_compact.done");
            }
        }
    }

    let (tx, rx) = std::sync::mpsc::channel();
    let sink = Arc::new(CaptureSink {
        events: parking_lot::Mutex::new(Vec::new()),
        done_tx: tx,
    });
    let session = crate::session::StdioAcpSession::spawn(
        &lody_ports::AcpSpawnSpec {
            adapter_id: "builtin:antigravity".to_string(),
            command: std::path::PathBuf::from("node"),
            args: vec![
                script.to_string_lossy().into_owned(),
                transcript_path.to_string_lossy().into_owned(),
                "--gemini-dir".to_string(),
                temp.path().join("agy-home").to_string_lossy().into_owned(),
                "--app-data-dir".to_string(),
                "agy-data".to_string(),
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
    .expect("spawn session");

    // Wait until available_commands_update lands so native /compact is known.
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    while !session
        .rpc
        .state
        .lock()
        .router_obs
        .available_commands
        .iter()
        .any(|c| c.get("name").and_then(Value::as_str) == Some("compact"))
    {
        assert!(
            std::time::Instant::now() < deadline,
            "timed out waiting for commands"
        );
        std::thread::sleep(std::time::Duration::from_millis(10));
    }

    // Turn 1: no CHECKPOINT written -> no compaction ToolCallDetail.
    lody_ports::AcpSessionPort::send_prompt(&session, "/compact").expect("send turn 1");
    rx.recv_timeout(std::time::Duration::from_secs(5))
        .expect("turn 1 done");
    {
        let evs = sink.events.lock();
        assert!(
            !evs.iter()
                .any(|e| matches!(e, AcpInboundEvent::ToolCallDetail { .. }))
        );
    }
    sink.events.lock().clear();

    // Turn 2: CHECKPOINT appended -> completed context_compaction emitted before PromptFinished.
    lody_ports::AcpSessionPort::send_prompt(&session, "/compact").expect("send turn 2");
    rx.recv_timeout(std::time::Duration::from_secs(5))
        .expect("turn 2 done");
    let evs = sink.events.lock().clone();
    let tc_idx = evs
        .iter()
        .position(|e| {
            matches!(
                e,
                AcpInboundEvent::ToolCallDetail {
                    tool_call_id,
                    status,
                    meta,
                    ..
                } if tool_call_id.starts_with("antigravity-compaction:")
                    && status == "completed"
                    && meta.as_ref().and_then(|m| m.pointer("/lody/activity/kind"))
                        == Some(&json!("context_compaction"))
            )
        })
        .expect("expected synthetic context_compaction ToolCallDetail");
    let done_idx = evs
        .iter()
        .position(|e| matches!(e, AcpInboundEvent::PromptFinished { stop_reason } if stop_reason == "end_turn"))
        .expect("expected PromptFinished");
    assert!(tc_idx < done_idx);
    assert!(!format!("{evs:?}").contains("private summary"));

    session.rpc.shutdown();
}
