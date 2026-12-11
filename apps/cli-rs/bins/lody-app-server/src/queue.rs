use lody_app_protocol::{
    ClientRole, HostPreemptedNotification, HybridFrameHeader, JsonRpcNotification, JsonRpcRequest,
    JsonRpcResponse, OUTBOUND_BYTE_BUDGET_BYTES, OUTBOUND_MESSAGE_BUDGET, RunnerInvocationScope,
    WIRE_FLAG_FIN, WIRE_FRAME_HEADER_BYTES, WireFrame, WireFrameKind, WirePriority, error_codes,
    split_into_wire_chunks,
};
use lody_ports::{PortError, PortErrorKind, PortResult};
use parking_lot::Mutex;
use serde_json::json;
use std::collections::{HashMap, VecDeque};
use std::sync::Arc;
use tokio::sync::{Notify, watch};

/// Maximum retained disconnect-replay sessions kept in memory per server instance.
pub const MAX_RETAINED_REPLAY_SESSIONS: usize = 64;

/// Reserved `P0` emergency headroom above the 16 MiB budget so `-32001 Busy` errors,
/// `Close`, `Ack`, and `HostPreempted` frames can still be emitted under backpressure.
pub const EMERGENCY_P0_RESERVE_BYTES: usize = 64 * 1024;

/// Per-connection outbound priority queue & replay budget configuration.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct OutboundQueueConfig {
    pub max_bytes: usize,
    pub max_messages: usize,
    pub emergency_p0_reserve_bytes: usize,
    pub max_replay_bytes: usize,
    pub max_replay_frames: usize,
}

impl Default for OutboundQueueConfig {
    fn default() -> Self {
        Self {
            max_bytes: OUTBOUND_BYTE_BUDGET_BYTES,
            max_messages: OUTBOUND_MESSAGE_BUDGET,
            emergency_p0_reserve_bytes: EMERGENCY_P0_RESERVE_BYTES,
            max_replay_bytes: OUTBOUND_BYTE_BUDGET_BYTES,
            max_replay_frames: OUTBOUND_MESSAGE_BUDGET,
        }
    }
}

/// Error returned when an outbound enqueue exceeds the connection's byte or message budget.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OutboundBusyError {
    pub queued_bytes: usize,
    pub max_bytes: usize,
    pub queued_messages: usize,
    pub max_messages: usize,
    pub requested_bytes: usize,
}

impl OutboundBusyError {
    /// Converts this overload condition into a `-32001` (`BUSY`) [`PortError`].
    pub fn to_message(&self) -> String {
        format!(
            "outbound queue budget exceeded (queued={}B + {}B > {}B, msgs={}/{})",
            self.queued_bytes,
            self.requested_bytes,
            self.max_bytes,
            self.queued_messages,
            self.max_messages
        )
    }
}

/// Level-triggered signal notified when an outbound `Close` frame is flushed or dropped.
#[derive(Debug)]
pub struct FlushSignal {
    tx: Arc<watch::Sender<bool>>,
}

impl FlushSignal {
    /// Creates a new `(FlushSignal, watch::Receiver<bool>)` pair.
    pub fn pair() -> (Self, watch::Receiver<bool>) {
        let (tx, rx) = watch::channel(false);
        (Self { tx: Arc::new(tx) }, rx)
    }

    /// Marks the flush completed immediately.
    pub fn mark_flushed(self) {
        if self.tx.send(true).is_err() {
            lody_telemetry::tracing::debug!("outbound flush receiver already dropped");
        }
    }
}

impl Drop for FlushSignal {
    fn drop(&mut self) {
        if self.tx.send(true).is_err() {
            lody_telemetry::tracing::debug!("outbound flush receiver already dropped");
        }
    }
}

/// Action consumed by the raw-pipe or NDJSON writer loop.
#[derive(Debug)]
pub enum QueuedOutboundAction {
    /// One `<= 64 KiB` 18-byte hybrid wire frame (with its serialized JSON-RPC or raw binary payload).
    Wire(Box<WireFrame>),
    /// Graceful `DesktopHost` epoch preemption notification followed by explicit close.
    GracefulPreempt(HostPreemptedNotification),
    /// Explicit graceful close frame (for raw pipe transport).
    Close {
        reason: Option<String>,
        flushed: Option<FlushSignal>,
    },
}

/// Parameters for enqueuing a logical outbound message into [`OutboundQueue`].
#[derive(Debug, Clone)]
pub struct OutboundMessageSpec<'a> {
    pub priority: WirePriority,
    pub kind: WireFrameKind,
    pub base_flags: u8,
    pub stream_id: Option<u16>,
    pub header: Option<HybridFrameHeader>,
    pub payload: &'a [u8],
    pub record_in_replay: bool,
}

#[derive(Debug, Clone)]
struct ReplayEntry {
    frame: WireFrame,
    wire_bytes: usize,
}

/// Bounded per-connection unacknowledged frame replay buffer (`seq_id`/`ack_id`).
#[derive(Debug, Clone)]
pub struct ReplayBuffer {
    entries: VecDeque<ReplayEntry>,
    total_bytes: usize,
    max_bytes: usize,
    max_frames: usize,
    /// Lowest `seq_id` still contiguous from the last purge; if frames were evicted past capacity,
    /// tracks the highest evicted `seq_id` so stale reconnects fail closed.
    evicted_up_to_seq: u32,
}

impl ReplayBuffer {
    /// Creates an empty bounded replay buffer.
    pub fn new(max_bytes: usize, max_frames: usize) -> Self {
        Self {
            entries: VecDeque::new(),
            total_bytes: 0,
            max_bytes,
            max_frames,
            evicted_up_to_seq: 0,
        }
    }

    /// Records a newly sequenced reliable outbound frame, evicting oldest entries if cap is reached.
    pub fn record(&mut self, frame: WireFrame) {
        if frame.seq_id == 0 || frame.kind.is_control() {
            return;
        }
        let wire_bytes = estimate_wire_frame_bytes(&frame);
        self.entries.push_back(ReplayEntry { frame, wire_bytes });
        self.total_bytes = self.total_bytes.saturating_add(wire_bytes);
        while self.entries.len() > self.max_frames || self.total_bytes > self.max_bytes {
            let Some(evicted) = self.entries.pop_front() else {
                break;
            };
            self.total_bytes = self.total_bytes.saturating_sub(evicted.wire_bytes);
            self.evicted_up_to_seq = self.evicted_up_to_seq.max(evicted.frame.seq_id);
        }
    }

    /// Acknowledges and discards all frames with `seq_id <= ack_id`.
    pub fn ack_up_to(&mut self, ack_id: u32) {
        if ack_id == 0 {
            return;
        }
        while let Some(front) = self.entries.front() {
            if front.frame.seq_id <= ack_id {
                let Some(removed) = self.entries.pop_front() else {
                    break;
                };
                self.total_bytes = self.total_bytes.saturating_sub(removed.wire_bytes);
            } else {
                break;
            }
        }
    }

    /// Returns all retained frames strictly after `last_ack_id`, failing closed if the replay
    /// window rolled past `last_ack_id`.
    pub fn drain_since(&mut self, last_ack_id: u32) -> PortResult<Vec<WireFrame>> {
        if last_ack_id < self.evicted_up_to_seq {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                format!(
                    "replay buffer rolled past ack_id {last_ack_id} (evicted up to {})",
                    self.evicted_up_to_seq
                ),
            ));
        }
        self.ack_up_to(last_ack_id);
        Ok(self.entries.iter().map(|e| e.frame.clone()).collect())
    }

    /// Number of unacknowledged frames currently retained.
    pub fn len(&self) -> usize {
        self.entries.len()
    }

    /// Returns `true` when no unacknowledged frames are retained.
    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    /// Aggregate wire bytes retained in the replay buffer.
    pub fn total_bytes(&self) -> usize {
        self.total_bytes
    }
}

#[derive(Debug)]
struct QueueEntry {
    action: QueuedOutboundAction,
    wire_bytes: usize,
}

#[derive(Debug)]
struct OutboundQueueState {
    p0: VecDeque<QueueEntry>,
    p1: VecDeque<QueueEntry>,
    p2: VecDeque<QueueEntry>,
    queued_bytes: usize,
    queued_messages: usize,
    next_seq_id: u32,
    next_stream_id: u16,
    latest_peer_ack_id: u32,
    closed: bool,
    overload_notified: bool,
    replay: ReplayBuffer,
}

impl OutboundQueueState {
    fn alloc_seq_id(&mut self) -> u32 {
        let seq = if self.next_seq_id == 0 {
            1
        } else {
            self.next_seq_id
        };
        self.next_seq_id = seq.wrapping_add(1);
        if self.next_seq_id == 0 {
            self.next_seq_id = 1;
        }
        seq
    }

    fn alloc_stream_id(&mut self) -> u16 {
        let sid = if self.next_stream_id == 0 {
            1
        } else {
            self.next_stream_id
        };
        self.next_stream_id = sid.wrapping_add(1);
        if self.next_stream_id == 0 {
            self.next_stream_id = 1;
        }
        sid
    }

    fn push_entry(&mut self, priority: WirePriority, entry: QueueEntry) {
        self.queued_bytes = self.queued_bytes.saturating_add(entry.wire_bytes);
        self.queued_messages = self.queued_messages.saturating_add(1);
        match priority {
            WirePriority::P0 => self.p0.push_back(entry),
            WirePriority::P1 => self.p1.push_back(entry),
            WirePriority::P2 => self.p2.push_back(entry),
        }
    }
}

/// Three-priority anti-HoL outbound queue (`P0` > `P1` > `P2`) with dual byte/count budgets
/// and bounded `seq_id`/`ack_id` replay tracking.
pub struct OutboundQueue {
    config: OutboundQueueConfig,
    state: Mutex<OutboundQueueState>,
    notify: Notify,
}

impl OutboundQueue {
    /// Creates a new outbound queue with the given budget configuration.
    pub fn new(config: OutboundQueueConfig) -> Self {
        Self {
            config,
            state: Mutex::new(OutboundQueueState {
                p0: VecDeque::new(),
                p1: VecDeque::new(),
                p2: VecDeque::new(),
                queued_bytes: 0,
                queued_messages: 0,
                next_seq_id: 1,
                next_stream_id: 1,
                latest_peer_ack_id: 0,
                closed: false,
                overload_notified: false,
                replay: ReplayBuffer::new(config.max_replay_bytes, config.max_replay_frames),
            }),
            notify: Notify::new(),
        }
    }

    /// Returns the currently queued aggregate byte count.
    pub fn queued_bytes(&self) -> usize {
        self.state.lock().queued_bytes
    }

    /// Returns the currently queued message/chunk count.
    pub fn queued_messages(&self) -> usize {
        self.state.lock().queued_messages
    }

    /// Returns the budget configuration.
    pub fn config(&self) -> OutboundQueueConfig {
        self.config
    }

    /// Restores `next_seq_id` and `ReplayBuffer` after a successful reconnect handshake.
    pub fn restore_replay_state(&self, next_seq_id: u32, replay: ReplayBuffer) {
        let mut st = self.state.lock();
        st.next_seq_id = next_seq_id.max(1);
        st.replay = replay;
    }

    /// Extracts `(next_seq_id, replay)` when saving an ungracefully disconnected session.
    pub fn snapshot_replay_state(&self) -> (u32, ReplayBuffer) {
        let st = self.state.lock();
        (st.next_seq_id, st.replay.clone())
    }

    /// Advances the cumulative `ack_id` received from the peer and purges acknowledged frames.
    pub fn ack_peer_seq(&self, ack_id: u32) {
        if ack_id == 0 {
            return;
        }
        let mut st = self.state.lock();
        st.replay.ack_up_to(ack_id);
    }

    /// Updates the highest peer `seq_id` processed locally so outbound frames carry `ack_id`.
    pub fn note_inbound_seq(&self, peer_seq_id: u32) {
        if peer_seq_id == 0 {
            return;
        }
        let mut st = self.state.lock();
        if peer_seq_id > st.latest_peer_ack_id {
            st.latest_peer_ack_id = peer_seq_id;
        }
    }

    /// Returns the latest peer sequence number acknowledged by this server session.
    pub fn latest_peer_ack_id(&self) -> u32 {
        self.state.lock().latest_peer_ack_id
    }

    /// Enqueues a logical message, automatically splitting payloads `> 64 KiB` into `WireFrame`
    /// chunks under `stream_id` and enforcing the dual byte + message budget (`-32001 Busy`).
    pub fn try_enqueue_message(
        &self,
        spec: OutboundMessageSpec<'_>,
    ) -> Result<(), OutboundBusyError> {
        let header_json_len = spec
            .header
            .as_ref()
            .filter(|h| !h.is_empty())
            .and_then(|h| serde_json::to_vec(h).ok())
            .map_or(0, |v| v.len());

        let chunk_count = if spec.payload.is_empty() {
            1
        } else {
            spec.payload
                .len()
                .div_ceil(lody_app_protocol::MAX_WIRE_FRAME_PAYLOAD_BYTES)
        };
        let total_wire_bytes = WIRE_FRAME_HEADER_BYTES
            .saturating_mul(chunk_count)
            .saturating_add(header_json_len)
            .saturating_add(spec.payload.len());

        let mut st = self.state.lock();
        if st.closed {
            return Err(OutboundBusyError {
                queued_bytes: st.queued_bytes,
                max_bytes: self.config.max_bytes,
                queued_messages: st.queued_messages,
                max_messages: self.config.max_messages,
                requested_bytes: total_wire_bytes,
            });
        }

        if st.queued_bytes.saturating_add(total_wire_bytes) > self.config.max_bytes
            || st.queued_messages.saturating_add(chunk_count) > self.config.max_messages
        {
            return Err(OutboundBusyError {
                queued_bytes: st.queued_bytes,
                max_bytes: self.config.max_bytes,
                queued_messages: st.queued_messages,
                max_messages: self.config.max_messages,
                requested_bytes: total_wire_bytes,
            });
        }

        let eff_stream_id = match spec.stream_id {
            Some(id) if id != 0 => id,
            _ if chunk_count > 1 => st.alloc_stream_id(),
            Some(id) => id,
            None => 0,
        };
        let ack_id = st.latest_peer_ack_id;
        let chunks = match split_into_wire_chunks(
            spec.kind,
            spec.base_flags,
            eff_stream_id,
            ack_id,
            spec.header,
            spec.payload,
            || {
                if spec.record_in_replay {
                    st.alloc_seq_id()
                } else {
                    0
                }
            },
        ) {
            Ok(c) => c,
            Err(_) => {
                return Err(OutboundBusyError {
                    queued_bytes: st.queued_bytes,
                    max_bytes: self.config.max_bytes,
                    queued_messages: st.queued_messages,
                    max_messages: self.config.max_messages,
                    requested_bytes: total_wire_bytes,
                });
            }
        };

        for frame in chunks {
            let wire_bytes = estimate_wire_frame_bytes(&frame);
            if spec.record_in_replay {
                st.replay.record(frame.clone());
            }
            st.push_entry(
                spec.priority,
                QueueEntry {
                    action: QueuedOutboundAction::Wire(Box::new(frame)),
                    wire_bytes,
                },
            );
        }
        drop(st);
        self.notify.notify_one();
        Ok(())
    }

    /// Enqueues a JSON-RPC request frame at the given priority.
    pub fn try_enqueue_json_request(
        &self,
        priority: WirePriority,
        req: &JsonRpcRequest,
        record_in_replay: bool,
    ) -> PortResult<()> {
        let bytes = serde_json::to_vec(req)
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
        self.try_enqueue_message(OutboundMessageSpec {
            priority,
            kind: WireFrameKind::RpcJson,
            base_flags: 0,
            stream_id: None,
            header: None,
            payload: &bytes,
            record_in_replay,
        })
        .map_err(|busy| PortError::new(PortErrorKind::Unavailable, busy.to_message()))
    }

    /// Enqueues a JSON-RPC response frame, falling back to a `P0` `-32001 Busy` error response
    /// in the emergency reserve if the primary outbound budget is saturated.
    pub fn enqueue_json_response(&self, priority: WirePriority, resp: &JsonRpcResponse) {
        let Ok(bytes) = serde_json::to_vec(resp) else {
            return;
        };
        if let Err(busy) = self.try_enqueue_message(OutboundMessageSpec {
            priority,
            kind: WireFrameKind::RpcJson,
            base_flags: 0,
            stream_id: None,
            header: None,
            payload: &bytes,
            record_in_replay: true,
        }) {
            let busy_resp = JsonRpcResponse::err(
                resp.id.clone(),
                error_codes::BUSY,
                busy.to_message(),
                Some(json!({
                    "code": "busy",
                    "queuedBytes": busy.queued_bytes,
                    "maxBytes": busy.max_bytes,
                })),
            );
            self.enqueue_emergency_p0_json_response(&busy_resp);
        }
    }

    /// Enqueues an emergency `P0` JSON-RPC response (e.g. `-32001 Busy` or handshake reply)
    /// using the bounded `P0` headroom so slow consumers still receive overload errors cleanly.
    pub fn enqueue_emergency_p0_json_response(&self, resp: &JsonRpcResponse) {
        let Ok(bytes) = serde_json::to_vec(resp) else {
            return;
        };
        if bytes.len() > lody_app_protocol::MAX_WIRE_FRAME_PAYLOAD_BYTES {
            return;
        }
        let mut st = self.state.lock();
        if st.closed {
            return;
        }
        let wire_bytes = WIRE_FRAME_HEADER_BYTES + bytes.len();
        if st.queued_bytes.saturating_add(wire_bytes)
            > self
                .config
                .max_bytes
                .saturating_add(self.config.emergency_p0_reserve_bytes)
        {
            return;
        }
        let ack_id = st.latest_peer_ack_id;
        let frame = WireFrame {
            kind: WireFrameKind::RpcJson,
            flags: WIRE_FLAG_FIN,
            seq_id: 0,
            ack_id,
            stream_id: 0,
            header: None,
            payload: bytes,
        };
        st.push_entry(
            WirePriority::P0,
            QueueEntry {
                action: QueuedOutboundAction::Wire(Box::new(frame)),
                wire_bytes,
            },
        );
        drop(st);
        self.notify.notify_one();
    }

    /// Emits a single latched `P0` `-32001 Busy` overload notification when a streaming producer
    /// hits the 16 MiB outbound budget, preventing OOM while informing the slow consumer.
    pub fn notify_stream_overload(&self, busy: &OutboundBusyError) {
        let note = JsonRpcNotification::new(
            "server/overloaded",
            Some(json!({
                "code": error_codes::BUSY,
                "message": busy.to_message(),
                "queuedBytes": busy.queued_bytes,
                "maxBytes": busy.max_bytes,
            })),
        );
        let Ok(bytes) = serde_json::to_vec(&note) else {
            return;
        };
        let mut st = self.state.lock();
        if st.closed || st.overload_notified {
            return;
        }
        let wire_bytes = WIRE_FRAME_HEADER_BYTES + bytes.len();
        if st.queued_bytes.saturating_add(wire_bytes)
            > self
                .config
                .max_bytes
                .saturating_add(self.config.emergency_p0_reserve_bytes)
        {
            return;
        }
        st.overload_notified = true;
        let ack_id = st.latest_peer_ack_id;
        let frame = WireFrame {
            kind: WireFrameKind::RpcJson,
            flags: WIRE_FLAG_FIN,
            seq_id: 0,
            ack_id,
            stream_id: 0,
            header: None,
            payload: bytes,
        };
        st.push_entry(
            WirePriority::P0,
            QueueEntry {
                action: QueuedOutboundAction::Wire(Box::new(frame)),
                wire_bytes,
            },
        );
        drop(st);
        self.notify.notify_one();
    }

    /// Enqueues a `P0` control frame (`Ack`, `Ping`, `Pong`) within the emergency `P0` reserve.
    pub fn enqueue_control_p0(&self, kind: WireFrameKind, header: Option<HybridFrameHeader>) {
        let mut st = self.state.lock();
        if st.closed {
            return;
        }
        let ack_id = st.latest_peer_ack_id;
        let Ok(frame) = WireFrame::control(kind, ack_id, header) else {
            return;
        };
        let wire_bytes = estimate_wire_frame_bytes(&frame);
        if st.queued_bytes.saturating_add(wire_bytes)
            > self
                .config
                .max_bytes
                .saturating_add(self.config.emergency_p0_reserve_bytes)
        {
            return;
        }
        st.push_entry(
            WirePriority::P0,
            QueueEntry {
                action: QueuedOutboundAction::Wire(Box::new(frame)),
                wire_bytes,
            },
        );
        drop(st);
        self.notify.notify_one();
    }

    /// Re-enqueues unacknowledged frames upon reconnect replay without duplicating them in `ReplayBuffer`.
    pub fn enqueue_replayed_frames(&self, frames: Vec<WireFrame>) -> Result<(), OutboundBusyError> {
        if frames.is_empty() {
            return Ok(());
        }
        let mut total_bytes = 0usize;
        for f in &frames {
            total_bytes = total_bytes.saturating_add(estimate_wire_frame_bytes(f));
        }
        let mut st = self.state.lock();
        if st.queued_bytes.saturating_add(total_bytes) > self.config.max_bytes
            || st.queued_messages.saturating_add(frames.len()) > self.config.max_messages
        {
            return Err(OutboundBusyError {
                queued_bytes: st.queued_bytes,
                max_bytes: self.config.max_bytes,
                queued_messages: st.queued_messages,
                max_messages: self.config.max_messages,
                requested_bytes: total_bytes,
            });
        }
        for frame in frames {
            let wire_bytes = estimate_wire_frame_bytes(&frame);
            st.push_entry(
                WirePriority::P1,
                QueueEntry {
                    action: QueuedOutboundAction::Wire(Box::new(frame)),
                    wire_bytes,
                },
            );
        }
        drop(st);
        self.notify.notify_one();
        Ok(())
    }

    /// Enqueues a `P0` graceful preemption notice followed by close.
    pub fn enqueue_graceful_preempt(&self, notice: HostPreemptedNotification) -> bool {
        let mut st = self.state.lock();
        if st.closed {
            return false;
        }
        st.push_entry(
            WirePriority::P0,
            QueueEntry {
                action: QueuedOutboundAction::GracefulPreempt(notice),
                wire_bytes: 256,
            },
        );
        drop(st);
        self.notify.notify_one();
        true
    }

    /// Enqueues a `P0` explicit close action and marks the queue closed to new non-P0 writes.
    pub fn enqueue_close(&self, reason: Option<String>) {
        self.enqueue_close_internal(reason, None);
    }

    /// Enqueues a `P0` explicit close action and returns a receiver triggered after flush/drop.
    pub fn enqueue_close_with_flush_signal(&self, reason: Option<String>) -> watch::Receiver<bool> {
        let (signal, rx) = FlushSignal::pair();
        self.enqueue_close_internal(reason, Some(signal));
        rx
    }

    fn enqueue_close_internal(&self, reason: Option<String>, flushed: Option<FlushSignal>) {
        let mut st = self.state.lock();
        if st.closed {
            drop(flushed);
            return;
        }
        st.closed = true;
        st.push_entry(
            WirePriority::P0,
            QueueEntry {
                action: QueuedOutboundAction::Close { reason, flushed },
                wire_bytes: WIRE_FRAME_HEADER_BYTES,
            },
        );
        drop(st);
        self.notify.notify_one();
    }

    /// Marks the queue closed and wakes any waiting writer task.
    pub fn close_now(&self) {
        self.state.lock().closed = true;
        self.notify.notify_waiters();
    }

    /// Pops the next highest-priority action (`P0` > `P1` > single `P2` chunk) along with the
    /// freshest `latest_peer_ack_id` to stamp onto the frame.
    pub fn pop_next_action(&self) -> Option<(QueuedOutboundAction, u32, bool)> {
        let mut st = self.state.lock();
        let entry = st
            .p0
            .pop_front()
            .or_else(|| st.p1.pop_front())
            .or_else(|| st.p2.pop_front())?;
        st.queued_bytes = st.queued_bytes.saturating_sub(entry.wire_bytes);
        st.queued_messages = st.queued_messages.saturating_sub(1);
        if st.queued_bytes <= self.config.max_bytes / 2 {
            st.overload_notified = false;
        }
        let has_more = !st.p0.is_empty() || !st.p1.is_empty() || !st.p2.is_empty();
        Some((entry.action, st.latest_peer_ack_id, has_more))
    }

    /// Waits until either an outbound action is queued or the queue is closed.
    pub async fn next_action(&self) -> Option<(QueuedOutboundAction, u32, bool)> {
        loop {
            let notified = self.notify.notified();
            if let Some(item) = self.pop_next_action() {
                return Some(item);
            }
            if self.state.lock().closed {
                return None;
            }
            notified.await;
        }
    }
}

/// Retained replay slot saved when a pipe connection disconnects without explicit `Close`.
#[derive(Debug, Clone)]
pub struct RetainedReplaySession {
    pub role: ClientRole,
    pub client_instance_id: String,
    pub runner_scope: Option<RunnerInvocationScope>,
    pub next_seq_id: u32,
    pub replay: ReplayBuffer,
}

/// Bounded server-wide registry of ungracefully disconnected sessions eligible for lossless resume.
pub struct ReplayRegistry {
    max_sessions: usize,
    sessions: Mutex<ReplayRegistryInner>,
}

#[derive(Debug, Default)]
struct ReplayRegistryInner {
    order: VecDeque<String>,
    slots: HashMap<String, RetainedReplaySession>,
}

impl Default for ReplayRegistry {
    fn default() -> Self {
        Self::new(MAX_RETAINED_REPLAY_SESSIONS)
    }
}

impl ReplayRegistry {
    /// Creates a bounded replay registry holding up to `max_sessions`.
    pub fn new(max_sessions: usize) -> Self {
        Self {
            max_sessions: max_sessions.max(1),
            sessions: Mutex::new(ReplayRegistryInner::default()),
        }
    }

    /// Retains a disconnected session's replay buffer for future reconnect.
    pub fn retain(&self, connection_id: String, session: RetainedReplaySession) {
        let mut inner = self.sessions.lock();
        if inner.slots.contains_key(&connection_id) {
            inner.order.retain(|id| id != &connection_id);
        }
        while inner.slots.len() >= self.max_sessions {
            let Some(oldest) = inner.order.pop_front() else {
                break;
            };
            inner.slots.remove(&oldest);
        }
        inner.order.push_back(connection_id.clone());
        inner.slots.insert(connection_id, session);
    }

    /// Removes and returns a retained session only if `role`, `client_instance_id`, and `runner_scope`
    /// match the original authenticated peer.
    pub fn take_for_resume(
        &self,
        connection_id: &str,
        role: ClientRole,
        client_instance_id: &str,
        runner_scope: &Option<RunnerInvocationScope>,
    ) -> PortResult<RetainedReplaySession> {
        let mut inner = self.sessions.lock();
        let Some(existing) = inner.slots.get(connection_id) else {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                format!("unknown or expired resumeConnectionId '{connection_id}'"),
            ));
        };
        if existing.role != role
            || existing.client_instance_id != client_instance_id
            || &existing.runner_scope != runner_scope
        {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "resumeConnectionId peer identity mismatch",
            ));
        }
        inner.order.retain(|id| id != connection_id);
        inner
            .slots
            .remove(connection_id)
            .ok_or_else(|| PortError::new(PortErrorKind::Internal, "replay slot vanished"))
    }

    /// Returns `true` when `connection_id` currently has a retained replay slot.
    pub fn contains(&self, connection_id: &str) -> bool {
        self.sessions.lock().slots.contains_key(connection_id)
    }

    /// Removes any retained slot for `connection_id` (e.g. on explicit `Close`).
    pub fn discard(&self, connection_id: &str) {
        let mut inner = self.sessions.lock();
        if inner.slots.remove(connection_id).is_some() {
            inner.order.retain(|id| id != connection_id);
        }
    }
}

fn estimate_wire_frame_bytes(frame: &WireFrame) -> usize {
    let hdr_bytes = frame
        .header
        .as_ref()
        .filter(|h| !h.is_empty())
        .and_then(|h| serde_json::to_vec(h).ok())
        .map_or(0, |v| v.len());
    WIRE_FRAME_HEADER_BYTES
        .saturating_add(hdr_bytes)
        .saturating_add(frame.payload.len())
}
