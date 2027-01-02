use super::{GitWorktreeManager, current_worktree_branch_name, resolve_common_git_repo_root};
use lody_ports::backend::GithubRepository;
use lody_ports::{
    BranchProvider, LocalProjectId, PortError, PortErrorKind, PortResult, SessionId,
    WorktreeBranchMode, WorktreeLease,
};
use std::collections::BTreeMap;
use std::fs::{self, File};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

const GITLAB_REPO_ID_PREFIX: &str = "gitlab---";

#[derive(Clone, Copy)]
enum OriginProvider {
    GitHub,
    GitLab,
}

impl OriginProvider {
    fn label(self) -> &'static str {
        match self {
            Self::GitHub => "GitHub",
            Self::GitLab => "GitLab",
        }
    }

    fn branch_provider(self) -> BranchProvider {
        match self {
            Self::GitHub => BranchProvider::GitHub,
            Self::GitLab => BranchProvider::GitLab,
        }
    }

    fn harden_env(self) -> bool {
        matches!(self, Self::GitHub)
    }
}

struct CacheLock(File);

impl CacheLock {
    fn acquire(path: &Path, provider: OriginProvider) -> PortResult<Self> {
        let file = File::options()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(path)
            .map_err(unavailable(provider))?;
        file.try_lock()
            .map_err(|_| PortError::retryable(format!("{} cache busy", provider.label()), None))?;
        Ok(Self(file))
    }
}

impl Drop for CacheLock {
    fn drop(&mut self) {
        // Closing alone keeps the lock while a child being spawned still shares the file.
        drop(self.0.unlock());
    }
}

struct OriginCheckout<'a> {
    provider: OriginProvider,
    repo_id: &'a str,
    origin: &'a str,
    environment: Option<&'a BTreeMap<String, String>>,
    local_fork_source: Option<&'a str>,
    /// Project group members live in their group's directory instead of the cache's own.
    worktree_path: Option<&'a Path>,
}

/// Matches `GITLAB_REPO_ID_RE = /^gitlab---[a-z0-9](?:[a-z0-9-]{0,31})---[0-9a-f]{12}$/`.
pub fn is_valid_gitlab_repo_id(repo_id: &str) -> bool {
    let Some(rest) = repo_id.strip_prefix(GITLAB_REPO_ID_PREFIX) else {
        return false;
    };
    let Some((slug, hash)) = rest.split_once("---") else {
        return false;
    };
    let slug_bytes = slug.as_bytes();
    let slug_ok = (1..=32).contains(&slug_bytes.len())
        && slug_bytes[0].is_ascii_alphanumeric()
        && !slug_bytes[0].is_ascii_uppercase()
        && slug_bytes
            .iter()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-');
    let hash_ok = hash.len() == 12
        && hash
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b));
    slug_ok && hash_ok
}

fn is_safe_gitlab_clone_url(raw: &str) -> bool {
    let trimmed = raw.trim();
    let Some((scheme, rest)) = trimmed.split_once("://") else {
        return false;
    };
    if !scheme.eq_ignore_ascii_case("https") && !scheme.eq_ignore_ascii_case("http") {
        return false;
    }
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    if authority.is_empty() || authority.contains('@') {
        return false;
    }
    !trimmed.chars().any(char::is_control)
}

fn is_safe_session_id(sid: &str) -> bool {
    !sid.is_empty()
        && sid.len() <= 128
        && sid
            .as_bytes()
            .first()
            .is_some_and(u8::is_ascii_alphanumeric)
        && sid
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
}

fn unavailable(provider: OriginProvider) -> impl FnOnce(std::io::Error) -> PortError {
    move |_| {
        PortError::new(
            PortErrorKind::Unavailable,
            format!("{} worktree storage unavailable", provider.label()),
        )
    }
}

fn run_git(
    dir: &Path,
    args: &[&str],
    environment: Option<&BTreeMap<String, String>>,
    provider: OriginProvider,
) -> PortResult<String> {
    let mut command = Command::new("git");
    if let Some(env) = environment {
        command.env_clear().envs(env);
        if provider.harden_env() {
            command.args([
                "-c",
                "credential.helper=",
                "-c",
                "http.followRedirects=false",
                "-c",
                "http.sslVerify=true",
            ]);
        }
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
        .map_err(unavailable(provider))?;
    if !out.status.success() {
        // Never propagate raw stderr, which may include credential-bearing headers or URLs.
        let label = provider.label();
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
                let msg = match provider {
                    OriginProvider::GitHub => {
                        "GitHub access denied. Check repository access for the workspace GitHub App."
                    }
                    OriginProvider::GitLab => {
                        "GitLab access denied. Check the configured GitLab token and repository access."
                    }
                };
                return Err(PortError::new(PortErrorKind::Forbidden, msg));
            }
        }
        return Err(PortError::new(
            PortErrorKind::Unavailable,
            format!("{label} git {} failed", args[0]),
        ));
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_owned())
}

fn reject_symlink(path: &Path, provider: OriginProvider) -> PortResult<()> {
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.is_symlink() => Err(PortError::new(
            PortErrorKind::Conflict,
            format!("Unsafe {} cache path", provider.label()),
        )),
        Ok(_) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(unavailable(provider)(e)),
    }
}

fn managed_dir(parent: &Path, name: &str, provider: OriginProvider) -> PortResult<PathBuf> {
    let dir = parent.join(name);
    reject_symlink(&dir, provider)?;
    fs::create_dir_all(&dir).map_err(unavailable(provider))?;
    Ok(dir)
}

/// First free `<namespace>/<name>`; `branches` lists the existing names, one per line.
pub(super) fn next_branch_name(branches: &str, namespace: &str, name: &str) -> Option<String> {
    let blocked = branches.lines().any(|branch| branch == namespace);
    (1..=1000)
        .map(|n| match n {
            1 => format!("{namespace}/{name}"),
            n if blocked => format!("{namespace}-{n}/{name}"),
            n => format!("{namespace}/{name}-{n}"),
        })
        .find(|candidate| {
            !branches.lines().any(|branch| {
                branch == candidate
                    || branch.starts_with(&format!("{candidate}/"))
                    || candidate.starts_with(&format!("{branch}/"))
            })
        })
}

fn allocate_branch(bare: &Path, sid: &str, provider: OriginProvider) -> PortResult<String> {
    let branches = run_git(
        bare,
        &["for-each-ref", "--format=%(refname:lstrip=2)", "refs/heads"],
        None,
        provider,
    )?;
    if let Some(name) = next_branch_name(&branches, "session", &sid[..sid.len().min(8)]) {
        return Ok(name);
    }
    Err(PortError::new(
        PortErrorKind::Conflict,
        format!("No available {} session branch", provider.label()),
    ))
}

fn is_hex_commit_sha(raw: &str) -> bool {
    (7..=64).contains(&raw.len()) && raw.bytes().all(|b| b.is_ascii_hexdigit())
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
        self.prepare_github_worktree_with_mode(
            repo,
            session,
            WorktreeBranchMode::Auto { base: branch },
        )
    }

    pub(super) fn prepare_github_worktree_with_mode(
        &self,
        repo: &str,
        session: &SessionId,
        mode: WorktreeBranchMode<'_>,
    ) -> PortResult<WorktreeLease> {
        if !GithubRepository::valid_full_name(repo) {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "Invalid GitHub repository or session ID",
            ));
        }
        let repo_id = format!("github---{}", repo.to_ascii_lowercase().replace('/', "---"));
        let origin = format!("https://github.com/{repo}.git");
        self.prepare_from_origin(
            OriginCheckout {
                provider: OriginProvider::GitHub,
                repo_id: &repo_id,
                origin: &origin,
                environment: None,
                local_fork_source: None,
                worktree_path: None,
            },
            session,
            mode,
        )
    }

    pub(super) fn prepare_private_github_worktree(
        &self,
        checkout: lody_ports::execution::GithubCheckout,
        session: &SessionId,
        mode: WorktreeBranchMode<'_>,
    ) -> PortResult<WorktreeLease> {
        let repo = checkout.repository;
        if !GithubRepository::valid_full_name(&repo) {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "Invalid GitHub repository or session ID",
            ));
        }
        let repo_id = format!("github---{}", repo.to_ascii_lowercase().replace('/', "---"));
        let origin = format!("https://github.com/{repo}.git");
        self.prepare_from_origin(
            OriginCheckout {
                provider: OriginProvider::GitHub,
                repo_id: &repo_id,
                origin: &origin,
                environment: Some(&checkout.environment),
                local_fork_source: checkout.local_fork_source.as_deref(),
                worktree_path: None,
            },
            session,
            mode,
        )
    }

    pub(super) fn prepare_github_group_member(
        &self,
        repository: &str,
        environment: Option<&BTreeMap<String, String>>,
        session: &SessionId,
        branch: Option<&str>,
        restore: Option<&str>,
        path: &Path,
    ) -> PortResult<WorktreeLease> {
        if !GithubRepository::valid_full_name(repository) {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "Invalid GitHub repository or session ID",
            ));
        }
        let repository = repository.to_ascii_lowercase();
        self.prepare_from_origin(
            OriginCheckout {
                provider: OriginProvider::GitHub,
                repo_id: &format!("github---{}", repository.replace('/', "---")),
                origin: &format!("https://github.com/{repository}.git"),
                environment,
                local_fork_source: None,
                worktree_path: Some(path),
            },
            session,
            WorktreeBranchMode::from_parts(branch, restore, None),
        )
    }

    pub(super) fn prepare_gitlab_worktree(
        &self,
        checkout: lody_ports::execution::GitLabCheckout,
        session: &SessionId,
        mode: WorktreeBranchMode<'_>,
    ) -> PortResult<WorktreeLease> {
        self.prepare_from_origin(
            OriginCheckout {
                provider: OriginProvider::GitLab,
                repo_id: &checkout.repo_id,
                origin: &checkout.clone_url,
                environment: Some(&checkout.environment),
                local_fork_source: checkout.local_fork_source.as_deref(),
                worktree_path: None,
            },
            session,
            mode,
        )
    }

    fn prepare_from_origin(
        &self,
        checkout: OriginCheckout<'_>,
        session: &SessionId,
        mode: WorktreeBranchMode<'_>,
    ) -> PortResult<WorktreeLease> {
        let branch = mode.base();
        let restore = mode.restore_branch();
        let new_branch = mode.new_branch();
        let provider = checkout.provider;
        let label = provider.label();
        let local_git = |dir: &Path, args: &[&str]| run_git(dir, args, None, provider);
        let remote_git =
            |dir: &Path, args: &[&str]| run_git(dir, args, checkout.environment, provider);
        let sid = &session.0;
        let repo_id_ok = match provider {
            OriginProvider::GitHub => checkout.repo_id.starts_with("github---"),
            OriginProvider::GitLab => is_valid_gitlab_repo_id(checkout.repo_id),
        };
        if !repo_id_ok || !is_safe_session_id(sid) {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!("Invalid {label} repository or session ID"),
            ));
        }
        if matches!(provider, OriginProvider::GitLab) && !is_safe_gitlab_clone_url(checkout.origin)
        {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "Invalid GitLab clone URL",
            ));
        }
        for name in branch
            .into_iter()
            .chain(restore)
            .chain(new_branch.map(lody_ports::GitBranchName::as_str))
        {
            if name.starts_with('-')
                || name == "HEAD"
                || !lody_ports::is_valid_git_branch_name(name)
                || local_git(
                    Path::new("."),
                    &["check-ref-format", &format!("refs/heads/{name}")],
                )
                .is_err()
            {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    format!("Invalid {label} branch"),
                ));
            }
        }
        if let Some(source_ref) = checkout.local_fork_source
            && (source_ref.starts_with('-')
                || source_ref.chars().any(char::is_control)
                || (!is_hex_commit_sha(source_ref)
                    && local_git(
                        Path::new("."),
                        &["check-ref-format", &format!("refs/heads/{source_ref}")],
                    )
                    .is_err()))
        {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!("Invalid {label} fork source"),
            ));
        }
        let project_id = LocalProjectId(checkout.repo_id.to_owned());
        let dir = managed_dir(&self.repos_root, &project_id.0, provider)?;
        let dir = fs::canonicalize(dir).map_err(unavailable(provider))?;
        let lock_path = dir.join("worktree.lock");
        reject_symlink(&lock_path, provider)?;
        let _lock = CacheLock::acquire(&lock_path, provider)?;
        let bare = dir.join("bare.git");
        let wt = match checkout.worktree_path {
            Some(path) => path.to_path_buf(),
            None => managed_dir(&dir, "worktrees", provider)?.join(sid),
        };
        reject_symlink(&bare, provider)?;
        reject_symlink(&wt, provider)?;
        let lease = |branch_name, base_branch| WorktreeLease {
            session_id: session.clone(),
            project_id,
            branch_name,
            base_branch,
            worktree_path: wt.clone(),
        };
        if bare.exists() {
            let actual = local_git(
                &bare,
                &["config", "--local", "--get-all", "remote.origin.url"],
            )?;
            if !actual.eq_ignore_ascii_case(checkout.origin)
                || local_git(&bare, &["rev-parse", "--is-bare-repository"])? != "true"
            {
                return Err(PortError::new(
                    PortErrorKind::Conflict,
                    format!("Unexpected {label} cache origin"),
                ));
            }
        }
        if wt.exists() {
            if resolve_common_git_repo_root(&wt).as_ref() != Some(&bare) {
                return Err(PortError::new(
                    PortErrorKind::Conflict,
                    format!("{label} worktree belongs to another repository"),
                ));
            }
            let current = current_worktree_branch_name(&wt).ok_or_else(|| {
                PortError::new(
                    PortErrorKind::Conflict,
                    format!("{label} worktree has detached HEAD"),
                )
            })?;
            return Ok(lease(current, branch.map(str::to_owned)));
        }
        managed_dir(&dir, "cache", provider)?;
        if !bare.exists() {
            remote_git(
                &dir,
                &[
                    "clone",
                    "--bare",
                    "--no-local",
                    "--",
                    checkout.origin,
                    "bare.git",
                ],
            )?;
            local_git(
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
            local_git(&bare, &["worktree", "prune"])?;
            local_git(&bare, &["worktree", "add", "--", path, saved])?;
            return Ok(lease(saved.to_owned(), branch.map(str::to_owned)));
        }
        // Explicit fork requests branch from the caller's local commit/branch so
        // unpushed work survives without requiring origin.
        if let Some(source_ref) = checkout.local_fork_source {
            let oid = local_git(
                &bare,
                &["rev-parse", "--verify", &format!("refs/heads/{source_ref}")],
            )
            .or_else(|_| {
                local_git(
                    &bare,
                    &["rev-parse", "--verify", &format!("{source_ref}^{{commit}}")],
                )
            })
            .map_err(|_| PortError::new(PortErrorKind::NotFound, "Fork source branch not found"))?;
            let name = allocate_branch(&bare, sid, provider)?;
            let path = wt.to_str().ok_or_else(|| {
                PortError::new(PortErrorKind::InvalidInput, "Invalid worktree path")
            })?;
            local_git(&bare, &["worktree", "add", "-b", &name, "--", path, &oid])?;
            return Ok(lease(name, branch.map(str::to_owned)));
        }
        // Only refresh remote-tracking refs. An old cached branch cannot prove
        // that a requested base still exists or is current on origin.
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
        let oid = local_git(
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
                lody_ports::format_branch_not_found_error(provider.branch_provider(), &base),
            )
        })?;
        let name = if let Some(requested) = new_branch {
            crate::project_fs::ensure_branch_available(
                &bare,
                requested,
                provider.branch_provider(),
                true,
            )?;
            requested.as_str().to_owned()
        } else {
            allocate_branch(&bare, sid, provider)?
        };
        let path = wt
            .to_str()
            .ok_or_else(|| PortError::new(PortErrorKind::InvalidInput, "Invalid worktree path"))?;
        local_git(&bare, &["worktree", "add", "-b", &name, "--", path, &oid])?;
        Ok(lease(name, Some(base)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cache_lock_releases_while_a_spawning_child_still_holds_the_handle() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("worktree.lock");
        let held = CacheLock::acquire(&path, OriginProvider::GitLab).unwrap();
        assert!(CacheLock::acquire(&path, OriginProvider::GitLab).is_err());
        // Another thread's child shares the open file between fork and exec.
        let inherited = held.0.try_clone().unwrap();
        drop(held);
        assert!(CacheLock::acquire(&path, OriginProvider::GitLab).is_ok());
        drop(inherited);
    }

    fn git(dir: &Path, args: &[&str]) -> PortResult<String> {
        run_git(dir, args, None, OriginProvider::GitHub)
    }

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
                OriginCheckout {
                    provider: OriginProvider::GitHub,
                    repo_id: "github---org---repo",
                    origin: origin.to_str().unwrap(),
                    environment: None,
                    local_fork_source: None,
                    worktree_path: None,
                },
                &SessionId(sid.into()),
                WorktreeBranchMode::Auto { base: branch },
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
        fs::remove_dir_all(&second.worktree_path).unwrap();
        fs::rename(&origin, root.join("offline")).unwrap();
        let restored = manager
            .prepare_from_origin(
                OriginCheckout {
                    provider: OriginProvider::GitHub,
                    repo_id: "github---org---repo",
                    origin: origin.to_str().unwrap(),
                    environment: None,
                    local_fork_source: None,
                    worktree_path: None,
                },
                &second.session_id,
                WorktreeBranchMode::Restore {
                    branch: &second.branch_name,
                    base: Some("feature/test"),
                },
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

        // Explicit local_fork_source keeps unpushed commits offline for GitHub too.
        run(&first.worktree_path, &["add", "state"]);
        run(
            &first.worktree_path,
            &[
                "-c",
                "user.name=Fixture",
                "-c",
                "user.email=test@example.invalid",
                "-c",
                "commit.gpgsign=false",
                "commit",
                "-m",
                "local fork commit",
            ],
        );
        let forked = manager
            .prepare_from_origin(
                OriginCheckout {
                    provider: OriginProvider::GitHub,
                    repo_id: "github---org---repo",
                    origin: origin.to_str().unwrap(),
                    environment: None,
                    local_fork_source: Some(&first.branch_name),
                    worktree_path: None,
                },
                &SessionId("forked-gh".into()),
                WorktreeBranchMode::Auto {
                    base: Some(&first.branch_name),
                },
            )
            .unwrap();
        assert_eq!(
            fs::read_to_string(forked.worktree_path.join("state")).unwrap(),
            "dirty"
        );
        assert_ne!(forked.branch_name, first.branch_name);
    }

    #[test]
    fn explicit_new_branch_creates_named_branch_and_rejects_conflicts() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let run = |dir: &Path, args: &[&str]| git(dir, args).unwrap();
        run(&root, &["init", "-b", "main", "seed"]);
        let seed = root.join("seed");
        fs::write(seed.join("state"), "v1").unwrap();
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
                "init",
            ],
        );
        run(&seed, &["checkout", "-b", "release/1.0"]);
        fs::write(seed.join("state"), "release").unwrap();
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
                "release",
            ],
        );
        run(&seed, &["checkout", "main"]);
        run(&root, &["clone", "--bare", "seed", "origin.git"]);
        let origin = root.join("origin.git");
        let manager = GitWorktreeManager::new(root.join("repos"));

        let custom_name = lody_ports::GitBranchName::parse("fix/custom-branch").unwrap();
        let origin_checkout = || OriginCheckout {
            provider: OriginProvider::GitHub,
            repo_id: "github---org---repo",
            origin: origin.to_str().unwrap(),
            environment: None,
            local_fork_source: None,
            worktree_path: None,
        };
        let created = manager
            .prepare_from_origin(
                origin_checkout(),
                &SessionId("sid-custom-1".into()),
                WorktreeBranchMode::NewBranch {
                    name: &custom_name,
                    base: Some("release/1.0"),
                },
            )
            .unwrap();
        assert_eq!(created.branch_name, "fix/custom-branch");
        assert_eq!(created.base_branch.as_deref(), Some("release/1.0"));
        assert_eq!(
            fs::read_to_string(created.worktree_path.join("state")).unwrap(),
            "release"
        );

        // Exact duplicate, ref-namespace prefix collision, and remote-only origin branch
        // collision must all fail closed with BRANCH_ALREADY_EXISTS instead of attaching.
        for colliding in ["fix/custom-branch", "fix/custom-branch/sub", "release/1.0"] {
            let candidate = lody_ports::GitBranchName::parse(colliding).unwrap();
            let dup = manager
                .prepare_from_origin(
                    origin_checkout(),
                    &SessionId("sid-custom-2".into()),
                    WorktreeBranchMode::NewBranch {
                        name: &candidate,
                        base: Some("release/1.0"),
                    },
                )
                .unwrap_err();
            assert_eq!(dup.kind(), PortErrorKind::Conflict, "candidate={colliding}");
            assert!(
                dup.message().starts_with("BRANCH_ALREADY_EXISTS:"),
                "candidate={colliding} msg={}",
                dup.message()
            );
        }

        // Missing base branch includes branch name and next-step guidance.
        let missing = manager
            .prepare_from_origin(
                origin_checkout(),
                &SessionId("sid-missing".into()),
                WorktreeBranchMode::Auto {
                    base: Some("fix/does-not-exist"),
                },
            )
            .unwrap_err();
        assert_eq!(missing.kind(), PortErrorKind::NotFound);
        assert!(missing.message().contains("BRANCH_NOT_FOUND:"));
        assert!(missing.message().contains("fix/does-not-exist"));
        assert!(missing.message().contains("--new-branch"));

        // Restoring after removing the worktree preserves the session branch.
        fs::remove_dir_all(&created.worktree_path).unwrap();
        let reopened = manager
            .prepare_from_origin(
                origin_checkout(),
                &SessionId("sid-custom-1".into()),
                WorktreeBranchMode::Restore {
                    branch: "fix/custom-branch",
                    base: Some("release/1.0"),
                },
            )
            .unwrap();
        assert_eq!(reopened.branch_name, "fix/custom-branch");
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
                .prepare_github_worktree_with_mode(
                    repo,
                    &SessionId(sid.into()),
                    WorktreeBranchMode::Auto { base: branch },
                )
                .unwrap_err();
            assert_eq!(err.kind(), PortErrorKind::InvalidInput);
        }
        assert!(!is_valid_gitlab_repo_id("gitlab---bad_slug---0123456789ab"));
        assert!(!is_valid_gitlab_repo_id("gitlab---host---UPPERCASE123"));
        assert!(is_valid_gitlab_repo_id(
            "gitlab---example-com---0123456789ab"
        ));
        let bad_url = manager
            .prepare_gitlab_worktree(
                lody_ports::execution::GitLabCheckout {
                    repo_id: "gitlab---example-com---0123456789ab".into(),
                    clone_url: "https://oauth2:secret@gitlab.example.com/group/repo.git".into(),
                    environment: BTreeMap::new(),
                    local_fork_source: None,
                },
                &SessionId("sid-1".into()),
                WorktreeBranchMode::Auto { base: None },
            )
            .unwrap_err();
        assert_eq!(bad_url.kind(), PortErrorKind::InvalidInput);
        let resolved = super::super::project_fs::resolve_session_worktree_path(
            tmp.path(),
            "gitlab---example-com---0123456789ab",
            &SessionId("sid-gl-1".into()),
        )
        .expect("resolve_session_worktree_path accepts valid gitlab repo id");
        assert_eq!(
            resolved,
            tmp.path()
                .join("gitlab---example-com---0123456789ab")
                .join("worktrees/sid-gl-1")
        );
        assert!(
            super::super::project_fs::resolve_session_worktree_path(
                tmp.path(),
                "gitlab---bad_slug---0123456789ab",
                &SessionId("sid-gl-1".into()),
            )
            .is_err()
        );
        assert!(!manager.repos_root.exists());
    }
}
