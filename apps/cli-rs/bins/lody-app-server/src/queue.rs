use crate::cas::CasLease;
use lody_app_protocol::{
    ClientRole, HostPreemptedNotification, HybridFrameHeader, JSONRPC_VERSION, JsonRpcNotification,
    JsonRpcRequest, JsonRpcResponse, MAX_REASSEMBLED_MESSAGE_BYTES, OUTBOUND_BYTE_BUDGET_BYTES,
    OUTBOUND_MESSAGE_BUDGET, RequestId, RunnerInvocationScope, WIRE_FLAG_FIN,
    WIRE_FRAME_HEADER_BYTES, WireFrame, WireFrameKind, WirePriority, error_codes,
    split_into_wire_chunks,
};
use lody_ports::{PortError, PortErrorKind, PortResult};
use parking_lot::Mutex;
use serde::Serialize;
use serde_json::json;
use std::collections::{BTreeSet, HashMap, VecDeque};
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

/// Error returned when a single logical message exceeds the non-retryable 16 MiB budget.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OutboundPayloadTooLargeError {
    pub payload_bytes: usize,
    pub requested_wire_bytes: usize,
    pub max_bytes: usize,
}

impl OutboundPayloadTooLargeError {
    /// Human-readable error message for `-32007 PAYLOAD_TOO_LARGE`.
    pub fn to_message(&self) -> String {
        format!(
            "outbound logical message exceeds non-retryable 16 MiB wire budget (payload={}B, wire={}B > max={}B)",
            self.payload_bytes, self.requested_wire_bytes, self.max_bytes
        )
    }
}

/// Error returned when an outbound enqueue fails due to transient backpressure (`BUSY`) or
/// an oversized single message (`PAYLOAD_TOO_LARGE`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OutboundEnqueueError {
    Busy(OutboundBusyError),
    PayloadTooLarge(OutboundPayloadTooLargeError),
}

impl OutboundEnqueueError {
    /// Returns the JSON-RPC error code (`-32001` for `Busy`, `-32007` for `PayloadTooLarge`).
    pub fn error_code(&self) -> i64 {
        match self {
            Self::Busy(_) => error_codes::BUSY,
            Self::PayloadTooLarge(_) => error_codes::PAYLOAD_TOO_LARGE,
        }
    }

    /// Formats a human-readable message describing the enqueue failure.
    pub fn to_message(&self) -> String {
        match self {
            Self::Busy(b) => b.to_message(),
            Self::PayloadTooLarge(p) => p.to_message(),
        }
    }
}

/// Tracks sequence numbers and advances the cumulative ack frontier strictly contiguously
/// (`1..=contiguous_seq`), never skipping over unreceived gaps.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ContiguousAckTracker {
    contiguous_seq: u32,
    out_of_order: BTreeSet<u32>,
}

const MAX_OUT_OF_ORDER_TRACKED: usize = 8192;

impl ContiguousAckTracker {
    /// Returns the highest contiguous sequence number observed/acknowledged so far.
    pub fn contiguous_seq(&self) -> u32 {
        self.contiguous_seq
    }

    /// Records an observed sequence number and advances `contiguous_seq` across any
    /// contiguous run without skipping gaps.
    pub fn observe(&mut self, seq: u32) -> u32 {
        if seq == 0 || seq <= self.contiguous_seq {
            return self.contiguous_seq;
        }
        if seq == self.contiguous_seq.saturating_add(1) {
            self.contiguous_seq = seq;
            while self
                .out_of_order
                .remove(&self.contiguous_seq.saturating_add(1))
            {
                self.contiguous_seq = self.contiguous_seq.saturating_add(1);
            }
            return self.contiguous_seq;
        }
        if self.out_of_order.len() < MAX_OUT_OF_ORDER_TRACKED {
            self.out_of_order.insert(seq);
        }
        self.contiguous_seq
    }

    /// Advances the contiguous frontier up to a peer-reported cumulative `ack_id`.
    pub fn advance_cumulative(&mut self, ack_id: u32) -> u32 {
        if ack_id > self.contiguous_seq {
            self.contiguous_seq = ack_id;
            self.out_of_order.retain(|&s| s > self.contiguous_seq);
        }
        self.contiguous_seq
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
    pub cas_lease: Option<Arc<CasLease>>,
}

/// Re-queueable logical message extracted from [`ReplayBuffer::drain_since`].
#[derive(Debug, Clone)]
pub struct ReplayedLogicalMessage {
    pub logical_id: u64,
    pub priority: WirePriority,
    pub frames: Vec<WireFrame>,
}

#[derive(Debug, Clone)]
struct LogicalReplayEntry {
    logical_id: u64,
    priority: WirePriority,
    frames: Vec<WireFrame>,
    wire_bytes: usize,
    dispatched_chunks: usize,
    min_seq: Option<u32>,
    max_seq: Option<u32>,
    _cas_lease: Option<Arc<CasLease>>,
}

impl LogicalReplayEntry {
    fn is_complete(&self) -> bool {
        self.dispatched_chunks >= self.frames.len()
    }

    fn is_acknowledged_at(&self, contiguous_ack: u32) -> bool {
        self.is_complete() && self.max_seq.is_some_and(|max| max <= contiguous_ack)
    }
}

/// Bounded per-connection unacknowledged logical-message replay buffer (`seq_id`/`ack_id`).
///
/// Retains complete logical messages (all chunks from `!CONTINUATION` through `FIN`) until
/// every chunk of the logical message has been written to the socket AND acknowledged by the
/// peer's contiguous ack frontier, preventing mid-stream continuation corruption and preventing
/// P0/P1 preemption from prematurely freeing queued P2 snapshots.
#[derive(Debug, Clone)]
pub struct ReplayBuffer {
    entries: VecDeque<LogicalReplayEntry>,
    next_logical_id: u64,
    total_frames: usize,
    total_bytes: usize,
    max_bytes: usize,
    max_frames: usize,
    acked_tracker: ContiguousAckTracker,
    /// Highest `seq_id` of an evicted complete logical message; stale reconnects fail closed.
    evicted_up_to_seq: u32,
    /// Set if an incomplete/undispatched logical message was evicted due to capacity pressure.
    evicted_unsequenced: bool,
}

impl ReplayBuffer {
    /// Creates an empty bounded logical-message replay buffer.
    pub fn new(max_bytes: usize, max_frames: usize) -> Self {
        Self {
            entries: VecDeque::new(),
            next_logical_id: 1,
            total_frames: 0,
            total_bytes: 0,
            max_bytes,
            max_frames,
            acked_tracker: ContiguousAckTracker::default(),
            evicted_up_to_seq: 0,
            evicted_unsequenced: false,
        }
    }

    /// Records a newly enqueued logical message (all chunks) and returns its `logical_id`.
    pub fn record_logical(
        &mut self,
        priority: WirePriority,
        frames: Vec<WireFrame>,
        cas_lease: Option<Arc<CasLease>>,
    ) -> u64 {
        let logical_id = self.next_logical_id;
        self.next_logical_id = self.next_logical_id.saturating_add(1);
        let wire_bytes: usize = frames.iter().map(estimate_wire_frame_bytes).sum();
        let frame_count = frames.len();
        self.entries.push_back(LogicalReplayEntry {
            logical_id,
            priority,
            frames,
            wire_bytes,
            dispatched_chunks: 0,
            min_seq: None,
            max_seq: None,
            _cas_lease: cas_lease,
        });
        self.total_frames = self.total_frames.saturating_add(frame_count);
        self.total_bytes = self.total_bytes.saturating_add(wire_bytes);

        while self.total_frames > self.max_frames || self.total_bytes > self.max_bytes {
            let Some(evicted) = self.entries.pop_front() else {
                break;
            };
            self.total_frames = self.total_frames.saturating_sub(evicted.frames.len());
            self.total_bytes = self.total_bytes.saturating_sub(evicted.wire_bytes);
            if evicted.is_complete()
                && let Some(max_seq) = evicted.max_seq
            {
                self.evicted_up_to_seq = self.evicted_up_to_seq.max(max_seq);
            } else {
                self.evicted_unsequenced = true;
            }
        }
        logical_id
    }

    /// Records that one chunk of `logical_id` was assigned write-side `seq_id` and written to socket.
    pub fn note_chunk_dispatched(&mut self, logical_id: u64, seq_id: u32) {
        if seq_id == 0 {
            return;
        }
        if let Some(entry) = self.entries.iter_mut().find(|e| e.logical_id == logical_id) {
            entry.dispatched_chunks = entry.dispatched_chunks.saturating_add(1);
            entry.min_seq = Some(entry.min_seq.map_or(seq_id, |m| m.min(seq_id)));
            entry.max_seq = Some(entry.max_seq.map_or(seq_id, |m| m.max(seq_id)));
        }
    }

    /// Advances the contiguous ack frontier to `ack_id` and frees only complete logical messages
    /// whose every chunk has `seq_id <= contiguous_ack`.
    pub fn ack_up_to(&mut self, ack_id: u32) {
        if ack_id == 0 {
            return;
        }
        let frontier = self.acked_tracker.advance_cumulative(ack_id);
        let mut retained = VecDeque::with_capacity(self.entries.len());
        let mut total_frames = 0usize;
        let mut total_bytes = 0usize;
        for entry in self.entries.drain(..) {
            if entry.is_acknowledged_at(frontier) {
                continue;
            }
            total_frames = total_frames.saturating_add(entry.frames.len());
            total_bytes = total_bytes.saturating_add(entry.wire_bytes);
            retained.push_back(entry);
        }
        self.entries = retained;
        self.total_frames = total_frames;
        self.total_bytes = total_bytes;
    }

    /// Returns all unacknowledged/incomplete logical messages strictly from chunk 0, failing
    /// closed if the replay window rolled past `last_ack_id` or evicted an incomplete message.
    pub fn drain_since(&mut self, last_ack_id: u32) -> PortResult<Vec<ReplayedLogicalMessage>> {
        if self.evicted_unsequenced || last_ack_id < self.evicted_up_to_seq {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                format!(
                    "replay buffer rolled past ack_id {last_ack_id} (evicted up to {})",
                    self.evicted_up_to_seq
                ),
            ));
        }
        self.ack_up_to(last_ack_id);
        let mut out = Vec::with_capacity(self.entries.len());
        for entry in &mut self.entries {
            entry.dispatched_chunks = 0;
            entry.min_seq = None;
            entry.max_seq = None;
            out.push(ReplayedLogicalMessage {
                logical_id: entry.logical_id,
                priority: entry.priority,
                frames: entry.frames.clone(),
            });
        }
        Ok(out)
    }

    /// Clears all retained logical messages and drops any owned [`CasLease`]s.
    pub fn clear(&mut self) {
        self.entries.clear();
        self.total_frames = 0;
        self.total_bytes = 0;
    }

    /// Total number of chunks across all currently retained logical messages.
    pub fn len(&self) -> usize {
        self.total_frames
    }

    /// Number of logical messages currently retained.
    pub fn logical_len(&self) -> usize {
        self.entries.len()
    }

    /// Returns `true` when no unacknowledged logical messages are retained.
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
    replay_logical_id: Option<u64>,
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
    inbound_ack_tracker: ContiguousAckTracker,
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
    closed_tx: watch::Sender<bool>,
}

#[derive(Serialize)]
struct JsonRpcOkResponseRef<'a, T: Serialize> {
    jsonrpc: &'static str,
    id: &'a RequestId,
    result: &'a T,
}

impl OutboundQueue {
    /// Creates a new outbound queue with the given budget configuration.
    pub fn new(config: OutboundQueueConfig) -> Self {
        let (closed_tx, _) = watch::channel(false);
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
                inbound_ack_tracker: ContiguousAckTracker::default(),
                closed: false,
                overload_notified: false,
                replay: ReplayBuffer::new(config.max_replay_bytes, config.max_replay_frames),
            }),
            notify: Notify::new(),
            closed_tx,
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

    /// Restores `next_seq_id`, `next_stream_id`, and `ReplayBuffer` after a successful reconnect handshake.
    pub fn restore_replay_state(
        &self,
        next_seq_id: u32,
        next_stream_id: u16,
        replay: ReplayBuffer,
    ) {
        let mut st = self.state.lock();
        st.next_seq_id = next_seq_id.max(1);
        st.next_stream_id = next_stream_id.max(1);
        st.replay = replay;
    }

    /// Extracts `(next_seq_id, next_stream_id, replay)` when saving an ungracefully disconnected session.
    pub fn snapshot_replay_state(&self) -> (u32, u16, ReplayBuffer) {
        let st = self.state.lock();
        (st.next_seq_id, st.next_stream_id, st.replay.clone())
    }

    /// Clears all retained replay state (and drops any associated CAS leases).
    pub fn clear_replay(&self) {
        self.state.lock().replay.clear();
    }

    /// Advances the cumulative `ack_id` received from the peer and purges acknowledged logical messages.
    pub fn ack_peer_seq(&self, ack_id: u32) {
        if ack_id == 0 {
            return;
        }
        let mut st = self.state.lock();
        st.replay.ack_up_to(ack_id);
    }

    /// Updates the contiguous peer `seq_id` frontier processed locally so outbound frames carry `ack_id`.
    pub fn note_inbound_seq(&self, peer_seq_id: u32) {
        if peer_seq_id == 0 {
            return;
        }
        let mut st = self.state.lock();
        st.inbound_ack_tracker.observe(peer_seq_id);
    }

    /// Returns the latest contiguous peer sequence number acknowledged by this server session.
    pub fn latest_peer_ack_id(&self) -> u32 {
        self.state.lock().inbound_ack_tracker.contiguous_seq()
    }

    /// Returns the highest contiguous outbound `seq_id` acknowledged by the peer.
    pub fn last_ack_seq(&self) -> u32 {
        self.state.lock().replay.acked_tracker.contiguous_seq()
    }

    /// Enqueues a logical message, automatically splitting payloads `> 64 KiB` into `WireFrame`
    /// chunks under `stream_id` and enforcing the single-message 16 MiB ceiling (`-32007`) and
    /// aggregate connection budget (`-32001 Busy`).
    ///
    /// Wire `seq_id`s are NOT assigned at enqueue time; they are assigned strictly monotonically
    /// at the write-side (`pop_next_action`) immediately before writing onto the socket.
    pub fn try_enqueue_message(
        &self,
        spec: OutboundMessageSpec<'_>,
    ) -> Result<(), OutboundEnqueueError> {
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

        if spec.payload.len() > MAX_REASSEMBLED_MESSAGE_BYTES
            || total_wire_bytes > self.config.max_bytes
            || chunk_count > self.config.max_messages
        {
            return Err(OutboundEnqueueError::PayloadTooLarge(
                OutboundPayloadTooLargeError {
                    payload_bytes: spec.payload.len(),
                    requested_wire_bytes: total_wire_bytes,
                    max_bytes: self.config.max_bytes,
                },
            ));
        }

        let mut st = self.state.lock();
        if st.closed {
            return Err(OutboundEnqueueError::Busy(OutboundBusyError {
                queued_bytes: st.queued_bytes,
                max_bytes: self.config.max_bytes,
                queued_messages: st.queued_messages,
                max_messages: self.config.max_messages,
                requested_bytes: total_wire_bytes,
            }));
        }

        if st.queued_bytes.saturating_add(total_wire_bytes) > self.config.max_bytes
            || st.queued_messages.saturating_add(chunk_count) > self.config.max_messages
        {
            return Err(OutboundEnqueueError::Busy(OutboundBusyError {
                queued_bytes: st.queued_bytes,
                max_bytes: self.config.max_bytes,
                queued_messages: st.queued_messages,
                max_messages: self.config.max_messages,
                requested_bytes: total_wire_bytes,
            }));
        }

        let eff_stream_id = match spec.stream_id {
            Some(id) if id != 0 => id,
            _ if chunk_count > 1 => st.alloc_stream_id(),
            Some(id) => id,
            None => 0,
        };
        let chunks = match split_into_wire_chunks(
            spec.kind,
            spec.base_flags,
            eff_stream_id,
            0,
            spec.header,
            spec.payload,
            || 0,
        ) {
            Ok(c) => c,
            Err(_) => {
                return Err(OutboundEnqueueError::PayloadTooLarge(
                    OutboundPayloadTooLargeError {
                        payload_bytes: spec.payload.len(),
                        requested_wire_bytes: total_wire_bytes,
                        max_bytes: self.config.max_bytes,
                    },
                ));
            }
        };

        let replay_logical_id = if spec.record_in_replay && !spec.kind.is_control() {
            Some(
                st.replay
                    .record_logical(spec.priority, chunks.clone(), spec.cas_lease),
            )
        } else {
            None
        };

        for frame in chunks {
            let wire_bytes = estimate_wire_frame_bytes(&frame);
            st.push_entry(
                spec.priority,
                QueueEntry {
                    action: QueuedOutboundAction::Wire(Box::new(frame)),
                    wire_bytes,
                    replay_logical_id,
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
            cas_lease: None,
        })
        .map_err(|err| match err {
            OutboundEnqueueError::Busy(b) => {
                PortError::new(PortErrorKind::Unavailable, b.to_message())
            }
            OutboundEnqueueError::PayloadTooLarge(p) => {
                PortError::new(PortErrorKind::InvalidInput, p.to_message())
            }
        })
    }

    /// Enqueues a JSON-RPC response frame, falling back to a `P0` `-32001 Busy` or `-32007` error
    /// response in the emergency reserve if the budget is saturated or message is oversized.
    pub fn enqueue_json_response(&self, priority: WirePriority, resp: &JsonRpcResponse) {
        let Ok(bytes) = serde_json::to_vec(resp) else {
            return;
        };
        self.enqueue_json_response_bytes(priority, &resp.id, &bytes);
    }

    /// Enqueues a successful JSON-RPC response frame serialized directly from `&T` without
    /// building an intermediate `serde_json::Value`, falling back to `INTERNAL_ERROR`, `BUSY`,
    /// or `PAYLOAD_TOO_LARGE` error responses on failure.
    pub fn enqueue_json_ok_response<T: Serialize>(
        &self,
        priority: WirePriority,
        id: &RequestId,
        result: &T,
    ) {
        let frame = JsonRpcOkResponseRef {
            jsonrpc: JSONRPC_VERSION,
            id,
            result,
        };
        let bytes = match serde_json::to_vec(&frame) {
            Ok(bytes) => bytes,
            Err(err) => {
                let err_resp = JsonRpcResponse::err(
                    id.clone(),
                    error_codes::INTERNAL_ERROR,
                    err.to_string(),
                    None,
                );
                self.enqueue_json_response(priority, &err_resp);
                return;
            }
        };
        self.enqueue_json_response_bytes(priority, id, &bytes);
    }

    fn enqueue_json_response_bytes(&self, priority: WirePriority, id: &RequestId, bytes: &[u8]) {
        if let Err(err) = self.try_enqueue_message(OutboundMessageSpec {
            priority,
            kind: WireFrameKind::RpcJson,
            base_flags: 0,
            stream_id: None,
            header: None,
            payload: bytes,
            record_in_replay: true,
            cas_lease: None,
        }) {
            let err_resp = match err {
                OutboundEnqueueError::Busy(busy) => JsonRpcResponse::err(
                    id.clone(),
                    error_codes::BUSY,
                    busy.to_message(),
                    Some(json!({
                        "code": "busy",
                        "queuedBytes": busy.queued_bytes,
                        "maxBytes": busy.max_bytes,
                    })),
                ),
                OutboundEnqueueError::PayloadTooLarge(too_large) => JsonRpcResponse::err(
                    id.clone(),
                    error_codes::PAYLOAD_TOO_LARGE,
                    too_large.to_message(),
                    Some(json!({
                        "code": "payload_too_large",
                        "retryable": false,
                        "payloadBytes": too_large.payload_bytes,
                        "maxBytes": too_large.max_bytes,
                    })),
                ),
            };
            self.enqueue_emergency_p0_json_response(&err_resp);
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
        let ack_id = st.inbound_ack_tracker.contiguous_seq();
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
                replay_logical_id: None,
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
        lody_telemetry::tracing::warn!(
            error_class = lody_telemetry::ErrorClass::Retryable.as_str(),
            error_code = error_codes::BUSY,
            queued_bytes = busy.queued_bytes,
            max_bytes = busy.max_bytes,
            "outbound queue overload latched; notified peer"
        );
        let ack_id = st.inbound_ack_tracker.contiguous_seq();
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
                replay_logical_id: None,
            },
        );
        drop(st);
        self.notify.notify_one();
    }

    /// Emits a `P0` notification when a streaming outbound payload exceeds the non-retryable 16 MiB cap.
    pub fn notify_payload_too_large(&self, err: &OutboundPayloadTooLargeError) {
        let note = JsonRpcNotification::new(
            "server/payload-too-large",
            Some(json!({
                "code": error_codes::PAYLOAD_TOO_LARGE,
                "retryable": false,
                "message": err.to_message(),
                "payloadBytes": err.payload_bytes,
                "maxBytes": err.max_bytes,
            })),
        );
        let Ok(bytes) = serde_json::to_vec(&note) else {
            return;
        };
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
        let ack_id = st.inbound_ack_tracker.contiguous_seq();
        lody_telemetry::tracing::warn!(
            error_class = lody_telemetry::ErrorClass::Actionable.as_str(),
            error_code = error_codes::PAYLOAD_TOO_LARGE,
            payload_bytes = err.payload_bytes,
            max_bytes = err.max_bytes,
            "outbound payload exceeded 16 MiB cap; notified peer"
        );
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
                replay_logical_id: None,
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
        let ack_id = st.inbound_ack_tracker.contiguous_seq();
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
                replay_logical_id: None,
            },
        );
        drop(st);
        self.notify.notify_one();
    }

    /// Enqueues a `P0` JSON-RPC notification using the emergency headroom when normal queue budget is tight.
    pub fn enqueue_p0_notification(&self, note: &JsonRpcNotification) {
        let Ok(bytes) = serde_json::to_vec(note) else {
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
        let ack_id = st.inbound_ack_tracker.contiguous_seq();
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
                replay_logical_id: None,
            },
        );
        drop(st);
        self.notify.notify_one();
    }

    /// Re-enqueues unacknowledged logical messages from chunk 0 upon reconnect replay.
    pub fn enqueue_replayed_messages(
        &self,
        messages: Vec<ReplayedLogicalMessage>,
    ) -> Result<(), OutboundEnqueueError> {
        if messages.is_empty() {
            return Ok(());
        }
        let mut total_bytes = 0usize;
        let mut total_frames = 0usize;
        for msg in &messages {
            total_frames = total_frames.saturating_add(msg.frames.len());
            for f in &msg.frames {
                total_bytes = total_bytes.saturating_add(estimate_wire_frame_bytes(f));
            }
        }
        let mut st = self.state.lock();
        if st.queued_bytes.saturating_add(total_bytes) > self.config.max_bytes
            || st.queued_messages.saturating_add(total_frames) > self.config.max_messages
        {
            return Err(OutboundEnqueueError::Busy(OutboundBusyError {
                queued_bytes: st.queued_bytes,
                max_bytes: self.config.max_bytes,
                queued_messages: st.queued_messages,
                max_messages: self.config.max_messages,
                requested_bytes: total_bytes,
            }));
        }
        for msg in messages {
            for frame in msg.frames {
                let wire_bytes = estimate_wire_frame_bytes(&frame);
                st.push_entry(
                    msg.priority,
                    QueueEntry {
                        action: QueuedOutboundAction::Wire(Box::new(frame)),
                        wire_bytes,
                        replay_logical_id: Some(msg.logical_id),
                    },
                );
            }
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
                replay_logical_id: None,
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
                replay_logical_id: None,
            },
        );
        drop(st);
        self.notify.notify_one();
    }

    /// Marks the queue closed and wakes any waiting writer task via level-triggered watch.
    pub fn close_now(&self) {
        self.state.lock().closed = true;
        if let Err(err) = self.closed_tx.send(true) {
            lody_telemetry::tracing::debug!(error = %err, "outbound_queue.close_now");
        }
    }

    /// Pops the next highest-priority action (`P0` > `P1` > single `P2` chunk), assigns a strictly
    /// monotonic write-side `seq_id` to non-control frames, and stamps the latest contiguous `ack_id`.
    pub fn pop_next_action(&self) -> Option<(QueuedOutboundAction, u32, bool)> {
        let mut st = self.state.lock();
        let mut entry = st
            .p0
            .pop_front()
            .or_else(|| st.p1.pop_front())
            .or_else(|| st.p2.pop_front())?;
        st.queued_bytes = st.queued_bytes.saturating_sub(entry.wire_bytes);
        st.queued_messages = st.queued_messages.saturating_sub(1);
        if st.queued_bytes <= self.config.max_bytes / 2 {
            st.overload_notified = false;
        }
        if let QueuedOutboundAction::Wire(ref mut frame) = entry.action
            && !frame.kind.is_control()
        {
            let seq = st.alloc_seq_id();
            frame.seq_id = seq;
            if let Some(logical_id) = entry.replay_logical_id {
                st.replay.note_chunk_dispatched(logical_id, seq);
            }
        }
        let ack_id = st.inbound_ack_tracker.contiguous_seq();
        let has_more = !st.p0.is_empty() || !st.p1.is_empty() || !st.p2.is_empty();
        Some((entry.action, ack_id, has_more))
    }

    /// Waits until either an outbound action is queued or the queue is closed.
    pub async fn next_action(&self) -> Option<(QueuedOutboundAction, u32, bool)> {
        let mut closed_rx = self.closed_tx.subscribe();
        loop {
            let notified = self.notify.notified();
            if let Some(item) = self.pop_next_action() {
                return Some(item);
            }
            if *closed_rx.borrow_and_update() || self.state.lock().closed {
                return None;
            }
            tokio::select! {
                _ = notified => {}
                res = closed_rx.changed() => {
                    if res.is_err() || *closed_rx.borrow() {
                        if let Some(item) = self.pop_next_action() {
                            return Some(item);
                        }
                        return None;
                    }
                }
            }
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
    pub next_stream_id: u16,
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

#[cfg(test)]
mod tests {
    use super::*;
    use serde::ser::Serializer;

    struct FailingSerialize;

    impl Serialize for FailingSerialize {
        fn serialize<S: Serializer>(&self, _serializer: S) -> Result<S::Ok, S::Error> {
            Err(serde::ser::Error::custom("boom"))
        }
    }

    #[test]
    fn enqueue_json_ok_response_matches_enqueue_json_response_wire_output() {
        let queue_a = OutboundQueue::new(OutboundQueueConfig::default());
        let queue_b = OutboundQueue::new(OutboundQueueConfig::default());
        let id = RequestId::String("req-42".to_owned());
        let payload = json!({ "items": [1, 2, 3], "nested": { "ok": true, "name": "lody" } });

        queue_a.enqueue_json_response(
            WirePriority::P1,
            &JsonRpcResponse::ok(id.clone(), payload.clone()),
        );
        queue_b.enqueue_json_ok_response(WirePriority::P1, &id, &payload);

        let (QueuedOutboundAction::Wire(frame_a), _, _) =
            queue_a.pop_next_action().expect("frame a")
        else {
            panic!("expected wire frame");
        };
        let (QueuedOutboundAction::Wire(frame_b), _, _) =
            queue_b.pop_next_action().expect("frame b")
        else {
            panic!("expected wire frame");
        };
        assert_eq!(frame_a.payload, frame_b.payload);
        let decoded: serde_json::Value =
            serde_json::from_slice(&frame_b.payload).expect("valid json");
        assert_eq!(
            decoded,
            json!({ "jsonrpc": "2.0", "id": "req-42", "result": payload })
        );
    }

    #[test]
    fn enqueue_json_ok_response_falls_back_on_busy_payload_too_large_and_serialize_error() {
        let busy_queue = OutboundQueue::new(OutboundQueueConfig {
            max_bytes: 200,
            emergency_p0_reserve_bytes: 4096,
            ..OutboundQueueConfig::default()
        });
        busy_queue.enqueue_json_ok_response(
            WirePriority::P1,
            &RequestId::Number(1),
            &json!({ "data": "x".repeat(80) }),
        );
        busy_queue.enqueue_json_ok_response(
            WirePriority::P1,
            &RequestId::Number(2),
            &json!({ "data": "y".repeat(40) }),
        );
        let (QueuedOutboundAction::Wire(p0_busy), _, _) =
            busy_queue.pop_next_action().expect("p0 busy")
        else {
            panic!("expected wire frame");
        };
        let busy_resp: JsonRpcResponse =
            serde_json::from_slice(&p0_busy.payload).expect("valid busy json");
        let busy_err = busy_resp.error.expect("busy error");
        assert_eq!(busy_resp.id, RequestId::Number(2));
        assert_eq!(busy_err.code, error_codes::BUSY);
        let busy_data = busy_err.data.expect("busy data");
        assert_eq!(busy_data["code"], "busy");
        assert!(busy_data.get("queuedBytes").is_some());
        assert!(busy_data.get("maxBytes").is_some());
        assert!(busy_data.get("retryable").is_none());

        let large_queue = OutboundQueue::new(OutboundQueueConfig {
            max_bytes: 128,
            emergency_p0_reserve_bytes: 4096,
            ..OutboundQueueConfig::default()
        });
        large_queue.enqueue_json_ok_response(
            WirePriority::P1,
            &RequestId::Number(3),
            &json!({ "data": "z".repeat(256) }),
        );
        let (QueuedOutboundAction::Wire(p0_large), _, _) =
            large_queue.pop_next_action().expect("p0 payload too large")
        else {
            panic!("expected wire frame");
        };
        let large_resp: JsonRpcResponse =
            serde_json::from_slice(&p0_large.payload).expect("valid too-large json");
        let large_err = large_resp.error.expect("too-large error");
        assert_eq!(large_resp.id, RequestId::Number(3));
        assert_eq!(large_err.code, error_codes::PAYLOAD_TOO_LARGE);

        let err_queue = OutboundQueue::new(OutboundQueueConfig::default());
        err_queue.enqueue_json_ok_response(
            WirePriority::P1,
            &RequestId::Number(4),
            &FailingSerialize,
        );
        let (QueuedOutboundAction::Wire(ser_err_frame), _, _) =
            err_queue.pop_next_action().expect("serialize error frame")
        else {
            panic!("expected wire frame");
        };
        let ser_resp: JsonRpcResponse =
            serde_json::from_slice(&ser_err_frame.payload).expect("valid internal error json");
        let ser_err = ser_resp.error.expect("internal error");
        assert_eq!(ser_resp.id, RequestId::Number(4));
        assert_eq!(ser_err.code, error_codes::INTERNAL_ERROR);
    }
}
