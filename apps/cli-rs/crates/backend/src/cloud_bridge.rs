mod agent_rpc;
mod auth_reload;
mod bug_report;
mod code_collab_envelope;
mod code_collab_v3_streams;
pub mod daemon_upgrade;
mod e2ee_routing;
mod git_host_rpc;
mod provider;
mod recovery;
mod registration;
mod remote_dispatch;
mod schedule_sync;
mod session_control;
mod sorbet_rpc;
mod sync_bridge;
mod today_pending;
use crate::cloud_link::{
    E2eeWorkspaceAccessProvider, SecretString, StreamBackoff, TokenSnapshot, WorkspaceCloudLink,
    WorkspaceStreamMode, WorkspaceTokenRefresher,
};
use crate::cloud_monitor::CloudMachineMonitor;
use crate::convex_client::LoroStreamsAuthToken;
use crate::loro_streams::{
    SseOutcome, StreamsHttpClient, decode_items, durable_stream_url_in_bucket, presence_stream_url,
};
use crate::sync_fsm::{CloudSyncEffect, CloudSyncMachine};
use auth_reload::CloudSessionRuntime;
pub use auth_reload::{
    InMemoryCredentialReloader, PrepareManagedUpgradeHook, ReadDaemonUpdateStatusHook,
    RecordUpgradePhaseHook,
};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
pub use daemon_upgrade::{PreparedManagedUpgrade, current_rust_daemon_platform};
use lody_ports::{
    DataPlaneDelta, DataPlanePushSink, DataPlaneRoom, DataPlaneSyncPort, ErrorDisposition,
    LoroMetaSessionInfo, PortError, PortErrorKind, PortResult, RemoteCatalogBootstrap,
    RemoteSyncContext, RoomObserverGeneration, WorkspaceId,
};
use lody_telemetry::{ParityTraceEvent, ResultObserveExt as _, emit_parity_event};
use parking_lot::{Condvar, Mutex, RwLock};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Weak};
use std::time::Duration;
pub use sync_bridge::CloudSyncBridge;
use tokio_util::sync::CancellationToken;

const PRESENCE_HEARTBEAT_INTERVAL: Duration = Duration::from_secs(15);
const TRANSIENT_SESSION_RETAIN_MS: u64 = 120_000;

struct SessionWatcherState {
    link_id: u64,
    cancel: CancellationToken,
    owner_pending: AtomicBool,
    local_observers: AtomicUsize,
    sse_after_boot: AtomicBool,
    transient_until_mono_ms: Mutex<Option<u64>>,
    transient_wake: Arc<tokio::sync::Notify>,
    boot_signal: Arc<(Mutex<Option<PortResult<()>>>, Condvar)>,
}

enum SessionWatcherDemand {
    OwnerPending(bool),
    RetainObserver,
    ReleaseObserver,
    TransientRead { retain_ms: u64 },
    TransientLease { retain_ms: u64 },
}

struct RoomSyncEntry {
    stream_url: String,
    is_flock: bool,
    read_only: AtomicBool,
    last_pushed_version: Mutex<Option<String>>,
    dirty: AtomicBool,
    push_queued: AtomicBool,
    retry_scheduled: AtomicBool,
    lock: Arc<tokio::sync::Mutex<()>>,
}

struct PushRetryGuard {
    entry: Arc<RoomSyncEntry>,
}

impl Drop for PushRetryGuard {
    fn drop(&mut self) {
        self.entry.retry_scheduled.store(false, Ordering::SeqCst);
    }
}

fn room_backoff_label(room: &DataPlaneRoom) -> String {
    match room {
        DataPlaneRoom::Meta => "meta".to_string(),
        DataPlaneRoom::Doc { doc_id } => format!("doc:{doc_id}"),
        DataPlaneRoom::FlockDoc { flock_doc_id } => format!("flock:{flock_doc_id}"),
        DataPlaneRoom::RoostStream { session_id } => format!("roost:{session_id}"),
    }
}

type RoomSyncGenerationMap =
    Mutex<BTreeMap<(String, DataPlaneRoom), (Weak<WorkspaceCloudLink>, u64)>>;

struct RoomSyncGenerationGuard {
    coord: Arc<CloudCoordinator>,
    link: Arc<WorkspaceCloudLink>,
    workspace_id: String,
    room: DataPlaneRoom,
    gen_token: Option<u64>,
}

impl RoomSyncGenerationGuard {
    fn new(
        coord: Arc<CloudCoordinator>,
        link: Arc<WorkspaceCloudLink>,
        workspace_id: String,
        room: DataPlaneRoom,
        gen_token: u64,
    ) -> Self {
        Self {
            coord,
            link,
            workspace_id,
            room,
            gen_token: Some(gen_token),
        }
    }

    fn set(&mut self, gen_token: u64) {
        self.gen_token = Some(gen_token);
    }

    fn disarm(&mut self) -> Option<u64> {
        self.gen_token.take()
    }
}

impl Drop for RoomSyncGenerationGuard {
    fn drop(&mut self) {
        if let Some(gen_token) = self.gen_token.take() {
            self.coord.invalidate_remote_room_sync_generation(
                &self.link,
                &self.workspace_id,
                &self.room,
                gen_token,
            );
        }
    }
}

struct CloudCoordinator {
    ctx: RemoteSyncContext,
    session: CloudSessionRuntime,
    streams: StreamsHttpClient,
    roost: Arc<crate::roost_transport::RoostTransportCoordinator>,
    monitor: Arc<CloudMachineMonitor>,
    presence_instance_id: String,
    root_cancel: CancellationToken,
    auth_revoked: Arc<AtomicBool>,
    e2ee_provider: Arc<RwLock<Option<Arc<dyn E2eeWorkspaceAccessProvider>>>>,
    cloud_user_id: Mutex<String>,
    workspace_links: Mutex<BTreeMap<String, Arc<WorkspaceCloudLink>>>,
    sync_machines: Mutex<BTreeMap<String, CloudSyncMachine>>,
    rooms: Mutex<BTreeMap<(String, DataPlaneRoom), Arc<RoomSyncEntry>>>,
    synced_schedules: Mutex<BTreeSet<(String, String)>>,
    room_sync_generations: RoomSyncGenerationMap,
    synced_remote_flocks: Mutex<BTreeSet<(String, String)>>,
    session_watchers: Mutex<BTreeMap<(String, String), Arc<SessionWatcherState>>>,
    pending_offline_rooms: Mutex<BTreeMap<String, Vec<DataPlaneRoom>>>,
    retained_observers: Mutex<BTreeMap<String, BTreeSet<DataPlaneRoom>>>,
    bootstrap_inflight: Mutex<BTreeSet<String>>,
    known_cloud_workspaces: Mutex<BTreeMap<String, String>>,
    e2ee_workspace_roles: Arc<RwLock<BTreeMap<String, String>>>,
    active_session_presence: Mutex<BTreeMap<(String, String), Value>>,
    presence_states: Mutex<BTreeMap<String, remote_dispatch::WorkspacePresenceState>>,
    registration: registration::CloudRegistrationTracker,
    registration_wakeup_tx: tokio::sync::watch::Sender<u64>,
    _registration_wakeup_rx: tokio::sync::watch::Receiver<u64>,
    catalog_wakeup_tx: tokio::sync::watch::Sender<u64>,
    _catalog_wakeup_rx: tokio::sync::watch::Receiver<u64>,
    link_ready_tx: tokio::sync::watch::Sender<u64>,
    _link_ready_rx: tokio::sync::watch::Receiver<u64>,
}

#[async_trait::async_trait]
impl WorkspaceTokenRefresher for CloudCoordinator {
    async fn fetch_workspace_token(&self, workspace_id: &str) -> PortResult<LoroStreamsAuthToken> {
        self.fetch_workspace_token_with_reload(workspace_id).await
    }
}

impl CloudCoordinator {
    pub(super) fn start_remote_room_sync_generation(
        &self,
        link: &Arc<WorkspaceCloudLink>,
        workspace_id: &str,
        room: &DataPlaneRoom,
    ) -> Option<u64> {
        let mut guard = self.room_sync_generations.lock();
        if link.cancel.is_cancelled() || link.auth.is_revoked() {
            return None;
        }
        match self
            .ctx
            .sync_port
            .begin_remote_room_sync_generation(&WorkspaceId(workspace_id.to_string()), room)
        {
            Ok(gen_token) => {
                guard.insert(
                    (workspace_id.to_string(), room.clone()),
                    (Arc::downgrade(link), gen_token),
                );
                Some(gen_token)
            }
            Err(err) => {
                Err::<(), _>(err).log_debug_if_err("cloud_bridge.begin_room_sync_gen");
                guard.insert(
                    (workspace_id.to_string(), room.clone()),
                    (Arc::downgrade(link), 0),
                );
                Some(0)
            }
        }
    }

    pub(super) fn advance_remote_room_sync_generation(
        &self,
        link: &Arc<WorkspaceCloudLink>,
        stream_cancel: &CancellationToken,
        workspace_id: &str,
        room: &DataPlaneRoom,
        expected_gen: u64,
    ) -> Option<u64> {
        if stream_cancel.is_cancelled() || link.cancel.is_cancelled() || link.auth.is_revoked() {
            return None;
        }
        let mut guard = self.room_sync_generations.lock();
        let key = (workspace_id.to_string(), room.clone());
        let link_weak = Arc::downgrade(link);
        if !guard.get(&key).is_some_and(|(cur_link, cur_gen)| {
            *cur_gen == expected_gen && Weak::ptr_eq(cur_link, &link_weak)
        }) {
            return None;
        }
        match self
            .ctx
            .sync_port
            .remote_room_connection_sync_status(&WorkspaceId(workspace_id.to_string()), room)
        {
            Ok(
                lody_ports::RemoteRoomConnectionSyncStatus::Syncing { generation }
                | lody_ports::RemoteRoomConnectionSyncStatus::Synced { generation },
            ) if generation != expected_gen => {
                return None;
            }
            _ => {}
        }
        match self
            .ctx
            .sync_port
            .begin_remote_room_sync_generation(&WorkspaceId(workspace_id.to_string()), room)
        {
            Ok(next_gen) => {
                guard.insert(key, (link_weak, next_gen));
                Some(next_gen)
            }
            Err(err) => {
                Err::<(), _>(err).log_debug_if_err("cloud_bridge.advance_room_sync_gen");
                Some(expected_gen)
            }
        }
    }

    pub(super) fn notify_link_state_changed(&self) {
        self.link_ready_tx
            .send_modify(|version| *version = version.wrapping_add(1));
    }

    pub(super) fn invalidate_remote_room_sync_generation(
        &self,
        link: &Arc<WorkspaceCloudLink>,
        workspace_id: &str,
        room: &DataPlaneRoom,
        expected_gen: u64,
    ) -> bool {
        let ws_id = WorkspaceId(workspace_id.to_string());
        let invalidated = {
            let mut guard = self.room_sync_generations.lock();
            let key = (workspace_id.to_string(), room.clone());
            let link_weak = Arc::downgrade(link);
            if !guard.get(&key).is_some_and(|(cur_link, cur_gen)| {
                *cur_gen == expected_gen && Weak::ptr_eq(cur_link, &link_weak)
            }) {
                return false;
            }
            guard.remove(&key);
            let still_owned = matches!(
                self.ctx
                    .sync_port
                    .remote_room_connection_sync_status(&ws_id, room),
                Ok(
                    lody_ports::RemoteRoomConnectionSyncStatus::Syncing { generation }
                    | lody_ports::RemoteRoomConnectionSyncStatus::Synced { generation }
                ) if generation == expected_gen
            );
            if still_owned {
                match self
                    .ctx
                    .sync_port
                    .begin_remote_room_sync_generation(&ws_id, room)
                {
                    Ok(_) => true,
                    Err(err) => {
                        Err::<(), _>(err).log_debug_if_err("cloud_bridge.invalidate_room_sync_gen");
                        false
                    }
                }
            } else {
                false
            }
        };
        if invalidated {
            (self.ctx.room_changed_notifier)(&ws_id, room);
        }
        invalidated
    }

    fn is_transient_session_bootstrap_error(err: &PortError) -> bool {
        err.disposition.is_retryable()
            || matches!(
                err.kind,
                PortErrorKind::Unavailable | PortErrorKind::Timeout
            )
    }

    fn reserve_workspace_bootstrap(&self, workspace_id: &str) -> bool {
        self.bootstrap_inflight
            .lock()
            .insert(workspace_id.to_string())
    }

    async fn bootstrap_workspace_reserved(self: Arc<Self>, workspace_id: String) {
        self.bootstrap_workspace(&workspace_id).await;
        self.bootstrap_inflight.lock().remove(&workspace_id);
    }

    fn session_needs_owner_sync(
        sync_port: &dyn DataPlaneSyncPort,
        ws: &WorkspaceId,
        info: &LoroMetaSessionInfo,
    ) -> bool {
        if info.is_archived || info.is_deleted {
            return false;
        }
        if info.latest_user_msg_id.is_some()
            && info.latest_user_msg_id != info.last_handled_user_msg_id
        {
            return true;
        }
        match sync_port.read_loro_session_control(ws, &info.session_id) {
            Ok(ctrl) => ctrl.queued_count > 0 || ctrl.has_queued_drafts,
            Err(_) => sync_port
                .has_ready_loro_mq_entry(ws, &info.session_id)
                .unwrap_or(false),
        }
    }

    async fn session_still_needs_sync(&self, workspace_id: &str, session_id: &str) -> Option<bool> {
        let sync_port = Arc::clone(&self.ctx.sync_port);
        let ws = WorkspaceId(workspace_id.to_string());
        let machine_id = self.ctx.machine_id.clone();
        let target_sid = session_id.to_string();
        tokio::task::spawn_blocking(move || {
            if let Ok(Some(info)) = sync_port.read_session_meta_entry(&ws, &target_sid) {
                return Ok(info.machine_id == machine_id
                    && Self::session_needs_owner_sync(&*sync_port, &ws, &info));
            }
            sync_port
                .list_machine_sessions_needing_dispatch(&ws, &machine_id)
                .map(|sessions| {
                    sessions.into_iter().any(|info| {
                        info.session_id == target_sid
                            && Self::session_needs_owner_sync(&*sync_port, &ws, &info)
                    })
                })
        })
        .await
        .ok()?
        .ok()
    }

    fn remove_workspace(&self, workspace_id: &str) {
        if let Some(link) = self.workspace_links.lock().remove(workspace_id) {
            link.shutdown();
        }
        self.roost.remove_workspace(workspace_id);
        {
            let mut gens = self.room_sync_generations.lock();
            gens.retain(|(ws, _), _| ws != workspace_id);
            self.ctx
                .sync_port
                .clear_remote_workspace_bootstrap(&WorkspaceId(workspace_id.to_string()))
                .log_debug_if_err("cloud_bridge.clear_remote_workspace_bootstrap");
        }
        self.sync_machines.lock().remove(workspace_id);
        self.rooms.lock().retain(|(ws, _), _| ws != workspace_id);
        self.synced_schedules
            .lock()
            .retain(|(ws, _)| ws != workspace_id);
        self.synced_remote_flocks
            .lock()
            .retain(|(ws, _)| ws != workspace_id);
        let removed_watchers: Vec<Arc<SessionWatcherState>> = {
            let mut watchers = self.session_watchers.lock();
            let keys: Vec<(String, String)> = watchers
                .keys()
                .filter(|(ws, _)| ws == workspace_id)
                .cloned()
                .collect();
            keys.into_iter()
                .filter_map(|k| watchers.remove(&k))
                .collect()
        };
        for watcher in removed_watchers {
            watcher.cancel.cancel();
            watcher.transient_wake.notify_one();
        }
        self.pending_offline_rooms.lock().remove(workspace_id);
        self.clear_workspace_today_pending(workspace_id);
        self.active_session_presence
            .lock()
            .retain(|(ws, _), _| ws != workspace_id);
        self.presence_states.lock().remove(workspace_id);
        self.registration.on_workspace_removed(workspace_id);
        self.notify_link_state_changed();
    }

    async fn reconcile_cloud_catalog(self: &Arc<Self>, bootstrap: RemoteCatalogBootstrap) -> bool {
        {
            let mut current_user = self.cloud_user_id.lock();
            let incoming_user = bootstrap.user_id.trim();
            if !incoming_user.is_empty() {
                if !current_user.trim().is_empty() && current_user.as_str() != incoming_user {
                    lody_telemetry::tracing::warn!(
                        expected_user_id = %*current_user,
                        incoming_user_id = %incoming_user,
                        "rejecting cloud catalog reconciliation for mismatched account"
                    );
                    return false;
                }
                *current_user = incoming_user.to_string();
                self.auth_revoked.store(false, Ordering::SeqCst);
            }
        }
        let mut desired: BTreeMap<String, String> = bootstrap
            .workspaces
            .into_iter()
            .map(|workspace| (workspace.workspace_id, workspace.role))
            .collect();
        let e2ee_roles = self.e2ee_workspace_roles.read().clone();
        for id in self.e2ee_unlocked_workspace_ids() {
            let role = e2ee_roles.get(&id).cloned().unwrap_or_default();
            desired.entry(id).or_insert(role);
        }
        let removed: Vec<String> = {
            let mut known = self.known_cloud_workspaces.lock();
            let removed = known
                .keys()
                .filter(|k| !desired.contains_key(*k))
                .cloned()
                .collect();
            *known = desired.clone();
            removed
        };
        for workspace_id in removed {
            self.remove_workspace(&workspace_id);
            self.registration.remove_workspace(&workspace_id);
        }
        for workspace_id in desired.into_keys() {
            let existing = self.workspace_link_for(&workspace_id);
            if existing
                .as_ref()
                .is_some_and(|link| link.cancel.is_cancelled() || link.auth.is_revoked())
            {
                self.remove_workspace(&workspace_id);
            }
            if self.workspace_link_for(&workspace_id).is_none()
                && self.reserve_workspace_bootstrap(&workspace_id)
            {
                let coord = Arc::clone(self);
                tokio::spawn(async move {
                    coord.bootstrap_workspace_reserved(workspace_id).await;
                });
            }
        }
        true
    }

    fn workspace_link_for(&self, workspace_id: &str) -> Option<Arc<WorkspaceCloudLink>> {
        self.workspace_links.lock().get(workspace_id).cloned()
    }

    fn get_or_create_workspace_link(
        &self,
        workspace_id: &str,
        initial: TokenSnapshot,
    ) -> Arc<WorkspaceCloudLink> {
        let mut map = self.workspace_links.lock();
        if let Some(existing) = map.get(workspace_id) {
            return Arc::clone(existing);
        }
        let link = WorkspaceCloudLink::new(
            workspace_id,
            initial,
            Arc::clone(&self.ctx.clock),
            &self.root_cancel,
        );
        map.insert(workspace_id.to_string(), Arc::clone(&link));
        drop(map);
        self.notify_link_state_changed();
        link
    }

    fn register_room_entry(
        &self,
        workspace_id: &str,
        room: DataPlaneRoom,
        stream_url: String,
        is_flock: bool,
        read_only: bool,
    ) -> Arc<RoomSyncEntry> {
        let mut map = self.rooms.lock();
        let entry = Arc::clone(
            map.entry((workspace_id.to_string(), room))
                .or_insert_with(|| {
                    Arc::new(RoomSyncEntry {
                        stream_url,
                        is_flock,
                        read_only: AtomicBool::new(read_only),
                        last_pushed_version: Mutex::new(None),
                        dirty: AtomicBool::new(false),
                        push_queued: AtomicBool::new(false),
                        retry_scheduled: AtomicBool::new(false),
                        lock: Arc::new(tokio::sync::Mutex::new(())),
                    })
                }),
        );
        if read_only {
            entry.read_only.store(true, Ordering::SeqCst);
        }
        entry
    }

    fn get_room_entry(
        &self,
        workspace_id: &str,
        room: &DataPlaneRoom,
    ) -> Option<Arc<RoomSyncEntry>> {
        let map = self.rooms.lock();
        map.get(&(workspace_id.to_string(), room.clone())).cloned()
    }

    fn decode_raw_delta(is_flock: bool, raw: &[u8]) -> Option<DataPlaneDelta> {
        if raw.is_empty() {
            return None;
        }
        if is_flock {
            if raw.starts_with(b"FLK2") || raw.starts_with(b"FLOK") || raw.starts_with(b"FLKD") {
                Some(DataPlaneDelta::FlockBinary {
                    data_base64: STANDARD.encode(raw),
                })
            } else {
                serde_json::from_slice::<Value>(raw)
                    .ok()
                    .map(|bundle| DataPlaneDelta::FlockJson { bundle })
            }
        } else {
            Some(DataPlaneDelta::DocUpdate {
                data_base64: STANDARD.encode(raw),
            })
        }
    }

    async fn import_raw_deltas_and_merge_versions(
        &self,
        workspace_id: &str,
        room: &DataPlaneRoom,
        entry: &RoomSyncEntry,
        snapshot: Option<Vec<u8>>,
        items: Vec<Vec<u8>>,
    ) -> PortResult<(bool, bool)> {
        let mut imported_any = false;
        let mut timestamps_only = matches!(room, DataPlaneRoom::Meta) && snapshot.is_none();
        let mut have_ver = entry.last_pushed_version.lock().clone();
        for raw in snapshot.into_iter().chain(items) {
            let Some(delta) = Self::decode_raw_delta(entry.is_flock, &raw) else {
                timestamps_only = false;
                continue;
            };
            // Free raw bytes before importing so snapshot buffers do not stack in RAM.
            drop(raw);
            timestamps_only =
                timestamps_only && remote_dispatch::meta_delta_skips_owner_sync(&delta);
            let sync_port = Arc::clone(&self.ctx.sync_port);
            let ws = WorkspaceId(workspace_id.to_string());
            let room_owned = room.clone();
            let have_req = have_ver.clone();
            let join_res = tokio::task::spawn_blocking(move || {
                sync_port.import_room_delta_and_merge_version(
                    &ws,
                    &room_owned,
                    have_req.as_deref(),
                    delta,
                )
            })
            .await
            .map_err(|e| {
                PortError::new(
                    PortErrorKind::Internal,
                    format!("cloud_bridge.import_delta join failed: {e}"),
                )
            })?;
            let merged = join_res?;
            imported_any = true;
            if let Some(next_ver) = merged {
                have_ver = Some(next_ver);
                *entry.last_pushed_version.lock() = have_ver.clone();
            }
        }
        Ok((imported_any, imported_any && timestamps_only))
    }

    fn merge_version_strings(
        &self,
        room: &DataPlaneRoom,
        a: Option<&str>,
        b: Option<&str>,
    ) -> Option<String> {
        match (a, b) {
            (None, None) => None,
            (Some(v), None) | (None, Some(v)) => Some(v.to_string()),
            (Some(va), Some(vb)) => match room {
                DataPlaneRoom::Doc { .. } => {
                    let mut vva = STANDARD
                        .decode(va)
                        .ok()
                        .and_then(|bytes| loro::VersionVector::decode(&bytes).ok())?;
                    if let Ok(bytes_b) = STANDARD.decode(vb)
                        && let Ok(vvb) = loro::VersionVector::decode(&bytes_b)
                    {
                        vva.merge(&vvb);
                    }
                    Some(STANDARD.encode(vva.encode()))
                }
                DataPlaneRoom::Meta | DataPlaneRoom::FlockDoc { .. } => {
                    let Ok(mut map_a) = serde_json::from_str::<serde_json::Map<String, Value>>(va)
                    else {
                        return Some(vb.to_string());
                    };
                    if let Ok(map_b) = serde_json::from_str::<serde_json::Map<String, Value>>(vb) {
                        for (peer, val_b) in map_b {
                            let pt_b = val_b
                                .get("physicalTime")
                                .and_then(Value::as_i64)
                                .unwrap_or(0);
                            let lc_b = val_b
                                .get("logicalCounter")
                                .and_then(Value::as_i64)
                                .unwrap_or(0);
                            let replace = map_a
                                .get(&peer)
                                .map(|val_a| {
                                    let pt_a = val_a
                                        .get("physicalTime")
                                        .and_then(Value::as_i64)
                                        .unwrap_or(0);
                                    let lc_a = val_a
                                        .get("logicalCounter")
                                        .and_then(Value::as_i64)
                                        .unwrap_or(0);
                                    (pt_b, lc_b) > (pt_a, lc_a)
                                })
                                .unwrap_or(true);
                            if replace {
                                map_a.insert(peer, val_b);
                            }
                        }
                    }
                    serde_json::to_string(&map_a)
                        .ok()
                        .or_else(|| Some(vb.to_string()))
                }
                DataPlaneRoom::RoostStream { .. } => None,
            },
        }
    }

    async fn push_room_delta_locked(
        &self,
        workspace_id: &str,
        room: &DataPlaneRoom,
        entry: &RoomSyncEntry,
        link: &WorkspaceCloudLink,
    ) -> PortResult<()> {
        if matches!(room, DataPlaneRoom::Doc {doc_id} if doc_id.starts_with("today-")) {
            self.authorize_today_write(workspace_id)?;
        }
        if entry.read_only.load(Ordering::SeqCst) {
            entry.dirty.store(false, Ordering::SeqCst);
            return Ok(());
        }
        for _ in 0..4 {
            entry.dirty.store(false, Ordering::SeqCst);
            let have_ver = entry.last_pushed_version.lock().clone();
            let sync_port = Arc::clone(&self.ctx.sync_port);
            let ws = WorkspaceId(workspace_id.to_string());
            let room_owned = room.clone();
            let have_ver_req = have_ver.clone();
            const OUTBOUND_FLOCK_CHUNK_BYTES: usize = 256 * 1024;
            let (chunk_tx, mut chunk_rx) = tokio::sync::mpsc::channel::<Vec<u8>>(1);
            let export_handle = tokio::task::spawn_blocking(move || {
                let mut send_chunk = |chunk: Vec<u8>| -> PortResult<()> {
                    if chunk.is_empty() {
                        return Ok(());
                    }
                    chunk_tx
                        .blocking_send(chunk)
                        .map_err(|_| PortError::retryable("outbound chunk consumer closed", None))
                };
                match sync_port.stream_room_delta_wire_chunks(
                    &ws,
                    &room_owned,
                    have_ver_req.as_deref(),
                    OUTBOUND_FLOCK_CHUNK_BYTES,
                    &mut send_chunk,
                )? {
                    lody_ports::WireChunkExportOutcome::Streamed { server_version, .. } => {
                        Ok(server_version)
                    }
                    lody_ports::WireChunkExportOutcome::Unsupported => {
                        let res = sync_port.export_room_delta(
                            &ws,
                            &room_owned,
                            have_ver_req.as_deref(),
                        )?;
                        let raw_opt = match res.payload {
                            None => None,
                            Some(DataPlaneDelta::FlockJson { bundle }) => {
                                serde_json::to_vec(&bundle).ok()
                            }
                            Some(
                                DataPlaneDelta::DocUpdate { data_base64 }
                                | DataPlaneDelta::FlockBinary { data_base64 },
                            ) => STANDARD.decode(&data_base64).ok(),
                        };
                        if let Some(raw) = raw_opt
                            && !raw.is_empty()
                        {
                            send_chunk(raw)?;
                        }
                        Ok(res.server_version)
                    }
                }
            });

            let mut snap_opt: Option<TokenSnapshot> = None;
            let mut send_err: Option<PortError> = None;
            while let Some(raw) = chunk_rx.recv().await {
                if raw.is_empty() {
                    continue;
                }
                let wire = match self.seal_outbound_room_delta(workspace_id, room, raw) {
                    Ok(wire) => wire,
                    Err(err) => {
                        send_err = Some(err);
                        break;
                    }
                };
                let snap = match snap_opt.as_mut() {
                    Some(existing) => existing,
                    None => match link.auth.current_or_proactive_refresh(self).await {
                        Ok(fresh) => snap_opt.insert(fresh),
                        Err(err) => {
                            send_err = Some(err);
                            break;
                        }
                    },
                };
                let mut chunk_pushed = false;
                let mut last_err = None;
                for _auth_attempt in 0..3 {
                    match self
                        .streams
                        .append_items(
                            &entry.stream_url,
                            snap.token.expose_secret(),
                            std::slice::from_ref(&wire),
                        )
                        .await
                    {
                        Ok(()) => {
                            link.auth.mark_auth_healthy(snap.generation);
                            chunk_pushed = true;
                            break;
                        }
                        Err(err) if err.kind == PortErrorKind::Unauthorized => {
                            match link
                                .auth
                                .on_gateway_unauthorized(snap.generation, &err.message, self)
                                .await
                            {
                                Ok(fresh) => *snap = fresh,
                                Err(auth_err) => {
                                    last_err = Some(auth_err);
                                    break;
                                }
                            }
                        }
                        Err(err) => {
                            last_err = Some(err);
                            break;
                        }
                    }
                }
                if !chunk_pushed {
                    send_err = Some(last_err.unwrap_or_else(|| {
                        PortError::retryable(
                            "cloud_bridge.push_room_delta exhausted auth retries",
                            None,
                        )
                    }));
                    break;
                }
            }
            // Drop receiver before joining so a failed upload unblocks any pending producer send.
            drop(chunk_rx);
            let export_res = export_handle.await.map_err(|e| {
                PortError::new(
                    PortErrorKind::Internal,
                    format!("cloud_bridge.export_room_delta join failed: {e}"),
                )
            });
            if let Some(err) = send_err {
                if !err.disposition.is_auth_revoked() && err.kind != PortErrorKind::Forbidden {
                    entry.dirty.store(true, Ordering::SeqCst);
                }
                Err::<(), _>(err.clone()).log_warn_if_err("cloud_bridge.push_room_delta");
                return Err(err);
            }
            let server_version = match export_res {
                Ok(Ok(ver)) => ver,
                Ok(Err(e)) | Err(e) => {
                    if !e.disposition.is_auth_revoked() && e.kind != PortErrorKind::Forbidden {
                        entry.dirty.store(true, Ordering::SeqCst);
                    }
                    return Err(e);
                }
            };
            let merged =
                self.merge_version_strings(room, have_ver.as_deref(), server_version.as_deref());
            if merged.is_some() {
                *entry.last_pushed_version.lock() = merged;
            }
            if !entry.dirty.load(Ordering::SeqCst) {
                return Ok(());
            }
        }
        Ok(())
    }

    fn maybe_schedule_room_push_retry(
        self: &Arc<Self>,
        workspace_id: &str,
        room: &DataPlaneRoom,
        entry: &Arc<RoomSyncEntry>,
        link: &Arc<WorkspaceCloudLink>,
        initial_err: &PortError,
    ) {
        if initial_err.disposition.is_auth_revoked()
            || initial_err.kind == PortErrorKind::Forbidden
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
        let ws = workspace_id.to_string();
        let room_owned = room.clone();
        let entry_owned = Arc::clone(entry);
        let link_owned = Arc::clone(link);
        let mut last_retry_after = match initial_err.disposition {
            ErrorDisposition::Retryable { retry_after_ms } => retry_after_ms,
            _ => initial_err.retry_after_ms(),
        };
        link.spawn(async move {
            let _guard = PushRetryGuard {
                entry: Arc::clone(&entry_owned),
            };
            let label = room_backoff_label(&room_owned);
            let mut backoff = StreamBackoff::new(StreamBackoff::seed_for(
                0x5055_5348_5254_5259,
                &[&coord.ctx.machine_id, &ws, &label],
            ));
            let mut wake_rx = link_owned.subscribe_push_retry_wake();
            loop {
                if link_owned.cancel.is_cancelled() || link_owned.auth.is_revoked() {
                    return;
                }
                let now_mono = coord.ctx.clock.now_monotonic_ms().as_u64();
                let delay = backoff.on_connection_closed(None, now_mono, last_retry_after);
                if !delay.is_zero() {
                    tokio::select! {
                        _ = link_owned.cancel.cancelled() => return,
                        _ = tokio::time::sleep(delay) => {}
                        changed = wake_rx.changed() => {
                            if changed.is_ok() {
                                backoff = StreamBackoff::new(StreamBackoff::seed_for(
                                    0x5055_5348_5254_5259,
                                    &[&coord.ctx.machine_id, &ws, &label],
                                ));
                            }
                        }
                    }
                }
                if link_owned.cancel.is_cancelled() || link_owned.auth.is_revoked() {
                    return;
                }
                if !entry_owned.dirty.load(Ordering::SeqCst) {
                    return;
                }
                let res = {
                    let _lock = entry_owned.lock.lock().await;
                    coord
                        .push_room_delta_locked(&ws, &room_owned, &entry_owned, &link_owned)
                        .await
                };
                coord.on_today_push_outcome(&ws, &room_owned, &res);
                match res {
                    Ok(()) => {
                        if !entry_owned.dirty.load(Ordering::SeqCst) {
                            return;
                        }
                        last_retry_after = None;
                    }
                    Err(err)
                        if err.disposition.is_auth_revoked()
                            || err.kind == PortErrorKind::Forbidden =>
                    {
                        entry_owned.dirty.store(false, Ordering::SeqCst);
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

    fn queue_offline_room(&self, workspace_id: &str, room: &DataPlaneRoom) {
        if workspace_id == "local" || workspace_id.starts_with("lw_") {
            return;
        }
        let mut pending = self.pending_offline_rooms.lock();
        let rooms = pending.entry(workspace_id.to_string()).or_default();
        if !rooms.contains(room) {
            rooms.push(room.clone());
        }
    }

    fn take_offline_rooms(&self, workspace_id: &str) -> Vec<DataPlaneRoom> {
        self.pending_offline_rooms
            .lock()
            .remove(workspace_id)
            .unwrap_or_default()
    }

    fn mark_room_dirty(
        &self,
        workspace_id: &str,
        room: &DataPlaneRoom,
    ) -> Option<(Arc<WorkspaceCloudLink>, Arc<RoomSyncEntry>)> {
        let Some(link) = self.workspace_link_for(workspace_id) else {
            self.queue_offline_room(workspace_id, room);
            return None;
        };
        if link.cancel.is_cancelled() || link.auth.is_revoked() {
            return None;
        }
        let entry = match self.get_room_entry(workspace_id, room) {
            Some(entry) => entry,
            None => {
                let Ok(snap) = link.auth.current() else {
                    return None;
                };
                match room {
                    DataPlaneRoom::Doc { doc_id } => {
                        let url =
                            self.doc_push_url(&snap.gateway_base_url, workspace_id, doc_id)?;
                        self.register_room_entry(workspace_id, room.clone(), url, false, false)
                    }
                    DataPlaneRoom::FlockDoc { flock_doc_id }
                        if flock_doc_id == &format!("{workspace_id}:sr") =>
                    {
                        let url = self.schedule_registry_url_for_workspace(
                            &snap.gateway_base_url,
                            workspace_id,
                        );
                        self.register_room_entry(workspace_id, room.clone(), url, true, false)
                    }
                    _ => return None,
                }
            }
        };
        entry.dirty.store(true, Ordering::SeqCst);
        Some((link, entry))
    }

    async fn push_room_delta(self: &Arc<Self>, workspace_id: &str, room: DataPlaneRoom) {
        if let DataPlaneRoom::RoostStream { session_id } = room {
            let link = self.workspace_link_for(workspace_id);
            self.roost
                .push_session_now(workspace_id, &session_id, link)
                .await;
            return;
        }
        if let Some((link, entry)) = self.mark_room_dirty(workspace_id, &room) {
            // RPC callers still await their own flush before replying.
            self.flush_room_push(workspace_id, &room, &entry, &link, false)
                .await;
        }
    }

    async fn flush_room_push(
        self: &Arc<Self>,
        workspace_id: &str,
        room: &DataPlaneRoom,
        entry: &Arc<RoomSyncEntry>,
        link: &Arc<WorkspaceCloudLink>,
        queued: bool,
    ) {
        let res = {
            let _guard = entry.lock.lock().await;
            if queued {
                // Release the reservation before checking dirty. An update arriving
                // during this send can queue exactly one successor without a lost wakeup.
                entry.push_queued.store(false, Ordering::SeqCst);
                if !entry.dirty.load(Ordering::SeqCst) {
                    return;
                }
            }
            if link.cancel.is_cancelled() || link.auth.is_revoked() {
                return;
            }
            self.push_room_delta_locked(workspace_id, room, entry, link)
                .await
        };
        self.on_today_push_outcome(workspace_id, room, &res);
        match res {
            Ok(()) => {
                if let DataPlaneRoom::Doc { doc_id } = room
                    && let Some(sid) = doc_id.strip_prefix("session-")
                    && self
                        .session_belongs_to_local_machine(workspace_id, sid)
                        .await
                    && let Ok(snap) = link.auth.current()
                {
                    self.request_session_watcher(
                        Arc::clone(link),
                        &snap.gateway_base_url,
                        sid.to_string(),
                        SessionWatcherDemand::TransientLease {
                            retain_ms: TRANSIENT_SESSION_RETAIN_MS,
                        },
                    );
                }
            }
            Err(err) => {
                self.maybe_schedule_room_push_retry(workspace_id, room, entry, link, &err);
            }
        }
    }

    async fn bootstrap_room_from_remote(
        &self,
        workspace_id: &str,
        room: &DataPlaneRoom,
        entry: &RoomSyncEntry,
        link: &WorkspaceCloudLink,
    ) -> PortResult<String> {
        self.check_remote_pulls_allowed(workspace_id)?;
        let _guard = entry.lock.lock().await;
        let mut snap = link.auth.current_or_proactive_refresh(self).await?;
        let mut boot_opt = None;
        for _auth_attempt in 0..3 {
            match self
                .streams
                .bootstrap_stream(&entry.stream_url, snap.token.expose_secret())
                .await
            {
                Ok(boot) => {
                    link.auth.mark_auth_healthy(snap.generation);
                    boot_opt = Some(boot);
                    break;
                }
                Err(err) if err.kind == PortErrorKind::Unauthorized => {
                    snap = link
                        .auth
                        .on_gateway_unauthorized(snap.generation, &err.message, self)
                        .await?;
                }
                Err(err) => return Err(err),
            }
        }
        let boot = boot_opt.ok_or_else(|| {
            PortError::retryable(
                "cloud_bridge.bootstrap_room_from_remote exhausted auth retries",
                None,
            )
        })?;
        let (opened_snapshot, opened_items) = self.open_inbound_room_bootstrap(
            workspace_id,
            room,
            boot.snapshot,
            boot.snapshot_offset.as_deref(),
            boot.items,
        )?;
        let _imported = self
            .import_raw_deltas_and_merge_versions(
                workspace_id,
                room,
                entry,
                opened_snapshot,
                opened_items,
            )
            .await?;
        Ok(boot.next_offset)
    }

    async fn handle_remote_crdt_items(
        self: &Arc<Self>,
        workspace_id: &str,
        room: &DataPlaneRoom,
        entry: &Arc<RoomSyncEntry>,
        link: &Arc<WorkspaceCloudLink>,
        items: &[Vec<u8>],
    ) -> PortResult<()> {
        if items.is_empty() {
            return Ok(());
        }
        let skip_owner_sync;
        let mut pending_push_err = None;
        {
            let _guard = entry.lock.lock().await;
            let needs_pre_push =
                entry.dirty.load(Ordering::SeqCst) || entry.last_pushed_version.lock().is_none();
            if needs_pre_push
                && let Err(err) = self
                    .push_room_delta_locked(workspace_id, room, entry, link)
                    .await
            {
                pending_push_err = Some(err);
            }
            let opened_items = self.open_inbound_room_items(workspace_id, room, items)?;
            let (imported_any, timestamps_only) = self
                .import_raw_deltas_and_merge_versions(workspace_id, room, entry, None, opened_items)
                .await?;
            skip_owner_sync = timestamps_only;
            let needs_post_push = imported_any
                && (entry.dirty.load(Ordering::SeqCst)
                    || entry.last_pushed_version.lock().is_none());
            if needs_post_push
                && let Err(err) = self
                    .push_room_delta_locked(workspace_id, room, entry, link)
                    .await
            {
                pending_push_err = Some(err);
            }
        }
        if let Some(err) = pending_push_err {
            self.maybe_schedule_room_push_retry(workspace_id, room, entry, link, &err);
        }

        self.ctx
            .local_push_sink
            .notify_room_updated(workspace_id, room.clone());

        if matches!(room, DataPlaneRoom::Meta) {
            if !skip_owner_sync {
                self.ensure_machine_sessions_synced(workspace_id).await;
            }
            self.roost.flush_offline_workspace(Arc::clone(link));
        }
        if matches!(
            room,
            DataPlaneRoom::FlockDoc { flock_doc_id }
                if flock_doc_id == &format!("{workspace_id}:sr")
        ) {
            self.ensure_workspace_schedules_synced(workspace_id).await;
        }

        (self.ctx.room_changed_notifier)(&WorkspaceId(workspace_id.to_string()), room);
        Ok(())
    }

    fn spawn_crdt_sse_loop(
        self: &Arc<Self>,
        link: Arc<WorkspaceCloudLink>,
        stream_cancel: CancellationToken,
        room: DataPlaneRoom,
        entry: Arc<RoomSyncEntry>,
        initial_offset: String,
    ) {
        self.spawn_crdt_sse_loop_with_sync_gate(
            link,
            stream_cancel,
            room,
            entry,
            initial_offset,
            None,
        );
    }

    fn spawn_crdt_sse_loop_with_sync_gate(
        self: &Arc<Self>,
        link: Arc<WorkspaceCloudLink>,
        stream_cancel: CancellationToken,
        room: DataPlaneRoom,
        entry: Arc<RoomSyncEntry>,
        initial_offset: String,
        initial_sync_gen: Option<u64>,
    ) {
        let coord = Arc::clone(self);
        let ws = link.workspace_id.clone();
        let sync_gen_guard = initial_sync_gen.map(|gen_token| {
            RoomSyncGenerationGuard::new(
                Arc::clone(&coord),
                Arc::clone(&link),
                ws.clone(),
                room.clone(),
                gen_token,
            )
        });
        let spawn_link = Arc::clone(&link);
        spawn_link.spawn(async move {
            let mut sync_gen_guard = sync_gen_guard;
            let mut offset = initial_offset;
            let mut sync_gen = initial_sync_gen;
            let room_label = room_backoff_label(&room);
            let mut backoff = StreamBackoff::new(StreamBackoff::seed_for(
                0x4352_4454_5353_4531,
                &[&coord.ctx.machine_id, &ws, &room_label],
            ));
            let mut slow_backoff = recovery::SlowRecoveryBackoff::new();
            loop {
                if stream_cancel.is_cancelled()
                    || link.cancel.is_cancelled()
                    || link.auth.is_revoked()
                {
                    return;
                }
                if let Err(err) = coord.check_remote_pulls_allowed(&ws) {
                    lody_telemetry::tracing::info!(
                        workspace_id = %ws,
                        error = %err,
                        "stopping remote crdt sse pulls due to e2ee mount safety state"
                    );
                    return;
                }
                let snap = match link.auth.current_or_proactive_refresh(coord.as_ref()).await {
                    Ok(s) => s,
                    Err(err) if err.disposition.is_auth_revoked() => {
                        lody_telemetry::tracing::warn!(
                            workspace_id = %ws,
                            error_code = err.code.as_str(),
                            error = %err,
                            "cloud crdt sse auth revoked; stopping loop"
                        );
                        return;
                    }
                    Err(err) => {
                        let retry_after = match err.disposition {
                            ErrorDisposition::Retryable { retry_after_ms } => retry_after_ms,
                            _ => None,
                        };
                        let now_mono = coord.ctx.clock.now_monotonic_ms().as_u64();
                        let delay = backoff.on_connection_closed(None, now_mono, retry_after);
                        tokio::select! {
                            _ = stream_cancel.cancelled() => return,
                            _ = link.cancel.cancelled() => return,
                            _ = tokio::time::sleep(delay) => {}
                        }
                        continue;
                    }
                };

                let sse_url = format!("{}?live=sse&offset={offset}", entry.stream_url);
                let next_offset_holder = Arc::new(Mutex::new(offset.clone()));
                let established_at = Mutex::new(None::<u64>);
                let import_failed = Arc::new(AtomicBool::new(false));
                let caught_up = Arc::new(AtomicBool::new(false));
                let current_sync_gen = sync_gen;
                let est_ref = &established_at;
                let clock_open = Arc::clone(&coord.ctx.clock);
                let auth_open = Arc::clone(&link.auth);
                let used_gen = snap.generation;

                let offset_cb = Arc::clone(&next_offset_holder);
                let coord_cb = Arc::clone(&coord);
                let ws_cb = ws.clone();
                let room_cb = room.clone();
                let entry_cb = Arc::clone(&entry);
                let link_cb = Arc::clone(&link);
                let stream_cancel_cb = stream_cancel.clone();
                let import_failed_cb = Arc::clone(&import_failed);
                let caught_up_cb = Arc::clone(&caught_up);

                let sse_cancel = stream_cancel.child_token();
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
                            let room_cb = room_cb.clone();
                            let entry_cb = Arc::clone(&entry_cb);
                            let link_cb = Arc::clone(&link_cb);
                            let stream_cancel_cb = stream_cancel_cb.clone();
                            let import_failed_cb = Arc::clone(&import_failed_cb);
                            let caught_up_cb = Arc::clone(&caught_up_cb);
                            async move {
                                if ev.event_type == "control" {
                                    if let Ok(val) = serde_json::from_str::<Value>(&ev.data) {
                                        if let Some(next) =
                                            val.get("streamNextOffset").and_then(Value::as_str)
                                        {
                                            *offset_cb.lock() = next.to_string();
                                        }
                                        if val.get("upToDate").and_then(Value::as_bool)
                                            == Some(true)
                                            && !stream_cancel_cb.is_cancelled()
                                            && !link_cb.cancel.is_cancelled()
                                            && !link_cb.auth.is_revoked()
                                            && let Some(gen_token) = current_sync_gen
                                            && !caught_up_cb.swap(true, Ordering::SeqCst)
                                            && matches!(
                                                coord_cb
                                                    .ctx
                                                    .sync_port
                                                    .mark_remote_room_connection_synced(
                                                        &WorkspaceId(ws_cb.clone()),
                                                        &room_cb,
                                                        gen_token,
                                                    ),
                                                Ok(true)
                                            )
                                        {
                                            (coord_cb.ctx.room_changed_notifier)(
                                                &WorkspaceId(ws_cb.clone()),
                                                &room_cb,
                                            );
                                            if matches!(room_cb, DataPlaneRoom::Meta) {
                                                coord_cb.on_meta_sse_caught_up(&ws_cb, &link_cb);
                                            }
                                        }
                                    }
                                } else if ev.event_type == "data"
                                    && let Some(bytes) = ev.decode_base64()
                                    && !bytes.is_empty()
                                {
                                    let items = decode_items(&bytes);
                                    if let Err(err) = coord_cb
                                        .handle_remote_crdt_items(
                                            &ws_cb, &room_cb, &entry_cb, &link_cb, &items,
                                        )
                                        .await
                                    {
                                        import_failed_cb.store(true, Ordering::SeqCst);
                                        return Err(err);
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
                                } else if coord.check_remote_pulls_allowed(&ws).is_err() {
                                    sse_cancel.cancel();
                                }
                            }
                        }
                    }
                };
                if coord.check_remote_pulls_allowed(&ws).is_err() {
                    return;
                }
                offset = next_offset_holder.lock().clone();
                if stream_cancel.is_cancelled()
                    || link.cancel.is_cancelled()
                    || link.auth.is_revoked()
                {
                    return;
                }
                if let Some(expected_gen) = sync_gen {
                    let Some(next_gen) = coord.advance_remote_room_sync_generation(
                        &link,
                        &stream_cancel,
                        &ws,
                        &room,
                        expected_gen,
                    ) else {
                        return;
                    };
                    sync_gen = Some(next_gen);
                    if let Some(guard) = sync_gen_guard.as_mut() {
                        guard.set(next_gen);
                    }
                }

                if matches!(res, Ok(SseOutcome::StreamGone)) {
                    match coord
                        .bootstrap_room_from_remote(&ws, &room, &entry, &link)
                        .await
                    {
                        Ok(new_offset) => {
                            offset = new_offset;
                            backoff = StreamBackoff::new(StreamBackoff::seed_for(
                                0x4352_4454_5353_4531,
                                &[&coord.ctx.machine_id, &ws, &room_label],
                            ));
                            coord
                                .ctx
                                .local_push_sink
                                .notify_room_updated(&ws, room.clone());
                            if matches!(room, DataPlaneRoom::Meta) {
                                coord.ensure_machine_sessions_synced(&ws).await;
                            } else if matches!(
                                room,
                                DataPlaneRoom::FlockDoc { ref flock_doc_id }
                                    if flock_doc_id == &format!("{ws}:sr")
                            ) {
                                coord.ensure_workspace_schedules_synced(&ws).await;
                            }
                            (coord.ctx.room_changed_notifier)(&WorkspaceId(ws.clone()), &room);
                            continue;
                        }
                        Err(err) if err.kind == PortErrorKind::Forbidden => {
                            let delay = slow_backoff.next_delay();
                            lody_telemetry::tracing::warn!(
                                workspace_id = %ws,
                                delay_ms = delay.as_millis() as u64,
                                error_code = err.code.as_str(),
                                error = %err,
                                "cloud crdt re-bootstrap forbidden after 410; retrying with slow backoff"
                            );
                            tokio::select! {
                                _ = stream_cancel.cancelled() => return,
                                _ = link.cancel.cancelled() => return,
                                _ = tokio::time::sleep(delay) => {}
                            }
                            continue;
                        }
                        Err(err) => {
                            let retry_after = match err.disposition {
                                ErrorDisposition::Retryable { retry_after_ms } => retry_after_ms,
                                _ => None,
                            };
                            let now_mono = coord.ctx.clock.now_monotonic_ms().as_u64();
                            let delay = backoff.on_connection_closed(None, now_mono, retry_after);
                            if !delay.is_zero() {
                                tokio::select! {
                                    _ = stream_cancel.cancelled() => return,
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
                let now_mono = coord.ctx.clock.now_monotonic_ms().as_u64();
                let reconnect_delay = match res {
                    Ok(_) => {
                        slow_backoff.reset();
                        backoff.on_connection_closed(est, now_mono, None)
                    }
                    Err(err) if err.kind == PortErrorKind::Forbidden => {
                        let delay = slow_backoff.next_delay();
                        lody_telemetry::tracing::warn!(
                            workspace_id = %ws,
                            delay_ms = delay.as_millis() as u64,
                            error_code = err.code.as_str(),
                            error = %err,
                            "cloud crdt sse forbidden; retrying with slow backoff"
                        );
                        delay
                    }
                    Err(err) if err.kind == PortErrorKind::Unauthorized => {
                        match link
                            .auth
                            .on_gateway_unauthorized(snap.generation, &err.message, coord.as_ref())
                            .await
                        {
                            Ok(_) => Duration::ZERO,
                            Err(auth_err) if auth_err.disposition.is_auth_revoked() => {
                                lody_telemetry::tracing::warn!(
                                    workspace_id = %ws,
                                    error_code = auth_err.code.as_str(),
                                    error = %auth_err,
                                    "cloud crdt sse auth revoked; stopping workspace streams"
                                );
                                return;
                            }
                            Err(_) => backoff.on_connection_closed(est, now_mono, None),
                        }
                    }
                    Err(err) => {
                        lody_telemetry::tracing::debug!(
                            op = "cloud_bridge.crdt_sse_stream",
                            error_code = err.code.as_str(),
                            error = %err,
                            "cloud crdt sse ended"
                        );
                        let retry_after = match err.disposition {
                            ErrorDisposition::Retryable { retry_after_ms } => retry_after_ms,
                            _ => None,
                        };
                        backoff.on_connection_closed(est, now_mono, retry_after)
                    }
                };
                if !reconnect_delay.is_zero() {
                    tokio::select! {
                        _ = stream_cancel.cancelled() => return,
                        _ = link.cancel.cancelled() => return,
                        _ = tokio::time::sleep(reconnect_delay) => {}
                    }
                }
            }
        });
    }

    fn spawn_workspace_catalog_sync(
        self: &Arc<Self>,
        link: Arc<WorkspaceCloudLink>,
        gateway_base_url: String,
    ) {
        let workspace_id = link.workspace_id.clone();
        let flock_doc_id = format!("{workspace_id}:wf:workspace");
        let room = DataPlaneRoom::FlockDoc {
            flock_doc_id: flock_doc_id.clone(),
        };
        let Ok(stream_url) = durable_stream_url_in_bucket(
            &gateway_base_url,
            self.workspace_bucket_id(&workspace_id),
            &flock_doc_id,
        ) else {
            return;
        };
        let entry = self.register_room_entry(&workspace_id, room.clone(), stream_url, true, true);
        self.ctx
            .sync_port
            .mark_remote_room_sync_pending(&WorkspaceId(workspace_id.clone()), &room)
            .log_debug_if_err("cloud_bridge.mark_wf_sync_pending");
        let coord = Arc::clone(self);
        let link_spawn = Arc::clone(&link);
        let link_task = Arc::clone(&link);
        link_spawn.spawn(async move {
            let mut backoff = StreamBackoff::new(StreamBackoff::seed_for(
                0x5746_4341_5441_4C4F,
                &[&coord.ctx.machine_id, &workspace_id],
            ));
            let mut slow_backoff = recovery::SlowRecoveryBackoff::new();
            loop {
                if link_task.cancel.is_cancelled() || link_task.auth.is_revoked() {
                    return;
                }
                match coord
                    .bootstrap_room_from_remote(&workspace_id, &room, &entry, &link_task)
                    .await
                {
                    Ok(offset) => {
                        if let Err(err) = coord.ctx.sync_port.mark_remote_room_bootstrapped(
                            &WorkspaceId(workspace_id.clone()),
                            &room,
                        ) {
                            Err::<(), _>(err).log_warn_if_err("cloud_bridge.mark_wf_bootstrapped");
                        }
                        coord
                            .ctx
                            .local_push_sink
                            .notify_room_updated(&workspace_id, room.clone());
                        (coord.ctx.room_changed_notifier)(
                            &WorkspaceId(workspace_id.clone()),
                            &room,
                        );
                        coord.spawn_crdt_sse_loop(
                            Arc::clone(&link_task),
                            link_task.cancel.clone(),
                            room.clone(),
                            entry,
                            offset,
                        );
                        return;
                    }
                    Err(err) if err.disposition.is_auth_revoked() => {
                        Err::<(), _>(err).log_warn_if_err("cloud_bridge.workspace_catalog_auth");
                        return;
                    }
                    Err(err)
                        if err.kind == PortErrorKind::NotFound
                            || Self::is_transient_session_bootstrap_error(&err) =>
                    {
                        let retry_after = if err.kind == PortErrorKind::NotFound {
                            Some(30_000)
                        } else {
                            match err.disposition {
                                ErrorDisposition::Retryable { retry_after_ms } => retry_after_ms,
                                _ => err.retry_after_ms(),
                            }
                        };
                        let now_mono = coord.ctx.clock.now_monotonic_ms().as_u64();
                        let delay = backoff.on_connection_closed(None, now_mono, retry_after);
                        lody_telemetry::tracing::debug!(
                            workspace_id = %workspace_id,
                            delay_ms = delay.as_millis() as u64,
                            error_code = err.code.as_str(),
                            error = %err,
                            "workspace MCP catalog bootstrap failed; retrying independently"
                        );
                        tokio::select! {
                            _ = link_task.cancel.cancelled() => return,
                            _ = tokio::time::sleep(delay) => {}
                        }
                    }
                    Err(err) => {
                        let delay = slow_backoff.next_delay();
                        lody_telemetry::tracing::warn!(
                            workspace_id = %workspace_id,
                            delay_ms = delay.as_millis() as u64,
                            error_code = err.code.as_str(),
                            error = %err,
                            "workspace MCP catalog bootstrap rejected or failed; retrying with slow backoff"
                        );
                        tokio::select! {
                            _ = link_task.cancel.cancelled() => return,
                            _ = tokio::time::sleep(delay) => {}
                        }
                    }
                }
            }
        });
    }

    fn signal_watcher_boot(state: &SessionWatcherState, res: PortResult<()>) {
        let mut slot = state.boot_signal.0.lock();
        if slot.is_none() {
            *slot = Some(res);
            state.boot_signal.1.notify_all();
        }
    }

    fn watcher_needs_stay_alive(&self, state: &SessionWatcherState) -> bool {
        if state.owner_pending.load(Ordering::SeqCst)
            || state.local_observers.load(Ordering::SeqCst) > 0
        {
            return true;
        }
        let now_mono = self.ctx.clock.now_monotonic_ms().as_u64();
        let mut until_guard = state.transient_until_mono_ms.lock();
        match *until_guard {
            Some(deadline) if deadline > now_mono => true,
            Some(_) => {
                *until_guard = None;
                false
            }
            None => false,
        }
    }

    fn maybe_release_session_watcher(
        &self,
        ws: &str,
        sid: &str,
        expected: &Arc<SessionWatcherState>,
    ) {
        if self.watcher_needs_stay_alive(expected) {
            return;
        }
        let key = (ws.to_string(), sid.to_string());
        let removed = {
            let mut watchers = self.session_watchers.lock();
            if watchers
                .get(&key)
                .is_some_and(|cur| Arc::ptr_eq(cur, expected))
                && !self.watcher_needs_stay_alive(expected)
            {
                watchers.remove(&key)
            } else {
                None
            }
        };
        if let Some(watcher) = removed {
            watcher.cancel.cancel();
            watcher.transient_wake.notify_one();
            Self::signal_watcher_boot(
                &watcher,
                Err(PortError::new(
                    PortErrorKind::Unavailable,
                    "session watcher released",
                )),
            );
        }
    }

    fn request_session_watcher(
        self: &Arc<Self>,
        link: Arc<WorkspaceCloudLink>,
        gateway_base_url: &str,
        session_id: String,
        demand: SessionWatcherDemand,
    ) -> Option<Arc<SessionWatcherState>> {
        let ws_owned = link.workspace_id.clone();
        let key = (ws_owned.clone(), session_id.clone());
        let now_mono = self.ctx.clock.now_monotonic_ms().as_u64();
        let mut spawn_state: Option<Arc<SessionWatcherState>> = None;
        let state = {
            let mut watchers = self.session_watchers.lock();
            if let Some(existing) = watchers.get(&key)
                && !existing.cancel.is_cancelled()
                && existing.link_id == link.link_id
            {
                match demand {
                    SessionWatcherDemand::OwnerPending(pending) => {
                        existing.owner_pending.store(pending, Ordering::SeqCst);
                        if pending {
                            existing.sse_after_boot.store(true, Ordering::SeqCst);
                        }
                    }
                    SessionWatcherDemand::RetainObserver => {
                        existing.local_observers.fetch_add(1, Ordering::SeqCst);
                        existing.sse_after_boot.store(true, Ordering::SeqCst);
                    }
                    SessionWatcherDemand::ReleaseObserver => {
                        if existing.local_observers.load(Ordering::SeqCst) > 0 {
                            existing.local_observers.fetch_sub(1, Ordering::SeqCst);
                        }
                    }
                    SessionWatcherDemand::TransientRead { retain_ms } => {
                        let deadline = now_mono.saturating_add(retain_ms.max(1));
                        let mut guard = existing.transient_until_mono_ms.lock();
                        let next = guard.map_or(deadline, |prev| prev.max(deadline));
                        *guard = Some(next);
                        existing.transient_wake.notify_one();
                    }
                    SessionWatcherDemand::TransientLease { retain_ms } => {
                        existing.sse_after_boot.store(true, Ordering::SeqCst);
                        let deadline = now_mono.saturating_add(retain_ms.max(1));
                        let mut guard = existing.transient_until_mono_ms.lock();
                        let next = guard.map_or(deadline, |prev| prev.max(deadline));
                        *guard = Some(next);
                        existing.transient_wake.notify_one();
                    }
                }
                Arc::clone(existing)
            } else {
                if matches!(
                    demand,
                    SessionWatcherDemand::OwnerPending(false)
                        | SessionWatcherDemand::ReleaseObserver
                ) {
                    watchers.remove(&key);
                    return None;
                }
                let transient_until = match demand {
                    SessionWatcherDemand::TransientRead { retain_ms }
                    | SessionWatcherDemand::TransientLease { retain_ms } => {
                        Some(now_mono.saturating_add(retain_ms.max(1)))
                    }
                    _ => None,
                };
                let sse_after_boot = !matches!(demand, SessionWatcherDemand::TransientRead { .. });
                let created = Arc::new(SessionWatcherState {
                    link_id: link.link_id,
                    cancel: link.cancel.child_token(),
                    owner_pending: AtomicBool::new(matches!(
                        demand,
                        SessionWatcherDemand::OwnerPending(true)
                    )),
                    local_observers: AtomicUsize::new(usize::from(matches!(
                        demand,
                        SessionWatcherDemand::RetainObserver
                    ))),
                    sse_after_boot: AtomicBool::new(sse_after_boot),
                    transient_until_mono_ms: Mutex::new(transient_until),
                    transient_wake: Arc::new(tokio::sync::Notify::new()),
                    boot_signal: Arc::new((Mutex::new(None), Condvar::new())),
                });
                watchers.insert(key.clone(), Arc::clone(&created));
                spawn_state = Some(Arc::clone(&created));
                created
            }
        };

        if let Some(watcher) = spawn_state {
            self.spawn_session_watcher_task(
                Arc::clone(&link),
                gateway_base_url,
                session_id,
                watcher,
            );
        } else if matches!(
            demand,
            SessionWatcherDemand::OwnerPending(false) | SessionWatcherDemand::ReleaseObserver
        ) {
            self.maybe_release_session_watcher(&ws_owned, &session_id, &state);
        }
        Some(state)
    }

    fn spawn_session_watcher_task(
        self: &Arc<Self>,
        link: Arc<WorkspaceCloudLink>,
        gateway_base_url: &str,
        session_id: String,
        watcher: Arc<SessionWatcherState>,
    ) {
        let ws_owned = link.workspace_id.clone();
        let room = DataPlaneRoom::Doc {
            doc_id: format!("session-{session_id}"),
        };
        let url = self.session_doc_url_for_workspace(gateway_base_url, &ws_owned, &session_id);
        let entry = self.register_room_entry(&ws_owned, room.clone(), url, false, false);

        // Spawn bounded transient lease reaper so temporary observers clean up deterministically.
        let reaper_coord = Arc::clone(self);
        let reaper_ws = ws_owned.clone();
        let reaper_sid = session_id.clone();
        let reaper_state = Arc::clone(&watcher);
        let reaper_spawn = Arc::clone(&link);
        reaper_spawn.spawn(async move {
            loop {
                if reaper_state.cancel.is_cancelled() {
                    return;
                }
                let deadline_opt = *reaper_state.transient_until_mono_ms.lock();
                if let Some(deadline) = deadline_opt {
                    let now = reaper_coord.ctx.clock.now_monotonic_ms().as_u64();
                    if now >= deadline {
                        reaper_coord.maybe_release_session_watcher(
                            &reaper_ws,
                            &reaper_sid,
                            &reaper_state,
                        );
                        if reaper_state.cancel.is_cancelled() {
                            return;
                        }
                    } else {
                        tokio::select! {
                            _ = reaper_state.cancel.cancelled() => return,
                            _ = reaper_state.transient_wake.notified() => {}
                            _ = tokio::time::sleep(Duration::from_millis(deadline - now)) => {}
                        }
                        continue;
                    }
                }
                tokio::select! {
                    _ = reaper_state.cancel.cancelled() => return,
                    _ = reaper_state.transient_wake.notified() => {}
                }
            }
        });

        let coord = Arc::clone(self);
        let link_spawn = Arc::clone(&link);
        let link_task = Arc::clone(&link);
        link_spawn.spawn(async move {
            let mut backoff = StreamBackoff::new(StreamBackoff::seed_for(
                0x5345_5353_424F_4F54,
                &[&coord.ctx.machine_id, &ws_owned, &session_id],
            ));
            let mut idle_retries = 0usize;
            let next_offset = loop {
                match coord
                    .bootstrap_room_from_remote(&ws_owned, &room, &entry, &link_task)
                    .await
                {
                    Ok(offset) => {
                        Self::signal_watcher_boot(&watcher, Ok(()));
                        break offset;
                    }
                    Err(err)
                        if !watcher.owner_pending.load(Ordering::SeqCst)
                            && err.kind == PortErrorKind::NotFound =>
                    {
                        Self::signal_watcher_boot(&watcher, Ok(()));
                        coord.release_watcher_on_exit(&ws_owned, &session_id, &watcher);
                        return;
                    }
                    Err(err) if CloudCoordinator::is_transient_session_bootstrap_error(&err) => {
                        if watcher.owner_pending.load(Ordering::SeqCst) {
                            if coord.session_still_needs_sync(&ws_owned, &session_id).await
                                == Some(false)
                            {
                                watcher.owner_pending.store(false, Ordering::SeqCst);
                                if !coord.watcher_needs_stay_alive(&watcher) {
                                    Self::signal_watcher_boot(&watcher, Ok(()));
                                    coord.release_watcher_on_exit(&ws_owned, &session_id, &watcher);
                                    return;
                                }
                            }
                        } else {
                            idle_retries += 1;
                            if idle_retries >= 3 {
                                Self::signal_watcher_boot(&watcher, Err(err));
                                coord.release_watcher_on_exit(&ws_owned, &session_id, &watcher);
                                return;
                            }
                        }
                        let retry_after = match err.disposition {
                            ErrorDisposition::Retryable { retry_after_ms } => retry_after_ms,
                            _ => err.retry_after_ms(),
                        };
                        let now_mono = coord.ctx.clock.now_monotonic_ms().as_u64();
                        let delay = backoff.on_connection_closed(None, now_mono, retry_after);
                        lody_telemetry::tracing::debug!(
                            workspace_id = %ws_owned,
                            session_id = %session_id,
                            delay_ms = delay.as_millis() as u64,
                            error_code = err.code.as_str(),
                            error = %err,
                            "session document bootstrap failed transiently; retrying"
                        );
                        tokio::select! {
                            _ = watcher.cancel.cancelled() => {
                                coord.release_watcher_on_exit(&ws_owned, &session_id, &watcher);
                                return;
                            }
                            _ = link_task.cancel.cancelled() => {
                                coord.release_watcher_on_exit(&ws_owned, &session_id, &watcher);
                                return;
                            }
                            _ = tokio::time::sleep(delay) => {}
                        }
                    }
                    Err(err) => {
                        Self::signal_watcher_boot(&watcher, Err(err.clone()));
                        coord.release_watcher_on_exit(&ws_owned, &session_id, &watcher);
                        Err::<(), _>(err)
                            .log_warn_if_err("cloud_bridge.session_bootstrap_from_remote");
                        return;
                    }
                }
            };
            coord
                .ctx
                .local_push_sink
                .notify_room_updated(&ws_owned, room.clone());
            (coord.ctx.room_changed_notifier)(&WorkspaceId(ws_owned.clone()), &room);
            let keep_sse = watcher.owner_pending.load(Ordering::SeqCst)
                || watcher.local_observers.load(Ordering::SeqCst) > 0
                || watcher.sse_after_boot.load(Ordering::SeqCst);
            if !keep_sse {
                coord.release_watcher_on_exit(&ws_owned, &session_id, &watcher);
                return;
            }
            coord.spawn_crdt_sse_loop(
                Arc::clone(&link_task),
                watcher.cancel.clone(),
                room.clone(),
                entry,
                next_offset,
            );
        });
    }

    fn release_watcher_on_exit(&self, ws: &str, sid: &str, watcher: &Arc<SessionWatcherState>) {
        let mut watchers = self.session_watchers.lock();
        let key = (ws.to_string(), sid.to_string());
        if watchers
            .get(&key)
            .is_some_and(|cur| Arc::ptr_eq(cur, watcher))
        {
            watchers.remove(&key);
        }
        watcher.cancel.cancel();
        watcher.transient_wake.notify_one();
        Self::signal_watcher_boot(
            watcher,
            Err(PortError::new(
                PortErrorKind::Unavailable,
                "session watcher exited",
            )),
        );
    }

    async fn ensure_machine_sessions_synced(self: &Arc<Self>, workspace_id: &str) {
        let Some(link) = self.workspace_link_for(workspace_id) else {
            return;
        };
        let Ok(snap) = link.auth.current() else {
            return;
        };
        let sync_port = Arc::clone(&self.ctx.sync_port);
        let ws = WorkspaceId(workspace_id.to_string());
        let mid = self.ctx.machine_id.clone();
        let Ok(Ok(pending_sessions)) = tokio::task::spawn_blocking(move || {
            let list = sync_port.list_machine_sessions_needing_dispatch(&ws, &mid)?;
            Ok::<_, PortError>(
                list.into_iter()
                    .filter(|info| Self::session_needs_owner_sync(&*sync_port, &ws, info))
                    .map(|info| {
                        (
                            info.session_id,
                            info.history_backend.as_deref() == Some("roost"),
                        )
                    })
                    .collect::<Vec<_>>(),
            )
        })
        .await
        else {
            lody_telemetry::tracing::warn!(workspace_id = %workspace_id, "skipping owner sync watcher pruning after meta scan error");
            return;
        };

        let mut pending_ids = BTreeSet::new();
        let mut roost_pending_ids = BTreeSet::new();
        for (sid, is_roost) in pending_sessions {
            pending_ids.insert(sid.clone());
            if is_roost {
                roost_pending_ids.insert(sid.clone());
                self.roost.request_session_sync(
                    Arc::clone(&link),
                    &snap.gateway_base_url,
                    sid.clone(),
                    crate::roost_transport::RoostSessionDemand::OwnerPending(true),
                );
            }
            self.request_session_watcher(
                Arc::clone(&link),
                &snap.gateway_base_url,
                sid,
                SessionWatcherDemand::OwnerPending(true),
            );
        }

        let cleared: Vec<String> = {
            let watchers = self.session_watchers.lock();
            watchers
                .iter()
                .filter(|((w, sid), state)| {
                    w == workspace_id
                        && state.owner_pending.load(Ordering::SeqCst)
                        && !pending_ids.contains(sid)
                })
                .map(|((_, sid), _)| sid.clone())
                .collect()
        };
        for sid in cleared {
            self.request_session_watcher(
                Arc::clone(&link),
                &snap.gateway_base_url,
                sid,
                SessionWatcherDemand::OwnerPending(false),
            );
        }
        for sid in self.roost.owner_pending_session_ids(workspace_id) {
            if !roost_pending_ids.contains(&sid) {
                self.roost.request_session_sync(
                    Arc::clone(&link),
                    &snap.gateway_base_url,
                    sid,
                    crate::roost_transport::RoostSessionDemand::OwnerPending(false),
                );
            }
        }
    }

    async fn post_with_auth_retry(
        &self,
        link: &WorkspaceCloudLink,
        url: &str,
        bytes: Vec<u8>,
    ) -> PortResult<()> {
        let mut snap = link.auth.current_or_proactive_refresh(self).await?;
        for _auth_attempt in 0..3 {
            match self
                .streams
                .post_raw(url, snap.token.expose_secret(), bytes.clone())
                .await
            {
                Ok(()) => {
                    link.auth.mark_auth_healthy(snap.generation);
                    return Ok(());
                }
                Err(err) if err.kind == PortErrorKind::Unauthorized => {
                    snap = link
                        .auth
                        .on_gateway_unauthorized(snap.generation, &err.message, self)
                        .await?;
                }
                Err(err) => return Err(err),
            }
        }
        Err(PortError::retryable(
            "cloud_bridge.post_with_auth_retry exhausted auth retries",
            None,
        ))
    }

    async fn machine_resources(&self) -> Option<Value> {
        let sampler = self.ctx.machine_monitor_sampler.clone()?;
        let dir = self.ctx.data_dir.clone();
        tokio::task::spawn_blocking(move || sampler.resources(&dir))
            .await
            .ok()
            .flatten()
    }

    async fn post_machine_presence(&self, link: &WorkspaceCloudLink) {
        if !self
            .registration
            .is_workspace_registered(&link.workspace_id)
        {
            return;
        }
        self.publish_machine_presence_once(link).await;
    }

    pub(super) async fn publish_machine_presence_once(&self, link: &WorkspaceCloudLink) {
        match self.post_machine_presence_internal(link).await {
            Ok(()) => {
                if !link.cancel.is_cancelled() && !link.auth.is_revoked() {
                    self.record_presence_publish_success(&link.workspace_id);
                }
            }
            Err(err) => {
                if !link.cancel.is_cancelled() {
                    self.record_presence_publish_failure(&link.workspace_id, &err);
                }
            }
        }
    }

    pub(super) async fn post_machine_presence_internal(
        &self,
        link: &WorkspaceCloudLink,
    ) -> PortResult<()> {
        let snap = link.auth.current_or_proactive_refresh(self).await?;
        let workspace_id = link.workspace_id.as_str();
        let mode = self.workspace_stream_mode(workspace_id);
        let presence_url = format!(
            "{}?ephemeral=presence",
            crate::loro_streams::meta_stream_url_in_bucket(
                &snap.gateway_base_url,
                mode.bucket_id(),
                workspace_id
            )?
        );
        let now_ms = self.ctx.clock.now_epoch_ms().as_u64();
        // Encrypted workspace presence permits only kind, machineId, instanceId and updatedAt.
        let resources = match mode {
            WorkspaceStreamMode::Plaintext => self.machine_resources().await,
            WorkspaceStreamMode::Encrypted => None,
        };
        if let Some(b64) = self.ctx.sync_port.encode_cloud_machine_presence(
            &self.ctx.machine_id,
            &self.presence_instance_id,
            now_ms,
            resources.as_ref().and_then(|v| v.get("r")),
        )? {
            let raw = STANDARD.decode(&b64).map_err(|err| {
                PortError::from_source(
                    PortErrorKind::Internal,
                    format!("decode cloud machine presence: {err}"),
                    err,
                )
            })?;
            if let Err(err) = self.post_with_auth_retry(link, &presence_url, raw).await {
                lody_telemetry::tracing::warn!(
                    op = "cloud_bridge.post_machine_presence",
                    workspace_id = workspace_id,
                    error_code = err.code.as_str(),
                    error = %err,
                    "failed to publish machine presence heartbeat"
                );
                return Err(err);
            }
            emit_parity_event(&ParityTraceEvent::PresencePublished {
                workspace_id: workspace_id.to_string(),
                machine_id: self.ctx.machine_id.clone(),
                online: true,
            });
        }
        let active_sessions = self.active_session_presence_for_heartbeat(workspace_id, mode);
        for (sid, status) in active_sessions {
            if let Ok(Some(b64)) = self.ctx.sync_port.encode_session_presence(
                &self.ctx.machine_id,
                &self.presence_instance_id,
                &sid,
                Some(&status),
                now_ms,
            ) && let Ok(raw) = STANDARD.decode(&b64)
            {
                self.post_with_auth_retry(link, &presence_url, raw)
                    .await
                    .log_warn_if_err("cloud_bridge.post_session_presence");
            }
        }
        Ok(())
    }

    fn spawn_presence_tasks(self: &Arc<Self>, link: Arc<WorkspaceCloudLink>) {
        let sse_coord = Arc::clone(self);
        let sse_link = Arc::clone(&link);
        let sse_spawn = Arc::clone(&link);
        sse_spawn.spawn(async move {
            let mut backoff = StreamBackoff::new(StreamBackoff::seed_for(
                0x5052_4553_5353_4531,
                &[&sse_coord.ctx.machine_id, &sse_link.workspace_id],
            ));
            let mut slow_backoff = recovery::SlowRecoveryBackoff::new();
            loop {
                if sse_link.cancel.is_cancelled() || sse_link.auth.is_revoked() {
                    return;
                }
                let snap = match sse_link
                    .auth
                    .current_or_proactive_refresh(sse_coord.as_ref())
                    .await
                {
                    Ok(s) => s,
                    Err(err) if err.disposition.is_auth_revoked() => {
                        lody_telemetry::tracing::warn!(
                            workspace_id = %sse_link.workspace_id,
                            error_code = err.code.as_str(),
                            error = %err,
                            "cloud presence sse auth revoked; stopping loop"
                        );
                        return;
                    }
                    Err(err) => {
                        let retry_after = match err.disposition {
                            ErrorDisposition::Retryable { retry_after_ms } => retry_after_ms,
                            _ => None,
                        };
                        let now_mono = sse_coord.ctx.clock.now_monotonic_ms().as_u64();
                        let delay = backoff.on_connection_closed(None, now_mono, retry_after);
                        tokio::select! {
                            _ = sse_link.cancel.cancelled() => return,
                            _ = tokio::time::sleep(delay) => {}
                        }
                        continue;
                    }
                };

                let sse_url = format!(
                    "{}&live=sse",
                    presence_stream_url(&snap.gateway_base_url, &sse_link.workspace_id)
                );
                let established_at = Mutex::new(None::<u64>);
                let est_ref = &established_at;
                let clock_open = Arc::clone(&sse_coord.ctx.clock);
                let auth_open = Arc::clone(&sse_link.auth);
                let used_gen = snap.generation;

                let pres_coord = Arc::clone(&sse_coord);
                let pres_ws = sse_link.workspace_id.clone();
                let res = sse_coord
                    .streams
                    .open_sse_once(
                        &sse_url,
                        snap.token.expose_secret(),
                        &sse_link.cancel,
                        move || {
                            auth_open.mark_auth_healthy(used_gen);
                            *est_ref.lock() = Some(clock_open.now_monotonic_ms().as_u64());
                        },
                        move |ev| {
                            pres_coord.handle_presence_sse_event(&pres_ws, &ev);
                            async { Ok(()) }
                        },
                    )
                    .await;

                if sse_link.cancel.is_cancelled() {
                    return;
                }

                let est = *established_at.lock();
                let now_mono = sse_coord.ctx.clock.now_monotonic_ms().as_u64();
                let delay = match res {
                    Ok(()) => {
                        slow_backoff.reset();
                        backoff.on_connection_closed(est, now_mono, None)
                    }
                    Err(err) if err.kind == PortErrorKind::Forbidden => {
                        let delay = slow_backoff.next_delay();
                        lody_telemetry::tracing::warn!(
                            workspace_id = %sse_link.workspace_id,
                            delay_ms = delay.as_millis() as u64,
                            error_code = err.code.as_str(),
                            error = %err,
                            "cloud presence sse forbidden; retrying with slow backoff"
                        );
                        delay
                    }
                    Err(err) if err.kind == PortErrorKind::Unauthorized => {
                        match sse_link
                            .auth
                            .on_gateway_unauthorized(
                                snap.generation,
                                &err.message,
                                sse_coord.as_ref(),
                            )
                            .await
                        {
                            Ok(_) => Duration::ZERO,
                            Err(auth_err) if auth_err.disposition.is_auth_revoked() => {
                                lody_telemetry::tracing::warn!(
                                    workspace_id = %sse_link.workspace_id,
                                    error_code = auth_err.code.as_str(),
                                    error = %auth_err,
                                    "cloud presence sse auth revoked; stopping workspace streams"
                                );
                                return;
                            }
                            Err(_) => backoff.on_connection_closed(est, now_mono, None),
                        }
                    }
                    Err(err) => {
                        lody_telemetry::tracing::debug!(
                            op = "cloud_bridge.presence_sse_stream",
                            error_code = err.code.as_str(),
                            error = %err,
                            "cloud presence sse ended"
                        );
                        let retry_after = match err.disposition {
                            ErrorDisposition::Retryable { retry_after_ms } => retry_after_ms,
                            _ => None,
                        };
                        backoff.on_connection_closed(est, now_mono, retry_after)
                    }
                };
                if !delay.is_zero() {
                    tokio::select! {
                        _ = sse_link.cancel.cancelled() => return,
                        _ = tokio::time::sleep(delay) => {}
                    }
                }
            }
        });

        self.spawn_machine_heartbeat(link);
    }

    fn spawn_machine_heartbeat(self: &Arc<Self>, link: Arc<WorkspaceCloudLink>) {
        let hb_coord = Arc::clone(self);
        let hb_link = Arc::clone(&link);
        link.spawn(async move {
            let seed = StreamBackoff::seed_for(
                0x5052_4553_4842_5431,
                &[&hb_coord.ctx.machine_id, &hb_link.workspace_id],
            );
            let interval = match hb_coord.workspace_stream_mode(&hb_link.workspace_id) {
                WorkspaceStreamMode::Encrypted => Duration::from_secs(30),
                WorkspaceStreamMode::Plaintext => PRESENCE_HEARTBEAT_INTERVAL,
            };
            let max_backoff_ms = u64::try_from(interval.as_millis())
                .unwrap_or(15_000)
                .max(300);
            let mut backoff = StreamBackoff::with_bounds(250, max_backoff_ms, seed);
            let mut reg_rx = hb_coord.registration_wakeup_tx.subscribe();
            loop {
                let delay = if !hb_coord
                    .registration
                    .is_workspace_registered(&hb_link.workspace_id)
                    || hb_coord
                        .registration
                        .is_workspace_online(&hb_link.workspace_id)
                {
                    backoff = StreamBackoff::with_bounds(250, max_backoff_ms, seed);
                    interval
                } else {
                    let now_mono = hb_coord.ctx.clock.now_monotonic_ms().as_u64();
                    backoff.on_connection_closed(None, now_mono, None)
                };
                tokio::select! {
                    _ = hb_link.cancel.cancelled() => return,
                    _ = tokio::time::sleep(delay) => {}
                    changed = reg_rx.changed() => {
                        if changed.is_err() {
                            return;
                        }
                        backoff = StreamBackoff::with_bounds(250, max_backoff_ms, seed);
                    }
                }
                if hb_link.cancel.is_cancelled() || hb_link.auth.is_revoked() {
                    return;
                }
                hb_coord.post_machine_presence(&hb_link).await;
            }
        });
    }

    pub(super) async fn try_bootstrap_workspace_once_detailed(
        self: &Arc<Self>,
        workspace_id: &str,
    ) -> Result<bool, (PortError, bool)> {
        let mut is_registration_step = false;
        self.try_bootstrap_workspace_once_with_stage(workspace_id, &mut is_registration_step)
            .await
            .map_err(|err| (err, is_registration_step))
    }

    #[cfg(test)]
    async fn try_bootstrap_workspace_once(
        self: &Arc<Self>,
        workspace_id: &str,
    ) -> PortResult<bool> {
        let mut is_registration_step = false;
        self.try_bootstrap_workspace_once_with_stage(workspace_id, &mut is_registration_step)
            .await
            .inspect_err(|err| {
                self.record_registration_failure(workspace_id, err, is_registration_step);
            })
    }

    async fn try_bootstrap_workspace_once_with_stage(
        self: &Arc<Self>,
        workspace_id: &str,
        is_registration_step: &mut bool,
    ) -> PortResult<bool> {
        self.check_remote_pulls_allowed(workspace_id)?;
        let (link, gateway_base_url, reg_verdict) = match self.workspace_link_for(workspace_id) {
            Some(existing) => {
                let snap = existing
                    .auth
                    .current_or_proactive_refresh(self.as_ref())
                    .await?;
                let verdict = if self
                    .registration
                    .is_link_activated(workspace_id, existing.link_id)
                {
                    registration::InitialRegistrationVerdict::Registered
                } else {
                    self.attempt_initial_machine_registration(workspace_id)
                        .await
                        .inspect_err(|_| *is_registration_step = true)?
                };
                (existing, snap.gateway_base_url, verdict)
            }
            None => {
                let convex = self.current_convex();
                let (server_time_ms, token_result) = tokio::join!(
                    convex.fetch_server_time_ms(),
                    self.fetch_workspace_token_with_reload(workspace_id),
                );
                if server_time_ms.is_none() {
                    lody_telemetry::tracing::debug!(
                        op = "cloud_bridge.fetch_server_time",
                        "cloud server time probe returned none"
                    );
                }
                let LoroStreamsAuthToken {
                    token,
                    gateway_base_url,
                    expires_in_secs,
                } = match token_result {
                    Ok(t) => t,
                    Err(err) => {
                        emit_parity_event(&ParityTraceEvent::CloudStreamError {
                            machine_id: self.ctx.machine_id.clone(),
                            op: "fetch_loro_streams_token".to_string(),
                            message: err.to_string(),
                        });
                        return Err(err);
                    }
                };
                let token_expires_at_ms = self
                    .ctx
                    .clock
                    .now_epoch_ms()
                    .as_u64()
                    .saturating_add(expires_in_secs.saturating_mul(1_000));
                let reg_verdict = match self
                    .attempt_initial_machine_registration(workspace_id)
                    .await
                {
                    Ok(v) => v,
                    Err(err) => {
                        *is_registration_step = true;
                        return Err(err);
                    }
                };

                let link = self.get_or_create_workspace_link(
                    workspace_id,
                    TokenSnapshot {
                        token: SecretString::new(token),
                        gateway_base_url: gateway_base_url.clone(),
                        generation: 1,
                        exp_ms: token_expires_at_ms,
                    },
                );
                (link, gateway_base_url, reg_verdict)
            }
        };

        let bootstrap_effects = self
            .sync_machines
            .lock()
            .entry(workspace_id.to_string())
            .or_default()
            .begin_bootstrap()?;
        if !bootstrap_effects.contains(&CloudSyncEffect::FetchMetaBootstrap) {
            return Ok(false);
        }

        let meta_url = self.meta_url_for_workspace(&gateway_base_url, workspace_id);
        let meta_entry =
            self.register_room_entry(workspace_id, DataPlaneRoom::Meta, meta_url, true, false);
        let meta_offset = match self
            .bootstrap_room_from_remote(workspace_id, &DataPlaneRoom::Meta, &meta_entry, &link)
            .await
        {
            Ok(offset) => offset,
            Err(err) => {
                self.sync_machines
                    .lock()
                    .entry(workspace_id.to_string())
                    .or_default()
                    .on_bootstrap_failed(&err);
                Err::<(), _>(err.clone()).log_warn_if_err("cloud_bridge.bootstrap_meta_room");
                return Err(err);
            }
        };

        let post_meta_effects = self
            .sync_machines
            .lock()
            .entry(workspace_id.to_string())
            .or_default()
            .on_meta_bootstrapped(None, meta_offset)?;
        for fx in post_meta_effects {
            if let CloudSyncEffect::RegisterLocalMachine {
                preserved_remote_name,
            } = fx
            {
                self.registration
                    .set_deferred_remote_name(workspace_id, preserved_remote_name);
            }
        }

        let mf_room = DataPlaneRoom::FlockDoc {
            flock_doc_id: format!("{workspace_id}:mf:{}", self.ctx.machine_id),
        };
        let mf_url = self.machine_flock_url_for_workspace(
            &gateway_base_url,
            workspace_id,
            &self.ctx.machine_id,
        );
        let mf_entry = self.register_room_entry(workspace_id, mf_room.clone(), mf_url, true, false);
        let mf_offset = match self
            .bootstrap_room_from_remote(workspace_id, &mf_room, &mf_entry, &link)
            .await
        {
            Ok(offset) => offset,
            Err(err) => {
                self.sync_machines
                    .lock()
                    .entry(workspace_id.to_string())
                    .or_default()
                    .on_bootstrap_failed(&err);
                Err::<(), _>(err.clone())
                    .log_warn_if_err("cloud_bridge.bootstrap_machine_flock_room");
                return Err(err);
            }
        };
        if let Err(err) = self
            .ctx
            .sync_port
            .mark_remote_room_bootstrapped(&WorkspaceId(workspace_id.to_string()), &mf_room)
        {
            Err::<(), _>(err).log_warn_if_err("cloud_bridge.mark_mf_bootstrapped");
        }
        (self.ctx.room_changed_notifier)(&WorkspaceId(workspace_id.to_string()), &mf_room);

        let live_effects = self
            .sync_machines
            .lock()
            .entry(workspace_id.to_string())
            .or_default()
            .on_local_machine_registered()?;
        let Some(meta_offset) = live_effects.into_iter().find_map(|fx| match fx {
            CloudSyncEffect::StartLiveStreams { meta_offset } => Some(meta_offset),
            _ => None,
        }) else {
            return Ok(false);
        };

        mf_entry.dirty.store(true, Ordering::SeqCst);
        let mf_push_res = {
            let _guard = mf_entry.lock.lock().await;
            self.push_room_delta_locked(workspace_id, &mf_room, &mf_entry, &link)
                .await
        };
        if let Err(err) = mf_push_res {
            self.maybe_schedule_room_push_retry(workspace_id, &mf_room, &mf_entry, &link, &err);
        }

        self.spawn_crdt_sse_loop(
            Arc::clone(&link),
            link.cancel.clone(),
            DataPlaneRoom::Meta,
            meta_entry,
            meta_offset,
        );
        self.spawn_crdt_sse_loop(
            Arc::clone(&link),
            link.cancel.clone(),
            mf_room,
            mf_entry,
            mf_offset,
        );
        self.spawn_workspace_catalog_sync(Arc::clone(&link), gateway_base_url.clone());
        self.spawn_schedule_registry_sync(Arc::clone(&link), gateway_base_url.clone());
        match reg_verdict {
            registration::InitialRegistrationVerdict::Registered => {
                self.activate_registered_dispatch(workspace_id, &link).await;
            }
            registration::InitialRegistrationVerdict::AssumedRegisteredByCanUse => {
                self.activate_registered_dispatch(workspace_id, &link).await;
                self.spawn_machine_registration_retry(workspace_id, Arc::clone(&link), true);
            }
            registration::InitialRegistrationVerdict::DegradedUnregistered => {
                // Streams link (`Meta`, `Today`, catalogs, schedules, Roost) remains live while
                // local machine presence, Meta advertisement, and remote RPC stay disabled until
                // background registration succeeds.
                self.spawn_machine_registration_retry(workspace_id, Arc::clone(&link), false);
            }
        }
        self.ensure_machine_sessions_synced(workspace_id).await;
        self.replay_retained_observers(&link, &gateway_base_url);
        self.roost.flush_offline_workspace(Arc::clone(&link));
        let queued_offline = self.take_offline_rooms(workspace_id);
        for offline_room in queued_offline {
            let coord = Arc::clone(self);
            let ws_owned = workspace_id.to_string();
            let spawn_link = Arc::clone(&link);
            spawn_link.spawn(async move {
                coord.push_room_delta(&ws_owned, offline_room).await;
            });
        }
        self.replay_persisted_today_pending(&link, workspace_id);
        Ok(true)
    }

    async fn bootstrap_workspace(self: &Arc<Self>, workspace_id: &str) {
        self.bootstrap_workspace_loop(workspace_id).await;
    }

    async fn bootstrap_all_workspaces(self: &Arc<Self>) {
        let mut workspace_ids_set: BTreeSet<String> = self
            .ctx
            .bootstrap
            .workspaces
            .iter()
            .map(|w| w.workspace_id.clone())
            .collect();
        workspace_ids_set.extend(self.e2ee_unlocked_workspace_ids());
        let workspace_ids: Vec<String> = workspace_ids_set.into_iter().collect();
        let workspace_count = workspace_ids.len();
        let mut join_set = tokio::task::JoinSet::new();
        for ws_id in workspace_ids {
            if !self.reserve_workspace_bootstrap(&ws_id) {
                continue;
            }
            let coord = Arc::clone(self);
            join_set.spawn(async move {
                coord.bootstrap_workspace_reserved(ws_id).await;
            });
        }
        while let Some(res) = join_set.join_next().await {
            res.log_warn_if_err("cloud_bridge.bootstrap_workspace_join");
        }
        emit_parity_event(&ParityTraceEvent::CloudStreamBootstrapped {
            machine_id: self.ctx.machine_id.clone(),
            workspace_count,
        });
    }
}

struct CloudSyncHandle {
    coordinator: Arc<CloudCoordinator>,
    root_cancel: CancellationToken,
    rt: tokio::runtime::Handle,
}

impl DataPlanePushSink for CloudSyncHandle {
    fn notify_room_updated(&self, workspace_id: &str, room: DataPlaneRoom) {
        if let DataPlaneRoom::RoostStream { session_id } = room {
            let link = self.coordinator.workspace_link_for(workspace_id);
            self.coordinator
                .roost
                .notify_session_dirty(workspace_id, &session_id, link);
            return;
        }
        let Some((link, entry)) = self.coordinator.mark_room_dirty(workspace_id, &room) else {
            return;
        };
        // Notifications contain no payload: the next export reads all local
        // changes since the last acknowledged version. Coalesce before spawning.
        if entry.push_queued.swap(true, Ordering::SeqCst) {
            return;
        }
        let coord = Arc::clone(&self.coordinator);
        let ws = workspace_id.to_string();
        self.rt.spawn(async move {
            coord.flush_room_push(&ws, &room, &entry, &link, true).await;
        });
    }

    fn push_session_presence(&self, workspace_id: &str, session_id: &str, status: Option<Value>) {
        self.coordinator
            .push_session_presence_inner(&self.rt, workspace_id, session_id, status);
    }

    fn retain_room_observer(&self, workspace_id: &str, room: DataPlaneRoom) {
        self.coordinator
            .record_retained_observer(workspace_id, &room);
        let Some(link) = self.coordinator.workspace_link_for(workspace_id) else {
            return;
        };
        if link.cancel.is_cancelled() || link.auth.is_revoked() {
            return;
        }
        let Ok(snap) = link.auth.current() else {
            return;
        };
        match room {
            DataPlaneRoom::Doc { doc_id } => {
                let Some(sid) = doc_id.strip_prefix("session-") else {
                    return;
                };
                self.coordinator.request_session_watcher(
                    link,
                    &snap.gateway_base_url,
                    sid.to_string(),
                    SessionWatcherDemand::RetainObserver,
                );
            }
            DataPlaneRoom::RoostStream { session_id } => {
                self.coordinator.roost.request_session_sync(
                    link,
                    &snap.gateway_base_url,
                    session_id,
                    crate::roost_transport::RoostSessionDemand::RetainObserver,
                );
            }
            _ => {}
        }
    }

    fn release_room_observer(&self, workspace_id: &str, room: DataPlaneRoom) {
        self.coordinator
            .remove_retained_observer(workspace_id, &room);
        let Some(link) = self.coordinator.workspace_link_for(workspace_id) else {
            return;
        };
        if link.cancel.is_cancelled() || link.auth.is_revoked() {
            return;
        }
        let gw = link
            .auth
            .current()
            .map(|s| s.gateway_base_url)
            .unwrap_or_default();
        match room {
            DataPlaneRoom::Doc { doc_id } => {
                let Some(sid) = doc_id.strip_prefix("session-") else {
                    return;
                };
                self.coordinator.request_session_watcher(
                    link,
                    &gw,
                    sid.to_string(),
                    SessionWatcherDemand::ReleaseObserver,
                );
            }
            DataPlaneRoom::RoostStream { session_id } => {
                self.coordinator.roost.request_session_sync(
                    link,
                    &gw,
                    session_id,
                    crate::roost_transport::RoostSessionDemand::ReleaseObserver,
                );
            }
            _ => {}
        }
    }

    fn room_observer_generation(
        &self,
        workspace_id: &str,
        room: &DataPlaneRoom,
    ) -> RoomObserverGeneration {
        let DataPlaneRoom::Doc { doc_id } = room else {
            return RoomObserverGeneration::Inactive;
        };
        let Some(sid) = doc_id.strip_prefix("session-") else {
            return RoomObserverGeneration::Inactive;
        };
        let Some(link) = self.coordinator.workspace_link_for(workspace_id) else {
            return RoomObserverGeneration::Inactive;
        };
        if link.cancel.is_cancelled() || link.auth.is_revoked() {
            return RoomObserverGeneration::Inactive;
        }
        let key = (workspace_id.to_string(), sid.to_string());
        let active = self
            .coordinator
            .session_watchers
            .lock()
            .get(&key)
            .is_some_and(|w| {
                !w.cancel.is_cancelled()
                    && w.link_id == link.link_id
                    && w.local_observers.load(Ordering::SeqCst) > 0
            });
        if active {
            RoomObserverGeneration::Active(link.link_id)
        } else {
            RoomObserverGeneration::Inactive
        }
    }

    fn sync_room_for_read_blocking(
        &self,
        workspace_id: &str,
        room: DataPlaneRoom,
        timeout_ms: u64,
        retain_ms: u64,
    ) -> PortResult<()> {
        let Some(link) = self.coordinator.workspace_link_for(workspace_id) else {
            return Ok(());
        };
        let Ok(snap) = link.auth.current() else {
            return Ok(());
        };
        if let DataPlaneRoom::RoostStream { session_id } = room {
            return self.coordinator.roost.sync_session_for_read_blocking(
                &self.rt,
                crate::roost_transport::RoostReadSyncTarget {
                    workspace_id,
                    session_id: &session_id,
                    link,
                    gateway_base_url: &snap.gateway_base_url,
                },
                timeout_ms,
                retain_ms,
            );
        }
        let DataPlaneRoom::Doc { doc_id } = &room else {
            return Ok(());
        };
        let Some(sid) = doc_id.strip_prefix("session-") else {
            return Ok(());
        };
        let already_booted = {
            let key = (workspace_id.to_string(), sid.to_string());
            self.coordinator
                .session_watchers
                .lock()
                .get(&key)
                .is_some_and(|w| !w.cancel.is_cancelled() && w.boot_signal.0.lock().is_some())
        };
        let Some(watcher) = self.coordinator.request_session_watcher(
            Arc::clone(&link),
            &snap.gateway_base_url,
            sid.to_string(),
            SessionWatcherDemand::TransientRead { retain_ms },
        ) else {
            return Ok(());
        };
        if timeout_ms == 0 {
            return Ok(());
        }
        if already_booted {
            // Explicit re-pull guarantees fresh remote state even if SSE lagged.
            let pull_done = Arc::new((Mutex::new(None::<PortResult<()>>), Condvar::new()));
            let done_cb = Arc::clone(&pull_done);
            let coord = Arc::clone(&self.coordinator);
            let ws_owned = workspace_id.to_string();
            let room_owned = room.clone();
            let url = self.coordinator.session_doc_url_for_workspace(
                &snap.gateway_base_url,
                workspace_id,
                sid,
            );
            let entry =
                self.coordinator
                    .register_room_entry(workspace_id, room.clone(), url, false, false);
            self.rt.spawn(async move {
                let res = coord
                    .bootstrap_room_from_remote(&ws_owned, &room_owned, &entry, &link)
                    .await
                    .map(|_| ());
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
                    session_id = sid,
                    "on-demand session re-pull timed out waiting for bootstrap"
                );
            }
            if let Some(Err(err)) = guard.as_ref()
                && (err.kind == PortErrorKind::Forbidden || err.disposition.is_auth_revoked())
            {
                return Err(err.clone());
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
                workspace_id = workspace_id,
                session_id = sid,
                "on-demand initial session sync timed out waiting for bootstrap"
            );
        }
        if let Some(Err(err)) = guard.as_ref()
            && (err.kind == PortErrorKind::Forbidden || err.disposition.is_auth_revoked())
        {
            return Err(err.clone());
        }
        Ok(())
    }
}
