//! Encrypted Realtime RPC transport over Loro Streams (`lody-ec` bucket).
//!
//! Aligned byte-for-byte with:
//! - `apps/cli/src/lib/e2ee/realtime-rpc.ts`
//! - `packages/loro-streams-rpc/src/e2ee-resource.ts`
//! - `packages/loro-streams-rpc/src/e2ee-streams.ts`
//! - `packages/loro-streams-rpc/src/rpc.ts`

#![forbid(unsafe_code)]

use crate::cloud_link::{E2eeWorkspaceAccessProvider, StreamBackoff, WorkspaceStreamMode};
use crate::convex_client::LoroStreamsAuthToken;
use crate::loro_streams::{
    LORO_STREAMS_E2EE_BUCKET_ID, SseOutcome, StreamsHttpClient, durable_stream_url_in_bucket,
    is_valid_loro_streams_resource_id, is_valid_loro_streams_space_id, parse_http_server_time_ms,
};
use crate::{classify_http_status_error, classify_transport_error, parse_retry_after_ms};
use async_trait::async_trait;
use base64::Engine as _;
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use lody_ports::{
    BackendNetworkPolicy, ClockPort, ErrorDisposition, PortError, PortErrorKind, PortResult,
    encode_uri_component,
};
use parking_lot::Mutex;
use reqwest::StatusCode;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::cmp::Ordering as CmpOrdering;
use std::collections::BTreeSet;
use std::fmt;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use tokio_util::sync::CancellationToken;

/// Stream TTL applied to ensured `e2ee-rpc:{req|res}` JSON streams (`24h` = `86400s`).
pub const E2EE_RPC_STREAM_TTL_SECS: u64 = 86_400;
const SSE_TAIL_PROBE_MIN_INTERVAL_MS: u64 = 5_000;
const LONG_POLL_TAIL_PROBE_MIN_INTERVAL_MS: u64 = 30_000;
/// Exact lower bound from TS `packages/loro-streams-rpc/src/e2ee-streams.ts` (`286` hex chars = `143` bytes).
pub const E2EE_RPC_MIN_FRAME_HEX_CHARS: usize = 286;
/// Exact upper bound from TS `packages/loro-streams-rpc/src/e2ee-streams.ts` (`2 MiB` hex = `1 MiB` raw).
pub const E2EE_RPC_MAX_FRAME_HEX_CHARS: usize = 2 * 1024 * 1024;
const E2EE_RPC_REQ_ID_HEX_CHARS: usize = 32;
const E2EE_RPC_DEVICE_ID_HEX_CHARS: usize = 64;
const JSON_CONTENT_TYPE: &str = "application/json";
const MAX_TRANSIENT_APPEND_ATTEMPTS: usize = 3;

fn is_lower_hex(value: &str) -> bool {
    value
        .bytes()
        .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn validate_lower_hex_exact(value: &str, expected_len: usize, field: &str) -> PortResult<()> {
    if value.len() != expected_len || !is_lower_hex(value) {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("{field} must be {expected_len} lowercase hex characters"),
        ));
    }
    Ok(())
}

/// Canonical `{workspaceId}:e2ee-rpc:req:{base64url_unpadded(utf8(machineId))}` stream ID.
pub fn e2ee_rpc_req_stream_id(workspace_id: &str, machine_id: &str) -> PortResult<String> {
    if !is_valid_loro_streams_space_id(workspace_id) {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("invalid Loro Streams workspaceId: {workspace_id:?}"),
        ));
    }
    if machine_id.is_empty() {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "e2ee-rpc machineId must not be empty",
        ));
    }
    let encoded_machine = URL_SAFE_NO_PAD.encode(machine_id.as_bytes());
    let stream_id = format!("{workspace_id}:e2ee-rpc:req:{encoded_machine}");
    if !is_valid_loro_streams_resource_id(&stream_id) {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "e2ee-rpc request streamId exceeds gateway resource limits",
        ));
    }
    Ok(stream_id)
}

/// Canonical `{workspaceId}:e2ee-rpc:res:{requesterDeviceHex64}` stream ID.
pub fn e2ee_rpc_res_stream_id(
    workspace_id: &str,
    requester_device_id_hex: &str,
) -> PortResult<String> {
    if !is_valid_loro_streams_space_id(workspace_id) {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("invalid Loro Streams workspaceId: {workspace_id:?}"),
        ));
    }
    validate_lower_hex_exact(
        requester_device_id_hex,
        E2EE_RPC_DEVICE_ID_HEX_CHARS,
        "requesterDeviceId",
    )?;
    let stream_id = format!("{workspace_id}:e2ee-rpc:res:{requester_device_id_hex}");
    if !is_valid_loro_streams_resource_id(&stream_id) {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "e2ee-rpc response streamId exceeds gateway resource limits",
        ));
    }
    Ok(stream_id)
}

/// Builds and validates the `lody-ec` request stream URL for a paired machine.
pub fn e2ee_rpc_req_stream_url(
    gateway_base_url: &str,
    workspace_id: &str,
    machine_id: &str,
) -> PortResult<String> {
    let stream_id = e2ee_rpc_req_stream_id(workspace_id, machine_id)?;
    durable_stream_url_in_bucket(gateway_base_url, LORO_STREAMS_E2EE_BUCKET_ID, &stream_id)
}

/// Builds and validates the `lody-ec` response stream URL targeted at `requester_device_id_hex`.
pub fn e2ee_rpc_res_stream_url(
    gateway_base_url: &str,
    workspace_id: &str,
    requester_device_id_hex: &str,
) -> PortResult<String> {
    let stream_id = e2ee_rpc_res_stream_id(workspace_id, requester_device_id_hex)?;
    durable_stream_url_in_bucket(gateway_base_url, LORO_STREAMS_E2EE_BUCKET_ID, &stream_id)
}

/// Validates a Durable Streams `lody-ec` `e2ee-rpc` URL matches the expected machine request stream.
pub fn validate_e2ee_rpc_stream_url(stream_url: &str, expected_stream_id: &str) -> PortResult<()> {
    let parsed = reqwest::Url::parse(stream_url).map_err(|err| {
        PortError::new(
            PortErrorKind::InvalidInput,
            format!("invalid e2ee-rpc stream URL: {err}"),
        )
    })?;
    let mut segments = parsed
        .path_segments()
        .ok_or_else(|| PortError::new(PortErrorKind::InvalidInput, "stream URL has no path"))?
        .collect::<Vec<_>>();
    // Path must end with /ds/lody-ec/<encoded-stream-id>
    if segments.len() < 3 {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "e2ee-rpc stream URL missing /ds/lody-ec/<streamId> segments",
        ));
    }
    let tail = segments.split_off(segments.len() - 3);
    if tail[0] != "ds" || tail[1] != LORO_STREAMS_E2EE_BUCKET_ID {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            format!(
                "e2ee-rpc stream URL must strictly target '{}' bucket",
                LORO_STREAMS_E2EE_BUCKET_ID
            ),
        ));
    }
    let encoded_expected = encode_uri_component(expected_stream_id);
    if tail[2] != encoded_expected && tail[2] != expected_stream_id {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "e2ee-rpc stream URL path does not match expected streamId",
        ));
    }
    Ok(())
}

/// Wire JSON envelope carried inside `{ws}:e2ee-rpc:{req|res}:*` (`e2ee-streams.ts`).
///
/// Only the correlation `id` and opaque sealed ciphertext `frame` hex cross the wire.
/// Debug formatting never prints frame hex or payload bytes.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct E2eeRpcEnvelope {
    pub id: String,
    pub frame: String,
}

impl fmt::Debug for E2eeRpcEnvelope {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("E2eeRpcEnvelope")
            .field("id", &self.id)
            .field("frame_hex_len", &self.frame.len())
            .field("frame", &"[REDACTED_CIPHERTEXT]")
            .finish()
    }
}

impl E2eeRpcEnvelope {
    /// Enforces exact TS `e2eeRpcEnvelope` schema (`id`: 32 lowercase hex, `frame`: `286..=2MiB` even lowercase hex).
    pub fn validate(&self) -> PortResult<()> {
        validate_lower_hex_exact(&self.id, E2EE_RPC_REQ_ID_HEX_CHARS, "envelope.id")?;
        let len = self.frame.len();
        if !(E2EE_RPC_MIN_FRAME_HEX_CHARS..=E2EE_RPC_MAX_FRAME_HEX_CHARS).contains(&len)
            || !len.is_multiple_of(2)
            || !is_lower_hex(&self.frame)
        {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!(
                    "envelope.frame must be even lowercase hex of length {E2EE_RPC_MIN_FRAME_HEX_CHARS}..={E2EE_RPC_MAX_FRAME_HEX_CHARS}"
                ),
            ));
        }
        Ok(())
    }
}

/// Inbound opaque ciphertext frame delivered to an injected async handler.
#[derive(Clone)]
pub struct E2eeInboundRpcFrame {
    pub workspace_id: String,
    pub machine_id: String,
    pub envelope: E2eeRpcEnvelope,
    /// Exact raw UTF-8 byte length of this single JSON envelope as received on the wire
    /// (measured before JSON parsing/re-serialization for spec §2 budget enforcement).
    pub raw_envelope_bytes: usize,
    /// Authenticated HTTP response server timestamp (epoch ms) for `RealtimeJournal`'s
    /// 10-minute clock skew fence (`Date` / `Stream-Server-Time-Ms`).
    pub authenticated_now_ms: Option<u64>,
    pub stream_offset: String,
}

impl fmt::Debug for E2eeInboundRpcFrame {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("E2eeInboundRpcFrame")
            .field("workspace_id", &self.workspace_id)
            .field("machine_id", &self.machine_id)
            .field("envelope", &self.envelope)
            .field("raw_envelope_bytes", &self.raw_envelope_bytes)
            .field("authenticated_now_ms", &self.authenticated_now_ms)
            .field("stream_offset", &self.stream_offset)
            .finish()
    }
}

/// Outbound opaque ciphertext response envelope produced by the injected handler.
#[derive(Clone)]
pub struct E2eeOutboundRpcResponse {
    pub requester_device_id: String,
    pub envelope: E2eeRpcEnvelope,
}

impl fmt::Debug for E2eeOutboundRpcResponse {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("E2eeOutboundRpcResponse")
            .field("requester_device_id", &self.requester_device_id)
            .field("envelope", &self.envelope)
            .finish()
    }
}

/// Async handler receiving validated opaque ciphertext RPC frames from `lody-ec`.
#[async_trait]
pub trait E2eeRpcRequestHandler: Send + Sync {
    async fn handle_encrypted_frame(
        &self,
        inbound: E2eeInboundRpcFrame,
    ) -> PortResult<Option<E2eeOutboundRpcResponse>>;
}

/// Supplies short-lived `lody-ec` tokens and optional pull gating for [`E2eeStreamsRpcTransport`].
#[async_trait]
pub trait E2eeRpcTokenSource: Send + Sync {
    async fn fetch_streams_token(&self, workspace_id: &str) -> PortResult<LoroStreamsAuthToken>;

    fn check_pulls_allowed(&self, _workspace_id: &str) -> PortResult<()> {
        Ok(())
    }

    fn subscribe_state_changes(&self) -> Option<tokio::sync::watch::Receiver<u64>> {
        None
    }
}

/// Adapts any [`E2eeWorkspaceAccessProvider`] into an [`E2eeRpcTokenSource`].
pub struct WorkspaceAccessRpcTokenSource(pub Arc<dyn E2eeWorkspaceAccessProvider>);

#[async_trait]
impl E2eeRpcTokenSource for WorkspaceAccessRpcTokenSource {
    async fn fetch_streams_token(&self, workspace_id: &str) -> PortResult<LoroStreamsAuthToken> {
        if self.0.workspace_stream_mode(workspace_id) != WorkspaceStreamMode::Encrypted {
            return Err(PortError::capability_unavailable(
                "e2ee-rpc transport requires an encrypted workspace",
            ));
        }
        self.0.fetch_e2ee_content_streams_token(workspace_id).await
    }

    fn check_pulls_allowed(&self, workspace_id: &str) -> PortResult<()> {
        if self.0.workspace_stream_mode(workspace_id) != WorkspaceStreamMode::Encrypted {
            return Err(PortError::capability_unavailable(
                "e2ee-rpc transport requires an encrypted workspace",
            ));
        }
        if !self.0.allows_remote_pulls(workspace_id)? {
            return Err(PortError::capability_unavailable(
                "e2ee-rpc pulls halted due to workspace mount safety state",
            ));
        }
        Ok(())
    }

    fn subscribe_state_changes(&self) -> Option<tokio::sync::watch::Receiver<u64>> {
        self.0.subscribe_state_changes()
    }
}

/// Live intake strategy for `{workspaceId}:e2ee-rpc:req:{machineId}`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum E2eeRpcLiveMode {
    /// Use `StreamsHttpClient::open_crdt_sse_once_with_server_time` (45s SSE watchdog + header timeout).
    #[default]
    Sse,
    /// Use `?live=long-poll&offset=...` HTTP requests against Durable Streams.
    LongPoll,
}

/// Monotonic cursor tracker rejecting backward stream offset rollbacks.
#[derive(Debug, Clone)]
pub struct MonotonicStreamCursor {
    current: String,
}

impl Default for MonotonicStreamCursor {
    fn default() -> Self {
        Self::new()
    }
}

impl MonotonicStreamCursor {
    #[must_use]
    pub fn new() -> Self {
        Self {
            current: "-1".to_string(),
        }
    }

    #[must_use]
    pub fn current(&self) -> &str {
        &self.current
    }

    /// Resets the cursor after an explicit server `410 Gone` retention eviction
    /// or `404 Not Found` stream recreation.
    pub fn reset_on_gone(&mut self) {
        self.current = "-1".to_string();
    }

    /// Advances the cursor only if `next` is strictly forward relative to `self.current`.
    /// Returns `Ok(true)` if updated, `Ok(false)` if unchanged, or `Err(Conflict)` on regression.
    pub fn advance(&mut self, next: &str) -> PortResult<bool> {
        let trimmed = next.trim();
        if trimmed.is_empty() || trimmed == self.current {
            return Ok(false);
        }
        if trimmed == "-1" {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "e2ee-rpc stream cursor regression to -1 rejected",
            ));
        }
        if self.current == "-1" {
            self.current = trimmed.to_string();
            return Ok(true);
        }
        match compare_stream_offsets(&self.current, trimmed) {
            Some(CmpOrdering::Less) => {
                self.current = trimmed.to_string();
                Ok(true)
            }
            Some(CmpOrdering::Equal) => Ok(false),
            Some(CmpOrdering::Greater) | None => Err(PortError::new(
                PortErrorKind::Conflict,
                format!(
                    "e2ee-rpc stream cursor rollback rejected (current={}, candidate={trimmed})",
                    self.current
                ),
            )),
        }
    }
}

fn compare_stream_offsets(lhs: &str, rhs: &str) -> Option<CmpOrdering> {
    if let (Ok(a), Ok(b)) = (lhs.parse::<u128>(), rhs.parse::<u128>()) {
        return Some(a.cmp(&b));
    }
    if let (Some((a0, a1)), Some((b0, b1))) = (lhs.split_once('_'), rhs.split_once('_'))
        && let (Ok(a0n), Ok(a1n), Ok(b0n), Ok(b1n)) = (
            a0.parse::<u128>(),
            a1.parse::<u128>(),
            b0.parse::<u128>(),
            b1.parse::<u128>(),
        )
    {
        return Some((a0n, a1n).cmp(&(b0n, b1n)));
    }
    if lhs.len() == rhs.len() && lhs.is_ascii() && rhs.is_ascii() {
        return Some(lhs.cmp(rhs));
    }
    None
}

fn is_positive_stream_offset(offset: &str) -> bool {
    let trimmed = offset.trim();
    if let Ok(value) = trimmed.parse::<u128>() {
        return value > 0;
    }
    if let Some((a0, a1)) = trimmed.split_once('_')
        && let (Ok(n0), Ok(n1)) = (a0.parse::<u128>(), a1.parse::<u128>())
    {
        return n0 > 0 || n1 > 0;
    }
    false
}

fn is_stream_tail_behind_offset(tail_offset: &str, saved_offset: &str) -> bool {
    is_positive_stream_offset(saved_offset)
        && compare_stream_offsets(tail_offset.trim(), saved_offset.trim())
            == Some(CmpOrdering::Less)
}

enum HeadTailCheck {
    MatchesOrAhead,
    Missing,
    TailBehind { tail_offset: String },
}

/// Encrypted Realtime RPC transport operating solely in the `lody-ec` bucket.
pub struct E2eeStreamsRpcTransport {
    streams: StreamsHttpClient,
    clock: Arc<dyn ClockPort>,
    token_source: Arc<dyn E2eeRpcTokenSource>,
    cached_tokens: Mutex<std::collections::BTreeMap<String, LoroStreamsAuthToken>>,
    ensured_streams: Mutex<BTreeSet<String>>,
    cursors: Mutex<std::collections::BTreeMap<(String, String), MonotonicStreamCursor>>,
    last_tail_probe_ms: Mutex<std::collections::BTreeMap<(String, String), u64>>,
}

impl fmt::Debug for E2eeStreamsRpcTransport {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("E2eeStreamsRpcTransport")
            .field("cached_token_count", &self.cached_tokens.lock().len())
            .field("ensured_stream_count", &self.ensured_streams.lock().len())
            .field("tracked_cursors", &self.cursors.lock().len())
            .finish()
    }
}

impl E2eeStreamsRpcTransport {
    /// Creates a new [`E2eeStreamsRpcTransport`] reusing [`StreamsHttpClient`] proxy/TLS/SSE watchdog config.
    pub fn new(
        network: &BackendNetworkPolicy,
        clock: Arc<dyn ClockPort>,
        token_source: Arc<dyn E2eeRpcTokenSource>,
    ) -> PortResult<Self> {
        let streams = StreamsHttpClient::new(network)?;
        Ok(Self::with_streams_client(streams, clock, token_source))
    }

    /// Creates a transport around a preconfigured [`StreamsHttpClient`] (e.g. custom SSE watchdog timeout).
    #[must_use]
    pub fn with_streams_client(
        streams: StreamsHttpClient,
        clock: Arc<dyn ClockPort>,
        token_source: Arc<dyn E2eeRpcTokenSource>,
    ) -> Self {
        Self {
            streams,
            clock,
            token_source,
            cached_tokens: Mutex::new(std::collections::BTreeMap::new()),
            ensured_streams: Mutex::new(BTreeSet::new()),
            cursors: Mutex::new(std::collections::BTreeMap::new()),
            last_tail_probe_ms: Mutex::new(std::collections::BTreeMap::new()),
        }
    }

    /// Returns the underlying [`StreamsHttpClient`].
    #[must_use]
    pub fn streams_client(&self) -> &StreamsHttpClient {
        &self.streams
    }

    async fn resolve_token(
        &self,
        workspace_id: &str,
        force_refresh: bool,
    ) -> PortResult<LoroStreamsAuthToken> {
        if !force_refresh && let Some(tok) = self.cached_tokens.lock().get(workspace_id).cloned() {
            return Ok(tok);
        }
        let fresh = self.token_source.fetch_streams_token(workspace_id).await?;
        self.cached_tokens
            .lock()
            .insert(workspace_id.to_string(), fresh.clone());
        Ok(fresh)
    }

    pub fn invalidate_token(&self, workspace_id: &str) {
        self.cached_tokens.lock().remove(workspace_id);
    }

    #[must_use]
    pub fn current_cursor(&self, workspace_id: &str, machine_id: &str) -> String {
        self.cursors
            .lock()
            .get(&(workspace_id.to_string(), machine_id.to_string()))
            .map_or_else(|| "-1".to_string(), |c| c.current().to_string())
    }

    fn record_cursor_advance(
        &self,
        workspace_id: &str,
        machine_id: &str,
        next_offset: &str,
    ) -> PortResult<bool> {
        let mut guard = self.cursors.lock();
        let entry = guard
            .entry((workspace_id.to_string(), machine_id.to_string()))
            .or_default();
        let advanced = entry.advance(next_offset)?;
        drop(guard);
        if advanced {
            self.last_tail_probe_ms
                .lock()
                .remove(&(workspace_id.to_string(), machine_id.to_string()));
        }
        Ok(advanced)
    }

    fn reset_cursor_on_gone(&self, workspace_id: &str, machine_id: &str) {
        self.cursors
            .lock()
            .entry((workspace_id.to_string(), machine_id.to_string()))
            .or_default()
            .reset_on_gone();
        self.last_tail_probe_ms
            .lock()
            .remove(&(workspace_id.to_string(), machine_id.to_string()));
    }

    fn reset_missing_stream(&self, workspace_id: &str, machine_id: &str, req_url: &str) -> bool {
        let was_ensured = self.ensured_streams.lock().remove(req_url);
        self.reset_cursor_on_gone(workspace_id, machine_id);
        self.last_tail_probe_ms
            .lock()
            .remove(&(workspace_id.to_string(), machine_id.to_string()));
        lody_telemetry::tracing::warn!(
            workspace_id = %workspace_id,
            machine_id = %machine_id,
            was_ensured,
            "e2ee-rpc request stream returned 404; evicted ensured cache and reset stream cursor"
        );
        was_ensured
    }

    fn reset_recreated_stream(
        &self,
        workspace_id: &str,
        machine_id: &str,
        req_url: &str,
        previous_offset: &str,
        observed_tail: &str,
        evict_ensured: bool,
    ) {
        if evict_ensured {
            self.ensured_streams.lock().remove(req_url);
        }
        self.reset_cursor_on_gone(workspace_id, machine_id);
        lody_telemetry::tracing::warn!(
            workspace_id = %workspace_id,
            machine_id = %machine_id,
            previous_offset = %previous_offset,
            observed_tail = %observed_tail,
            "e2ee-rpc request stream was recreated behind saved cursor; reset stream cursor"
        );
    }

    fn should_probe_tail(
        &self,
        workspace_id: &str,
        machine_id: &str,
        now_mono_ms: u64,
        min_interval_ms: u64,
    ) -> bool {
        match self
            .last_tail_probe_ms
            .lock()
            .get(&(workspace_id.to_string(), machine_id.to_string()))
            .copied()
        {
            None => true,
            Some(last) => now_mono_ms.saturating_sub(last) >= min_interval_ms,
        }
    }

    fn record_tail_probe(&self, workspace_id: &str, machine_id: &str, now_mono_ms: u64) {
        self.last_tail_probe_ms.lock().insert(
            (workspace_id.to_string(), machine_id.to_string()),
            now_mono_ms,
        );
    }

    async fn confirm_recreated_stream_via_head(
        &self,
        req_url: &str,
        token: &str,
        cur_offset: &str,
    ) -> PortResult<HeadTailCheck> {
        let resp = self
            .streams
            .short_http_client()
            .head(req_url)
            .bearer_auth(token)
            .send()
            .await
            .map_err(|e| classify_transport_error("e2ee-rpc tail check HEAD", e))?;
        let status = resp.status();
        if status == StatusCode::NOT_FOUND {
            return Ok(HeadTailCheck::Missing);
        }
        if !status.is_success() {
            let retry_after = parse_retry_after_ms(resp.headers());
            return Err(classify_http_status_error(
                "e2ee-rpc head",
                status,
                "",
                retry_after,
            ));
        }
        if let Some(head_tail) = resp
            .headers()
            .get("stream-next-offset")
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            && is_stream_tail_behind_offset(head_tail, cur_offset)
        {
            return Ok(HeadTailCheck::TailBehind {
                tail_offset: head_tail.to_string(),
            });
        }
        Ok(HeadTailCheck::MatchesOrAhead)
    }

    /// Ensures a JSON stream exists at `stream_url` with `Content-Type: application/json` and
    /// `Stream-TTL: 86400`, verifying compatibility on `409 Conflict` via `HEAD`.
    /// Returns `Ok(true)` when the server freshly created the stream (`201 Created`).
    pub async fn ensure_json_stream(&self, stream_url: &str, token: &str) -> PortResult<bool> {
        if self.ensured_streams.lock().contains(stream_url) {
            return Ok(false);
        }
        let resp = crate::rpc_streams_http::json_stream_put(
            self.streams.short_http_client(),
            stream_url,
            token,
        )
        .header("Stream-TTL", E2EE_RPC_STREAM_TTL_SECS.to_string())
        .send()
        .await
        .map_err(|e| classify_transport_error("e2ee-rpc ensure JSON stream PUT", e))?;

        let status = resp.status();
        if status.is_success() {
            self.ensured_streams.lock().insert(stream_url.to_string());
            return Ok(status == StatusCode::CREATED);
        }
        if status == StatusCode::CONFLICT {
            let head = self
                .streams
                .short_http_client()
                .head(stream_url)
                .bearer_auth(token)
                .send()
                .await
                .map_err(|e| classify_transport_error("e2ee-rpc ensure JSON stream HEAD", e))?;
            if head.status().is_success() {
                let ct = head
                    .headers()
                    .get(reqwest::header::CONTENT_TYPE)
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or("")
                    .to_ascii_lowercase();
                if ct.is_empty() || ct.contains("application/json") {
                    self.ensured_streams.lock().insert(stream_url.to_string());
                    return Ok(false);
                }
            }
            let retry_after = parse_retry_after_ms(head.headers());
            return Err(classify_http_status_error(
                "e2ee-rpc ensure JSON stream HEAD",
                head.status(),
                "",
                retry_after,
            ));
        }
        let retry_after = parse_retry_after_ms(resp.headers());
        Err(classify_http_status_error(
            "e2ee-rpc ensure JSON stream PUT",
            status,
            "",
            retry_after,
        ))
    }

    /// Appends one validated opaque ciphertext envelope to an `e2ee-rpc` stream URL.
    pub async fn append_json_envelope(
        &self,
        workspace_id: &str,
        stream_url: &str,
        envelope: &E2eeRpcEnvelope,
    ) -> PortResult<()> {
        envelope.validate()?;
        let body = serde_json::to_vec(envelope).map_err(|e| {
            PortError::new(
                PortErrorKind::Internal,
                format!("serialize e2ee-rpc envelope: {e}"),
            )
        })?;
        let mut backoff = StreamBackoff::new(StreamBackoff::seed_for(
            0x4532_4552_5043_5055,
            &[workspace_id, &envelope.id],
        ));
        let mut refreshed = false;

        for attempt in 0..MAX_TRANSIENT_APPEND_ATTEMPTS {
            let tok = self.resolve_token(workspace_id, false).await?;
            if let Err(err) = self.ensure_json_stream(stream_url, &tok.token).await {
                if err.kind == PortErrorKind::Unauthorized && !refreshed {
                    refreshed = true;
                    self.invalidate_token(workspace_id);
                    let _refreshed = self.resolve_token(workspace_id, true).await?;
                    continue;
                }
                if err.disposition.is_auth_revoked()
                    || err.kind == PortErrorKind::Forbidden
                    || !err.disposition.is_retryable()
                    || attempt + 1 >= MAX_TRANSIENT_APPEND_ATTEMPTS
                {
                    return Err(err);
                }
                let retry_after = match err.disposition {
                    ErrorDisposition::Retryable { retry_after_ms } => retry_after_ms,
                    _ => err.retry_after_ms(),
                };
                let now_mono = self.clock.now_monotonic_ms().as_u64();
                let delay = backoff.on_connection_closed(None, now_mono, retry_after);
                if !delay.is_zero() {
                    tokio::time::sleep(delay).await;
                }
                continue;
            }
            let resp = self
                .streams
                .short_http_client()
                .post(stream_url)
                .bearer_auth(&tok.token)
                .header(reqwest::header::CONTENT_TYPE, JSON_CONTENT_TYPE)
                .body(body.clone())
                .send()
                .await
                .map_err(|e| classify_transport_error("e2ee-rpc POST envelope", e))?;
            let status = resp.status();
            if status.is_success() {
                return Ok(());
            }
            if status == StatusCode::NOT_FOUND || status == StatusCode::GONE {
                self.ensured_streams.lock().remove(stream_url);
                if attempt + 1 < MAX_TRANSIENT_APPEND_ATTEMPTS {
                    continue;
                }
            }
            if status == StatusCode::UNAUTHORIZED && !refreshed {
                refreshed = true;
                self.invalidate_token(workspace_id);
                let _refreshed = self.resolve_token(workspace_id, true).await?;
                continue;
            }
            let retry_after = parse_retry_after_ms(resp.headers());
            let err = classify_http_status_error("e2ee-rpc POST", status, "", retry_after);
            if err.disposition.is_auth_revoked()
                || err.kind == PortErrorKind::Forbidden
                || !err.disposition.is_retryable()
                || attempt + 1 >= MAX_TRANSIENT_APPEND_ATTEMPTS
            {
                return Err(err);
            }
            let now_mono = self.clock.now_monotonic_ms().as_u64();
            let delay = backoff.on_connection_closed(None, now_mono, retry_after);
            if !delay.is_zero() {
                tokio::time::sleep(delay).await;
            }
        }
        Err(PortError::retryable(
            "e2ee-rpc POST retries exhausted",
            None,
        ))
    }

    /// Writes an opaque ciphertext response envelope to `{workspaceId}:e2ee-rpc:res:{requesterDeviceId}`
    /// in the `lody-ec` bucket.
    pub async fn send_response(
        &self,
        workspace_id: &str,
        response: &E2eeOutboundRpcResponse,
    ) -> PortResult<()> {
        let tok = self.resolve_token(workspace_id, false).await?;
        let res_stream_id = e2ee_rpc_res_stream_id(workspace_id, &response.requester_device_id)?;
        let res_url = e2ee_rpc_res_stream_url(
            &tok.gateway_base_url,
            workspace_id,
            &response.requester_device_id,
        )?;
        validate_e2ee_rpc_stream_url(&res_url, &res_stream_id)?;
        self.append_json_envelope(workspace_id, &res_url, &response.envelope)
            .await
    }

    async fn dispatch_envelopes(
        &self,
        ctx: &EnvelopeDispatchContext<'_>,
        envelopes: Vec<(E2eeRpcEnvelope, usize)>,
        handler: &Arc<dyn E2eeRpcRequestHandler>,
    ) -> PortResult<usize> {
        let mut processed = 0usize;
        for (envelope, raw_envelope_bytes) in envelopes {
            if let Err(err) = envelope.validate() {
                lody_telemetry::tracing::warn!(
                    workspace_id = %ctx.workspace_id,
                    envelope_id = %envelope.id,
                    error = %err,
                    "discarding invalid e2ee-rpc envelope"
                );
                continue;
            }
            let inbound = E2eeInboundRpcFrame {
                workspace_id: ctx.workspace_id.to_string(),
                machine_id: ctx.machine_id.to_string(),
                envelope,
                raw_envelope_bytes,
                authenticated_now_ms: ctx.authenticated_now_ms,
                stream_offset: ctx.stream_offset.to_string(),
            };
            let reply = match handler.handle_encrypted_frame(inbound).await {
                Ok(reply) => reply,
                Err(err)
                    if matches!(
                        err.kind,
                        PortErrorKind::InvalidInput | PortErrorKind::Conflict
                    ) =>
                {
                    lody_telemetry::tracing::warn!(
                        workspace_id = %ctx.workspace_id,
                        error = %err,
                        "discarding poison e2ee-rpc frame so stream cursor can advance"
                    );
                    continue;
                }
                Err(err) => return Err(err),
            };
            if let Some(reply) = reply {
                let res_stream_id =
                    e2ee_rpc_res_stream_id(ctx.workspace_id, &reply.requester_device_id)?;
                let res_url = e2ee_rpc_res_stream_url(
                    ctx.gateway_base_url,
                    ctx.workspace_id,
                    &reply.requester_device_id,
                )?;
                validate_e2ee_rpc_stream_url(&res_url, &res_stream_id)?;
                self.append_json_envelope(ctx.workspace_id, &res_url, &reply.envelope)
                    .await?;
            }
            processed += 1;
        }
        Ok(processed)
    }

    /// Executes one long-poll GET against `{ws}:e2ee-rpc:req:{machineId}` (`lody-ec` bucket),
    /// validating offset monotonicity, extracting the authenticated gateway timestamp, and
    /// dispatching any received opaque ciphertext envelopes.
    pub async fn poll_once(
        &self,
        workspace_id: &str,
        machine_id: &str,
        handler: &Arc<dyn E2eeRpcRequestHandler>,
    ) -> PortResult<usize> {
        self.token_source.check_pulls_allowed(workspace_id)?;
        let req_stream_id = e2ee_rpc_req_stream_id(workspace_id, machine_id)?;
        let mut tok = self.resolve_token(workspace_id, false).await?;
        let mut refreshed = false;
        let mut ensure_backoff = StreamBackoff::new(StreamBackoff::seed_for(
            0x4532_4552_5043_504F,
            &[workspace_id, machine_id],
        ));
        let mut ensure_attempts = 0usize;

        loop {
            let req_url = e2ee_rpc_req_stream_url(&tok.gateway_base_url, workspace_id, machine_id)?;
            validate_e2ee_rpc_stream_url(&req_url, &req_stream_id)?;
            match self.ensure_json_stream(&req_url, &tok.token).await {
                Ok(created) => {
                    if created {
                        let cur = self.current_cursor(workspace_id, machine_id);
                        if is_positive_stream_offset(&cur) {
                            self.reset_recreated_stream(
                                workspace_id,
                                machine_id,
                                &req_url,
                                &cur,
                                "0",
                                false,
                            );
                        }
                    }
                }
                Err(err) => {
                    if err.kind == PortErrorKind::Unauthorized && !refreshed {
                        refreshed = true;
                        self.invalidate_token(workspace_id);
                        tok = self.resolve_token(workspace_id, true).await?;
                        continue;
                    }
                    if !err.disposition.is_auth_revoked()
                        && err.kind != PortErrorKind::Forbidden
                        && err.disposition.is_retryable()
                        && ensure_attempts + 1 < MAX_TRANSIENT_APPEND_ATTEMPTS
                    {
                        ensure_attempts += 1;
                        let retry_after = match err.disposition {
                            ErrorDisposition::Retryable { retry_after_ms } => retry_after_ms,
                            _ => err.retry_after_ms(),
                        };
                        let now_mono = self.clock.now_monotonic_ms().as_u64();
                        let delay =
                            ensure_backoff.on_connection_closed(None, now_mono, retry_after);
                        if !delay.is_zero() {
                            tokio::time::sleep(delay).await;
                        }
                        continue;
                    }
                    return Err(err);
                }
            }
            let cur_offset = self.current_cursor(workspace_id, machine_id);
            let live_url = format!(
                "{req_url}?live=long-poll&offset={}",
                encode_uri_component(&cur_offset)
            );

            let resp = self
                .streams
                .short_http_client()
                .get(&live_url)
                .bearer_auth(&tok.token)
                .header(reqwest::header::ACCEPT, JSON_CONTENT_TYPE)
                .send()
                .await
                .map_err(|e| classify_transport_error("e2ee-rpc long-poll GET", e))?;
            let status = resp.status();
            if status == StatusCode::UNAUTHORIZED && !refreshed {
                refreshed = true;
                self.invalidate_token(workspace_id);
                tok = self.resolve_token(workspace_id, true).await?;
                continue;
            }
            if status == StatusCode::GONE {
                self.reset_cursor_on_gone(workspace_id, machine_id);
                return Ok(0);
            }
            if status == StatusCode::NOT_FOUND {
                self.reset_missing_stream(workspace_id, machine_id, &req_url);
                if let Err(err) = self.ensure_json_stream(&req_url, &tok.token).await {
                    if err.kind == PortErrorKind::Unauthorized && !refreshed {
                        refreshed = true;
                        self.invalidate_token(workspace_id);
                        tok = self.resolve_token(workspace_id, true).await?;
                        continue;
                    }
                    return Err(err);
                }
                return Ok(0);
            }
            if !status.is_success() {
                let retry_after = parse_retry_after_ms(resp.headers());
                return Err(classify_http_status_error(
                    "e2ee-rpc long-poll",
                    status,
                    "",
                    retry_after,
                ));
            }
            if status == StatusCode::NO_CONTENT && is_positive_stream_offset(&cur_offset) {
                let header_tail_offset = resp
                    .headers()
                    .get("stream-tail-offset")
                    .and_then(|v| v.to_str().ok())
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty());
                let tail_behind_hint = header_tail_offset
                    .as_deref()
                    .is_some_and(|t| is_stream_tail_behind_offset(t, &cur_offset));
                let now_mono = self.clock.now_monotonic_ms().as_u64();
                let min_interval_ms = if tail_behind_hint {
                    SSE_TAIL_PROBE_MIN_INTERVAL_MS
                } else {
                    LONG_POLL_TAIL_PROBE_MIN_INTERVAL_MS
                };
                if self.should_probe_tail(workspace_id, machine_id, now_mono, min_interval_ms) {
                    match self
                        .confirm_recreated_stream_via_head(&req_url, &tok.token, &cur_offset)
                        .await
                    {
                        Ok(HeadTailCheck::Missing) => {
                            self.reset_missing_stream(workspace_id, machine_id, &req_url);
                            continue;
                        }
                        Ok(HeadTailCheck::TailBehind { tail_offset }) => {
                            self.reset_recreated_stream(
                                workspace_id,
                                machine_id,
                                &req_url,
                                &cur_offset,
                                &tail_offset,
                                true,
                            );
                            continue;
                        }
                        Ok(HeadTailCheck::MatchesOrAhead) => {
                            self.record_tail_probe(workspace_id, machine_id, now_mono);
                            return Ok(0);
                        }
                        Err(err) if err.kind == PortErrorKind::Unauthorized && !refreshed => {
                            refreshed = true;
                            self.invalidate_token(workspace_id);
                            tok = self.resolve_token(workspace_id, true).await?;
                            continue;
                        }
                        Err(err) if err.kind == PortErrorKind::Unauthorized => return Err(err),
                        Err(err) => {
                            lody_telemetry::tracing::debug!(
                                workspace_id = %workspace_id,
                                machine_id = %machine_id,
                                error = %err,
                                "e2ee-rpc long-poll HEAD probe failed; keeping saved cursor"
                            );
                            return Ok(0);
                        }
                    }
                }
                return Ok(0);
            }
            let authenticated_now_ms = parse_http_server_time_ms(resp.headers());
            let header_next_offset = resp
                .headers()
                .get("Stream-Next-Offset")
                .and_then(|v| v.to_str().ok())
                .map(|s| s.trim().to_string());
            let body = resp
                .bytes()
                .await
                .map_err(|e| classify_transport_error("e2ee-rpc long-poll body", e))?;
            self.token_source.check_pulls_allowed(workspace_id)?;

            let envelopes = match parse_json_envelopes_slice(&body) {
                Ok(envelopes) => envelopes,
                Err(err) => {
                    lody_telemetry::tracing::warn!(
                        workspace_id = %workspace_id,
                        error = %err,
                        "discarding malformed e2ee-rpc long-poll payload so stream cursor can advance"
                    );
                    Vec::new()
                }
            };
            let next_offset = header_next_offset.as_deref().unwrap_or(&cur_offset);
            let ctx = EnvelopeDispatchContext {
                workspace_id,
                machine_id,
                gateway_base_url: &tok.gateway_base_url,
                stream_offset: next_offset,
                authenticated_now_ms,
            };
            let count = self.dispatch_envelopes(&ctx, envelopes, handler).await?;
            if let Some(ref next) = header_next_offset {
                let _advanced = self.record_cursor_advance(workspace_id, machine_id, next)?;
            }
            return Ok(count);
        }
    }

    /// Runs continuous intake on `{workspaceId}:e2ee-rpc:req:{machineId}` (`Sse` with 45s watchdog
    /// or `LongPoll`) until `cancel` is triggered, auth is revoked, or workspace pulls are halted.
    pub async fn run_loop(
        self: &Arc<Self>,
        workspace_id: &str,
        machine_id: &str,
        mode: E2eeRpcLiveMode,
        handler: Arc<dyn E2eeRpcRequestHandler>,
        cancel: CancellationToken,
    ) -> PortResult<()> {
        let req_stream_id = e2ee_rpc_req_stream_id(workspace_id, machine_id)?;
        let mut backoff = StreamBackoff::new(StreamBackoff::seed_for(
            0x4532_4552_5043_5353,
            &[workspace_id, machine_id],
        ));
        let mut last_auth_failed_gen = false;

        loop {
            if cancel.is_cancelled() {
                return Ok(());
            }
            self.token_source.check_pulls_allowed(workspace_id)?;
            let tok = match self.resolve_token(workspace_id, false).await {
                Ok(t) => t,
                Err(err) => {
                    if err.disposition.is_auth_revoked() || err.kind == PortErrorKind::Forbidden {
                        return Err(err);
                    }
                    let retry_after = match err.disposition {
                        ErrorDisposition::Retryable { retry_after_ms } => retry_after_ms,
                        _ => err.retry_after_ms(),
                    };
                    let now_mono = self.clock.now_monotonic_ms().as_u64();
                    let delay = backoff.on_connection_closed(None, now_mono, retry_after);
                    tokio::select! {
                        _ = cancel.cancelled() => return Ok(()),
                        _ = tokio::time::sleep(delay) => continue,
                    }
                }
            };

            let req_url = e2ee_rpc_req_stream_url(&tok.gateway_base_url, workspace_id, machine_id)?;
            validate_e2ee_rpc_stream_url(&req_url, &req_stream_id)?;

            let mut sse_observed_tail_behind = false;
            let mut sse_saw_data = false;
            let mut sse_cur_offset = String::new();
            let step_res: PortResult<Option<SseOutcome>> = match mode {
                E2eeRpcLiveMode::LongPoll => self
                    .poll_once(workspace_id, machine_id, &handler)
                    .await
                    .map(|_| None),
                E2eeRpcLiveMode::Sse => match self.ensure_json_stream(&req_url, &tok.token).await {
                    Err(err) => Err(err),
                    Ok(created) => {
                        if created {
                            let cur = self.current_cursor(workspace_id, machine_id);
                            if is_positive_stream_offset(&cur) {
                                self.reset_recreated_stream(
                                    workspace_id,
                                    machine_id,
                                    &req_url,
                                    &cur,
                                    "0",
                                    false,
                                );
                            }
                        }
                        let cur_offset = self.current_cursor(workspace_id, machine_id);
                        sse_cur_offset = cur_offset.clone();
                        let sse_url = format!(
                            "{req_url}?live=sse&offset={}",
                            encode_uri_component(&cur_offset)
                        );
                        let server_time_holder = Arc::new(Mutex::new(None::<u64>));
                        let server_time_open = Arc::clone(&server_time_holder);
                        let established_mono = Arc::new(Mutex::new(None::<u64>));
                        let established_open = Arc::clone(&established_mono);
                        let clock_open = Arc::clone(&self.clock);
                        let tail_behind_holder = Arc::new(Mutex::new(None::<String>));
                        let tail_behind_open = Arc::clone(&tail_behind_holder);
                        let cur_offset_open = cur_offset.clone();
                        let this_open = Arc::clone(self);
                        let ws_open = workspace_id.to_string();
                        let mid_open = machine_id.to_string();
                        let saw_data_flag = Arc::new(AtomicBool::new(false));
                        let saw_data_ev = Arc::clone(&saw_data_flag);
                        let this = Arc::clone(self);
                        let ws_cb = workspace_id.to_string();
                        let mid_cb = machine_id.to_string();
                        let gw_cb = tok.gateway_base_url.clone();
                        let handler_cb = Arc::clone(&handler);
                        let server_time_ev = Arc::clone(&server_time_holder);

                        let sse_cancel = cancel.child_token();
                        let sse_cancel_open = sse_cancel.clone();
                        let mut state_watch = self.token_source.subscribe_state_changes();
                        let sse_fut = self.streams.open_crdt_sse_once_with_metadata(
                            &sse_url,
                            &tok.token,
                            &sse_cancel,
                            move |meta| {
                                let open_mono = clock_open.now_monotonic_ms().as_u64();
                                *server_time_open.lock() = meta.server_time_ms;
                                *established_open.lock() = Some(open_mono);
                                if let Some(tail) = meta.stream_tail_offset
                                    && is_stream_tail_behind_offset(&tail, &cur_offset_open)
                                    && this_open.should_probe_tail(
                                        &ws_open,
                                        &mid_open,
                                        open_mono,
                                        SSE_TAIL_PROBE_MIN_INTERVAL_MS,
                                    )
                                {
                                    *tail_behind_open.lock() = Some(tail);
                                    sse_cancel_open.cancel();
                                }
                            },
                            move |ev| {
                                let this = Arc::clone(&this);
                                let ws_cb = ws_cb.clone();
                                let mid_cb = mid_cb.clone();
                                let gw_cb = gw_cb.clone();
                                let handler_cb = Arc::clone(&handler_cb);
                                let server_time_ev = Arc::clone(&server_time_ev);
                                let saw_data_ev = Arc::clone(&saw_data_ev);
                                async move {
                                    this.token_source.check_pulls_allowed(&ws_cb)?;
                                    if ev.event_type == "control" {
                                        if let Ok(val) = serde_json::from_str::<Value>(&ev.data)
                                            && let Some(next) =
                                                val.get("streamNextOffset").and_then(Value::as_str)
                                        {
                                            let _advanced =
                                                this.record_cursor_advance(&ws_cb, &mid_cb, next)?;
                                        }
                                        return Ok(());
                                    }
                                    if ev.event_type == "data" && !ev.data.trim().is_empty() {
                                        saw_data_ev.store(true, Ordering::Relaxed);
                                        let envelopes = parse_sse_json_envelopes(&ev.data)?;
                                        let auth_now = *server_time_ev.lock();
                                        let cur = this.current_cursor(&ws_cb, &mid_cb);
                                        let ctx = EnvelopeDispatchContext {
                                            workspace_id: &ws_cb,
                                            machine_id: &mid_cb,
                                            gateway_base_url: &gw_cb,
                                            stream_offset: &cur,
                                            authenticated_now_ms: auth_now,
                                        };
                                        let _dispatched = this
                                            .dispatch_envelopes(&ctx, envelopes, &handler_cb)
                                            .await?;
                                    }
                                    Ok(())
                                }
                            },
                        );
                        tokio::pin!(sse_fut);
                        let out = loop {
                            tokio::select! {
                                res = &mut sse_fut => break res.map(Some),
                                changed = async {
                                    match state_watch.as_mut() {
                                        Some(rx) => rx.changed().await.is_ok(),
                                        None => std::future::pending().await,
                                    }
                                } => {
                                    if !changed {
                                        state_watch = None;
                                    } else if self.token_source.check_pulls_allowed(workspace_id).is_err() {
                                        sse_cancel.cancel();
                                    }
                                }
                            }
                        };
                        sse_observed_tail_behind = tail_behind_holder.lock().is_some();
                        sse_saw_data = saw_data_flag.load(Ordering::Relaxed);
                        out
                    }
                },
            };

            if cancel.is_cancelled() {
                return Ok(());
            }
            self.token_source.check_pulls_allowed(workspace_id)?;

            match step_res {
                Ok(Some(SseOutcome::StreamGone)) => {
                    self.reset_cursor_on_gone(workspace_id, machine_id);
                    last_auth_failed_gen = false;
                }
                Ok(Some(SseOutcome::Closed)) | Ok(None) => {
                    if matches!(mode, E2eeRpcLiveMode::Sse) {
                        if !sse_saw_data && is_positive_stream_offset(&sse_cur_offset) {
                            let now_mono = self.clock.now_monotonic_ms().as_u64();
                            if sse_observed_tail_behind
                                || self.should_probe_tail(
                                    workspace_id,
                                    machine_id,
                                    now_mono,
                                    SSE_TAIL_PROBE_MIN_INTERVAL_MS,
                                )
                            {
                                match self
                                    .confirm_recreated_stream_via_head(
                                        &req_url,
                                        &tok.token,
                                        &sse_cur_offset,
                                    )
                                    .await
                                {
                                    Ok(HeadTailCheck::Missing) => {
                                        self.reset_missing_stream(
                                            workspace_id,
                                            machine_id,
                                            &req_url,
                                        );
                                        last_auth_failed_gen = false;
                                        continue;
                                    }
                                    Ok(HeadTailCheck::TailBehind { tail_offset }) => {
                                        self.reset_recreated_stream(
                                            workspace_id,
                                            machine_id,
                                            &req_url,
                                            &sse_cur_offset,
                                            &tail_offset,
                                            true,
                                        );
                                        last_auth_failed_gen = false;
                                        continue;
                                    }
                                    Ok(HeadTailCheck::MatchesOrAhead) => {
                                        self.record_tail_probe(workspace_id, machine_id, now_mono);
                                    }
                                    Err(err) if err.kind == PortErrorKind::Unauthorized => {
                                        self.invalidate_token(workspace_id);
                                        if last_auth_failed_gen {
                                            return Err(PortError::auth_revoked(err.message));
                                        }
                                        last_auth_failed_gen = true;
                                        continue;
                                    }
                                    Err(err) => {
                                        lody_telemetry::tracing::debug!(
                                            workspace_id = %workspace_id,
                                            machine_id = %machine_id,
                                            error = %err,
                                            "e2ee-rpc SSE HEAD probe failed; keeping saved cursor"
                                        );
                                    }
                                }
                            }
                        }
                        last_auth_failed_gen = false;
                        let now_mono = self.clock.now_monotonic_ms().as_u64();
                        let delay = backoff.on_connection_closed(None, now_mono, None);
                        if !delay.is_zero() {
                            tokio::select! {
                                _ = cancel.cancelled() => return Ok(()),
                                _ = tokio::time::sleep(delay) => {}
                            }
                        }
                    } else {
                        last_auth_failed_gen = false;
                    }
                }
                Err(err) if err.kind == PortErrorKind::Unauthorized => {
                    self.invalidate_token(workspace_id);
                    if last_auth_failed_gen {
                        return Err(PortError::auth_revoked(err.message));
                    }
                    last_auth_failed_gen = true;
                }
                Err(err)
                    if err.disposition.is_auth_revoked()
                        || err.kind == PortErrorKind::Forbidden
                        || err.kind == PortErrorKind::CapabilityUnavailable =>
                {
                    return Err(err);
                }
                Err(err) if err.kind == PortErrorKind::NotFound => {
                    let was_ensured = self.reset_missing_stream(workspace_id, machine_id, &req_url);
                    last_auth_failed_gen = false;
                    if !was_ensured {
                        let now_mono = self.clock.now_monotonic_ms().as_u64();
                        let delay = backoff.on_connection_closed(None, now_mono, None);
                        if !delay.is_zero() {
                            tokio::select! {
                                _ = cancel.cancelled() => return Ok(()),
                                _ = tokio::time::sleep(delay) => {}
                            }
                        }
                    }
                }
                Err(err) => {
                    let retry_after = match err.disposition {
                        ErrorDisposition::Retryable { retry_after_ms } => retry_after_ms,
                        _ => err.retry_after_ms(),
                    };
                    let now_mono = self.clock.now_monotonic_ms().as_u64();
                    let delay = backoff.on_connection_closed(None, now_mono, retry_after);
                    tokio::select! {
                        _ = cancel.cancelled() => return Ok(()),
                        _ = tokio::time::sleep(delay) => {}
                    }
                }
            }
        }
    }
}

struct EnvelopeDispatchContext<'a> {
    workspace_id: &'a str,
    machine_id: &'a str,
    gateway_base_url: &'a str,
    stream_offset: &'a str,
    authenticated_now_ms: Option<u64>,
}

fn parse_sse_json_envelopes(raw: &str) -> PortResult<Vec<(E2eeRpcEnvelope, usize)>> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(Vec::new());
    }
    if let Ok(envelopes) = parse_json_envelopes_slice(trimmed.as_bytes()) {
        return Ok(envelopes);
    }
    if let Ok(decoded) = STANDARD.decode(trimmed)
        && let Ok(envelopes) = parse_json_envelopes_slice(&decoded)
    {
        return Ok(envelopes);
    }
    lody_telemetry::tracing::warn!(
        raw_len = trimmed.len(),
        "discarding malformed e2ee-rpc SSE JSON envelope payload"
    );
    Ok(Vec::new())
}

fn parse_json_array_envelopes(raw_array: &str) -> PortResult<Vec<(E2eeRpcEnvelope, usize)>> {
    let trimmed = raw_array.trim();
    if !trimmed.starts_with('[') || !trimmed.ends_with(']') {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "invalid e2ee-rpc JSON array",
        ));
    }
    let inner = &trimmed[1..trimmed.len() - 1];
    let mut pos = 0usize;
    let mut out = Vec::new();
    let mut expect_comma = false;
    loop {
        let rest = &inner[pos..];
        let ws = rest.len() - rest.trim_start().len();
        pos += ws;
        if pos >= inner.len() {
            break;
        }
        if expect_comma {
            if inner.as_bytes()[pos] != b',' {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "invalid e2ee-rpc JSON array separator",
                ));
            }
            pos += 1;
            let after_comma = &inner[pos..];
            pos += after_comma.len() - after_comma.trim_start().len();
        }
        let elem_slice = &inner[pos..];
        let mut iter = serde_json::Deserializer::from_str(elem_slice).into_iter::<Value>();
        let Some(item) = iter.next() else {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "truncated e2ee-rpc JSON array element",
            ));
        };
        let val = item.map_err(|err| {
            PortError::new(
                PortErrorKind::InvalidInput,
                format!("invalid e2ee-rpc envelope element: {err}"),
            )
        })?;
        let consumed = iter.byte_offset();
        let raw_len = elem_slice[..consumed].trim().len();
        pos += consumed;
        expect_comma = true;
        match serde_json::from_value::<E2eeRpcEnvelope>(val) {
            Ok(env) => match env.validate() {
                Ok(()) => out.push((env, raw_len)),
                Err(err) => {
                    lody_telemetry::tracing::warn!(
                        error = %err,
                        "discarding invalid e2ee-rpc envelope element in array"
                    );
                }
            },
            Err(err) => {
                lody_telemetry::tracing::warn!(
                    error = %err,
                    "discarding malformed e2ee-rpc envelope element in array"
                );
            }
        }
    }
    Ok(out)
}

fn parse_json_envelopes_slice(bytes: &[u8]) -> PortResult<Vec<(E2eeRpcEnvelope, usize)>> {
    let trimmed_str = std::str::from_utf8(bytes)
        .map_err(|_| PortError::new(PortErrorKind::InvalidInput, "e2ee-rpc payload not utf8"))?
        .trim();
    if trimmed_str.is_empty() {
        return Ok(Vec::new());
    }
    let mut out = Vec::new();
    let mut stream = serde_json::Deserializer::from_str(trimmed_str).into_iter::<Value>();
    let mut prev_offset = 0usize;
    while let Some(item) = stream.next() {
        let val = item.map_err(|err| {
            PortError::new(
                PortErrorKind::InvalidInput,
                format!("invalid e2ee-rpc JSON value: {err}"),
            )
        })?;
        let next_offset = stream.byte_offset();
        let raw_item = trimmed_str[prev_offset..next_offset].trim();
        prev_offset = next_offset;
        match val {
            Value::Array(_) => {
                out.extend(parse_json_array_envelopes(raw_item)?);
            }
            obj @ Value::Object(_) => {
                let raw_len = raw_item.len();
                match serde_json::from_value::<E2eeRpcEnvelope>(obj) {
                    Ok(env) => match env.validate() {
                        Ok(()) => out.push((env, raw_len)),
                        Err(err) => {
                            lody_telemetry::tracing::warn!(
                                error = %err,
                                "discarding invalid e2ee-rpc envelope object"
                            );
                        }
                    },
                    Err(err) => {
                        lody_telemetry::tracing::warn!(
                            error = %err,
                            "discarding malformed e2ee-rpc envelope object"
                        );
                    }
                }
            }
            _ => {
                lody_telemetry::tracing::warn!(
                    "discarding non-object/non-array e2ee-rpc stream item"
                );
            }
        }
    }
    Ok(out)
}

#[cfg(test)]
#[expect(clippy::disallowed_methods, reason = "test helper task")]
mod tests {
    use super::*;

    #[test]
    fn request_and_response_urls_target_lody_ec_with_exact_ts_encoding() {
        let gw = "https://streams.lody.invalid";
        let req_id = e2ee_rpc_req_stream_id("ws_alpha-1", "machine/one+two").unwrap();
        // base64url("machine/one+two") unpadded = "bWFjaGluZS9vbmUrdHdv"
        assert_eq!(req_id, "ws_alpha-1:e2ee-rpc:req:bWFjaGluZS9vbmUrdHdv");
        let req_url = e2ee_rpc_req_stream_url(gw, "ws_alpha-1", "machine/one+two").unwrap();
        assert_eq!(
            req_url,
            "https://streams.lody.invalid/ds/lody-ec/ws_alpha-1%3Ae2ee-rpc%3Areq%3AbWFjaGluZS9vbmUrdHdv"
        );
        validate_e2ee_rpc_stream_url(&req_url, &req_id).unwrap();

        let dev = "a".repeat(64);
        let res_id = e2ee_rpc_res_stream_id("ws_alpha-1", &dev).unwrap();
        assert_eq!(res_id, format!("ws_alpha-1:e2ee-rpc:res:{dev}"));
        let res_url = e2ee_rpc_res_stream_url(gw, "ws_alpha-1", &dev).unwrap();
        assert!(res_url.starts_with("https://streams.lody.invalid/ds/lody-ec/"));

        let plaintext_url = req_url.replace("/ds/lody-ec/", "/ds/lody/");
        assert_eq!(
            validate_e2ee_rpc_stream_url(&plaintext_url, &req_id)
                .unwrap_err()
                .kind,
            PortErrorKind::Forbidden
        );
    }

    #[test]
    fn monotonic_cursor_rejects_rollbacks_and_accepts_advances() {
        let mut cursor = MonotonicStreamCursor::new();
        assert!(cursor.advance("00000000000000000010").unwrap());
        assert!(!cursor.advance("00000000000000000010").unwrap());
        assert!(cursor.advance("00000000000000000025").unwrap());
        assert_eq!(
            cursor.advance("00000000000000000015").unwrap_err().kind,
            PortErrorKind::Conflict
        );
        assert_eq!(
            cursor.advance("-1").unwrap_err().kind,
            PortErrorKind::Conflict
        );
        cursor.reset_on_gone();
        assert_eq!(cursor.current(), "-1");
        assert!(cursor.advance("00000000000000000001").unwrap());
    }

    #[test]
    fn envelope_validation_and_redacted_debug() {
        let env = E2eeRpcEnvelope {
            id: "0123456789abcdef0123456789abcdef".to_string(),
            frame: "ab".repeat(143),
        };
        env.validate().unwrap();
        let dbg = format!("{env:?}");
        assert!(dbg.contains("[REDACTED_CIPHERTEXT]"));
        assert!(!dbg.contains("abababab"));

        let bad_short = E2eeRpcEnvelope {
            id: env.id.clone(),
            frame: "ab".repeat(10),
        };
        assert_eq!(
            bad_short.validate().unwrap_err().kind,
            PortErrorKind::InvalidInput
        );
    }

    #[test]
    fn parse_json_envelopes_measures_raw_wire_bytes_not_reserialized() {
        let id = "0123456789abcdef0123456789abcdef";
        let frame = "ab".repeat(143);
        let padding = " ".repeat(262_200);
        let padded_single = format!(r#"{{"id":"{id}",{padding}"frame":"{frame}"}}"#);
        let single_parsed = parse_json_envelopes_slice(padded_single.as_bytes()).unwrap();
        assert_eq!(single_parsed.len(), 1);
        assert_eq!(single_parsed[0].1, padded_single.len());
        assert!(single_parsed[0].1 > 262_144);
        assert!(serde_json::to_vec(&single_parsed[0].0).unwrap().len() < 1024);

        let compact = format!(r#"{{"id":"{id}","frame":"{frame}"}}"#);
        let arr_wire = format!("[{compact}, {padded_single}]");
        let arr_parsed = parse_json_envelopes_slice(arr_wire.as_bytes()).unwrap();
        assert_eq!(arr_parsed.len(), 2);
        assert_eq!(arr_parsed[0].1, compact.len());
        assert_eq!(arr_parsed[1].1, padded_single.len());
    }

    #[test]
    fn parse_envelopes_skips_poison_items_and_retains_valid_ones() {
        let id = "0123456789abcdef0123456789abcdef";
        let frame = "ab".repeat(143);
        let valid = format!(r#"{{"id":"{id}","frame":"{frame}"}}"#);
        let bad_short = format!(r#"{{"id":"{id}","frame":"abcd"}}"#);
        let bad_schema = r#"{"not":"an-envelope"}"#;
        let arr_wire = format!("[{bad_schema}, {bad_short}, {valid}]");
        let parsed = parse_json_envelopes_slice(arr_wire.as_bytes()).unwrap();
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].0.id, id);

        let stream_wire = format!("123\n{bad_schema}\n{valid}\n");
        let stream_parsed = parse_json_envelopes_slice(stream_wire.as_bytes()).unwrap();
        assert_eq!(stream_parsed.len(), 1);
        assert_eq!(stream_parsed[0].0.id, id);

        // Completely unparseable SSE poison payload returns Ok(vec![]) so cursor can advance.
        let poison_sse = parse_sse_json_envelopes("<<<not-json-or-base64>>>").unwrap();
        assert!(poison_sse.is_empty());
    }

    struct StaticTokenSource {
        token: LoroStreamsAuthToken,
    }

    #[async_trait]
    impl E2eeRpcTokenSource for StaticTokenSource {
        async fn fetch_streams_token(
            &self,
            _workspace_id: &str,
        ) -> PortResult<LoroStreamsAuthToken> {
            Ok(self.token.clone())
        }
    }

    struct RecordingHandler {
        seen_ids: Mutex<Vec<String>>,
        cancel_after_id: Option<(String, CancellationToken)>,
    }

    #[async_trait]
    impl E2eeRpcRequestHandler for RecordingHandler {
        async fn handle_encrypted_frame(
            &self,
            inbound: E2eeInboundRpcFrame,
        ) -> PortResult<Option<E2eeOutboundRpcResponse>> {
            let id = inbound.envelope.id.clone();
            self.seen_ids.lock().push(id.clone());
            if let Some((target, cancel)) = &self.cancel_after_id
                && &id == target
            {
                cancel.cancel();
            }
            Ok(None)
        }
    }

    #[tokio::test]
    async fn long_poll_404_recreates_stream_and_resets_cursor_for_recreated_offsets() {
        use axum::Router;
        use axum::extract::{Query, State};
        use axum::http::header;
        use axum::response::IntoResponse;
        use axum::routing::get;
        use std::collections::HashMap;
        use std::sync::atomic::{AtomicUsize, Ordering};

        #[derive(Default)]
        struct MockState {
            puts: AtomicUsize,
            gets: AtomicUsize,
            seen_offsets: Mutex<Vec<String>>,
        }

        let state = Arc::new(MockState::default());
        let env_after_recreate = serde_json::json!([{
            "id": "0123456789abcdef0123456789abcdef",
            "frame": "ab".repeat(143),
        }])
        .to_string();

        let app = Router::new()
            .route(
                "/ds/lody-ec/{stream_id}",
                get({
                    let body_after = env_after_recreate.clone();
                    move |State(st): State<Arc<MockState>>,
                          Query(q): Query<HashMap<String, String>>| {
                        let body_after = body_after.clone();
                        async move {
                            let n = st.gets.fetch_add(1, Ordering::SeqCst);
                            st.seen_offsets
                                .lock()
                                .push(q.get("offset").cloned().unwrap_or_default());
                            match n {
                                0 => (
                                    StatusCode::OK,
                                    [
                                        (header::CONTENT_TYPE, "application/json"),
                                        (
                                            header::HeaderName::from_static("stream-next-offset"),
                                            "00000000000000000050",
                                        ),
                                    ],
                                    "[]".to_string(),
                                )
                                    .into_response(),
                                // Simulate 24h TTL expiry deleting the request stream.
                                1 => StatusCode::NOT_FOUND.into_response(),
                                // Recreated stream starts fresh at a smaller offset than 50.
                                _ => (
                                    StatusCode::OK,
                                    [
                                        (header::CONTENT_TYPE, "application/json"),
                                        (
                                            header::HeaderName::from_static("stream-next-offset"),
                                            "00000000000000000001",
                                        ),
                                    ],
                                    body_after,
                                )
                                    .into_response(),
                            }
                        }
                    }
                })
                .put(
                    |State(st): State<Arc<MockState>>, headers: axum::http::HeaderMap| async move {
                        if headers.get(header::CONTENT_LENGTH).is_none_or(|v| v != "0") {
                            return StatusCode::LENGTH_REQUIRED;
                        }
                        st.puts.fetch_add(1, Ordering::SeqCst);
                        StatusCode::CREATED
                    },
                ),
            )
            .with_state(Arc::clone(&state));

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            drop(axum::serve(listener, app).await);
        });

        let origin = format!("http://{addr}");
        let transport = E2eeStreamsRpcTransport::new(
            &BackendNetworkPolicy::default(),
            Arc::new(lody_ports::VirtualClock::new(1_700_000_000_000)),
            Arc::new(StaticTokenSource {
                token: LoroStreamsAuthToken {
                    token: "tok".to_string(),
                    gateway_base_url: origin,
                    shard_host_suffix: None,
                    route_candidates: Vec::new(),
                    expires_in_secs: 300,
                },
            }),
        )
        .unwrap();
        let handler_impl = Arc::new(RecordingHandler {
            seen_ids: Mutex::new(Vec::new()),
            cancel_after_id: None,
        });
        let handler: Arc<dyn E2eeRpcRequestHandler> = handler_impl.clone();

        // 1. Initial poll ensures stream and advances cursor to offset 50.
        assert_eq!(
            transport.poll_once("ws-1", "m-1", &handler).await.unwrap(),
            0
        );
        assert_eq!(
            transport.current_cursor("ws-1", "m-1"),
            "00000000000000000050"
        );
        assert_eq!(state.puts.load(Ordering::SeqCst), 1);

        // 2. Expired stream returns 404; transport must recreate and reset cursor to -1.
        assert_eq!(
            transport.poll_once("ws-1", "m-1", &handler).await.unwrap(),
            0
        );
        assert_eq!(transport.current_cursor("ws-1", "m-1"), "-1");
        assert_eq!(state.puts.load(Ordering::SeqCst), 2);

        // 3. Subsequent poll resumes from -1 and accepts offset 1 without rollback Conflict.
        assert_eq!(
            transport.poll_once("ws-1", "m-1", &handler).await.unwrap(),
            1
        );
        assert_eq!(
            transport.current_cursor("ws-1", "m-1"),
            "00000000000000000001"
        );
        assert_eq!(
            *state.seen_offsets.lock(),
            vec!["-1", "00000000000000000050", "-1"]
        );
        assert_eq!(
            *handler_impl.seen_ids.lock(),
            vec!["0123456789abcdef0123456789abcdef"]
        );

        server.abort();
    }

    #[tokio::test]
    async fn sse_run_loop_404_evicts_ensured_cache_recreates_stream_and_resets_cursor() {
        use axum::Router;
        use axum::extract::{Query, State};
        use axum::http::header;
        use axum::response::IntoResponse;
        use axum::routing::get;
        use std::collections::HashMap;
        use std::sync::atomic::{AtomicUsize, Ordering};

        #[derive(Default)]
        struct MockState {
            puts: AtomicUsize,
            gets: AtomicUsize,
            seen_offsets: Mutex<Vec<String>>,
        }

        let state = Arc::new(MockState::default());
        let recovered_id = "fedcba9876543210fedcba9876543210".to_string();
        let sse_recovered = format!(
            "event: data\ndata: [{{\"id\":\"{recovered_id}\",\"frame\":\"{}\"}}]\n\nevent: control\ndata: {{\"streamNextOffset\":\"00000000000000000001\",\"upToDate\":true}}\n\n",
            "cd".repeat(143)
        );
        let sse_initial =
            "event: control\ndata: {\"streamNextOffset\":\"00000000000000000050\",\"upToDate\":true}\n\n"
                .to_string();

        let app = Router::new()
            .route(
                "/ds/lody-ec/{stream_id}",
                get({
                    let sse_initial = sse_initial.clone();
                    let sse_recovered = sse_recovered.clone();
                    move |State(st): State<Arc<MockState>>,
                          Query(q): Query<HashMap<String, String>>| {
                        let sse_initial = sse_initial.clone();
                        let sse_recovered = sse_recovered.clone();
                        async move {
                            let n = st.gets.fetch_add(1, Ordering::SeqCst);
                            st.seen_offsets
                                .lock()
                                .push(q.get("offset").cloned().unwrap_or_default());
                            match n {
                                0 => (
                                    StatusCode::OK,
                                    [(header::CONTENT_TYPE, "text/event-stream")],
                                    sse_initial,
                                )
                                    .into_response(),
                                // Simulate 24h TTL expiry while req_url is cached in ensured_streams.
                                1 => StatusCode::NOT_FOUND.into_response(),
                                _ => (
                                    StatusCode::OK,
                                    [(header::CONTENT_TYPE, "text/event-stream")],
                                    sse_recovered,
                                )
                                    .into_response(),
                            }
                        }
                    }
                })
                .put(|State(st): State<Arc<MockState>>| async move {
                    st.puts.fetch_add(1, Ordering::SeqCst);
                    StatusCode::CREATED
                }),
            )
            .with_state(Arc::clone(&state));

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            drop(axum::serve(listener, app).await);
        });

        let origin = format!("http://{addr}");
        let transport = Arc::new(
            E2eeStreamsRpcTransport::new(
                &BackendNetworkPolicy::default(),
                Arc::new(lody_ports::VirtualClock::new(1_700_000_000_000)),
                Arc::new(StaticTokenSource {
                    token: LoroStreamsAuthToken {
                        token: "tok".to_string(),
                        gateway_base_url: origin,
                        shard_host_suffix: None,
                        route_candidates: Vec::new(),
                        expires_in_secs: 300,
                    },
                }),
            )
            .unwrap(),
        );
        let cancel = CancellationToken::new();
        let handler_impl = Arc::new(RecordingHandler {
            seen_ids: Mutex::new(Vec::new()),
            cancel_after_id: Some((recovered_id.clone(), cancel.clone())),
        });
        let handler: Arc<dyn E2eeRpcRequestHandler> = handler_impl.clone();

        tokio::time::timeout(
            std::time::Duration::from_secs(10),
            transport.run_loop("ws-1", "m-1", E2eeRpcLiveMode::Sse, handler, cancel),
        )
        .await
        .expect("SSE loop should recover from 404 without stalling")
        .unwrap();

        assert_eq!(state.puts.load(Ordering::SeqCst), 2);
        assert_eq!(
            *state.seen_offsets.lock(),
            vec!["-1", "00000000000000000050", "-1"]
        );
        assert_eq!(*handler_impl.seen_ids.lock(), vec![recovered_id]);

        server.abort();
    }

    #[tokio::test]
    async fn sse_run_loop_recreated_stream_tail_behind_cursor_resets_via_head_and_resumes() {
        use axum::Router;
        use axum::extract::{Query, State};
        use axum::http::header;
        use axum::response::IntoResponse;
        use axum::routing::get;
        use std::collections::HashMap;
        use std::sync::atomic::{AtomicUsize, Ordering};

        #[derive(Default)]
        struct MockState {
            puts: AtomicUsize,
            gets: AtomicUsize,
            heads: AtomicUsize,
            seen_offsets: Mutex<Vec<String>>,
        }

        let state = Arc::new(MockState::default());
        let recovered_id = "11223344556677889900aabbccddeeff".to_string();
        let sse_initial =
            "event: control\ndata: {\"streamNextOffset\":\"00000000000000000500\",\"upToDate\":true}\n\n"
                .to_string();
        let sse_recovered = format!(
            "event: data\ndata: [{{\"id\":\"{recovered_id}\",\"frame\":\"{}\"}}]\n\nevent: control\ndata: {{\"streamNextOffset\":\"00000000000000000060\",\"upToDate\":true}}\n\n",
            "ef".repeat(143)
        );

        let app = Router::new()
            .route(
                "/ds/lody-ec/{stream_id}",
                get({
                    let sse_initial = sse_initial.clone();
                    let sse_recovered = sse_recovered.clone();
                    move |State(st): State<Arc<MockState>>,
                          Query(q): Query<HashMap<String, String>>| {
                        let sse_initial = sse_initial.clone();
                        let sse_recovered = sse_recovered.clone();
                        async move {
                            let n = st.gets.fetch_add(1, Ordering::SeqCst);
                            st.seen_offsets
                                .lock()
                                .push(q.get("offset").cloned().unwrap_or_default());
                            match n {
                                0 => (
                                    StatusCode::OK,
                                    [(header::CONTENT_TYPE, "text/event-stream")],
                                    sse_initial,
                                )
                                    .into_response(),
                                // Sender recreated expired stream: SSE reports tail behind requested offset 500.
                                1 => (
                                    StatusCode::OK,
                                    [
                                        (header::CONTENT_TYPE, "text/event-stream"),
                                        (
                                            header::HeaderName::from_static("stream-tail-offset"),
                                            "00000000000000000060",
                                        ),
                                    ],
                                    "event: control\ndata: {\"streamNextOffset\":\"00000000000000000500\",\"upToDate\":true}\n\n"
                                        .to_string(),
                                )
                                    .into_response(),
                                _ => (
                                    StatusCode::OK,
                                    [(header::CONTENT_TYPE, "text/event-stream")],
                                    sse_recovered,
                                )
                                    .into_response(),
                            }
                        }
                    }
                })
                .head(|State(st): State<Arc<MockState>>| async move {
                    st.heads.fetch_add(1, Ordering::SeqCst);
                    (
                        StatusCode::OK,
                        [
                            (header::CONTENT_TYPE, "application/json"),
                            (
                                header::HeaderName::from_static("stream-next-offset"),
                                "00000000000000000060",
                            ),
                        ],
                    )
                        .into_response()
                })
                .put(|State(st): State<Arc<MockState>>| async move {
                    let n = st.puts.fetch_add(1, Ordering::SeqCst);
                    if n == 0 {
                        StatusCode::CREATED
                    } else {
                        StatusCode::OK
                    }
                }),
            )
            .with_state(Arc::clone(&state));

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            drop(axum::serve(listener, app).await);
        });

        let origin = format!("http://{addr}");
        let transport = Arc::new(
            E2eeStreamsRpcTransport::new(
                &BackendNetworkPolicy::default(),
                Arc::new(lody_ports::VirtualClock::new(1_700_000_000_000)),
                Arc::new(StaticTokenSource {
                    token: LoroStreamsAuthToken {
                        token: "tok".to_string(),
                        gateway_base_url: origin,
                        shard_host_suffix: None,
                        route_candidates: Vec::new(),
                        expires_in_secs: 300,
                    },
                }),
            )
            .unwrap(),
        );
        let cancel = CancellationToken::new();
        let handler_impl = Arc::new(RecordingHandler {
            seen_ids: Mutex::new(Vec::new()),
            cancel_after_id: Some((recovered_id.clone(), cancel.clone())),
        });
        let handler: Arc<dyn E2eeRpcRequestHandler> = handler_impl.clone();

        tokio::time::timeout(
            std::time::Duration::from_secs(10),
            transport.run_loop("ws-1", "m-1", E2eeRpcLiveMode::Sse, handler, cancel),
        )
        .await
        .expect("SSE loop should recover from recreated stream behind saved cursor")
        .unwrap();

        assert_eq!(state.heads.load(Ordering::SeqCst), 1);
        assert_eq!(state.puts.load(Ordering::SeqCst), 2);
        assert_eq!(
            *state.seen_offsets.lock(),
            vec!["-1", "00000000000000000500", "-1"]
        );
        assert_eq!(*handler_impl.seen_ids.lock(), vec![recovered_id]);

        server.abort();
    }

    #[tokio::test]
    async fn sse_run_loop_lagging_follower_confirmed_by_head_does_not_reset_cursor() {
        use axum::Router;
        use axum::extract::{Query, State};
        use axum::http::header;
        use axum::response::IntoResponse;
        use axum::routing::get;
        use std::collections::HashMap;
        use std::sync::atomic::{AtomicUsize, Ordering};

        #[derive(Default)]
        struct MockState {
            puts: AtomicUsize,
            gets: AtomicUsize,
            heads: AtomicUsize,
            seen_offsets: Mutex<Vec<String>>,
        }

        let state = Arc::new(MockState::default());
        let envelope_id = "22334455667788990011aabbccddeeff".to_string();
        let sse_initial =
            "event: control\ndata: {\"streamNextOffset\":\"00000000000000000500\",\"upToDate\":true}\n\n"
                .to_string();
        let sse_next = format!(
            "event: data\ndata: [{{\"id\":\"{envelope_id}\",\"frame\":\"{}\"}}]\n\nevent: control\ndata: {{\"streamNextOffset\":\"00000000000000000560\",\"upToDate\":true}}\n\n",
            "ab".repeat(143)
        );

        let app = Router::new()
            .route(
                "/ds/lody-ec/{stream_id}",
                get({
                    let sse_initial = sse_initial.clone();
                    let sse_next = sse_next.clone();
                    move |State(st): State<Arc<MockState>>,
                          Query(q): Query<HashMap<String, String>>| {
                        let sse_initial = sse_initial.clone();
                        let sse_next = sse_next.clone();
                        async move {
                            let n = st.gets.fetch_add(1, Ordering::SeqCst);
                            st.seen_offsets
                                .lock()
                                .push(q.get("offset").cloned().unwrap_or_default());
                            match n {
                                0 => (
                                    StatusCode::OK,
                                    [(header::CONTENT_TYPE, "text/event-stream")],
                                    sse_initial,
                                )
                                    .into_response(),
                                // Lagging follower reports tail behind 500, while leader HEAD confirms 500.
                                1 => (
                                    StatusCode::OK,
                                    [
                                        (header::CONTENT_TYPE, "text/event-stream"),
                                        (
                                            header::HeaderName::from_static("stream-tail-offset"),
                                            "00000000000000000060",
                                        ),
                                    ],
                                    "event: control\ndata: {\"streamNextOffset\":\"00000000000000000500\",\"upToDate\":true}\n\n"
                                        .to_string(),
                                )
                                    .into_response(),
                                _ => (
                                    StatusCode::OK,
                                    [(header::CONTENT_TYPE, "text/event-stream")],
                                    sse_next,
                                )
                                    .into_response(),
                            }
                        }
                    }
                })
                .head(|State(st): State<Arc<MockState>>| async move {
                    st.heads.fetch_add(1, Ordering::SeqCst);
                    (
                        StatusCode::OK,
                        [
                            (header::CONTENT_TYPE, "application/json"),
                            (
                                header::HeaderName::from_static("stream-next-offset"),
                                "00000000000000000500",
                            ),
                        ],
                    )
                        .into_response()
                })
                .put(|State(st): State<Arc<MockState>>| async move {
                    st.puts.fetch_add(1, Ordering::SeqCst);
                    StatusCode::CREATED
                }),
            )
            .with_state(Arc::clone(&state));

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            drop(axum::serve(listener, app).await);
        });

        let origin = format!("http://{addr}");
        let transport = Arc::new(
            E2eeStreamsRpcTransport::new(
                &BackendNetworkPolicy::default(),
                Arc::new(lody_ports::VirtualClock::new(1_700_000_000_000)),
                Arc::new(StaticTokenSource {
                    token: LoroStreamsAuthToken {
                        token: "tok".to_string(),
                        gateway_base_url: origin,
                        shard_host_suffix: None,
                        route_candidates: Vec::new(),
                        expires_in_secs: 300,
                    },
                }),
            )
            .unwrap(),
        );
        let cancel = CancellationToken::new();
        let handler_impl = Arc::new(RecordingHandler {
            seen_ids: Mutex::new(Vec::new()),
            cancel_after_id: Some((envelope_id.clone(), cancel.clone())),
        });
        let handler: Arc<dyn E2eeRpcRequestHandler> = handler_impl.clone();

        tokio::time::timeout(
            std::time::Duration::from_secs(10),
            transport.run_loop("ws-1", "m-1", E2eeRpcLiveMode::Sse, handler, cancel),
        )
        .await
        .expect("SSE loop should keep cursor when HEAD confirms follower lag")
        .unwrap();

        assert_eq!(state.heads.load(Ordering::SeqCst), 1);
        assert_eq!(state.puts.load(Ordering::SeqCst), 1);
        assert_eq!(
            *state.seen_offsets.lock(),
            vec!["-1", "00000000000000000500", "00000000000000000500"]
        );
        assert_eq!(*handler_impl.seen_ids.lock(), vec![envelope_id]);

        server.abort();
    }

    #[tokio::test]
    async fn long_poll_recreated_stream_204_resets_cursor_via_head_and_resumes() {
        use axum::Router;
        use axum::extract::{Query, State};
        use axum::http::header;
        use axum::response::IntoResponse;
        use axum::routing::get;
        use std::collections::HashMap;
        use std::sync::atomic::{AtomicUsize, Ordering};

        #[derive(Default)]
        struct MockState {
            puts: AtomicUsize,
            gets: AtomicUsize,
            heads: AtomicUsize,
            seen_offsets: Mutex<Vec<String>>,
        }

        let state = Arc::new(MockState::default());
        let recovered_id = "33445566778899001122aabbccddeeff".to_string();
        let body_after = serde_json::json!([{
            "id": recovered_id,
            "frame": "cd".repeat(143),
        }])
        .to_string();

        let app = Router::new()
            .route(
                "/ds/lody-ec/{stream_id}",
                get({
                    let body_after = body_after.clone();
                    move |State(st): State<Arc<MockState>>,
                          Query(q): Query<HashMap<String, String>>| {
                        let body_after = body_after.clone();
                        async move {
                            let n = st.gets.fetch_add(1, Ordering::SeqCst);
                            st.seen_offsets
                                .lock()
                                .push(q.get("offset").cloned().unwrap_or_default());
                            match n {
                                0 => (
                                    StatusCode::OK,
                                    [
                                        (header::CONTENT_TYPE, "application/json"),
                                        (
                                            header::HeaderName::from_static("stream-next-offset"),
                                            "00000000000000000500",
                                        ),
                                    ],
                                    "[]".to_string(),
                                )
                                    .into_response(),
                                // Real rr long-poll returns 204 without Stream-Tail-Offset when offset > tail.
                                1 => (
                                    StatusCode::NO_CONTENT,
                                    [
                                        (
                                            header::HeaderName::from_static("stream-next-offset"),
                                            "00000000000000000500",
                                        ),
                                        (
                                            header::HeaderName::from_static("stream-up-to-date"),
                                            "true",
                                        ),
                                    ],
                                )
                                    .into_response(),
                                _ => (
                                    StatusCode::OK,
                                    [
                                        (header::CONTENT_TYPE, "application/json"),
                                        (
                                            header::HeaderName::from_static("stream-next-offset"),
                                            "00000000000000000060",
                                        ),
                                    ],
                                    body_after,
                                )
                                    .into_response(),
                            }
                        }
                    }
                })
                .head(|State(st): State<Arc<MockState>>| async move {
                    st.heads.fetch_add(1, Ordering::SeqCst);
                    (
                        StatusCode::OK,
                        [
                            (header::CONTENT_TYPE, "application/json"),
                            (
                                header::HeaderName::from_static("stream-next-offset"),
                                "00000000000000000060",
                            ),
                        ],
                    )
                        .into_response()
                })
                .put(|State(st): State<Arc<MockState>>| async move {
                    let n = st.puts.fetch_add(1, Ordering::SeqCst);
                    if n == 0 {
                        StatusCode::CREATED
                    } else {
                        StatusCode::OK
                    }
                }),
            )
            .with_state(Arc::clone(&state));

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            drop(axum::serve(listener, app).await);
        });

        let origin = format!("http://{addr}");
        let transport = E2eeStreamsRpcTransport::new(
            &BackendNetworkPolicy::default(),
            Arc::new(lody_ports::VirtualClock::new(1_700_000_000_000)),
            Arc::new(StaticTokenSource {
                token: LoroStreamsAuthToken {
                    token: "tok".to_string(),
                    gateway_base_url: origin,
                    shard_host_suffix: None,
                    route_candidates: Vec::new(),
                    expires_in_secs: 300,
                },
            }),
        )
        .unwrap();
        let handler_impl = Arc::new(RecordingHandler {
            seen_ids: Mutex::new(Vec::new()),
            cancel_after_id: None,
        });
        let handler: Arc<dyn E2eeRpcRequestHandler> = handler_impl.clone();

        assert_eq!(
            transport.poll_once("ws-1", "m-1", &handler).await.unwrap(),
            0
        );
        assert_eq!(
            transport.current_cursor("ws-1", "m-1"),
            "00000000000000000500"
        );
        assert_eq!(
            transport.poll_once("ws-1", "m-1", &handler).await.unwrap(),
            1
        );
        assert_eq!(
            transport.current_cursor("ws-1", "m-1"),
            "00000000000000000060"
        );
        assert_eq!(state.heads.load(Ordering::SeqCst), 1);
        assert_eq!(state.puts.load(Ordering::SeqCst), 2);
        assert_eq!(
            *state.seen_offsets.lock(),
            vec!["-1", "00000000000000000500", "-1"]
        );
        assert_eq!(*handler_impl.seen_ids.lock(), vec![recovered_id]);

        server.abort();
    }

    #[tokio::test]
    async fn sse_run_loop_repeated_head_401_terminates_with_auth_revoked() {
        use axum::Router;
        use axum::extract::State;
        use axum::http::header;
        use axum::response::IntoResponse;
        use axum::routing::get;
        use std::sync::atomic::{AtomicUsize, Ordering};

        #[derive(Default)]
        struct MockState {
            heads: AtomicUsize,
        }

        let state = Arc::new(MockState::default());
        let sse_empty =
            "event: control\ndata: {\"streamNextOffset\":\"00000000000000000500\",\"upToDate\":true}\n\n"
                .to_string();

        let app = Router::new()
            .route(
                "/ds/lody-ec/{stream_id}",
                get({
                    let sse_empty = sse_empty.clone();
                    move || {
                        let sse_empty = sse_empty.clone();
                        async move {
                            (
                                StatusCode::OK,
                                [(header::CONTENT_TYPE, "text/event-stream")],
                                sse_empty,
                            )
                                .into_response()
                        }
                    }
                })
                // Persistent 401 on linearizable HEAD must terminate on the second failure
                // instead of spinning forever refreshing tokens while SSE keeps returning 200.
                .head(|State(st): State<Arc<MockState>>| async move {
                    st.heads.fetch_add(1, Ordering::SeqCst);
                    StatusCode::UNAUTHORIZED
                })
                .put(|| async { StatusCode::CREATED }),
            )
            .with_state(Arc::clone(&state));

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            drop(axum::serve(listener, app).await);
        });

        let origin = format!("http://{addr}");
        let transport = Arc::new(
            E2eeStreamsRpcTransport::new(
                &BackendNetworkPolicy::default(),
                Arc::new(lody_ports::VirtualClock::new(1_700_000_000_000)),
                Arc::new(StaticTokenSource {
                    token: LoroStreamsAuthToken {
                        token: "tok".to_string(),
                        gateway_base_url: origin,
                        shard_host_suffix: None,
                        route_candidates: Vec::new(),
                        expires_in_secs: 300,
                    },
                }),
            )
            .unwrap(),
        );
        let cancel = CancellationToken::new();
        let handler: Arc<dyn E2eeRpcRequestHandler> = Arc::new(RecordingHandler {
            seen_ids: Mutex::new(Vec::new()),
            cancel_after_id: None,
        });

        let err = tokio::time::timeout(
            std::time::Duration::from_secs(10),
            transport.run_loop("ws-1", "m-1", E2eeRpcLiveMode::Sse, handler, cancel),
        )
        .await
        .expect("repeated 401 from SSE HEAD probe should terminate promptly")
        .expect_err("repeated 401 from SSE HEAD probe should fail with auth_revoked");

        assert!(
            err.disposition.is_auth_revoked(),
            "expected auth_revoked disposition, got: {err:?}"
        );
        assert_eq!(state.heads.load(Ordering::SeqCst), 2);

        server.abort();
    }

    #[tokio::test]
    async fn sse_run_loop_lagging_follower_stays_open_within_probe_cooldown() {
        use axum::Router;
        use axum::extract::{Query, State};
        use axum::http::header;
        use axum::response::IntoResponse;
        use axum::routing::get;
        use std::collections::HashMap;
        use std::sync::atomic::{AtomicUsize, Ordering};

        #[derive(Default)]
        struct MockState {
            gets: AtomicUsize,
            heads: AtomicUsize,
            seen_offsets: Mutex<Vec<String>>,
        }

        let state = Arc::new(MockState::default());
        let envelope_id = "44556677889900112233aabbccddeeff".to_string();
        let sse_initial =
            "event: control\ndata: {\"streamNextOffset\":\"00000000000000000500\",\"upToDate\":true}\n\n"
                .to_string();
        let sse_next = format!(
            "event: data\ndata: [{{\"id\":\"{envelope_id}\",\"frame\":\"{}\"}}]\n\nevent: control\ndata: {{\"streamNextOffset\":\"00000000000000000560\",\"upToDate\":true}}\n\n",
            "ab".repeat(143)
        );

        let app = Router::new()
            .route(
                "/ds/lody-ec/{stream_id}",
                get({
                    let sse_initial = sse_initial.clone();
                    let sse_next = sse_next.clone();
                    move |State(st): State<Arc<MockState>>,
                          Query(q): Query<HashMap<String, String>>| {
                        let sse_initial = sse_initial.clone();
                        let sse_next = sse_next.clone();
                        async move {
                            let n = st.gets.fetch_add(1, Ordering::SeqCst);
                            st.seen_offsets
                                .lock()
                                .push(q.get("offset").cloned().unwrap_or_default());
                            match n {
                                0 => (
                                    StatusCode::OK,
                                    [(header::CONTENT_TYPE, "text/event-stream")],
                                    sse_initial,
                                )
                                    .into_response(),
                                // First lagging-follower open triggers HEAD; HEAD confirms MatchesOrAhead.
                                1 => (
                                    StatusCode::OK,
                                    [
                                        (header::CONTENT_TYPE, "text/event-stream"),
                                        (
                                            header::HeaderName::from_static("stream-tail-offset"),
                                            "00000000000000000060",
                                        ),
                                    ],
                                    "event: control\ndata: {\"streamNextOffset\":\"00000000000000000500\",\"upToDate\":true}\n\n"
                                        .to_string(),
                                )
                                    .into_response(),
                                // Reconnect within the 5s cooldown still reports lagging tail, yet must stay
                                // open and deliver data instead of cancelling and re-probing HEAD.
                                _ => (
                                    StatusCode::OK,
                                    [
                                        (header::CONTENT_TYPE, "text/event-stream"),
                                        (
                                            header::HeaderName::from_static("stream-tail-offset"),
                                            "00000000000000000060",
                                        ),
                                    ],
                                    sse_next,
                                )
                                    .into_response(),
                            }
                        }
                    }
                })
                .head(|State(st): State<Arc<MockState>>| async move {
                    st.heads.fetch_add(1, Ordering::SeqCst);
                    (
                        StatusCode::OK,
                        [
                            (header::CONTENT_TYPE, "application/json"),
                            (
                                header::HeaderName::from_static("stream-next-offset"),
                                "00000000000000000500",
                            ),
                        ],
                    )
                        .into_response()
                })
                .put(|| async { StatusCode::CREATED }),
            )
            .with_state(Arc::clone(&state));

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            drop(axum::serve(listener, app).await);
        });

        let origin = format!("http://{addr}");
        let transport = Arc::new(
            E2eeStreamsRpcTransport::new(
                &BackendNetworkPolicy::default(),
                Arc::new(lody_ports::VirtualClock::new(1_700_000_000_000)),
                Arc::new(StaticTokenSource {
                    token: LoroStreamsAuthToken {
                        token: "tok".to_string(),
                        gateway_base_url: origin,
                        shard_host_suffix: None,
                        route_candidates: Vec::new(),
                        expires_in_secs: 300,
                    },
                }),
            )
            .unwrap(),
        );
        let cancel = CancellationToken::new();
        let handler_impl = Arc::new(RecordingHandler {
            seen_ids: Mutex::new(Vec::new()),
            cancel_after_id: Some((envelope_id.clone(), cancel.clone())),
        });
        let handler: Arc<dyn E2eeRpcRequestHandler> = handler_impl.clone();

        tokio::time::timeout(
            std::time::Duration::from_secs(10),
            transport.run_loop("ws-1", "m-1", E2eeRpcLiveMode::Sse, handler, cancel),
        )
        .await
        .expect("lagging follower SSE should stay open within probe cooldown")
        .unwrap();

        assert_eq!(state.heads.load(Ordering::SeqCst), 1);
        assert_eq!(
            *state.seen_offsets.lock(),
            vec!["-1", "00000000000000000500", "00000000000000000500"]
        );
        assert_eq!(*handler_impl.seen_ids.lock(), vec![envelope_id]);

        server.abort();
    }
}
