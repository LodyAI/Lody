//! Room transport through the process's own engine. The desktop shares one engine between the
//! daemon and its windows, so the engine remote carries every room there and this bridge keeps
//! only its decisions: which rooms to follow and what to do when they change.

use super::{CloudCoordinator, RoomSyncGenerationGuard};
use crate::cloud_link::{StreamBackoff, WorkspaceCloudLink};
use async_trait::async_trait;
use lody_ports::{DataPlaneRoom, PortResult, WorkspaceId};
use std::sync::Arc;
use tokio::sync::Notify;
use tokio_util::sync::CancellationToken;

#[async_trait]
pub trait EngineRoomSync: Send + Sync {
    /// Returns once everything the remote had for `room` is applied locally.
    async fn pull(&self, workspace_id: &WorkspaceId, room: &DataPlaneRoom) -> PortResult<()>;

    /// Returns once local edits are accepted. Uploads happen without this call.
    async fn push(&self, workspace_id: &WorkspaceId, room: &DataPlaneRoom) -> PortResult<()>;

    /// Keeps `room` live and reports remote edits. Returns when the connection is lost.
    async fn watch(
        &self,
        workspace_id: &WorkspaceId,
        room: &DataPlaneRoom,
        on_remote_change: &(dyn Fn() + Send + Sync),
    ) -> PortResult<()>;
}

impl CloudCoordinator {
    /// Follow-up work once remote edits of `room` are in local storage.
    pub(super) async fn after_remote_change(
        self: &Arc<Self>,
        workspace_id: &str,
        room: &DataPlaneRoom,
        link: &Arc<WorkspaceCloudLink>,
        skip_owner_sync: bool,
    ) {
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
    }

    pub(super) fn spawn_engine_watch(
        self: &Arc<Self>,
        engine: Arc<dyn EngineRoomSync>,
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
                () = link.cancel.cancelled() => {}
                () = coord.watch_through_engine(&*engine, &link, &stream_cancel, &room, sync_guard) => {}
            }
        });
    }

    async fn watch_through_engine(
        self: &Arc<Self>,
        engine: &dyn EngineRoomSync,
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
        loop {
            if link.auth.is_revoked() || self.check_remote_pulls_allowed(&ws.0).is_err() {
                return;
            }
            let started = self.ctx.clock.now_monotonic_ms().as_u64();
            let ended = match self
                .confirm_synced(engine, link, &ws, room, &sync_guard)
                .await
            {
                Ok(()) => self.follow_room(engine, link, &ws, room).await,
                Err(err) => Err(err),
            };
            let retry_after = ended.as_ref().err().and_then(|err| err.retry_after_ms());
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
            let now = self.ctx.clock.now_monotonic_ms().as_u64();
            let established = ended.is_ok().then_some(started);
            tokio::time::sleep(backoff.on_connection_closed(established, now, retry_after)).await;
        }
    }

    /// Rooms with a sync gate count as current only after a pull on this connection.
    async fn confirm_synced(
        self: &Arc<Self>,
        engine: &dyn EngineRoomSync,
        link: &Arc<WorkspaceCloudLink>,
        ws: &WorkspaceId,
        room: &DataPlaneRoom,
        sync_guard: &Option<RoomSyncGenerationGuard>,
    ) -> PortResult<()> {
        let Some(generation) = sync_guard.as_ref().and_then(|guard| guard.gen_token) else {
            return Ok(());
        };
        engine.pull(ws, room).await?;
        let sync_port = &self.ctx.sync_port;
        if sync_port.mark_remote_room_connection_synced(ws, room, generation)? {
            (self.ctx.room_changed_notifier)(ws, room);
            if matches!(room, DataPlaneRoom::Meta) {
                self.on_meta_sse_caught_up(&ws.0, link);
            }
        }
        Ok(())
    }

    async fn follow_room(
        self: &Arc<Self>,
        engine: &dyn EngineRoomSync,
        link: &Arc<WorkspaceCloudLink>,
        ws: &WorkspaceId,
        room: &DataPlaneRoom,
    ) -> PortResult<()> {
        let changed = Notify::new();
        let on_change = || changed.notify_one();
        let watching = engine.watch(ws, room, &on_change);
        tokio::pin!(watching);
        loop {
            tokio::select! {
                ended = &mut watching => return ended,
                () = changed.notified() => {
                    self.after_remote_change(&ws.0, room, link, false).await;
                }
            }
        }
    }
}
