//! Local attachment downloads, entitled chunked workspace file downloads, and
//! Markdown relative link resolution across contained Git worktrees.

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use lody_app::{CodeCollabErrorCode, WorkspaceId};
use lody_ports::{CodeCollabFilesPort, EntitlementPort};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;
use std::fs::{self, File, Metadata, OpenOptions};
use std::io::{ErrorKind, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const FILE_PREVIEW_PROTOCOL_VERSION: u32 = 3;
const FILE_DOWNLOAD_MAX_BYTES: usize = 100 * 1024 * 1024;
const FILE_DOWNLOAD_CHUNK_BYTES: usize = 512 * 1024;
const MAX_WORKTREES: usize = 128;
const MAX_GIT_OUTPUT_BYTES: usize = 256 * 1024;
const GIT_WORKTREE_TIMEOUT: Duration = Duration::from_secs(5);
const ENCRYPTED_MARKDOWN_DISCOVERY_MSG: &str = "Markdown worktree discovery is unavailable for encrypted read queries. Open an explicit file path.";

#[derive(Debug, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum LocalAttachmentKind {
    File,
    Image,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct SessionLocalAttachment {
    #[serde(rename = "type")]
    pub(crate) block_type: String,
    pub(crate) machine_id: String,
    pub(crate) path: String,
    #[allow(dead_code)]
    pub(crate) kind: LocalAttachmentKind,
    pub(crate) file_name: String,
    pub(crate) mime_type: String,
    #[allow(dead_code)]
    pub(crate) size_bytes: u64,
}

/// Validates a `SessionLocalAttachment` payload matching `SessionLocalAttachmentSchema`.
pub(crate) fn parse_local_attachment(value: &Value) -> Option<SessionLocalAttachment> {
    let parsed: SessionLocalAttachment = serde_json::from_value(value.clone()).ok()?;
    if parsed.block_type != "local_attachment" {
        return None;
    }
    if parsed.machine_id.trim().is_empty()
        || parsed.path.trim().is_empty()
        || parsed.file_name.trim().is_empty()
        || parsed.mime_type.trim().is_empty()
    {
        return None;
    }
    Some(parsed)
}

pub(crate) fn encrypted_markdown_link_error(path: &str) -> Value {
    let mut err = json!({
        "status": "error",
        "v": FILE_PREVIEW_PROTOCOL_VERSION,
        "code": "unsupported_protocol",
        "message": ENCRYPTED_MARKDOWN_DISCOVERY_MSG,
        "retryable": false,
    });
    if !path.is_empty() {
        err["path"] = json!(path);
    }
    err
}

fn preview_err(code: &str, message: impl Into<String>, path: Option<&str>) -> Value {
    let mut err = json!({
        "status": "error",
        "v": FILE_PREVIEW_PROTOCOL_VERSION,
        "code": code,
        "message": message.into(),
    });
    if let Some(p) = path.filter(|s| !s.is_empty()) {
        err["path"] = json!(p);
    }
    err
}

fn download_err(code: &str) -> Value {
    json!({
        "status": "error",
        "code": code,
    })
}

fn map_code_collab_code(code: CodeCollabErrorCode) -> &'static str {
    match code {
        CodeCollabErrorCode::SessionNotFound => "session_not_found",
        CodeCollabErrorCode::WorkspaceRootUnavailable => "workspace_root_unavailable",
        CodeCollabErrorCode::InvalidPath => "invalid_path",
        CodeCollabErrorCode::PermissionDenied => "path_not_allowed",
        CodeCollabErrorCode::FileNotFound => "file_not_found",
        CodeCollabErrorCode::UnsupportedBinary
        | CodeCollabErrorCode::UnsupportedSkipped
        | CodeCollabErrorCode::DecodeError => "not_a_file",
        CodeCollabErrorCode::TooLarge => "too_large",
        _ => "transient_io",
    }
}

#[cfg(unix)]
fn file_identity(meta: &Metadata) -> (u64, u64) {
    use std::os::unix::fs::MetadataExt;
    (meta.dev(), meta.ino())
}

#[cfg(not(unix))]
fn file_identity(_meta: &Metadata) -> (u64, u64) {
    (0, 0)
}

#[cfg(unix)]
fn attachment_revision(meta: &Metadata) -> String {
    use std::os::unix::fs::MetadataExt;
    let mtime_ms = meta.mtime().saturating_mul(1000) + meta.mtime_nsec() / 1_000_000;
    let ctime_ms = meta.ctime().saturating_mul(1000) + meta.ctime_nsec() / 1_000_000;
    let payload = json!([meta.dev(), meta.ino(), meta.size(), mtime_ms, ctime_ms]);
    hex::encode(Sha256::digest(payload.to_string().as_bytes()))
}

#[cfg(not(unix))]
fn attachment_revision(meta: &Metadata) -> String {
    let mtime_ns = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map_or(0u128, |d| d.as_nanos());
    let payload = json!([0u64, 0u64, meta.len(), mtime_ns.to_string(), 0i64]);
    hex::encode(Sha256::digest(payload.to_string().as_bytes()))
}

#[cfg(unix)]
fn workspace_file_revision(canonical_path: &Path, meta: &Metadata) -> String {
    use std::os::unix::fs::MetadataExt;
    let mtime_ns =
        i128::from(meta.mtime()).saturating_mul(1_000_000_000) + i128::from(meta.mtime_nsec());
    let ctime_ns =
        i128::from(meta.ctime()).saturating_mul(1_000_000_000) + i128::from(meta.ctime_nsec());
    let key = format!(
        "{}:{}:{}:{}:{}:{}",
        canonical_path.to_string_lossy(),
        meta.dev(),
        meta.ino(),
        meta.size(),
        mtime_ns,
        ctime_ns,
    );
    hex::encode(Sha256::digest(key.as_bytes()))
}

#[cfg(not(unix))]
fn workspace_file_revision(canonical_path: &Path, meta: &Metadata) -> String {
    let mtime_ns = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map_or(0u128, |d| d.as_nanos());
    let key = format!(
        "{}:0:0:{}:{mtime_ns}:0",
        canonical_path.to_string_lossy(),
        meta.len()
    );
    hex::encode(Sha256::digest(key.as_bytes()))
}

fn read_chunk(file: &mut File, offset: usize, len: usize) -> Result<Vec<u8>, std::io::Error> {
    if len == 0 {
        return Ok(Vec::new());
    }
    file.seek(SeekFrom::Start(offset as u64))?;
    let mut buf = vec![0u8; len];
    let mut read = 0usize;
    while read < len {
        match file.read(&mut buf[read..]) {
            Ok(0) => {
                return Err(std::io::Error::new(
                    ErrorKind::UnexpectedEof,
                    "file truncated during read",
                ));
            }
            Ok(n) => read += n,
            Err(err) if err.kind() == ErrorKind::Interrupted => continue,
            Err(err) => return Err(err),
        }
    }
    Ok(buf)
}

/// Checks file type BEFORE calling `open()` so named pipes (FIFOs), sockets,
/// and device nodes can never block a worker thread. On Unix, also opens with
/// `O_NONBLOCK` so a regular-file-to-FIFO swap between `metadata()` and `open()`
/// still cannot block.
fn open_regular_file_nonblocking(
    path: &Path,
    permission_code: &'static str,
) -> Result<(File, Metadata), &'static str> {
    let map_err = |err: &std::io::Error| match err.kind() {
        ErrorKind::NotFound | ErrorKind::NotADirectory => "file_not_found",
        ErrorKind::PermissionDenied => permission_code,
        _ => "transient_io",
    };
    let pre_meta = fs::metadata(path).map_err(|err| map_err(&err))?;
    if !pre_meta.is_file() {
        return Err("not_a_file");
    }
    let mut opts = OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags(rustix::fs::OFlags::NONBLOCK.bits() as i32);
    }
    let file = opts.open(path).map_err(|err| map_err(&err))?;
    let before = file.metadata().map_err(|err| map_err(&err))?;
    if !before.is_file() {
        return Err("not_a_file");
    }
    Ok((file, before))
}

/// Implements TS `downloadLocalAttachment` for authenticated local/plaintext callers.
pub(crate) fn download_local_attachment(
    machine_id: &str,
    raw_attachment: &Value,
    offset: usize,
    expected_revision: Option<&str>,
) -> Value {
    let Some(attachment) = parse_local_attachment(raw_attachment) else {
        return download_err("invalid_path");
    };
    if attachment.machine_id != machine_id {
        return download_err("invalid_path");
    }
    let raw_path = Path::new(&attachment.path);
    if !raw_path.is_absolute() {
        return download_err("invalid_path");
    }
    let canonical = match fs::canonicalize(raw_path) {
        Ok(path) => path,
        Err(err) if matches!(err.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory) => {
            return download_err("file_not_found");
        }
        Err(_) => return download_err("transient_io"),
    };
    let (mut file, meta) = match open_regular_file_nonblocking(&canonical, "transient_io") {
        Ok(pair) => pair,
        Err(code) => return download_err(code),
    };
    let size_u64 = meta.len();
    if size_u64 > FILE_DOWNLOAD_MAX_BYTES as u64 {
        return download_err("too_large");
    }
    let size_bytes = size_u64 as usize;
    let revision = attachment_revision(&meta);
    if offset > size_bytes || expected_revision.is_some_and(|expected| expected != revision) {
        return download_err("file_changed");
    }
    let chunk_len = FILE_DOWNLOAD_CHUNK_BYTES.min(size_bytes - offset);
    let data = match read_chunk(&mut file, offset, chunk_len) {
        Ok(bytes) => STANDARD.encode(bytes),
        Err(err) if err.kind() == ErrorKind::UnexpectedEof => return download_err("file_changed"),
        Err(_) => return download_err("transient_io"),
    };
    json!({
        "status": "ok",
        "path": attachment.file_name,
        "revision": revision,
        "sizeBytes": size_bytes,
        "offset": offset,
        "data": data,
    })
}

fn expand_home_path(raw: &str, home_dir: Option<&Path>) -> PathBuf {
    let normalized = if cfg!(windows) {
        lody_ports::strip_leading_slash_windows_drive(raw)
    } else {
        raw
    };
    if let Some(home) = home_dir {
        if normalized == "~" {
            return home.to_path_buf();
        }
        if let Some(rest) = normalized
            .strip_prefix("~/")
            .or_else(|| normalized.strip_prefix(&format!("~{}", std::path::MAIN_SEPARATOR)))
        {
            return home.join(rest);
        }
    }
    PathBuf::from(normalized)
}

fn build_remote_lexical_candidates(
    requested_path: &str,
    workspace_root: &Path,
    home_dir: Option<&Path>,
) -> Vec<PathBuf> {
    let trimmed = requested_path.trim();
    let mut spellings = vec![requested_path];
    if trimmed != requested_path {
        spellings.push(trimmed);
    }
    let mut candidates = Vec::new();
    for spelling in spellings {
        let expanded = expand_home_path(spelling, home_dir);
        let lexical = if expanded.is_absolute() {
            expanded
        } else {
            workspace_root.join(expanded)
        };
        if !candidates.contains(&lexical) {
            candidates.push(lexical);
        }
    }
    candidates
}

fn resolve_remote_download_path(
    canonical_root: &Path,
    requested_path: &str,
    sensitive: &super::remote_sensitive_path::RemoteSensitiveMatcher,
) -> Result<(PathBuf, String), &'static str> {
    if requested_path.contains('\0') {
        return Err("invalid_path");
    }
    if requested_path.trim().is_empty() {
        return Err("invalid_path");
    }
    let home_dir = lody_env::home_dir();
    let candidates =
        build_remote_lexical_candidates(requested_path, canonical_root, home_dir.as_deref());
    if candidates.is_empty() {
        return Err("invalid_path");
    }

    let mut matched_candidate: Option<PathBuf> = None;
    let mut real_target: Option<PathBuf> = None;
    let mut non_missing_err: Option<std::io::Error> = None;
    for candidate in &candidates {
        match fs::canonicalize(candidate) {
            Ok(real) => {
                matched_candidate = Some(candidate.clone());
                real_target = Some(real);
                break;
            }
            Err(err) if matches!(err.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory) => {}
            Err(err) => {
                non_missing_err.get_or_insert(err);
            }
        }
    }
    let (Some(matched_candidate), Some(real_target)) = (matched_candidate, real_target) else {
        // Check sensitive-path denial across ALL candidates (and symlink-followed
        // deepest existing ancestors) before exposing absence or OS I/O errors.
        if candidates
            .iter()
            .any(|candidate| sensitive.is_sensitive_abs(candidate))
        {
            return Err("path_not_allowed");
        }
        return Err(match non_missing_err {
            Some(err) if err.kind() == ErrorKind::PermissionDenied => "permission_denied",
            Some(_) => "transient_io",
            None => "file_not_found",
        });
    };

    if sensitive.is_sensitive_abs(&real_target) || sensitive.is_sensitive_abs(&matched_candidate) {
        return Err("path_not_allowed");
    }

    let reported_path = match real_target.strip_prefix(canonical_root) {
        Ok(rel) if !rel.as_os_str().is_empty() => rel
            .components()
            .map(|c| c.as_os_str().to_string_lossy())
            .collect::<Vec<_>>()
            .join("/"),
        _ => real_target.to_string_lossy().to_string(),
    };
    Ok((real_target, reported_path))
}

/// Implements TS `FilePreviewService.downloadFileChunk` for plaintext remote
/// callers (`ConnectedMember`): requires paid entitlement, allows non-sensitive
/// regular files inside or outside the session workspace, enforces the remote
/// sensitive-path denylist on lexical and symlink-resolved targets, pins file
/// identity and revision across open/read, and serves 512 KiB chunks up to 100 MiB.
pub(crate) fn download_remote_file_chunk(
    entitlement: Option<&dyn EntitlementPort>,
    workspace_id: &WorkspaceId,
    root: &Path,
    requested_path: &str,
    offset: usize,
    expected_revision: Option<&str>,
) -> Value {
    let allowed = match entitlement {
        Some(port) => match port.allows_large_file_download(workspace_id) {
            Ok(allowed) => allowed,
            Err(_) => return download_err("transient_io"),
        },
        None => false,
    };
    if !allowed {
        return download_err("paid_plan_required");
    }
    let canonical_root = match fs::canonicalize(root) {
        Ok(path) => path,
        Err(_) => return download_err("workspace_root_unavailable"),
    };
    // Build the sensitive-path matcher ONCE per download request; post-open
    // verification still re-canonicalizes every candidate and the real target.
    let sensitive = super::remote_sensitive_path::RemoteSensitiveMatcher::for_root(&canonical_root);
    let (canonical_target, reported_path) =
        match resolve_remote_download_path(&canonical_root, requested_path, &sensitive) {
            Ok(pair) => pair,
            Err(code) => return download_err(code),
        };
    let (mut file, before) =
        match open_regular_file_nonblocking(&canonical_target, "permission_denied") {
            Ok(pair) => pair,
            Err(code) => return download_err(code),
        };
    // Recheck resolution, sensitive policy, and device/inode after open so a
    // replaced symlink cannot redirect the read to another file or secret.
    let (current_target, _) =
        match resolve_remote_download_path(&canonical_root, requested_path, &sensitive) {
            Ok(pair) => pair,
            Err(_) => return download_err("path_not_allowed"),
        };
    if current_target != canonical_target
        || fs::canonicalize(&canonical_target).ok().as_ref() != Some(&canonical_target)
    {
        return download_err("path_not_allowed");
    }
    let current_meta = match fs::metadata(&current_target) {
        Ok(meta) => meta,
        Err(_) => return download_err("transient_io"),
    };
    if file_identity(&current_meta) != file_identity(&before) {
        return download_err("file_changed");
    }
    if !before.is_file() {
        return download_err("not_a_file");
    }
    if before.len() > FILE_DOWNLOAD_MAX_BYTES as u64 {
        return download_err("too_large");
    }
    let revision = workspace_file_revision(&canonical_target, &before);
    if expected_revision.is_some_and(|expected| expected != revision) {
        return download_err("file_changed");
    }
    let size_bytes = before.len() as usize;
    if offset > size_bytes {
        return download_err("file_changed");
    }
    let chunk_len = FILE_DOWNLOAD_CHUNK_BYTES.min(size_bytes - offset);
    let data = match read_chunk(&mut file, offset, chunk_len) {
        Ok(bytes) => STANDARD.encode(bytes),
        Err(err) if err.kind() == ErrorKind::UnexpectedEof => return download_err("file_changed"),
        Err(_) => return download_err("transient_io"),
    };
    let after = match file.metadata() {
        Ok(meta) => meta,
        Err(_) => return download_err("transient_io"),
    };
    if workspace_file_revision(&canonical_target, &after) != revision {
        return download_err("file_changed");
    }
    json!({
        "status": "ok",
        "path": reported_path,
        "revision": revision,
        "sizeBytes": size_bytes,
        "offset": offset,
        "data": data,
    })
}

/// Implements TS `FilePreviewService.downloadFileChunk` with paid-plan gating,
/// root containment, symlink/TOCTOU verification, and bounded chunk reads.
pub(crate) fn download_workspace_file_chunk(
    entitlement: Option<&dyn EntitlementPort>,
    workspace_id: &WorkspaceId,
    root: &Path,
    files: &dyn CodeCollabFilesPort,
    requested_path: &str,
    offset: usize,
    expected_revision: Option<&str>,
) -> Value {
    let allowed = match entitlement {
        Some(port) => match port.allows_large_file_download(workspace_id) {
            Ok(allowed) => allowed,
            Err(_) => return download_err("transient_io"),
        },
        None => false,
    };
    if !allowed {
        return download_err("paid_plan_required");
    }
    let rel = match files.resolve_file_path(root, requested_path) {
        Ok(rel) => rel,
        Err(err) => return download_err(map_code_collab_code(err.code)),
    };
    let canonical_root = match fs::canonicalize(root) {
        Ok(path) => path,
        Err(_) => return download_err("workspace_root_unavailable"),
    };
    let joined = canonical_root.join(&rel);
    let canonical_target = match fs::canonicalize(&joined) {
        Ok(path) => path,
        Err(err) if matches!(err.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory) => {
            return download_err("file_not_found");
        }
        Err(err) if err.kind() == ErrorKind::PermissionDenied => {
            return download_err("path_not_allowed");
        }
        Err(_) => return download_err("transient_io"),
    };
    if !canonical_target.starts_with(&canonical_root) {
        return download_err("path_not_allowed");
    }
    let (mut file, before) =
        match open_regular_file_nonblocking(&canonical_target, "path_not_allowed") {
            Ok(pair) => pair,
            Err(code) => return download_err(code),
        };
    // Recheck canonical target and device/inode after open to block symlink swaps.
    let current = match fs::canonicalize(&joined) {
        Ok(path) => path,
        Err(_) => return download_err("path_not_allowed"),
    };
    if current != canonical_target
        || !current.starts_with(&canonical_root)
        || fs::canonicalize(&canonical_target).ok().as_ref() != Some(&canonical_target)
    {
        return download_err("path_not_allowed");
    }
    let current_meta = match fs::metadata(&current) {
        Ok(meta) => meta,
        Err(_) => return download_err("transient_io"),
    };
    if file_identity(&current_meta) != file_identity(&before) {
        return download_err("file_changed");
    }
    if !before.is_file() {
        return download_err("not_a_file");
    }
    if before.len() > FILE_DOWNLOAD_MAX_BYTES as u64 {
        return download_err("too_large");
    }
    let revision = workspace_file_revision(&canonical_target, &before);
    if expected_revision.is_some_and(|expected| expected != revision) {
        return download_err("file_changed");
    }
    let size_bytes = before.len() as usize;
    if offset > size_bytes {
        return download_err("file_changed");
    }
    let chunk_len = FILE_DOWNLOAD_CHUNK_BYTES.min(size_bytes - offset);
    let data = match read_chunk(&mut file, offset, chunk_len) {
        Ok(bytes) => STANDARD.encode(bytes),
        Err(err) if err.kind() == ErrorKind::UnexpectedEof => return download_err("file_changed"),
        Err(_) => return download_err("transient_io"),
    };
    let after = match file.metadata() {
        Ok(meta) => meta,
        Err(_) => return download_err("transient_io"),
    };
    if workspace_file_revision(&canonical_target, &after) != revision {
        return download_err("file_changed");
    }
    json!({
        "status": "ok",
        "path": rel,
        "revision": revision,
        "sizeBytes": size_bytes,
        "offset": offset,
        "data": data,
    })
}

#[derive(Debug, Clone)]
struct WorktreeRecord {
    root: PathBuf,
    head: Option<String>,
    branch: Option<String>,
}

fn is_git_oid(raw: &str) -> bool {
    (40..=64).contains(&raw.len()) && raw.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn parse_file_link_worktrees(output: &str) -> Option<Vec<WorktreeRecord>> {
    let mut records = Vec::new();
    for record in output.split("\0\0").filter(|s| !s.is_empty()) {
        let mut root = None;
        let mut head = None;
        let mut branch = None;
        for field in record.split('\0') {
            if let Some(val) = field.strip_prefix("worktree ") {
                root = Some(val);
            } else if let Some(val) = field.strip_prefix("HEAD ") {
                head = Some(val);
            } else if let Some(val) = field.strip_prefix("branch ") {
                branch = Some(val);
            }
        }
        let root_str = root?;
        let root_path = PathBuf::from(root_str);
        if root_str.is_empty() || !root_path.is_absolute() {
            return None;
        }
        let head = match head {
            Some(val) if is_git_oid(val) => Some(val.to_string()),
            Some(_) => return None,
            None => None,
        };
        records.push(WorktreeRecord {
            root: root_path,
            head,
            branch: branch.map(str::to_string),
        });
    }
    Some(records)
}

fn run_git_worktree_list(root: &Path) -> Option<String> {
    if !root.join(".git").exists() {
        return Some(String::new());
    }
    let clean_env: Vec<(String, String)> = lody_env::process_env_map()
        .into_iter()
        .filter(|(k, _)| !k.starts_with("GIT_"))
        .collect();
    let mut child = Command::new("git")
        .arg("--no-optional-locks")
        .arg("-C")
        .arg(root)
        .args(["worktree", "list", "--porcelain", "-z"])
        .env_clear()
        .envs(clean_env)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let stdout = child.stdout.take()?;
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let mut reader = stdout.take((MAX_GIT_OUTPUT_BYTES as u64) + 1);
        let mut buf = Vec::new();
        let res = reader.read_to_end(&mut buf).map(|_| buf);
        drop(tx.send(res));
    });
    let bytes = match rx.recv_timeout(GIT_WORKTREE_TIMEOUT) {
        Ok(Ok(buf)) if buf.len() <= MAX_GIT_OUTPUT_BYTES => buf,
        _ => {
            drop(child.kill());
            drop(child.wait());
            return None;
        }
    };
    let status = child.wait().ok()?;
    if !status.success() {
        return None;
    }
    String::from_utf8(bytes).ok()
}

fn contained_worktrees(workspace_root: &Path, real_root: &Path) -> Vec<WorktreeRecord> {
    let Some(output) = run_git_worktree_list(workspace_root) else {
        return Vec::new();
    };
    let Some(listed) = parse_file_link_worktrees(&output) else {
        return Vec::new();
    };
    if listed.len() > MAX_WORKTREES {
        return Vec::new();
    }
    let mut contained = Vec::new();
    for tree in listed {
        if !tree.root.starts_with(real_root) && !tree.root.starts_with(workspace_root) {
            continue;
        }
        let real_tree = match fs::canonicalize(&tree.root) {
            Ok(path) => path,
            Err(err) if matches!(err.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory) => {
                continue;
            }
            Err(_) => return Vec::new(),
        };
        if real_tree.starts_with(real_root) {
            contained.push(WorktreeRecord {
                root: real_tree,
                head: tree.head,
                branch: tree.branch,
            });
        }
    }
    contained
}

fn posix_relative(base: &Path, target: &Path) -> Option<String> {
    let rel = target.strip_prefix(base).ok()?;
    if rel.as_os_str().is_empty() {
        return None;
    }
    Some(
        rel.components()
            .map(|c| c.as_os_str().to_string_lossy())
            .collect::<Vec<_>>()
            .join("/"),
    )
}

fn mtime_ms(meta: &Metadata) -> f64 {
    meta.modified()
        .ok()
        .and_then(|t: SystemTime| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| (d.as_secs() as f64) * 1000.0 + (d.subsec_nanos() as f64) / 1_000_000.0)
        .unwrap_or(0.0)
}

fn resolve_contained_file(
    base_root: &Path,
    boundary_root: &Path,
    files: &dyn CodeCollabFilesPort,
    requested_path: &str,
) -> Result<(String, PathBuf, Metadata), (&'static str, String)> {
    let rel = files
        .resolve_file_path(base_root, requested_path)
        .map_err(|err| {
            let code = map_code_collab_code(err.code);
            (code, err.message.unwrap_or_else(|| code.to_string()))
        })?;
    let real_base = fs::canonicalize(base_root).map_err(|_| {
        (
            "workspace_root_unavailable",
            "Workspace root unavailable.".into(),
        )
    })?;
    let target = real_base.join(&rel);
    let real_target = fs::canonicalize(&target).map_err(|err| match err.kind() {
        ErrorKind::NotFound | ErrorKind::NotADirectory => {
            ("file_not_found", "File was not found.".into())
        }
        ErrorKind::PermissionDenied => ("permission_denied", "Permission denied.".into()),
        _ => ("transient_io", "Could not resolve file.".into()),
    })?;
    if !real_target.starts_with(&real_base) || !real_target.starts_with(boundary_root) {
        return Err(("path_not_allowed", "Path escapes allowed root.".into()));
    }
    let meta = fs::metadata(&real_target).map_err(|err| match err.kind() {
        ErrorKind::NotFound | ErrorKind::NotADirectory => {
            ("file_not_found", "File was not found.".into())
        }
        ErrorKind::PermissionDenied => ("permission_denied", "Permission denied.".into()),
        _ => ("transient_io", "Could not inspect file.".into()),
    })?;
    if !meta.is_file() {
        return Err(("not_a_file", "Path is not a regular file.".into()));
    }
    let reported = posix_relative(boundary_root, &real_target).unwrap_or(rel);
    Ok((reported, real_target, meta))
}

/// Implements TS `resolveMarkdownFileLink` for local/plaintext callers.
pub(crate) fn resolve_markdown_file_link(
    workspace_root: &Path,
    files: &dyn CodeCollabFilesPort,
    requested_path: &str,
) -> Value {
    let real_root = match fs::canonicalize(workspace_root) {
        Ok(path) => path,
        Err(err) if err.kind() == ErrorKind::PermissionDenied => {
            return preview_err(
                "permission_denied",
                "Permission denied.",
                Some(requested_path),
            );
        }
        Err(_) => {
            return preview_err(
                "workspace_root_unavailable",
                "Workspace root unavailable.",
                Some(requested_path),
            );
        }
    };
    let direct = resolve_contained_file(workspace_root, &real_root, files, requested_path);
    if let Err((code, ref msg)) = direct
        && !matches!(code, "file_not_found" | "not_a_file")
    {
        return preview_err(code, msg.clone(), Some(requested_path));
    }
    let is_relative = !Path::new(requested_path).is_absolute()
        && !requested_path.trim().starts_with('~')
        && !requested_path.split(['/', '\\']).any(|seg| seg == "..");
    let trees = if is_relative {
        contained_worktrees(workspace_root, &real_root)
    } else {
        Vec::new()
    };

    let mut seen = BTreeSet::new();
    let mut candidates = Vec::new();
    let mut push_candidate =
        |reported: String, abs: PathBuf, meta: Metadata, tree: Option<&WorktreeRecord>| {
            let abs_str = abs.to_string_lossy().to_string();
            if !seen.insert(abs_str.clone()) {
                return;
            }
            candidates.push(json!({
                "path": reported,
                "absolutePath": abs_str,
                "worktreeRoot": tree
                    .map(|t| t.root.to_string_lossy().to_string())
                    .unwrap_or_else(|| workspace_root.to_string_lossy().to_string()),
                "branch": tree.and_then(|t| t.branch.clone()),
                "head": tree.and_then(|t| t.head.clone()),
                "mtimeMs": mtime_ms(&meta),
            }));
        };

    if let Ok((reported, abs, meta)) = direct {
        let matching_tree = trees.iter().find(|t| t.root == real_root);
        push_candidate(reported, abs, meta, matching_tree);
    }
    if is_relative {
        for tree in &trees {
            if tree.root == real_root {
                continue;
            }
            match resolve_contained_file(&tree.root, &real_root, files, requested_path) {
                Ok((reported, abs, meta)) => {
                    push_candidate(reported, abs, meta, Some(tree));
                }
                Err(("file_not_found" | "not_a_file" | "path_not_allowed", _)) => {}
                Err((code, msg)) => {
                    return preview_err(code, msg, Some(requested_path));
                }
            }
        }
    }
    if candidates.len() > MAX_WORKTREES {
        let mut err = preview_err(
            "transient_io",
            "Could not resolve file link candidates. Try again.",
            Some(requested_path),
        );
        err["retryable"] = json!(true);
        return err;
    }
    if candidates.is_empty() {
        return preview_err(
            "file_not_found",
            "File was not found.",
            Some(requested_path),
        );
    }
    json!({
        "status": "resolved-link",
        "v": FILE_PREVIEW_PROTOCOL_VERSION,
        "candidates": candidates,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn remote_lexical_candidates_expand_home_and_keep_verbatim_first() {
        let ws = Path::new("/ws/root");
        let home = Path::new("/home/alice");

        assert_eq!(expand_home_path("~", Some(home)), home);
        assert_eq!(
            expand_home_path("~/docs/report.pdf", Some(home)),
            home.join("docs/report.pdf")
        );
        assert_eq!(
            build_remote_lexical_candidates(" ~/notes.md", ws, Some(home)),
            vec![ws.join(" ~/notes.md"), home.join("notes.md")]
        );
        assert_eq!(
            build_remote_lexical_candidates(" notes.md ", ws, Some(home)),
            vec![ws.join(" notes.md "), ws.join("notes.md")]
        );
    }

    #[test]
    fn remote_download_builds_matcher_once_per_chunk_request() {
        struct AllowAll;
        impl EntitlementPort for AllowAll {
            fn workspace_entitlement(
                &self,
                _: &WorkspaceId,
            ) -> lody_app::PortResult<lody_app::EntitlementStatus> {
                Ok(lody_app::EntitlementStatus::Active)
            }
            fn allows_large_file_download(&self, _: &WorkspaceId) -> lody_app::PortResult<bool> {
                Ok(true)
            }
        }
        let tmp = tempfile::TempDir::new().unwrap();
        let file = tmp.path().join("note.txt");
        fs::write(&file, b"hello").unwrap();
        let ws = WorkspaceId("ws_once".to_string());

        super::super::remote_sensitive_path::reset_matcher_build_count();
        let res = download_remote_file_chunk(Some(&AllowAll), &ws, tmp.path(), "note.txt", 0, None);
        assert_eq!(res["status"], "ok", "{res}");
        assert_eq!(
            super::super::remote_sensitive_path::matcher_build_count(),
            1
        );
    }

    #[cfg(unix)]
    #[test]
    fn open_regular_file_nonblocking_rejects_fifo_without_blocking() {
        let tmp = tempfile::TempDir::new().unwrap();
        let fifo = tmp.path().join("pipe.fifo");
        let status = Command::new("mkfifo").arg(&fifo).status().expect("mkfifo");
        assert!(status.success(), "mkfifo failed");

        let (tx, rx) = mpsc::channel();
        std::thread::spawn(move || {
            tx.send(open_regular_file_nonblocking(&fifo, "permission_denied").map(|_| ()))
                .expect("test is waiting for the result");
        });
        let res = rx
            .recv_timeout(Duration::from_secs(5))
            .expect("open_regular_file_nonblocking blocked on FIFO");
        assert_eq!(res, Err("not_a_file"));
    }
}
