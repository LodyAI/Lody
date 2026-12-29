#![forbid(unsafe_code)]

use crate::error::PortResult;
use crate::identity::{SessionId, WorkspaceId};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;

pub const SESSION_IMAGE_MAX_SIZE_BYTES: u64 = 5 * 1024 * 1024;
pub const SESSION_IMAGE_MAX_COUNT: usize = 8;
pub const SESSION_LOCAL_IMAGE_MAX_SIZE_BYTES: u64 = 20 * 1024 * 1024;
pub const SESSION_FILE_MAX_SIZE_BYTES: u64 = 100 * 1024 * 1024;
pub const SESSION_FILE_MAX_COUNT: usize = 8;
pub const SESSION_FILE_PART_SIZE_BYTES: usize = 16 * 1024 * 1024;
pub const SESSION_FILE_PREVIEW_SNIFF_BYTES: usize = 8 * 1024;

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
    /// The folder of a workspace that has one of its own. Its attachments move with it, so
    /// they are found there whatever path or machine a message recorded.
    fn workspace_folder(&self, _workspace_id: &WorkspaceId) -> Option<PathBuf> {
        None
    }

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

    /// Resolves the on-disk blob path of a locally stored `session/file-send-local` file, if present.
    fn resolve_local_sent_file(
        &self,
        _workspace_id: &WorkspaceId,
        _session_id: &SessionId,
        _storage_session_id: Option<&str>,
        _file_id: &str,
    ) -> PortResult<Option<PathBuf>> {
        Ok(None)
    }
}

/// Metadata for an image uploaded to the cloud session image store.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UploadedSessionImage {
    pub image_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub local_image_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub transport: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub machine_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub storage_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub download_url: Option<String>,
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
    #[serde(skip_serializing_if = "Option::is_none")]
    pub uploaded_at: Option<u64>,
}

/// Metadata for a downloadable file uploaded to the cloud session file store.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UploadedSessionFile {
    #[serde(rename = "type")]
    pub block_type: String,
    pub file_id: String,
    pub file_name: String,
    pub mime_type: String,
    pub size_bytes: u64,
    pub sha256: String,
    pub text_preview: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub storage_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub download_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub transport: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub storage_session_id: Option<String>,
    pub uploaded_at: u64,
}

/// Port for uploading and downloading plaintext cloud session images and files.
pub trait CloudAttachmentUploadPort: Send + Sync {
    /// Returns the base HTTP origin used to construct attachment download URLs, if available.
    fn base_url(&self) -> Option<&str> {
        None
    }

    /// Uploads a single local image file to the cloud session image store.
    fn upload_session_image(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        file_path: &std::path::Path,
        mime_type_hint: Option<&str>,
    ) -> PortResult<UploadedSessionImage>;

    /// Uploads a single local file to the cloud session file store (single-shot or multipart).
    fn upload_session_file(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        file_path: &std::path::Path,
        mime_type_hint: Option<&str>,
    ) -> PortResult<UploadedSessionFile>;

    /// Downloads plaintext cloud session file bytes when materializing a prompt attachment.
    fn download_session_file_bytes(
        &self,
        _workspace_id: &WorkspaceId,
        _session_id: &SessionId,
        _file_id: &str,
    ) -> PortResult<Vec<u8>> {
        Err(crate::error::PortError::with_code(
            crate::error::ErrorCode::CapabilityUnavailable,
            "cloud_attachment_download_unavailable",
        ))
    }

    /// Uploads one Today image asset (`POST /api/workspaces/:ws/today-assets/upload`,
    /// multipart `{assetId, file}`), plaintext workspaces; idempotent per `asset_id`.
    fn upload_today_asset(
        &self,
        _workspace_id: &WorkspaceId,
        _asset_id: &str,
        _mime_type: &str,
        _bytes: &[u8],
    ) -> PortResult<()> {
        Err(crate::error::PortError::with_code(
            crate::error::ErrorCode::CapabilityUnavailable,
            "today_asset_upload_unavailable",
        ))
    }

    /// Downloads one plaintext Today image asset (`GET /api/workspaces/:ws/today-assets/:assetId`).
    fn download_today_asset(
        &self,
        _workspace_id: &WorkspaceId,
        _asset_id: &str,
    ) -> PortResult<Vec<u8>> {
        Err(crate::error::PortError::with_code(
            crate::error::ErrorCode::CapabilityUnavailable,
            "today_asset_download_unavailable",
        ))
    }

    /// Downloads plaintext cloud session image bytes when materializing a prompt attachment.
    fn download_session_image_bytes(
        &self,
        _workspace_id: &WorkspaceId,
        _session_id: &SessionId,
        _image_id: &str,
    ) -> PortResult<Vec<u8>> {
        Err(crate::error::PortError::with_code(
            crate::error::ErrorCode::CapabilityUnavailable,
            "cloud_attachment_download_unavailable",
        ))
    }
}
