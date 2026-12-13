use crate::cloud_link::{StreamBackoff, WorkspaceCloudLink, WorkspaceTokenRefresher};
use crate::convex_client::{ConvexAsyncClient, LoroStreamsAuthToken, build_async_http_client};
use crate::loro_streams::{
    SseOutcome, StreamsHttpClient, decode_items, durable_stream_url, parse_multipart_parts,
};
use crate::{classify_http_status_error, classify_transport_error, parse_retry_after_ms};
use lody_ports::{
    BackendNetworkPolicy, ClockPort, DataPlanePushSink, DataPlaneRoom, DataPlaneSyncPort,
    ErrorDisposition, PortError, PortErrorKind, PortResult, RoomChangedNotifier, WorkspaceId,
    encode_uri_component,
};
use parking_lot::Mutex;
use reqwest::StatusCode;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

pub const ROOST_INBOUND_OFFSET_INDEX_TABLE: &str = "lody_streams_explicit_cursor_v1";
pub const ROOST_OUTBOUND_CURSOR_INDEX_TABLE: &str = "lody_roost_outbound_cursor_v1";
pub const ROOST_OUTBOUND_BATCH_MAX_BYTES: usize = 256 * 1024;
const ROOST_HISTORY_BUCKET_ID: &str = "lody";
const MAX_ROOST_STREAM_ID_BYTES: usize = 512;
const MAX_ROOST_SPACE_ID_BYTES: usize = 128;
const MAX_CAS_RETRIES: usize = 4;

fn is_valid_space_component(value: &str) -> bool {
    let bytes = value.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= MAX_ROOST_SPACE_ID_BYTES
        && bytes[0] != b'_'
        && bytes
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || *b == b'-' || *b == b'_')
}

fn is_valid_session_component(value: &str) -> bool {
    !value.is_empty()
        && !value.contains(':')
        && !value.contains('/')
        && !value.contains('\\')
        && !value.contains('\0')
        && !value.contains("..")
}

/// Validates and formats `{workspace_id}:sh:{session_id}` per Loro Streams UserSpace rules.
pub fn roost_history_stream_id(workspace_id: &str, session_id: &str) -> PortResult<String> {
    if !is_valid_space_component(workspace_id) {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "invalid workspace id for roost history stream",
        ));
    }
    if !is_valid_session_component(session_id) {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "invalid session id for roost history stream",
        ));
    }
    let stream_id = format!("{workspace_id}:sh:{session_id}");
    if stream_id.len() > MAX_ROOST_STREAM_ID_BYTES {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "roost history stream id exceeds max byte length",
        ));
    }
    Ok(stream_id)
}

/// Returns `/ds/lody/{workspace_id}:sh:{session_id}` under `gateway_base_url`.
pub fn roost_history_stream_url(
    gateway_base_url: &str,
    workspace_id: &str,
    session_id: &str,
) -> PortResult<String> {
    let stream_id = roost_history_stream_id(workspace_id, session_id)?;
    Ok(durable_stream_url(gateway_base_url, &stream_id))
}

fn cursor_digest_key(domain: &str, stream_id: &str) -> [u8; 16] {
    let input = format!("{domain}\0{ROOST_HISTORY_BUCKET_ID}\0{stream_id}");
    let digest = Sha256::digest(input.as_bytes());
    let mut key = [0u8; 16];
    key.copy_from_slice(&digest[..16]);
    key
}

fn header_str<'a>(headers: &'a reqwest::header::HeaderMap, name: &str) -> Option<&'a str> {
    let val = headers.get(name)?;
    match val.to_str() {
        Ok(text) => Some(text),
        Err(_) => None,
    }
}

/// Index key matching upstream `lody_streams_explicit_cursor_v1` in `loro-repo-engine`.
pub fn roost_inbound_offset_key(stream_id: &str) -> [u8; 16] {
    cursor_digest_key("lody-streams-explicit-v1", stream_id)
}

/// Index key storing the latest acknowledged local Roost event cursor pushed to cloud.
pub fn roost_outbound_cursor_key(stream_id: &str) -> [u8; 16] {
    cursor_digest_key("lody-roost-outbound-v1", stream_id)
}

struct ConvexTokenRefresher {
    convex: Arc<ConvexAsyncClient>,
    machine_id: String,
}

#[async_trait::async_trait]
impl WorkspaceTokenRefresher for ConvexTokenRefresher {
    async fn fetch_workspace_token(&self, workspace_id: &str) -> PortResult<LoroStreamsAuthToken> {
        self.convex
            .fetch_loro_streams_token(workspace_id, &self.machine_id)
            .await
    }
}

struct RoostSessionEntry {
    stream_id: String,
    stream_url: Mutex<String>,
    sse_started: AtomicBool,
    dirty: AtomicBool,
    push_queued: AtomicBool,
    retry_scheduled: AtomicBool,
    lock: Arc<tokio::sync::Mutex<()>>,
}

struct RoostPushRetryGuard {
    entry: Arc<RoostSessionEntry>,
}

impl Drop for RoostPushRetryGuard {
    fn drop(&mut self) {
        self.entry.retry_scheduled.store(false, Ordering::SeqCst);
    }
}

enum CatchupHttpPage {
    Data {
        items: Vec<Vec<u8>>,
        next_offset: String,
        up_to_date: bool,
    },
    NotFound,
    Gone,
}

/// Coordinates plaintext `{workspace_id}:sh:{session_id}` Loro Streams transport independently
/// from control-doc (`:s:`) synchronization.
pub struct RoostTransportCoordinator {
    sync_port: Arc<dyn DataPlaneSyncPort>,
    clock: Arc<dyn ClockPort>,
    room_changed_notifier: RoomChangedNotifier,
    local_push_sink: Arc<dyn DataPlanePushSink>,
    streams: StreamsHttpClient,
    catchup_http: reqwest::Client,
    refresher: Arc<ConvexTokenRefresher>,
    machine_id: String,
    sessions: Mutex<BTreeMap<(String, String), Arc<RoostSessionEntry>>>,
    pending_offline_sessions: Mutex<BTreeMap<String, BTreeSet<String>>>,
}

impl RoostTransportCoordinator {
    pub fn new(
        sync_port: Arc<dyn DataPlaneSyncPort>,
        clock: Arc<dyn ClockPort>,
        room_changed_notifier: RoomChangedNotifier,
        local_push_sink: Arc<dyn DataPlanePushSink>,
        streams: StreamsHttpClient,
        network: &BackendNetworkPolicy,
        convex: Arc<ConvexAsyncClient>,
        machine_id: String,
    ) -> PortResult<Self> {
        let catchup_http = build_async_http_client(network, Some(Duration::from_secs(20)))?;
        let refresher = Arc::new(ConvexTokenRefresher {
            convex,
            machine_id: machine_id.clone(),
        });
        Ok(Self {
            sync_port,
            clock,
            room_changed_notifier,
            local_push_sink,
            streams,
            catchup_http,
            refresher,
            machine_id,
            sessions: Mutex::new(BTreeMap::new()),
            pending_offline_sessions: Mutex::new(BTreeMap::new()),
        })
    }

    pub fn remove_workspace(&self, workspace_id: &str) {
        self.sessions.lock().retain(|(ws, _), _| ws != workspace_id);
        self.pending_offline_sessions.lock().remove(workspace_id);
    }

    fn queue_offline_session(&self, workspace_id: &str, session_id: &str) {
        self.pending_offline_sessions
            .lock()
            .entry(workspace_id.to_string())
            .or_default()
            .insert(session_id.to_string());
    }

    fn take_offline_sessions(&self, workspace_id: &str) -> Vec<String> {
        self.pending_offline_sessions
            .lock()
            .remove(workspace_id)
            .map(|set| set.into_iter().collect())
            .unwrap_or_default()
    }

    fn get_or_register_entry(
        &self,
        workspace_id: &str,
        session_id: &str,
        gateway_base_url: &str,
    ) -> PortResult<Arc<RoostSessionEntry>> {
        let stream_id = roost_history_stream_id(workspace_id, session_id)?;
        let url = durable_stream_url(gateway_base_url, &stream_id);
        let key = (workspace_id.to_string(), session_id.to_string());
        let mut guard = self.sessions.lock();
        if let Some(existing) = guard.get(&key) {
            *existing.stream_url.lock() = url;
            return Ok(Arc::clone(existing));
        }
        let entry = Arc::new(RoostSessionEntry {
            stream_id,
            stream_url: Mutex::new(url),
            sse_started: AtomicBool::new(false),
            dirty: AtomicBool::new(false),
            push_queued: AtomicBool::new(false),
            retry_scheduled: AtomicBool::new(false),
            lock: Arc::new(tokio::sync::Mutex::new(())),
        });
        guard.insert(key, Arc::clone(&entry));
        Ok(entry)
    }

    async fn is_plaintext_allowed(&self, workspace_id: &str) -> PortResult<bool> {
        let sync_port = Arc::clone(&self.sync_port);
        let ws = WorkspaceId(workspace_id.to_string());
        tokio::task::spawn_blocking(move || sync_port.roost_is_plaintext_sync_allowed(&ws))
            .await
            .map_err(|err| {
                PortError::new(PortErrorKind::Internal, format!("spawn_blocking: {err}"))
            })?
    }

    async fn read_inbound_offset(
        &self,
        workspace_id: &str,
        session_id: &str,
        stream_id: &str,
    ) -> PortResult<String> {
        let sync_port = Arc::clone(&self.sync_port);
        let ws = WorkspaceId(workspace_id.to_string());
        let sid = session_id.to_string();
        let key = roost_inbound_offset_key(stream_id);
        let bytes = tokio::task::spawn_blocking(move || {
            sync_port.roost_read_sync_index(&ws, &sid, ROOST_INBOUND_OFFSET_INDEX_TABLE, &key)
        })
        .await
        .map_err(|err| {
            PortError::new(PortErrorKind::Internal, format!("spawn_blocking: {err}"))
        })??;
        let Some(raw) = bytes else {
            return Ok("-1".to_string());
        };
        let text = String::from_utf8(raw).map_err(|err| {
            PortError::new(
                PortErrorKind::Internal,
                format!("corrupt roost inbound offset utf8: {err}"),
            )
        })?;
        if text.trim().is_empty() {
            Ok("-1".to_string())
        } else {
            Ok(text)
        }
    }

    async fn persist_index_value(
        &self,
        workspace_id: &str,
        session_id: &str,
        table: &str,
        key: [u8; 16],
        new_value: Vec<u8>,
    ) -> PortResult<()> {
        let sync_port = Arc::clone(&self.sync_port);
        let ws = WorkspaceId(workspace_id.to_string());
        let sid = session_id.to_string();
        let table_owned = table.to_string();
        tokio::task::spawn_blocking(move || {
            for _attempt in 0..MAX_CAS_RETRIES {
                let current = sync_port.roost_read_sync_index(&ws, &sid, &table_owned, &key)?;
                if current.as_deref() == Some(new_value.as_slice()) {
                    return Ok(());
                }
                if sync_port.roost_cas_sync_index(
                    &ws,
                    &sid,
                    &table_owned,
                    &key,
                    current.as_deref(),
                    &new_value,
                )? {
                    return Ok(());
                }
            }
            Err(PortError::retryable(
                "roost cursor CAS contention exhausted retries",
                None,
            ))
        })
        .await
        .map_err(|err| PortError::new(PortErrorKind::Internal, format!("spawn_blocking: {err}")))?
    }

    async fn read_outbound_cursor(
        &self,
        workspace_id: &str,
        session_id: &str,
        stream_id: &str,
    ) -> PortResult<u64> {
        let sync_port = Arc::clone(&self.sync_port);
        let ws = WorkspaceId(workspace_id.to_string());
        let sid = session_id.to_string();
        let key = roost_outbound_cursor_key(stream_id);
        let bytes = tokio::task::spawn_blocking(move || {
            sync_port.roost_read_sync_index(&ws, &sid, ROOST_OUTBOUND_CURSOR_INDEX_TABLE, &key)
        })
        .await
        .map_err(|err| {
            PortError::new(PortErrorKind::Internal, format!("spawn_blocking: {err}"))
        })??;
        let Some(raw) = bytes else {
            return Ok(0);
        };
        let text = String::from_utf8(raw).map_err(|err| {
            PortError::new(
                PortErrorKind::Internal,
                format!("corrupt roost outbound cursor utf8: {err}"),
            )
        })?;
        text.trim().parse::<u64>().map_err(|err| {
            PortError::new(
                PortErrorKind::Internal,
                format!("corrupt roost outbound cursor u64: {err}"),
            )
        })
    }

    fn emit_session_changed(&self, workspace_id: &str, session_id: &str) {
        let room = DataPlaneRoom::RoostStream {
            session_id: session_id.to_string(),
        };
        self.local_push_sink
            .notify_room_updated(workspace_id, room.clone());
        (self.room_changed_notifier)(&WorkspaceId(workspace_id.to_string()), &room);
    }

    async fn import_frames_and_notify(
        &self,
        workspace_id: &str,
        session_id: &str,
        frames: Vec<Vec<u8>>,
    ) -> PortResult<()> {
        if frames.is_empty() {
            return Ok(());
        }
        let sync_port = Arc::clone(&self.sync_port);
        let ws = WorkspaceId(workspace_id.to_string());
        let sid = session_id.to_string();
        let outcome = tokio::task::spawn_blocking(move || {
            sync_port.roost_import_remote_frames(&ws, &sid, &frames)
        })
        .await
        .map_err(|err| {
            PortError::new(PortErrorKind::Internal, format!("spawn_blocking: {err}"))
        })??;
        if outcome.remote_changes_applied {
            self.emit_session_changed(workspace_id, session_id);
        }
        Ok(())
    }

    async fn append_items_with_auth_retry(
        &self,
        link: &WorkspaceCloudLink,
        stream_url: &str,
        items: &[Vec<u8>],
    ) -> PortResult<()> {
        if items.is_empty() {
            return Ok(());
        }
        let mut snap = link
            .auth
            .current_or_proactive_refresh(self.refresher.as_ref())
            .await?;
        for _attempt in 0..3 {
            match self
                .streams
                .append_items(stream_url, snap.token.expose_secret(), items)
                .await
            {
                Ok(()) => {
                    link.auth.mark_auth_healthy(snap.generation);
                    return Ok(());
                }
                Err(err) if err.kind == PortErrorKind::Unauthorized => {
                    snap = link
                        .auth
                        .on_gateway_unauthorized(
                            snap.generation,
                            &err.message,
                            self.refresher.as_ref(),
                        )
                        .await?;
                }
                Err(err) => return Err(err),
            }
        }
        Err(PortError::retryable(
            "roost stream append_items exhausted auth retries",
            None,
        ))
    }

    async fn ensure_stream_with_auth_retry(
        &self,
        link: &WorkspaceCloudLink,
        stream_url: &str,
    ) -> PortResult<()> {
        let mut snap = link
            .auth
            .current_or_proactive_refresh(self.refresher.as_ref())
            .await?;
        for _attempt in 0..3 {
            match self
                .streams
                .ensure_stream(stream_url, snap.token.expose_secret())
                .await
            {
                Ok(()) => {
                    link.auth.mark_auth_healthy(snap.generation);
                    return Ok(());
                }
                Err(err) if err.kind == PortErrorKind::Unauthorized => {
                    snap = link
                        .auth
                        .on_gateway_unauthorized(
                            snap.generation,
                            &err.message,
                            self.refresher.as_ref(),
                        )
                        .await?;
                }
                Err(err) => return Err(err),
            }
        }
        Err(PortError::retryable(
            "roost stream ensure_stream exhausted auth retries",
            None,
        ))
    }

    async fn fetch_catchup_page_with_auth(
        &self,
        link: &WorkspaceCloudLink,
        stream_url: &str,
        offset: &str,
    ) -> PortResult<CatchupHttpPage> {
        let url = format!("{stream_url}?offset={}", encode_uri_component(offset));
        let mut snap = link
            .auth
            .current_or_proactive_refresh(self.refresher.as_ref())
            .await?;
        for _attempt in 0..3 {
            let resp = self
                .catchup_http
                .get(&url)
                .bearer_auth(snap.token.expose_secret())
                .send()
                .await
                .map_err(|err| classify_transport_error("roost stream GET failed", err))?;
            let status = resp.status();
            if status == StatusCode::UNAUTHORIZED {
                snap = link
                    .auth
                    .on_gateway_unauthorized(
                        snap.generation,
                        "roost stream GET HTTP 401",
                        self.refresher.as_ref(),
                    )
                    .await?;
                continue;
            }
            if status == StatusCode::NOT_FOUND {
                link.auth.mark_auth_healthy(snap.generation);
                return Ok(CatchupHttpPage::NotFound);
            }
            if status == StatusCode::GONE {
                link.auth.mark_auth_healthy(snap.generation);
                return Ok(CatchupHttpPage::Gone);
            }
            if status != StatusCode::OK && status != StatusCode::NO_CONTENT {
                let retry_after = parse_retry_after_ms(resp.headers());
                return Err(classify_http_status_error(
                    "roost stream GET",
                    status,
                    "",
                    retry_after,
                ));
            }
            link.auth.mark_auth_healthy(snap.generation);
            let next_offset = header_str(resp.headers(), "Stream-Next-Offset")
                .map(ToOwned::to_owned)
                .unwrap_or_else(|| offset.to_string());
            let up_to_date = header_str(resp.headers(), "Stream-Up-To-Date")
                .is_some_and(|v| v.eq_ignore_ascii_case("true"))
                || status == StatusCode::NO_CONTENT;
            let content_type = header_str(resp.headers(), reqwest::header::CONTENT_TYPE.as_str())
                .map(ToOwned::to_owned)
                .unwrap_or_default();
            let body = resp
                .bytes()
                .await
                .map_err(|err| classify_transport_error("roost stream GET body failed", err))?
                .to_vec();
            if status == StatusCode::NO_CONTENT || body.is_empty() {
                return Ok(CatchupHttpPage::Data {
                    items: Vec::new(),
                    next_offset,
                    up_to_date: true,
                });
            }
            let items = if content_type.to_ascii_lowercase().contains("multipart/") {
                let mut out = Vec::new();
                for part in parse_multipart_parts(&content_type, &body) {
                    out.extend(decode_items(&part));
                }
                out
            } else {
                decode_items(&body)
            };
            return Ok(CatchupHttpPage::Data {
                items,
                next_offset,
                up_to_date,
            });
        }
        Err(PortError::retryable(
            "roost stream GET exhausted auth retries",
            None,
        ))
    }

    async fn catchup_session_locked(
        &self,
        workspace_id: &str,
        session_id: &str,
        entry: &RoostSessionEntry,
        link: &WorkspaceCloudLink,
    ) -> PortResult<String> {
        if !self.is_plaintext_allowed(workspace_id).await? {
            return Err(PortError::capability_unavailable(
                "plaintext roost stream sync is disabled for encrypted workspaces",
            ));
        }
        let stream_url = entry.stream_url.lock().clone();
        let mut offset = self
            .read_inbound_offset(workspace_id, session_id, &entry.stream_id)
            .await?;
        let mut reset_used = false;
        loop {
            if link.cancel.is_cancelled() || link.auth.is_revoked() {
                return Ok(offset);
            }
            match self
                .fetch_catchup_page_with_auth(link, &stream_url, &offset)
                .await?
            {
                CatchupHttpPage::NotFound => {
                    self.ensure_stream_with_auth_retry(link, &stream_url)
                        .await?;
                    offset = "-1".to_string();
                    self.persist_index_value(
                        workspace_id,
                        session_id,
                        ROOST_INBOUND_OFFSET_INDEX_TABLE,
                        roost_inbound_offset_key(&entry.stream_id),
                        offset.as_bytes().to_vec(),
                    )
                    .await?;
                    return Ok(offset);
                }
                CatchupHttpPage::Gone => {
                    if reset_used {
                        return Err(PortError::retryable(
                            "roost stream catchup returned repeated 410 Gone",
                            None,
                        ));
                    }
                    reset_used = true;
                    offset = "-1".to_string();
                    self.persist_index_value(
                        workspace_id,
                        session_id,
                        ROOST_INBOUND_OFFSET_INDEX_TABLE,
                        roost_inbound_offset_key(&entry.stream_id),
                        offset.as_bytes().to_vec(),
                    )
                    .await?;
                }
                CatchupHttpPage::Data {
                    items,
                    next_offset,
                    up_to_date,
                } => {
                    if !items.is_empty() {
                        self.import_frames_and_notify(workspace_id, session_id, items)
                            .await?;
                    }
                    let offset_changed = next_offset != offset;
                    if offset_changed {
                        self.persist_index_value(
                            workspace_id,
                            session_id,
                            ROOST_INBOUND_OFFSET_INDEX_TABLE,
                            roost_inbound_offset_key(&entry.stream_id),
                            next_offset.as_bytes().to_vec(),
                        )
                        .await?;
                        offset = next_offset;
                    }
                    if up_to_date || !offset_changed {
                        return Ok(offset);
                    }
                }
            }
        }
    }

    async fn push_session_locked(
        &self,
        workspace_id: &str,
        session_id: &str,
        entry: &RoostSessionEntry,
        link: &WorkspaceCloudLink,
    ) -> PortResult<()> {
        if !self.is_plaintext_allowed(workspace_id).await? {
            entry.dirty.store(false, Ordering::SeqCst);
            return Ok(());
        }
        entry.dirty.store(false, Ordering::SeqCst);
        let stream_url = entry.stream_url.lock().clone();
        let mut cursor = self
            .read_outbound_cursor(workspace_id, session_id, &entry.stream_id)
            .await?;

        loop {
            if link.cancel.is_cancelled() || link.auth.is_revoked() {
                entry.dirty.store(true, Ordering::SeqCst);
                return Ok(());
            }
            let sync_port = Arc::clone(&self.sync_port);
            let ws = WorkspaceId(workspace_id.to_string());
            let sid = session_id.to_string();
            let batch_res = tokio::task::spawn_blocking(move || {
                sync_port.roost_export_local_frames(
                    &ws,
                    &sid,
                    cursor,
                    ROOST_OUTBOUND_BATCH_MAX_BYTES,
                )
            })
            .await
            .map_err(|err| {
                PortError::new(PortErrorKind::Internal, format!("spawn_blocking: {err}"))
            })?;
            let batch = match batch_res {
                Ok(b) => b,
                Err(err) => {
                    entry.dirty.store(true, Ordering::SeqCst);
                    return Err(err);
                }
            };
            if !batch.frames.is_empty()
                && let Err(err) = self
                    .append_items_with_auth_retry(link, &stream_url, &batch.frames)
                    .await
            {
                entry.dirty.store(true, Ordering::SeqCst);
                return Err(err);
            }
            if batch.next_cursor > cursor {
                if let Err(err) = self
                    .persist_index_value(
                        workspace_id,
                        session_id,
                        ROOST_OUTBOUND_CURSOR_INDEX_TABLE,
                        roost_outbound_cursor_key(&entry.stream_id),
                        batch.next_cursor.to_string().into_bytes(),
                    )
                    .await
                {
                    entry.dirty.store(true, Ordering::SeqCst);
                    return Err(err);
                }
                cursor = batch.next_cursor;
            }
            if !batch.has_more {
                return Ok(());
            }
        }
    }

    fn maybe_schedule_push_retry(
        self: &Arc<Self>,
        workspace_id: String,
        session_id: String,
        entry: Arc<RoostSessionEntry>,
        link: Arc<WorkspaceCloudLink>,
        initial_err: &PortError,
    ) {
        if initial_err.disposition.is_auth_revoked()
            || initial_err.kind == PortErrorKind::Forbidden
            || initial_err.kind == PortErrorKind::CapabilityUnavailable
            || link.cancel.is_cancelled()
            || link.auth.is_revoked()
            || !entry.dirty.load(Ordering::SeqCst)
        {
            return;
        }
        if entry
            .retry_scheduled
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_err()
        {
            return;
        }
        let coord = Arc::clone(self);
        let entry_task = Arc::clone(&entry);
        let link_task = Arc::clone(&link);
        let mut last_retry_after = match initial_err.disposition {
            ErrorDisposition::Retryable { retry_after_ms } => retry_after_ms,
            _ => initial_err.retry_after_ms(),
        };
        link.spawn(async move {
            let _guard = RoostPushRetryGuard {
                entry: Arc::clone(&entry_task),
            };
            let mut backoff = StreamBackoff::new(StreamBackoff::seed_for(
                0x524F_4F53_5450_5553,
                &[&coord.machine_id, &workspace_id, &session_id],
            ));
            loop {
                if link_task.cancel.is_cancelled() || link_task.auth.is_revoked() {
                    return;
                }
                let now_mono = coord.clock.now_monotonic_ms().as_u64();
                let delay = backoff.on_connection_closed(None, now_mono, last_retry_after);
                if !delay.is_zero() {
                    tokio::select! {
                        _ = link_task.cancel.cancelled() => return,
                        _ = tokio::time::sleep(delay) => {}
                    }
                }
                if link_task.cancel.is_cancelled()
                    || link_task.auth.is_revoked()
                    || !entry_task.dirty.load(Ordering::SeqCst)
                {
                    return;
                }
                let res = {
                    let _lock = entry_task.lock.lock().await;
                    coord
                        .push_session_locked(&workspace_id, &session_id, &entry_task, &link_task)
                        .await
                };
                match res {
                    Ok(()) => {
                        if !entry_task.dirty.load(Ordering::SeqCst) {
                            return;
                        }
                        last_retry_after = None;
                    }
                    Err(err)
                        if err.disposition.is_auth_revoked()
                            || err.kind == PortErrorKind::Forbidden
                            || err.kind == PortErrorKind::CapabilityUnavailable =>
                    {
                        return;
                    }
                    Err(err) => {
                        last_retry_after = match err.disposition {
                            ErrorDisposition::Retryable { retry_after_ms } => retry_after_ms,
                            _ => err.retry_after_ms(),
                        };
                    }
                }
            }
        });
    }

    async fn flush_session_push(
        self: &Arc<Self>,
        workspace_id: &str,
        session_id: &str,
        entry: &Arc<RoostSessionEntry>,
        link: &Arc<WorkspaceCloudLink>,
        queued: bool,
    ) {
        let res = {
            let _guard = entry.lock.lock().await;
            if queued {
                entry.push_queued.store(false, Ordering::SeqCst);
                if !entry.dirty.load(Ordering::SeqCst) {
                    return;
                }
            }
            if link.cancel.is_cancelled() || link.auth.is_revoked() {
                return;
            }
            self.push_session_locked(workspace_id, session_id, entry, link)
                .await
        };
        if let Err(err) = res {
            self.maybe_schedule_push_retry(
                workspace_id.to_string(),
                session_id.to_string(),
                Arc::clone(entry),
                Arc::clone(link),
                &err,
            );
        }
    }

    pub fn notify_session_dirty(
        self: &Arc<Self>,
        workspace_id: &str,
        session_id: &str,
        link: Option<Arc<WorkspaceCloudLink>>,
    ) {
        let Some(link) = link else {
            self.queue_offline_session(workspace_id, session_id);
            return;
        };
        if link.cancel.is_cancelled() || link.auth.is_revoked() {
            self.queue_offline_session(workspace_id, session_id);
            return;
        }
        let Ok(snap) = link.auth.current() else {
            self.queue_offline_session(workspace_id, session_id);
            return;
        };
        let entry =
            match self.get_or_register_entry(workspace_id, session_id, &snap.gateway_base_url) {
                Ok(e) => e,
                Err(err) => {
                    lody_telemetry::tracing::warn!(
                        workspace_id = workspace_id,
                        session_id = session_id,
                        error = %err,
                        "ignoring invalid roost session stream id"
                    );
                    return;
                }
            };
        self.ensure_sse_loop_started(
            Arc::clone(&link),
            session_id.to_string(),
            Arc::clone(&entry),
        );
        entry.dirty.store(true, Ordering::SeqCst);
        if entry.push_queued.swap(true, Ordering::SeqCst) {
            return;
        }
        let coord = Arc::clone(self);
        let ws = workspace_id.to_string();
        let sid = session_id.to_string();
        link.spawn(async move {
            coord
                .flush_session_push(&ws, &sid, &entry, &link, true)
                .await;
        });
    }

    pub async fn push_session_now(
        self: &Arc<Self>,
        workspace_id: &str,
        session_id: &str,
        link: Option<Arc<WorkspaceCloudLink>>,
    ) {
        let Some(link) = link else {
            self.queue_offline_session(workspace_id, session_id);
            return;
        };
        if link.cancel.is_cancelled() || link.auth.is_revoked() {
            return;
        }
        let Ok(snap) = link.auth.current() else {
            return;
        };
        let Ok(entry) =
            self.get_or_register_entry(workspace_id, session_id, &snap.gateway_base_url)
        else {
            return;
        };
        self.ensure_sse_loop_started(
            Arc::clone(&link),
            session_id.to_string(),
            Arc::clone(&entry),
        );
        entry.dirty.store(true, Ordering::SeqCst);
        self.flush_session_push(workspace_id, session_id, &entry, &link, false)
            .await;
    }

    pub fn ensure_session_synced(
        self: &Arc<Self>,
        link: Arc<WorkspaceCloudLink>,
        gateway_base_url: &str,
        session_id: String,
    ) {
        let workspace_id = link.workspace_id.clone();
        let entry = match self.get_or_register_entry(&workspace_id, &session_id, gateway_base_url) {
            Ok(e) => e,
            Err(err) => {
                lody_telemetry::tracing::warn!(
                    workspace_id = %workspace_id,
                    session_id = %session_id,
                    error = %err,
                    "refusing invalid roost history stream route"
                );
                return;
            }
        };
        self.ensure_sse_loop_started(link, session_id, entry);
    }

    pub fn flush_offline_workspace(self: &Arc<Self>, link: Arc<WorkspaceCloudLink>) {
        let ws = link.workspace_id.clone();
        let sessions = self.take_offline_sessions(&ws);
        for sid in sessions {
            self.notify_session_dirty(&ws, &sid, Some(Arc::clone(&link)));
        }
    }

    fn ensure_sse_loop_started(
        self: &Arc<Self>,
        link: Arc<WorkspaceCloudLink>,
        session_id: String,
        entry: Arc<RoostSessionEntry>,
    ) {
        if entry
            .sse_started
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_err()
        {
            return;
        }
        let coord = Arc::clone(self);
        let spawn_link = Arc::clone(&link);
        spawn_link.spawn(async move {
            let ws = link.workspace_id.clone();
            let mut backoff = StreamBackoff::new(StreamBackoff::seed_for(
                0x524F_4F53_5453_5345,
                &[&coord.machine_id, &ws, &session_id],
            ));

            let mut offset = loop {
                if link.cancel.is_cancelled() || link.auth.is_revoked() {
                    return;
                }
                match coord.is_plaintext_allowed(&ws).await {
                    Ok(true) => {}
                    Ok(false) => {
                        lody_telemetry::tracing::info!(
                            workspace_id = %ws,
                            session_id = %session_id,
                            "plaintext roost stream sync disabled for encrypted workspace"
                        );
                        return;
                    }
                    Err(err) => {
                        lody_telemetry::tracing::debug!(
                            workspace_id = %ws,
                            session_id = %session_id,
                            error = %err,
                            "roost plaintext policy check failed"
                        );
                        return;
                    }
                }
                let catchup_res = {
                    let _guard = entry.lock.lock().await;
                    coord
                        .catchup_session_locked(&ws, &session_id, &entry, &link)
                        .await
                };
                match catchup_res {
                    Ok(off) => {
                        let push_res = {
                            let _guard = entry.lock.lock().await;
                            coord
                                .push_session_locked(&ws, &session_id, &entry, &link)
                                .await
                        };
                        if let Err(err) = push_res {
                            coord.maybe_schedule_push_retry(
                                ws.clone(),
                                session_id.clone(),
                                Arc::clone(&entry),
                                Arc::clone(&link),
                                &err,
                            );
                        }
                        break off;
                    }
                    Err(err)
                        if err.disposition.is_auth_revoked()
                            || err.kind == PortErrorKind::Forbidden
                            || err.kind == PortErrorKind::CapabilityUnavailable =>
                    {
                        return;
                    }
                    Err(err) => {
                        let retry_after = match err.disposition {
                            ErrorDisposition::Retryable { retry_after_ms } => retry_after_ms,
                            _ => err.retry_after_ms(),
                        };
                        let now_mono = coord.clock.now_monotonic_ms().as_u64();
                        let delay = backoff.on_connection_closed(None, now_mono, retry_after);
                        tokio::select! {
                            _ = link.cancel.cancelled() => return,
                            _ = tokio::time::sleep(delay) => {}
                        }
                    }
                }
            };

            backoff = StreamBackoff::new(StreamBackoff::seed_for(
                0x524F_4F53_5453_5345,
                &[&coord.machine_id, &ws, &session_id],
            ));

            loop {
                if link.cancel.is_cancelled() || link.auth.is_revoked() {
                    return;
                }
                match coord.is_plaintext_allowed(&ws).await {
                    Ok(true) => {}
                    Ok(false) | Err(_) => return,
                }
                let snap = match link
                    .auth
                    .current_or_proactive_refresh(coord.refresher.as_ref())
                    .await
                {
                    Ok(s) => s,
                    Err(err) if err.disposition.is_auth_revoked() => return,
                    Err(err) => {
                        let retry_after = match err.disposition {
                            ErrorDisposition::Retryable { retry_after_ms } => retry_after_ms,
                            _ => None,
                        };
                        let now_mono = coord.clock.now_monotonic_ms().as_u64();
                        let delay = backoff.on_connection_closed(None, now_mono, retry_after);
                        tokio::select! {
                            _ = link.cancel.cancelled() => return,
                            _ = tokio::time::sleep(delay) => {}
                        }
                        continue;
                    }
                };

                let stream_url = entry.stream_url.lock().clone();
                let sse_url = format!(
                    "{stream_url}?live=sse&offset={}",
                    encode_uri_component(&offset)
                );
                let next_offset_holder = Arc::new(Mutex::new(offset.clone()));
                let established_at = Mutex::new(None::<u64>);
                let import_failed = Arc::new(AtomicBool::new(false));
                let est_ref = &established_at;
                let clock_open = Arc::clone(&coord.clock);
                let auth_open = Arc::clone(&link.auth);
                let used_gen = snap.generation;

                let offset_cb = Arc::clone(&next_offset_holder);
                let coord_cb = Arc::clone(&coord);
                let ws_cb = ws.clone();
                let sid_cb = session_id.clone();
                let entry_cb = Arc::clone(&entry);
                let import_failed_cb = Arc::clone(&import_failed);

                let res = coord
                    .streams
                    .open_crdt_sse_once(
                        &sse_url,
                        snap.token.expose_secret(),
                        &link.cancel,
                        move || {
                            auth_open.mark_auth_healthy(used_gen);
                            *est_ref.lock() = Some(clock_open.now_monotonic_ms().as_u64());
                        },
                        move |ev| {
                            let offset_cb = Arc::clone(&offset_cb);
                            let coord_cb = Arc::clone(&coord_cb);
                            let ws_cb = ws_cb.clone();
                            let sid_cb = sid_cb.clone();
                            let entry_cb = Arc::clone(&entry_cb);
                            let import_failed_cb = Arc::clone(&import_failed_cb);
                            async move {
                                if ev.event_type == "control" {
                                    if let Ok(val) = serde_json::from_str::<Value>(&ev.data)
                                        && let Some(next) =
                                            val.get("streamNextOffset").and_then(Value::as_str)
                                    {
                                        let changed = {
                                            let mut cur = offset_cb.lock();
                                            if *cur == next {
                                                false
                                            } else {
                                                *cur = next.to_string();
                                                true
                                            }
                                        };
                                        if changed {
                                            let _guard = entry_cb.lock.lock().await;
                                            coord_cb
                                                .persist_index_value(
                                                    &ws_cb,
                                                    &sid_cb,
                                                    ROOST_INBOUND_OFFSET_INDEX_TABLE,
                                                    roost_inbound_offset_key(&entry_cb.stream_id),
                                                    next.as_bytes().to_vec(),
                                                )
                                                .await?;
                                        }
                                    }
                                } else if ev.event_type == "data"
                                    && let Some(bytes) = ev.decode_base64()
                                    && !bytes.is_empty()
                                {
                                    let items = decode_items(&bytes);
                                    let import_res = {
                                        let _guard = entry_cb.lock.lock().await;
                                        coord_cb
                                            .import_frames_and_notify(&ws_cb, &sid_cb, items)
                                            .await
                                    };
                                    if let Err(err) = import_res {
                                        import_failed_cb.store(true, Ordering::SeqCst);
                                        return Err(err);
                                    }
                                }
                                Ok(())
                            }
                        },
                    )
                    .await;

                offset = next_offset_holder.lock().clone();
                if link.cancel.is_cancelled() {
                    return;
                }

                if matches!(res, Ok(SseOutcome::StreamGone)) {
                    let reset_res = {
                        let _guard = entry.lock.lock().await;
                        coord
                            .persist_index_value(
                                &ws,
                                &session_id,
                                ROOST_INBOUND_OFFSET_INDEX_TABLE,
                                roost_inbound_offset_key(&entry.stream_id),
                                b"-1".to_vec(),
                            )
                            .await
                    };
                    if let Err(err) = reset_res {
                        let now_mono = coord.clock.now_monotonic_ms().as_u64();
                        let delay =
                            backoff.on_connection_closed(None, now_mono, err.retry_after_ms());
                        tokio::select! {
                            _ = link.cancel.cancelled() => return,
                            _ = tokio::time::sleep(delay) => {}
                        }
                        continue;
                    }
                    let catchup_after_gone = {
                        let _guard = entry.lock.lock().await;
                        coord
                            .catchup_session_locked(&ws, &session_id, &entry, &link)
                            .await
                    };
                    match catchup_after_gone {
                        Ok(new_offset) => {
                            offset = new_offset;
                            backoff = StreamBackoff::new(StreamBackoff::seed_for(
                                0x524F_4F53_5453_5345,
                                &[&coord.machine_id, &ws, &session_id],
                            ));
                            continue;
                        }
                        Err(err)
                            if err.disposition.is_auth_revoked()
                                || err.kind == PortErrorKind::Forbidden
                                || err.kind == PortErrorKind::CapabilityUnavailable =>
                        {
                            return;
                        }
                        Err(err) => {
                            let retry_after = match err.disposition {
                                ErrorDisposition::Retryable { retry_after_ms } => retry_after_ms,
                                _ => None,
                            };
                            let now_mono = coord.clock.now_monotonic_ms().as_u64();
                            let delay = backoff.on_connection_closed(None, now_mono, retry_after);
                            if !delay.is_zero() {
                                tokio::select! {
                                    _ = link.cancel.cancelled() => return,
                                    _ = tokio::time::sleep(delay) => {}
                                }
                            }
                            continue;
                        }
                    }
                }

                let est = if import_failed.load(Ordering::SeqCst) {
                    None
                } else {
                    *established_at.lock()
                };
                let now_mono = coord.clock.now_monotonic_ms().as_u64();
                let reconnect_delay = match res {
                    Ok(_) => backoff.on_connection_closed(est, now_mono, None),
                    Err(err)
                        if err.kind == PortErrorKind::Forbidden
                            || err.kind == PortErrorKind::CapabilityUnavailable =>
                    {
                        return;
                    }
                    Err(err) if err.kind == PortErrorKind::Unauthorized => {
                        match link
                            .auth
                            .on_gateway_unauthorized(
                                snap.generation,
                                &err.message,
                                coord.refresher.as_ref(),
                            )
                            .await
                        {
                            Ok(_) => Duration::ZERO,
                            Err(auth_err) if auth_err.disposition.is_auth_revoked() => return,
                            Err(_) => backoff.on_connection_closed(est, now_mono, None),
                        }
                    }
                    Err(err) => {
                        let retry_after = match err.disposition {
                            ErrorDisposition::Retryable { retry_after_ms } => retry_after_ms,
                            _ => None,
                        };
                        backoff.on_connection_closed(est, now_mono, retry_after)
                    }
                };
                if !reconnect_delay.is_zero() {
                    tokio::select! {
                        _ = link.cancel.cancelled() => return,
                        _ = tokio::time::sleep(reconnect_delay) => {}
                    }
                }
            }
        });
    }
}
