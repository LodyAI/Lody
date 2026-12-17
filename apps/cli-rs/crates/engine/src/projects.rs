use crate::hub::LoroEngineHub;
use lody_ports::{
    DataPlaneRoom, LocalProjectId, LocalProjectRecord, PortError, PortErrorKind, PortResult,
    ProjectStorePort, WorkspaceId,
};
use loro_repo_engine::RoomKey;
use serde_json::json;
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use std::sync::Arc;

pub struct FlockProjectStore {
    hub: Arc<LoroEngineHub>,
    workspace_id: WorkspaceId,
}

impl FlockProjectStore {
    pub fn new(hub: Arc<LoroEngineHub>, workspace_id: WorkspaceId) -> Self {
        Self { hub, workspace_id }
    }

    pub fn local(hub: Arc<LoroEngineHub>) -> Self {
        Self::new(hub, WorkspaceId("local".to_string()))
    }

    fn machine_flock_room(&self) -> RoomKey {
        RoomKey::flock(format!(
            "{}:mf:{}",
            self.workspace_id.0,
            self.hub.machine_id().0
        ))
    }
}

fn normalize_canonical_path_string(path: &Path) -> String {
    let raw = path.to_string_lossy();
    if raw == "/" {
        return "/".to_string();
    }
    if cfg!(windows) && raw.len() == 3 && raw.ends_with(":\\") {
        return raw.into_owned();
    }
    raw.trim_end_matches(['/', '\\']).to_string()
}

fn canonical_root(path: &Path) -> PathBuf {
    let canonical = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    PathBuf::from(normalize_canonical_path_string(&canonical))
}

fn derive_project_id(canonical_path: &Path) -> LocalProjectId {
    let normalized = normalize_canonical_path_string(canonical_path);
    let mut hasher = Sha256::new();
    hasher.update(normalized.as_bytes());
    let digest = hasher.finalize();
    LocalProjectId(format!("local-project-{}", &hex::encode(digest)[..24]))
}

impl ProjectStorePort for FlockProjectStore {
    fn for_workspace(&self, workspace_id: &WorkspaceId) -> Option<Box<dyn ProjectStorePort + '_>> {
        Some(Box::new(Self::new(
            Arc::clone(&self.hub),
            workspace_id.clone(),
        )))
    }

    fn register_project(&self, name: &str, root_path: &Path) -> PortResult<LocalProjectRecord> {
        self.register_project_at(name, root_path, 0)
    }

    fn register_project_at(
        &self,
        name: &str,
        root_path: &Path,
        now_ms: u64,
    ) -> PortResult<LocalProjectRecord> {
        let name = name.trim();
        if name.is_empty() {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "project name cannot be blank",
            ));
        }
        let canonical = canonical_root(root_path);
        let room = self.machine_flock_room();
        let rows = self
            .hub
            .flock_scan_prefix(&self.workspace_id, &room, &["localProject"])?;
        let existing = rows.into_iter().find_map(|(_, value)| {
            let record = serde_json::from_value::<LocalProjectRecord>(value.clone()).ok()?;
            (canonical_root(&record.root_path) == canonical).then_some((record, value))
        });
        let (mut record, mut value) = if let Some((record, value)) = existing {
            if record.name == name && (now_ms == 0 || value.get("createdAtMs").is_some()) {
                return Ok(record);
            }
            (record, value)
        } else {
            (
                LocalProjectRecord {
                    project_id: derive_project_id(&canonical),
                    name: name.to_owned(),
                    root_path: canonical,
                    git_summary: None,
                },
                json!({}),
            )
        };
        record.name = name.to_owned();
        // Keep existing TS metadata, while upgrading legacy Rust row keys in place.
        if let Some(fields) = value.as_object_mut() {
            fields.remove("project_id");
            fields.remove("root_path");
            fields.entry("createdAtMs").or_insert_with(|| json!(now_ms));
        }
        value["id"] = json!(record.project_id.0);
        value["name"] = json!(record.name);
        value["rootPath"] = json!(record.root_path);
        self.hub.flock_put(
            &self.workspace_id,
            &room,
            &["localProject", &record.project_id.0],
            &value,
        )?;
        self.hub.notify_push_sink(
            &self.workspace_id.0,
            DataPlaneRoom::FlockDoc {
                flock_doc_id: format!("{}:mf:{}", self.workspace_id.0, self.hub.machine_id().0),
            },
        );
        Ok(record)
    }

    fn get_project(&self, project_id: &LocalProjectId) -> PortResult<Option<LocalProjectRecord>> {
        let Some(val) = self.hub.flock_get_optional(
            &self.workspace_id,
            &self.machine_flock_room(),
            &["localProject", &project_id.0],
        )?
        else {
            return Ok(None);
        };
        let record = serde_json::from_value::<LocalProjectRecord>(val)
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
        Ok(Some(record))
    }

    fn list_projects(&self) -> PortResult<Vec<LocalProjectRecord>> {
        let rows = self.hub.flock_scan_prefix(
            &self.workspace_id,
            &self.machine_flock_room(),
            &["localProject"],
        )?;
        let mut out = Vec::new();
        for (_key, val) in rows {
            if let Ok(record) = serde_json::from_value::<LocalProjectRecord>(val) {
                out.push(record);
            }
        }
        out.sort_by(|a, b| a.project_id.0.cmp(&b.project_id.0));
        Ok(out)
    }

    fn delete_project(
        &self,
        project_id: &LocalProjectId,
    ) -> PortResult<Option<LocalProjectRecord>> {
        let existing = self.get_project(project_id)?;
        let Some(record) = existing else {
            return Ok(None);
        };
        self.hub.flock_delete(
            &self.workspace_id,
            &self.machine_flock_room(),
            &["localProject", &project_id.0],
        )?;
        self.hub.notify_push_sink(
            &self.workspace_id.0,
            DataPlaneRoom::FlockDoc {
                flock_doc_id: format!("{}:mf:{}", self.workspace_id.0, self.hub.machine_id().0),
            },
        );
        Ok(Some(record))
    }
}
