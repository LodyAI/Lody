use super::{
    CODE_COLLAB_BINARY_SNIFF_PREFIX_BYTES, canonicalize_workspace_root, has_git_metadata_segment,
    is_windows_drive_prefix,
};
use crate::bounded_git::{GitRunOutcome, run_program_bounded};
use crate::scan::is_ignored_directory_name;
use crate::turn_diff::git_diff_base_ref_candidates;
use lody_ports::{
    CodeCollabAllChangesScope, CodeCollabDiffUnavailableReason, CodeCollabErrorCode,
    CodeCollabRpcError, CodeCollabRpcResult, CodeCollabV3DiffEntry, CodeCollabV3DiffEntryStatus,
    CodeCollabV3GitBase, CodeCollabV3GitChangeCandidate, CodeCollabV3GitChangeList,
    CodeCollabV3GitDiffError, NonGitCurrentDiffDescriptor,
};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::io::{self, Read};
use std::path::{Component, Path, PathBuf};
use std::time::{Duration, UNIX_EPOCH};

const ZERO_OID_40: &str = "0000000000000000000000000000000000000000";
const ZERO_OID_64: &str = "0000000000000000000000000000000000000000000000000000000000000000";

const MAX_GIT_SMALL_OUTPUT_BYTES: usize = 2 * 1024 * 1024;
const MAX_GIT_META_OUTPUT_BYTES: usize = 8 * 1024 * 1024;
const MAX_GIT_NUMSTAT_OUTPUT_BYTES: usize = 2 * 1024 * 1024;
const MAX_NUMSTAT_ARG_BYTES_PER_CALL: usize = 64 * 1024;
const GIT_COMMAND_TIMEOUT: Duration = Duration::from_secs(5);
#[derive(Debug, Clone, Copy)]
struct GitRunLimits {
    max_output_bytes: usize,
    timeout: Duration,
}

impl GitRunLimits {
    const fn meta() -> Self {
        Self {
            max_output_bytes: MAX_GIT_META_OUTPUT_BYTES,
            timeout: GIT_COMMAND_TIMEOUT,
        }
    }

    const fn small() -> Self {
        Self {
            max_output_bytes: MAX_GIT_SMALL_OUTPUT_BYTES,
            timeout: GIT_COMMAND_TIMEOUT,
        }
    }

    const fn numstat() -> Self {
        Self {
            max_output_bytes: MAX_GIT_NUMSTAT_OUTPUT_BYTES,
            timeout: GIT_COMMAND_TIMEOUT,
        }
    }
}

/// Runs a `git` subprocess with concurrent stdin/stdout draining (preventing pipe deadlock),
/// bounded stdout memory, and a strict wall-clock execution limit.
fn run_git_bounded(
    root: &Path,
    args: &[&str],
    stdin_bytes: Option<&[u8]>,
    limits: GitRunLimits,
) -> GitRunOutcome {
    run_program_bounded(
        "git",
        root,
        args,
        stdin_bytes,
        limits.max_output_bytes,
        limits.timeout,
        None,
    )
}

fn run_git_line(
    root: &Path,
    args: &[&str],
) -> Result<Option<String>, CodeCollabDiffUnavailableReason> {
    match run_git_bounded(root, args, None, GitRunLimits::small()) {
        GitRunOutcome::Ok(out) => {
            let line =
                String::from_utf8(out).map_err(|_| CodeCollabDiffUnavailableReason::TransientIo)?;
            let line = line.trim();
            Ok((!line.is_empty()).then(|| line.to_string()))
        }
        GitRunOutcome::Failed => Ok(None),
        GitRunOutcome::TimedOut | GitRunOutcome::OutputLimitExceeded(_) => {
            Err(CodeCollabDiffUnavailableReason::TransientIo)
        }
    }
}

fn is_git_oid(raw: &str) -> bool {
    matches!(raw.len(), 40 | 64) && raw.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn is_zero_oid(raw: &str) -> bool {
    raw == ZERO_OID_40 || raw == ZERO_OID_64
}

fn has_raw_git_metadata_segment(raw: &[u8]) -> bool {
    raw.split(|b| *b == b'/' || *b == b'\\')
        .any(|seg| seg.eq_ignore_ascii_case(b".git"))
}

fn is_ignored_raw_path(raw: &[u8]) -> bool {
    raw.split(|b| *b == b'/')
        .any(|seg| std::str::from_utf8(seg).is_ok_and(is_ignored_directory_name))
}

fn is_safe_v3_rel_path(path: &str) -> bool {
    if path.is_empty()
        || path.bytes().any(|b| b.is_ascii_control())
        || path
            .split('/')
            .any(|p| p.is_empty() || p == "." || p == "..")
        || path.contains('\\')
        || path.starts_with('/')
        || is_windows_drive_prefix(path)
        || has_git_metadata_segment(path)
    {
        return false;
    }
    Path::new(path)
        .components()
        .all(|c| matches!(c, Component::Normal(_)))
}

/// Converts raw Git path bytes into UTF-8 losslessly: valid UTF-8 passes through unchanged
/// (including literal `U+FFFD` characters), while invalid UTF-8 sequences are injectively
/// percent-encoded with existing `%` escaped so distinct invalid byte sequences never collide.
fn encode_lossless_display_path(raw: &[u8]) -> (String, bool) {
    if let Ok(valid) = std::str::from_utf8(raw) {
        return (valid.to_string(), false);
    }
    let mut out = String::with_capacity(raw.len() * 2);
    let mut idx = 0usize;
    while idx < raw.len() {
        match std::str::from_utf8(&raw[idx..]) {
            Ok(valid) => {
                for ch in valid.chars() {
                    if ch == '%' {
                        out.push_str("%25");
                    } else {
                        out.push(ch);
                    }
                }
                break;
            }
            Err(err) => {
                let valid_len = err.valid_up_to();
                if valid_len > 0 {
                    if let Ok(valid) = std::str::from_utf8(&raw[idx..idx + valid_len]) {
                        for ch in valid.chars() {
                            if ch == '%' {
                                out.push_str("%25");
                            } else {
                                out.push(ch);
                            }
                        }
                    }
                    idx += valid_len;
                }
                let invalid_len = err.error_len().unwrap_or(1);
                let end = (idx + invalid_len).min(raw.len());
                for &b in &raw[idx..end] {
                    out.push_str(&format!("%{b:02X}"));
                }
                idx = end;
            }
        }
    }
    (out, true)
}

pub(super) fn resolve_v3_diff_base(
    root: &Path,
    scope: CodeCollabAllChangesScope,
    base_branch: Option<&str>,
) -> Result<CodeCollabV3GitBase, CodeCollabDiffUnavailableReason> {
    if run_git_line(
        root,
        &["-c", "gc.auto=0", "rev-parse", "--is-inside-work-tree"],
    )?
    .as_deref()
        != Some("true")
    {
        if root
            .ancestors()
            .any(|p| p.join(".git").try_exists().unwrap_or(true))
        {
            return Err(CodeCollabDiffUnavailableReason::TransientIo);
        }
        return Err(CodeCollabDiffUnavailableReason::NotAGitWorktree);
    }
    let head = run_git_line(
        root,
        &[
            "-c",
            "gc.auto=0",
            "rev-parse",
            "--verify",
            "--quiet",
            "HEAD^{commit}",
        ],
    )?
    .ok_or(CodeCollabDiffUnavailableReason::NoCommits)?;
    let base = match scope {
        CodeCollabAllChangesScope::Uncommitted => head.clone(),
        CodeCollabAllChangesScope::Branch => {
            let mut resolved = None;
            for candidate in git_diff_base_ref_candidates(base_branch) {
                if !candidate.starts_with('-')
                    && let Some(oid) = run_git_line(root, &["merge-base", &candidate, &head])?
                    && is_git_oid(&oid)
                {
                    resolved = Some(oid);
                    break;
                }
            }
            resolved.unwrap_or_else(|| head.clone())
        }
    };
    Ok(CodeCollabV3GitBase { base, head })
}

pub(super) fn list_v3_git_changes(
    root: &Path,
    base: &str,
    head: &str,
    max_entries: usize,
) -> Result<CodeCollabV3GitChangeList, CodeCollabV3GitDiffError> {
    list_v3_git_changes_with_limits(root, base, head, max_entries, GitRunLimits::meta())
}

fn list_v3_git_changes_with_limits(
    root: &Path,
    base: &str,
    head: &str,
    max_entries: usize,
    limits: GitRunLimits,
) -> Result<CodeCollabV3GitChangeList, CodeCollabV3GitDiffError> {
    if !is_git_oid(base) || !is_git_oid(head) {
        return Err(CodeCollabV3GitDiffError::Unavailable(
            CodeCollabDiffUnavailableReason::BaseUnavailable,
        ));
    }

    let (diff_out, diff_output_limited) = match run_git_bounded(
        root,
        &[
            "-c",
            "core.quotePath=false",
            "-c",
            "gc.auto=0",
            "-c",
            "diff.renameLimit=500",
            "diff",
            "--raw",
            "--no-ext-diff",
            "--no-textconv",
            "--no-abbrev",
            "-M",
            "-z",
            "--relative",
            base,
            "--",
            ".",
        ],
        None,
        limits,
    ) {
        GitRunOutcome::Ok(bytes) => (bytes, false),
        GitRunOutcome::OutputLimitExceeded(bytes) => (bytes, true),
        GitRunOutcome::TimedOut => return Err(CodeCollabV3GitDiffError::Busy),
        GitRunOutcome::Failed => {
            return Err(CodeCollabV3GitDiffError::Unavailable(
                CodeCollabDiffUnavailableReason::TransientIo,
            ));
        }
    };

    let mut by_key: BTreeMap<(Vec<u8>, Option<Vec<u8>>), CodeCollabV3GitChangeCandidate> =
        BTreeMap::new();
    let mut tracked_paths: HashSet<Vec<u8>> = HashSet::new();
    let mut limited_reason: Option<String> =
        diff_output_limited.then(|| "output_limit_exceeded".to_string());

    // Trim an output-limited buffer back to its last NUL byte so no half-emitted record is kept.
    let diff_slice = if diff_output_limited {
        let last_nul = diff_out
            .iter()
            .rposition(|b| *b == 0)
            .map_or(0, |pos| pos + 1);
        &diff_out[..last_nul]
    } else {
        diff_out.as_slice()
    };

    let tokens: Vec<&[u8]> = diff_slice.split(|b| *b == 0).collect();
    let mut idx = 0usize;
    while idx < tokens.len() {
        let tok = tokens[idx];
        idx += 1;
        if tok.is_empty() || !tok.starts_with(b":") {
            continue;
        }
        let header = String::from_utf8_lossy(&tok[1..]);
        let mut fields = header.split_ascii_whitespace();
        let (Some(old_mode), Some(new_mode), Some(old_oid), Some(_new_oid), Some(status)) = (
            fields.next(),
            fields.next(),
            fields.next(),
            fields.next(),
            fields.next(),
        ) else {
            continue;
        };
        let Some(p1_bytes) = tokens.get(idx).copied() else {
            break;
        };
        idx += 1;
        let (raw_path, raw_previous_path) = if status.starts_with('R') || status.starts_with('C') {
            let Some(p2_bytes) = tokens.get(idx).copied() else {
                break;
            };
            idx += 1;
            (p2_bytes.to_vec(), Some(p1_bytes.to_vec()))
        } else {
            (p1_bytes.to_vec(), None)
        };
        if raw_path.is_empty()
            || has_raw_git_metadata_segment(&raw_path)
            || raw_previous_path
                .as_deref()
                .is_some_and(has_raw_git_metadata_segment)
        {
            continue;
        }

        if by_key.len() >= max_entries {
            if limited_reason.is_none() {
                limited_reason = Some("entry_limit_exceeded".to_string());
            }
            break;
        }

        let (path, path_non_utf8) = encode_lossless_display_path(&raw_path);
        let (previous_path, prev_non_utf8) = match &raw_previous_path {
            Some(prev) => {
                let (encoded, non_utf8) = encode_lossless_display_path(prev);
                (Some(encoded), non_utf8)
            }
            None => (None, false),
        };
        tracked_paths.insert(raw_path.clone());
        by_key.insert(
            (raw_path, raw_previous_path),
            CodeCollabV3GitChangeCandidate {
                raw_path: Vec::new(),
                raw_previous_path: None,
                path,
                previous_path,
                is_non_utf8: path_non_utf8 || prev_non_utf8,
                disk_version: String::new(),
                is_untracked: false,
                git_status: status.to_string(),
                old_mode: old_mode.to_string(),
                new_mode: new_mode.to_string(),
                old_oid: old_oid.to_string(),
            },
        );
    }

    // Populate `raw_path`/`raw_previous_path` on the inserted values directly from map keys.
    for ((raw_path, raw_previous_path), candidate) in &mut by_key {
        candidate.raw_path.clone_from(raw_path);
        candidate.raw_previous_path.clone_from(raw_previous_path);
    }

    if diff_output_limited && by_key.is_empty() {
        return Err(CodeCollabV3GitDiffError::Unavailable(
            CodeCollabDiffUnavailableReason::TransientIo,
        ));
    }

    if limited_reason.is_none() {
        match run_git_bounded(
            root,
            &[
                "-c",
                "core.quotePath=false",
                "-c",
                "gc.auto=0",
                "ls-files",
                "--others",
                "--exclude-standard",
                "-z",
                "--",
                ".",
            ],
            None,
            limits,
        ) {
            GitRunOutcome::Ok(untracked_out) => {
                collect_untracked_candidates(
                    &untracked_out,
                    false,
                    max_entries,
                    &mut tracked_paths,
                    &mut by_key,
                    &mut limited_reason,
                );
            }
            GitRunOutcome::OutputLimitExceeded(untracked_out) => {
                limited_reason = Some("output_limit_exceeded".to_string());
                collect_untracked_candidates(
                    &untracked_out,
                    true,
                    max_entries,
                    &mut tracked_paths,
                    &mut by_key,
                    &mut limited_reason,
                );
            }
            GitRunOutcome::TimedOut => return Err(CodeCollabV3GitDiffError::Busy),
            GitRunOutcome::Failed => {
                return Err(CodeCollabV3GitDiffError::Unavailable(
                    CodeCollabDiffUnavailableReason::TransientIo,
                ));
            }
        }
    }

    let canonical = canonicalize_workspace_root(root).map_err(|_| {
        CodeCollabV3GitDiffError::Unavailable(CodeCollabDiffUnavailableReason::TransientIo)
    })?;
    let entries = by_key
        .into_values()
        .map(|mut item| {
            item.disk_version = disk_version(&canonical, &item);
            item
        })
        .collect();
    Ok(CodeCollabV3GitChangeList {
        base: base.to_string(),
        head: head.to_string(),
        entries,
        limited_reason,
    })
}

fn collect_untracked_candidates(
    raw_bytes: &[u8],
    trimmed_on_limit: bool,
    max_entries: usize,
    tracked_paths: &mut HashSet<Vec<u8>>,
    by_key: &mut BTreeMap<(Vec<u8>, Option<Vec<u8>>), CodeCollabV3GitChangeCandidate>,
    limited_reason: &mut Option<String>,
) {
    let slice = if trimmed_on_limit {
        let last_nul = raw_bytes
            .iter()
            .rposition(|b| *b == 0)
            .map_or(0, |pos| pos + 1);
        &raw_bytes[..last_nul]
    } else {
        raw_bytes
    };
    for raw in slice.split(|b| *b == 0).filter(|r| !r.is_empty()) {
        if has_raw_git_metadata_segment(raw)
            || is_ignored_raw_path(raw)
            || tracked_paths.contains(raw)
        {
            continue;
        }
        if by_key.len() >= max_entries {
            if limited_reason.is_none() {
                *limited_reason = Some("entry_limit_exceeded".to_string());
            }
            break;
        }
        let raw_vec = raw.to_vec();
        let (path, is_non_utf8) = encode_lossless_display_path(&raw_vec);
        tracked_paths.insert(raw_vec.clone());
        by_key.insert(
            (raw_vec.clone(), None),
            CodeCollabV3GitChangeCandidate {
                raw_path: raw_vec,
                raw_previous_path: None,
                path,
                previous_path: None,
                is_non_utf8,
                disk_version: String::new(),
                is_untracked: true,
                git_status: "?".to_string(),
                old_mode: String::new(),
                new_mode: String::new(),
                old_oid: String::new(),
            },
        );
    }
}

fn batch_check_git_objects(
    root: &Path,
    oids: &[&str],
) -> CodeCollabRpcResult<HashMap<String, (String, u64)>> {
    let mut map = HashMap::new();
    if oids.is_empty() {
        return Ok(map);
    }
    let mut unique: Vec<&str> = Vec::with_capacity(oids.len());
    let mut seen: HashSet<&str> = HashSet::with_capacity(oids.len());
    for &oid in oids {
        if is_git_oid(oid) && !is_zero_oid(oid) && seen.insert(oid) {
            unique.push(oid);
        }
    }
    if unique.is_empty() {
        return Ok(map);
    }
    let mut stdin_buf = String::with_capacity(unique.len() * 42);
    for oid in &unique {
        stdin_buf.push_str(oid);
        stdin_buf.push('\n');
    }
    let GitRunOutcome::Ok(out) = run_git_bounded(
        root,
        &[
            "-c",
            "gc.auto=0",
            "cat-file",
            "--batch-check=%(objecttype) %(objectsize)",
        ],
        Some(stdin_buf.as_bytes()),
        GitRunLimits::small(),
    ) else {
        return Err(CodeCollabRpcError::new(
            CodeCollabErrorCode::TransientIo,
            "Git object metadata lookup failed.",
        )
        .with_retryable(true));
    };
    let text = String::from_utf8_lossy(&out);
    for (oid, line) in unique.iter().zip(text.lines()) {
        let mut parts = line.split_ascii_whitespace();
        let (Some(kind), Some(sz_raw)) = (parts.next(), parts.next()) else {
            continue;
        };
        if let Ok(sz) = sz_raw.parse::<u64>() {
            map.insert((*oid).to_string(), (kind.to_string(), sz));
        }
    }
    Ok(map)
}

#[derive(Default)]
struct NumstatEntry {
    add: Option<u32>,
    del: Option<u32>,
    is_binary: bool,
}

fn splitn3_tab(raw: &[u8]) -> Option<(&[u8], &[u8], &[u8])> {
    let t1 = raw.iter().position(|b| *b == b'\t')?;
    let rest1 = &raw[t1 + 1..];
    let t2 = rest1.iter().position(|b| *b == b'\t')?;
    Some((&raw[..t1], &rest1[..t2], &rest1[t2 + 1..]))
}

type PageStats = HashMap<(Vec<u8>, Option<Vec<u8>>), NumstatEntry>;

/// Computes `--numstat` ONLY for the pre-screened page slice (`<= 128` small, valid items).
fn batch_numstat_for_slice(
    root: &Path,
    base: &str,
    items: &[&CodeCollabV3GitChangeCandidate],
) -> CodeCollabRpcResult<PageStats> {
    let mut stats = HashMap::new();
    if items.is_empty() {
        return Ok(stats);
    }
    if !is_git_oid(base) {
        return Err(CodeCollabRpcError::new(
            CodeCollabErrorCode::Stale,
            "Diff base is no longer available.",
        ));
    }

    let mut batch: Vec<&str> = Vec::new();
    let mut arg_bytes = 0usize;
    let mut flush_batch = |paths: &mut Vec<&str>| -> CodeCollabRpcResult<()> {
        if paths.is_empty() {
            return Ok(());
        }
        let mut args = vec![
            "--literal-pathspecs",
            "-c",
            "core.quotePath=false",
            "-c",
            "gc.auto=0",
            "-c",
            "diff.renameLimit=500",
            "diff",
            "--numstat",
            "--no-ext-diff",
            "--no-textconv",
            "--no-abbrev",
            "-M",
            "-z",
            "--relative",
            base,
            "--",
        ];
        args.extend(paths.iter().copied());
        let GitRunOutcome::Ok(out) = run_git_bounded(root, &args, None, GitRunLimits::numstat())
        else {
            return Err(CodeCollabRpcError::new(
                CodeCollabErrorCode::TransientIo,
                "Git diff statistics lookup failed.",
            )
            .with_retryable(true));
        };
        parse_numstat_z(&out, &mut stats);
        paths.clear();
        Ok(())
    };

    for item in items {
        let prev_len = item.previous_path.as_ref().map_or(0, String::len);
        let needed = item.path.len() + prev_len + 2;
        if !batch.is_empty() && arg_bytes + needed > MAX_NUMSTAT_ARG_BYTES_PER_CALL {
            flush_batch(&mut batch)?;
            arg_bytes = 0;
        }
        if let Some(prev) = item.previous_path.as_deref() {
            batch.push(prev);
        }
        batch.push(item.path.as_str());
        arg_bytes += needed;
    }
    flush_batch(&mut batch)?;
    Ok(stats)
}

fn parse_numstat_z(raw_out: &[u8], stats: &mut HashMap<(Vec<u8>, Option<Vec<u8>>), NumstatEntry>) {
    let tokens: Vec<&[u8]> = raw_out.split(|b| *b == 0).collect();
    let mut idx = 0usize;
    while idx < tokens.len() {
        let tok = tokens[idx];
        idx += 1;
        if tok.is_empty() {
            continue;
        }
        let Some((add_raw, del_raw, rest)) = splitn3_tab(tok) else {
            continue;
        };
        let (raw_path, raw_prev) = if rest.is_empty() {
            let (Some(p1), Some(p2)) = (tokens.get(idx).copied(), tokens.get(idx + 1).copied())
            else {
                break;
            };
            idx += 2;
            (p2.to_vec(), Some(p1.to_vec()))
        } else {
            (rest.to_vec(), None)
        };
        let is_binary = add_raw == b"-" || del_raw == b"-";
        let add = if is_binary {
            None
        } else {
            std::str::from_utf8(add_raw)
                .ok()
                .and_then(|s| s.parse::<u32>().ok())
        };
        let del = if is_binary {
            None
        } else {
            std::str::from_utf8(del_raw)
                .ok()
                .and_then(|s| s.parse::<u32>().ok())
        };
        stats.insert(
            (raw_path, raw_prev),
            NumstatEntry {
                add,
                del,
                is_binary,
            },
        );
    }
}

enum DiskProbe {
    Missing,
    Symlink,
    NonRegular,
    Unsafe,
    Unavailable,
    TooLarge,
    Binary,
    Regular(String),
}

fn disk_stat_signature(meta: &fs::Metadata) -> String {
    let len = meta.len();
    let mtime_ns = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map_or(0u128, |d| d.as_nanos());
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        format!(
            "{len}:{mtime_ns}:{}:{}:{}:{}:{}",
            meta.dev(),
            meta.ino(),
            meta.mode(),
            meta.ctime(),
            meta.ctime_nsec()
        )
    }
    #[cfg(not(unix))]
    {
        format!("{len}:{mtime_ns}")
    }
}

fn disk_version(root: &Path, item: &CodeCollabV3GitChangeCandidate) -> String {
    if item.is_non_utf8 || !is_safe_v3_rel_path(&item.path) {
        return "unsafe".to_owned();
    }
    // Do not follow a directory link introduced between the Git scan and a page read.
    let mut path = root.to_owned();
    let mut segments = item.path.split('/').peekable();
    while let Some(segment) = segments.next() {
        path.push(segment);
        match fs::symlink_metadata(&path) {
            Ok(meta) if segments.peek().is_none() => return disk_stat_signature(&meta),
            Ok(meta) if !meta.is_dir() => return "unsafe".to_owned(),
            Ok(_) => {}
            Err(err)
                if matches!(
                    err.kind(),
                    io::ErrorKind::NotFound | io::ErrorKind::NotADirectory
                ) =>
            {
                return "missing".to_owned();
            }
            Err(_) => return "unavailable".to_owned(),
        }
    }
    "unsafe".to_owned()
}

fn verify_disk_versions(
    root: &Path,
    items: &[CodeCollabV3GitChangeCandidate],
) -> CodeCollabRpcResult<()> {
    if items
        .iter()
        .any(|item| disk_version(root, item) != item.disk_version)
    {
        return Err(CodeCollabRpcError::new(
            CodeCollabErrorCode::Stale,
            "Worktree changed while reading the diff.",
        ));
    }
    Ok(())
}

fn probe_disk_entry(
    canonical_root: &Path,
    rel_path: &str,
    max_raw_bytes: usize,
    sniff_binary: bool,
) -> DiskProbe {
    if !is_safe_v3_rel_path(rel_path) {
        return DiskProbe::Unsafe;
    }
    let mut current: PathBuf = canonical_root.to_path_buf();
    let segments: Vec<&str> = rel_path.split('/').collect();
    if segments.is_empty() {
        return DiskProbe::Unsafe;
    }
    for seg in &segments[..segments.len() - 1] {
        current.push(seg);
        match fs::symlink_metadata(&current) {
            Ok(meta) if meta.file_type().is_symlink() => return DiskProbe::Unsafe,
            Ok(_) => {}
            Err(err)
                if matches!(
                    err.kind(),
                    io::ErrorKind::NotFound | io::ErrorKind::NotADirectory
                ) =>
            {
                return DiskProbe::Missing;
            }
            Err(_) => return DiskProbe::Unavailable,
        }
    }
    let leaf = current.join(segments[segments.len() - 1]);
    let meta = match fs::symlink_metadata(&leaf) {
        Ok(meta) => meta,
        Err(err)
            if matches!(
                err.kind(),
                io::ErrorKind::NotFound | io::ErrorKind::NotADirectory
            ) =>
        {
            return DiskProbe::Missing;
        }
        Err(_) => return DiskProbe::Unavailable,
    };
    if meta.file_type().is_symlink() {
        return match fs::canonicalize(&leaf) {
            Ok(real) if real.strip_prefix(canonical_root).is_ok() => DiskProbe::Symlink,
            _ => DiskProbe::Unsafe,
        };
    }
    if !meta.file_type().is_file() {
        return DiskProbe::NonRegular;
    }
    if meta.len() > max_raw_bytes as u64 {
        return DiskProbe::TooLarge;
    }
    if sniff_binary {
        let Ok(mut file) = fs::File::open(&leaf) else {
            return DiskProbe::Unavailable;
        };
        let mut buf = [0u8; CODE_COLLAB_BINARY_SNIFF_PREFIX_BYTES];
        let Ok(n) = file.read(&mut buf) else {
            return DiskProbe::Unavailable;
        };
        if buf[..n].contains(&0) {
            return DiskProbe::Binary;
        }
    }
    DiskProbe::Regular(disk_stat_signature(&meta))
}

fn entry_version_token(parts: &[&str]) -> String {
    let mut hasher = Sha256::new();
    for (idx, part) in parts.iter().enumerate() {
        if idx > 0 {
            hasher.update([0]);
        }
        hasher.update(part.as_bytes());
    }
    let digest = hasher.finalize();
    format!("v1:{}", hex::encode(&digest[..12]))
}

pub(super) fn hydrate_v3_git_diff_entries(
    root: &Path,
    base: &str,
    items: &[CodeCollabV3GitChangeCandidate],
    max_raw_bytes: usize,
) -> CodeCollabRpcResult<Vec<CodeCollabV3DiffEntry>> {
    let canonical_root = canonicalize_workspace_root(root)?;
    verify_disk_versions(&canonical_root, items)?;
    let oids: Vec<&str> = items
        .iter()
        .filter(|i| i.old_mode != "160000")
        .map(|i| i.old_oid.as_str())
        .collect();
    let old_objects = batch_check_git_objects(&canonical_root, &oids)?;

    struct PreScreened<'a> {
        item: &'a CodeCollabV3GitChangeCandidate,
        status_hint: Option<CodeCollabV3DiffEntryStatus>,
        disk_sig: &'static str,
        regular_sig: Option<String>,
        needs_numstat: bool,
    }

    let mut pre: Vec<PreScreened<'_>> = Vec::with_capacity(items.len());
    let mut stat_targets: Vec<&CodeCollabV3GitChangeCandidate> = Vec::new();

    for item in items {
        let safe_paths = item.disk_version != "unsafe"
            && !item.is_non_utf8
            && is_safe_v3_rel_path(&item.path)
            && item
                .previous_path
                .as_deref()
                .is_none_or(is_safe_v3_rel_path);
        if !safe_paths {
            pre.push(PreScreened {
                item,
                status_hint: Some(CodeCollabV3DiffEntryStatus::Unavailable),
                disk_sig: "unsafe",
                regular_sig: None,
                needs_numstat: false,
            });
            continue;
        }

        let special_mode = matches!(item.old_mode.as_str(), "120000" | "160000")
            || matches!(item.new_mode.as_str(), "120000" | "160000");

        let base_state =
            if item.is_untracked || item.old_oid.is_empty() || is_zero_oid(&item.old_oid) {
                None
            } else {
                old_objects.get(&item.old_oid)
            };
        let base_too_large =
            base_state.is_some_and(|(kind, sz)| kind == "blob" && *sz > max_raw_bytes as u64);
        let base_non_blob = base_state.is_some_and(|(kind, _)| kind != "blob");

        let deleted_in_git = item.git_status == "D" || item.new_mode == "000000";
        let disk_probe = if deleted_in_git {
            None
        } else {
            Some(probe_disk_entry(
                &canonical_root,
                &item.path,
                max_raw_bytes,
                true,
            ))
        };

        let (disk_sig, regular_sig) = match &disk_probe {
            Some(DiskProbe::Regular(sig)) => ("regular", Some(sig.clone())),
            Some(DiskProbe::Missing) | None => ("missing", None),
            Some(DiskProbe::TooLarge) => ("too_large", None),
            Some(DiskProbe::Binary) => ("binary", None),
            Some(DiskProbe::Symlink) => ("symlink", None),
            Some(DiskProbe::NonRegular) => ("non_regular", None),
            Some(DiskProbe::Unsafe) => ("unsafe", None),
            Some(DiskProbe::Unavailable) => ("unavailable", None),
        };

        let old_missing = !special_mode
            && !item.is_untracked
            && !is_zero_oid(&item.old_oid)
            && base_state.is_none();
        let prelim = if old_missing
            || matches!(
                disk_probe,
                Some(DiskProbe::Unsafe | DiskProbe::Unavailable | DiskProbe::NonRegular)
            ) {
            Some(CodeCollabV3DiffEntryStatus::Unavailable)
        } else if base_too_large || matches!(disk_probe, Some(DiskProbe::TooLarge)) {
            Some(CodeCollabV3DiffEntryStatus::TooLarge)
        } else if special_mode
            || base_non_blob
            || matches!(disk_probe, Some(DiskProbe::Binary | DiskProbe::Symlink))
        {
            Some(CodeCollabV3DiffEntryStatus::Binary)
        } else if matches!(disk_probe, Some(DiskProbe::Missing))
            && (item.is_untracked || item.old_oid.is_empty() || is_zero_oid(&item.old_oid))
        {
            Some(CodeCollabV3DiffEntryStatus::Missing)
        } else {
            None
        };

        let needs_numstat = prelim.is_none() && !item.is_untracked;
        if needs_numstat {
            stat_targets.push(item);
        }
        pre.push(PreScreened {
            item,
            status_hint: prelim,
            disk_sig,
            regular_sig,
            needs_numstat,
        });
    }

    let numstats = batch_numstat_for_slice(&canonical_root, base, &stat_targets)?;
    let mut out = Vec::with_capacity(pre.len());

    for entry in pre {
        let item = entry.item;
        if let Some(status) = entry.status_hint {
            let sig = entry.regular_sig.as_deref().unwrap_or(entry.disk_sig);
            let version = (status != CodeCollabV3DiffEntryStatus::Unavailable).then(|| {
                entry_version_token(&[
                    &item.old_oid,
                    &item.disk_version,
                    &item.git_status,
                    &item.old_mode,
                    &item.new_mode,
                    sig,
                ])
            });
            out.push(CodeCollabV3DiffEntry {
                path: item.path.clone(),
                previous_path: item.previous_path.clone(),
                status,
                add: None,
                del: None,
                version,
            });
            continue;
        }

        let stat_opt = if entry.needs_numstat {
            let exact = numstats.get(&(item.raw_path.clone(), item.raw_previous_path.clone()));
            exact.or_else(|| {
                (item.raw_previous_path.is_some())
                    .then(|| numstats.get(&(item.raw_path.clone(), None)))
                    .flatten()
            })
        } else {
            None
        };

        let is_binary = stat_opt.is_some_and(|s| s.is_binary);
        let status = if is_binary {
            CodeCollabV3DiffEntryStatus::Binary
        } else {
            CodeCollabV3DiffEntryStatus::Ok
        };
        let (add, del) = if status == CodeCollabV3DiffEntryStatus::Ok {
            stat_opt.map_or((None, None), |s| (s.add, s.del))
        } else {
            (None, None)
        };
        let sig = entry.regular_sig.as_deref().unwrap_or(entry.disk_sig);
        let add_str = add.map_or_else(|| "-".to_string(), |v| v.to_string());
        let del_str = del.map_or_else(|| "-".to_string(), |v| v.to_string());
        let version = Some(entry_version_token(&[
            &item.old_oid,
            &item.disk_version,
            &item.git_status,
            &item.old_mode,
            &item.new_mode,
            sig,
            &add_str,
            &del_str,
        ]));

        out.push(CodeCollabV3DiffEntry {
            path: item.path.clone(),
            previous_path: item.previous_path.clone(),
            status,
            add,
            del,
            version,
        });
    }

    verify_disk_versions(&canonical_root, items)?;
    Ok(out)
}

pub(super) fn probe_v3_non_git_diff_entries(
    root: &Path,
    items: &[NonGitCurrentDiffDescriptor],
    max_raw_bytes: usize,
) -> CodeCollabRpcResult<Vec<CodeCollabV3DiffEntry>> {
    let canonical_root = canonicalize_workspace_root(root)?;
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        if !is_safe_v3_rel_path(&item.relative_path) {
            out.push(CodeCollabV3DiffEntry {
                path: item.relative_path.clone(),
                previous_path: None,
                status: CodeCollabV3DiffEntryStatus::Unavailable,
                add: None,
                del: None,
                version: None,
            });
            continue;
        }
        let base_too_large = item
            .old_raw_bytes
            .is_some_and(|sz| sz > max_raw_bytes as u64);
        let disk_probe =
            probe_disk_entry(&canonical_root, &item.relative_path, max_raw_bytes, true);
        let disk_sig = match &disk_probe {
            DiskProbe::Regular(sig) => sig.as_str(),
            DiskProbe::Missing => "missing",
            DiskProbe::TooLarge => "too_large",
            DiskProbe::Binary => "binary",
            DiskProbe::Symlink => "symlink",
            DiskProbe::NonRegular => "non_regular",
            DiskProbe::Unsafe => "unsafe",
            DiskProbe::Unavailable => "unavailable",
        };
        let status = match disk_probe {
            DiskProbe::Unsafe | DiskProbe::Unavailable | DiskProbe::NonRegular => {
                CodeCollabV3DiffEntryStatus::Unavailable
            }
            _ if base_too_large => CodeCollabV3DiffEntryStatus::TooLarge,
            DiskProbe::TooLarge => CodeCollabV3DiffEntryStatus::TooLarge,
            DiskProbe::Binary | DiskProbe::Symlink => CodeCollabV3DiffEntryStatus::Binary,
            DiskProbe::Missing if item.old_hash_hex.is_none() => {
                CodeCollabV3DiffEntryStatus::Missing
            }
            DiskProbe::Missing | DiskProbe::Regular(_) => CodeCollabV3DiffEntryStatus::Ok,
        };
        let old_key = item.old_hash_hex.as_deref().unwrap_or("missing");
        let version = (status != CodeCollabV3DiffEntryStatus::Unavailable)
            .then(|| entry_version_token(&[old_key, disk_sig]));
        out.push(CodeCollabV3DiffEntry {
            path: item.relative_path.clone(),
            previous_path: None,
            status,
            add: None,
            del: None,
            version,
        });
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{LocalTurnDiffStore, workspace_diff_db_path};
    use lody_ports::{
        CODE_COLLAB_DIFF_MAX_RAW_BYTES, DiffCaptureScope, DiffStorePort, SessionId, TurnId,
        WorkspaceId,
    };
    use std::process::Command;

    fn git(root: &Path, args: &[&str]) -> Vec<u8> {
        let out = Command::new("git")
            .args(args)
            .current_dir(root)
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "git {args:?}: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        out.stdout
    }

    fn init_repo() -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        git(root, &["init", "-q"]);
        git(root, &["config", "user.email", "t@example.com"]);
        git(root, &["config", "user.name", "T"]);
        fs::write(root.join("mod.txt"), "one\ntwo\n").unwrap();
        fs::write(root.join("ren_old.txt"), "alpha\nbeta\ngamma\ndelta\n").unwrap();
        fs::write(root.join("del.txt"), "gone\n").unwrap();
        git(root, &["add", "."]);
        git(root, &["commit", "-qm", "init"]);
        dir
    }

    #[test]
    fn git_v3_diff_list_reports_renames_binary_too_large_and_untracked_without_full_reads() {
        let dir = init_repo();
        let root = dir.path();

        let outside = tempfile::tempdir().unwrap();
        fs::write(outside.path().join("secret.txt"), "top-secret").unwrap();

        fs::write(root.join("mod.txt"), "one\ntwo\nthree\n").unwrap();
        fs::rename(root.join("ren_old.txt"), root.join("ren_new.txt")).unwrap();
        fs::remove_file(root.join("del.txt")).unwrap();
        git(root, &["add", "-A"]);

        fs::write(root.join("untracked.bin"), [0x61, 0x00, 0x62]).unwrap();
        fs::write(root.join("untracked.txt"), "line1\nline2\n").unwrap();
        {
            let big = fs::File::create(root.join("huge.txt")).unwrap();
            big.set_len((CODE_COLLAB_DIFF_MAX_RAW_BYTES as u64) + 1)
                .unwrap();
        }
        #[cfg(unix)]
        std::os::unix::fs::symlink(
            outside.path().join("secret.txt"),
            root.join("escape_link.txt"),
        )
        .unwrap();

        let base =
            resolve_v3_diff_base(root, CodeCollabAllChangesScope::Uncommitted, None).unwrap();
        let list = list_v3_git_changes(root, &base.base, &base.head, 1000).unwrap();
        assert!(list.limited_reason.is_none());
        let entries = hydrate_v3_git_diff_entries(
            root,
            &list.base,
            &list.entries,
            CODE_COLLAB_DIFF_MAX_RAW_BYTES,
        )
        .unwrap();

        let find = |p: &str| entries.iter().find(|e| e.path == p).cloned().unwrap();

        let mod_entry = find("mod.txt");
        assert_eq!(mod_entry.status, CodeCollabV3DiffEntryStatus::Ok);
        assert_eq!((mod_entry.add, mod_entry.del), (Some(1), Some(0)));
        assert!(mod_entry.version.is_some());

        let ren_entry = find("ren_new.txt");
        assert_eq!(ren_entry.status, CodeCollabV3DiffEntryStatus::Ok);
        assert_eq!(ren_entry.previous_path.as_deref(), Some("ren_old.txt"));

        let del_entry = find("del.txt");
        assert_eq!(del_entry.status, CodeCollabV3DiffEntryStatus::Ok);
        assert_eq!((del_entry.add, del_entry.del), (Some(0), Some(1)));

        let bin_entry = find("untracked.bin");
        assert_eq!(bin_entry.status, CodeCollabV3DiffEntryStatus::Binary);
        assert_eq!((bin_entry.add, bin_entry.del), (None, None));

        let txt_entry = find("untracked.txt");
        assert_eq!(txt_entry.status, CodeCollabV3DiffEntryStatus::Ok);
        assert_eq!((txt_entry.add, txt_entry.del), (None, None));

        let huge_entry = find("huge.txt");
        assert_eq!(huge_entry.status, CodeCollabV3DiffEntryStatus::TooLarge);
        assert_eq!((huge_entry.add, huge_entry.del), (None, None));

        #[cfg(unix)]
        {
            let esc_entry = find("escape_link.txt");
            assert_eq!(esc_entry.status, CodeCollabV3DiffEntryStatus::Unavailable);
            assert!(esc_entry.version.is_none());
        }
    }

    #[test]
    fn lossless_illegal_and_non_utf8_filenames_stay_distinct_and_never_drop() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        git(root, &["init", "-q"]);
        git(root, &["config", "user.email", "t@example.com"]);
        git(root, &["config", "user.name", "T"]);

        let blob = String::from_utf8(git(root, &["hash-object", "-w", "--stdin"])).unwrap();
        let blob_oid = hex::decode(blob.trim()).unwrap();

        // Build a raw Git tree containing:
        // 1) two distinct non-UTF-8 filenames (`bad\xff.txt` vs `bad\xfe.txt`),
        // 2) a backslash filename (`back\\slash.txt`),
        // 3) a valid UTF-8 filename literally containing U+FFFD (`ok\u{FFFD}.txt`).
        let mut tree_payload = Vec::new();
        for name in [
            b"back\\slash.txt".as_slice(),
            b"bad\xfe.txt".as_slice(),
            b"bad\xff.txt".as_slice(),
            "ok\u{FFFD}.txt".as_bytes(),
        ] {
            tree_payload.extend_from_slice(b"100644 ");
            tree_payload.extend_from_slice(name);
            tree_payload.push(0);
            tree_payload.extend_from_slice(&blob_oid);
        }

        let GitRunOutcome::Ok(tree_oid_raw) = run_git_bounded(
            root,
            &["hash-object", "-t", "tree", "--stdin", "-w"],
            Some(&tree_payload),
            GitRunLimits::small(),
        ) else {
            panic!("failed to hash synthetic tree");
        };
        let tree_oid = String::from_utf8(tree_oid_raw).unwrap().trim().to_string();
        let commit_raw = git(root, &["commit-tree", &tree_oid, "-m", "synthetic"]);
        let commit_oid = String::from_utf8(commit_raw).unwrap().trim().to_string();
        git(root, &["update-ref", "HEAD", &commit_oid]);

        // Leave working tree empty (files removed relative to HEAD) so `git diff` lists all four.
        let list = list_v3_git_changes(root, &commit_oid, &commit_oid, 1000).unwrap();
        assert_eq!(list.entries.len(), 4);
        assert!(list.entries.iter().any(|e| e.raw_path == b"bad\xff.txt"));
        assert!(list.entries.iter().any(|e| e.raw_path == b"bad\xfe.txt"));
        assert!(
            list.entries
                .iter()
                .any(|e| e.raw_path == b"back\\slash.txt")
        );
        assert!(
            list.entries
                .iter()
                .any(|e| e.raw_path == "ok\u{FFFD}.txt".as_bytes())
        );

        let entries = hydrate_v3_git_diff_entries(
            root,
            &list.base,
            &list.entries,
            CODE_COLLAB_DIFF_MAX_RAW_BYTES,
        )
        .unwrap();
        assert_eq!(entries.len(), 4);

        let fe = entries.iter().find(|e| e.path == "bad%FE.txt").unwrap();
        let ff = entries.iter().find(|e| e.path == "bad%FF.txt").unwrap();
        let bs = entries
            .iter()
            .find(|e| e.path == "back\\slash.txt")
            .unwrap();
        let ufffd = entries.iter().find(|e| e.path == "ok\u{FFFD}.txt").unwrap();

        assert_eq!(fe.status, CodeCollabV3DiffEntryStatus::Unavailable);
        assert_eq!(ff.status, CodeCollabV3DiffEntryStatus::Unavailable);
        assert_eq!(bs.status, CodeCollabV3DiffEntryStatus::Unavailable);
        assert_ne!(fe.path, ff.path);
        // Valid UTF-8 containing literal U+FFFD is preserved cleanly, not misclassified as non-UTF-8.
        assert_ne!(ufffd.status, CodeCollabV3DiffEntryStatus::Unavailable);
    }

    #[test]
    fn batch_check_handles_large_concurrent_stdin_and_stdout_without_deadlock() {
        let dir = init_repo();
        let root = dir.path();

        // Exercise both pipe buffers using a single Git object import.
        let mut payload = String::new();
        for i in 1..=7_000 {
            let data = format!("blob-{i}");
            payload.push_str(&format!(
                "blob\nmark :{i}\ndata {}\n{data}\nget-mark :{i}\n",
                data.len()
            ));
        }
        let GitRunOutcome::Ok(result) = run_git_bounded(
            root,
            &["fast-import", "--quiet"],
            Some(payload.as_bytes()),
            GitRunLimits::small(),
        ) else {
            panic!("failed to seed test blobs");
        };
        let oids = String::from_utf8(result).unwrap();
        let refs: Vec<&str> = oids.lines().collect();
        let map = batch_check_git_objects(root, &refs).unwrap();
        assert_eq!(map.len(), 7_000);
    }

    #[test]
    fn bounded_git_runner_enforces_output_cap() {
        let dir = init_repo();
        let root = dir.path();
        for i in 0..40 {
            fs::write(root.join(format!("extra_{i:02}.txt")), "hi\n").unwrap();
        }
        let base =
            resolve_v3_diff_base(root, CodeCollabAllChangesScope::Uncommitted, None).unwrap();

        // Tiny output cap must return an explicit `output_limit_exceeded` limited marker.
        let limited = list_v3_git_changes_with_limits(
            root,
            &base.base,
            &base.head,
            1000,
            GitRunLimits {
                max_output_bytes: 256,
                timeout: GIT_COMMAND_TIMEOUT,
            },
        )
        .unwrap();
        assert_eq!(
            limited.limited_reason.as_deref(),
            Some("output_limit_exceeded")
        );
        assert!(!limited.entries.is_empty());
    }

    #[test]
    fn nested_workspace_ignores_outside_changes_and_rejects_changed_later_pages() {
        let dir = init_repo();
        let root = dir.path();
        let nested = root.join("nested");
        fs::create_dir(&nested).unwrap();
        fs::write(nested.join("a"), "initial").unwrap();
        git(root, &["add", "nested"]);
        git(root, &["commit", "-qm", "nested"]);
        fs::write(root.join("mod.txt"), "outside").unwrap();
        fs::write(root.join("outside.txt"), "outside").unwrap();
        fs::write(nested.join("a"), "inside").unwrap();
        fs::write(nested.join("b"), "first").unwrap();
        let base =
            resolve_v3_diff_base(&nested, CodeCollabAllChangesScope::Uncommitted, None).unwrap();
        let list = list_v3_git_changes(&nested, &base.base, &base.head, 1000).unwrap();
        assert_eq!(
            list.entries
                .iter()
                .map(|i| i.path.as_str())
                .collect::<Vec<_>>(),
            ["a", "b"]
        );
        fs::write(nested.join("b"), "replacement").unwrap();
        let error = hydrate_v3_git_diff_entries(
            &nested,
            &list.base,
            &list.entries[1..],
            CODE_COLLAB_DIFF_MAX_RAW_BYTES,
        )
        .unwrap_err();
        assert_eq!(error.code, CodeCollabErrorCode::Stale);
    }

    #[test]
    fn retained_empty_turn_and_bounded_history_preserve_earliest_live_baseline() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("turns.sqlite3");
        let store = crate::SqliteTurnDiffStore::open(crate::TurnDiffStoreConfig::new(&db)).unwrap();
        let writer = rusqlite::Connection::open(&db).unwrap();
        writer.execute_batch(
            "INSERT INTO turns (id,owner_id,turn_key,order_key,captured_at_ms,expires_at_ms,evicted) VALUES
               (1,'s','expired','a',0,10,0),
               (2,'s','evicted','b',0,100,1),
               (3,'s','empty','c',0,100,0),
               (4,'s','later','e',0,100,0),
               (5,'s','earlier','d',0,100,0);
             INSERT INTO snapshots (id, content_hash, raw_size) VALUES (1,zeroblob(32),123);
             INSERT INTO turn_files(turn_id,path,old_snapshot_id,add_count,del_count) VALUES
               (1,'a.txt',NULL,1,0),(2,'a.txt',NULL,1,0),(4,'a.txt',NULL,1,0),(5,'a.txt',1,1,0);"
        ).unwrap();
        for key in ["expired", "evicted", "unknown"] {
            assert!(
                store
                    .list_turn_file_descriptors("s", key, 10)
                    .unwrap()
                    .is_none()
            );
        }
        let empty = store
            .list_turn_file_descriptors("s", "empty", 10)
            .unwrap()
            .unwrap();
        assert!(!empty.truncated && empty.entries.is_empty());
        let history = store.list_non_git_diff_descriptors("s", 10).unwrap();
        assert!(!history.truncated);
        assert_eq!(history.entries.len(), 1);
        assert_eq!(history.entries[0].old_raw_bytes, Some(123));

        writer
            .execute_batch(
                "WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i < 2400)
             INSERT INTO turn_files(turn_id,path,add_count,del_count)
             SELECT 4,printf('%04000d',i),1,0 FROM seq;",
            )
            .unwrap();
        let turn = store
            .list_turn_file_descriptors("s", "later", 10)
            .unwrap()
            .unwrap();
        assert!(turn.truncated && !turn.entries.is_empty() && turn.entries.len() < 2400);
        let history = store.list_non_git_diff_descriptors("s", 10).unwrap();
        assert!(history.truncated && history.entries.len() < 2400);
        let first = history
            .entries
            .iter()
            .find(|item| item.relative_path == "a.txt")
            .unwrap();
        assert_eq!(first.old_raw_bytes, Some(123));
    }

    #[test]
    fn turn_diff_descriptors_never_create_db_or_decompress_chunks() {
        let tmp = tempfile::tempdir().unwrap();
        let data_dir = tmp.path().join("data");
        let workdir = tmp.path().join("chat");
        fs::create_dir_all(&workdir).unwrap();
        fs::write(workdir.join("note.txt"), "line1\nline2\n").unwrap();

        let store = LocalTurnDiffStore::new(&data_dir);
        let ws = WorkspaceId("ws-ro".to_string());
        let sid = SessionId("sess-ro".to_string());
        let tid = TurnId("t1".to_string());

        assert!(
            store
                .list_turn_file_descriptors(&ws, &sid, &tid, 1_000)
                .unwrap()
                .is_none()
        );
        assert!(!store.turn_exists(&ws, &sid, &tid, 1_000).unwrap());
        assert!(
            store
                .list_non_git_diff_descriptors(&ws, &sid, 1_000)
                .unwrap()
                .entries
                .is_empty()
        );
        let db_path = workspace_diff_db_path(&data_dir, &ws.0);
        assert!(!db_path.exists(), "read-only query must not create DB");

        store
            .capture_turn_snapshot(
                &ws,
                &sid,
                &tid,
                &workdir,
                &DiffCaptureScope::UncommittedOnly,
                1_000,
            )
            .unwrap();

        {
            let conn = rusqlite::Connection::open(&db_path).unwrap();
            conn.execute("UPDATE chunks SET codec = 2, payload = X'DEADBEEF'", [])
                .unwrap();
        }

        let ro_store = LocalTurnDiffStore::new(&data_dir);
        assert!(ro_store.turn_exists(&ws, &sid, &tid, 2_000).unwrap());
        let turn_descs = ro_store
            .list_turn_file_descriptors(&ws, &sid, &tid, 2_000)
            .unwrap()
            .expect("turn descriptors present");
        assert!(!turn_descs.truncated);
        let turn_descs = turn_descs.entries;
        assert_eq!(turn_descs.len(), 1);
        assert_eq!(turn_descs[0].relative_path, "note.txt");
        assert_eq!(turn_descs[0].additions, 2);
        assert_eq!(turn_descs[0].new_raw_bytes, Some(12));
        assert!(turn_descs[0].new_hash_hex.is_some());

        let non_git = ro_store
            .list_non_git_diff_descriptors(&ws, &sid, 2_000)
            .unwrap();
        assert!(!non_git.truncated);
        let non_git = non_git.entries;
        assert_eq!(non_git.len(), 1);
        assert_eq!(non_git[0].relative_path, "note.txt");
    }
}
