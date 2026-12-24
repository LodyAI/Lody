//! Lets the embedded daemon sync rooms through the workspace client that shares its engine.

use lody_backend::EngineRoomSync;
use lody_client::room_sync::EngineRooms;
use lody_ports::{DataPlaneRoom, PortResult, WorkspaceId};

pub(crate) struct SharedEngineRooms(pub(crate) EngineRooms);

#[async_trait::async_trait]
impl EngineRoomSync for SharedEngineRooms {
    async fn pull(&self, workspace_id: &WorkspaceId, room: &DataPlaneRoom) -> PortResult<()> {
        self.0.pull(workspace_id, room).await
    }

    async fn push(&self, workspace_id: &WorkspaceId, room: &DataPlaneRoom) -> PortResult<()> {
        self.0.push(workspace_id, room).await
    }

    async fn watch(
        &self,
        workspace_id: &WorkspaceId,
        room: &DataPlaneRoom,
        on_remote_change: &(dyn Fn() + Send + Sync),
    ) -> PortResult<()> {
        self.0.watch(workspace_id, room, on_remote_change).await
    }
}
