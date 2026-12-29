//! Worktree filesystem, bounded range-read, line-location, compression, shared-lock atomic
//! replacement, and durable SQLite save ledger primitives for Code Collab v3 Files & Save.

use super::files::SAVE_LOCK;
use super::{
    CODE_COLLAB_BINARY_SNIFF_PREFIX_BYTES, canonicalize_workspace_root, detect_eol, gzip_bytes,
    resolve_existing_path_without_conflicts, resolve_workspace_relative_file_path, sha256_digest,
};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use lody_ports::{
    CODE_COLLAB_V3_MAX_BINARY_PREVIEW_BYTES, CODE_COLLAB_V3_MAX_BLOCK_RAW_BYTES,
    CODE_COLLAB_V3_MAX_FILE_READ_BYTES, CODE_COLLAB_V3_MAX_TEXT_BYTES, CodeCollabErrorCode,
    CodeCollabSaveConflictReason, CodeCollabTextFormat, CodeCollabV3BlockEncoding,
    CodeCollabV3DiskState, CodeCollabV3EncodedBlock, CodeCollabV3ErrorCode,
    CodeCollabV3FileIdentity, CodeCollabV3FileInspection, CodeCollabV3FileKind,
    CodeCollabV3LocateStepResult, CodeCollabV3SaveClaimOutcome, CodeCollabV3SaveFaultMode,
    CodeCollabV3SaveLedgerRecord, CodeCollabV3SaveLedgerState, CodeCollabV3SaveWriteOutcome,
};
use lody_telemetry::ResultObserveExt as _;
use rusqlite::{Connection, OpenFlags, OptionalExtension as _, params};
use sha2::{Digest, Sha256};
use std::fs;
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;

const STREAM_CHUNK_BYTES: usize = 64 * 1024;
const LOCATE_CHECKPOINT_INTERVAL_LINES: u64 = 256;
const EMPTY_SHA256: &str =
    "sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
const MAX_LEDGER_ROWS_BEFORE_PRUNE: i64 = 4_096;
const LEDGER_PRUNE_GRACE_MS: i64 = 7 * 86_400_000; // keep expired tombstones 7d before pruning

fn map_v2_err_to_v3(code: CodeCollabErrorCode) -> CodeCollabV3ErrorCode {
    match code {
        CodeCollabErrorCode::InvalidPath => CodeCollabV3ErrorCode::InvalidRequest,
        CodeCollabErrorCode::PathConflict => CodeCollabV3ErrorCode::PathConflict,
        CodeCollabErrorCode::FileNotFound => CodeCollabV3ErrorCode::FileNotFound,
        CodeCollabErrorCode::PermissionDenied => CodeCollabV3ErrorCode::PermissionDenied,
        CodeCollabErrorCode::TooLarge => CodeCollabV3ErrorCode::TooLarge,
        CodeCollabErrorCode::UnsupportedBinary => CodeCollabV3ErrorCode::UnsupportedBinary,
        CodeCollabErrorCode::DecodeError => CodeCollabV3ErrorCode::InvalidEncoding,
        CodeCollabErrorCode::Stale => CodeCollabV3ErrorCode::Stale,
        _ => CodeCollabV3ErrorCode::Unavailable,
    }
}

fn map_io_err(err: &io::Error) -> CodeCollabV3ErrorCode {
    match err.kind() {
        io::ErrorKind::NotFound | io::ErrorKind::NotADirectory => {
            CodeCollabV3ErrorCode::FileNotFound
        }
        io::ErrorKind::PermissionDenied => CodeCollabV3ErrorCode::PermissionDenied,
        _ => CodeCollabV3ErrorCode::Unavailable,
    }
}

#[cfg(unix)]
fn file_identity_from_meta(meta: &fs::Metadata) -> CodeCollabV3FileIdentity {
    use std::os::unix::fs::MetadataExt as _;
    CodeCollabV3FileIdentity {
        dev: meta.dev(),
        ino: meta.ino(),
        size: meta.len(),
        mtime_sec: meta.mtime(),
        mtime_nsec: u32::try_from(meta.mtime_nsec()).unwrap_or(0),
    }
}

#[cfg(not(unix))]
fn file_identity_from_meta(meta: &fs::Metadata) -> CodeCollabV3FileIdentity {
    let (mtime_sec, mtime_nsec) = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map_or((0, 0), |d| {
            (i64::try_from(d.as_secs()).unwrap_or(0), d.subsec_nanos())
        });
    CodeCollabV3FileIdentity {
        dev: 0,
        ino: 0,
        size: meta.len(),
        mtime_sec,
        mtime_nsec,
    }
}

fn resolve_v3_contained_file(
    root: &Path,
    rel_path: &str,
) -> Result<(PathBuf, PathBuf, String), CodeCollabV3ErrorCode> {
    let canonical_root = canonicalize_workspace_root(root).map_err(|e| map_v2_err_to_v3(e.code))?;
    let workspace_path = resolve_workspace_relative_file_path(root, &canonical_root, rel_path)
        .map_err(|e| map_v2_err_to_v3(e.code))?;
    let absolute =
        resolve_existing_path_without_conflicts(&canonical_root, &workspace_path, rel_path)
            .map_err(|e| map_v2_err_to_v3(e.code))?;
    ensure_parent_chain_no_symlinks(&canonical_root, &absolute)?;
    Ok((canonical_root, absolute, workspace_path))
}

fn ensure_v3_contained(
    canonical_root: &Path,
    absolute: &Path,
) -> Result<(), CodeCollabV3ErrorCode> {
    let real = fs::canonicalize(absolute).map_err(|e| map_io_err(&e))?;
    if real.strip_prefix(canonical_root).is_err() {
        return Err(CodeCollabV3ErrorCode::PermissionDenied);
    }
    Ok(())
}

/// Validates a prefix buffer for UTF-8, allowing an incomplete trailing UTF-8 sequence when
/// `has_more_bytes` is true. Returns `None` when the prefix is invalid UTF-8 (binary content).
fn validate_utf8_prefix(bytes: &[u8], has_more_bytes: bool) -> Option<&str> {
    match std::str::from_utf8(bytes) {
        Ok(s) => Some(s),
        Err(err) if err.error_len().is_none() && has_more_bytes => {
            std::str::from_utf8(&bytes[..err.valid_up_to()]).ok()
        }
        Err(_) => None,
    }
}

#[derive(Default)]
struct StreamingEolTracker {
    has_lf: bool,
    has_crlf: bool,
    has_lone_cr: bool,
    prev_was_cr: bool,
}

impl StreamingEolTracker {
    fn feed(&mut self, bytes: &[u8]) {
        for &b in bytes {
            if self.prev_was_cr {
                if b == b'\n' {
                    self.has_crlf = true;
                    self.prev_was_cr = false;
                    continue;
                } else {
                    self.has_lone_cr = true;
                    self.prev_was_cr = false;
                }
            }
            if b == b'\r' {
                self.prev_was_cr = true;
            } else if b == b'\n' {
                self.has_lf = true;
            }
        }
    }

    fn finish(mut self) -> &'static str {
        if self.prev_was_cr {
            self.has_lone_cr = true;
        }
        if self.has_lone_cr || (self.has_lf && self.has_crlf) {
            "mixed"
        } else if self.has_crlf {
            "crlf"
        } else if self.has_lf {
            "lf"
        } else {
            "unknown"
        }
    }
}

fn read_prefix(file: &mut fs::File, max_bytes: usize) -> io::Result<Vec<u8>> {
    let mut buf = vec![0u8; max_bytes];
    let mut total = 0usize;
    while total < max_bytes {
        let n = file.read(&mut buf[total..])?;
        if n == 0 {
            break;
        }
        total += n;
    }
    buf.truncate(total);
    Ok(buf)
}

/// Inspects a file in `root` with bounded prefix sniffing or streaming SHA-256 verification.
pub(crate) fn v3_inspect_file(
    root: &Path,
    rel_path: &str,
    require_digest: bool,
    max_binary_bytes: u64,
) -> Result<CodeCollabV3FileInspection, CodeCollabV3ErrorCode> {
    let (canonical_root, absolute, workspace_path) = resolve_v3_contained_file(root, rel_path)?;
    let link_meta = fs::symlink_metadata(&absolute).map_err(|e| map_io_err(&e))?;
    if link_meta.file_type().is_symlink() {
        return Err(CodeCollabV3ErrorCode::PermissionDenied);
    }
    if !link_meta.file_type().is_file() {
        return Err(CodeCollabV3ErrorCode::InvalidRequest);
    }
    ensure_v3_contained(&canonical_root, &absolute)?;

    let mut file = fs::File::open(&absolute).map_err(|e| map_io_err(&e))?;
    let fmeta = file.metadata().map_err(|e| map_io_err(&e))?;
    if !fmeta.is_file() {
        return Err(CodeCollabV3ErrorCode::InvalidRequest);
    }
    let before_id = file_identity_from_meta(&fmeta);
    let version = before_id.version_token();

    let effective_binary_limit = if require_digest {
        max_binary_bytes.min(CODE_COLLAB_V3_MAX_BINARY_PREVIEW_BYTES)
    } else {
        max_binary_bytes.min(CODE_COLLAB_V3_MAX_FILE_READ_BYTES)
    };
    let max_any_bytes = effective_binary_limit.max(CODE_COLLAB_V3_MAX_TEXT_BYTES);
    if before_id.size > max_any_bytes {
        return Err(CodeCollabV3ErrorCode::TooLarge);
    }

    if before_id.size == 0 {
        return Ok(CodeCollabV3FileInspection {
            rel_path: workspace_path,
            identity: before_id,
            version,
            raw_bytes: 0,
            kind: CodeCollabV3FileKind::Text,
            format: Some(CodeCollabTextFormat {
                encoding: "utf8".to_string(),
                bom: Some(false),
                eol: Some("unknown".to_string()),
            }),
            digest: Some(EMPTY_SHA256.to_string()),
        });
    }

    // Files larger than the 10 MiB text ceiling can only be opened as chunked read-only binary
    // handles (`!require_digest` with `effective_binary_limit > 10 MiB`), without reading or
    // hashing the whole file during `v3-query`.
    if !require_digest && before_id.size > CODE_COLLAB_V3_MAX_TEXT_BYTES {
        return Ok(CodeCollabV3FileInspection {
            rel_path: workspace_path,
            identity: before_id,
            version,
            raw_bytes: fmeta.len(),
            kind: CodeCollabV3FileKind::Binary,
            format: None,
            digest: None,
        });
    }

    let sniff_limit = CODE_COLLAB_BINARY_SNIFF_PREFIX_BYTES
        .min(usize::try_from(before_id.size).unwrap_or(CODE_COLLAB_BINARY_SNIFF_PREFIX_BYTES));
    let sniff = read_prefix(&mut file, sniff_limit).map_err(|e| map_io_err(&e))?;
    let has_more = (sniff.len() as u64) < before_id.size;

    let valid_prefix = if sniff.contains(&0) {
        None
    } else {
        validate_utf8_prefix(&sniff, has_more)
    };

    if valid_prefix.is_none() {
        if before_id.size > effective_binary_limit {
            return Err(CodeCollabV3ErrorCode::TooLarge);
        }
        let digest = if require_digest {
            let d = stream_binary_digest(
                &mut file,
                &sniff,
                &before_id,
                &absolute,
                effective_binary_limit,
            )?;
            Some(d)
        } else {
            None
        };
        return Ok(CodeCollabV3FileInspection {
            rel_path: workspace_path,
            identity: before_id,
            version,
            raw_bytes: fmeta.len(),
            kind: CodeCollabV3FileKind::Binary,
            format: None,
            digest,
        });
    }

    if before_id.size > CODE_COLLAB_V3_MAX_TEXT_BYTES {
        return Err(CodeCollabV3ErrorCode::TooLarge);
    }

    if !require_digest {
        let valid_prefix = valid_prefix.unwrap_or("");
        let format = CodeCollabTextFormat {
            encoding: "utf8".to_string(),
            bom: Some(sniff.starts_with(&[0xEF, 0xBB, 0xBF])),
            eol: Some(detect_eol(valid_prefix).to_string()),
        };
        let digest = (!has_more).then(|| sha256_digest(&sniff));
        return Ok(CodeCollabV3FileInspection {
            rel_path: workspace_path,
            raw_bytes: before_id.size,
            identity: before_id,
            version,
            kind: CodeCollabV3FileKind::Text,
            format: Some(format),
            digest,
        });
    }

    // Strict streaming verification: full raw SHA-256 + NUL/UTF-8 classification + BOM/EOL + identity recheck.
    let mut hasher = Sha256::new();
    let mut eol_tracker = StreamingEolTracker::default();
    let mut utf8_carry = Vec::<u8>::with_capacity(4);
    let mut is_binary = false;
    let bom = sniff.starts_with(&[0xEF, 0xBB, 0xBF]);
    let mut total_read = 0u64;

    let mut process_chunk = |chunk: &[u8],
                             total_read: &mut u64|
     -> Result<(), CodeCollabV3ErrorCode> {
        hasher.update(chunk);
        *total_read = total_read.saturating_add(chunk.len() as u64);
        if is_binary {
            if *total_read > effective_binary_limit {
                return Err(CodeCollabV3ErrorCode::TooLarge);
            }
            return Ok(());
        }
        if chunk.contains(&0) {
            is_binary = true;
            utf8_carry.clear();
            if before_id.size > effective_binary_limit || *total_read > effective_binary_limit {
                return Err(CodeCollabV3ErrorCode::TooLarge);
            }
            return Ok(());
        }
        let mut combined_buf;
        let slice = if utf8_carry.is_empty() {
            chunk
        } else {
            combined_buf = Vec::with_capacity(utf8_carry.len() + chunk.len());
            combined_buf.extend_from_slice(&utf8_carry);
            combined_buf.extend_from_slice(chunk);
            utf8_carry.clear();
            combined_buf.as_slice()
        };
        match std::str::from_utf8(slice) {
            Ok(_) => {
                eol_tracker.feed(chunk);
                Ok(())
            }
            Err(err) if err.error_len().is_none() => {
                eol_tracker.feed(chunk);
                utf8_carry.extend_from_slice(&slice[err.valid_up_to()..]);
                Ok(())
            }
            Err(_) => {
                is_binary = true;
                utf8_carry.clear();
                if before_id.size > effective_binary_limit || *total_read > effective_binary_limit {
                    return Err(CodeCollabV3ErrorCode::TooLarge);
                }
                Ok(())
            }
        }
    };

    process_chunk(&sniff, &mut total_read)?;
    let mut buf = vec![0u8; STREAM_CHUNK_BYTES];
    loop {
        let n = file.read(&mut buf).map_err(|e| map_io_err(&e))?;
        if n == 0 {
            break;
        }
        if total_read.saturating_add(n as u64) > CODE_COLLAB_V3_MAX_TEXT_BYTES {
            return Err(CodeCollabV3ErrorCode::Stale);
        }
        process_chunk(&buf[..n], &mut total_read)?;
    }

    if !is_binary && !utf8_carry.is_empty() {
        is_binary = true;
    }

    verify_file_identity_unchanged(&file, &absolute, &before_id, total_read)?;

    let digest = format!("sha256:{}", hex::encode(hasher.finalize()));
    if is_binary {
        if before_id.size > effective_binary_limit {
            return Err(CodeCollabV3ErrorCode::TooLarge);
        }
        return Ok(CodeCollabV3FileInspection {
            rel_path: workspace_path,
            identity: before_id,
            version,
            raw_bytes: total_read,
            kind: CodeCollabV3FileKind::Binary,
            format: None,
            digest: Some(digest),
        });
    }

    Ok(CodeCollabV3FileInspection {
        rel_path: workspace_path,
        identity: before_id,
        version,
        raw_bytes: total_read,
        kind: CodeCollabV3FileKind::Text,
        format: Some(CodeCollabTextFormat {
            encoding: "utf8".to_string(),
            bom: Some(bom),
            eol: Some(eol_tracker.finish().to_string()),
        }),
        digest: Some(digest),
    })
}

fn stream_binary_digest(
    file: &mut fs::File,
    already_read: &[u8],
    before_id: &CodeCollabV3FileIdentity,
    absolute: &Path,
    max_binary_bytes: u64,
) -> Result<String, CodeCollabV3ErrorCode> {
    let mut hasher = Sha256::new();
    hasher.update(already_read);
    let mut total_read = already_read.len() as u64;
    let mut buf = vec![0u8; STREAM_CHUNK_BYTES];
    loop {
        let n = file.read(&mut buf).map_err(|e| map_io_err(&e))?;
        if n == 0 {
            break;
        }
        total_read = total_read.saturating_add(n as u64);
        if total_read > max_binary_bytes {
            return Err(CodeCollabV3ErrorCode::Stale);
        }
        hasher.update(&buf[..n]);
    }
    verify_file_identity_unchanged(file, absolute, before_id, total_read)?;
    Ok(format!("sha256:{}", hex::encode(hasher.finalize())))
}

fn verify_file_identity_unchanged(
    file: &fs::File,
    absolute: &Path,
    expected: &CodeCollabV3FileIdentity,
    expected_read_total: u64,
) -> Result<(), CodeCollabV3ErrorCode> {
    if expected_read_total != expected.size {
        return Err(CodeCollabV3ErrorCode::Stale);
    }
    let after_fmeta = file.metadata().map_err(|_| CodeCollabV3ErrorCode::Stale)?;
    if file_identity_from_meta(&after_fmeta) != *expected {
        return Err(CodeCollabV3ErrorCode::Stale);
    }
    let after_path_meta =
        fs::symlink_metadata(absolute).map_err(|_| CodeCollabV3ErrorCode::Stale)?;
    if !after_path_meta.file_type().is_file()
        || file_identity_from_meta(&after_path_meta) != *expected
    {
        return Err(CodeCollabV3ErrorCode::Stale);
    }
    Ok(())
}

/// True bounded range read `[offset, offset + length)` with before/after identity verification.
pub(crate) fn v3_read_file_range(
    root: &Path,
    rel_path: &str,
    expected_identity: &CodeCollabV3FileIdentity,
    offset: u64,
    length: usize,
) -> Result<Vec<u8>, CodeCollabV3ErrorCode> {
    let (canonical_root, absolute, _) = resolve_v3_contained_file(root, rel_path)?;
    let link_meta = fs::symlink_metadata(&absolute).map_err(|_| CodeCollabV3ErrorCode::Stale)?;
    if link_meta.file_type().is_symlink() {
        return Err(CodeCollabV3ErrorCode::PermissionDenied);
    }
    if !link_meta.file_type().is_file() || file_identity_from_meta(&link_meta) != *expected_identity
    {
        return Err(CodeCollabV3ErrorCode::Stale);
    }
    ensure_v3_contained(&canonical_root, &absolute)?;

    if offset > expected_identity.size {
        return Err(CodeCollabV3ErrorCode::RangeOutOfBounds);
    }
    let available = expected_identity.size.saturating_sub(offset);
    let to_read = usize::try_from(available.min(length as u64)).unwrap_or(0);
    if to_read == 0 {
        return Ok(Vec::new());
    }

    let mut file = fs::File::open(&absolute).map_err(|e| map_io_err(&e))?;
    let fmeta = file.metadata().map_err(|_| CodeCollabV3ErrorCode::Stale)?;
    if file_identity_from_meta(&fmeta) != *expected_identity {
        return Err(CodeCollabV3ErrorCode::Stale);
    }

    file.seek(SeekFrom::Start(offset))
        .map_err(|_| CodeCollabV3ErrorCode::Stale)?;
    let mut buf = vec![0u8; to_read];
    file.read_exact(&mut buf)
        .map_err(|_| CodeCollabV3ErrorCode::Stale)?;

    verify_file_identity_unchanged(&file, &absolute, expected_identity, expected_identity.size)?;
    Ok(buf)
}

/// Encodes one raw block (`<= 64 KiB`) independently using `raw` or single-member `gzip`.
pub(crate) fn v3_encode_block(
    raw: &[u8],
    allow_gzip: bool,
) -> Result<CodeCollabV3EncodedBlock, CodeCollabV3ErrorCode> {
    if raw.len() > CODE_COLLAB_V3_MAX_BLOCK_RAW_BYTES {
        return Err(CodeCollabV3ErrorCode::InvalidRequest);
    }
    let block_digest = sha256_digest(raw);
    if allow_gzip
        && !raw.is_empty()
        && let Ok(compressed) = gzip_bytes(raw)
        && !compressed.is_empty()
        && compressed.len() < raw.len()
        && compressed.len() <= CODE_COLLAB_V3_MAX_BLOCK_RAW_BYTES
    {
        return Ok(CodeCollabV3EncodedBlock {
            raw_length: raw.len(),
            encoding: CodeCollabV3BlockEncoding::Gzip,
            encoded_length: compressed.len(),
            block_digest,
            data_base64: BASE64_STANDARD.encode(&compressed),
        });
    }
    Ok(CodeCollabV3EncodedBlock {
        raw_length: raw.len(),
        encoding: CodeCollabV3BlockEncoding::Raw,
        encoded_length: raw.len(),
        block_digest,
        data_base64: BASE64_STANDARD.encode(raw),
    })
}

/// Bounded scanning step for `locateLine`: counts CR, LF, and CRLF (including cross-chunk CRLF)
/// as a single newline each; ignores U+2028 and U+2029.
#[allow(clippy::too_many_arguments)]
pub(crate) fn v3_locate_line_step(
    root: &Path,
    rel_path: &str,
    expected_identity: &CodeCollabV3FileIdentity,
    target_line: u64,
    start_offset: u64,
    start_line: u64,
    mut prev_was_cr: bool,
    max_scan_bytes: usize,
) -> Result<CodeCollabV3LocateStepResult, CodeCollabV3ErrorCode> {
    if target_line == 0 {
        return Err(CodeCollabV3ErrorCode::InvalidRequest);
    }
    let (canonical_root, absolute, _) = resolve_v3_contained_file(root, rel_path)?;
    let link_meta = fs::symlink_metadata(&absolute).map_err(|_| CodeCollabV3ErrorCode::Stale)?;
    if link_meta.file_type().is_symlink() {
        return Err(CodeCollabV3ErrorCode::PermissionDenied);
    }
    if !link_meta.file_type().is_file() || file_identity_from_meta(&link_meta) != *expected_identity
    {
        return Err(CodeCollabV3ErrorCode::Stale);
    }
    ensure_v3_contained(&canonical_root, &absolute)?;

    if target_line == 1 {
        return Ok(CodeCollabV3LocateStepResult::Found {
            line: 1,
            offset: 0,
            checkpoints: Vec::new(),
        });
    }
    if start_line >= target_line {
        return Ok(CodeCollabV3LocateStepResult::Found {
            line: start_line,
            offset: start_offset,
            checkpoints: Vec::new(),
        });
    }

    let mut file = fs::File::open(&absolute).map_err(|e| map_io_err(&e))?;
    let fmeta = file.metadata().map_err(|_| CodeCollabV3ErrorCode::Stale)?;
    if file_identity_from_meta(&fmeta) != *expected_identity {
        return Err(CodeCollabV3ErrorCode::Stale);
    }
    file.seek(SeekFrom::Start(start_offset))
        .map_err(|_| CodeCollabV3ErrorCode::Stale)?;

    let mut current_offset = start_offset;
    let mut current_line = start_line;
    let mut remaining = max_scan_bytes.max(1);
    let mut buf = vec![0u8; STREAM_CHUNK_BYTES.min(remaining)];
    let mut checkpoints = Vec::new();

    while remaining > 0 {
        let to_read = buf.len().min(remaining);
        let n = file
            .read(&mut buf[..to_read])
            .map_err(|_| CodeCollabV3ErrorCode::Stale)?;
        if n == 0 {
            if prev_was_cr {
                // Trailing standalone CR at EOF starts an empty final line at EOF.
                current_line += 1;
                if current_line == target_line {
                    verify_file_identity_unchanged(
                        &file,
                        &absolute,
                        expected_identity,
                        expected_identity.size,
                    )?;
                    return Ok(CodeCollabV3LocateStepResult::Found {
                        line: current_line,
                        offset: current_offset,
                        checkpoints,
                    });
                }
            }
            verify_file_identity_unchanged(
                &file,
                &absolute,
                expected_identity,
                expected_identity.size,
            )?;
            return Ok(CodeCollabV3LocateStepResult::OutOfRange);
        }

        for (i, &b) in buf[..n].iter().enumerate() {
            let pos = current_offset + i as u64;
            if prev_was_cr {
                prev_was_cr = false;
                if b == b'\n' {
                    // CRLF pair: line starts immediately after `\n`.
                    current_line += 1;
                    let line_start = pos + 1;
                    if current_line.is_multiple_of(LOCATE_CHECKPOINT_INTERVAL_LINES) {
                        checkpoints.push((current_line, line_start));
                    }
                    if current_line == target_line {
                        verify_file_identity_unchanged(
                            &file,
                            &absolute,
                            expected_identity,
                            expected_identity.size,
                        )?;
                        return Ok(CodeCollabV3LocateStepResult::Found {
                            line: current_line,
                            offset: line_start,
                            checkpoints,
                        });
                    }
                    continue;
                } else {
                    // Previous byte was a standalone CR: new line started at `pos`.
                    current_line += 1;
                    let line_start = pos;
                    if current_line.is_multiple_of(LOCATE_CHECKPOINT_INTERVAL_LINES) {
                        checkpoints.push((current_line, line_start));
                    }
                    if current_line == target_line {
                        verify_file_identity_unchanged(
                            &file,
                            &absolute,
                            expected_identity,
                            expected_identity.size,
                        )?;
                        return Ok(CodeCollabV3LocateStepResult::Found {
                            line: current_line,
                            offset: line_start,
                            checkpoints,
                        });
                    }
                    // Fall through to inspect `b` on this new line.
                }
            }

            if b == b'\r' {
                prev_was_cr = true;
            } else if b == b'\n' {
                current_line += 1;
                let line_start = pos + 1;
                if current_line.is_multiple_of(LOCATE_CHECKPOINT_INTERVAL_LINES) {
                    checkpoints.push((current_line, line_start));
                }
                if current_line == target_line {
                    verify_file_identity_unchanged(
                        &file,
                        &absolute,
                        expected_identity,
                        expected_identity.size,
                    )?;
                    return Ok(CodeCollabV3LocateStepResult::Found {
                        line: current_line,
                        offset: line_start,
                        checkpoints,
                    });
                }
            }
        }

        current_offset += n as u64;
        remaining -= n;
    }

    verify_file_identity_unchanged(&file, &absolute, expected_identity, expected_identity.size)?;
    if current_offset >= expected_identity.size {
        if prev_was_cr {
            current_line += 1;
            if current_line == target_line {
                return Ok(CodeCollabV3LocateStepResult::Found {
                    line: current_line,
                    offset: current_offset,
                    checkpoints,
                });
            }
        }
        return Ok(CodeCollabV3LocateStepResult::OutOfRange);
    }

    Ok(CodeCollabV3LocateStepResult::Continue {
        next_offset: current_offset,
        next_line: current_line,
        prev_was_cr,
        checkpoints,
    })
}

// --- Durable SQLite Save Ledger ---

fn ledger_state_to_str(state: CodeCollabV3SaveLedgerState) -> &'static str {
    match state {
        CodeCollabV3SaveLedgerState::Committing => "committing",
        CodeCollabV3SaveLedgerState::Ok => "ok",
        CodeCollabV3SaveLedgerState::Conflict => "conflict",
        CodeCollabV3SaveLedgerState::Aborted => "aborted",
        CodeCollabV3SaveLedgerState::Unknown => "unknown",
    }
}

fn ledger_state_from_str(raw: &str) -> CodeCollabV3SaveLedgerState {
    match raw {
        "committing" => CodeCollabV3SaveLedgerState::Committing,
        "ok" => CodeCollabV3SaveLedgerState::Ok,
        "conflict" => CodeCollabV3SaveLedgerState::Conflict,
        "aborted" => CodeCollabV3SaveLedgerState::Aborted,
        _ => CodeCollabV3SaveLedgerState::Unknown,
    }
}

fn open_save_ledger_init(ledger_path: &Path) -> Result<Connection, CodeCollabV3ErrorCode> {
    if let Some(parent) = ledger_path.parent() {
        fs::create_dir_all(parent).map_err(|_| CodeCollabV3ErrorCode::Unavailable)?;
    }
    let conn = Connection::open(ledger_path).map_err(|_| CodeCollabV3ErrorCode::Unavailable)?;
    conn.busy_timeout(Duration::from_secs(5))
        .map_err(|_| CodeCollabV3ErrorCode::Unavailable)?;
    conn.execute_batch(
        "PRAGMA journal_mode = WAL;
         PRAGMA synchronous = FULL;
         CREATE TABLE IF NOT EXISTS code_collab_v3_saves (
             save_id TEXT PRIMARY KEY,
             host_instance TEXT NOT NULL,
             principal_key TEXT NOT NULL,
             workspace_id TEXT NOT NULL,
             session_id TEXT NOT NULL,
             owner_session_id TEXT NOT NULL,
             root_id TEXT NOT NULL,
             resolved_root TEXT NOT NULL,
             rel_path TEXT NOT NULL,
             upload_id TEXT,
             intent_hash TEXT NOT NULL,
             base_version TEXT NOT NULL,
             base_digest TEXT NOT NULL,
             new_digest TEXT NOT NULL,
             raw_bytes INTEGER NOT NULL,
             state TEXT NOT NULL,
             receipt_json TEXT,
             created_at_ms INTEGER NOT NULL,
             updated_at_ms INTEGER NOT NULL,
             expires_at_ms INTEGER NOT NULL
         );
         CREATE INDEX IF NOT EXISTS idx_ccv3_saves_expires ON code_collab_v3_saves (expires_at_ms);",
    )
    .map_err(|_| CodeCollabV3ErrorCode::Unavailable)?;
    Ok(conn)
}

fn open_save_ledger_readonly(ledger_path: &Path) -> Result<Connection, CodeCollabV3ErrorCode> {
    if !ledger_path.is_file() {
        return Err(CodeCollabV3ErrorCode::Unavailable);
    }
    let conn = Connection::open_with_flags(
        ledger_path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|_| CodeCollabV3ErrorCode::Unavailable)?;
    conn.busy_timeout(Duration::from_secs(5))
        .map_err(|_| CodeCollabV3ErrorCode::Unavailable)?;
    Ok(conn)
}

fn open_save_ledger_rw_existing(ledger_path: &Path) -> Result<Connection, CodeCollabV3ErrorCode> {
    if !ledger_path.is_file() {
        return Err(CodeCollabV3ErrorCode::Unavailable);
    }
    let conn = Connection::open_with_flags(
        ledger_path,
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|_| CodeCollabV3ErrorCode::Unavailable)?;
    conn.busy_timeout(Duration::from_secs(5))
        .map_err(|_| CodeCollabV3ErrorCode::Unavailable)?;
    conn.execute_batch("PRAGMA synchronous = FULL;")
        .map_err(|_| CodeCollabV3ErrorCode::Unavailable)?;
    Ok(conn)
}

fn query_ledger_row(
    conn: &Connection,
    save_id: &str,
) -> Result<Option<CodeCollabV3SaveLedgerRecord>, CodeCollabV3ErrorCode> {
    conn.query_row(
        "SELECT save_id, host_instance, principal_key, workspace_id, session_id,
                owner_session_id, root_id, resolved_root, rel_path, upload_id,
                intent_hash, base_version, base_digest, new_digest, raw_bytes,
                state, receipt_json, created_at_ms, updated_at_ms, expires_at_ms
         FROM code_collab_v3_saves
         WHERE save_id = ?1",
        params![save_id],
        |row| {
            let state_raw: String = row.get(15)?;
            Ok(CodeCollabV3SaveLedgerRecord {
                save_id: row.get(0)?,
                host_instance: row.get(1)?,
                principal_key: row.get(2)?,
                workspace_id: row.get(3)?,
                session_id: row.get(4)?,
                owner_session_id: row.get(5)?,
                root_id: row.get(6)?,
                resolved_root: row.get(7)?,
                rel_path: row.get(8)?,
                upload_id: row.get(9)?,
                intent_hash: row.get(10)?,
                base_version: row.get(11)?,
                base_digest: row.get(12)?,
                new_digest: row.get(13)?,
                raw_bytes: u64::try_from(row.get::<_, i64>(14)?).unwrap_or(0),
                state: ledger_state_from_str(&state_raw),
                receipt_json: row.get(16)?,
                created_at_ms: row.get(17)?,
                updated_at_ms: row.get(18)?,
                expires_at_ms: row.get(19)?,
            })
        },
    )
    .optional()
    .map_err(|_| CodeCollabV3ErrorCode::Unavailable)
}

pub(crate) fn v3_save_ledger_init(ledger_path: &Path) -> bool {
    open_save_ledger_init(ledger_path).is_ok()
}

pub(crate) fn v3_save_ledger_probe(ledger_path: &Path) -> bool {
    let Ok(conn) = open_save_ledger_readonly(ledger_path) else {
        return false;
    };
    conn.query_row(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'code_collab_v3_saves'",
        [],
        |row| row.get::<_, i64>(0),
    )
    .optional()
    .is_ok_and(|v| v == Some(1))
}

pub(crate) fn v3_save_ledger_get(
    ledger_path: &Path,
    save_id: &str,
) -> Result<Option<CodeCollabV3SaveLedgerRecord>, CodeCollabV3ErrorCode> {
    let conn = open_save_ledger_readonly(ledger_path)?;
    query_ledger_row(&conn, save_id)
}

pub(crate) fn v3_save_ledger_claim(
    ledger_path: &Path,
    record: &CodeCollabV3SaveLedgerRecord,
    now_ms: i64,
) -> Result<CodeCollabV3SaveClaimOutcome, CodeCollabV3ErrorCode> {
    let mut conn = open_save_ledger_rw_existing(ledger_path)?;
    let tx = conn
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(|_| CodeCollabV3ErrorCode::Unavailable)?;

    if let Some(existing) = query_ledger_row(&tx, &record.save_id)? {
        return Ok(CodeCollabV3SaveClaimOutcome::AlreadyExists(Box::new(
            existing,
        )));
    }

    // Bounded pruning: when table grows past cap, prune old expired non-committing rows.
    let count: i64 = tx
        .query_row("SELECT COUNT(*) FROM code_collab_v3_saves", [], |r| {
            r.get(0)
        })
        .unwrap_or(0);
    if count >= MAX_LEDGER_ROWS_BEFORE_PRUNE {
        let cutoff = now_ms.saturating_sub(LEDGER_PRUNE_GRACE_MS);
        let _pruned = tx.execute(
            "DELETE FROM code_collab_v3_saves
             WHERE save_id IN (
                 SELECT save_id FROM code_collab_v3_saves
                 WHERE state != 'committing' AND expires_at_ms <= ?1
                 ORDER BY expires_at_ms ASC
                 LIMIT 512
             )",
            params![cutoff],
        );
    }

    tx.execute(
        "INSERT INTO code_collab_v3_saves (
             save_id, host_instance, principal_key, workspace_id, session_id,
             owner_session_id, root_id, resolved_root, rel_path, upload_id,
             intent_hash, base_version, base_digest, new_digest, raw_bytes,
             state, receipt_json, created_at_ms, updated_at_ms, expires_at_ms
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20)",
        params![
            record.save_id,
            record.host_instance,
            record.principal_key,
            record.workspace_id,
            record.session_id,
            record.owner_session_id,
            record.root_id,
            record.resolved_root,
            record.rel_path,
            record.upload_id,
            record.intent_hash,
            record.base_version,
            record.base_digest,
            record.new_digest,
            i64::try_from(record.raw_bytes).unwrap_or(i64::MAX),
            ledger_state_to_str(record.state),
            record.receipt_json,
            record.created_at_ms,
            record.updated_at_ms,
            record.expires_at_ms,
        ],
    )
    .map_err(|_| CodeCollabV3ErrorCode::Unavailable)?;
    tx.commit()
        .map_err(|_| CodeCollabV3ErrorCode::Unavailable)?;
    Ok(CodeCollabV3SaveClaimOutcome::Claimed)
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn v3_save_ledger_finalize(
    ledger_path: &Path,
    save_id: &str,
    expected_host_instance: &str,
    expected_intent_hash: &str,
    new_state: CodeCollabV3SaveLedgerState,
    receipt_json: Option<&str>,
    updated_at_ms: i64,
) -> Result<bool, CodeCollabV3ErrorCode> {
    let conn = open_save_ledger_rw_existing(ledger_path)?;
    let changed = conn
        .execute(
            "UPDATE code_collab_v3_saves
             SET state = ?1, receipt_json = ?2, updated_at_ms = ?3
             WHERE save_id = ?4
               AND state = 'committing'
               AND host_instance = ?5
               AND intent_hash = ?6",
            params![
                ledger_state_to_str(new_state),
                receipt_json,
                updated_at_ms,
                save_id,
                expected_host_instance,
                expected_intent_hash,
            ],
        )
        .map_err(|_| CodeCollabV3ErrorCode::Unavailable)?;
    Ok(changed == 1)
}

// --- Locked, conditional, durable atomic replacement ---

fn validate_save_text_bytes(
    bytes: &[u8],
    new_digest: &str,
    format: Option<&CodeCollabTextFormat>,
) -> Result<(), CodeCollabV3ErrorCode> {
    if bytes.len() as u64 > CODE_COLLAB_V3_MAX_TEXT_BYTES {
        return Err(CodeCollabV3ErrorCode::TooLarge);
    }
    if bytes.contains(&0) {
        return Err(CodeCollabV3ErrorCode::UnsupportedBinary);
    }
    let text = std::str::from_utf8(bytes).map_err(|_| CodeCollabV3ErrorCode::InvalidEncoding)?;
    if let Some(fmt) = format {
        if fmt.encoding != "utf8" {
            return Err(CodeCollabV3ErrorCode::InvalidRequest);
        }
        let has_bom = bytes.starts_with(&[0xEF, 0xBB, 0xBF]);
        if let Some(expected_bom) = fmt.bom
            && expected_bom != has_bom
        {
            return Err(CodeCollabV3ErrorCode::InvalidEncoding);
        }
        if let Some(expected_eol) = fmt.eol.as_deref() {
            let actual_eol = detect_eol(text);
            if actual_eol != "unknown" && expected_eol != "unknown" && expected_eol != actual_eol {
                return Err(CodeCollabV3ErrorCode::InvalidEncoding);
            }
        }
    }
    if sha256_digest(bytes) != new_digest {
        return Err(CodeCollabV3ErrorCode::DigestMismatch);
    }
    Ok(())
}

fn inspect_conflict_disk_state(
    root: &Path,
    rel_path: &str,
    absolute: &Path,
) -> (
    Option<String>,
    CodeCollabV3DiskState,
    Option<CodeCollabV3FileInspection>,
) {
    match v3_inspect_file(
        root,
        rel_path,
        true,
        CODE_COLLAB_V3_MAX_BINARY_PREVIEW_BYTES,
    ) {
        Ok(inspection) => match inspection.kind {
            CodeCollabV3FileKind::Text => (
                inspection.digest.clone(),
                CodeCollabV3DiskState::ReadableText,
                Some(inspection),
            ),
            CodeCollabV3FileKind::Binary => {
                (inspection.digest, CodeCollabV3DiskState::Binary, None)
            }
        },
        Err(CodeCollabV3ErrorCode::FileNotFound) => (None, CodeCollabV3DiskState::Deleted, None),
        Err(CodeCollabV3ErrorCode::TooLarge) => {
            // Stream digest only if safely readable within a reasonable bound; never return diskRef.
            let digest = stream_bounded_conflict_digest(absolute);
            (digest, CodeCollabV3DiskState::TooLarge, None)
        }
        Err(CodeCollabV3ErrorCode::InvalidEncoding) => {
            let digest = stream_bounded_conflict_digest(absolute);
            (digest, CodeCollabV3DiskState::InvalidEncoding, None)
        }
        Err(CodeCollabV3ErrorCode::PathConflict) => {
            (None, CodeCollabV3DiskState::PathConflict, None)
        }
        Err(_) => (None, CodeCollabV3DiskState::Unavailable, None),
    }
}

fn stream_bounded_conflict_digest(absolute: &Path) -> Option<String> {
    let mut file = fs::File::open(absolute).ok()?;
    let meta = file.metadata().ok()?;
    // Avoid unbounded hashing of huge files during conflict reporting (cap at 64 MiB).
    if !meta.is_file() || meta.len() > 64 * 1024 * 1024 {
        return None;
    }
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; STREAM_CHUNK_BYTES];
    loop {
        let n = file.read(&mut buf).ok()?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Some(format!("sha256:{}", hex::encode(hasher.finalize())))
}

#[cfg(unix)]
fn sync_parent_dir(parent: &Path) -> io::Result<()> {
    let dir = fs::File::open(parent)?;
    dir.sync_all()
}

#[cfg(not(unix))]
fn sync_parent_dir(_parent: &Path) -> io::Result<()> {
    Ok(())
}

/// Ensures no parent directory component between `canonical_root` and `absolute` is a symlink,
/// preventing directory-symlink replacement from redirecting temp creation or rename outside root.
fn ensure_parent_chain_no_symlinks(
    canonical_root: &Path,
    absolute: &Path,
) -> Result<(), CodeCollabV3ErrorCode> {
    let rel = absolute
        .strip_prefix(canonical_root)
        .map_err(|_| CodeCollabV3ErrorCode::PermissionDenied)?;
    let mut cur = canonical_root.to_path_buf();
    let components: Vec<_> = rel.components().collect();
    if components.is_empty() {
        return Err(CodeCollabV3ErrorCode::InvalidRequest);
    }
    for comp in &components[..components.len() - 1] {
        cur.push(comp);
        let meta = fs::symlink_metadata(&cur).map_err(|e| map_io_err(&e))?;
        if meta.file_type().is_symlink() || !meta.file_type().is_dir() {
            return Err(CodeCollabV3ErrorCode::PermissionDenied);
        }
    }
    ensure_v3_contained(canonical_root, &cur)
}

/// RAII guard for a temp file owned exclusively by this save operation (created via `create_new`).
/// Guarantees we NEVER remove a pre-existing file if `create_new` failed.
struct OwnedTempFile {
    path: PathBuf,
    file: fs::File,
    armed: bool,
}

impl OwnedTempFile {
    fn create_private(path: PathBuf) -> io::Result<Self> {
        let mut opts = fs::OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt as _;
            opts.mode(0o600);
        }
        let file = opts.open(&path)?;
        Ok(Self {
            path,
            file,
            armed: true,
        })
    }

    fn path(&self) -> &Path {
        &self.path
    }

    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for OwnedTempFile {
    fn drop(&mut self) {
        if self.armed
            && let Ok(current) = fs::symlink_metadata(&self.path)
            && current.is_file()
            && let Ok(created) = self.file.metadata()
            && file_identity_from_meta(&current) == file_identity_from_meta(&created)
        {
            fs::remove_file(&self.path).log_warn_if_err("code_collab_v3.save.remove_temp");
        }
    }
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn v3_save_replace_file(
    root: &Path,
    rel_path: &str,
    base_version: &str,
    base_digest: &str,
    new_digest: &str,
    format: Option<&CodeCollabTextFormat>,
    bytes: &[u8],
    temp_nonce: &str,
    ledger_path: &Path,
    committing_record: &CodeCollabV3SaveLedgerRecord,
    now_ms: i64,
    fault_mode: CodeCollabV3SaveFaultMode,
    reverify_write_access: &(dyn Fn() -> Result<(), CodeCollabV3ErrorCode> + Sync),
) -> CodeCollabV3SaveWriteOutcome {
    if let Err(code) = validate_save_text_bytes(bytes, new_digest, format) {
        return CodeCollabV3SaveWriteOutcome::Error(code);
    }

    let _save_guard = SAVE_LOCK.lock();

    // Re-verify write authorization inside the physical path lock.
    if let Err(code) = reverify_write_access() {
        return CodeCollabV3SaveWriteOutcome::Error(code);
    }

    let (canonical_root, absolute, _workspace_path) =
        match resolve_v3_contained_file(root, rel_path) {
            Ok(v) => v,
            Err(CodeCollabV3ErrorCode::PathConflict) => {
                return CodeCollabV3SaveWriteOutcome::Conflict {
                    reason: CodeCollabSaveConflictReason::PathConflict,
                    disk_digest: None,
                    disk_state: CodeCollabV3DiskState::PathConflict,
                    disk_inspection: None,
                };
            }
            Err(code) => return CodeCollabV3SaveWriteOutcome::Error(code),
        };
    if let Err(code) = ensure_parent_chain_no_symlinks(&canonical_root, &absolute) {
        return CodeCollabV3SaveWriteOutcome::Error(code);
    }

    let link_meta = match fs::symlink_metadata(&absolute) {
        Ok(m) => m,
        Err(err)
            if matches!(
                err.kind(),
                io::ErrorKind::NotFound | io::ErrorKind::NotADirectory
            ) =>
        {
            return CodeCollabV3SaveWriteOutcome::Conflict {
                reason: CodeCollabSaveConflictReason::FileDeleted,
                disk_digest: None,
                disk_state: CodeCollabV3DiskState::Deleted,
                disk_inspection: None,
            };
        }
        Err(err) => return CodeCollabV3SaveWriteOutcome::Error(map_io_err(&err)),
    };
    if !link_meta.file_type().is_file() {
        return CodeCollabV3SaveWriteOutcome::Conflict {
            reason: CodeCollabSaveConflictReason::PathChanged,
            disk_digest: None,
            disk_state: CodeCollabV3DiskState::NotRegularFile,
            disk_inspection: None,
        };
    }
    if let Err(code) = ensure_v3_contained(&canonical_root, &absolute) {
        return CodeCollabV3SaveWriteOutcome::Error(code);
    }

    // Re-check disk version and raw SHA-256 inside the physical path lock.
    let checked_identity = file_identity_from_meta(&link_meta);
    let (disk_digest, disk_state, disk_inspection) =
        inspect_conflict_disk_state(root, rel_path, &absolute);
    let current_version = disk_inspection
        .as_ref()
        .map(|i| i.version.clone())
        .unwrap_or_else(|| checked_identity.version_token());

    if disk_digest.as_deref() != Some(base_digest) {
        return CodeCollabV3SaveWriteOutcome::Conflict {
            reason: CodeCollabSaveConflictReason::DigestMismatch,
            disk_digest,
            disk_state,
            disk_inspection,
        };
    }
    if disk_inspection.is_none() || current_version != base_version {
        return CodeCollabV3SaveWriteOutcome::Conflict {
            reason: CodeCollabSaveConflictReason::PathChanged,
            disk_digest,
            disk_state,
            disk_inspection,
        };
    }

    let Some(parent) = absolute.parent() else {
        return CodeCollabV3SaveWriteOutcome::Error(CodeCollabV3ErrorCode::InvalidRequest);
    };
    let permissions = link_meta.permissions();
    // A writable parent directory alone must not authorize replacing the file.
    if permissions.readonly() {
        return CodeCollabV3SaveWriteOutcome::Error(CodeCollabV3ErrorCode::PermissionDenied);
    }
    let writable = match fs::OpenOptions::new().write(true).open(&absolute) {
        Ok(file) => file,
        Err(err) => return CodeCollabV3SaveWriteOutcome::Error(map_io_err(&err)),
    };
    if !matches!(writable.metadata(), Ok(ref m) if file_identity_from_meta(m) == checked_identity) {
        return CodeCollabV3SaveWriteOutcome::Error(CodeCollabV3ErrorCode::Stale);
    }
    drop(writable);
    let tmp_path = parent.join(format!(".lody-v3-save-{temp_nonce}"));

    // Create private (0600 on Unix) temp file; OwnedTempFile only cleans up if create_new succeeds.
    let mut owned_tmp = match OwnedTempFile::create_private(tmp_path) {
        Ok(pair) => pair,
        Err(err) => return CodeCollabV3SaveWriteOutcome::Error(map_io_err(&err)),
    };

    let temp_written = (|| -> io::Result<()> {
        owned_tmp.file.write_all(bytes)?;
        if fault_mode == CodeCollabV3SaveFaultMode::FailTempSync {
            return Err(io::Error::other("injected temp sync failure"));
        }
        #[cfg(unix)]
        let permissions = {
            use std::os::unix::fs::PermissionsExt;
            fs::Permissions::from_mode(permissions.mode() & 0o777)
        };
        owned_tmp.file.set_permissions(permissions)?;
        owned_tmp.file.sync_all()
    })();
    if let Err(err) = temp_written {
        return CodeCollabV3SaveWriteOutcome::Error(map_io_err(&err));
    }

    // Final pre-rename verification inside SAVE_LOCK: write auth, real root, parent chain, target identity.
    if let Err(code) = reverify_write_access() {
        return CodeCollabV3SaveWriteOutcome::Error(code);
    }
    match canonicalize_workspace_root(root) {
        Ok(live_root) if live_root == canonical_root => {}
        _ => return CodeCollabV3SaveWriteOutcome::Error(CodeCollabV3ErrorCode::Stale),
    }
    if let Err(code) = ensure_parent_chain_no_symlinks(&canonical_root, &absolute) {
        return CodeCollabV3SaveWriteOutcome::Error(code);
    }
    match fs::symlink_metadata(&absolute) {
        Ok(live_meta)
            if live_meta.file_type().is_file()
                && file_identity_from_meta(&live_meta) == checked_identity => {}
        _ => {
            let (d_digest, d_state, d_insp) =
                inspect_conflict_disk_state(root, rel_path, &absolute);
            return CodeCollabV3SaveWriteOutcome::Conflict {
                reason: CodeCollabSaveConflictReason::PathChanged,
                disk_digest: d_digest,
                disk_state: d_state,
                disk_inspection: d_insp,
            };
        }
    }

    // Atomically claim protected save intent & `committing` state BEFORE irreversible rename.
    match v3_save_ledger_claim(ledger_path, committing_record, now_ms) {
        Ok(CodeCollabV3SaveClaimOutcome::Claimed) => {}
        Ok(CodeCollabV3SaveClaimOutcome::AlreadyExists(existing)) => {
            return CodeCollabV3SaveWriteOutcome::AlreadyClaimed(existing);
        }
        Err(code) => return CodeCollabV3SaveWriteOutcome::Error(code),
    }

    // The durable claim can block on SQLite. Recheck after it and before replacing any file.
    let replace = || -> Result<(), CodeCollabV3ErrorCode> {
        reverify_write_access()?;
        if canonicalize_workspace_root(root).ok().as_ref() != Some(&canonical_root) {
            return Err(CodeCollabV3ErrorCode::Stale);
        }
        ensure_parent_chain_no_symlinks(&canonical_root, &absolute)?;
        let live = fs::symlink_metadata(&absolute).map_err(|err| map_io_err(&err))?;
        let staged = fs::symlink_metadata(owned_tmp.path()).map_err(|err| map_io_err(&err))?;
        let written = owned_tmp.file.metadata().map_err(|err| map_io_err(&err))?;
        if !live.is_file()
            || live.permissions() != link_meta.permissions()
            || file_identity_from_meta(&live) != checked_identity
            || !staged.is_file()
            || file_identity_from_meta(&staged) != file_identity_from_meta(&written)
        {
            return Err(CodeCollabV3ErrorCode::Stale);
        }
        fs::rename(owned_tmp.path(), &absolute).map_err(|err| map_io_err(&err))
    };
    if let Err(code) = replace() {
        let _best_effort = v3_save_ledger_finalize(
            ledger_path,
            &committing_record.save_id,
            &committing_record.host_instance,
            &committing_record.intent_hash,
            CodeCollabV3SaveLedgerState::Unknown,
            None,
            now_ms,
        );
        return CodeCollabV3SaveWriteOutcome::Error(code);
    }
    owned_tmp.disarm();

    // Post-rename parent directory sync: failure enters immutable `unknown` (never retroactively confirm).
    let dir_sync_res = if fault_mode == CodeCollabV3SaveFaultMode::FailDirSyncAfterRename {
        Err(io::Error::other("injected dir sync failure"))
    } else {
        sync_parent_dir(parent)
    };
    if dir_sync_res.is_err() {
        let _best_effort = v3_save_ledger_finalize(
            ledger_path,
            &committing_record.save_id,
            &committing_record.host_instance,
            &committing_record.intent_hash,
            CodeCollabV3SaveLedgerState::Unknown,
            None,
            now_ms,
        );
        return CodeCollabV3SaveWriteOutcome::UnknownAfterRename;
    }

    let new_meta = match fs::symlink_metadata(&absolute) {
        Ok(m)
            if m.is_file()
                && owned_tmp.file.metadata().is_ok_and(|saved| {
                    file_identity_from_meta(&saved) == file_identity_from_meta(&m)
                }) =>
        {
            m
        }
        _ => {
            let _best_effort = v3_save_ledger_finalize(
                ledger_path,
                &committing_record.save_id,
                &committing_record.host_instance,
                &committing_record.intent_hash,
                CodeCollabV3SaveLedgerState::Unknown,
                None,
                now_ms,
            );
            return CodeCollabV3SaveWriteOutcome::UnknownAfterRename;
        }
    };
    let new_version = file_identity_from_meta(&new_meta).version_token();

    if fault_mode == CodeCollabV3SaveFaultMode::FailReceiptWriteAfterRename {
        // Simulate crash/failure writing terminal receipt while `committing` remains in ledger.
        return CodeCollabV3SaveWriteOutcome::UnknownAfterRename;
    }

    CodeCollabV3SaveWriteOutcome::Committed {
        version: new_version,
        digest: new_digest.to_string(),
        raw_bytes: bytes.len() as u64,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn owned_temp_file_does_not_delete_preexisting_file_on_create_new_collision() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("doc.txt");
        let base = b"base\n";
        fs::write(&target, base).unwrap();

        let ledger_path = dir.path().join("ledger.sqlite");
        assert!(v3_save_ledger_init(&ledger_path));

        let insp = v3_inspect_file(
            dir.path(),
            "doc.txt",
            true,
            CODE_COLLAB_V3_MAX_BINARY_PREVIEW_BYTES,
        )
        .unwrap();
        let nonce = "fixedcollisionnonce";
        let pre_existing_tmp = dir.path().join(format!(".lody-v3-save-{nonce}"));
        fs::write(&pre_existing_tmp, b"someone-elses-file").unwrap();

        let next = b"updated\n";
        let new_digest = sha256_digest(next);
        let rec = CodeCollabV3SaveLedgerRecord {
            save_id: "88888888888888888888888888888888".to_string(),
            host_instance: "0123456789abcdef0123456789abcdef".to_string(),
            principal_key: "local".to_string(),
            workspace_id: "ws".to_string(),
            session_id: "s1".to_string(),
            owner_session_id: "s1".to_string(),
            root_id: "main".to_string(),
            resolved_root: dir
                .path()
                .canonicalize()
                .unwrap()
                .to_string_lossy()
                .into_owned(),
            rel_path: "doc.txt".to_string(),
            upload_id: None,
            intent_hash: "intent-1".to_string(),
            base_version: insp.version.clone(),
            base_digest: insp.digest.clone().unwrap(),
            new_digest: new_digest.clone(),
            raw_bytes: next.len() as u64,
            state: CodeCollabV3SaveLedgerState::Committing,
            receipt_json: None,
            created_at_ms: 1,
            updated_at_ms: 1,
            expires_at_ms: 100_000,
        };

        let out = v3_save_replace_file(
            dir.path(),
            "doc.txt",
            &insp.version,
            insp.digest.as_deref().unwrap(),
            &new_digest,
            None,
            next,
            nonce,
            &ledger_path,
            &rec,
            1,
            CodeCollabV3SaveFaultMode::None,
            &|| Ok(()),
        );
        assert!(matches!(out, CodeCollabV3SaveWriteOutcome::Error(_)));
        assert_eq!(
            fs::read(&pre_existing_tmp).unwrap(),
            b"someone-elses-file",
            "failed create_new must never delete a pre-existing file"
        );
        assert_eq!(fs::read(&target).unwrap(), base);
    }

    #[cfg(unix)]
    #[test]
    fn owned_temp_file_is_created_with_private_0600_mode() {
        use std::os::unix::fs::PermissionsExt as _;
        let dir = tempfile::tempdir().unwrap();
        let tmp_path = dir.path().join(".private-check");
        let owned = OwnedTempFile::create_private(tmp_path.clone()).unwrap();
        let mode = fs::metadata(owned.path()).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
        drop(owned);
        assert!(!tmp_path.exists());

        let owned = OwnedTempFile::create_private(tmp_path.clone()).unwrap();
        fs::rename(&tmp_path, dir.path().join("moved")).unwrap();
        fs::write(&tmp_path, b"unrelated").unwrap();
        drop(owned);
        assert_eq!(fs::read(&tmp_path).unwrap(), b"unrelated");
    }

    #[test]
    fn non_utf8_without_nul_is_binary_and_save_still_requires_utf8() {
        let dir = tempfile::tempdir().unwrap();
        // Standard PDF header comment uses high-bit non-UTF-8 bytes without NUL.
        let pdf_bytes = b"%PDF-1.7\n%\xe2\xe3\xcf\xd3\n1 0 obj\n<< /Type /Catalog >>\nendobj\n";
        assert!(!pdf_bytes.contains(&0));
        fs::write(dir.path().join("sample.pdf"), pdf_bytes).unwrap();

        let preview = v3_inspect_file(
            dir.path(),
            "sample.pdf",
            false,
            CODE_COLLAB_V3_MAX_BINARY_PREVIEW_BYTES,
        )
        .unwrap();
        assert_eq!(preview.kind, CodeCollabV3FileKind::Binary);
        assert!(preview.format.is_none());
        assert!(preview.digest.is_none());

        let strict = v3_inspect_file(
            dir.path(),
            "sample.pdf",
            true,
            CODE_COLLAB_V3_MAX_BINARY_PREVIEW_BYTES,
        )
        .unwrap();
        assert_eq!(strict.kind, CodeCollabV3FileKind::Binary);
        assert!(strict.format.is_none());
        assert_eq!(
            strict.digest.as_deref(),
            Some(sha256_digest(pdf_bytes).as_str())
        );

        // Valid ASCII first 8 KiB followed by non-UTF-8 bytes without NUL also classifies as Binary on streaming digest.
        let mut delayed_non_utf8 = vec![b'A'; CODE_COLLAB_BINARY_SNIFF_PREFIX_BYTES + 16];
        delayed_non_utf8[CODE_COLLAB_BINARY_SNIFF_PREFIX_BYTES + 4] = 0xe2;
        delayed_non_utf8[CODE_COLLAB_BINARY_SNIFF_PREFIX_BYTES + 5] = 0xe3;
        delayed_non_utf8[CODE_COLLAB_BINARY_SNIFF_PREFIX_BYTES + 6] = 0xcf;
        delayed_non_utf8[CODE_COLLAB_BINARY_SNIFF_PREFIX_BYTES + 7] = 0xd3;
        fs::write(dir.path().join("delayed.pdf"), &delayed_non_utf8).unwrap();

        let delayed = v3_inspect_file(
            dir.path(),
            "delayed.pdf",
            true,
            CODE_COLLAB_V3_MAX_BINARY_PREVIEW_BYTES,
        )
        .unwrap();
        assert_eq!(delayed.kind, CodeCollabV3FileKind::Binary);
        assert!(delayed.format.is_none());
        assert_eq!(
            delayed.digest.as_deref(),
            Some(sha256_digest(&delayed_non_utf8).as_str())
        );

        // Save validation still strictly rejects invalid UTF-8 with InvalidEncoding.
        let invalid_utf8 = [0xff, 0xfe, 0xfd];
        assert_eq!(
            validate_save_text_bytes(&invalid_utf8, &sha256_digest(&invalid_utf8), None),
            Err(CodeCollabV3ErrorCode::InvalidEncoding)
        );
    }

    #[test]
    fn chunked_binary_limit_allows_over_5_mib_up_to_100_mib_and_rejects_above_100_mib() {
        let dir = tempfile::tempdir().unwrap();
        let six_mib_len = 6 * 1024 * 1024u64;
        let six_mib_path = dir.path().join("clip.mp4");
        {
            let mut f = fs::File::create(&six_mib_path).unwrap();
            f.write_all(b"\x00\x00\x00\x18ftypmp42").unwrap();
            f.seek(SeekFrom::Start(six_mib_len - 8)).unwrap();
            f.write_all(b"END_CLIP").unwrap();
        }

        // Single-preview ceiling (5 MiB) rejects 6 MiB binary.
        assert_eq!(
            v3_inspect_file(
                dir.path(),
                "clip.mp4",
                false,
                CODE_COLLAB_V3_MAX_BINARY_PREVIEW_BYTES,
            ),
            Err(CodeCollabV3ErrorCode::TooLarge)
        );
        // require_digest: true stays capped at 5 MiB even if caller passes 100 MiB.
        assert_eq!(
            v3_inspect_file(
                dir.path(),
                "clip.mp4",
                true,
                CODE_COLLAB_V3_MAX_FILE_READ_BYTES,
            ),
            Err(CodeCollabV3ErrorCode::TooLarge)
        );

        // Chunked read limit (100 MiB) with require_digest: false succeeds without computing digest.
        let insp = v3_inspect_file(
            dir.path(),
            "clip.mp4",
            false,
            CODE_COLLAB_V3_MAX_FILE_READ_BYTES,
        )
        .unwrap();
        assert_eq!(insp.kind, CodeCollabV3FileKind::Binary);
        assert_eq!(insp.raw_bytes, six_mib_len);
        assert!(insp.digest.is_none());
        let tail =
            v3_read_file_range(dir.path(), "clip.mp4", &insp.identity, six_mib_len - 8, 8).unwrap();
        assert_eq!(tail, b"END_CLIP");

        // File exceeding 100 MiB (sparse 100 MiB + 1 byte) is rejected even at chunked limit.
        let oversized = dir.path().join("huge.bin");
        let f = fs::File::create(&oversized).unwrap();
        f.set_len(CODE_COLLAB_V3_MAX_FILE_READ_BYTES + 1).unwrap();
        drop(f);
        assert_eq!(
            v3_inspect_file(
                dir.path(),
                "huge.bin",
                false,
                CODE_COLLAB_V3_MAX_FILE_READ_BYTES,
            ),
            Err(CodeCollabV3ErrorCode::TooLarge)
        );
    }
}
