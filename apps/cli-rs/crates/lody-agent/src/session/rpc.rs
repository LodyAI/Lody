//! JSON-RPC channel, pending waiter tables, and session-scoped HTTP MCP bridge client.

use super::process::{ProcessSupervisor, WriteErrorSink, serialize_json_line};
use super::terminal::AcpTerminalManager;
use super::{ConnEffect, ConnPhase, ConnState, enqueue_write_effects, execute_effects};
use lody_ports::{AcpEventSink, AcpFailure, AcpPhase, McpHttpHeader, SteerVerdict};
use lody_telemetry::ResultObserveExt as _;
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, OnceLock, mpsc};
use std::time::Duration;

pub(crate) const STEER_WAIT_TIMEOUT: Duration = Duration::from_secs(15);
pub(crate) const JSONRPC_INVALID_REQUEST_CODE: i64 = -32600;
pub(crate) const JSONRPC_METHOD_NOT_FOUND_CODE: i64 = -32601;
pub(crate) const JSONRPC_INVALID_PARAMS_CODE: i64 = -32602;

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum RpcId {
    Uint(u64),
    Int(i64),
    Str(String),
}

impl RpcId {
    pub fn from_value(value: Option<&Value>) -> Option<Self> {
        let v = value?;
        if let Some(u) = v.as_u64() {
            Some(Self::Uint(u))
        } else if let Some(i) = v.as_i64() {
            Some(Self::Int(i))
        } else {
            v.as_str().map(|s| Self::Str(s.to_string()))
        }
    }

    pub fn to_json(&self) -> Value {
        match self {
            Self::Uint(u) => Value::from(*u),
            Self::Int(i) => Value::from(*i),
            Self::Str(s) => Value::from(s.clone()),
        }
    }

    pub fn as_u64_lossy(&self) -> Option<u64> {
        match self {
            Self::Uint(u) => Some(*u),
            Self::Int(i) if *i >= 0 => Some(*i as u64),
            Self::Str(s) => s.parse::<u64>().ok(),
            _ => None,
        }
    }
}

pub(crate) struct PendingRpcWaiter {
    pub method: String,
    pub tx: mpsc::Sender<Result<Value, AcpFailure>>,
}

#[derive(Default)]
pub(crate) struct PendingRpcTable {
    pub waiters: HashMap<RpcId, PendingRpcWaiter>,
}

impl PendingRpcTable {
    pub(crate) fn remove_matching(&mut self, id: &RpcId) -> Option<PendingRpcWaiter> {
        if let Some(waiter) = self.waiters.remove(id) {
            return Some(waiter);
        }
        if let RpcId::Str(raw) = id
            && let Ok(num) = raw.parse::<u64>()
        {
            return self.waiters.remove(&RpcId::Uint(num));
        }
        None
    }

    pub(crate) fn drain_all(&mut self) -> Vec<PendingRpcWaiter> {
        self.waiters.drain().map(|(_, w)| w).collect()
    }
}

pub(crate) struct SteerWaiter {
    pub session_id: String,
    pub applied_notification_method: String,
    pub rpc_id: u64,
    pub target_prompt_id: u64,
    pub is_prompt_transport: bool,
    pub submission_settled: bool,
    pub turn_completed: bool,
    pub verdict_tx: mpsc::Sender<Result<SteerVerdict, AcpFailure>>,
}

#[derive(Default)]
pub(crate) struct PendingSteerTable {
    pub waiters: HashMap<String, SteerWaiter>,
}

impl PendingSteerTable {
    pub(crate) fn drain_all(&mut self) -> Vec<SteerWaiter> {
        self.waiters.drain().map(|(_, w)| w).collect()
    }
}

#[derive(Clone)]
pub(crate) struct HttpMcpBridgeTarget {
    pub url: String,
    pub bearer_token: Option<String>,
    pub headers: Vec<McpHttpHeader>,
}

/// Session-scoped reusable HTTP client & runtime for V2 `mcp/message` bridging.
pub(crate) struct McpBridgeClient {
    inner: OnceLock<Result<SharedMcpHttp, String>>,
}

struct SharedMcpHttp {
    rt: tokio::runtime::Runtime,
    client: reqwest::Client,
}

impl McpBridgeClient {
    pub(crate) fn new() -> Self {
        Self {
            inner: OnceLock::new(),
        }
    }

    fn get_or_init(&self) -> Result<&SharedMcpHttp, String> {
        match self.inner.get_or_init(|| {
            let rt = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .map_err(|e| format!("mcp bridge runtime: {e}"))?;
            let client = reqwest::Client::builder()
                .timeout(Duration::from_secs(30))
                .redirect(reqwest::redirect::Policy::none())
                .build()
                .map_err(|e| format!("mcp bridge client: {e}"))?;
            Ok(SharedMcpHttp { rt, client })
        }) {
            Ok(shared) => Ok(shared),
            Err(err) => Err(err.clone()),
        }
    }

    pub(crate) fn forward(&self, target: &HttpMcpBridgeTarget, params: &Value) -> Value {
        let shared = match self.get_or_init() {
            Ok(s) => s,
            Err(msg) => {
                return json!({
                    "error": { "code": -32603, "message": msg }
                });
            }
        };

        let method = params
            .get("method")
            .and_then(Value::as_str)
            .unwrap_or("tools/list");
        let protocol_version = params
            .get("protocolVersion")
            .and_then(Value::as_str)
            .unwrap_or("2025-03-26");
        let request_id = params.get("requestId").cloned().unwrap_or_else(|| json!(1));
        let mcp_params = params.get("params").cloned().unwrap_or_else(|| json!({}));

        let rpc_body = json!({
            "jsonrpc": "2.0",
            "id": request_id,
            "method": method,
            "params": mcp_params,
        });

        shared.rt.block_on(async {
            let mut req = shared
                .client
                .post(&target.url)
                .header("accept", "application/json, text/event-stream")
                .header("content-type", "application/json")
                .header("mcp-protocol-version", protocol_version)
                .header("mcp-method", method);
            if let Some(tok) = &target.bearer_token {
                req = req.header("authorization", format!("Bearer {tok}"));
            }
            for h in &target.headers {
                req = req.header(&h.name, &h.value);
            }
            if method == "tools/call"
                && let Some(tool_name) = mcp_params.get("name").and_then(Value::as_str)
            {
                req = req.header("mcp-name", tool_name);
            }

            let resp = match req.json(&rpc_body).send().await {
                Ok(r) => r,
                Err(e) => {
                    return json!({
                        "error": { "code": -32603, "message": format!("mcp bridge http error: {e}") }
                    });
                }
            };
            if !resp.status().is_success() {
                return json!({
                    "error": {
                        "code": -32603,
                        "message": format!("mcp bridge returned HTTP {}", resp.status().as_u16()),
                    }
                });
            }
            let content_type = resp
                .headers()
                .get("content-type")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("")
                .to_ascii_lowercase();
            let text = match resp.text().await {
                Ok(t) => t,
                Err(e) => {
                    return json!({
                        "error": { "code": -32603, "message": format!("mcp bridge body read: {e}") }
                    });
                }
            };

            let final_msg = if content_type.contains("text/event-stream") {
                let mut found = None;
                for block in text.split("\n\n") {
                    let mut data_lines = Vec::new();
                    for l in block.lines() {
                        if let Some(rest) = l.strip_prefix("data:") {
                            data_lines.push(rest.trim_start());
                        }
                    }
                    if data_lines.is_empty() {
                        continue;
                    }
                    let raw = data_lines.join("\n");
                    if let Ok(parsed) = serde_json::from_str::<Value>(&raw)
                        && (parsed.get("result").is_some() || parsed.get("error").is_some())
                    {
                        found = Some(parsed);
                    }
                }
                found
            } else {
                serde_json::from_str::<Value>(&text).ok()
            };

            match final_msg {
                Some(msg) => {
                    if let Some(err) = msg.get("error") {
                        json!({ "error": err })
                    } else {
                        json!({ "result": msg.get("result").cloned().unwrap_or_else(|| json!({})) })
                    }
                }
                None => json!({
                    "error": { "code": -32603, "message": "mcp bridge returned no JSON-RPC outcome" }
                }),
            }
        })
    }
}

pub fn phase_for_method(method: &str) -> AcpPhase {
    match method {
        "initialize" => AcpPhase::Initialize,
        "session/new" | "session/resume" | "session/load" => AcpPhase::SessionOpen,
        "authenticate" | "auth/login" => AcpPhase::Authenticate,
        "session/options" => AcpPhase::CapabilitiesProbe,
        "session/prompt" => AcpPhase::Prompt,
        "session/set_config_option" | "session/set_mode" | "session/set_model" => {
            AcpPhase::ConfigOption
        }
        "session/cancel" => AcpPhase::Cancel,
        "_lody/session/archive" | "_lody/session/unarchive" => AcpPhase::Archive,
        _ => AcpPhase::Running,
    }
}

pub(crate) struct RpcChannel {
    pub supervisor: Arc<ProcessSupervisor>,
    pub state: Arc<Mutex<ConnState>>,
    pub sink: Arc<dyn AcpEventSink>,
    pub next_rpc_id: AtomicU64,
    pub mcp_client: McpBridgeClient,
    pub terminal_manager: Option<Arc<AcpTerminalManager>>,
}

impl RpcChannel {
    pub(crate) fn new(
        supervisor: Arc<ProcessSupervisor>,
        state: Arc<Mutex<ConnState>>,
        sink: Arc<dyn AcpEventSink>,
    ) -> Arc<Self> {
        Self::new_with_terminal(supervisor, state, sink, None)
    }

    pub(crate) fn new_with_terminal(
        supervisor: Arc<ProcessSupervisor>,
        state: Arc<Mutex<ConnState>>,
        sink: Arc<dyn AcpEventSink>,
        terminal_manager: Option<Arc<AcpTerminalManager>>,
    ) -> Arc<Self> {
        Arc::new(Self {
            supervisor,
            state,
            sink,
            next_rpc_id: AtomicU64::new(1),
            mcp_client: McpBridgeClient::new(),
            terminal_manager,
        })
    }

    pub(crate) fn allocate_id(&self) -> u64 {
        self.next_rpc_id.fetch_add(1, Ordering::SeqCst)
    }

    pub(crate) fn write_json(&self, payload: &Value) -> Result<(), AcpFailure> {
        self.supervisor.write_json(payload)
    }

    pub(crate) fn apply_and_run(&self, ev: super::ConnEvent) -> Result<(), super::Illegal> {
        let deferred = {
            let mut st = self.state.lock();
            let effects = st.apply(ev)?;
            enqueue_write_effects(&self.supervisor, effects)
        };
        execute_effects(&self.supervisor, self.sink.as_ref(), deferred);
        Ok(())
    }

    pub(crate) fn apply_effects(&self, effects: Vec<ConnEffect>) {
        execute_effects(&self.supervisor, self.sink.as_ref(), effects);
    }

    pub(crate) fn call_blocking(
        &self,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<Value, AcpFailure> {
        self.call_blocking_with_phase(
            RpcId::Uint(self.allocate_id()),
            method,
            params,
            timeout,
            phase_for_method(method),
        )
    }

    #[cfg(test)]
    pub(crate) fn call_blocking_rpc_id(
        &self,
        rpc_id: RpcId,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<Value, AcpFailure> {
        self.call_blocking_with_phase(rpc_id, method, params, timeout, phase_for_method(method))
    }

    pub(crate) fn call_blocking_with_phase(
        &self,
        rpc_id: RpcId,
        method: &str,
        params: Value,
        timeout: Duration,
        phase: AcpPhase,
    ) -> Result<Value, AcpFailure> {
        let serialized = serialize_json_line(&json!({
            "jsonrpc": "2.0",
            "id": rpc_id.to_json(),
            "method": method,
            "params": params,
        }))?;
        let (tx, rx) = mpsc::channel();
        let immediate_write_err = {
            let mut st = self.state.lock();
            if let Some(closed_err) = st.closed_error_for_method(method) {
                return Err(closed_err);
            }
            st.last_op_phase = phase;
            st.pending_rpc.waiters.insert(
                rpc_id.clone(),
                PendingRpcWaiter {
                    method: method.to_string(),
                    tx: tx.clone(),
                },
            );
            self.supervisor
                .write_serialized_with_sink(serialized, Some(WriteErrorSink::Rpc(tx)))
                .err()
        };

        if let Some(err) = immediate_write_err {
            return self.resolve_transport_write_error(&rpc_id, err, &rx, timeout);
        }

        match rx.recv_timeout(timeout) {
            Ok(Ok(result)) => Ok(result),
            Ok(Err(failure @ AcpFailure::TransportIo { .. })) => {
                self.resolve_transport_write_error(&rpc_id, failure, &rx, timeout)
            }
            Ok(Err(failure)) => {
                drop(self.state.lock().pending_rpc.waiters.remove(&rpc_id));
                Err(failure)
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                let st = self.state.lock();
                if let ConnPhase::Closed { ref reason } = st.phase {
                    Err(reason.clone())
                } else {
                    Err(AcpFailure::ProcessCrashed {
                        exit: None,
                        phase,
                        stderr_tail: self.supervisor.stderr_summary(),
                    })
                }
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {
                let mut st = self.state.lock();
                drop(st.pending_rpc.waiters.remove(&rpc_id));
                if let ConnPhase::Closed { ref reason } = st.phase {
                    return Err(reason.clone());
                }
                Err(AcpFailure::Timeout {
                    operation: method.to_string(),
                    timeout_ms: u64::try_from(timeout.as_millis()).unwrap_or(u64::MAX),
                })
            }
        }
    }

    /// If `stdin` write fails with `TransportIo` (e.g. `BrokenPipe` on an unexpected crash)
    /// while not explicitly closing, wait briefly on `rx` so `ProcessExited` can surface the
    /// richer `ProcessCrashed { exit, stderr_tail }` reason instead of a raw pipe error.
    pub(crate) fn resolve_write_error_or_crash<T>(
        &self,
        write_err: AcpFailure,
        rx: &mpsc::Receiver<Result<T, AcpFailure>>,
        grace: Duration,
    ) -> Result<T, AcpFailure> {
        {
            let st = self.state.lock();
            if let ConnPhase::Closed { ref reason } = st.phase {
                return Err(reason.clone());
            }
            if matches!(st.phase, ConnPhase::Closing { .. }) || self.supervisor.is_closing() {
                return Err(write_err);
            }
        }

        match rx.recv_timeout(grace) {
            Ok(Ok(val)) => Ok(val),
            Ok(Err(err)) => Err(err),
            Err(_) => {
                let st = self.state.lock();
                if let ConnPhase::Closed { ref reason } = st.phase {
                    Err(reason.clone())
                } else {
                    Err(write_err)
                }
            }
        }
    }

    fn resolve_transport_write_error(
        &self,
        rpc_id: &RpcId,
        write_err: AcpFailure,
        rx: &mpsc::Receiver<Result<Value, AcpFailure>>,
        timeout: Duration,
    ) -> Result<Value, AcpFailure> {
        let outcome = self.resolve_write_error_or_crash(
            write_err,
            rx,
            timeout.min(Duration::from_millis(250)),
        );
        drop(self.state.lock().pending_rpc.waiters.remove(rpc_id));
        outcome
    }

    pub(crate) fn reply_method_not_found(&self, raw_id: Value, method: &str) {
        self.write_json(&json!({
            "jsonrpc": "2.0",
            "id": raw_id,
            "error": {
                "code": JSONRPC_METHOD_NOT_FOUND_CODE,
                "message": format!("Method not found: {method}"),
            }
        }))
        .log_warn_if_err("acp.method_not_found_reply_write");
    }

    pub(crate) fn shutdown(&self) {
        let close_target = {
            let mut st = self.state.lock();
            let target = match &st.phase {
                ConnPhase::Ready {
                    version,
                    session_id,
                }
                | ConnPhase::InTurn {
                    version,
                    session_id,
                    ..
                }
                | ConnPhase::Cancelling {
                    version,
                    session_id,
                    ..
                } => Some((*version, session_id.clone())),
                _ => None,
            };
            if let Ok(effects) = st.apply(super::ConnEvent::BeginClosing) {
                drop(st);
                execute_effects(&self.supervisor, self.sink.as_ref(), effects);
            }
            target
        };

        if let Some(tm) = &self.terminal_manager {
            tm.dispose_all();
        }

        if let Some((ver, sid)) = close_target
            && ver == lody_ports::AcpProtocolVersion::V2
        {
            let close_fn = |timeout: Duration| -> Result<(), AcpFailure> {
                drop(self.call_blocking("session/close", json!({ "sessionId": sid }), timeout)?);
                Ok(())
            };
            self.supervisor
                .graceful_shutdown(Some((&close_fn, super::process::V2_SESSION_CLOSE_TIMEOUT)));
        } else {
            self.supervisor.graceful_shutdown(None);
        }

        let deferred = {
            let mut st = self.state.lock();
            st.apply(super::ConnEvent::FinishClose)
                .map(|effs| enqueue_write_effects(&self.supervisor, effs))
        };
        if let Ok(effects) = deferred {
            execute_effects(&self.supervisor, self.sink.as_ref(), effects);
        }
        self.supervisor.notify_watchdog_stop();
    }
}
