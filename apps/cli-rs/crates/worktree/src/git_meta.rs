use crate::scan::collect_project_file_paths;
use lody_ports::{
    BranchListPage, BranchListQuery, FileSearchResult, LocalProjectGitSummary, PortResult,
    ProjectLocalMemberProbe, ProjectSubmoduleProbe,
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

fn read_origin_remote_url(common_dir: &Path) -> Option<String> {
    let text = fs::read_to_string(common_dir.join("config")).ok()?;
    let mut in_origin = false;
    for raw_line in text.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') || line.starts_with(';') {
            continue;
        }
        if line.starts_with('[') && line.ends_with(']') {
            let header = &line[1..line.len() - 1];
            in_origin = header.trim() == "remote \"origin\"";
            continue;
        }
        if in_origin
            && let Some((k, v)) = line.split_once('=')
            && k.trim().eq_ignore_ascii_case("url")
        {
            let url = v.trim();
            if !url.is_empty() {
                return Some(url.to_string());
            }
        }
    }
    None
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

    let github_repo_full_name =
        read_origin_remote_url(&common_dir).and_then(|u| parse_github_repo_full_name(&u));

    LocalProjectGitSummary {
        git: true,
        current_branch,
        default_branch,
        github_repo_full_name,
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
