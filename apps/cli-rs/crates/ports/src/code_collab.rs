#![forbid(unsafe_code)]

use crate::error::PortResult;
use crate::identity::{SessionId, VerifiedPrincipal, WorkspaceId};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;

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
}
