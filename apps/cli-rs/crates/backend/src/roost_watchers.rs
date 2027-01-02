//! Which chat histories the daemon keeps live.
//!
//! The engine moves the data (`lody_core::workspace_rooms`). Every history followed costs a
//! connection, so this module follows only sessions somebody asked for, and at most
//! [`ROOST_MAX_RESIDENT_ROOMS`] at once. Invariants, all kept by `settle`:
//! - A session that waits for this machine or has an observer is never dropped for another one.
//! - Beyond the limit, such sessions wait in the order they were asked for and start when a place
//!   becomes free.
//! - A session nobody asks for any more is let go after its idle time.

use crate::cloud_bridge::engine_sync::wait_blocking;
use crate::cloud_link::{
    E2eeWorkspaceAccessProvider, StreamBackoff, WorkspaceCloudLink, WorkspaceStreamMode,
};
use lody_ports::{
    ClockPort, DataPlanePushSink, DataPlaneRoom, DataPlaneSyncPort, PortError, PortErrorKind,
    PortResult, RoomChangedNotifier, WorkspaceId,
};
use parking_lot::{Mutex, RwLock};
use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{Notify, Semaphore, watch};
use tokio_util::sync::CancellationToken;

pub const ROOST_IDLE_UNSUBSCRIBE_MS: u64 = 5 * 60_000;
pub const ROOST_MAX_RESIDENT_ROOMS: usize = 64;
const ROOST_MAX_CONCURRENT_JOINS: usize = 4;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RoostSessionDemand {
    /// The session has work for this machine.
    OwnerPending(bool),
    RetainObserver,
    ReleaseObserver,
    TransientRead {
        retain_ms: u64,
    },
}

/// Workspace id and session id.
type Key = (String, String);

/// A watch task that is due to start.
type Start = (Arc<WorkspaceCloudLink>, Key, Arc<Running>);

/// Why one session is followed, and the task that follows it unless it still waits for a place.
struct Watch {
    link: Arc<WorkspaceCloudLink>,
    owner_pending: bool,
    observers: usize,
    keep_until_mono_ms: Option<u64>,
    last_used_mono_ms: u64,
    asked_seq: u64,
    running: Option<Arc<Running>>,
}

struct Running {
    cancel: CancellationToken,
    demand_changed: Notify,
    /// Set once the first pull ended for good.
    first_pull: watch::Sender<Option<PortResult<()>>>,
}

impl Watch {
    /// Never dropped in favour of another session.
    fn is_pinned(&self) -> bool {
        self.owner_pending || self.observers > 0
    }

    fn is_wanted(&self, now: u64) -> bool {
        !self.link.cancel.is_cancelled()
            && !self.link.auth.is_revoked()
            && (self.is_pinned() || self.keep_until_mono_ms.is_some_and(|until| until > now))
    }

    fn apply(&mut self, demand: RoostSessionDemand, now: u64, idle_ms: u64) {
        let idle_deadline = now.saturating_add(idle_ms);
        match demand {
            RoostSessionDemand::OwnerPending(pending) => self.owner_pending = pending,
            RoostSessionDemand::RetainObserver => self.observers += 1,
            RoostSessionDemand::ReleaseObserver => {
                self.observers = self.observers.saturating_sub(1);
            }
            RoostSessionDemand::TransientRead { retain_ms } => {
                let until = now.saturating_add(retain_ms);
                self.keep_until_mono_ms = Some(
                    self.keep_until_mono_ms
                        .map_or(until, |prev| prev.max(until)),
                );
            }
        }
        match demand {
            RoostSessionDemand::OwnerPending(false) if !self.is_pinned() => {
                let until = self.keep_until_mono_ms.unwrap_or(idle_deadline);
                self.keep_until_mono_ms = Some(until.min(idle_deadline));
            }
            RoostSessionDemand::ReleaseObserver if !self.is_pinned() => {
                self.keep_until_mono_ms.get_or_insert(idle_deadline);
            }
            RoostSessionDemand::OwnerPending(false) | RoostSessionDemand::ReleaseObserver => {}
            _ => self.last_used_mono_ms = now,
        }
        if let Some(running) = &self.running {
            running.demand_changed.notify_one();
        }
    }

    fn stop(&self) {
        if let Some(running) = &self.running {
            running.cancel.cancel();
        }
    }
}

#[derive(Default)]
struct Watches {
    by_session: BTreeMap<Key, Watch>,
    next_seq: u64,
}

impl Watches {
    fn drop_where(&mut self, unwanted: impl Fn(&Key, &Watch) -> bool) {
        self.by_session.retain(|key, watch| {
            let keep = !unwanted(key, watch);
            if !keep {
                watch.stop();
            }
            keep
        });
    }

    fn running_count(&self) -> usize {
        let running = |watch: &&Watch| watch.running.is_some();
        self.by_session.values().filter(running).count()
    }

    /// Drops what nobody wants, then gives free places to waiting sessions. Returns the sessions
    /// whose task the caller must start.
    fn settle(&mut self, now: u64, max_running: usize) -> Vec<Start> {
        self.drop_where(|_, watch| !watch.is_wanted(now));
        let mut started = Vec::new();
        while let Some(next) = self
            .by_session
            .iter()
            .filter(|(_, watch)| watch.running.is_none())
            .min_by_key(|(_, watch)| watch.asked_seq)
            .map(|(key, _)| key.clone())
        {
            if self.running_count() >= max_running {
                let Some(victim) = self
                    .by_session
                    .iter()
                    .filter(|(_, watch)| watch.running.is_some() && !watch.is_pinned())
                    .min_by_key(|(_, watch)| watch.last_used_mono_ms)
                    .map(|(key, _)| key.clone())
                else {
                    break;
                };
                self.drop_where(|key, _| *key == victim);
            }
            let Some(watch) = self.by_session.get_mut(&next) else {
                break;
            };
            let running = Arc::new(Running {
                cancel: watch.link.cancel.child_token(),
                demand_changed: Notify::new(),
                first_pull: watch::Sender::new(None),
            });
            watch.running = Some(Arc::clone(&running));
            started.push((Arc::clone(&watch.link), next, running));
        }
        started
    }
}

pub struct RoostWatchers {
    sync_port: Arc<dyn DataPlaneSyncPort>,
    clock: Arc<dyn ClockPort>,
    room_changed_notifier: RoomChangedNotifier,
    local_push_sink: Arc<dyn DataPlanePushSink>,
    machine_id: String,
    e2ee_provider: RwLock<Option<Arc<dyn E2eeWorkspaceAccessProvider>>>,
    watches: Mutex<Watches>,
    joins: Semaphore,
    idle_unsubscribe_ms: u64,
    max_resident_rooms: usize,
}

impl RoostWatchers {
    pub fn new(
        sync_port: Arc<dyn DataPlaneSyncPort>,
        clock: Arc<dyn ClockPort>,
        room_changed_notifier: RoomChangedNotifier,
        local_push_sink: Arc<dyn DataPlanePushSink>,
        machine_id: String,
    ) -> Self {
        Self {
            sync_port,
            clock,
            room_changed_notifier,
            local_push_sink,
            machine_id,
            e2ee_provider: RwLock::new(None),
            watches: Mutex::default(),
            joins: Semaphore::new(ROOST_MAX_CONCURRENT_JOINS),
            idle_unsubscribe_ms: ROOST_IDLE_UNSUBSCRIBE_MS,
            max_resident_rooms: ROOST_MAX_RESIDENT_ROOMS,
        }
    }

    #[must_use]
    pub fn with_limits(mut self, idle_unsubscribe_ms: u64, max_resident_rooms: usize) -> Self {
        self.idle_unsubscribe_ms = idle_unsubscribe_ms;
        self.max_resident_rooms = max_resident_rooms;
        self
    }

    /// Sessions the previous provider unlocked are let go; the new one asks for its own again.
    pub fn set_e2ee_provider(
        self: &Arc<Self>,
        provider: Option<Arc<dyn E2eeWorkspaceAccessProvider>>,
    ) {
        let old = std::mem::replace(&mut *self.e2ee_provider.write(), provider);
        if let Some(old) = old {
            self.change(|watches| {
                watches.drop_where(|(ws, _), _| {
                    old.workspace_stream_mode(ws) == WorkspaceStreamMode::Encrypted
                });
            });
        }
    }

    pub fn active_sse_count(&self) -> usize {
        self.watches.lock().running_count()
    }

    pub fn deferred_sync_count(&self) -> usize {
        let watches = self.watches.lock();
        watches.by_session.len() - watches.running_count()
    }

    pub fn owner_pending_session_ids(&self, workspace_id: &str) -> Vec<String> {
        let watches = self.watches.lock();
        watches
            .by_session
            .iter()
            .filter(|((ws, _), watch)| ws == workspace_id && watch.owner_pending)
            .map(|((_, sid), _)| sid.clone())
            .collect()
    }

    pub fn remove_workspace(self: &Arc<Self>, workspace_id: &str) {
        self.change(|watches| watches.drop_where(|(ws, _), _| ws == workspace_id));
    }

    pub fn request_session_sync(
        self: &Arc<Self>,
        link: Arc<WorkspaceCloudLink>,
        session_id: String,
        demand: RoostSessionDemand,
    ) {
        let ends_demand = matches!(
            demand,
            RoostSessionDemand::OwnerPending(false) | RoostSessionDemand::ReleaseObserver
        );
        let deleted = self
            .sync_port
            .is_meta_doc_deleted(
                &WorkspaceId(link.workspace_id.clone()),
                &format!("session-{session_id}"),
            )
            .unwrap_or(false);
        if deleted {
            return;
        }
        let now = self.clock.now_monotonic_ms().as_u64();
        let key = (link.workspace_id.clone(), session_id);
        self.change(|watches| {
            // An entry of an earlier link must not lend its demand to this one.
            watches.drop_where(|_, watch| !watch.is_wanted(now));
            if !watches.by_session.contains_key(&key) {
                if ends_demand {
                    return;
                }
                watches.next_seq += 1;
                let watch = Watch {
                    link,
                    owner_pending: false,
                    observers: 0,
                    keep_until_mono_ms: None,
                    last_used_mono_ms: now,
                    asked_seq: watches.next_seq,
                    running: None,
                };
                watches.by_session.insert(key.clone(), watch);
            }
            if let Some(watch) = watches.by_session.get_mut(&key) {
                watch.apply(demand, now, self.idle_unsubscribe_ms);
            }
        });
    }

    /// Waits up to `timeout_ms` for the history to be current. A timeout is not an error: the
    /// caller then reads what is there.
    pub fn sync_session_for_read_blocking(
        self: &Arc<Self>,
        rt: &tokio::runtime::Handle,
        link: Arc<WorkspaceCloudLink>,
        session_id: String,
        timeout_ms: u64,
        retain_ms: u64,
    ) -> PortResult<()> {
        self.check_pull_allowed(&link.workspace_id)?;
        let key = (link.workspace_id.clone(), session_id.clone());
        let started_before = self.running(&key).is_some_and(|running| {
            let first_pull = running.first_pull.borrow();
            first_pull.is_some()
        });
        if retain_ms > 0 {
            self.request_session_sync(
                Arc::clone(&link),
                session_id.clone(),
                RoostSessionDemand::TransientRead { retain_ms },
            );
        }
        if timeout_ms == 0 {
            return Ok(());
        }
        let watchers = Arc::clone(self);
        wait_blocking(rt, timeout_ms, async move {
            // A watch that has just begun is pulling already.
            if !started_before && let Some(running) = watchers.running(&key) {
                let mut first_pull = running.first_pull.subscribe();
                tokio::select! {
                    done = first_pull.wait_for(Option::is_some) => {
                        if let Ok(done) = done && let Some(result) = done.clone() {
                            return result;
                        }
                    }
                    () = running.cancel.cancelled() => {}
                }
            }
            watchers.pull(&link, &session_id).await
        })
        .unwrap_or(Ok(()))
    }

    fn running(&self, key: &Key) -> Option<Arc<Running>> {
        self.watches.lock().by_session.get(key)?.running.clone()
    }

    /// The only way the set of followed sessions changes.
    fn change(self: &Arc<Self>, edit: impl FnOnce(&mut Watches)) {
        let now = self.clock.now_monotonic_ms().as_u64();
        let mut watches = self.watches.lock();
        edit(&mut watches);
        let due = watches.settle(now, self.max_resident_rooms);
        // A runtime that is shutting down drops a new task at once, and its `Exit` locks again.
        drop(watches);
        for (link, key, running) in due {
            self.spawn_watch(link, key, running);
        }
    }

    fn check_pull_allowed(&self, workspace_id: &str) -> PortResult<()> {
        let provider = self.e2ee_provider.read().clone();
        let allowed = match provider {
            Some(provider)
                if provider.workspace_stream_mode(workspace_id)
                    == WorkspaceStreamMode::Encrypted =>
            {
                provider.allows_remote_pulls(workspace_id)?
            }
            _ => self
                .sync_port
                .roost_is_plaintext_sync_allowed(&WorkspaceId(workspace_id.to_string()))?,
        };
        if allowed {
            return Ok(());
        }
        Err(PortError::capability_unavailable(
            "session history sync is not allowed for this workspace now",
        ))
    }

    async fn pull(self: &Arc<Self>, link: &WorkspaceCloudLink, session_id: &str) -> PortResult<()> {
        let watchers = Arc::clone(self);
        let ws = link.workspace_id.clone();
        tokio::task::spawn_blocking(move || watchers.check_pull_allowed(&ws))
            .await
            .map_err(|err| PortError::new(PortErrorKind::Internal, err.to_string()))??;
        let _permit = self.joins.acquire().await;
        link.rooms.pull(&history_room(session_id)).await
    }

    fn spawn_watch(
        self: &Arc<Self>,
        link: Arc<WorkspaceCloudLink>,
        key: Key,
        running: Arc<Running>,
    ) {
        struct Exit(Arc<RoostWatchers>, Key, Arc<Running>);
        impl Drop for Exit {
            /// Also runs when the link ends the task.
            fn drop(&mut self) {
                let Self(watchers, key, running) = self;
                running.cancel.cancel();
                watchers.change(|watches| {
                    watches.drop_where(|other, watch| {
                        other == key
                            && watch
                                .running
                                .as_ref()
                                .is_some_and(|cur| Arc::ptr_eq(cur, running))
                    });
                });
            }
        }
        let exit = Exit(Arc::clone(self), key, running);
        let task_link = Arc::clone(&link);
        task_link.spawn(async move {
            let Exit(watchers, key, running) = &exit;
            tokio::select! {
                () = running.cancel.cancelled() => {}
                () = watchers.until_unwanted(key, running) => {}
                () = watchers.follow(&link, &key.1, running) => {}
            }
        });
    }

    async fn until_unwanted(&self, key: &Key, running: &Running) {
        loop {
            let now = self.clock.now_monotonic_ms().as_u64();
            let deadline = match self.watches.lock().by_session.get(key) {
                Some(watch) if watch.is_pinned() => None,
                Some(watch) if watch.is_wanted(now) => watch.keep_until_mono_ms,
                _ => return,
            };
            let idle = async {
                match deadline {
                    Some(at) => tokio::time::sleep(Duration::from_millis(at - now)).await,
                    None => std::future::pending().await,
                }
            };
            tokio::select! {
                () = idle => {}
                () = running.demand_changed.notified() => {}
            }
        }
    }

    async fn follow(
        self: &Arc<Self>,
        link: &WorkspaceCloudLink,
        session_id: &str,
        running: &Running,
    ) {
        let ws = &link.workspace_id;
        let mut backoff = StreamBackoff::new(StreamBackoff::seed_for(
            0x524F_4F53_5453_5345,
            &[&self.machine_id, ws, session_id],
        ));
        let mut reconnect_rx = link.subscribe_reconnect();
        loop {
            if link.cancel.is_cancelled() || link.auth.is_revoked() {
                return;
            }
            let opened = self.clock.now_monotonic_ms().as_u64();
            let attempt = tokio::select! {
                biased;
                changed = reconnect_rx.changed() => {
                    if changed.is_err() || link.cancel.is_cancelled() || link.auth.is_revoked() {
                        return;
                    }
                    backoff.reset();
                    continue;
                }
                res = async {
                    match self.pull(link, session_id).await {
                        Ok(()) => {
                            running.first_pull.send_replace(Some(Ok(())));
                            let on_change = || self.emit_session_changed(ws, session_id);
                            Some(
                                link.rooms
                                    .watch(&history_room(session_id), &on_change)
                                    .await,
                            )
                        }
                        Err(err)
                            if err.disposition.is_auth_revoked()
                                || matches!(
                                    err.kind,
                                    PortErrorKind::Forbidden | PortErrorKind::CapabilityUnavailable
                                ) =>
                        {
                            running.first_pull.send_replace(Some(Err(err)));
                            None
                        }
                        Err(err) => Some(Err(err)),
                    }
                } => res,
            };
            let Some(ended) = attempt else {
                return;
            };
            let now = self.clock.now_monotonic_ms().as_u64();
            let retry_after = ended.as_ref().err().and_then(PortError::retry_after_ms);
            let established = ended.is_ok().then_some(opened);
            let delay = backoff.on_connection_closed(established, now, retry_after);
            tokio::select! {
                biased;
                changed = reconnect_rx.changed() => {
                    if changed.is_err() || link.cancel.is_cancelled() || link.auth.is_revoked() {
                        return;
                    }
                    backoff.reset();
                }
                () = tokio::time::sleep(delay) => {}
            }
        }
    }

    fn emit_session_changed(&self, workspace_id: &str, session_id: &str) {
        let room = history_room(session_id);
        self.local_push_sink
            .notify_room_updated(workspace_id, room.clone());
        (self.room_changed_notifier)(&WorkspaceId(workspace_id.to_string()), &room);
    }
}

fn history_room(session_id: &str) -> DataPlaneRoom {
    DataPlaneRoom::RoostStream {
        session_id: session_id.to_string(),
    }
}

#[cfg(test)]
#[path = "roost_watchers_tests.rs"]
mod tests;
