use lody_ports::{PortError, PortErrorKind, PortResult};
use serde::{Deserialize, Serialize};

/// 4-byte magic prefix identifying a Lody Binary Frame v1 (`"LBF1"`).
pub const BINARY_FRAME_MAGIC: [u8; 4] = *b"LBF1";

/// Fixed binary header prefix length in bytes before variable-length UTF-8 IDs and payload.
pub const BINARY_FRAME_HEADER_PREFIX_BYTES: usize = 20;

/// Maximum permitted length of a `correlation_id` in bytes.
pub const MAX_BINARY_CORRELATION_ID_BYTES: usize = 256;

/// Maximum permitted length of a `stream_key` (`doc_id` or `resource_id`) in bytes.
pub const MAX_BINARY_STREAM_KEY_BYTES: usize = 512;

/// Maximum permitted length of a `workspace_id` in bytes.
pub const MAX_BINARY_WORKSPACE_ID_BYTES: usize = 256;

/// Maximum permitted raw binary payload size per frame (64 MiB).
pub const MAX_BINARY_FRAME_PAYLOAD_BYTES: usize = 64 * 1024 * 1024;

/// Binary frame flag indicating the final chunk/frame of a multi-part stream.
pub const BINARY_FLAG_END_OF_STREAM: u8 = 0x01;

/// Wire discriminant for WebSocket Binary frames carrying raw `ExternalDocBridgePort`
/// snapshots/updates or encrypted attachment chunks without base64 inflation.
#[repr(u8)]
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BinaryFrameKind {
    /// Initial opaque CRDT snapshot bytes returned for `doc-bridge/open`.
    DocOpenSnapshot = 1,
    /// Client-submitted opaque local CRDT update bytes for `ExternalDocBridgePort::apply_local_update`.
    DocLocalUpdate = 2,
    /// Server-pushed opaque remote/merged CRDT update bytes from `ExternalDocBridgePort::subscribe_updates`.
    DocRemoteUpdate = 3,
    /// Raw ciphertext chunk bytes for encrypted attachment transfer.
    EncryptedAttachmentChunk = 4,
}

impl TryFrom<u8> for BinaryFrameKind {
    type Error = PortError;

    fn try_from(value: u8) -> PortResult<Self> {
        match value {
            1 => Ok(Self::DocOpenSnapshot),
            2 => Ok(Self::DocLocalUpdate),
            3 => Ok(Self::DocRemoteUpdate),
            4 => Ok(Self::EncryptedAttachmentChunk),
            other => Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!("unknown binary frame kind tag: {other}"),
            )),
        }
    }
}

/// Self-describing binary frame transmitted inside a WebSocket Binary message.
///
/// Layout (big-endian):
/// - `[0..4]`: magic `"LBF1"`
/// - `[4]`: `BinaryFrameKind` (`u8`)
/// - `[5]`: `flags` (`u8`)
/// - `[6..8]`: `correlation_id_len` (`u16`)
/// - `[8..10]`: `stream_key_len` (`u16`, `doc_id` or `resource_id`)
/// - `[10..12]`: `workspace_id_len` (`u16`)
/// - `[12..16]`: `part_index` (`u32`)
/// - `[16..20]`: `payload_len` (`u32`)
/// - followed by `correlation_id`, `stream_key`, `workspace_id`, and raw `payload` bytes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BinaryFrame {
    pub kind: BinaryFrameKind,
    pub flags: u8,
    pub correlation_id: String,
    pub stream_key: String,
    pub workspace_id: String,
    pub part_index: u32,
    pub payload: Vec<u8>,
}

impl BinaryFrame {
    /// Constructs a new binary frame with default flags (`0`) and `part_index = 0`.
    pub fn new(
        kind: BinaryFrameKind,
        correlation_id: impl Into<String>,
        stream_key: impl Into<String>,
        payload: Vec<u8>,
    ) -> Self {
        Self {
            kind,
            flags: 0,
            correlation_id: correlation_id.into(),
            stream_key: stream_key.into(),
            workspace_id: String::new(),
            part_index: 0,
            payload,
        }
    }

    /// Sets the optional workspace identifier on the binary header.
    pub fn with_workspace_id(mut self, workspace_id: impl Into<String>) -> Self {
        self.workspace_id = workspace_id.into();
        self
    }

    /// Sets `part_index` and `flags` (for example on encrypted attachment chunks).
    pub fn with_part(mut self, part_index: u32, end_of_stream: bool) -> Self {
        self.part_index = part_index;
        if end_of_stream {
            self.flags |= BINARY_FLAG_END_OF_STREAM;
        }
        self
    }

    /// Encodes this frame into canonical big-endian wire bytes.
    pub fn encode(&self) -> PortResult<Vec<u8>> {
        let corr = self.correlation_id.as_bytes();
        let key = self.stream_key.as_bytes();
        let ws = self.workspace_id.as_bytes();

        if corr.len() > MAX_BINARY_CORRELATION_ID_BYTES {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!("binary correlation_id exceeds {MAX_BINARY_CORRELATION_ID_BYTES} bytes"),
            ));
        }
        if key.is_empty() || key.len() > MAX_BINARY_STREAM_KEY_BYTES {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!(
                    "binary stream_key must be 1..={MAX_BINARY_STREAM_KEY_BYTES} bytes, got {}",
                    key.len()
                ),
            ));
        }
        if ws.len() > MAX_BINARY_WORKSPACE_ID_BYTES {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!("binary workspace_id exceeds {MAX_BINARY_WORKSPACE_ID_BYTES} bytes"),
            ));
        }
        if self.payload.len() > MAX_BINARY_FRAME_PAYLOAD_BYTES {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!("binary payload exceeds {MAX_BINARY_FRAME_PAYLOAD_BYTES} bytes"),
            ));
        }

        let corr_len = u16::try_from(corr.len()).map_err(|_| {
            PortError::new(
                PortErrorKind::InvalidInput,
                "correlation_id length overflow",
            )
        })?;
        let key_len = u16::try_from(key.len()).map_err(|_| {
            PortError::new(PortErrorKind::InvalidInput, "stream_key length overflow")
        })?;
        let ws_len = u16::try_from(ws.len()).map_err(|_| {
            PortError::new(PortErrorKind::InvalidInput, "workspace_id length overflow")
        })?;
        let payload_len = u32::try_from(self.payload.len())
            .map_err(|_| PortError::new(PortErrorKind::InvalidInput, "payload length overflow"))?;

        let total = BINARY_FRAME_HEADER_PREFIX_BYTES
            + corr.len()
            + key.len()
            + ws.len()
            + self.payload.len();
        let mut out = Vec::with_capacity(total);
        out.extend_from_slice(&BINARY_FRAME_MAGIC);
        out.push(self.kind as u8);
        out.push(self.flags);
        out.extend_from_slice(&corr_len.to_be_bytes());
        out.extend_from_slice(&key_len.to_be_bytes());
        out.extend_from_slice(&ws_len.to_be_bytes());
        out.extend_from_slice(&self.part_index.to_be_bytes());
        out.extend_from_slice(&payload_len.to_be_bytes());
        out.extend_from_slice(corr);
        out.extend_from_slice(key);
        out.extend_from_slice(ws);
        out.extend_from_slice(&self.payload);
        Ok(out)
    }

    /// Decodes and validates a canonical `LBF1` binary frame from raw WebSocket bytes.
    pub fn decode(raw: &[u8]) -> PortResult<Self> {
        if raw.len() < BINARY_FRAME_HEADER_PREFIX_BYTES {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!(
                    "binary frame truncated: expected at least {BINARY_FRAME_HEADER_PREFIX_BYTES} bytes, got {}",
                    raw.len()
                ),
            ));
        }
        if raw[0..4] != BINARY_FRAME_MAGIC {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "invalid binary frame magic header",
            ));
        }
        let kind = BinaryFrameKind::try_from(raw[4])?;
        let flags = raw[5];

        let corr_len = usize::from(u16::from_be_bytes([raw[6], raw[7]]));
        let key_len = usize::from(u16::from_be_bytes([raw[8], raw[9]]));
        let ws_len = usize::from(u16::from_be_bytes([raw[10], raw[11]]));
        let part_index = u32::from_be_bytes([raw[12], raw[13], raw[14], raw[15]]);
        let payload_len = usize::try_from(u32::from_be_bytes([raw[16], raw[17], raw[18], raw[19]]))
            .map_err(|_| PortError::new(PortErrorKind::InvalidInput, "payload length overflow"))?;

        if corr_len > MAX_BINARY_CORRELATION_ID_BYTES {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "binary frame correlation_id exceeds maximum size",
            ));
        }
        if key_len == 0 || key_len > MAX_BINARY_STREAM_KEY_BYTES {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "binary frame stream_key length out of bounds",
            ));
        }
        if ws_len > MAX_BINARY_WORKSPACE_ID_BYTES {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "binary frame workspace_id exceeds maximum size",
            ));
        }
        if payload_len > MAX_BINARY_FRAME_PAYLOAD_BYTES {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "binary frame payload exceeds maximum size",
            ));
        }

        let expected_len = BINARY_FRAME_HEADER_PREFIX_BYTES
            .checked_add(corr_len)
            .and_then(|n| n.checked_add(key_len))
            .and_then(|n| n.checked_add(ws_len))
            .and_then(|n| n.checked_add(payload_len))
            .ok_or_else(|| {
                PortError::new(PortErrorKind::InvalidInput, "binary frame length overflow")
            })?;

        if raw.len() != expected_len {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!(
                    "binary frame length mismatch: header declares {expected_len} bytes, got {}",
                    raw.len()
                ),
            ));
        }

        let mut offset = BINARY_FRAME_HEADER_PREFIX_BYTES;
        let corr = std::str::from_utf8(&raw[offset..offset + corr_len])
            .map_err(|_| {
                PortError::new(PortErrorKind::InvalidInput, "invalid UTF-8 correlation_id")
            })?
            .to_string();
        offset += corr_len;

        let stream_key = std::str::from_utf8(&raw[offset..offset + key_len])
            .map_err(|_| PortError::new(PortErrorKind::InvalidInput, "invalid UTF-8 stream_key"))?
            .to_string();
        offset += key_len;

        let workspace_id = std::str::from_utf8(&raw[offset..offset + ws_len])
            .map_err(|_| PortError::new(PortErrorKind::InvalidInput, "invalid UTF-8 workspace_id"))?
            .to_string();
        offset += ws_len;

        let payload = raw[offset..offset + payload_len].to_vec();

        Ok(Self {
            kind,
            flags,
            correlation_id: corr,
            stream_key,
            workspace_id,
            part_index,
            payload,
        })
    }
}
