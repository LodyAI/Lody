use crate::hub::LoroEngineHub;
use lody_ports::{
    DataPlaneRoom, LocalProjectGitSummary, LocalProjectId, LocalProjectRecord, PortError,
    PortErrorKind, PortResult, ProjectStorePort, WorkspaceId,
};
use loro_repo_engine::RoomKey;
use serde_json::{Map, Value, json};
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

fn set_or_remove_field(fields: &mut Map<String, Value>, key: &str, next: Option<Value>) -> bool {
    match next {
        Some(val) => {
            if fields.get(key) == Some(&val) {
                false
            } else {
                fields.insert(key.to_owned(), val);
                true
            }
        }
        None => fields.remove(key).is_some(),
    }
}

/// Applies synced git metadata onto a `localProject` Flock row using exact TS keys
/// (`git`, `githubRepoFullName`, `remoteRepo`, `defaultBranch`, `currentBranch`) without
/// touching unrelated fields. Returns `true` iff any field changed.
fn apply_git_summary_to_row(
    fields: &mut Map<String, Value>,
    summary: &LocalProjectGitSummary,
) -> bool {
    let mut changed = set_or_remove_field(fields, "git", Some(json!(summary.git)));
    if summary.git {
        changed |= set_or_remove_field(
            fields,
            "githubRepoFullName",
            summary.github_repo_full_name.as_ref().map(|v| json!(v)),
        );
        changed |= set_or_remove_field(
            fields,
            "remoteRepo",
            summary.remote_repo.as_ref().map(|v| json!(v)),
        );
        changed |= set_or_remove_field(
            fields,
            "defaultBranch",
            summary.default_branch.as_ref().map(|v| json!(v)),
        );
        changed |= set_or_remove_field(
            fields,
            "currentBranch",
            summary.current_branch.as_ref().map(|v| json!(v)),
        );
    } else {
        for key in [
            "githubRepoFullName",
            "remoteRepo",
            "defaultBranch",
            "currentBranch",
        ] {
            changed |= fields.remove(key).is_some();
        }
    }
    changed
}

impl ProjectStorePort for FlockProjectStore {
    fn for_workspace(&self, workspace_id: &WorkspaceId) -> Option<Box<dyn ProjectStorePort + '_>> {
        Some(Box::new(Self::new(
            Arc::clone(&self.hub),
            workspace_id.clone(),
        )))
    }

    fn register_project(&self, name: &str, root_path: &Path) -> PortResult<LocalProjectRecord> {
        self.register_project_with_git_summary(name, root_path, 0, None)
    }

    fn register_project_at(
        &self,
        name: &str,
        root_path: &Path,
        now_ms: u64,
    ) -> PortResult<LocalProjectRecord> {
        self.register_project_with_git_summary(name, root_path, now_ms, None)
    }

    fn register_project_with_git_summary(
        &self,
        name: &str,
        root_path: &Path,
        now_ms: u64,
        git_summary: Option<&LocalProjectGitSummary>,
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
        let existed = existing.is_some();
        let (mut record, mut value) = if let Some((record, value)) = existing {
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
        let mut changed = !existed || record.name != name;
        record.name = name.to_owned();
        // Keep existing TS metadata, while upgrading legacy Rust row keys in place.
        if let Some(fields) = value.as_object_mut() {
            changed |= fields.remove("project_id").is_some();
            changed |= fields.remove("root_path").is_some();
            if fields.get("createdAtMs").is_none() {
                fields.insert("createdAtMs".to_owned(), json!(now_ms));
                changed = true;
            }
            if let Some(summary) = git_summary {
                changed |= apply_git_summary_to_row(fields, summary);
            }
        }
        if !changed {
            return Ok(record);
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

    fn sync_project_git_summary(
        &self,
        project_id: &LocalProjectId,
        git_summary: &LocalProjectGitSummary,
    ) -> PortResult<bool> {
        let room = self.machine_flock_room();
        let Some(mut value) = self.hub.flock_get_optional(
            &self.workspace_id,
            &room,
            &["localProject", &project_id.0],
        )?
        else {
            return Ok(false);
        };
        let Some(fields) = value.as_object_mut() else {
            return Ok(false);
        };
        if !apply_git_summary_to_row(fields, git_summary) {
            return Ok(false);
        }
        self.hub.flock_put(
            &self.workspace_id,
            &room,
            &["localProject", &project_id.0],
            &value,
        )?;
        self.hub.notify_push_sink(
            &self.workspace_id.0,
            DataPlaneRoom::FlockDoc {
                flock_doc_id: format!("{}:mf:{}", self.workspace_id.0, self.hub.machine_id().0),
            },
        );
        Ok(true)
    }

    fn rename_project(
        &self,
        project_id: &LocalProjectId,
        name: &str,
    ) -> PortResult<Option<LocalProjectRecord>> {
        let name = name.trim();
        if name.is_empty() {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "project name cannot be blank",
            ));
        }
        let room = self.machine_flock_room();
        let key = ["localProject", project_id.0.as_str()];
        let Some(mut value) = self
            .hub
            .flock_get_optional(&self.workspace_id, &room, &key)?
        else {
            return Ok(None);
        };
        value["name"] = json!(name);
        let record = serde_json::from_value::<LocalProjectRecord>(value.clone())
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
        self.hub
            .flock_put(&self.workspace_id, &room, &key, &value)?;
        self.hub.notify_push_sink(
            &self.workspace_id.0,
            DataPlaneRoom::FlockDoc {
                flock_doc_id: format!("{}:mf:{}", self.workspace_id.0, self.hub.machine_id().0),
            },
        );
        Ok(Some(record))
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
        // Listing must not create the storage of a workspace that has none: the daemon lists the
        // `local` catalog at startup even when it only serves cloud workspaces.
        if !self.hub.has_namespace_loaded_or_on_disk(&self.workspace_id) {
            return Ok(Vec::new());
        }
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

#[cfg(test)]
mod tests {
    use super::*;
    use lody_ports::{MachineId, RemoteRepoRef};

    #[test]
    fn stores_synced_git_fields_refreshes_on_readd_and_skips_noop_writes() {
        let hub = LoroEngineHub::in_memory(MachineId("m_proj".into()));
        let ws = WorkspaceId("ws_proj".into());
        let store = FlockProjectStore::new(Arc::clone(&hub), ws.clone());
        let room = store.machine_flock_room();

        let gh_summary = LocalProjectGitSummary {
            git: true,
            current_branch: Some("feat".into()),
            default_branch: Some("main".into()),
            github_repo_full_name: Some("LodyAI/Lody".into()),
            remote_repo: Some(RemoteRepoRef {
                provider: "github".into(),
                base_url: "https://github.com".into(),
                repo_path: "LodyAI/Lody".into(),
            }),
            unmatched_remote_host: Some("https://ignored.example.com".into()),
        };
        let gh = store
            .register_project_with_git_summary(
                "gh",
                Path::new("/tmp/gh-repo"),
                100,
                Some(&gh_summary),
            )
            .unwrap();
        let gh_row = hub
            .flock_get_optional(&ws, &room, &["localProject", &gh.project_id.0])
            .unwrap()
            .unwrap();
        assert_eq!(gh_row["git"], json!(true));
        assert_eq!(gh_row["githubRepoFullName"], json!("LodyAI/Lody"));
        assert_eq!(
            gh_row["remoteRepo"],
            json!({ "provider": "github", "baseUrl": "https://github.com", "repoPath": "LodyAI/Lody" })
        );
        assert_eq!(gh_row["defaultBranch"], json!("main"));
        assert_eq!(gh_row["currentBranch"], json!("feat"));
        assert!(gh_row.get("unmatchedRemoteHost").is_none());

        // Preserve unrelated row metadata (e.g. annotations) when refreshing GitLab fields.
        let mut with_extra = gh_row.clone();
        with_extra["annotations"] = json!({ "pinned": true });
        hub.flock_put(&ws, &room, &["localProject", &gh.project_id.0], &with_extra)
            .unwrap();
        let gl_summary = LocalProjectGitSummary {
            git: true,
            current_branch: Some("dev".into()),
            default_branch: Some("main".into()),
            github_repo_full_name: None,
            remote_repo: Some(RemoteRepoRef {
                provider: "gitlab".into(),
                base_url: "https://git.corp.internal/gitlab".into(),
                repo_path: "team/sub/app".into(),
            }),
            unmatched_remote_host: None,
        };
        // Re-adding with the exact same name still refreshes synced git metadata.
        store
            .register_project_with_git_summary(
                "gh",
                Path::new("/tmp/gh-repo"),
                200,
                Some(&gl_summary),
            )
            .unwrap();
        let updated = hub
            .flock_get_optional(&ws, &room, &["localProject", &gh.project_id.0])
            .unwrap()
            .unwrap();
        assert_eq!(updated["annotations"], json!({ "pinned": true }));
        assert_eq!(updated["createdAtMs"], json!(100));
        assert!(updated.get("githubRepoFullName").is_none());
        assert_eq!(
            updated["remoteRepo"],
            json!({ "provider": "gitlab", "baseUrl": "https://git.corp.internal/gitlab", "repoPath": "team/sub/app" })
        );
        assert_eq!(updated["currentBranch"], json!("dev"));

        // Second refresh with identical summary performs zero writes/notifications.
        use std::sync::atomic::{AtomicUsize, Ordering};
        struct CountingSink(Arc<AtomicUsize>);
        impl lody_ports::DataPlanePushSink for CountingSink {
            fn notify_room_updated(&self, _: &str, _: DataPlaneRoom) {
                self.0.fetch_add(1, Ordering::SeqCst);
            }
            fn push_session_presence(&self, _: &str, _: &str, _: Option<Value>) {}
        }
        let pushes = Arc::new(AtomicUsize::new(0));
        hub.set_push_sink(Arc::new(CountingSink(Arc::clone(&pushes))));
        assert!(
            !store
                .sync_project_git_summary(&gh.project_id, &gl_summary)
                .unwrap()
        );
        assert_eq!(pushes.load(Ordering::SeqCst), 0);

        // Changing a branch writes and emits a single push notification.
        let mut moved = gl_summary.clone();
        moved.current_branch = Some("release".into());
        assert!(
            store
                .sync_project_git_summary(&gh.project_id, &moved)
                .unwrap()
        );
        assert_eq!(pushes.load(Ordering::SeqCst), 1);
    }
}
