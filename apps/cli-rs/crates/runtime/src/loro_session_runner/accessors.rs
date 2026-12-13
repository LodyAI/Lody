use super::{
    ArchiveTombstoneMap, DaemonDependencies, LocalProjectDeleteCoordinator, LoroSessionRunner,
    RoostMutatedCallback,
};
use lody_ports::{DataPlanePushSink, DataPlaneRoom, DataPlaneSyncPort, WorkspaceId};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

impl LoroSessionRunner {
    pub(crate) fn with_data_dir(mut self, data_dir: Option<PathBuf>) -> Self {
        self.data_dir = data_dir;
        self
    }

    pub(crate) fn deps(&self) -> &Arc<DaemonDependencies> {
        &self.deps
    }

    pub(crate) fn data_plane(&self) -> Arc<dyn DataPlaneSyncPort> {
        Arc::clone(&self.data_plane)
    }

    pub(crate) fn data_dir(&self) -> Option<&Path> {
        self.data_dir.as_deref()
    }

    pub(crate) fn archived_sessions_handle(&self) -> Option<ArchiveTombstoneMap> {
        self.archived_sessions.read().clone()
    }

    pub(crate) fn has_session_slot(&self, workspace_id: &WorkspaceId, session_id: &str) -> bool {
        self.slots
            .lock()
            .contains_key(&(workspace_id.0.clone(), session_id.to_string()))
    }

    pub(crate) fn notify_room_public(&self, workspace_id: &str, room: DataPlaneRoom) {
        self.notify_room(workspace_id, room);
    }

    pub(crate) fn local_project_delete_coordinator(&self) -> &Arc<LocalProjectDeleteCoordinator> {
        &self.local_project_delete
    }

    pub(crate) fn set_archived_sessions(&self, tombstones: ArchiveTombstoneMap) {
        *self.archived_sessions.write() = Some(tombstones);
    }

    pub(crate) fn known_workspace_ids(&self) -> Vec<String> {
        self.known_workspaces.lock().iter().cloned().collect()
    }

    pub(crate) fn is_session_archived(&self, workspace_id: &WorkspaceId, session_id: &str) -> bool {
        self.slots
            .lock()
            .get(&(workspace_id.0.clone(), session_id.to_string()))
            .is_some_and(|slot| slot.lock().state.is_archived())
    }

    pub(crate) fn set_permission_timeout(&self, timeout: Duration) {
        *self.permission_timeout.write() = timeout;
        let timeout_ms = u64::try_from(timeout.as_millis()).unwrap_or(u64::MAX);
        let map = self.slots.lock();
        for slot in map.values() {
            slot.lock().state.permission_timeout_ms = timeout_ms;
        }
    }

    pub(crate) fn set_push_sink(&self, sink: Arc<dyn DataPlanePushSink>) {
        *self.push_sink.write() = Some(sink);
    }

    pub(crate) fn set_roost_mutated_callback(&self, cb: RoostMutatedCallback) {
        *self.roost_mutated.write() = Some(cb);
    }

    #[cfg(test)]
    pub(crate) fn has_session(&self, workspace_id: &WorkspaceId, session_id: &str) -> bool {
        let key = (workspace_id.0.clone(), session_id.to_string());
        if self.slots.lock().contains_key(&key) {
            return true;
        }
        if self.rpc_pending_turns.lock().contains_key(&key) {
            return true;
        }
        false
    }

    pub(crate) fn active_session_ids(&self) -> Vec<String> {
        let now_ms = self.deps.clock.now_epoch_ms().as_u64();
        let map = self.slots.lock();
        let mut active = Vec::new();
        for ((_, sid), slot) in &*map {
            let guard = slot.lock();
            if guard.state.is_busy() || guard.state.has_live_out_of_turn_work(now_ms) {
                active.push(sid.clone());
            }
        }
        active
    }
}
