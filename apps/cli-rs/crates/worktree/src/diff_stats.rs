use crate::bounded_git::{GitRunOutcome, run_program_bounded};
use crate::code_collab::{CODE_COLLAB_BINARY_SNIFF_PREFIX_BYTES, CODE_COLLAB_MAX_RAW_TEXT_BYTES};
use crate::turn_diff::{compute_line_diff_counts, git_diff_base_ref_candidates};
use lody_ports::{
    ClockPort, DiffStoreOldSnapshot, DiffStorePort, SessionId, WorkspaceDiffGitResult,
    WorkspaceDiffLineCounts, WorkspaceDiffSummary, WorkspaceDiffSummaryScope, WorkspaceId,
};
use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, File};
use std::io::{ErrorKind, Read};
use std::path::{Component, Path, PathBuf};
#[cfg(test)]
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

const GIT_COMMAND_TIMEOUT_MS: u64 = 15_000;

const MAX_GIT_STDOUT_BYTES: usize = 8 * 1024 * 1024;
const MAX_STATS_SCAN_BYTES: usize = 64 * 1024 * 1024;

const UNTRACKED_LINE_STATS_BUDGET: usize = 1_000;
const DIFF_STORE_MAX_PATHS: usize = 10_000;
const LODY_ROOT_PATH_PREFIX: &str = "/lody-roots/";

enum BoundedCommandOutput {
    Exited { status_ok: bool, stdout: Vec<u8> },
    Canceled,
    Failed(String),
}

fn is_canceled(cancel: Option<&AtomicBool>) -> bool {
    cancel.is_some_and(|flag| flag.load(Ordering::Acquire))
}

fn run_git_bounded(
    workdir: &Path,
    args: &[&str],
    stdin_payload: Option<&[u8]>,
    _clock: Option<&dyn ClockPort>,
    cancel: Option<&AtomicBool>,
) -> BoundedCommandOutput {
    if is_canceled(cancel) {
        return BoundedCommandOutput::Canceled;
    }
    match run_program_bounded(
        "git",
        workdir,
        args,
        stdin_payload,
        MAX_GIT_STDOUT_BYTES,
        Duration::from_millis(GIT_COMMAND_TIMEOUT_MS),
        cancel,
    ) {
        _ if is_canceled(cancel) => BoundedCommandOutput::Canceled,
        GitRunOutcome::Ok(stdout) => BoundedCommandOutput::Exited {
            status_ok: true,
            stdout,
        },
        GitRunOutcome::Failed => BoundedCommandOutput::Exited {
            status_ok: false,
            stdout: Vec::new(),
        },
        GitRunOutcome::TimedOut => BoundedCommandOutput::Failed("git command timed out".into()),
        GitRunOutcome::OutputLimitExceeded(_) => {
            BoundedCommandOutput::Failed("git output exceeded limit".into())
        }
    }
}

fn resolve_git_commits_batch(
    workdir: &Path,
    refs: &[&str],
    clock: Option<&dyn ClockPort>,
    cancel: Option<&AtomicBool>,
) -> Result<BTreeMap<String, String>, WorkspaceDiffGitResult> {
    if refs.is_empty() {
        return Ok(BTreeMap::new());
    }
    let mut input = String::new();
    for reference in refs {
        input.push_str(reference);
        input.push_str("^{commit}\n");
    }
    let out = match run_git_bounded(
        workdir,
        &["cat-file", "--batch-check"],
        Some(input.as_bytes()),
        clock,
        cancel,
    ) {
        BoundedCommandOutput::Exited {
            status_ok: true,
            stdout,
        } => stdout,
        BoundedCommandOutput::Exited {
            status_ok: false, ..
        } => {
            return Err(WorkspaceDiffGitResult::Unavailable(
                "git cat-file --batch-check exited nonzero".to_string(),
            ));
        }
        BoundedCommandOutput::Canceled => return Err(WorkspaceDiffGitResult::Canceled),
        BoundedCommandOutput::Failed(msg) => return Err(WorkspaceDiffGitResult::Unavailable(msg)),
    };

    let text = String::from_utf8_lossy(&out);
    let mut resolved = BTreeMap::new();
    for (line, reference) in text.lines().zip(refs.iter()) {
        let mut parts = line.split_whitespace();
        let Some(oid) = parts.next() else {
            continue;
        };
        let Some(kind) = parts.next() else {
            continue;
        };
        if kind == "commit" && oid.len() >= 7 && oid.bytes().all(|b| b.is_ascii_hexdigit()) {
            resolved.insert((*reference).to_string(), oid.to_string());
        }
    }
    Ok(resolved)
}

fn resolve_git_diff_base(
    workdir: &Path,
    scope: WorkspaceDiffSummaryScope,
    base_branch: Option<&str>,
    clock: Option<&dyn ClockPort>,
    cancel: Option<&AtomicBool>,
) -> Result<String, WorkspaceDiffGitResult> {
    let check = run_git_bounded(
        workdir,
        &["rev-parse", "--is-inside-work-tree"],
        None,
        clock,
        cancel,
    );
    match check {
        BoundedCommandOutput::Exited {
            status_ok: true,
            stdout,
        } if stdout.trim_ascii() == b"true" => {}
        BoundedCommandOutput::Exited { .. } => return Err(WorkspaceDiffGitResult::NotAGitWorktree),
        BoundedCommandOutput::Canceled => return Err(WorkspaceDiffGitResult::Canceled),
        BoundedCommandOutput::Failed(msg) => return Err(WorkspaceDiffGitResult::Unavailable(msg)),
    }

    let candidates = match scope {
        WorkspaceDiffSummaryScope::Branch => git_diff_base_ref_candidates(base_branch),
        WorkspaceDiffSummaryScope::Uncommitted => Vec::new(),
    };
    let mut batch_refs = Vec::with_capacity(candidates.len() + 1);
    batch_refs.push("HEAD");
    for candidate in &candidates {
        batch_refs.push(candidate.as_str());
    }
    let commits = resolve_git_commits_batch(workdir, &batch_refs, clock, cancel)?;
    let Some(head_oid) = commits.get("HEAD").cloned() else {
        return Err(WorkspaceDiffGitResult::NoCommits);
    };

    if scope == WorkspaceDiffSummaryScope::Branch
        && let Some(base_ref) = candidates.iter().find(|cand| commits.contains_key(*cand))
    {
        match run_git_bounded(
            workdir,
            &["merge-base", base_ref, "HEAD"],
            None,
            clock,
            cancel,
        ) {
            BoundedCommandOutput::Exited {
                status_ok: true,
                stdout,
            } => {
                let merge_base = String::from_utf8_lossy(&stdout).trim().to_string();
                if !merge_base.is_empty() {
                    return Ok(merge_base);
                }
            }
            BoundedCommandOutput::Exited {
                status_ok: false, ..
            } => {}
            BoundedCommandOutput::Canceled => return Err(WorkspaceDiffGitResult::Canceled),
            BoundedCommandOutput::Failed(msg) => {
                return Err(WorkspaceDiffGitResult::Unavailable(msg));
            }
        }
    }

    Ok(head_oid)
}

fn has_valid_relative_segments(rel_path: &str) -> bool {
    if rel_path.is_empty() || rel_path.contains('\0') || rel_path.starts_with('/') {
        return false;
    }
    if rel_path.len() >= 2 {
        let bytes = rel_path.as_bytes();
        if bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
            return false;
        }
    }
    let mut has_component = false;
    for component in Path::new(rel_path).components() {
        match component {
            Component::Normal(part) => {
                if part == ".git" {
                    return false;
                }
                has_component = true;
            }
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => return false,
        }
    }
    has_component
}

fn parse_numstat_z(stdout: &[u8]) -> (BTreeMap<String, Option<(u64, u64)>>, bool) {
    let mut entries = BTreeMap::new();
    let mut all_known = true;
    let tokens: Vec<&[u8]> = stdout.split(|&b| b == 0).collect();
    let mut idx = 0usize;
    while idx < tokens.len() {
        let token = tokens[idx];
        idx += 1;
        if token.is_empty() {
            continue;
        }
        let Ok(record) = std::str::from_utf8(token) else {
            all_known = false;
            continue;
        };
        let mut fields = record.splitn(3, '\t');
        let (Some(add_raw), Some(del_raw), Some(path_part)) =
            (fields.next(), fields.next(), fields.next())
        else {
            all_known = false;
            continue;
        };
        let path_str = if path_part.is_empty() {
            // `-z -M` emits `<add>\t<del>\t\0<old_path>\0<new_path>\0` for renames/copies.
            let _old_path = tokens.get(idx).copied().unwrap_or(&[]);
            let new_bytes = tokens.get(idx + 1).copied().unwrap_or(&[]);
            idx = idx.saturating_add(2);
            match std::str::from_utf8(new_bytes) {
                Ok(p) if !p.is_empty() => p.to_string(),
                _ => {
                    all_known = false;
                    continue;
                }
            }
        } else {
            path_part.to_string()
        };

        let counts = if add_raw == "-" || del_raw == "-" {
            // Confirmed binary changes contribute (0, 0) lines while retaining known line stats.
            Some((0u64, 0u64))
        } else if let (Ok(add), Ok(del)) = (add_raw.parse::<u64>(), del_raw.parse::<u64>()) {
            Some((add, del))
        } else {
            all_known = false;
            None
        };
        entries.insert(path_str, counts);
    }
    (entries, all_known)
}

fn parse_name_status_z(stdout: &[u8]) -> (BTreeSet<String>, bool) {
    let mut paths = BTreeSet::new();
    let mut parse_ok = true;
    let tokens: Vec<&[u8]> = stdout.split(|&b| b == 0).collect();
    let mut idx = 0usize;
    while idx < tokens.len() {
        let status_bytes = tokens[idx];
        idx += 1;
        if status_bytes.is_empty() {
            continue;
        }
        let Ok(status) = std::str::from_utf8(status_bytes) else {
            parse_ok = false;
            continue;
        };
        if status.starts_with('R') || status.starts_with('C') {
            let _old_path = tokens.get(idx).copied().unwrap_or(&[]);
            let new_bytes = tokens.get(idx + 1).copied().unwrap_or(&[]);
            idx = idx.saturating_add(2);
            if let Ok(path) = std::str::from_utf8(new_bytes)
                && !path.is_empty()
            {
                paths.insert(path.to_string());
            } else {
                parse_ok = false;
            }
        } else {
            let path_bytes = tokens.get(idx).copied().unwrap_or(&[]);
            idx = idx.saturating_add(1);
            if let Ok(path) = std::str::from_utf8(path_bytes)
                && !path.is_empty()
            {
                paths.insert(path.to_string());
            } else {
                parse_ok = false;
            }
        }
    }
    (paths, parse_ok)
}

fn resolve_contained_regular_file(
    canonical_root: &Path,
    workdir: &Path,
    rel_path: &str,
) -> Option<PathBuf> {
    if !has_valid_relative_segments(rel_path) {
        return None;
    }
    let candidate = workdir.join(rel_path);
    let meta = fs::symlink_metadata(&candidate).ok()?;
    if meta.file_type().is_symlink() || !meta.is_file() {
        return None;
    }
    let parent = candidate.parent()?;
    let canonical_parent = fs::canonicalize(parent).ok()?;
    if !canonical_parent.starts_with(canonical_root) {
        return None;
    }
    Some(candidate)
}

enum UntrackedLineStats {
    Known { add: u64, del: u64 },
    Unknown,
}

fn inspect_untracked_line_stats(
    canonical_root: &Path,
    workdir: &Path,
    rel_path: &str,
    remaining: &mut u64,
) -> UntrackedLineStats {
    let Some(abs_path) = resolve_contained_regular_file(canonical_root, workdir, rel_path) else {
        return UntrackedLineStats::Unknown;
    };
    let Ok(meta) = fs::symlink_metadata(&abs_path) else {
        return UntrackedLineStats::Unknown;
    };
    if meta.len() > CODE_COLLAB_MAX_RAW_TEXT_BYTES as u64 || meta.len() > *remaining {
        return UntrackedLineStats::Unknown;
    }
    let Ok(file) = File::open(&abs_path) else {
        return UntrackedLineStats::Unknown;
    };
    let mut bytes = Vec::with_capacity(usize::try_from(meta.len()).unwrap_or(0));
    if file
        .take((CODE_COLLAB_MAX_RAW_TEXT_BYTES as u64).saturating_add(1))
        .read_to_end(&mut bytes)
        .is_err()
        || bytes.len() > CODE_COLLAB_MAX_RAW_TEXT_BYTES
    {
        return UntrackedLineStats::Unknown;
    }
    *remaining = remaining.saturating_sub(bytes.len() as u64);
    let prefix_len = bytes.len().min(CODE_COLLAB_BINARY_SNIFF_PREFIX_BYTES);
    if bytes[..prefix_len].contains(&0) {
        return UntrackedLineStats::Known { add: 0, del: 0 };
    }
    let Ok(text) = std::str::from_utf8(&bytes) else {
        return UntrackedLineStats::Unknown;
    };
    let (add, del) = compute_line_diff_counts(None, Some(text));
    UntrackedLineStats::Known {
        add: u64::from(add),
        del: u64::from(del),
    }
}

/// Computes aggregate Git workspace diff counts (tracked, staged, and untracked files) without paths or content.
pub fn compute_git_diff_summary(
    workdir: &Path,
    scope: WorkspaceDiffSummaryScope,
    base_branch: Option<&str>,
    clock: Option<&dyn ClockPort>,
    cancel: Option<&AtomicBool>,
) -> WorkspaceDiffGitResult {
    if is_canceled(cancel) {
        return WorkspaceDiffGitResult::Canceled;
    }
    if !workdir.is_dir() {
        return WorkspaceDiffGitResult::Unavailable("workspace directory missing".to_string());
    }
    let Ok(canonical_root) = fs::canonicalize(workdir) else {
        return WorkspaceDiffGitResult::Unavailable(
            "workspace canonicalization failed".to_string(),
        );
    };

    let base_rev = match resolve_git_diff_base(workdir, scope, base_branch, clock, cancel) {
        Ok(rev) => rev,
        Err(err) => return err,
    };

    let numstat_stdout = match run_git_bounded(
        workdir,
        &[
            "diff",
            "--numstat",
            "-z",
            "-M",
            "--no-ext-diff",
            "--no-textconv",
            "--relative",
            &base_rev,
            "--",
            ".",
        ],
        None,
        clock,
        cancel,
    ) {
        BoundedCommandOutput::Exited {
            status_ok: true,
            stdout,
        } => stdout,
        BoundedCommandOutput::Exited {
            status_ok: false, ..
        } => {
            return WorkspaceDiffGitResult::Unavailable("git diff --numstat failed".to_string());
        }
        BoundedCommandOutput::Canceled => return WorkspaceDiffGitResult::Canceled,
        BoundedCommandOutput::Failed(msg) => return WorkspaceDiffGitResult::Unavailable(msg),
    };

    let name_status_stdout = match run_git_bounded(
        workdir,
        &[
            "diff",
            "--name-status",
            "-z",
            "-M",
            "--no-ext-diff",
            "--no-textconv",
            "--relative",
            &base_rev,
            "--",
            ".",
        ],
        None,
        clock,
        cancel,
    ) {
        BoundedCommandOutput::Exited {
            status_ok: true,
            stdout,
        } => stdout,
        BoundedCommandOutput::Exited {
            status_ok: false, ..
        } => {
            return WorkspaceDiffGitResult::Unavailable(
                "git diff --name-status failed".to_string(),
            );
        }
        BoundedCommandOutput::Canceled => return WorkspaceDiffGitResult::Canceled,
        BoundedCommandOutput::Failed(msg) => return WorkspaceDiffGitResult::Unavailable(msg),
    };

    let untracked_stdout = match run_git_bounded(
        workdir,
        &["ls-files", "--others", "--exclude-standard", "-z"],
        None,
        clock,
        cancel,
    ) {
        BoundedCommandOutput::Exited {
            status_ok: true,
            stdout,
        } => stdout,
        BoundedCommandOutput::Exited {
            status_ok: false, ..
        } => {
            return WorkspaceDiffGitResult::Unavailable("git ls-files --others failed".to_string());
        }
        BoundedCommandOutput::Canceled => return WorkspaceDiffGitResult::Canceled,
        BoundedCommandOutput::Failed(msg) => return WorkspaceDiffGitResult::Unavailable(msg),
    };

    let (numstat_map, mut all_line_counts_known) = parse_numstat_z(&numstat_stdout);
    let (status_paths, status_ok) = parse_name_status_z(&name_status_stdout);
    if !status_ok {
        all_line_counts_known = false;
    }

    let mut total_add = 0u64;
    let mut total_del = 0u64;
    let mut changed_files = BTreeSet::new();

    for (path, counts) in numstat_map {
        changed_files.insert(path);
        match counts {
            Some((add, del)) => {
                total_add = total_add.saturating_add(add);
                total_del = total_del.saturating_add(del);
            }
            None => {
                all_line_counts_known = false;
            }
        }
    }

    for path in status_paths {
        if changed_files.insert(path) {
            // File appeared in name-status without numeric numstat entry.
            all_line_counts_known = false;
        }
    }

    let mut untracked_inspected = 0usize;
    let mut remaining = MAX_STATS_SCAN_BYTES as u64;
    for raw_entry in untracked_stdout.split(|&b| b == 0) {
        if raw_entry.is_empty() {
            continue;
        }
        if is_canceled(cancel) {
            return WorkspaceDiffGitResult::Canceled;
        }
        let Ok(rel_path) = std::str::from_utf8(raw_entry) else {
            // Non-UTF-8 filename still counts as a changed file with unknown line count.
            changed_files.insert(String::from_utf8_lossy(raw_entry).into_owned());
            all_line_counts_known = false;
            continue;
        };
        if !changed_files.insert(rel_path.to_string()) {
            continue;
        }
        untracked_inspected = untracked_inspected.saturating_add(1);
        if untracked_inspected > UNTRACKED_LINE_STATS_BUDGET {
            all_line_counts_known = false;
            continue;
        }
        match inspect_untracked_line_stats(&canonical_root, workdir, rel_path, &mut remaining) {
            UntrackedLineStats::Known { add, del } => {
                total_add = total_add.saturating_add(add);
                total_del = total_del.saturating_add(del);
            }
            UntrackedLineStats::Unknown => {
                all_line_counts_known = false;
            }
        }
    }

    WorkspaceDiffGitResult::Ready(WorkspaceDiffSummary {
        all_change: all_line_counts_known.then_some(WorkspaceDiffLineCounts {
            add: total_add,
            del: total_del,
        }),
        files: u64::try_from(changed_files.len()).unwrap_or(u64::MAX),
    })
}

enum CurrentDiskSnapshot {
    Missing,
    Text(String),
    UnknownLines,
    Unavailable,
}

fn read_current_disk_snapshot(
    canonical_root: &Path,
    workdir: &Path,
    rel_path: &str,
) -> CurrentDiskSnapshot {
    if !has_valid_relative_segments(rel_path) {
        return CurrentDiskSnapshot::Unavailable;
    }
    let candidate = workdir.join(rel_path);
    let meta = match fs::symlink_metadata(&candidate) {
        Ok(m) => m,
        Err(err) if err.kind() == ErrorKind::NotFound => return CurrentDiskSnapshot::Missing,
        Err(_) => return CurrentDiskSnapshot::Unavailable,
    };
    if meta.file_type().is_symlink() || !meta.is_file() {
        return CurrentDiskSnapshot::Unavailable;
    }
    let Some(parent) = candidate.parent() else {
        return CurrentDiskSnapshot::Unavailable;
    };
    let Ok(canonical_parent) = fs::canonicalize(parent) else {
        return CurrentDiskSnapshot::Unavailable;
    };
    if !canonical_parent.starts_with(canonical_root) {
        return CurrentDiskSnapshot::Unavailable;
    }
    if meta.len() > CODE_COLLAB_MAX_RAW_TEXT_BYTES as u64 {
        return CurrentDiskSnapshot::UnknownLines;
    }
    let Ok(file) = File::open(&candidate) else {
        return CurrentDiskSnapshot::Unavailable;
    };
    let mut bytes = Vec::with_capacity(usize::try_from(meta.len()).unwrap_or(0));
    if file
        .take((CODE_COLLAB_MAX_RAW_TEXT_BYTES as u64).saturating_add(1))
        .read_to_end(&mut bytes)
        .is_err()
        || bytes.len() > CODE_COLLAB_MAX_RAW_TEXT_BYTES
    {
        return CurrentDiskSnapshot::UnknownLines;
    }
    let prefix_len = bytes.len().min(CODE_COLLAB_BINARY_SNIFF_PREFIX_BYTES);
    if bytes[..prefix_len].contains(&0) {
        return CurrentDiskSnapshot::UnknownLines;
    }
    match String::from_utf8(bytes) {
        Ok(text) => CurrentDiskSnapshot::Text(text),
        Err(_) => CurrentDiskSnapshot::UnknownLines,
    }
}

/// Computes fallback workspace diff counts from recorded turn snapshots and live working tree files.
pub fn compute_diff_store_summary(
    diff_store: &dyn DiffStorePort,
    workspace_id: &WorkspaceId,
    session_ids: &[SessionId],
    workdir: &Path,
    now_ms: i64,
    cancel: Option<&AtomicBool>,
) -> Option<WorkspaceDiffSummary> {
    if is_canceled(cancel) || !workdir.is_dir() {
        return None;
    }
    let canonical_root = fs::canonicalize(workdir).ok()?;
    let paths = diff_store
        .list_changed_paths(workspace_id, session_ids, now_ms, DIFF_STORE_MAX_PATHS + 1)
        .ok()??;
    if paths.len() > DIFF_STORE_MAX_PATHS {
        return None;
    }

    let mut files = 0u64;
    let mut total_add = 0u64;
    let mut total_del = 0u64;
    let mut all_line_counts_known = true;

    let mut remaining = MAX_STATS_SCAN_BYTES;
    for raw_path in paths {
        if is_canceled(cancel) {
            return None;
        }
        if raw_path.starts_with(LODY_ROOT_PATH_PREFIX) || !has_valid_relative_segments(&raw_path) {
            continue;
        }
        let old = diff_store
            .read_earliest_old_snapshot(
                workspace_id,
                session_ids,
                &raw_path,
                now_ms,
                CODE_COLLAB_MAX_RAW_TEXT_BYTES,
            )
            .ok()?;

        let old_text = match old {
            DiffStoreOldSnapshot::Unavailable => continue,
            DiffStoreOldSnapshot::TooLarge => {
                files = files.saturating_add(1);
                all_line_counts_known = false;
                continue;
            }
            DiffStoreOldSnapshot::Missing => None,
            DiffStoreOldSnapshot::Text(text) => Some(text),
        };

        if let Some(old_text) = &old_text {
            remaining = remaining.checked_sub(old_text.len())?;
        }
        let current = read_current_disk_snapshot(&canonical_root, workdir, &raw_path);
        if let CurrentDiskSnapshot::Text(text) = &current {
            remaining = remaining.checked_sub(text.len())?;
        }
        match (old_text, current) {
            (_, CurrentDiskSnapshot::Unavailable) => continue,
            (None, CurrentDiskSnapshot::Missing) => continue,
            (Some(old_t), CurrentDiskSnapshot::Text(cur_t)) if old_t == cur_t => continue,
            (_, CurrentDiskSnapshot::UnknownLines) => {
                files = files.saturating_add(1);
                all_line_counts_known = false;
            }
            (old_opt, CurrentDiskSnapshot::Missing) => {
                files = files.saturating_add(1);
                let (add, del) = compute_line_diff_counts(old_opt.as_deref(), None);
                total_add = total_add.saturating_add(u64::from(add));
                total_del = total_del.saturating_add(u64::from(del));
            }
            (old_opt, CurrentDiskSnapshot::Text(cur_t)) => {
                files = files.saturating_add(1);
                let (add, del) = compute_line_diff_counts(old_opt.as_deref(), Some(&cur_t));
                total_add = total_add.saturating_add(u64::from(add));
                total_del = total_del.saturating_add(u64::from(del));
            }
        }
    }

    Some(WorkspaceDiffSummary {
        all_change: all_line_counts_known.then_some(WorkspaceDiffLineCounts {
            add: total_add,
            del: total_del,
        }),
        files,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::turn_diff::LocalTurnDiffStore;
    use lody_ports::{TurnDiffEventInput, TurnId};
    use tempfile::TempDir;

    fn git(workdir: &Path, args: &[&str]) -> String {
        let out = Command::new("git")
            .args(["-C"])
            .arg(workdir)
            .args(args)
            .output()
            .expect("git command should run");
        assert!(
            out.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8_lossy(&out.stdout).into_owned()
    }

    fn init_repo_with_main_commit(dir: &Path) {
        git(dir, &["init", "-b", "main"]);
        git(dir, &["config", "user.name", "Test"]);
        git(dir, &["config", "user.email", "test@example.com"]);
        fs::write(dir.join("README.md"), "line1\nline2\n").expect("write readme");
        git(dir, &["add", "README.md"]);
        git(dir, &["commit", "-m", "init"]);
    }

    #[test]
    fn nested_registered_project_excludes_outside_changes() {
        let tmp = TempDir::new().unwrap();
        init_repo_with_main_commit(tmp.path());
        let nested = tmp.path().join("project");
        fs::create_dir(&nested).unwrap();
        fs::write(nested.join("inside"), "one\n").unwrap();
        git(tmp.path(), &["add", "project"]);
        git(tmp.path(), &["commit", "-m", "nested"]);
        fs::write(tmp.path().join("README.md"), "outside\n").unwrap();
        fs::write(tmp.path().join("untracked"), "outside\n").unwrap();
        fs::write(nested.join("inside"), "one\ntwo\n").unwrap();
        assert_eq!(
            compute_git_diff_summary(
                &nested,
                WorkspaceDiffSummaryScope::Uncommitted,
                None,
                None,
                None
            ),
            WorkspaceDiffGitResult::Ready(WorkspaceDiffSummary {
                files: 1,
                all_change: Some(WorkspaceDiffLineCounts { add: 1, del: 0 })
            })
        );
    }

    #[test]
    fn binary_and_text_diff_preserves_known_line_stats() {
        let tmp = TempDir::new().expect("tempdir");
        init_repo_with_main_commit(tmp.path());
        git(tmp.path(), &["checkout", "-b", "feat"]);

        fs::write(tmp.path().join("README.md"), "line1\nchanged\nadded\n").expect("modify readme");
        fs::write(tmp.path().join("asset.bin"), b"\x00\x01\x02hello").expect("write binary");

        let res = compute_git_diff_summary(
            tmp.path(),
            WorkspaceDiffSummaryScope::Branch,
            Some("main"),
            None,
            None,
        );
        assert_eq!(
            res,
            WorkspaceDiffGitResult::Ready(WorkspaceDiffSummary {
                all_change: Some(WorkspaceDiffLineCounts { add: 2, del: 1 }),
                files: 2,
            })
        );
    }

    #[test]
    fn non_utf8_untracked_marks_all_change_unknown_while_counting_files() {
        let tmp = TempDir::new().expect("tempdir");
        init_repo_with_main_commit(tmp.path());

        fs::write(tmp.path().join("note.txt"), "one\ntwo\n").expect("write text");
        fs::write(tmp.path().join("raw.dat"), b"\xff\xfe\xfd").expect("write non-utf8");

        let res = compute_git_diff_summary(
            tmp.path(),
            WorkspaceDiffSummaryScope::Uncommitted,
            None,
            None,
            None,
        );
        assert_eq!(
            res,
            WorkspaceDiffGitResult::Ready(WorkspaceDiffSummary {
                all_change: None,
                files: 2,
            })
        );
    }

    #[test]
    fn untracked_budget_caps_line_stats_at_thousand_files() {
        let tmp = TempDir::new().expect("tempdir");
        init_repo_with_main_commit(tmp.path());
        let bulk = tmp.path().join("bulk");
        fs::create_dir_all(&bulk).expect("mkdir");
        for i in 0..=UNTRACKED_LINE_STATS_BUDGET {
            fs::write(bulk.join(format!("f_{i:04}.txt")), "hi\n").expect("write bulk");
        }

        let res = compute_git_diff_summary(
            tmp.path(),
            WorkspaceDiffSummaryScope::Uncommitted,
            None,
            None,
            None,
        );
        assert_eq!(
            res,
            WorkspaceDiffGitResult::Ready(WorkspaceDiffSummary {
                all_change: None,
                files: (UNTRACKED_LINE_STATS_BUDGET + 1) as u64,
            })
        );
    }

    #[test]
    fn branch_scope_diffs_against_merge_base_including_committed_branch_work() {
        let tmp = TempDir::new().expect("tempdir");
        init_repo_with_main_commit(tmp.path());
        git(tmp.path(), &["checkout", "-b", "feat"]);
        fs::write(tmp.path().join("committed.txt"), "a\nb\n").expect("write committed");
        git(tmp.path(), &["add", "committed.txt"]);
        git(tmp.path(), &["commit", "-m", "feat commit"]);
        fs::write(tmp.path().join("dirty.txt"), "x\n").expect("write dirty");

        let branch_res = compute_git_diff_summary(
            tmp.path(),
            WorkspaceDiffSummaryScope::Branch,
            Some("main"),
            None,
            None,
        );
        assert_eq!(
            branch_res,
            WorkspaceDiffGitResult::Ready(WorkspaceDiffSummary {
                all_change: Some(WorkspaceDiffLineCounts { add: 3, del: 0 }),
                files: 2,
            })
        );

        let uncommitted_res = compute_git_diff_summary(
            tmp.path(),
            WorkspaceDiffSummaryScope::Uncommitted,
            Some("main"),
            None,
            None,
        );
        assert_eq!(
            uncommitted_res,
            WorkspaceDiffGitResult::Ready(WorkspaceDiffSummary {
                all_change: Some(WorkspaceDiffLineCounts { add: 1, del: 0 }),
                files: 1,
            })
        );
    }

    #[test]
    fn diff_store_fallback_is_read_only_and_aggregates_earliest_baseline() {
        let data_tmp = TempDir::new().expect("data tmp");
        let work_tmp = TempDir::new().expect("work tmp");
        fs::write(work_tmp.path().join("notes.txt"), "one\ntwo\n").expect("write notes");

        let store = LocalTurnDiffStore::new(data_tmp.path());
        let workspace_id = WorkspaceId("local".to_string());
        let session_id = SessionId("sess-1".to_string());

        // Without any DB on disk, read-only enumeration must return empty summary without creating files.
        let before = compute_diff_store_summary(
            &store,
            &workspace_id,
            std::slice::from_ref(&session_id),
            work_tmp.path(),
            1_000,
            None,
        );
        assert_eq!(
            before,
            Some(WorkspaceDiffSummary {
                all_change: Some(WorkspaceDiffLineCounts { add: 0, del: 0 }),
                files: 0,
            })
        );
        assert!(
            !data_tmp.path().join("code-collab-v2").exists(),
            "read-only summary must not create diff-store directories or sqlite DBs"
        );

        let direct_db = crate::turn_diff::SqliteTurnDiffStore::open(
            crate::turn_diff::TurnDiffStoreConfig::new(crate::turn_diff::workspace_diff_db_path(
                data_tmp.path(),
                &workspace_id.0,
            )),
        )
        .expect("open db");
        direct_db
            .record_turn(
                &session_id.0,
                &TurnId("t-1".to_string()).0,
                None,
                1_000,
                1_000,
                &[
                    TurnDiffEventInput {
                        path: "notes.txt".to_string(),
                        old_text: Some("one\n".to_string()),
                        new_text: Some("one\ntwo\n".to_string()),
                        new_is_current: false,
                        head_proof: None,
                        additions: 1,
                        deletions: 0,
                    },
                    TurnDiffEventInput {
                        path: "/lody-roots/member-a/ignored.txt".to_string(),
                        old_text: None,
                        new_text: Some("ignored\n".to_string()),
                        new_is_current: false,
                        head_proof: None,
                        additions: 1,
                        deletions: 0,
                    },
                ],
            )
            .expect("record turn 1");

        // Second turn updates notes.txt again; earliest baseline ("one\n") must win against live ("one\ntwo\nthree\n").
        fs::write(work_tmp.path().join("notes.txt"), "one\ntwo\nthree\n").expect("update notes");
        direct_db
            .record_turn(
                &session_id.0,
                &TurnId("t-2".to_string()).0,
                None,
                2_000,
                2_000,
                &[TurnDiffEventInput {
                    path: "notes.txt".to_string(),
                    old_text: Some("one\ntwo\n".to_string()),
                    new_text: Some("one\ntwo\nthree\n".to_string()),
                    new_is_current: false,
                    head_proof: None,
                    additions: 1,
                    deletions: 0,
                }],
            )
            .expect("record turn 2");

        let after = compute_diff_store_summary(
            &store,
            &workspace_id,
            std::slice::from_ref(&session_id),
            work_tmp.path(),
            3_000,
            None,
        );
        assert_eq!(
            after,
            Some(WorkspaceDiffSummary {
                all_change: Some(WorkspaceDiffLineCounts { add: 2, del: 0 }),
                files: 1,
            })
        );
    }
}
