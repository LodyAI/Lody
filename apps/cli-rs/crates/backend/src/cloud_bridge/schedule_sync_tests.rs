use super::super::test_support::{context, coordinator, token};
use super::*;
use crate::fake_rooms::FakeRooms;
use lody_ports::{
    DataPlaneDelta, DataPlaneSyncPort, DataPlaneSyncResult, RemoteRoomConnectionSyncStatus,
};
use parking_lot::Mutex;
use serde_json::json;
use std::collections::BTreeMap;

/// A registry with schedules `mine`, `other` (of another machine) and `gone` (deleted). Counts
/// connections per room the way the engine does.
#[derive(Default)]
struct Registry(Mutex<BTreeMap<String, RemoteRoomConnectionSyncStatus>>);

impl Registry {
    fn status(&self, room: &DataPlaneRoom) -> RemoteRoomConnectionSyncStatus {
        let rooms = self.0.lock();
        let status = rooms.get(&format!("{room:?}")).copied();
        status.unwrap_or(RemoteRoomConnectionSyncStatus::Unmanaged)
    }

    async fn wait_for(
        &self,
        room: &DataPlaneRoom,
        done: impl Fn(RemoteRoomConnectionSyncStatus) -> bool,
    ) -> RemoteRoomConnectionSyncStatus {
        let settled = async {
            while !done(self.status(room)) {
                tokio::task::yield_now().await;
            }
            self.status(room)
        };
        let limit = std::time::Duration::from_secs(20);
        tokio::time::timeout(limit, settled).await.expect("status")
    }
}

impl DataPlaneSyncPort for Registry {
    fn export_room_delta(
        &self,
        _: &WorkspaceId,
        _: &DataPlaneRoom,
        _: Option<&str>,
    ) -> PortResult<DataPlaneSyncResult> {
        unreachable!("the engine moves the data")
    }

    fn import_room_delta(
        &self,
        _: &WorkspaceId,
        _: &DataPlaneRoom,
        _: DataPlaneDelta,
    ) -> PortResult<Option<String>> {
        unreachable!("the engine moves the data")
    }

    fn flock_scan_prefix(
        &self,
        _: &WorkspaceId,
        _: &DataPlaneRoom,
        prefix: &[&str],
    ) -> PortResult<Vec<(Vec<String>, Value)>> {
        let rows: &[(&str, &str)] = match prefix {
            ["schedule"] => &[("mine", "machine"), ("other", "else"), ("gone", "machine")],
            _ => &[("gone", "machine")],
        };
        let row = |(id, machine): &(&str, &str)| {
            let key = vec![prefix[0].to_string(), (*id).to_string()];
            (key, json!({ "machineId": machine }))
        };
        Ok(rows.iter().map(row).collect())
    }

    fn begin_remote_room_sync_generation(
        &self,
        _: &WorkspaceId,
        room: &DataPlaneRoom,
    ) -> PortResult<u64> {
        let mut rooms = self.0.lock();
        let generation = rooms.len() as u64 + 100;
        let generation = match rooms.get(&format!("{room:?}")) {
            Some(
                RemoteRoomConnectionSyncStatus::Syncing { generation }
                | RemoteRoomConnectionSyncStatus::Synced { generation },
            ) => generation + 1,
            _ => generation,
        };
        let syncing = RemoteRoomConnectionSyncStatus::Syncing { generation };
        rooms.insert(format!("{room:?}"), syncing);
        Ok(generation)
    }

    fn remote_room_connection_sync_status(
        &self,
        _: &WorkspaceId,
        room: &DataPlaneRoom,
    ) -> PortResult<RemoteRoomConnectionSyncStatus> {
        Ok(self.status(room))
    }

    fn mark_remote_room_connection_synced(
        &self,
        _: &WorkspaceId,
        room: &DataPlaneRoom,
        generation: u64,
    ) -> PortResult<bool> {
        let current = RemoteRoomConnectionSyncStatus::Syncing { generation };
        let is_current = self.status(room) == current;
        if is_current {
            let synced = RemoteRoomConnectionSyncStatus::Synced { generation };
            self.0.lock().insert(format!("{room:?}"), synced);
        }
        Ok(is_current)
    }
}

#[tokio::test]
async fn schedules_of_this_machine_count_as_current_only_while_connected() {
    let (rooms, registry) = (FakeRooms::default(), Arc::new(Registry::default()));
    let coord = coordinator(context(registry.clone()), &rooms);
    let link = coord.get_or_create_workspace_link("ws", token(1));
    coord.spawn_schedule_registry_sync(Arc::clone(&link));

    let list = DataPlaneRoom::FlockDoc {
        flock_doc_id: "ws:sr".to_string(),
    };
    let schedule = |id| DataPlaneRoom::Doc {
        doc_id: format!("schedule-{id}"),
    };
    let synced = |status| matches!(status, RemoteRoomConnectionSyncStatus::Synced { .. });
    registry.wait_for(&list, synced).await;
    registry.wait_for(&schedule("mine"), synced).await;
    for foreign in ["other", "gone"] {
        let status = registry.status(&schedule(foreign));
        assert_eq!(status, RemoteRoomConnectionSyncStatus::Unmanaged);
    }

    link.shutdown();
    link.wait_closed().await;
    for room in [list, schedule("mine")] {
        registry.wait_for(&room, |status| !synced(status)).await;
    }
}
