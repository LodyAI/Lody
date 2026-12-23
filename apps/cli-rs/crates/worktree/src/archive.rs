//! Safe archive backup commit and removal of a session worktree directory.
//!
//! Matches `archiveWorktree` in `worktree-manager.ts` plus the agreed Rust keep conditions:
//! - Never delete anything outside `<repos_root>/<repo>/worktrees/<session_id>`.
//! - Always preserve the branch; report the real branch name reported by Git.
//! - Keep the worktree when its repository cannot be resolved through Git, when it is not on a
//!   named branch (detached HEAD), when the backup commit fails (including a failing hook), or
//!   when the worktree is still dirty after the backup commit.
//! - Discard sibling `reclaimed/<session_id>*` and `artifact-cleaned/<session_id>` on removal.

use crate::bounded_git::{GitRunOutcome, run_program_bounded};
use crate::project_fs::sanitize_worktree_session_id;
use crate::resolve_common_git_repo_root;
use lody_ports::{ArchiveBackupOutcome, PortError, PortErrorKind, PortResult, SessionId};
use lody_telemetry::ResultObserveExt as _;
use std::ffi::OsString;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::Duration;

const GIT_TIMEOUT: Duration = Duration::from_secs(60);
const GIT_MAX_OUTPUT: usize = 64 * 1024 * 1024;
const BACKUP_AUTHOR_NAME: &str = "Lody";
const BACKUP_AUTHOR_EMAIL: &str = "lody@local";

fn verify_contained_worktree(
    repos_root: &Path,
    worktree_path: &Path,
    session_id: &str,
) -> PortResult<(PathBuf, String)> {
    let safe_sid = sanitize_worktree_session_id(&SessionId(session_id.to_string()))?;
    let stat = worktree_path.symlink_metadata().map_err(|err| {
        PortError::new(
            PortErrorKind::InvalidInput,
            format!("worktree missing: {err}"),
        )
    })?;
    if stat.is_symlink() || !stat.is_dir() {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "Refusing to operate on non-directory or symlinked worktree path",
        ));
    }
    let file_name = worktree_path
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| {
            PortError::new(
                PortErrorKind::InvalidInput,
                "Invalid worktree directory name",
            )
        })?;
    if file_name != safe_sid {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "Worktree directory name does not match session id",
        ));
    }
    let worktrees_dir = worktree_path
        .parent()
        .ok_or_else(|| PortError::new(PortErrorKind::InvalidInput, "Invalid worktree parent"))?;
    if worktrees_dir.file_name().and_then(|n| n.to_str()) != Some("worktrees") {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "Refusing to remove directory outside a worktrees/ tree",
        ));
    }
    let canonical_repos = fs::canonicalize(repos_root).map_err(|err| {
        PortError::new(
            PortErrorKind::InvalidInput,
            format!("repos root unavailable: {err}"),
        )
    })?;
    let canonical_wt = fs::canonicalize(worktree_path).map_err(|err| {
        PortError::new(
            PortErrorKind::InvalidInput,
            format!("worktree path cannot be resolved: {err}"),
        )
    })?;
    let rel = canonical_wt.strip_prefix(&canonical_repos).map_err(|_| {
        PortError::new(
            PortErrorKind::InvalidInput,
            "Refusing to remove directory outside managed repos root",
        )
    })?;
    if rel.components().count() != 3 {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "Refusing to remove unexpected path depth inside repos root",
        ));
    }
    Ok((canonical_wt, safe_sid))
}

fn read_git_ok(dir: &Path, args: &[&str]) -> Option<Vec<u8>> {
    match run_program_bounded("git", dir, args, None, GIT_MAX_OUTPUT, GIT_TIMEOUT, None) {
        GitRunOutcome::Ok(out) => Some(out),
        GitRunOutcome::TimedOut | GitRunOutcome::OutputLimitExceeded(_) | GitRunOutcome::Failed => {
            None
        }
    }
}

fn current_named_branch(worktree_path: &Path) -> Option<String> {
    let bytes = read_git_ok(
        worktree_path,
        &[
            "--no-optional-locks",
            "symbolic-ref",
            "--quiet",
            "--short",
            "HEAD",
        ],
    )?;
    let text = String::from_utf8(bytes).ok()?;
    let trimmed = text.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_string())
}

fn is_dirty(worktree_path: &Path) -> Option<bool> {
    let bytes = read_git_ok(
        worktree_path,
        &["--no-optional-locks", "status", "--porcelain", "-z"],
    )?;
    Some(!bytes.is_empty())
}

fn has_unsaved_submodule_commits(worktree_path: &Path) -> Option<bool> {
    let status_bytes = read_git_ok(worktree_path, &["submodule", "status", "--recursive"])?;
    let status_text = String::from_utf8_lossy(&status_bytes);
    if status_text
        .lines()
        .any(|line| line.starts_with('+') || line.starts_with('U'))
    {
        return Some(true);
    }
    let unpushed_bytes = read_git_ok(
        worktree_path,
        &[
            "submodule",
            "foreach",
            "--recursive",
            "--quiet",
            "git rev-list --max-count=1 HEAD --branches --not --remotes",
        ],
    )?;
    Some(!String::from_utf8_lossy(&unpushed_bytes).trim().is_empty())
}

fn verify_repo_root(worktree_path: &Path) -> Option<PathBuf> {
    let repo_dir = resolve_common_git_repo_root(worktree_path)?;
    if !repo_dir.is_dir() {
        return None;
    }
    read_git_ok(
        &repo_dir,
        &["--no-optional-locks", "rev-parse", "--git-dir"],
    )?;
    Some(repo_dir)
}

fn run_backup_commit(worktree_path: &Path, session_id: &str) -> Result<bool, &'static str> {
    let Some(dirty) = is_dirty(worktree_path) else {
        return Err("status_failed");
    };
    if !dirty {
        return Ok(false);
    }
    if read_git_ok(worktree_path, &["add", "-A"]).is_none() {
        return Err("backup_stage_failed");
    }
    let Some(cached) = read_git_ok(worktree_path, &["diff", "--cached", "--name-only", "-z"])
    else {
        return Err("backup_diff_failed");
    };
    if cached.is_empty() {
        return Ok(false);
    }
    let short_sid: String = session_id.chars().take(8).collect();
    let msg = format!("chore: archive backup for session {short_sid}");
    // Keep repository hooks enabled so a failing hook preserves the worktree (matches TS).
    let status = Command::new("git")
        .args(["-c", "commit.gpgsign=false", "commit", "-m", &msg])
        .current_dir(worktree_path)
        .env("GIT_AUTHOR_NAME", BACKUP_AUTHOR_NAME)
        .env("GIT_AUTHOR_EMAIL", BACKUP_AUTHOR_EMAIL)
        .env("GIT_COMMITTER_NAME", BACKUP_AUTHOR_NAME)
        .env("GIT_COMMITTER_EMAIL", BACKUP_AUTHOR_EMAIL)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map_err(|_| "backup_commit_failed")?;
    if !status.success() {
        return Err("backup_commit_failed");
    }
    Ok(true)
}

pub(crate) fn inspect_and_backup_worktree_for_archive(
    repos_root: &Path,
    worktree_path: &Path,
    session_id: &str,
) -> PortResult<ArchiveBackupOutcome> {
    if worktree_path.symlink_metadata().is_err() {
        return Ok(ArchiveBackupOutcome::Missing);
    }
    let (canonical_wt, safe_sid) =
        verify_contained_worktree(repos_root, worktree_path, session_id)?;
    if verify_repo_root(&canonical_wt).is_none() {
        return Ok(ArchiveBackupOutcome::Retained {
            reason: "repo_not_found",
            branch_name: None,
            backup_commit_created: false,
        });
    }
    let Some(branch_name) = current_named_branch(&canonical_wt) else {
        return Ok(ArchiveBackupOutcome::Retained {
            reason: "not_on_branch",
            branch_name: None,
            backup_commit_created: false,
        });
    };
    if has_unsaved_submodule_commits(&canonical_wt) != Some(false) {
        return Ok(ArchiveBackupOutcome::Retained {
            reason: "submodule_unsaved_commits",
            branch_name: Some(branch_name),
            backup_commit_created: false,
        });
    }
    let backup_commit_created = match run_backup_commit(&canonical_wt, &safe_sid) {
        Ok(created) => created,
        Err(reason) => {
            return Ok(ArchiveBackupOutcome::Retained {
                reason,
                branch_name: Some(branch_name),
                backup_commit_created: false,
            });
        }
    };
    match is_dirty(&canonical_wt) {
        Some(false) => Ok(ArchiveBackupOutcome::ReadyToRemove {
            branch_name,
            backup_commit_created,
        }),
        _ => Ok(ArchiveBackupOutcome::Retained {
            reason: "still_dirty_after_backup",
            branch_name: Some(branch_name),
            backup_commit_created,
        }),
    }
}

pub(crate) fn remove_archived_worktree(
    repos_root: &Path,
    worktree_path: &Path,
    session_id: &str,
    expected_branch: &str,
) -> PortResult<()> {
    if worktree_path.symlink_metadata().is_err() {
        return discard_worktree_local_artifacts(repos_root, worktree_path);
    }
    let (canonical_wt, _) = verify_contained_worktree(repos_root, worktree_path, session_id)?;
    let Some(repo_dir) = verify_repo_root(&canonical_wt) else {
        return Err(PortError::new(
            PortErrorKind::Unavailable,
            "Owning repository could not be resolved; keeping worktree",
        ));
    };
    if current_named_branch(&canonical_wt).as_deref() != Some(expected_branch) {
        return Err(PortError::new(
            PortErrorKind::Conflict,
            "Worktree branch changed before removal; keeping worktree",
        ));
    }
    if is_dirty(&canonical_wt) != Some(false) {
        return Err(PortError::new(
            PortErrorKind::Conflict,
            "Worktree became dirty before removal; keeping worktree",
        ));
    }
    if has_unsaved_submodule_commits(&canonical_wt) != Some(false) {
        return Err(PortError::new(
            PortErrorKind::Conflict,
            "Submodule has unsaved commits; keeping worktree",
        ));
    }
    let wt_str = canonical_wt.to_string_lossy();
    Command::new("git")
        .args(["worktree", "remove", "--force", "--", wt_str.as_ref()])
        .current_dir(&repo_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .log_debug_if_err("worktree.archive_git_remove");
    if canonical_wt.exists() {
        fs::remove_dir_all(&canonical_wt).map_err(|err| {
            PortError::new(
                PortErrorKind::Unavailable,
                format!("Failed to remove archived worktree directory: {err}"),
            )
        })?;
    }
    discard_worktree_local_artifacts(repos_root, worktree_path)
}

pub(crate) fn discard_worktree_local_artifacts(
    repos_root: &Path,
    worktree_path: &Path,
) -> PortResult<()> {
    let (Some(repo_dir), Some(session_os)) = (
        worktree_path.parent().and_then(Path::parent),
        worktree_path.file_name(),
    ) else {
        return Ok(());
    };
    let Some(session_str) = session_os.to_str() else {
        return Ok(());
    };
    let Ok(canonical_repos) = fs::canonicalize(repos_root) else {
        return Ok(());
    };
    let Ok(canonical_repo) = fs::canonicalize(repo_dir) else {
        return Ok(());
    };
    if canonical_repo.parent() != Some(canonical_repos.as_path()) {
        return Ok(());
    }

    let reclaimed_dir = canonical_repo.join("reclaimed");
    if let Ok(entries) = fs::read_dir(&reclaimed_dir) {
        let prefix = format!("{session_str}.");
        for entry in entries.flatten() {
            let name: OsString = entry.file_name();
            let name_str = name.to_string_lossy();
            if name_str == session_str || name_str.starts_with(&prefix) {
                remove_any(&entry.path()).log_debug_if_err("worktree.discard_reclaimed");
            }
        }
    }
    let marker = canonical_repo.join("artifact-cleaned").join(session_str);
    remove_any(&marker).log_debug_if_err("worktree.discard_artifact_marker");
    Ok(())
}

fn remove_any(path: &Path) -> io::Result<()> {
    match path.symlink_metadata() {
        Ok(stat) if stat.is_dir() => fs::remove_dir_all(path),
        Ok(_) => fs::remove_file(path),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(err),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::GitWorktreeManager;
    use lody_ports::{LocalProjectId, SessionId, WorktreePort};

    fn git(dir: &Path, args: &[&str]) {
        let status = Command::new("git")
            .args(args)
            .current_dir(dir)
            .env("GIT_AUTHOR_NAME", "Test")
            .env("GIT_AUTHOR_EMAIL", "test@example.com")
            .env("GIT_COMMITTER_NAME", "Test")
            .env("GIT_COMMITTER_EMAIL", "test@example.com")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .expect("git runs");
        assert!(status.success(), "git {args:?} failed");
    }

    fn setup_repo_and_worktree(tmp: &Path, sid: &str) -> (PathBuf, PathBuf, PathBuf, String) {
        let repos_root = tmp.join("repos");
        let project = tmp.join("project");
        fs::create_dir_all(&project).expect("mkdir project");
        git(&project, &["init", "-b", "main"]);
        fs::write(project.join("README.md"), "hello\n").expect("write readme");
        git(&project, &["add", "."]);
        git(&project, &["commit", "-m", "init"]);

        let mgr = GitWorktreeManager::new(&repos_root);
        let lease = mgr
            .acquire_worktree(
                &LocalProjectId("proj-1".into()),
                &project,
                &SessionId(sid.into()),
                Some("main"),
            )
            .expect("acquire worktree");
        (repos_root, project, lease.worktree_path, lease.branch_name)
    }

    #[test]
    fn backs_up_dirty_worktree_keeps_branch_reports_renamed_branch_and_discards_ignored() {
        let tmp = tempfile::tempdir().expect("tmp");
        let (repos_root, project, wt, orig_branch) = setup_repo_and_worktree(tmp.path(), "s-ok");
        git(&wt, &["checkout", "-m", "-b", "renamed-branch"]);
        assert_ne!(orig_branch, "renamed-branch");

        fs::write(wt.join("work.txt"), "uncommitted\n").expect("write work");
        let held = repos_root.join("proj-1/reclaimed/s-ok");
        fs::create_dir_all(&held).expect("mkdir held");
        fs::write(held.join(".env"), "secret").expect("write held");
        let marker = repos_root.join("proj-1/artifact-cleaned/s-ok");
        fs::create_dir_all(marker.parent().expect("parent")).expect("mkdir marker");
        fs::write(&marker, "1\n").expect("write marker");

        let outcome = inspect_and_backup_worktree_for_archive(&repos_root, &wt, "s-ok")
            .expect("backup outcome");
        assert_eq!(
            outcome,
            ArchiveBackupOutcome::ReadyToRemove {
                branch_name: "renamed-branch".to_string(),
                backup_commit_created: true,
            }
        );

        remove_archived_worktree(&repos_root, &wt, "s-ok", "renamed-branch").expect("remove");
        assert!(!wt.exists(), "worktree directory must be removed");
        assert!(
            !held.exists(),
            "reclaimed files must be discarded on archive"
        );
        assert!(
            !marker.exists(),
            "artifact marker must be discarded on archive"
        );

        // Branch and backup commit are preserved in the owning repo.
        let show = Command::new("git")
            .args(["show", "renamed-branch:work.txt"])
            .current_dir(&project)
            .output()
            .expect("git show");
        assert!(show.status.success(), "backup commit must remain on branch");
        assert_eq!(String::from_utf8_lossy(&show.stdout), "uncommitted\n");
    }

    #[test]
    fn keeps_worktree_when_detached_head() {
        let tmp = tempfile::tempdir().expect("tmp");
        let (repos_root, _project, wt, _branch) = setup_repo_and_worktree(tmp.path(), "s-detached");
        git(&wt, &["checkout", "--detach", "HEAD"]);
        fs::write(wt.join("keep.txt"), "data\n").expect("write");

        let outcome = inspect_and_backup_worktree_for_archive(&repos_root, &wt, "s-detached")
            .expect("outcome");
        assert!(matches!(
            outcome,
            ArchiveBackupOutcome::Retained {
                reason: "not_on_branch",
                ..
            }
        ));
        assert!(wt.exists());
    }

    #[cfg(unix)]
    #[test]
    fn keeps_worktree_when_backup_commit_hook_fails() {
        use std::os::unix::fs::PermissionsExt;

        let tmp = tempfile::tempdir().expect("tmp");
        let (repos_root, project, wt, branch) = setup_repo_and_worktree(tmp.path(), "s-hook");
        let hook = project.join(".git/hooks/pre-commit");
        fs::write(&hook, "#!/bin/sh\nexit 1\n").expect("write hook");
        fs::set_permissions(&hook, fs::Permissions::from_mode(0o755)).expect("chmod hook");
        fs::write(wt.join("unsaved.txt"), "must survive\n").expect("write");

        let outcome =
            inspect_and_backup_worktree_for_archive(&repos_root, &wt, "s-hook").expect("outcome");
        assert_eq!(
            outcome,
            ArchiveBackupOutcome::Retained {
                reason: "backup_commit_failed",
                branch_name: Some(branch),
                backup_commit_created: false,
            }
        );
        assert!(wt.exists());
        assert_eq!(
            fs::read_to_string(wt.join("unsaved.txt")).expect("read"),
            "must survive\n"
        );
    }

    #[test]
    fn keeps_worktree_when_owning_repository_is_gone() {
        let tmp = tempfile::tempdir().expect("tmp");
        let (repos_root, project, wt, _branch) = setup_repo_and_worktree(tmp.path(), "s-norepo");
        fs::write(wt.join("only_copy.txt"), "precious\n").expect("write");
        fs::remove_dir_all(&project).expect("delete repo");

        let outcome =
            inspect_and_backup_worktree_for_archive(&repos_root, &wt, "s-norepo").expect("outcome");
        assert_eq!(
            outcome,
            ArchiveBackupOutcome::Retained {
                reason: "repo_not_found",
                branch_name: None,
                backup_commit_created: false,
            }
        );
        assert!(wt.exists());
    }

    #[test]
    fn refuses_to_remove_directory_outside_managed_repos_root() {
        let tmp = tempfile::tempdir().expect("tmp");
        let repos_root = tmp.path().join("repos");
        fs::create_dir_all(&repos_root).expect("mkdir repos");
        let outside = tmp.path().join("worktrees/s-escape");
        fs::create_dir_all(&outside).expect("mkdir outside");
        assert!(
            inspect_and_backup_worktree_for_archive(&repos_root, &outside, "s-escape").is_err()
        );
        assert!(remove_archived_worktree(&repos_root, &outside, "s-escape", "main").is_err());
        assert!(outside.exists());
    }

    #[test]
    fn keeps_worktree_when_still_dirty_after_backup_due_to_nested_repo() {
        let tmp = tempfile::tempdir().expect("tmp");
        let (repos_root, _project, wt, branch) = setup_repo_and_worktree(tmp.path(), "s-dirty");
        let nested = wt.join("nested");
        fs::create_dir_all(&nested).expect("mkdir nested");
        git(&nested, &["init", "-b", "main"]);
        fs::write(nested.join("init.txt"), "base\n").expect("write nested base");
        git(&nested, &["add", "."]);
        git(&nested, &["commit", "-m", "nested init"]);
        fs::write(nested.join("sub.txt"), "uncommitted nested\n").expect("write nested");

        let outcome =
            inspect_and_backup_worktree_for_archive(&repos_root, &wt, "s-dirty").expect("outcome");
        assert_eq!(
            outcome,
            ArchiveBackupOutcome::Retained {
                reason: "still_dirty_after_backup",
                branch_name: Some(branch),
                backup_commit_created: true,
            }
        );
        assert!(wt.exists());
    }

    #[test]
    fn keeps_worktree_when_submodule_has_unsaved_commit() {
        let tmp = tempfile::tempdir().expect("tmp");
        let sub_origin = tmp.path().join("sub-origin");
        fs::create_dir_all(&sub_origin).expect("mkdir sub");
        git(&sub_origin, &["init", "-b", "main"]);
        fs::write(sub_origin.join("sub.txt"), "v1\n").expect("write sub");
        git(&sub_origin, &["add", "."]);
        git(&sub_origin, &["commit", "-m", "sub init"]);

        let (repos_root, project, wt, branch) = setup_repo_and_worktree(tmp.path(), "s-sub");
        // Allow local file:// transport only for this temp-dir git submodule fixture.
        git(
            &project,
            &[
                "-c",
                "protocol.file.allow=always",
                "submodule",
                "add",
                sub_origin.to_str().expect("utf8 path"),
                "sub",
            ],
        );
        git(&project, &["commit", "-m", "add submodule"]);
        git(&wt, &["merge", "--ff-only", "main"]);
        git(
            &wt,
            &[
                "-c",
                "protocol.file.allow=always",
                "submodule",
                "update",
                "--init",
                "sub",
            ],
        );

        // Advance submodule HEAD with a commit not recorded in the parent gitlink.
        let sub_wt = wt.join("sub");
        fs::write(sub_wt.join("sub.txt"), "v2\n").expect("edit sub");
        git(&sub_wt, &["add", "sub.txt"]);
        git(&sub_wt, &["commit", "-m", "sub unsaved commit"]);

        let outcome =
            inspect_and_backup_worktree_for_archive(&repos_root, &wt, "s-sub").expect("outcome");
        assert_eq!(
            outcome,
            ArchiveBackupOutcome::Retained {
                reason: "submodule_unsaved_commits",
                branch_name: Some(branch),
                backup_commit_created: false,
            }
        );
        assert!(
            wt.exists(),
            "worktree with unsaved submodule commit must stay"
        );
        assert_eq!(
            fs::read_to_string(sub_wt.join("sub.txt")).expect("read"),
            "v2\n"
        );
    }

    fn setup_worktree_with_bare_submodule(
        tmp: &Path,
        sid: &str,
    ) -> (PathBuf, PathBuf, PathBuf, String) {
        let sub_bare = tmp.join("sub-origin.git");
        fs::create_dir_all(&sub_bare).expect("mkdir bare");
        git(&sub_bare, &["init", "--bare", "-b", "main"]);

        let sub_seed = tmp.join("sub-seed");
        fs::create_dir_all(&sub_seed).expect("mkdir seed");
        git(&sub_seed, &["init", "-b", "main"]);
        fs::write(sub_seed.join("sub.txt"), "v1\n").expect("write sub");
        git(&sub_seed, &["add", "."]);
        git(&sub_seed, &["commit", "-m", "sub init"]);
        git(
            &sub_seed,
            &[
                "remote",
                "add",
                "origin",
                sub_bare.to_str().expect("utf8 path"),
            ],
        );
        git(&sub_seed, &["push", "-u", "origin", "main"]);

        let (repos_root, project, wt, branch) = setup_repo_and_worktree(tmp, sid);
        git(
            &project,
            &[
                "-c",
                "protocol.file.allow=always",
                "submodule",
                "add",
                sub_bare.to_str().expect("utf8 path"),
                "sub",
            ],
        );
        git(&project, &["commit", "-m", "add submodule"]);
        git(&wt, &["merge", "--ff-only", "main"]);
        git(
            &wt,
            &[
                "-c",
                "protocol.file.allow=always",
                "submodule",
                "update",
                "--init",
                "sub",
            ],
        );
        (repos_root, project, wt, branch)
    }

    #[test]
    fn keeps_worktree_when_submodule_commit_is_committed_in_parent_but_unpushed() {
        let tmp = tempfile::tempdir().expect("tmp");
        let (repos_root, _project, wt, branch) =
            setup_worktree_with_bare_submodule(tmp.path(), "s-sub-unpushed");

        let sub_wt = wt.join("sub");
        fs::write(sub_wt.join("sub.txt"), "v2-unpushed\n").expect("edit sub");
        git(&sub_wt, &["add", "sub.txt"]);
        git(&sub_wt, &["commit", "-m", "sub local commit"]);
        // Commit the updated gitlink in the parent so `git submodule status` shows ' '.
        git(&wt, &["add", "sub"]);
        git(&wt, &["commit", "-m", "bump submodule gitlink"]);

        let outcome = inspect_and_backup_worktree_for_archive(&repos_root, &wt, "s-sub-unpushed")
            .expect("outcome");
        assert_eq!(
            outcome,
            ArchiveBackupOutcome::Retained {
                reason: "submodule_unsaved_commits",
                branch_name: Some(branch),
                backup_commit_created: false,
            }
        );
        assert!(wt.exists(), "unpushed submodule commit must keep worktree");
    }

    #[test]
    fn removes_worktree_when_submodule_commit_is_pushed_and_committed_in_parent() {
        let tmp = tempfile::tempdir().expect("tmp");
        let (repos_root, _project, wt, branch) =
            setup_worktree_with_bare_submodule(tmp.path(), "s-sub-pushed");

        let sub_wt = wt.join("sub");
        fs::write(sub_wt.join("sub.txt"), "v2-pushed\n").expect("edit sub");
        git(&sub_wt, &["add", "sub.txt"]);
        git(&sub_wt, &["commit", "-m", "sub pushed commit"]);
        git(&sub_wt, &["push", "origin", "HEAD:refs/heads/main"]);
        git(&wt, &["add", "sub"]);
        git(&wt, &["commit", "-m", "bump submodule gitlink"]);

        let outcome = inspect_and_backup_worktree_for_archive(&repos_root, &wt, "s-sub-pushed")
            .expect("outcome");
        assert_eq!(
            outcome,
            ArchiveBackupOutcome::ReadyToRemove {
                branch_name: branch.clone(),
                backup_commit_created: false,
            }
        );
        remove_archived_worktree(&repos_root, &wt, "s-sub-pushed", &branch).expect("remove");
        assert!(!wt.exists(), "pushed submodule worktree should be removed");
    }
}
