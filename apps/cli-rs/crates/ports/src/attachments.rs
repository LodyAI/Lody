#![forbid(unsafe_code)]

use crate::error::PortResult;
use crate::identity::{SessionId, WorkspaceId};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;

pub const SESSION_IMAGE_MAX_SIZE_BYTES: u64 = 5 * 1024 * 1024;
pub const SESSION_LOCAL_IMAGE_MAX_SIZE_BYTES: u64 = 20 * 1024 * 1024;
pub const SESSION_FILE_MAX_SIZE_BYTES: u64 = 100 * 1024 * 1024;
pub const SESSION_FILE_MAX_COUNT: usize = 8;

/// Whether a session or attachment id is safe to use as one path segment under
/// the local `session-files` directory (workspace bundles pack and restore by it).
pub fn is_safe_session_file_segment(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 200
        && value != "."
        && value != ".."
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum LocalImageSource {
    Path { path: PathBuf },
    Base64 { base64: String },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrepareLocalImageRequest {
    pub workspace_id: WorkspaceId,
    pub session_id: SessionId,
    pub image_id: String,
    pub source: LocalImageSource,
    pub file_name: String,
    pub mime_type: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreparedSessionImage {
    pub image_id: String,
    pub transport: String,
    pub machine_id: String,
    pub local_image_id: String,
    pub mime_type: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file_name: Option<String>,
    pub size_bytes: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub width: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub height: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub storage_session_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolveLocalImageRequest {
    pub workspace_id: WorkspaceId,
    pub session_id: SessionId,
    pub image_id: String,
    pub local_image_id: Option<String>,
    pub storage_session_id: Option<String>,
    pub machine_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrepareAttachmentRequest {
    pub workspace_id: WorkspaceId,
    pub session_id: SessionId,
    pub path: PathBuf,
    pub kind: String,
    pub file_name: String,
    pub mime_type: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreparedAttachmentResult {
    #[serde(rename = "type")]
    pub attachment_type: String,
    pub machine_id: String,
    pub path: String,
    pub kind: String,
    pub file_name: String,
    pub mime_type: String,
    pub size_bytes: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolveLocalAttachmentRequest {
    pub workspace_id: WorkspaceId,
    pub session_id: SessionId,
    pub machine_id: String,
    pub path: PathBuf,
    pub kind: String,
    pub file_name: String,
    pub mime_type: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedLocalAttachment {
    pub path: PathBuf,
    pub size_bytes: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SendLocalFilesRequest {
    pub workspace_id: WorkspaceId,
    pub session_id: SessionId,
    pub paths: Vec<PathBuf>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SentLocalFileRecord {
    #[serde(rename = "type")]
    pub block_type: String,
    pub file_id: String,
    pub file_name: String,
    pub mime_type: String,
    pub size_bytes: u64,
    pub sha256: String,
    pub text_preview: bool,
    pub transport: String,
    pub machine_id: String,
    pub uploaded_at: u64,
}

pub trait SessionAttachmentPort: Send + Sync {
    fn prepare_local_image(
        &self,
        request: &PrepareLocalImageRequest,
    ) -> PortResult<PreparedSessionImage>;

    fn resolve_local_image(&self, request: &ResolveLocalImageRequest) -> PortResult<PathBuf>;

    fn prepare_attachment(
        &self,
        request: &PrepareAttachmentRequest,
    ) -> PortResult<PreparedAttachmentResult>;

    /// Validates and resolves a `local_attachment` reference on this machine at prompt use time.
    fn resolve_local_attachment(
        &self,
        request: &ResolveLocalAttachmentRequest,
    ) -> PortResult<ResolvedLocalAttachment>;

    fn send_local_files(
        &self,
        request: &SendLocalFilesRequest,
    ) -> PortResult<Vec<SentLocalFileRecord>>;
}
