use crate::ipc::{
    ServerState, format_history_json, session_control_err, session_control_ok, wants_ndjson,
};
use axum::body::Body;
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use futures_core::Stream;
use lody_app::{
    AppQuery, AppResponse, ErrorCode, PortError, PortErrorKind, RoostRawEntryRecord,
    SessionHistoryRpcPort, SessionHistorySubscriptionSink, SessionId, VerifiedPrincipal,
    WorkspaceId, history_query::evaluate_history_query,
};
use lody_wire::{
    NdjsonResponseFrame, SessionHistoryReadResponse, SessionHistorySubscriptionResponse,
    SessionHistoryWriteResponse,
};
use parking_lot::Mutex;
use serde_json::Value;
use std::collections::VecDeque;
use std::collections::hash_map::RandomState;
use std::future::Future;
use std::hash::BuildHasher;
use std::io;
use std::pin::Pin;
use std::sync::{Arc, OnceLock, Weak};
use std::task::{Context, Poll};
use tokio::sync::mpsc;
use tokio_util::sync::{CancellationToken, WaitForCancellationFutureOwned};

const HISTORY_SUB_CHANNEL_CAPACITY: usize = 256;
const HISTORY_SUB_MAX_FRAME_BYTES: usize = crate::data_plane::LOCAL_LORO_DATA_PLANE_MAX_FRAME_BYTES;
const HISTORY_SUB_MAX_INITIAL_BYTES: usize =
    crate::data_plane::LOCAL_LORO_DATA_PLANE_MAX_FRAME_BYTES;
const COMPLETE_NDJSON_LINE: &str = "{\"kind\":\"complete\"}\n";

fn fallback_checkpoint_generation() -> &'static str {
    static FALLBACK_GENERATION: OnceLock<String> = OnceLock::new();
    FALLBACK_GENERATION
        .get_or_init(|| {
            let hi = RandomState::new().hash_one(0u64);
            let lo = RandomState::new().hash_one(1u64);
            format!("{hi:016x}{lo:016x}")
        })
        .as_str()
}

fn wire_value<T: serde::Serialize>(dto: &T) -> Value {
    serde_json::to_value(dto).unwrap_or(Value::Null)
}

fn blocking_join_err(op: &str, err: tokio::task::JoinError) -> String {
    PortError::from_source(PortErrorKind::Internal, format!("{op}: {err}"), err).to_string()
}

pub(crate) async fn execute_history_read_value(
    st: &Arc<ServerState>,
    caller: &VerifiedPrincipal,
    workspace_id: WorkspaceId,
    session_id: SessionId,
    query_obj: Value,
) -> Result<Value, String> {
    let session_id_str = session_id.0.clone();
    if let Some(rpc) = st.service.session_history_rpc() {
        let ws_rpc = workspace_id.clone();
        let sid_rpc = session_id.clone();
        let query_rpc = query_obj.clone();
        let res = match tokio::task::spawn_blocking(move || {
            rpc.read_history(&ws_rpc, &sid_rpc, &query_rpc)
        })
        .await
        {
            Ok(res) => res,
            Err(err) => return Err(blocking_join_err("history_read", err)),
        };
        match res {
            Ok(out) => {
                return Ok(wire_value(&SessionHistoryReadResponse {
                    kind: "session/history-read_response".to_string(),
                    session_id: session_id_str,
                    success: true,
                    result: Some(out.result),
                    history_revision: Some(out.history_revision),
                    history_count: Some(out.history_count as u64),
                    history_change: out.history_change,
                    page_turns: out.page_turns,
                    code: None,
                    error: None,
                }));
            }
            Err(err) => {
                if err.kind != lody_app::PortErrorKind::NotFound {
                    return Ok(crate::error_map::session_control_err_envelope(
                        "session/history-read_response",
                        &session_id_str,
                        &err,
                    ));
                }
            }
        }
    }

    let service = Arc::clone(&st.service);
    let caller_owned = caller.clone();
    let q = AppQuery::GetSessionHistory {
        workspace_id,
        session_id,
    };
    let res = match tokio::task::spawn_blocking(move || service.query(&caller_owned, q)).await {
        Ok(res) => res,
        Err(err) => return Err(blocking_join_err("history_query", err)),
    };
    match res {
        Ok(AppResponse::SessionHistory { turns }) => {
            if turns.is_empty() && st.service.session_history_rpc().is_some() {
                return Ok(wire_value(&SessionHistoryReadResponse {
                    kind: "session/history-read_response".to_string(),
                    session_id: session_id_str.clone(),
                    success: false,
                    result: None,
                    history_revision: None,
                    history_count: None,
                    history_change: None,
                    page_turns: None,
                    code: Some(ErrorCode::SessionNotFound),
                    error: Some(format!("session '{session_id_str}' not found")),
                }));
            }
            let hist = format_history_json(&session_id_str, &turns);
            let entries = hist
                .get("items")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            let count = entries.len();
            let records: Vec<RoostRawEntryRecord> = entries
                .into_iter()
                .map(|entry| RoostRawEntryRecord {
                    roost_turn_id: String::new(),
                    entry,
                })
                .collect();
            let generation = st
                .service
                .session_history_rpc()
                .and_then(|rpc| rpc.checkpoint_generation().map(ToOwned::to_owned))
                .unwrap_or_else(|| fallback_checkpoint_generation().to_owned());
            let eval =
                match evaluate_history_query(&records, &query_obj, &generation, count as u64, None)
                {
                    Ok(eval) => eval,
                    Err(err) => {
                        return Ok(crate::error_map::session_control_err_envelope(
                            "session/history-read_response",
                            &session_id_str,
                            &err,
                        ));
                    }
                };
            Ok(wire_value(&SessionHistoryReadResponse {
                kind: "session/history-read_response".to_string(),
                session_id: session_id_str,
                success: true,
                result: Some(eval.result),
                history_revision: Some(count as u64),
                history_count: Some(count as u64),
                history_change: None,
                page_turns: eval.page_turns,
                code: None,
                error: None,
            }))
        }
        Ok(_) => Ok(wire_value(&SessionHistoryReadResponse {
            kind: "session/history-read_response".to_string(),
            session_id: session_id_str,
            success: false,
            result: None,
            history_revision: None,
            history_count: None,
            history_change: None,
            page_turns: None,
            code: Some(ErrorCode::Internal),
            error: Some("unexpected query response".to_string()),
        })),
        Err(e) => {
            crate::error_map::log_if_server_error(&e);
            Ok(wire_value(&SessionHistoryReadResponse {
                kind: "session/history-read_response".to_string(),
                session_id: session_id_str,
                success: false,
                result: None,
                history_revision: None,
                history_count: None,
                history_change: None,
                page_turns: None,
                code: Some(e.code()),
                error: Some(e.message().to_string()),
            }))
        }
    }
}

pub(crate) async fn execute_history_write_value(
    st: &Arc<ServerState>,
    workspace_id: WorkspaceId,
    session_id: SessionId,
    operation: String,
    payload: Value,
) -> Result<Value, String> {
    let session_id_str = session_id.0.clone();
    let Some(rpc) = st.service.session_history_rpc() else {
        return Ok(wire_value(&SessionHistoryWriteResponse {
            kind: "session/history-write_response".to_string(),
            session_id: session_id_str,
            operation,
            success: false,
            result: None,
            history_revision: None,
            history_count: None,
            history_change: None,
            code: Some(ErrorCode::CapabilityUnavailable),
            error: Some("session history write unavailable".to_string()),
        }));
    };
    let op_owned = operation.clone();
    let res = match tokio::task::spawn_blocking(move || {
        rpc.write_history(&workspace_id, &session_id, &op_owned, &payload)
    })
    .await
    {
        Ok(res) => res,
        Err(err) => return Err(blocking_join_err("history_write", err)),
    };
    match res {
        Ok(out) => Ok(wire_value(&SessionHistoryWriteResponse {
            kind: "session/history-write_response".to_string(),
            session_id: session_id_str,
            operation: out.operation,
            success: true,
            result: out.result,
            history_revision: Some(out.history_revision),
            history_count: Some(out.history_count as u64),
            history_change: Some(out.history_change),
            code: None,
            error: None,
        })),
        Err(err) => {
            crate::error_map::log_if_server_error(&err);
            Ok(wire_value(&SessionHistoryWriteResponse {
                kind: "session/history-write_response".to_string(),
                session_id: session_id_str,
                operation,
                success: false,
                result: None,
                history_revision: None,
                history_count: None,
                history_change: None,
                code: Some(err.code()),
                error: Some(err.message().to_string()),
            }))
        }
    }
}

pub(crate) async fn handle_session_history_read(
    st: &Arc<ServerState>,
    headers: &HeaderMap,
    caller: &VerifiedPrincipal,
    workspace_id: WorkspaceId,
    session_id: SessionId,
    payload: &Value,
) -> Response {
    let query_obj = payload
        .get("query")
        .cloned()
        .unwrap_or_else(|| Value::Object(serde_json::Map::new()));
    match execute_history_read_value(st, caller, workspace_id, session_id, query_obj).await {
        Ok(resp) => session_control_ok(headers, &[resp]),
        Err(e) => session_control_err(headers, &e),
    }
}

pub(crate) async fn handle_session_history_write(
    st: &Arc<ServerState>,
    headers: &HeaderMap,
    workspace_id: WorkspaceId,
    session_id: SessionId,
    payload: &Value,
) -> Response {
    let operation = payload
        .get("operation")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    if operation.is_empty() {
        return session_control_err(headers, "missing operation");
    }
    let write_payload = payload
        .get("payload")
        .cloned()
        .unwrap_or_else(|| Value::Object(serde_json::Map::new()));
    match execute_history_write_value(st, workspace_id, session_id, operation, write_payload).await
    {
        Ok(resp) => session_control_ok(headers, &[resp]),
        Err(e) => session_control_err(headers, &e),
    }
}

fn serialize_ndjson_frame(frame: &Value) -> Option<String> {
    let mut line = serde_json::to_string(&NdjsonResponseFrame::response(frame)).ok()?;
    line.push('\n');
    Some(line)
}

fn build_closed_ndjson_line(
    session_id: &str,
    subscription_id: &str,
    error: Option<&str>,
) -> Option<String> {
    let val = wire_value(&SessionHistorySubscriptionResponse {
        kind: "session/history-subscription_response".to_string(),
        session_id: session_id.to_string(),
        subscription_id: subscription_id.to_string(),
        event: "closed".to_string(),
        publication: None,
        error: error.map(ToOwned::to_owned),
    });
    serialize_ndjson_frame(&val)
}

enum SinkState {
    /// Buffers initial snapshot frames emitted synchronously inside
    /// `open_subscription` before the HTTP response stream is returned to hyper,
    /// avoiding self-deadlock on the bounded incremental channel.
    Initializing {
        initial_bytes: usize,
    },
    /// Streams incremental publication frames over a bounded non-blocking channel.
    Streaming {
        tx: mpsc::Sender<Result<String, io::Error>>,
    },
    Closed,
}

struct SubscriptionInner {
    state: SinkState,
    pending_initial: VecDeque<String>,
    terminal_frames: Option<VecDeque<String>>,
    slow_consumer_aborted: bool,
    closed_emitted: bool,
}

fn mark_aborted_with_error(
    state: &mut SinkState,
    terminal_frames: &mut Option<VecDeque<String>>,
    slow_consumer_aborted: &mut bool,
    closed_emitted: &mut bool,
    session_id: &str,
    sub_id: &str,
    error_code: &str,
) {
    *slow_consumer_aborted = true;
    if !*closed_emitted {
        let mut term = VecDeque::with_capacity(2);
        if let Some(closed_line) = build_closed_ndjson_line(session_id, sub_id, Some(error_code)) {
            term.push_back(closed_line);
        }
        term.push_back(COMPLETE_NDJSON_LINE.to_string());
        *terminal_frames = Some(term);
        *closed_emitted = true;
    }
    *state = SinkState::Closed;
}

impl SubscriptionInner {
    fn new() -> Self {
        Self {
            state: SinkState::Initializing { initial_bytes: 0 },
            pending_initial: VecDeque::new(),
            terminal_frames: None,
            slow_consumer_aborted: false,
            closed_emitted: false,
        }
    }

    fn abort_with_error(&mut self, session_id: &str, sub_id: &str, error_code: &str) {
        mark_aborted_with_error(
            &mut self.state,
            &mut self.terminal_frames,
            &mut self.slow_consumer_aborted,
            &mut self.closed_emitted,
            session_id,
            sub_id,
            error_code,
        );
    }
}

struct HistorySubscriptionStream {
    rx: mpsc::Receiver<Result<String, io::Error>>,
    pending: VecDeque<String>,
    shared: Arc<Mutex<SubscriptionInner>>,
    rpc: Weak<dyn SessionHistoryRpcPort>,
    session_id: SessionId,
    sub_id: String,
    sink: SessionHistorySubscriptionSink,
    sub_token: CancellationToken,
    shutdown_fut: Pin<Box<WaitForCancellationFutureOwned>>,
    closing_after_pending: bool,
    finished: bool,
}

impl Stream for HistorySubscriptionStream {
    type Item = Result<String, io::Error>;

    fn poll_next(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        if self.finished {
            return Poll::Ready(None);
        }

        let slow_term = {
            let mut inner = self.shared.lock();
            if inner.slow_consumer_aborted {
                inner.terminal_frames.take()
            } else {
                None
            }
        };
        if let Some(term) = slow_term {
            self.rx.close();
            self.pending.clear();
            self.pending.extend(term);
            self.closing_after_pending = true;
        }

        if let Some(line) = self.pending.pop_front() {
            if self.closing_after_pending && self.pending.is_empty() {
                self.finished = true;
            }
            return Poll::Ready(Some(Ok(line)));
        }
        if self.closing_after_pending {
            self.finished = true;
            return Poll::Ready(None);
        }

        if self.shutdown_fut.as_mut().poll(cx).is_ready() {
            self.rx.close();
            let should_emit_closed = {
                let mut inner = self.shared.lock();
                let already = matches!(inner.state, SinkState::Closed) || inner.closed_emitted;
                inner.state = SinkState::Closed;
                inner.closed_emitted = true;
                !already
            };
            if let Some(rpc) = self.rpc.upgrade() {
                lody_telemetry::ResultObserveExt::log_debug_if_err(
                    rpc.unregister_subscription_if_sink_matches(
                        &self.session_id,
                        &self.sub_id,
                        &self.sink,
                    ),
                    "history_ipc.unregister_sub_on_shutdown",
                );
            }
            if should_emit_closed
                && let Some(closed_line) =
                    build_closed_ndjson_line(&self.session_id.0, &self.sub_id, None)
            {
                self.pending.push_back(closed_line);
                self.pending.push_back(COMPLETE_NDJSON_LINE.to_string());
            }
            self.closing_after_pending = true;
            if let Some(line) = self.pending.pop_front() {
                if self.pending.is_empty() {
                    self.finished = true;
                }
                return Poll::Ready(Some(Ok(line)));
            }
            self.finished = true;
            return Poll::Ready(None);
        }

        match self.rx.poll_recv(cx) {
            Poll::Ready(Some(item)) => Poll::Ready(Some(item)),
            Poll::Ready(None) => {
                let term = self.shared.lock().terminal_frames.take();
                if let Some(term) = term {
                    self.pending.extend(term);
                }
                self.closing_after_pending = true;
                if let Some(line) = self.pending.pop_front() {
                    if self.pending.is_empty() {
                        self.finished = true;
                    }
                    Poll::Ready(Some(Ok(line)))
                } else {
                    self.finished = true;
                    Poll::Ready(None)
                }
            }
            Poll::Pending => Poll::Pending,
        }
    }
}

impl Drop for HistorySubscriptionStream {
    fn drop(&mut self) {
        self.sub_token.cancel();
        self.rx.close();
        {
            let mut inner = self.shared.lock();
            inner.state = SinkState::Closed;
        }
        if let Some(rpc) = self.rpc.upgrade() {
            lody_telemetry::ResultObserveExt::log_debug_if_err(
                rpc.unregister_subscription_if_sink_matches(
                    &self.session_id,
                    &self.sub_id,
                    &self.sink,
                ),
                "history_ipc.unregister_sub_on_stream_drop",
            );
        }
    }
}

type WeakSubscriptionSinkSlot = Arc<OnceLock<Weak<dyn Fn(Value) + Send + Sync>>>;

fn open_ndjson_subscription_sink(
    rpc: &Arc<dyn SessionHistoryRpcPort>,
    session_id: &SessionId,
    sub_id: &str,
    shared: &Arc<Mutex<SubscriptionInner>>,
    sub_token: &CancellationToken,
) -> SessionHistorySubscriptionSink {
    let shared_cb = Arc::clone(shared);
    let weak_rpc = Arc::downgrade(rpc);
    let self_weak_slot: WeakSubscriptionSinkSlot = Arc::new(OnceLock::new());
    let self_weak_cb = Arc::clone(&self_weak_slot);
    let sid_cb = session_id.clone();
    let sub_id_cb = sub_id.to_string();
    let token_cb = sub_token.clone();

    let sink: SessionHistorySubscriptionSink = Arc::new(move |frame: Value| {
        let is_closed = frame.get("event").and_then(Value::as_str) == Some("closed");
        let Some(line) = serialize_ndjson_frame(&frame) else {
            return;
        };

        let mut need_unregister = false;
        {
            let mut inner = shared_cb.lock();
            if line.len() > HISTORY_SUB_MAX_FRAME_BYTES {
                if !matches!(inner.state, SinkState::Closed) {
                    lody_telemetry::tracing::warn!(
                        session_id = %sid_cb.0,
                        subscription_id = %sub_id_cb,
                        frame_bytes = line.len(),
                        max_frame_bytes = HISTORY_SUB_MAX_FRAME_BYTES,
                        "history_ipc subscription frame exceeded byte cap; closing"
                    );
                    inner.abort_with_error(
                        &sid_cb.0,
                        &sub_id_cb,
                        "history_subscription_frame_too_large",
                    );
                    need_unregister = true;
                }
            } else {
                let SubscriptionInner {
                    state,
                    pending_initial,
                    terminal_frames,
                    slow_consumer_aborted,
                    closed_emitted,
                } = &mut *inner;
                match state {
                    SinkState::Closed => {}
                    SinkState::Initializing { initial_bytes } => {
                        if is_closed {
                            if !*closed_emitted {
                                pending_initial.push_back(line);
                                pending_initial.push_back(COMPLETE_NDJSON_LINE.to_string());
                                *closed_emitted = true;
                            }
                            *state = SinkState::Closed;
                        } else if *initial_bytes + line.len() > HISTORY_SUB_MAX_INITIAL_BYTES {
                            lody_telemetry::tracing::warn!(
                                session_id = %sid_cb.0,
                                subscription_id = %sub_id_cb,
                                initial_bytes = *initial_bytes,
                                frame_bytes = line.len(),
                                max_initial_bytes = HISTORY_SUB_MAX_INITIAL_BYTES,
                                "history_ipc initial snapshot exceeded byte cap; closing"
                            );
                            mark_aborted_with_error(
                                state,
                                terminal_frames,
                                slow_consumer_aborted,
                                closed_emitted,
                                &sid_cb.0,
                                &sub_id_cb,
                                "history_subscription_initial_too_large",
                            );
                            need_unregister = true;
                        } else {
                            *initial_bytes += line.len();
                            pending_initial.push_back(line);
                        }
                    }
                    SinkState::Streaming { tx } => {
                        if is_closed {
                            if !*closed_emitted {
                                *closed_emitted = true;
                                match tx.try_send(Ok(line.clone())) {
                                    Ok(()) => {
                                        if tx
                                            .try_send(Ok(COMPLETE_NDJSON_LINE.to_string()))
                                            .is_err()
                                        {
                                            let mut term = VecDeque::with_capacity(1);
                                            term.push_back(COMPLETE_NDJSON_LINE.to_string());
                                            *terminal_frames = Some(term);
                                        }
                                    }
                                    Err(mpsc::error::TrySendError::Full(_)) => {
                                        let mut term = VecDeque::with_capacity(2);
                                        term.push_back(line);
                                        term.push_back(COMPLETE_NDJSON_LINE.to_string());
                                        *terminal_frames = Some(term);
                                    }
                                    Err(mpsc::error::TrySendError::Closed(_)) => {}
                                }
                            }
                            *state = SinkState::Closed;
                        } else {
                            match tx.try_send(Ok(line)) {
                                Ok(()) => {}
                                Err(mpsc::error::TrySendError::Closed(_)) => {
                                    *state = SinkState::Closed;
                                    need_unregister = true;
                                    token_cb.cancel();
                                }
                                Err(mpsc::error::TrySendError::Full(_)) => {
                                    lody_telemetry::tracing::warn!(
                                        session_id = %sid_cb.0,
                                        subscription_id = %sub_id_cb,
                                        capacity = HISTORY_SUB_CHANNEL_CAPACITY,
                                        "history_ipc slow consumer exceeded channel capacity; disconnecting"
                                    );
                                    mark_aborted_with_error(
                                        state,
                                        terminal_frames,
                                        slow_consumer_aborted,
                                        closed_emitted,
                                        &sid_cb.0,
                                        &sub_id_cb,
                                        "history_subscription_slow_consumer",
                                    );
                                    need_unregister = true;
                                }
                            }
                        }
                    }
                }
            }
        }

        if need_unregister
            && let (Some(rpc), Some(self_sink)) = (
                weak_rpc.upgrade(),
                self_weak_cb.get().and_then(Weak::upgrade),
            )
        {
            lody_telemetry::ResultObserveExt::log_debug_if_err(
                rpc.unregister_subscription_if_sink_matches(&sid_cb, &sub_id_cb, &self_sink),
                "history_ipc.unregister_sub_on_closed_sink",
            );
        }
    });

    let set_ok = self_weak_slot.set(Arc::downgrade(&sink)).is_ok();
    debug_assert!(set_ok, "OnceLock initialized once");
    sink
}

pub(crate) async fn handle_session_history_subscription(
    st: &Arc<ServerState>,
    headers: &HeaderMap,
    workspace_id: WorkspaceId,
    session_id: SessionId,
    payload: &Value,
) -> Response {
    handle_session_history_subscription_with_rpc(
        st.service.session_history_rpc(),
        &st.shutdown,
        headers,
        workspace_id,
        session_id,
        payload,
    )
    .await
}

pub(crate) async fn handle_session_history_subscription_with_rpc(
    rpc: Option<Arc<dyn SessionHistoryRpcPort>>,
    shutdown: &CancellationToken,
    headers: &HeaderMap,
    workspace_id: WorkspaceId,
    session_id: SessionId,
    payload: &Value,
) -> Response {
    let Some(sub_obj) = payload.get("subscription").and_then(Value::as_object) else {
        return session_control_err(headers, "missing subscription");
    };
    let action = sub_obj.get("action").and_then(Value::as_str).unwrap_or("");
    let sub_id = sub_obj
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    if sub_id.is_empty() {
        return session_control_err(headers, "missing subscription.id");
    }
    let Some(rpc) = rpc else {
        return session_control_err(headers, "session history subscription unavailable");
    };
    let session_id_str = session_id.0.clone();

    match action {
        "open" => {
            if wants_ndjson(headers) {
                let shared = Arc::new(Mutex::new(SubscriptionInner::new()));
                let sub_token = shutdown.child_token();
                let sink =
                    open_ndjson_subscription_sink(&rpc, &session_id, &sub_id, &shared, &sub_token);

                let rpc_open = Arc::clone(&rpc);
                let ws_open = workspace_id.clone();
                let sid_open = session_id.clone();
                let sub_id_open = sub_id.clone();
                let sink_open = Arc::clone(&sink);
                let open_res = tokio::task::spawn_blocking(move || {
                    rpc_open.open_subscription(&ws_open, &sid_open, &sub_id_open, sink_open)
                })
                .await;
                let failed_msg = match open_res {
                    Ok(Ok(())) => None,
                    Ok(Err(err)) => Some(err.to_string()),
                    Err(err) => Some(err.to_string()),
                };
                if let Some(msg) = failed_msg {
                    sub_token.cancel();
                    {
                        shared.lock().state = SinkState::Closed;
                    }
                    lody_telemetry::ResultObserveExt::log_debug_if_err(
                        rpc.unregister_subscription_if_sink_matches(&session_id, &sub_id, &sink),
                        "history_ipc.unregister_sub_on_open_err",
                    );
                    return session_control_err(headers, &msg);
                }

                let (tx, rx) =
                    mpsc::channel::<Result<String, io::Error>>(HISTORY_SUB_CHANNEL_CAPACITY);
                let (pending_initial, closing_after_pending) = {
                    let mut inner = shared.lock();
                    let mut initial = std::mem::take(&mut inner.pending_initial);
                    match inner.state {
                        SinkState::Initializing { .. } => {
                            inner.state = SinkState::Streaming { tx };
                            (initial, false)
                        }
                        SinkState::Closed => {
                            if let Some(term) = inner.terminal_frames.take() {
                                initial.extend(term);
                            }
                            (initial, true)
                        }
                        SinkState::Streaming { .. } => (initial, false),
                    }
                };

                let stream = HistorySubscriptionStream {
                    rx,
                    pending: pending_initial,
                    shared,
                    rpc: Arc::downgrade(&rpc),
                    session_id,
                    sub_id,
                    sink,
                    shutdown_fut: Box::pin(sub_token.clone().cancelled_owned()),
                    sub_token,
                    closing_after_pending,
                    finished: false,
                };

                (
                    StatusCode::OK,
                    [
                        (header::CONTENT_TYPE, "application/x-ndjson"),
                        (header::CACHE_CONTROL, "no-store"),
                    ],
                    Body::from_stream(stream),
                )
                    .into_response()
            } else {
                let frames = Arc::new(Mutex::new(Vec::<Value>::new()));
                let frames_cb = Arc::clone(&frames);
                let sink = Arc::new(move |frame: Value| {
                    frames_cb.lock().push(frame);
                });
                let rpc_open = Arc::clone(&rpc);
                let sid_close = session_id.clone();
                let sub_id_open = sub_id.clone();
                let sub_id_close = sub_id.clone();
                let res = tokio::task::spawn_blocking(move || {
                    rpc_open.open_subscription(&workspace_id, &session_id, &sub_id_open, sink)?;
                    lody_telemetry::ResultObserveExt::log_debug_if_err(
                        rpc_open.close_subscription(&sid_close, &sub_id_close),
                        "history_ipc.close_sub_after_open",
                    );
                    Ok::<(), lody_app::PortError>(())
                })
                .await;
                match res {
                    Ok(Ok(())) => {
                        let out = std::mem::take(&mut *frames.lock());
                        session_control_ok(headers, &out)
                    }
                    Ok(Err(e)) => session_control_err(headers, &e.to_string()),
                    Err(e) => session_control_err(headers, &e.to_string()),
                }
            }
        }
        "close" => {
            let sid_close = session_id.clone();
            let sub_id_close = sub_id.clone();
            let res = tokio::task::spawn_blocking(move || {
                rpc.close_subscription(&sid_close, &sub_id_close)
            })
            .await;
            match res {
                Ok(Ok(_)) => session_control_ok(
                    headers,
                    &[wire_value(&SessionHistorySubscriptionResponse {
                        kind: "session/history-subscription_response".to_string(),
                        session_id: session_id_str,
                        subscription_id: sub_id,
                        event: "closed".to_string(),
                        publication: None,
                        error: None,
                    })],
                ),
                Ok(Err(e)) => session_control_err(headers, &e.to_string()),
                Err(e) => session_control_err(headers, &e.to_string()),
            }
        }
        other => session_control_err(
            headers,
            &format!("unsupported session/history-subscription action '{other}'"),
        ),
    }
}

#[cfg(test)]
#[path = "../tests/support/history_ipc_tests.rs"]
mod tests;
