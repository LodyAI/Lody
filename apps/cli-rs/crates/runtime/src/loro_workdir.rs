use crate::DaemonDependencies;
use crate::kernel_action_exec::SessionSlot;
use crate::session_history_sink::{
    LoroHistorySink, SessionHistorySink, build_loro_adapter_fingerprint,
    fail_loro_agent_config_resolution, finish_loro_simple_failure,
    resolve_loro_turn_config_with_profile,
};
use crate::worktree_setup::{
    ProjectGroupSetupPlan, SessionWorktree, SetupOutcome, fail_worktree_setup,
    set_up_project_group_worktrees, set_up_session_worktree,
};
use lody_ports::{
    AgentConfigRecord, ClockPort, DataPlaneSyncPort, ErrorCode, LocalProjectId,
    LoroMetaSessionInfo, LoroPendingUserTurn, PortError, PortResult, SessionId, WorkspaceId,
    WorktreeLease,
};
use lody_telemetry::ResultObserveExt as _;
use parking_lot::Mutex;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio_util::sync::CancellationToken;

#[derive(Debug, Clone)]
pub(crate) struct ResolvedLoroWorkdir {
    pub cwd: PathBuf,
    pub worktree_lease: Option<WorktreeLease>,
    pub persist_is_worktree: bool,
    pub persist_branch_name: Option<String>,
    pub persist_base_branch: Option<String>,
    pub gitlab_config_entries: Vec<(String, String)>,
    pub session_worktree: Option<SessionWorktree>,
    pub project_group_setup: Option<ProjectGroupSetupPlan>,
}

fn sanitize_safe_id_segment(raw: &str, label: &str) -> PortResult<String> {
    if raw.is_empty()
        || raw.trim() != raw
        || raw == "."
        || raw == ".."
        || raw.contains(['/', '\\', '\0'])
        || raw.contains("..")
    {
        return Err(PortError::with_code(
            ErrorCode::WorkdirUnavailable,
            format!("Invalid {label} for working directory: '{raw}'"),
        ));
    }
    Ok(raw.to_string())
}

pub(crate) fn ts_local_repo_keys(root: &Path) -> Vec<String> {
    let mut keys = Vec::new();
    let push_key = |keys: &mut Vec<String>, candidate: &Path| {
        let raw = candidate.to_string_lossy();
        let trimmed = raw.trim_end_matches('/');
        let normalized = if trimmed.is_empty() && raw.starts_with('/') {
            "/"
        } else {
            trimmed
        };
        let digest = Sha256::digest(normalized.as_bytes());
        let short = &hex::encode(digest)[..12];
        let key = format!("local---{short}");
        if !keys.contains(&key) {
            keys.push(key);
        }
    };
    push_key(&mut keys, root);
    if let Ok(canonical) = std::fs::canonicalize(root) {
        push_key(&mut keys, &canonical);
    }
    keys
}

async fn resolve_local_project_root_for_meta(
    deps: &Arc<DaemonDependencies>,
    data_plane: &Arc<dyn DataPlaneSyncPort>,
    workspace_id: &WorkspaceId,
    meta: &LoroMetaSessionInfo,
) -> PortResult<Option<PathBuf>> {
    if let Some(pid) = &meta.local_project_id {
        let dp = Arc::clone(data_plane);
        let ws = workspace_id.clone();
        let mid = deps.machine_id.0.clone();
        let pid_owned = pid.clone();
        if let Ok(Ok(Some(root))) =
            tokio::task::spawn_blocking(move || dp.read_local_project_root(&ws, &mid, &pid_owned))
                .await
        {
            return Ok(Some(root));
        }
        let deps_clone = Arc::clone(deps);
        let ws_clone = workspace_id.clone();
        let project_id = LocalProjectId(pid.clone());
        if let Ok(Ok(Some(rec))) = tokio::task::spawn_blocking(move || {
            crate::project_ops::get_session_project(&deps_clone, &ws_clone, &project_id)
        })
        .await
        {
            return Ok(Some(rec.root_path));
        }
        if let Some(path_str) = &meta.local_project_path {
            return Ok(Some(PathBuf::from(path_str)));
        }
        return Err(PortError::with_code(
            ErrorCode::WorkdirUnavailable,
            format!("Local project '{pid}' directory could not be resolved"),
        ));
    }
    if let Some(path_str) = &meta.local_project_path {
        return Ok(Some(PathBuf::from(path_str)));
    }
    if meta.project_kind.as_deref() == Some("local") {
        return Err(PortError::with_code(
            ErrorCode::WorkdirUnavailable,
            format!(
                "Session '{}' specifies a local project without a project ID or path",
                meta.session_id
            ),
        ));
    }
    Ok(None)
}

fn resolved_lease(
    meta: &LoroMetaSessionInfo,
    lease: WorktreeLease,
    existed: bool,
) -> ResolvedLoroWorkdir {
    let persist_is_worktree = !meta.is_worktree;
    let persist_branch_name = meta
        .branch_name
        .is_none()
        .then(|| lease.branch_name.clone());
    let persist_base_branch = meta
        .base_branch
        .is_none()
        .then(|| lease.base_branch.clone())
        .flatten();
    let cwd = lease.worktree_path.clone();
    let session_worktree = Some(SessionWorktree {
        owner: meta.clone(),
        branch: lease.branch_name.clone(),
        existed,
    });
    ResolvedLoroWorkdir {
        cwd,
        worktree_lease: Some(lease),
        persist_is_worktree,
        persist_branch_name,
        persist_base_branch,
        gitlab_config_entries: Vec::new(),
        session_worktree,
        project_group_setup: None,
    }
}

pub(crate) async fn authorize_github_checkout(
    deps: &DaemonDependencies,
    workspace_id: &WorkspaceId,
    meta: &LoroMetaSessionInfo,
    repo: &str,
) -> PortResult<Option<lody_ports::backend::GithubReadCredential>> {
    let backend = deps
        .backend
        .clone()
        .ok_or_else(|| PortError::capability_unavailable("githubRepositoryCatalog"))?;
    let owner = meta
        .owner_user_id
        .clone()
        .filter(|id| !id.trim().is_empty())
        .ok_or_else(|| {
            PortError::with_code(
                ErrorCode::WorkdirUnavailable,
                "Missing GitHub session owner",
            )
        })?;
    let ws = workspace_id.clone();
    let name = repo.to_owned();
    tokio::task::spawn_blocking(move || {
        backend.authorize_github_checkout(&ws, &lody_ports::UserId(owner), &name)
    })
    .await
    .map_err(|_| {
        PortError::with_code(ErrorCode::WorkdirUnavailable, "GitHub catalog task failed")
    })?
}

pub(crate) fn github_checkout_environment(
    credential: &lody_ports::backend::GithubReadCredential,
) -> BTreeMap<String, String> {
    use base64::Engine as _;
    let value = base64::engine::general_purpose::STANDARD
        .encode(format!("x-access-token:{}", credential.token));
    lody_env::github_checkout_env(
        &credential.repository.to_ascii_lowercase(),
        format!("Authorization: Basic {value}"),
    )
}

pub(crate) struct GithubWorktreeRequest<'a> {
    pub(crate) session: SessionId,
    pub(crate) repo: &'a str,
    pub(crate) branch: Option<&'a str>,
    pub(crate) restore: Option<&'a str>,
    pub(crate) credential: Option<lody_ports::backend::GithubReadCredential>,
    pub(crate) local_fork_source: Option<&'a str>,
    pub(crate) new_branch: Option<&'a str>,
}

/// Admission is checked on the execution machine before the first fetch.
/// Both read-only lookups and resuming a checkout must work without GitHub.
pub(crate) async fn prepare_github_worktree(
    port: Arc<dyn lody_ports::WorktreePort>,
    req: GithubWorktreeRequest<'_>,
) -> PortResult<WorktreeLease> {
    let GithubWorktreeRequest {
        session,
        repo,
        branch,
        restore,
        credential,
        local_fork_source,
        new_branch,
    } = req;
    let id = LocalProjectId(github_cache_key(repo)?);
    if let Some(c) = &credential
        && !c.repository.eq_ignore_ascii_case(repo)
    {
        return Err(PortError::with_code(
            ErrorCode::WorkdirUnavailable,
            "GitHub credential repository mismatch",
        ));
    }
    let wt = port.resolve_session_worktree_path(&id.0, &session)?;
    let bare = wt
        .parent()
        .and_then(Path::parent)
        .ok_or_else(|| {
            PortError::with_code(
                ErrorCode::WorkdirUnavailable,
                "Invalid managed worktree path",
            )
        })?
        .join("bare.git");
    let base = branch.filter(|b| *b != "HEAD").map(str::to_owned);
    let saved = restore.map(str::to_owned);
    let fork_source = local_fork_source.map(str::to_owned);
    let validated_new = new_branch
        .map(lody_ports::GitBranchName::parse)
        .transpose()?;
    let repo_owned = repo.to_ascii_lowercase();
    tokio::task::spawn_blocking(move || {
        let mode = lody_ports::WorktreeBranchMode::from_parts(
            base.as_deref(),
            saved.as_deref(),
            validated_new.as_ref(),
        );
        if let Some(c) = credential {
            let repository = c.repository.to_ascii_lowercase();
            let environment = github_checkout_environment(&c);
            let checkout = lody_ports::execution::GithubCheckout {
                repository,
                environment,
                local_fork_source: fork_source,
            };
            return port.checkout_private_github(checkout, &session, mode);
        }
        if fork_source.is_some() {
            let checkout = lody_ports::execution::GithubCheckout {
                repository: repo_owned,
                environment: lody_env::github_isolated_env(),
                local_fork_source: fork_source,
            };
            return port.checkout_private_github(checkout, &session, mode);
        }
        port.acquire_worktree_with_mode(&id, &bare, &session, mode)
    })
    .await
    .map_err(|_| {
        PortError::with_code(ErrorCode::WorkdirUnavailable, "GitHub worktree task failed")
    })?
}

fn github_cache_key(repo: &str) -> PortResult<String> {
    if !lody_ports::backend::GithubRepository::valid_full_name(repo) {
        return Err(PortError::with_code(
            ErrorCode::WorkdirUnavailable,
            "Invalid GitHub repository name",
        ));
    }
    Ok(format!(
        "github---{}",
        repo.to_ascii_lowercase().replace('/', "---")
    ))
}

pub(crate) async fn resolve_loro_session_workdir(
    deps: &Arc<DaemonDependencies>,
    data_plane: &Arc<dyn DataPlaneSyncPort>,
    data_dir: Option<&Path>,
    workspace_id: &WorkspaceId,
    meta: &LoroMetaSessionInfo,
    create_worktree_if_missing: bool,
) -> PortResult<ResolvedLoroWorkdir> {
    let mut visited = BTreeSet::new();
    resolve_loro_session_workdir_inner(
        deps,
        data_plane,
        data_dir,
        workspace_id,
        meta,
        create_worktree_if_missing,
        &mut visited,
    )
    .await
}

async fn resolve_loro_session_workdir_inner(
    deps: &Arc<DaemonDependencies>,
    data_plane: &Arc<dyn DataPlaneSyncPort>,
    data_dir: Option<&Path>,
    workspace_id: &WorkspaceId,
    meta: &LoroMetaSessionInfo,
    create_worktree_if_missing: bool,
    visited: &mut BTreeSet<String>,
) -> PortResult<ResolvedLoroWorkdir> {
    if meta.is_deleted {
        return Err(PortError::with_code(
            ErrorCode::SessionDeleted,
            format!("Session '{}' has been deleted", meta.session_id),
        ));
    }
    if meta.is_archived {
        return Err(PortError::with_code(
            ErrorCode::SessionArchived,
            format!("Session '{}' is archived", meta.session_id),
        ));
    }
    if !meta.machine_id.is_empty() && meta.machine_id != deps.machine_id.0 {
        return Err(PortError::with_code(
            ErrorCode::MachineIdMismatch,
            format!(
                "Session '{}' belongs to machine '{}' (expected '{}')",
                meta.session_id, meta.machine_id, deps.machine_id.0
            ),
        ));
    }
    if !visited.insert(meta.session_id.clone()) {
        return Err(PortError::with_code(
            ErrorCode::SessionParentCycle,
            format!("Parent session cycle detected at '{}'", meta.session_id),
        ));
    }
    if let Some(parent_sid) = &meta.parent_session_id {
        if visited.contains(parent_sid) {
            return Err(PortError::with_code(
                ErrorCode::SessionParentCycle,
                format!(
                    "Parent session cycle detected between '{}' and '{parent_sid}'",
                    meta.session_id
                ),
            ));
        }
        let dp = Arc::clone(data_plane);
        let ws = workspace_id.clone();
        let psid = parent_sid.clone();
        let parent_meta =
            tokio::task::spawn_blocking(move || dp.read_session_meta_entry(&ws, &psid))
                .await
                .map_err(|err| {
                    PortError::with_code(
                        ErrorCode::WorkdirUnavailable,
                        format!("Failed to read parent session '{parent_sid}': {err}"),
                    )
                })?
                .map_err(|err| {
                    PortError::with_code(
                        ErrorCode::WorkdirUnavailable,
                        format!("Failed to read parent session '{parent_sid}': {err}"),
                    )
                })?
                .ok_or_else(|| {
                    PortError::with_code(
                        ErrorCode::WorkdirUnavailable,
                        format!("Parent session '{parent_sid}' was not found"),
                    )
                })?;
        let mut resolved = Box::pin(resolve_loro_session_workdir_inner(
            deps,
            data_plane,
            data_dir,
            workspace_id,
            &parent_meta,
            create_worktree_if_missing,
            visited,
        ))
        .await?;
        // Child sessions inherit the parent's working directory (creating the
        // parent's worktree if missing) without owning the parent's worktree
        // lease or copying the parent's `isWorktree` / `branchName` into meta.
        resolved.worktree_lease = None;
        resolved.persist_is_worktree = false;
        resolved.persist_branch_name = None;
        resolved.persist_base_branch = None;
        return Ok(resolved);
    }

    if let Some(group) = crate::project_group::resolve_project_group_workdir(
        deps,
        data_plane,
        workspace_id,
        meta,
        create_worktree_if_missing,
    )
    .await?
    {
        // The group records its own branches and bases per member.
        return Ok(ResolvedLoroWorkdir {
            cwd: group.cwd,
            worktree_lease: None,
            persist_is_worktree: false,
            persist_branch_name: None,
            persist_base_branch: None,
            gitlab_config_entries: Vec::new(),
            session_worktree: None,
            project_group_setup: group.setup,
        });
    }

    let wants_worktree = meta.use_worktree || meta.is_worktree;
    let sid = SessionId(meta.session_id.clone());
    if let Some(project_root) =
        resolve_local_project_root_for_meta(deps, data_plane, workspace_id, meta).await?
    {
        if !project_root.is_dir() {
            return Err(PortError::with_code(
                ErrorCode::WorkdirUnavailable,
                format!(
                    "Local project directory is unavailable: {}",
                    project_root.display()
                ),
            ));
        }
        if !wants_worktree {
            let mut persist_branch_name = None;
            if create_worktree_if_missing
                && meta.acp_session_id.is_none()
                && meta.branch_name.is_none()
            {
                let validated_new = meta
                    .project_new_branch
                    .as_deref()
                    .map(lody_ports::GitBranchName::parse)
                    .transpose()?;
                let base_c = meta.project_branch.clone();
                if validated_new.is_some() || base_c.is_some() {
                    let wt_port = Arc::clone(&deps.worktree);
                    let root_c = project_root.clone();
                    let outcome = tokio::task::spawn_blocking(move || {
                        let target = if let Some(ref name) = validated_new {
                            lody_ports::DirectCheckoutTarget::NewBranch {
                                name,
                                base: base_c.as_deref(),
                            }
                        } else {
                            lody_ports::DirectCheckoutTarget::Existing(
                                base_c.as_deref().unwrap_or_default(),
                            )
                        };
                        wt_port.checkout_local_branch(&root_c, target)
                    })
                    .await
                    .map_err(|err| {
                        PortError::with_code(
                            ErrorCode::WorkdirUnavailable,
                            format!("Branch checkout task failed: {err}"),
                        )
                    })?;
                    if !outcome.success {
                        return Err(PortError::with_code(
                            ErrorCode::WorkdirUnavailable,
                            outcome
                                .error
                                .unwrap_or_else(|| "Failed to checkout branch".into()),
                        ));
                    }
                    persist_branch_name = outcome.current_branch;
                }
            }
            return Ok(ResolvedLoroWorkdir {
                cwd: project_root,
                worktree_lease: None,
                persist_is_worktree: false,
                persist_branch_name,
                persist_base_branch: None,
                gitlab_config_entries: Vec::new(),
                session_worktree: None,
                project_group_setup: None,
            });
        }
        for ts_key in ts_local_repo_keys(&project_root) {
            if let Ok(ts_wt) = deps.worktree.resolve_session_worktree_path(&ts_key, &sid)
                && ts_wt.is_dir()
            {
                return Ok(ResolvedLoroWorkdir {
                    cwd: ts_wt,
                    worktree_lease: None,
                    persist_is_worktree: !meta.is_worktree,
                    persist_branch_name: None,
                    persist_base_branch: None,
                    gitlab_config_entries: Vec::new(),
                    session_worktree: Some(SessionWorktree {
                        owner: meta.clone(),
                        branch: meta.branch_name.clone().unwrap_or_default(),
                        existed: true,
                    }),
                    project_group_setup: None,
                });
            }
        }
        let pid_for_wt = match &meta.local_project_id {
            Some(pid) => LocalProjectId(sanitize_safe_id_segment(pid, "local_project_id")?),
            None => {
                let derived = ts_local_repo_keys(&project_root)
                    .into_iter()
                    .next()
                    .ok_or_else(|| {
                        PortError::with_code(
                            ErrorCode::WorkdirUnavailable,
                            "Failed to derive worktree project identifier",
                        )
                    })?;
                LocalProjectId(derived)
            }
        };
        if !deps.worktree.supports_git_worktree() {
            return Err(PortError::with_code(
                ErrorCode::WorkdirUnavailable,
                format!(
                    "Git worktree support is unavailable for session '{}'",
                    meta.session_id
                ),
            ));
        }
        if !create_worktree_if_missing {
            let existing_wt = deps
                .worktree
                .resolve_session_worktree_path(&pid_for_wt.0, &sid)
                .map_err(|err| {
                    PortError::with_code(ErrorCode::WorkdirUnavailable, err.to_string())
                })?;
            if existing_wt.is_dir() {
                return Ok(ResolvedLoroWorkdir {
                    cwd: existing_wt,
                    worktree_lease: None,
                    persist_is_worktree: false,
                    persist_branch_name: None,
                    persist_base_branch: None,
                    gitlab_config_entries: Vec::new(),
                    session_worktree: None,
                    project_group_setup: None,
                });
            }
            return Err(PortError::with_code(
                ErrorCode::WorkdirUnavailable,
                format!(
                    "Session worktree directory does not exist: {}",
                    existing_wt.display()
                ),
            ));
        }
        let existed = deps
            .worktree
            .resolve_session_worktree_path(&pid_for_wt.0, &sid)
            .is_ok_and(|path| path.is_dir());
        let wt_port = Arc::clone(&deps.worktree);
        let requested_base = meta
            .project_branch
            .as_deref()
            .or(meta.base_branch.as_deref())
            .map(ToOwned::to_owned);
        let root_for_wt = project_root.clone();
        let sid_for_wt = sid.clone();
        let restore_branch_name = meta.branch_name.clone();
        let validated_new = meta
            .project_new_branch
            .as_deref()
            .map(lody_ports::GitBranchName::parse)
            .transpose()?;
        let lease = tokio::task::spawn_blocking(move || {
            wt_port.acquire_worktree_with_mode(
                &pid_for_wt,
                &root_for_wt,
                &sid_for_wt,
                lody_ports::WorktreeBranchMode::from_parts(
                    requested_base.as_deref(),
                    restore_branch_name.as_deref(),
                    validated_new.as_ref(),
                ),
            )
        })
        .await
        .map_err(|err| {
            PortError::with_code(
                ErrorCode::WorkdirUnavailable,
                format!("Worktree task failed: {err}"),
            )
        })?
        .map_err(|err| PortError::with_code(ErrorCode::WorkdirUnavailable, err.to_string()))?;

        for ts_key in ts_local_repo_keys(&project_root) {
            if let Ok(ts_wt) = deps.worktree.resolve_session_worktree_path(&ts_key, &sid) {
                deps.worktree
                    .adopt_held_local_files(&lease.worktree_path, &ts_wt)
                    .log_debug_if_err("loro_workdir.adopt_ts_held_local_files");
            }
        }

        return Ok(resolved_lease(meta, lease, existed));
    }

    if let Some(repo) = &meta.repo_full_name {
        let repo_key = github_cache_key(repo)?;
        let wt = deps
            .worktree
            .resolve_session_worktree_path(&repo_key, &sid)
            .map_err(|err| PortError::with_code(ErrorCode::WorkdirUnavailable, err.to_string()))?;
        if create_worktree_if_missing {
            let existed = wt.is_dir();
            let credential = if existed {
                None
            } else {
                authorize_github_checkout(deps, workspace_id, meta, repo).await?
            };
            let lease = prepare_github_worktree(
                Arc::clone(&deps.worktree),
                GithubWorktreeRequest {
                    session: sid,
                    repo,
                    branch: meta
                        .project_branch
                        .as_deref()
                        .or(meta.base_branch.as_deref()),
                    restore: meta.branch_name.as_deref(),
                    credential,
                    local_fork_source: None,
                    new_branch: meta.project_new_branch.as_deref(),
                },
            )
            .await
            .map_err(|err| PortError::with_code(ErrorCode::WorkdirUnavailable, err.message()))?;
            return Ok(resolved_lease(meta, lease, existed));
        }
        if wt.is_dir() {
            return Ok(ResolvedLoroWorkdir {
                cwd: wt,
                worktree_lease: None,
                persist_is_worktree: false,
                persist_branch_name: None,
                persist_base_branch: None,
                gitlab_config_entries: Vec::new(),
                session_worktree: None,
                project_group_setup: None,
            });
        }
        return Err(PortError::with_code(
            ErrorCode::WorkdirUnavailable,
            format!(
                "GitHub worktree directory does not exist for '{}': {}",
                meta.session_id,
                wt.display()
            ),
        ));
    }
    if meta.project_kind.as_deref() == Some("gitlab") {
        let (Some(base_url), Some(repo_path)) = (
            meta.gitlab_base_url.as_deref(),
            meta.gitlab_repo_path.as_deref(),
        ) else {
            return Err(PortError::with_code(
                ErrorCode::WorkdirUnavailable,
                format!(
                    "GitLab session '{}' is missing remoteRepo baseUrl or repoPath",
                    meta.session_id
                ),
            ));
        };
        let git_host_dir = data_dir.map(Path::to_path_buf).ok_or_else(|| {
            PortError::with_code(
                ErrorCode::WorkdirUnavailable,
                "GitLab host configuration unavailable",
            )
        })?;
        let service =
            crate::app_service::git_host_service_for_dir(git_host_dir, Arc::clone(&deps.clock));
        let transport = service
            .resolve_gitlab_git_transport(base_url, repo_path)
            .await
            .map_err(|err| PortError::with_code(ErrorCode::WorkdirUnavailable, err))?;
        let wt = deps
            .worktree
            .resolve_session_worktree_path(&transport.repo_id, &sid)
            .map_err(|err| PortError::with_code(ErrorCode::WorkdirUnavailable, err.to_string()))?;
        if create_worktree_if_missing {
            let checkout = lody_ports::execution::GitLabCheckout {
                repo_id: transport.repo_id,
                clone_url: transport.clone_url,
                environment: lody_env::gitlab_checkout_env(&transport.config_entries),
                local_fork_source: None,
            };
            let wt_port = Arc::clone(&deps.worktree);
            let base = meta
                .project_branch
                .as_deref()
                .or(meta.base_branch.as_deref())
                .filter(|b| *b != "HEAD")
                .map(str::to_owned);
            let restore = meta.branch_name.clone();
            let validated_new = meta
                .project_new_branch
                .as_deref()
                .map(lody_ports::GitBranchName::parse)
                .transpose()?;
            let sid_for_wt = sid.clone();
            let lease = tokio::task::spawn_blocking(move || {
                wt_port.checkout_gitlab(
                    checkout,
                    &sid_for_wt,
                    lody_ports::WorktreeBranchMode::from_parts(
                        base.as_deref(),
                        restore.as_deref(),
                        validated_new.as_ref(),
                    ),
                )
            })
            .await
            .map_err(|_| {
                PortError::with_code(ErrorCode::WorkdirUnavailable, "GitLab worktree task failed")
            })?
            .map_err(|err| PortError::with_code(ErrorCode::WorkdirUnavailable, err.message()))?;
            let mut out = resolved_lease(meta, lease, true);
            out.gitlab_config_entries = transport.config_entries;
            return Ok(out);
        }
        if wt.is_dir() {
            return Ok(ResolvedLoroWorkdir {
                cwd: wt,
                worktree_lease: None,
                persist_is_worktree: false,
                persist_branch_name: None,
                persist_base_branch: None,
                gitlab_config_entries: transport.config_entries,
                session_worktree: None,
                project_group_setup: None,
            });
        }
        return Err(PortError::with_code(
            ErrorCode::WorkdirUnavailable,
            format!(
                "GitLab worktree directory does not exist for '{}': {}",
                meta.session_id,
                wt.display()
            ),
        ));
    }
    if let Some(kind) = &meta.project_kind {
        return Err(PortError::with_code(
            ErrorCode::WorkdirUnavailable,
            format!(
                "Unsupported project kind '{kind}' for session '{}'",
                meta.session_id
            ),
        ));
    }
    if wants_worktree {
        return Err(PortError::with_code(
            ErrorCode::WorkdirUnavailable,
            format!(
                "Worktree requested for session '{}' without a project directory",
                meta.session_id
            ),
        ));
    }

    if let Some(dir) = data_dir {
        let safe_sid = sanitize_safe_id_segment(&meta.session_id, "session_id")?;
        let chat_dir = dir.join("chats").join(safe_sid);
        std::fs::create_dir_all(&chat_dir).map_err(|err| {
            PortError::with_code(
                ErrorCode::WorkdirUnavailable,
                format!(
                    "Failed to create chat directory {}: {err}",
                    chat_dir.display()
                ),
            )
        })?;
        return Ok(ResolvedLoroWorkdir {
            cwd: chat_dir,
            worktree_lease: None,
            persist_is_worktree: false,
            persist_branch_name: None,
            persist_base_branch: None,
            gitlab_config_entries: Vec::new(),
            session_worktree: None,
            project_group_setup: None,
        });
    }

    if !deps.default_cwd.is_dir() {
        return Err(PortError::with_code(
            ErrorCode::WorkdirUnavailable,
            format!(
                "Default working directory does not exist: {}",
                deps.default_cwd.display()
            ),
        ));
    }
    Ok(ResolvedLoroWorkdir {
        cwd: deps.default_cwd.clone(),
        worktree_lease: None,
        persist_is_worktree: false,
        persist_branch_name: None,
        persist_base_branch: None,
        gitlab_config_entries: Vec::new(),
        session_worktree: None,
        project_group_setup: None,
    })
}

pub(crate) async fn fail_loro_workdir_resolution(
    sink: &LoroHistorySink,
    clock: &Arc<dyn ClockPort>,
    slot: &Arc<Mutex<SessionSlot>>,
    turn_id: &str,
    assistant_id: &str,
    error: &PortError,
) {
    let message = format!(
        "Working directory could not be resolved; this turn was not started. {}",
        error.message()
    );
    lody_telemetry::tracing::warn!(
        turn_id,
        error_code = error.code().as_str(),
        error = %error.message(),
        "refusing to start a session with unresolvable working directory"
    );
    // Persist the durable chat_failed notice before stamping failed/idle state so
    // history readers observing the settled turn never miss the explanation.
    sink.record_chat_failed_notice(
        turn_id,
        assistant_id,
        &format!("workdir-resolution-failed-{turn_id}"),
        "workdir_resolution_failed",
        &message,
        None,
    )
    .await;
    finish_loro_simple_failure(sink, clock, turn_id, assistant_id, &message).await;
    slot.lock().resolve_cancel_waiters();
}

#[allow(clippy::too_many_arguments)]
#[cfg(test)]
pub(crate) async fn prepare_loro_session_workdir_for_start(
    deps: &Arc<DaemonDependencies>,
    data_plane: &Arc<dyn DataPlaneSyncPort>,
    data_dir: Option<&Path>,
    workspace_id: &WorkspaceId,
    meta: &LoroMetaSessionInfo,
    turn_id: &str,
    assistant_id: &str,
    sink: &LoroHistorySink,
    slot: &Arc<Mutex<SessionSlot>>,
) -> Option<PathBuf> {
    prepare_loro_session_workdir_for_start_result(
        deps,
        data_plane,
        data_dir,
        workspace_id,
        meta,
        turn_id,
        assistant_id,
        sink,
        slot,
        &CancellationToken::new(),
    )
    .await
    .map(|(cwd, _)| cwd)
    .ok()
}

#[allow(clippy::too_many_arguments)]
async fn prepare_loro_session_workdir_for_start_result(
    deps: &Arc<DaemonDependencies>,
    data_plane: &Arc<dyn DataPlaneSyncPort>,
    data_dir: Option<&Path>,
    workspace_id: &WorkspaceId,
    meta: &LoroMetaSessionInfo,
    turn_id: &str,
    assistant_id: &str,
    sink: &LoroHistorySink,
    slot: &Arc<Mutex<SessionSlot>>,
    shutdown: &CancellationToken,
) -> Result<(PathBuf, Vec<(String, String)>), String> {
    let resolved =
        match resolve_loro_session_workdir(deps, data_plane, data_dir, workspace_id, meta, true)
            .await
        {
            Ok(res) => res,
            Err(err) => {
                fail_loro_workdir_resolution(sink, &deps.clock, slot, turn_id, assistant_id, &err)
                    .await;
                return Err(err.message().to_string());
            }
        };

    let mut meta_updates = BTreeMap::new();
    if resolved.persist_is_worktree {
        meta_updates.insert("isWorktree".to_string(), Value::Bool(true));
    }
    if let Some(ref bn) = resolved.persist_branch_name {
        meta_updates.insert("branchName".to_string(), Value::String(bn.clone()));
    }
    if let Some(ref bb) = resolved.persist_base_branch {
        meta_updates.insert("baseBranch".to_string(), Value::String(bb.clone()));
    }
    if !meta_updates.is_empty() {
        let dp = Arc::clone(data_plane);
        let ws = workspace_id.clone();
        let sid = meta.session_id.clone();
        match tokio::task::spawn_blocking(move || {
            dp.update_loro_session_meta_fields(&ws, &sid, &meta_updates)
        })
        .await
        {
            Ok(res) => res.log_warn_if_err("loro.persist_worktree_meta"),
            Err(err) => {
                lody_telemetry::tracing::warn!(
                    session_id = %meta.session_id,
                    error = %err,
                    "persist worktree metadata task failed"
                );
            }
        }
    }

    let archived_during_prepare = {
        let mut guard = slot.lock();
        if guard.state.is_archived() {
            // Preserve the existing/created worktree across archive rather than deleting it;
            // drop any returned lease without calling `release_worktree`.
            drop(resolved.worktree_lease);
            guard.resolved_workdir = None;
            true
        } else {
            if let Some(lease) = resolved.worktree_lease
                && meta.parent_session_id.is_none()
                && lease.session_id.0 == meta.session_id
            {
                guard.worktree_lease = Some(lease);
            }
            guard.resolved_workdir = Some(resolved.cwd.clone());
            false
        }
    };
    if archived_during_prepare {
        return Err("Session archived while preparing working directory".to_string());
    }
    if let Some(worktree) = &resolved.session_worktree {
        let cancel = arm_setup_cancel(slot, shutdown);
        let outcome = set_up_session_worktree(
            deps,
            data_dir,
            meta,
            worktree,
            &resolved.cwd,
            turn_id,
            sink,
            &cancel,
        )
        .await;
        match outcome {
            SetupOutcome::Ready | SetupOutcome::Cancelled => {}
            SetupOutcome::Failed(message) => {
                return Err(
                    fail_worktree_setup(sink, deps, slot, turn_id, assistant_id, &message).await,
                );
            }
        }
    } else if let Some(plan) = &resolved.project_group_setup {
        let cancel = arm_setup_cancel(slot, shutdown);
        let outcome = set_up_project_group_worktrees(
            deps,
            data_dir,
            meta,
            plan,
            &resolved.cwd,
            turn_id,
            sink,
            &cancel,
        )
        .await;
        match outcome {
            SetupOutcome::Ready | SetupOutcome::Cancelled => {}
            SetupOutcome::Failed(message) => {
                return Err(
                    fail_worktree_setup(sink, deps, slot, turn_id, assistant_id, &message).await,
                );
            }
        }
    }
    Ok((resolved.cwd, resolved.gitlab_config_entries))
}

/// The token a stop, an archive or a shutdown cancels while the turn has no Agent yet. The caller
/// settles a stopped turn from the slot itself.
fn arm_setup_cancel(
    slot: &Arc<Mutex<SessionSlot>>,
    shutdown: &CancellationToken,
) -> CancellationToken {
    let cancel = shutdown.child_token();
    let mut guard = slot.lock();
    guard.turn_cancel = cancel.clone();
    if guard.pre_submit_canceled_turn_id.is_some()
        || guard.ownership_lost
        || guard.state.is_archived()
    {
        cancel.cancel();
    }
    cancel
}

pub(crate) struct PreparedLoroTurnStart {
    pub cfg: AgentConfigRecord,
    pub managed_profile: Option<crate::managed_profile::ResolvedManagedProfile>,
    pub session_defaults: Option<Value>,
    pub workflow_provider_lease_id: Option<String>,
    pub cwd: PathBuf,
    pub fingerprint: String,
    pub gitlab_config_entries: Vec<(String, String)>,
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn prepare_loro_turn_start(
    deps: &Arc<DaemonDependencies>,
    data_plane: &Arc<dyn DataPlaneSyncPort>,
    data_dir: Option<&Path>,
    workspace_id: &WorkspaceId,
    meta: &LoroMetaSessionInfo,
    turn: &LoroPendingUserTurn,
    turn_id: &str,
    assistant_id: &str,
    workspace_encrypted: bool,
    is_roost: bool,
    sink: &LoroHistorySink,
    slot: &Arc<Mutex<SessionSlot>>,
    shutdown: &CancellationToken,
    workflow_provider_acquire: Option<&crate::loro_session_runner::WorkflowProviderAcquireCallback>,
    agent_role_id: Option<&str>,
) -> Result<PreparedLoroTurnStart, String> {
    if matches!(turn.status.as_str(), "pending" | "") {
        sink.mark_turn_seen(turn_id).await;
    }
    let explicit_config_id =
        crate::session_history_sink::resolve_explicit_turn_agent_config_id(turn, meta);
    let is_plugin_provider = crate::plugin_workflow_provider::is_plugin_workflow_provider_request(
        explicit_config_id.as_deref(),
        agent_role_id,
    );
    let (cfg, managed_profile, session_defaults, workflow_provider_lease_id) = if is_plugin_provider
    {
        let Some(acquire_cb) = workflow_provider_acquire.cloned() else {
            let err = PortError::new(
                lody_ports::PortErrorKind::Unavailable,
                "Workflow provider unavailable",
            );
            fail_loro_agent_config_resolution(sink, &deps.clock, slot, turn_id, assistant_id, &err)
                .await;
            return Err("Workflow provider unavailable".to_string());
        };
        let requested_cli_type = turn
            .cli_type
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&meta.cli_type)
            .to_string();
        let requested_agent_type = turn
            .agent_type
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&meta.agent_type)
            .to_string();
        let daemon_account_id = deps
            .backend
            .as_ref()
            .and_then(|b| b.control_plane().cached_authenticated_user_id())
            .map(|u| u.0);
        let req = crate::plugin_workflow_provider::WorkflowProviderAcquireRequest {
            workspace_id: workspace_id.clone(),
            machine_id: deps.machine_id.0.clone(),
            session_id: meta.session_id.clone(),
            daemon_account_id,
            requester_user_id: turn
                .user_id
                .clone()
                .unwrap_or_else(|| "local-host".to_string()),
            project_id: if meta.project_kind.as_deref() == Some("local") {
                meta.local_project_id.clone()
            } else {
                None
            },
            agent_role_id: agent_role_id.map(ToOwned::to_owned),
            agent_config_id: explicit_config_id,
            cli_type: requested_cli_type,
            agent_type: requested_agent_type,
        };
        let lease_res = tokio::task::spawn_blocking(move || acquire_cb(req))
            .await
            .map_err(|err| {
                PortError::new(
                    lody_ports::PortErrorKind::Internal,
                    format!("Workflow provider task failed: {err}"),
                )
            })
            .and_then(|r| r);
        match lease_res {
            Ok(lease) => (lease.config, None, None, Some(lease.lease_id)),
            Err(error) => {
                fail_loro_agent_config_resolution(
                    sink,
                    &deps.clock,
                    slot,
                    turn_id,
                    assistant_id,
                    &error,
                )
                .await;
                return Err(error.message);
            }
        }
    } else {
        match resolve_loro_turn_config_with_profile(
            data_plane,
            data_dir,
            &deps.machine_id.0,
            workspace_id,
            meta,
            turn,
        )
        .await
        {
            Ok((cfg, profile, session_defaults)) => (cfg, profile, session_defaults, None),
            Err(error) => {
                fail_loro_agent_config_resolution(
                    sink,
                    &deps.clock,
                    slot,
                    turn_id,
                    assistant_id,
                    &error,
                )
                .await;
                return Err("Failed to prepare agent config or working directory".to_string());
            }
        }
    };
    let (cwd, gitlab_config_entries) = prepare_loro_session_workdir_for_start_result(
        deps,
        data_plane,
        data_dir,
        workspace_id,
        meta,
        turn_id,
        assistant_id,
        sink,
        slot,
        shutdown,
    )
    .await?;
    let mut fingerprint = build_loro_adapter_fingerprint(&cfg, &cwd);
    if let Some(ref p) = managed_profile {
        fingerprint.push_str("#acct=");
        fingerprint.push_str(p.profile_id());
    }
    {
        let mut guard = slot.lock();
        guard.turn_cancel = CancellationToken::new();
        guard.interrupt_cancel = false;
        guard.is_roost = is_roost;
        guard.pending_perm_meta.clear();
        guard.state.workspace_encrypted = workspace_encrypted;
        guard.state.has_worktree_or_project = meta.local_project_id.is_some()
            || meta.local_project_path.is_some()
            || meta.use_worktree
            || meta.is_worktree
            || meta.repo_full_name.is_some()
            || meta.gitlab_base_url.is_some();
        guard.sync_warm_for_turn(
            &cwd,
            turn.user_id.as_deref(),
            meta.owner_user_id.as_deref().or(turn.user_id.as_deref()),
            &meta.session_id,
            &deps.machine_id.0,
        );
    }
    crate::turn_file_diff::start_baseline_capture_for_turn_start(
        deps,
        data_plane,
        data_dir,
        workspace_id,
        meta,
        &cwd,
        slot,
    );
    Ok(PreparedLoroTurnStart {
        cfg,
        managed_profile,
        session_defaults,
        workflow_provider_lease_id,
        cwd,
        fingerprint,
        gitlab_config_entries,
    })
}

pub(crate) fn collect_terminal_candidate_workspaces(
    data_dir: Option<&Path>,
    attached_views: Vec<lody_app::AttachedWorkspaceView>,
    loro_workspaces: Vec<String>,
) -> Vec<WorkspaceId> {
    let mut seen = BTreeSet::new();
    let mut ordered = Vec::new();
    let mut push_unique = |raw: String| {
        if !raw.is_empty() && raw != "*" && seen.insert(raw.clone()) {
            ordered.push(WorkspaceId(raw));
        }
    };
    for view in attached_views {
        push_unique(view.workspace_id.0);
    }
    for ws in loro_workspaces {
        push_unique(ws);
    }
    if let Some(dir) = data_dir {
        let catalog_file = dir.join("workspace-catalog.json");
        if let Ok(raw) = std::fs::read_to_string(&catalog_file)
            && let Ok(catalog) = serde_json::from_str::<Value>(&raw)
        {
            if let Some(active_ws) = catalog
                .get("activeWorkspaceId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                push_unique(active_ws.to_string());
            }
            if let Some(rows) = catalog.get("workspaces").and_then(Value::as_array) {
                for row in rows {
                    let active = row
                        .get("state")
                        .and_then(Value::as_str)
                        .is_none_or(|state| state == "active");
                    if active
                        && let Some(id) = row
                            .get("workspaceId")
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                    {
                        push_unique(id.to_string());
                    }
                }
            }
        }
    }
    push_unique("local".to_string());
    ordered
}

pub(crate) async fn resolve_loro_terminal_target_from_data_plane(
    deps: &Arc<DaemonDependencies>,
    data_plane: &Arc<dyn DataPlaneSyncPort>,
    data_dir: Option<&Path>,
    candidates: &[WorkspaceId],
    session_id: &SessionId,
    is_loro_archived: impl Fn(&WorkspaceId) -> bool,
    is_runtime_archived: impl Fn(&WorkspaceId) -> bool,
) -> Option<PortResult<(WorkspaceId, LoroMetaSessionInfo, PathBuf)>> {
    let dp = Arc::clone(data_plane);
    let candidate_vec = candidates.to_vec();
    let sid = session_id.0.clone();
    // SessionId is globally unique across workspaces; return immediately on first hit.
    let matched = match tokio::task::spawn_blocking(move || {
        for ws in candidate_vec {
            if let Ok(Some(meta)) = dp.read_session_meta_entry(&ws, &sid) {
                return Some((ws, meta));
            }
        }
        None
    })
    .await
    {
        Ok(found) => found,
        Err(err) => {
            return Some(Err(PortError::with_code(
                ErrorCode::WorkdirUnavailable,
                format!("Failed to inspect session metadata: {err}"),
            )));
        }
    };
    let (ws, meta) = matched?;
    if meta.is_deleted {
        return Some(Err(PortError::with_code(
            ErrorCode::SessionDeleted,
            format!("Session '{}' has been deleted", session_id.0),
        )));
    }
    if meta.is_archived || is_loro_archived(&ws) || is_runtime_archived(&ws) {
        return Some(Err(PortError::with_code(
            ErrorCode::SessionArchived,
            format!("Session '{}' is archived", session_id.0),
        )));
    }
    let res = resolve_loro_session_workdir(deps, data_plane, data_dir, &ws, &meta, false).await;
    Some(res.map(|resolved| (ws, meta, resolved.cwd)))
}

pub(crate) async fn resolve_engine_terminal_cwd(
    deps: &Arc<DaemonDependencies>,
    data_dir: Option<&Path>,
    candidates: &[WorkspaceId],
    session_id: &SessionId,
    is_runtime_archived: impl Fn(&WorkspaceId) -> bool,
) -> Option<PortResult<PathBuf>> {
    let deps_clone = Arc::clone(deps);
    let candidate_vec = candidates.to_vec();
    let sid = session_id.clone();
    // SessionId is globally unique across workspaces; return immediately on first hit.
    let matched = match tokio::task::spawn_blocking(move || {
        for ws in candidate_vec {
            if let Ok(Some(meta)) = deps_clone.engine.read_session_meta(&ws, &sid) {
                return Some((ws, meta));
            }
        }
        None
    })
    .await
    {
        Ok(found) => found,
        Err(err) => {
            return Some(Err(PortError::with_code(
                ErrorCode::WorkdirUnavailable,
                format!("Failed to inspect engine session metadata: {err}"),
            )));
        }
    };
    let (ws, meta) = matched?;
    if meta.status == lody_ports::SessionRunStatus::Archived || is_runtime_archived(&ws) {
        return Some(Err(PortError::with_code(
            ErrorCode::SessionArchived,
            format!("Session '{}' is archived", session_id.0),
        )));
    }
    if !meta.owner_machine_id.0.is_empty() && meta.owner_machine_id != deps.machine_id {
        return Some(Err(PortError::with_code(
            ErrorCode::MachineIdMismatch,
            format!(
                "Session '{}' belongs to machine '{}' (expected '{}')",
                session_id.0, meta.owner_machine_id.0, deps.machine_id.0
            ),
        )));
    }
    if let Some(pid) = &meta.local_project_id {
        let deps_clone = Arc::clone(deps);
        let ws_clone = ws.clone();
        let pid_clone = pid.clone();
        let project_opt = match tokio::task::spawn_blocking(move || {
            crate::project_ops::get_session_project(&deps_clone, &ws_clone, &pid_clone)
        })
        .await
        {
            Ok(Ok(proj)) => proj,
            Ok(Err(err)) => {
                return Some(Err(PortError::with_code(
                    ErrorCode::WorkdirUnavailable,
                    err.to_string(),
                )));
            }
            Err(err) => {
                return Some(Err(PortError::with_code(
                    ErrorCode::WorkdirUnavailable,
                    err.to_string(),
                )));
            }
        };
        let Some(proj) = project_opt else {
            return Some(Err(PortError::with_code(
                ErrorCode::WorkdirUnavailable,
                format!("Local project '{}' directory could not be resolved", pid.0),
            )));
        };
        if !proj.root_path.is_dir() {
            return Some(Err(PortError::with_code(
                ErrorCode::WorkdirUnavailable,
                format!(
                    "Local project directory is unavailable: {}",
                    proj.root_path.display()
                ),
            )));
        }
        if meta.base_branch.is_some() {
            for ts_key in ts_local_repo_keys(&proj.root_path) {
                if let Ok(ts_wt) = deps
                    .worktree
                    .resolve_session_worktree_path(&ts_key, session_id)
                    && ts_wt.is_dir()
                {
                    return Some(Ok(ts_wt));
                }
            }
            match deps
                .worktree
                .resolve_session_worktree_path(&pid.0, session_id)
            {
                Ok(wt) if wt.is_dir() => return Some(Ok(wt)),
                Ok(wt) => {
                    return Some(Err(PortError::with_code(
                        ErrorCode::WorkdirUnavailable,
                        format!(
                            "Session worktree directory does not exist: {}",
                            wt.display()
                        ),
                    )));
                }
                Err(err) => {
                    return Some(Err(PortError::with_code(
                        ErrorCode::WorkdirUnavailable,
                        err.to_string(),
                    )));
                }
            }
        }
        return Some(Ok(proj.root_path));
    }
    if let Some(dir) = data_dir {
        let safe_sid = match sanitize_safe_id_segment(&session_id.0, "session_id") {
            Ok(s) => s,
            Err(err) => return Some(Err(err)),
        };
        let chat_dir = dir.join("chats").join(safe_sid);
        if let Err(err) = std::fs::create_dir_all(&chat_dir) {
            return Some(Err(PortError::with_code(
                ErrorCode::WorkdirUnavailable,
                format!(
                    "Failed to create chat directory {}: {err}",
                    chat_dir.display()
                ),
            )));
        }
        return Some(Ok(chat_dir));
    }
    if !deps.default_cwd.is_dir() {
        return Some(Err(PortError::with_code(
            ErrorCode::WorkdirUnavailable,
            format!(
                "Default working directory does not exist: {}",
                deps.default_cwd.display()
            ),
        )));
    }
    Some(Ok(deps.default_cwd.clone()))
}
