#![forbid(unsafe_code)]

use crate::code_collab::{CodeCollabSaveConflictReason, CodeCollabTextFormat};
use crate::code_collab_v3::{
    CODE_COLLAB_V3_MAX_MESSAGE_BYTES, CODE_COLLAB_V3_MAX_PATH_BYTES, CodeCollabV3Capabilities,
    CodeCollabV3ErrorCode, CodeCollabV3ErrorStatus, CodeCollabV3OkStatus,
    CodeCollabV3UnchangedStatus,
};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;

/// Maximum raw bytes in a single v3 transfer block (64 KiB).
pub const CODE_COLLAB_V3_MAX_BLOCK_RAW_BYTES: usize = 65_536;
/// Maximum raw bytes requested or returned across blocks in one `v3-read` or inline range (256 KiB).
pub const CODE_COLLAB_V3_MAX_READ_RAW_BYTES: usize = 262_144;
/// Maximum number of blocks in a single v3 response.
pub const CODE_COLLAB_V3_MAX_BLOCKS_PER_RESPONSE: usize = 16;
/// Maximum number of `knownKeys` hints in a single request.
pub const CODE_COLLAB_V3_MAX_KNOWN_KEYS: usize = 16;
/// Maximum raw byte size for text files in v3 (10 MiB).
pub const CODE_COLLAB_V3_MAX_TEXT_BYTES: u64 = 10 * 1024 * 1024;
/// Maximum raw byte size for binary file previews in v3 (5 MiB).
pub const CODE_COLLAB_V3_MAX_BINARY_PREVIEW_BYTES: u64 = 5 * 1024 * 1024;
/// Maximum raw byte size for chunked read-only file handles (`requireDigest: false`, 100 MiB).
pub const CODE_COLLAB_V3_MAX_FILE_READ_BYTES: u64 = 100 * 1024 * 1024;
/// Maximum number of chunks in a single multipart save (640 chunks -> <= 80-byte bitmap).
pub const CODE_COLLAB_V3_MAX_SAVE_BLOCKS: usize = 640;
/// Maximum byte length of the LSB-first received bitmap.
pub const CODE_COLLAB_V3_SAVE_BITMAP_MAX_BYTES: usize = 80;
/// Maximum JS safe integer (`2^53 - 1`).
pub const CODE_COLLAB_V3_MAX_SAFE_JS_INT: u64 = (1_u64 << 53) - 1;

/// Optional request fields may be omitted but not sent as `null`.
fn present_non_null<'de, D, T>(deserializer: D) -> Result<Option<T>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    T::deserialize(deserializer).map(Some)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeCollabV3RichErrorResponse {
    pub status: CodeCollabV3ErrorStatus,
    pub code: CodeCollabV3ErrorCode,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retryable: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub host_instance: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub capability_generation: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub capabilities: Option<CodeCollabV3Capabilities>,
}

impl CodeCollabV3RichErrorResponse {
    pub fn new(code: CodeCollabV3ErrorCode) -> Self {
        Self {
            status: CodeCollabV3ErrorStatus::Error,
            code,
            retryable: None,
            host_instance: None,
            capability_generation: None,
            capabilities: None,
        }
    }

    pub fn with_retryable(mut self, retryable: bool) -> Self {
        self.retryable = Some(retryable);
        self
    }

    pub fn context_mismatch(
        host_instance: impl Into<String>,
        capability_generation: u64,
        capabilities: CodeCollabV3Capabilities,
    ) -> Self {
        Self {
            status: CodeCollabV3ErrorStatus::Error,
            code: CodeCollabV3ErrorCode::ContextMismatch,
            retryable: Some(false),
            host_instance: Some(host_instance.into()),
            capability_generation: Some(capability_generation),
            capabilities: Some(capabilities),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CodeCollabV3BlockEncoding {
    Raw,
    Gzip,
    Zstd,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CodeCollabV3FileKind {
    Text,
    Binary,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodeCollabV3InlineRange {
    pub offset: u64,
    pub length: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeCollabV3DataBlock {
    pub version: String,
    pub offset: u64,
    pub raw_length: usize,
    pub total_bytes: u64,
    pub encoding: CodeCollabV3BlockEncoding,
    pub encoded_length: usize,
    pub block_digest: String,
    pub data: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeCollabV3FileDescriptor {
    pub handle: String,
    pub version: String,
    pub raw_bytes: u64,
    pub kind: CodeCollabV3FileKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub format: Option<CodeCollabTextFormat>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub digest: Option<String>,
    pub block_bytes: usize,
}

/// Parameters specific to `code-collab/v3-query` with `kind: "file"`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CodeCollabV3QueryFileParams {
    pub path: String,
    pub known_digest: Option<String>,
    pub require_digest: Option<bool>,
    pub locate_line: Option<u64>,
    pub seek_cursor: Option<String>,
    pub accept_encodings: Option<Vec<CodeCollabV3BlockEncoding>>,
    pub inline_budget_bytes: Option<usize>,
    pub inline_range: Option<CodeCollabV3InlineRange>,
    pub known_keys: Option<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeCollabV3FileOk {
    pub status: CodeCollabV3OkStatus,
    pub file: CodeCollabV3FileDescriptor,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub inline_blocks: Option<Vec<CodeCollabV3DataBlock>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_offset: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeCollabV3FileUnchanged {
    pub status: CodeCollabV3UnchangedStatus,
    pub version: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeCollabV3LocateLineFound {
    pub status: CodeCollabV3OkStatus,
    pub version: String,
    pub line: u64,
    pub offset: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeCollabV3LocateLineSeeking {
    pub status: CodeCollabV3OkStatus,
    pub version: String,
    pub seek_cursor: String,
}

// --- v3-read ---

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodeCollabV3ReadRequest {
    pub session_id: String,
    pub root_id: String,
    pub host_instance: String,
    pub capability_generation: u64,
    pub handle: String,
    pub offset: u64,
    pub length: usize,
    #[serde(default, deserialize_with = "present_non_null")]
    pub accept_encodings: Option<Vec<CodeCollabV3BlockEncoding>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeCollabV3ReadOk {
    pub status: CodeCollabV3OkStatus,
    pub blocks: Vec<CodeCollabV3DataBlock>,
    /// Always serialized (`null` when the requested range or EOF is reached).
    pub next_offset: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum CodeCollabV3ReadResponse {
    Ok(CodeCollabV3ReadOk),
    Error(CodeCollabV3RichErrorResponse),
}

impl CodeCollabV3ReadResponse {
    pub fn ok(blocks: Vec<CodeCollabV3DataBlock>, next_offset: Option<u64>) -> Self {
        Self::Ok(CodeCollabV3ReadOk {
            status: CodeCollabV3OkStatus::Ok,
            blocks,
            next_offset,
        })
    }

    pub fn error(code: CodeCollabV3ErrorCode) -> Self {
        Self::Error(CodeCollabV3RichErrorResponse::new(code))
    }
}

// --- v3-save ---

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CodeCollabV3DiskState {
    ReadableText,
    Deleted,
    TooLarge,
    Binary,
    InvalidEncoding,
    PathConflict,
    NotRegularFile,
    Unavailable,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
pub enum CodeCollabV3SaveRequest {
    #[serde(rename_all = "camelCase")]
    Single {
        session_id: String,
        root_id: String,
        host_instance: String,
        capability_generation: u64,
        save_id: String,
        path: String,
        base_version: String,
        base_digest: String,
        new_digest: String,
        raw_bytes: u64,
        #[serde(default, deserialize_with = "present_non_null")]
        format: Option<CodeCollabTextFormat>,
        data: String,
    },
    #[serde(rename_all = "camelCase")]
    Begin {
        session_id: String,
        root_id: String,
        host_instance: String,
        capability_generation: u64,
        save_id: String,
        path: String,
        base_version: String,
        base_digest: String,
        new_digest: String,
        raw_bytes: u64,
        #[serde(default, deserialize_with = "present_non_null")]
        format: Option<CodeCollabTextFormat>,
        max_block_bytes: usize,
    },
    #[serde(rename_all = "camelCase")]
    Put {
        session_id: String,
        root_id: String,
        host_instance: String,
        capability_generation: u64,
        save_id: String,
        upload_id: String,
        index: u32,
        data: String,
        block_digest: String,
    },
    #[serde(rename_all = "camelCase")]
    Status {
        session_id: String,
        root_id: String,
        host_instance: String,
        capability_generation: u64,
        save_id: String,
    },
    #[serde(rename_all = "camelCase")]
    Commit {
        session_id: String,
        root_id: String,
        host_instance: String,
        capability_generation: u64,
        save_id: String,
        upload_id: String,
    },
    #[serde(rename_all = "camelCase")]
    Abort {
        session_id: String,
        root_id: String,
        host_instance: String,
        capability_generation: u64,
        save_id: String,
        upload_id: String,
    },
}

impl CodeCollabV3SaveRequest {
    pub fn routing(&self) -> (&str, &str, &str, u64, &str) {
        match self {
            Self::Single {
                session_id,
                root_id,
                host_instance,
                capability_generation,
                save_id,
                ..
            }
            | Self::Begin {
                session_id,
                root_id,
                host_instance,
                capability_generation,
                save_id,
                ..
            }
            | Self::Put {
                session_id,
                root_id,
                host_instance,
                capability_generation,
                save_id,
                ..
            }
            | Self::Status {
                session_id,
                root_id,
                host_instance,
                capability_generation,
                save_id,
            }
            | Self::Commit {
                session_id,
                root_id,
                host_instance,
                capability_generation,
                save_id,
                ..
            }
            | Self::Abort {
                session_id,
                root_id,
                host_instance,
                capability_generation,
                save_id,
                ..
            } => (
                session_id,
                root_id,
                host_instance,
                *capability_generation,
                save_id,
            ),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CodeCollabV3ConflictStatus {
    Conflict,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CodeCollabV3UploadingStatus {
    Uploading,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CodeCollabV3CommittingStatus {
    Committing,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CodeCollabV3AbortedStatus {
    Aborted,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CodeCollabV3UploadExpiredStatus {
    UploadExpired,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CodeCollabV3ContentMatchesStatus {
    ContentMatches,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CodeCollabV3UnknownStatus {
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeCollabV3SaveOk {
    pub status: CodeCollabV3OkStatus,
    pub version: String,
    pub digest: String,
    pub raw_bytes: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeCollabV3SaveConflict {
    pub status: CodeCollabV3ConflictStatus,
    pub reason: CodeCollabSaveConflictReason,
    pub base_digest: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub disk_digest: Option<String>,
    pub disk_state: CodeCollabV3DiskState,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub disk_ref: Option<CodeCollabV3FileDescriptor>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeCollabV3SaveBeginOk {
    pub status: CodeCollabV3OkStatus,
    pub upload_id: String,
    pub block_bytes: usize,
    pub expires_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeCollabV3SavePutOk {
    pub status: CodeCollabV3OkStatus,
    pub index: u32,
    pub accepted: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeCollabV3SaveUploading {
    pub status: CodeCollabV3UploadingStatus,
    pub upload_id: String,
    pub block_bytes: usize,
    pub expires_at: i64,
    /// LSB-first bitmask encoded as standard padded Base64.
    pub received_bitmap: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeCollabV3SaveCommitting {
    pub status: CodeCollabV3CommittingStatus,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeCollabV3SaveAborted {
    pub status: CodeCollabV3AbortedStatus,
    pub upload_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeCollabV3SaveUploadExpired {
    pub status: CodeCollabV3UploadExpiredStatus,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeCollabV3SaveContentMatches {
    pub status: CodeCollabV3ContentMatchesStatus,
    pub digest: String,
    pub raw_bytes: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeCollabV3SaveUnknown {
    pub status: CodeCollabV3UnknownStatus,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum CodeCollabV3SaveResponse {
    Ok(CodeCollabV3SaveOk),
    Conflict(CodeCollabV3SaveConflict),
    BeginOk(CodeCollabV3SaveBeginOk),
    PutOk(CodeCollabV3SavePutOk),
    Uploading(CodeCollabV3SaveUploading),
    Committing(CodeCollabV3SaveCommitting),
    Aborted(CodeCollabV3SaveAborted),
    UploadExpired(CodeCollabV3SaveUploadExpired),
    ContentMatches(CodeCollabV3SaveContentMatches),
    Unknown(CodeCollabV3SaveUnknown),
    Error(CodeCollabV3RichErrorResponse),
}

impl CodeCollabV3SaveResponse {
    pub fn ok(version: String, digest: String, raw_bytes: u64) -> Self {
        Self::Ok(CodeCollabV3SaveOk {
            status: CodeCollabV3OkStatus::Ok,
            version,
            digest,
            raw_bytes,
        })
    }

    pub fn conflict(
        reason: CodeCollabSaveConflictReason,
        base_digest: String,
        disk_digest: Option<String>,
        disk_state: CodeCollabV3DiskState,
        disk_ref: Option<CodeCollabV3FileDescriptor>,
    ) -> Self {
        Self::Conflict(CodeCollabV3SaveConflict {
            status: CodeCollabV3ConflictStatus::Conflict,
            reason,
            base_digest,
            disk_digest,
            disk_state,
            disk_ref,
        })
    }

    pub fn begin_ok(upload_id: String, block_bytes: usize, expires_at: i64) -> Self {
        Self::BeginOk(CodeCollabV3SaveBeginOk {
            status: CodeCollabV3OkStatus::Ok,
            upload_id,
            block_bytes,
            expires_at,
        })
    }

    pub fn put_ok(index: u32) -> Self {
        Self::PutOk(CodeCollabV3SavePutOk {
            status: CodeCollabV3OkStatus::Ok,
            index,
            accepted: true,
        })
    }

    pub fn uploading(
        upload_id: String,
        block_bytes: usize,
        expires_at: i64,
        received_bitmap: String,
    ) -> Self {
        Self::Uploading(CodeCollabV3SaveUploading {
            status: CodeCollabV3UploadingStatus::Uploading,
            upload_id,
            block_bytes,
            expires_at,
            received_bitmap,
        })
    }

    pub fn committing() -> Self {
        Self::Committing(CodeCollabV3SaveCommitting {
            status: CodeCollabV3CommittingStatus::Committing,
        })
    }

    pub fn aborted(upload_id: String) -> Self {
        Self::Aborted(CodeCollabV3SaveAborted {
            status: CodeCollabV3AbortedStatus::Aborted,
            upload_id,
        })
    }

    pub fn upload_expired() -> Self {
        Self::UploadExpired(CodeCollabV3SaveUploadExpired {
            status: CodeCollabV3UploadExpiredStatus::UploadExpired,
        })
    }

    pub fn content_matches(digest: String, raw_bytes: u64) -> Self {
        Self::ContentMatches(CodeCollabV3SaveContentMatches {
            status: CodeCollabV3ContentMatchesStatus::ContentMatches,
            digest,
            raw_bytes,
        })
    }

    pub fn unknown() -> Self {
        Self::Unknown(CodeCollabV3SaveUnknown {
            status: CodeCollabV3UnknownStatus::Unknown,
        })
    }

    pub fn error(code: CodeCollabV3ErrorCode) -> Self {
        Self::Error(CodeCollabV3RichErrorResponse::new(code))
    }
}

// --- Worktree-level port records for v3 files, range reads, locateLine, and save ---

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CodeCollabV3FileIdentity {
    pub dev: u64,
    pub ino: u64,
    pub size: u64,
    pub mtime_sec: i64,
    pub mtime_nsec: u32,
}

impl CodeCollabV3FileIdentity {
    pub fn version_token(&self) -> String {
        format!(
            "v1-{:x}-{:x}-{}-{}-{}",
            self.dev, self.ino, self.size, self.mtime_sec, self.mtime_nsec
        )
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CodeCollabV3FileInspection {
    pub rel_path: String,
    pub identity: CodeCollabV3FileIdentity,
    pub version: String,
    pub raw_bytes: u64,
    pub kind: CodeCollabV3FileKind,
    pub format: Option<CodeCollabTextFormat>,
    pub digest: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CodeCollabV3LocateStepResult {
    Found {
        line: u64,
        offset: u64,
        /// Sparse checkpoints `(line, byte_offset)` discovered during the step.
        checkpoints: Vec<(u64, u64)>,
    },
    Continue {
        next_offset: u64,
        next_line: u64,
        prev_was_cr: bool,
        checkpoints: Vec<(u64, u64)>,
    },
    OutOfRange,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CodeCollabV3EncodedBlock {
    pub raw_length: usize,
    pub encoding: CodeCollabV3BlockEncoding,
    pub encoded_length: usize,
    pub block_digest: String,
    pub data_base64: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CodeCollabV3SaveLedgerState {
    Committing,
    Ok,
    Conflict,
    Aborted,
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CodeCollabV3SaveLedgerRecord {
    pub save_id: String,
    pub host_instance: String,
    pub principal_key: String,
    pub workspace_id: String,
    pub session_id: String,
    pub owner_session_id: String,
    pub root_id: String,
    pub resolved_root: String,
    pub rel_path: String,
    pub upload_id: Option<String>,
    pub intent_hash: String,
    pub base_version: String,
    pub base_digest: String,
    pub new_digest: String,
    pub raw_bytes: u64,
    pub state: CodeCollabV3SaveLedgerState,
    pub receipt_json: Option<String>,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
    pub expires_at_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CodeCollabV3SaveClaimOutcome {
    Claimed,
    AlreadyExists(Box<CodeCollabV3SaveLedgerRecord>),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CodeCollabV3SaveWriteOutcome {
    Committed {
        version: String,
        digest: String,
        raw_bytes: u64,
    },
    Conflict {
        reason: CodeCollabSaveConflictReason,
        disk_digest: Option<String>,
        disk_state: CodeCollabV3DiskState,
        disk_inspection: Option<CodeCollabV3FileInspection>,
    },
    AlreadyClaimed(Box<CodeCollabV3SaveLedgerRecord>),
    UnknownAfterRename,
    Error(CodeCollabV3ErrorCode),
}

/// Fault-injection hook for testing crash/fsync/ledger failure boundaries deterministically.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum CodeCollabV3SaveFaultMode {
    #[default]
    None,
    FailTempSync,
    FailDirSyncAfterRename,
    FailReceiptWriteAfterRename,
}

// --- Validation helpers ---

pub fn is_valid_v3_sha256_digest(raw: &str) -> bool {
    raw.strip_prefix("sha256:").is_some_and(|hex| {
        hex.len() == 64 && hex.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    })
}

pub fn is_valid_v3_save_id(raw: &str) -> bool {
    raw.len() == 32 && raw.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

pub fn is_valid_v3_content_key(raw: &str) -> bool {
    if is_valid_v3_sha256_digest(raw) {
        return true;
    }
    raw.strip_prefix("git:").is_some_and(|oid| {
        matches!(oid.len(), 40 | 64) && oid.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    })
}

pub fn is_valid_v3_accept_encodings(encodings: &[CodeCollabV3BlockEncoding]) -> bool {
    if encodings.is_empty() || encodings.len() > 3 {
        return false;
    }
    let mut seen = HashSet::with_capacity(encodings.len());
    for enc in encodings {
        if !seen.insert(*enc) {
            return false;
        }
    }
    seen.contains(&CodeCollabV3BlockEncoding::Raw)
}

pub fn is_valid_v3_rel_file_path(path: &str) -> bool {
    if path.is_empty() || path.len() > CODE_COLLAB_V3_MAX_PATH_BYTES || path.starts_with('/') {
        return false;
    }
    if path.bytes().any(|b| b.is_ascii_control() || b == b'\\') {
        return false;
    }
    let bytes = path.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return false;
    }
    !path
        .split('/')
        .any(|seg| seg.is_empty() || seg == "." || seg == ".." || seg.eq_ignore_ascii_case(".git"))
}

pub fn is_valid_v3_text_format(fmt: &CodeCollabTextFormat) -> bool {
    if fmt.encoding != "utf8" {
        return false;
    }
    if let Some(eol) = &fmt.eol
        && !matches!(eol.as_str(), "lf" | "crlf" | "mixed" | "unknown")
    {
        return false;
    }
    true
}

pub fn validate_v3_query_file_params(params: &CodeCollabV3QueryFileParams) -> bool {
    if !is_valid_v3_rel_file_path(&params.path) {
        return false;
    }
    if let Some(digest) = &params.known_digest
        && !is_valid_v3_sha256_digest(digest)
    {
        return false;
    }
    if let Some(encodings) = &params.accept_encodings
        && !is_valid_v3_accept_encodings(encodings)
    {
        return false;
    }
    if let Some(budget) = params.inline_budget_bytes
        && budget > CODE_COLLAB_V3_MAX_MESSAGE_BYTES
    {
        return false;
    }
    if let Some(range) = &params.inline_range {
        if range.length == 0
            || range.length > CODE_COLLAB_V3_MAX_READ_RAW_BYTES
            || range.offset > CODE_COLLAB_V3_MAX_SAFE_JS_INT
        {
            return false;
        }
        if range
            .offset
            .checked_add(range.length as u64)
            .is_none_or(|end| end > CODE_COLLAB_V3_MAX_SAFE_JS_INT)
        {
            return false;
        }
    }
    if let Some(keys) = &params.known_keys {
        if keys.len() > CODE_COLLAB_V3_MAX_KNOWN_KEYS {
            return false;
        }
        let mut seen = HashSet::with_capacity(keys.len());
        for key in keys {
            if !is_valid_v3_content_key(key) || !seen.insert(key.as_str()) {
                return false;
            }
        }
    }
    if let Some(line) = params.locate_line {
        if line == 0 || line > CODE_COLLAB_V3_MAX_SAFE_JS_INT {
            return false;
        }
        // `locateLine` must be requested separately from refresh / inline reads.
        if params.known_digest.is_some()
            || params.require_digest == Some(true)
            || params.inline_budget_bytes.is_some_and(|b| b > 0)
            || params.inline_range.is_some()
            || params.known_keys.is_some()
        {
            return false;
        }
    } else if params.seek_cursor.is_some() {
        return false;
    }
    if let Some(cursor) = &params.seek_cursor
        && !crate::code_collab::is_valid_v3_opaque_token(cursor)
    {
        return false;
    }
    true
}

pub fn validate_v3_read_request(req: &CodeCollabV3ReadRequest) -> bool {
    if !crate::code_collab::is_valid_v3_id(&req.session_id)
        || !crate::code_collab::is_valid_v3_root_id(&req.root_id)
    {
        return false;
    }
    if !is_valid_v3_save_id(&req.host_instance) {
        return false;
    }
    if req.capability_generation == 0 || req.capability_generation > CODE_COLLAB_V3_MAX_SAFE_JS_INT
    {
        return false;
    }
    if !crate::code_collab::is_valid_v3_opaque_token(&req.handle) {
        return false;
    }
    if req.length == 0
        || req.length > CODE_COLLAB_V3_MAX_READ_RAW_BYTES
        || req.offset > CODE_COLLAB_V3_MAX_SAFE_JS_INT
    {
        return false;
    }
    if req
        .offset
        .checked_add(req.length as u64)
        .is_none_or(|end| end > CODE_COLLAB_V3_MAX_SAFE_JS_INT)
    {
        return false;
    }
    if let Some(encodings) = &req.accept_encodings
        && !is_valid_v3_accept_encodings(encodings)
    {
        return false;
    }
    true
}

pub fn validate_v3_save_request(req: &CodeCollabV3SaveRequest) -> bool {
    let (session_id, root_id, host_instance, cap_gen, save_id) = req.routing();
    if !crate::code_collab::is_valid_v3_id(session_id)
        || !crate::code_collab::is_valid_v3_root_id(root_id)
        || !is_valid_v3_save_id(host_instance)
        || cap_gen == 0
        || cap_gen > CODE_COLLAB_V3_MAX_SAFE_JS_INT
        || !is_valid_v3_save_id(save_id)
    {
        return false;
    }
    match req {
        CodeCollabV3SaveRequest::Single {
            path,
            base_version,
            base_digest,
            new_digest,
            raw_bytes,
            format,
            ..
        } => {
            is_valid_v3_rel_file_path(path)
                && crate::code_collab::is_valid_v3_opaque_token(base_version)
                && is_valid_v3_sha256_digest(base_digest)
                && is_valid_v3_sha256_digest(new_digest)
                && *raw_bytes <= CODE_COLLAB_V3_MAX_BLOCK_RAW_BYTES as u64
                && format.as_ref().is_none_or(is_valid_v3_text_format)
        }
        CodeCollabV3SaveRequest::Begin {
            path,
            base_version,
            base_digest,
            new_digest,
            raw_bytes,
            format,
            max_block_bytes,
            ..
        } => {
            is_valid_v3_rel_file_path(path)
                && crate::code_collab::is_valid_v3_opaque_token(base_version)
                && is_valid_v3_sha256_digest(base_digest)
                && is_valid_v3_sha256_digest(new_digest)
                && *raw_bytes <= CODE_COLLAB_V3_MAX_TEXT_BYTES
                && format.as_ref().is_none_or(is_valid_v3_text_format)
                && *max_block_bytes >= 1
                && *max_block_bytes <= CODE_COLLAB_V3_MAX_BLOCK_RAW_BYTES
        }
        CodeCollabV3SaveRequest::Put {
            upload_id,
            index,
            block_digest,
            ..
        } => {
            crate::code_collab::is_valid_v3_opaque_token(upload_id)
                && (*index as usize) < CODE_COLLAB_V3_MAX_SAVE_BLOCKS
                && is_valid_v3_sha256_digest(block_digest)
        }
        CodeCollabV3SaveRequest::Status { .. } => true,
        CodeCollabV3SaveRequest::Commit { upload_id, .. }
        | CodeCollabV3SaveRequest::Abort { upload_id, .. } => {
            crate::code_collab::is_valid_v3_opaque_token(upload_id)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::code_collab_v3::CodeCollabV3QueryRequest;
    use serde_json::json;

    #[test]
    fn v3_files_read_save_schemas_reject_unknown_null_and_delta_from() {
        let host = "0123456789abcdef0123456789abcdef";
        let digest = "sha256:0000000000000000000000000000000000000000000000000000000000000000";

        let file_q = json!({
            "sessionId": "s1",
            "rootId": "main",
            "hostInstance": host,
            "capabilityGeneration": 1,
            "kind": "file",
            "path": "src/a.ts",
            "requireDigest": true,
            "acceptEncodings": ["raw", "gzip"],
            "inlineBudgetBytes": 4096
        });
        assert!(CodeCollabV3QueryRequest::deserialize(&file_q).is_ok());

        let mut with_delta_from = file_q.clone();
        with_delta_from["deltaFrom"] = json!("h1");
        assert!(CodeCollabV3QueryRequest::deserialize(&with_delta_from).is_err());

        let mut with_null_opt = file_q;
        with_null_opt["knownDigest"] = serde_json::Value::Null;
        assert!(CodeCollabV3QueryRequest::deserialize(&with_null_opt).is_err());

        let read_req = json!({
            "sessionId": "s1",
            "rootId": "main",
            "hostInstance": host,
            "capabilityGeneration": 1,
            "handle": "fh-1",
            "offset": 0,
            "length": 1024
        });
        let parsed_read = CodeCollabV3ReadRequest::deserialize(&read_req).unwrap();
        assert!(validate_v3_read_request(&parsed_read));

        let read_ok = CodeCollabV3ReadResponse::ok(vec![], None);
        let read_val = serde_json::to_value(&read_ok).unwrap();
        assert_eq!(read_val["status"], "ok");
        assert!(
            read_val
                .get("nextOffset")
                .is_some_and(serde_json::Value::is_null)
        );

        let save_single = json!({
            "op": "single",
            "sessionId": "s1",
            "rootId": "main",
            "hostInstance": host,
            "capabilityGeneration": 1,
            "saveId": host,
            "path": "src/a.ts",
            "baseVersion": "v1-1",
            "baseDigest": digest,
            "newDigest": digest,
            "rawBytes": 0,
            "data": ""
        });
        let parsed_save = CodeCollabV3SaveRequest::deserialize(&save_single).unwrap();
        assert!(validate_v3_save_request(&parsed_save));
    }
}
