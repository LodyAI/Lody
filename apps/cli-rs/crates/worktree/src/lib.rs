#![forbid(unsafe_code)]

mod archive;
mod bounded_git;
pub mod code_collab;
pub mod diff_stats;
pub mod git_meta;
mod github;
mod local_files;
pub use github::is_valid_gitlab_repo_id;
mod magpie_skills;
pub mod project_fs;
mod project_group;
pub mod scan;
pub mod turn_diff;
mod turn_file_diff;

pub use git_meta::{
    extract_unmatched_remote_host, inspect_git_summary, inspect_git_summary_with_hosts,
    list_branches, parse_github_repo_full_name, probe_local_project_member,
    rank_project_file_paths, resolve_remote_repo_from_url, score_local_project_file_path,
    search_project_files,
};
use lody_ports::{
    BranchListPage, BranchListQuery, BranchProvider, BrowseDirectoryPage, BrowseDirectoryQuery,
    BrowseRootsInfo, CheckoutBranchOutcome, ClockPort, CodeCollabFileIndexSnapshot,
    CodeCollabFilesPort, CodeCollabListDirOk, CodeCollabOpenTextOk, CodeCollabRpcResult,
    CodeCollabSearchFilesOk, DiffStorePort, DirectCheckoutTarget, DirectoryListPage,
    FileSearchResult, GitBranchName, LocalProjectGitSummary, LocalProjectId, PortError,
    PortErrorKind, PortResult, ProjectFileReadResult, ProjectGroupCheckout, ProjectGroupLocalRoot,
    ProjectGroupMemberState, ProjectGroupWorktree, ProjectLocalMemberProbe, ProjectSkillsListing,
    ScannedFileIndex, SessionId, WorkspaceDiffGitResult, WorkspaceDiffSummary,
    WorkspaceDiffSummaryScope, WorkspaceId, WorktreeBranchMode, WorktreeLease, WorktreePort,
};
pub use project_fs::{
    DEFAULT_BROWSE_DIR_LIMIT, DEFAULT_LIST_DIR_LIMIT, DEFAULT_PROJECT_MAX_FILES,
    DEFAULT_READ_FILE_MAX_BYTES, HARD_BROWSE_DIR_LIMIT, HARD_LIST_DIR_LIMIT,
    HARD_PROJECT_MAX_FILES, HARD_READ_FILE_MAX_BYTES, browse_directory, checkout_branch,
    checkout_local_branch, create_directory, list_browse_roots, list_global_skills,
    list_project_directory, list_project_files, list_project_skills, prepare_project_root,
    read_project_file, resolve_session_worktree_path, sanitize_worktree_session_id,
    validate_directory_name, validate_local_branch_request,
};
pub use scan::{
    CODE_COLLAB_IGNORED_DIRECTORY_NAMES, CODE_COLLAB_MAX_INDEX_BYTES,
    CODE_COLLAB_MAX_INDEX_ENTRIES, collect_project_file_paths, is_ignored_directory_name,
    scan_directory_parallel,
};
use std::fs::{self, File};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::AtomicBool;
pub use turn_diff::{
    CODEC_GZIP, CODEC_RAW, CODEC_ZSTD, LocalTurnDiffStore, ReconstructedSnapshotPair,
    SqliteTurnDiffStore, TURN_DIFF_APPLICATION_ID, TURN_DIFF_SCHEMA_VERSION, TrackedLatestText,
    TurnDiffGcStats, TurnDiffIntegrityStats, TurnDiffStoreConfig, compress_chunk,
    compute_line_diff_counts, decompress_chunk, git_diff_base_ref_candidates,
    safe_workspace_segment, workspace_diff_db_path,
};

pub struct GitWorktreeManager {
    repos_root: PathBuf,
}

impl GitWorktreeManager {
    pub fn new(repos_root: impl Into<PathBuf>) -> Self {
        Self {
            repos_root: repos_root.into(),
        }
    }
}

impl Default for GitWorktreeManager {
    fn default() -> Self {
        Self::new(".lody-oss/repos")
    }
}

pub fn is_safe_project_id_segment(raw: &str) -> bool {
    !raw.is_empty()
        && raw.trim() == raw
        && raw != "."
        && raw != ".."
        && !raw.contains(['/', '\\', '\0'])
        && !raw.contains("..")
}

fn resolve_common_git_repo_root(worktree_path: &Path) -> Option<PathBuf> {
    let out = Command::new("git")
        .args(["rev-parse", "--git-common-dir"])
        .current_dir(worktree_path)
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let reported = String::from_utf8(out.stdout).ok()?;
    let trimmed = reported.trim();
    if trimmed.is_empty() {
        return None;
    }
    let resolved = Path::new(trimmed);
    let candidate = if resolved.is_absolute() {
        resolved.to_path_buf()
    } else {
        worktree_path.join(resolved)
    };
    let canonical = fs::canonicalize(candidate).ok()?;
    if canonical.file_name().and_then(|n| n.to_str()) == Some(".git") {
        canonical.parent().map(Path::to_path_buf)
    } else {
        Some(canonical)
    }
}

fn branch_exists(project_root: &Path, branch_name: &str) -> PortResult<bool> {
    let full_ref = format!("refs/heads/{branch_name}");
    let out = Command::new("git")
        .args(["show-ref", "--verify", "--quiet", "--", &full_ref])
        .current_dir(project_root)
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .map_err(|e| PortError::new(PortErrorKind::Unavailable, e.to_string()))?;
    match out.status.code() {
        Some(0) => Ok(true),
        Some(1) => Ok(false),
        _ => Err(PortError::new(
            PortErrorKind::Internal,
            format!("git show-ref failed for branch '{branch_name}'"),
        )),
    }
}

fn has_unmerged_commits(repo_dir: &Path, branch_name: &str, base_branch: Option<&str>) -> bool {
    let candidate_base = base_branch
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.starts_with('-'))
        .map(ToOwned::to_owned)
        .or_else(|| resolve_default_worktree_base(repo_dir));
    let Some(base) = candidate_base else {
        return true;
    };
    let range = format!("{base}..{branch_name}");
    let Ok(out) = Command::new("git")
        .args(["rev-list", "--count", &range, "--"])
        .current_dir(repo_dir)
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
    else {
        return true;
    };
    if !out.status.success() {
        return true;
    }
    let Ok(count) = String::from_utf8_lossy(&out.stdout).trim().parse::<u64>() else {
        return true;
    };
    count > 0
}

fn verify_existing_worktree_belongs_to_repo(worktree_path: &Path, project_root: &Path) -> bool {
    let Ok(expected_git_dir) = fs::canonicalize(project_root.join(".git")) else {
        return false;
    };
    let Ok(out) = Command::new("git")
        .args(["rev-parse", "--git-common-dir"])
        .current_dir(worktree_path)
        .stdin(Stdio::null())
        .output()
    else {
        return false;
    };
    if !out.status.success() {
        return false;
    }
    let reported = String::from_utf8_lossy(&out.stdout);
    let reported_trimmed = reported.trim();
    let resolved = Path::new(reported_trimmed);
    let candidate = if resolved.is_absolute() {
        resolved.to_path_buf()
    } else {
        worktree_path.join(resolved)
    };
    fs::canonicalize(candidate).is_ok_and(|actual| actual == expected_git_dir)
}

fn is_worktree_dirty(worktree_path: &Path) -> bool {
    let Ok(out) = Command::new("git")
        .args(["status", "--porcelain", "--untracked-files=normal"])
        .current_dir(worktree_path)
        .stdin(Stdio::null())
        .output()
    else {
        return true;
    };
    if !out.status.success() {
        return true;
    }
    !String::from_utf8_lossy(&out.stdout).trim().is_empty()
}

fn resolve_default_worktree_base(project_root: &Path) -> Option<String> {
    let summary = inspect_git_summary(project_root);
    if let Some(branch) = summary.current_branch.filter(|b| !b.trim().is_empty()) {
        return Some(branch);
    }
    let out = Command::new("git")
        .args(["rev-parse", "--verify", "HEAD^{commit}"])
        .current_dir(project_root)
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let sha = String::from_utf8(out.stdout).ok()?;
    let trimmed = sha.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_string())
}

fn normalize_worktree_base_branch(raw: Option<&str>) -> PortResult<Option<(String, String)>> {
    let Some(trimmed) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    if let Some(enc) = trimmed.strip_prefix("lody:branch:local:") {
        let Some(branch) =
            project_fs::percent_decode(enc).filter(|s| !s.is_empty() && !s.starts_with('-'))
        else {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!("invalid local base_branch selector: {trimmed}"),
            ));
        };
        let git_ref = format!("refs/heads/{branch}");
        return Ok(Some((git_ref, branch)));
    }
    if let Some(enc) = trimmed.strip_prefix("lody:branch:remote:") {
        if let Some((rem_enc, br_enc)) = enc.split_once(':')
            && let (Some(rem), Some(br)) = (
                project_fs::percent_decode(rem_enc),
                project_fs::percent_decode(br_enc),
            )
            && !rem.is_empty()
            && !rem.starts_with('-')
            && !br.is_empty()
            && !br.starts_with('-')
        {
            return Ok(Some((
                format!("refs/remotes/{rem}/{br}"),
                format!("{rem}/{br}"),
            )));
        }
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("invalid remote base_branch selector: {trimmed}"),
        ));
    }
    if trimmed.starts_with('-') {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "invalid base_branch: must not start with '-'",
        ));
    }
    Ok(Some((trimmed.to_string(), trimmed.to_string())))
}

fn validate_restore_branch_name(raw: Option<&str>) -> PortResult<Option<String>> {
    let Some(trimmed) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    if trimmed.starts_with('-')
        || trimmed.contains('\0')
        || trimmed.contains('\n')
        || trimmed.contains('\r')
        || trimmed.contains("..")
    {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("invalid restore branch name: '{trimmed}'"),
        ));
    }
    Ok(Some(trimmed.to_string()))
}

fn current_worktree_branch_name(worktree_path: &Path) -> Option<String> {
    let out = Command::new("git")
        .args(["symbolic-ref", "--quiet", "--short", "HEAD"])
        .current_dir(worktree_path)
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let name = String::from_utf8(out.stdout).ok()?;
    let trimmed = name.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_string())
}

impl GitWorktreeManager {
    fn acquire_worktree_inner(
        &self,
        project_id: &LocalProjectId,
        project_root: &Path,
        session_id: &SessionId,
        mode: WorktreeBranchMode<'_>,
    ) -> PortResult<WorktreeLease> {
        use lody_telemetry::ResultObserveExt as _;
        if !is_safe_project_id_segment(&project_id.0) {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "invalid project_id for worktree path",
            ));
        }
        if !project_root.is_dir() {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                format!(
                    "project directory does not exist: {}",
                    project_root.display()
                ),
            ));
        }
        let parsed_base = normalize_worktree_base_branch(mode.base())?;
        let normalized_display_base = parsed_base.as_ref().map(|(_, display)| display.clone());
        let normalized_start_ref = parsed_base.map(|(git_ref, _)| git_ref);
        let sanitized_sid = sanitize_worktree_session_id(session_id)?;
        let restore_branch = validate_restore_branch_name(mode.restore_branch())?;
        let default_branch_name = format!("session/{sanitized_sid}");
        let repo_dir = self.repos_root.join(&project_id.0);
        let worktree_path = repo_dir.join("worktrees").join(&sanitized_sid);

        // Prune stale worktree registrations left behind by crashes before inspecting/creating (`P-07`).
        Command::new("git")
            .args(["worktree", "prune"])
            .current_dir(project_root)
            .stdin(Stdio::null())
            .output()
            .log_debug_if_err("worktree.git_prune");

        if worktree_path.exists() {
            if verify_existing_worktree_belongs_to_repo(&worktree_path, project_root) {
                let branch_name = current_worktree_branch_name(&worktree_path)
                    .or(restore_branch)
                    .unwrap_or(default_branch_name);
                return Ok(WorktreeLease {
                    session_id: session_id.clone(),
                    project_id: project_id.clone(),
                    branch_name,
                    base_branch: normalized_display_base,
                    worktree_path,
                });
            }
            return Err(PortError::new(
                PortErrorKind::Conflict,
                format!(
                    "existing worktree directory {:?} does not belong to project {:?}",
                    worktree_path, project_root
                ),
            ));
        }

        let (branch_name, existing_branch, start_ref, lease_base) = match restore_branch {
            Some(ref restore_br) => {
                // Match TS `resolveRestoreBranchName`: a recorded session branch must exist
                // locally rather than silently cutting a fresh branch from an advanced base.
                if !branch_exists(project_root, restore_br)? {
                    return Err(PortError::new(
                        PortErrorKind::NotFound,
                        format!("Session restore branch not found: {restore_br}"),
                    ));
                }
                (restore_br.clone(), true, None, normalized_display_base)
            }
            None => {
                let default_base = if normalized_start_ref.is_none() {
                    resolve_default_worktree_base(project_root).filter(|b| !b.starts_with('-'))
                } else {
                    None
                };
                let start_ref = normalized_start_ref.or_else(|| default_base.clone());
                let lease_base = normalized_display_base.or(default_base);
                if let Some(requested_new) = mode.new_branch() {
                    project_fs::ensure_branch_available(
                        project_root,
                        requested_new,
                        BranchProvider::Local,
                        false,
                    )?;
                    (
                        requested_new.as_str().to_owned(),
                        false,
                        start_ref,
                        lease_base,
                    )
                } else {
                    let existing_branch = branch_exists(project_root, &default_branch_name)?;
                    (default_branch_name, existing_branch, start_ref, lease_base)
                }
            }
        };

        if let Some(parent) = worktree_path.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| PortError::new(PortErrorKind::Unavailable, e.to_string()))?;
        }
        // For a remote-tracking base git also writes the upstream to the shared config, and
        // fails instead of waiting when another session of the repository is doing the same.
        let lock = File::options()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(repo_dir.join("worktree.lock"))
            .map_err(|e| PortError::new(PortErrorKind::Unavailable, e.to_string()))?;
        lock.lock()
            .map_err(|e| PortError::new(PortErrorKind::Unavailable, e.to_string()))?;

        let wt_str = worktree_path.to_string_lossy();
        let mut cmd = Command::new("git");
        cmd.arg("worktree").arg("add");
        if existing_branch {
            // Preserve existing commits and exact base point when restoring a session branch (`P-06`).
            cmd.arg("--").arg(wt_str.as_ref()).arg(&branch_name);
        } else {
            cmd.arg("-b")
                .arg(&branch_name)
                .arg("--")
                .arg(wt_str.as_ref());
            if let Some(ref base) = start_ref {
                cmd.arg(base);
            }
        }
        let out = cmd
            .current_dir(project_root)
            .stdin(Stdio::null())
            .output()
            .map_err(|e| PortError::new(PortErrorKind::Unavailable, e.to_string()))?;

        if !out.status.success() {
            return Err(PortError::new(
                PortErrorKind::Internal,
                format!(
                    "git worktree add failed: {}",
                    String::from_utf8_lossy(&out.stderr).trim()
                ),
            ));
        }

        Ok(WorktreeLease {
            session_id: session_id.clone(),
            project_id: project_id.clone(),
            branch_name,
            base_branch: lease_base,
            worktree_path,
        })
    }
}

impl WorktreePort for GitWorktreeManager {
    fn supports_git_worktree(&self) -> bool {
        true
    }

    fn acquire_worktree(
        &self,
        project_id: &LocalProjectId,
        project_root: &Path,
        session_id: &SessionId,
        base_branch: Option<&str>,
    ) -> PortResult<WorktreeLease> {
        self.acquire_or_restore_worktree(project_id, project_root, session_id, base_branch, None)
    }

    fn checkout_private_github(
        &self,
        checkout: lody_ports::execution::GithubCheckout,
        session: &SessionId,
        mode: WorktreeBranchMode<'_>,
    ) -> PortResult<WorktreeLease> {
        self.prepare_private_github_worktree(checkout, session, mode)
    }

    fn checkout_gitlab(
        &self,
        checkout: lody_ports::execution::GitLabCheckout,
        session: &SessionId,
        mode: WorktreeBranchMode<'_>,
    ) -> PortResult<WorktreeLease> {
        self.prepare_gitlab_worktree(checkout, session, mode)
    }

    fn acquire_or_restore_worktree(
        &self,
        project_id: &LocalProjectId,
        project_root: &Path,
        session_id: &SessionId,
        base_branch: Option<&str>,
        restore_branch_name: Option<&str>,
    ) -> PortResult<WorktreeLease> {
        self.acquire_worktree_with_mode(
            project_id,
            project_root,
            session_id,
            WorktreeBranchMode::from_parts(base_branch, restore_branch_name, None),
        )
    }

    fn acquire_worktree_with_mode(
        &self,
        project_id: &LocalProjectId,
        project_root: &Path,
        session_id: &SessionId,
        mode: WorktreeBranchMode<'_>,
    ) -> PortResult<WorktreeLease> {
        // A managed GitHub cache is identified by both its TS key and exact
        // bare path. Ordinary local project roots never opt into cloning.
        if let Some(parts) = project_id.0.strip_prefix("github---")
            && let Some((owner, repo)) = parts.split_once("---")
            && project_root == self.repos_root.join(&project_id.0).join("bare.git")
        {
            return self.prepare_github_worktree_with_mode(
                &format!("{owner}/{repo}"),
                session_id,
                mode,
            );
        }
        self.acquire_worktree_inner(project_id, project_root, session_id, mode)
    }

    fn checkout_local_branch(
        &self,
        root: &Path,
        target: DirectCheckoutTarget<'_>,
    ) -> CheckoutBranchOutcome {
        checkout_local_branch(root, target)
    }

    fn validate_local_branch_request(
        &self,
        root: &Path,
        base_branch: Option<&str>,
        new_branch: Option<&GitBranchName>,
        use_worktree: bool,
    ) -> PortResult<()> {
        validate_local_branch_request(root, base_branch, new_branch, use_worktree)
    }

    fn project_group_dir(
        &self,
        group_root: &str,
        session: &SessionId,
        create: bool,
    ) -> PortResult<Option<PathBuf>> {
        project_group::group_dir(&self.repos_root, group_root, session, create)
    }

    fn resolve_project_group_local_root(&self, root: &Path) -> PortResult<ProjectGroupLocalRoot> {
        project_group::resolve_local_root(root)
    }

    fn inspect_project_group_member(
        &self,
        group_dir: &Path,
        dir: &str,
    ) -> PortResult<ProjectGroupMemberState> {
        project_group::inspect_member(group_dir, dir)
    }

    fn checkout_project_group_member(
        &self,
        group_dir: &Path,
        session: &SessionId,
        checkout: ProjectGroupCheckout,
    ) -> PortResult<ProjectGroupWorktree> {
        self.checkout_group_member(group_dir, session, checkout)
    }

    fn link_project_group_member(
        &self,
        group_dir: &Path,
        dir: &str,
        target: &Path,
    ) -> PortResult<()> {
        project_group::link_member(group_dir, dir, target)
    }

    fn reconcile_project_group_member_link(
        &self,
        group_dir: &Path,
        dir: &str,
        target: &Path,
        additional: bool,
    ) -> PortResult<bool> {
        project_group::reconcile_member_link(group_dir, dir, target, additional)
    }

    fn release_worktree(&self, lease: &WorktreeLease) -> PortResult<()> {
        use lody_telemetry::ResultObserveExt as _;
        if !lease.worktree_path.exists() || is_worktree_dirty(&lease.worktree_path) {
            return Ok(());
        }
        let repo_dir = resolve_common_git_repo_root(&lease.worktree_path)
            .unwrap_or_else(|| lease.worktree_path.clone());
        let has_commits =
            has_unmerged_commits(&repo_dir, &lease.branch_name, lease.base_branch.as_deref());
        let wt_str = lease.worktree_path.to_string_lossy();
        Command::new("git")
            .args(["worktree", "remove", "--force", "--", wt_str.as_ref()])
            .current_dir(&repo_dir)
            .stdin(Stdio::null())
            .output()
            .log_debug_if_err("worktree.git_remove");
        if lease.worktree_path.exists() {
            fs::remove_dir_all(&lease.worktree_path).log_warn_if_err("worktree.remove_dir_all");
        }
        if !has_commits {
            Command::new("git")
                .args(["branch", "-d", "--", &lease.branch_name])
                .current_dir(&repo_dir)
                .stdin(Stdio::null())
                .output()
                .log_debug_if_err("worktree.git_branch_delete_empty");
        }
        Ok(())
    }

    fn needs_setup_rerun(&self, worktree: &Path) -> bool {
        local_files::needs_setup_rerun(worktree)
    }

    fn begin_setup_rerun(&self, worktree: &Path, now_ms: u64) -> PortResult<bool> {
        local_files::begin_setup_rerun(worktree, now_ms)
    }

    fn finish_setup_rerun(&self, worktree: &Path, succeeded: bool, now_ms: u64) -> PortResult<()> {
        local_files::finish_setup_rerun(worktree, succeeded, now_ms)
    }

    fn adopt_held_local_files(
        &self,
        worktree: &Path,
        alternate_worktree: &Path,
    ) -> PortResult<bool> {
        local_files::adopt_held_local_files(worktree, alternate_worktree)
    }

    fn inspect_and_backup_worktree_for_archive(
        &self,
        worktree_path: &Path,
        session_id: &str,
    ) -> PortResult<lody_ports::ArchiveBackupOutcome> {
        archive::inspect_and_backup_worktree_for_archive(
            &self.repos_root,
            worktree_path,
            session_id,
        )
    }

    fn remove_archived_worktree(
        &self,
        worktree_path: &Path,
        session_id: &str,
        branch_name: &str,
    ) -> PortResult<()> {
        archive::remove_archived_worktree(&self.repos_root, worktree_path, session_id, branch_name)
    }

    fn discard_worktree_local_artifacts(&self, worktree_path: &Path) -> PortResult<()> {
        archive::discard_worktree_local_artifacts(&self.repos_root, worktree_path)
    }

    fn managed_repos_root(&self) -> Option<&Path> {
        Some(&self.repos_root)
    }

    fn is_git_workdir_dirty(&self, workdir: &Path) -> PortResult<bool> {
        Ok(is_worktree_dirty(workdir))
    }

    fn inspect_git_summary(&self, root: &Path) -> LocalProjectGitSummary {
        inspect_git_summary(root)
    }
    fn inspect_git_summary_with_hosts(
        &self,
        root: &Path,
        git_hosts: &[lody_ports::GitHostInstanceDescriptor],
    ) -> LocalProjectGitSummary {
        inspect_git_summary_with_hosts(root, git_hosts)
    }

    fn probe_local_project_member(&self, root: &Path) -> ProjectLocalMemberProbe {
        probe_local_project_member(root)
    }

    fn list_branches(&self, root: &Path, query: &BranchListQuery) -> PortResult<BranchListPage> {
        list_branches(root, query)
    }

    fn search_project_files(
        &self,
        root: &Path,
        query: &str,
        limit: usize,
    ) -> PortResult<FileSearchResult> {
        search_project_files(root, query, limit)
    }

    fn scan_project_files(&self, root: &Path) -> PortResult<ScannedFileIndex> {
        scan_directory_parallel(
            root,
            CODE_COLLAB_MAX_INDEX_ENTRIES,
            CODE_COLLAB_MAX_INDEX_BYTES,
        )
    }

    fn prepare_project_root(&self, root: &Path) -> PortResult<(LocalProjectId, String, PathBuf)> {
        prepare_project_root(root)
    }

    fn list_browse_roots(&self, home_dir: &Path) -> PortResult<BrowseRootsInfo> {
        list_browse_roots(home_dir)
    }

    fn browse_directory(
        &self,
        home_dir: &Path,
        query: &BrowseDirectoryQuery,
    ) -> PortResult<BrowseDirectoryPage> {
        browse_directory(home_dir, query)
    }

    fn create_directory(&self, parent_path: &Path, name: &str) -> PortResult<PathBuf> {
        create_directory(parent_path, name)
    }

    fn list_project_files(&self, root: &Path, max_files: usize) -> PortResult<FileSearchResult> {
        list_project_files(root, max_files)
    }

    fn list_project_directory(
        &self,
        root: &Path,
        relative_path: &str,
        limit: usize,
    ) -> PortResult<DirectoryListPage> {
        list_project_directory(root, relative_path, limit)
    }

    fn read_project_file(
        &self,
        root: &Path,
        relative_path: &str,
        max_bytes: usize,
        allow_binary_images: bool,
    ) -> PortResult<Option<ProjectFileReadResult>> {
        read_project_file(root, relative_path, max_bytes, allow_binary_images)
    }

    fn checkout_branch(&self, root: &Path, branch_name: &str) -> CheckoutBranchOutcome {
        checkout_branch(root, branch_name)
    }

    fn list_project_skills(
        &self,
        root: &Path,
        skill_dirs: &[String],
        known_fingerprint: Option<&str>,
        include_display_names: bool,
    ) -> PortResult<ProjectSkillsListing> {
        list_project_skills(root, skill_dirs, known_fingerprint, include_display_names)
    }

    fn list_global_skills(
        &self,
        home_dir: &Path,
        known_fingerprint: Option<&str>,
        data_dir: Option<&Path>,
        magpie_gateway_url: Option<&str>,
        include_display_names: bool,
    ) -> PortResult<ProjectSkillsListing> {
        list_global_skills(
            home_dir,
            known_fingerprint,
            data_dir,
            magpie_gateway_url,
            include_display_names,
        )
    }

    fn resolve_session_worktree_path(
        &self,
        repo_key: &str,
        session_id: &SessionId,
    ) -> PortResult<PathBuf> {
        resolve_session_worktree_path(&self.repos_root, repo_key, session_id)
    }

    fn code_collab_get_file_index(
        &self,
        root: &Path,
        owner_session_id: &str,
        updated_at_ms: u64,
    ) -> CodeCollabRpcResult<CodeCollabFileIndexSnapshot> {
        code_collab::code_collab_get_file_index(root, owner_session_id, updated_at_ms)
    }

    fn code_collab_list_dir(
        &self,
        root: &Path,
        relative_path: &str,
        limit: Option<usize>,
        cursor: Option<&str>,
    ) -> CodeCollabRpcResult<CodeCollabListDirOk> {
        code_collab::code_collab_list_dir(root, relative_path, limit, cursor)
    }

    fn code_collab_search_files(
        &self,
        root: &Path,
        query: &str,
        limit: Option<usize>,
    ) -> CodeCollabRpcResult<CodeCollabSearchFilesOk> {
        code_collab::code_collab_search_files(root, query, limit)
    }

    fn code_collab_open_text(
        &self,
        root: &Path,
        requested_path: &str,
    ) -> CodeCollabRpcResult<CodeCollabOpenTextOk> {
        code_collab::code_collab_open_text(root, requested_path)
    }

    fn code_collab_files(&self) -> Option<&dyn CodeCollabFilesPort> {
        Some(&code_collab::LocalCodeCollabFiles)
    }

    fn compute_git_diff_summary(
        &self,
        workdir: &Path,
        scope: WorkspaceDiffSummaryScope,
        base_branch: Option<&str>,
        clock: Option<&dyn ClockPort>,
        cancel: Option<&AtomicBool>,
    ) -> WorkspaceDiffGitResult {
        diff_stats::compute_git_diff_summary(workdir, scope, base_branch, clock, cancel)
    }

    fn compute_diff_store_summary(
        &self,
        diff_store: &dyn DiffStorePort,
        workspace_id: &WorkspaceId,
        session_ids: &[SessionId],
        workdir: &Path,
        now_ms: i64,
        cancel: Option<&AtomicBool>,
    ) -> Option<WorkspaceDiffSummary> {
        diff_stats::compute_diff_store_summary(
            diff_store,
            workspace_id,
            session_ids,
            workdir,
            now_ms,
            cancel,
        )
    }
}
