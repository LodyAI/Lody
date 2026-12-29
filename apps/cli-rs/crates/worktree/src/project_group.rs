//! Project group session directories: `<repos>/<group root>/worktrees/<session>/<member dir>`.
//!
//! Every operation can be repeated after an interruption at any point. Nothing here deletes a
//! branch, a non-empty directory or a file the user may have written.

use super::bounded_git::{GitRunOutcome, run_program_bounded};
use super::github::next_branch_name;
use super::{
    GitWorktreeManager, branch_exists, current_worktree_branch_name, inspect_git_summary,
    normalize_worktree_base_branch, resolve_common_git_repo_root, validate_restore_branch_name,
};
use lody_ports::{
    LocalWorktreeBaseNotice, PortError, PortErrorKind, PortResult, ProjectGroupCheckout,
    ProjectGroupLocalRoot, ProjectGroupMemberState, ProjectGroupSource,
    ProjectGroupSubmoduleTarget, ProjectGroupWorktree, SessionId,
};
use std::fs::{self, File};
use std::io::{ErrorKind, Write as _};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::Duration;

const LOCAL_BASE_FETCH_TIMEOUT: Duration = Duration::from_secs(15);
const LOCAL_BASE_FETCH_MAX_BYTES: usize = 64 * 1024;

fn conflict(message: impl Into<String>) -> PortError {
    PortError::new(PortErrorKind::Conflict, message)
}

fn invalid(message: impl Into<String>) -> PortError {
    PortError::new(PortErrorKind::InvalidInput, message)
}

fn io(context: &'static str) -> impl FnOnce(std::io::Error) -> PortError {
    move |err| PortError::new(PortErrorKind::Unavailable, format!("{context}: {err}"))
}

fn git(dir: &Path, args: &[&str]) -> PortResult<String> {
    let out = Command::new("git")
        .args(args)
        .current_dir(dir)
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdin(Stdio::null())
        .output()
        .map_err(io("git could not be started"))?;
    if !out.status.success() {
        return Err(PortError::new(
            PortErrorKind::Internal,
            format!(
                "git {} failed: {}",
                args[..args.len().min(2)].join(" "),
                String::from_utf8_lossy(&out.stderr).trim()
            ),
        ));
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_owned())
}

fn git_with_env(
    dir: &Path,
    args: &[&str],
    env: Option<&std::collections::BTreeMap<String, String>>,
) -> PortResult<String> {
    let mut cmd = Command::new("git");
    cmd.args(args)
        .current_dir(dir)
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdin(Stdio::null());
    if let Some(vars) = env {
        cmd.envs(vars);
    }
    let out = cmd.output().map_err(io("git could not be started"))?;
    if !out.status.success() {
        return Err(PortError::new(
            PortErrorKind::Internal,
            format!(
                "git {} failed: {}",
                args[..args.len().min(2)].join(" "),
                String::from_utf8_lossy(&out.stderr).trim()
            ),
        ));
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_owned())
}

fn is_segment(raw: &str) -> bool {
    !raw.is_empty() && raw != "." && raw != ".." && !raw.contains(['/', '\\', '\0'])
}

fn is_safe_rel_path(raw: &str) -> bool {
    !raw.is_empty() && !raw.starts_with('/') && raw.split('/').all(is_segment)
}

fn is_session_id(raw: &str) -> bool {
    raw.len() <= 128
        && raw.starts_with(|c: char| c.is_ascii_alphanumeric())
        && raw
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

pub(super) fn group_dir(
    repos_root: &Path,
    group_root: &str,
    session: &SessionId,
    create: bool,
) -> PortResult<Option<PathBuf>> {
    if !is_segment(group_root) || !group_root.starts_with("project-") {
        return Err(invalid("Invalid project group directory"));
    }
    if !is_session_id(&session.0) {
        return Err(invalid("Invalid session ID"));
    }
    let dir = repos_root
        .join(group_root)
        .join("worktrees")
        .join(&session.0);
    if create {
        fs::create_dir_all(&dir).map_err(io("Project group directory could not be created"))?;
    }
    let real = match fs::canonicalize(&dir) {
        Ok(real) => real,
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(io("Project group directory is unavailable")(err)),
    };
    let expected = fs::canonicalize(repos_root)
        .map_err(io("Project group directory is unavailable"))?
        .join(group_root)
        .join("worktrees")
        .join(&session.0);
    if real != expected {
        return Err(conflict("Project group directory escaped its storage root"));
    }
    Ok(Some(real))
}

/// Member directories of a group session's directory that are repositories; empty for any
/// other directory.
pub(super) fn member_repositories(workdir: &Path) -> Vec<String> {
    let mut parents = workdir
        .ancestors()
        .skip(1)
        .map(|dir| dir.file_name().and_then(|name| name.to_str()));
    let is_group = parents.next().flatten() == Some("worktrees")
        && parents
            .next()
            .flatten()
            .is_some_and(|root| root.starts_with("project-"));
    if !is_group {
        return Vec::new();
    }
    let mut dirs: Vec<String> = fs::read_dir(workdir)
        .into_iter()
        .flatten()
        .flatten()
        .filter(|entry| {
            entry.file_type().is_ok_and(|kind| kind.is_dir()) && entry.path().join(".git").is_file()
        })
        .filter_map(|entry| entry.file_name().into_string().ok())
        .collect();
    dirs.sort();
    dirs
}

pub(super) fn resolve_local_root(root: &Path) -> PortResult<ProjectGroupLocalRoot> {
    let canonical =
        fs::canonicalize(root).map_err(io("Project group member directory is unavailable"))?;
    if !canonical.is_dir() {
        return Err(PortError::new(
            PortErrorKind::Unavailable,
            "Project group member is not a directory",
        ));
    }
    let Ok(top) = git(&canonical, &["rev-parse", "--show-toplevel"]) else {
        return Ok(ProjectGroupLocalRoot {
            root: canonical,
            is_git: false,
            github_repo_full_name: None,
        });
    };
    let root = fs::canonicalize(top).map_err(io("Project group member is unavailable"))?;
    let github_repo_full_name = inspect_git_summary(&root).github_repo_full_name;
    Ok(ProjectGroupLocalRoot {
        root,
        is_git: true,
        github_repo_full_name,
    })
}

/// The member's directory if something is there. An empty directory counts as missing.
fn existing_entry(path: &Path) -> PortResult<bool> {
    let meta = match fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(false),
        Err(err) => return Err(io("Project group member directory is unavailable")(err)),
    };
    if !meta.is_dir() {
        return Err(conflict(
            "Project group member directory conflicts with a real entry",
        ));
    }
    let empty = fs::read_dir(path)
        .map_err(io("Project group member directory is unavailable"))?
        .next()
        .is_none();
    if !empty && !path.join(".git").is_file() {
        return Err(conflict(format!(
            "Project group member directory contains other files: {}",
            path.display()
        )));
    }
    Ok(!empty)
}

pub(super) fn inspect_member(group_dir: &Path, dir: &str) -> PortResult<ProjectGroupMemberState> {
    if !is_safe_rel_path(dir) {
        return Err(invalid("Invalid project group member directory"));
    }
    let path = group_dir.join(dir);
    if !existing_entry(&path)? {
        return Ok(ProjectGroupMemberState::Missing);
    }
    finish_interrupted_checkout(&path, true)?;
    Ok(ProjectGroupMemberState::Ready {
        branch: current_worktree_branch_name(&path),
    })
}

/// `git worktree add` keeps the worktree locked as "initializing" until every file is written
/// and writes the index last. Finish such a checkout when the app quit in the middle of it.
fn finish_interrupted_checkout(path: &Path, may_hold_work: bool) -> PortResult<()> {
    let admin = PathBuf::from(git(path, &["rev-parse", "--absolute-git-dir"])?);
    let initializing = fs::read_to_string(admin.join("locked"))
        .is_ok_and(|reason| reason.trim() == "initializing");
    if !initializing {
        return Ok(());
    }
    if !admin.join("index").exists() {
        match fs::remove_file(admin.join("index.lock")) {
            Err(err) if err.kind() != ErrorKind::NotFound => {
                return Err(io("Interrupted checkout could not be resumed")(err));
            }
            _ => {}
        }
        if may_hold_work {
            // Adds only the files that are still missing.
            git(path, &["read-tree", "HEAD"])?;
            restore_missing_files(path)?;
        } else {
            git(path, &["reset", "--hard", "--quiet", "HEAD"])?;
        }
    }
    let worktree = path.to_string_lossy();
    git(path, &["worktree", "unlock", worktree.as_ref()])?;
    Ok(())
}

fn restore_missing_files(path: &Path) -> PortResult<()> {
    let context = "Interrupted checkout could not be resumed";
    let missing = Command::new("git")
        .args(["ls-files", "--deleted", "-z"])
        .current_dir(path)
        .stdin(Stdio::null())
        .output()
        .map_err(io(context))?;
    let mut child = Command::new("git")
        .args(["checkout-index", "-z", "--stdin"])
        .current_dir(path)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(io(context))?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin.write_all(&missing.stdout).map_err(io(context))?;
    }
    let restored = child.wait().map_err(io(context))?;
    if missing.status.success() && restored.success() {
        Ok(())
    } else {
        Err(PortError::new(PortErrorKind::Internal, context))
    }
}

pub(super) fn link_member(group_dir: &Path, dir: &str, target: &Path) -> PortResult<()> {
    reconcile_member_link(group_dir, dir, target, false).map(|_| ())
}

/// Reconciles a non-Git project-group member link, matching TS `reconcileProjectMemberLink`.
/// When `additional` is `true`, no new symlink is created, but an already-correct symlink
/// (for a sibling tab whose Provider lacks `additionalDirectories`) is retained.
pub(super) fn reconcile_member_link(
    group_dir: &Path,
    dir: &str,
    target: &Path,
    additional: bool,
) -> PortResult<bool> {
    if !is_segment(dir) {
        return Err(invalid("Invalid project group member directory"));
    }
    let target =
        fs::canonicalize(target).map_err(io("Project group member directory is unavailable"))?;
    if !target.is_dir() {
        return Err(PortError::new(
            PortErrorKind::Unavailable,
            "Project group member is not a directory",
        ));
    }
    let link = group_dir.join(dir);
    match fs::symlink_metadata(&link) {
        Ok(meta) if !meta.is_symlink() => {
            if additional {
                return Ok(false);
            }
            return Err(conflict(
                "Project group member directory conflicts with a real entry",
            ));
        }
        Ok(_) if fs::canonicalize(&link).is_ok_and(|current| current == target) => return Ok(true),
        Ok(_) => fs::remove_file(&link).map_err(io("Project group link could not be replaced"))?,
        Err(err) if err.kind() == ErrorKind::NotFound => {}
        Err(err) => return Err(io("Project group link is unavailable")(err)),
    }
    if additional {
        return Ok(false);
    }
    #[cfg(unix)]
    let linked = std::os::unix::fs::symlink(&target, &link);
    #[cfg(windows)]
    let linked = std::os::windows::fs::symlink_dir(&target, &link);
    linked.map_err(io("Project group link could not be created"))?;
    Ok(true)
}

/// Resolves a chosen base to the ref to record and the commit to start from.
fn resolve_local_base(root: &Path, base: Option<&str>) -> PortResult<(String, String)> {
    let commit = |name: &str| {
        git(
            root,
            &[
                "rev-parse",
                "--verify",
                "--quiet",
                "--end-of-options",
                &format!("{name}^{{commit}}"),
            ],
        )
    };
    let Some((name, _)) = normalize_worktree_base_branch(base)? else {
        let oid = commit("HEAD").map_err(|_| {
            PortError::new(
                PortErrorKind::Unavailable,
                "Local repository has no commit to use as a worktree base",
            )
        })?;
        let branch = current_worktree_branch_name(root);
        return Ok((branch.unwrap_or_else(|| oid.clone()), oid));
    };
    let candidates = if name.starts_with("refs/heads/") || name.starts_with("refs/remotes/") {
        vec![name.clone()]
    } else {
        vec![
            format!("refs/heads/{name}"),
            format!("refs/remotes/{name}"),
            format!("refs/remotes/origin/{name}"),
        ]
    };
    candidates
        .into_iter()
        .find_map(|candidate| commit(&candidate).ok().map(|oid| (candidate, oid)))
        .ok_or_else(|| {
            PortError::new(
                PortErrorKind::NotFound,
                format!("Local project branch not found: {name}"),
            )
        })
}

/// Formats a full git ref name (`refs/heads/main`, `refs/remotes/origin/main`) to match TS `formatGitRefLabel`.
fn format_git_ref_label(git_ref: &str) -> &str {
    git_ref
        .strip_prefix("refs/heads/")
        .or_else(|| git_ref.strip_prefix("refs/remotes/"))
        .unwrap_or(git_ref)
}

fn commits_label(count: u64) -> String {
    if count == 1 {
        "1 commit".to_owned()
    } else {
        format!("{count} commits")
    }
}

/// Refreshes the remote-tracking ref for a local worktree's selected base branch, matching TS
/// `refreshLocalProjectWorktreeBaseAtRootPathImpl` and `describeLocalWorktreeBaseRefresh`.
/// A local branch yields to its remote only when the remote strictly contains it.
fn refresh_local_worktree_base(
    root: &Path,
    selected_ref: &str,
    selected_oid: &str,
) -> (String, String, Option<LocalWorktreeBaseNotice>) {
    let keep = |notice: Option<LocalWorktreeBaseNotice>| {
        (selected_ref.to_owned(), selected_oid.to_owned(), notice)
    };
    let (is_remote, branch_name, remote_name, remote_branch_ref, tracking_ref) =
        if let Some(rest) = selected_ref.strip_prefix("refs/remotes/") {
            let Some((remote, branch)) = rest.split_once('/') else {
                return keep(None);
            };
            (
                true,
                branch.to_owned(),
                remote.to_owned(),
                format!("refs/heads/{branch}"),
                selected_ref.to_owned(),
            )
        } else {
            let branch = selected_ref
                .strip_prefix("refs/heads/")
                .unwrap_or(selected_ref);
            // Verify it is a local branch.
            if git(
                root,
                &[
                    "show-ref",
                    "--verify",
                    "--quiet",
                    &format!("refs/heads/{branch}"),
                ],
            )
            .is_err()
            {
                return keep(None);
            }
            let Ok(upstream) = git(
                root,
                &[
                    "rev-parse",
                    "--symbolic-full-name",
                    &format!("{branch}@{{u}}"),
                ],
            ) else {
                return keep(None);
            };
            let Some(rest) = upstream.strip_prefix("refs/remotes/") else {
                return keep(None);
            };
            let Some((remote, remote_branch)) = rest.split_once('/') else {
                return keep(None);
            };
            (
                false,
                branch.to_owned(),
                remote.to_owned(),
                format!("refs/heads/{remote_branch}"),
                upstream,
            )
        };

    let refspec = format!("+{remote_branch_ref}:{tracking_ref}");
    let fetch_outcome = run_program_bounded(
        "git",
        root,
        &["fetch", "--no-tags", "--", &remote_name, &refspec],
        None,
        LOCAL_BASE_FETCH_MAX_BYTES,
        LOCAL_BASE_FETCH_TIMEOUT,
        None,
    );
    match fetch_outcome {
        GitRunOutcome::Ok(_) | GitRunOutcome::OutputLimitExceeded(_) => {}
        GitRunOutcome::TimedOut => {
            return keep(Some(LocalWorktreeBaseNotice {
                source: "localWorktreeBaseFetchFailed".to_owned(),
                message: format!(
                    "Refreshing from {} timed out. The worktree starts from the branch state already on this machine.",
                    format_git_ref_label(&tracking_ref)
                ),
            }));
        }
        GitRunOutcome::Failed => {
            return keep(Some(LocalWorktreeBaseNotice {
                source: "localWorktreeBaseFetchFailed".to_owned(),
                message: format!(
                    "Refreshing from {} failed. The worktree starts from the branch state already on this machine.",
                    format_git_ref_label(&tracking_ref)
                ),
            }));
        }
    }

    let local_ref = format!("refs/heads/{branch_name}");
    if git(
        root,
        &[
            "rev-parse",
            "--verify",
            "--quiet",
            &format!("{local_ref}^{{commit}}"),
        ],
    )
    .is_err()
    {
        // Local branch does not exist (remote-only selection): refresh succeeded silently.
        let refreshed_oid = git(
            root,
            &[
                "rev-parse",
                "--verify",
                "--quiet",
                &format!("{tracking_ref}^{{commit}}"),
            ],
        )
        .unwrap_or_else(|_| selected_oid.to_owned());
        return (selected_ref.to_owned(), refreshed_oid, None);
    }

    let Ok(counts) = git(
        root,
        &[
            "rev-list",
            "--left-right",
            "--count",
            &format!("{local_ref}...{tracking_ref}"),
        ],
    ) else {
        return keep(None);
    };
    let mut parts = counts.split_whitespace();
    let (Some(ahead), Some(behind)) = (
        parts.next().and_then(|s| s.parse::<u64>().ok()),
        parts.next().and_then(|s| s.parse::<u64>().ok()),
    ) else {
        return keep(None);
    };

    let local_label = format_git_ref_label(&local_ref);
    let remote_label = format_git_ref_label(&tracking_ref);
    if ahead == 0 && behind == 0 {
        return keep(None);
    }
    if ahead == 0 {
        let Ok(remote_oid) = git(
            root,
            &[
                "rev-parse",
                "--verify",
                "--quiet",
                &format!("{tracking_ref}^{{commit}}"),
            ],
        ) else {
            return keep(None);
        };
        return (
            tracking_ref.clone(),
            remote_oid,
            Some(LocalWorktreeBaseNotice {
                source: "localWorktreeBaseFromRemote".to_owned(),
                message: format!(
                    "Local {local_label} is {} behind {remote_label}. The worktree starts from {remote_label}.",
                    commits_label(behind)
                ),
            }),
        );
    }
    if is_remote {
        let refreshed_oid = git(
            root,
            &[
                "rev-parse",
                "--verify",
                "--quiet",
                &format!("{tracking_ref}^{{commit}}"),
            ],
        )
        .unwrap_or_else(|_| selected_oid.to_owned());
        return (
            selected_ref.to_owned(),
            refreshed_oid,
            Some(LocalWorktreeBaseNotice {
                source: "localWorktreeBaseLocalUnused".to_owned(),
                message: format!(
                    "Local {local_label} has {} not on {remote_label}. The worktree starts from {remote_label} as selected, without them.",
                    commits_label(ahead)
                ),
            }),
        );
    }
    if behind > 0 {
        return keep(Some(LocalWorktreeBaseNotice {
            source: "localWorktreeBaseDiverged".to_owned(),
            message: format!(
                "Local {local_label} has {} not on {remote_label}, which has {} not on local. The worktree starts from local {local_label}.",
                commits_label(ahead),
                commits_label(behind)
            ),
        }));
    }
    keep(Some(LocalWorktreeBaseNotice {
        source: "localWorktreeBaseLocalAhead".to_owned(),
        message: format!(
            "Local {local_label} is {} ahead of {remote_label}. The worktree starts from local {local_label}.",
            commits_label(ahead)
        ),
    }))
}

/// The TypeScript daemon reads this file to find the repository behind a shared worktree.
fn write_local_source(repo_dir: &Path, root: &Path, now_ms: i64) -> PortResult<()> {
    let target = repo_dir.join("meta.json");
    if target.exists() {
        return Ok(());
    }
    let context = "Project group storage could not be written";
    let body = serde_json::json!({
        "kind": "local",
        "originalRootPath": root.to_string_lossy(),
        "createdAtMs": now_ms,
    });
    let scratch = repo_dir.join(".meta.json.tmp");
    fs::write(&scratch, format!("{body:#}\n")).map_err(io(context))?;
    fs::rename(&scratch, &target).map_err(io(context))
}

impl GitWorktreeManager {
    pub(super) fn checkout_group_member(
        &self,
        group_dir: &Path,
        session: &SessionId,
        checkout: ProjectGroupCheckout,
    ) -> PortResult<ProjectGroupWorktree> {
        if let Some(sub) = checkout.submodule.clone() {
            return self.checkout_submodule_member(group_dir, session, checkout, sub);
        }
        if !is_segment(&checkout.dir) || !is_session_id(&session.0) {
            return Err(invalid("Invalid project group member directory"));
        }
        let restore = validate_restore_branch_name(checkout.restore.as_deref())?;
        let base = checkout.base.as_deref().filter(|base| *base != "HEAD");
        let path = group_dir.join(&checkout.dir);
        if existing_entry(&path)? {
            let expected = match &checkout.source {
                ProjectGroupSource::Github { repository, .. } => {
                    fs::canonicalize(self.repos_root.join(format!(
                        "github---{}/bare.git",
                        repository.to_ascii_lowercase().replace('/', "---")
                    )))
                    .ok()
                }
                ProjectGroupSource::Local { root, .. } => resolve_common_git_repo_root(root),
            };
            let actual = resolve_common_git_repo_root(&path);
            if actual.is_none() || actual != expected {
                return Err(conflict(format!(
                    "Project group member belongs to another repository: {}",
                    checkout.dir
                )));
            }
            // Without a recorded branch no agent has run here yet.
            finish_interrupted_checkout(&path, restore.is_some())?;
            let recovered = match base {
                Some(_) => None,
                None => Some(git(&path, &["rev-parse", "HEAD"])?),
            };
            return Ok(ProjectGroupWorktree {
                branch: current_worktree_branch_name(&path),
                base: recovered,
                existed: true,
                local_base_notice: None,
            });
        }
        match checkout.source {
            ProjectGroupSource::Github {
                repository,
                environment,
            } => {
                let lease = self.prepare_github_group_member(
                    &repository,
                    environment.as_ref(),
                    session,
                    base,
                    restore.as_deref(),
                    &path,
                )?;
                let base = match (base, lease.base_branch) {
                    (Some(_), _) => None,
                    (None, Some(default)) => Some(default),
                    (None, None) => Some(git(&path, &["rev-parse", "HEAD"])?),
                };
                Ok(ProjectGroupWorktree {
                    branch: Some(lease.branch_name),
                    base,
                    existed: false,
                    local_base_notice: None,
                })
            }
            ProjectGroupSource::Local { repo_id, root } => {
                if !super::is_safe_project_id_segment(&repo_id) {
                    return Err(invalid("Invalid project group repository"));
                }
                let repo_dir = self.repos_root.join(&repo_id);
                fs::create_dir_all(repo_dir.join("cache"))
                    .map_err(io("Project group storage could not be created"))?;
                let lock = File::options()
                    .read(true)
                    .write(true)
                    .create(true)
                    .truncate(false)
                    .open(repo_dir.join("worktree.lock"))
                    .map_err(io("Project group storage could not be locked"))?;
                // Two sessions of one repository must not pick the same branch name.
                lock.lock()
                    .map_err(io("Project group storage could not be locked"))?;
                write_local_source(&repo_dir, &root, checkout.now_ms)?;
                add_local_worktree(&root, session, &path, base, restore)
            }
        }
    }
}

fn add_local_worktree(
    root: &Path,
    session: &SessionId,
    path: &Path,
    base: Option<&str>,
    restore: Option<String>,
) -> PortResult<ProjectGroupWorktree> {
    let target = path
        .to_str()
        .ok_or_else(|| invalid("Invalid project group member directory"))?;
    let add = |args: &[&str]| {
        git(root, args).or_else(|_| {
            // Only a registration whose directory is gone can be pruned.
            git(root, &["worktree", "prune"])?;
            git(root, args)
        })
    };
    if let Some(saved) = restore {
        if !branch_exists(root, &saved)? {
            return Err(PortError::new(
                PortErrorKind::NotFound,
                format!("Session restore branch not found: {saved}"),
            ));
        }
        add(&["worktree", "add", "--", target, &saved])?;
        let base = match base {
            Some(_) => None,
            None => Some(git(path, &["rev-parse", "HEAD"])?),
        };
        return Ok(ProjectGroupWorktree {
            branch: Some(saved),
            base,
            existed: false,
            local_base_notice: None,
        });
    }
    let (selected_base, selected_oid) = resolve_local_base(root, base)?;
    let (base, oid, local_base_notice) =
        refresh_local_worktree_base(root, &selected_base, &selected_oid);
    let branches = git(
        root,
        &["for-each-ref", "--format=%(refname:lstrip=2)", "refs/heads"],
    )?;
    // Session ids are ASCII here, so the slice cannot split a character.
    let short = &session.0[..session.0.len().min(12)];
    let branch = next_branch_name(&branches, "lody", short)
        .ok_or_else(|| conflict("No available session branch"))?;
    add(&["worktree", "add", "-b", &branch, "--", target, &oid])?;
    Ok(ProjectGroupWorktree {
        branch: Some(branch),
        base: Some(base),
        existed: false,
        local_base_notice,
    })
}

fn project_repository_url_identity(raw: &str) -> String {
    let trimmed = raw.trim().trim_end_matches('/');
    let gh = trimmed
        .strip_prefix("https://github.com/")
        .or_else(|| trimmed.strip_prefix("http://github.com/"))
        .or_else(|| trimmed.strip_prefix("ssh://git@github.com/"))
        .or_else(|| trimmed.strip_prefix("ssh://github.com/"))
        .or_else(|| trimmed.strip_prefix("git@github.com:"));
    if let Some(rest) = gh {
        let rest = rest.strip_suffix(".git").unwrap_or(rest);
        if let Some((owner, repo)) = rest.split_once('/')
            && !owner.is_empty()
            && !repo.is_empty()
            && !repo.contains('/')
        {
            return format!(
                "github:{}/{}",
                owner.to_ascii_lowercase(),
                repo.to_ascii_lowercase()
            );
        }
    }
    fs::canonicalize(trimmed)
        .map(|p| p.to_string_lossy().trim_end_matches('/').to_owned())
        .unwrap_or_else(|_| trimmed.to_owned())
}

fn can_reference_project_repository(
    repo_path: &Path,
    env: Option<&std::collections::BTreeMap<String, String>>,
) -> bool {
    let Ok(out) = git_with_env(
        repo_path,
        &[
            "rev-parse",
            "--path-format=absolute",
            "--git-dir",
            "--git-common-dir",
            "--is-shallow-repository",
        ],
        env,
    ) else {
        return false;
    };
    let mut lines = out.lines();
    let (Some(git_dir), Some(common_dir), Some(shallow)) =
        (lines.next(), lines.next(), lines.next())
    else {
        return false;
    };
    if git_dir != common_dir || shallow != "false" {
        return false;
    }
    let partial = Command::new("git")
        .args([
            "config",
            "--get-regexp",
            "^(remote\\..*\\.promisor|extensions\\.partialclone)$",
        ])
        .current_dir(repo_path)
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdin(Stdio::null())
        .output();
    match partial {
        Ok(out) => out.status.code() == Some(1) && out.stdout.is_empty(),
        Err(_) => false,
    }
}

struct InspectedSubmodule {
    commit: String,
    path: PathBuf,
    config_key: String,
}

fn inspect_project_submodule(
    parent_path: &Path,
    submodule_path: &str,
    expected_url: &str,
    env: Option<&std::collections::BTreeMap<String, String>>,
) -> PortResult<InspectedSubmodule> {
    if !is_safe_rel_path(submodule_path) {
        return Err(invalid("Invalid Project submodule path"));
    }
    let tree = git_with_env(
        parent_path,
        &["ls-tree", "-z", "HEAD", "--", submodule_path],
        env,
    )?;
    let rows: Vec<&str> = tree.split('\0').filter(|r| !r.is_empty()).collect();
    let commit = rows
        .first()
        .filter(|_| rows.len() == 1)
        .and_then(|row| row.strip_prefix("160000 commit "))
        .and_then(|rest| rest.split_once('\t'))
        .filter(|(oid, path)| {
            *path == submodule_path
                && (40..=64).contains(&oid.len())
                && oid.bytes().all(|b| b.is_ascii_hexdigit())
        })
        .map(|(oid, _)| oid.to_owned())
        .ok_or_else(|| {
            PortError::new(
                PortErrorKind::Conflict,
                "Project Member is not a gitlink in the parent revision",
            )
        })?;
    let committed_modules = git_with_env(parent_path, &["rev-parse", "HEAD:.gitmodules"], env)?;
    let working_modules = git_with_env(parent_path, &["hash-object", ".gitmodules"], env)?;
    if committed_modules != working_modules {
        return Err(conflict(
            "Project submodule configuration differs from the parent revision",
        ));
    }
    let entries = git_with_env(
        parent_path,
        &[
            "config",
            "--file",
            ".gitmodules",
            "--get-regexp",
            "^submodule\\..*\\.path$",
        ],
        env,
    )?;
    let config_key = entries
        .lines()
        .find_map(|line| {
            let (key, val) = line.split_once(char::is_whitespace)?;
            let prefix = key.strip_suffix(".path")?;
            (val.trim() == submodule_path).then(|| prefix.to_owned())
        })
        .ok_or_else(|| conflict("Project Member is absent from .gitmodules"))?;
    git_with_env(
        parent_path,
        &["submodule", "sync", "--", submodule_path],
        env,
    )?;
    git_with_env(
        parent_path,
        &["submodule", "init", "--", submodule_path],
        env,
    )?;
    let actual_url = git_with_env(
        parent_path,
        &["config", "--get", &format!("{config_key}.url")],
        env,
    )?;
    if project_repository_url_identity(&actual_url) != project_repository_url_identity(expected_url)
    {
        return Err(conflict(
            "Project submodule repository no longer matches the frozen Member",
        ));
    }
    Ok(InspectedSubmodule {
        commit,
        path: parent_path.join(submodule_path),
        config_key,
    })
}

impl GitWorktreeManager {
    fn checkout_submodule_member(
        &self,
        group_dir: &Path,
        session: &SessionId,
        checkout: ProjectGroupCheckout,
        sub: ProjectGroupSubmoduleTarget,
    ) -> PortResult<ProjectGroupWorktree> {
        if !is_safe_rel_path(&sub.parent_dir)
            || !is_safe_rel_path(&sub.submodule_path)
            || !is_session_id(&session.0)
        {
            return Err(invalid("Invalid project group submodule target"));
        }
        let restore = validate_restore_branch_name(checkout.restore.as_deref())?;
        let (repo_dir, repo_path, is_local, env) = match &checkout.source {
            ProjectGroupSource::Local { repo_id, root } => {
                if !super::is_safe_project_id_segment(repo_id) {
                    return Err(invalid("Invalid project group repository"));
                }
                let repo_dir = self.repos_root.join(repo_id);
                (repo_dir, root.clone(), true, None)
            }
            ProjectGroupSource::Github {
                repository,
                environment,
            } => {
                let repo_id = format!(
                    "github---{}",
                    repository.to_ascii_lowercase().replace('/', "---")
                );
                let repo_dir = self.repos_root.join(&repo_id);
                let bare = repo_dir.join("bare.git");
                (repo_dir, bare, false, environment.as_ref())
            }
        };
        fs::create_dir_all(repo_dir.join("cache"))
            .map_err(io("Project group storage could not be created"))?;
        let lock = File::options()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(repo_dir.join("worktree.lock"))
            .map_err(io("Project group storage could not be locked"))?;
        lock.lock()
            .map_err(io("Project group storage could not be locked"))?;

        let parent_path = group_dir.join(&sub.parent_dir);
        let member_path = parent_path.join(&sub.submodule_path);
        let short = &session.0[..session.0.len().min(12)];
        let expected_prefix = format!("lody/{short}");

        if member_path.join(".git").exists() {
            let actual_root = git_with_env(&member_path, &["rev-parse", "--show-toplevel"], env)?;
            if fs::canonicalize(&actual_root).ok() != fs::canonicalize(&member_path).ok() {
                return Err(conflict("Invalid project group submodule checkout"));
            }
            let current = current_worktree_branch_name(&member_path);
            let branch = current.or_else(|| {
                restore
                    .as_ref()
                    .filter(|b| branch_exists(&member_path, b).unwrap_or(false))
                    .cloned()
            });
            if let Some(branch) = branch
                && (restore.is_some()
                    || branch == expected_prefix
                    || branch.starts_with(&format!("{expected_prefix}-")))
            {
                let tree = git_with_env(
                    &parent_path,
                    &["ls-tree", "HEAD", "--", &sub.submodule_path],
                    env,
                )?;
                let commit = tree
                    .strip_prefix("160000 commit ")
                    .and_then(|rest| rest.split_whitespace().next())
                    .map(ToOwned::to_owned)
                    .ok_or_else(|| conflict("Project group member is no longer a submodule"))?;
                return Ok(ProjectGroupWorktree {
                    branch: Some(branch),
                    base: Some(commit),
                    existed: true,
                    local_base_notice: None,
                });
            }
            if !git_with_env(&member_path, &["status", "--porcelain"], env)?.is_empty() {
                return Err(conflict("Project group submodule has unrecorded changes"));
            }
        }

        if !is_local && !repo_path.exists() {
            fs::create_dir_all(&repo_dir)
                .map_err(io("Project group storage could not be created"))?;
            git_with_env(
                &repo_dir,
                &["init", "--bare", repo_path.to_string_lossy().as_ref()],
                env,
            )?;
        }

        let inspected =
            inspect_project_submodule(&parent_path, &sub.submodule_path, &sub.expected_url, env)?;
        let repo_path_str = repo_path.to_string_lossy().into_owned();
        if let Some(saved) = restore {
            let url_cfg = format!("{}.url={repo_path_str}", inspected.config_key);
            git_with_env(
                &parent_path,
                &[
                    "-c",
                    "protocol.file.allow=always",
                    "-c",
                    &url_cfg,
                    "submodule",
                    "update",
                    "--init",
                    "--",
                    &sub.submodule_path,
                ],
                env,
            )?;
            git_with_env(
                &inspected.path,
                &["remote", "set-url", "origin", &sub.expected_url],
                env,
            )?;
            git_with_env(
                &inspected.path,
                &[
                    "fetch",
                    "--no-tags",
                    &repo_path_str,
                    &format!("refs/heads/{saved}"),
                ],
                env,
            )?;
            if branch_exists(&inspected.path, &saved)? {
                let old = git_with_env(
                    &inspected.path,
                    &["rev-parse", &format!("refs/heads/{saved}")],
                    env,
                )?;
                let fetched = git_with_env(&inspected.path, &["rev-parse", "FETCH_HEAD"], env)?;
                if old != fetched {
                    return Err(conflict(
                        "Submodule restore branch differs from saved branch",
                    ));
                }
                git_with_env(&inspected.path, &["checkout", &saved], env)?;
            } else {
                git_with_env(
                    &inspected.path,
                    &["checkout", "-b", &saved, "FETCH_HEAD"],
                    env,
                )?;
            }
            return Ok(ProjectGroupWorktree {
                branch: Some(saved),
                base: Some(inspected.commit),
                existed: false,
                local_base_notice: None,
            });
        }

        let use_reference = is_local && can_reference_project_repository(&repo_path, env);
        let mut update_args = vec![
            "-c",
            "protocol.file.allow=always",
            "submodule",
            "update",
            "--init",
        ];
        if use_reference {
            update_args.push("--reference");
            update_args.push(&repo_path_str);
            update_args.push("--dissociate");
        }
        update_args.push("--");
        update_args.push(&sub.submodule_path);
        git_with_env(&parent_path, &update_args, env)?;

        let mut all_branches = git_with_env(
            &inspected.path,
            &["for-each-ref", "--format=%(refname:lstrip=2)", "refs/heads"],
            env,
        )?;
        if let Ok(persisted) = git_with_env(
            &repo_path,
            &["for-each-ref", "--format=%(refname:lstrip=2)", "refs/heads"],
            env,
        ) && !persisted.is_empty()
        {
            if !all_branches.is_empty() {
                all_branches.push('\n');
            }
            all_branches.push_str(&persisted);
        }
        let branch = next_branch_name(&all_branches, "lody", short)
            .ok_or_else(|| conflict("No available session branch"))?;
        git_with_env(
            &inspected.path,
            &["checkout", "-b", &branch, &inspected.commit],
            env,
        )?;
        Ok(ProjectGroupWorktree {
            branch: Some(branch),
            base: Some(inspected.commit),
            existed: false,
            local_base_notice: None,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(dir: &Path, args: &[&str]) -> String {
        git(dir, args).expect("git")
    }

    fn repository(dir: &Path) {
        fs::create_dir_all(dir).unwrap();
        run(dir, &["init", "-b", "main"]);
        run(dir, &["config", "user.email", "test@example.invalid"]);
        run(dir, &["config", "user.name", "Fixture"]);
        fs::write(dir.join("a.txt"), "one\n").unwrap();
        fs::write(dir.join("b.txt"), "two\n").unwrap();
        run(dir, &["add", "."]);
        run(dir, &["commit", "-m", "init"]);
    }

    fn checkout(root: &Path, restore: Option<&str>) -> ProjectGroupCheckout {
        ProjectGroupCheckout {
            source: ProjectGroupSource::Local {
                repo_id: "local---000000000000".into(),
                root: root.to_path_buf(),
            },
            dir: "web".into(),
            base: None,
            restore: restore.map(str::to_owned),
            submodule: None,
            now_ms: 1,
        }
    }

    /// The states an app quit leaves behind must all lead back to the same checkout, and
    /// files that may be a user's must survive.
    #[test]
    fn interrupted_member_checkouts_are_finished_without_losing_work() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let source = root.join("source");
        repository(&source);
        let repos = root.join("repos");
        let manager = GitWorktreeManager::new(&repos);
        let session = SessionId("12345678-90ab-cdef".into());
        let group = group_dir(&repos, "project-demo-1", &session, true)
            .unwrap()
            .unwrap();
        let web = group.join("web");
        fs::create_dir(&web).unwrap();
        let first = manager
            .checkout_group_member(&group, &session, checkout(&source, None))
            .unwrap();
        assert_eq!(first.branch.as_deref(), Some("lody/12345678-90a"));
        assert_eq!(first.base.as_deref(), Some("main"));

        let interrupt = |b: Option<&str>| {
            let admin = PathBuf::from(run(&web, &["rev-parse", "--absolute-git-dir"]));
            fs::write(admin.join("locked"), "initializing\n").unwrap();
            fs::rename(admin.join("index"), admin.join("index.lock")).unwrap();
            fs::remove_file(web.join("a.txt")).unwrap();
            if let Some(text) = b {
                fs::write(web.join("b.txt"), text).unwrap();
            }
        };
        // Before the branch was recorded: a half-written file is replaced.
        interrupt(Some("tw"));
        let again = manager
            .checkout_group_member(&group, &session, checkout(&source, None))
            .unwrap();
        assert_eq!(again.branch, first.branch);
        assert_eq!(run(&web, &["status", "--porcelain"]), "");

        // After it was recorded, the file on disk may be the user's.
        interrupt(Some("mine\n"));
        assert_eq!(
            inspect_member(&group, "web").unwrap(),
            ProjectGroupMemberState::Ready {
                branch: first.branch.clone()
            }
        );
        assert_eq!(fs::read_to_string(web.join("a.txt")).unwrap(), "one\n");
        assert_eq!(fs::read_to_string(web.join("b.txt")).unwrap(), "mine\n");

        // A deleted directory comes back from its branch, commits included.
        run(&web, &["commit", "-am", "work"]);
        fs::remove_dir_all(&web).unwrap();
        let restored = manager
            .checkout_group_member(&group, &session, checkout(&source, first.branch.as_deref()))
            .unwrap();
        assert_eq!(restored.branch, first.branch);
        assert_eq!(fs::read_to_string(web.join("b.txt")).unwrap(), "mine\n");

        // Unrelated files and a missing branch are refused, never replaced.
        run(
            &source,
            &["worktree", "remove", "--force", web.to_str().unwrap()],
        );
        fs::create_dir(&web).unwrap();
        fs::write(web.join("note"), "keep").unwrap();
        assert!(
            manager
                .checkout_group_member(&group, &session, checkout(&source, None))
                .is_err()
        );
        assert_eq!(fs::read_to_string(web.join("note")).unwrap(), "keep");
        fs::remove_dir_all(&web).unwrap();
        assert!(
            manager
                .checkout_group_member(&group, &session, checkout(&source, Some("lody/gone")))
                .is_err()
        );
    }

    /// A turn's changes name the repository they belong to.
    #[test]
    fn turn_changes_of_a_group_cover_each_repository() {
        use crate::LocalTurnDiffStore;
        use lody_ports::{DiffCaptureScope, DiffStorePort as _, TurnId, WorkspaceId};
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let repos = root.join("repos");
        let manager = GitWorktreeManager::new(&repos);
        let session = SessionId("12345678-90ab-cdef".into());
        let group = group_dir(&repos, "project-demo-1", &session, true)
            .unwrap()
            .unwrap();
        for (index, dir) in ["api", "web"].into_iter().enumerate() {
            let source = root.join(dir);
            repository(&source);
            let mut member = checkout(&source, None);
            member.source = ProjectGroupSource::Local {
                repo_id: format!("local---00000000000{index}"),
                root: source,
            };
            member.dir = dir.into();
            manager
                .checkout_group_member(&group, &session, member)
                .unwrap();
            fs::write(group.join(dir).join("a.txt"), format!("{dir}\n")).unwrap();
        }
        let summary = LocalTurnDiffStore::new(root.join("data"))
            .capture_turn_snapshot(
                &WorkspaceId("ws".into()),
                &session,
                &TurnId("t1".into()),
                &group,
                &DiffCaptureScope::UncommittedOnly,
                1_000,
            )
            .unwrap();
        let rows: Vec<_> = summary
            .files
            .iter()
            .map(|file| (file.relative_path.as_str(), file.additions, file.deletions))
            .collect();
        assert_eq!(rows, [("api/a.txt", 1, 1), ("web/a.txt", 1, 1)]);
    }
}
