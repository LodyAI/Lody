use lody_app::{DataPlanePushSink, DataPlaneRoom, PortResult, RoomObserverGeneration};
use serde_json::Value;
use std::sync::Arc;

pub(crate) struct CompositePushSink {
    local: Arc<dyn DataPlanePushSink>,
    remote: Arc<dyn DataPlanePushSink>,
}

impl CompositePushSink {
    pub(crate) fn new(
        local: Arc<dyn DataPlanePushSink>,
        remote: Arc<dyn DataPlanePushSink>,
    ) -> Self {
        Self { local, remote }
    }
}

impl DataPlanePushSink for CompositePushSink {
    fn notify_room_updated(&self, workspace_id: &str, room: DataPlaneRoom) {
        self.local.notify_room_updated(workspace_id, room.clone());
        self.remote.notify_room_updated(workspace_id, room);
    }

    fn push_session_presence(&self, workspace_id: &str, session_id: &str, status: Option<Value>) {
        self.local
            .push_session_presence(workspace_id, session_id, status.clone());
        self.remote
            .push_session_presence(workspace_id, session_id, status);
    }

    fn retain_room_observer(&self, workspace_id: &str, room: DataPlaneRoom) {
        self.remote.retain_room_observer(workspace_id, room);
    }

    fn release_room_observer(&self, workspace_id: &str, room: DataPlaneRoom) {
        self.remote.release_room_observer(workspace_id, room);
    }

    fn room_observer_generation(
        &self,
        workspace_id: &str,
        room: &DataPlaneRoom,
    ) -> RoomObserverGeneration {
        self.remote.room_observer_generation(workspace_id, room)
    }

    fn sync_room_for_read_blocking(
        &self,
        workspace_id: &str,
        room: DataPlaneRoom,
        timeout_ms: u64,
        retain_ms: u64,
    ) -> PortResult<()> {
        self.remote
            .sync_room_for_read_blocking(workspace_id, room, timeout_ms, retain_ms)
    }

    fn push_room_blocking(
        &self,
        workspace_id: &str,
        room: DataPlaneRoom,
        timeout_ms: u64,
    ) -> PortResult<()> {
        self.remote
            .push_room_blocking(workspace_id, room, timeout_ms)
    }

    fn sync_bundle_room_for_read_blocking(
        &self,
        workspace_id: &str,
        room: DataPlaneRoom,
        timeout_ms: u64,
    ) -> PortResult<()> {
        self.remote
            .sync_bundle_room_for_read_blocking(workspace_id, room, timeout_ms)
    }
}
