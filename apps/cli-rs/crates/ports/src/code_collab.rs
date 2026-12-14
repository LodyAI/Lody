#![forbid(unsafe_code)]

use crate::error::PortResult;
use crate::identity::{SessionId, VerifiedPrincipal, WorkspaceId};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;
use std::path::Path;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CodeCollabErrorCode {
    Stale,
    InvalidPath,
    SessionNotFound,
    WorkspaceRootUnavailable,
    MachineOffline,
    FileNotFound,
    PathConflict,
    UnsupportedBinary,
    UnsupportedSkipped,
    TooLarge,
    DecodeError,
    DigestMismatch,
    PermissionDenied,
    TransientIo,
    LspNotWired,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeCollabRpcError {
    pub status: String,
    pub code: CodeCollabErrorCode,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retryable: Option<bool>,
}

impl CodeCollabRpcError {
    pub fn new(code: CodeCollabErrorCode, message: impl Into<String>) -> Self {
        Self {
            status: "error".to_string(),
            code,
            message: Some(message.into()),
            path: None,
            retryable: None,
        }
    }

    pub fn with_path(
        code: CodeCollabErrorCode,
        message: impl Into<String>,
        path: impl Into<String>,
    ) -> Self {
        Self {
            status: "error".to_string(),
            code,
            message: Some(message.into()),
            path: Some(path.into()),
            retryable: None,
        }
    }

    pub fn with_retryable(mut self, retryable: bool) -> Self {
        self.retryable = Some(retryable);
        self
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeCollabFileIndexSnapshot {
    pub status: String,
    pub owner_session_id: String,
    pub file_index: BTreeMap<String, Value>,
    pub updated_at_ms: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CodeCollabDirEntryKind {
    File,
    Dir,
    Symlink,
    Special,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeCollabListDirEntry {
    pub name: String,
    pub kind: CodeCollabDirEntryKind,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeCollabListDirOk {
    pub status: String,
    pub path: String,
    pub entries: Vec<CodeCollabListDirEntry>,
    pub truncated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeCollabSearchFilesOk {
    pub status: String,
    pub paths: Vec<String>,
    pub truncated: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "encoding")]
pub enum CodeCollabEncodedTextPayload {
    #[serde(rename = "plain", rename_all = "camelCase")]
    Plain { text: String, raw_bytes: usize },
    #[serde(rename = "gzip-base64", rename_all = "camelCase")]
    GzipBase64 {
        data: String,
        raw_bytes: usize,
        compressed_bytes: usize,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeCollabTextFormat {
    pub encoding: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bom: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub eol: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeCollabOpenTextOk {
    pub status: String,
    pub path: String,
    pub digest: String,
    pub text: CodeCollabEncodedTextPayload,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub format: Option<CodeCollabTextFormat>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub readonly: Option<bool>,
}

pub type CodeCollabRpcResult<T> = Result<T, CodeCollabRpcError>;

/// Read-only Code Collab queries scoped to a verified session workspace.
pub trait CodeCollabRpcPort: Send + Sync {
    fn get_file_index(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        owner_session_id_hint: Option<&str>,
        root_id: Option<&str>,
    ) -> PortResult<CodeCollabRpcResult<CodeCollabFileIndexSnapshot>>;

    #[allow(clippy::too_many_arguments)]
    fn list_dir(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        owner_session_id_hint: Option<&str>,
        root_id: Option<&str>,
        path: &str,
        limit: Option<usize>,
        cursor: Option<&str>,
    ) -> PortResult<CodeCollabRpcResult<CodeCollabListDirOk>>;

    #[allow(clippy::too_many_arguments)]
    fn search_files(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        owner_session_id_hint: Option<&str>,
        root_id: Option<&str>,
        query: &str,
        limit: Option<usize>,
    ) -> PortResult<CodeCollabRpcResult<CodeCollabSearchFilesOk>>;

    fn open_text(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        owner_session_id_hint: Option<&str>,
        root_id: Option<&str>,
        path: &str,
    ) -> PortResult<CodeCollabRpcResult<CodeCollabOpenTextOk>>;

    // Content-addressed diff and write-capable methods. Defaults report the feature as
    // unavailable so read-only test doubles need no changes.
    fn refresh_text(
        &self,
        _ctx: CodeCollabCallContext<'_>,
        _req: &CodeCollabRefreshTextRequest,
    ) -> PortResult<CodeCollabRpcResult<CodeCollabRefreshTextResponse>> {
        Ok(Err(unavailable()))
    }
    fn save_text(
        &self,
        _ctx: CodeCollabCallContext<'_>,
        _req: &CodeCollabSaveTextRequest,
    ) -> PortResult<CodeCollabRpcResult<CodeCollabSaveTextResponse>> {
        Ok(Err(unavailable()))
    }
    fn init_directory(
        &self,
        _ctx: CodeCollabCallContext<'_>,
        _req: &CodeCollabInitDirectoryRequest,
    ) -> PortResult<CodeCollabRpcResult<CodeCollabInitDirectoryOk>> {
        Ok(Err(unavailable()))
    }
    fn check_paths(
        &self,
        _ctx: CodeCollabCallContext<'_>,
        _req: &CodeCollabCheckPathsRequest,
    ) -> PortResult<CodeCollabRpcResult<CodeCollabCheckPathsOk>> {
        Ok(Err(unavailable()))
    }
    fn open_diff_manifest(
        &self,
        _ctx: CodeCollabCallContext<'_>,
        _req: &CodeCollabOpenDiffManifestRequest,
    ) -> PortResult<CodeCollabRpcResult<CodeCollabOpenDiffManifestResponse>> {
        Ok(Err(unavailable()))
    }
    fn read_blob(
        &self,
        _ctx: CodeCollabCallContext<'_>,
        _req: &CodeCollabReadBlobRequest,
    ) -> PortResult<CodeCollabRpcResult<CodeCollabReadBlobOk>> {
        Ok(Err(unavailable()))
    }
}

/// Optional request fields may be omitted but not sent as `null`, matching the TS Zod
/// `.optional()` schemas.
fn present_non_null<'de, D, T>(deserializer: D) -> Result<Option<T>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    T::deserialize(deserializer).map(Some)
}

/// `code-collab/refresh-text` request params.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodeCollabRefreshTextRequest {
    pub session_id: String,
    #[serde(default, deserialize_with = "present_non_null")]
    pub root_id: Option<String>,
    pub path: String,
    pub digest: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum CodeCollabRefreshTextResponse {
    #[serde(rename_all = "camelCase")]
    UpToDate { path: String, digest: String },
    #[serde(rename_all = "camelCase")]
    Updated {
        path: String,
        digest: String,
        text: CodeCollabEncodedTextPayload,
        #[serde(skip_serializing_if = "Option::is_none")]
        format: Option<CodeCollabTextFormat>,
    },
}

/// `code-collab/save-text` request params.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodeCollabSaveTextRequest {
    pub session_id: String,
    #[serde(default, deserialize_with = "present_non_null")]
    pub root_id: Option<String>,
    pub requested_by_user_id: String,
    pub path: String,
    pub base_digest: String,
    pub text: CodeCollabEncodedTextPayload,
    #[serde(default, deserialize_with = "present_non_null")]
    pub format: Option<CodeCollabTextFormat>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CodeCollabSaveConflictReason {
    DigestMismatch,
    PathChanged,
    FileDeleted,
    PathConflict,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum CodeCollabSaveTextResponse {
    #[serde(rename_all = "camelCase")]
    Ok {
        path: String,
        digest: String,
        raw_bytes: usize,
    },
    #[serde(rename_all = "camelCase")]
    Conflict {
        reason: CodeCollabSaveConflictReason,
        path: String,
        base_digest: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        disk_digest: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        disk_text: Option<CodeCollabEncodedTextPayload>,
    },
}

/// `code-collab/init-directory` and single-path request params.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodeCollabInitDirectoryRequest {
    pub session_id: String,
    #[serde(default, deserialize_with = "present_non_null")]
    pub root_id: Option<String>,
    pub path: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeCollabInitDirectoryOk {
    pub status: String,
    pub path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub published_entries: Option<usize>,
}

/// Mirrors `CODE_COLLAB_ON_DEMAND_QUERY_LIMITS.maxCheckPaths`.
pub const CODE_COLLAB_MAX_CHECK_PATHS: usize = 128;

/// `code-collab/check-paths` request params.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodeCollabCheckPathsRequest {
    pub session_id: String,
    #[serde(default, deserialize_with = "present_non_null")]
    pub root_id: Option<String>,
    pub paths: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeCollabCheckPathsOk {
    pub status: String,
    pub existing: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub directories: Option<Vec<String>>,
}

/// Mirrors `CODE_COLLAB_DIFF_BLOB_LIMITS` in `packages/shared/src/code-collab-diff.ts`.
pub const CODE_COLLAB_DIFF_PAGE_BYTES: usize = 512 * 1024;
pub const CODE_COLLAB_DIFF_MANIFEST_PATHS: usize = 64;
pub const CODE_COLLAB_DIFF_MAX_RAW_BYTES: usize = 10 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CodeCollabAllChangesScope {
    Branch,
    Uncommitted,
}

/// `code-collab/open-diff-manifest` request params.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodeCollabOpenDiffManifestRequest {
    pub session_id: String,
    #[serde(default, deserialize_with = "present_non_null")]
    pub root_id: Option<String>,
    #[serde(default, deserialize_with = "present_non_null")]
    pub path: Option<String>,
    #[serde(default, deserialize_with = "present_non_null")]
    pub turn_id: Option<String>,
    #[serde(default, deserialize_with = "present_non_null")]
    pub scope: Option<CodeCollabAllChangesScope>,
    #[serde(default, deserialize_with = "present_non_null")]
    pub focus_path: Option<String>,
    #[serde(default, deserialize_with = "present_non_null")]
    pub cursor: Option<String>,
    #[serde(default, deserialize_with = "present_non_null")]
    pub limit: Option<usize>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeCollabDiffBlob {
    /// `git:<oid>` or `sha256:<hex>`.
    pub key: String,
    pub raw_bytes: usize,
    pub format: CodeCollabTextFormat,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CodeCollabDiffEntryStatus {
    Ok,
    Binary,
    Missing,
    TooLarge,
    NotChanged,
    Unavailable,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeCollabDiffManifestEntry {
    pub path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub add: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub del: Option<u32>,
    pub status: CodeCollabDiffEntryStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<CodeCollabRpcError>,
    /// Serialized as `null` when absent; the TS schema requires the key.
    pub base: Option<CodeCollabDiffBlob>,
    pub head: Option<CodeCollabDiffBlob>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CodeCollabDiffUnavailableReason {
    NotAGitWorktree,
    NoCommits,
    BaseUnavailable,
    TurnUnavailable,
    TransientIo,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum CodeCollabOpenDiffManifestResponse {
    #[serde(rename_all = "camelCase")]
    Ok {
        #[serde(skip_serializing_if = "Option::is_none")]
        base: Option<String>,
        entries: Vec<CodeCollabDiffManifestEntry>,
        /// Serialized as `null` on the last page.
        next_cursor: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    Unavailable {
        reason: CodeCollabDiffUnavailableReason,
    },
}

/// `code-collab/read-blob` request params.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodeCollabReadBlobRequest {
    pub session_id: String,
    #[serde(default, deserialize_with = "present_non_null")]
    pub root_id: Option<String>,
    pub key: String,
    pub offset: usize,
    pub length: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeCollabReadBlobOk {
    pub offset: usize,
    pub length: usize,
    pub total_bytes: usize,
    /// Always `gzip-base64`.
    pub encoding: String,
    pub data: String,
}

/// Verified routing context shared by every Code Collab RPC call.
#[derive(Debug, Clone, Copy)]
pub struct CodeCollabCallContext<'a> {
    pub caller: &'a VerifiedPrincipal,
    pub workspace_id: &'a WorkspaceId,
    pub owner_session_id_hint: Option<&'a str>,
}

fn unavailable() -> CodeCollabRpcError {
    CodeCollabRpcError::new(
        CodeCollabErrorCode::WorkspaceRootUnavailable,
        "Code Collab method is unavailable.",
    )
}

/// Result of reading one side of a Git-backed diff.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CodeCollabFileRead {
    Missing,
    /// Symlinks, gitlinks, trees, or other non-regular entries.
    Unsupported,
    TooLarge,
    Bytes {
        bytes: Vec<u8>,
        git_oid: Option<String>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CodeCollabChangedPath {
    pub path: String,
    pub add: Option<u32>,
    pub del: Option<u32>,
}

/// Changed files against a resolved Git base (full commit id).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CodeCollabChangeSet {
    pub base: String,
    pub paths: Vec<CodeCollabChangedPath>,
}

/// Filesystem and Git operations behind the write-capable Code Collab methods, rooted at
/// a workspace directory the caller already resolved and authorized.
pub trait CodeCollabFilesPort: Send + Sync {
    fn refresh_text(
        &self,
        root: &Path,
        path: &str,
        digest: &str,
    ) -> CodeCollabRpcResult<CodeCollabRefreshTextResponse>;
    fn save_text(
        &self,
        root: &Path,
        path: &str,
        base_digest: &str,
        text: &CodeCollabEncodedTextPayload,
        format: Option<&CodeCollabTextFormat>,
    ) -> CodeCollabRpcResult<CodeCollabSaveTextResponse>;
    fn init_directory(
        &self,
        root: &Path,
        path: &str,
    ) -> CodeCollabRpcResult<CodeCollabInitDirectoryOk>;
    fn check_paths(
        &self,
        root: &Path,
        paths: &[String],
    ) -> CodeCollabRpcResult<CodeCollabCheckPathsOk>;
    /// Validates a request path and returns its workspace-relative POSIX form.
    fn resolve_file_path(&self, root: &Path, path: &str) -> CodeCollabRpcResult<String>;
    /// Resolves the diff base commit for `scope` (`Branch` uses the merge-base).
    fn resolve_diff_base(
        &self,
        root: &Path,
        scope: CodeCollabAllChangesScope,
    ) -> Result<String, CodeCollabDiffUnavailableReason>;
    fn list_changes(
        &self,
        root: &Path,
        scope: CodeCollabAllChangesScope,
    ) -> Result<CodeCollabChangeSet, CodeCollabDiffUnavailableReason>;
    fn read_git_base_file(
        &self,
        root: &Path,
        base: &str,
        rel_path: &str,
        max_raw_bytes: usize,
    ) -> CodeCollabRpcResult<CodeCollabFileRead>;
    fn read_git_object(&self, root: &Path, oid: &str) -> CodeCollabRpcResult<Vec<u8>>;
    fn read_disk_file(
        &self,
        root: &Path,
        rel_path: &str,
        max_raw_bytes: usize,
    ) -> CodeCollabRpcResult<CodeCollabFileRead>;
    /// Reads `[offset, offset + length)`; `stale` when the file no longer has
    /// `expected_size` bytes.
    fn read_disk_range(
        &self,
        root: &Path,
        rel_path: &str,
        expected_size: usize,
        offset: usize,
        length: usize,
    ) -> CodeCollabRpcResult<Vec<u8>>;
    fn gzip_base64(&self, bytes: &[u8]) -> CodeCollabRpcResult<String>;
}
