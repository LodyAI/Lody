use crate::binary::BinaryFrameKind;
use lody_ports::{PortError, PortErrorKind, PortResult};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

/// Fixed 18-byte big-endian hybrid frame header size:
/// `[kind(1B)][flags(1B)][seq_id(4B)][ack_id(4B)][stream_id(2B)][header_len(2B)][payload_len(4B)]`.
pub const WIRE_FRAME_HEADER_BYTES: usize = 18;

/// Maximum raw binary payload bytes permitted in a single wire frame (64 KiB).
pub const MAX_WIRE_FRAME_PAYLOAD_BYTES: usize = 64 * 1024;

/// Maximum UTF-8 JSON control/routing header bytes permitted in a single wire frame (16 KiB).
pub const MAX_WIRE_FRAME_HEADER_BYTES: usize = 16 * 1024;

/// Maximum aggregate payload size permitted when reassembling a multi-chunk message (16 MiB).
pub const MAX_REASSEMBLED_MESSAGE_BYTES: usize = 16 * 1024 * 1024;

/// Default per-connection outbound queue byte budget (16 MiB).
pub const OUTBOUND_BYTE_BUDGET_BYTES: usize = 16 * 1024 * 1024;

/// Default per-connection outbound queue message count cap.
pub const OUTBOUND_MESSAGE_BUDGET: usize = 4096;

/// Payload size threshold above which bulk blobs may be offloaded to `0600` CAS storage (1 MiB).
pub const CAS_BYPASS_THRESHOLD_BYTES: usize = 1024 * 1024;

/// Maximum concurrent in-progress fragmented streams tolerated per connection.
pub const MAX_ACTIVE_REASSEMBLY_STREAMS: usize = 256;

/// Frame flag: final frame of a single-frame or multi-chunk logical message.
pub const WIRE_FLAG_FIN: u8 = 0x01;

/// Frame flag: continuation chunk of an in-progress multi-chunk logical message on `stream_id`.
pub const WIRE_FLAG_CONTINUATION: u8 = 0x02;

/// Frame flag: carries a cumulative `ack_id` / flow-control credit update.
pub const WIRE_FLAG_CREDIT_ACK: u8 = 0x04;

/// Frame flag: payload is compressed according to `header.compression`.
pub const WIRE_FLAG_COMPRESSED: u8 = 0x08;

/// Frame flag: payload is stored out-of-band in `0600` CAS referenced by `header.casRef`.
pub const WIRE_FLAG_CAS_REF: u8 = 0x10;

/// Bitmask of all defined `WireFrame` header flags.
pub const WIRE_FLAGS_KNOWN_MASK: u8 = WIRE_FLAG_FIN
    | WIRE_FLAG_CONTINUATION
    | WIRE_FLAG_CREDIT_ACK
    | WIRE_FLAG_COMPRESSED
    | WIRE_FLAG_CAS_REF;

/// Discriminant for the 18-byte fixed big-endian hybrid wire frame.
#[repr(u8)]
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WireFrameKind {
    /// UTF-8 JSON-RPC 2.0 request, response, or notification payload.
    RpcJson = 1,
    /// Initial opaque CRDT snapshot bytes for `doc-bridge/open`.
    DocOpenSnapshot = 2,
    /// Client-submitted opaque local CRDT update bytes.
    DocLocalUpdate = 3,
    /// Server-pushed opaque remote/merged CRDT update bytes.
    DocRemoteUpdate = 4,
    /// Raw ciphertext chunk bytes for encrypted attachment transfer.
    EncryptedAttachmentChunk = 5,
    /// Transport-level acknowledgment / credit replenishment (`P0`).
    Ack = 6,
    /// Transport keepalive ping (`P0`).
    Ping = 7,
    /// Transport keepalive pong (`P0`).
    Pong = 8,
    /// Explicit graceful transport close frame (`P0`, avoids Windows Named Pipe half-close no-op).
    Close = 9,
}

impl WireFrameKind {
    /// Returns `true` for transport control frames (`Ack`, `Ping`, `Pong`, `Close`) which are
    /// always `P0`, never fragmented, and never stored in the replay buffer.
    pub fn is_control(self) -> bool {
        matches!(self, Self::Ack | Self::Ping | Self::Pong | Self::Close)
    }

    /// Converts a legacy `LBF1` [`BinaryFrameKind`] into its corresponding [`WireFrameKind`].
    pub fn from_binary_kind(kind: BinaryFrameKind) -> Self {
        match kind {
            BinaryFrameKind::DocOpenSnapshot => Self::DocOpenSnapshot,
            BinaryFrameKind::DocLocalUpdate => Self::DocLocalUpdate,
            BinaryFrameKind::DocRemoteUpdate => Self::DocRemoteUpdate,
            BinaryFrameKind::EncryptedAttachmentChunk => Self::EncryptedAttachmentChunk,
        }
    }

    /// Converts a binary data [`WireFrameKind`] into [`BinaryFrameKind`] if applicable.
    pub fn to_binary_kind(self) -> Option<BinaryFrameKind> {
        match self {
            Self::DocOpenSnapshot => Some(BinaryFrameKind::DocOpenSnapshot),
            Self::DocLocalUpdate => Some(BinaryFrameKind::DocLocalUpdate),
            Self::DocRemoteUpdate => Some(BinaryFrameKind::DocRemoteUpdate),
            Self::EncryptedAttachmentChunk => Some(BinaryFrameKind::EncryptedAttachmentChunk),
            Self::RpcJson | Self::Ack | Self::Ping | Self::Pong | Self::Close => None,
        }
    }
}

impl TryFrom<u8> for WireFrameKind {
    type Error = PortError;

    fn try_from(value: u8) -> PortResult<Self> {
        match value {
            1 => Ok(Self::RpcJson),
            2 => Ok(Self::DocOpenSnapshot),
            3 => Ok(Self::DocLocalUpdate),
            4 => Ok(Self::DocRemoteUpdate),
            5 => Ok(Self::EncryptedAttachmentChunk),
            6 => Ok(Self::Ack),
            7 => Ok(Self::Ping),
            8 => Ok(Self::Pong),
            9 => Ok(Self::Close),
            other => Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!("unknown wire frame kind tag: {other}"),
            )),
        }
    }
}

/// Three-tier anti-head-of-line scheduling priority (`P0` > `P1` > `P2`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WirePriority {
    /// Highest priority: Cancel/Stop, Ack, Ping/Pong, Close, Handshake, Host preemption.
    P0 = 0,
    /// Interactive priority: normal RPC requests/responses, LLM token deltas, small CRDT updates.
    P1 = 1,
    /// Bulk priority: 64 KiB chunked CRDT snapshots and large attachment transfers.
    P2 = 2,
}

/// Out-of-band `0600` local Content-Addressed Storage (CAS) reference for bulk blobs (`> 1-4 MiB`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CasBlobRef {
    pub path: String,
    pub sha256: String,
    pub byte_length: u64,
}

/// Optional UTF-8 JSON control/routing header carried immediately after the 18-byte fixed header.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HybridFrameHeader {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub correlation_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stream_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub part_index: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub total_bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chunk_index: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub priority: Option<WirePriority>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub credit_bytes: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cas_ref: Option<CasBlobRef>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub compression: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub close_reason: Option<String>,
}

impl HybridFrameHeader {
    /// Returns `true` when all optional metadata fields are `None`.
    pub fn is_empty(&self) -> bool {
        self.correlation_id.is_none()
            && self.stream_key.is_none()
            && self.workspace_id.is_none()
            && self.part_index.is_none()
            && self.total_bytes.is_none()
            && self.chunk_index.is_none()
            && self.priority.is_none()
            && self.credit_bytes.is_none()
            && self.cas_ref.is_none()
            && self.compression.is_none()
            && self.close_reason.is_none()
    }
}

/// One 18-byte fixed-header hybrid wire frame (`<= 64 KiB` payload per wire frame).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WireFrame {
    pub kind: WireFrameKind,
    pub flags: u8,
    pub seq_id: u32,
    pub ack_id: u32,
    pub stream_id: u16,
    pub header: Option<HybridFrameHeader>,
    pub payload: Vec<u8>,
}

impl WireFrame {
    /// Constructs a single-frame (`FIN`) wire frame.
    pub fn new(
        kind: WireFrameKind,
        seq_id: u32,
        ack_id: u32,
        stream_id: u16,
        header: Option<HybridFrameHeader>,
        payload: Vec<u8>,
    ) -> Self {
        Self {
            kind,
            flags: WIRE_FLAG_FIN,
            seq_id,
            ack_id,
            stream_id,
            header,
            payload,
        }
    }

    /// Constructs a `P0` control frame (`Ack`, `Ping`, `Pong`, or `Close`).
    pub fn control(
        kind: WireFrameKind,
        ack_id: u32,
        header: Option<HybridFrameHeader>,
    ) -> PortResult<Self> {
        if !kind.is_control() {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "WireFrame::control requires a control frame kind",
            ));
        }
        let mut flags = WIRE_FLAG_FIN;
        if kind == WireFrameKind::Ack || ack_id > 0 {
            flags |= WIRE_FLAG_CREDIT_ACK;
        }
        Ok(Self {
            kind,
            flags,
            seq_id: 0,
            ack_id,
            stream_id: 0,
            header,
            payload: Vec::new(),
        })
    }

    /// Encodes this frame into canonical 18-byte big-endian header + JSON header + raw payload bytes.
    pub fn encode(&self) -> PortResult<Vec<u8>> {
        if (self.flags & !WIRE_FLAGS_KNOWN_MASK) != 0 {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!("unknown wire frame flags: 0x{:02x}", self.flags),
            ));
        }
        if self.kind.is_control()
            && ((self.flags & WIRE_FLAG_CONTINUATION) != 0 || (self.flags & WIRE_FLAG_FIN) == 0)
        {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "control frames must set FIN and must not set CONTINUATION",
            ));
        }
        if (self.flags & WIRE_FLAG_CAS_REF) != 0 {
            let has_cas = self
                .header
                .as_ref()
                .and_then(|h| h.cas_ref.as_ref())
                .is_some();
            if !has_cas || !self.payload.is_empty() {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "WIRE_FLAG_CAS_REF requires header.casRef and empty inline payload",
                ));
            }
        }
        if self.payload.len() > MAX_WIRE_FRAME_PAYLOAD_BYTES {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!(
                    "wire frame payload {} exceeds 64 KiB ceiling ({MAX_WIRE_FRAME_PAYLOAD_BYTES})",
                    self.payload.len()
                ),
            ));
        }

        let header_bytes = match &self.header {
            Some(hdr) if !hdr.is_empty() => serde_json::to_vec(hdr)
                .map_err(|e| PortError::new(PortErrorKind::InvalidInput, e.to_string()))?,
            _ => Vec::new(),
        };
        if header_bytes.len() > MAX_WIRE_FRAME_HEADER_BYTES {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!(
                    "wire frame header {} exceeds ceiling ({MAX_WIRE_FRAME_HEADER_BYTES})",
                    header_bytes.len()
                ),
            ));
        }

        let header_len = u16::try_from(header_bytes.len())
            .map_err(|_| PortError::new(PortErrorKind::InvalidInput, "wire header_len overflow"))?;
        let payload_len = u32::try_from(self.payload.len()).map_err(|_| {
            PortError::new(PortErrorKind::InvalidInput, "wire payload_len overflow")
        })?;

        let mut out =
            Vec::with_capacity(WIRE_FRAME_HEADER_BYTES + header_bytes.len() + self.payload.len());
        out.push(self.kind as u8);
        out.push(self.flags);
        out.extend_from_slice(&self.seq_id.to_be_bytes());
        out.extend_from_slice(&self.ack_id.to_be_bytes());
        out.extend_from_slice(&self.stream_id.to_be_bytes());
        out.extend_from_slice(&header_len.to_be_bytes());
        out.extend_from_slice(&payload_len.to_be_bytes());
        out.extend_from_slice(&header_bytes);
        out.extend_from_slice(&self.payload);
        Ok(out)
    }

    /// Incrementally attempts to decode one complete wire frame from the front of `raw`.
    ///
    /// Returns `Ok(None)` when `raw` does not yet hold all bytes declared by the 18B header.
    /// Fails closed on any unknown kind/flags, oversized header/payload, or invalid UTF-8/JSON header.
    pub fn try_decode_prefix(raw: &[u8]) -> PortResult<Option<(Self, usize)>> {
        if raw.len() < WIRE_FRAME_HEADER_BYTES {
            return Ok(None);
        }

        let kind = WireFrameKind::try_from(raw[0])?;
        let flags = raw[1];
        if (flags & !WIRE_FLAGS_KNOWN_MASK) != 0 {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!("unknown wire frame flags: 0x{flags:02x}"),
            ));
        }
        if kind.is_control()
            && ((flags & WIRE_FLAG_CONTINUATION) != 0 || (flags & WIRE_FLAG_FIN) == 0)
        {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "control frame cannot be fragmented",
            ));
        }

        let seq_id = u32::from_be_bytes([raw[2], raw[3], raw[4], raw[5]]);
        let ack_id = u32::from_be_bytes([raw[6], raw[7], raw[8], raw[9]]);
        let stream_id = u16::from_be_bytes([raw[10], raw[11]]);
        let header_len = usize::from(u16::from_be_bytes([raw[12], raw[13]]));
        let payload_len = usize::try_from(u32::from_be_bytes([raw[14], raw[15], raw[16], raw[17]]))
            .map_err(|_| {
                PortError::new(PortErrorKind::InvalidInput, "wire payload_len overflow")
            })?;

        if header_len > MAX_WIRE_FRAME_HEADER_BYTES {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!(
                    "wire frame header_len {header_len} exceeds limit {MAX_WIRE_FRAME_HEADER_BYTES}"
                ),
            ));
        }
        if payload_len > MAX_WIRE_FRAME_PAYLOAD_BYTES {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!(
                    "wire frame payload_len {payload_len} exceeds 64 KiB limit {MAX_WIRE_FRAME_PAYLOAD_BYTES}"
                ),
            ));
        }

        let total_len = WIRE_FRAME_HEADER_BYTES
            .checked_add(header_len)
            .and_then(|n| n.checked_add(payload_len))
            .ok_or_else(|| {
                PortError::new(PortErrorKind::InvalidInput, "wire frame size overflow")
            })?;

        if raw.len() < total_len {
            return Ok(None);
        }

        let header = if header_len > 0 {
            let hdr_slice = &raw[WIRE_FRAME_HEADER_BYTES..WIRE_FRAME_HEADER_BYTES + header_len];
            let hdr_str = std::str::from_utf8(hdr_slice).map_err(|_| {
                PortError::new(PortErrorKind::InvalidInput, "invalid UTF-8 wire header")
            })?;
            let parsed: HybridFrameHeader = serde_json::from_str(hdr_str).map_err(|e| {
                PortError::new(
                    PortErrorKind::InvalidInput,
                    format!("invalid JSON wire header: {e}"),
                )
            })?;
            Some(parsed)
        } else {
            None
        };

        let payload_start = WIRE_FRAME_HEADER_BYTES + header_len;
        let payload = raw[payload_start..payload_start + payload_len].to_vec();

        if (flags & WIRE_FLAG_CAS_REF) != 0 {
            let has_cas = header.as_ref().and_then(|h| h.cas_ref.as_ref()).is_some();
            if !has_cas || !payload.is_empty() {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "WIRE_FLAG_CAS_REF requires header.casRef and empty inline payload",
                ));
            }
        }

        Ok(Some((
            Self {
                kind,
                flags,
                seq_id,
                ack_id,
                stream_id,
                header,
                payload,
            },
            total_len,
        )))
    }

    /// Decodes an exact single wire frame buffer, rejecting truncated or trailing bytes.
    pub fn decode(raw: &[u8]) -> PortResult<Self> {
        let Some((frame, consumed)) = Self::try_decode_prefix(raw)? else {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!("wire frame truncated: got {} bytes", raw.len()),
            ));
        };
        if consumed != raw.len() {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!(
                    "wire frame trailing bytes: consumed {consumed} of {} bytes",
                    raw.len()
                ),
            ));
        }
        Ok(frame)
    }
}

/// Logical reassembled message produced from one or more 18-byte wire frames.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReassembledWireMessage {
    pub kind: WireFrameKind,
    pub flags: u8,
    pub seq_id: u32,
    pub ack_id: u32,
    pub stream_id: u16,
    pub header: Option<HybridFrameHeader>,
    pub payload: Vec<u8>,
}

/// Splits an arbitrary logical payload (up to `MAX_REASSEMBLED_MESSAGE_BYTES`) into `<= 64 KiB`
/// [`WireFrame`] chunks with canonical `FIN` / `CONTINUATION` flags.
pub fn split_into_wire_chunks<F>(
    kind: WireFrameKind,
    base_flags: u8,
    stream_id: u16,
    ack_id: u32,
    header: Option<HybridFrameHeader>,
    payload: &[u8],
    mut next_seq: F,
) -> PortResult<Vec<WireFrame>>
where
    F: FnMut() -> u32,
{
    if (base_flags & !WIRE_FLAGS_KNOWN_MASK) != 0 {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("unknown wire flags: 0x{base_flags:02x}"),
        ));
    }
    if payload.len() > MAX_REASSEMBLED_MESSAGE_BYTES {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!(
                "logical payload {} exceeds max message size ({MAX_REASSEMBLED_MESSAGE_BYTES})",
                payload.len()
            ),
        ));
    }
    if kind.is_control() && payload.len() > MAX_WIRE_FRAME_PAYLOAD_BYTES {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "control frame cannot exceed single-frame limit",
        ));
    }

    let clean_base = base_flags & !(WIRE_FLAG_FIN | WIRE_FLAG_CONTINUATION);
    if payload.len() <= MAX_WIRE_FRAME_PAYLOAD_BYTES {
        let seq_id = if kind.is_control() { 0 } else { next_seq() };
        return Ok(vec![WireFrame {
            kind,
            flags: clean_base | WIRE_FLAG_FIN,
            seq_id,
            ack_id,
            stream_id,
            header,
            payload: payload.to_vec(),
        }]);
    }

    if stream_id == 0 {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "multi-chunk wire message requires non-zero stream_id",
        ));
    }

    let total_chunks = payload.len().div_ceil(MAX_WIRE_FRAME_PAYLOAD_BYTES);
    let mut frames = Vec::with_capacity(total_chunks);
    for (idx, chunk) in payload.chunks(MAX_WIRE_FRAME_PAYLOAD_BYTES).enumerate() {
        let is_first = idx == 0;
        let is_last = idx + 1 == total_chunks;
        let mut flags = clean_base;
        if !is_first {
            flags |= WIRE_FLAG_CONTINUATION;
        }
        if is_last {
            flags |= WIRE_FLAG_FIN;
        }
        frames.push(WireFrame {
            kind,
            flags,
            seq_id: next_seq(),
            ack_id,
            stream_id,
            header: if is_first { header.clone() } else { None },
            payload: chunk.to_vec(),
        });
    }
    Ok(frames)
}

#[derive(Debug, Clone)]
struct PartialStreamAssembly {
    kind: WireFrameKind,
    base_flags: u8,
    first_seq_id: u32,
    header: Option<HybridFrameHeader>,
    payload: Vec<u8>,
}

/// Bounded per-connection reassembler that merges `<= 64 KiB` multi-chunk streams back into
/// complete [`ReassembledWireMessage`]s while allowing `P0`/`P1` frames on other `stream_id`s
/// to deliver immediately without head-of-line blocking.
#[derive(Debug, Default)]
pub struct WireFrameReassembler {
    streams: BTreeMap<u16, PartialStreamAssembly>,
    total_buffered_bytes: usize,
}

impl WireFrameReassembler {
    /// Creates an empty reassembler.
    pub fn new() -> Self {
        Self::default()
    }

    /// Returns total buffered payload bytes across all currently open partial streams.
    pub fn buffered_bytes(&self) -> usize {
        self.total_buffered_bytes
    }

    /// Returns the number of currently open fragmented streams.
    pub fn active_stream_count(&self) -> usize {
        self.streams.len()
    }

    /// Processes one decoded [`WireFrame`] and returns `Ok(Some(msg))` once a logical message is complete.
    pub fn push(&mut self, frame: WireFrame) -> PortResult<Option<ReassembledWireMessage>> {
        let is_fin = (frame.flags & WIRE_FLAG_FIN) != 0;
        let is_cont = (frame.flags & WIRE_FLAG_CONTINUATION) != 0;

        if frame.kind.is_control() {
            if !is_fin || is_cont {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "control frame must be single-frame FIN without CONTINUATION",
                ));
            }
            return Ok(Some(ReassembledWireMessage {
                kind: frame.kind,
                flags: frame.flags,
                seq_id: frame.seq_id,
                ack_id: frame.ack_id,
                stream_id: frame.stream_id,
                header: frame.header,
                payload: frame.payload,
            }));
        }

        match (is_fin, is_cont) {
            (true, false) => {
                if frame.stream_id != 0 && self.streams.contains_key(&frame.stream_id) {
                    return Err(PortError::new(
                        PortErrorKind::InvalidInput,
                        format!(
                            "stream_id {} received single-frame FIN while fragmented assembly is active",
                            frame.stream_id
                        ),
                    ));
                }
                Ok(Some(ReassembledWireMessage {
                    kind: frame.kind,
                    flags: frame.flags,
                    seq_id: frame.seq_id,
                    ack_id: frame.ack_id,
                    stream_id: frame.stream_id,
                    header: frame.header,
                    payload: frame.payload,
                }))
            }
            (false, false) => {
                if frame.stream_id == 0 {
                    return Err(PortError::new(
                        PortErrorKind::InvalidInput,
                        "fragmented message start must use non-zero stream_id",
                    ));
                }
                if self.streams.contains_key(&frame.stream_id) {
                    return Err(PortError::new(
                        PortErrorKind::InvalidInput,
                        format!(
                            "duplicate start frame for active stream_id {}",
                            frame.stream_id
                        ),
                    ));
                }
                if self.streams.len() >= MAX_ACTIVE_REASSEMBLY_STREAMS {
                    return Err(PortError::new(
                        PortErrorKind::InvalidInput,
                        "exceeded maximum concurrent reassembly streams",
                    ));
                }
                let next_total = self
                    .total_buffered_bytes
                    .checked_add(frame.payload.len())
                    .ok_or_else(|| {
                        PortError::new(PortErrorKind::InvalidInput, "reassembly byte overflow")
                    })?;
                if next_total > MAX_REASSEMBLED_MESSAGE_BYTES {
                    return Err(PortError::new(
                        PortErrorKind::InvalidInput,
                        "reassembly buffer exceeds 16 MiB cap",
                    ));
                }
                self.total_buffered_bytes = next_total;
                self.streams.insert(
                    frame.stream_id,
                    PartialStreamAssembly {
                        kind: frame.kind,
                        base_flags: frame.flags,
                        first_seq_id: frame.seq_id,
                        header: frame.header,
                        payload: frame.payload,
                    },
                );
                Ok(None)
            }
            (false, true) | (true, true) => {
                if frame.header.as_ref().is_some_and(|h| !h.is_empty()) {
                    return Err(PortError::new(
                        PortErrorKind::InvalidInput,
                        "continuation chunk must not carry a non-empty JSON header",
                    ));
                }
                let Some(entry) = self.streams.get(&frame.stream_id) else {
                    return Err(PortError::new(
                        PortErrorKind::InvalidInput,
                        format!(
                            "continuation chunk for unknown stream_id {}",
                            frame.stream_id
                        ),
                    ));
                };
                if entry.kind != frame.kind {
                    return Err(PortError::new(
                        PortErrorKind::InvalidInput,
                        "continuation chunk WireFrameKind mismatch",
                    ));
                }
                let new_stream_len = entry
                    .payload
                    .len()
                    .checked_add(frame.payload.len())
                    .ok_or_else(|| {
                        PortError::new(PortErrorKind::InvalidInput, "stream length overflow")
                    })?;
                let next_total = self
                    .total_buffered_bytes
                    .checked_add(frame.payload.len())
                    .ok_or_else(|| {
                        PortError::new(PortErrorKind::InvalidInput, "reassembly byte overflow")
                    })?;
                if new_stream_len > MAX_REASSEMBLED_MESSAGE_BYTES
                    || next_total > MAX_REASSEMBLED_MESSAGE_BYTES
                {
                    return Err(PortError::new(
                        PortErrorKind::InvalidInput,
                        "reassembled message exceeds 16 MiB cap",
                    ));
                }

                if is_fin {
                    let mut finished = self.streams.remove(&frame.stream_id).ok_or_else(|| {
                        PortError::new(PortErrorKind::Internal, "missing stream during removal")
                    })?;
                    self.total_buffered_bytes = self
                        .total_buffered_bytes
                        .saturating_sub(finished.payload.len());
                    finished.payload.extend_from_slice(&frame.payload);
                    Ok(Some(ReassembledWireMessage {
                        kind: finished.kind,
                        flags: finished.base_flags | WIRE_FLAG_FIN,
                        seq_id: frame.seq_id.max(finished.first_seq_id),
                        ack_id: frame.ack_id,
                        stream_id: frame.stream_id,
                        header: finished.header,
                        payload: finished.payload,
                    }))
                } else {
                    let entry_mut = self.streams.get_mut(&frame.stream_id).ok_or_else(|| {
                        PortError::new(PortErrorKind::Internal, "missing stream during append")
                    })?;
                    entry_mut.payload.extend_from_slice(&frame.payload);
                    self.total_buffered_bytes = next_total;
                    Ok(None)
                }
            }
        }
    }
}
