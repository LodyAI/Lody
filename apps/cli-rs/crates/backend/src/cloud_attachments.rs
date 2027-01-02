#![forbid(unsafe_code)]

use crate::cloud_link::SecretString;
use crate::{
    classify_http_status_error, classify_transport_error, convex_client, parse_retry_after_ms,
};
use lody_core::ServerProfile;
use lody_ports::{
    BackendNetworkPolicy, CloudAttachmentUploadPort, ErrorCode, PortError, PortErrorKind,
    PortResult, SESSION_FILE_MAX_SIZE_BYTES, SESSION_FILE_PART_SIZE_BYTES,
    SESSION_FILE_PREVIEW_SNIFF_BYTES, SESSION_IMAGE_MAX_SIZE_BYTES, SessionId, UploadedSessionFile,
    UploadedSessionImage, WorkspaceId, encode_uri_component,
};
use parking_lot::RwLock;
use reqwest::{Client, Method, Response};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::fs::{self, File};
use std::io::{BufReader, Read, Seek, SeekFrom};
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

const ATTACHMENT_HTTP_TIMEOUT_SECS: u64 = 600;
const ATTACHMENT_CONNECT_TIMEOUT_MS: u64 = 10_000;
const SESSION_FILE_MAX_PART_RETRIES: usize = 3;
const STREAM_CHUNK_BYTES: usize = 64 * 1024;
const DEFAULT_BINARY_MIME: &str = "application/octet-stream";

static BOUNDARY_SEQ: AtomicU64 = AtomicU64::new(1);

#[path = "cloud_today_assets.rs"]
mod today_assets;

/// Configuration required to upload plaintext cloud session images and files.
#[derive(Clone)]
pub struct CloudAttachmentClient {
    api_base_url: String,
    bearer_token: Option<SecretString>,
    shared_convex: Option<Arc<RwLock<Arc<convex_client::ConvexAsyncClient>>>>,
    http: Client,
    multipart_part_size_bytes: usize,
}

impl std::fmt::Debug for CloudAttachmentClient {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("CloudAttachmentClient")
            .field("api_base_url", &self.api_base_url)
            .field(
                "has_token",
                &(self.bearer_token.is_some() || self.shared_convex.is_some()),
            )
            .field("multipart_part_size_bytes", &self.multipart_part_size_bytes)
            .finish()
    }
}

impl CloudAttachmentClient {
    /// Creates a new plaintext cloud attachment HTTP client.
    pub fn new(
        api_base_url: &str,
        bearer_token: Option<String>,
        network: &BackendNetworkPolicy,
    ) -> PortResult<Self> {
        let base = api_base_url.trim().trim_end_matches('/').to_string();
        if base.is_empty() {
            return Err(PortError::with_code(
                ErrorCode::InvalidInput,
                "cloud attachment api_base_url must not be empty",
            ));
        }
        let token = bearer_token
            .map(|t| t.trim().to_string())
            .filter(|t| !t.is_empty())
            .map(SecretString::new);
        let connect_timeout = Duration::from_millis(
            network
                .connect_timeout_ms
                .unwrap_or(ATTACHMENT_CONNECT_TIMEOUT_MS)
                .clamp(500, 60_000),
        );
        let mut builder = Client::builder()
            .connect_timeout(connect_timeout)
            .timeout(Duration::from_secs(ATTACHMENT_HTTP_TIMEOUT_SECS))
            .user_agent("lody-cli-rs");
        builder = builder.proxy(convex_client::build_http_proxy(network)?);
        for cert in convex_client::load_custom_ca_certificates(network)? {
            builder = builder.add_root_certificate(cert);
        }
        let http = builder
            .build()
            .map_err(|e| PortError::new(PortErrorKind::Unavailable, format!("http client: {e}")))?;
        Ok(Self {
            api_base_url: base,
            bearer_token: token,
            shared_convex: None,
            http,
            multipart_part_size_bytes: SESSION_FILE_PART_SIZE_BYTES,
        })
    }

    pub fn with_shared_convex(
        mut self,
        shared_convex: Arc<RwLock<Arc<convex_client::ConvexAsyncClient>>>,
    ) -> Self {
        self.shared_convex = Some(shared_convex);
        self
    }

    /// Builds a [`CloudAttachmentClient`] from a [`ServerProfile`] and optional bearer token.
    pub fn from_profile(profile: &ServerProfile, bearer_token: Option<String>) -> PortResult<Self> {
        Self::new(api_origin(profile), bearer_token, &profile.network)
    }

    /// Builds a [`CloudAttachmentClient`] from resolved environment and local credentials, if configured.
    pub fn from_env_and_data_dir(
        env: &crate::cloud_config::CloudEnvConfig,
        data_dir: &Path,
    ) -> Option<Self> {
        let cfg = crate::cloud_config::CloudSessionConfig::resolve(env, data_dir)?;
        Self::new(&cfg.api_base_url, Some(cfg.credentials.token), &cfg.network).ok()
    }

    /// Overrides the single-shot vs multipart threshold (useful for deterministic testing).
    pub fn with_multipart_part_size_bytes(mut self, part_size_bytes: usize) -> Self {
        self.multipart_part_size_bytes = part_size_bytes.max(1);
        self
    }

    fn current_token_string(&self) -> Option<String> {
        if let Some(shared) = &self.shared_convex {
            let convex = Arc::clone(&shared.read());
            let trimmed = convex.config().credentials.token.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
        self.bearer_token
            .as_ref()
            .map(|s| s.expose_secret().trim().to_string())
            .filter(|t| !t.is_empty())
    }

    fn require_token(&self) -> PortResult<String> {
        self.current_token_string().ok_or_else(|| {
            PortError::with_code(
                ErrorCode::CapabilityUnavailable,
                "cloud_attachment_upload_unavailable: missing authentication token",
            )
        })
    }

    fn redact_text(&self, text: &str) -> String {
        let Some(raw) = self.current_token_string() else {
            return text.to_string();
        };
        if raw.is_empty() || !text.contains(&raw) {
            return text.to_string();
        }
        text.replace(&raw, "[REDACTED]")
    }

    fn run_sync<F, T>(fut: F) -> PortResult<T>
    where
        F: std::future::Future<Output = PortResult<T>> + Send,
        T: Send,
    {
        match tokio::runtime::Handle::try_current() {
            Ok(handle) if handle.runtime_flavor() == tokio::runtime::RuntimeFlavor::MultiThread => {
                tokio::task::block_in_place(|| handle.block_on(fut))
            }
            Ok(_) | Err(_) => std::thread::scope(|scope| {
                scope
                    .spawn(|| {
                        let rt = tokio::runtime::Builder::new_current_thread()
                            .enable_all()
                            .build()
                            .map_err(|e| {
                                PortError::new(
                                    PortErrorKind::Internal,
                                    format!("cloud attachment runtime init failed: {e}"),
                                )
                            })?;
                        rt.block_on(fut)
                    })
                    .join()
                    .map_err(|_| {
                        PortError::new(PortErrorKind::Internal, "cloud attachment thread panicked")
                    })?
            }),
        }
    }

    async fn send_checked(
        &self,
        context: &str,
        response: Result<Response, reqwest::Error>,
    ) -> PortResult<Response> {
        let resp = response.map_err(|e| {
            let err = classify_transport_error(context, e);
            let sanitized = self.redact_text(&err.to_string());
            PortError::with_code(err.code(), sanitized).with_disposition(err.disposition)
        })?;
        let status = resp.status();
        if !status.is_success() {
            let retry_after = parse_retry_after_ms(resp.headers());
            let body = self.redact_text(&resp.text().await.unwrap_or_default());
            return Err(classify_http_status_error(
                context,
                status,
                &body,
                retry_after,
            ));
        }
        Ok(resp)
    }

    fn upload_file_single_shot(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        file_path: &Path,
        meta: &ValidatedUploadFile,
    ) -> PortResult<UploadedSessionFile> {
        let token = self.require_token()?.to_string();
        let url = format!(
            "{}/api/workspaces/{}/session-files/upload",
            self.api_base_url,
            encode_uri_component(&workspace_id.0)
        );
        let bytes = read_regular_file_bytes(file_path, meta.size_bytes)?;
        let body: Value = Self::run_sync(async {
            let resp = self
                .send_checked(
                    "cloud_attachment.upload_file",
                    self.http
                        .post(&url)
                        .bearer_auth(&token)
                        .header("x-session-id", &session_id.0)
                        .header("x-file-name", encode_uri_component(&meta.file_name))
                        .header("x-file-mime-type", &meta.mime_type)
                        .header("x-file-sha256", &meta.sha256)
                        .header("x-file-size-bytes", meta.size_bytes.to_string())
                        .header("x-file-text-preview", meta.text_preview.to_string())
                        .header(reqwest::header::CONTENT_TYPE, DEFAULT_BINARY_MIME)
                        .body(bytes)
                        .send()
                        .await,
                )
                .await?;
            resp.json().await.map_err(|e| {
                PortError::with_code(
                    ErrorCode::UpstreamUnavailable,
                    self.redact_text(&format!("Invalid file upload response JSON: {e}")),
                )
            })
        })?;
        parse_uploaded_file_response(&self.api_base_url, workspace_id, session_id, &body)
    }

    fn upload_file_multipart(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        file_path: &Path,
        meta: &ValidatedUploadFile,
    ) -> PortResult<UploadedSessionFile> {
        let token = self.require_token()?.to_string();
        let ws_encoded = encode_uri_component(&workspace_id.0);
        let create_url = format!(
            "{}/api/workspaces/{ws_encoded}/session-files/multipart/create",
            self.api_base_url
        );
        let created: MultipartCreateResponse = Self::run_sync(async {
            let create_resp = self
                .send_checked(
                    "cloud_attachment.multipart_create",
                    self.http
                        .post(&create_url)
                        .bearer_auth(&token)
                        .header("x-session-id", &session_id.0)
                        .header("x-file-name", encode_uri_component(&meta.file_name))
                        .header("x-file-mime-type", &meta.mime_type)
                        .header("x-file-sha256", &meta.sha256)
                        .header("x-file-size-bytes", meta.size_bytes.to_string())
                        .header("x-file-text-preview", meta.text_preview.to_string())
                        .send()
                        .await,
                )
                .await?;
            create_resp.json().await.map_err(|e| {
                PortError::with_code(
                    ErrorCode::UpstreamUnavailable,
                    self.redact_text(&format!("Invalid multipart create response: {e}")),
                )
            })
        })?;
        if created.upload_id.trim().is_empty() || created.file_id.trim().is_empty() {
            return Err(PortError::with_code(
                ErrorCode::UpstreamUnavailable,
                "Multipart create response missing uploadId or fileId",
            ));
        }
        let upload_id_enc = encode_uri_component(&created.upload_id);

        let upload_result = self.upload_multipart_parts_and_complete(
            &token,
            &ws_encoded,
            &upload_id_enc,
            &created.file_id,
            workspace_id,
            session_id,
            file_path,
            meta,
        );
        if upload_result.is_err() {
            let abort_url = format!(
                "{}/api/workspaces/{ws_encoded}/session-files/multipart/{upload_id_enc}",
                self.api_base_url
            );
            if let Err(err) = Self::run_sync(async {
                if let Err(err) = self
                    .http
                    .delete(&abort_url)
                    .bearer_auth(&token)
                    .header("x-session-id", &session_id.0)
                    .header("x-file-id", &created.file_id)
                    .send()
                    .await
                {
                    lody_telemetry::tracing::debug!(
                        error = %err,
                        "cloud_attachment.multipart_abort failed"
                    );
                }
                Ok(())
            }) {
                lody_telemetry::tracing::debug!(
                    error = %err,
                    "cloud_attachment.multipart_abort runtime failed"
                );
            }
        }
        upload_result
    }

    #[allow(clippy::too_many_arguments)]
    fn upload_multipart_parts_and_complete(
        &self,
        token: &str,
        ws_encoded: &str,
        upload_id_enc: &str,
        file_id: &str,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        file_path: &Path,
        meta: &ValidatedUploadFile,
    ) -> PortResult<UploadedSessionFile> {
        let part_size = self.multipart_part_size_bytes as u64;
        let part_count = meta.size_bytes.div_ceil(part_size);
        let mut handle = File::open(file_path).map_err(|e| {
            PortError::with_code(
                ErrorCode::UpstreamUnavailable,
                format!(
                    "Cannot open '{}' for multipart upload: {e}",
                    file_path.display()
                ),
            )
        })?;
        let mut completed_parts = Vec::with_capacity(part_count as usize);

        for part_number in 1..=part_count {
            let offset = (part_number - 1) * part_size;
            let remaining = meta.size_bytes.saturating_sub(offset);
            let length = remaining.min(part_size) as usize;
            handle.seek(SeekFrom::Start(offset)).map_err(|e| {
                PortError::with_code(
                    ErrorCode::UpstreamUnavailable,
                    format!("Seek failed for part {part_number}: {e}"),
                )
            })?;
            let mut buf = vec![0u8; length];
            handle.read_exact(&mut buf).map_err(|e| {
                PortError::with_code(
                    ErrorCode::UpstreamUnavailable,
                    format!("Short read for part {part_number}: {e}"),
                )
            })?;

            let part_url = format!(
                "{}/api/workspaces/{ws_encoded}/session-files/multipart/{upload_id_enc}/part/{part_number}",
                self.api_base_url
            );
            let mut last_err: Option<PortError> = None;
            let mut etag_opt: Option<String> = None;
            for _attempt in 1..=SESSION_FILE_MAX_PART_RETRIES {
                let buf_attempt = buf.clone();
                let res = Self::run_sync(async {
                    let resp = self
                        .send_checked(
                            "cloud_attachment.multipart_part",
                            self.http
                                .request(Method::PUT, &part_url)
                                .bearer_auth(token)
                                .header("x-session-id", &session_id.0)
                                .header("x-file-id", file_id)
                                .header("x-file-part-size-bytes", length.to_string())
                                .header(reqwest::header::CONTENT_TYPE, DEFAULT_BINARY_MIME)
                                .body(buf_attempt)
                                .send()
                                .await,
                        )
                        .await?;
                    resp.json::<MultipartPartResponse>().await.map_err(|e| {
                        PortError::with_code(
                            ErrorCode::UpstreamUnavailable,
                            format!("Part {part_number} returned invalid JSON: {e}"),
                        )
                    })
                });
                match res {
                    Ok(parsed) if !parsed.etag.trim().is_empty() => {
                        etag_opt = Some(parsed.etag);
                        break;
                    }
                    Ok(_) => {
                        last_err = Some(PortError::with_code(
                            ErrorCode::UpstreamUnavailable,
                            format!("Part {part_number} returned empty etag"),
                        ));
                    }
                    Err(e) => {
                        last_err = Some(e);
                    }
                }
            }
            let etag = etag_opt.ok_or_else(|| {
                last_err.unwrap_or_else(|| {
                    PortError::with_code(
                        ErrorCode::UpstreamUnavailable,
                        format!("Failed to upload part {part_number}"),
                    )
                })
            })?;
            completed_parts.push(json!({
                "partNumber": part_number,
                "etag": etag,
            }));
        }

        let complete_url = format!(
            "{}/api/workspaces/{ws_encoded}/session-files/multipart/{upload_id_enc}/complete",
            self.api_base_url
        );
        let body: Value = Self::run_sync(async {
            let complete_resp = self
                .send_checked(
                    "cloud_attachment.multipart_complete",
                    self.http
                        .post(&complete_url)
                        .bearer_auth(token)
                        .header("x-session-id", &session_id.0)
                        .header("x-file-id", file_id)
                        .json(&json!({ "parts": completed_parts }))
                        .send()
                        .await,
                )
                .await?;
            complete_resp.json().await.map_err(|e| {
                PortError::with_code(
                    ErrorCode::UpstreamUnavailable,
                    self.redact_text(&format!("Invalid multipart complete JSON: {e}")),
                )
            })
        })?;
        parse_uploaded_file_response(&self.api_base_url, workspace_id, session_id, &body)
    }
}

impl CloudAttachmentUploadPort for CloudAttachmentClient {
    fn base_url(&self) -> Option<&str> {
        Some(&self.api_base_url)
    }

    fn upload_session_image(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        file_path: &Path,
        mime_type_hint: Option<&str>,
    ) -> PortResult<UploadedSessionImage> {
        let token = self.require_token()?.to_string();
        let validated = validate_and_inspect_image(file_path, mime_type_hint)?;
        let upload_url = format!(
            "{}/api/workspaces/{}/session-images/upload",
            self.api_base_url,
            encode_uri_component(&workspace_id.0)
        );
        let boundary = build_multipart_boundary();
        let body = build_image_multipart_body(
            &boundary,
            &session_id.0,
            &validated.file_name,
            &validated.mime_type,
            &validated.bytes,
        );
        let json_body: Value = Self::run_sync(async {
            let resp = self
                .send_checked(
                    "cloud_attachment.upload_image",
                    self.http
                        .post(&upload_url)
                        .bearer_auth(&token)
                        .header(
                            reqwest::header::CONTENT_TYPE,
                            format!("multipart/form-data; boundary={boundary}"),
                        )
                        .body(body)
                        .send()
                        .await,
                )
                .await?;
            resp.json().await.map_err(|e| {
                PortError::with_code(
                    ErrorCode::UpstreamUnavailable,
                    self.redact_text(&format!("Invalid image upload response JSON: {e}")),
                )
            })
        })?;
        parse_uploaded_image_response(
            &self.api_base_url,
            workspace_id,
            session_id,
            &validated,
            &json_body,
        )
    }

    fn upload_session_file(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        file_path: &Path,
        mime_type_hint: Option<&str>,
    ) -> PortResult<UploadedSessionFile> {
        self.require_token()?;
        let validated = validate_and_inspect_file(file_path, mime_type_hint)?;
        if validated.size_bytes <= self.multipart_part_size_bytes as u64 {
            self.upload_file_single_shot(workspace_id, session_id, file_path, &validated)
        } else {
            self.upload_file_multipart(workspace_id, session_id, file_path, &validated)
        }
    }

    fn download_session_file_bytes(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        file_id: &str,
    ) -> PortResult<Vec<u8>> {
        let token = self.require_token()?.to_string();
        let url = format!(
            "{}/api/workspaces/{}/session-files/{}/{}",
            self.api_base_url,
            encode_uri_component(&workspace_id.0),
            encode_uri_component(&session_id.0),
            encode_uri_component(file_id)
        );
        Self::run_sync(async {
            let resp = self
                .send_checked(
                    "cloud_attachment.download_file",
                    self.http.get(&url).bearer_auth(&token).send().await,
                )
                .await?;
            resp.bytes().await.map(|b| b.to_vec()).map_err(|e| {
                PortError::with_code(
                    ErrorCode::UpstreamUnavailable,
                    self.redact_text(&format!("Failed to read downloaded file bytes: {e}")),
                )
            })
        })
    }

    fn upload_today_asset(
        &self,
        workspace_id: &WorkspaceId,
        asset_id: &str,
        mime_type: &str,
        bytes: &[u8],
    ) -> PortResult<()> {
        self.today_asset_upload(workspace_id, asset_id, mime_type, bytes)
    }

    fn download_today_asset(
        &self,
        workspace_id: &WorkspaceId,
        asset_id: &str,
    ) -> PortResult<Vec<u8>> {
        self.today_asset_get(workspace_id, asset_id)
    }

    fn download_session_image_bytes(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        image_id: &str,
    ) -> PortResult<Vec<u8>> {
        let token = self.require_token()?.to_string();
        let url = format!(
            "{}/api/workspaces/{}/session-images/{}/{}",
            self.api_base_url,
            encode_uri_component(&workspace_id.0),
            encode_uri_component(&session_id.0),
            encode_uri_component(image_id)
        );
        Self::run_sync(async {
            let resp = self
                .send_checked(
                    "cloud_attachment.download_image",
                    self.http.get(&url).bearer_auth(&token).send().await,
                )
                .await?;
            resp.bytes().await.map(|b| b.to_vec()).map_err(|e| {
                PortError::with_code(
                    ErrorCode::UpstreamUnavailable,
                    self.redact_text(&format!("Failed to read downloaded image bytes: {e}")),
                )
            })
        })
    }
}

/// The attachment and asset API origin (`blob_service_url`, falling back to `site_origin`,
/// then `server_origin`) serving `/api/workspaces/…` session image, session file, and Today
/// asset routes.
pub(crate) fn api_origin(profile: &ServerProfile) -> &str {
    profile
        .discovery
        .blob_service_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            profile
                .discovery
                .site_origin
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
        })
        .unwrap_or(profile.server_origin.as_str())
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MultipartCreateResponse {
    upload_id: String,
    file_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MultipartPartResponse {
    etag: String,
}

#[derive(Debug)]
struct ValidatedUploadImage {
    file_name: String,
    mime_type: String,
    size_bytes: u64,
    bytes: Vec<u8>,
}

#[derive(Debug)]
struct ValidatedUploadFile {
    file_name: String,
    mime_type: String,
    size_bytes: u64,
    sha256: String,
    text_preview: bool,
}

fn build_multipart_boundary() -> String {
    let seq = BOUNDARY_SEQ.fetch_add(1, Ordering::Relaxed);
    let pid = std::process::id();
    format!("----LodyUploadBoundary{pid:x}{seq:016x}")
}

fn sanitize_header_filename(name: &str, fallback: &str) -> String {
    let normalized = name.replace('\\', "/");
    let base = normalized.rsplit('/').next().unwrap_or(&normalized);
    let cleaned: String = base
        .chars()
        .map(|ch| {
            let code = ch as u32;
            if code < 0x20 || code == 0x7f || matches!(ch, '/' | '\\' | ':' | '"' | '\0') {
                '_'
            } else {
                ch
            }
        })
        .collect();
    let trimmed = cleaned.trim().trim_start_matches(['.', ' ']);
    let bounded: String = trimmed.chars().take(200).collect();
    let final_name = bounded.trim();
    if final_name.is_empty() {
        fallback.to_string()
    } else {
        final_name.to_string()
    }
}

fn build_image_multipart_body(
    boundary: &str,
    session_id: &str,
    file_name: &str,
    mime_type: &str,
    bytes: &[u8],
) -> Vec<u8> {
    let safe_name = sanitize_header_filename(file_name, "image");
    let mut out = Vec::with_capacity(bytes.len() + 512);
    out.extend_from_slice(
        format!(
            "--{boundary}\r\nContent-Disposition: form-data; name=\"sessionId\"\r\n\r\n{session_id}\r\n"
        )
        .as_bytes(),
    );
    out.extend_from_slice(
        format!(
            "--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{safe_name}\"\r\nContent-Type: {mime_type}\r\n\r\n"
        )
        .as_bytes(),
    );
    out.extend_from_slice(bytes);
    out.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
    out
}

fn ensure_regular_non_symlink_file(path: &Path, label: &str) -> PortResult<fs::Metadata> {
    let sym_meta = fs::symlink_metadata(path).map_err(|e| {
        let code = match e.kind() {
            std::io::ErrorKind::NotFound => ErrorCode::NotFound,
            std::io::ErrorKind::PermissionDenied => ErrorCode::Forbidden,
            _ => ErrorCode::InvalidInput,
        };
        PortError::with_code(
            code,
            format!("Cannot access {label} '{}': {e}", path.display()),
        )
    })?;
    if sym_meta.file_type().is_symlink() {
        return Err(PortError::with_code(
            ErrorCode::InvalidInput,
            format!("Refusing to upload symlink {label}: {}", path.display()),
        ));
    }
    if !sym_meta.is_file() {
        return Err(PortError::with_code(
            ErrorCode::InvalidInput,
            format!("Path is not a regular file: {}", path.display()),
        ));
    }
    Ok(sym_meta)
}

fn read_regular_file_bytes(path: &Path, expected_len: u64) -> PortResult<Vec<u8>> {
    let meta = ensure_regular_non_symlink_file(path, "file")?;
    if meta.len() != expected_len {
        return Err(PortError::with_code(
            ErrorCode::InvalidInput,
            format!(
                "File '{}' size changed during upload (expected {expected_len}, got {})",
                path.display(),
                meta.len()
            ),
        ));
    }
    fs::read(path).map_err(|e| {
        PortError::with_code(
            ErrorCode::UpstreamUnavailable,
            format!("Failed to read '{}': {e}", path.display()),
        )
    })
}

fn validate_and_inspect_image(
    path: &Path,
    mime_type_hint: Option<&str>,
) -> PortResult<ValidatedUploadImage> {
    let meta = ensure_regular_non_symlink_file(path, "image")?;
    let size = meta.len();
    if size == 0 {
        return Err(PortError::with_code(
            ErrorCode::InvalidInput,
            format!("Cannot upload an empty image: {}", path.display()),
        ));
    }
    if size > SESSION_IMAGE_MAX_SIZE_BYTES {
        return Err(PortError::with_code(
            ErrorCode::InvalidInput,
            format!(
                "Image exceeds 5 MB limit ({size} bytes > {SESSION_IMAGE_MAX_SIZE_BYTES} bytes): {}",
                path.display()
            ),
        ));
    }
    let bytes = read_regular_file_bytes(path, size)?;
    let non_empty_hint = mime_type_hint.map(str::trim).filter(|s| !s.is_empty());
    let mime_type =
        lody_ports::SessionImageMime::validate_for_upload(&bytes, Some(path), non_empty_hint)?
            .as_str()
            .to_string();
    let raw_name = path.file_name().and_then(|n| n.to_str()).unwrap_or("image");
    let file_name = sanitize_header_filename(raw_name, "image");
    Ok(ValidatedUploadImage {
        file_name,
        mime_type,
        size_bytes: bytes.len() as u64,
        bytes,
    })
}

fn validate_and_inspect_file(
    path: &Path,
    mime_type_hint: Option<&str>,
) -> PortResult<ValidatedUploadFile> {
    let meta = ensure_regular_non_symlink_file(path, "file")?;
    let size_bytes = meta.len();
    if size_bytes == 0 {
        return Err(PortError::with_code(
            ErrorCode::InvalidInput,
            format!("Cannot upload an empty file: {}", path.display()),
        ));
    }
    if size_bytes > SESSION_FILE_MAX_SIZE_BYTES {
        return Err(PortError::with_code(
            ErrorCode::InvalidInput,
            format!(
                "File exceeds 100 MB limit ({size_bytes} bytes > {SESSION_FILE_MAX_SIZE_BYTES} bytes): {}",
                path.display()
            ),
        ));
    }
    let raw_name = path.file_name().and_then(|n| n.to_str()).unwrap_or("file");
    let file_name = sanitize_header_filename(raw_name, "file");
    let mime_type = resolve_file_mime_type(path, mime_type_hint);

    let file = File::open(path).map_err(|e| {
        PortError::with_code(
            ErrorCode::UpstreamUnavailable,
            format!("Failed to open '{}': {e}", path.display()),
        )
    })?;
    let mut reader = BufReader::with_capacity(STREAM_CHUNK_BYTES, file);
    let mut hasher = Sha256::new();
    let mut sniff = Vec::with_capacity(SESSION_FILE_PREVIEW_SNIFF_BYTES);
    let mut buf = [0u8; STREAM_CHUNK_BYTES];
    let mut total_read: u64 = 0;

    loop {
        let n = reader.read(&mut buf).map_err(|e| {
            PortError::with_code(
                ErrorCode::UpstreamUnavailable,
                format!("Failed reading '{}': {e}", path.display()),
            )
        })?;
        if n == 0 {
            break;
        }
        total_read = total_read.saturating_add(n as u64);
        if total_read > SESSION_FILE_MAX_SIZE_BYTES {
            return Err(PortError::with_code(
                ErrorCode::InvalidInput,
                format!(
                    "File exceeds 100 MB limit while reading: {}",
                    path.display()
                ),
            ));
        }
        let slice = &buf[..n];
        hasher.update(slice);
        if sniff.len() < SESSION_FILE_PREVIEW_SNIFF_BYTES {
            let take = (SESSION_FILE_PREVIEW_SNIFF_BYTES - sniff.len()).min(n);
            sniff.extend_from_slice(&slice[..take]);
        }
    }
    if total_read == 0 {
        return Err(PortError::with_code(
            ErrorCode::InvalidInput,
            format!("Cannot upload an empty file: {}", path.display()),
        ));
    }
    let sha256 = hex::encode(hasher.finalize());
    let text_preview = is_text_previewable(&file_name, &mime_type, &sniff);

    Ok(ValidatedUploadFile {
        file_name,
        mime_type,
        size_bytes: total_read,
        sha256,
        text_preview,
    })
}

/// Resolves the canonical MIME type for an arbitrary file path and optional hint, matching TS
/// `SESSION_FILE_MIME_TYPE_BY_EXTENSION`.
pub fn resolve_file_mime_type(path: &Path, mime_type_hint: Option<&str>) -> String {
    if let Some(hint) = mime_type_hint.map(str::trim).filter(|s| !s.is_empty()) {
        let lower = hint
            .split(';')
            .next()
            .unwrap_or(hint)
            .trim()
            .to_ascii_lowercase();
        if !lower.is_empty() && lower != DEFAULT_BINARY_MIME {
            return lower;
        }
    }
    let ext = path
        .extension()
        .and_then(|s| s.to_str())
        .map(str::trim)
        .unwrap_or("")
        .to_ascii_lowercase();
    match ext.as_str() {
        "txt" | "text" | "log" | "env" | "ini" | "cfg" | "conf" | "properties" | "gitignore"
        | "gitattributes" | "editorconfig" | "diff" | "patch" | "rs" | "py" | "pyw" | "pyi"
        | "rb" | "go" | "java" | "kt" | "kts" | "swift" | "c" | "cc" | "cpp" | "cxx" | "h"
        | "hh" | "hpp" | "hxx" | "cs" | "php" | "sql" | "proto" | "tf" | "hcl" | "tex" | "rst"
        | "adoc" | "org" | "sh" | "bash" | "zsh" | "fish" | "ps1" | "bat" | "cmd" => {
            "text/plain".to_string()
        }
        "ts" | "tsx" | "mts" | "cts" => "text/typescript".to_string(),
        "js" | "jsx" | "mjs" | "cjs" => "text/javascript".to_string(),
        "md" | "mdx" | "markdown" => "text/markdown".to_string(),
        "csv" => "text/csv".to_string(),
        "tsv" => "text/tab-separated-values".to_string(),
        "html" | "htm" => "text/html".to_string(),
        "css" | "scss" | "sass" | "less" => "text/css".to_string(),
        "xml" => "application/xml".to_string(),
        "json" | "jsonc" | "json5" => "application/json".to_string(),
        "jsonl" | "ndjson" => "application/x-ndjson".to_string(),
        "yaml" | "yml" => "application/yaml".to_string(),
        "toml" => "application/toml".to_string(),
        "graphql" | "gql" => "application/graphql".to_string(),
        "pdf" => "application/pdf".to_string(),
        "zip" => "application/zip".to_string(),
        "gz" | "gzip" => "application/gzip".to_string(),
        "tar" => "application/x-tar".to_string(),
        "7z" => "application/x-7z-compressed".to_string(),
        "png" => "image/png".to_string(),
        "jpg" | "jpeg" => "image/jpeg".to_string(),
        "webp" => "image/webp".to_string(),
        "gif" => "image/gif".to_string(),
        "svg" => "image/svg+xml".to_string(),
        "mp3" => "audio/mpeg".to_string(),
        "wav" => "audio/wav".to_string(),
        "mp4" => "video/mp4".to_string(),
        "webm" => "video/webm".to_string(),
        "wasm" => "application/wasm".to_string(),
        _ => DEFAULT_BINARY_MIME.to_string(),
    }
}

/// Checks whether a file should allow inline text preview, matching `packages/shared/src/session-file-text.ts`.
pub fn is_text_previewable(file_name: &str, mime_type: &str, sample: &[u8]) -> bool {
    let lower_mime = mime_type
        .split(';')
        .next()
        .unwrap_or(mime_type)
        .trim()
        .to_ascii_lowercase();
    if lower_mime.starts_with("text/")
        || matches!(
            lower_mime.as_str(),
            "application/json"
                | "application/ld+json"
                | "application/x-ndjson"
                | "application/xml"
                | "application/xhtml+xml"
                | "application/javascript"
                | "application/typescript"
                | "application/yaml"
                | "application/x-yaml"
                | "application/toml"
                | "application/graphql"
                | "application/x-sh"
                | "image/svg+xml"
        )
    {
        return !has_disallowed_binary_control_bytes(trimmed_utf8_prefix(sample))
            && std::str::from_utf8(trimmed_utf8_prefix(sample)).is_ok();
    }

    let base = file_name
        .replace('\\', "/")
        .rsplit('/')
        .next()
        .unwrap_or(file_name)
        .trim()
        .to_ascii_lowercase();
    let known_filenames: HashSet<&'static str> = [
        "readme",
        "license",
        "changelog",
        "makefile",
        "dockerfile",
        ".gitignore",
        ".gitattributes",
        ".editorconfig",
        ".npmrc",
        ".nvmrc",
        ".prettierrc",
        ".eslintrc",
        ".env",
    ]
    .into_iter()
    .collect();
    let known_text_ext = Path::new(&base)
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|ext| {
            matches!(
                ext,
                "txt"
                    | "text"
                    | "log"
                    | "md"
                    | "mdx"
                    | "markdown"
                    | "csv"
                    | "tsv"
                    | "json"
                    | "jsonc"
                    | "json5"
                    | "jsonl"
                    | "ndjson"
                    | "yaml"
                    | "yml"
                    | "toml"
                    | "ini"
                    | "cfg"
                    | "conf"
                    | "env"
                    | "properties"
                    | "xml"
                    | "svg"
                    | "html"
                    | "htm"
                    | "css"
                    | "scss"
                    | "sass"
                    | "less"
                    | "js"
                    | "jsx"
                    | "mjs"
                    | "cjs"
                    | "ts"
                    | "tsx"
                    | "mts"
                    | "cts"
                    | "py"
                    | "pyw"
                    | "pyi"
                    | "rb"
                    | "rs"
                    | "go"
                    | "java"
                    | "kt"
                    | "kts"
                    | "swift"
                    | "c"
                    | "cc"
                    | "cpp"
                    | "cxx"
                    | "h"
                    | "hh"
                    | "hpp"
                    | "hxx"
                    | "cs"
                    | "php"
                    | "sh"
                    | "bash"
                    | "zsh"
                    | "fish"
                    | "ps1"
                    | "bat"
                    | "cmd"
                    | "sql"
                    | "graphql"
                    | "gql"
                    | "proto"
                    | "tf"
                    | "hcl"
                    | "diff"
                    | "patch"
                    | "tex"
                    | "rst"
                    | "adoc"
                    | "org"
            )
        });
    if !known_text_ext
        && !known_filenames.contains(base.as_str())
        && !lower_mime.is_empty()
        && lower_mime != DEFAULT_BINARY_MIME
    {
        return false;
    }

    let prefix = trimmed_utf8_prefix(sample);
    if prefix.is_empty() {
        return known_text_ext || known_filenames.contains(base.as_str());
    }
    !has_disallowed_binary_control_bytes(prefix) && std::str::from_utf8(prefix).is_ok()
}

/// Drops up to 3 trailing bytes if a fixed-size sniff window cut a multi-byte UTF-8 codepoint.
fn trimmed_utf8_prefix(bytes: &[u8]) -> &[u8] {
    if bytes.is_empty() {
        return bytes;
    }
    for trim in 0..=3usize.min(bytes.len()) {
        let candidate = &bytes[..bytes.len() - trim];
        if std::str::from_utf8(candidate).is_ok() {
            return candidate;
        }
    }
    bytes
}

fn has_disallowed_binary_control_bytes(bytes: &[u8]) -> bool {
    bytes
        .iter()
        .any(|&b| b == 0 || (b < 0x20 && !matches!(b, b'\t' | b'\n' | b'\r' | 0x08 | 0x0c)))
}

fn parse_uploaded_image_response(
    api_base_url: &str,
    workspace_id: &WorkspaceId,
    session_id: &SessionId,
    validated: &ValidatedUploadImage,
    body: &Value,
) -> PortResult<UploadedSessionImage> {
    let image = body.get("image").filter(|v| v.is_object()).ok_or_else(|| {
        PortError::with_code(
            ErrorCode::UpstreamUnavailable,
            "Invalid image upload payload: missing image object",
        )
    })?;
    let image_id = image
        .get("imageId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            PortError::with_code(
                ErrorCode::UpstreamUnavailable,
                "Invalid image upload payload: missing imageId",
            )
        })?
        .to_string();
    let download_url = image
        .get("downloadUrl")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .unwrap_or_else(|| {
            format!(
                "{}/api/workspaces/{}/session-images/{}/{}",
                api_base_url,
                encode_uri_component(&workspace_id.0),
                encode_uri_component(&session_id.0),
                encode_uri_component(&image_id)
            )
        });
    Ok(UploadedSessionImage {
        image_id,
        local_image_id: image
            .get("localImageId")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned),
        transport: image
            .get("transport")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned),
        machine_id: image
            .get("machineId")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned),
        storage_id: image
            .get("storageId")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned),
        url: image
            .get("url")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned),
        download_url: Some(download_url),
        mime_type: image
            .get("mimeType")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .map(ToOwned::to_owned)
            .unwrap_or_else(|| validated.mime_type.clone()),
        file_name: image
            .get("fileName")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned)
            .or_else(|| Some(validated.file_name.clone())),
        size_bytes: image
            .get("sizeBytes")
            .and_then(Value::as_u64)
            .unwrap_or(validated.size_bytes),
        width: image
            .get("width")
            .and_then(Value::as_u64)
            .and_then(|v| u32::try_from(v).ok()),
        height: image
            .get("height")
            .and_then(Value::as_u64)
            .and_then(|v| u32::try_from(v).ok()),
        storage_session_id: image
            .get("storageSessionId")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned),
        uploaded_at: image.get("uploadedAt").and_then(Value::as_u64),
    })
}

fn parse_uploaded_file_response(
    api_base_url: &str,
    workspace_id: &WorkspaceId,
    session_id: &SessionId,
    body: &Value,
) -> PortResult<UploadedSessionFile> {
    let file = body.get("file").filter(|v| v.is_object()).ok_or_else(|| {
        PortError::with_code(
            ErrorCode::UpstreamUnavailable,
            "Invalid file upload payload: missing file object",
        )
    })?;
    let mut parsed: UploadedSessionFile = serde_json::from_value(file.clone()).map_err(|e| {
        PortError::with_code(
            ErrorCode::UpstreamUnavailable,
            format!("Invalid file upload payload: {e}"),
        )
    })?;
    if parsed.block_type.trim().is_empty() {
        parsed.block_type = "file".to_string();
    }
    if parsed.file_id.trim().is_empty() {
        return Err(PortError::with_code(
            ErrorCode::UpstreamUnavailable,
            "Invalid file upload payload: missing fileId",
        ));
    }
    if parsed
        .download_url
        .as_deref()
        .is_none_or(|s| s.trim().is_empty())
    {
        parsed.download_url = Some(format!(
            "{}/api/workspaces/{}/session-files/{}/{}",
            api_base_url,
            encode_uri_component(&workspace_id.0),
            encode_uri_component(&session_id.0),
            encode_uri_component(&parsed.file_id)
        ));
    }
    if parsed.transport.is_none() {
        parsed.transport = Some("r2".to_string());
    }
    Ok(parsed)
}

/// Wraps an existing [`lody_ports::BackendPort`] to attach a [`CloudAttachmentUploadPort`].
struct CloudAttachmentBackendWrapper {
    inner: Arc<dyn lody_ports::BackendPort>,
    uploader: Arc<dyn CloudAttachmentUploadPort>,
}

impl lody_ports::BackendPort for CloudAttachmentBackendWrapper {
    fn authorize_github_checkout(
        &self,
        workspace: &WorkspaceId,
        requester: &lody_ports::UserId,
        repo: &str,
    ) -> PortResult<Option<lody_ports::backend::GithubReadCredential>> {
        self.inner
            .authorize_github_checkout(workspace, requester, repo)
    }

    fn profile(&self) -> &lody_ports::BackendProfile {
        self.inner.profile()
    }

    fn capabilities(&self) -> &lody_ports::CapabilitySet {
        self.inner.capabilities()
    }

    fn github_worktree_script(
        &self,
        workspace: &WorkspaceId,
        requester: &lody_ports::UserId,
        repo: &str,
        phase: &str,
    ) -> PortResult<Option<serde_json::Value>> {
        self.inner
            .github_worktree_script(workspace, requester, repo, phase)
    }

    fn list_github_repositories(
        &self,
        workspace: &WorkspaceId,
        requester: &lody_ports::UserId,
        query: Option<&str>,
        limit: Option<usize>,
    ) -> PortResult<Vec<lody_ports::backend::GithubRepository>> {
        self.inner
            .list_github_repositories(workspace, requester, query, limit)
    }

    fn probe_github_branches(
        &self,
        workspace: &WorkspaceId,
        requester: &lody_ports::UserId,
        repo: &str,
        branches: &[&str],
    ) -> PortResult<Vec<Option<bool>>> {
        self.inner
            .probe_github_branches(workspace, requester, repo, branches)
    }

    fn control_plane(&self) -> &dyn lody_ports::ControlPlanePort {
        self.inner.control_plane()
    }

    fn scm_provider(&self) -> Option<&dyn lody_ports::ScmProviderPort> {
        self.inner.scm_provider()
    }

    fn tunnel_provider(&self) -> Option<&dyn lody_ports::TunnelProviderPort> {
        self.inner.tunnel_provider()
    }

    fn entitlement(&self) -> Option<&dyn lody_ports::EntitlementPort> {
        self.inner.entitlement()
    }

    fn e2ee_control(&self) -> Option<&dyn lody_ports::E2eeControlPort> {
        self.inner.e2ee_control()
    }

    fn cloud_attachment_upload(&self) -> Option<&dyn CloudAttachmentUploadPort> {
        Some(self.uploader.as_ref())
    }
}

/// Decorates `backend` with a [`CloudAttachmentUploadPort`] implementation without rebuilding
/// the underlying control-plane adapter.
pub fn attach_cloud_uploader(
    backend: Arc<dyn lody_ports::BackendPort>,
    uploader: Arc<dyn CloudAttachmentUploadPort>,
) -> Arc<dyn lody_ports::BackendPort> {
    Arc::new(CloudAttachmentBackendWrapper {
        inner: backend,
        uploader,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn from_profile_prefers_blob_service_url_over_site_origin() {
        let doc = json!({
            "schemaVersion": 1,
            "instanceId": "lody-cloud",
            "controlApiUrl": "https://convex.lody.ai",
            "authIssuerUrl": "https://backend.lody.ai",
            "siteOrigin": "https://backend.lody.ai",
            "streamsSyncUrl": "https://api.streams-api-x.loro.dev",
            "blobServiceUrl": "https://api.lody.ai",
            "capabilities": { "features": { "capabilities": ["cloudSync"] } }
        })
        .to_string();
        let profile = ServerProfile::from_discovery_json(
            "https://lody.ai",
            &doc,
            BackendNetworkPolicy::default(),
        )
        .unwrap();

        assert_eq!(api_origin(&profile), "https://api.lody.ai");
        let client = CloudAttachmentClient::from_profile(&profile, None).unwrap();
        assert_eq!(client.api_base_url, "https://api.lody.ai");
    }

    #[test]
    fn from_profile_falls_back_to_site_origin_then_server_origin() {
        let with_site = json!({
            "schemaVersion": 1,
            "instanceId": "selfhost-site",
            "controlApiUrl": "https://convex.example",
            "authIssuerUrl": "https://auth.example",
            "siteOrigin": "https://site.example",
            "blobServiceUrl": null,
            "capabilities": { "features": { "capabilities": ["cloudSync"] } }
        })
        .to_string();
        let site_profile = ServerProfile::from_discovery_json(
            "https://server.example",
            &with_site,
            BackendNetworkPolicy::default(),
        )
        .unwrap();
        let site_client = CloudAttachmentClient::from_profile(&site_profile, None).unwrap();
        assert_eq!(site_client.api_base_url, "https://site.example");

        let server_only = json!({
            "schemaVersion": 1,
            "instanceId": "selfhost-default",
            "controlApiUrl": "https://convex.example",
            "authIssuerUrl": "https://auth.example",
            "capabilities": { "features": { "capabilities": ["cloudSync"] } }
        })
        .to_string();
        let default_profile = ServerProfile::from_discovery_json(
            "https://server.example",
            &server_only,
            BackendNetworkPolicy::default(),
        )
        .unwrap();
        let default_client = CloudAttachmentClient::from_profile(&default_profile, None).unwrap();
        assert_eq!(default_client.api_base_url, "https://server.example");
    }
}
