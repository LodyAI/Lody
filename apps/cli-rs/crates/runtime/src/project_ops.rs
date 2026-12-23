#![forbid(unsafe_code)]

use crate::DaemonDependencies;
use lody_app::{AttachedWorkspaceView, WorkspaceProjects};
use lody_ports::{
    LocalProjectId, LocalProjectRecord, LocalProjectRemovalPreflight,
    LocalProjectWorktreeCleanupItem, PortError, PortErrorKind, PortResult, PreparedProjectAdd,
    ProjectStorePort, WorkspaceId,
};
use serde_json::Value;
use std::collections::BTreeMap;
use std::io::ErrorKind;
use std::path::Path;
use std::process::{Command, Stdio};

pub(crate) fn git_host_descriptors(
    runtime: &crate::DaemonRuntime,
) -> Vec<lody_ports::GitHostInstanceDescriptor> {
    runtime
        .loro_runner
        .as_ref()
        .and_then(|r| r.data_dir())
        .map(|dir| {
            crate::app_service::git_hosts::store::GitHostStore::new(
                dir.to_path_buf(),
                std::sync::Arc::clone(&runtime.deps.clock),
            )
            .list_descriptors(false)
        })
        .unwrap_or_default()
}

/// One-time startup pass mirroring TS `upsertMachineLocalProject`: refreshes synced git
/// metadata on existing project rows for this machine, skipping unchanged rows.
pub(crate) fn refresh_workspace_project_git_metadata(
    runtime: &crate::DaemonRuntime,
    workspace_id: &WorkspaceId,
    descriptors: &[lody_ports::GitHostInstanceDescriptor],
) {
    let Ok(projects) =
        with_project_store(&runtime.deps, workspace_id, |store| store.list_projects())
    else {
        return;
    };
    let mut changed_any = false;
    for project in projects {
        if !project.root_path.exists() {
            continue;
        }
        let summary = runtime
            .deps
            .worktree
            .inspect_git_summary_with_hosts(&project.root_path, descriptors);
        if let Ok(true) = with_project_store(&runtime.deps, workspace_id, |store| {
            store.sync_project_git_summary(&project.project_id, &summary)
        }) {
            changed_any = true;
        }
    }
    if changed_any {
        runtime.notify_project_catalog_changed(workspace_id);
    }
}

pub(crate) fn refresh_local_project_git_metadata(runtime: &crate::DaemonRuntime) {
    let descriptors = git_host_descriptors(runtime);
    let mut workspace_ids = vec![WorkspaceId(LOCAL_PROJECT_WORKSPACE.to_owned())];
    for view in runtime.workspaces.read().list_views() {
        if !workspace_ids.iter().any(|w| w.0 == view.workspace_id.0) {
            workspace_ids.push(view.workspace_id);
        }
    }
    for workspace_id in workspace_ids {
        runtime
            .refreshed_project_git_workspaces
            .lock()
            .insert(workspace_id.clone());
        refresh_workspace_project_git_metadata(runtime, &workspace_id, &descriptors);
    }
}

/// Refreshes local project git metadata for a workspace once in the background when mounted.
pub(crate) fn schedule_workspace_project_git_refresh(
    runtime: &crate::DaemonRuntime,
    workspace_id: &WorkspaceId,
) {
    if runtime.root_cancel.is_cancelled() || tokio::runtime::Handle::try_current().is_err() {
        return;
    }
    if !runtime
        .refreshed_project_git_workspaces
        .lock()
        .insert(workspace_id.clone())
    {
        return;
    }
    let rt = runtime.clone();
    let ws = workspace_id.clone();
    drop(tokio::task::spawn_blocking(move || {
        let descriptors = git_host_descriptors(&rt);
        refresh_workspace_project_git_metadata(&rt, &ws, &descriptors);
    }));
}

const LOCAL_PROJECT_WORKSPACE: &str = "local";

pub(crate) fn with_project_store<T>(
    deps: &DaemonDependencies,
    workspace_id: &WorkspaceId,
    operation: impl FnOnce(&dyn ProjectStorePort) -> PortResult<T>,
) -> PortResult<T> {
    if workspace_id.0 == LOCAL_PROJECT_WORKSPACE {
        operation(deps.projects.as_ref())
    } else {
        let store = deps.projects.for_workspace(workspace_id).ok_or_else(|| {
            PortError::new(
                PortErrorKind::Unavailable,
                format!(
                    "project storage is unavailable for workspace '{}'",
                    workspace_id.0
                ),
            )
        })?;
        operation(store.as_ref())
    }
}

/// Older session hosts can supply an unscoped store. The Flock implementation
/// always provides a scoped view, including when a project is absent in that view.
pub(crate) fn get_session_project(
    deps: &DaemonDependencies,
    workspace_id: &WorkspaceId,
    project_id: &LocalProjectId,
) -> PortResult<Option<LocalProjectRecord>> {
    match deps.projects.for_workspace(workspace_id) {
        Some(store) => store.get_project(project_id),
        None => deps.projects.get_project(project_id),
    }
}

fn local_workspace() -> (WorkspaceId, String) {
    (
        WorkspaceId(LOCAL_PROJECT_WORKSPACE.to_owned()),
        "Local Workspace".to_owned(),
    )
}

enum ProjectSelection {
    Single(WorkspaceId, String),
    LocalCatalog(Vec<(WorkspaceId, String)>),
}

pub(crate) fn resolve_project_workspace(
    data_dir: Option<&Path>,
    attached: Vec<AttachedWorkspaceView>,
    requested: Option<&WorkspaceId>,
) -> PortResult<(WorkspaceId, String)> {
    match select_project_workspaces(data_dir, attached, requested)? {
        ProjectSelection::Single(id, name) => Ok((id, name)),
        // An unscoped write still targets the original local store.
        ProjectSelection::LocalCatalog(_) => Ok(local_workspace()),
    }
}

pub(crate) fn list_project_catalog(
    deps: &DaemonDependencies,
    data_dir: Option<&Path>,
    attached: Vec<AttachedWorkspaceView>,
    requested: Option<&WorkspaceId>,
) -> PortResult<Vec<WorkspaceProjects>> {
    let selection = select_project_workspaces(data_dir, attached, requested)?;
    let (scopes, group_local) = match selection {
        ProjectSelection::Single(id, name) => (vec![(id, name)], false),
        ProjectSelection::LocalCatalog(scopes) => (scopes, true),
    };
    let mut groups = Vec::new();
    for (workspace_id, workspace_name) in scopes {
        let mut projects = with_project_store(deps, &workspace_id, |store| store.list_projects())?;
        if group_local {
            if projects.is_empty() {
                continue;
            }
            projects.sort_by(|a, b| (&a.name, &a.root_path).cmp(&(&b.name, &b.root_path)));
        }
        groups.push(WorkspaceProjects {
            workspace_id,
            workspace_name,
            projects,
        });
    }
    groups.sort_by(|a, b| a.workspace_name.cmp(&b.workspace_name));
    Ok(groups)
}

fn select_project_workspaces(
    data_dir: Option<&Path>,
    attached: Vec<AttachedWorkspaceView>,
    requested: Option<&WorkspaceId>,
) -> PortResult<ProjectSelection> {
    let requested = requested.map(|id| id.0.trim());
    match requested {
        Some("") => {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "--workspace must contain a workspace ID",
            ));
        }
        Some(LOCAL_PROJECT_WORKSPACE) => {
            let (id, name) = local_workspace();
            return Ok(ProjectSelection::Single(id, name));
        }
        _ => {}
    }
    let mut active: BTreeMap<_, _> = attached
        .into_iter()
        .map(|view| {
            let id = view.workspace_id;
            let local = id.0 == LOCAL_PROJECT_WORKSPACE || id.0.starts_with("lw_");
            let name = id.0.clone();
            (id, (name, local))
        })
        .collect();
    let mut has_cloud_catalog = active.values().any(|(_, local)| !local);
    let mut catalog_has_legacy_local = false;
    if let Some(dir) = data_dir {
        let file = dir.join("workspace-catalog.json");
        match std::fs::read_to_string(&file) {
            Ok(raw) => {
                let catalog: Value = serde_json::from_str(&raw).map_err(|err| {
                    PortError::from_source(
                        PortErrorKind::Unavailable,
                        "cannot read project workspace catalog",
                        err,
                    )
                })?;
                let rows = catalog["workspaces"].as_array().ok_or_else(|| {
                    PortError::new(
                        PortErrorKind::Unavailable,
                        "project workspace catalog is missing workspaces",
                    )
                })?;
                has_cloud_catalog |= catalog
                    .pointer("/identity/userId")
                    .and_then(Value::as_str)
                    .is_some_and(|id| !id.is_empty() && !id.starts_with("local:"));
                for row in rows {
                    let Some(id) = row["workspaceId"].as_str().filter(|id| !id.is_empty()) else {
                        continue;
                    };
                    catalog_has_legacy_local |= id == LOCAL_PROJECT_WORKSPACE;
                    let local = id == LOCAL_PROJECT_WORKSPACE
                        || id.starts_with("lw_")
                        || row["slug"].as_str() == Some("local");
                    has_cloud_catalog |= !local;
                    let workspace = WorkspaceId(id.to_owned());
                    if row["state"].as_str().is_some_and(|state| state != "active") {
                        active.remove(&workspace);
                        continue;
                    }
                    // The catalog represents the mounted plaintext data plane, including
                    // storage-only CLI runs. Encrypted workspaces require a runtime mount.
                    let mode = row["contentMode"].as_str();
                    let cached_plaintext = (mode == Some("plaintext") || (local && mode.is_none()))
                        && row["genesisHash"]
                            .as_str()
                            .is_none_or(|hash| hash.trim().is_empty())
                        && ["e2eeBinding", "e2ee", "encryption"]
                            .iter()
                            .all(|key| row[*key].is_null());
                    if active.contains_key(&workspace) || cached_plaintext {
                        let name = row["name"].as_str().unwrap_or(id);
                        active.insert(workspace, (name.to_owned(), local));
                    }
                }
            }
            Err(err) if err.kind() == ErrorKind::NotFound => {}
            Err(err) => {
                return Err(PortError::from_source(
                    PortErrorKind::Unavailable,
                    "cannot open project workspace catalog",
                    err,
                ));
            }
        }
    }

    if let Some(id) = requested {
        let id = WorkspaceId(id.to_owned());
        return active
            .remove(&id)
            .map(|(name, _)| ProjectSelection::Single(id.clone(), name))
            .ok_or_else(|| {
                PortError::new(
                    PortErrorKind::NotFound,
                    format!("Workspace '{}' is not active", id.0),
                )
            });
    }

    let mut cloud = active.iter().filter(|(_, (_, local))| !local);
    match (cloud.next(), cloud.next()) {
        (Some((id, (name, _))), None) => Ok(ProjectSelection::Single(id.clone(), name.clone())),
        (Some(_), Some(_)) => Err(PortError::new(
            PortErrorKind::InvalidInput,
            "Multiple cloud workspaces are active; specify --workspace <id>",
        )),
        _ => {
            if !has_cloud_catalog && let Some(dir) = data_dir {
                has_cloud_catalog = dir.join("credentials.json").try_exists().map_err(|err| {
                    PortError::from_source(
                        PortErrorKind::Unavailable,
                        "cannot read project workspace login state",
                        err,
                    )
                })?;
            }
            if has_cloud_catalog {
                Err(PortError::new(
                    PortErrorKind::Unavailable,
                    "No cloud workspace is active",
                ))
            } else {
                // The legacy local store and each catalog-backed lw_* store have
                // separate machine Flocks. Keep their IDs even for identical paths.
                if !catalog_has_legacy_local {
                    let (id, name) = local_workspace();
                    active.insert(id, (name, true));
                }
                Ok(ProjectSelection::LocalCatalog(
                    active
                        .into_iter()
                        .map(|(id, (name, _))| (id, name))
                        .collect(),
                ))
            }
        }
    }
}

pub(crate) fn prepare_project_add(
    deps: &DaemonDependencies,
    root_path: &Path,
    inspect: bool,
) -> PortResult<PreparedProjectAdd> {
    let (local_project_id, name, canonical_root) = deps.worktree.prepare_project_root(root_path)?;
    let canonical_str = canonical_root.to_string_lossy().into_owned();
    let already_registered = match deps.projects.list_projects() {
        Ok(list) => list.iter().any(|p| {
            p.project_id == local_project_id
                || std::fs::canonicalize(&p.root_path)
                    .map(|c| c == canonical_root)
                    .unwrap_or_else(|_| p.root_path == canonical_root)
        }),
        Err(err) if err.kind == PortErrorKind::Unavailable => false,
        Err(err) => return Err(err),
    };
    let inspection = inspect.then(|| deps.worktree.probe_local_project_member(&canonical_root));
    Ok(PreparedProjectAdd {
        local_project_id,
        name,
        root_path: canonical_str,
        already_registered,
        inspection,
    })
}

pub(crate) fn delete_project(
    deps: &DaemonDependencies,
    workspace_id: &WorkspaceId,
    local_project_id: &LocalProjectId,
) -> PortResult<LocalProjectRecord> {
    match with_project_store(deps, workspace_id, |store| {
        store.delete_project(local_project_id)
    })? {
        Some(record) => Ok(record),
        None => Err(PortError::new(
            PortErrorKind::NotFound,
            format!("Local project not found: {}", local_project_id.0),
        )),
    }
}

pub(crate) fn preflight_project_removal(
    deps: &DaemonDependencies,
    workspace_id: &WorkspaceId,
    local_project_id: &LocalProjectId,
) -> PortResult<LocalProjectRemovalPreflight> {
    let Some(_project) = with_project_store(deps, workspace_id, |store| {
        store.get_project(local_project_id)
    })?
    else {
        return Err(PortError::new(
            PortErrorKind::NotFound,
            format!("Local project not found: {}", local_project_id.0),
        ));
    };

    let mut preflight = LocalProjectRemovalPreflight::default();
    let sessions = match deps.engine.list_session_metas(workspace_id) {
        Ok(list) => list,
        Err(err) if err.kind == PortErrorKind::Unavailable => Vec::new(),
        Err(err) => return Err(err),
    };

    for session in sessions {
        if session.deleted || session.local_project_id.as_ref() != Some(local_project_id) {
            continue;
        }
        let Ok(wt_path) = deps
            .worktree
            .resolve_session_worktree_path(&local_project_id.0, &session.session_id)
        else {
            continue;
        };
        if !wt_path.exists() {
            continue;
        }
        let title = session
            .title
            .clone()
            .filter(|t| !t.trim().is_empty())
            .unwrap_or_else(|| session.session_id.0.clone());
        let path_str = wt_path.to_string_lossy().into_owned();
        let output = Command::new("git")
            .args(["status", "--porcelain"])
            .current_dir(&wt_path)
            .stdin(Stdio::null())
            .stderr(Stdio::piped())
            .output();
        match output {
            Ok(out) if out.status.success() => {
                let item = LocalProjectWorktreeCleanupItem {
                    session_id: session.session_id.0,
                    title,
                    path: path_str,
                    message: None,
                };
                if out.stdout.is_empty() {
                    preflight.clean.push(item);
                } else {
                    preflight.dirty.push(item);
                }
            }
            Ok(out) => {
                let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
                preflight.failed.push(LocalProjectWorktreeCleanupItem {
                    session_id: session.session_id.0,
                    title,
                    path: path_str,
                    message: Some(if stderr.is_empty() {
                        "git status failed".to_string()
                    } else {
                        stderr
                    }),
                });
            }
            Err(err) => {
                preflight.failed.push(LocalProjectWorktreeCleanupItem {
                    session_id: session.session_id.0,
                    title,
                    path: path_str,
                    message: Some(err.to_string()),
                });
            }
        }
    }

    Ok(preflight)
}
