use crate::scan::collect_project_file_paths;
use lody_ports::{
    BranchListPage, BranchListQuery, FileSearchResult, GitHostInstanceDescriptor,
    LocalProjectGitSummary, PortResult, ProjectLocalMemberProbe, ProjectSubmoduleProbe,
    RemoteRepoRef,
};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

const MAX_HOST_SEARCH_CANDIDATE_FILES: usize = 100_000;

const BASENAME_EXACT: i64 = 10_000_000;
const BASENAME_PREFIX: i64 = 8_000_000;
const BASENAME_CONTAINS: i64 = 6_000_000;
const PATH_PREFIX: i64 = 5_000_000;
const PATH_CONTAINS: i64 = 4_000_000;
const SUBSEQUENCE_BASE: i64 = 1_000_000;

fn run_git_text(root: &Path, args: &[&str]) -> Option<String> {
    let out = Command::new("git")
        .args(args)
        .current_dir(root)
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8(out.stdout).ok()?;
    let trimmed = text.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_string())
}

pub(crate) struct GitDirInfo {
    pub(crate) worktree_root: PathBuf,
    pub(crate) git_dir: PathBuf,
    pub(crate) common_dir: PathBuf,
}

pub(crate) fn resolve_git_dirs(root: &Path) -> Option<GitDirInfo> {
    let mut cursor = Some(root);
    while let Some(dir) = cursor {
        let dot_git = dir.join(".git");
        if dot_git.is_dir() {
            return Some(GitDirInfo {
                worktree_root: dir.to_path_buf(),
                git_dir: dot_git.clone(),
                common_dir: dot_git,
            });
        }
        if dot_git.is_file() {
            let content = fs::read_to_string(&dot_git).ok()?;
            let raw_dir = content
                .lines()
                .next()?
                .trim()
                .strip_prefix("gitdir:")?
                .trim();
            if raw_dir.is_empty() {
                return None;
            }
            let raw_path = Path::new(raw_dir);
            let git_dir = if raw_path.is_absolute() {
                raw_path.to_path_buf()
            } else {
                dir.join(raw_path)
            };
            let common_dir = fs::read_to_string(git_dir.join("commondir"))
                .ok()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .map(|rel| {
                    let p = Path::new(&rel);
                    if p.is_absolute() {
                        p.to_path_buf()
                    } else {
                        git_dir.join(p)
                    }
                })
                .unwrap_or_else(|| git_dir.clone());
            return Some(GitDirInfo {
                worktree_root: dir.to_path_buf(),
                git_dir,
                common_dir,
            });
        }
        cursor = dir.parent();
    }
    None
}

fn read_packed_ref_exists(common_dir: &Path, full_ref: &str) -> bool {
    let Ok(text) = fs::read_to_string(common_dir.join("packed-refs")) else {
        return false;
    };
    text.lines().any(|line| {
        let trimmed = line.trim();
        !trimmed.is_empty()
            && !trimmed.starts_with('#')
            && !trimmed.starts_with('^')
            && trimmed
                .split_whitespace()
                .nth(1)
                .is_some_and(|r| r == full_ref)
    })
}

fn local_ref_exists(common_dir: &Path, full_ref: &str) -> bool {
    if common_dir.join(full_ref).is_file() {
        return true;
    }
    read_packed_ref_exists(common_dir, full_ref)
}

fn read_symbolic_ref_target(path: &Path) -> Option<String> {
    let text = fs::read_to_string(path).ok()?;
    let trimmed = text.trim();
    trimmed
        .strip_prefix("ref:")
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
}

pub(crate) fn read_git_index_paths(root: &Path) -> Option<Vec<String>> {
    let info = resolve_git_dirs(root)?;
    let subdir_prefix = root
        .strip_prefix(&info.worktree_root)
        .ok()
        .map(|rel| {
            let s = rel.to_string_lossy().replace('\\', "/");
            s.trim_matches('/').to_string()
        })
        .filter(|s| !s.is_empty())
        .map(|s| format!("{s}/"));
    let bytes = match fs::read(info.git_dir.join("index")) {
        Ok(b) => b,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Some(Vec::new()),
        Err(_) => return None,
    };
    if bytes.len() < 12 || &bytes[0..4] != b"DIRC" {
        return None;
    }
    let version = u32::from_be_bytes([bytes[4], bytes[5], bytes[6], bytes[7]]);
    if version != 2 && version != 3 {
        return None;
    }
    let count = u32::from_be_bytes([bytes[8], bytes[9], bytes[10], bytes[11]]) as usize;
    let mut paths = Vec::with_capacity(count.min(65_536));
    let mut pos = 12usize;
    for _ in 0..count {
        if pos + 62 > bytes.len() {
            return None;
        }
        let flags = u16::from_be_bytes([bytes[pos + 60], bytes[pos + 61]]);
        let mut name_start = pos + 62;
        if version == 3 && (flags & 0x4000) != 0 {
            if name_start + 2 > bytes.len() {
                return None;
            }
            name_start += 2;
        }
        let nul_rel = bytes[name_start..].iter().position(|b| *b == 0)?;
        let name_end = name_start + nul_rel;
        if let Ok(path_str) = std::str::from_utf8(&bytes[name_start..name_end])
            && !path_str.is_empty()
        {
            match &subdir_prefix {
                None => paths.push(path_str.to_string()),
                Some(prefix) => {
                    if let Some(rest) = path_str.strip_prefix(prefix.as_str())
                        && !rest.is_empty()
                    {
                        paths.push(rest.to_string());
                    }
                }
            }
        }
        let entry_len = (name_end - pos) + 1;
        let padded = (entry_len + 7) & !7;
        pos += padded;
    }
    Some(paths)
}

const DEFAULT_GITHUB_BASE_URL: &str = "https://github.com";
const DEFAULT_GITLAB_BASE_URL: &str = "https://gitlab.com";
const MAX_REPO_PATH_LEN: usize = 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
struct ParsedGitRemoteUrl {
    scheme: RemoteScheme,
    host: String,
    hostname: String,
    port: Option<String>,
    path: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RemoteScheme {
    Http,
    Https,
    Ssh,
    Scp,
}

fn strip_git_suffix_and_slashes(raw: &str) -> &str {
    let trimmed = raw.trim_matches('/');
    if trimmed.len() >= 4 && trimmed[trimmed.len() - 4..].eq_ignore_ascii_case(".git") {
        &trimmed[..trimmed.len() - 4]
    } else {
        trimmed
    }
}

fn is_valid_repo_segment(seg: &str) -> bool {
    let bytes = seg.as_bytes();
    !bytes.is_empty()
        && seg != "."
        && seg != ".."
        && (bytes[0].is_ascii_alphanumeric() || bytes[0] == b'_')
        && bytes
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'))
}

fn normalize_repo_path_segments(raw_path: &str) -> Option<Vec<String>> {
    let cleaned = strip_git_suffix_and_slashes(raw_path.trim());
    if cleaned.is_empty() || cleaned.len() > MAX_REPO_PATH_LEN {
        return None;
    }
    let segments: Vec<String> = cleaned
        .split('/')
        .map(str::trim)
        .map(ToOwned::to_owned)
        .collect();
    if segments.len() < 2 || !segments.iter().all(|s| is_valid_repo_segment(s)) {
        return None;
    }
    Some(segments)
}

fn split_authority_host(
    authority: &str,
    default_port: Option<&str>,
) -> Option<(String, String, Option<String>)> {
    let host_part = authority.rsplit_once('@').map_or(authority, |(_, h)| h);
    if host_part.is_empty() {
        return None;
    }
    let (hostname, raw_port) = if let Some(rest) = host_part.strip_prefix('[') {
        let (addr, after) = rest.split_once(']')?;
        let port = after.strip_prefix(':').filter(|p| !p.is_empty());
        (format!("[{}]", addr.to_ascii_lowercase()), port)
    } else if let Some((h, p)) = host_part.rsplit_once(':') {
        if p.chars().all(|c| c.is_ascii_digit()) && !p.is_empty() {
            (h.to_ascii_lowercase(), Some(p))
        } else {
            return None;
        }
    } else {
        (host_part.to_ascii_lowercase(), None)
    };
    if hostname.is_empty() || hostname.chars().any(char::is_whitespace) {
        return None;
    }
    let effective_port = raw_port.filter(|p| Some(*p) != default_port);
    let host = match effective_port {
        Some(p) => format!("{hostname}:{p}"),
        None => hostname.clone(),
    };
    Some((host, hostname, raw_port.map(ToOwned::to_owned)))
}

fn parse_git_remote_url(remote_url: &str) -> Option<ParsedGitRemoteUrl> {
    let trimmed = remote_url.trim().trim_matches(|c| c == '\'' || c == '"');
    if trimmed.is_empty() {
        return None;
    }
    let lower = trimmed.to_ascii_lowercase();
    let scheme_and_rest = if lower.starts_with("https://") {
        Some((RemoteScheme::Https, Some("443"), &trimmed[8..]))
    } else if lower.starts_with("http://") {
        Some((RemoteScheme::Http, Some("80"), &trimmed[7..]))
    } else if lower.starts_with("ssh://") {
        Some((RemoteScheme::Ssh, None, &trimmed[6..]))
    } else {
        None
    };
    if let Some((scheme, default_port, rest)) = scheme_and_rest {
        let (authority, raw_path) = rest.split_once('/')?;
        let raw_path = raw_path.split(['?', '#']).next().unwrap_or(raw_path);
        let (host, hostname, port) = split_authority_host(authority, default_port)?;
        let path = strip_git_suffix_and_slashes(raw_path);
        if path.is_empty() {
            return None;
        }
        return Some(ParsedGitRemoteUrl {
            scheme,
            host,
            hostname,
            port,
            path: path.to_owned(),
        });
    }
    // Reject Windows drive paths like `C:\repo` or `C:/repo`.
    let bytes = trimmed.as_bytes();
    if bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && matches!(bytes[2], b'\\' | b'/')
    {
        return None;
    }
    // SCP-like syntax: `[user@]host:path` (no scheme, no slash/space before `:`).
    let (lhs, rhs) = trimmed.split_once(':')?;
    if lhs.is_empty() || lhs.contains(['/', '\\', ' ', '\t']) {
        return None;
    }
    let host = lhs
        .rsplit_once('@')
        .map_or(lhs, |(_, h)| h)
        .to_ascii_lowercase();
    let path = strip_git_suffix_and_slashes(rhs);
    if host.is_empty() || path.is_empty() {
        return None;
    }
    Some(ParsedGitRemoteUrl {
        scheme: RemoteScheme::Scp,
        hostname: host.clone(),
        host,
        port: None,
        path: path.to_owned(),
    })
}

fn split_normalized_base_url(base_url: &str) -> Option<(String, String, String, String)> {
    let trimmed = base_url.trim().trim_end_matches('/');
    let lower = trimmed.to_ascii_lowercase();
    let (scheme, default_port, rest) = if lower.starts_with("https://") {
        ("https", "443", &trimmed[8..])
    } else if lower.starts_with("http://") {
        ("http", "80", &trimmed[7..])
    } else {
        return None;
    };
    if rest.contains(['?', '#']) {
        return None;
    }
    let (authority, base_path) = rest.split_once('/').unwrap_or((rest, ""));
    if authority.contains('@') {
        return None;
    }
    let (host, hostname, _) = split_authority_host(authority, Some(default_port))?;
    let base_path = base_path.trim_matches('/').to_owned();
    let normalized = if base_path.is_empty() {
        format!("{scheme}://{host}")
    } else {
        format!("{scheme}://{host}/{base_path}")
    };
    Some((normalized, host, hostname, base_path))
}

fn strip_base_path_prefix<'a>(remote_path: &'a str, base_path: &str) -> Option<&'a str> {
    if base_path.is_empty() {
        return Some(remote_path);
    }
    let lower_path = remote_path.to_ascii_lowercase();
    let lower_base = base_path.to_ascii_lowercase();
    if lower_path.len() <= lower_base.len() + 1
        || !lower_path.starts_with(&lower_base)
        || lower_path.as_bytes()[lower_base.len()] != b'/'
    {
        return None;
    }
    Some(&remote_path[base_path.len() + 1..])
}

fn matches_ssh_host_entry(parsed: &ParsedGitRemoteUrl, entry: &str) -> bool {
    let normalized = entry.trim().to_ascii_lowercase();
    if normalized.is_empty() {
        return false;
    }
    if normalized == parsed.host || normalized == parsed.hostname {
        return true;
    }
    parsed
        .port
        .as_deref()
        .is_some_and(|p| normalized == format!("{}:{p}", parsed.hostname))
}

fn match_remote_against_instance(
    parsed: &ParsedGitRemoteUrl,
    instance: &GitHostInstanceDescriptor,
) -> Option<RemoteRepoRef> {
    let (normalized_base, base_host, base_hostname, base_path) =
        split_normalized_base_url(&instance.base_url)?;
    let candidate_path = match parsed.scheme {
        RemoteScheme::Http | RemoteScheme::Https => {
            if parsed.host != base_host {
                return None;
            }
            strip_base_path_prefix(&parsed.path, &base_path)?
        }
        RemoteScheme::Ssh | RemoteScheme::Scp => {
            let ssh_match = parsed.hostname == base_hostname
                || instance
                    .ssh_hosts
                    .iter()
                    .any(|entry| matches_ssh_host_entry(parsed, entry));
            if !ssh_match {
                return None;
            }
            // GitLab SSH remotes never carry the HTTP relative_url_root (`base_path`).
            &parsed.path
        }
    };
    let segments = normalize_repo_path_segments(candidate_path)?;
    if instance.kind == "github" && segments.len() != 2 {
        return None;
    }
    Some(RemoteRepoRef {
        provider: instance.kind.clone(),
        base_url: normalized_base,
        repo_path: segments.join("/"),
    })
}

fn looks_like_gitlab_hostname(hostname: &str) -> bool {
    hostname == "gitlab.com"
        || hostname == "www.gitlab.com"
        || hostname.split('.').any(|part| part == "gitlab")
}

/// Resolves a git remote URL to a provider/baseUrl/repoPath descriptor, matching TS
/// `packages/shared/src/git-host.ts::resolveRemoteRepoFromUrl`.
pub fn resolve_remote_repo_from_url(
    remote_url: &str,
    instances: &[GitHostInstanceDescriptor],
) -> Option<RemoteRepoRef> {
    let parsed = parse_git_remote_url(remote_url)?;
    let mut ordered: Vec<&GitHostInstanceDescriptor> = instances.iter().collect();
    ordered.sort_by_key(|inst| std::cmp::Reverse(inst.base_url.len()));
    for instance in ordered {
        if let Some(matched) = match_remote_against_instance(&parsed, instance) {
            return Some(matched);
        }
    }
    if parsed.hostname == "github.com" || parsed.hostname == "www.github.com" {
        let segments = normalize_repo_path_segments(&parsed.path)?;
        if segments.len() != 2 {
            return None;
        }
        return Some(RemoteRepoRef {
            provider: "github".to_owned(),
            base_url: DEFAULT_GITHUB_BASE_URL.to_owned(),
            repo_path: segments.join("/"),
        });
    }
    if looks_like_gitlab_hostname(&parsed.hostname) {
        let segments = normalize_repo_path_segments(&parsed.path)?;
        let base_url = if parsed.hostname == "gitlab.com" || parsed.hostname == "www.gitlab.com" {
            DEFAULT_GITLAB_BASE_URL.to_owned()
        } else {
            match parsed.scheme {
                RemoteScheme::Http => format!("http://{}", parsed.host),
                RemoteScheme::Https => format!("https://{}", parsed.host),
                RemoteScheme::Ssh | RemoteScheme::Scp => format!("https://{}", parsed.hostname),
            }
        };
        return Some(RemoteRepoRef {
            provider: "gitlab".to_owned(),
            base_url,
            repo_path: segments.join("/"),
        });
    }
    None
}

/// Mirrors TS `extractUnmatchedRemoteHost` for surfacing unrecognized git remote hosts.
pub fn extract_unmatched_remote_host(remote_url: &str) -> Option<String> {
    let parsed = parse_git_remote_url(remote_url)?;
    Some(match parsed.scheme {
        RemoteScheme::Http => format!("http://{}", parsed.host),
        RemoteScheme::Https => format!("https://{}", parsed.host),
        RemoteScheme::Ssh | RemoteScheme::Scp => parsed.hostname,
    })
}

fn is_default_github_remote_repo(remote: &RemoteRepoRef) -> bool {
    remote.provider == "github"
        && remote
            .base_url
            .eq_ignore_ascii_case(DEFAULT_GITHUB_BASE_URL)
}

#[derive(Default)]
struct GitConfigRemotes {
    remotes: Vec<String>,
    remote_urls: BTreeMap<String, (Option<String>, Option<String>)>,
    branch_remotes: BTreeMap<String, String>,
}

fn read_git_config_remotes(common_dir: &Path) -> GitConfigRemotes {
    let mut parsed = GitConfigRemotes::default();
    let Ok(text) = fs::read_to_string(common_dir.join("config")) else {
        return parsed;
    };
    enum Section {
        None,
        Remote(String),
        Branch(String),
    }
    let mut section = Section::None;
    for raw_line in text.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') || line.starts_with(';') {
            continue;
        }
        if let Some(header) = line.strip_prefix('[').and_then(|s| s.strip_suffix(']')) {
            let header = header.trim();
            section = if let Some(rest) = header.strip_prefix("remote ") {
                let name = rest.trim().trim_matches('"').to_owned();
                if !name.is_empty() && !parsed.remotes.contains(&name) {
                    parsed.remotes.push(name.clone());
                }
                Section::Remote(name)
            } else if let Some(rest) = header.strip_prefix("branch ") {
                let name = rest.trim().trim_matches('"').to_owned();
                Section::Branch(name)
            } else {
                Section::None
            };
            continue;
        }
        let Some((k, v)) = line.split_once('=') else {
            continue;
        };
        let key = k.trim();
        let val = v.trim();
        if val.is_empty() {
            continue;
        }
        match &section {
            Section::Remote(name) => {
                let entry = parsed.remote_urls.entry(name.clone()).or_default();
                if key.eq_ignore_ascii_case("pushurl") && entry.0.is_none() {
                    entry.0 = Some(val.to_owned());
                } else if key.eq_ignore_ascii_case("url") && entry.1.is_none() {
                    entry.1 = Some(val.to_owned());
                }
            }
            Section::Branch(name) => {
                if key.eq_ignore_ascii_case("remote") {
                    parsed.branch_remotes.insert(name.clone(), val.to_owned());
                }
            }
            Section::None => {}
        }
    }
    parsed
}

fn probe_remote_repo(
    common_dir: &Path,
    current_branch: Option<&str>,
    git_hosts: &[GitHostInstanceDescriptor],
) -> (Option<RemoteRepoRef>, Option<String>, Option<String>) {
    let cfg = read_git_config_remotes(common_dir);
    let current_remote = current_branch.and_then(|b| cfg.branch_remotes.get(b));
    let mut prioritized = Vec::new();
    if let Some(r) = current_remote
        && cfg.remotes.contains(r)
    {
        prioritized.push(r.as_str());
    }
    if cfg.remotes.iter().any(|r| r == "origin")
        && current_remote.map(String::as_str) != Some("origin")
    {
        prioritized.push("origin");
    }
    if prioritized.is_empty() && cfg.remotes.len() == 1 {
        prioritized.push(cfg.remotes[0].as_str());
    }
    let mut first_unmatched = None;
    for remote_name in prioritized {
        let Some((push_url, fetch_url)) = cfg.remote_urls.get(remote_name) else {
            continue;
        };
        for url in [push_url.as_deref(), fetch_url.as_deref()]
            .into_iter()
            .flatten()
        {
            if let Some(remote_repo) = resolve_remote_repo_from_url(url, git_hosts) {
                let github_repo_full_name = is_default_github_remote_repo(&remote_repo)
                    .then(|| remote_repo.repo_path.clone());
                return (Some(remote_repo), github_repo_full_name, None);
            }
            if first_unmatched.is_none() {
                first_unmatched = extract_unmatched_remote_host(url);
            }
        }
    }
    (None, None, first_unmatched)
}

pub fn parse_github_repo_full_name(remote_url: &str) -> Option<String> {
    let trimmed = remote_url.trim().trim_end_matches('/');
    let rest = trimmed
        .strip_prefix("git@github.com:")
        .or_else(|| trimmed.strip_prefix("ssh://git@github.com/"))
        .or_else(|| trimmed.strip_prefix("https://github.com/"))
        .or_else(|| trimmed.strip_prefix("http://github.com/"))?;
    let without_git = rest.strip_suffix(".git").unwrap_or(rest);
    let mut parts = without_git.split('/');
    let owner = parts.next()?.trim();
    let repo = parts.next()?.trim();
    if owner.is_empty() || repo.is_empty() || parts.next().is_some() {
        return None;
    }
    Some(format!("{owner}/{repo}"))
}

pub fn inspect_git_summary(root: &Path) -> LocalProjectGitSummary {
    inspect_git_summary_with_hosts(root, &[])
}

pub fn inspect_git_summary_with_hosts(
    root: &Path,
    git_hosts: &[GitHostInstanceDescriptor],
) -> LocalProjectGitSummary {
    if !root.exists() {
        return LocalProjectGitSummary::non_git();
    }
    let Some(GitDirInfo {
        git_dir,
        common_dir,
        ..
    }) = resolve_git_dirs(root)
    else {
        return LocalProjectGitSummary::non_git();
    };

    let current_branch = read_symbolic_ref_target(&git_dir.join("HEAD"))
        .and_then(|r| r.strip_prefix("refs/heads/").map(ToOwned::to_owned));

    let origin_head = read_symbolic_ref_target(&common_dir.join("refs/remotes/origin/HEAD"))
        .and_then(|r| {
            r.strip_prefix("refs/remotes/origin/")
                .or_else(|| r.strip_prefix("origin/"))
                .map(ToOwned::to_owned)
        });

    let default_branch = origin_head
        .or_else(|| local_ref_exists(&common_dir, "refs/heads/main").then(|| "main".to_string()))
        .or_else(|| {
            local_ref_exists(&common_dir, "refs/heads/master").then(|| "master".to_string())
        })
        .or_else(|| current_branch.clone());

    let (remote_repo, github_repo_full_name, unmatched_remote_host) =
        probe_remote_repo(&common_dir, current_branch.as_deref(), git_hosts);

    LocalProjectGitSummary {
        git: true,
        current_branch,
        default_branch,
        github_repo_full_name,
        remote_repo,
        unmatched_remote_host,
    }
}

fn is_safe_submodule_path(value: &str) -> bool {
    !value.is_empty()
        && value.split('/').all(|part| {
            !part.is_empty()
                && part != "."
                && part != ".."
                && !part.chars().any(|c| (c as u32) < 32)
                && !part.contains(['\\', '<', '>', ':', '"', '|', '?', '*'])
                && !part.ends_with(['.', ' '])
                && !part.eq_ignore_ascii_case(".git")
        })
}

fn redact_local_submodule_url(url: &str) -> String {
    let trimmed = url.trim();
    if trimmed.starts_with('/')
        || trimmed.starts_with('\\')
        || trimmed.starts_with("file://")
        || (trimmed.len() >= 2 && trimmed.as_bytes()[1] == b':')
    {
        return String::new();
    }
    trimmed.to_string()
}

pub fn probe_local_project_member(root: &Path) -> ProjectLocalMemberProbe {
    let summary = inspect_git_summary(root);
    if !summary.git {
        return ProjectLocalMemberProbe::non_git();
    }
    let mut submodules = Vec::new();
    let gitmodules_path = root.join(".gitmodules");
    if gitmodules_path.is_file()
        && let Some(raw) = run_git_text(
            root,
            &[
                "config",
                "--file",
                ".gitmodules",
                "--get-regexp",
                "^submodule\\.",
            ],
        )
    {
        let mut by_name: BTreeMap<String, (Option<String>, Option<String>)> = BTreeMap::new();
        for line in raw.lines() {
            let Some((key, val)) = line.split_once(' ') else {
                continue;
            };
            let Some(rest) = key.strip_prefix("submodule.") else {
                continue;
            };
            if let Some(name) = rest.strip_suffix(".path") {
                by_name.entry(name.to_string()).or_default().0 = Some(val.trim().to_string());
            } else if let Some(name) = rest.strip_suffix(".url") {
                by_name.entry(name.to_string()).or_default().1 = Some(val.trim().to_string());
            }
        }
        for (_name, (path_opt, url_opt)) in by_name {
            let Some(path) = path_opt.filter(|p| is_safe_submodule_path(p)) else {
                continue;
            };
            let raw_url = url_opt.unwrap_or_default();
            let repo_full_name = parse_github_repo_full_name(&raw_url);
            submodules.push(ProjectSubmoduleProbe {
                path,
                url: redact_local_submodule_url(&raw_url),
                repo_full_name,
            });
        }
    }
    ProjectLocalMemberProbe {
        is_git: true,
        repo_full_name: summary.github_repo_full_name,
        submodules,
    }
}

pub fn list_branches(root: &Path, query: &BranchListQuery) -> PortResult<BranchListPage> {
    let summary = inspect_git_summary(root);
    if !summary.git {
        return Ok(BranchListPage {
            git: false,
            current_branch: None,
            default_branch: None,
            pinned_branches: Vec::new(),
            branches: Vec::new(),
            truncated: false,
            next_cursor: None,
            total_count: 0,
        });
    }

    let raw_branches = run_git_text(
        root,
        &["for-each-ref", "--format=%(refname:short)", "refs/heads"],
    )
    .unwrap_or_default();
    let mut all_branches: Vec<String> = raw_branches
        .lines()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .collect();
    all_branches.sort();
    all_branches.dedup();

    let mut pinned_branches = Vec::new();
    for candidate in [&summary.current_branch, &summary.default_branch]
        .into_iter()
        .flatten()
    {
        if all_branches.iter().any(|b| b == candidate) && !pinned_branches.contains(candidate) {
            pinned_branches.push(candidate.clone());
        }
    }

    let filter = query
        .query
        .as_deref()
        .map(str::trim)
        .filter(|q| !q.is_empty())
        .map(|q| q.to_ascii_lowercase());

    let filtered: Vec<String> = match filter {
        Some(q) => all_branches
            .into_iter()
            .filter(|b| b.to_ascii_lowercase().contains(&q))
            .collect(),
        None => all_branches,
    };

    let total_count = filtered.len();
    let limit = query.limit.clamp(1, 200);
    let offset = query
        .cursor
        .as_deref()
        .and_then(|c| c.parse::<usize>().ok())
        .unwrap_or(0)
        .min(total_count);

    let branches: Vec<String> = filtered.into_iter().skip(offset).take(limit).collect();
    let next_offset = offset + branches.len();
    let truncated = next_offset < total_count;
    let next_cursor = truncated.then(|| next_offset.to_string());

    Ok(BranchListPage {
        git: true,
        current_branch: summary.current_branch,
        default_branch: summary.default_branch,
        pinned_branches,
        branches,
        truncated,
        next_cursor,
        total_count,
    })
}

fn score_subsequence(lower_path: &str, query: &str) -> Option<i64> {
    let path_bytes = lower_path.as_bytes();
    let query_bytes = query.as_bytes();
    if query_bytes.is_empty() {
        return Some(0);
    }
    let mut score: i64 = 0;
    let mut q_idx = 0usize;
    let mut prev_match: isize = -2;

    for (idx, &ch) in path_bytes.iter().enumerate() {
        if q_idx >= query_bytes.len() {
            break;
        }
        if ch != query_bytes[q_idx] {
            continue;
        }
        let prev_char = if idx == 0 { b'/' } else { path_bytes[idx - 1] };
        let idx_isize = isize::try_from(idx).unwrap_or(0);
        if idx_isize == prev_match + 1 {
            score += 5_000;
        }
        if matches!(prev_char, b'/' | b'-' | b'_' | b'.') {
            score += 3_000;
        }
        score += 1_000;
        prev_match = idx_isize;
        q_idx += 1;
    }

    (q_idx == query_bytes.len()).then_some(score)
}

pub fn score_local_project_file_path(path_value: &str, normalized_query: &str) -> Option<i64> {
    let lower_path = path_value.to_ascii_lowercase();
    let basename = match lower_path.rfind('/') {
        Some(slash) => &lower_path[slash + 1..],
        None => lower_path.as_str(),
    };
    let path_len = i64::try_from(lower_path.len()).unwrap_or(0);
    let base_len = i64::try_from(basename.len()).unwrap_or(0);

    if basename == normalized_query {
        return Some(BASENAME_EXACT);
    }
    if basename.starts_with(normalized_query) {
        return Some(BASENAME_PREFIX - base_len * 1_000);
    }
    if let Some(base_idx) = basename.find(normalized_query) {
        let idx_i64 = i64::try_from(base_idx).unwrap_or(0);
        return Some(BASENAME_CONTAINS - (idx_i64 + base_len) * 1_000);
    }
    if lower_path.starts_with(normalized_query) {
        return Some(PATH_PREFIX - path_len * 10);
    }
    if let Some(path_idx) = lower_path.find(normalized_query) {
        let idx_i64 = i64::try_from(path_idx).unwrap_or(0);
        return Some(PATH_CONTAINS - idx_i64 * 100 - path_len * 10);
    }
    score_subsequence(&lower_path, normalized_query)
        .map(|sub| SUBSEQUENCE_BASE + sub - path_len * 10)
}

pub fn rank_project_file_paths(paths: &[String], query: &str, limit: usize) -> FileSearchResult {
    let clamped_limit = limit.clamp(1, 500);
    let normalized = query.trim().trim_start_matches('@').to_ascii_lowercase();

    if normalized.is_empty() {
        let mut shallow: Vec<&String> = paths.iter().collect();
        shallow.sort_by(|left, right| {
            let depth_left = left.bytes().filter(|&b| b == b'/').count();
            let depth_right = right.bytes().filter(|&b| b == b'/').count();
            depth_left.cmp(&depth_right).then_with(|| left.cmp(right))
        });
        let total = shallow.len();
        let out: Vec<String> = shallow.into_iter().take(clamped_limit).cloned().collect();
        return FileSearchResult {
            truncated: total > out.len(),
            paths: out,
        };
    }

    let mut scored: Vec<(i64, &String)> = paths
        .iter()
        .filter_map(|p| score_local_project_file_path(p, &normalized).map(|s| (s, p)))
        .collect();
    scored.sort_by(|(score_a, path_a), (score_b, path_b)| {
        score_b.cmp(score_a).then_with(|| path_a.cmp(path_b))
    });
    let total = scored.len();
    let out: Vec<String> = scored
        .into_iter()
        .take(clamped_limit)
        .map(|(_, p)| p.clone())
        .collect();

    FileSearchResult {
        truncated: total > out.len(),
        paths: out,
    }
}

pub fn search_project_files(
    root: &Path,
    query: &str,
    limit: usize,
) -> PortResult<FileSearchResult> {
    let (paths, scan_truncated) =
        collect_project_file_paths(root, MAX_HOST_SEARCH_CANDIDATE_FILES)?;
    let mut res = rank_project_file_paths(&paths, query, limit);
    res.truncated |= scan_truncated;
    Ok(res)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn host(id: &str, kind: &str, base_url: &str, ssh_hosts: &[&str]) -> GitHostInstanceDescriptor {
        GitHostInstanceDescriptor {
            id: id.to_owned(),
            kind: kind.to_owned(),
            base_url: base_url.to_owned(),
            ssh_hosts: ssh_hosts.iter().map(|s| (*s).to_owned()).collect(),
        }
    }

    #[test]
    fn resolve_remote_repo_matches_github_gitlab_custom_subpath_and_ssh_hosts() {
        // Default GitHub (2-segment only)
        assert_eq!(
            resolve_remote_repo_from_url("git@github.com:LodyAI/Lody.git", &[]),
            Some(RemoteRepoRef {
                provider: "github".to_owned(),
                base_url: "https://github.com".to_owned(),
                repo_path: "LodyAI/Lody".to_owned(),
            })
        );
        assert_eq!(
            resolve_remote_repo_from_url("https://github.com/org/sub/repo.git", &[]),
            None
        );

        // GitLab.com & nested subgroup
        assert_eq!(
            resolve_remote_repo_from_url("https://gitlab.com/group/sub/app.git", &[]),
            Some(RemoteRepoRef {
                provider: "gitlab".to_owned(),
                base_url: "https://gitlab.com".to_owned(),
                repo_path: "group/sub/app".to_owned(),
            })
        );
        assert_eq!(
            resolve_remote_repo_from_url("git@gitlab.com:group/sub/app.git", &[]),
            Some(RemoteRepoRef {
                provider: "gitlab".to_owned(),
                base_url: "https://gitlab.com".to_owned(),
                repo_path: "group/sub/app".to_owned(),
            })
        );

        // Self-hosted gitlab.* hostname heuristic without descriptor
        assert_eq!(
            resolve_remote_repo_from_url(
                "https://code.gitlab.corp.internal:8443/team/sub/app.git",
                &[]
            ),
            Some(RemoteRepoRef {
                provider: "gitlab".to_owned(),
                base_url: "https://code.gitlab.corp.internal:8443".to_owned(),
                repo_path: "team/sub/app".to_owned(),
            })
        );

        // Custom non-gitlab host matched via descriptor (subpath HTTP + SSH alias without subpath)
        let instances = [
            host("root", "gitlab", "https://git.corp.internal", &[]),
            host(
                "sub",
                "gitlab",
                "https://git.corp.internal/gitlab",
                &["ssh.git.corp.internal"],
            ),
        ];
        assert_eq!(
            resolve_remote_repo_from_url(
                "https://git.corp.internal/gitlab/team/sub/app.git",
                &instances
            ),
            Some(RemoteRepoRef {
                provider: "gitlab".to_owned(),
                base_url: "https://git.corp.internal/gitlab".to_owned(),
                repo_path: "team/sub/app".to_owned(),
            })
        );
        assert_eq!(
            resolve_remote_repo_from_url(
                "ssh://git@ssh.git.corp.internal:2222/team/sub/app.git",
                &instances
            ),
            Some(RemoteRepoRef {
                provider: "gitlab".to_owned(),
                base_url: "https://git.corp.internal/gitlab".to_owned(),
                repo_path: "team/sub/app".to_owned(),
            })
        );

        // Unmatched host
        assert_eq!(
            resolve_remote_repo_from_url("https://code.example.org:9443/a/b.git", &[]),
            None
        );
        assert_eq!(
            extract_unmatched_remote_host("https://code.example.org:9443/a/b.git").as_deref(),
            Some("https://code.example.org:9443")
        );
        assert_eq!(
            extract_unmatched_remote_host("git@code.example.org:a/b.git").as_deref(),
            Some("code.example.org")
        );
    }

    #[test]
    fn inspect_git_summary_with_hosts_prioritizes_branch_remote_and_pushurl() {
        let tmp = tempfile::tempdir().unwrap();
        let git_dir = tmp.path().join(".git");
        fs::create_dir_all(git_dir.join("refs/heads")).unwrap();
        fs::write(git_dir.join("HEAD"), "ref: refs/heads/feat\n").unwrap();
        fs::write(
            git_dir.join("config"),
            r#"
[remote "origin"]
    url = https://github.com/org/mirror.git
[remote "upstream"]
    url = https://unknown.example.org/org/repo.git
    pushurl = https://git.corp.internal/gitlab/team/app.git
[branch "feat"]
    remote = upstream
"#,
        )
        .unwrap();
        let instances = [host(
            "gl",
            "gitlab",
            "https://git.corp.internal/gitlab",
            &[],
        )];
        let summary = inspect_git_summary_with_hosts(tmp.path(), &instances);
        assert!(summary.git);
        assert_eq!(summary.github_repo_full_name, None);
        assert_eq!(
            summary.remote_repo,
            Some(RemoteRepoRef {
                provider: "gitlab".to_owned(),
                base_url: "https://git.corp.internal/gitlab".to_owned(),
                repo_path: "team/app".to_owned(),
            })
        );
        assert_eq!(summary.unmatched_remote_host, None);

        // Without descriptor, falls through to prioritized `origin`.
        let fallback = inspect_git_summary_with_hosts(tmp.path(), &[]);
        assert_eq!(
            fallback.remote_repo,
            Some(RemoteRepoRef {
                provider: "github".to_owned(),
                base_url: "https://github.com".to_owned(),
                repo_path: "org/mirror".to_owned(),
            })
        );
        assert_eq!(
            fallback.github_repo_full_name.as_deref(),
            Some("org/mirror")
        );
        assert_eq!(fallback.unmatched_remote_host, None);

        // When no remote matches, reports unmatched_remote_host.
        fs::write(
            git_dir.join("config"),
            "[remote \"origin\"]\n    url = https://git.corp.internal/gitlab/team/app.git\n",
        )
        .unwrap();
        let unmatched = inspect_git_summary_with_hosts(tmp.path(), &[]);
        assert_eq!(unmatched.remote_repo, None);
        assert_eq!(unmatched.github_repo_full_name, None);
        assert_eq!(
            unmatched.unmatched_remote_host.as_deref(),
            Some("https://git.corp.internal")
        );
    }
}
