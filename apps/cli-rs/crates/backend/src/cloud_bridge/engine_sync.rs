//! How the bridge follows rooms. The engine moves the data (`lody_core::workspace_rooms`); this
//! module decides when a room counts as current and what the daemon does when it changes.

use super::{CloudCoordinator, RoomSyncGenerationGuard};
use crate::cloud_link::{StreamBackoff, WorkspaceCloudLink, WorkspaceStreamMode};
use lody_ports::{DataPlaneRoom, PortError, PortErrorKind, PortResult, WorkspaceId};
use lody_telemetry::ResultObserveExt as _;
use parking_lot::{Condvar, Mutex};
use std::future::Future;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::Notify;
use tokio_util::sync::CancellationToken;

/// Runs `work` on the runtime for a caller that blocks a plain thread. `None` after `timeout_ms`;
/// the work goes on.
pub(crate) fn wait_blocking<T: Send + 'static>(
    rt: &tokio::runtime::Handle,
    timeout_ms: u64,
    work: impl Future<Output = T> + Send + 'static,
) -> Option<T> {
    let done = Arc::new((Mutex::new(None), Condvar::new()));
    let signal = Arc::clone(&done);
    rt.spawn(async move {
        let out = work.await;
        *signal.0.lock() = Some(out);
        signal.1.notify_all();
    });
    let mut slot = done.0.lock();
    if slot.is_none() {
        done.1
            .wait_for(&mut slot, Duration::from_millis(timeout_ms));
    }
    slot.take()
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum OnRefusal {
    RetrySlowly,
    GiveUp,
}

impl CloudCoordinator {
    /// Brings `room` up to date with the remote.
    pub(super) async fn pull_room(
        &self,
        link: &WorkspaceCloudLink,
        room: &DataPlaneRoom,
    ) -> PortResult<()> {
        let workspace_id = &link.workspace_id;
        self.check_remote_pulls_allowed(workspace_id)?;
        if let DataPlaneRoom::Doc { doc_id } = room
            && let Some(sid) = doc_id.strip_prefix("session-")
            && self.is_session_deleted_in_meta(workspace_id, sid)
        {
            return Err(PortError::new(
                PortErrorKind::NotFound,
                "session is deleted in Meta",
            ));
        }
        link.rooms.pull(room).await
    }

    /// Waits until the remote has the local edits of `room`. Only needed when something else must
    /// not happen before that; the engine uploads by itself.
    pub(super) async fn push_room(
        &self,
        link: &WorkspaceCloudLink,
        room: &DataPlaneRoom,
    ) -> PortResult<()> {
        if link.cancel.is_cancelled() {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "cloud sync link closed",
            ));
        }
        link.rooms.push(room).await
    }

    /// For RPC replies that should not overtake the edit they report.
    pub(super) async fn flush_room(&self, workspace_id: &str, room: DataPlaneRoom) {
        if let Some(link) = self.workspace_link_for(workspace_id) {
            self.push_room(&link, &room)
                .await
                .log_warn_if_err("cloud_bridge.flush_room");
        }
    }

    /// The first pull of a room the daemon needs: retries until it works. `false` when it never
    /// will: the login was revoked or, with [`OnRefusal::GiveUp`], the cloud refused.
    pub(super) async fn pull_until_current(
        &self,
        link: &WorkspaceCloudLink,
        room: &DataPlaneRoom,
        on_refusal: OnRefusal,
    ) -> bool {
        let ws = link.workspace_id.as_str();
        let mut backoff = StreamBackoff::new(StreamBackoff::seed_for(
            0x424F_4F54_5055_4C4C,
            &[&self.ctx.machine_id, ws, &format!("{room:?}")],
        ));
        let mut slow_backoff = super::recovery::SlowRecoveryBackoff::new();
        let mut reconnect_rx = link.subscribe_reconnect();
        loop {
            if link.cancel.is_cancelled() || link.auth.is_revoked() {
                return false;
            }
            let pull_res = tokio::select! {
                biased;
                () = link.cancel.cancelled() => return false,
                changed = reconnect_rx.changed() => {
                    if changed.is_err()
                        || link.cancel.is_cancelled()
                        || link.auth.is_revoked()
                        || self.check_remote_pulls_allowed(ws).is_err()
                    {
                        return false;
                    }
                    backoff.reset();
                    slow_backoff.reset();
                    continue;
                }
                res = self.pull_room(link, room) => res,
            };
            let Err(err) = pull_res else {
                return true;
            };
            let keys_not_ready = err.kind == PortErrorKind::CapabilityUnavailable
                && self.workspace_stream_mode(ws) == WorkspaceStreamMode::Encrypted;
            let delay = if Self::is_transient_session_bootstrap_error(&err) || keys_not_ready {
                let now = self.ctx.clock.now_monotonic_ms().as_u64();
                backoff.on_connection_closed(None, now, err.retry_after_ms())
            } else if err.disposition.is_auth_revoked() || on_refusal == OnRefusal::GiveUp {
                Err::<(), _>(err).log_warn_if_err("cloud_bridge.first_pull");
                return false;
            } else {
                slow_backoff.next_delay()
            };
            lody_telemetry::tracing::debug!(
                workspace_id = %ws,
                room = ?room,
                delay_ms = delay.as_millis() as u64,
                error = %err,
                "first pull failed; retrying"
            );
            tokio::select! {
                biased;
                () = link.cancel.cancelled() => return false,
                changed = reconnect_rx.changed() => {
                    if changed.is_err()
                        || link.cancel.is_cancelled()
                        || link.auth.is_revoked()
                        || self.check_remote_pulls_allowed(ws).is_err()
                    {
                        return false;
                    }
                    backoff.reset();
                    slow_backoff.reset();
                }
                () = tokio::time::sleep(delay) => {}
            }
        }
    }

    /// Follow-up work once remote edits of `room` are in local storage.
    pub(super) async fn after_remote_change(
        self: &Arc<Self>,
        workspace_id: &str,
        room: &DataPlaneRoom,
    ) {
        self.ctx
            .local_push_sink
            .notify_room_updated(workspace_id, room.clone());
        if matches!(room, DataPlaneRoom::Meta) {
            self.ensure_machine_sessions_synced(workspace_id).await;
        }
        if matches!(
            room,
            DataPlaneRoom::FlockDoc { flock_doc_id }
                if flock_doc_id == &format!("{workspace_id}:sr")
        ) {
            self.ensure_workspace_schedules_synced(workspace_id).await;
        }
        (self.ctx.room_changed_notifier)(&WorkspaceId(workspace_id.to_string()), room);
    }

    /// Follows `room` until `stream_cancel`, reconnecting as needed. With `sync_guard` the room
    /// also counts as current only after a pull on the present connection.
    pub(super) fn spawn_room_watch(
        self: &Arc<Self>,
        link: Arc<WorkspaceCloudLink>,
        stream_cancel: CancellationToken,
        room: DataPlaneRoom,
        sync_guard: Option<RoomSyncGenerationGuard>,
    ) {
        let coord = Arc::clone(self);
        let spawn_link = Arc::clone(&link);
        spawn_link.spawn(async move {
            tokio::select! {
                () = stream_cancel.cancelled() => {}
                () = coord.watch_room(&link, &stream_cancel, &room, sync_guard) => {}
            }
        });
    }

    async fn watch_room(
        self: &Arc<Self>,
        link: &Arc<WorkspaceCloudLink>,
        stream_cancel: &CancellationToken,
        room: &DataPlaneRoom,
        mut sync_guard: Option<RoomSyncGenerationGuard>,
    ) {
        let ws = WorkspaceId(link.workspace_id.clone());
        let mut backoff = StreamBackoff::new(StreamBackoff::seed_for(
            0x454E_4749_4E45_5359,
            &[&self.ctx.machine_id, &ws.0, &format!("{room:?}")],
        ));
        let mut reconnect_rx = link.subscribe_reconnect();
        loop {
            if link.cancel.is_cancelled()
                || link.auth.is_revoked()
                || self.check_remote_pulls_allowed(&ws.0).is_err()
            {
                return;
            }
            let started = self.ctx.clock.now_monotonic_ms().as_u64();
            let outcome = match self
                .confirm_synced(link, &ws, room, &sync_guard, &mut reconnect_rx)
                .await
            {
                ConfirmSyncedOutcome::Ready => {
                    self.follow_room(link, room, &mut reconnect_rx).await
                }
                ConfirmSyncedOutcome::Reconnect => WatchRoomOutcome::Reconnect,
                ConfirmSyncedOutcome::Stop => return,
                ConfirmSyncedOutcome::Failed(err) => WatchRoomOutcome::Ended(Err(err)),
            };
            let forced_reconnect = matches!(outcome, WatchRoomOutcome::Reconnect);
            if forced_reconnect
                && (link.cancel.is_cancelled()
                    || link.auth.is_revoked()
                    || self.check_remote_pulls_allowed(&ws.0).is_err())
            {
                return;
            }
            if let Some(guard) = sync_guard.as_mut()
                && let Some(expected) = guard.gen_token
            {
                let Some(next) = self.advance_remote_room_sync_generation(
                    link,
                    stream_cancel,
                    &ws.0,
                    room,
                    expected,
                ) else {
                    return;
                };
                guard.set(next);
            }
            let ended = match outcome {
                WatchRoomOutcome::Reconnect => {
                    backoff.reset();
                    continue;
                }
                WatchRoomOutcome::Stop => return,
                WatchRoomOutcome::Ended(ended) => ended,
            };
            let retry_after = ended.as_ref().err().and_then(|err| err.retry_after_ms());
            let now = self.ctx.clock.now_monotonic_ms().as_u64();
            let established = ended.is_ok().then_some(started);
            let delay = backoff.on_connection_closed(established, now, retry_after);
            tokio::select! {
                biased;
                changed = reconnect_rx.changed() => {
                    if changed.is_err()
                        || link.cancel.is_cancelled()
                        || link.auth.is_revoked()
                        || self.check_remote_pulls_allowed(&ws.0).is_err()
                    {
                        return;
                    }
                    backoff.reset();
                }
                () = tokio::time::sleep(delay) => {}
            }
        }
    }

    async fn confirm_synced(
        self: &Arc<Self>,
        link: &Arc<WorkspaceCloudLink>,
        ws: &WorkspaceId,
        room: &DataPlaneRoom,
        sync_guard: &Option<RoomSyncGenerationGuard>,
        reconnect_rx: &mut tokio::sync::watch::Receiver<u64>,
    ) -> ConfirmSyncedOutcome {
        let Some(generation) = sync_guard.as_ref().and_then(|guard| guard.gen_token) else {
            return ConfirmSyncedOutcome::Ready;
        };
        let pull_res = tokio::select! {
            biased;
            changed = reconnect_rx.changed() => {
                return if changed.is_err() {
                    ConfirmSyncedOutcome::Stop
                } else {
                    ConfirmSyncedOutcome::Reconnect
                };
            }
            res = link.rooms.pull(room) => res,
        };
        if let Err(err) = pull_res {
            return ConfirmSyncedOutcome::Failed(err);
        }
        let sync_port = &self.ctx.sync_port;
        match sync_port.mark_remote_room_connection_synced(ws, room, generation) {
            Ok(true) => {
                (self.ctx.room_changed_notifier)(ws, room);
                ConfirmSyncedOutcome::Ready
            }
            Ok(false) => ConfirmSyncedOutcome::Ready,
            Err(err) => ConfirmSyncedOutcome::Failed(err),
        }
    }

    async fn follow_room(
        self: &Arc<Self>,
        link: &Arc<WorkspaceCloudLink>,
        room: &DataPlaneRoom,
        reconnect_rx: &mut tokio::sync::watch::Receiver<u64>,
    ) -> WatchRoomOutcome {
        let changed = Notify::new();
        let on_change = || changed.notify_one();
        let watching = link.rooms.watch(room, &on_change);
        tokio::pin!(watching);
        loop {
            tokio::select! {
                biased;
                reconnected = reconnect_rx.changed() => {
                    return if reconnected.is_err() {
                        WatchRoomOutcome::Stop
                    } else {
                        WatchRoomOutcome::Reconnect
                    };
                }
                ended = &mut watching => return WatchRoomOutcome::Ended(ended),
                () = changed.notified() => {
                    self.after_remote_change(&link.workspace_id, room).await;
                }
            }
        }
    }
}

enum ConfirmSyncedOutcome {
    Ready,
    Reconnect,
    Stop,
    Failed(PortError),
}

enum WatchRoomOutcome {
    Reconnect,
    Stop,
    Ended(PortResult<()>),
}
