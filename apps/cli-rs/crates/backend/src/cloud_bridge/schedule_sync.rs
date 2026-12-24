use super::engine_sync::OnRefusal;
use super::{
    CloudCoordinator, DataPlaneRoom, RoomSyncGenerationGuard, WorkspaceCloudLink, WorkspaceId,
};
use lody_ports::PortResult;
use lody_telemetry::ResultObserveExt as _;
use serde_json::Value;
use std::collections::BTreeSet;
use std::sync::Arc;

impl CloudCoordinator {
    pub(super) fn spawn_schedule_registry_sync(self: &Arc<Self>, link: Arc<WorkspaceCloudLink>) {
        let workspace_id = link.workspace_id.clone();
        self.synced_schedules
            .lock()
            .retain(|(ws, _)| ws != &workspace_id);
        let flock_doc_id = format!("{workspace_id}:sr");
        let room = DataPlaneRoom::FlockDoc {
            flock_doc_id: flock_doc_id.clone(),
        };
        let Some(initial_gen) = self.start_remote_room_sync_generation(&link, &workspace_id, &room)
        else {
            return;
        };
        self.ctx
            .sync_port
            .mark_remote_room_sync_pending(&WorkspaceId(workspace_id.clone()), &room)
            .log_debug_if_err("cloud_bridge.mark_sr_sync_pending");

        let coord = Arc::clone(self);
        let task_link = Arc::clone(&link);
        let guard = RoomSyncGenerationGuard::new(
            Arc::clone(self),
            Arc::clone(&link),
            workspace_id.clone(),
            room.clone(),
            initial_gen,
        );
        task_link.spawn(async move {
            if !coord
                .pull_until_current(&link, &room, OnRefusal::RetrySlowly)
                .await
            {
                return;
            }
            coord
                .ctx
                .sync_port
                .mark_remote_room_bootstrapped(&WorkspaceId(workspace_id.clone()), &room)
                .log_warn_if_err("cloud_bridge.mark_sr_bootstrapped");
            coord.after_remote_change(&workspace_id, &room).await;
            coord.spawn_room_watch(Arc::clone(&link), link.cancel.clone(), room, Some(guard));
        });
    }

    pub(super) async fn ensure_workspace_schedules_synced(self: &Arc<Self>, workspace_id: &str) {
        let Some(link) = self.workspace_link_for(workspace_id) else {
            return;
        };
        let sync_port = Arc::clone(&self.ctx.sync_port);
        let ws = WorkspaceId(workspace_id.to_string());
        let sr_room = DataPlaneRoom::FlockDoc {
            flock_doc_id: format!("{workspace_id}:sr"),
        };
        let mid = self.ctx.machine_id.clone();
        let scan_res = tokio::task::spawn_blocking(move || -> PortResult<Vec<String>> {
            let tombstones = sync_port
                .flock_scan_prefix(&ws, &sr_room, &["tombstone"])?
                .into_iter()
                .filter_map(|(key, _)| (key.len() == 2).then(|| key[1].clone()))
                .collect::<BTreeSet<String>>();
            let rows = sync_port.flock_scan_prefix(&ws, &sr_room, &["schedule"])?;
            let mut ids = BTreeSet::new();
            for (key, val) in rows {
                if key.len() != 2 || key[0] != "schedule" || key[1].is_empty() {
                    continue;
                }
                if tombstones.contains(&key[1]) {
                    continue;
                }
                let row_mid = val
                    .get("machineId")
                    .or_else(|| val.get("machine_id"))
                    .and_then(Value::as_str);
                if row_mid == Some(mid.as_str()) {
                    ids.insert(key[1].clone());
                }
            }
            Ok(ids.into_iter().collect())
        })
        .await;
        let schedule_ids = match scan_res {
            Ok(Ok(ids)) => ids,
            _ => return,
        };

        for schedule_id in schedule_ids {
            let key = (workspace_id.to_string(), schedule_id.clone());
            if !self.synced_schedules.lock().insert(key.clone()) {
                continue;
            }
            let room = DataPlaneRoom::Doc {
                doc_id: format!("schedule-{schedule_id}"),
            };
            let Some(initial_gen) =
                self.start_remote_room_sync_generation(&link, workspace_id, &room)
            else {
                self.synced_schedules.lock().remove(&key);
                continue;
            };
            let guard = RoomSyncGenerationGuard::new(
                Arc::clone(self),
                Arc::clone(&link),
                workspace_id.to_string(),
                room.clone(),
                initial_gen,
            );
            self.spawn_schedule_sync(Arc::clone(&link), key, room, guard);
        }
    }

    fn spawn_schedule_sync(
        self: &Arc<Self>,
        link: Arc<WorkspaceCloudLink>,
        key: (String, String),
        room: DataPlaneRoom,
        guard: RoomSyncGenerationGuard,
    ) {
        let coord = Arc::clone(self);
        let task_link = Arc::clone(&link);
        task_link.spawn(async move {
            if !coord
                .pull_until_current(&link, &room, OnRefusal::GiveUp)
                .await
            {
                // The next change of the schedule list tries again.
                coord.synced_schedules.lock().remove(&key);
                return;
            }
            coord.after_remote_change(&link.workspace_id, &room).await;
            coord.spawn_room_watch(Arc::clone(&link), link.cancel.clone(), room, Some(guard));
        });
    }
}

#[cfg(test)]
#[path = "schedule_sync_tests.rs"]
mod tests;
