use super::{GitWorktreeManager, current_worktree_branch_name, resolve_common_git_repo_root};
use lody_ports::execution::GitLabCheckout;
use lody_ports::{LocalProjectId, PortError, PortErrorKind, PortResult, SessionId, WorktreeLease};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs::{self, File};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

const GITLAB_REPO_ID_PREFIX: &str = "gitlab---";

fn unavailable(_: std::io::Error) -> PortError {
    PortError::new(
        PortErrorKind::Unavailable,
        "GitLab worktree storage unavailable",
    )
}

fn sanitize_host_slug(base_url: &str) -> String {
    let without_scheme = base_url
        .split_once("://")
        .map_or(base_url, |(_, rest)| rest);
    let authority = without_scheme
        .split(['/', '?', '#'])
        .next()
        .unwrap_or(without_scheme);
    let host_only = if let Some(rest) = authority.strip_prefix('[') {
        rest.split(']').next().unwrap_or("")
    } else {
        authority
            .rsplit_once('@')
            .map_or(authority, |(_, h)| h)
            .split(':')
            .next()
            .unwrap_or("")
    };
    let mut slug = String::with_capacity(host_only.len().min(32));
    let mut prev_dash = false;
    for ch in host_only.to_ascii_lowercase().chars() {
        if ch.is_ascii_alphanumeric() || ch == '-' {
            slug.push(ch);
            prev_dash = false;
        } else if !prev_dash {
            slug.push('-');
            prev_dash = true;
        }
    }
    let trimmed = slug.trim_matches('-');
    let bounded: String = trimmed.chars().take(32).collect();
    if bounded.is_empty() {
        "host".to_string()
    } else {
        bounded
    }
}

/// Derives the TS-compatible managed GitLab cache repoId:
/// `gitlab---<host-slug>---<sha256(normalizedBase|normalizedPath)[..12]>`.
pub fn derive_gitlab_repo_id(base_url: &str, repo_path: &str) -> PortResult<LocalProjectId> {
    let normalized_base = base_url.trim().trim_end_matches('/').to_ascii_lowercase();
    let trimmed_path = repo_path.trim().trim_matches('/');
    let without_git = if trimmed_path.len() >= 4
        && trimmed_path[trimmed_path.len() - 4..].eq_ignore_ascii_case(".git")
    {
        &trimmed_path[..trimmed_path.len() - 4]
    } else {
        trimmed_path
    };
    let normalized_path = without_git.to_ascii_lowercase();
    if normalized_base.is_empty() || normalized_path.is_empty() {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "Invalid GitLab repository reference: empty baseUrl or repoPath",
        ));
    }
    let slug = sanitize_host_slug(&normalized_base);
    let digest = Sha256::digest(format!("{normalized_base}|{normalized_path}").as_bytes());
    let hash = &hex::encode(digest)[..12];
    let id = format!("{GITLAB_REPO_ID_PREFIX}{slug}---{hash}");
    if !is_valid_gitlab_repo_id(&id) {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "Invalid GitLab repository id",
        ));
    }
    Ok(LocalProjectId(id))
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

/// Appends `(key, value)` pairs as `GIT_CONFIG_KEY_N`/`GIT_CONFIG_VALUE_N` without
/// clobbering existing `GIT_CONFIG_*` entries in `base_env` (mirrors TS `appendGitConfigEnvOverlay`).
pub fn append_git_config_env_overlay(
    base_env: &BTreeMap<String, String>,
    entries: &[(String, String)],
) -> BTreeMap<String, String> {
    if entries.is_empty() {
        return BTreeMap::new();
    }
    let base_index = base_env
        .get("GIT_CONFIG_COUNT")
        .and_then(|raw| raw.parse::<usize>().ok())
        .unwrap_or(0);
    let mut overlay = BTreeMap::new();
    for (idx, (key, value)) in entries.iter().enumerate() {
        overlay.insert(format!("GIT_CONFIG_KEY_{}", base_index + idx), key.clone());
        overlay.insert(
            format!("GIT_CONFIG_VALUE_{}", base_index + idx),
            value.clone(),
        );
    }
    overlay.insert(
        "GIT_CONFIG_COUNT".to_string(),
        (base_index + entries.len()).to_string(),
    );
    overlay
}

fn is_safe_clone_url(raw: &str) -> bool {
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

fn run_git(dir: &Path, args: &[&str], config_entries: &[(String, String)]) -> PortResult<String> {
    let mut command = Command::new("git");
    command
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
        .stdin(Stdio::null());
    if !config_entries.is_empty() {
        // lody-worktree is a leaf crate without lody-env; read only GIT_CONFIG_COUNT so
        // inherited GIT_CONFIG_KEY_*/VALUE_* entries are preserved without copying all env vars.
        #[allow(clippy::disallowed_methods)]
        let base_env = std::env::var("GIT_CONFIG_COUNT")
            .ok()
            .map(|count| BTreeMap::from([("GIT_CONFIG_COUNT".to_string(), count)]))
            .unwrap_or_default();
        let overlay = append_git_config_env_overlay(&base_env, config_entries);
        command.envs(overlay);
    }
    let out = command.output().map_err(unavailable)?;
    if !out.status.success() {
        // Never propagate raw stderr, which may include credential-bearing headers or URLs.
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
                    "GitLab access denied. Check the configured GitLab token and repository access.",
                ));
            }
        }
        return Err(PortError::new(
            PortErrorKind::Unavailable,
            format!("GitLab git {} failed", args[0]),
        ));
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_owned())
}

fn reject_symlink(path: &Path) -> PortResult<()> {
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.is_symlink() => Err(PortError::new(
            PortErrorKind::Conflict,
            "Unsafe GitLab cache path",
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
    let branches = run_git(
        bare,
        &["for-each-ref", "--format=%(refname:lstrip=2)", "refs/heads"],
        &[],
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
        "No available GitLab session branch",
    ))
}

impl GitWorktreeManager {
    pub(super) fn prepare_gitlab_worktree(
        &self,
        checkout: GitLabCheckout,
        session: &SessionId,
        branch: Option<&str>,
        restore: Option<&str>,
    ) -> PortResult<WorktreeLease> {
        let sid = &session.0;
        if !is_valid_gitlab_repo_id(&checkout.repo_id) || !is_safe_session_id(sid) {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "Invalid GitLab repository or session ID",
            ));
        }
        if !is_safe_clone_url(&checkout.clone_url) {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "Invalid GitLab clone URL",
            ));
        }
        for name in branch.into_iter().chain(restore) {
            if name.starts_with('-')
                || name == "HEAD"
                || run_git(
                    Path::new("."),
                    &["check-ref-format", &format!("refs/heads/{name}")],
                    &[],
                )
                .is_err()
            {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "Invalid GitLab branch",
                ));
            }
        }
        let project_id = LocalProjectId(checkout.repo_id.clone());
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
            .map_err(|_| PortError::retryable("GitLab cache busy", None))?;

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
            let actual = run_git(
                &bare,
                &["config", "--local", "--get-all", "remote.origin.url"],
                &[],
            )?;
            if !actual.eq_ignore_ascii_case(&checkout.clone_url)
                || run_git(&bare, &["rev-parse", "--is-bare-repository"], &[])? != "true"
            {
                return Err(PortError::new(
                    PortErrorKind::Conflict,
                    "Unexpected GitLab cache origin",
                ));
            }
        }
        if wt.exists() {
            if resolve_common_git_repo_root(&wt).as_ref() != Some(&bare) {
                return Err(PortError::new(
                    PortErrorKind::Conflict,
                    "GitLab worktree belongs to another repository",
                ));
            }
            let current = current_worktree_branch_name(&wt).ok_or_else(|| {
                PortError::new(PortErrorKind::Conflict, "GitLab worktree has detached HEAD")
            })?;
            return Ok(lease(current, branch.map(str::to_owned)));
        }
        managed_dir(&dir, "cache")?;
        if !bare.exists() {
            run_git(
                &dir,
                &[
                    "clone",
                    "--bare",
                    "--no-local",
                    "--",
                    &checkout.clone_url,
                    "bare.git",
                ],
                &checkout.config_entries,
            )?;
            run_git(
                &bare,
                &[
                    "config",
                    "remote.origin.fetch",
                    "+refs/heads/*:refs/remotes/origin/*",
                ],
                &[],
            )?;
        }
        // Restoring a session owns its local commits; never cut a new branch silently.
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
            run_git(&bare, &["worktree", "prune"], &[])?;
            run_git(&bare, &["worktree", "add", "--", path, saved], &[])?;
            return Ok(lease(saved.to_owned(), branch.map(str::to_owned)));
        }
        // When forking a session whose branch already exists locally in bare.git, branch from
        // that local commit directly so unpushed commits survive without requiring origin.
        if let Some(requested) = branch
            && super::branch_exists(&bare, requested)?
        {
            let oid = run_git(
                &bare,
                &["rev-parse", "--verify", &format!("refs/heads/{requested}")],
                &[],
            )?;
            let name = allocate_branch(&bare, sid)?;
            let path = wt.to_str().ok_or_else(|| {
                PortError::new(PortErrorKind::InvalidInput, "Invalid worktree path")
            })?;
            run_git(
                &bare,
                &["worktree", "add", "-b", &name, "--", path, &oid],
                &[],
            )?;
            return Ok(lease(name, Some(requested.to_owned())));
        }
        run_git(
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
            &checkout.config_entries,
        )?;
        let base = match branch {
            Some(branch) => branch.to_owned(),
            None => run_git(
                &bare,
                &["ls-remote", "--symref", "origin", "HEAD"],
                &checkout.config_entries,
            )?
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
        let oid = run_git(
            &bare,
            &[
                "for-each-ref",
                "--format=%(refname) %(objectname)",
                &remote_ref,
            ],
            &[],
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
                "BRANCH_NOT_FOUND: GitLab branch missing on origin",
            )
        })?;
        let name = allocate_branch(&bare, sid)?;
        let path = wt
            .to_str()
            .ok_or_else(|| PortError::new(PortErrorKind::InvalidInput, "Invalid worktree path"))?;
        run_git(
            &bare,
            &["worktree", "add", "-b", &name, "--", path, &oid],
            &[],
        )?;
        Ok(lease(name, Some(base)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn repo_id_matches_ts_format_and_rejects_bad_inputs() {
        let id = derive_gitlab_repo_id("https://GitLab.Example.com:8443/", "/Group/Sub/Repo.git/")
            .expect("valid id");
        assert!(is_valid_gitlab_repo_id(&id.0));
        assert!(id.0.starts_with("gitlab---gitlab-example-com---"));
        // Case-insensitive and trailing-slash/.git-insensitive parity with TS formatGitLabRepoId.
        let same = derive_gitlab_repo_id("https://gitlab.example.com:8443", "group/sub/repo")
            .expect("same id");
        assert_eq!(id, same);
        let expected_hash = &hex::encode(Sha256::digest(
            b"https://gitlab.example.com:8443|group/sub/repo",
        ))[..12];
        assert!(id.0.ends_with(expected_hash));

        assert!(!is_valid_gitlab_repo_id("gitlab---bad_slug---0123456789ab"));
        assert!(!is_valid_gitlab_repo_id("gitlab---host---UPPERCASE123"));
        assert!(!is_valid_gitlab_repo_id("../escape"));
        assert!(derive_gitlab_repo_id("https://gitlab.com", "").is_err());

        let tmp = tempfile::tempdir().unwrap();
        let resolved = super::super::project_fs::resolve_session_worktree_path(
            tmp.path(),
            &id.0,
            &SessionId("sid-gl-1".into()),
        )
        .expect("resolve_session_worktree_path accepts valid gitlab repo id");
        assert_eq!(resolved, tmp.path().join(&id.0).join("worktrees/sid-gl-1"));
        assert!(
            super::super::project_fs::resolve_session_worktree_path(
                tmp.path(),
                "gitlab---bad_slug---0123456789ab",
                &SessionId("sid-gl-1".into()),
            )
            .is_err()
        );
    }

    #[test]
    fn env_overlay_appends_without_clobbering_existing_git_config() {
        let base = BTreeMap::from([
            ("GIT_CONFIG_COUNT".to_string(), "1".to_string()),
            ("GIT_CONFIG_KEY_0".to_string(), "http.proxy".to_string()),
            (
                "GIT_CONFIG_VALUE_0".to_string(),
                "http://proxy.internal:3128".to_string(),
            ),
        ]);
        let overlay = append_git_config_env_overlay(
            &base,
            &[
                (
                    "http.https://gitlab.example.com.extraHeader".to_string(),
                    "Authorization: Basic abc".to_string(),
                ),
                (
                    "http.https://gitlab.example.com.sslCAInfo".to_string(),
                    "/etc/ssl/custom.pem".to_string(),
                ),
            ],
        );
        assert_eq!(
            overlay.get("GIT_CONFIG_COUNT").map(String::as_str),
            Some("3")
        );
        assert_eq!(
            overlay.get("GIT_CONFIG_KEY_1").map(String::as_str),
            Some("http.https://gitlab.example.com.extraHeader")
        );
        assert_eq!(
            overlay.get("GIT_CONFIG_VALUE_2").map(String::as_str),
            Some("/etc/ssl/custom.pem")
        );
        assert!(!overlay.contains_key("GIT_CONFIG_KEY_0"));
    }

    #[test]
    fn rejects_credentials_in_clone_url_and_bad_branch_without_creating_cache() {
        let tmp = tempfile::tempdir().unwrap();
        let manager = GitWorktreeManager::new(tmp.path().join("repos"));
        let repo_id = derive_gitlab_repo_id("https://gitlab.example.com", "group/repo")
            .unwrap()
            .0;
        let err = manager
            .prepare_gitlab_worktree(
                GitLabCheckout {
                    repo_id: repo_id.clone(),
                    clone_url: "https://oauth2:secret@gitlab.example.com/group/repo.git".into(),
                    config_entries: Vec::new(),
                },
                &SessionId("sid-1".into()),
                None,
                None,
            )
            .unwrap_err();
        assert_eq!(err.kind(), PortErrorKind::InvalidInput);

        let err = manager
            .prepare_gitlab_worktree(
                GitLabCheckout {
                    repo_id,
                    clone_url: "https://gitlab.example.com/group/repo.git".into(),
                    config_entries: Vec::new(),
                },
                &SessionId("sid-1".into()),
                Some("--upload-pack=bad"),
                None,
            )
            .unwrap_err();
        assert_eq!(err.kind(), PortErrorKind::InvalidInput);
        assert!(!manager.repos_root.exists());
    }
}
