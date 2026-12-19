use super::{canonicalize_workspace_root, has_git_metadata_segment, is_windows_drive_prefix};
use crate::bounded_git::{GitRunOutcome, run_program_bounded};
use lody_ports::{
    CodeCollabErrorCode, CodeCollabRpcError, CodeCollabRpcResult, CodeCollabV3VerifiedFileRead,
};
use std::fs;
use std::io::{self, Read, Seek, SeekFrom};
use std::path::{Component, Path, PathBuf};
use std::time::{Duration, UNIX_EPOCH};

const ZERO_OID_40: &str = "0000000000000000000000000000000000000000";
const ZERO_OID_64: &str = "0000000000000000000000000000000000000000000000000000000000000000";
const GIT_BLOB_TIMEOUT: Duration = Duration::from_secs(5);
const GIT_CHECK_OUTPUT_LIMIT: usize = 4096;

fn is_git_oid(raw: &str) -> bool {
    matches!(raw.len(), 40 | 64) && raw.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn is_zero_oid(raw: &str) -> bool {
    raw == ZERO_OID_40 || raw == ZERO_OID_64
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

pub(super) fn read_v3_git_blob_verified(
    root: &Path,
    oid: &str,
    max_raw_bytes: usize,
) -> CodeCollabRpcResult<CodeCollabV3VerifiedFileRead> {
    if !is_git_oid(oid) || is_zero_oid(oid) {
        return Ok(CodeCollabV3VerifiedFileRead::Missing);
    }

    let check_input = format!("{oid}\n");
    let check_out = match run_program_bounded(
        "git",
        root,
        &[
            "-c",
            "gc.auto=0",
            "cat-file",
            "--batch-check=%(objecttype) %(objectsize)",
        ],
        Some(check_input.as_bytes()),
        GIT_CHECK_OUTPUT_LIMIT,
        GIT_BLOB_TIMEOUT,
        None,
    ) {
        GitRunOutcome::Ok(bytes) => bytes,
        GitRunOutcome::Failed => return Ok(CodeCollabV3VerifiedFileRead::Missing),
        GitRunOutcome::TimedOut | GitRunOutcome::OutputLimitExceeded(_) => {
            return Err(CodeCollabRpcError::new(
                CodeCollabErrorCode::TransientIo,
                "Git blob metadata check failed.",
            )
            .with_retryable(true));
        }
    };

    let line = String::from_utf8_lossy(&check_out);
    let line = line.lines().next().unwrap_or("").trim();
    if line.ends_with("missing") || line.is_empty() {
        return Ok(CodeCollabV3VerifiedFileRead::Missing);
    }
    let mut parts = line.split_ascii_whitespace();
    let (Some(obj_type), Some(size_str)) = (parts.next(), parts.next()) else {
        return Ok(CodeCollabV3VerifiedFileRead::Stale);
    };
    if obj_type != "blob" {
        return Ok(CodeCollabV3VerifiedFileRead::Unsupported);
    }
    let Ok(expected_size) = size_str.parse::<usize>() else {
        return Ok(CodeCollabV3VerifiedFileRead::TooLarge);
    };
    if expected_size > max_raw_bytes {
        return Ok(CodeCollabV3VerifiedFileRead::TooLarge);
    }

    let bytes = match run_program_bounded(
        "git",
        root,
        &["-c", "gc.auto=0", "cat-file", "blob", oid],
        None,
        expected_size.saturating_add(1),
        GIT_BLOB_TIMEOUT,
        None,
    ) {
        GitRunOutcome::Ok(bytes) => bytes,
        GitRunOutcome::OutputLimitExceeded(_) => return Ok(CodeCollabV3VerifiedFileRead::TooLarge),
        GitRunOutcome::TimedOut => {
            return Err(CodeCollabRpcError::new(
                CodeCollabErrorCode::TransientIo,
                "Git blob read timed out.",
            )
            .with_retryable(true));
        }
        GitRunOutcome::Failed => return Ok(CodeCollabV3VerifiedFileRead::Stale),
    };

    if bytes.len() != expected_size {
        return Ok(CodeCollabV3VerifiedFileRead::Stale);
    }

    Ok(CodeCollabV3VerifiedFileRead::Bytes {
        bytes,
        disk_version: None,
    })
}

pub(super) fn read_v3_disk_file_verified(
    root: &Path,
    rel_path: &str,
    expected_disk_version: Option<&str>,
    max_raw_bytes: usize,
) -> CodeCollabRpcResult<CodeCollabV3VerifiedFileRead> {
    if !is_safe_v3_rel_path(rel_path) {
        return Ok(CodeCollabV3VerifiedFileRead::Unsupported);
    }
    let canonical_root = canonicalize_workspace_root(root)?;
    let segments: Vec<&str> = rel_path.split('/').collect();
    if segments.is_empty() {
        return Ok(CodeCollabV3VerifiedFileRead::Unsupported);
    }

    let mut current: PathBuf = canonical_root;
    for seg in &segments[..segments.len() - 1] {
        current.push(seg);
        match fs::symlink_metadata(&current) {
            Ok(meta) if meta.file_type().is_symlink() || !meta.is_dir() => {
                return Ok(CodeCollabV3VerifiedFileRead::Unsupported);
            }
            Ok(_) => {}
            Err(err)
                if matches!(
                    err.kind(),
                    io::ErrorKind::NotFound | io::ErrorKind::NotADirectory
                ) =>
            {
                if let Some(exp) = expected_disk_version
                    && exp != "missing"
                {
                    return Ok(CodeCollabV3VerifiedFileRead::Stale);
                }
                return Ok(CodeCollabV3VerifiedFileRead::Missing);
            }
            Err(err) => {
                return Err(CodeCollabRpcError::new(
                    CodeCollabErrorCode::TransientIo,
                    format!("Failed to inspect parent directory: {err}"),
                )
                .with_retryable(true));
            }
        }
    }

    current.push(segments[segments.len() - 1]);
    let meta_before = match fs::symlink_metadata(&current) {
        Ok(meta) => meta,
        Err(err)
            if matches!(
                err.kind(),
                io::ErrorKind::NotFound | io::ErrorKind::NotADirectory
            ) =>
        {
            if let Some(exp) = expected_disk_version
                && exp != "missing"
            {
                return Ok(CodeCollabV3VerifiedFileRead::Stale);
            }
            return Ok(CodeCollabV3VerifiedFileRead::Missing);
        }
        Err(err) => {
            return Err(CodeCollabRpcError::new(
                CodeCollabErrorCode::TransientIo,
                format!("Failed to inspect file: {err}"),
            )
            .with_retryable(true));
        }
    };

    if meta_before.file_type().is_symlink() || !meta_before.file_type().is_file() {
        return Ok(CodeCollabV3VerifiedFileRead::Unsupported);
    }

    let sig_before = disk_stat_signature(&meta_before);
    if let Some(exp) = expected_disk_version
        && exp != sig_before
    {
        return Ok(CodeCollabV3VerifiedFileRead::Stale);
    }

    if meta_before.len() > max_raw_bytes as u64 {
        return Ok(CodeCollabV3VerifiedFileRead::TooLarge);
    }

    let expected_len = meta_before.len() as usize;
    let file = match fs::File::open(&current) {
        Ok(f) => f,
        Err(err) if err.kind() == io::ErrorKind::NotFound => {
            return Ok(CodeCollabV3VerifiedFileRead::Stale);
        }
        Err(err) => {
            return Err(CodeCollabRpcError::new(
                CodeCollabErrorCode::TransientIo,
                format!("Failed to open file: {err}"),
            )
            .with_retryable(true));
        }
    };

    let mut bytes = Vec::with_capacity(expected_len);
    let mut limited = file.take((max_raw_bytes as u64).saturating_add(1));
    limited.read_to_end(&mut bytes).map_err(|err| {
        CodeCollabRpcError::new(
            CodeCollabErrorCode::TransientIo,
            format!("Failed to read file: {err}"),
        )
        .with_retryable(true)
    })?;

    if bytes.len() > max_raw_bytes {
        return Ok(CodeCollabV3VerifiedFileRead::TooLarge);
    }

    let Ok(meta_after) = fs::symlink_metadata(&current) else {
        return Ok(CodeCollabV3VerifiedFileRead::Stale);
    };
    if meta_after.file_type().is_symlink()
        || !meta_after.file_type().is_file()
        || disk_stat_signature(&meta_after) != sig_before
        || bytes.len() != expected_len
    {
        return Ok(CodeCollabV3VerifiedFileRead::Stale);
    }

    Ok(CodeCollabV3VerifiedFileRead::Bytes {
        bytes,
        disk_version: Some(sig_before),
    })
}

pub(super) fn read_v3_disk_range_verified(
    root: &Path,
    rel_path: &str,
    expected_disk_version: &str,
    offset: u64,
    length: usize,
) -> CodeCollabRpcResult<CodeCollabV3VerifiedFileRead> {
    if !is_safe_v3_rel_path(rel_path) {
        return Ok(CodeCollabV3VerifiedFileRead::Unsupported);
    }
    let canonical_root = canonicalize_workspace_root(root)?;
    let segments: Vec<&str> = rel_path.split('/').collect();
    if segments.is_empty() {
        return Ok(CodeCollabV3VerifiedFileRead::Unsupported);
    }

    let mut current: PathBuf = canonical_root;
    for seg in &segments[..segments.len() - 1] {
        current.push(seg);
        match fs::symlink_metadata(&current) {
            Ok(meta) if meta.file_type().is_symlink() || !meta.is_dir() => {
                return Ok(CodeCollabV3VerifiedFileRead::Stale);
            }
            Ok(_) => {}
            Err(err)
                if matches!(
                    err.kind(),
                    io::ErrorKind::NotFound | io::ErrorKind::NotADirectory
                ) =>
            {
                return Ok(CodeCollabV3VerifiedFileRead::Stale);
            }
            Err(err) => {
                return Err(CodeCollabRpcError::new(
                    CodeCollabErrorCode::TransientIo,
                    format!("Failed to inspect parent directory: {err}"),
                )
                .with_retryable(true));
            }
        }
    }

    current.push(segments[segments.len() - 1]);
    let meta_before = match fs::symlink_metadata(&current) {
        Ok(meta) => meta,
        Err(err)
            if matches!(
                err.kind(),
                io::ErrorKind::NotFound | io::ErrorKind::NotADirectory
            ) =>
        {
            return Ok(CodeCollabV3VerifiedFileRead::Stale);
        }
        Err(err) => {
            return Err(CodeCollabRpcError::new(
                CodeCollabErrorCode::TransientIo,
                format!("Failed to inspect file: {err}"),
            )
            .with_retryable(true));
        }
    };

    if meta_before.file_type().is_symlink() || !meta_before.file_type().is_file() {
        return Ok(CodeCollabV3VerifiedFileRead::Stale);
    }

    let sig_before = disk_stat_signature(&meta_before);
    if sig_before != expected_disk_version {
        return Ok(CodeCollabV3VerifiedFileRead::Stale);
    }

    let file_len = meta_before.len();
    let Some(end) = offset.checked_add(length as u64) else {
        return Ok(CodeCollabV3VerifiedFileRead::Stale);
    };
    if end > file_len {
        return Ok(CodeCollabV3VerifiedFileRead::Stale);
    }

    let mut file = match fs::File::open(&current) {
        Ok(f) => f,
        Err(err) if err.kind() == io::ErrorKind::NotFound => {
            return Ok(CodeCollabV3VerifiedFileRead::Stale);
        }
        Err(err) => {
            return Err(CodeCollabRpcError::new(
                CodeCollabErrorCode::TransientIo,
                format!("Failed to open file: {err}"),
            )
            .with_retryable(true));
        }
    };

    if file.seek(SeekFrom::Start(offset)).is_err() {
        return Ok(CodeCollabV3VerifiedFileRead::Stale);
    }
    let mut bytes = vec![0u8; length];
    if file.read_exact(&mut bytes).is_err() {
        return Ok(CodeCollabV3VerifiedFileRead::Stale);
    }

    let Ok(meta_after) = fs::symlink_metadata(&current) else {
        return Ok(CodeCollabV3VerifiedFileRead::Stale);
    };
    if meta_after.file_type().is_symlink()
        || !meta_after.file_type().is_file()
        || disk_stat_signature(&meta_after) != sig_before
    {
        return Ok(CodeCollabV3VerifiedFileRead::Stale);
    }

    Ok(CodeCollabV3VerifiedFileRead::Bytes {
        bytes,
        disk_version: Some(sig_before),
    })
}
