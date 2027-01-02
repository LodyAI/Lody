//! Per-window local terminal adapter over the daemon's in-process PTY manager.
//!
//! Exposes bounded, session- and window-scoped PTY operations without leaking
//! filesystem paths, shell commands, PIDs, tokens, or terminal content to logs.

use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Weak};
use std::time::Duration;

use lody_app::{
    AppCommand, AppQuery, AppResponse, ApplicationService as _, TerminalEventSink,
    TerminalOutboundEvent,
};
use lody_app_protocol::next::{Error, SessionId};
use lody_ports::{PortErrorKind, TerminalSnapshot};
use lody_runtime::DaemonRuntime;
use parking_lot::Mutex;
use serde::Deserialize;
use serde_json::{Map, Value, json};
use tokio::sync::watch;
use tokio_util::sync::CancellationToken;

use super::{Host, parse, port, wire};

const DEFAULT_COLS: u16 = 80;
const DEFAULT_ROWS: u16 = 24;
const MAX_COLS: u16 = 500;
const MAX_ROWS: u16 = 200;
const MAX_ID_BYTES: usize = 256;
const MAX_TITLE_BYTES: usize = 256;
const MAX_INPUT_BYTES: usize = 16 * 1024;
const MAX_ATTACH_SCROLLBACK_BYTES: usize = 32 * 1024;
/// Splitting outbound `Data` at 4 KiB guarantees even worst-case JSON escaping
/// (`\u00XX`, 6x) stays well below the 64 KiB `MESSAGE_BYTES` frame ceiling.
const MAX_DATA_CHUNK_BYTES: usize = 4 * 1024;
const MAX_BUFFERED_EVENTS: usize = 256;
const MAX_BUFFERED_EXITS: usize = 64;
const MAX_BUFFERED_BYTES: usize = 256 * 1024;
const MAX_ATTACH_BUFFER_EVENTS: usize = 128;
const MAX_ATTACH_BUFFER_BYTES: usize = 128 * 1024;
const MAX_POLL_EVENTS: usize = 64;
const MAX_POLL_BATCH_BYTES: usize = 32 * 1024;
const MAX_POLL_TIMEOUT_MS: u64 = 5_000;

static NEXT_SINK_ID: AtomicU64 = AtomicU64::new(1);

#[derive(Deserialize)]
#[serde(
    tag = "op",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum TerminalRequest {
    List {
        session_id: SessionId,
    },
    Open {
        session_id: SessionId,
        cols: Option<u16>,
        rows: Option<u16>,
    },
    Attach {
        session_id: SessionId,
        terminal_id: String,
        cols: Option<u16>,
        rows: Option<u16>,
    },
    Input {
        session_id: SessionId,
        terminal_id: String,
        data: String,
    },
    Resize {
        session_id: SessionId,
        terminal_id: String,
        cols: u16,
        rows: u16,
    },
    Detach {
        session_id: SessionId,
        terminal_id: String,
    },
    Close {
        session_id: SessionId,
        terminal_id: String,
    },
    Poll {
        timeout_ms: Option<u64>,
    },
}

struct QueuedEvent {
    terminal_id: String,
    byte_len: usize,
    payload: Value,
}

struct TerminalBinding {
    session_id: SessionId,
    last_seq: u64,
}

struct PendingAttachData {
    seq: u64,
    data: String,
    replay: Option<bool>,
}

#[derive(Default)]
struct AttachBuffer {
    chunks: VecDeque<PendingAttachData>,
    bytes: usize,
    dropped_count: u64,
    dropped_max_seq: u64,
    dropped_unsequenced: bool,
}

#[derive(Default)]
struct Inner {
    sink_id: Option<u64>,
    runtime: Option<Weak<DaemonRuntime>>,
    bindings: HashMap<String, TerminalBinding>,
    attaching: HashMap<String, usize>,
    attach_buffers: HashMap<String, AttachBuffer>,
    pending_opens: usize,
    events: VecDeque<QueuedEvent>,
    buffered_bytes: usize,
    dropped: u64,
    truncated: bool,
    polling: bool,
    closed: bool,
}

/// Per-`Host` terminal bindings, event sink registration, and bounded queue.
///
/// Dropping or calling [`Self::clear`] releases only this window's sink and
/// buffers and NEVER terminates PTY processes owned by the daemon.
pub(super) struct TerminalState {
    inner: Arc<Mutex<Inner>>,
    wake: Arc<watch::Sender<u64>>,
}

impl Default for TerminalState {
    fn default() -> Self {
        let (wake, _rx) = watch::channel(0_u64);
        Self {
            inner: Arc::new(Mutex::new(Inner::default())),
            wake: Arc::new(wake),
        }
    }
}

impl Drop for TerminalState {
    fn drop(&mut self) {
        self.clear();
    }
}

struct WindowTerminalSink {
    inner: Weak<Mutex<Inner>>,
    wake: Weak<watch::Sender<u64>>,
    sink_id: u64,
}

impl TerminalEventSink for WindowTerminalSink {
    fn on_terminal_event(&self, event: TerminalOutboundEvent) {
        let Some(inner_arc) = self.inner.upgrade() else {
            return;
        };
        let (notify_waiter, unregister) = {
            let mut inner = inner_arc.lock();
            if inner.closed || inner.sink_id != Some(self.sink_id) {
                return;
            }
            push_event_locked(&mut inner, event);
            let notify_waiter = !inner.events.is_empty() || inner.truncated;
            let unregister = take_idle_sink_locked(&mut inner);
            (notify_waiter, unregister)
        };
        if notify_waiter && let Some(wake) = self.wake.upgrade() {
            wake.send_modify(|n| *n = n.wrapping_add(1));
        }
        if let Some((rt, sink_id)) = unregister {
            rt.unregister_terminal_sink(sink_id);
        }
    }
}

struct PollGuard<'a> {
    state: &'a TerminalState,
}

impl Drop for PollGuard<'_> {
    fn drop(&mut self) {
        self.state.inner.lock().polling = false;
    }
}

struct PendingOpenGuard<'a> {
    state: &'a TerminalState,
    active: bool,
}

impl Drop for PendingOpenGuard<'_> {
    fn drop(&mut self) {
        if !self.active {
            return;
        }
        let unregister = {
            let mut inner = self.state.inner.lock();
            inner.pending_opens = inner.pending_opens.saturating_sub(1);
            take_idle_sink_locked(&mut inner)
        };
        if let Some((rt, sink_id)) = unregister {
            rt.unregister_terminal_sink(sink_id);
        }
    }
}

struct PendingAttachGuard<'a> {
    state: &'a TerminalState,
    terminal_id: String,
    active: bool,
}

impl Drop for PendingAttachGuard<'_> {
    fn drop(&mut self) {
        if !self.active {
            return;
        }
        let unregister = {
            let mut inner = self.state.inner.lock();
            if let Some(count) = inner.attaching.get_mut(&self.terminal_id) {
                if *count <= 1 {
                    inner.attaching.remove(&self.terminal_id);
                    if let Some(buf) = inner.attach_buffers.remove(&self.terminal_id)
                        && let Some(min_seq) =
                            inner.bindings.get(&self.terminal_id).map(|b| b.last_seq)
                    {
                        promote_attach_buffer_locked(&mut inner, &self.terminal_id, buf, min_seq);
                    }
                } else {
                    *count -= 1;
                }
            } else {
                // `Exit` already cleared `attaching`; discard any leftover buffer so it cannot leak.
                inner.attach_buffers.remove(&self.terminal_id);
            }
            take_idle_sink_locked(&mut inner)
        };
        if let Some((rt, sink_id)) = unregister {
            rt.unregister_terminal_sink(sink_id);
        }
    }
}

fn dec_attaching_locked(inner: &mut Inner, tid: &str) {
    if let Some(count) = inner.attaching.get_mut(tid) {
        if *count <= 1 {
            inner.attaching.remove(tid);
        } else {
            *count -= 1;
        }
    }
}

fn buffer_attach_data_locked(
    inner: &mut Inner,
    terminal_id: &str,
    data: String,
    replay: Option<bool>,
    seq: u64,
) {
    let buf = inner
        .attach_buffers
        .entry(terminal_id.to_owned())
        .or_default();
    let len = data.len();
    if len > MAX_ATTACH_BUFFER_BYTES {
        buf.dropped_count = buf.dropped_count.saturating_add(1);
        if seq == 0 {
            buf.dropped_unsequenced = true;
        } else {
            buf.dropped_max_seq = buf.dropped_max_seq.max(seq);
        }
        return;
    }
    while buf.chunks.len() >= MAX_ATTACH_BUFFER_EVENTS
        || buf.bytes.saturating_add(len) > MAX_ATTACH_BUFFER_BYTES
    {
        let Some(evicted) = buf.chunks.pop_front() else {
            break;
        };
        buf.bytes = buf.bytes.saturating_sub(evicted.data.len());
        buf.dropped_count = buf.dropped_count.saturating_add(1);
        if evicted.seq == 0 {
            buf.dropped_unsequenced = true;
        } else {
            buf.dropped_max_seq = buf.dropped_max_seq.max(evicted.seq);
        }
    }
    buf.bytes = buf.bytes.saturating_add(len);
    buf.chunks
        .push_back(PendingAttachData { seq, data, replay });
}

fn promote_attach_buffer_locked(
    inner: &mut Inner,
    tid: &str,
    buf: AttachBuffer,
    replay_seq: u64,
) -> u64 {
    if buf.dropped_unsequenced || buf.dropped_max_seq > replay_seq {
        inner.truncated = true;
        inner.dropped = inner.dropped.saturating_add(buf.dropped_count);
    }
    let mut max_seq = replay_seq;
    for chunk in buf.chunks {
        if chunk.seq > 0 && chunk.seq <= replay_seq {
            continue;
        }
        if chunk.seq > max_seq {
            max_seq = chunk.seq;
        }
        push_data_chunks_locked(inner, tid, &chunk.data, chunk.replay);
    }
    max_seq
}

#[derive(Default)]
struct PollBatch {
    events: Vec<Value>,
    truncated: bool,
    dropped: u64,
}

impl TerminalState {
    /// Releases this window's sink, bindings, and buffered events without killing PTYs.
    pub(super) fn clear(&self) {
        let unregister = {
            let mut inner = self.inner.lock();
            inner.closed = true;
            inner.bindings.clear();
            inner.attaching.clear();
            inner.attach_buffers.clear();
            inner.events.clear();
            inner.buffered_bytes = 0;
            inner.dropped = 0;
            inner.truncated = false;
            inner.pending_opens = 0;
            let rt = inner.runtime.take().and_then(|w| w.upgrade());
            let sink = inner.sink_id.take();
            rt.zip(sink)
        };
        self.wake.send_modify(|n| *n = n.wrapping_add(1));
        if let Some((rt, sink_id)) = unregister {
            rt.unregister_terminal_sink(sink_id);
        }
    }

    fn ensure_sink(&self, runtime: &Arc<DaemonRuntime>) -> Result<u64, Error> {
        let (old_sink, sink_id) = {
            let mut inner = self.inner.lock();
            if inner.closed {
                return Err(Error::Closed);
            }
            let same_runtime = inner
                .runtime
                .as_ref()
                .and_then(Weak::upgrade)
                .is_some_and(|cur| Arc::ptr_eq(&cur, runtime));
            if same_runtime && let Some(sink_id) = inner.sink_id {
                return Ok(sink_id);
            }
            let prev_rt = inner.runtime.take().and_then(|w| w.upgrade());
            let prev_id = inner.sink_id.take();
            if !same_runtime {
                inner.bindings.clear();
                inner.attaching.clear();
                inner.attach_buffers.clear();
                inner.events.clear();
                inner.buffered_bytes = 0;
                inner.dropped = 0;
                inner.truncated = false;
            }
            let sink_id = NEXT_SINK_ID.fetch_add(1, Ordering::Relaxed);
            inner.sink_id = Some(sink_id);
            inner.runtime = Some(Arc::downgrade(runtime));
            (prev_rt.zip(prev_id), sink_id)
        };
        if let Some((prev_rt, prev_id)) = old_sink {
            prev_rt.unregister_terminal_sink(prev_id);
        }
        self.register_sink_handle(runtime, sink_id)?;
        Ok(sink_id)
    }

    fn register_sink_handle(
        &self,
        runtime: &Arc<DaemonRuntime>,
        sink_id: u64,
    ) -> Result<(), Error> {
        let sink = Arc::new(WindowTerminalSink {
            inner: Arc::downgrade(&self.inner),
            wake: Arc::downgrade(&self.wake),
            sink_id,
        });
        runtime.register_terminal_sink(sink_id, sink);
        // If `clear()`, `unbind()`, `Exit`, or a runtime swap raced ahead before
        // registration finished, its unregister was a no-op; undo the stale sink now.
        let status = {
            let inner = self.inner.lock();
            if inner.closed {
                Err(Error::Closed)
            } else {
                let same_runtime = inner
                    .runtime
                    .as_ref()
                    .and_then(Weak::upgrade)
                    .is_some_and(|cur| Arc::ptr_eq(&cur, runtime));
                if inner.sink_id == Some(sink_id) && same_runtime {
                    Ok(())
                } else {
                    Err(Error::Stale)
                }
            }
        };
        if status.is_err() {
            runtime.unregister_terminal_sink(sink_id);
        }
        status
    }

    fn begin_open<'a>(
        &'a self,
        runtime: &Arc<DaemonRuntime>,
    ) -> Result<PendingOpenGuard<'a>, Error> {
        let _sink_id = self.ensure_sink(runtime)?;
        {
            let mut inner = self.inner.lock();
            if inner.closed {
                return Err(Error::Closed);
            }
            inner.pending_opens = inner.pending_opens.saturating_add(1);
        }
        Ok(PendingOpenGuard {
            state: self,
            active: true,
        })
    }

    fn finish_open(
        &self,
        mut guard: PendingOpenGuard<'_>,
        runtime: &Arc<DaemonRuntime>,
        sid: SessionId,
        tid: String,
    ) -> bool {
        guard.active = false;
        let (bound, unregister) = {
            let mut inner = self.inner.lock();
            inner.pending_opens = inner.pending_opens.saturating_sub(1);
            let same_runtime = inner
                .runtime
                .as_ref()
                .and_then(Weak::upgrade)
                .is_some_and(|cur| Arc::ptr_eq(&cur, runtime));
            let bound = !inner.closed && same_runtime;
            if bound {
                inner.bindings.insert(
                    tid,
                    TerminalBinding {
                        session_id: sid,
                        last_seq: 0,
                    },
                );
            }
            (bound, take_idle_sink_locked(&mut inner))
        };
        if let Some((rt, sink_id)) = unregister {
            rt.unregister_terminal_sink(sink_id);
        }
        bound
    }

    fn begin_attach<'a>(
        &'a self,
        runtime: &Arc<DaemonRuntime>,
        terminal_id: String,
    ) -> Result<PendingAttachGuard<'a>, Error> {
        let _sink_id = self.ensure_sink(runtime)?;
        {
            let mut inner = self.inner.lock();
            if inner.closed {
                return Err(Error::Closed);
            }
            let same_runtime = inner
                .runtime
                .as_ref()
                .and_then(Weak::upgrade)
                .is_some_and(|cur| Arc::ptr_eq(&cur, runtime));
            if !same_runtime {
                return Err(Error::Stale);
            }
            *inner.attaching.entry(terminal_id.clone()).or_insert(0) += 1;
        }
        Ok(PendingAttachGuard {
            state: self,
            terminal_id,
            active: true,
        })
    }

    fn finish_attach(
        &self,
        mut guard: PendingAttachGuard<'_>,
        runtime: &Arc<DaemonRuntime>,
        sid: SessionId,
        tid: String,
        replay_seq: u64,
    ) -> Result<(), Error> {
        guard.active = false;
        let (status, notify_waiter, unregister) = {
            let mut inner = self.inner.lock();
            dec_attaching_locked(&mut inner, &tid);
            let buf = if inner.attaching.contains_key(&tid) {
                None
            } else {
                inner.attach_buffers.remove(&tid)
            };
            if inner.closed {
                (Err(Error::Closed), false, take_idle_sink_locked(&mut inner))
            } else {
                let same_runtime = inner
                    .runtime
                    .as_ref()
                    .and_then(Weak::upgrade)
                    .is_some_and(|cur| Arc::ptr_eq(&cur, runtime));
                if !same_runtime {
                    (Err(Error::Stale), false, take_idle_sink_locked(&mut inner))
                } else {
                    let has_exit = purge_stale_terminal_events_locked(&mut inner, &tid);
                    let mut saved_exits = Vec::new();
                    if has_exit {
                        let mut i = 0;
                        while i < inner.events.len() {
                            if inner.events[i].terminal_id == tid && is_exit_event(&inner.events[i])
                            {
                                if let Some(ev) = inner.events.remove(i) {
                                    inner.buffered_bytes =
                                        inner.buffered_bytes.saturating_sub(ev.byte_len);
                                    saved_exits.push(ev);
                                }
                            } else {
                                i += 1;
                            }
                        }
                    }
                    let max_seq = if let Some(buf) = buf {
                        promote_attach_buffer_locked(&mut inner, &tid, buf, replay_seq)
                    } else {
                        replay_seq
                    };
                    for ev in saved_exits {
                        push_raw_event_locked(&mut inner, ev.terminal_id, ev.payload, ev.byte_len);
                    }
                    if !has_exit {
                        inner.bindings.insert(
                            tid,
                            TerminalBinding {
                                session_id: sid,
                                last_seq: max_seq,
                            },
                        );
                    }
                    let notify = !inner.events.is_empty() || inner.truncated;
                    (Ok(()), notify, take_idle_sink_locked(&mut inner))
                }
            }
        };
        if notify_waiter {
            self.wake.send_modify(|n| *n = n.wrapping_add(1));
        }
        if let Some((rt, sink_id)) = unregister {
            rt.unregister_terminal_sink(sink_id);
        }
        status
    }

    fn unbind_keep_exit(&self, tid: &str) {
        let unregister = {
            let mut inner = self.inner.lock();
            inner.bindings.remove(tid);
            inner.attach_buffers.remove(tid);
            purge_stale_terminal_events_locked(&mut inner, tid);
            take_idle_sink_locked(&mut inner)
        };
        if let Some((rt, sink_id)) = unregister {
            rt.unregister_terminal_sink(sink_id);
        }
    }

    fn unbind(&self, tid: &str) {
        let unregister = {
            let mut inner = self.inner.lock();
            inner.bindings.remove(tid);
            inner.attach_buffers.remove(tid);
            let mut buffered = inner.buffered_bytes;
            inner.events.retain(|ev| {
                if ev.terminal_id == tid {
                    buffered = buffered.saturating_sub(ev.byte_len);
                    false
                } else {
                    true
                }
            });
            inner.buffered_bytes = buffered;
            take_idle_sink_locked(&mut inner)
        };
        if let Some((rt, sink_id)) = unregister {
            rt.unregister_terminal_sink(sink_id);
        }
    }

    fn is_bound(&self, runtime: &Arc<DaemonRuntime>, sid: &SessionId, tid: &str) -> bool {
        let inner = self.inner.lock();
        !inner.closed
            && inner
                .runtime
                .as_ref()
                .and_then(Weak::upgrade)
                .is_some_and(|cur| Arc::ptr_eq(&cur, runtime))
            && inner
                .bindings
                .get(tid)
                .is_some_and(|b| &b.session_id == sid)
    }

    fn require_bound(
        &self,
        runtime: &Arc<DaemonRuntime>,
        sid: &SessionId,
        tid: &str,
    ) -> Result<(), Error> {
        let inner = self.inner.lock();
        if inner.closed {
            return Err(Error::Closed);
        }
        let same_runtime = inner
            .runtime
            .as_ref()
            .and_then(Weak::upgrade)
            .is_some_and(|cur| Arc::ptr_eq(&cur, runtime));
        if !same_runtime {
            return Err(Error::Stale);
        }
        if inner.bindings.get(tid).map(|b| &b.session_id) != Some(sid) {
            return Err(Error::Unauthorized);
        }
        Ok(())
    }

    fn drain_batch_locked(inner: &mut Inner) -> PollBatch {
        let mut events = Vec::new();
        let mut batch_bytes = 0usize;
        while events.len() < MAX_POLL_EVENTS {
            let Some(front) = inner.events.front() else {
                break;
            };
            let encoded_len = serde_json::to_vec(&front.payload)
                .map(|b| b.len())
                .unwrap_or(usize::MAX);
            if !events.is_empty() && batch_bytes.saturating_add(encoded_len) > MAX_POLL_BATCH_BYTES
            {
                break;
            }
            if let Some(ev) = inner.events.pop_front() {
                inner.buffered_bytes = inner.buffered_bytes.saturating_sub(ev.byte_len);
                if encoded_len > MAX_POLL_BATCH_BYTES {
                    inner.truncated = true;
                    inner.dropped = inner.dropped.saturating_add(1);
                    continue;
                }
                batch_bytes = batch_bytes.saturating_add(encoded_len);
                events.push(ev.payload);
            }
        }
        let truncated = std::mem::take(&mut inner.truncated);
        let dropped = std::mem::take(&mut inner.dropped);
        PollBatch {
            events,
            truncated,
            dropped,
        }
    }

    async fn poll(&self, cancel: &CancellationToken, timeout_ms: u64) -> Result<PollBatch, Error> {
        {
            let mut inner = self.inner.lock();
            if inner.closed {
                return Err(Error::Closed);
            }
            if inner.polling {
                return Err(Error::Busy);
            }
            inner.polling = true;
        }
        let _guard = PollGuard { state: self };

        let mut wake_rx = self.wake.subscribe();
        {
            let mut inner = self.inner.lock();
            if inner.closed {
                return Err(Error::Closed);
            }
            if !inner.events.is_empty() || inner.truncated || timeout_ms == 0 {
                return Ok(Self::drain_batch_locked(&mut inner));
            }
        }

        let wait = async {
            loop {
                tokio::select! {
                    biased;
                    () = cancel.cancelled() => return Err(Error::Closed),
                    res = wake_rx.changed() => {
                        if res.is_err() {
                            return Err(Error::Closed);
                        }
                    }
                }
                let mut inner = self.inner.lock();
                if inner.closed {
                    return Err(Error::Closed);
                }
                if !inner.events.is_empty() || inner.truncated {
                    return Ok(Self::drain_batch_locked(&mut inner));
                }
            }
        };

        match tokio::time::timeout(Duration::from_millis(timeout_ms), wait).await {
            Ok(result) => result,
            Err(_) => {
                let mut inner = self.inner.lock();
                if inner.closed {
                    return Err(Error::Closed);
                }
                Ok(Self::drain_batch_locked(&mut inner))
            }
        }
    }
}

fn take_idle_sink_locked(inner: &mut Inner) -> Option<(Arc<DaemonRuntime>, u64)> {
    if inner.bindings.is_empty() && inner.attaching.is_empty() && inner.pending_opens == 0 {
        let rt = inner.runtime.take().and_then(|w| w.upgrade());
        let sink_id = inner.sink_id.take();
        return rt.zip(sink_id);
    }
    None
}

/// Drops stale queued `data`/`title` events for `tid` (e.g. on reattach after
/// truncation) while preserving any queued `exit` so a dying PTY is never masked.
fn purge_stale_terminal_events_locked(inner: &mut Inner, tid: &str) -> bool {
    let mut has_exit = false;
    let mut buffered = inner.buffered_bytes;
    inner.events.retain(|ev| {
        if ev.terminal_id != tid {
            return true;
        }
        if ev.payload.get("type").and_then(Value::as_str) == Some("exit") {
            has_exit = true;
            return true;
        }
        buffered = buffered.saturating_sub(ev.byte_len);
        false
    });
    inner.buffered_bytes = buffered;
    has_exit
}

fn is_exit_event(ev: &QueuedEvent) -> bool {
    ev.payload.get("type").and_then(Value::as_str) == Some("exit")
}

fn evict_oldest_non_exit_locked(inner: &mut Inner) -> bool {
    let Some(idx) = inner.events.iter().position(|ev| !is_exit_event(ev)) else {
        return false;
    };
    if let Some(evicted) = inner.events.remove(idx) {
        inner.buffered_bytes = inner.buffered_bytes.saturating_sub(evicted.byte_len);
        inner.truncated = true;
        inner.dropped = inner.dropped.saturating_add(1);
        return true;
    }
    false
}

fn push_raw_event_locked(inner: &mut Inner, terminal_id: String, payload: Value, byte_len: usize) {
    let is_exit = payload.get("type").and_then(Value::as_str) == Some("exit");
    if !is_exit && byte_len > MAX_BUFFERED_BYTES {
        inner.truncated = true;
        inner.dropped = inner.dropped.saturating_add(1);
        return;
    }
    if is_exit {
        let exit_count = inner.events.iter().filter(|ev| is_exit_event(ev)).count();
        if exit_count >= MAX_BUFFERED_EXITS
            && let Some(idx) = inner.events.iter().position(is_exit_event)
            && let Some(evicted) = inner.events.remove(idx)
        {
            inner.buffered_bytes = inner.buffered_bytes.saturating_sub(evicted.byte_len);
            inner.truncated = true;
            inner.dropped = inner.dropped.saturating_add(1);
        }
    }
    while inner.events.len() >= MAX_BUFFERED_EVENTS
        || inner.buffered_bytes.saturating_add(byte_len) > MAX_BUFFERED_BYTES
    {
        if !evict_oldest_non_exit_locked(inner) {
            if is_exit {
                break;
            }
            inner.truncated = true;
            inner.dropped = inner.dropped.saturating_add(1);
            return;
        }
    }
    inner.buffered_bytes = inner.buffered_bytes.saturating_add(byte_len);
    inner.events.push_back(QueuedEvent {
        terminal_id,
        byte_len,
        payload,
    });
}

fn push_data_chunks_locked(inner: &mut Inner, terminal_id: &str, data: &str, replay: Option<bool>) {
    for chunk in split_utf8_chunks(data, MAX_DATA_CHUNK_BYTES) {
        let mut obj = Map::new();
        obj.insert("type".to_owned(), json!("data"));
        obj.insert("terminalId".to_owned(), json!(terminal_id));
        obj.insert("data".to_owned(), json!(chunk));
        if replay == Some(true) {
            obj.insert("replay".to_owned(), json!(true));
        }
        push_raw_event_locked(
            inner,
            terminal_id.to_owned(),
            Value::Object(obj),
            chunk.len(),
        );
    }
}

fn push_event_locked(inner: &mut Inner, event: TerminalOutboundEvent) {
    match event {
        TerminalOutboundEvent::Data {
            terminal_id,
            data,
            replay,
            seq,
        } => {
            if inner.attaching.contains_key(&terminal_id) {
                buffer_attach_data_locked(inner, &terminal_id, data, replay, seq);
                return;
            }
            let Some(binding) = inner.bindings.get_mut(&terminal_id) else {
                return;
            };
            if seq > 0 && seq <= binding.last_seq {
                return;
            }
            if seq > binding.last_seq {
                binding.last_seq = seq;
            }
            push_data_chunks_locked(inner, &terminal_id, &data, replay);
        }
        TerminalOutboundEvent::Title { terminal_id, title } => {
            if !inner.bindings.contains_key(&terminal_id)
                && !inner.attaching.contains_key(&terminal_id)
            {
                return;
            }
            let title = utf8_prefix_bounded(&title, MAX_TITLE_BYTES);
            let len = title.len();
            let payload = json!({
                "type": "title",
                "terminalId": terminal_id,
                "title": title,
            });
            push_raw_event_locked(inner, terminal_id, payload, len);
        }
        TerminalOutboundEvent::Exit {
            terminal_id,
            exit_code,
            signal,
        } => {
            let was_bound = inner.bindings.remove(&terminal_id).is_some();
            let was_attaching = inner.attaching.remove(&terminal_id).is_some();
            if !was_bound && !was_attaching {
                return;
            }
            let mut obj = Map::new();
            obj.insert("type".to_owned(), json!("exit"));
            obj.insert("terminalId".to_owned(), json!(terminal_id));
            obj.insert("exitCode".to_owned(), json!(exit_code));
            if let Some(sig) = signal {
                obj.insert("signal".to_owned(), json!(sig));
            }
            push_raw_event_locked(inner, terminal_id, Value::Object(obj), 32);
        }
    }
}

fn valid_id(id: &str) -> bool {
    !id.trim().is_empty() && id.len() <= MAX_ID_BYTES
}

fn valid_dims(cols: u16, rows: u16) -> Result<(u16, u16), Error> {
    if cols == 0 || cols > MAX_COLS || rows == 0 || rows > MAX_ROWS {
        return Err(Error::InvalidRequest);
    }
    Ok((cols, rows))
}

fn has_local_project(meta: &Map<String, Value>) -> bool {
    let Some(project) = meta.get("project").and_then(Value::as_object) else {
        return false;
    };
    let kind = project
        .get("kind")
        .or_else(|| project.get("type"))
        .and_then(Value::as_str);
    kind == Some("local")
        && project
            .get("localProjectId")
            .and_then(Value::as_str)
            .is_some_and(|s| !s.trim().is_empty())
}

fn utf8_prefix_bounded(raw: &str, max_bytes: usize) -> &str {
    if raw.len() <= max_bytes {
        return raw;
    }
    let mut end = max_bytes;
    while end > 0 && !raw.is_char_boundary(end) {
        end -= 1;
    }
    &raw[..end]
}

fn advance_past_partial_escape(raw: &str, mut start: usize) -> usize {
    let bytes = raw.as_bytes();
    let lookback_start = start.saturating_sub(64);
    let Some(rel_esc) = bytes[lookback_start..start]
        .iter()
        .rposition(|&b| b == 0x1b)
    else {
        return start;
    };
    let esc = lookback_start + rel_esc;
    match bytes.get(esc + 1).copied() {
        // Incomplete CSI sequence (`ESC [` ... final byte 0x40..=0x7e).
        Some(b'[') => {
            if esc + 2 <= start
                && bytes[esc + 2..start]
                    .iter()
                    .any(|&b| (0x40..=0x7e).contains(&b))
            {
                return start;
            }
            let mut cursor = start.max(esc + 2);
            while cursor < bytes.len() && !(0x40..=0x7e).contains(&bytes[cursor]) {
                cursor += 1;
            }
            if cursor < bytes.len() {
                start = cursor + 1;
            } else {
                start = bytes.len();
            }
        }
        // Incomplete OSC sequence (`ESC ]` ... BEL or `ESC \`).
        Some(b']') => {
            let prefix = if esc + 2 <= start {
                &bytes[esc + 2..start]
            } else {
                &[]
            };
            if prefix.contains(&0x07) || prefix.windows(2).any(|w| w == b"\x1b\\") {
                return start;
            }
            let mut cursor = start.max(esc + 2);
            while cursor < bytes.len() {
                if bytes[cursor] == 0x07 {
                    start = cursor + 1;
                    break;
                }
                if cursor + 1 < bytes.len() && bytes[cursor] == 0x1b && bytes[cursor + 1] == b'\\' {
                    start = cursor + 2;
                    break;
                }
                cursor += 1;
            }
            if cursor >= bytes.len() {
                start = bytes.len();
            }
        }
        _ => {}
    }
    while start < raw.len() && !raw.is_char_boundary(start) {
        start += 1;
    }
    start
}

fn utf8_tail_bounded(raw: &str, max_bytes: usize) -> (&str, bool) {
    if raw.len() <= max_bytes {
        return (raw, false);
    }
    let mut start = raw.len().saturating_sub(max_bytes);
    while start < raw.len() && !raw.is_char_boundary(start) {
        start += 1;
    }
    let start = advance_past_partial_escape(raw, start);
    (&raw[start..], true)
}

fn split_utf8_chunks(mut raw: &str, max_bytes: usize) -> Vec<&str> {
    let mut out = Vec::new();
    while !raw.is_empty() {
        let head = utf8_prefix_bounded(raw, max_bytes);
        if head.is_empty() {
            break;
        }
        out.push(head);
        raw = &raw[head.len()..];
    }
    out
}

fn project_snapshot(snap: TerminalSnapshot, attached: bool) -> Value {
    json!({
        "terminalId": snap.terminal_id,
        "title": utf8_prefix_bounded(&snap.title, MAX_TITLE_BYTES),
        "attached": attached,
    })
}

fn map_terminal_err(err: lody_ports::PortError) -> Error {
    use crate::router_helpers::next_wire::{
        DomainConflictPolicy::StaleOnNotFound, OpAccess::Write, port_op,
    };
    port_op("terminal", Write, StaleOnNotFound, err)
}

impl Host {
    /// Handles window-scoped local terminal operations for Desktop Next.
    pub(super) async fn terminal(&self, request: Value) -> Result<Value, Error> {
        let req: TerminalRequest = parse(request)?;
        self.verify().await?;

        match req {
            TerminalRequest::Poll { timeout_ms } => {
                let wait = timeout_ms.unwrap_or(0).min(MAX_POLL_TIMEOUT_MS);
                let batch = self.terminals.poll(&self.cancel, wait).await?;
                wire(json!({
                    "events": batch.events,
                    "truncated": batch.truncated,
                    "dropped": batch.dropped,
                }))
            }
            TerminalRequest::List { session_id } => {
                if !valid_id(&session_id.0) {
                    return Err(Error::InvalidRequest);
                }
                let _meta = self.session(&session_id)?;
                let runtime = self
                    .server
                    .agent_subsystem
                    .active_runtime()
                    .ok_or(Error::Busy)?;
                let resp = runtime
                    .query_async(
                        &self.caller(),
                        AppQuery::ListTerminals {
                            session_id: session_id.clone(),
                        },
                    )
                    .await
                    .map_err(map_terminal_err)?;
                self.verify().await?;
                self.session(&session_id)?;
                let AppResponse::TerminalsListed { terminals, .. } = resp else {
                    return Err(Error::Unconfirmed);
                };
                let items: Vec<Value> = terminals
                    .into_iter()
                    .map(|snap| {
                        let attached =
                            self.terminals
                                .is_bound(&runtime, &session_id, &snap.terminal_id);
                        project_snapshot(snap, attached)
                    })
                    .collect();
                wire(json!({ "terminals": items }))
            }
            TerminalRequest::Open {
                session_id,
                cols,
                rows,
            } => {
                if !valid_id(&session_id.0) {
                    return Err(Error::InvalidRequest);
                }
                let (cols, rows) =
                    valid_dims(cols.unwrap_or(DEFAULT_COLS), rows.unwrap_or(DEFAULT_ROWS))?;
                let meta = self.session(&session_id)?;
                if lody_app::local_roost::archived(&meta) || !has_local_project(&meta) {
                    return Err(Error::InvalidRequest);
                }
                let runtime = self
                    .server
                    .agent_subsystem
                    .active_runtime()
                    .ok_or(Error::Busy)?;
                let open_guard = self.terminals.begin_open(&runtime)?;
                let resp = runtime
                    .execute_async(
                        &self.caller(),
                        AppCommand::TerminalOpen {
                            session_id: session_id.clone(),
                            cols,
                            rows,
                        },
                    )
                    .await
                    .map_err(map_terminal_err)?;
                let AppResponse::TerminalOpened(out) = resp else {
                    return Err(Error::Unconfirmed);
                };
                if let Err(err) = self.verify().await.and_then(|()| {
                    let meta = self.session(&session_id)?;
                    if lody_app::local_roost::archived(&meta) {
                        return Err(Error::InvalidRequest);
                    }
                    Ok(())
                }) {
                    drop(open_guard);
                    drop(
                        runtime
                            .execute_async(
                                &self.caller(),
                                AppCommand::TerminalClose {
                                    terminal_id: out.terminal_id,
                                },
                            )
                            .await,
                    );
                    return Err(err);
                }
                if !self.terminals.finish_open(
                    open_guard,
                    &runtime,
                    session_id,
                    out.terminal_id.clone(),
                ) {
                    drop(
                        runtime
                            .execute_async(
                                &self.caller(),
                                AppCommand::TerminalClose {
                                    terminal_id: out.terminal_id,
                                },
                            )
                            .await,
                    );
                    return Err(Error::Closed);
                }
                wire(json!({ "terminalId": out.terminal_id }))
            }
            TerminalRequest::Attach {
                session_id,
                terminal_id,
                cols,
                rows,
            } => {
                if !valid_id(&session_id.0) || !valid_id(&terminal_id) {
                    return Err(Error::InvalidRequest);
                }
                let (cols, rows) =
                    valid_dims(cols.unwrap_or(DEFAULT_COLS), rows.unwrap_or(DEFAULT_ROWS))?;
                let meta = self.session(&session_id)?;
                if lody_app::local_roost::archived(&meta) {
                    return Err(Error::InvalidRequest);
                }
                let runtime = self
                    .server
                    .agent_subsystem
                    .active_runtime()
                    .ok_or(Error::Busy)?;
                // Verify the terminal belongs to `session_id` before attaching.
                let listed = runtime
                    .query_async(
                        &self.caller(),
                        AppQuery::ListTerminals {
                            session_id: session_id.clone(),
                        },
                    )
                    .await
                    .map_err(map_terminal_err)?;
                let AppResponse::TerminalsListed { terminals, .. } = listed else {
                    return Err(Error::Unconfirmed);
                };
                if !terminals.iter().any(|t| t.terminal_id == terminal_id) {
                    return Err(Error::Unauthorized);
                }
                let attach_guard = self.terminals.begin_attach(&runtime, terminal_id.clone())?;
                let replay = runtime
                    .execute_async(
                        &self.caller(),
                        AppCommand::TerminalAttach {
                            terminal_id: terminal_id.clone(),
                            cols,
                            rows,
                        },
                    )
                    .await
                    .map_err(map_terminal_err)?;
                self.verify().await?;
                let meta = self.session(&session_id)?;
                if lody_app::local_roost::archived(&meta) {
                    return Err(Error::InvalidRequest);
                }
                let AppResponse::TerminalAttached(replay) = replay else {
                    return Err(Error::Unconfirmed);
                };
                self.terminals.finish_attach(
                    attach_guard,
                    &runtime,
                    session_id,
                    terminal_id.clone(),
                    replay.seq,
                )?;
                let (scrollback, truncated) =
                    utf8_tail_bounded(&replay.scrollback, MAX_ATTACH_SCROLLBACK_BYTES);
                wire(json!({
                    "terminalId": terminal_id,
                    "title": utf8_prefix_bounded(&replay.title, MAX_TITLE_BYTES),
                    "scrollback": scrollback,
                    "truncated": truncated,
                }))
            }
            TerminalRequest::Input {
                session_id,
                terminal_id,
                data,
            } => {
                if !valid_id(&session_id.0)
                    || !valid_id(&terminal_id)
                    || data.is_empty()
                    || data.len() > MAX_INPUT_BYTES
                {
                    return Err(Error::InvalidRequest);
                }
                let meta = self.session(&session_id)?;
                if lody_app::local_roost::archived(&meta) {
                    return Err(Error::InvalidRequest);
                }
                let runtime = self
                    .server
                    .agent_subsystem
                    .active_runtime()
                    .ok_or(Error::Busy)?;
                self.terminals
                    .require_bound(&runtime, &session_id, &terminal_id)?;
                drop(
                    runtime
                        .execute_async(
                            &self.caller(),
                            AppCommand::TerminalInput { terminal_id, data },
                        )
                        .await
                        .map_err(map_terminal_err)?,
                );
                wire(json!({ "ok": true }))
            }
            TerminalRequest::Resize {
                session_id,
                terminal_id,
                cols,
                rows,
            } => {
                if !valid_id(&session_id.0) || !valid_id(&terminal_id) {
                    return Err(Error::InvalidRequest);
                }
                let (cols, rows) = valid_dims(cols, rows)?;
                let _meta = self.session(&session_id)?;
                let runtime = self
                    .server
                    .agent_subsystem
                    .active_runtime()
                    .ok_or(Error::Busy)?;
                self.terminals
                    .require_bound(&runtime, &session_id, &terminal_id)?;
                drop(
                    runtime
                        .execute_async(
                            &self.caller(),
                            AppCommand::TerminalResize {
                                terminal_id,
                                cols,
                                rows,
                            },
                        )
                        .await
                        .map_err(map_terminal_err)?,
                );
                wire(json!({ "ok": true }))
            }
            TerminalRequest::Detach {
                session_id,
                terminal_id,
            } => {
                if !valid_id(&session_id.0) || !valid_id(&terminal_id) {
                    return Err(Error::InvalidRequest);
                }
                let runtime = self
                    .server
                    .agent_subsystem
                    .active_runtime()
                    .ok_or(Error::Busy)?;
                self.terminals
                    .require_bound(&runtime, &session_id, &terminal_id)?;
                self.terminals.unbind(&terminal_id);
                wire(json!({ "ok": true }))
            }
            TerminalRequest::Close {
                session_id,
                terminal_id,
            } => {
                if !valid_id(&session_id.0) || !valid_id(&terminal_id) {
                    return Err(Error::InvalidRequest);
                }
                let _meta = self.session(&session_id)?;
                let runtime = self
                    .server
                    .agent_subsystem
                    .active_runtime()
                    .ok_or(Error::Busy)?;
                self.terminals
                    .require_bound(&runtime, &session_id, &terminal_id)?;
                if let Err(err) = runtime
                    .execute_async(
                        &self.caller(),
                        AppCommand::TerminalClose {
                            terminal_id: terminal_id.clone(),
                        },
                    )
                    .await
                {
                    if err.kind == PortErrorKind::NotFound {
                        self.terminals.unbind_keep_exit(&terminal_id);
                    }
                    return Err(map_terminal_err(err));
                }
                self.terminals.unbind(&terminal_id);
                wire(json!({ "ok": true }))
            }
        }
    }
}

#[cfg(test)]
#[path = "terminal_tests.rs"]
mod tests;
