#![forbid(unsafe_code)]

use crate::DaemonDependencies;
use lody_ports::{
    LocalProjectId, LocalProjectRecord, LocalProjectRemovalPreflight,
    LocalProjectWorktreeCleanupItem, PortError, PortErrorKind, PortResult, PreparedProjectAdd,
    WorkspaceId,
};
use std::path::Path;
use std::process::{Command, Stdio};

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
    local_project_id: &LocalProjectId,
) -> PortResult<LocalProjectRecord> {
    match deps.projects.delete_project(local_project_id)? {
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
    let Some(_project) = deps.projects.get_project(local_project_id)? else {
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
