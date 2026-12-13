use crate::cloud_link::{StreamBackoff, WorkspaceCloudLink, WorkspaceTokenRefresher};
use crate::convex_client::{ConvexAsyncClient, LoroStreamsAuthToken, build_async_http_client};
use crate::loro_streams::{
    LORO_STREAMS_BUCKET_ID, SseOutcome, StreamsHttpClient, decode_items, parse_multipart_parts,
    session_history_stream_id, session_history_stream_url,
};
use crate::{classify_http_status_error, classify_transport_error, parse_retry_after_ms};
use lody_ports::{
    BackendNetworkPolicy, ClockPort, DataPlanePushSink, DataPlaneRoom, DataPlaneSyncPort,
    ErrorDisposition, PortError, PortErrorKind, PortResult, RoomChangedNotifier,
    RoostImportFramesOutcome, WorkspaceId, encode_uri_component,
};
use parking_lot::{Condvar, Mutex};
use reqwest::StatusCode;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::time::Duration;
use tokio::sync::{Notify, OwnedSemaphorePermit, Semaphore};
use tokio_util::sync::CancellationToken;

pub const ROOST_INBOUND_OFFSET_INDEX_TABLE: &str = "lody_streams_explicit_cursor_v1";
pub const ROOST_OUTBOUND_CURSOR_INDEX_TABLE: &str = "lody_roost_outbound_cursor_v1";
pub const ROOST_OUTBOUND_BATCH_MAX_BYTES: usize = 256 * 1024;
pub const DEFAULT_ROOST_IDLE_UNSUBSCRIBE_MS: u64 = 5 * 60 * 1000;
pub const DEFAULT_ROOST_MAX_RESIDENT_ROOMS: usize = 64;
pub const DEFAULT_ROOST_MAX_CONCURRENT_JOINS: usize = 4;
pub const DEFAULT_ROOST_MAX_HOLE_REPAIRS: u32 = 2;
const MAX_CAS_RETRIES: usize = 4;

/// Subscription bounding policy aligned with TS `apps/cli/src/session/roost-streams-sync.ts`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RoostSubscriptionPolicy {
    pub idle_unsubscribe_ms: u64,
    pub max_resident_rooms: usize,
    pub max_concurrent_joins: usize,
    pub max_hole_repairs: u32,
}

impl Default for RoostSubscriptionPolicy {
    fn default() -> Self {
        Self {
            idle_unsubscribe_ms: DEFAULT_ROOST_IDLE_UNSUBSCRIBE_MS,
            max_resident_rooms: DEFAULT_ROOST_MAX_RESIDENT_ROOMS,
            max_concurrent_joins: DEFAULT_ROOST_MAX_CONCURRENT_JOINS,
            max_hole_repairs: DEFAULT_ROOST_MAX_HOLE_REPAIRS,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RoostWatcherDemand {
    OwnerPending(bool),
    RetainObserver,
    ReleaseObserver,
    TransientRead { retain_ms: u64 },
    TransientLease { retain_ms: u64 },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RoostTransportStats {
    pub resident_watchers: usize,
    pub active_sse_connections: usize,
    pub hole_repairs_triggered: u64,
}

/// Validates and formats `{workspace_id}:sh:{session_id}` using A2's `session_history_stream_id`.
pub fn roost_history_stream_id(workspace_id: &str, session_id: &str) -> PortResult<String> {
    session_history_stream_id(workspace_id, session_id)
}

/// Returns `/ds/lody/{workspace_id}:sh:{session_id}` using A2's plaintext bucket URL helper.
pub fn roost_history_stream_url(
    gateway_base_url: &str,
    workspace_id: &str,
    session_id: &str,
) -> PortResult<String> {
    session_history_stream_url(
        gateway_base_url,
        LORO_STREAMS_BUCKET_ID,
        workspace_id,
        session_id,
    )
}

fn cursor_digest_key(domain: &str, stream_id: &str) -> [u8; 16] {
    let input = format!("{domain}\0{LORO_STREAMS_BUCKET_ID}\0{stream_id}");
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

struct RoostSessionState {
    stream_id: String,
    stream_url: Mutex<String>,
    dirty: AtomicBool,
    push_queued: AtomicBool,
    retry_scheduled: AtomicBool,
    lock: Arc<tokio::sync::Mutex<()>>,
}

struct RoostWatcher {
    cancel: CancellationToken,
    owner_pending: AtomicBool,
    local_observers: AtomicUsize,
    active_waiters: AtomicUsize,
    last_activity_mono_ms: AtomicU64,
    transient_until_mono_ms: Mutex<Option<u64>>,
    idle_wake: Arc<Notify>,
    boot_signal: Arc<(Mutex<Option<PortResult<()>>>, Condvar)>,
    sse_connected: AtomicBool,
}

impl RoostWatcher {
    fn is_pinned(&self) -> bool {
        self.owner_pending.load(Ordering::SeqCst)
            || self.local_observers.load(Ordering::SeqCst) > 0
            || self.active_waiters.load(Ordering::SeqCst) > 0
    }

    fn touch(&self, now_mono: u64, extend_idle_ms: Option<u64>) {
        self.last_activity_mono_ms.store(now_mono, Ordering::SeqCst);
        if let Some(idle_ms) = extend_idle_ms {
            let candidate = now_mono.saturating_add(idle_ms.max(1));
            let mut guard = self.transient_until_mono_ms.lock();
            if guard.is_some() {
                *guard = Some(guard.map_or(candidate, |prev| prev.max(candidate)));
                self.idle_wake.notify_one();
            }
        }
    }
}

struct ActiveWaiterGuard {
    watcher: Arc<RoostWatcher>,
}

impl Drop for ActiveWaiterGuard {
    fn drop(&mut self) {
        self.watcher.active_waiters.fetch_sub(1, Ordering::SeqCst);
        self.watcher.idle_wake.notify_one();
    }
}

struct SseConnectionGuard {
    watcher: Arc<RoostWatcher>,
    counter: Arc<AtomicUsize>,
    registered: bool,
}

impl SseConnectionGuard {
    fn new(watcher: Arc<RoostWatcher>, counter: Arc<AtomicUsize>) -> Self {
        Self {
            watcher,
            counter,
            registered: false,
        }
    }

    fn mark_open(&mut self) {
        if !self.registered && !self.watcher.sse_connected.swap(true, Ordering::SeqCst) {
            self.counter.fetch_add(1, Ordering::SeqCst);
            self.registered = true;
        }
    }
}

impl Drop for SseConnectionGuard {
    fn drop(&mut self) {
        if self.watcher.sse_connected.swap(false, Ordering::SeqCst) {
            self.counter.fetch_sub(1, Ordering::SeqCst);
        }
    }
}

struct RoostPushRetryGuard {
    entry: Arc<RoostSessionState>,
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

#[derive(Default)]
struct DocObserverTracker {
    pending: BTreeMap<(String, String), usize>,
    confirmed: BTreeMap<(String, String), usize>,
}

/// Coordinates plaintext `{workspace_id}:sh:{session_id}` Loro Streams transport with
/// TS-aligned on-demand subscriptions, idle expiry, resident room LRU cap, join concurrency
/// limit, and bounded hole repair.
pub struct RoostTransportCoordinator {
    sync_port: Arc<dyn DataPlaneSyncPort>,
    clock: Arc<dyn ClockPort>,
    room_changed_notifier: RoomChangedNotifier,
    local_push_sink: Arc<dyn DataPlanePushSink>,
    streams: StreamsHttpClient,
    catchup_http: reqwest::Client,
    refresher: Arc<ConvexTokenRefresher>,
    machine_id: String,
    policy: RoostSubscriptionPolicy,
    join_semaphore: Arc<Semaphore>,
    sessions: Mutex<BTreeMap<(String, String), Arc<RoostSessionState>>>,
    watchers: Mutex<BTreeMap<(String, String), Arc<RoostWatcher>>>,
    pending_offline_sessions: Mutex<BTreeMap<String, BTreeSet<String>>>,
    doc_observers: Mutex<DocObserverTracker>,
    active_sse_connections: Arc<AtomicUsize>,
    hole_repairs_triggered: AtomicU64,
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
        Self::new_with_policy(
            sync_port,
            clock,
            room_changed_notifier,
            local_push_sink,
            streams,
            network,
            convex,
            machine_id,
            RoostSubscriptionPolicy::default(),
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn new_with_policy(
        sync_port: Arc<dyn DataPlaneSyncPort>,
        clock: Arc<dyn ClockPort>,
        room_changed_notifier: RoomChangedNotifier,
        local_push_sink: Arc<dyn DataPlanePushSink>,
        streams: StreamsHttpClient,
        network: &BackendNetworkPolicy,
        convex: Arc<ConvexAsyncClient>,
        machine_id: String,
        policy: RoostSubscriptionPolicy,
    ) -> PortResult<Self> {
        let catchup_http = build_async_http_client(network, Some(Duration::from_secs(20)))?;
        let refresher = Arc::new(ConvexTokenRefresher {
            convex,
            machine_id: machine_id.clone(),
        });
        let join_limit = policy.max_concurrent_joins.max(1);
        Ok(Self {
            sync_port,
            clock,
            room_changed_notifier,
            local_push_sink,
            streams,
            catchup_http,
            refresher,
            machine_id,
            policy,
            join_semaphore: Arc::new(Semaphore::new(join_limit)),
            sessions: Mutex::new(BTreeMap::new()),
            watchers: Mutex::new(BTreeMap::new()),
            pending_offline_sessions: Mutex::new(BTreeMap::new()),
            doc_observers: Mutex::new(DocObserverTracker::default()),
            active_sse_connections: Arc::new(AtomicUsize::new(0)),
            hole_repairs_triggered: AtomicU64::new(0),
        })
    }

    pub fn stats(&self) -> RoostTransportStats {
        RoostTransportStats {
            resident_watchers: self.watchers.lock().len(),
            active_sse_connections: self.active_sse_connections.load(Ordering::SeqCst),
            hole_repairs_triggered: self.hole_repairs_triggered.load(Ordering::SeqCst),
        }
    }

    pub fn remove_workspace(&self, workspace_id: &str) {
        let removed_watchers: Vec<Arc<RoostWatcher>> = {
            let mut watchers = self.watchers.lock();
            let keys: Vec<(String, String)> = watchers
                .keys()
                .filter(|(ws, _)| ws == workspace_id)
                .cloned()
                .collect();
            let mut out = Vec::with_capacity(keys.len());
            for key in keys {
                if let Some(w) = watchers.remove(&key) {
                    out.push(w);
                }
            }
            out
        };
        for watcher in removed_watchers {
            Self::cancel_watcher(&watcher, "roost workspace removed");
        }
        self.sessions.lock().retain(|(ws, _), _| ws != workspace_id);
        self.pending_offline_sessions.lock().remove(workspace_id);
        let mut obs = self.doc_observers.lock();
        obs.pending.retain(|(ws, _), _| ws != workspace_id);
        obs.confirmed.retain(|(ws, _), _| ws != workspace_id);
    }

    fn cancel_watcher(watcher: &RoostWatcher, reason: &str) {
        watcher.cancel.cancel();
        watcher.idle_wake.notify_one();
        Self::signal_watcher_boot(
            watcher,
            Err(PortError::new(PortErrorKind::Unavailable, reason)),
        );
    }

    fn signal_watcher_boot(watcher: &RoostWatcher, res: PortResult<()>) {
        let mut guard = watcher.boot_signal.0.lock();
        if guard.is_none() {
            *guard = Some(res);
            watcher.boot_signal.1.notify_all();
        }
    }

    fn release_watcher_on_exit(
        &self,
        ws: &str,
        sid: &str,
        expected: &Arc<RoostWatcher>,
        reason: &str,
    ) {
        let key = (ws.to_string(), sid.to_string());
        let removed = {
            let mut watchers = self.watchers.lock();
            if watchers
                .get(&key)
                .is_some_and(|cur| Arc::ptr_eq(cur, expected))
            {
                watchers.remove(&key)
            } else {
                None
            }
        };
        if let Some(watcher) = removed {
            Self::cancel_watcher(&watcher, reason);
        } else {
            Self::cancel_watcher(expected, reason);
        }
    }

    fn watcher_should_stay_alive(&self, watcher: &RoostWatcher) -> bool {
        if watcher.is_pinned() {
            return true;
        }
        let now_mono = self.clock.now_monotonic_ms().as_u64();
        let mut until_guard = watcher.transient_until_mono_ms.lock();
        match *until_guard {
            Some(deadline) if deadline > now_mono => true,
            Some(_) => {
                *until_guard = None;
                false
            }
            None => false,
        }
    }

    fn maybe_release_idle_watcher(&self, ws: &str, sid: &str, expected: &Arc<RoostWatcher>) {
        if self.watcher_should_stay_alive(expected) {
            return;
        }
        let key = (ws.to_string(), sid.to_string());
        let removed = {
            let mut watchers = self.watchers.lock();
            if watchers
                .get(&key)
                .is_some_and(|cur| Arc::ptr_eq(cur, expected))
                && !self.watcher_should_stay_alive(expected)
            {
                watchers.remove(&key)
            } else {
                None
            }
        };
        if let Some(watcher) = removed {
            Self::cancel_watcher(&watcher, "roost idle watcher released");
        }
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
    ) -> PortResult<Arc<RoostSessionState>> {
        let stream_id = roost_history_stream_id(workspace_id, session_id)?;
        let url = session_history_stream_url(
            gateway_base_url,
            LORO_STREAMS_BUCKET_ID,
            workspace_id,
            session_id,
        )?;
        let key = (workspace_id.to_string(), session_id.to_string());
        let mut guard = self.sessions.lock();
        if let Some(existing) = guard.get(&key) {
            *existing.stream_url.lock() = url;
            return Ok(Arc::clone(existing));
        }
        let entry = Arc::new(RoostSessionState {
            stream_id,
            stream_url: Mutex::new(url),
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
    ) -> PortResult<Option<String>> {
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
            return Ok(None);
        };
        let text = String::from_utf8(raw).map_err(|err| {
            PortError::new(
                PortErrorKind::Internal,
                format!("corrupt roost inbound offset utf8: {err}"),
            )
        })?;
        if text.trim().is_empty() {
            Ok(None)
        } else {
            Ok(Some(text))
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
    ) -> PortResult<RoostImportFramesOutcome> {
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
        Ok(outcome)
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
        entry: &RoostSessionState,
        link: &WorkspaceCloudLink,
        hole_repair_attempts: &mut u32,
    ) -> PortResult<String> {
        if !self.is_plaintext_allowed(workspace_id).await? {
            return Err(PortError::capability_unavailable(
                "plaintext roost stream sync is disabled for encrypted workspaces",
            ));
        }
        let stream_url = entry.stream_url.lock().clone();
        let stored_offset = self
            .read_inbound_offset(workspace_id, session_id, &entry.stream_id)
            .await?;
        let mut offset = stored_offset.clone().unwrap_or_else(|| "-1".to_string());
        let mut reset_410_used = false;
        let mut had_pending_dependencies = false;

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
                    if stored_offset.as_deref().is_some_and(|s| s != "-1") {
                        self.persist_index_value(
                            workspace_id,
                            session_id,
                            ROOST_INBOUND_OFFSET_INDEX_TABLE,
                            roost_inbound_offset_key(&entry.stream_id),
                            offset.as_bytes().to_vec(),
                        )
                        .await?;
                    }
                    return Ok(offset);
                }
                CatchupHttpPage::Gone => {
                    if reset_410_used {
                        return Err(PortError::retryable(
                            "roost stream catchup returned repeated 410 Gone",
                            None,
                        ));
                    }
                    reset_410_used = true;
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
                        let outcome = self
                            .import_frames_and_notify(workspace_id, session_id, items)
                            .await?;
                        had_pending_dependencies = outcome.has_pending_dependencies;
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
                        if !had_pending_dependencies {
                            *hole_repair_attempts = 0;
                            return Ok(offset);
                        }
                        if *hole_repair_attempts < self.policy.max_hole_repairs {
                            *hole_repair_attempts += 1;
                            self.hole_repairs_triggered.fetch_add(1, Ordering::SeqCst);
                            lody_telemetry::tracing::warn!(
                                workspace_id = workspace_id,
                                session_id = session_id,
                                attempt = *hole_repair_attempts,
                                max_attempts = self.policy.max_hole_repairs,
                                "roost stream reached upToDate with pending dependencies; resetting cursor for hole repair"
                            );
                            offset = "-1".to_string();
                            self.persist_index_value(
                                workspace_id,
                                session_id,
                                ROOST_INBOUND_OFFSET_INDEX_TABLE,
                                roost_inbound_offset_key(&entry.stream_id),
                                offset.as_bytes().to_vec(),
                            )
                            .await?;
                            had_pending_dependencies = false;
                            continue;
                        }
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
        entry: &RoostSessionState,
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
        entry: Arc<RoostSessionState>,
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
        entry: &Arc<RoostSessionState>,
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

    /// Coalesced HTTP outbound push for local Roost mutations without spawning an idle SSE loop.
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
        if let Some(watcher) = self
            .watchers
            .lock()
            .get(&(workspace_id.to_string(), session_id.to_string()))
            .cloned()
        {
            let now_mono = self.clock.now_monotonic_ms().as_u64();
            watcher.touch(now_mono, Some(self.policy.idle_unsubscribe_ms));
        }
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
        if let Some(watcher) = self
            .watchers
            .lock()
            .get(&(workspace_id.to_string(), session_id.to_string()))
            .cloned()
        {
            let now_mono = self.clock.now_monotonic_ms().as_u64();
            watcher.touch(now_mono, Some(self.policy.idle_unsubscribe_ms));
        }
        entry.dirty.store(true, Ordering::SeqCst);
        self.flush_session_push(workspace_id, session_id, &entry, &link, false)
            .await;
    }

    /// Clears `owner_pending` on any active Roost watcher not present in `pending_ids`.
    pub fn sync_owner_pending_set(&self, workspace_id: &str, pending_ids: &BTreeSet<String>) {
        let cleared: Vec<(String, Arc<RoostWatcher>)> = {
            let watchers = self.watchers.lock();
            watchers
                .iter()
                .filter(|((ws, sid), watcher)| {
                    ws == workspace_id
                        && watcher.owner_pending.load(Ordering::SeqCst)
                        && !pending_ids.contains(sid)
                })
                .map(|((_, sid), watcher)| (sid.clone(), Arc::clone(watcher)))
                .collect()
        };
        for (sid, watcher) in cleared {
            watcher.owner_pending.store(false, Ordering::SeqCst);
            self.maybe_release_idle_watcher(workspace_id, &sid, &watcher);
        }
    }

    /// Requests on-demand `:sh:` SSE watch bounded by `max_resident_rooms`, `max_concurrent_joins`,
    /// and `idle_unsubscribe_ms`.
    pub fn request_session_watcher(
        self: &Arc<Self>,
        link: Arc<WorkspaceCloudLink>,
        gateway_base_url: &str,
        session_id: String,
        demand: RoostWatcherDemand,
    ) -> Option<Arc<RoostWatcher>> {
        if link.cancel.is_cancelled() || link.auth.is_revoked() {
            return None;
        }
        let ws = link.workspace_id.clone();
        let entry = match self.get_or_register_entry(&ws, &session_id, gateway_base_url) {
            Ok(e) => e,
            Err(err) => {
                if !matches!(
                    demand,
                    RoostWatcherDemand::OwnerPending(false) | RoostWatcherDemand::ReleaseObserver
                ) {
                    lody_telemetry::tracing::warn!(
                        workspace_id = %ws,
                        session_id = %session_id,
                        error = %err,
                        "refusing invalid roost history stream route"
                    );
                }
                return None;
            }
        };

        let key = (ws.clone(), session_id.clone());
        let now_mono = self.clock.now_monotonic_ms().as_u64();
        let mut evicted_watchers: Vec<Arc<RoostWatcher>> = Vec::new();
        let mut created_new: Option<Arc<RoostWatcher>> = None;

        let watcher = {
            let mut watchers = self.watchers.lock();
            if let Some(existing) = watchers.get(&key)
                && !existing.cancel.is_cancelled()
            {
                match demand {
                    RoostWatcherDemand::OwnerPending(pending) => {
                        existing.owner_pending.store(pending, Ordering::SeqCst);
                    }
                    RoostWatcherDemand::RetainObserver => {
                        existing.local_observers.fetch_add(1, Ordering::SeqCst);
                    }
                    RoostWatcherDemand::ReleaseObserver => {
                        drop(existing.local_observers.fetch_update(
                            Ordering::SeqCst,
                            Ordering::SeqCst,
                            |cur| Some(cur.saturating_sub(1)),
                        ));
                    }
                    RoostWatcherDemand::TransientRead { retain_ms }
                    | RoostWatcherDemand::TransientLease { retain_ms } => {
                        let effective_ms = if retain_ms > 0 {
                            retain_ms
                        } else {
                            self.policy.idle_unsubscribe_ms
                        };
                        let deadline = now_mono.saturating_add(effective_ms.max(1));
                        let mut guard = existing.transient_until_mono_ms.lock();
                        *guard = Some(guard.map_or(deadline, |prev| prev.max(deadline)));
                        existing.idle_wake.notify_one();
                    }
                }
                existing
                    .last_activity_mono_ms
                    .store(now_mono, Ordering::SeqCst);
                Arc::clone(existing)
            } else {
                if matches!(
                    demand,
                    RoostWatcherDemand::OwnerPending(false) | RoostWatcherDemand::ReleaseObserver
                ) {
                    watchers.remove(&key);
                    return None;
                }
                if self.policy.max_resident_rooms == 0 {
                    return None;
                }
                watchers.remove(&key);
                while watchers.len() >= self.policy.max_resident_rooms {
                    let victim_key = watchers
                        .iter()
                        .filter(|(_, w)| !w.is_pinned())
                        .min_by_key(|(_, w)| w.last_activity_mono_ms.load(Ordering::SeqCst))
                        .map(|(k, _)| k.clone());
                    let Some(victim) = victim_key else {
                        lody_telemetry::tracing::warn!(
                            workspace_id = %ws,
                            session_id = %session_id,
                            max_resident_rooms = self.policy.max_resident_rooms,
                            "all resident roost watchers are pinned; refusing unbounded watcher"
                        );
                        return None;
                    };
                    if let Some(evicted) = watchers.remove(&victim) {
                        evicted_watchers.push(evicted);
                    }
                }

                let transient_until = match demand {
                    RoostWatcherDemand::TransientRead { retain_ms }
                    | RoostWatcherDemand::TransientLease { retain_ms } => {
                        let effective_ms = if retain_ms > 0 {
                            retain_ms
                        } else {
                            self.policy.idle_unsubscribe_ms
                        };
                        Some(now_mono.saturating_add(effective_ms.max(1)))
                    }
                    _ => None,
                };
                let created = Arc::new(RoostWatcher {
                    cancel: link.cancel.child_token(),
                    owner_pending: AtomicBool::new(matches!(
                        demand,
                        RoostWatcherDemand::OwnerPending(true)
                    )),
                    local_observers: AtomicUsize::new(usize::from(matches!(
                        demand,
                        RoostWatcherDemand::RetainObserver
                    ))),
                    active_waiters: AtomicUsize::new(0),
                    last_activity_mono_ms: AtomicU64::new(now_mono),
                    transient_until_mono_ms: Mutex::new(transient_until),
                    idle_wake: Arc::new(Notify::new()),
                    boot_signal: Arc::new((Mutex::new(None), Condvar::new())),
                    sse_connected: AtomicBool::new(false),
                });
                watchers.insert(key, Arc::clone(&created));
                created_new = Some(Arc::clone(&created));
                created
            }
        };

        for evicted in evicted_watchers {
            Self::cancel_watcher(&evicted, "roost LRU capacity evicted");
        }

        if let Some(new_watcher) = created_new {
            self.spawn_watcher_tasks(link, session_id, entry, new_watcher);
        } else if matches!(
            demand,
            RoostWatcherDemand::OwnerPending(false) | RoostWatcherDemand::ReleaseObserver
        ) {
            self.maybe_release_idle_watcher(&ws, &session_id, &watcher);
            if watcher.cancel.is_cancelled() {
                return None;
            }
        }
        Some(watcher)
    }

    pub fn sync_session_for_read_blocking(
        self: &Arc<Self>,
        link: Arc<WorkspaceCloudLink>,
        gateway_base_url: &str,
        session_id: &str,
        timeout_ms: u64,
        retain_ms: u64,
    ) -> PortResult<()> {
        let effective_retain = if retain_ms > 0 {
            retain_ms
        } else {
            self.policy.idle_unsubscribe_ms
        };
        let ws = link.workspace_id.clone();
        let already_booted = self
            .watchers
            .lock()
            .get(&(ws.clone(), session_id.to_string()))
            .is_some_and(|w| !w.cancel.is_cancelled() && w.boot_signal.0.lock().is_some());
        let Some(watcher) = self.request_session_watcher(
            Arc::clone(&link),
            gateway_base_url,
            session_id.to_string(),
            RoostWatcherDemand::TransientRead {
                retain_ms: effective_retain,
            },
        ) else {
            return Ok(());
        };
        watcher.active_waiters.fetch_add(1, Ordering::SeqCst);
        let _waiter_guard = ActiveWaiterGuard {
            watcher: Arc::clone(&watcher),
        };
        if timeout_ms == 0 {
            return Ok(());
        }
        if already_booted {
            let entry = self.get_or_register_entry(&ws, session_id, gateway_base_url)?;
            let pull_done = Arc::new((Mutex::new(None::<PortResult<()>>), Condvar::new()));
            let done_cb = Arc::clone(&pull_done);
            let coord = Arc::clone(self);
            let ws_owned = ws.clone();
            let sid_owned = session_id.to_string();
            let link_task = Arc::clone(&link);
            link.spawn(async move {
                let res = async {
                    let _permit = coord.acquire_join_permit(&link_task.cancel).await?;
                    let _guard = entry.lock.lock().await;
                    let mut hole_attempts = 0u32;
                    coord
                        .catchup_session_locked(
                            &ws_owned,
                            &sid_owned,
                            &entry,
                            &link_task,
                            &mut hole_attempts,
                        )
                        .await
                        .map(|_| ())
                }
                .await;
                let mut g = done_cb.0.lock();
                *g = Some(res);
                done_cb.1.notify_all();
            });
            let mut guard = pull_done.0.lock();
            if guard.is_none()
                && pull_done
                    .1
                    .wait_for(&mut guard, Duration::from_millis(timeout_ms))
                    .timed_out()
            {
                lody_telemetry::tracing::debug!(
                    workspace_id = %ws,
                    session_id = session_id,
                    "on-demand roost re-pull timed out waiting for catch-up"
                );
            }
            return Ok(());
        }
        let mut guard = watcher.boot_signal.0.lock();
        if guard.is_none()
            && watcher
                .boot_signal
                .1
                .wait_for(&mut guard, Duration::from_millis(timeout_ms))
                .timed_out()
        {
            lody_telemetry::tracing::debug!(
                workspace_id = %ws,
                session_id = session_id,
                "on-demand initial roost sync timed out waiting for catch-up"
            );
        }
        Ok(())
    }

    pub fn retain_doc_observer_if_roost(
        self: &Arc<Self>,
        link: Arc<WorkspaceCloudLink>,
        gateway_base_url: String,
        session_id: String,
    ) {
        let ws = link.workspace_id.clone();
        {
            let mut obs = self.doc_observers.lock();
            let entry = obs
                .pending
                .entry((ws.clone(), session_id.clone()))
                .or_insert(0);
            *entry += 1;
        }
        let coord = Arc::clone(self);
        let sync_port = Arc::clone(&self.sync_port);
        let ws_owned = ws.clone();
        let sid_owned = session_id.clone();
        link.spawn(async move {
            let ws_arg = WorkspaceId(ws_owned.clone());
            let sid_arg = sid_owned.clone();
            let is_roost = tokio::task::spawn_blocking(move || {
                match sync_port.read_session_meta_entry(&ws_arg, &sid_arg) {
                    Ok(Some(meta)) => meta.history_backend.as_deref() == Some("roost"),
                    _ => false,
                }
            })
            .await
            .unwrap_or(false);

            let attach = {
                let mut obs = coord.doc_observers.lock();
                let key = (ws_owned.clone(), sid_owned.clone());
                let pending_active = match obs.pending.get_mut(&key) {
                    Some(cnt) if *cnt > 0 => {
                        *cnt -= 1;
                        if *cnt == 0 {
                            obs.pending.remove(&key);
                        }
                        true
                    }
                    _ => false,
                };
                if pending_active && is_roost {
                    *obs.confirmed.entry(key).or_insert(0) += 1;
                    true
                } else {
                    false
                }
            };
            if attach {
                drop(coord.request_session_watcher(
                    link,
                    &gateway_base_url,
                    sid_owned,
                    RoostWatcherDemand::RetainObserver,
                ));
            }
        });
    }

    pub fn release_doc_observer_if_roost(
        self: &Arc<Self>,
        link: Arc<WorkspaceCloudLink>,
        gateway_base_url: &str,
        session_id: &str,
    ) {
        let key = (link.workspace_id.clone(), session_id.to_string());
        let should_release = {
            let mut obs = self.doc_observers.lock();
            if let Some(cnt) = obs.confirmed.get_mut(&key)
                && *cnt > 0
            {
                *cnt -= 1;
                if *cnt == 0 {
                    obs.confirmed.remove(&key);
                }
                true
            } else {
                if let Some(cnt) = obs.pending.get_mut(&key)
                    && *cnt > 0
                {
                    *cnt -= 1;
                    if *cnt == 0 {
                        obs.pending.remove(&key);
                    }
                }
                false
            }
        };
        if should_release {
            drop(self.request_session_watcher(
                link,
                gateway_base_url,
                session_id.to_string(),
                RoostWatcherDemand::ReleaseObserver,
            ));
        }
    }

    pub fn flush_offline_workspace(self: &Arc<Self>, link: Arc<WorkspaceCloudLink>) {
        let ws = link.workspace_id.clone();
        let sessions = self.take_offline_sessions(&ws);
        for sid in sessions {
            self.notify_session_dirty(&ws, &sid, Some(Arc::clone(&link)));
        }
    }

    async fn acquire_join_permit(
        &self,
        cancel: &CancellationToken,
    ) -> PortResult<OwnedSemaphorePermit> {
        let sem = Arc::clone(&self.join_semaphore);
        tokio::select! {
            _ = cancel.cancelled() => Err(PortError::new(PortErrorKind::Unavailable, "roost watcher cancelled")),
            res = sem.acquire_owned() => res.map_err(|_| PortError::new(PortErrorKind::Unavailable, "roost join semaphore closed")),
        }
    }

    fn spawn_watcher_tasks(
        self: &Arc<Self>,
        link: Arc<WorkspaceCloudLink>,
        session_id: String,
        entry: Arc<RoostSessionState>,
        watcher: Arc<RoostWatcher>,
    ) {
        let ws = link.workspace_id.clone();

        // Task A: bounded idle reaper matching A1 transient watcher lifecycle.
        let reaper_coord = Arc::clone(self);
        let reaper_ws = ws.clone();
        let reaper_sid = session_id.clone();
        let reaper_watcher = Arc::clone(&watcher);
        link.spawn(async move {
            loop {
                if reaper_watcher.cancel.is_cancelled() {
                    return;
                }
                let deadline_opt = *reaper_watcher.transient_until_mono_ms.lock();
                if let Some(deadline) = deadline_opt {
                    let now = reaper_coord.clock.now_monotonic_ms().as_u64();
                    if now >= deadline {
                        reaper_coord.maybe_release_idle_watcher(
                            &reaper_ws,
                            &reaper_sid,
                            &reaper_watcher,
                        );
                        if reaper_watcher.cancel.is_cancelled() {
                            return;
                        }
                    } else {
                        tokio::select! {
                            _ = reaper_watcher.cancel.cancelled() => return,
                            _ = reaper_watcher.idle_wake.notified() => {}
                            _ = tokio::time::sleep(Duration::from_millis(deadline - now)) => {}
                        }
                        continue;
                    }
                }
                tokio::select! {
                    _ = reaper_watcher.cancel.cancelled() => return,
                    _ = reaper_watcher.idle_wake.notified() => {}
                }
            }
        });

        // Task B: bounded initial catch-up + live SSE subscription loop.
        let coord = Arc::clone(self);
        let spawn_link = Arc::clone(&link);
        spawn_link.spawn(async move {
            let mut backoff = StreamBackoff::new(StreamBackoff::seed_for(
                0x524F_4F53_5453_5345,
                &[&coord.machine_id, &ws, &session_id],
            ));
            let mut hole_repair_attempts = 0u32;

            let mut offset = loop {
                if watcher.cancel.is_cancelled() || link.cancel.is_cancelled() || link.auth.is_revoked() {
                    coord.release_watcher_on_exit(&ws, &session_id, &watcher, "roost watcher stopped");
                    return;
                }
                match coord.is_plaintext_allowed(&ws).await {
                    Ok(true) => {}
                    Ok(false) => {
                        Self::signal_watcher_boot(
                            &watcher,
                            Err(PortError::capability_unavailable(
                                "plaintext roost stream sync is disabled for encrypted workspaces",
                            )),
                        );
                        coord.release_watcher_on_exit(&ws, &session_id, &watcher, "roost encrypted disabled");
                        return;
                    }
                    Err(err) => {
                        Self::signal_watcher_boot(&watcher, Err(err));
                        coord.release_watcher_on_exit(&ws, &session_id, &watcher, "roost policy check error");
                        return;
                    }
                }
                let Ok(_join_permit) = coord.acquire_join_permit(&watcher.cancel).await else {
                    coord.release_watcher_on_exit(&ws, &session_id, &watcher, "roost join cancelled");
                    return;
                };
                let catchup_res = {
                    let _guard = entry.lock.lock().await;
                    coord
                        .catchup_session_locked(
                            &ws,
                            &session_id,
                            &entry,
                            &link,
                            &mut hole_repair_attempts,
                        )
                        .await
                };
                match catchup_res {
                    Ok(off) => {
                        Self::signal_watcher_boot(&watcher, Ok(()));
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
                        Self::signal_watcher_boot(&watcher, Err(err));
                        coord.release_watcher_on_exit(&ws, &session_id, &watcher, "roost catchup disallowed");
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
                            _ = watcher.cancel.cancelled() => {
                                coord.release_watcher_on_exit(&ws, &session_id, &watcher, "roost watcher cancelled");
                                return;
                            }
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
                if watcher.cancel.is_cancelled() || link.cancel.is_cancelled() || link.auth.is_revoked() {
                    coord.release_watcher_on_exit(&ws, &session_id, &watcher, "roost watcher stopped");
                    return;
                }
                match coord.is_plaintext_allowed(&ws).await {
                    Ok(true) => {}
                    Ok(false) | Err(_) => {
                        coord.release_watcher_on_exit(&ws, &session_id, &watcher, "roost policy disallowed");
                        return;
                    }
                }
                let snap = match link
                    .auth
                    .current_or_proactive_refresh(coord.refresher.as_ref())
                    .await
                {
                    Ok(s) => s,
                    Err(err) if err.disposition.is_auth_revoked() => {
                        coord.release_watcher_on_exit(&ws, &session_id, &watcher, "roost auth revoked");
                        return;
                    }
                    Err(err) => {
                        let retry_after = match err.disposition {
                            ErrorDisposition::Retryable { retry_after_ms } => retry_after_ms,
                            _ => None,
                        };
                        let now_mono = coord.clock.now_monotonic_ms().as_u64();
                        let delay = backoff.on_connection_closed(None, now_mono, retry_after);
                        tokio::select! {
                            _ = watcher.cancel.cancelled() => {
                                coord.release_watcher_on_exit(&ws, &session_id, &watcher, "roost watcher cancelled");
                                return;
                            }
                            _ = tokio::time::sleep(delay) => {}
                        }
                        continue;
                    }
                };

                let Ok(connect_permit) = coord.acquire_join_permit(&watcher.cancel).await else {
                    coord.release_watcher_on_exit(&ws, &session_id, &watcher, "roost join cancelled");
                    return;
                };
                let join_permit_slot = Arc::new(Mutex::new(Some(connect_permit)));
                let join_permit_on_open = Arc::clone(&join_permit_slot);

                let stream_url = entry.stream_url.lock().clone();
                let sse_url =
                    format!("{stream_url}?live=sse&offset={}", encode_uri_component(&offset));
                let next_offset_holder = Arc::new(Mutex::new(offset.clone()));
                let established_at = Mutex::new(None::<u64>);
                let import_failed = Arc::new(AtomicBool::new(false));
                let hole_repair_needed = Arc::new(AtomicBool::new(false));
                let est_ref = &established_at;
                let clock_open = Arc::clone(&coord.clock);
                let auth_open = Arc::clone(&link.auth);
                let used_gen = snap.generation;

                let sse_guard = Arc::new(Mutex::new(SseConnectionGuard::new(
                    Arc::clone(&watcher),
                    Arc::clone(&coord.active_sse_connections),
                )));
                let sse_guard_open = Arc::clone(&sse_guard);

                let offset_cb = Arc::clone(&next_offset_holder);
                let coord_cb = Arc::clone(&coord);
                let ws_cb = ws.clone();
                let sid_cb = session_id.clone();
                let entry_cb = Arc::clone(&entry);
                let watcher_cb = Arc::clone(&watcher);
                let import_failed_cb = Arc::clone(&import_failed);
                let hole_repair_cb = Arc::clone(&hole_repair_needed);

                let res = coord
                    .streams
                    .open_crdt_sse_once(
                        &sse_url,
                        snap.token.expose_secret(),
                        &watcher.cancel,
                        move || {
                            auth_open.mark_auth_healthy(used_gen);
                            *est_ref.lock() = Some(clock_open.now_monotonic_ms().as_u64());
                            sse_guard_open.lock().mark_open();
                            *join_permit_on_open.lock() = None;
                        },
                        move |ev| {
                            let offset_cb = Arc::clone(&offset_cb);
                            let coord_cb = Arc::clone(&coord_cb);
                            let ws_cb = ws_cb.clone();
                            let sid_cb = sid_cb.clone();
                            let entry_cb = Arc::clone(&entry_cb);
                            let watcher_cb = Arc::clone(&watcher_cb);
                            let import_failed_cb = Arc::clone(&import_failed_cb);
                            let hole_repair_cb = Arc::clone(&hole_repair_cb);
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
                                    let now_ev = coord_cb.clock.now_monotonic_ms().as_u64();
                                    watcher_cb.touch(
                                        now_ev,
                                        Some(coord_cb.policy.idle_unsubscribe_ms),
                                    );
                                    let items = decode_items(&bytes);
                                    let import_res = {
                                        let _guard = entry_cb.lock.lock().await;
                                        coord_cb
                                            .import_frames_and_notify(&ws_cb, &sid_cb, items)
                                            .await
                                    };
                                    match import_res {
                                        Ok(outcome) => {
                                            if outcome.has_pending_dependencies {
                                                hole_repair_cb.store(true, Ordering::SeqCst);
                                                return Err(PortError::retryable(
                                                    "roost sse import has pending dependencies",
                                                    None,
                                                ));
                                            }
                                        }
                                        Err(err) => {
                                            import_failed_cb.store(true, Ordering::SeqCst);
                                            return Err(err);
                                        }
                                    }
                                }
                                Ok(())
                            }
                        },
                    )
                    .await;

                *join_permit_slot.lock() = None;
                drop(sse_guard);
                offset = next_offset_holder.lock().clone();
                if watcher.cancel.is_cancelled() || link.cancel.is_cancelled() {
                    coord.release_watcher_on_exit(&ws, &session_id, &watcher, "roost watcher stopped");
                    return;
                }

                let trigger_hole_repair = hole_repair_needed.load(Ordering::SeqCst)
                    && hole_repair_attempts < coord.policy.max_hole_repairs;
                if matches!(res, Ok(SseOutcome::StreamGone)) || trigger_hole_repair {
                    if trigger_hole_repair {
                        hole_repair_attempts += 1;
                        coord.hole_repairs_triggered.fetch_add(1, Ordering::SeqCst);
                    }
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
                            _ = watcher.cancel.cancelled() => {
                                coord.release_watcher_on_exit(&ws, &session_id, &watcher, "roost watcher cancelled");
                                return;
                            }
                            _ = tokio::time::sleep(delay) => {}
                        }
                        continue;
                    }
                    let catchup_after_reset = {
                        let Ok(_join_permit) = coord.acquire_join_permit(&watcher.cancel).await else {
                            coord.release_watcher_on_exit(&ws, &session_id, &watcher, "roost join cancelled");
                            return;
                        };
                        let _guard = entry.lock.lock().await;
                        coord
                            .catchup_session_locked(
                                &ws,
                                &session_id,
                                &entry,
                                &link,
                                &mut hole_repair_attempts,
                            )
                            .await
                    };
                    match catchup_after_reset {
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
                            coord.release_watcher_on_exit(&ws, &session_id, &watcher, "roost reset catchup disallowed");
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
                                    _ = watcher.cancel.cancelled() => {
                                        coord.release_watcher_on_exit(&ws, &session_id, &watcher, "roost watcher cancelled");
                                        return;
                                    }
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
                        coord.release_watcher_on_exit(&ws, &session_id, &watcher, "roost sse forbidden");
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
                            Err(auth_err) if auth_err.disposition.is_auth_revoked() => {
                                coord.release_watcher_on_exit(&ws, &session_id, &watcher, "roost sse auth revoked");
                                return;
                            }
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
                        _ = watcher.cancel.cancelled() => {
                            coord.release_watcher_on_exit(&ws, &session_id, &watcher, "roost watcher cancelled");
                            return;
                        }
                        _ = tokio::time::sleep(reconnect_delay) => {}
                    }
                }
            }
        });
    }
}
