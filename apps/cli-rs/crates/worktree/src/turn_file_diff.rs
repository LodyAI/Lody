use crate::turn_diff::{
    LocalTurnDiffStore, compute_line_diff_counts, read_git_revision_file, read_utf8_if_text,
};
use lody_ports::{
    PortResult, SessionId, TurnDiffBaseline, TurnDiffBaselineFile, TurnDiffEventInput,
    TurnDiffRoot, TurnDiffRootBaseline, TurnDiffSummary, TurnFileEvidenceEvent,
    TurnFileReplacement, TurnId, WorkspaceId,
};
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Component, Path, PathBuf};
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

fn normalize_lexical(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::Prefix(p) => out.push(p.as_os_str()),
            Component::RootDir => out.push(comp.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            Component::Normal(part) => out.push(part),
        }
    }
    out
}

fn resolve_canonical_existing_ancestor(path: &Path) -> Option<PathBuf> {
    if let Ok(canon) = std::fs::canonicalize(path) {
        return Some(canon);
    }
    let mut cur = path.to_path_buf();
    let mut tail = Vec::new();
    while !cur.exists() {
        let name = cur.file_name()?.to_os_string();
        tail.push(name);
        if !cur.pop() {
            return None;
        }
    }
    let mut resolved = std::fs::canonicalize(&cur).ok()?;
    for part in tail.into_iter().rev() {
        resolved.push(part);
    }
    Some(resolved)
}

fn rel_posix_if_contained(root_dir: &Path, candidate: &Path) -> Option<(String, PathBuf)> {
    let norm_root = std::fs::canonicalize(root_dir).unwrap_or_else(|_| normalize_lexical(root_dir));
    let norm_target = resolve_canonical_existing_ancestor(candidate)
        .unwrap_or_else(|| normalize_lexical(candidate));
    let rel = norm_target.strip_prefix(&norm_root).ok()?;
    let mut parts = Vec::new();
    for comp in rel.components() {
        match comp {
            Component::Normal(part) => {
                let s = part.to_str()?;
                if s.is_empty() || s == ".git" {
                    return None;
                }
                parts.push(s.to_string());
            }
            _ => return None,
        }
    }
    if parts.is_empty() {
        return None;
    }
    Some((parts.join("/"), norm_target))
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
struct ResolvedPathKey {
    root_id: String,
    rel_path: String,
}

#[derive(Debug, Clone)]
struct ResolvedEvidencePath {
    key: ResolvedPathKey,
    abs_path: PathBuf,
}

/// Mirrors `resolveCodeCollabV2EvidencePath`: resolves relative or absolute evidence paths
/// against the turn's writable roots and drops paths outside every root (or touching `.git`).
fn resolve_evidence_path(
    roots: &[TurnDiffRoot],
    evidence_path: &str,
) -> Option<ResolvedEvidencePath> {
    let trimmed = evidence_path.trim();
    if trimmed.is_empty() || trimmed.contains('\0') {
        return None;
    }
    let raw_path = Path::new(trimmed);
    if raw_path.is_absolute() {
        for root in roots {
            if let Some((rel_path, abs_path)) = rel_posix_if_contained(&root.path, raw_path) {
                return Some(ResolvedEvidencePath {
                    key: ResolvedPathKey {
                        root_id: root.root_id.clone(),
                        rel_path,
                    },
                    abs_path,
                });
            }
        }
        return None;
    }
    let base_root = roots
        .iter()
        .find(|r| r.root_id == "main")
        .or_else(|| roots.first())?;
    let joined = base_root.path.join(raw_path);
    let (rel_path, abs_path) = rel_posix_if_contained(&base_root.path, &joined)?;
    Some(ResolvedEvidencePath {
        key: ResolvedPathKey {
            root_id: base_root.root_id.clone(),
            rel_path,
        },
        abs_path,
    })
}

/// Exact port of TS `reconstructOldTextFromSingleReplacement`.
pub(crate) fn reconstruct_old_text_from_single_replacement(
    current_text: &str,
    pair: &TurnFileReplacement,
) -> Option<String> {
    if pair.new_text.is_empty() {
        return None;
    }
    let index = current_text.find(&pair.new_text)?;
    let after = index + pair.new_text.len();
    if current_text[after..].contains(&pair.new_text) {
        return None;
    }
    let mut old =
        String::with_capacity(current_text.len() - pair.new_text.len() + pair.old_text.len());
    old.push_str(&current_text[..index]);
    old.push_str(&pair.old_text);
    old.push_str(&current_text[after..]);
    Some(old)
}

/// Exact port of TS `reconstructOldTextFromVerifiedPair`.
pub(crate) fn reconstruct_old_text_from_verified_pair(
    current_text: &str,
    pair: &TurnFileReplacement,
) -> Option<String> {
    if pair.new_text == current_text {
        return Some(pair.old_text.clone());
    }
    reconstruct_old_text_from_single_replacement(current_text, pair)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum FinalChangeKind {
    Add,
    Update,
    Delete,
}

#[derive(Debug, Clone)]
enum FileStep {
    WriteTextFile {
        old_text: Option<String>,
        new_text: String,
    },
    StandardDiff {
        old_text: Option<String>,
        new_text: String,
    },
    Add,
    Update {
        content_diff: Option<TurnFileReplacement>,
        replacement: Option<TurnFileReplacement>,
    },
    Delete {
        deleted_text: Option<String>,
    },
    MoveFrom {
        dst_abs: PathBuf,
    },
    MoveTo,
}

struct AggregatedFile {
    abs_path: PathBuf,
    final_kind: FinalChangeKind,
    steps: Vec<FileStep>,
}

fn read_disk_file_state(path: &Path) -> Option<Option<String>> {
    match std::fs::symlink_metadata(path) {
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Some(None),
        Err(_) => None,
        Ok(meta) if !meta.is_file() => None,
        Ok(_) => read_utf8_if_text(path).map(Some),
    }
}

fn old_text_from_git_baseline(
    root: &TurnDiffRootBaseline,
    rel_path: &str,
) -> Option<Option<String>> {
    if !root.is_git {
        return None;
    }
    if let Some(entry) = root.pre_dirty.get(rel_path) {
        return match entry {
            TurnDiffBaselineFile::Text(text) => Some(Some(text.clone())),
            TurnDiffBaselineFile::Missing => Some(None),
            TurnDiffBaselineFile::Opaque => None,
        };
    }
    let rev = root.head_oid.as_deref()?;
    let git_rel = if root.show_prefix.is_empty() {
        rel_path.to_string()
    } else {
        format!("{}{}", root.show_prefix, rel_path)
    };
    Some(read_git_revision_file(&root.dir, rev, &git_rel))
}

fn reconstruct_old_text_from_steps(
    steps: &[FileStep],
    current_text: Option<&str>,
) -> Option<Option<String>> {
    let mut cursor: Option<Option<String>> = Some(current_text.map(ToOwned::to_owned));
    for step in steps.iter().rev() {
        match step {
            FileStep::WriteTextFile { old_text, .. } => {
                cursor = Some(old_text.clone());
            }
            FileStep::StandardDiff { old_text, new_text } => {
                let Some(old) = old_text else {
                    if let Some(cur) = cursor.as_ref().and_then(Option::as_deref)
                        && cur != new_text
                    {
                        return None;
                    }
                    cursor = Some(None);
                    continue;
                };
                let cur = cursor.as_ref().and_then(Option::as_deref)?;
                let pair = TurnFileReplacement {
                    old_text: old.clone(),
                    new_text: new_text.clone(),
                };
                cursor = Some(Some(reconstruct_old_text_from_verified_pair(cur, &pair)?));
            }
            FileStep::Add | FileStep::MoveTo => {
                cursor = Some(None);
            }
            FileStep::Delete { deleted_text } => {
                cursor = Some(Some(deleted_text.clone()?));
            }
            FileStep::MoveFrom { dst_abs } => {
                let dst_text = read_disk_file_state(dst_abs)??;
                cursor = Some(Some(dst_text));
            }
            FileStep::Update {
                content_diff,
                replacement,
            } => {
                let cur = cursor.as_ref().and_then(Option::as_deref)?;
                let restored = content_diff
                    .as_ref()
                    .and_then(|p| reconstruct_old_text_from_verified_pair(cur, p))
                    .or_else(|| {
                        replacement
                            .as_ref()
                            .and_then(|p| reconstruct_old_text_from_single_replacement(cur, p))
                    })?;
                cursor = Some(Some(restored));
            }
        }
    }
    cursor
}

fn empty_summary(session_id: &SessionId, turn_id: &TurnId) -> TurnDiffSummary {
    TurnDiffSummary {
        session_id: session_id.clone(),
        turn_id: turn_id.clone(),
        files: Vec::new(),
    }
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn capture_turn_snapshot_with_evidence(
    diff_store: &LocalTurnDiffStore,
    workspace_id: &WorkspaceId,
    session_id: &SessionId,
    turn_id: &TurnId,
    roots: &[TurnDiffRoot],
    baseline: Option<&TurnDiffBaseline>,
    evidence: &[TurnFileEvidenceEvent],
    now_ms: i64,
) -> PortResult<TurnDiffSummary> {
    if evidence.is_empty() || roots.is_empty() {
        return Ok(empty_summary(session_id, turn_id));
    }

    let mut aggregated: BTreeMap<ResolvedPathKey, AggregatedFile> = BTreeMap::new();
    let mut record = |resolved: ResolvedEvidencePath, kind: FinalChangeKind, step: FileStep| {
        let entry = aggregated
            .entry(resolved.key)
            .or_insert_with(|| AggregatedFile {
                abs_path: resolved.abs_path,
                final_kind: kind,
                steps: Vec::new(),
            });
        entry.final_kind = kind;
        entry.steps.push(step);
    };

    for ev in evidence {
        match ev {
            TurnFileEvidenceEvent::WriteTextFile {
                path,
                old_text,
                new_text,
            } => {
                if let Some(resolved) = resolve_evidence_path(roots, path) {
                    let kind = if old_text.is_none() {
                        FinalChangeKind::Add
                    } else {
                        FinalChangeKind::Update
                    };
                    record(
                        resolved,
                        kind,
                        FileStep::WriteTextFile {
                            old_text: old_text.clone(),
                            new_text: new_text.clone(),
                        },
                    );
                }
            }
            TurnFileEvidenceEvent::StandardDiff {
                path,
                old_text,
                new_text,
            } => {
                if let Some(resolved) = resolve_evidence_path(roots, path) {
                    let kind = if old_text.is_none() {
                        FinalChangeKind::Add
                    } else {
                        FinalChangeKind::Update
                    };
                    record(
                        resolved,
                        kind,
                        FileStep::StandardDiff {
                            old_text: old_text.clone(),
                            new_text: new_text.clone(),
                        },
                    );
                }
            }
            TurnFileEvidenceEvent::Add { path } => {
                if let Some(resolved) = resolve_evidence_path(roots, path) {
                    record(resolved, FinalChangeKind::Add, FileStep::Add);
                }
            }
            TurnFileEvidenceEvent::Update {
                path,
                content_diff,
                replacement,
            } => {
                if let Some(resolved) = resolve_evidence_path(roots, path) {
                    record(
                        resolved,
                        FinalChangeKind::Update,
                        FileStep::Update {
                            content_diff: content_diff.clone(),
                            replacement: replacement.clone(),
                        },
                    );
                }
            }
            TurnFileEvidenceEvent::Delete { path, deleted_text } => {
                if let Some(resolved) = resolve_evidence_path(roots, path) {
                    record(
                        resolved,
                        FinalChangeKind::Delete,
                        FileStep::Delete {
                            deleted_text: deleted_text.clone(),
                        },
                    );
                }
            }
            TurnFileEvidenceEvent::Move { path, move_path } => {
                let src = resolve_evidence_path(roots, path);
                let dst = resolve_evidence_path(roots, move_path);
                match (src, dst) {
                    (Some(old_r), Some(new_r)) if old_r.key != new_r.key => {
                        let dst_abs = new_r.abs_path.clone();
                        record(
                            old_r,
                            FinalChangeKind::Delete,
                            FileStep::MoveFrom { dst_abs },
                        );
                        record(new_r, FinalChangeKind::Add, FileStep::MoveTo);
                    }
                    (None, Some(new_r)) => {
                        record(new_r, FinalChangeKind::Add, FileStep::Add);
                    }
                    (Some(old_r), None) => {
                        record(
                            old_r,
                            FinalChangeKind::Delete,
                            FileStep::Delete { deleted_text: None },
                        );
                    }
                    (Some(same_r), Some(_)) => {
                        record(
                            same_r,
                            FinalChangeKind::Update,
                            FileStep::Update {
                                content_diff: None,
                                replacement: None,
                            },
                        );
                    }
                    (None, None) => {}
                }
            }
        }
    }

    if aggregated.is_empty() {
        return Ok(empty_summary(session_id, turn_id));
    }

    let baseline_by_root: BTreeMap<&str, &TurnDiffRootBaseline> = baseline
        .map(|b| b.roots.iter().map(|r| (r.root_id.as_str(), r)).collect())
        .unwrap_or_default();

    let mut pending_events = Vec::new();
    for (key, file) in aggregated {
        let new_text: Option<String> = match file.final_kind {
            FinalChangeKind::Delete => None,
            _ => {
                let Some(disk_state) = read_disk_file_state(&file.abs_path) else {
                    continue;
                };
                match disk_state {
                    Some(text) => Some(text),
                    None => match file.steps.last() {
                        Some(FileStep::WriteTextFile { new_text, .. }) => Some(new_text.clone()),
                        Some(FileStep::StandardDiff {
                            old_text: None,
                            new_text,
                        }) => Some(new_text.clone()),
                        _ => None,
                    },
                }
            }
        };

        let git_old = baseline_by_root
            .get(key.root_id.as_str())
            .and_then(|root| old_text_from_git_baseline(root, &key.rel_path));

        let old_text = match git_old {
            Some(old) => old,
            None => match reconstruct_old_text_from_steps(&file.steps, new_text.as_deref()) {
                Some(old) => old,
                // If old text cannot be established from baseline or evidence, skip this file.
                None => continue,
            },
        };

        if old_text == new_text {
            continue;
        }
        let (additions, deletions) =
            compute_line_diff_counts(old_text.as_deref(), new_text.as_deref());
        pending_events.push((
            store_path_for_root(&key.root_id, &key.rel_path),
            old_text,
            new_text,
            additions,
            deletions,
        ));
    }

    if pending_events.is_empty() {
        return Ok(empty_summary(session_id, turn_id));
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
