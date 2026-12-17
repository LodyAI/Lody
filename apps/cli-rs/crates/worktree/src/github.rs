use super::{GitWorktreeManager, current_worktree_branch_name, resolve_common_git_repo_root};
use lody_ports::backend::GithubRepository;
use lody_ports::{LocalProjectId, PortError, PortErrorKind, PortResult, SessionId, WorktreeLease};
use std::fs::{self, File};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

fn unavailable(_: std::io::Error) -> PortError {
    PortError::new(
        PortErrorKind::Unavailable,
        "GitHub worktree storage unavailable",
    )
}

fn git(dir: &Path, args: &[&str]) -> PortResult<String> {
    run_git(dir, args, None)
}

fn run_git(
    dir: &Path,
    args: &[&str],
    environment: Option<&std::collections::BTreeMap<String, String>>,
) -> PortResult<String> {
    let mut command = Command::new("git");
    if let Some(env) = environment {
        command.env_clear().envs(env).args([
            "-c",
            "credential.helper=",
            "-c",
            "http.followRedirects=false",
            "-c",
            "http.sslVerify=true",
        ]);
    }
    let out = command
        .current_dir(dir)
        .env("GIT_TERMINAL_PROMPT", "0")
        .args([
            "-c",
            "core.hooksPath=/dev/null",
            "-c",
            "http.lowSpeedLimit=1",
            "-c",
            "http.lowSpeedTime=60",
        ])
        .args(args)
        .stdin(Stdio::null())
        .output()
        .map_err(unavailable)?;
    if !out.status.success() {
        // Never propagate raw stderr, which may include credential-bearing URLs.
        if matches!(args[0], "clone" | "fetch" | "ls-remote") {
            let err = String::from_utf8_lossy(&out.stderr).to_ascii_lowercase();
            if [
                "authentication failed",
                "could not read username",
                "terminal prompts disabled",
                "repository not found",
                "returned error: 403",
                "returned error: 401",
            ]
            .iter()
            .any(|m| err.contains(m))
            {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "GitHub access denied. Check repository access for the workspace GitHub App.",
                ));
            }
        }
        return Err(PortError::new(
            PortErrorKind::Unavailable,
            format!("GitHub git {} failed", args[0]),
        ));
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_owned())
}

fn reject_symlink(path: &Path) -> PortResult<()> {
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.is_symlink() => Err(PortError::new(
            PortErrorKind::Conflict,
            "Unsafe GitHub cache path",
        )),
        Ok(_) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(unavailable(e)),
    }
}

fn managed_dir(parent: &Path, name: &str) -> PortResult<PathBuf> {
    let dir = parent.join(name);
    reject_symlink(&dir)?;
    fs::create_dir_all(&dir).map_err(unavailable)?;
    Ok(dir)
}

fn allocate_branch(bare: &Path, sid: &str) -> PortResult<String> {
    let branches = git(
        bare,
        &["for-each-ref", "--format=%(refname:lstrip=2)", "refs/heads"],
    )?;
    let short = &sid[..sid.len().min(8)];
    let blocked = branches.lines().any(|name| name == "session");
    for n in 1..=1000 {
        let candidate = if n == 1 {
            format!("session/{short}")
        } else if blocked {
            format!("session-{n}/{short}")
        } else {
            format!("session/{short}-{n}")
        };
        if !branches.lines().any(|name| {
            name == candidate
                || name.starts_with(&format!("{candidate}/"))
                || candidate.starts_with(&format!("{name}/"))
        }) {
            return Ok(candidate);
        }
    }
    Err(PortError::new(
        PortErrorKind::Conflict,
        "No available GitHub session branch",
    ))
}

impl GitWorktreeManager {
    /// Create a separate branch on the target host. The source URL is never
    /// taken from MCP input. Git uses the host's non-interactive credentials.
    pub fn prepare_github_worktree(
        &self,
        repo: &str,
        session: &SessionId,
        branch: Option<&str>,
    ) -> PortResult<WorktreeLease> {
        self.prepare_or_restore_github_worktree(repo, session, branch, None)
    }

    pub(super) fn prepare_or_restore_github_worktree(
        &self,
        repo: &str,
        session: &SessionId,
        branch: Option<&str>,
        restore: Option<&str>,
    ) -> PortResult<WorktreeLease> {
        self.prepare_from_origin(
            repo,
            session,
            branch,
            &format!("https://github.com/{repo}.git"),
            restore,
            None,
        )
    }

    pub(super) fn prepare_private_github_worktree(
        &self,
        checkout: lody_ports::execution::GithubCheckout,
        session: &SessionId,
        branch: Option<&str>,
        restore: Option<&str>,
    ) -> PortResult<WorktreeLease> {
        let repo = checkout.repository;
        self.prepare_from_origin(
            &repo,
            session,
            branch,
            &format!("https://github.com/{repo}.git"),
            restore,
            Some(&checkout.environment),
        )
    }

    fn prepare_from_origin(
        &self,
        repo: &str,
        session: &SessionId,
        branch: Option<&str>,
        origin: &str,
        restore: Option<&str>,
        environment: Option<&std::collections::BTreeMap<String, String>>,
    ) -> PortResult<WorktreeLease> {
        let remote_git = |dir: &Path, args: &[&str]| run_git(dir, args, environment);
        let sid = &session.0;
        if !GithubRepository::valid_full_name(repo)
            || sid.len() > 128
            || !sid
                .as_bytes()
                .first()
                .is_some_and(u8::is_ascii_alphanumeric)
            || !sid
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
        {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "Invalid GitHub repository or session ID",
            ));
        }
        for name in branch.into_iter().chain(restore) {
            if name.starts_with('-')
                || name == "HEAD"
                || git(
                    Path::new("."),
                    &["check-ref-format", &format!("refs/heads/{name}")],
                )
                .is_err()
            {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "Invalid GitHub branch",
                ));
            }
        }
        let project_id = LocalProjectId(format!(
            "github---{}",
            repo.to_ascii_lowercase().replace('/', "---")
        ));
        let dir = managed_dir(&self.repos_root, &project_id.0)?;
        let dir = fs::canonicalize(dir).map_err(unavailable)?;
        let lock_path = dir.join("worktree.lock");
        reject_symlink(&lock_path)?;
        let lock = File::options()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(lock_path)
            .map_err(unavailable)?;
        lock.try_lock()
            .map_err(|_| PortError::retryable("GitHub cache busy", None))?;
        let bare = dir.join("bare.git");
        let wt = managed_dir(&dir, "worktrees")?.join(sid);
        reject_symlink(&bare)?;
        reject_symlink(&wt)?;
        let lease = |branch_name, base_branch| WorktreeLease {
            session_id: session.clone(),
            project_id,
            branch_name,
            base_branch,
            worktree_path: wt.clone(),
        };
        if bare.exists() {
            let actual = git(
                &bare,
                &["config", "--local", "--get-all", "remote.origin.url"],
            )?;
            if !actual.eq_ignore_ascii_case(origin)
                || git(&bare, &["rev-parse", "--is-bare-repository"])? != "true"
            {
                return Err(PortError::new(
                    PortErrorKind::Conflict,
                    "Unexpected GitHub cache origin",
                ));
            }
        }
        if wt.exists() {
            if resolve_common_git_repo_root(&wt).as_ref() != Some(&bare) {
                return Err(PortError::new(
                    PortErrorKind::Conflict,
                    "GitHub worktree belongs to another repository",
                ));
            }
            let current = current_worktree_branch_name(&wt).ok_or_else(|| {
                PortError::new(PortErrorKind::Conflict, "GitHub worktree has detached HEAD")
            })?;
            return Ok(lease(current, branch.map(str::to_owned)));
        }
        managed_dir(&dir, "cache")?;
        if !bare.exists() {
            remote_git(
                &dir,
                &["clone", "--bare", "--no-local", "--", origin, "bare.git"],
            )?;
            git(
                &bare,
                &[
                    "config",
                    "remote.origin.fetch",
                    "+refs/heads/*:refs/remotes/origin/*",
                ],
            )?;
        }
        // A restored session owns its local commits. Never silently cut a new
        // branch from origin if its persisted branch has disappeared.
        if let Some(saved) = restore {
            if !super::branch_exists(&bare, saved)? {
                return Err(PortError::new(
                    PortErrorKind::NotFound,
                    "Session restore branch not found",
                ));
            }
            let path = wt.to_str().ok_or_else(|| {
                PortError::new(PortErrorKind::InvalidInput, "Invalid worktree path")
            })?;
            git(&bare, &["worktree", "add", "--", path, saved])?;
            return Ok(lease(saved.to_owned(), branch.map(str::to_owned)));
        }
        // Only refresh remote-tracking refs. An old cached branch cannot prove
        // that a requested base still exists on origin.
        remote_git(
            &bare,
            &[
                "fetch",
                "--prune",
                "--no-tags",
                "--no-recurse-submodules",
                "--refmap=",
                "--",
                "origin",
                "+refs/heads/*:refs/remotes/origin/*",
            ],
        )?;
        let base = match branch {
            Some(branch) => branch.to_owned(),
            None => remote_git(&bare, &["ls-remote", "--symref", "origin", "HEAD"])?
                .lines()
                .find_map(|line| {
                    line.strip_prefix("ref: refs/heads/")?
                        .strip_suffix("\tHEAD")
                })
                .ok_or_else(|| {
                    PortError::new(
                        PortErrorKind::NotFound,
                        "BRANCH_NOT_FOUND: origin has no default branch",
                    )
                })?
                .to_owned(),
        };
        let remote_ref = format!("refs/remotes/origin/{base}");
        let oid = git(
            &bare,
            &[
                "for-each-ref",
                "--format=%(refname) %(objectname)",
                &remote_ref,
            ],
        )?
        .lines()
        .find_map(|row| {
            row.split_once(' ')
                .filter(|(name, _)| *name == remote_ref)
                .map(|(_, oid)| oid.to_owned())
        })
        .ok_or_else(|| {
            PortError::new(
                PortErrorKind::NotFound,
                "BRANCH_NOT_FOUND: GitHub branch missing on origin",
            )
        })?;
        let name = allocate_branch(&bare, sid)?;
        let path = wt
            .to_str()
            .ok_or_else(|| PortError::new(PortErrorKind::InvalidInput, "Invalid worktree path"))?;
        git(&bare, &["worktree", "add", "-b", &name, "--", path, &oid])?;
        Ok(lease(name, Some(base)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fresh_worktrees_use_live_origin_and_reopen_without_network() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let run = |dir: &Path, args: &[&str]| git(dir, args).unwrap();
        run(&root, &["init", "-b", "trunk", "seed"]);
        let seed = root.join("seed");
        let commit = |msg: &str| {
            fs::write(seed.join("state"), msg).unwrap();
            run(&seed, &["add", "state"]);
            run(
                &seed,
                &[
                    "-c",
                    "user.name=Fixture",
                    "-c",
                    "user.email=test@example.invalid",
                    "-c",
                    "commit.gpgsign=false",
                    "commit",
                    "-m",
                    msg,
                ],
            );
        };
        commit("default");
        run(&seed, &["branch", "session/12345678"]);
        run(&seed, &["checkout", "-b", "feature/test"]);
        commit("feature");
        run(&seed, &["checkout", "trunk"]);
        run(&root, &["clone", "--bare", "seed", "origin.git"]);
        let origin = root.join("origin.git");
        let manager = GitWorktreeManager::new(root.join("repos"));
        let prepare = |sid: &str, branch: Option<&str>| {
            manager.prepare_from_origin(
                "Org/Repo",
                &SessionId(sid.into()),
                branch,
                origin.to_str().unwrap(),
                None,
                None,
            )
        };
        let first = prepare("12345678-a", None).unwrap();
        assert_eq!(first.base_branch.as_deref(), Some("trunk"));
        assert_eq!(first.branch_name, "session/12345678-2");
        let cache = root.join("repos/github---org---repo");
        assert_eq!(first.worktree_path, cache.join("worktrees/12345678-a"));
        assert!(cache.join("bare.git").is_dir() && cache.join("cache").is_dir());
        let second = prepare("12345678-b", Some("feature/test")).unwrap();
        assert_eq!(second.branch_name, "session/12345678-3");
        assert_eq!(
            fs::read_to_string(first.worktree_path.join("state")).unwrap(),
            "default"
        );
        assert_eq!(
            fs::read_to_string(second.worktree_path.join("state")).unwrap(),
            "feature"
        );
        run(&origin, &["branch", "-D", "feature/test"]);
        let missing = prepare("third", Some("feature/test")).unwrap_err();
        assert_eq!(missing.kind(), PortErrorKind::NotFound);
        assert!(missing.message().starts_with("BRANCH_NOT_FOUND"));
        assert!(!cache.join("worktrees/third").exists());
        run(
            &cache.join("bare.git"),
            &["worktree", "remove", second.worktree_path.to_str().unwrap()],
        );
        fs::rename(&origin, root.join("offline")).unwrap();
        let restored = manager
            .prepare_from_origin(
                "Org/Repo",
                &second.session_id,
                Some("feature/test"),
                origin.to_str().unwrap(),
                Some(&second.branch_name),
                None,
            )
            .unwrap();
        assert_eq!(restored, second);
        assert_eq!(
            fs::read_to_string(restored.worktree_path.join("state")).unwrap(),
            "feature"
        );
        fs::write(first.worktree_path.join("state"), "dirty").unwrap();
        let reopened = prepare("12345678-a", Some("trunk")).unwrap();
        assert_eq!(reopened, first);
        assert_eq!(
            fs::read_to_string(first.worktree_path.join("state")).unwrap(),
            "dirty"
        );
    }

    #[test]
    fn bad_inputs_never_create_a_cache_or_start_a_clone() {
        let tmp = tempfile::tempdir().unwrap();
        let manager = GitWorktreeManager::new(tmp.path().join("repos"));
        for (repo, sid, branch) in [
            ("../escape", "sid", None),
            ("org/repo/sub", "sid", None),
            ("-opt/name", "sid", None),
            ("org/name;cmd", "sid", None),
            ("org/repo", "../sid", None),
            ("org/repo", "sid", Some("--upload-pack=cmd")),
            ("org/repo", "sid", Some("a:b")),
            ("org/repo", "sid", Some("topic~1")),
        ] {
            let err = manager
                .prepare_from_origin(repo, &SessionId(sid.into()), branch, "unused", None, None)
                .unwrap_err();
            assert_eq!(err.kind(), PortErrorKind::InvalidInput);
        }
        assert!(!manager.repos_root.exists());
    }
}
