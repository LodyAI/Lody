use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use lody_ports::{
    ClockPort, IdGeneratorPort, LocalImageSource, PortError, PortErrorKind, PortResult,
    PrepareAttachmentRequest, PrepareLocalImageRequest, PreparedAttachmentResult,
    PreparedSessionImage, ResolveLocalAttachmentRequest, ResolveLocalImageRequest,
    ResolvedLocalAttachment, SESSION_FILE_MAX_COUNT, SESSION_FILE_MAX_SIZE_BYTES,
    SESSION_IMAGE_MAX_SIZE_BYTES, SESSION_LOCAL_IMAGE_MAX_SIZE_BYTES, SendLocalFilesRequest,
    SentLocalFileRecord, SessionAttachmentPort,
};
use parking_lot::RwLock;
use sha2::{Digest, Sha256};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;

const ALLOWED_IMAGE_MIME_TYPES: &[(&str, &str)] = &[
    ("image/png", "png"),
    ("image/jpeg", "jpg"),
    ("image/webp", "webp"),
    ("image/gif", "gif"),
];

pub(crate) struct LocalSessionAttachmentStore {
    machine_id: String,
    clock: Arc<dyn ClockPort>,
    ids: Arc<dyn IdGeneratorPort>,
    data_dir: RwLock<PathBuf>,
}

impl LocalSessionAttachmentStore {
    pub(crate) fn new(
        machine_id: String,
        data_dir: PathBuf,
        clock: Arc<dyn ClockPort>,
        ids: Arc<dyn IdGeneratorPort>,
    ) -> Self {
        Self {
            machine_id,
            clock,
            ids,
            data_dir: RwLock::new(data_dir),
        }
    }

    pub(crate) fn set_data_dir(&self, data_dir: PathBuf) {
        *self.data_dir.write() = data_dir;
    }

    fn root_dir(&self) -> PathBuf {
        self.data_dir.read().clone()
    }
}

fn sha256_hex(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

fn validate_safe_id(label: &str, raw: &str) -> PortResult<String> {
    let trimmed = raw.trim();
    let valid = !trimmed.is_empty()
        && trimmed.len() <= 128
        && !trimmed.contains("..")
        && trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'));
    if !valid || trimmed.starts_with('.') {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("invalid {label}"),
        ));
    }
    Ok(trimmed.to_string())
}

fn sanitize_file_name(raw: &str) -> String {
    let normalized = raw.replace('\\', "/");
    let base = normalized.rsplit('/').next().unwrap_or(&normalized);
    let cleaned: String = base
        .chars()
        .map(|ch| {
            let code = ch as u32;
            if code < 0x20 || code == 0x7f || matches!(ch, '/' | '\\' | ':' | '\0') {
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
        "file".to_string()
    } else {
        final_name.to_string()
    }
}

fn image_ext_for_mime(mime_type: &str) -> Option<&'static str> {
    let lower = mime_type.trim().to_ascii_lowercase();
    ALLOWED_IMAGE_MIME_TYPES
        .iter()
        .find_map(|(m, ext)| (*m == lower).then_some(*ext))
}

fn infer_mime_type(path: &Path) -> &'static str {
    let ext = path
        .extension()
        .and_then(|s| s.to_str())
        .map(str::to_ascii_lowercase)
        .unwrap_or_default();
    match ext.as_str() {
        "txt" | "log" | "rs" | "ts" | "tsx" | "js" | "jsx" | "mjs" | "cjs" | "py" | "go" | "sh"
        | "yaml" | "yml" | "toml" | "ini" | "cfg" | "env" => "text/plain",
        "md" | "markdown" => "text/markdown",
        "json" => "application/json",
        "csv" => "text/csv",
        "html" | "htm" => "text/html",
        "css" => "text/css",
        "xml" => "application/xml",
        "pdf" => "application/pdf",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "svg" => "image/svg+xml",
        _ => "application/octet-stream",
    }
}

fn is_text_previewable(mime_type: &str, bytes: &[u8]) -> bool {
    let lower = mime_type.trim().to_ascii_lowercase();
    if lower.starts_with("text/")
        || matches!(
            lower.as_str(),
            "application/json" | "application/xml" | "application/javascript"
        )
    {
        return true;
    }
    let sample_len = bytes.len().min(8192);
    let sample = &bytes[..sample_len];
    !sample.contains(&0) && std::str::from_utf8(sample).is_ok()
}

fn ensure_dir_private(dir: &Path) -> PortResult<()> {
    fs::create_dir_all(dir)
        .map_err(|e| PortError::new(PortErrorKind::Unavailable, e.to_string()))?;
    #[cfg(unix)]
    {
        use lody_telemetry::ResultObserveExt as _;
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(dir, fs::Permissions::from_mode(0o700))
            .log_debug_if_err("attachments.chmod_dir");
    }
    Ok(())
}

fn write_file_atomic(dest: &Path, bytes: &[u8], ids: &dyn IdGeneratorPort) -> PortResult<()> {
    use lody_telemetry::ResultObserveExt as _;
    if let Some(parent) = dest.parent() {
        ensure_dir_private(parent)?;
    }
    let tmp_name = format!(
        ".{}.{}.tmp",
        dest.file_name().and_then(|n| n.to_str()).unwrap_or("att"),
        ids.next_uuid()
    );
    let tmp_path = dest.with_file_name(tmp_name);
    fs::write(&tmp_path, bytes)
        .map_err(|e| PortError::new(PortErrorKind::Unavailable, e.to_string()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&tmp_path, fs::Permissions::from_mode(0o600))
            .log_debug_if_err("attachments.chmod_tmp");
    }
    if let Err(err) = fs::rename(&tmp_path, dest) {
        fs::remove_file(&tmp_path).log_trace_if_err("attachments.remove_tmp");
        return Err(PortError::new(PortErrorKind::Unavailable, err.to_string()));
    }
    Ok(())
}

fn stat_regular_file(path: &Path, max_bytes: u64, allow_empty: bool) -> PortResult<(PathBuf, u64)> {
    if !path.is_absolute() {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "attachment requires an absolute path",
        ));
    }
    let canonical = fs::canonicalize(path)
        .map_err(|e| PortError::new(PortErrorKind::NotFound, format!("cannot access file: {e}")))?;
    let meta = fs::metadata(&canonical)
        .map_err(|e| PortError::new(PortErrorKind::Unavailable, e.to_string()))?;
    if !meta.is_file() {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "attachment path is not a regular file",
        ));
    }
    let size = meta.len();
    if (!allow_empty && size == 0) || size > max_bytes {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("attachment size {size} exceeds allowed bounds"),
        ));
    }
    Ok((canonical, size))
}

fn read_regular_file(
    path: &Path,
    max_bytes: u64,
    allow_empty: bool,
) -> PortResult<(PathBuf, Vec<u8>)> {
    let (canonical, _) = stat_regular_file(path, max_bytes, allow_empty)?;
    let bytes = fs::read(&canonical)
        .map_err(|e| PortError::new(PortErrorKind::Unavailable, e.to_string()))?;
    Ok((canonical, bytes))
}

fn decode_base64_payload(raw: &str) -> PortResult<Vec<u8>> {
    let trimmed = raw.trim();
    let stripped = if trimmed.starts_with("data:")
        && let Some(idx) = trimmed.find(',')
    {
        &trimmed[idx + 1..]
    } else {
        trimmed
    };
    let compact: String = stripped.chars().filter(|c| !c.is_whitespace()).collect();
    if compact.is_empty() {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "base64 payload is empty",
        ));
    }
    STANDARD
        .decode(compact.as_bytes())
        .map_err(|e| PortError::new(PortErrorKind::InvalidInput, format!("invalid base64: {e}")))
}

impl SessionAttachmentPort for LocalSessionAttachmentStore {
    fn prepare_local_image(
        &self,
        request: &PrepareLocalImageRequest,
    ) -> PortResult<PreparedSessionImage> {
        let safe_sid = validate_safe_id("sessionId", &request.session_id.0)?;
        let safe_image_id = validate_safe_id("imageId", &request.image_id)?;
        let mime = request.mime_type.trim().to_ascii_lowercase();
        let Some(ext) = image_ext_for_mime(&mime) else {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!("unsupported image mimeType '{}'", request.mime_type),
            ));
        };
        let bytes = match &request.source {
            LocalImageSource::Base64 { base64 } => decode_base64_payload(base64)?,
            LocalImageSource::Path { path } => {
                let (_, data) = read_regular_file(path, SESSION_IMAGE_MAX_SIZE_BYTES, false)?;
                data
            }
        };
        let size_bytes = bytes.len() as u64;
        if size_bytes == 0 || size_bytes > SESSION_IMAGE_MAX_SIZE_BYTES {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!("image size {size_bytes} bytes is out of bounds"),
            ));
        }
        let images_dir = self
            .root_dir()
            .join("session-files")
            .join(&safe_sid)
            .join("images");
        let dest = images_dir.join(format!("{safe_image_id}.{ext}"));
        write_file_atomic(&dest, &bytes, self.ids.as_ref())?;

        let file_name = sanitize_file_name(&request.file_name);
        Ok(PreparedSessionImage {
            image_id: safe_image_id.clone(),
            transport: "local".to_string(),
            machine_id: self.machine_id.clone(),
            local_image_id: safe_image_id,
            mime_type: mime,
            file_name: Some(file_name),
            size_bytes,
            width: None,
            height: None,
            storage_session_id: Some(request.session_id.0.clone()),
        })
    }

    fn resolve_local_image(&self, request: &ResolveLocalImageRequest) -> PortResult<PathBuf> {
        if let Some(req_mid) = request.machine_id.as_deref().map(str::trim)
            && !req_mid.is_empty()
            && req_mid != self.machine_id
        {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "local image belongs to another machine",
            ));
        }
        let target_id = request
            .local_image_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(request.image_id.as_str());
        let safe_image_id = validate_safe_id("imageId", target_id)?;
        let storage_sid = request
            .storage_session_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(request.session_id.0.as_str());
        let safe_primary_sid = validate_safe_id("sessionId", storage_sid)?;

        let mut candidate_sids = vec![safe_primary_sid];
        if let Ok(fallback_sid) = validate_safe_id("sessionId", &request.session_id.0)
            && !candidate_sids.contains(&fallback_sid)
        {
            candidate_sids.push(fallback_sid);
        }

        let base_root = self.root_dir().join("session-files");

        for sid in candidate_sids {
            let images_dir = base_root.join(&sid).join("images");
            let Ok(canonical_images_dir) = fs::canonicalize(&images_dir) else {
                continue;
            };
            for (_, ext) in ALLOWED_IMAGE_MIME_TYPES {
                let candidate = images_dir.join(format!("{safe_image_id}.{ext}"));
                if candidate.is_file() {
                    let canonical = fs::canonicalize(&candidate)
                        .map_err(|e| PortError::new(PortErrorKind::Unavailable, e.to_string()))?;
                    if canonical.starts_with(&canonical_images_dir)
                        && let Ok(meta) = fs::metadata(&canonical)
                        && meta.is_file()
                        && meta.len() > 0
                        && meta.len() <= SESSION_LOCAL_IMAGE_MAX_SIZE_BYTES
                    {
                        return Ok(canonical);
                    }
                }
            }
        }

        Err(PortError::new(
            PortErrorKind::NotFound,
            format!("local image '{safe_image_id}' not found"),
        ))
    }

    fn prepare_attachment(
        &self,
        request: &PrepareAttachmentRequest,
    ) -> PortResult<PreparedAttachmentResult> {
        let kind = request.kind.trim();
        if kind != "file" && kind != "image" {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!("unsupported attachment kind '{kind}'"),
            ));
        }
        let safe_sid = validate_safe_id("sessionId", &request.session_id.0)?;
        let (_, bytes) = read_regular_file(&request.path, SESSION_FILE_MAX_SIZE_BYTES, true)?;
        let size_bytes = bytes.len() as u64;
        let att_dir = self
            .root_dir()
            .join("session-files")
            .join(&safe_sid)
            .join("attachments");
        let dest = att_dir.join(format!("{}.data", self.ids.next_uuid()));
        write_file_atomic(&dest, &bytes, self.ids.as_ref())?;
        let canonical = fs::canonicalize(&dest).unwrap_or(dest);
        Ok(PreparedAttachmentResult {
            attachment_type: "local_attachment".to_string(),
            machine_id: self.machine_id.clone(),
            path: canonical.to_string_lossy().into_owned(),
            kind: kind.to_string(),
            file_name: sanitize_file_name(&request.file_name),
            mime_type: request.mime_type.trim().to_string(),
            size_bytes,
        })
    }

    fn resolve_local_attachment(
        &self,
        request: &ResolveLocalAttachmentRequest,
    ) -> PortResult<ResolvedLocalAttachment> {
        let req_mid = request.machine_id.trim();
        if req_mid.is_empty() {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "local attachment missing machineId",
            ));
        }
        if req_mid != self.machine_id {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "local attachment belongs to another machine",
            ));
        }
        let kind = request.kind.trim();
        let (max_bytes, allow_empty) = match kind {
            "file" => (SESSION_FILE_MAX_SIZE_BYTES, true),
            "image" => (SESSION_LOCAL_IMAGE_MAX_SIZE_BYTES, false),
            _ => {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    format!("unsupported attachment kind '{kind}'"),
                ));
            }
        };
        if request.file_name.trim().is_empty() {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "local attachment missing fileName",
            ));
        }
        if request.mime_type.trim().is_empty() {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "local attachment missing mimeType",
            ));
        }
        let (canonical, size_bytes) = stat_regular_file(&request.path, max_bytes, allow_empty)?;
        fs::File::open(&canonical).map_err(|e| {
            let kind = match e.kind() {
                std::io::ErrorKind::NotFound => PortErrorKind::NotFound,
                std::io::ErrorKind::PermissionDenied => PortErrorKind::Forbidden,
                _ => PortErrorKind::Unavailable,
            };
            PortError::new(kind, format!("cannot read local attachment: {e}"))
        })?;
        Ok(ResolvedLocalAttachment {
            path: canonical,
            size_bytes,
        })
    }

    fn send_local_files(
        &self,
        request: &SendLocalFilesRequest,
    ) -> PortResult<Vec<SentLocalFileRecord>> {
        if request.paths.is_empty() || request.paths.len() > SESSION_FILE_MAX_COUNT {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!("paths must contain 1..={SESSION_FILE_MAX_COUNT} entries"),
            ));
        }
        let safe_sid = validate_safe_id("sessionId", &request.session_id.0)?;
        let files_dir = self
            .root_dir()
            .join("session-files")
            .join(&safe_sid)
            .join("files");

        let mut records = Vec::with_capacity(request.paths.len());
        let uploaded_at = self.clock.now_epoch_ms().as_u64();
        for path in &request.paths {
            let (canonical, bytes) = read_regular_file(path, SESSION_FILE_MAX_SIZE_BYTES, true)?;
            let raw_name = canonical
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("file");
            let file_name = sanitize_file_name(raw_name);
            let mime_type = infer_mime_type(&canonical).to_string();
            let text_preview = is_text_previewable(&mime_type, &bytes);
            let sha256 = sha256_hex(&bytes);
            let file_id = self.ids.next_prefixed("file");
            let dest = files_dir.join(&file_id);
            write_file_atomic(&dest, &bytes, self.ids.as_ref())?;
            records.push(SentLocalFileRecord {
                block_type: "file".to_string(),
                file_id,
                file_name,
                mime_type,
                size_bytes: bytes.len() as u64,
                sha256,
                text_preview,
                transport: "local".to_string(),
                machine_id: self.machine_id.clone(),
                uploaded_at,
            });
        }
        Ok(records)
    }
}
