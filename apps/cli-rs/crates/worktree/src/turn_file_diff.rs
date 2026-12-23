use crate::turn_diff::{
    LocalTurnDiffStore, compute_line_diff_counts, read_git_revision_file, read_utf8_if_text,
};
use lody_ports::{
    PortResult, SessionId, TurnDiffBaseline, TurnDiffBaselineFile, TurnDiffEventInput,
    TurnDiffRoot, TurnDiffRootBaseline, TurnDiffSummary, TurnId, WorkspaceId,
};
use lody_telemetry::tracing::debug;
use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;
use std::process::{Command, Stdio};

const MAX_BASELINE_DIRTY_FILES: usize = 1_000;
const MEMBER_STORE_PREFIX: &str = "/lody-roots/";

fn run_git_stdout(dir: &Path, args: &[&str]) -> Option<Vec<u8>> {
    let out = Command::new("git")
        .args(args)
        .current_dir(dir)
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    out.status.success().then_some(out.stdout)
}

fn git_show_prefix(dir: &Path) -> String {
    run_git_stdout(dir, &["rev-parse", "--show-prefix"])
        .and_then(|bytes| String::from_utf8(bytes).ok())
        .map(|s| s.trim_end_matches(['\r', '\n']).to_string())
        .unwrap_or_default()
}

fn git_head_oid(dir: &Path) -> Option<String> {
    let bytes = run_git_stdout(dir, &["rev-parse", "--verify", "--quiet", "HEAD"])?;
    let text = String::from_utf8(bytes).ok()?;
    let trimmed = text.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_string())
}

fn strip_repo_prefix(raw_path: &str, prefix: &str) -> Option<String> {
    if raw_path.is_empty() || raw_path.contains('\u{FFFD}') || raw_path.contains('\0') {
        return None;
    }
    if prefix.is_empty() {
        return Some(raw_path.to_string());
    }
    let rel = raw_path.strip_prefix(prefix)?;
    (!rel.is_empty()).then(|| rel.to_string())
}

/// Parses `git status --porcelain -z --untracked-files=all` into cwd-relative paths,
/// preserving **both** destination and source paths for renames (`R`).
fn parse_status_paths(dir: &Path, prefix: &str) -> Option<BTreeSet<String>> {
    let stdout = run_git_stdout(
        dir,
        &[
            "status",
            "--porcelain",
            "-z",
            "--untracked-files=all",
            "--",
            ".",
        ],
    )?;
    let mut paths = BTreeSet::new();
    let mut iter = stdout.split(|b| *b == 0).filter(|s| !s.is_empty());
    while let Some(entry) = iter.next() {
        if entry.len() < 4 {
            continue;
        }
        let status = &entry[..2];
        let raw_path = String::from_utf8_lossy(&entry[3..]);
        if let Some(rel) = strip_repo_prefix(&raw_path, prefix) {
            paths.insert(rel);
        }
        if status.contains(&b'R') {
            if let Some(old_raw) = iter.next() {
                let old_path = String::from_utf8_lossy(old_raw);
                if let Some(rel) = strip_repo_prefix(&old_path, prefix) {
                    paths.insert(rel);
                }
            }
        } else if status.contains(&b'C') {
            iter.next();
        }
    }
    Some(paths)
}

fn collect_committed_paths(
    dir: &Path,
    start_head: Option<&str>,
    end_head: Option<&str>,
) -> BTreeSet<String> {
    let mut paths = BTreeSet::new();
    let stdout = match (start_head, end_head) {
        (Some(start), Some(end)) if start != end => {
            let range = format!("{start}..{end}");
            run_git_stdout(
                dir,
                &[
                    "diff",
                    "--name-only",
                    "-z",
                    "--no-renames",
                    "--relative",
                    &range,
                    "--",
                    ".",
                ],
            )
        }
        (None, Some(end)) => {
            run_git_stdout(dir, &["ls-tree", "-r", "--name-only", "-z", end, "--", "."])
        }
        _ => None,
    };
    if let Some(bytes) = stdout {
        for raw in bytes.split(|b| *b == 0).filter(|s| !s.is_empty()) {
            let p = String::from_utf8_lossy(raw);
            if !p.is_empty() && !p.contains('\u{FFFD}') && !p.contains('\0') {
                paths.insert(p.into_owned());
            }
        }
    }
    paths
}

fn snapshot_baseline_file(path: &Path) -> TurnDiffBaselineFile {
    match std::fs::symlink_metadata(path) {
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => TurnDiffBaselineFile::Missing,
        Err(_) => TurnDiffBaselineFile::Opaque,
        Ok(meta) if !meta.is_file() => TurnDiffBaselineFile::Opaque,
        Ok(_) => match read_utf8_if_text(path) {
            Some(text) => TurnDiffBaselineFile::Text(text),
            None => TurnDiffBaselineFile::Opaque,
        },
    }
}

fn store_path_for_root(root_id: &str, rel_path: &str) -> String {
    if root_id == "main" {
        rel_path.to_string()
    } else {
        format!("{MEMBER_STORE_PREFIX}{root_id}/{rel_path}")
    }
}

pub(crate) fn capture_turn_baseline(roots: &[TurnDiffRoot]) -> TurnDiffBaseline {
    let mut captured = Vec::with_capacity(roots.len());
    for root in roots {
        if !root.path.is_dir() {
            continue;
        }
        let prefix = git_show_prefix(&root.path);
        let Some(dirty_paths) = parse_status_paths(&root.path, &prefix) else {
            captured.push(TurnDiffRootBaseline {
                root_id: root.root_id.clone(),
                dir: root.path.clone(),
                is_git: false,
                show_prefix: String::new(),
                head_oid: None,
                pre_dirty: BTreeMap::new(),
            });
            continue;
        };
        let head_oid = git_head_oid(&root.path);
        let mut pre_dirty = BTreeMap::new();
        for rel in dirty_paths.into_iter().take(MAX_BASELINE_DIRTY_FILES) {
            let state = snapshot_baseline_file(&root.path.join(&rel));
            pre_dirty.insert(rel, state);
        }
        captured.push(TurnDiffRootBaseline {
            root_id: root.root_id.clone(),
            dir: root.path.clone(),
            is_git: true,
            show_prefix: prefix,
            head_oid,
            pre_dirty,
        });
    }
    TurnDiffBaseline { roots: captured }
}

pub(crate) fn capture_turn_snapshot_with_baseline(
    diff_store: &LocalTurnDiffStore,
    workspace_id: &WorkspaceId,
    session_id: &SessionId,
    turn_id: &TurnId,
    baseline: &TurnDiffBaseline,
    now_ms: i64,
) -> PortResult<TurnDiffSummary> {
    let mut pending_events = Vec::new();
    for root in &baseline.roots {
        if !root.is_git || !root.dir.exists() {
            continue;
        }
        let Some(mut candidates) = parse_status_paths(&root.dir, &root.show_prefix) else {
            debug!(
                root_id = %root.root_id,
                dir = %root.dir.display(),
                "turn_file_diff: git status failed; skipping root"
            );
            continue;
        };
        let end_head = git_head_oid(&root.dir);
        let committed =
            collect_committed_paths(&root.dir, root.head_oid.as_deref(), end_head.as_deref());
        candidates.extend(committed);
        candidates.extend(root.pre_dirty.keys().cloned());

        for rel_path in candidates {
            let old_text = match root.pre_dirty.get(&rel_path) {
                Some(TurnDiffBaselineFile::Text(text)) => Some(text.clone()),
                Some(TurnDiffBaselineFile::Missing) => None,
                Some(TurnDiffBaselineFile::Opaque) => continue,
                None => root.head_oid.as_deref().and_then(|rev| {
                    let git_rel = if root.show_prefix.is_empty() {
                        rel_path.clone()
                    } else {
                        format!("{}{}", root.show_prefix, rel_path)
                    };
                    read_git_revision_file(&root.dir, rev, &git_rel)
                }),
            };

            let disk_path = root.dir.join(&rel_path);
            let new_text = if disk_path.exists() {
                match read_utf8_if_text(&disk_path) {
                    Some(text) => Some(text),
                    None => continue,
                }
            } else {
                None
            };

            if old_text == new_text {
                continue;
            }
            let (additions, deletions) =
                compute_line_diff_counts(old_text.as_deref(), new_text.as_deref());
            pending_events.push((
                store_path_for_root(&root.root_id, &rel_path),
                old_text,
                new_text,
                additions,
                deletions,
            ));
        }
    }

    if pending_events.is_empty() {
        return Ok(TurnDiffSummary {
            session_id: session_id.clone(),
            turn_id: turn_id.clone(),
            files: Vec::new(),
        });
    }

    let store = diff_store.get_or_open_workspace_store(&workspace_id.0)?;
    let head_proof = store.allocate_head_proof()?;
    let events: Vec<TurnDiffEventInput> = pending_events
        .into_iter()
        .map(
            |(path, old_text, new_text, additions, deletions)| TurnDiffEventInput {
                path,
                old_text,
                new_text,
                new_is_current: true,
                head_proof: Some(head_proof),
                additions,
                deletions,
            },
        )
        .collect();
    let files = store.record_turn(&session_id.0, &turn_id.0, None, now_ms, now_ms, &events)?;
    Ok(TurnDiffSummary {
        session_id: session_id.clone(),
        turn_id: turn_id.clone(),
        files,
    })
}
