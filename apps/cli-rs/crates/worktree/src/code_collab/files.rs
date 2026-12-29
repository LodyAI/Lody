//! Filesystem and Git operations behind the write-capable and content-addressed diff
//! Code Collab methods. Callers pass a workspace root they already authorized.

use super::{
    CODE_COLLAB_BINARY_SNIFF_PREFIX_BYTES, CODE_COLLAB_MAX_COMPRESSED_BYTES,
    CODE_COLLAB_MAX_LIST_DIR_LIMIT, CODE_COLLAB_MAX_RAW_TEXT_BYTES, CODE_COLLAB_PLAIN_TEXT_BYTES,
    canonicalize_workspace_root, code_collab_list_dir, code_collab_open_text, encode_text_payload,
    gzip_bytes, has_git_metadata_segment, is_windows_drive_prefix, map_io_read_error,
    resolve_existing_path_without_conflicts, resolve_workspace_relative_file_path, sha256_digest,
    to_posix_relative,
};
use crate::scan::is_ignored_directory_name;
use crate::turn_diff::resolve_worktree_merge_base;
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use flate2::read::GzDecoder;
use lody_ports::{
    CODE_COLLAB_MAX_CHECK_PATHS, CodeCollabAllChangesScope, CodeCollabChangeSet,
    CodeCollabChangedPath, CodeCollabCheckPathsOk, CodeCollabDiffUnavailableReason,
    CodeCollabEncodedTextPayload, CodeCollabErrorCode, CodeCollabFileRead, CodeCollabFilesPort,
    CodeCollabInitDirectoryOk, CodeCollabRefreshTextResponse, CodeCollabRpcError,
    CodeCollabRpcResult, CodeCollabSaveConflictReason, CodeCollabSaveTextResponse,
    CodeCollabTextFormat, CodeCollabV3DiffEntry, CodeCollabV3GitBase,
    CodeCollabV3GitChangeCandidate, CodeCollabV3GitChangeList, CodeCollabV3GitDiffError,
    NonGitCurrentDiffDescriptor,
};
use lody_telemetry::ResultObserveExt as _;
use parking_lot::Mutex;
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::fs;
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};

/// Serializes save read-check-write sequences so two saves against the same base digest
/// cannot both pass the conflict check. Shared by v2 `save-text` and v3 `save`.
pub(super) static SAVE_LOCK: Mutex<()> = Mutex::new(());
static SAVE_TEMP_SEQ: AtomicU64 = AtomicU64::new(0);

/// Stateless [`CodeCollabFilesPort`] over the local filesystem and `git` CLI.
pub struct LocalCodeCollabFiles;

fn stale(message: &str) -> CodeCollabRpcError {
    CodeCollabRpcError::new(CodeCollabErrorCode::Stale, message)
}

fn run_git(root: &Path, args: &[&str]) -> Option<Vec<u8>> {
    let out = Command::new("git")
        .args(args)
        .current_dir(root)
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    out.status.success().then_some(out.stdout)
}

fn run_git_line(root: &Path, args: &[&str]) -> Option<String> {
    let out = run_git(root, args)?;
    let line = String::from_utf8(out).ok()?.trim().to_string();
    (!line.is_empty()).then_some(line)
}

fn is_git_oid(raw: &str) -> bool {
    matches!(raw.len(), 40 | 64) && raw.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn count_text_lines(bytes: &[u8]) -> u32 {
    if bytes.is_empty() {
        return 0;
    }
    let newlines = bytes.iter().filter(|b| **b == b'\n').count();
    let lines = newlines + usize::from(!bytes.ends_with(b"\n"));
    u32::try_from(lines).unwrap_or(u32::MAX)
}

fn is_listable_change_path(path: &str) -> bool {
    !path.is_empty() && !path.contains('\u{FFFD}') && !has_git_metadata_segment(path)
}

/// Resolves `path` to an existing in-root absolute path, rejecting symlinks that escape.
fn resolve_contained_file(
    root: &Path,
    rel_path: &str,
) -> CodeCollabRpcResult<(PathBuf, PathBuf, String)> {
    let canonical_root = canonicalize_workspace_root(root)?;
    let workspace_path = resolve_workspace_relative_file_path(root, &canonical_root, rel_path)?;
    let absolute =
        resolve_existing_path_without_conflicts(&canonical_root, &workspace_path, rel_path)?;
    Ok((canonical_root, absolute, workspace_path))
}

fn ensure_contained(
    canonical_root: &Path,
    absolute: &Path,
    label: &str,
) -> CodeCollabRpcResult<()> {
    let real = fs::canonicalize(absolute).map_err(|err| map_io_read_error(&err, label))?;
    if real.strip_prefix(canonical_root).is_err() {
        return Err(CodeCollabRpcError::with_path(
            CodeCollabErrorCode::InvalidPath,
            "Resolved path escapes workspace root.",
            label,
        ));
    }
    Ok(())
}

fn stream_file_digest(path: &Path) -> io::Result<String> {
    let mut file = fs::File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 64 * 1024];
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(format!("sha256:{}", hex::encode(hasher.finalize())))
}

fn has_binary_nul(bytes: &[u8]) -> bool {
    bytes[..bytes.len().min(CODE_COLLAB_BINARY_SNIFF_PREFIX_BYTES)].contains(&0)
}

fn try_encode_disk_text(bytes: &[u8], label: &str) -> Option<CodeCollabEncodedTextPayload> {
    if has_binary_nul(bytes) {
        return None;
    }
    let text = std::str::from_utf8(bytes).ok()?;
    encode_text_payload(bytes, text, label).ok()
}

fn normalize_eol(text: &str, eol: &str) -> String {
    let lf = text.replace("\r\n", "\n");
    if eol == "crlf" {
        lf.replace('\n', "\r\n")
    } else {
        lf
    }
}

fn decode_err(message: &str, label: &str) -> CodeCollabRpcError {
    CodeCollabRpcError::with_path(CodeCollabErrorCode::DecodeError, message, label)
}

/// Decodes a submitted payload and applies the requested EOL/BOM format.
fn decode_submitted_text(
    payload: &CodeCollabEncodedTextPayload,
    format: Option<&CodeCollabTextFormat>,
    label: &str,
) -> CodeCollabRpcResult<Vec<u8>> {
    let (bytes, raw_bytes) = match payload {
        CodeCollabEncodedTextPayload::Plain { text, raw_bytes } => {
            if text.len() > CODE_COLLAB_PLAIN_TEXT_BYTES {
                return Err(decode_err(
                    "Plain text payload exceeds the plain text byte limit.",
                    label,
                ));
            }
            (text.as_bytes().to_vec(), *raw_bytes)
        }
        CodeCollabEncodedTextPayload::GzipBase64 {
            data,
            raw_bytes,
            compressed_bytes,
        } => {
            let compressed = BASE64_STANDARD
                .decode(data)
                .map_err(|_| decode_err("Unable to decode compressed text.", label))?;
            if compressed.len() != *compressed_bytes {
                return Err(decode_err("Compressed byte length mismatch.", label));
            }
            if compressed.len() > CODE_COLLAB_MAX_COMPRESSED_BYTES {
                return Err(CodeCollabRpcError::with_path(
                    CodeCollabErrorCode::TooLarge,
                    format!(
                        "Compressed text payload exceeds {CODE_COLLAB_MAX_COMPRESSED_BYTES} bytes."
                    ),
                    label,
                ));
            }
            let mut out = Vec::new();
            GzDecoder::new(compressed.as_slice())
                .take(CODE_COLLAB_MAX_RAW_TEXT_BYTES as u64 + 1)
                .read_to_end(&mut out)
                .map_err(|_| decode_err("Unable to decode compressed text.", label))?;
            (out, *raw_bytes)
        }
    };
    if bytes.len() > CODE_COLLAB_MAX_RAW_TEXT_BYTES {
        return Err(CodeCollabRpcError::with_path(
            CodeCollabErrorCode::TooLarge,
            format!("Text exceeds {CODE_COLLAB_MAX_RAW_TEXT_BYTES} bytes."),
            label,
        ));
    }
    if bytes.len() != raw_bytes {
        return Err(decode_err("Raw byte length mismatch.", label));
    }
    if bytes.contains(&0) {
        return Err(CodeCollabRpcError::with_path(
            CodeCollabErrorCode::UnsupportedBinary,
            "Binary text payloads are not supported.",
            label,
        ));
    }
    let mut text = String::from_utf8(bytes)
        .map_err(|_| decode_err("Submitted text is not valid UTF-8.", label))?;
    if let Some(eol) = format.and_then(|f| f.eol.as_deref())
        && matches!(eol, "lf" | "crlf")
    {
        text = normalize_eol(&text, eol);
    }
    if format.and_then(|f| f.bom) == Some(true) && !text.starts_with('\u{FEFF}') {
        text.insert(0, '\u{FEFF}');
    }
    Ok(text.into_bytes())
}

/// Writes through a sibling temporary file and rename, keeping the original permissions.
fn write_file_atomically(target: &Path, bytes: &[u8], label: &str) -> CodeCollabRpcResult<()> {
    let io_err = |err: io::Error| map_io_read_error(&err, label);
    let parent = target.parent().ok_or_else(|| {
        CodeCollabRpcError::with_path(
            CodeCollabErrorCode::InvalidPath,
            "Invalid file path.",
            label,
        )
    })?;
    let permissions = fs::metadata(target).map_err(io_err)?.permissions();
    let file_name = target
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    let seq = SAVE_TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp_path = parent.join(format!(
        ".{file_name}.lody-save-{}-{seq}",
        std::process::id()
    ));
    let written = (|| {
        let mut tmp = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp_path)?;
        tmp.write_all(bytes)?;
        tmp.sync_all()?;
        fs::set_permissions(&tmp_path, permissions)?;
        fs::rename(&tmp_path, target)
    })();
    if let Err(err) = written {
        fs::remove_file(&tmp_path).log_warn_if_err("code_collab.save_text.remove_temp");
        return Err(io_err(err));
    }
    Ok(())
}

fn is_safe_check_path(stripped: &str) -> bool {
    !stripped.is_empty()
        && !stripped.starts_with('/')
        && !is_windows_drive_prefix(stripped)
        && !stripped.split('/').any(|seg| seg == "..")
        && !has_git_metadata_segment(stripped)
}

impl LocalCodeCollabFiles {
    fn git_numstat_changes(root: &Path, base: &str) -> Option<Vec<CodeCollabChangedPath>> {
        let out = run_git(
            root,
            &[
                "diff",
                "--numstat",
                "-z",
                "--no-renames",
                "--relative",
                base,
                "--",
            ],
        )?;
        let mut paths = Vec::new();
        for record in out.split(|b| *b == 0).filter(|r| !r.is_empty()) {
            let line = String::from_utf8_lossy(record);
            let mut parts = line.splitn(3, '\t');
            let (Some(add), Some(del), Some(path)) = (parts.next(), parts.next(), parts.next())
            else {
                continue;
            };
            if !is_listable_change_path(path) {
                continue;
            }
            paths.push(CodeCollabChangedPath {
                path: path.to_string(),
                add: add.parse().ok(),
                del: del.parse().ok(),
            });
        }
        Some(paths)
    }

    fn untracked_changes(root: &Path) -> Vec<CodeCollabChangedPath> {
        let Some(out) = run_git(root, &["ls-files", "--others", "--exclude-standard", "-z"]) else {
            return Vec::new();
        };
        out.split(|b| *b == 0)
            .filter(|r| !r.is_empty())
            .filter_map(|raw| {
                let path = String::from_utf8_lossy(raw).into_owned();
                if !is_listable_change_path(&path) || path.split('/').any(is_ignored_directory_name)
                {
                    return None;
                }
                let add = fs::metadata(root.join(&path))
                    .ok()
                    .filter(|m| m.is_file() && m.len() <= CODE_COLLAB_MAX_RAW_TEXT_BYTES as u64)
                    .and_then(|_| fs::read(root.join(&path)).ok())
                    .filter(|bytes| !has_binary_nul(bytes))
                    .map(|bytes| count_text_lines(&bytes));
                Some(CodeCollabChangedPath {
                    path,
                    add,
                    del: add.map(|_| 0),
                })
            })
            .collect()
    }
}

impl CodeCollabFilesPort for LocalCodeCollabFiles {
    fn refresh_text(
        &self,
        root: &Path,
        path: &str,
        digest: &str,
    ) -> CodeCollabRpcResult<CodeCollabRefreshTextResponse> {
        let opened = code_collab_open_text(root, path)?;
        if opened.digest == digest {
            return Ok(CodeCollabRefreshTextResponse::UpToDate {
                path: opened.path,
                digest: opened.digest,
            });
        }
        Ok(CodeCollabRefreshTextResponse::Updated {
            path: opened.path,
            digest: opened.digest,
            text: opened.text,
            format: opened.format,
        })
    }

    fn save_text(
        &self,
        root: &Path,
        path: &str,
        base_digest: &str,
        text: &CodeCollabEncodedTextPayload,
        format: Option<&CodeCollabTextFormat>,
    ) -> CodeCollabRpcResult<CodeCollabSaveTextResponse> {
        let conflict = |reason, path: String, disk_digest, disk_text| {
            Ok(CodeCollabSaveTextResponse::Conflict {
                reason,
                path,
                base_digest: base_digest.to_string(),
                disk_digest,
                disk_text,
            })
        };
        let (canonical_root, absolute, workspace_path) = match resolve_contained_file(root, path) {
            Ok(resolved) => resolved,
            Err(err) if err.code == CodeCollabErrorCode::PathConflict => {
                return conflict(
                    CodeCollabSaveConflictReason::PathConflict,
                    path.to_string(),
                    None,
                    None,
                );
            }
            Err(err) => return Err(err),
        };
        let _save_guard = SAVE_LOCK.lock();
        let meta = match fs::symlink_metadata(&absolute) {
            Ok(meta) => meta,
            Err(err)
                if matches!(
                    err.kind(),
                    io::ErrorKind::NotFound | io::ErrorKind::NotADirectory
                ) =>
            {
                return conflict(
                    CodeCollabSaveConflictReason::FileDeleted,
                    workspace_path,
                    None,
                    None,
                );
            }
            Err(err) => return Err(map_io_read_error(&err, &workspace_path)),
        };
        if !meta.file_type().is_file() {
            return Err(CodeCollabRpcError::with_path(
                CodeCollabErrorCode::UnsupportedSkipped,
                "Path is not a regular file.",
                &workspace_path,
            ));
        }
        ensure_contained(&canonical_root, &absolute, &workspace_path)?;
        if meta.len() > CODE_COLLAB_MAX_RAW_TEXT_BYTES as u64 {
            // The guest's edits must survive: report a conflict carrying the streamed digest.
            let disk_digest =
                stream_file_digest(&absolute).warn_on_err("code_collab.save_text.stream_digest");
            return conflict(
                CodeCollabSaveConflictReason::DigestMismatch,
                workspace_path,
                disk_digest,
                None,
            );
        }
        let disk = fs::read(&absolute).map_err(|err| map_io_read_error(&err, &workspace_path))?;
        let disk_digest = sha256_digest(&disk);
        if disk_digest != base_digest {
            let disk_text = try_encode_disk_text(&disk, &workspace_path);
            return conflict(
                CodeCollabSaveConflictReason::DigestMismatch,
                workspace_path,
                Some(disk_digest),
                disk_text,
            );
        }
        let next = decode_submitted_text(text, format, &workspace_path)?;
        write_file_atomically(&absolute, &next, &workspace_path)?;
        Ok(CodeCollabSaveTextResponse::Ok {
            path: workspace_path,
            digest: sha256_digest(&next),
            raw_bytes: next.len(),
        })
    }

    fn init_directory(
        &self,
        root: &Path,
        path: &str,
    ) -> CodeCollabRpcResult<CodeCollabInitDirectoryOk> {
        let listed = code_collab_list_dir(root, path, Some(CODE_COLLAB_MAX_LIST_DIR_LIMIT), None)?;
        Ok(CodeCollabInitDirectoryOk {
            status: "ok".to_string(),
            path: if listed.path.is_empty() {
                ".".to_string()
            } else {
                listed.path
            },
            published_entries: Some(listed.entries.len()),
        })
    }

    fn check_paths(
        &self,
        root: &Path,
        paths: &[String],
    ) -> CodeCollabRpcResult<CodeCollabCheckPathsOk> {
        let canonical_root = canonicalize_workspace_root(root)?;
        let mut seen = HashSet::new();
        let mut existing = Vec::new();
        let mut directories = Vec::new();
        for raw in paths
            .iter()
            .filter(|p| seen.insert(p.as_str()))
            .take(CODE_COLLAB_MAX_CHECK_PATHS)
        {
            if raw.contains('\0') {
                continue;
            }
            let unified = raw.replace('\\', "/");
            let stripped = unified.trim_end_matches('/');
            if !is_safe_check_path(stripped) {
                continue;
            }
            let Ok(target) = fs::canonicalize(canonical_root.join(stripped)) else {
                continue;
            };
            let Some(target_rel) = to_posix_relative(&canonical_root, &target) else {
                continue;
            };
            if has_git_metadata_segment(&target_rel) {
                continue;
            }
            match fs::metadata(&target) {
                Ok(meta) if meta.is_file() => existing.push(raw.clone()),
                Ok(meta) if meta.is_dir() => directories.push(raw.clone()),
                _ => {}
            }
        }
        Ok(CodeCollabCheckPathsOk {
            status: "ok".to_string(),
            existing,
            directories: (!directories.is_empty()).then_some(directories),
        })
    }

    fn resolve_file_path(&self, root: &Path, path: &str) -> CodeCollabRpcResult<String> {
        let canonical_root = canonicalize_workspace_root(root)?;
        resolve_workspace_relative_file_path(root, &canonical_root, path)
    }

    fn resolve_diff_base(
        &self,
        root: &Path,
        scope: CodeCollabAllChangesScope,
    ) -> Result<String, CodeCollabDiffUnavailableReason> {
        if run_git_line(root, &["rev-parse", "--is-inside-work-tree"]).as_deref() != Some("true") {
            return Err(CodeCollabDiffUnavailableReason::NotAGitWorktree);
        }
        let head = run_git_line(root, &["rev-parse", "--verify", "--quiet", "HEAD^{commit}"])
            .ok_or(CodeCollabDiffUnavailableReason::NoCommits)?;
        Ok(match scope {
            CodeCollabAllChangesScope::Uncommitted => head,
            CodeCollabAllChangesScope::Branch => {
                resolve_worktree_merge_base(root, None).unwrap_or(head)
            }
        })
    }

    fn list_changes(
        &self,
        root: &Path,
        scope: CodeCollabAllChangesScope,
    ) -> Result<CodeCollabChangeSet, CodeCollabDiffUnavailableReason> {
        let base = self.resolve_diff_base(root, scope)?;
        let mut paths = Self::git_numstat_changes(root, &base)
            .ok_or(CodeCollabDiffUnavailableReason::TransientIo)?;
        let known: HashSet<String> = paths.iter().map(|p| p.path.clone()).collect();
        paths.extend(
            Self::untracked_changes(root)
                .into_iter()
                .filter(|p| !known.contains(&p.path)),
        );
        Ok(CodeCollabChangeSet { base, paths })
    }

    fn read_git_base_file(
        &self,
        root: &Path,
        base: &str,
        rel_path: &str,
        max_raw_bytes: usize,
    ) -> CodeCollabRpcResult<CodeCollabFileRead> {
        let tree = run_git(
            root,
            &["--literal-pathspecs", "ls-tree", "-z", base, "--", rel_path],
        )
        .ok_or_else(|| stale("Git tree is unavailable."))?;
        let suffix = format!("\t{rel_path}");
        let Some(row) = tree
            .split(|b| *b == 0)
            .map(String::from_utf8_lossy)
            .find(|row| row.ends_with(&suffix))
        else {
            return Ok(CodeCollabFileRead::Missing);
        };
        let header = row.split('\t').next().unwrap_or_default();
        let mut fields = header.split(' ');
        let (mode, kind, oid) = (fields.next(), fields.next(), fields.next());
        if kind != Some("blob") || mode == Some("120000") {
            return Ok(CodeCollabFileRead::Unsupported);
        }
        let Some(oid) = oid.filter(|o| is_git_oid(o)) else {
            return Err(stale("Git blob is unavailable."));
        };
        let size = run_git_line(root, &["cat-file", "-s", oid])
            .and_then(|s| s.parse::<usize>().ok())
            .ok_or_else(|| stale("Git blob disappeared."))?;
        if size > max_raw_bytes {
            return Ok(CodeCollabFileRead::TooLarge);
        }
        let bytes = self.read_git_object(root, oid)?;
        Ok(CodeCollabFileRead::Bytes {
            bytes,
            git_oid: Some(oid.to_string()),
        })
    }

    fn read_git_object(&self, root: &Path, oid: &str) -> CodeCollabRpcResult<Vec<u8>> {
        if !is_git_oid(oid) {
            return Err(stale("Git blob is unavailable."));
        }
        run_git(root, &["cat-file", "blob", oid]).ok_or_else(|| stale("Git blob is unavailable."))
    }

    fn read_disk_file(
        &self,
        root: &Path,
        rel_path: &str,
        max_raw_bytes: usize,
    ) -> CodeCollabRpcResult<CodeCollabFileRead> {
        let (canonical_root, absolute, workspace_path) = resolve_contained_file(root, rel_path)?;
        let meta = match fs::symlink_metadata(&absolute) {
            Ok(meta) => meta,
            Err(err)
                if matches!(
                    err.kind(),
                    io::ErrorKind::NotFound | io::ErrorKind::NotADirectory
                ) =>
            {
                return Ok(CodeCollabFileRead::Missing);
            }
            Err(err) => return Err(map_io_read_error(&err, &workspace_path)),
        };
        if !meta.file_type().is_file() {
            return Ok(CodeCollabFileRead::Unsupported);
        }
        ensure_contained(&canonical_root, &absolute, &workspace_path)?;
        if meta.len() > max_raw_bytes as u64 {
            return Ok(CodeCollabFileRead::TooLarge);
        }
        let bytes = fs::read(&absolute).map_err(|err| map_io_read_error(&err, &workspace_path))?;
        Ok(CodeCollabFileRead::Bytes {
            bytes,
            git_oid: None,
        })
    }

    fn read_disk_range(
        &self,
        root: &Path,
        rel_path: &str,
        expected_size: usize,
        offset: usize,
        length: usize,
    ) -> CodeCollabRpcResult<Vec<u8>> {
        let (canonical_root, absolute, workspace_path) = resolve_contained_file(root, rel_path)?;
        let meta = fs::symlink_metadata(&absolute)
            .map_err(|_| stale("Blob file was removed or renamed."))?;
        if !meta.file_type().is_file() || meta.len() != expected_size as u64 {
            return Err(stale("Blob file changed."));
        }
        ensure_contained(&canonical_root, &absolute, &workspace_path)?;
        let mut file =
            fs::File::open(&absolute).map_err(|err| map_io_read_error(&err, &workspace_path))?;
        let mut buf = vec![0u8; length];
        file.seek(SeekFrom::Start(offset as u64))
            .and_then(|_| file.read_exact(&mut buf))
            .map_err(|_| stale("Blob file changed during read."))?;
        Ok(buf)
    }

    fn gzip_base64(&self, bytes: &[u8]) -> CodeCollabRpcResult<String> {
        gzip_bytes(bytes)
            .map(|compressed| BASE64_STANDARD.encode(compressed))
            .map_err(|err| {
                CodeCollabRpcError::new(
                    CodeCollabErrorCode::TransientIo,
                    format!("Failed to compress blob: {err}"),
                )
                .with_retryable(true)
            })
    }

    fn v3_open_dir_scanner(
        &self,
        root: &Path,
        relative_path: &str,
    ) -> Result<Box<dyn lody_ports::CodeCollabV3DirScanner>, lody_ports::CodeCollabV3ScanError>
    {
        Ok(Box::new(super::v3_browse::LocalV3DirScanner::open(
            root,
            relative_path,
        )?))
    }

    fn v3_open_search_scanner(
        &self,
        root: &Path,
        query: &str,
    ) -> Result<Box<dyn lody_ports::CodeCollabV3SearchScanner>, lody_ports::CodeCollabV3ScanError>
    {
        Ok(Box::new(super::v3_browse::LocalV3SearchScanner::open(
            root, query,
        )?))
    }

    fn v3_check_paths(
        &self,
        root: &Path,
        paths: &[String],
    ) -> Result<Vec<lody_ports::CodeCollabV3CheckEntryKind>, lody_ports::CodeCollabV3ScanError>
    {
        super::v3_browse::v3_check_paths(root, paths)
    }

    fn resolve_v3_diff_base(
        &self,
        root: &Path,
        scope: CodeCollabAllChangesScope,
        base_branch: Option<&str>,
    ) -> Result<CodeCollabV3GitBase, CodeCollabDiffUnavailableReason> {
        super::diff_list_v3::resolve_v3_diff_base(root, scope, base_branch)
    }

    fn list_v3_git_changes(
        &self,
        root: &Path,
        base: &str,
        head: &str,
        max_entries: usize,
    ) -> Result<CodeCollabV3GitChangeList, CodeCollabV3GitDiffError> {
        super::diff_list_v3::list_v3_git_changes(root, base, head, max_entries)
    }

    fn hydrate_v3_git_diff_entries(
        &self,
        root: &Path,
        base: &str,
        items: &[CodeCollabV3GitChangeCandidate],
        max_raw_bytes: usize,
    ) -> CodeCollabRpcResult<Vec<CodeCollabV3DiffEntry>> {
        super::diff_list_v3::hydrate_v3_git_diff_entries(root, base, items, max_raw_bytes)
    }

    fn probe_v3_non_git_diff_entries(
        &self,
        root: &Path,
        items: &[NonGitCurrentDiffDescriptor],
        max_raw_bytes: usize,
    ) -> CodeCollabRpcResult<Vec<CodeCollabV3DiffEntry>> {
        super::diff_list_v3::probe_v3_non_git_diff_entries(root, items, max_raw_bytes)
    }

    fn v3_inspect_file(
        &self,
        root: &Path,
        rel_path: &str,
        require_digest: bool,
        max_binary_bytes: u64,
    ) -> Result<lody_ports::CodeCollabV3FileInspection, lody_ports::CodeCollabV3ErrorCode> {
        super::v3_files::v3_inspect_file(root, rel_path, require_digest, max_binary_bytes)
    }

    fn v3_read_file_range(
        &self,
        root: &Path,
        rel_path: &str,
        expected_identity: &lody_ports::CodeCollabV3FileIdentity,
        offset: u64,
        length: usize,
    ) -> Result<Vec<u8>, lody_ports::CodeCollabV3ErrorCode> {
        super::v3_files::v3_read_file_range(root, rel_path, expected_identity, offset, length)
    }

    fn v3_encode_block(
        &self,
        raw: &[u8],
        allow_gzip: bool,
    ) -> Result<lody_ports::CodeCollabV3EncodedBlock, lody_ports::CodeCollabV3ErrorCode> {
        super::v3_files::v3_encode_block(raw, allow_gzip)
    }

    fn v3_locate_line_step(
        &self,
        root: &Path,
        rel_path: &str,
        expected_identity: &lody_ports::CodeCollabV3FileIdentity,
        target_line: u64,
        start_offset: u64,
        start_line: u64,
        prev_was_cr: bool,
        max_scan_bytes: usize,
    ) -> Result<lody_ports::CodeCollabV3LocateStepResult, lody_ports::CodeCollabV3ErrorCode> {
        super::v3_files::v3_locate_line_step(
            root,
            rel_path,
            expected_identity,
            target_line,
            start_offset,
            start_line,
            prev_was_cr,
            max_scan_bytes,
        )
    }

    fn v3_save_ledger_init(&self, ledger_path: &Path) -> bool {
        super::v3_files::v3_save_ledger_init(ledger_path)
    }

    fn v3_save_ledger_probe(&self, ledger_path: &Path) -> bool {
        super::v3_files::v3_save_ledger_probe(ledger_path)
    }

    fn v3_save_ledger_get(
        &self,
        ledger_path: &Path,
        save_id: &str,
    ) -> Result<Option<lody_ports::CodeCollabV3SaveLedgerRecord>, lody_ports::CodeCollabV3ErrorCode>
    {
        super::v3_files::v3_save_ledger_get(ledger_path, save_id)
    }

    fn v3_save_ledger_claim(
        &self,
        ledger_path: &Path,
        record: &lody_ports::CodeCollabV3SaveLedgerRecord,
        now_ms: i64,
    ) -> Result<lody_ports::CodeCollabV3SaveClaimOutcome, lody_ports::CodeCollabV3ErrorCode> {
        super::v3_files::v3_save_ledger_claim(ledger_path, record, now_ms)
    }

    fn v3_save_ledger_finalize(
        &self,
        ledger_path: &Path,
        save_id: &str,
        expected_host_instance: &str,
        expected_intent_hash: &str,
        new_state: lody_ports::CodeCollabV3SaveLedgerState,
        receipt_json: Option<&str>,
        updated_at_ms: i64,
    ) -> Result<bool, lody_ports::CodeCollabV3ErrorCode> {
        super::v3_files::v3_save_ledger_finalize(
            ledger_path,
            save_id,
            expected_host_instance,
            expected_intent_hash,
            new_state,
            receipt_json,
            updated_at_ms,
        )
    }

    fn v3_save_replace_file(
        &self,
        root: &Path,
        rel_path: &str,
        base_version: &str,
        base_digest: &str,
        new_digest: &str,
        format: Option<&CodeCollabTextFormat>,
        bytes: &[u8],
        temp_nonce: &str,
        ledger_path: &Path,
        committing_record: &lody_ports::CodeCollabV3SaveLedgerRecord,
        now_ms: i64,
        fault_mode: lody_ports::CodeCollabV3SaveFaultMode,
        reverify_write_access: &(dyn Fn() -> Result<(), lody_ports::CodeCollabV3ErrorCode> + Sync),
    ) -> lody_ports::CodeCollabV3SaveWriteOutcome {
        super::v3_files::v3_save_replace_file(
            root,
            rel_path,
            base_version,
            base_digest,
            new_digest,
            format,
            bytes,
            temp_nonce,
            ledger_path,
            committing_record,
            now_ms,
            fault_mode,
            reverify_write_access,
        )
    }

    fn read_v3_git_blob_verified(
        &self,
        root: &Path,
        oid: &str,
        max_raw_bytes: usize,
    ) -> CodeCollabRpcResult<lody_ports::CodeCollabV3VerifiedFileRead> {
        super::v3_diff_read::read_v3_git_blob_verified(root, oid, max_raw_bytes)
    }

    fn read_v3_disk_file_verified(
        &self,
        root: &Path,
        rel_path: &str,
        expected_disk_version: Option<&str>,
        max_raw_bytes: usize,
    ) -> CodeCollabRpcResult<lody_ports::CodeCollabV3VerifiedFileRead> {
        super::v3_diff_read::read_v3_disk_file_verified(
            root,
            rel_path,
            expected_disk_version,
            max_raw_bytes,
        )
    }

    fn read_v3_disk_range_verified(
        &self,
        root: &Path,
        rel_path: &str,
        expected_disk_version: &str,
        offset: u64,
        length: usize,
    ) -> CodeCollabRpcResult<lody_ports::CodeCollabV3VerifiedFileRead> {
        super::v3_diff_read::read_v3_disk_range_verified(
            root,
            rel_path,
            expected_disk_version,
            offset,
            length,
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::code_collab::CODE_COLLAB_LIST_DIR_PAGE_BYTES;

    fn plain(text: &str) -> CodeCollabEncodedTextPayload {
        CodeCollabEncodedTextPayload::Plain {
            text: text.to_string(),
            raw_bytes: text.len(),
        }
    }

    #[test]
    fn save_text_writes_only_when_base_digest_matches_disk() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("a.txt"), "one\n").unwrap();
        let files = LocalCodeCollabFiles;
        let base = sha256_digest(b"one\n");

        let saved = files
            .save_text(dir.path(), "a.txt", &base, &plain("two\n"), None)
            .unwrap();
        assert_eq!(
            saved,
            CodeCollabSaveTextResponse::Ok {
                path: "a.txt".to_string(),
                digest: sha256_digest(b"two\n"),
                raw_bytes: 4,
            }
        );
        assert_eq!(
            fs::read_to_string(dir.path().join("a.txt")).unwrap(),
            "two\n"
        );

        // A stale base must never overwrite the disk; the guest gets the disk content back.
        let conflict = files
            .save_text(dir.path(), "a.txt", &base, &plain("three\n"), None)
            .unwrap();
        let CodeCollabSaveTextResponse::Conflict {
            reason,
            disk_digest,
            disk_text,
            ..
        } = conflict
        else {
            panic!("expected conflict, got {conflict:?}");
        };
        assert_eq!(reason, CodeCollabSaveConflictReason::DigestMismatch);
        assert_eq!(disk_digest, Some(sha256_digest(b"two\n")));
        assert_eq!(disk_text, Some(plain("two\n")));
        assert_eq!(
            fs::read_to_string(dir.path().join("a.txt")).unwrap(),
            "two\n"
        );

        fs::remove_file(dir.path().join("a.txt")).unwrap();
        let deleted = files
            .save_text(dir.path(), "a.txt", &base, &plain("x"), None)
            .unwrap();
        assert!(matches!(
            deleted,
            CodeCollabSaveTextResponse::Conflict {
                reason: CodeCollabSaveConflictReason::FileDeleted,
                ..
            }
        ));
        assert!(
            !dir.path().join("a.txt").exists(),
            "save must not recreate a deleted file"
        );
        let leftovers: Vec<_> = fs::read_dir(dir.path()).unwrap().collect();
        assert!(leftovers.is_empty(), "no temporary files may remain");
    }

    #[test]
    fn refresh_text_returns_content_only_when_digest_differs() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("a.txt"), "one\n").unwrap();
        let files = LocalCodeCollabFiles;
        let current = sha256_digest(b"one\n");
        assert_eq!(
            files.refresh_text(dir.path(), "a.txt", &current).unwrap(),
            CodeCollabRefreshTextResponse::UpToDate {
                path: "a.txt".to_string(),
                digest: current.clone(),
            }
        );
        fs::write(dir.path().join("a.txt"), "two\n").unwrap();
        let CodeCollabRefreshTextResponse::Updated { digest, text, .. } =
            files.refresh_text(dir.path(), "a.txt", &current).unwrap()
        else {
            panic!("expected updated");
        };
        assert_eq!(digest, sha256_digest(b"two\n"));
        assert_eq!(text, plain("two\n"));
    }

    #[test]
    fn check_paths_is_bounded_and_never_reports_outside_or_git_metadata() {
        let sandbox = tempfile::tempdir().unwrap();
        let root = sandbox.path().join("root");
        fs::create_dir_all(root.join("src")).unwrap();
        fs::create_dir_all(root.join(".git")).unwrap();
        fs::write(root.join("src/a.ts"), "a").unwrap();
        fs::write(root.join(".git/config"), "x").unwrap();
        fs::write(sandbox.path().join("secret"), "s").unwrap();

        let mut paths = vec![
            "src/a.ts".to_string(),
            "src/".to_string(),
            "../secret".to_string(),
            ".git/config".to_string(),
            "missing".to_string(),
        ];
        paths.extend((0..200).map(|i| format!("pad-{i}")));
        paths.push("src".to_string());
        let ok = LocalCodeCollabFiles.check_paths(&root, &paths).unwrap();
        assert_eq!(ok.existing, vec!["src/a.ts".to_string()]);
        // `src` sits beyond the 128-path ceiling and must not be checked.
        assert_eq!(ok.directories, Some(vec!["src/".to_string()]));
    }

    #[test]
    fn list_dir_pages_stay_under_byte_budget_and_cover_every_entry() {
        let dir = tempfile::tempdir().unwrap();
        let name_len = 200;
        let count = 3_000;
        for i in 0..count {
            let name = format!("{i:05}{}", "x".repeat(name_len));
            fs::write(dir.path().join(name), "").unwrap();
        }
        let mut seen = 0;
        let mut cursor: Option<String> = None;
        let mut pages = 0;
        loop {
            let page =
                code_collab_list_dir(dir.path(), "", Some(5_000), cursor.as_deref()).unwrap();
            let bytes = serde_json::to_vec(&page).unwrap().len();
            assert!(
                bytes <= CODE_COLLAB_LIST_DIR_PAGE_BYTES,
                "page is {bytes} bytes"
            );
            seen += page.entries.len();
            pages += 1;
            assert_eq!(page.truncated, page.next_cursor.is_some());
            match page.next_cursor {
                Some(next) => cursor = Some(next),
                None => break,
            }
        }
        assert_eq!(seen, count);
        assert!(pages > 1, "a ~650 KiB directory must split across pages");
    }
}
