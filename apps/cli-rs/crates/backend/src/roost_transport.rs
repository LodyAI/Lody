use crate::cloud_link::{
    E2eeStreamsPayloadKind, E2eeStreamsTarget, E2eeWorkspaceAccessProvider, StreamBackoff,
    WorkspaceCloudLink, WorkspaceStreamMode, WorkspaceTokenRefresher,
};
use crate::convex_client::{ConvexAsyncClient, LoroStreamsAuthToken, build_async_http_client};
use crate::loro_streams::{
    LORO_STREAMS_BUCKET_ID, LORO_STREAMS_E2EE_BUCKET_ID, SseOutcome, StreamsHttpClient,
    decode_items, durable_stream_url_in_bucket, parse_multipart_parts,
};
use crate::{classify_http_status_error, classify_transport_error, parse_retry_after_ms};
use lody_ports::{
    BackendNetworkPolicy, ClockPort, DataPlanePushSink, DataPlaneRoom, DataPlaneSyncPort,
    ErrorCode, ErrorDisposition, PortError, PortErrorKind, PortResult, RoomChangedNotifier,
    RoostImportFramesOutcome, WorkspaceId, encode_uri_component,
};
use parking_lot::{Condvar, Mutex, RwLock};
use reqwest::StatusCode;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, AtomicUsize, Ordering};
use std::time::Duration;
use tokio_util::sync::CancellationToken;

pub const ROOST_INBOUND_OFFSET_INDEX_TABLE: &str = "lody_streams_explicit_cursor_v1";
pub const ROOST_OUTBOUND_CURSOR_INDEX_TABLE: &str = "lody_roost_outbound_cursor_v1";
pub const ROOST_OUTBOUND_BATCH_MAX_BYTES: usize = 256 * 1024;
pub const ROOST_IDLE_UNSUBSCRIBE_MS: u64 = 5 * 60_000;
pub const ROOST_MAX_RESIDENT_ROOMS: usize = 64;
pub const ROOST_MAX_CONCURRENT_JOINS: usize = 4;
pub const ROOST_MAX_HOLE_REPAIRS: u32 = 2;
const ROOST_HISTORY_BUCKET_ID: &str = LORO_STREAMS_BUCKET_ID;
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
    roost_history_stream_url_in_bucket(
        gateway_base_url,
        ROOST_HISTORY_BUCKET_ID,
        workspace_id,
        session_id,
    )
}

/// Builds a validated Roost `:sh:` Durable Streams URL inside an explicit `bucket_id`
/// (`"lody"` for plaintext or `"lody-ec"` for E2EE).
pub fn roost_history_stream_url_in_bucket(
    gateway_base_url: &str,
    bucket_id: &str,
    workspace_id: &str,
    session_id: &str,
) -> PortResult<String> {
    let stream_id = roost_history_stream_id(workspace_id, session_id)?;
    durable_stream_url_in_bucket(gateway_base_url, bucket_id, &stream_id)
}

fn cursor_digest_key_in_bucket(domain: &str, bucket_id: &str, stream_id: &str) -> [u8; 16] {
    let input = format!("{domain}\0{bucket_id}\0{stream_id}");
    let digest = Sha256::digest(input.as_bytes());
    let mut key = [0u8; 16];
    key.copy_from_slice(&digest[..16]);
    key
}

fn header_str<'a>(headers: &'a reqwest::header::HeaderMap, name: &str) -> Option<&'a str> {
    headers.get(name)?.to_str().ok()
}

/// Index key matching upstream `lody_streams_explicit_cursor_v1` in `loro-repo-engine`.
pub fn roost_inbound_offset_key(stream_id: &str) -> [u8; 16] {
    roost_inbound_offset_key_in_bucket(ROOST_HISTORY_BUCKET_ID, stream_id)
}

/// Bucket-scoped inbound offset index key (`"lody"` vs `"lody-ec"`).
pub fn roost_inbound_offset_key_in_bucket(bucket_id: &str, stream_id: &str) -> [u8; 16] {
    cursor_digest_key_in_bucket("lody-streams-explicit-v1", bucket_id, stream_id)
}

/// Index key storing the latest acknowledged local Roost event cursor pushed to cloud.
pub fn roost_outbound_cursor_key(stream_id: &str) -> [u8; 16] {
    roost_outbound_cursor_key_in_bucket(ROOST_HISTORY_BUCKET_ID, stream_id)
}

/// Bucket-scoped outbound cursor index key (`"lody"` vs `"lody-ec"`).
pub fn roost_outbound_cursor_key_in_bucket(bucket_id: &str, stream_id: &str) -> [u8; 16] {
    cursor_digest_key_in_bucket("lody-roost-outbound-v1", bucket_id, stream_id)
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

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RoostSessionDemand {
    OwnerPending(bool),
    RetainObserver,
    ReleaseObserver,
    TransientRead { retain_ms: u64 },
}

/// Target session and workspace cloud link for [`RoostTransportCoordinator::sync_session_for_read_blocking`].
#[derive(Clone)]
pub struct RoostReadSyncTarget<'a> {
    pub workspace_id: &'a str,
    pub session_id: &'a str,
    pub link: Arc<WorkspaceCloudLink>,
    pub gateway_base_url: &'a str,
}

struct RoostSseState {
    cancel: CancellationToken,
    owner_pending: AtomicBool,
    local_observers: AtomicUsize,
    sse_after_boot: AtomicBool,
    last_accessed_mono_ms: AtomicU64,
    idle_until_mono_ms: Mutex<Option<u64>>,
    wake: Arc<tokio::sync::Notify>,
    boot_signal: Arc<(Mutex<Option<PortResult<()>>>, Condvar)>,
}

struct DeferredRoostDemand {
    link: Arc<WorkspaceCloudLink>,
    gateway_base_url: String,
    owner_pending: bool,
    local_observers: usize,
    transient_retain_ms: Option<u64>,
}

impl DeferredRoostDemand {
    fn from_demand(
        link: Arc<WorkspaceCloudLink>,
        gateway_base_url: String,
        demand: RoostSessionDemand,
    ) -> Option<Self> {
        let mut entry = Self {
            link,
            gateway_base_url,
            owner_pending: false,
            local_observers: 0,
            transient_retain_ms: None,
        };
        entry.apply(demand);
        entry.is_active().then_some(entry)
    }

    fn is_active(&self) -> bool {
        self.owner_pending || self.local_observers > 0 || self.transient_retain_ms.is_some()
    }

    fn apply(&mut self, demand: RoostSessionDemand) {
        match demand {
            RoostSessionDemand::OwnerPending(pending) => self.owner_pending = pending,
            RoostSessionDemand::RetainObserver => {
                self.local_observers = self.local_observers.saturating_add(1);
            }
            RoostSessionDemand::ReleaseObserver => {
                self.local_observers = self.local_observers.saturating_sub(1);
            }
            RoostSessionDemand::TransientRead { retain_ms } => {
                if retain_ms > 0 {
                    self.transient_retain_ms = Some(
                        self.transient_retain_ms
                            .map_or(retain_ms, |prev| prev.max(retain_ms)),
                    );
                }
            }
        }
    }
}

#[derive(Default)]
struct RoostWatcherPool {
    watchers: BTreeMap<(String, String), Arc<RoostSseState>>,
    deferred_order: VecDeque<(String, String)>,
    deferred: BTreeMap<(String, String), DeferredRoostDemand>,
}

impl RoostWatcherPool {
    fn purge_stale(&mut self) {
        self.watchers.retain(|_, cur| !cur.cancel.is_cancelled());
        if self.deferred.is_empty() {
            self.deferred_order.clear();
            return;
        }
        self.deferred
            .retain(|_, def| !def.link.cancel.is_cancelled() && !def.link.auth.is_revoked());
        let deferred = &self.deferred;
        self.deferred_order.retain(|k| deferred.contains_key(k));
    }

    fn enqueue_or_update_deferred(
        &mut self,
        key: (String, String),
        link: Arc<WorkspaceCloudLink>,
        gateway_base_url: &str,
        demand: RoostSessionDemand,
    ) {
        if let Some(existing) = self.deferred.get_mut(&key) {
            existing.link = link;
            existing.gateway_base_url = gateway_base_url.to_string();
            existing.apply(demand);
            if !existing.is_active() {
                self.deferred.remove(&key);
                self.deferred_order.retain(|k| k != &key);
            }
        } else if let Some(entry) =
            DeferredRoostDemand::from_demand(link, gateway_base_url.to_string(), demand)
        {
            self.deferred_order.push_back(key.clone());
            self.deferred.insert(key, entry);
        }
    }

    fn apply_cancellation_to_deferred(
        &mut self,
        key: &(String, String),
        demand: RoostSessionDemand,
    ) {
        let remove = if let Some(existing) = self.deferred.get_mut(key) {
            existing.apply(demand);
            !existing.is_active()
        } else {
            false
        };
        if remove {
            self.deferred.remove(key);
            self.deferred_order.retain(|k| k != key);
        }
    }

    fn evict_evictable_until(
        &mut self,
        target_len: usize,
        evicted: &mut Vec<Arc<RoostSseState>>,
    ) -> bool {
        while self.watchers.len() > target_len {
            let victim_key = self
                .watchers
                .iter()
                .filter(|(_, w)| {
                    !w.owner_pending.load(Ordering::SeqCst)
                        && w.local_observers.load(Ordering::SeqCst) == 0
                })
                .min_by_key(|(_, w)| w.last_accessed_mono_ms.load(Ordering::SeqCst))
                .map(|(k, _)| k.clone());
            let Some(vk) = victim_key else {
                return false;
            };
            if let Some(v) = self.watchers.remove(&vk) {
                evicted.push(v);
            }
        }
        true
    }
}

struct PromotedRoostWatcher {
    link: Arc<WorkspaceCloudLink>,
    session_id: String,
    entry: Arc<RoostSessionEntry>,
    state: Arc<RoostSseState>,
}

fn sync_scope<'a>(ws: &'a WorkspaceId, bucket: &str) -> PortResult<lody_ports::RoostSyncScope<'a>> {
    use lody_ports::RoostSyncScope;
    match bucket {
        LORO_STREAMS_E2EE_BUCKET_ID => Ok(RoostSyncScope::Encrypted(ws)),
        ROOST_HISTORY_BUCKET_ID => Ok(RoostSyncScope::Plaintext(ws)),
        _ => Err(PortError::capability_unavailable("unknown Roost bucket")),
    }
}

struct RoostSessionEntry {
    stream_id: String,
    bucket_id: &'static str,
    stream_url: Mutex<String>,
    dirty: AtomicBool,
    push_queued: AtomicBool,
    retry_scheduled: AtomicBool,
    hole_repair_attempts: AtomicU32,
    resume_after_hole_offset: Mutex<Option<String>>,
    lock: Arc<tokio::sync::Mutex<()>>,
}

impl RoostSessionEntry {
    fn check_bucket(&self, bucket: &str) -> PortResult<()> {
        if self.bucket_id != bucket {
            return Err(PortError::capability_unavailable(
                "Roost workspace mode changed",
            ));
        }
        Ok(())
    }

    fn inbound_offset_key(&self) -> [u8; 16] {
        roost_inbound_offset_key_in_bucket(self.bucket_id, &self.stream_id)
    }

    fn outbound_cursor_key(&self) -> [u8; 16] {
        roost_outbound_cursor_key_in_bucket(self.bucket_id, &self.stream_id)
    }
}

struct RoostPushRetryGuard {
    entry: Arc<RoostSessionEntry>,
}

impl Drop for RoostPushRetryGuard {
    fn drop(&mut self) {
        self.entry.retry_scheduled.store(false, Ordering::SeqCst);
    }
}

struct CatchupOutcome {
    offset: String,
    hole_exhausted: bool,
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

/// Coordinates `{workspace_id}:sh:{session_id}` Loro Streams transport across plaintext (`lody`)
/// and E2EE (`lody-ec`) buckets independently from control-doc (`:s:`) synchronization.
pub struct RoostTransportCoordinator {
    sync_port: Arc<dyn DataPlaneSyncPort>,
    clock: Arc<dyn ClockPort>,
    room_changed_notifier: RoomChangedNotifier,
    local_push_sink: Arc<dyn DataPlanePushSink>,
    streams: StreamsHttpClient,
    catchup_http: reqwest::Client,
    refresher: RwLock<Arc<dyn WorkspaceTokenRefresher>>,
    e2ee_provider: RwLock<Option<Arc<dyn E2eeWorkspaceAccessProvider>>>,
    machine_id: String,
    sessions: Mutex<BTreeMap<(String, String), Arc<RoostSessionEntry>>>,
    sse_watchers: Mutex<RoostWatcherPool>,
    pending_offline_sessions: Mutex<BTreeMap<String, BTreeSet<String>>>,
    join_semaphore: Arc<tokio::sync::Semaphore>,
    idle_unsubscribe_ms: u64,
    max_resident_rooms: usize,
    max_hole_repairs: u32,
    hole_repairs_triggered: AtomicU64,
}

impl RoostTransportCoordinator {
    #[allow(clippy::too_many_arguments)]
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
        Self::with_limits(
            sync_port,
            clock,
            room_changed_notifier,
            local_push_sink,
            streams,
            network,
            convex,
            machine_id,
            ROOST_IDLE_UNSUBSCRIBE_MS,
            ROOST_MAX_RESIDENT_ROOMS,
            ROOST_MAX_CONCURRENT_JOINS,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn with_limits(
        sync_port: Arc<dyn DataPlaneSyncPort>,
        clock: Arc<dyn ClockPort>,
        room_changed_notifier: RoomChangedNotifier,
        local_push_sink: Arc<dyn DataPlanePushSink>,
        streams: StreamsHttpClient,
        network: &BackendNetworkPolicy,
        convex: Arc<ConvexAsyncClient>,
        machine_id: String,
        idle_unsubscribe_ms: u64,
        max_resident_rooms: usize,
        max_concurrent_joins: usize,
    ) -> PortResult<Self> {
        let catchup_http = build_async_http_client(network, Some(Duration::from_secs(20)))?;
        let refresher: Arc<dyn WorkspaceTokenRefresher> = Arc::new(ConvexTokenRefresher {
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
            refresher: RwLock::new(refresher),
            e2ee_provider: RwLock::new(None),
            machine_id,
            sessions: Mutex::new(BTreeMap::new()),
            sse_watchers: Mutex::new(RoostWatcherPool::default()),
            pending_offline_sessions: Mutex::new(BTreeMap::new()),
            join_semaphore: Arc::new(tokio::sync::Semaphore::new(max_concurrent_joins.max(1))),
            idle_unsubscribe_ms,
            max_resident_rooms,
            max_hole_repairs: ROOST_MAX_HOLE_REPAIRS,
            hole_repairs_triggered: AtomicU64::new(0),
        })
    }

    pub fn with_hole_repair_limit(mut self, max_hole_repairs: u32) -> Self {
        self.max_hole_repairs = max_hole_repairs;
        self
    }

    pub fn set_token_refresher(&self, refresher: Arc<dyn WorkspaceTokenRefresher>) {
        *self.refresher.write() = refresher;
    }

    pub fn set_e2ee_provider(&self, provider: Option<Arc<dyn E2eeWorkspaceAccessProvider>>) {
        *self.e2ee_provider.write() = provider;
    }

    pub(crate) fn current_token_refresher(&self) -> Arc<dyn WorkspaceTokenRefresher> {
        Arc::clone(&self.refresher.read())
    }

    pub fn hole_repairs_triggered(&self) -> u64 {
        self.hole_repairs_triggered.load(Ordering::SeqCst)
    }

    pub fn active_sse_count(&self) -> usize {
        self.sse_watchers
            .lock()
            .watchers
            .values()
            .filter(|state| !state.cancel.is_cancelled())
            .count()
    }

    pub fn deferred_sync_count(&self) -> usize {
        let mut pool = self.sse_watchers.lock();
        pool.purge_stale();
        pool.deferred.len()
    }

    pub fn owner_pending_session_ids(&self, workspace_id: &str) -> Vec<String> {
        let pool = self.sse_watchers.lock();
        let mut ids = BTreeSet::new();
        for ((ws, sid), state) in &pool.watchers {
            if ws == workspace_id
                && !state.cancel.is_cancelled()
                && state.owner_pending.load(Ordering::SeqCst)
            {
                ids.insert(sid.clone());
            }
        }
        for ((ws, sid), def) in &pool.deferred {
            if ws == workspace_id
                && def.owner_pending
                && !def.link.cancel.is_cancelled()
                && !def.link.auth.is_revoked()
            {
                ids.insert(sid.clone());
            }
        }
        ids.into_iter().collect()
    }

    pub fn remove_workspace(self: &Arc<Self>, workspace_id: &str) {
        self.teardown_workspace_internal(workspace_id, false);
    }

    /// Detaches remote Roost streams for `workspace_id` during a control-plane outage while
    /// preserving any dirty/queued sessions in `pending_offline_sessions` so they flush on re-attach.
    pub fn detach_workspace_for_outage(self: &Arc<Self>, workspace_id: &str) {
        self.teardown_workspace_internal(workspace_id, true);
    }

    fn teardown_workspace_internal(self: &Arc<Self>, workspace_id: &str, preserve_dirty: bool) {
        let (removed, to_spawn) = {
            let mut pool = self.sse_watchers.lock();
            pool.purge_stale();
            let keys: Vec<(String, String)> = pool
                .watchers
                .keys()
                .filter(|(ws, _)| ws == workspace_id)
                .cloned()
                .collect();
            let mut out = Vec::with_capacity(keys.len());
            for key in keys {
                if let Some(state) = pool.watchers.remove(&key) {
                    out.push(state);
                }
            }
            pool.deferred.retain(|(ws, _), _| ws != workspace_id);
            pool.deferred_order.retain(|(ws, _)| ws != workspace_id);
            let now_mono = self.clock.now_monotonic_ms().as_u64();
            let to_spawn = self.promote_deferred_locked(&mut pool, now_mono);
            (out, to_spawn)
        };
        let reason = if preserve_dirty {
            "roost workspace detached for outage"
        } else {
            "roost workspace removed"
        };
        self.finish_pool_side_effects(removed, reason, to_spawn);
        let dirty_sessions: Vec<String> = {
            let mut sessions = self.sessions.lock();
            let dirty = if preserve_dirty {
                sessions
                    .iter()
                    .filter(|((ws, _), entry)| {
                        ws == workspace_id
                            && (entry.dirty.load(Ordering::SeqCst)
                                || entry.push_queued.load(Ordering::SeqCst)
                                || entry.lock.try_lock().is_err())
                    })
                    .map(|((_, sid), _)| sid.clone())
                    .collect()
            } else {
                Vec::new()
            };
            sessions.retain(|(ws, _), _| ws != workspace_id);
            dirty
        };
        if preserve_dirty {
            for sid in dirty_sessions {
                self.queue_offline_session(workspace_id, &sid);
            }
        } else {
            self.pending_offline_sessions.lock().remove(workspace_id);
        }
    }

    fn queue_offline_session(&self, workspace_id: &str, session_id: &str) {
        self.pending_offline_sessions
            .lock()
            .entry(workspace_id.to_string())
            .or_default()
            .insert(session_id.to_string());
    }

    pub(crate) fn take_offline_sessions(&self, workspace_id: &str) -> Vec<String> {
        self.pending_offline_sessions
            .lock()
            .remove(workspace_id)
            .map(|set| set.into_iter().collect())
            .unwrap_or_default()
    }

    fn resolve_workspace_mode(&self, workspace_id: &str) -> WorkspaceStreamMode {
        self.e2ee_provider
            .read()
            .as_ref()
            .map_or(WorkspaceStreamMode::Plaintext, |provider| {
                provider.workspace_stream_mode(workspace_id)
            })
    }

    async fn resolve_roost_pull_bucket(&self, workspace_id: &str) -> PortResult<&'static str> {
        let provider = self.e2ee_provider.read().clone();
        if let Some(provider) = provider
            && provider.workspace_stream_mode(workspace_id) == WorkspaceStreamMode::Encrypted
        {
            if !provider.allows_remote_pulls(workspace_id)? {
                return Err(PortError::capability_unavailable(
                    "e2ee roost remote pulls held due to workspace mount state",
                ));
            }
            return Ok(LORO_STREAMS_E2EE_BUCKET_ID);
        }
        if !self.is_plaintext_allowed(workspace_id).await? {
            return Err(PortError::capability_unavailable(
                "plaintext roost stream sync is disabled for encrypted workspaces",
            ));
        }
        Ok(ROOST_HISTORY_BUCKET_ID)
    }

    async fn resolve_roost_push_bucket(&self, workspace_id: &str) -> PortResult<&'static str> {
        let provider = self.e2ee_provider.read().clone();
        if let Some(provider) = provider
            && provider.workspace_stream_mode(workspace_id) == WorkspaceStreamMode::Encrypted
        {
            if !provider.allows_remote_writes(workspace_id)? {
                return Err(PortError::capability_unavailable(
                    "e2ee roost writes held due to workspace mount state",
                ));
            }
            return Ok(LORO_STREAMS_E2EE_BUCKET_ID);
        }
        if !self.is_plaintext_allowed(workspace_id).await? {
            return Err(PortError::capability_unavailable(
                "plaintext roost stream sync is disabled for encrypted workspaces",
            ));
        }
        Ok(ROOST_HISTORY_BUCKET_ID)
    }

    fn resolve_blocking_pull_bucket(&self, workspace_id: &str) -> PortResult<&'static str> {
        let provider = self.e2ee_provider.read().clone();
        if let Some(provider) = provider
            && provider.workspace_stream_mode(workspace_id) == WorkspaceStreamMode::Encrypted
        {
            if !provider.allows_remote_pulls(workspace_id)? {
                return Err(PortError::capability_unavailable(
                    "e2ee roost remote pulls held due to workspace mount state",
                ));
            }
            return Ok(LORO_STREAMS_E2EE_BUCKET_ID);
        }
        let ws = WorkspaceId(workspace_id.to_string());
        if !self.sync_port.roost_is_plaintext_sync_allowed(&ws)? {
            return Err(PortError::capability_unavailable(
                "plaintext roost stream sync is disabled for encrypted workspaces",
            ));
        }
        Ok(ROOST_HISTORY_BUCKET_ID)
    }

    fn get_or_register_entry(
        &self,
        workspace_id: &str,
        session_id: &str,
        gateway_base_url: &str,
    ) -> PortResult<Arc<RoostSessionEntry>> {
        let bucket_id = self.resolve_workspace_mode(workspace_id).bucket_id();
        let stream_id = roost_history_stream_id(workspace_id, session_id)?;
        let url = durable_stream_url_in_bucket(gateway_base_url, bucket_id, &stream_id)?;
        let key = (workspace_id.to_string(), session_id.to_string());
        let mut guard = self.sessions.lock();
        if let Some(existing) = guard.get(&key)
            && existing.bucket_id == bucket_id
        {
            *existing.stream_url.lock() = url;
            return Ok(Arc::clone(existing));
        }
        let entry = Arc::new(RoostSessionEntry {
            stream_id,
            bucket_id,
            stream_url: Mutex::new(url),
            dirty: AtomicBool::new(false),
            push_queued: AtomicBool::new(false),
            retry_scheduled: AtomicBool::new(false),
            hole_repair_attempts: AtomicU32::new(0),
            resume_after_hole_offset: Mutex::new(None),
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
        bucket_id: &'static str,
        stream_id: &str,
    ) -> PortResult<String> {
        let sync_port = Arc::clone(&self.sync_port);
        let ws = WorkspaceId(workspace_id.to_string());
        let sid = session_id.to_string();
        let key = roost_inbound_offset_key_in_bucket(bucket_id, stream_id);
        let bytes = tokio::task::spawn_blocking(move || {
            sync_port.roost_read_sync_index(
                sync_scope(&ws, bucket_id)?,
                &sid,
                ROOST_INBOUND_OFFSET_INDEX_TABLE,
                &key,
            )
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
        bucket_id: &'static str,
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
                let current = sync_port.roost_read_sync_index(
                    sync_scope(&ws, bucket_id)?,
                    &sid,
                    &table_owned,
                    &key,
                )?;
                if current.as_deref() == Some(new_value.as_slice()) {
                    return Ok(());
                }
                if sync_port.roost_cas_sync_index(
                    sync_scope(&ws, bucket_id)?,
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
        bucket_id: &'static str,
        stream_id: &str,
    ) -> PortResult<u64> {
        let sync_port = Arc::clone(&self.sync_port);
        let ws = WorkspaceId(workspace_id.to_string());
        let sid = session_id.to_string();
        let key = roost_outbound_cursor_key_in_bucket(bucket_id, stream_id);
        let bytes = tokio::task::spawn_blocking(move || {
            sync_port.roost_read_sync_index(
                sync_scope(&ws, bucket_id)?,
                &sid,
                ROOST_OUTBOUND_CURSOR_INDEX_TABLE,
                &key,
            )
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
        bucket_id: &'static str,
        workspace_id: &str,
        session_id: &str,
        frames: Vec<Vec<u8>>,
    ) -> PortResult<RoostImportFramesOutcome> {
        let frames = if !frames.is_empty() && bucket_id == LORO_STREAMS_E2EE_BUCKET_ID {
            let provider = self.e2ee_provider.read().clone().ok_or_else(|| {
                PortError::capability_unavailable("e2ee provider unavailable for roost open")
            })?;
            if provider.workspace_stream_mode(workspace_id) != WorkspaceStreamMode::Encrypted
                || !provider.allows_remote_pulls(workspace_id)?
            {
                return Err(PortError::capability_unavailable(
                    "e2ee roost remote pulls held due to workspace mount state",
                ));
            }
            let target = E2eeStreamsTarget::Roost {
                session_id: session_id.to_string(),
            };
            let mut plain = Vec::with_capacity(frames.len());
            for wire in &frames {
                plain.extend(provider.open_streams_payload(
                    workspace_id,
                    &target,
                    E2eeStreamsPayloadKind::UpdateBatch,
                    None,
                    wire,
                )?);
            }
            plain
        } else {
            frames
        };
        let sync_port = Arc::clone(&self.sync_port);
        let ws = WorkspaceId(workspace_id.to_string());
        let sid = session_id.to_string();
        let outcome = tokio::task::spawn_blocking(move || {
            sync_port.roost_import_remote_frames(sync_scope(&ws, bucket_id)?, &sid, &frames)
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
        let refresher = self.current_token_refresher();
        let mut snap = link
            .auth
            .current_or_proactive_refresh(refresher.as_ref())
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
                    let refresher = self.current_token_refresher();
                    snap = link
                        .auth
                        .on_gateway_unauthorized(snap.generation, &err.message, refresher.as_ref())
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
        let refresher = self.current_token_refresher();
        let mut snap = link
            .auth
            .current_or_proactive_refresh(refresher.as_ref())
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
                    let refresher = self.current_token_refresher();
                    snap = link
                        .auth
                        .on_gateway_unauthorized(snap.generation, &err.message, refresher.as_ref())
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
        let refresher = self.current_token_refresher();
        let mut snap = link
            .auth
            .current_or_proactive_refresh(refresher.as_ref())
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
                let refresher = self.current_token_refresher();
                snap = link
                    .auth
                    .on_gateway_unauthorized(
                        snap.generation,
                        "roost stream GET HTTP 401",
                        refresher.as_ref(),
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

    async fn catchup_session_internal(
        &self,
        workspace_id: &str,
        session_id: &str,
        entry: &RoostSessionEntry,
        link: &WorkspaceCloudLink,
    ) -> PortResult<CatchupOutcome> {
        let bucket_id = self.resolve_roost_pull_bucket(workspace_id).await?;
        entry.check_bucket(bucket_id)?;
        let stream_url = entry.stream_url.lock().clone();
        let mut durable_offset = self
            .read_inbound_offset(workspace_id, session_id, bucket_id, &entry.stream_id)
            .await?;
        let mut offset = entry
            .resume_after_hole_offset
            .lock()
            .clone()
            .unwrap_or_else(|| durable_offset.clone());
        let mut reset_used = false;
        let mut checked_pending_deps = false;
        let mut had_pending_dependencies = entry.resume_after_hole_offset.lock().is_some();
        loop {
            if link.cancel.is_cancelled() || link.auth.is_revoked() {
                return Ok(CatchupOutcome {
                    offset,
                    hole_exhausted: false,
                });
            }
            match self
                .fetch_catchup_page_with_auth(link, &stream_url, &offset)
                .await?
            {
                CatchupHttpPage::NotFound => {
                    self.ensure_stream_with_auth_retry(link, &stream_url)
                        .await?;
                    offset = "-1".to_string();
                    entry.hole_repair_attempts.store(0, Ordering::SeqCst);
                    *entry.resume_after_hole_offset.lock() = None;
                    if durable_offset != "-1" {
                        self.persist_index_value(
                            entry.bucket_id,
                            workspace_id,
                            session_id,
                            ROOST_INBOUND_OFFSET_INDEX_TABLE,
                            entry.inbound_offset_key(),
                            offset.as_bytes().to_vec(),
                        )
                        .await?;
                    }
                    return Ok(CatchupOutcome {
                        offset,
                        hole_exhausted: false,
                    });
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
                    durable_offset = "-1".to_string();
                    entry.hole_repair_attempts.store(0, Ordering::SeqCst);
                    *entry.resume_after_hole_offset.lock() = None;
                    checked_pending_deps = false;
                    had_pending_dependencies = false;
                    self.persist_index_value(
                        entry.bucket_id,
                        workspace_id,
                        session_id,
                        ROOST_INBOUND_OFFSET_INDEX_TABLE,
                        entry.inbound_offset_key(),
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
                            .import_frames_and_notify(
                                entry.bucket_id,
                                workspace_id,
                                session_id,
                                items,
                            )
                            .await?;
                        checked_pending_deps = true;
                        had_pending_dependencies = outcome.has_pending_dependencies;
                    }
                    let offset_changed = next_offset != offset;
                    if offset_changed {
                        offset = next_offset;
                        if had_pending_dependencies
                            || entry.resume_after_hole_offset.lock().is_some()
                        {
                            *entry.resume_after_hole_offset.lock() = Some(offset.clone());
                        } else {
                            self.persist_index_value(
                                entry.bucket_id,
                                workspace_id,
                                session_id,
                                ROOST_INBOUND_OFFSET_INDEX_TABLE,
                                entry.inbound_offset_key(),
                                offset.as_bytes().to_vec(),
                            )
                            .await?;
                            durable_offset = offset.clone();
                        }
                    }
                    if up_to_date || !offset_changed {
                        if !checked_pending_deps {
                            let probe = self
                                .import_frames_and_notify(
                                    entry.bucket_id,
                                    workspace_id,
                                    session_id,
                                    Vec::new(),
                                )
                                .await?;
                            had_pending_dependencies = probe.has_pending_dependencies;
                        }
                        if !had_pending_dependencies {
                            entry.hole_repair_attempts.store(0, Ordering::SeqCst);
                            *entry.resume_after_hole_offset.lock() = None;
                            if offset != durable_offset {
                                self.persist_index_value(
                                    entry.bucket_id,
                                    workspace_id,
                                    session_id,
                                    ROOST_INBOUND_OFFSET_INDEX_TABLE,
                                    entry.inbound_offset_key(),
                                    offset.as_bytes().to_vec(),
                                )
                                .await?;
                            }
                            return Ok(CatchupOutcome {
                                offset,
                                hole_exhausted: false,
                            });
                        }
                        let attempts = entry.hole_repair_attempts.load(Ordering::SeqCst);
                        if attempts < self.max_hole_repairs {
                            let next_attempt = attempts + 1;
                            entry
                                .hole_repair_attempts
                                .store(next_attempt, Ordering::SeqCst);
                            self.hole_repairs_triggered.fetch_add(1, Ordering::SeqCst);
                            lody_telemetry::tracing::warn!(
                                workspace_id = workspace_id,
                                session_id = session_id,
                                attempt = next_attempt,
                                max_attempts = self.max_hole_repairs,
                                "roost stream reached upToDate with pending dependencies; resetting in-memory cursor for hole repair"
                            );
                            // Keep pre-hole durable cursor intact on disk while retrying from -1 in memory.
                            *entry.resume_after_hole_offset.lock() = Some("-1".to_string());
                            offset = "-1".to_string();
                            checked_pending_deps = false;
                            had_pending_dependencies = false;
                            reset_used = false;
                            continue;
                        }
                        // Quota exhausted: keep pre-hole durable cursor untouched (neither marking
                        // unstored frames consumed nor clobbering clean checkpoints to -1) and cache
                        // tail resume offset in memory so wakeups do not replay from -1.
                        *entry.resume_after_hole_offset.lock() = Some(offset.clone());
                        lody_telemetry::tracing::warn!(
                            workspace_id = workspace_id,
                            session_id = session_id,
                            attempts = attempts,
                            resume_offset = %offset,
                            "roost stream still has pending dependencies after max hole repair attempts; pausing automatic reset"
                        );
                        return Ok(CatchupOutcome {
                            offset,
                            hole_exhausted: true,
                        });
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
        let bucket_id = match self.resolve_roost_push_bucket(workspace_id).await {
            Ok(bucket) => bucket,
            Err(err) => {
                if self.resolve_workspace_mode(workspace_id) == WorkspaceStreamMode::Plaintext {
                    entry.dirty.store(false, Ordering::SeqCst);
                    return Ok(());
                }
                return Err(err);
            }
        };
        entry.check_bucket(bucket_id)?;
        entry.dirty.store(false, Ordering::SeqCst);
        let stream_url = entry.stream_url.lock().clone();
        let mut cursor = self
            .read_outbound_cursor(workspace_id, session_id, bucket_id, &entry.stream_id)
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
                    sync_scope(&ws, bucket_id)?,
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
            if !batch.frames.is_empty() {
                let outbound_frames = if bucket_id == LORO_STREAMS_E2EE_BUCKET_ID {
                    let provider = self.e2ee_provider.read().clone().ok_or_else(|| {
                        PortError::capability_unavailable(
                            "e2ee provider unavailable for roost seal",
                        )
                    })?;
                    if provider.workspace_stream_mode(workspace_id)
                        != WorkspaceStreamMode::Encrypted
                        || !provider.allows_remote_writes(workspace_id)?
                    {
                        entry.dirty.store(true, Ordering::SeqCst);
                        return Err(PortError::capability_unavailable(
                            "e2ee roost writes held due to workspace mount state",
                        ));
                    }
                    match provider.seal_streams_payload(
                        workspace_id,
                        &E2eeStreamsTarget::Roost {
                            session_id: session_id.to_string(),
                        },
                        &batch.frames,
                    ) {
                        Ok(sealed) => vec![sealed],
                        Err(err) => {
                            entry.dirty.store(true, Ordering::SeqCst);
                            return Err(err);
                        }
                    }
                } else {
                    batch.frames
                };
                if let Err(err) = self
                    .append_items_with_auth_retry(link, &stream_url, &outbound_frames)
                    .await
                {
                    entry.dirty.store(true, Ordering::SeqCst);
                    return Err(err);
                }
            }
            if batch.next_cursor > cursor {
                if let Err(err) = self
                    .persist_index_value(
                        entry.bucket_id,
                        workspace_id,
                        session_id,
                        ROOST_OUTBOUND_CURSOR_INDEX_TABLE,
                        entry.outbound_cursor_key(),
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
        entry.dirty.store(true, Ordering::SeqCst);
        if entry.push_queued.swap(true, Ordering::SeqCst) {
            return;
        }
        let coord = Arc::clone(self);
        let ws = workspace_id.to_string();
        let sid = session_id.to_string();
        let link_task = Arc::clone(&link);
        link.spawn(async move {
            coord
                .flush_session_push(&ws, &sid, &entry, &link_task, true)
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
        self.request_session_sync(
            link,
            gateway_base_url,
            session_id,
            RoostSessionDemand::TransientRead {
                retain_ms: self.idle_unsubscribe_ms,
            },
        );
    }

    pub fn request_session_sync(
        self: &Arc<Self>,
        link: Arc<WorkspaceCloudLink>,
        gateway_base_url: &str,
        session_id: String,
        demand: RoostSessionDemand,
    ) -> bool {
        self.request_session_sync_inner(link, gateway_base_url, session_id, demand)
            .is_some()
    }

    pub fn sync_session_for_read_blocking(
        self: &Arc<Self>,
        rt: &tokio::runtime::Handle,
        target: RoostReadSyncTarget<'_>,
        timeout_ms: u64,
        retain_ms: u64,
    ) -> PortResult<()> {
        let RoostReadSyncTarget {
            workspace_id,
            session_id,
            link,
            gateway_base_url,
        } = target;
        let _bucket_id = self.resolve_blocking_pull_bucket(workspace_id)?;
        let entry = self.get_or_register_entry(workspace_id, session_id, gateway_base_url)?;
        let key = (workspace_id.to_string(), session_id.to_string());
        let already_booted = self
            .sse_watchers
            .lock()
            .watchers
            .get(&key)
            .is_some_and(|w| !w.cancel.is_cancelled() && w.boot_signal.0.lock().is_some());

        let watcher = self.request_session_sync_inner(
            Arc::clone(&link),
            gateway_base_url,
            session_id.to_string(),
            RoostSessionDemand::TransientRead { retain_ms },
        );
        if timeout_ms == 0 {
            return Ok(());
        }

        if let Some(state) = watcher
            && !already_booted
        {
            let mut guard = state.boot_signal.0.lock();
            if guard.is_none()
                && state
                    .boot_signal
                    .1
                    .wait_for(&mut guard, Duration::from_millis(timeout_ms))
                    .timed_out()
            {
                lody_telemetry::tracing::debug!(
                    workspace_id = workspace_id,
                    session_id = session_id,
                    "on-demand initial roost sync timed out waiting for catchup"
                );
            }
            if let Some(res) = guard.as_ref() {
                return res.clone();
            }
            return Ok(());
        }

        let pull_done = Arc::new((Mutex::new(None::<PortResult<()>>), Condvar::new()));
        let done_cb = Arc::clone(&pull_done);
        let coord = Arc::clone(self);
        let ws_owned = workspace_id.to_string();
        let sid_owned = session_id.to_string();
        rt.spawn(async move {
            let res = async {
                let _permit = coord.join_semaphore.acquire().await.map_err(|_| {
                    PortError::new(PortErrorKind::Unavailable, "roost join semaphore closed")
                })?;
                let _guard = entry.lock.lock().await;
                let out = coord
                    .catchup_session_internal(&ws_owned, &sid_owned, &entry, &link)
                    .await?;
                if out.hole_exhausted {
                    Err(PortError::retryable(
                        "roost history stream still has pending dependencies after max hole repair attempts",
                        None,
                    ))
                } else {
                    Ok(())
                }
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
                workspace_id = workspace_id,
                session_id = session_id,
                "on-demand roost re-pull timed out waiting for catchup"
            );
        }
        if let Some(res) = guard.as_ref() {
            return res.clone();
        }
        Ok(())
    }

    pub fn flush_offline_workspace(self: &Arc<Self>, link: Arc<WorkspaceCloudLink>) {
        let ws = link.workspace_id.clone();
        let sessions = self.take_offline_sessions(&ws);
        for sid in sessions {
            self.notify_session_dirty(&ws, &sid, Some(Arc::clone(&link)));
        }
    }

    fn signal_boot(state: &RoostSseState, res: PortResult<()>) {
        let mut slot = state.boot_signal.0.lock();
        if slot.is_none() {
            *slot = Some(res);
            state.boot_signal.1.notify_all();
        }
    }

    fn cancel_and_signal_boot(state: &RoostSseState, reason: &str) {
        state.cancel.cancel();
        state.wake.notify_one();
        Self::signal_boot(
            state,
            Err(PortError::new(PortErrorKind::Unavailable, reason)),
        );
    }

    fn watcher_needs_stay_alive(&self, state: &RoostSseState) -> bool {
        if state.owner_pending.load(Ordering::SeqCst)
            || state.local_observers.load(Ordering::SeqCst) > 0
        {
            return true;
        }
        let now_mono = self.clock.now_monotonic_ms().as_u64();
        let mut guard = state.idle_until_mono_ms.lock();
        match *guard {
            Some(deadline) if deadline > now_mono => true,
            Some(_) => {
                *guard = None;
                false
            }
            None => false,
        }
    }

    fn create_sse_state(
        link: &WorkspaceCloudLink,
        now_mono: u64,
        owner_pending: bool,
        local_observers: usize,
        transient_retain_ms: Option<u64>,
        sse_after_boot: bool,
    ) -> Arc<RoostSseState> {
        let idle_until = transient_retain_ms.map(|ms| now_mono.saturating_add(ms));
        Arc::new(RoostSseState {
            cancel: link.cancel.child_token(),
            owner_pending: AtomicBool::new(owner_pending),
            local_observers: AtomicUsize::new(local_observers),
            sse_after_boot: AtomicBool::new(sse_after_boot),
            last_accessed_mono_ms: AtomicU64::new(now_mono),
            idle_until_mono_ms: Mutex::new(idle_until),
            wake: Arc::new(tokio::sync::Notify::new()),
            boot_signal: Arc::new((Mutex::new(None), Condvar::new())),
        })
    }

    fn promote_deferred_locked(
        &self,
        pool: &mut RoostWatcherPool,
        now_mono: u64,
    ) -> Vec<PromotedRoostWatcher> {
        let mut to_spawn = Vec::new();
        if self.max_resident_rooms == 0 {
            return to_spawn;
        }
        while pool.watchers.len() < self.max_resident_rooms {
            let Some(key) = pool.deferred_order.pop_front() else {
                break;
            };
            let Some(def) = pool.deferred.remove(&key) else {
                continue;
            };
            if def.link.cancel.is_cancelled() || def.link.auth.is_revoked() || !def.is_active() {
                continue;
            }
            if let Some(existing) = pool.watchers.get(&key) {
                if def.owner_pending {
                    existing.owner_pending.store(true, Ordering::SeqCst);
                    existing
                        .last_accessed_mono_ms
                        .store(now_mono, Ordering::SeqCst);
                    existing.sse_after_boot.store(true, Ordering::SeqCst);
                }
                if def.local_observers > 0 {
                    existing
                        .local_observers
                        .fetch_add(def.local_observers, Ordering::SeqCst);
                    existing
                        .last_accessed_mono_ms
                        .store(now_mono, Ordering::SeqCst);
                    existing.sse_after_boot.store(true, Ordering::SeqCst);
                }
                if let Some(ms) = def.transient_retain_ms {
                    existing
                        .last_accessed_mono_ms
                        .store(now_mono, Ordering::SeqCst);
                    existing.sse_after_boot.store(true, Ordering::SeqCst);
                    let deadline = now_mono.saturating_add(ms);
                    let mut guard = existing.idle_until_mono_ms.lock();
                    *guard = Some(guard.map_or(deadline, |prev| prev.max(deadline)));
                    existing.wake.notify_one();
                }
                continue;
            }
            let (ws, sid) = key;
            let Ok(entry) = self.get_or_register_entry(&ws, &sid, &def.gateway_base_url) else {
                continue;
            };
            let created = Self::create_sse_state(
                &def.link,
                now_mono,
                def.owner_pending,
                def.local_observers,
                def.transient_retain_ms,
                true,
            );
            pool.watchers
                .insert((ws, sid.clone()), Arc::clone(&created));
            to_spawn.push(PromotedRoostWatcher {
                link: def.link,
                session_id: sid,
                entry,
                state: created,
            });
        }
        to_spawn
    }

    fn drain_deferred_and_apply_evictions_locked(
        &self,
        pool: &mut RoostWatcherPool,
        now_mono: u64,
        evicted: &mut Vec<Arc<RoostSseState>>,
    ) -> Vec<PromotedRoostWatcher> {
        pool.purge_stale();
        if self.max_resident_rooms == 0 || pool.deferred.is_empty() {
            return Vec::new();
        }
        let target_len = self.max_resident_rooms.saturating_sub(pool.deferred.len());
        if !pool.evict_evictable_until(target_len, evicted)
            && pool.watchers.len() >= self.max_resident_rooms
        {
            return Vec::new();
        }
        self.promote_deferred_locked(pool, now_mono)
    }

    fn finish_pool_side_effects(
        self: &Arc<Self>,
        evicted: Vec<Arc<RoostSseState>>,
        cancel_reason: &str,
        to_spawn: Vec<PromotedRoostWatcher>,
    ) {
        for ev in evicted {
            Self::cancel_and_signal_boot(&ev, cancel_reason);
        }
        for promoted in to_spawn {
            self.spawn_sse_loop(
                promoted.link,
                promoted.session_id,
                promoted.entry,
                promoted.state,
            );
        }
    }

    fn release_watcher_on_exit(
        self: &Arc<Self>,
        ws: &str,
        sid: &str,
        expected: &Arc<RoostSseState>,
    ) {
        let key = (ws.to_string(), sid.to_string());
        let (evicted, to_spawn) = {
            let mut pool = self.sse_watchers.lock();
            if pool
                .watchers
                .get(&key)
                .is_some_and(|cur| Arc::ptr_eq(cur, expected))
            {
                pool.watchers.remove(&key);
            }
            let mut evicted = Vec::new();
            let now_mono = self.clock.now_monotonic_ms().as_u64();
            let to_spawn =
                self.drain_deferred_and_apply_evictions_locked(&mut pool, now_mono, &mut evicted);
            (evicted, to_spawn)
        };
        Self::cancel_and_signal_boot(expected, "roost session watcher exited");
        self.finish_pool_side_effects(
            evicted,
            "roost watcher evicted for deferred demand",
            to_spawn,
        );
    }

    fn maybe_release_watcher(self: &Arc<Self>, ws: &str, sid: &str, expected: &Arc<RoostSseState>) {
        if self.watcher_needs_stay_alive(expected) {
            return;
        }
        let key = (ws.to_string(), sid.to_string());
        let (removed, evicted, to_spawn) = {
            let mut pool = self.sse_watchers.lock();
            let removed = if pool
                .watchers
                .get(&key)
                .is_some_and(|cur| Arc::ptr_eq(cur, expected))
                && !self.watcher_needs_stay_alive(expected)
            {
                pool.watchers.remove(&key)
            } else {
                None
            };
            let mut evicted = Vec::new();
            let now_mono = self.clock.now_monotonic_ms().as_u64();
            let to_spawn =
                self.drain_deferred_and_apply_evictions_locked(&mut pool, now_mono, &mut evicted);
            (removed, evicted, to_spawn)
        };
        if let Some(watcher) = removed {
            Self::cancel_and_signal_boot(&watcher, "roost session watcher released");
        }
        self.finish_pool_side_effects(
            evicted,
            "roost watcher evicted for deferred demand",
            to_spawn,
        );
    }

    fn apply_demand_to_existing(
        &self,
        state: &RoostSseState,
        demand: RoostSessionDemand,
        now_mono: u64,
    ) {
        match demand {
            RoostSessionDemand::OwnerPending(pending) => {
                state.owner_pending.store(pending, Ordering::SeqCst);
                if pending {
                    state
                        .last_accessed_mono_ms
                        .store(now_mono, Ordering::SeqCst);
                    state.sse_after_boot.store(true, Ordering::SeqCst);
                } else if state.local_observers.load(Ordering::SeqCst) == 0 {
                    let deadline = now_mono.saturating_add(self.idle_unsubscribe_ms);
                    let mut guard = state.idle_until_mono_ms.lock();
                    *guard = Some(guard.map_or(deadline, |prev| prev.min(deadline)));
                    state.wake.notify_one();
                }
            }
            RoostSessionDemand::RetainObserver => {
                state.local_observers.fetch_add(1, Ordering::SeqCst);
                state
                    .last_accessed_mono_ms
                    .store(now_mono, Ordering::SeqCst);
                state.sse_after_boot.store(true, Ordering::SeqCst);
            }
            RoostSessionDemand::ReleaseObserver => {
                if state.local_observers.load(Ordering::SeqCst) > 0 {
                    state.local_observers.fetch_sub(1, Ordering::SeqCst);
                }
                if state.local_observers.load(Ordering::SeqCst) == 0
                    && !state.owner_pending.load(Ordering::SeqCst)
                {
                    let deadline = now_mono.saturating_add(self.idle_unsubscribe_ms);
                    let mut guard = state.idle_until_mono_ms.lock();
                    if guard.is_none() {
                        *guard = Some(deadline);
                    }
                    state.wake.notify_one();
                }
            }
            RoostSessionDemand::TransientRead { retain_ms } => {
                state
                    .last_accessed_mono_ms
                    .store(now_mono, Ordering::SeqCst);
                if retain_ms > 0 {
                    state.sse_after_boot.store(true, Ordering::SeqCst);
                    let deadline = now_mono.saturating_add(retain_ms);
                    let mut guard = state.idle_until_mono_ms.lock();
                    *guard = Some(guard.map_or(deadline, |prev| prev.max(deadline)));
                    state.wake.notify_one();
                }
            }
        }
    }

    fn request_session_sync_inner(
        self: &Arc<Self>,
        link: Arc<WorkspaceCloudLink>,
        gateway_base_url: &str,
        session_id: String,
        demand: RoostSessionDemand,
    ) -> Option<Arc<RoostSseState>> {
        if link.cancel.is_cancelled() || link.auth.is_revoked() {
            return None;
        }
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
                return None;
            }
        };

        let key = (workspace_id.clone(), session_id.clone());
        let now_mono = self.clock.now_monotonic_ms().as_u64();
        let mut evicted: Vec<Arc<RoostSseState>> = Vec::new();
        let mut to_spawn: Vec<PromotedRoostWatcher> = Vec::new();
        let mut spawn_state: Option<Arc<RoostSseState>> = None;

        let state = {
            let mut pool = self.sse_watchers.lock();
            pool.purge_stale();
            if let Some(existing) = pool.watchers.get(&key).cloned() {
                pool.deferred.remove(&key);
                pool.deferred_order.retain(|k| k != &key);
                self.apply_demand_to_existing(&existing, demand, now_mono);
                if matches!(
                    demand,
                    RoostSessionDemand::OwnerPending(false) | RoostSessionDemand::ReleaseObserver
                ) {
                    to_spawn = self.drain_deferred_and_apply_evictions_locked(
                        &mut pool,
                        now_mono,
                        &mut evicted,
                    );
                }
                existing
            } else {
                if matches!(
                    demand,
                    RoostSessionDemand::OwnerPending(false) | RoostSessionDemand::ReleaseObserver
                ) {
                    pool.apply_cancellation_to_deferred(&key, demand);
                    return None;
                }
                if self.max_resident_rooms == 0 {
                    return None;
                }
                let target_len = self.max_resident_rooms.saturating_sub(1);
                if !pool.evict_evictable_until(target_len, &mut evicted) {
                    pool.enqueue_or_update_deferred(key, link, gateway_base_url, demand);
                    drop(pool);
                    for ev in evicted {
                        Self::cancel_and_signal_boot(&ev, "roost watcher evicted");
                    }
                    return None;
                }
                let transient_retain_ms = match demand {
                    RoostSessionDemand::TransientRead { retain_ms } if retain_ms > 0 => {
                        Some(retain_ms)
                    }
                    _ => None,
                };
                let sse_after_boot = !matches!(
                    demand,
                    RoostSessionDemand::TransientRead { retain_ms } if retain_ms == 0
                );
                let created = Self::create_sse_state(
                    &link,
                    now_mono,
                    matches!(demand, RoostSessionDemand::OwnerPending(true)),
                    usize::from(matches!(demand, RoostSessionDemand::RetainObserver)),
                    transient_retain_ms,
                    sse_after_boot,
                );
                pool.deferred.remove(&key);
                pool.deferred_order.retain(|k| k != &key);
                pool.watchers.insert(key, Arc::clone(&created));
                spawn_state = Some(Arc::clone(&created));
                created
            }
        };

        for ev in evicted {
            Self::cancel_and_signal_boot(&ev, "roost watcher evicted by LRU limit");
        }
        for promoted in to_spawn {
            self.spawn_sse_loop(
                promoted.link,
                promoted.session_id,
                promoted.entry,
                promoted.state,
            );
        }

        if let Some(created) = spawn_state {
            self.spawn_sse_loop(link, session_id, entry, created);
        } else if matches!(
            demand,
            RoostSessionDemand::OwnerPending(false) | RoostSessionDemand::ReleaseObserver
        ) && !state.cancel.is_cancelled()
        {
            self.maybe_release_watcher(&workspace_id, &session_id, &state);
        }

        Some(state)
    }

    fn spawn_sse_loop(
        self: &Arc<Self>,
        link: Arc<WorkspaceCloudLink>,
        session_id: String,
        entry: Arc<RoostSessionEntry>,
        state: Arc<RoostSseState>,
    ) {
        struct WatcherExitGuard {
            coord: Arc<RoostTransportCoordinator>,
            ws: String,
            sid: String,
            state: Arc<RoostSseState>,
        }
        impl Drop for WatcherExitGuard {
            fn drop(&mut self) {
                self.coord
                    .release_watcher_on_exit(&self.ws, &self.sid, &self.state);
            }
        }

        let reaper_coord = Arc::clone(self);
        let reaper_ws = link.workspace_id.clone();
        let reaper_sid = session_id.clone();
        let reaper_state = Arc::clone(&state);
        let reaper_link = Arc::clone(&link);
        reaper_link.spawn(async move {
            loop {
                if reaper_state.cancel.is_cancelled() {
                    return;
                }
                let deadline_opt = *reaper_state.idle_until_mono_ms.lock();
                if let Some(deadline) = deadline_opt {
                    let now = reaper_coord.clock.now_monotonic_ms().as_u64();
                    if now >= deadline {
                        reaper_coord.maybe_release_watcher(&reaper_ws, &reaper_sid, &reaper_state);
                        if reaper_state.cancel.is_cancelled() {
                            return;
                        }
                    } else {
                        tokio::select! {
                            _ = reaper_state.cancel.cancelled() => return,
                            _ = reaper_state.wake.notified() => {}
                            _ = tokio::time::sleep(Duration::from_millis(deadline - now)) => {}
                        }
                        continue;
                    }
                }
                tokio::select! {
                    _ = reaper_state.cancel.cancelled() => return,
                    _ = reaper_state.wake.notified() => {}
                }
            }
        });

        let coord = Arc::clone(self);
        let spawn_link = Arc::clone(&link);
        spawn_link.spawn(async move {
            let ws = link.workspace_id.clone();
            let _exit_guard = WatcherExitGuard {
                coord: Arc::clone(&coord),
                ws: ws.clone(),
                sid: session_id.clone(),
                state: Arc::clone(&state),
            };
            let mut backoff = StreamBackoff::new(StreamBackoff::seed_for(
                0x524F_4F53_5453_5345,
                &[&coord.machine_id, &ws, &session_id],
            ));

            let permit = tokio::select! {
                _ = state.cancel.cancelled() => return,
                _ = link.cancel.cancelled() => return,
                res = coord.join_semaphore.acquire() => match res {
                    Ok(p) => p,
                    Err(_) => return,
                }
            };

            let mut offset = loop {
                if state.cancel.is_cancelled()
                    || link.cancel.is_cancelled()
                    || link.auth.is_revoked()
                {
                    return;
                }
                match coord.resolve_roost_pull_bucket(&ws).await {
                    Ok(_) => {}
                    Err(err) => {
                        lody_telemetry::tracing::info!(
                            workspace_id = %ws,
                            session_id = %session_id,
                            error = %err,
                            "roost stream catchup disabled for workspace"
                        );
                        Self::signal_boot(&state, Err(err));
                        return;
                    }
                }
                let catchup_res = {
                    let _guard = entry.lock.lock().await;
                    coord
                        .catchup_session_internal(&ws, &session_id, &entry, &link)
                        .await
                };
                match catchup_res {
                    Ok(out) => {
                        if out.hole_exhausted {
                            Self::signal_boot(
                                &state,
                                Err(PortError::retryable(
                                    "roost history stream still has pending dependencies after max hole repair attempts",
                                    None,
                                )),
                            );
                        } else {
                            Self::signal_boot(&state, Ok(()));
                        }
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
                        break out.offset;
                    }
                    Err(err)
                        if err.disposition.is_auth_revoked()
                            || err.kind == PortErrorKind::Forbidden
                            || err.kind == PortErrorKind::CapabilityUnavailable =>
                    {
                        Self::signal_boot(&state, Err(err));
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
                            _ = state.cancel.cancelled() => return,
                            _ = link.cancel.cancelled() => return,
                            _ = tokio::time::sleep(delay) => {}
                        }
                    }
                }
            };
            drop(permit);

            if !state.sse_after_boot.load(Ordering::SeqCst)
                || !coord.watcher_needs_stay_alive(&state)
            {
                return;
            }

            backoff = StreamBackoff::new(StreamBackoff::seed_for(
                0x524F_4F53_5453_5345,
                &[&coord.machine_id, &ws, &session_id],
            ));

            loop {
                if state.cancel.is_cancelled()
                    || link.cancel.is_cancelled()
                    || link.auth.is_revoked()
                {
                    return;
                }
                if coord.resolve_roost_pull_bucket(&ws).await.and_then(|bucket| entry.check_bucket(bucket)).is_err() {
                    return;
                }
                let refresher = coord.current_token_refresher();
                let snap = match link
                    .auth
                    .current_or_proactive_refresh(refresher.as_ref())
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
                            _ = state.cancel.cancelled() => return,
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
                let hole_repair_needed = Arc::new(AtomicBool::new(false));
                let room_has_pending_deps = Arc::new(AtomicBool::new(
                    entry.hole_repair_attempts.load(Ordering::SeqCst) > 0
                        || entry.resume_after_hole_offset.lock().is_some(),
                ));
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
                let hole_repair_cb = Arc::clone(&hole_repair_needed);
                let room_has_pending_deps_cb = Arc::clone(&room_has_pending_deps);

                let sse_cancel = state.cancel.child_token();
                let mut state_watch = coord
                    .e2ee_provider
                    .read()
                    .as_ref()
                    .and_then(|provider| provider.subscribe_state_changes());
                let res = {
                    let sse_fut = coord.streams.open_crdt_sse_once(
                        &sse_url,
                        snap.token.expose_secret(),
                        &sse_cancel,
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
                            let hole_repair_cb = Arc::clone(&hole_repair_cb);
                            let room_has_pending_deps_cb = Arc::clone(&room_has_pending_deps_cb);
                            async move {
                                if ev.event_type == "control" {
                                    if !hole_repair_cb.load(Ordering::SeqCst)
                                        && let Ok(val) = serde_json::from_str::<Value>(&ev.data)
                                        && let Some(next) =
                                            val.get("streamNextOffset").and_then(Value::as_str)
                                    {
                                        let changed = *offset_cb.lock() != next;
                                        if changed {
                                            if room_has_pending_deps_cb.load(Ordering::SeqCst) {
                                                *offset_cb.lock() = next.to_string();
                                                *entry_cb.resume_after_hole_offset.lock() =
                                                    Some(next.to_string());
                                            } else {
                                                let persist_res = {
                                                    let _guard = entry_cb.lock.lock().await;
                                                    coord_cb
                                                        .persist_index_value(
                                                            entry_cb.bucket_id, &ws_cb,
                                                            &sid_cb,
                                                            ROOST_INBOUND_OFFSET_INDEX_TABLE,
                                                            entry_cb.inbound_offset_key(),
                                                            next.as_bytes().to_vec(),
                                                        )
                                                        .await
                                                };
                                                match persist_res {
                                                    Ok(()) => {
                                                        *offset_cb.lock() = next.to_string();
                                                    }
                                                    Err(err) => {
                                                        import_failed_cb
                                                            .store(true, Ordering::SeqCst);
                                                        return Err(err);
                                                    }
                                                }
                                            }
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
                                            .import_frames_and_notify(entry_cb.bucket_id, &ws_cb, &sid_cb, items)
                                            .await
                                    };
                                    match import_res {
                                        Ok(outcome) => {
                                            if outcome.has_pending_dependencies {
                                                room_has_pending_deps_cb
                                                    .store(true, Ordering::SeqCst);
                                                if entry_cb
                                                    .hole_repair_attempts
                                                    .load(Ordering::SeqCst)
                                                    < coord_cb.max_hole_repairs
                                                {
                                                    hole_repair_cb.store(true, Ordering::SeqCst);
                                                    import_failed_cb.store(true, Ordering::SeqCst);
                                                    return Err(PortError::retryable(
                                                        "roost sse import has pending dependencies",
                                                        None,
                                                    ));
                                                }
                                                // Quota exhausted: keep SSE open so subsequent frames
                                                // arrive immediately without reconnect backoff, while
                                                // holding durable cursor before the unstored gap.
                                            } else {
                                                let had_resume = entry_cb
                                                    .resume_after_hole_offset
                                                    .lock()
                                                    .is_some();
                                                if had_resume {
                                                    let latest = offset_cb.lock().clone();
                                                    if latest != "-1" {
                                                        let persist_res = {
                                                            let _guard = entry_cb.lock.lock().await;
                                                            coord_cb
                                                                .persist_index_value(
                                                                    entry_cb.bucket_id, &ws_cb,
                                                                    &sid_cb,
                                                                    ROOST_INBOUND_OFFSET_INDEX_TABLE,
                                                                    entry_cb.inbound_offset_key(),
                                                                    latest.as_bytes().to_vec(),
                                                                )
                                                                .await
                                                        };
                                                        if let Err(err) = persist_res {
                                                            import_failed_cb
                                                                .store(true, Ordering::SeqCst);
                                                            return Err(err);
                                                        }
                                                    }
                                                    *entry_cb.resume_after_hole_offset.lock() =
                                                        None;
                                                }
                                                room_has_pending_deps_cb
                                                    .store(false, Ordering::SeqCst);
                                                entry_cb
                                                    .hole_repair_attempts
                                                    .store(0, Ordering::SeqCst);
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
                    );
                    tokio::pin!(sse_fut);
                    loop {
                        tokio::select! {
                            res = &mut sse_fut => break res,
                            _ = link.cancel.cancelled() => {
                                sse_cancel.cancel();
                            }
                            changed = async {
                                match state_watch.as_mut() {
                                    Some(rx) => rx.changed().await.is_ok(),
                                    None => std::future::pending().await,
                                }
                            } => {
                                if !changed {
                                    state_watch = None;
                                } else if coord.resolve_roost_pull_bucket(&ws).await.and_then(|bucket| entry.check_bucket(bucket)).is_err() {
                                    sse_cancel.cancel();
                                }
                            }
                        }
                    }
                };

                if coord.resolve_roost_pull_bucket(&ws).await.and_then(|bucket| entry.check_bucket(bucket)).is_err() {
                    return;
                }

                offset = next_offset_holder.lock().clone();
                if state.cancel.is_cancelled() || link.cancel.is_cancelled() {
                    return;
                }

                let stream_gone = matches!(res, Ok(SseOutcome::StreamGone));
                let trigger_hole_repair = hole_repair_needed.load(Ordering::SeqCst)
                    && entry.hole_repair_attempts.load(Ordering::SeqCst) < coord.max_hole_repairs;
                if stream_gone || trigger_hole_repair {
                    if stream_gone {
                        entry.hole_repair_attempts.store(0, Ordering::SeqCst);
                        *entry.resume_after_hole_offset.lock() = None;
                        let reset_res = {
                            let _guard = entry.lock.lock().await;
                            coord
                                .persist_index_value(
                                    entry.bucket_id, &ws,
                                    &session_id,
                                    ROOST_INBOUND_OFFSET_INDEX_TABLE,
                                    entry.inbound_offset_key(),
                                    b"-1".to_vec(),
                                )
                                .await
                        };
                        if let Err(err) = reset_res {
                            let now_mono = coord.clock.now_monotonic_ms().as_u64();
                            let delay =
                                backoff.on_connection_closed(None, now_mono, err.retry_after_ms());
                            tokio::select! {
                                _ = state.cancel.cancelled() => return,
                                _ = link.cancel.cancelled() => return,
                                _ = tokio::time::sleep(delay) => {}
                            }
                            continue;
                        }
                    } else {
                        let attempt = entry.hole_repair_attempts.fetch_add(1, Ordering::SeqCst) + 1;
                        coord.hole_repairs_triggered.fetch_add(1, Ordering::SeqCst);
                        *entry.resume_after_hole_offset.lock() = Some("-1".to_string());
                        lody_telemetry::tracing::warn!(
                            workspace_id = %ws,
                            session_id = %session_id,
                            attempt = attempt,
                            max_attempts = coord.max_hole_repairs,
                            "roost sse import detected pending dependencies; resetting in-memory cursor for hole repair"
                        );
                    }
                    let _repair_permit = tokio::select! {
                        _ = state.cancel.cancelled() => return,
                        _ = link.cancel.cancelled() => return,
                        res = coord.join_semaphore.acquire() => match res {
                            Ok(p) => p,
                            Err(_) => return,
                        }
                    };
                    let catchup_after_gone = {
                        let _guard = entry.lock.lock().await;
                        coord
                            .catchup_session_internal(&ws, &session_id, &entry, &link)
                            .await
                    };
                    match catchup_after_gone {
                        Ok(out) => {
                            offset = out.offset;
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
                                    _ = state.cancel.cancelled() => return,
                                    _ = link.cancel.cancelled() => return,
                                    _ = tokio::time::sleep(delay) => {}
                                }
                            }
                            continue;
                        }
                    }
                }

                let est = if import_failed.load(Ordering::SeqCst)
                    || matches!(&res, Err(err) if err.code == ErrorCode::Timeout)
                {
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
                        let refresher = coord.current_token_refresher();
                        match link
                            .auth
                            .on_gateway_unauthorized(
                                snap.generation,
                                &err.message,
                                refresher.as_ref(),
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
                        _ = state.cancel.cancelled() => return,
                        _ = link.cancel.cancelled() => return,
                        _ = tokio::time::sleep(reconnect_delay) => {}
                    }
                }
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::CloudEnvConfig;
    use crate::cloud_config::CloudSessionConfig;
    use crate::cloud_link::{SecretString, TokenSnapshot};
    use lody_ports::{DataPlaneDelta, DataPlaneSyncResult, RoostExportFramesBatch, VirtualClock};
    use serde_json::json;
    use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
    use tokio::net::TcpListener;
    use tokio::sync::watch;

    struct NoopPushSink;
    impl DataPlanePushSink for NoopPushSink {
        fn notify_room_updated(&self, _ws: &str, _room: DataPlaneRoom) {}
        fn push_session_presence(&self, _ws: &str, _session_id: &str, _presence: Option<Value>) {}
    }

    type TestIndexMap = Mutex<BTreeMap<(String, String, Vec<u8>), Vec<u8>>>;

    struct FailingOffsetSyncPort {
        indexes: TestIndexMap,
        fail_remaining: AtomicU32,
        failed_writes_tx: watch::Sender<u32>,
        persisted_v2_tx: watch::Sender<bool>,
    }

    impl DataPlaneSyncPort for FailingOffsetSyncPort {
        fn roost_is_plaintext_sync_allowed(&self, _ws: &WorkspaceId) -> PortResult<bool> {
            Ok(true)
        }

        fn export_room_delta(
            &self,
            _ws: &WorkspaceId,
            _room: &DataPlaneRoom,
            _have_version: Option<&str>,
        ) -> PortResult<DataPlaneSyncResult> {
            Ok(DataPlaneSyncResult {
                server_version: None,
                payload: None,
            })
        }

        fn import_room_delta(
            &self,
            _ws: &WorkspaceId,
            _room: &DataPlaneRoom,
            _payload: DataPlaneDelta,
        ) -> PortResult<Option<String>> {
            Ok(None)
        }

        fn roost_export_local_frames(
            &self,
            _ws: lody_ports::RoostSyncScope<'_>,
            _sid: &str,
            after_cursor: u64,
            _max_bytes: usize,
        ) -> PortResult<RoostExportFramesBatch> {
            Ok(RoostExportFramesBatch {
                frames: Vec::new(),
                next_cursor: after_cursor,
                has_more: false,
            })
        }

        fn roost_import_remote_frames(
            &self,
            _ws: lody_ports::RoostSyncScope<'_>,
            _sid: &str,
            _frames: &[Vec<u8>],
        ) -> PortResult<RoostImportFramesOutcome> {
            Ok(RoostImportFramesOutcome {
                changed: false,
                remote_changes_applied: false,
                has_pending_dependencies: false,
                latest_cursor: 0,
            })
        }

        fn roost_read_sync_index(
            &self,
            _ws: lody_ports::RoostSyncScope<'_>,
            sid: &str,
            table: &str,
            key: &[u8],
        ) -> PortResult<Option<Vec<u8>>> {
            Ok(self
                .indexes
                .lock()
                .get(&(sid.to_string(), table.to_string(), key.to_vec()))
                .cloned())
        }

        fn roost_cas_sync_index(
            &self,
            _ws: lody_ports::RoostSyncScope<'_>,
            sid: &str,
            table: &str,
            key: &[u8],
            expected: Option<&[u8]>,
            new_value: &[u8],
        ) -> PortResult<bool> {
            if new_value == b"00000000000000000002" {
                let prev = self.fail_remaining.load(Ordering::SeqCst);
                if prev > 0
                    && self
                        .fail_remaining
                        .compare_exchange(prev, prev - 1, Ordering::SeqCst, Ordering::SeqCst)
                        .is_ok()
                {
                    self.failed_writes_tx.send_modify(|n| *n += 1);
                    return Err(PortError::retryable(
                        "injected offset persistence failure",
                        None,
                    ));
                }
            }
            let mut g = self.indexes.lock();
            let k = (sid.to_string(), table.to_string(), key.to_vec());
            if g.get(&k).map(Vec::as_slice) != expected {
                return Ok(false);
            }
            g.insert(k, new_value.to_vec());
            if new_value == b"00000000000000000002" {
                self.persisted_v2_tx.send_replace(true);
            }
            Ok(true)
        }
    }

    async fn advance_virtual(dur: Duration) {
        tokio::time::pause();
        tokio::time::advance(dur).await;
        tokio::time::resume();
    }

    #[tokio::test(flavor = "current_thread")]
    async fn sse_control_offset_persist_failure_sets_failure_flag_and_preserves_unconfirmed_offset()
    {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());

        let sse_offsets = Arc::new(Mutex::new(Vec::<String>::new()));
        let (sse_conn_tx, mut sse_conn_rx) = watch::channel(0u32);
        let (sse_closed_tx, mut sse_closed_rx) = watch::channel(0u32);
        let (send_control_tx, send_control_rx) = watch::channel(0u32);
        let (failed_writes_tx, mut failed_writes_rx) = watch::channel(0u32);
        let (persisted_v2_tx, mut persisted_v2_rx) = watch::channel(false);

        let server = {
            let sse_offsets = Arc::clone(&sse_offsets);
            tokio::spawn(async move {
                loop {
                    let Ok((mut sock, _)) = listener.accept().await else {
                        break;
                    };
                    let sse_offsets = Arc::clone(&sse_offsets);
                    let sse_conn_tx = sse_conn_tx.clone();
                    let sse_closed_tx = sse_closed_tx.clone();
                    let mut send_control_rx = send_control_rx.clone();
                    tokio::spawn(async move {
                        let mut buf = vec![0u8; 4096];
                        let n = sock.read(&mut buf).await.unwrap_or(0);
                        if n == 0 {
                            return;
                        }
                        let req = String::from_utf8_lossy(&buf[..n]);
                        let first_line = req.lines().next().unwrap_or("");
                        let path_and_query = first_line.split_whitespace().nth(1).unwrap_or("");
                        if path_and_query.contains("live=sse") {
                            let req_offset = path_and_query
                                .split("offset=")
                                .nth(1)
                                .unwrap_or("")
                                .split('&')
                                .next()
                                .unwrap_or("")
                                .to_string();
                            sse_offsets.lock().push(req_offset);
                            let mut conn_num = 0u32;
                            sse_conn_tx.send_modify(|n| {
                                *n += 1;
                                conn_num = *n;
                            });
                            let head = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-cache\r\nConnection: close\r\n\r\n";
                            if sock.write_all(head.as_bytes()).await.is_err() {
                                return;
                            }
                            drop(send_control_rx.wait_for(|v| *v >= conn_num).await);
                            let ev = "event: control\ndata: {\"streamNextOffset\":\"00000000000000000002\"}\n\n";
                            drop(sock.write_all(ev.as_bytes()).await);
                            let mut sink = [0u8; 16];
                            drop(sock.read(&mut sink).await);
                            sse_closed_tx.send_modify(|n| *n += 1);
                        } else {
                            let head = "HTTP/1.1 200 OK\r\nContent-Length: 0\r\nStream-Next-Offset: 00000000000000000001\r\nStream-Up-To-Date: true\r\nConnection: close\r\n\r\n";
                            drop(sock.write_all(head.as_bytes()).await);
                            drop(sock.shutdown().await);
                        }
                    });
                }
            })
        };

        let temp = tempfile::tempdir().unwrap();
        std::fs::write(
            temp.path().join("credentials.json"),
            json!({ "token": "cli_tok", "user": { "id": "u_persist" } }).to_string(),
        )
        .unwrap();
        let env = CloudEnvConfig {
            is_cloud_platform: true,
            auth_url: Some(origin.clone()),
            auth_site_url: Some(origin.clone()),
            server_url: Some(origin.clone()),
            loro_streams_ws_enabled: false,
            https_proxy: None,
            no_proxy: Vec::new(),
        };
        let cfg = CloudSessionConfig::resolve(&env, temp.path()).unwrap();
        let convex = Arc::new(ConvexAsyncClient::new(cfg).unwrap());
        let network = BackendNetworkPolicy::default();
        let streams_http = StreamsHttpClient::new(&network).unwrap();
        let sync_port = Arc::new(FailingOffsetSyncPort {
            indexes: Mutex::new(BTreeMap::new()),
            fail_remaining: AtomicU32::new(3),
            failed_writes_tx,
            persisted_v2_tx,
        });
        let virtual_clock = Arc::new(VirtualClock::new(1_760_000_000_000));
        let coord = Arc::new(
            RoostTransportCoordinator::with_limits(
                Arc::clone(&sync_port) as Arc<dyn DataPlaneSyncPort>,
                Arc::clone(&virtual_clock) as Arc<dyn ClockPort>,
                Arc::new(|_, _| {}),
                Arc::new(NoopPushSink),
                streams_http,
                &network,
                convex,
                "m_persist".to_string(),
                30_000,
                ROOST_MAX_RESIDENT_ROOMS,
                ROOST_MAX_CONCURRENT_JOINS,
            )
            .unwrap(),
        );

        let root_cancel = CancellationToken::new();
        let gw = format!("{origin}/gw");
        let link = WorkspaceCloudLink::new(
            "ws_persist",
            TokenSnapshot {
                token: SecretString::new("tok_persist"),
                gateway_base_url: gw.clone(),
                generation: 1,
                exp_ms: 1_760_003_600_000,
            },
            Arc::clone(&virtual_clock) as Arc<dyn ClockPort>,
            &root_cancel,
        );

        let _ = coord.request_session_sync_inner(
            Arc::clone(&link),
            &gw,
            "s_persist".to_string(),
            RoostSessionDemand::RetainObserver,
        );

        // Compute the expected deterministic backoff delays when `est = None` (import_failed = true)
        // across three consecutive persist failures even though each stream stayed open 35s (>30s).
        let mut expected_backoff = StreamBackoff::new(StreamBackoff::seed_for(
            0x524F_4F53_5453_5345,
            &["m_persist", "ws_persist", "s_persist"],
        ));
        let mut expected_delays = Vec::new();
        for i in 1..=3u64 {
            expected_delays.push(expected_backoff.on_connection_closed(None, i * 35_000, None));
        }
        assert!(
            expected_delays
                .iter()
                .any(|d| *d > Duration::from_millis(1_000)),
            "expected escalated failure backoff > 1s across 3 attempts, got {expected_delays:?}"
        );

        let stream_id = roost_history_stream_id("ws_persist", "s_persist").unwrap();
        let offset_key = roost_inbound_offset_key(&stream_id);

        for attempt in 1..=3u32 {
            let _ = sse_conn_rx.wait_for(|v| *v >= attempt).await.unwrap();
            assert_eq!(
                sse_offsets.lock().last().map(String::as_str),
                Some("00000000000000000001"),
                "SSE attempt {attempt} must reconnect from confirmed offset 1 without skipping"
            );
            // Advance virtual clock beyond STREAM_STABLE_CONNECTION_MS (30s) before failing persist.
            virtual_clock.advance_ms(35_000);
            send_control_tx.send_replace(attempt);
            let _ = failed_writes_rx.wait_for(|v| *v >= attempt).await.unwrap();
            let _ = sse_closed_rx.wait_for(|v| *v >= attempt).await.unwrap();
            // Let the SSE watcher enter its backoff sleep after dropping the response stream.
            for _ in 0..8 {
                tokio::task::yield_now().await;
            }

            // Durable offset must remain at confirmed offset 1.
            let stored = sync_port
                .roost_read_sync_index(
                    lody_ports::RoostSyncScope::Plaintext(&WorkspaceId("ws_persist".to_string())),
                    "s_persist",
                    ROOST_INBOUND_OFFSET_INDEX_TABLE,
                    &offset_key,
                )
                .unwrap();
            assert_eq!(stored.as_deref(), Some(b"00000000000000000001".as_slice()));

            let expected_delay = expected_delays[(attempt - 1) as usize];
            if expected_delay > Duration::from_millis(1_000) {
                // If `import_failed` had NOT been set, `est = Some(...)` after 35s would have
                // reset `attempt = 0` and reconnected within <= 1s. Advancing 1.05s must NOT
                // trigger reconnect yet when backoff escalated above 1s.
                advance_virtual(Duration::from_millis(1_050)).await;
                for _ in 0..8 {
                    tokio::task::yield_now().await;
                }
                assert_eq!(
                    *sse_conn_rx.borrow(),
                    attempt,
                    "backoff must not reset as healthy connection after persist_index_value failure"
                );
            }
            // Advance past the full failure backoff so the next reconnect proceeds cleanly.
            advance_virtual(expected_delay + Duration::from_millis(50)).await;
        }

        // Attempt 4: storage has recovered; SSE still replays from offset 1 and now commits offset 2.
        let _ = sse_conn_rx.wait_for(|v| *v >= 4).await.unwrap();
        assert_eq!(
            sse_offsets.lock().as_slice(),
            [
                "00000000000000000001",
                "00000000000000000001",
                "00000000000000000001",
                "00000000000000000001",
            ]
        );
        send_control_tx.send_replace(4);
        let _ = persisted_v2_rx.wait_for(|v| *v).await.unwrap();
        let final_stored = sync_port
            .roost_read_sync_index(
                lody_ports::RoostSyncScope::Plaintext(&WorkspaceId("ws_persist".to_string())),
                "s_persist",
                ROOST_INBOUND_OFFSET_INDEX_TABLE,
                &offset_key,
            )
            .unwrap();
        assert_eq!(
            final_stored.as_deref(),
            Some(b"00000000000000000002".as_slice())
        );

        root_cancel.cancel();
        server.abort();
    }
}
