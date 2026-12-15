use super::CloudCoordinator;
use crate::cloud_link::WorkspaceCloudLink;
use lody_ports::DataPlaneRoom;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

const TODAY_PENDING_FILE: &str = "today-pending-sync.json";
const MAX_PERSISTED_TODAY_ROOMS_PER_WORKSPACE: usize = 512;

static PENDING_FILE_LOCK: Mutex<()> = Mutex::new(());
static TMP_SEQ: AtomicU64 = AtomicU64::new(0);

#[derive(Debug, Default, Serialize, Deserialize)]
struct PersistedTodayPending {
    version: u32,
    workspaces: BTreeMap<String, BTreeSet<String>>,
}

fn is_cloud_today_target(workspace_id: &str, doc_id: &str) -> bool {
    !workspace_id.is_empty()
        && workspace_id != "local"
        && !workspace_id.starts_with("lw_")
        && doc_id.starts_with("today-")
}

fn pending_file_path(data_dir: &Path) -> PathBuf {
    data_dir.join(TODAY_PENDING_FILE)
}

fn read_manifest_locked(data_dir: &Path) -> PersistedTodayPending {
    let path = pending_file_path(data_dir);
    let Ok(bytes) = std::fs::read(&path) else {
        return PersistedTodayPending {
            version: 1,
            workspaces: BTreeMap::new(),
        };
    };
    serde_json::from_slice(&bytes).unwrap_or_else(|_| PersistedTodayPending {
        version: 1,
        workspaces: BTreeMap::new(),
    })
}

fn write_manifest_locked(data_dir: &Path, manifest: &PersistedTodayPending) {
    if !data_dir.is_dir() {
        return;
    }
    let path = pending_file_path(data_dir);
    if manifest.workspaces.is_empty() {
        drop(std::fs::remove_file(&path));
        return;
    }
    let Ok(encoded) = serde_json::to_vec(manifest) else {
        return;
    };
    let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp_path = data_dir.join(format!(
        ".{TODAY_PENDING_FILE}.{}.{seq}.tmp",
        std::process::id()
    ));
    if write_private_file(&tmp_path, &encoded).is_ok() {
        if std::fs::rename(&tmp_path, &path).is_err() {
            drop(std::fs::remove_file(&tmp_path));
        }
    } else {
        drop(std::fs::remove_file(&tmp_path));
    }
}

fn write_private_file(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use std::io::Write as _;
        use std::os::unix::fs::OpenOptionsExt as _;
        let mut file = std::fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .mode(0o600)
            .open(path)?;
        file.write_all(bytes)?;
        file.sync_data()
    }
    #[cfg(not(unix))]
    {
        std::fs::write(path, bytes)
    }
}

fn record_dirty_doc(data_dir: &Path, workspace_id: &str, doc_id: &str) {
    if !is_cloud_today_target(workspace_id, doc_id) || !data_dir.is_dir() {
        return;
    }
    let _guard = PENDING_FILE_LOCK.lock();
    let mut manifest = read_manifest_locked(data_dir);
    manifest.version = 1;
    let set = manifest
        .workspaces
        .entry(workspace_id.to_string())
        .or_default();
    if set.contains(doc_id) || set.len() >= MAX_PERSISTED_TODAY_ROOMS_PER_WORKSPACE {
        return;
    }
    set.insert(doc_id.to_string());
    write_manifest_locked(data_dir, &manifest);
}

fn clear_dirty_doc(data_dir: &Path, workspace_id: &str, doc_id: &str) {
    if !is_cloud_today_target(workspace_id, doc_id) || !data_dir.is_dir() {
        return;
    }
    let _guard = PENDING_FILE_LOCK.lock();
    let mut manifest = read_manifest_locked(data_dir);
    let mut changed = false;
    if let Some(set) = manifest.workspaces.get_mut(workspace_id) {
        changed = set.remove(doc_id);
        if set.is_empty() {
            manifest.workspaces.remove(workspace_id);
        }
    }
    if changed {
        write_manifest_locked(data_dir, &manifest);
    }
}

fn clear_workspace_dirty_docs(data_dir: &Path, workspace_id: &str) {
    if workspace_id.is_empty() || !data_dir.is_dir() {
        return;
    }
    let _guard = PENDING_FILE_LOCK.lock();
    let mut manifest = read_manifest_locked(data_dir);
    if manifest.workspaces.remove(workspace_id).is_some() {
        write_manifest_locked(data_dir, &manifest);
    }
}

fn list_workspace_dirty_docs(data_dir: &Path, workspace_id: &str) -> Vec<String> {
    if workspace_id.is_empty() || !data_dir.is_dir() {
        return Vec::new();
    }
    let _guard = PENDING_FILE_LOCK.lock();
    let manifest = read_manifest_locked(data_dir);
    manifest
        .workspaces
        .get(workspace_id)
        .map(|set| {
            set.iter()
                .filter(|doc_id| doc_id.starts_with("today-"))
                .cloned()
                .collect()
        })
        .unwrap_or_default()
}

impl CloudCoordinator {
    /// Persists a dirty Today room so pending edits survive daemon restart and replay on reconnect.
    pub(super) fn record_today_pending(&self, workspace_id: &str, doc_id: &str) {
        let data_dir = self.session.data_dir();
        record_dirty_doc(&data_dir, workspace_id, doc_id);
    }

    /// Clears a dirty Today room once pushed (or permanently rejected by auth/role).
    pub(super) fn clear_today_pending(&self, workspace_id: &str, doc_id: &str) {
        let data_dir = self.session.data_dir();
        clear_dirty_doc(&data_dir, workspace_id, doc_id);
    }

    /// Clears all persisted dirty Today rooms for a removed/revoked workspace.
    pub(super) fn clear_workspace_today_pending(&self, workspace_id: &str) {
        let data_dir = self.session.data_dir();
        clear_workspace_dirty_docs(&data_dir, workspace_id);
    }

    /// Clears a persisted dirty Today room when a push succeeds or fails permanently.
    pub(super) fn on_today_push_outcome(
        &self,
        workspace_id: &str,
        room: &DataPlaneRoom,
        res: &lody_ports::PortResult<()>,
    ) {
        if let DataPlaneRoom::Doc { doc_id } = room
            && doc_id.starts_with("today-")
            && match res {
                Ok(()) => true,
                Err(err) => {
                    err.disposition.is_auth_revoked()
                        || err.kind == lody_ports::PortErrorKind::Forbidden
                }
            }
        {
            self.clear_today_pending(workspace_id, doc_id);
        }
    }

    /// Replays only the persisted dirty Today rooms for `workspace_id` sequentially on one
    /// cancellation-coupled task. Each room uses `push_room_delta` -> `maybe_schedule_room_push_retry`
    /// (per-room `retry_scheduled` CAS + jittered `StreamBackoff`), avoiding full-DB scans and retry storms.
    pub(super) fn replay_persisted_today_pending(
        self: &Arc<Self>,
        link: &Arc<WorkspaceCloudLink>,
        workspace_id: &str,
    ) {
        let data_dir = self.session.data_dir();
        let dirty_docs = list_workspace_dirty_docs(&data_dir, workspace_id);
        if dirty_docs.is_empty() {
            return;
        }
        let coord = Arc::clone(self);
        let ws = workspace_id.to_string();
        let link_owned = Arc::clone(link);
        link.spawn(async move {
            for doc_id in dirty_docs {
                if link_owned.cancel.is_cancelled() || link_owned.auth.is_revoked() {
                    return;
                }
                let room = DataPlaneRoom::Doc { doc_id };
                coord.push_room_delta(&ws, room).await;
            }
            if !link_owned.cancel.is_cancelled() && !link_owned.auth.is_revoked() {
                coord.push_room_delta(&ws, DataPlaneRoom::Meta).await;
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dirty_manifest_persists_deduplicates_scopes_by_workspace_and_removes_when_drained() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();

        // Ignores non-today docs and local workspaces.
        record_dirty_doc(root, "local", "today-alice-2026-12-15");
        record_dirty_doc(root, "lw_123", "today-alice-2026-12-15");
        record_dirty_doc(root, "ws_1", "session-abc");
        assert!(!pending_file_path(root).exists());

        record_dirty_doc(root, "ws_1", "today-alice-2026-12-15");
        record_dirty_doc(root, "ws_1", "today-alice-2026-12-15");
        record_dirty_doc(root, "ws_1", "today-alice-2026-12-16");
        record_dirty_doc(root, "ws_2", "today-bob-2026-12-15");

        assert_eq!(
            list_workspace_dirty_docs(root, "ws_1"),
            vec!["today-alice-2026-12-15", "today-alice-2026-12-16"]
        );
        assert_eq!(
            list_workspace_dirty_docs(root, "ws_2"),
            vec!["today-bob-2026-12-15"]
        );

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            let mode = std::fs::metadata(pending_file_path(root))
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(mode, 0o600);
        }

        clear_dirty_doc(root, "ws_1", "today-alice-2026-12-15");
        assert_eq!(
            list_workspace_dirty_docs(root, "ws_1"),
            vec!["today-alice-2026-12-16"]
        );

        clear_workspace_dirty_docs(root, "ws_1");
        assert!(list_workspace_dirty_docs(root, "ws_1").is_empty());
        assert_eq!(
            list_workspace_dirty_docs(root, "ws_2"),
            vec!["today-bob-2026-12-15"]
        );

        clear_dirty_doc(root, "ws_2", "today-bob-2026-12-15");
        assert!(!pending_file_path(root).exists());
    }
}
