#![forbid(unsafe_code)]

use crate::code_collab_v3::{
    CODE_COLLAB_V3_MAX_TOKEN_LEN, CodeCollabV3DiffEntry, CodeCollabV3DiffRequest,
    CodeCollabV3DiffResponse, CodeCollabV3ErrorCode, CodeCollabV3MessageBudget,
};
use crate::error::PortResult;
use crate::identity::{SessionId, VerifiedPrincipal, WorkspaceId};
use crate::storage::NonGitCurrentDiffDescriptor;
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

    fn v3_context(
        &self,
        _ctx: CodeCollabCallContext<'_>,
        _req: &crate::code_collab_v3::CodeCollabV3ContextRequest,
    ) -> PortResult<crate::code_collab_v3::CodeCollabV3ContextResponse> {
        Ok(crate::code_collab_v3::CodeCollabV3ContextResponse::error(
            crate::code_collab_v3::CodeCollabV3ErrorCode::Unavailable,
        ))
    }

    fn v3_query(
        &self,
        _ctx: CodeCollabCallContext<'_>,
        _req: &crate::code_collab_v3::CodeCollabV3QueryRequest,
        _budget: CodeCollabV3MessageBudget,
    ) -> PortResult<crate::code_collab_v3::CodeCollabV3QueryResponse> {
        Ok(crate::code_collab_v3::CodeCollabV3QueryResponse::error(
            crate::code_collab_v3::CodeCollabV3ErrorCode::Unavailable,
        ))
    }

    fn v3_diff(
        &self,
        _ctx: CodeCollabCallContext<'_>,
        _req: &crate::code_collab_v3::CodeCollabV3DiffRequest,
        _budget: CodeCollabV3MessageBudget,
    ) -> PortResult<crate::code_collab_v3::CodeCollabV3DiffResponse> {
        Ok(crate::code_collab_v3::CodeCollabV3DiffResponse::error(
            crate::code_collab_v3::CodeCollabV3ErrorCode::Unavailable,
        ))
    }

    fn v3_read(
        &self,
        _ctx: CodeCollabCallContext<'_>,
        _req: &crate::code_collab_v3_files::CodeCollabV3ReadRequest,
        _budget: CodeCollabV3MessageBudget,
    ) -> PortResult<crate::code_collab_v3_files::CodeCollabV3ReadResponse> {
        Ok(
            crate::code_collab_v3_files::CodeCollabV3ReadResponse::error(
                crate::code_collab_v3::CodeCollabV3ErrorCode::Unavailable,
            ),
        )
    }

    /// Owner-only Feature RPC, scoped to the verified ledger admission.
    fn v3_e2ee_save(
        &self,
        _ctx: CodeCollabCallContext<'_>,
        _req: &crate::code_collab_v3_files::CodeCollabV3SaveRequest,
        _genesis: &[u8; 32],
        _generation: &str,
    ) -> PortResult<crate::code_collab_v3_files::CodeCollabV3SaveResponse> {
        Err(crate::PortError::capability_unavailable(
            "codeCollabV3E2eeSave",
        ))
    }

    fn v3_save(
        &self,
        _ctx: CodeCollabCallContext<'_>,
        _req: &crate::code_collab_v3_files::CodeCollabV3SaveRequest,
        _budget: CodeCollabV3MessageBudget,
    ) -> PortResult<crate::code_collab_v3_files::CodeCollabV3SaveResponse> {
        Ok(
            crate::code_collab_v3_files::CodeCollabV3SaveResponse::error(
                crate::code_collab_v3::CodeCollabV3ErrorCode::Unavailable,
            ),
        )
    }

    fn v3_diff_read(
        &self,
        _ctx: CodeCollabCallContext<'_>,
        _req: &crate::code_collab_v3_diff::CodeCollabV3DiffReadRequest,
        _budget: CodeCollabV3MessageBudget,
    ) -> PortResult<crate::code_collab_v3_diff::CodeCollabV3DiffReadResponse> {
        Ok(
            crate::code_collab_v3_diff::CodeCollabV3DiffReadResponse::error(
                crate::code_collab_v3::CodeCollabV3ErrorCode::Unavailable,
            ),
        )
    }

    fn v3_streams_query(
        &self,
        _caller: &crate::code_collab_v3::CodeCollabV3VerifiedStreamsCaller,
        _req: &crate::code_collab_v3::CodeCollabV3QueryRequest,
        _budget: CodeCollabV3MessageBudget,
    ) -> PortResult<crate::code_collab_v3::CodeCollabV3QueryResponse> {
        Ok(crate::code_collab_v3::CodeCollabV3QueryResponse::error(
            crate::code_collab_v3::CodeCollabV3ErrorCode::Unavailable,
        ))
    }

    fn v3_e2ee_diff(
        &self,
        _ctx: CodeCollabCallContext<'_>,
        _caller_is_owner: bool,
        _req: &crate::code_collab_v3::CodeCollabV3DiffRequest,
        _budget: CodeCollabV3MessageBudget,
    ) -> PortResult<crate::code_collab_v3::CodeCollabV3DiffResponse> {
        Ok(crate::code_collab_v3::CodeCollabV3DiffResponse::error(
            crate::code_collab_v3::CodeCollabV3ErrorCode::Unavailable,
        ))
    }

    fn v3_e2ee_diff_read(
        &self,
        _ctx: CodeCollabCallContext<'_>,
        _caller_is_owner: bool,
        _req: &crate::code_collab_v3_diff::CodeCollabV3DiffReadRequest,
        _budget: CodeCollabV3MessageBudget,
    ) -> PortResult<crate::code_collab_v3_diff::CodeCollabV3DiffReadResponse> {
        Ok(
            crate::code_collab_v3_diff::CodeCollabV3DiffReadResponse::error(
                crate::code_collab_v3::CodeCollabV3ErrorCode::Unavailable,
            ),
        )
    }

    fn v3_streams_diff(
        &self,
        _caller: &crate::code_collab_v3::CodeCollabV3VerifiedStreamsCaller,
        _req: &crate::code_collab_v3::CodeCollabV3DiffRequest,
        _budget: CodeCollabV3MessageBudget,
    ) -> PortResult<crate::code_collab_v3::CodeCollabV3DiffResponse> {
        Ok(crate::code_collab_v3::CodeCollabV3DiffResponse::error(
            crate::code_collab_v3::CodeCollabV3ErrorCode::Unavailable,
        ))
    }

    fn v3_streams_read(
        &self,
        _caller: &crate::code_collab_v3::CodeCollabV3VerifiedStreamsCaller,
        _req: &crate::code_collab_v3_files::CodeCollabV3ReadRequest,
        _budget: CodeCollabV3MessageBudget,
    ) -> PortResult<crate::code_collab_v3_files::CodeCollabV3ReadResponse> {
        Ok(
            crate::code_collab_v3_files::CodeCollabV3ReadResponse::error(
                crate::code_collab_v3::CodeCollabV3ErrorCode::UnsupportedBeforeDispatch,
            ),
        )
    }

    fn v3_streams_diff_read(
        &self,
        _caller: &crate::code_collab_v3::CodeCollabV3VerifiedStreamsCaller,
        _req: &crate::code_collab_v3_diff::CodeCollabV3DiffReadRequest,
        _budget: CodeCollabV3MessageBudget,
    ) -> PortResult<crate::code_collab_v3_diff::CodeCollabV3DiffReadResponse> {
        Ok(
            crate::code_collab_v3_diff::CodeCollabV3DiffReadResponse::error(
                crate::code_collab_v3::CodeCollabV3ErrorCode::UnsupportedBeforeDispatch,
            ),
        )
    }

    /// All save operations require a verified machine write grant. Recheck
    /// `guard` under the physical path lock immediately before replacing a file.
    fn v3_streams_save(
        &self,
        _caller: &crate::code_collab_v3::CodeCollabV3VerifiedStreamsCaller,
        _req: &crate::code_collab_v3_files::CodeCollabV3SaveRequest,
        _budget: CodeCollabV3MessageBudget,
        _guard: &(dyn Fn() -> bool + Sync),
    ) -> PortResult<crate::code_collab_v3_files::CodeCollabV3SaveResponse> {
        Ok(
            crate::code_collab_v3_files::CodeCollabV3SaveResponse::error(
                crate::code_collab_v3::CodeCollabV3ErrorCode::UnsupportedBeforeDispatch,
            ),
        )
    }

    /// Check ledger readiness only for opted-in registration and saves.
    fn v3_streams_save_ready(&self) -> bool {
        false
    }

    /// Declares the plain-Streams read capabilities implemented by this handler.
    fn v3_streams_capabilities(&self) -> crate::code_collab_v3::CodeCollabV3Capabilities {
        crate::code_collab_v3::CodeCollabV3Capabilities::streams_list()
    }

    fn v3_host_instance(&self) -> Option<String> {
        None
    }

    fn purge_v3_principal_caches(
        &self,
        _workspace_id: &WorkspaceId,
        _session_id: &str,
        _principal_key: &str,
    ) {
    }

    /// Returns `true` only when `(session_id, root_id)` is provably exclusive to this session
    /// (dedicated worktree distinct from shared project root, or per-session chat directory).
    /// Fails closed (`Ok(false)`) when isolation cannot be proven.
    fn v3_root_is_session_exclusive(
        &self,
        _ctx: CodeCollabCallContext<'_>,
        _session_id: &str,
        _root_id: &str,
    ) -> PortResult<bool> {
        Ok(false)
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

    fn v3_open_dir_scanner(
        &self,
        _root: &Path,
        _relative_path: &str,
    ) -> Result<
        Box<dyn crate::code_collab_v3::CodeCollabV3DirScanner>,
        crate::code_collab_v3::CodeCollabV3ScanError,
    > {
        Err(crate::code_collab_v3::CodeCollabV3ScanError::Unavailable)
    }

    fn v3_open_search_scanner(
        &self,
        _root: &Path,
        _query: &str,
    ) -> Result<
        Box<dyn crate::code_collab_v3::CodeCollabV3SearchScanner>,
        crate::code_collab_v3::CodeCollabV3ScanError,
    > {
        Err(crate::code_collab_v3::CodeCollabV3ScanError::Unavailable)
    }

    fn v3_check_paths(
        &self,
        _root: &Path,
        _paths: &[String],
    ) -> Result<
        Vec<crate::code_collab_v3::CodeCollabV3CheckEntryKind>,
        crate::code_collab_v3::CodeCollabV3ScanError,
    > {
        Err(crate::code_collab_v3::CodeCollabV3ScanError::Unavailable)
    }

    fn resolve_v3_diff_base(
        &self,
        _root: &Path,
        _scope: CodeCollabAllChangesScope,
        _base_branch: Option<&str>,
    ) -> Result<CodeCollabV3GitBase, CodeCollabDiffUnavailableReason> {
        Err(CodeCollabDiffUnavailableReason::BaseUnavailable)
    }
    fn list_v3_git_changes(
        &self,
        _root: &Path,
        _base: &str,
        _head: &str,
        _max_entries: usize,
    ) -> Result<CodeCollabV3GitChangeList, CodeCollabV3GitDiffError> {
        Err(CodeCollabV3GitDiffError::Unavailable(
            CodeCollabDiffUnavailableReason::BaseUnavailable,
        ))
    }
    fn hydrate_v3_git_diff_entries(
        &self,
        _root: &Path,
        _base: &str,
        _items: &[CodeCollabV3GitChangeCandidate],
        _max_raw_bytes: usize,
    ) -> CodeCollabRpcResult<Vec<CodeCollabV3DiffEntry>> {
        Err(unavailable())
    }
    fn probe_v3_non_git_diff_entries(
        &self,
        _root: &Path,
        _items: &[NonGitCurrentDiffDescriptor],
        _max_raw_bytes: usize,
    ) -> CodeCollabRpcResult<Vec<CodeCollabV3DiffEntry>> {
        Err(unavailable())
    }

    /// Inspects a workspace file for `v3-query(kind:file)` with bounded prefix sniffing or
    /// streaming SHA-256 verification when `require_digest` is true.
    ///
    /// `max_binary_bytes` bounds binary/chunked handles (up to 5 MiB for single-preview or
    /// `require_digest: true`, and up to 100 MiB for authorized chunked reads with
    /// `require_digest: false`).
    fn v3_inspect_file(
        &self,
        _root: &Path,
        _rel_path: &str,
        _require_digest: bool,
        _max_binary_bytes: u64,
    ) -> Result<
        crate::code_collab_v3_files::CodeCollabV3FileInspection,
        crate::code_collab_v3::CodeCollabV3ErrorCode,
    > {
        Err(crate::code_collab_v3::CodeCollabV3ErrorCode::Unavailable)
    }

    /// Reads an exact bounded byte range `[offset, offset + length)` while verifying the file's
    /// identity matches `expected_identity` before and after the read.
    fn v3_read_file_range(
        &self,
        _root: &Path,
        _rel_path: &str,
        _expected_identity: &crate::code_collab_v3_files::CodeCollabV3FileIdentity,
        _offset: u64,
        _length: usize,
    ) -> Result<Vec<u8>, crate::code_collab_v3::CodeCollabV3ErrorCode> {
        Err(crate::code_collab_v3::CodeCollabV3ErrorCode::Unavailable)
    }

    /// Encodes a single raw block (<= 64 KiB) using `raw` or single-member `gzip` based on
    /// `allow_gzip` and net size reduction.
    fn v3_encode_block(
        &self,
        _raw: &[u8],
        _allow_gzip: bool,
    ) -> Result<
        crate::code_collab_v3_files::CodeCollabV3EncodedBlock,
        crate::code_collab_v3::CodeCollabV3ErrorCode,
    > {
        Err(crate::code_collab_v3::CodeCollabV3ErrorCode::Unavailable)
    }

    /// Performs one bounded scanning step for `locateLine`, handling cross-chunk CRLF and
    /// ignoring U+2028/U+2029.
    #[allow(clippy::too_many_arguments)]
    fn v3_locate_line_step(
        &self,
        _root: &Path,
        _rel_path: &str,
        _expected_identity: &crate::code_collab_v3_files::CodeCollabV3FileIdentity,
        _target_line: u64,
        _start_offset: u64,
        _start_line: u64,
        _prev_was_cr: bool,
        _max_scan_bytes: usize,
    ) -> Result<
        crate::code_collab_v3_files::CodeCollabV3LocateStepResult,
        crate::code_collab_v3::CodeCollabV3ErrorCode,
    > {
        Err(crate::code_collab_v3::CodeCollabV3ErrorCode::Unavailable)
    }

    /// Initializes the durable SQLite save ledger during host lifecycle startup (never on pure read).
    fn v3_save_ledger_init(&self, _ledger_path: &Path) -> bool {
        false
    }

    /// Pure-read probe verifying an already-initialized save ledger exists on disk without
    /// creating directories or databases.
    fn v3_save_ledger_probe(&self, _ledger_path: &Path) -> bool {
        false
    }

    /// Reads an existing durable save ledger record by `save_id` (fail-closed on I/O or DB error).
    fn v3_save_ledger_get(
        &self,
        _ledger_path: &Path,
        _save_id: &str,
    ) -> Result<
        Option<crate::code_collab_v3_files::CodeCollabV3SaveLedgerRecord>,
        crate::code_collab_v3::CodeCollabV3ErrorCode,
    > {
        Err(crate::code_collab_v3::CodeCollabV3ErrorCode::Unavailable)
    }

    /// Atomically claims a `save_id` inside `BEGIN IMMEDIATE` if absent; never overwrites an
    /// existing record (terminal, committing, or unknown).
    fn v3_save_ledger_claim(
        &self,
        _ledger_path: &Path,
        _record: &crate::code_collab_v3_files::CodeCollabV3SaveLedgerRecord,
        _now_ms: i64,
    ) -> Result<
        crate::code_collab_v3_files::CodeCollabV3SaveClaimOutcome,
        crate::code_collab_v3::CodeCollabV3ErrorCode,
    > {
        Err(crate::code_collab_v3::CodeCollabV3ErrorCode::Unavailable)
    }

    /// Transitions a `committing` record owned by `expected_host_instance` and
    /// `expected_intent_hash` to an immutable terminal or `unknown` state.
    #[allow(clippy::too_many_arguments)]
    fn v3_save_ledger_finalize(
        &self,
        _ledger_path: &Path,
        _save_id: &str,
        _expected_host_instance: &str,
        _expected_intent_hash: &str,
        _new_state: crate::code_collab_v3_files::CodeCollabV3SaveLedgerState,
        _receipt_json: Option<&str>,
        _updated_at_ms: i64,
    ) -> Result<bool, crate::code_collab_v3::CodeCollabV3ErrorCode> {
        Err(crate::code_collab_v3::CodeCollabV3ErrorCode::Unavailable)
    }

    /// Executes the locked, conditional, durable atomic replacement for `v3-save` (`single` or
    /// `commit`), sharing the same physical path lock as v2 `save-text`.
    #[allow(clippy::too_many_arguments)]
    fn v3_save_replace_file(
        &self,
        _root: &Path,
        _rel_path: &str,
        _base_version: &str,
        _base_digest: &str,
        _new_digest: &str,
        _format: Option<&CodeCollabTextFormat>,
        _bytes: &[u8],
        _temp_nonce: &str,
        _ledger_path: &Path,
        _committing_record: &crate::code_collab_v3_files::CodeCollabV3SaveLedgerRecord,
        _now_ms: i64,
        _fault_mode: crate::code_collab_v3_files::CodeCollabV3SaveFaultMode,
        _reverify_write_access: &(
             dyn Fn() -> Result<(), crate::code_collab_v3::CodeCollabV3ErrorCode> + Sync
         ),
    ) -> crate::code_collab_v3_files::CodeCollabV3SaveWriteOutcome {
        crate::code_collab_v3_files::CodeCollabV3SaveWriteOutcome::Error(
            crate::code_collab_v3::CodeCollabV3ErrorCode::Unavailable,
        )
    }

    fn read_v3_git_blob_verified(
        &self,
        _root: &Path,
        _oid: &str,
        _max_raw_bytes: usize,
    ) -> CodeCollabRpcResult<crate::code_collab_v3_diff::CodeCollabV3VerifiedFileRead> {
        Err(unavailable())
    }
    fn read_v3_disk_file_verified(
        &self,
        _root: &Path,
        _rel_path: &str,
        _expected_disk_version: Option<&str>,
        _max_raw_bytes: usize,
    ) -> CodeCollabRpcResult<crate::code_collab_v3_diff::CodeCollabV3VerifiedFileRead> {
        Err(unavailable())
    }
    fn read_v3_disk_range_verified(
        &self,
        _root: &Path,
        _rel_path: &str,
        _expected_disk_version: &str,
        _offset: u64,
        _length: usize,
    ) -> CodeCollabRpcResult<crate::code_collab_v3_diff::CodeCollabV3VerifiedFileRead> {
        Err(unavailable())
    }
}

pub fn parse_v3_diff_request(
    params: &Value,
) -> Result<CodeCollabV3DiffRequest, Box<CodeCollabV3DiffResponse>> {
    let req = CodeCollabV3DiffRequest::deserialize(params).map_err(|_| {
        Box::new(CodeCollabV3DiffResponse::error(
            CodeCollabV3ErrorCode::InvalidRequest,
        ))
    })?;
    validate_v3_diff_request(&req)?;
    Ok(req)
}

pub fn validate_v3_diff_request(
    req: &CodeCollabV3DiffRequest,
) -> Result<(), Box<CodeCollabV3DiffResponse>> {
    crate::code_collab_v3_diff::validate_v3_diff_request_extended(req)
}

/// Identifiers use the wire byte limit before any session or Turn lookup.
pub fn is_valid_v3_id(raw: &str) -> bool {
    !raw.trim().is_empty()
        && raw.len() <= CODE_COLLAB_V3_MAX_TOKEN_LEN
        && !raw.bytes().any(|b| b.is_ascii_control())
}

/// A member root includes its prefix in the same byte budget as the TS schema.
pub fn is_valid_v3_root_id(root_id: &str) -> bool {
    if root_id == "main" {
        return true;
    }
    let Some(id) = root_id.strip_prefix("member:") else {
        return false;
    };
    if id.is_empty()
        || root_id.len() > CODE_COLLAB_V3_MAX_TOKEN_LEN
        || matches!(id, "__proto__" | "constructor" | "prototype")
    {
        return false;
    }
    let mut bytes = id.bytes();
    let Some(first) = bytes.next() else {
        return false;
    };
    first.is_ascii_alphanumeric()
        && bytes.all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// Cursors and revisions are nonempty printable ASCII without spaces.
pub fn is_valid_v3_opaque_token(token: &str) -> bool {
    !token.is_empty()
        && token.len() <= CODE_COLLAB_V3_MAX_TOKEN_LEN
        && token.bytes().all(|b| b.is_ascii_graphic())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CodeCollabV3GitDiffError {
    Unavailable(CodeCollabDiffUnavailableReason),
    Busy,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CodeCollabV3GitBase {
    pub base: String,
    pub head: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct CodeCollabV3GitChangeCandidate {
    /// Lossless raw OS path bytes from Git NUL-terminated output.
    pub raw_path: Vec<u8>,
    pub raw_previous_path: Option<Vec<u8>>,
    /// Lossless UTF-8 display path for JSON (`unavailable` non-UTF-8 names use percent encoding).
    pub path: String,
    pub previous_path: Option<String>,
    pub is_non_utf8: bool,
    pub is_untracked: bool,
    pub git_status: String,
    pub old_mode: String,
    pub new_mode: String,
    pub old_oid: String,
    /// Worktree identity captured without reading the file body. Recheck before hydration.
    pub disk_version: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CodeCollabV3GitChangeList {
    pub base: String,
    pub head: String,
    pub entries: Vec<CodeCollabV3GitChangeCandidate>,
    pub limited_reason: Option<String>,
}

/// True when `raw` begins with a Windows drive root (`C:/` or `C:\`).
pub fn is_windows_drive_root(raw: &str) -> bool {
    let bytes = raw.as_bytes();
    bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && matches!(bytes[2], b'/' | b'\\')
}

/// Strip a single leading `/` or `\` from URL-style Windows drive paths
/// (`/D:/...`, `\D:\...`) without altering UNC (`//...`, `\\...`) paths.
pub fn strip_leading_slash_windows_drive(raw: &str) -> &str {
    raw.strip_prefix(['/', '\\'])
        .filter(|rest| is_windows_drive_root(rest))
        .unwrap_or(raw)
}
