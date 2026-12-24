//! Incremental Flock sync cache and register-change watcher for [`crate::LoroEngineHub`].
//!
//! Avoids full-room `FlockExportRaw` + Base64 + `Flock::strict_from_file` round-trips on
//! steady-state `export_room_delta` calls by tracking each Flock room's `room_tx_id`,
//! authoritative version vector, and a byte-bounded journal of recent register changes
//! fed by an in-process `FlockSubscribeChanges { skip_snapshot: true, registers: true }`
//! stream and by `import_room_delta` fast-paths.

use crate::data_plane::{encode_flock_vv, merge_hlc_into_vv};
use crate::hub::wire_to_value;
use flock::{ExportBundle, ExportRecord, Hlc, VersionVector as FlockVersionVector};
use lody_ports::{
    DataPlaneDelta, DataPlaneSyncResult, PortError, PortErrorKind, PortResult,
    WireChunkExportOutcome,
};
use loro_repo_engine::{ClientRequest, RepoEngine, RoomKey, RoomKind, RpcResult};
use loro_repo_types::{ClientEnvelope, ServerMessage, TxId, WireValue};
use parking_lot::{Condvar, Mutex};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::mpsc;

const FLOCK_SYNC_RECENT_MAX_BYTES: usize = 512 * 1024;
const FLOCK_SYNC_RECENT_MAX_ENTRIES: usize = 2048;
const WATCHER_WAIT_SLICE: Duration = Duration::from_millis(32);
const WATCHER_WAIT_MAX_SLICES: usize = 8;
const IN_PROCESS_DUPLEX_BUF_BYTES: usize = 128 * 1024;
const IN_PROCESS_MAX_FRAME_BYTES: usize = 16 * 1024 * 1024;

type RoomCacheKey = (String, RoomKind, String);

#[derive(Clone)]
pub(crate) struct CachedFlockRegister {
    pub(crate) record: ExportRecord,
    pub(crate) peer_id: String,
    pub(crate) hlc: Hlc,
    pub(crate) approx_bytes: usize,
}

impl CachedFlockRegister {
    pub(crate) fn from_record(record: ExportRecord, peer_id: String, hlc: Hlc) -> Self {
        let approx_bytes = estimate_record_bytes(&record, &peer_id);
        Self {
            record,
            peer_id,
            hlc,
            approx_bytes,
        }
    }
}

fn estimate_record_bytes(record: &ExportRecord, peer_id: &str) -> usize {
    let data_bytes = record.d.as_ref().map(estimate_json_bytes).unwrap_or(0);
    let meta_bytes = record
        .m
        .as_ref()
        .map(|map| {
            map.iter()
                .map(|(k, v)| k.len() + estimate_json_bytes(v) + 16)
                .sum::<usize>()
        })
        .unwrap_or(0);
    record.c.len() + peer_id.len() + data_bytes + meta_bytes + 64
}

fn estimate_json_bytes(value: &Value) -> usize {
    match value {
        Value::Null | Value::Bool(_) => 8,
        Value::Number(_) => 16,
        Value::String(s) => s.len() + 24,
        Value::Array(arr) => 24 + arr.iter().map(estimate_json_bytes).sum::<usize>(),
        Value::Object(map) => {
            24 + map
                .iter()
                .map(|(k, v)| k.len() + estimate_json_bytes(v) + 16)
                .sum::<usize>()
        }
    }
}

pub(crate) fn hlc_dominated_by(have: &FlockVersionVector, peer_id: &str, hlc: Hlc) -> bool {
    have.get(peer_id).is_some_and(|cur| {
        (cur.physical_time, cur.logical_counter) >= (hlc.physical_time, hlc.logical_counter)
    })
}

pub(crate) fn flock_vv_dominates(have: &FlockVersionVector, target: &FlockVersionVector) -> bool {
    target
        .iter()
        .all(|(peer, hlc)| hlc_dominated_by(have, peer, *hlc))
}

fn room_cache_key(namespace: &str, room: &RoomKey) -> RoomCacheKey {
    (namespace.to_owned(), room.kind, room.id.clone())
}

struct MetaChange {
    from: TxId,
    to: TxId,
    sessions: BTreeSet<String>,
}

fn changed_sessions(items: &[(String, CachedFlockRegister)]) -> Option<BTreeSet<String>> {
    if items.is_empty() || items.len() > 64 {
        return None;
    }
    let mut ids = BTreeSet::new();
    for (key, _) in items {
        let parts: Vec<Value> = serde_json::from_str(key).ok()?;
        if !matches!(parts.first()?.as_str()?, "e" | "m") {
            continue;
        }
        if let Some(id) = parts.get(1)?.as_str()?.strip_prefix("session-") {
            if id.len() > 128 || ids.len() >= 16 {
                return None;
            }
            ids.insert(id.to_owned());
        }
    }
    Some(ids)
}

struct FlockRoomCacheEntry {
    session_changes: VecDeque<MetaChange>,
    /// Exact `room_tx_id` at which `version` is valid (`TxId::ZERO` means unseeded/stale).
    room_tx_id: TxId,
    /// Authoritative (or monotonically merged) Flock version vector at `room_tx_id`.
    version: FlockVersionVector,
    /// Cached JSON encoding of `version`.
    encoded_version: String,
    /// Every entry in the room whose clock is NOT dominated by `floor_version`
    /// is guaranteed to be in `recent_entries`, provided `!recent_overflowed`.
    floor_version: FlockVersionVector,
    recent_entries: BTreeMap<String, CachedFlockRegister>,
    recent_bytes: usize,
    recent_overflowed: bool,
    sub_id: Option<u64>,
    sub_starting: bool,
}

impl FlockRoomCacheEntry {
    fn new_seeded(room_tx_id: TxId, version: FlockVersionVector, encoded_version: String) -> Self {
        Self {
            room_tx_id,
            session_changes: VecDeque::new(),
            floor_version: version.clone(),
            version,
            encoded_version,
            recent_entries: BTreeMap::new(),
            recent_bytes: 0,
            recent_overflowed: false,
            sub_id: None,
            sub_starting: false,
        }
    }

    fn invalidate_state(&mut self) {
        self.room_tx_id = TxId::ZERO;
        self.recent_entries.clear();
        self.recent_bytes = 0;
        self.recent_overflowed = true;
    }

    fn insert_recent(&mut self, key_json: String, reg: CachedFlockRegister, check_lww: bool) {
        if self.recent_overflowed {
            return;
        }
        if check_lww
            && let Some(existing) = self.recent_entries.get(&key_json)
            && (reg.hlc.physical_time, reg.hlc.logical_counter, &reg.peer_id)
                <= (
                    existing.hlc.physical_time,
                    existing.hlc.logical_counter,
                    &existing.peer_id,
                )
        {
            return;
        }
        let added = key_json.len() + reg.approx_bytes;
        if let Some(prev) = self.recent_entries.insert(key_json, reg) {
            self.recent_bytes = self.recent_bytes.saturating_sub(prev.approx_bytes);
        } else {
            self.recent_bytes = self.recent_bytes.saturating_add(added);
        }
        if self.recent_bytes > FLOCK_SYNC_RECENT_MAX_BYTES
            || self.recent_entries.len() > FLOCK_SYNC_RECENT_MAX_ENTRIES
        {
            self.recent_entries.clear();
            self.recent_bytes = 0;
            self.recent_overflowed = true;
        }
    }
}

enum WatcherCmd {
    Subscribe { namespace: String, room: RoomKey },
    Unsubscribe { sub_id: u64 },
}

struct CacheInner {
    rooms: Mutex<BTreeMap<RoomCacheKey, FlockRoomCacheEntry>>,
    notify: Condvar,
}

pub(crate) struct FlockSyncCache {
    inner: Arc<CacheInner>,
    // The watcher must not retain its own sender or keep the engine alive after hub drop.
    cmd_tx: Mutex<Option<mpsc::UnboundedSender<WatcherCmd>>>,
}

impl FlockSyncCache {
    pub(crate) fn new() -> Self {
        Self {
            inner: Arc::new(CacheInner {
                rooms: Mutex::new(BTreeMap::new()),
                notify: Condvar::new(),
            }),
            cmd_tx: Mutex::new(None),
        }
    }

    /// A missing link (including watcher startup, gaps and large writes) forces a full scan.
    pub(crate) fn changed_meta_sessions(
        &self,
        namespace: &str,
        from: TxId,
        to: TxId,
    ) -> Option<BTreeSet<String>> {
        let key = room_cache_key(namespace, &RoomKey::meta());
        let mut rooms = self.inner.rooms.lock();
        for attempt in 0..2 {
            let entry = rooms.get(&key)?;
            let mut cursor = from;
            let mut ids = BTreeSet::new();
            for event in &entry.session_changes {
                if event.from != cursor {
                    continue;
                }
                ids.extend(event.sessions.iter().cloned());
                if ids.len() > 16 {
                    return None;
                }
                cursor = event.to;
                if cursor == to {
                    return Some(ids);
                }
            }
            if attempt == 0 && entry.sub_id.is_some() {
                self.inner
                    .notify
                    .wait_for(&mut rooms, Duration::from_millis(4));
            } else {
                break;
            }
        }
        None
    }

    /// Attempts to satisfy `export_room_delta` from cache without calling `FlockExportRaw`.
    ///
    /// Returns `Some(Ok(result))` on cache hit (no-op or incremental delta), or `None` when
    /// a cold export is required to re-seed the room cache.
    pub(crate) fn try_export_delta(
        &self,
        namespace: &str,
        room: &RoomKey,
        current_tx: TxId,
        have_vv: Option<&FlockVersionVector>,
    ) -> Option<PortResult<DataPlaneSyncResult>> {
        if current_tx == TxId::ZERO {
            return None;
        }
        let key = room_cache_key(namespace, room);
        let mut rooms = self.inner.rooms.lock();

        // Wait briefly for the in-process `FlockSubscribeChanges` watcher to drain commits
        // up to `current_tx` (typically < 100 us).
        for _ in 0..WATCHER_WAIT_MAX_SLICES {
            let Some(entry) = rooms.get(&key) else {
                break;
            };
            let watcher_pending =
                (entry.sub_id.is_some() || entry.sub_starting) && entry.room_tx_id != TxId::ZERO;
            if !watcher_pending || entry.room_tx_id >= current_tx {
                break;
            }
            if self
                .inner
                .notify
                .wait_for(&mut rooms, WATCHER_WAIT_SLICE)
                .timed_out()
            {
                break;
            }
        }

        let entry = rooms.get_mut(&key)?;
        if entry.room_tx_id != current_tx {
            return None;
        }

        if let Some(hv) = have_vv {
            if flock_vv_dominates(hv, &entry.version) {
                if !entry.recent_overflowed
                    && (entry.recent_bytes > FLOCK_SYNC_RECENT_MAX_BYTES / 2
                        || entry.recent_entries.len() > FLOCK_SYNC_RECENT_MAX_ENTRIES / 2)
                {
                    entry.floor_version = entry.version.clone();
                    entry.recent_entries.clear();
                    entry.recent_bytes = 0;
                }
                return Some(Ok(DataPlaneSyncResult {
                    server_version: Some(entry.encoded_version.clone()),
                    payload: None,
                }));
            }
            if !entry.recent_overflowed && flock_vv_dominates(hv, &entry.floor_version) {
                let mut entries = BTreeMap::new();
                for (k, reg) in &entry.recent_entries {
                    if !hlc_dominated_by(hv, &reg.peer_id, reg.hlc) {
                        entries.insert(k.clone(), reg.record.clone());
                    }
                }
                let server_version = Some(entry.encoded_version.clone());
                drop(rooms);
                let payload = if entries.is_empty() {
                    None
                } else {
                    let bundle = ExportBundle {
                        version: 0,
                        entries,
                    };
                    match serde_json::to_value(bundle) {
                        Ok(value) => Some(DataPlaneDelta::FlockJson { bundle: value }),
                        Err(err) => {
                            return Some(Err(PortError::new(
                                PortErrorKind::Internal,
                                err.to_string(),
                            )));
                        }
                    }
                };
                return Some(Ok(DataPlaneSyncResult {
                    server_version,
                    payload,
                }));
            }
        }
        None
    }

    /// Low-memory variant of [`Self::try_export_delta`] that streams wire Flock JSON chunks
    /// directly to `on_chunk` without holding all chunks or a `serde_json::Value` tree in RAM.
    pub(crate) fn try_stream_wire_chunks(
        &self,
        namespace: &str,
        room: &RoomKey,
        current_tx: TxId,
        have_vv: Option<&FlockVersionVector>,
        max_chunk_bytes: usize,
        on_chunk: &mut dyn FnMut(Vec<u8>) -> PortResult<()>,
    ) -> Option<PortResult<WireChunkExportOutcome>> {
        if current_tx == TxId::ZERO {
            return None;
        }
        let key = room_cache_key(namespace, room);
        let mut rooms = self.inner.rooms.lock();

        for _ in 0..WATCHER_WAIT_MAX_SLICES {
            let Some(entry) = rooms.get(&key) else {
                break;
            };
            let watcher_pending =
                (entry.sub_id.is_some() || entry.sub_starting) && entry.room_tx_id != TxId::ZERO;
            if !watcher_pending || entry.room_tx_id >= current_tx {
                break;
            }
            if self
                .inner
                .notify
                .wait_for(&mut rooms, WATCHER_WAIT_SLICE)
                .timed_out()
            {
                break;
            }
        }

        let entry = rooms.get_mut(&key)?;
        if entry.room_tx_id != current_tx {
            return None;
        }

        let hv = have_vv?;
        if flock_vv_dominates(hv, &entry.version) {
            if !entry.recent_overflowed
                && (entry.recent_bytes > FLOCK_SYNC_RECENT_MAX_BYTES / 2
                    || entry.recent_entries.len() > FLOCK_SYNC_RECENT_MAX_ENTRIES / 2)
            {
                entry.floor_version = entry.version.clone();
                entry.recent_entries.clear();
                entry.recent_bytes = 0;
            }
            return Some(Ok(WireChunkExportOutcome::Streamed {
                server_version: Some(entry.encoded_version.clone()),
                chunk_count: 0,
            }));
        }
        if !entry.recent_overflowed && flock_vv_dominates(hv, &entry.floor_version) {
            // Snapshot only the delta records under the lock, then release the lock before
            // invoking `on_chunk` (which may block on a bounded channel).
            let server_version = Some(entry.encoded_version.clone());
            let mut pending: Vec<(String, ExportRecord)> = Vec::new();
            for (k, reg) in &entry.recent_entries {
                if !hlc_dominated_by(hv, &reg.peer_id, reg.hlc) {
                    pending.push((k.clone(), reg.record.clone()));
                }
            }
            drop(rooms);

            let limit = max_chunk_bytes.max(16 * 1024);
            let mut buf: Vec<u8> = Vec::new();
            let mut entry_buf: Vec<u8> = Vec::with_capacity(1024);
            let mut chunk_entries = 0usize;
            let mut chunk_count = 0usize;
            for (k, record) in pending {
                entry_buf.clear();
                if let Err(err) = serde_json::to_writer(&mut entry_buf, &k) {
                    return Some(Err(PortError::new(
                        PortErrorKind::Internal,
                        err.to_string(),
                    )));
                }
                entry_buf.push(b':');
                if let Err(err) = serde_json::to_writer(&mut entry_buf, &record) {
                    return Some(Err(PortError::new(
                        PortErrorKind::Internal,
                        err.to_string(),
                    )));
                }
                // Flush before appending if adding this record would exceed the soft target
                // `limit`; a single valid record larger than `limit` is emitted intact alone.
                if chunk_entries > 0 && buf.len() + entry_buf.len() + 3 > limit {
                    buf.extend_from_slice(b"}}");
                    if let Err(err) = on_chunk(std::mem::take(&mut buf)) {
                        return Some(Err(err));
                    }
                    chunk_count += 1;
                    chunk_entries = 0;
                }
                if chunk_entries == 0 {
                    buf.extend_from_slice(br#"{"version":0,"entries":{"#);
                } else {
                    buf.push(b',');
                }
                buf.extend_from_slice(&entry_buf);
                chunk_entries += 1;
                if buf.len() + 2 >= limit {
                    buf.extend_from_slice(b"}}");
                    if let Err(err) = on_chunk(std::mem::take(&mut buf)) {
                        return Some(Err(err));
                    }
                    chunk_count += 1;
                    chunk_entries = 0;
                }
            }
            if chunk_entries > 0 {
                buf.extend_from_slice(b"}}");
                if let Err(err) = on_chunk(buf) {
                    return Some(Err(err));
                }
                chunk_count += 1;
            }
            return Some(Ok(WireChunkExportOutcome::Streamed {
                server_version,
                chunk_count,
            }));
        }
        None
    }

    /// Seeds or refreshes the cached state for `(namespace, room)` at `room_tx_id`,
    /// preserving any active subscription handle.
    pub(crate) fn seed_room(
        &self,
        namespace: &str,
        room: &RoomKey,
        room_tx_id: TxId,
        version: FlockVersionVector,
        encoded_version: String,
    ) {
        let key = room_cache_key(namespace, room);
        let mut rooms = self.inner.rooms.lock();
        if let Some(entry) = rooms.get_mut(&key) {
            if room_tx_id >= entry.room_tx_id {
                entry.room_tx_id = room_tx_id;
                entry.floor_version = version.clone();
                entry.version = version;
                entry.encoded_version = encoded_version;
                entry.recent_entries.clear();
                entry.recent_bytes = 0;
                entry.recent_overflowed = false;
            }
        } else {
            rooms.insert(
                key,
                FlockRoomCacheEntry::new_seeded(room_tx_id, version, encoded_version),
            );
        }
        self.inner.notify.notify_all();
    }

    /// Updates the cache after a local `ImportRoomState` without requiring a full export.
    ///
    /// Only advances the cache when `ns_tx_after == ns_tx_before + 1` (proving no concurrent
    /// commit interleaved in the namespace) or when the room was unchanged (`room_tx_after ==
    /// room_tx_before`).
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn record_import(
        &self,
        namespace: &str,
        room: &RoomKey,
        ns_tx_before: TxId,
        room_tx_before: TxId,
        ns_tx_after: TxId,
        room_tx_after: TxId,
        delta_vv: &FlockVersionVector,
        delta_entries: Option<Vec<(String, CachedFlockRegister)>>,
    ) {
        if room_tx_after == room_tx_before {
            return;
        }
        let contiguous = ns_tx_after.0 == ns_tx_before.0.saturating_add(1);
        let key = room_cache_key(namespace, room);
        let mut rooms = self.inner.rooms.lock();

        if room_tx_before == TxId::ZERO && contiguous {
            // Fresh empty room just received its initial snapshot/delta: `delta_vv` is exact.
            if let Ok(encoded) = encode_flock_vv(delta_vv) {
                if let Some(entry) = rooms.get_mut(&key) {
                    entry.room_tx_id = room_tx_after;
                    entry.floor_version = delta_vv.clone();
                    entry.version = delta_vv.clone();
                    entry.encoded_version = encoded;
                    entry.recent_entries.clear();
                    entry.recent_bytes = 0;
                    entry.recent_overflowed = false;
                } else {
                    rooms.insert(
                        key,
                        FlockRoomCacheEntry::new_seeded(room_tx_after, delta_vv.clone(), encoded),
                    );
                }
                self.inner.notify.notify_all();
                return;
            }
        }

        let Some(entry) = rooms.get_mut(&key) else {
            return;
        };
        if entry.room_tx_id == room_tx_before && contiguous {
            entry.room_tx_id = room_tx_after;
            for (peer, hlc) in delta_vv {
                merge_hlc_into_vv(&mut entry.version, peer.clone(), *hlc);
            }
            if let Ok(encoded) = encode_flock_vv(&entry.version) {
                entry.encoded_version = encoded;
            } else {
                entry.invalidate_state();
                self.inner.notify.notify_all();
                return;
            }
            match delta_entries {
                Some(items) => {
                    for (k, reg) in items {
                        entry.insert_recent(k, reg, true);
                    }
                }
                None => {
                    // Snapshot import without entry list: version is exact, recent journal overflows.
                    entry.recent_entries.clear();
                    entry.recent_bytes = 0;
                    entry.recent_overflowed = true;
                }
            }
            self.inner.notify.notify_all();
        } else if entry.sub_id.is_none() && !entry.sub_starting && entry.room_tx_id < room_tx_after
        {
            entry.invalidate_state();
            self.inner.notify.notify_all();
        }
    }

    /// Detaches any active `FlockSubscribeChanges` subscription for `(namespace, room)` before
    /// a full snapshot `ImportRoomState` so `RepoEngine` does not serialize the whole snapshot
    /// into a `FlockChanges` fanout frame.
    pub(crate) fn detach_watcher(&self, namespace: &str, room: &RoomKey) {
        let key = room_cache_key(namespace, room);
        let sub_id = {
            let mut rooms = self.inner.rooms.lock();
            rooms.get_mut(&key).and_then(|entry| {
                entry.sub_starting = false;
                entry.sub_id.take()
            })
        };
        if let Some(sub_id) = sub_id {
            let tx = self.cmd_tx.lock().clone();
            if let Some(tx) = tx {
                drop(tx.send(WatcherCmd::Unsubscribe { sub_id }));
            }
        }
    }

    /// Forgets a closed namespace, whose subscriptions ended with it.
    pub(crate) fn forget_namespace(&self, namespace: &str) {
        self.inner.rooms.lock().retain(|key, _| key.0 != namespace);
    }

    /// Lazily ensures an in-process `FlockSubscribeChanges` register watcher is attached for
    /// `(namespace, room)` whenever a Tokio runtime is available.
    pub(crate) fn ensure_watcher(&self, engine: &Arc<RepoEngine>, namespace: &str, room: &RoomKey) {
        let Ok(handle) = tokio::runtime::Handle::try_current() else {
            return;
        };
        let key = room_cache_key(namespace, room);
        {
            let mut rooms = self.inner.rooms.lock();
            let Some(entry) = rooms.get_mut(&key) else {
                return;
            };
            if entry.sub_id.is_some() || entry.sub_starting {
                return;
            }
            entry.sub_starting = true;
        }

        let tx = {
            let mut slot = self.cmd_tx.lock();
            if let Some(existing) = slot.as_ref().filter(|tx| !tx.is_closed()) {
                existing.clone()
            } else {
                let (cmd_tx, cmd_rx) = mpsc::unbounded_channel();
                *slot = Some(cmd_tx.clone());
                let inner = Arc::clone(&self.inner);
                let engine = Arc::clone(engine);
                drop(handle.spawn(run_watcher_connection(engine, inner, cmd_rx)));
                cmd_tx
            }
        };

        if tx
            .send(WatcherCmd::Subscribe {
                namespace: namespace.to_owned(),
                room: room.clone(),
            })
            .is_err()
        {
            let mut rooms = self.inner.rooms.lock();
            if let Some(entry) = rooms.get_mut(&key) {
                entry.sub_starting = false;
            }
            self.inner.notify.notify_all();
        }
    }
}

async fn write_envelope<W: AsyncWriteExt + Unpin>(
    write: &mut W,
    env: &ClientEnvelope,
) -> Result<(), ()> {
    let body = serde_json::to_vec(env).map_err(|_| ())?;
    let len = u32::try_from(body.len()).map_err(|_| ())?;
    write.write_all(&len.to_be_bytes()).await.map_err(|_| ())?;
    write.write_all(&body).await.map_err(|_| ())?;
    write.flush().await.map_err(|_| ())
}

async fn read_server_message<R: AsyncReadExt + Unpin>(
    read: &mut R,
) -> Result<Option<ServerMessage>, ()> {
    let mut len_buf = [0u8; 4];
    match read.read_exact(&mut len_buf).await {
        Ok(_) => {}
        Err(err) if err.kind() == std::io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(_) => return Err(()),
    }
    let len = u32::from_be_bytes(len_buf) as usize;
    if len == 0 || len > IN_PROCESS_MAX_FRAME_BYTES {
        return Err(());
    }
    let mut body = vec![0u8; len];
    read.read_exact(&mut body).await.map_err(|_| ())?;
    serde_json::from_slice::<ServerMessage>(&body)
        .map(Some)
        .map_err(|_| ())
}

fn parse_register_changes(changes: &WireValue) -> Option<Vec<(String, CachedFlockRegister)>> {
    let val = wire_to_value(changes).ok()?;
    let arr = val.as_array()?;
    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        let obj = item.as_object()?;
        let key_val = obj.get("key")?;
        let key_json = serde_json::to_string(key_val).ok()?;
        let deleted = obj.get("deleted").and_then(Value::as_bool).unwrap_or(false);
        let data = if deleted {
            None
        } else {
            Some(obj.get("value").cloned().unwrap_or(Value::Null))
        };
        let clock_obj = obj.get("clock")?.as_object()?;
        let physical_time = clock_obj.get("physical_time")?.as_i64()?;
        let logical_counter = clock_obj.get("logical_counter")?.as_i64()?;
        let peer_id = clock_obj.get("peer_id")?.as_str()?.to_owned();
        let clock_encoded = obj
            .get("clock_encoded")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned)
            .unwrap_or_else(|| format!("{physical_time},{logical_counter},{peer_id}"));
        let metadata = match obj.get("metadata") {
            Some(Value::Object(map)) if !map.is_empty() => Some(
                map.iter()
                    .map(|(k, v)| (k.clone(), v.clone()))
                    .collect::<BTreeMap<String, Value>>(),
            ),
            _ => None,
        };
        let record = ExportRecord {
            d: data,
            c: clock_encoded,
            m: metadata,
        };
        let hlc = Hlc {
            physical_time,
            logical_counter,
        };
        out.push((
            key_json,
            CachedFlockRegister::from_record(record, peer_id, hlc),
        ));
    }
    Some(out)
}

async fn run_watcher_connection(
    engine: Arc<RepoEngine>,
    inner: Arc<CacheInner>,
    mut cmd_rx: mpsc::UnboundedReceiver<WatcherCmd>,
) {
    let (client_stream, server_stream) = tokio::io::duplex(IN_PROCESS_DUPLEX_BUF_BYTES);
    let server_task = tokio::spawn(async move {
        lody_telemetry::ResultObserveExt::log_debug_if_err(
            engine
                .serve_stream_with_limit(server_stream, IN_PROCESS_MAX_FRAME_BYTES)
                .await,
            "engine.flock_sync_watcher_stream",
        );
    });

    let (mut read, mut write) = tokio::io::split(client_stream);
    let mut next_req_id = 1_u64;
    let mut pending_subs: BTreeMap<u64, RoomCacheKey> = BTreeMap::new();
    let mut active_subs: BTreeMap<u64, RoomCacheKey> = BTreeMap::new();

    'connection: loop {
        // Keep partially read length and payload bytes when a command wins the select.
        let msg = {
            let frame = read_server_message(&mut read);
            tokio::pin!(frame);
            loop {
                tokio::select! {
                    cmd = cmd_rx.recv() => {
                        let Some(cmd) = cmd else {
                            break 'connection;
                        };
                        match cmd {
                            WatcherCmd::Subscribe { namespace, room } => {
                                let req_id = next_req_id;
                                next_req_id += 1;
                                let key = room_cache_key(&namespace, &room);
                                pending_subs.insert(req_id, key);
                                let env = ClientEnvelope {
                                    req_id,
                                    request: ClientRequest::FlockSubscribeChanges {
                                        namespace,
                                        room,
                                        prefix: Vec::new(),
                                        skip_snapshot: true,
                                        registers: true,
                                    },
                                };
                                if write_envelope(&mut write, &env).await.is_err() {
                                    break 'connection;
                                }
                            }
                            WatcherCmd::Unsubscribe { sub_id } => {
                                active_subs.remove(&sub_id);
                                let req_id = next_req_id;
                                next_req_id += 1;
                                let env = ClientEnvelope {
                                    req_id,
                                    request: ClientRequest::Unsubscribe { sub_id },
                                };
                                if write_envelope(&mut write, &env).await.is_err() {
                                    break 'connection;
                                }
                            }
                        }
                    }
                    msg = &mut frame => break msg,
                }
            }
        };
        let Ok(Some(msg)) = msg else {
            break;
        };
        match msg {
            ServerMessage::Ok {
                req_id,
                data:
                    RpcResult::Subscribed {
                        sub_id, room_tx_id, ..
                    },
            } => {
                if let Some(key) = pending_subs.remove(&req_id) {
                    active_subs.insert(sub_id, key.clone());
                    let mut rooms = inner.rooms.lock();
                    if let Some(entry) = rooms.get_mut(&key) {
                        entry.sub_id = Some(sub_id);
                        entry.sub_starting = false;
                        if entry.room_tx_id != room_tx_id {
                            entry.invalidate_state();
                        }
                    }
                    inner.notify.notify_all();
                }
            }
            ServerMessage::Err { req_id, .. } => {
                if let Some(key) = pending_subs.remove(&req_id) {
                    let mut rooms = inner.rooms.lock();
                    if let Some(entry) = rooms.get_mut(&key) {
                        entry.sub_starting = false;
                    }
                    inner.notify.notify_all();
                }
            }
            ServerMessage::FlockChanges {
                sub_id,
                from_room_tx_id,
                room_tx_id,
                changes,
                gap,
                ..
            } => {
                let Some(key) = active_subs.get(&sub_id).cloned() else {
                    continue;
                };
                let parsed = (!gap).then(|| parse_register_changes(&changes)).flatten();
                let mut rooms = inner.rooms.lock();
                if let Some(entry) = rooms.get_mut(&key) {
                    // The import path can advance the sync watermark before this message arrives.
                    // Track the watcher chain independently, including deletes and ownership changes.
                    if key.1 == RoomKey::meta().kind {
                        if let Some(sessions) = parsed.as_deref().and_then(changed_sessions) {
                            if entry.session_changes.len() >= 32 {
                                entry.session_changes.pop_front();
                            }
                            entry.session_changes.push_back(MetaChange {
                                from: from_room_tx_id,
                                to: room_tx_id,
                                sessions,
                            });
                        } else {
                            entry.session_changes.clear();
                        }
                    }
                    if gap {
                        entry.invalidate_state();
                    } else if entry.room_tx_id == from_room_tx_id {
                        match parsed {
                            Some(items) => {
                                entry.room_tx_id = room_tx_id;
                                for (k, reg) in items {
                                    merge_hlc_into_vv(
                                        &mut entry.version,
                                        reg.peer_id.clone(),
                                        reg.hlc,
                                    );
                                    entry.insert_recent(k, reg, false);
                                }
                                if let Ok(encoded) = encode_flock_vv(&entry.version) {
                                    entry.encoded_version = encoded;
                                } else {
                                    entry.invalidate_state();
                                }
                            }
                            None => {
                                entry.invalidate_state();
                            }
                        }
                    } else if room_tx_id > entry.room_tx_id {
                        entry.invalidate_state();
                    }
                }
                inner.notify.notify_all();
            }
            ServerMessage::SubError { sub_id, .. } => {
                if let Some(key) = active_subs.remove(&sub_id) {
                    let mut rooms = inner.rooms.lock();
                    if let Some(entry) = rooms.get_mut(&key) {
                        entry.sub_id = None;
                        entry.sub_starting = false;
                        entry.invalidate_state();
                    }
                    inner.notify.notify_all();
                }
            }
            _ => {}
        }
    }

    // Connection closed: clear subscription flags so callers fall back cleanly and can re-attach.
    {
        let mut rooms = inner.rooms.lock();
        for entry in rooms.values_mut() {
            entry.sub_id = None;
            entry.sub_starting = false;
        }
        inner.notify.notify_all();
    }

    drop(read);
    drop(write);
    // Let serve_stream handle EOF and release its reader, writer and subscriptions.
    lody_telemetry::ResultObserveExt::log_debug_if_err(
        server_task.await,
        "engine.flock_sync_watcher_join",
    );
}
