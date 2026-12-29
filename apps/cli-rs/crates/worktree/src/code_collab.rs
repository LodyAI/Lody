use crate::git_meta::{rank_project_file_paths, resolve_git_dirs};
use crate::scan::{
    CODE_COLLAB_MAX_INDEX_BYTES, CODE_COLLAB_MAX_INDEX_ENTRIES, collect_git_tracked_files,
    collect_project_file_paths, is_ignored_directory_name, scan_directory_parallel,
};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use flate2::Compression;
use flate2::write::GzEncoder;
use ignore::gitignore::{Gitignore, GitignoreBuilder};
use lody_ports::{
    CodeCollabDirEntryKind, CodeCollabEncodedTextPayload, CodeCollabErrorCode,
    CodeCollabFileIndexSnapshot, CodeCollabListDirEntry, CodeCollabListDirOk, CodeCollabOpenTextOk,
    CodeCollabRpcError, CodeCollabRpcResult, CodeCollabSearchFilesOk, CodeCollabTextFormat,
    PortErrorKind,
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fs;
use std::io::{self, Write};
use std::path::{Component, Path, PathBuf};

mod diff_list_v3;
mod files;
mod v3_browse;
mod v3_diff_read;
mod v3_files;
pub use files::LocalCodeCollabFiles;

pub const CODE_COLLAB_MAX_SUPPORTED_FILES: usize = 100_000;
pub const CODE_COLLAB_DEFAULT_SEARCH_LIMIT: usize = 100;
pub const CODE_COLLAB_MAX_SEARCH_LIMIT: usize = 200;
pub const CODE_COLLAB_DEFAULT_LIST_DIR_LIMIT: usize = 1_000;
pub const CODE_COLLAB_MAX_LIST_DIR_LIMIT: usize = 5_000;
/// Serialized byte ceiling of one `list-dir` page; wide directories continue via `nextCursor`.
pub const CODE_COLLAB_LIST_DIR_PAGE_BYTES: usize = 256 * 1024;
pub const CODE_COLLAB_PLAIN_TEXT_BYTES: usize = 64 * 1024;
pub const CODE_COLLAB_MAX_COMPRESSED_BYTES: usize = 1024 * 1024;
pub const CODE_COLLAB_MAX_RAW_TEXT_BYTES: usize = 10 * 1024 * 1024;
pub const CODE_COLLAB_BINARY_SNIFF_PREFIX_BYTES: usize = 8 * 1024;

fn canonicalize_workspace_root(root: &Path) -> CodeCollabRpcResult<PathBuf> {
    let canonical = fs::canonicalize(root).map_err(|err| {
        if err.kind() == io::ErrorKind::PermissionDenied {
            CodeCollabRpcError::new(
                CodeCollabErrorCode::PermissionDenied,
                "Workspace root permission denied.",
            )
        } else {
            CodeCollabRpcError::new(
                CodeCollabErrorCode::WorkspaceRootUnavailable,
                "Workspace root is unavailable.",
            )
        }
    })?;
    let meta = fs::metadata(&canonical).map_err(|_| {
        CodeCollabRpcError::new(
            CodeCollabErrorCode::WorkspaceRootUnavailable,
            "Workspace root is unavailable.",
        )
    })?;
    if !meta.is_dir() {
        return Err(CodeCollabRpcError::new(
            CodeCollabErrorCode::WorkspaceRootUnavailable,
            "Workspace root is not a directory.",
        ));
    }
    Ok(canonical)
}

fn has_git_metadata_segment(rel_path: &str) -> bool {
    rel_path
        .replace('\\', "/")
        .split('/')
        .any(|segment| segment.eq_ignore_ascii_case(".git"))
}

fn is_windows_drive_prefix(raw: &str) -> bool {
    let bytes = raw.as_bytes();
    bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':'
}

fn map_io_read_error(err: &io::Error, path_label: &str) -> CodeCollabRpcError {
    match err.kind() {
        io::ErrorKind::NotFound | io::ErrorKind::NotADirectory => CodeCollabRpcError::with_path(
            CodeCollabErrorCode::FileNotFound,
            "File was not found.",
            path_label,
        ),
        io::ErrorKind::PermissionDenied => CodeCollabRpcError::with_path(
            CodeCollabErrorCode::PermissionDenied,
            "Permission denied.",
            path_label,
        ),
        _ => CodeCollabRpcError::with_path(
            CodeCollabErrorCode::TransientIo,
            format!("File operation failed: {err}"),
            path_label,
        )
        .with_retryable(true),
    }
}

fn normalize_relative_dir_path(raw_path: &str) -> CodeCollabRpcResult<String> {
    let trimmed = raw_path.trim();
    if trimmed.contains('\0') {
        return Err(CodeCollabRpcError::with_path(
            CodeCollabErrorCode::InvalidPath,
            "Invalid directory path.",
            raw_path,
        ));
    }
    if trimmed.is_empty() || trimmed == "." {
        return Ok(String::new());
    }
    let unified = trimmed.replace('\\', "/");
    let collapsed = unified
        .split('/')
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>();
    if unified.starts_with('/') || is_windows_drive_prefix(&unified) {
        return Err(CodeCollabRpcError::with_path(
            CodeCollabErrorCode::InvalidPath,
            "Invalid directory path.",
            raw_path,
        ));
    }
    if collapsed.is_empty() || (collapsed.len() == 1 && collapsed[0] == ".") {
        return Ok(String::new());
    }
    if collapsed
        .iter()
        .any(|seg| *seg == "." || *seg == ".." || seg.eq_ignore_ascii_case(".git"))
    {
        return Err(CodeCollabRpcError::with_path(
            CodeCollabErrorCode::InvalidPath,
            "Invalid directory path.",
            raw_path,
        ));
    }
    Ok(collapsed.join("/"))
}

fn to_posix_relative(root: &Path, target: &Path) -> Option<String> {
    let rel = target.strip_prefix(root).ok()?;
    let parts: Vec<String> = rel
        .components()
        .filter_map(|comp| match comp {
            Component::Normal(seg) => Some(seg.to_string_lossy().into_owned()),
            _ => None,
        })
        .collect();
    Some(parts.join("/"))
}

fn build_dir_gitignore_matcher(canonical_root: &Path, canonical_target: &Path) -> Gitignore {
    let git_dirs = resolve_git_dirs(canonical_root);
    let top_level = git_dirs
        .as_ref()
        .and_then(|g| fs::canonicalize(&g.worktree_root).ok())
        .filter(|top| canonical_root.starts_with(top))
        .unwrap_or_else(|| canonical_root.to_path_buf());

    let mut builder = GitignoreBuilder::new(&top_level);
    if let Some(ref g) = git_dirs {
        let info_exclude = g.common_dir.join("info").join("exclude");
        if info_exclude.is_file() {
            let _err = builder.add(&info_exclude);
        }
    }

    let mut dirs_to_check = vec![top_level.clone()];
    if let Ok(rel_to_top) = canonical_target.strip_prefix(&top_level) {
        let mut cursor = top_level;
        for comp in rel_to_top.components() {
            if let Component::Normal(seg) = comp {
                cursor = cursor.join(seg);
                dirs_to_check.push(cursor.clone());
            }
        }
    }
    for dir in dirs_to_check {
        let gi = dir.join(".gitignore");
        if gi.is_file() {
            let _err = builder.add(&gi);
        }
    }

    builder.build().unwrap_or_else(|_| Gitignore::empty())
}

fn build_tracked_prefix_set(canonical_root: &Path) -> BTreeSet<String> {
    let mut tracked_or_ancestor = BTreeSet::new();
    for tracked in collect_git_tracked_files(canonical_root) {
        let mut prefix = String::new();
        for seg in tracked.split('/') {
            if seg.is_empty() {
                continue;
            }
            if !prefix.is_empty() {
                prefix.push('/');
            }
            prefix.push_str(seg);
            tracked_or_ancestor.insert(prefix.clone());
        }
    }
    tracked_or_ancestor
}

pub fn code_collab_get_file_index(
    root: &Path,
    owner_session_id: &str,
    updated_at_ms: u64,
) -> CodeCollabRpcResult<CodeCollabFileIndexSnapshot> {
    let canonical_root = canonicalize_workspace_root(root)?;
    let scanned = scan_directory_parallel(
        &canonical_root,
        CODE_COLLAB_MAX_INDEX_ENTRIES,
        CODE_COLLAB_MAX_INDEX_BYTES,
    )
    .map_err(|err| match err.kind {
        PortErrorKind::NotFound => {
            CodeCollabRpcError::new(CodeCollabErrorCode::WorkspaceRootUnavailable, err.message)
        }
        PortErrorKind::Forbidden => {
            CodeCollabRpcError::new(CodeCollabErrorCode::PermissionDenied, err.message)
        }
        _ => CodeCollabRpcError::new(CodeCollabErrorCode::TransientIo, err.message)
            .with_retryable(true),
    })?;

    let mut file_index = BTreeMap::new();
    for entry in scanned.entries {
        let value = if entry.is_directory {
            json!({ "kind": "lazy" })
        } else {
            Value::Bool(true)
        };
        file_index.insert(entry.relative_path, value);
    }

    Ok(CodeCollabFileIndexSnapshot {
        status: "ok".to_string(),
        owner_session_id: owner_session_id.to_string(),
        file_index,
        updated_at_ms,
    })
}

pub fn code_collab_search_files(
    root: &Path,
    query: &str,
    limit: Option<usize>,
) -> CodeCollabRpcResult<CodeCollabSearchFilesOk> {
    let canonical_root = canonicalize_workspace_root(root)?;
    let bounded_limit = limit
        .unwrap_or(CODE_COLLAB_DEFAULT_SEARCH_LIMIT)
        .clamp(1, CODE_COLLAB_MAX_SEARCH_LIMIT);

    let (all_paths, scan_truncated) = collect_project_file_paths(
        &canonical_root,
        CODE_COLLAB_MAX_SUPPORTED_FILES,
    )
    .map_err(|err| match err.kind {
        PortErrorKind::NotFound => {
            CodeCollabRpcError::new(CodeCollabErrorCode::WorkspaceRootUnavailable, err.message)
        }
        _ => CodeCollabRpcError::new(CodeCollabErrorCode::TransientIo, err.message)
            .with_retryable(true),
    })?;
    let ranked = rank_project_file_paths(&all_paths, query, bounded_limit);
    Ok(CodeCollabSearchFilesOk {
        status: "ok".to_string(),
        paths: ranked.paths,
        truncated: scan_truncated,
    })
}

pub fn code_collab_list_dir(
    root: &Path,
    relative_path: &str,
    limit: Option<usize>,
    cursor: Option<&str>,
) -> CodeCollabRpcResult<CodeCollabListDirOk> {
    let normalized_rel = normalize_relative_dir_path(relative_path)?;
    let canonical_root = canonicalize_workspace_root(root)?;
    let target_path = if normalized_rel.is_empty() {
        canonical_root.clone()
    } else {
        canonical_root.join(&normalized_rel)
    };
    let canonical_target =
        fs::canonicalize(&target_path).map_err(|err| map_io_read_error(&err, relative_path))?;
    let Some(canonical_rel) = to_posix_relative(&canonical_root, &canonical_target) else {
        return Err(CodeCollabRpcError::with_path(
            CodeCollabErrorCode::InvalidPath,
            "Directory path escapes workspace root.",
            relative_path,
        ));
    };
    if has_git_metadata_segment(&canonical_rel) {
        return Err(CodeCollabRpcError::with_path(
            CodeCollabErrorCode::InvalidPath,
            "Invalid directory path.",
            relative_path,
        ));
    }
    let target_meta =
        fs::metadata(&canonical_target).map_err(|err| map_io_read_error(&err, relative_path))?;
    if !target_meta.is_dir() {
        return Err(CodeCollabRpcError::with_path(
            CodeCollabErrorCode::InvalidPath,
            "Path is not a directory.",
            relative_path,
        ));
    }

    let bounded_limit = limit
        .unwrap_or(CODE_COLLAB_DEFAULT_LIST_DIR_LIMIT)
        .clamp(1, CODE_COLLAB_MAX_LIST_DIR_LIMIT);
    let offset = match cursor {
        None => 0usize,
        Some(raw) if !raw.is_empty() && raw.bytes().all(|b| b.is_ascii_digit()) => {
            raw.parse::<usize>().map_err(|_| {
                CodeCollabRpcError::with_path(
                    CodeCollabErrorCode::InvalidPath,
                    "Invalid directory cursor.",
                    relative_path,
                )
            })?
        }
        Some(_) => {
            return Err(CodeCollabRpcError::with_path(
                CodeCollabErrorCode::InvalidPath,
                "Invalid directory cursor.",
                relative_path,
            ));
        }
    };

    let gitignore = build_dir_gitignore_matcher(&canonical_root, &canonical_target);
    let tracked = build_tracked_prefix_set(&canonical_root);
    let read_dir =
        fs::read_dir(&canonical_target).map_err(|err| map_io_read_error(&err, relative_path))?;

    let mut visible = Vec::new();
    for entry_res in read_dir {
        let Ok(entry) = entry_res else { continue };
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.is_empty() || name == "." || name == ".." {
            continue;
        }
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        let (kind, is_dir) = if ft.is_dir() {
            if is_ignored_directory_name(&name) {
                continue;
            }
            (CodeCollabDirEntryKind::Dir, true)
        } else if ft.is_file() {
            (CodeCollabDirEntryKind::File, false)
        } else if ft.is_symlink() {
            let Ok(linked) = fs::canonicalize(canonical_target.join(&name)) else {
                continue;
            };
            let Some(linked_rel) = to_posix_relative(&canonical_root, &linked) else {
                continue;
            };
            if has_git_metadata_segment(&linked_rel) {
                continue;
            }
            let Ok(linked_meta) = fs::metadata(&linked) else {
                continue;
            };
            if linked_meta.is_dir() {
                if is_ignored_directory_name(&name) {
                    continue;
                }
                (CodeCollabDirEntryKind::Dir, true)
            } else if linked_meta.is_file() {
                (CodeCollabDirEntryKind::File, false)
            } else {
                (CodeCollabDirEntryKind::Symlink, false)
            }
        } else {
            (CodeCollabDirEntryKind::Special, false)
        };

        let entry_rel = if canonical_rel.is_empty() {
            name.clone()
        } else {
            format!("{canonical_rel}/{name}")
        };
        let entry_abs = canonical_target.join(&name);
        if gitignore
            .matched_path_or_any_parents(&entry_abs, is_dir)
            .is_ignore()
            && !tracked.contains(&entry_rel)
        {
            continue;
        }

        visible.push(CodeCollabListDirEntry { name, kind });
    }

    visible.sort_by(|left, right| {
        let left_dir = u8::from(left.kind != CodeCollabDirEntryKind::Dir);
        let right_dir = u8::from(right.kind != CodeCollabDirEntryKind::Dir);
        left_dir
            .cmp(&right_dir)
            .then_with(|| left.name.to_lowercase().cmp(&right.name.to_lowercase()))
            .then_with(|| left.name.cmp(&right.name))
    });

    let clamped_offset = offset.min(visible.len());
    let limit_end = clamped_offset
        .saturating_add(bounded_limit)
        .min(visible.len());
    let end = clamped_offset
        + byte_budgeted_entry_count(
            &visible[clamped_offset..limit_end],
            CODE_COLLAB_LIST_DIR_PAGE_BYTES.saturating_sub(normalized_rel.len() + 128),
        );
    let truncated = end < visible.len();
    let next_cursor = truncated.then(|| end.to_string());
    let page = visible[clamped_offset..end].to_vec();

    Ok(CodeCollabListDirOk {
        status: "ok".to_string(),
        path: normalized_rel,
        entries: page,
        truncated,
        next_cursor,
    })
}

/// Number of leading entries whose serialized JSON fits `budget`; always at least one so
/// a page makes progress.
fn byte_budgeted_entry_count(entries: &[CodeCollabListDirEntry], budget: usize) -> usize {
    let mut used = 0usize;
    for (idx, entry) in entries.iter().enumerate() {
        let entry_bytes = serde_json::to_string(entry).map_or(usize::MAX, |s| s.len() + 1);
        used = used.saturating_add(entry_bytes);
        if used > budget && idx > 0 {
            return idx;
        }
    }
    entries.len()
}

fn normalize_lexical_absolute_str(raw: &str) -> Option<String> {
    if raw.chars().any(|c| (c as u32) < 32) {
        return None;
    }
    let normalized = raw.replace('\\', "/");
    let stripped = normalized
        .strip_prefix("//?/")
        .filter(|rest| lody_ports::is_windows_drive_root(rest))
        .unwrap_or_else(|| lody_ports::strip_leading_slash_windows_drive(&normalized));
    let (prefix, rest) = if let Some(rest) = stripped.strip_prefix('/') {
        ("/".to_string(), rest)
    } else if lody_ports::is_windows_drive_root(stripped) {
        (
            format!("{}:/", stripped.as_bytes()[0].to_ascii_uppercase() as char),
            &stripped[3..],
        )
    } else {
        return None;
    };
    let mut parts: Vec<&str> = Vec::new();
    for part in rest.split('/') {
        if part.is_empty() || part == "." {
            continue;
        }
        if part == ".." {
            parts.pop()?;
        } else {
            parts.push(part);
        }
    }
    Some(format!("{prefix}{}", parts.join("/")))
}

fn strip_root_prefix(root: &Path, abs_target: &str) -> Option<String> {
    let root_norm = normalize_lexical_absolute_str(&root.to_string_lossy())?;
    let base = root_norm.trim_end_matches('/');
    let rest = abs_target.strip_prefix(base)?;
    if rest.is_empty() {
        return Some(String::new());
    }
    rest.strip_prefix('/').map(ToOwned::to_owned)
}

fn resolve_workspace_relative_file_path(
    raw_root: &Path,
    canonical_root: &Path,
    requested_path: &str,
) -> CodeCollabRpcResult<String> {
    if requested_path.is_empty() {
        return Err(CodeCollabRpcError::new(
            CodeCollabErrorCode::InvalidPath,
            "Path is required.",
        ));
    }
    if requested_path.contains('\0') || requested_path.contains('\\') {
        return Err(CodeCollabRpcError::with_path(
            CodeCollabErrorCode::InvalidPath,
            "Path contains invalid characters.",
            requested_path,
        ));
    }

    let relative_candidate =
        if requested_path.starts_with('/') || is_windows_drive_prefix(requested_path) {
            let Some(target_norm) = normalize_lexical_absolute_str(requested_path) else {
                return Err(CodeCollabRpcError::with_path(
                    CodeCollabErrorCode::InvalidPath,
                    "Path escapes workspace root.",
                    requested_path,
                ));
            };
            strip_root_prefix(raw_root, &target_norm)
                .or_else(|| strip_root_prefix(canonical_root, &target_norm))
                .ok_or_else(|| {
                    CodeCollabRpcError::with_path(
                        CodeCollabErrorCode::InvalidPath,
                        "Path escapes workspace root.",
                        requested_path,
                    )
                })?
        } else {
            requested_path.to_string()
        };

    if relative_candidate.is_empty() {
        return Err(CodeCollabRpcError::with_path(
            CodeCollabErrorCode::InvalidPath,
            "Path is required.",
            requested_path,
        ));
    }

    let mut segments: Vec<String> = Vec::new();
    for comp in Path::new(&relative_candidate).components() {
        match comp {
            Component::CurDir => {}
            Component::Normal(seg) => {
                let s = seg.to_string_lossy().into_owned();
                if s.eq_ignore_ascii_case(".git") {
                    return Err(CodeCollabRpcError::with_path(
                        CodeCollabErrorCode::InvalidPath,
                        "Path is not accessible.",
                        requested_path,
                    ));
                }
                segments.push(s);
            }
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(CodeCollabRpcError::with_path(
                    CodeCollabErrorCode::InvalidPath,
                    "Path escapes workspace root.",
                    requested_path,
                ));
            }
        }
    }

    if segments.is_empty() {
        return Err(CodeCollabRpcError::with_path(
            CodeCollabErrorCode::InvalidPath,
            "Path is required.",
            requested_path,
        ));
    }

    Ok(segments.join("/"))
}

fn resolve_existing_path_without_conflicts(
    canonical_root: &Path,
    workspace_path: &str,
    requested_path: &str,
) -> CodeCollabRpcResult<PathBuf> {
    let mut current = canonical_root.to_path_buf();
    let parts: Vec<&str> = workspace_path.split('/').collect();
    for (idx, segment) in parts.iter().enumerate() {
        let entries = match fs::read_dir(&current) {
            Ok(dir) => dir,
            Err(err)
                if matches!(
                    err.kind(),
                    io::ErrorKind::NotFound | io::ErrorKind::NotADirectory
                ) =>
            {
                for rest in &parts[idx..] {
                    current = current.join(rest);
                }
                return Ok(current);
            }
            Err(err) => return Err(map_io_read_error(&err, requested_path)),
        };

        let target_key = segment.to_lowercase();
        let mut by_name: HashMap<String, String> = HashMap::new();
        for entry_res in entries {
            let Ok(entry) = entry_res else { continue };
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.to_lowercase() == target_key {
                by_name.insert(name.clone(), name);
            }
        }
        if by_name.len() > 1 {
            return Err(CodeCollabRpcError::with_path(
                CodeCollabErrorCode::PathConflict,
                "Path is ambiguous because multiple filesystem entries differ only by case or Unicode normalization.",
                requested_path,
            ));
        }
        if let Some(matched) = by_name.into_keys().next() {
            current = current.join(matched);
        } else {
            for rest in &parts[idx..] {
                current = current.join(rest);
            }
            return Ok(current);
        }
    }
    Ok(current)
}

fn detect_eol(text: &str) -> &'static str {
    let bytes = text.as_bytes();
    let mut has_crlf = false;
    let mut has_lf = false;
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'\r' {
            if i + 1 < bytes.len() && bytes[i + 1] == b'\n' {
                has_crlf = true;
                i += 2;
                if has_lf {
                    return "mixed";
                }
            } else {
                return "mixed";
            }
        } else {
            if bytes[i] == b'\n' {
                has_lf = true;
                if has_crlf {
                    return "mixed";
                }
            }
            i += 1;
        }
    }
    if has_crlf {
        "crlf"
    } else if has_lf {
        "lf"
    } else {
        "unknown"
    }
}

fn sha256_digest(bytes: &[u8]) -> String {
    format!("sha256:{}", hex::encode(Sha256::digest(bytes)))
}

fn detect_text_format(bytes: &[u8], text: &str) -> CodeCollabTextFormat {
    CodeCollabTextFormat {
        encoding: "utf8".to_string(),
        bom: Some(bytes.starts_with(&[0xEF, 0xBB, 0xBF])),
        eol: Some(detect_eol(text).to_string()),
    }
}

fn gzip_bytes(bytes: &[u8]) -> io::Result<Vec<u8>> {
    let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
    encoder.write_all(bytes)?;
    encoder.finish()
}

/// Encodes UTF-8 text as `plain` up to 64 KiB and `gzip-base64` above it.
fn encode_text_payload(
    bytes: &[u8],
    text: &str,
    path_label: &str,
) -> CodeCollabRpcResult<CodeCollabEncodedTextPayload> {
    if bytes.len() <= CODE_COLLAB_PLAIN_TEXT_BYTES {
        return Ok(CodeCollabEncodedTextPayload::Plain {
            text: text.to_string(),
            raw_bytes: bytes.len(),
        });
    }
    let compressed = gzip_bytes(bytes).map_err(|err| {
        CodeCollabRpcError::with_path(
            CodeCollabErrorCode::TransientIo,
            format!("Failed to compress file content: {err}"),
            path_label,
        )
        .with_retryable(true)
    })?;
    if compressed.len() > CODE_COLLAB_MAX_COMPRESSED_BYTES {
        return Err(CodeCollabRpcError::with_path(
            CodeCollabErrorCode::TooLarge,
            format!("Compressed text payload exceeds {CODE_COLLAB_MAX_COMPRESSED_BYTES} bytes."),
            path_label,
        ));
    }
    Ok(CodeCollabEncodedTextPayload::GzipBase64 {
        data: BASE64_STANDARD.encode(&compressed),
        raw_bytes: bytes.len(),
        compressed_bytes: compressed.len(),
    })
}

pub fn code_collab_open_text(
    root: &Path,
    requested_path: &str,
) -> CodeCollabRpcResult<CodeCollabOpenTextOk> {
    let canonical_root = canonicalize_workspace_root(root)?;
    let workspace_path =
        resolve_workspace_relative_file_path(root, &canonical_root, requested_path)?;
    let absolute_path =
        resolve_existing_path_without_conflicts(&canonical_root, &workspace_path, requested_path)?;

    let before = fs::symlink_metadata(&absolute_path)
        .map_err(|err| map_io_read_error(&err, &workspace_path))?;
    if before.file_type().is_symlink() {
        return Err(CodeCollabRpcError::with_path(
            CodeCollabErrorCode::UnsupportedSkipped,
            "Symlinks are not supported.",
            &workspace_path,
        ));
    }
    if !before.file_type().is_file() {
        return Err(CodeCollabRpcError::with_path(
            CodeCollabErrorCode::UnsupportedSkipped,
            "Path is not a regular file.",
            &workspace_path,
        ));
    }
    if before.len() > CODE_COLLAB_MAX_RAW_TEXT_BYTES as u64 {
        return Err(CodeCollabRpcError::with_path(
            CodeCollabErrorCode::TooLarge,
            format!("Text exceeds {CODE_COLLAB_MAX_RAW_TEXT_BYTES} bytes."),
            &workspace_path,
        ));
    }

    let file_real =
        fs::canonicalize(&absolute_path).map_err(|err| map_io_read_error(&err, &workspace_path))?;
    if file_real.strip_prefix(&canonical_root).is_err() {
        return Err(CodeCollabRpcError::with_path(
            CodeCollabErrorCode::InvalidPath,
            "Resolved path escapes workspace root.",
            &workspace_path,
        ));
    }

    let bytes = fs::read(&absolute_path).map_err(|err| map_io_read_error(&err, &workspace_path))?;
    if bytes.len() > CODE_COLLAB_MAX_RAW_TEXT_BYTES {
        return Err(CodeCollabRpcError::with_path(
            CodeCollabErrorCode::TooLarge,
            format!("Text exceeds {CODE_COLLAB_MAX_RAW_TEXT_BYTES} bytes."),
            &workspace_path,
        ));
    }
    let sniff_len = bytes.len().min(CODE_COLLAB_BINARY_SNIFF_PREFIX_BYTES);
    if bytes[..sniff_len].contains(&0) {
        return Err(CodeCollabRpcError::with_path(
            CodeCollabErrorCode::UnsupportedBinary,
            "Binary files are not supported yet.",
            &workspace_path,
        ));
    }

    let text_str = std::str::from_utf8(&bytes).map_err(|_| {
        CodeCollabRpcError::with_path(
            CodeCollabErrorCode::DecodeError,
            "File is not valid UTF-8 text.",
            &workspace_path,
        )
    })?;

    let digest = sha256_digest(&bytes);
    let format = detect_text_format(&bytes, text_str);
    let payload = encode_text_payload(&bytes, text_str, &workspace_path)?;

    Ok(CodeCollabOpenTextOk {
        status: "ok".to_string(),
        path: workspace_path,
        digest,
        text: payload,
        format: Some(format),
        readonly: None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::read::GzDecoder;
    use std::io::Read;
    use std::process::{Command, Stdio};

    fn run_git(repo: &Path, args: &[&str]) {
        let out = Command::new("git")
            .args(args)
            .current_dir(repo)
            .stdin(Stdio::null())
            .output()
            .expect("run git");
        assert!(
            out.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&out.stderr)
        );
    }

    fn init_git_repo(repo: &Path) {
        fs::create_dir_all(repo).expect("mkdir repo");
        run_git(repo, &["init", "-b", "main"]);
        run_git(repo, &["config", "user.name", "Test"]);
        run_git(repo, &["config", "user.email", "test@lody.invalid"]);
        run_git(repo, &["config", "commit.gpgSign", "false"]);
    }

    #[test]
    fn code_collab_index_list_search_and_open_enforce_ignore_containment_and_text_rules() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let outside = tmp.path().join("outside");
        fs::create_dir_all(&outside).expect("mkdir outside");
        fs::write(outside.join("secret.txt"), "top-secret").expect("write outside");

        let repo = tmp.path().join("repo");
        init_git_repo(&repo);
        fs::create_dir_all(repo.join("src/nested")).expect("mkdir src");
        fs::create_dir_all(repo.join("ignored-dir")).expect("mkdir ignored-dir");
        fs::create_dir_all(repo.join("node_modules/pkg")).expect("mkdir node_modules");

        fs::write(repo.join(".gitignore"), "*.log\nignored-dir/\n").expect("write .gitignore");
        fs::write(repo.join("src/hello.ts"), "export const hello = 'world';\n")
            .expect("write hello.ts");
        fs::write(repo.join("src/nested/deep.ts"), "export const d = 1;\n").expect("write deep.ts");
        fs::write(repo.join("src/debug.log"), "noise\n").expect("write debug.log");
        fs::write(repo.join("..inside.ts"), "export const dot = true;\n")
            .expect("write ..inside.ts");
        fs::write(
            repo.join("ignored-dir/tracked.ts"),
            "export const kept = 1;\n",
        )
        .expect("write tracked ignored");
        fs::write(repo.join("ignored-dir/untracked.ts"), "ignored\n")
            .expect("write untracked ignored");
        fs::write(
            repo.join("node_modules/pkg/index.js"),
            "module.exports = 1;\n",
        )
        .expect("write node_modules");
        fs::write(repo.join("binary.bin"), [0x61, 0x00, 0x62]).expect("write binary");
        fs::write(repo.join("invalid-utf8.txt"), [0xff, 0xfe, 0x61]).expect("write invalid utf8");

        run_git(&repo, &["add", "-f", "ignored-dir/tracked.ts"]);
        run_git(&repo, &["add", ".gitignore", "src/hello.ts"]);
        run_git(&repo, &["commit", "-m", "init"]);

        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(outside.join("secret.txt"), repo.join("escape.txt"))
                .expect("symlink outside file");
            std::os::unix::fs::symlink(&outside, repo.join("escape-dir"))
                .expect("symlink outside dir");
            std::os::unix::fs::symlink(repo.join("src/hello.ts"), repo.join("link-hello.ts"))
                .expect("symlink inside file");
            std::os::unix::fs::symlink(repo.join(".git"), repo.join("git-link"))
                .expect("symlink .git");
        }

        // 1. get-file-index
        let idx = code_collab_get_file_index(&repo, "sess-1", 12345).expect("file index");
        assert_eq!(idx.status, "ok");
        assert_eq!(idx.owner_session_id, "sess-1");
        assert_eq!(idx.updated_at_ms, 12345);
        assert_eq!(idx.file_index.get("src"), Some(&json!({ "kind": "lazy" })));
        assert_eq!(idx.file_index.get("src/hello.ts"), Some(&Value::Bool(true)));
        assert_eq!(
            idx.file_index.get("ignored-dir/tracked.ts"),
            Some(&Value::Bool(true))
        );
        assert!(!idx.file_index.contains_key("src/debug.log"));
        assert!(!idx.file_index.contains_key("ignored-dir/untracked.ts"));
        assert!(!idx.file_index.contains_key("node_modules/pkg/index.js"));

        // 2. list-dir with pagination, sorting, ignore rules, and symlink containment
        let root_page1 = code_collab_list_dir(&repo, ".", Some(1), None).expect("list root p1");
        assert_eq!(root_page1.path, "");
        assert_eq!(root_page1.entries.len(), 1);
        assert_eq!(root_page1.entries[0].kind, CodeCollabDirEntryKind::Dir);
        assert!(root_page1.truncated);
        let cursor = root_page1.next_cursor.as_deref().expect("nextCursor");
        let root_page2 =
            code_collab_list_dir(&repo, "", Some(50), Some(cursor)).expect("list root p2");
        assert!(!root_page2.truncated);
        assert!(root_page2.next_cursor.is_none());

        let all_root: Vec<String> = root_page1
            .entries
            .into_iter()
            .chain(root_page2.entries)
            .map(|e| e.name)
            .collect();
        assert!(all_root.contains(&"src".to_string()));
        assert!(all_root.contains(&"ignored-dir".to_string()));
        assert!(!all_root.contains(&"node_modules".to_string()));
        assert!(!all_root.contains(&".git".to_string()));
        #[cfg(unix)]
        {
            assert!(!all_root.contains(&"escape.txt".to_string()));
            assert!(!all_root.contains(&"escape-dir".to_string()));
            assert!(!all_root.contains(&"git-link".to_string()));
        }

        let src_page = code_collab_list_dir(&repo, "src", None, None).expect("list src");
        assert_eq!(src_page.path, "src");
        assert_eq!(
            src_page.entries,
            vec![
                CodeCollabListDirEntry {
                    name: "nested".to_string(),
                    kind: CodeCollabDirEntryKind::Dir,
                },
                CodeCollabListDirEntry {
                    name: "hello.ts".to_string(),
                    kind: CodeCollabDirEntryKind::File,
                },
            ]
        );

        let ignored_page =
            code_collab_list_dir(&repo, "ignored-dir", None, None).expect("list ignored-dir");
        assert_eq!(
            ignored_page.entries,
            vec![CodeCollabListDirEntry {
                name: "tracked.ts".to_string(),
                kind: CodeCollabDirEntryKind::File,
            }]
        );

        assert_eq!(
            code_collab_list_dir(&repo, "../outside", None, None)
                .expect_err("escape")
                .code,
            CodeCollabErrorCode::InvalidPath
        );
        assert_eq!(
            code_collab_list_dir(&repo, ".git", None, None)
                .expect_err(".git")
                .code,
            CodeCollabErrorCode::InvalidPath
        );
        assert_eq!(
            code_collab_list_dir(&repo, "missing-dir", None, None)
                .expect_err("missing")
                .code,
            CodeCollabErrorCode::FileNotFound
        );
        assert_eq!(
            code_collab_list_dir(&repo, "src/hello.ts", None, None)
                .expect_err("not dir")
                .code,
            CodeCollabErrorCode::InvalidPath
        );
        assert_eq!(
            code_collab_list_dir(&repo, "", None, Some("bad"))
                .expect_err("bad cursor")
                .code,
            CodeCollabErrorCode::InvalidPath
        );

        // 3. search-files
        let search_hello =
            code_collab_search_files(&repo, "hello", Some(10)).expect("search hello");
        assert!(search_hello.paths.contains(&"src/hello.ts".to_string()));
        assert!(!search_hello.truncated);
        #[cfg(unix)]
        assert!(
            code_collab_search_files(&repo, "escape", Some(10))
                .expect("search escaping symlink")
                .paths
                .is_empty()
        );
        assert!(
            code_collab_search_files(&repo, "debug.log", Some(10))
                .expect("search ignored")
                .paths
                .is_empty()
        );
        assert!(
            code_collab_search_files(&repo, "node_modules", Some(10))
                .expect("search node_modules")
                .paths
                .is_empty()
        );

        // Delete tracked file on disk without git rm -> search-files excludes it.
        fs::remove_file(repo.join("ignored-dir/tracked.ts")).expect("rm tracked.ts");
        assert!(
            code_collab_search_files(&repo, "tracked.ts", Some(10))
                .expect("search deleted tracked")
                .paths
                .is_empty()
        );

        // 4. open-text
        let opened = code_collab_open_text(&repo, "src/hello.ts").expect("open hello.ts");
        assert_eq!(opened.path, "src/hello.ts");
        assert!(opened.digest.starts_with("sha256:"));
        assert_eq!(
            opened.format,
            Some(CodeCollabTextFormat {
                encoding: "utf8".to_string(),
                bom: Some(false),
                eol: Some("lf".to_string()),
            })
        );
        assert_eq!(
            opened.text,
            CodeCollabEncodedTextPayload::Plain {
                text: "export const hello = 'world';\n".to_string(),
                raw_bytes: "export const hello = 'world';\n".len(),
            }
        );

        let abs_opened = code_collab_open_text(&repo, &repo.join("src/hello.ts").to_string_lossy())
            .expect("open absolute inside workspace");
        assert_eq!(abs_opened.path, "src/hello.ts");

        let dotted = code_collab_open_text(&repo, "..inside.ts").expect("open ..inside.ts");
        assert_eq!(dotted.path, "..inside.ts");

        // Gzip encoding above 64 KiB
        let big_line = "0123456789abcdef".repeat(5) + "\r\n";
        let big_content = big_line.repeat(1_000);
        fs::write(repo.join("src/large.txt"), &big_content).expect("write large.txt");
        let big_opened = code_collab_open_text(&repo, "src/large.txt").expect("open large.txt");
        assert_eq!(
            big_opened.format.as_ref().and_then(|f| f.eol.as_deref()),
            Some("crlf")
        );
        match big_opened.text {
            CodeCollabEncodedTextPayload::GzipBase64 {
                data,
                raw_bytes,
                compressed_bytes,
            } => {
                assert_eq!(raw_bytes, big_content.len());
                let compressed = BASE64_STANDARD.decode(&data).expect("decode b64");
                assert_eq!(compressed.len(), compressed_bytes);
                let mut decoder = GzDecoder::new(&compressed[..]);
                let mut decoded = String::new();
                decoder.read_to_string(&mut decoded).expect("gunzip");
                assert_eq!(decoded, big_content);
            }
            other => panic!("expected gzip-base64, got {other:?}"),
        }

        // Error contracts on open-text
        assert_eq!(
            code_collab_open_text(&repo, "binary.bin")
                .expect_err("binary")
                .code,
            CodeCollabErrorCode::UnsupportedBinary
        );
        assert_eq!(
            code_collab_open_text(&repo, "invalid-utf8.txt")
                .expect_err("utf8")
                .code,
            CodeCollabErrorCode::DecodeError
        );
        assert_eq!(
            code_collab_open_text(&repo, "src").expect_err("dir").code,
            CodeCollabErrorCode::UnsupportedSkipped
        );
        assert_eq!(
            code_collab_open_text(&repo, "../outside/secret.txt")
                .expect_err("escape")
                .code,
            CodeCollabErrorCode::InvalidPath
        );
        assert_eq!(
            code_collab_open_text(&repo, ".git/HEAD")
                .expect_err(".git")
                .code,
            CodeCollabErrorCode::InvalidPath
        );
        assert_eq!(
            code_collab_open_text(&repo, &outside.join("secret.txt").to_string_lossy())
                .expect_err("abs outside")
                .code,
            CodeCollabErrorCode::InvalidPath
        );
        assert_eq!(
            code_collab_open_text(&repo, "src/missing.ts")
                .expect_err("missing")
                .code,
            CodeCollabErrorCode::FileNotFound
        );
        #[cfg(unix)]
        {
            assert_eq!(
                code_collab_open_text(&repo, "link-hello.ts")
                    .expect_err("symlink")
                    .code,
                CodeCollabErrorCode::UnsupportedSkipped
            );
            assert_eq!(
                code_collab_open_text(&repo, "escape.txt")
                    .expect_err("escape symlink")
                    .code,
                CodeCollabErrorCode::UnsupportedSkipped
            );
        }
    }

    #[test]
    fn windows_leading_slash_and_verbatim_paths_strip_workspace_root() {
        let symlink_root = Path::new("C:/symlink/project");
        let canonical = Path::new(r"\\?\D:\work\project");
        assert_eq!(
            resolve_workspace_relative_file_path(
                symlink_root,
                canonical,
                "/D:/work/project/src/scene.blend"
            )
            .expect("leading slash windows drive matches verbatim canonical root"),
            "src/scene.blend"
        );
        assert_eq!(
            resolve_workspace_relative_file_path(
                symlink_root,
                canonical,
                "/d:/work/project/src/scene.blend"
            )
            .expect("lowercase drive letter matches verbatim canonical root"),
            "src/scene.blend"
        );
        for invalid in [
            "/E:/other/scene.blend",
            "//D:/work/project/src/scene.blend",
            "D:",
            "/D:",
            "D:中",
        ] {
            assert_eq!(
                resolve_workspace_relative_file_path(symlink_root, canonical, invalid)
                    .expect_err(invalid)
                    .code,
                CodeCollabErrorCode::InvalidPath
            );
        }
    }
}
