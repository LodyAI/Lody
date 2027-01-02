mod agent_rpc;
mod auth_reload;
mod automation_rpc;
mod bug_report;
mod catalog_cache;
mod code_collab_envelope;
mod code_collab_v3_streams;
pub mod daemon_upgrade;
mod duplicate_machine;
mod e2ee_routing;
pub(crate) mod engine_sync;
mod git_host_rpc;
mod provider;
mod recovery;
mod registration;
mod remote_dispatch;
mod schedule_sync;
mod session_control;
mod sorbet_rpc;
mod sync_bridge;
#[cfg(test)]
#[path = "cloud_bridge/test_support.rs"]
pub(crate) mod test_support;
use crate::cloud_link::{
    E2eeWorkspaceAccessProvider, SecretString, StreamBackoff, TokenSnapshot, WorkspaceCloudLink,
    WorkspaceStreamMode, WorkspaceTokenRefresher,
};
use crate::cloud_monitor::CloudMachineMonitor;
use crate::convex_client::LoroStreamsAuthToken;
use crate::loro_streams::{StreamsHttpClient, presence_stream_url};
use crate::sync_fsm::{CloudSyncEffect, CloudSyncMachine};
use auth_reload::CloudSessionRuntime;
pub use auth_reload::{
    AuthRevokedHook, InMemoryCredentialReloader, PrepareManagedUpgradeHook,
    ReadDaemonUpdateStatusHook, RecordUpgradePhaseHook, WorkspaceOnlineHook,
};
pub use automation_rpc::RemoteAutomationControlHook;
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
pub use daemon_upgrade::{PreparedManagedUpgrade, current_rust_daemon_platform};
use lody_ports::{
    DataPlanePushSink, DataPlaneRoom, DataPlaneSyncPort, ErrorDisposition, LoroMetaSessionInfo,
    PortError, PortErrorKind, PortResult, RemoteSyncContext, RoomObserverGeneration, WorkspaceId,
};
use lody_telemetry::{ParityTraceEvent, ResultObserveExt as _, emit_parity_event};
use parking_lot::{Condvar, Mutex, RwLock};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Weak};
use std::time::Duration;
pub use sync_bridge::CloudSyncBridge;
use sync_bridge::{WorkingPresenceHeartbeatCallback, is_working_session_presence_status};
use tokio_util::sync::CancellationToken;

const PRESENCE_HEARTBEAT_INTERVAL: Duration = Duration::from_secs(15);
const TRANSIENT_SESSION_RETAIN_MS: u64 = 120_000;

struct SessionWatcherState {
    queue_probe: Option<u64>,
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
    QueueProbe(u64),
    OwnerPending(bool),
    RetainObserver,
    ReleaseObserver,
    TransientRead { retain_ms: u64 },
    TransientLease { retain_ms: u64 },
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

pub(super) struct BootstrapInflightGuard {
    inflight: Arc<Mutex<BTreeSet<String>>>,
    workspace_id: String,
}

impl Drop for BootstrapInflightGuard {
    fn drop(&mut self) {
        self.inflight.lock().remove(&self.workspace_id);
    }
}

struct CloudCoordinator {
    ctx: RemoteSyncContext,
    session: CloudSessionRuntime,
    streams: StreamsHttpClient,
    roost: Arc<crate::roost_watchers::RoostWatchers>,
    monitor: Arc<CloudMachineMonitor>,
    presence_instance_id: String,
    root_cancel: CancellationToken,
    auth_revoked: Arc<AtomicBool>,
    e2ee_provider: Arc<RwLock<Option<Arc<dyn E2eeWorkspaceAccessProvider>>>>,
    cloud_user_id: Mutex<String>,
    workspace_links: Mutex<BTreeMap<String, Arc<WorkspaceCloudLink>>>,
    sync_machines: Mutex<BTreeMap<String, CloudSyncMachine>>,
    engine_rooms: Arc<dyn lody_core::EngineRooms>,
    synced_schedules: Mutex<BTreeSet<(String, String)>>,
    room_sync_generations: RoomSyncGenerationMap,
    synced_remote_flocks: Mutex<BTreeSet<(String, String)>>,
    session_watchers: Mutex<BTreeMap<(String, String), Arc<SessionWatcherState>>>,
    retained_observers: Mutex<BTreeMap<String, BTreeSet<DataPlaneRoom>>>,
    bootstrap_inflight: Arc<Mutex<BTreeSet<String>>>,
    known_cloud_workspaces: Mutex<BTreeMap<String, String>>,
    e2ee_workspace_roles: Arc<RwLock<BTreeMap<String, String>>>,
    active_session_presence: Mutex<BTreeMap<(String, String), Value>>,
    on_working_presence_heartbeat: Arc<RwLock<Option<WorkingPresenceHeartbeatCallback>>>,
    presence_states: Mutex<BTreeMap<String, remote_dispatch::WorkspacePresenceState>>,
    duplicate_machines: Mutex<BTreeMap<String, duplicate_machine::DuplicateMachineWatch>>,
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
    fn new(
        ctx: RemoteSyncContext,
        session: CloudSessionRuntime,
        streams: StreamsHttpClient,
        engine_rooms: Arc<dyn lody_core::EngineRooms>,
        root_cancel: CancellationToken,
    ) -> Self {
        let roost = Arc::new(crate::roost_watchers::RoostWatchers::new(
            Arc::clone(&ctx.sync_port),
            Arc::clone(&ctx.clock),
            ctx.room_changed_notifier.clone(),
            Arc::clone(&ctx.local_push_sink),
            ctx.machine_id.clone(),
        ));
        let monitor = CloudMachineMonitor::new(
            ctx.machine_id.clone(),
            ctx.machine_monitor_sampler.clone(),
            Arc::clone(&ctx.clock),
            streams.clone(),
        );
        let known_cloud_workspaces = ctx
            .bootstrap
            .workspaces
            .iter()
            .map(|workspace| (workspace.workspace_id.clone(), workspace.role.clone()))
            .collect();
        let (registration_wakeup_tx, _registration_wakeup_rx) = tokio::sync::watch::channel(0);
        let (catalog_wakeup_tx, _catalog_wakeup_rx) = tokio::sync::watch::channel(0);
        let (link_ready_tx, _link_ready_rx) = tokio::sync::watch::channel(0);
        Self {
            session,
            streams,
            roost,
            monitor,
            presence_instance_id: ctx.ids.next_uuid(),
            root_cancel,
            auth_revoked: Arc::default(),
            e2ee_provider: Arc::default(),
            cloud_user_id: Mutex::new(ctx.bootstrap.user_id.clone()),
            workspace_links: Mutex::default(),
            sync_machines: Mutex::default(),
            engine_rooms,
            synced_schedules: Mutex::default(),
            room_sync_generations: Mutex::default(),
            synced_remote_flocks: Mutex::default(),
            session_watchers: Mutex::default(),
            retained_observers: Mutex::default(),
            bootstrap_inflight: Arc::default(),
            known_cloud_workspaces: Mutex::new(known_cloud_workspaces),
            e2ee_workspace_roles: Arc::default(),
            active_session_presence: Mutex::default(),
            on_working_presence_heartbeat: Arc::default(),
            presence_states: Mutex::default(),
            duplicate_machines: Mutex::default(),
            registration: registration::CloudRegistrationTracker::default(),
            registration_wakeup_tx,
            _registration_wakeup_rx,
            catalog_wakeup_tx,
            _catalog_wakeup_rx,
            link_ready_tx,
            _link_ready_rx,
            ctx,
        }
    }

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

    pub(super) fn reserve_workspace_bootstrap(
        &self,
        workspace_id: &str,
    ) -> Option<BootstrapInflightGuard> {
        if self
            .bootstrap_inflight
            .lock()
            .insert(workspace_id.to_string())
        {
            Some(BootstrapInflightGuard {
                inflight: Arc::clone(&self.bootstrap_inflight),
                workspace_id: workspace_id.to_string(),
            })
        } else {
            None
        }
    }

    pub(super) async fn bootstrap_workspace_reserved(
        self: Arc<Self>,
        guard: BootstrapInflightGuard,
    ) {
        let workspace_id = guard.workspace_id.clone();
        self.bootstrap_workspace(&workspace_id).await;
        drop(guard);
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

    pub(super) fn notify_workspace_access_revoked(&self, workspace_id: &str) {
        if let Some(hook) = &self.ctx.on_workspace_access_revoked {
            hook(&WorkspaceId(workspace_id.to_string()));
        }
    }

    fn workspace_link_for(&self, workspace_id: &str) -> Option<Arc<WorkspaceCloudLink>> {
        self.workspace_links.lock().get(workspace_id).cloned()
    }

    fn get_or_create_workspace_link(
        self: &Arc<Self>,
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
            &*self.engine_rooms,
            Arc::downgrade(self) as Weak<dyn WorkspaceTokenRefresher>,
        );
        map.insert(workspace_id.to_string(), Arc::clone(&link));
        drop(map);
        self.notify_link_state_changed();
        link
    }

    fn spawn_workspace_catalog_sync(self: &Arc<Self>, link: Arc<WorkspaceCloudLink>) {
        let ws = WorkspaceId(link.workspace_id.clone());
        let room = DataPlaneRoom::FlockDoc {
            flock_doc_id: format!("{}:wf:workspace", ws.0),
        };
        self.ctx
            .sync_port
            .mark_remote_room_sync_pending(&ws, &room)
            .log_debug_if_err("cloud_bridge.mark_wf_sync_pending");
        let coord = Arc::clone(self);
        let task_link = Arc::clone(&link);
        task_link.spawn(async move {
            let retry = engine_sync::OnRefusal::RetrySlowly;
            if !coord.pull_until_current(&link, &room, retry).await {
                return;
            }
            coord
                .ctx
                .sync_port
                .mark_remote_room_bootstrapped(&ws, &room)
                .log_warn_if_err("cloud_bridge.mark_wf_bootstrapped");
            coord.after_remote_change(&ws.0, &room).await;
            coord.spawn_room_watch(Arc::clone(&link), link.cancel.clone(), room, None);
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
        session_id: String,
        demand: SessionWatcherDemand,
    ) -> Option<Arc<SessionWatcherState>> {
        let ws_owned = link.workspace_id.clone();
        if self.is_session_deleted_in_meta(&ws_owned, &session_id) {
            return None;
        }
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
                    SessionWatcherDemand::QueueProbe(stamp) => {
                        // A newer hint can race the initial read. Follow its checkpoint
                        // for a bounded lease so that the later append cannot be lost.
                        if existing.queue_probe != Some(stamp) {
                            existing.retain_transient(now_mono, TRANSIENT_SESSION_RETAIN_MS, true);
                        }
                    }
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
                        existing.retain_transient(now_mono, retain_ms, false)
                    }
                    SessionWatcherDemand::TransientLease { retain_ms } => {
                        existing.retain_transient(now_mono, retain_ms, true)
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
                let queue_probe = if let SessionWatcherDemand::QueueProbe(stamp) = demand {
                    Some(stamp)
                } else {
                    None
                };
                let transient_until = match demand {
                    SessionWatcherDemand::QueueProbe(_) => {
                        Some(now_mono.saturating_add(TRANSIENT_SESSION_RETAIN_MS))
                    }
                    SessionWatcherDemand::TransientRead { retain_ms }
                    | SessionWatcherDemand::TransientLease { retain_ms } => {
                        Some(now_mono.saturating_add(retain_ms.max(1)))
                    }
                    _ => None,
                };
                let sse_after_boot = queue_probe.is_none()
                    && !matches!(demand, SessionWatcherDemand::TransientRead { .. });
                let created = Arc::new(SessionWatcherState {
                    queue_probe,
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
            self.spawn_session_watcher_task(Arc::clone(&link), session_id, watcher);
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
        session_id: String,
        watcher: Arc<SessionWatcherState>,
    ) {
        let ws_owned = link.workspace_id.clone();
        let room = DataPlaneRoom::Doc {
            doc_id: format!("session-{session_id}"),
        };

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
            let mut reconnect_rx = link_task.subscribe_reconnect();
            let mut idle_retries = 0usize;
            loop {
                if watcher.cancel.is_cancelled()
                    || link_task.cancel.is_cancelled()
                    || link_task.auth.is_revoked()
                {
                    coord.release_watcher_on_exit(&ws_owned, &session_id, &watcher);
                    return;
                }
                let result = {
                    // Only a live pull uses capacity. Retry-After can outlast another session's lease.
                    let _permit = if watcher.queue_probe.is_some() {
                        tokio::select! {
                            _ = watcher.cancel.cancelled() => return,
                            p = link_task.queue_pulls.acquire() => p.ok(),
                        }
                    } else {
                        None
                    };
                    tokio::select! {
                        biased;
                        _ = watcher.cancel.cancelled() => {
                            coord.release_watcher_on_exit(&ws_owned, &session_id, &watcher);
                            return;
                        }
                        _ = link_task.cancel.cancelled() => {
                            coord.release_watcher_on_exit(&ws_owned, &session_id, &watcher);
                            return;
                        }
                        changed = reconnect_rx.changed() => {
                            if changed.is_err()
                                || watcher.cancel.is_cancelled()
                                || link_task.cancel.is_cancelled()
                                || link_task.auth.is_revoked()
                            {
                                coord.release_watcher_on_exit(&ws_owned, &session_id, &watcher);
                                return;
                            }
                            backoff.reset();
                            continue;
                        }
                        res = coord.pull_room(&link_task, &room) => res,
                    }
                };
                match result {
                    Ok(()) => {
                        if let Some(stamp) = watcher.queue_probe {
                            link_task
                                .queue_bootstraps
                                .write()
                                .insert(session_id.clone(), stamp);
                        }
                        Self::signal_watcher_boot(&watcher, Ok(()));
                        break;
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
                        } else if watcher.local_observers.load(Ordering::SeqCst) > 0 {
                            idle_retries = 0;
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
                            biased;
                            _ = watcher.cancel.cancelled() => {
                                coord.release_watcher_on_exit(&ws_owned, &session_id, &watcher);
                                return;
                            }
                            _ = link_task.cancel.cancelled() => {
                                coord.release_watcher_on_exit(&ws_owned, &session_id, &watcher);
                                return;
                            }
                            changed = reconnect_rx.changed() => {
                                if changed.is_err()
                                    || watcher.cancel.is_cancelled()
                                    || link_task.cancel.is_cancelled()
                                    || link_task.auth.is_revoked()
                                {
                                    coord.release_watcher_on_exit(&ws_owned, &session_id, &watcher);
                                    return;
                                }
                                backoff.reset();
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
            }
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
            coord.spawn_room_watch(Arc::clone(&link_task), watcher.cancel.clone(), room, None);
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
        let sync_port = Arc::clone(&self.ctx.sync_port);
        let ws = WorkspaceId(workspace_id.to_string());
        let mid = self.ctx.machine_id.clone();
        let scan_link = Arc::clone(&link);
        let Ok(Ok(pending_sessions)) = tokio::task::spawn_blocking(move || {
            let list = sync_port.list_machine_sessions_needing_dispatch(&ws, &mid)?;
            Ok::<_, PortError>(
                list.into_iter()
                    .filter_map(|info| Self::owner_sync_demand(&*sync_port, &ws, &scan_link, info))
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
        for (sid, is_roost, probe) in pending_sessions {
            if let Some(stamp) = probe {
                self.request_session_watcher(
                    Arc::clone(&link),
                    sid,
                    SessionWatcherDemand::QueueProbe(stamp),
                );
                continue;
            }
            pending_ids.insert(sid.clone());
            if is_roost {
                roost_pending_ids.insert(sid.clone());
                self.roost.request_session_sync(
                    Arc::clone(&link),
                    sid.clone(),
                    crate::roost_watchers::RoostSessionDemand::OwnerPending(true),
                );
            }
            self.request_session_watcher(
                Arc::clone(&link),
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
                sid,
                SessionWatcherDemand::OwnerPending(false),
            );
        }
        for sid in self.roost.owner_pending_session_ids(workspace_id) {
            if !roost_pending_ids.contains(&sid) {
                self.roost.request_session_sync(
                    Arc::clone(&link),
                    sid,
                    crate::roost_watchers::RoostSessionDemand::OwnerPending(false),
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
                    self.check_duplicate_machine(&link.workspace_id);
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
        let now_ms = self.ctx.clock.now_server_epoch_ms().as_u64();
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
        if active_sessions
            .iter()
            .any(|(_, st)| is_working_session_presence_status(st))
        {
            self.notify_working_presence_heartbeat();
        }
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
            let mut reconnect_rx = sse_link.subscribe_reconnect();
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
                            biased;
                            _ = sse_link.cancel.cancelled() => return,
                            changed = reconnect_rx.changed() => {
                                if changed.is_err() || sse_link.cancel.is_cancelled() || sse_link.auth.is_revoked() {
                                    return;
                                }
                                backoff.reset();
                                slow_backoff.reset();
                            }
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
                let attempt_cancel = sse_link.cancel.child_token();
                let res = {
                    let sse_fut = sse_coord.streams.open_sse_once(
                        &sse_url,
                        snap.token.expose_secret(),
                        &attempt_cancel,
                        move || {
                            auth_open.mark_auth_healthy(used_gen);
                            *est_ref.lock() = Some(clock_open.now_monotonic_ms().as_u64());
                        },
                        move |ev| {
                            pres_coord.handle_presence_sse_event(&pres_ws, &ev);
                            async { Ok(()) }
                        },
                    );
                    tokio::select! {
                        biased;
                        res = sse_fut => Some(res),
                        changed = reconnect_rx.changed() => {
                            attempt_cancel.cancel();
                            if changed.is_err() || sse_link.cancel.is_cancelled() || sse_link.auth.is_revoked() {
                                return;
                            }
                            backoff.reset();
                            slow_backoff.reset();
                            None
                        }
                    }
                };
                let Some(res) = res else {
                    continue;
                };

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
                        biased;
                        _ = sse_link.cancel.cancelled() => return,
                        changed = reconnect_rx.changed() => {
                            if changed.is_err() || sse_link.cancel.is_cancelled() || sse_link.auth.is_revoked() {
                                return;
                            }
                            backoff.reset();
                            slow_backoff.reset();
                        }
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
        let (link, reg_verdict) = match self.workspace_link_for(workspace_id) {
            Some(existing) => {
                existing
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
                (existing, verdict)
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
                    ..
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
                    .now_server_epoch_ms()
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
                        gateway_base_url,
                        generation: 1,
                        exp_ms: token_expires_at_ms,
                    },
                );
                (link, reg_verdict)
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

        self.pull_for_bootstrap(&link, &DataPlaneRoom::Meta).await?;
        if let Err(err) = self.ctx.sync_port.mark_remote_room_bootstrapped(
            &WorkspaceId(workspace_id.to_string()),
            &DataPlaneRoom::Meta,
        ) {
            Err::<(), _>(err).log_warn_if_err("cloud_bridge.mark_meta_bootstrapped");
        }

        let post_meta_effects = self
            .sync_machines
            .lock()
            .entry(workspace_id.to_string())
            .or_default()
            .on_meta_bootstrapped(None)?;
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
        self.ctx
            .sync_port
            .mark_remote_room_sync_pending(&WorkspaceId(workspace_id.to_string()), &mf_room)
            .log_debug_if_err("cloud_bridge.mark_mf_sync_pending");
        self.pull_for_bootstrap(&link, &mf_room).await?;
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
        if !live_effects.contains(&CloudSyncEffect::StartLiveStreams) {
            return Ok(false);
        }

        for room in [DataPlaneRoom::Meta, mf_room] {
            self.spawn_room_watch(Arc::clone(&link), link.cancel.clone(), room, None);
        }
        self.spawn_workspace_catalog_sync(Arc::clone(&link));
        self.spawn_schedule_registry_sync(Arc::clone(&link));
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
        self.replay_retained_observers(&link);
        Ok(true)
    }

    async fn pull_for_bootstrap(
        &self,
        link: &WorkspaceCloudLink,
        room: &DataPlaneRoom,
    ) -> PortResult<()> {
        self.pull_room(link, room).await.inspect_err(|err| {
            self.sync_machines
                .lock()
                .entry(link.workspace_id.clone())
                .or_default()
                .on_bootstrap_failed(err);
            lody_telemetry::tracing::warn!(
                workspace_id = %link.workspace_id,
                error = %err,
                "failed to bootstrap {room:?}"
            );
        })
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
            let Some(guard) = self.reserve_workspace_bootstrap(&ws_id) else {
                continue;
            };
            let coord = Arc::clone(self);
            join_set.spawn(async move {
                coord.bootstrap_workspace_reserved(guard).await;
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
    /// The engine uploads by itself. An edit of a session on this machine only keeps its control
    /// document followed for a while, because an answer may come back.
    fn notify_room_updated(&self, workspace_id: &str, room: DataPlaneRoom) {
        let DataPlaneRoom::Doc { doc_id } = room else {
            return;
        };
        let Some(sid) = doc_id.strip_prefix("session-").map(str::to_string) else {
            return;
        };
        let Some(link) = self.coordinator.workspace_link_for(workspace_id) else {
            return;
        };
        let watched = self
            .coordinator
            .session_watchers
            .lock()
            .get(&(workspace_id.to_string(), sid.clone()))
            .filter(|state| state.link_id == link.link_id && !state.cancel.is_cancelled())
            .cloned();
        if let Some(state) = watched {
            let now = self.coordinator.ctx.clock.now_monotonic_ms().as_u64();
            state.retain_transient(now, TRANSIENT_SESSION_RETAIN_MS, true);
            return;
        }
        let coord = Arc::clone(&self.coordinator);
        self.rt.spawn(async move {
            if coord
                .session_belongs_to_local_machine(&link.workspace_id, &sid)
                .await
            {
                coord.request_session_watcher(
                    link,
                    sid,
                    SessionWatcherDemand::TransientLease {
                        retain_ms: TRANSIENT_SESSION_RETAIN_MS,
                    },
                );
            }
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
        match room {
            DataPlaneRoom::Doc { doc_id } => {
                let Some(sid) = doc_id.strip_prefix("session-") else {
                    return;
                };
                self.coordinator.request_session_watcher(
                    link,
                    sid.to_string(),
                    SessionWatcherDemand::RetainObserver,
                );
            }
            DataPlaneRoom::RoostStream { session_id } => {
                self.coordinator.roost.request_session_sync(
                    link,
                    session_id,
                    crate::roost_watchers::RoostSessionDemand::RetainObserver,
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
        match room {
            DataPlaneRoom::Doc { doc_id } => {
                let Some(sid) = doc_id.strip_prefix("session-") else {
                    return;
                };
                self.coordinator.request_session_watcher(
                    link,
                    sid.to_string(),
                    SessionWatcherDemand::ReleaseObserver,
                );
            }
            DataPlaneRoom::RoostStream { session_id } => {
                self.coordinator.roost.request_session_sync(
                    link,
                    session_id,
                    crate::roost_watchers::RoostSessionDemand::ReleaseObserver,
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
        if link.cancel.is_cancelled() {
            return Ok(());
        }
        if let DataPlaneRoom::RoostStream { session_id } = room {
            if self
                .coordinator
                .is_session_deleted_in_meta(workspace_id, &session_id)
            {
                return Ok(());
            }
            return self
                .coordinator
                .roost
                .sync_session_for_read_blocking(&self.rt, link, session_id, timeout_ms, retain_ms);
        }
        let DataPlaneRoom::Doc { doc_id } = &room else {
            return Ok(());
        };
        let Some(sid) = doc_id.strip_prefix("session-") else {
            return Ok(());
        };
        if self
            .coordinator
            .is_session_deleted_in_meta(workspace_id, sid)
        {
            return Ok(());
        }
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
            sid.to_string(),
            SessionWatcherDemand::TransientRead { retain_ms },
        ) else {
            return Ok(());
        };
        if timeout_ms == 0 {
            return Ok(());
        }
        if already_booted {
            // A live watch can lag behind; a read asks for the present state.
            let coord = Arc::clone(&self.coordinator);
            let pulled = engine_sync::wait_blocking(&self.rt, timeout_ms, async move {
                coord.pull_room(&link, &room).await
            });
            return match pulled {
                Some(Err(err))
                    if err.kind == PortErrorKind::Forbidden
                        || err.disposition.is_auth_revoked() =>
                {
                    Err(err)
                }
                _ => Ok(()),
            };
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

    fn push_room_blocking(
        &self,
        workspace_id: &str,
        room: DataPlaneRoom,
        timeout_ms: u64,
    ) -> PortResult<()> {
        self.coordinator
            .push_room_blocking_on(&self.rt, workspace_id, room, timeout_ms)
    }

    fn sync_bundle_room_for_read_blocking(
        &self,
        workspace_id: &str,
        room: DataPlaneRoom,
        timeout_ms: u64,
    ) -> PortResult<()> {
        self.coordinator.sync_bundle_room_for_read_blocking_on(
            &self.rt,
            workspace_id,
            room,
            timeout_ms,
        )
    }
}
