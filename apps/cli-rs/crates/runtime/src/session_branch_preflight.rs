//! Preflight branch validation shared by CLI/IPC `session/create` and MCP `lody_session_create`.
//!
//! Invariants:
//! - Preflight runs **before** any session metadata or inbox turn is persisted so missing base
//!   branches, conflicting `--new-branch` names, and invalid flag combinations leave zero orphans.
//! - Remote preflight fails closed on definitive verdicts (`Some(false)` for `--branch`,
//!   `Some(true)` for `--new-branch`) and fails open on `None` (offline/rate-limit/transient),
//!   deferring authoritative enforcement to worktree creation after `git fetch`.

use crate::DaemonRuntime;
use lody_app::McpStructuredError;
use lody_ports::{
    BranchProvider, LocalProjectId, PortErrorKind, PortResult, UserId, WorkspaceId,
    format_branch_already_exists_error, format_branch_not_found_error,
    validate_local_session_branch_flags,
};
use lody_telemetry::ResultObserveExt as _;
use std::path::Path;
use std::sync::Arc;

/// Validate local-project session create flags and branch existence before admitting a turn.
pub(crate) fn preflight_local_create_request(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
    local_project_id: Option<&LocalProjectId>,
    explicit_project_root: Option<&Path>,
    base_branch: Option<&str>,
    new_branch: Option<&str>,
    use_worktree: bool,
) -> PortResult<()> {
    let has_project = local_project_id.is_some() || explicit_project_root.is_some();
    let (base, validated_new) =
        validate_local_session_branch_flags(has_project, use_worktree, base_branch, new_branch)?;
    if !use_worktree && base.is_none() && validated_new.is_none() {
        return Ok(());
    }
    let root = if let Some(explicit) = explicit_project_root {
        Some(explicit.to_path_buf())
    } else if let Some(pid) = local_project_id {
        match crate::project_ops::get_session_project(&runtime.deps, workspace_id, pid) {
            Ok(opt) => opt.map(|r| r.root_path),
            Err(err) if err.kind == PortErrorKind::Unavailable => None,
            Err(err) => return Err(err),
        }
    } else {
        None
    };
    let Some(root_path) = root else {
        return Ok(());
    };
    runtime.deps.worktree.validate_local_branch_request(
        &root_path,
        base,
        validated_new.as_ref(),
        use_worktree,
    )
}

fn check_remote_branch_verdicts(
    provider: BranchProvider,
    explicit_branch: Option<&str>,
    explicit_exists: Option<bool>,
    new_branch: Option<&str>,
    new_exists: Option<bool>,
) -> Result<(), McpStructuredError> {
    if let Some(branch) = explicit_branch
        && explicit_exists == Some(false)
    {
        return Err(McpStructuredError::new(
            "BRANCH_NOT_FOUND",
            format_branch_not_found_error(provider, branch),
            false,
        ));
    }
    if let Some(nb) = new_branch
        && new_exists == Some(true)
    {
        return Err(McpStructuredError::new(
            "BRANCH_ALREADY_EXISTS",
            format_branch_already_exists_error(provider, nb),
            false,
        ));
    }
    Ok(())
}

/// Preflight-check explicit GitHub `--branch` (must exist on origin) and `--new-branch`
/// (must not already exist on origin) in a single backend authorization + HTTP client pass.
pub(crate) async fn preflight_github_branches(
    runtime: &DaemonRuntime,
    workspace: &WorkspaceId,
    requester: &UserId,
    repo_full_name: &str,
    explicit_branch: Option<&str>,
    new_branch: Option<&str>,
) -> Result<(), McpStructuredError> {
    let explicit = explicit_branch.map(str::trim).filter(|s| !s.is_empty());
    let new_br = new_branch.map(str::trim).filter(|s| !s.is_empty());
    if explicit.is_none() && new_br.is_none() {
        return Ok(());
    }
    let Some(backend) = runtime.deps.backend.clone() else {
        return Ok(());
    };

    let mut to_probe: Vec<String> = Vec::with_capacity(2);
    let explicit_idx = explicit.map(|b| {
        to_probe.push(b.to_owned());
        to_probe.len() - 1
    });
    let new_idx = new_br.map(|b| {
        to_probe.push(b.to_owned());
        to_probe.len() - 1
    });

    let ws = workspace.clone();
    let req = requester.clone();
    let repo = repo_full_name.to_owned();
    let verdicts = match tokio::task::spawn_blocking(move || {
        let refs: Vec<&str> = to_probe.iter().map(String::as_str).collect();
        backend.probe_github_branches(&ws, &req, &repo, &refs)
    })
    .await
    {
        Ok(Ok(v)) => v,
        Ok(Err(err)) => {
            Err::<(), _>(err).log_debug_if_err("session_branch_preflight.github_probe");
            return Ok(());
        }
        Err(err) => {
            Err::<(), _>(err).log_debug_if_err("session_branch_preflight.github_join");
            return Ok(());
        }
    };

    check_remote_branch_verdicts(
        BranchProvider::GitHub,
        explicit,
        explicit_idx.and_then(|i| verdicts.get(i).copied().flatten()),
        new_br,
        new_idx.and_then(|i| verdicts.get(i).copied().flatten()),
    )
}

/// Preflight-check explicit GitLab `--branch` and `--new-branch` on this machine when configured.
pub(crate) async fn preflight_gitlab_branches(
    runtime: &DaemonRuntime,
    base_url: &str,
    repo_path: &str,
    explicit_branch: Option<&str>,
    new_branch: Option<&str>,
) -> Result<(), McpStructuredError> {
    let explicit = explicit_branch.map(str::trim).filter(|s| !s.is_empty());
    let new_br = new_branch.map(str::trim).filter(|s| !s.is_empty());
    if explicit.is_none() && new_br.is_none() {
        return Ok(());
    }
    let Some(data_dir) = runtime.project_catalog_data_dir.clone() else {
        return Ok(());
    };
    let service =
        crate::app_service::git_host_service_for_dir(data_dir, Arc::clone(&runtime.deps.clock));
    let explicit_exists = match explicit {
        Some(branch) => {
            service
                .check_gitlab_branch_exists(base_url, repo_path, branch)
                .await
        }
        None => None,
    };
    let new_exists = match new_br {
        Some(nb) => {
            service
                .check_gitlab_branch_exists(base_url, repo_path, nb)
                .await
        }
        None => None,
    };
    check_remote_branch_verdicts(
        BranchProvider::GitLab,
        explicit,
        explicit_exists,
        new_br,
        new_exists,
    )
}
