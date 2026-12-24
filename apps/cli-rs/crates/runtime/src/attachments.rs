use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use lody_ports::attachments::is_safe_session_file_segment;
use lody_ports::{
    ClockPort, IdGeneratorPort, LocalImageSource, LocalWorkspacesPort, PortError, PortErrorKind,
    PortResult, PrepareAttachmentRequest, PrepareLocalImageRequest, PreparedAttachmentResult,
    PreparedSessionImage, ResolveLocalAttachmentRequest, ResolveLocalImageRequest,
    ResolvedLocalAttachment, SESSION_FILE_MAX_COUNT, SESSION_FILE_MAX_SIZE_BYTES,
    SESSION_IMAGE_MAX_SIZE_BYTES, SESSION_LOCAL_IMAGE_MAX_SIZE_BYTES, SendLocalFilesRequest,
    SentLocalFileRecord, SessionAttachmentPort, SessionImageMime, WorkspaceId,
};
use parking_lot::RwLock;
use sha2::{Digest, Sha256};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};

pub(crate) struct LocalSessionAttachmentStore {
    machine_id: String,
    clock: Arc<dyn ClockPort>,
    ids: Arc<dyn IdGeneratorPort>,
    data_dir: RwLock<PathBuf>,
    local_workspaces: OnceLock<Arc<dyn LocalWorkspacesPort>>,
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
            local_workspaces: OnceLock::new(),
        }
    }

    pub(crate) fn set_local_workspaces(&self, workspaces: Arc<dyn LocalWorkspacesPort>) {
        drop(self.local_workspaces.set(workspaces));
    }

    fn session_files_dir(&self, workspace_id: &WorkspaceId) -> PathBuf {
        self.workspace_folder(workspace_id)
            .unwrap_or_else(|| self.root_dir())
            .join("session-files")
    }

    /// Finds an attachment of a folder workspace by its place in the folder. Messages hold the
    /// path it had when it was added, which is wrong once the folder has moved.
    fn attachment_in_folder(&self, request: &ResolveLocalAttachmentRequest) -> Option<PathBuf> {
        let folder = self.workspace_folder(&request.workspace_id)?;
        let mut names = request.path.iter().rev().map(|name| name.to_str());
        let (file, dir, session, root) = (
            names.next()??,
            names.next()??,
            names.next()??,
            names.next()??,
        );
        if root != "session-files" || dir != "attachments" || !is_safe_session_file_segment(session)
        {
            return None;
        }
        let dir = fs::canonicalize(folder.join(root).join(session).join(dir)).ok()?;
        let path = fs::canonicalize(dir.join(file)).ok()?;
        (path.starts_with(&dir) && path.is_file()).then_some(path)
    }

    pub(crate) fn set_data_dir(&self, data_dir: PathBuf) {
        *self.data_dir.write() = data_dir;
    }

    pub(crate) fn root_dir(&self) -> PathBuf {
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

fn infer_mime_type(path: &Path) -> &'static str {
    if let Some(mime) = SessionImageMime::from_path(path) {
        return mime.as_str();
    }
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
        "svg" => "image/svg+xml",
        _ => "application/octet-stream",
    }
}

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

fn is_text_previewable(mime_type: &str, bytes: &[u8]) -> bool {
    let lower = mime_type
        .split(';')
        .next()
        .unwrap_or(mime_type)
        .trim()
        .to_ascii_lowercase();
    let sample_len = bytes
        .len()
        .min(lody_ports::SESSION_FILE_PREVIEW_SNIFF_BYTES);
    let prefix = trimmed_utf8_prefix(&bytes[..sample_len]);
    let valid_text_bytes = !prefix
        .iter()
        .any(|&b| b == 0 || (b < 0x20 && !matches!(b, b'\t' | b'\n' | b'\r' | 0x08 | 0x0c)))
        && std::str::from_utf8(prefix).is_ok();
    if lower.starts_with("text/")
        || matches!(
            lower.as_str(),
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
                | "image/svg+xml"
        )
    {
        return valid_text_bytes;
    }
    !prefix.is_empty() && valid_text_bytes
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
    fn workspace_folder(&self, workspace_id: &WorkspaceId) -> Option<PathBuf> {
        self.local_workspaces.get()?.directory(workspace_id)
    }

    fn prepare_local_image(
        &self,
        request: &PrepareLocalImageRequest,
    ) -> PortResult<PreparedSessionImage> {
        let safe_sid = validate_safe_id("sessionId", &request.session_id.0)?;
        let safe_image_id = validate_safe_id("imageId", &request.image_id)?;
        let (source_path, bytes) = match &request.source {
            LocalImageSource::Base64 { base64 } => (None, decode_base64_payload(base64)?),
            LocalImageSource::Path { path } => {
                let (_, data) = read_regular_file(path, SESSION_IMAGE_MAX_SIZE_BYTES, false)?;
                (Some(path.as_path()), data)
            }
        };
        let mime =
            SessionImageMime::validate_for_upload(&bytes, source_path, Some(&request.mime_type))?;
        let ext = mime.canonical_ext();
        let mime_str = mime.as_str().to_string();
        let size_bytes = bytes.len() as u64;
        if size_bytes == 0 || size_bytes > SESSION_IMAGE_MAX_SIZE_BYTES {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!("image size {size_bytes} bytes is out of bounds"),
            ));
        }
        let images_dir = self
            .session_files_dir(&request.workspace_id)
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
            mime_type: mime_str,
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
            && self.workspace_folder(&request.workspace_id).is_none()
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

        let base_root = self.session_files_dir(&request.workspace_id);

        for sid in candidate_sids {
            let images_dir = base_root.join(&sid).join("images");
            let Ok(canonical_images_dir) = fs::canonicalize(&images_dir) else {
                continue;
            };
            for allowed_mime in SessionImageMime::ALL {
                let ext = allowed_mime.canonical_ext();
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
        let (_, bytes) =
            read_regular_file(&request.path, SESSION_FILE_MAX_SIZE_BYTES, kind == "file")?;
        let mime_type = if kind == "image" {
            let hint = request.mime_type.trim();
            SessionImageMime::validate_for_upload(
                &bytes,
                Some(&request.path),
                (!hint.is_empty()).then_some(hint),
            )?
            .as_str()
            .to_string()
        } else {
            request.mime_type.trim().to_string()
        };
        let size_bytes = bytes.len() as u64;
        let att_dir = self
            .session_files_dir(&request.workspace_id)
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
            mime_type,
            size_bytes,
        })
    }

    fn resolve_local_attachment(
        &self,
        request: &ResolveLocalAttachmentRequest,
    ) -> PortResult<ResolvedLocalAttachment> {
        let in_folder = self.attachment_in_folder(request);
        let req_mid = request.machine_id.trim();
        if req_mid.is_empty() {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "local attachment missing machineId",
            ));
        }
        if in_folder.is_none() && req_mid != self.machine_id {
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
        let path = in_folder.as_ref().unwrap_or(&request.path);
        let (canonical, size_bytes) = stat_regular_file(path, max_bytes, allow_empty)?;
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
            .session_files_dir(&request.workspace_id)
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

    fn resolve_local_sent_file(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &lody_ports::SessionId,
        storage_session_id: Option<&str>,
        file_id: &str,
    ) -> PortResult<Option<PathBuf>> {
        let safe_file_id = validate_safe_id("fileId", file_id)?;
        let primary_sid = storage_session_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(session_id.0.as_str());
        let safe_primary = validate_safe_id("sessionId", primary_sid)?;
        let mut candidates = vec![safe_primary];
        if let Ok(fallback) = validate_safe_id("sessionId", &session_id.0)
            && !candidates.contains(&fallback)
        {
            candidates.push(fallback);
        }
        let base_root = self.session_files_dir(workspace_id);
        for sid in candidates {
            let files_dir = base_root.join(&sid).join("files");
            let candidate = files_dir.join(&safe_file_id);
            if candidate.is_file()
                && let Ok(canonical_dir) = fs::canonicalize(&files_dir)
                && let Ok(canonical_file) = fs::canonicalize(&candidate)
                && canonical_file.starts_with(&canonical_dir)
            {
                return Ok(Some(canonical_file));
            }
        }
        Ok(None)
    }
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn record_uploaded_session_attachments_with(
    deps: &crate::DaemonDependencies,
    data_plane: &Arc<dyn lody_ports::DataPlaneSyncPort>,
    roost_mutated: Option<&crate::session_history_sink::RoostMutatedCallback>,
    push_sink: Option<&Arc<dyn lody_ports::DataPlanePushSink>>,
    workspace_id: &lody_ports::WorkspaceId,
    session_id: &lody_ports::SessionId,
    kind: &str,
    items: &[serde_json::Value],
) -> PortResult<Option<(String, String)>> {
    use lody_ports::{DataPlaneRoom, ErrorCode, LoroSessionDocMutation};
    use serde_json::{Value, json};

    let Some(meta) = data_plane.read_session_meta_entry(workspace_id, &session_id.0)? else {
        return Ok(None);
    };
    if meta.is_deleted {
        return Err(PortError::with_code(
            ErrorCode::SessionNotFound,
            format!("Session not found: {}", session_id.0),
        ));
    }
    if meta.is_archived {
        return Err(PortError::session_archived(&session_id.0));
    }
    if items.is_empty() {
        return Ok(None);
    }

    let cleaned_items: Vec<Value> = items
        .iter()
        .map(|item| {
            let Some(obj) = item.as_object() else {
                return item.clone();
            };
            let mut cloned = obj.clone();
            cloned.remove("downloadUrl");
            Value::Object(cloned)
        })
        .collect();

    let is_image = kind == "image" || kind == "images";
    let history_items = if is_image {
        vec![json!({
            "type": "image_group",
            "images": cleaned_items,
        })]
    } else {
        cleaned_items
    };

    let prefix = if is_image {
        "assistant-image"
    } else {
        "assistant-file"
    };
    let entry_id = format!("{prefix}-{}", deps.ids.next_uuid());
    let entry = json!({
        "id": entry_id,
        "role": "assistant",
        "items": history_items,
        "timestamp": deps.clock.now_iso_utc(),
        "finished": true,
        "fileDiff": [],
    });
    let is_roost = meta.history_backend.as_deref() == Some("roost");
    data_plane.mutate_loro_session_doc(
        workspace_id,
        &session_id.0,
        is_roost,
        &LoroSessionDocMutation::UpsertSystemNotice {
            notice_id: entry_id.clone(),
            entry,
            before_turn_id: None,
        },
    )?;
    if is_roost && let Some(cb) = roost_mutated {
        cb(workspace_id, &session_id.0);
    }
    if let Some(sink) = push_sink {
        sink.notify_room_updated(
            &workspace_id.0,
            DataPlaneRoom::Doc {
                doc_id: format!("session-{}", session_id.0),
            },
        );
    }
    Ok(Some((entry_id, "new_entry".to_string())))
}

pub(crate) struct MaterializedTurn {
    pub(crate) turn: lody_ports::LoroPendingUserTurn,
    pub(crate) trusted_local_paths: std::collections::BTreeSet<std::path::PathBuf>,
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn materialize_turn_async(
    deps: Arc<crate::DaemonDependencies>,
    attachments: Arc<dyn SessionAttachmentPort>,
    e2ee_control: Option<Arc<dyn crate::LocalE2eeControlPort>>,
    workspace_id: &lody_ports::WorkspaceId,
    session_id: &str,
    cwd: &Path,
    turn: &lody_ports::LoroPendingUserTurn,
    workspace_encrypted: bool,
) -> MaterializedTurn {
    let needs_processing = turn.input_blocks.iter().any(|b| {
        matches!(
            b.get("type").and_then(serde_json::Value::as_str),
            Some("file" | "image")
        )
    });
    if !needs_processing {
        return MaterializedTurn {
            turn: turn.clone(),
            trusted_local_paths: std::collections::BTreeSet::new(),
        };
    }
    let ws = workspace_id.clone();
    let sid = session_id.to_string();
    let cwd_buf = cwd.to_path_buf();
    let turn_clone = turn.clone();
    let fallback = turn.clone();
    tokio::task::spawn_blocking(move || {
        materialize_effective_turn_attachments_blocking(
            &deps,
            &attachments,
            e2ee_control.as_deref(),
            &ws,
            &sid,
            &cwd_buf,
            turn_clone,
            workspace_encrypted,
        )
    })
    .await
    .unwrap_or_else(|_| MaterializedTurn {
        turn: fallback,
        trusted_local_paths: std::collections::BTreeSet::new(),
    })
}

fn sanitize_attachment_basename(raw: &str) -> String {
    let base = raw.rsplit(['/', '\\']).next().unwrap_or(raw).trim();
    let cleaned: String = base
        .chars()
        .map(|ch| {
            if (ch as u32) < 0x20 || ch == '\x7f' || matches!(ch, '/' | '\\' | ':' | '\0') {
                '_'
            } else {
                ch
            }
        })
        .collect();
    let trimmed = cleaned.trim_start_matches(['.', ' ']);
    if trimmed.is_empty() {
        "attachment".to_string()
    } else {
        trimmed.chars().take(128).collect()
    }
}

#[allow(clippy::too_many_arguments)]
fn materialize_effective_turn_attachments_blocking(
    deps: &crate::DaemonDependencies,
    attachments: &Arc<dyn SessionAttachmentPort>,
    e2ee_control: Option<&dyn crate::LocalE2eeControlPort>,
    workspace_id: &lody_ports::WorkspaceId,
    session_id: &str,
    cwd: &Path,
    mut turn: lody_ports::LoroPendingUserTurn,
    workspace_encrypted: bool,
) -> MaterializedTurn {
    use lody_ports::SessionId;
    use lody_telemetry::ResultObserveExt as _;
    use serde_json::{Value, json};

    let mut out_blocks = Vec::with_capacity(turn.input_blocks.len());
    let mut trusted_local_paths = std::collections::BTreeSet::new();
    let attachments_dir = cwd.join(".lody").join("attachments");
    let uploader = deps
        .backend
        .as_deref()
        .and_then(|b| b.cloud_attachment_upload());
    let current_sid = SessionId(session_id.to_string());

    for block in &turn.input_blocks {
        let block_type = block.get("type").and_then(Value::as_str).unwrap_or("");
        match block_type {
            "file" => {
                let file_id = block
                    .get("fileId")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .unwrap_or("");
                let raw_name = block
                    .get("fileName")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("attachment");
                let safe_name = sanitize_attachment_basename(raw_name);
                let mime_type = block
                    .get("mimeType")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("application/octet-stream");
                let size_bytes = block.get("sizeBytes").and_then(Value::as_u64).unwrap_or(0);
                let expected_sha = block
                    .get("sha256")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                let transport = block
                    .get("transport")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .unwrap_or("");
                let machine_id = block
                    .get("machineId")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .unwrap_or("");
                let storage_sid = block
                    .get("storageSessionId")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty());

                let prefix: String = file_id.chars().take(8).collect();
                let dest_name = if prefix.is_empty() {
                    safe_name.clone()
                } else {
                    format!("{prefix}-{safe_name}")
                };
                let dest_path = attachments_dir.join(&dest_name);

                let mut resolved_bytes: Option<Vec<u8>> = None;
                if (transport.is_empty() || transport == "local")
                    && (machine_id.is_empty()
                        || machine_id == deps.machine_id.0
                        || attachments.workspace_folder(workspace_id).is_some())
                    && !file_id.is_empty()
                    && let Ok(Some(blob_path)) = attachments.resolve_local_sent_file(
                        workspace_id,
                        &current_sid,
                        storage_sid,
                        file_id,
                    )
                    && let Ok(bytes) = fs::read(&blob_path)
                {
                    resolved_bytes = Some(bytes);
                }
                let mut e2ee_materialized = false;
                if resolved_bytes.is_none()
                    && !workspace_encrypted
                    && !file_id.is_empty()
                    && let Some(cloud) = uploader
                {
                    let dl_sid = storage_sid
                        .map(|s| SessionId(s.to_string()))
                        .unwrap_or_else(|| current_sid.clone());
                    if let Ok(bytes) =
                        cloud.download_session_file_bytes(workspace_id, &dl_sid, file_id)
                    {
                        let sha_ok = expected_sha
                            .is_none_or(|exp| sha256_hex(&bytes).eq_ignore_ascii_case(exp));
                        if sha_ok {
                            resolved_bytes = Some(bytes);
                        }
                    }
                } else if resolved_bytes.is_none()
                    && workspace_encrypted
                    && let Some(ctrl) = e2ee_control
                    && let Some(manifest) = block.get("encryption").filter(|v| v.is_object())
                    && fs::create_dir_all(&attachments_dir).is_ok()
                {
                    let dl_sid = storage_sid
                        .map(|s| SessionId(s.to_string()))
                        .unwrap_or_else(|| current_sid.clone());
                    if ctrl
                        .download_encrypted_file(&workspace_id.0, &dl_sid.0, manifest, &dest_path)
                        .is_ok()
                        && let Ok(bytes) = fs::read(&dest_path)
                    {
                        let sha_ok = expected_sha
                            .is_none_or(|exp| sha256_hex(&bytes).eq_ignore_ascii_case(exp));
                        if sha_ok {
                            e2ee_materialized = true;
                            resolved_bytes = Some(bytes);
                        } else {
                            fs::remove_file(&dest_path)
                                .log_warn_if_err("e2ee_attachment_sha_cleanup");
                        }
                    }
                }

                if let Some(bytes) = resolved_bytes
                    && fs::create_dir_all(&attachments_dir).is_ok()
                    && (e2ee_materialized || fs::write(&dest_path, &bytes).is_ok())
                {
                    if e2ee_materialized {
                        trusted_local_paths.insert(dest_path.clone());
                    }
                    let actual_size = bytes.len() as u64;
                    out_blocks.push(json!({
                        "type": "local_attachment",
                        "kind": "file",
                        "machineId": deps.machine_id.0,
                        "path": dest_path.to_string_lossy(),
                        "fileName": raw_name,
                        "mimeType": mime_type,
                        "sizeBytes": actual_size,
                    }));
                } else {
                    out_blocks.push(json!({
                        "type": "text",
                        "text": format!("[Attached file: {raw_name} ({size_bytes} bytes, {mime_type})]"),
                    }));
                }
            }
            "image" => {
                let has_inline = block
                    .get("data")
                    .or_else(|| block.get("base64"))
                    .and_then(Value::as_str)
                    .is_some_and(|s| !s.trim().is_empty());
                let transport = block
                    .get("transport")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .unwrap_or("");
                let block_machine_id = block
                    .get("machineId")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .unwrap_or("");
                let has_local = block
                    .get("localImageId")
                    .and_then(Value::as_str)
                    .is_some_and(|s| !s.trim().is_empty())
                    && !block_machine_id.is_empty()
                    && (transport == "local" || block_machine_id == deps.machine_id.0);
                if has_inline || has_local {
                    out_blocks.push(block.clone());
                    continue;
                }
                let image_id = block
                    .get("imageId")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .unwrap_or("");
                let storage_sid = block
                    .get("storageSessionId")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                let downloaded_bytes = if !workspace_encrypted
                    && !image_id.is_empty()
                    && let Some(cloud) = uploader
                {
                    let dl_sid = storage_sid
                        .map(|s| SessionId(s.to_string()))
                        .unwrap_or_else(|| current_sid.clone());
                    cloud
                        .download_session_image_bytes(workspace_id, &dl_sid, image_id)
                        .ok()
                        .filter(|b| !b.is_empty())
                } else if workspace_encrypted
                    && let Some(ctrl) = e2ee_control
                    && let Some(manifest) = block.get("encryption").filter(|v| v.is_object())
                    && fs::create_dir_all(&attachments_dir).is_ok()
                {
                    let dl_sid = storage_sid
                        .map(|s| SessionId(s.to_string()))
                        .unwrap_or_else(|| current_sid.clone());
                    let suffix = if image_id.is_empty() {
                        "img".to_string()
                    } else {
                        sanitize_attachment_basename(image_id)
                    };
                    let tmp_path =
                        attachments_dir.join(format!(".e2ee-img-{}-{}", out_blocks.len(), suffix));
                    if ctrl
                        .download_encrypted_file(&workspace_id.0, &dl_sid.0, manifest, &tmp_path)
                        .is_ok()
                    {
                        let read_res = fs::read(&tmp_path);
                        fs::remove_file(&tmp_path).log_warn_if_err("e2ee_image_tmp_cleanup");
                        read_res.ok().filter(|b| !b.is_empty())
                    } else {
                        if tmp_path.exists() {
                            fs::remove_file(&tmp_path).log_warn_if_err("e2ee_image_tmp_cleanup");
                        }
                        None
                    }
                } else {
                    None
                };
                let inlined = if let Some(bytes) = downloaded_bytes {
                    let mut cloned = block.clone();
                    if let Some(obj) = cloned.as_object_mut() {
                        let resolved_mime = SessionImageMime::heal_from_bytes(
                            &bytes,
                            obj.get("mimeType").and_then(Value::as_str),
                        );
                        obj.insert("mimeType".to_string(), Value::String(resolved_mime));
                        obj.insert("data".to_string(), Value::String(STANDARD.encode(&bytes)));
                    }
                    out_blocks.push(cloned);
                    true
                } else {
                    false
                };
                if !inlined {
                    let name = block
                        .get("fileName")
                        .and_then(Value::as_str)
                        .filter(|s| !s.trim().is_empty())
                        .or((!image_id.is_empty()).then_some(image_id))
                        .unwrap_or("image");
                    let mime = block
                        .get("mimeType")
                        .and_then(Value::as_str)
                        .unwrap_or("image/png");
                    out_blocks.push(block.clone());
                    out_blocks.push(json!({
                        "type": "text",
                        "text": format!("[Attached image: {name} ({mime})]"),
                    }));
                }
            }
            _ => out_blocks.push(block.clone()),
        }
    }
    turn.input_blocks = out_blocks;
    MaterializedTurn {
        turn,
        trusted_local_paths,
    }
}

#[cfg(test)]
mod upload_attachment_tests {
    use super::*;
    use crate::loro_prompt_blocks::build_loro_prompt_blocks;
    use crate::{DaemonDependencies, SystemClock, SystemIdGenerator};
    use lody_app::MachineId;
    use lody_ports::{
        AcpEventSink, AcpLauncherPort, AcpPromptBlock, AcpSessionPort, AcpSpawnSpec,
        AdmittedTurnInput, BackendNetworkPolicy, BackendPort, BackendProfile, CapabilitySet,
        CloudAttachmentUploadPort, ControlPlanePort, DataPlaneDelta, DataPlaneRoom,
        DataPlaneSyncPort, DataPlaneSyncResult, DiffCaptureScope, DiffStorePort, EnginePort,
        HistoryPort, HistoryTurnRecord, InboxStorePort, InstalledArtifact, LocalProjectId,
        LocalProjectRecord, LoroMetaSessionInfo, LoroPendingUserTurn, LoroSessionDocMutation,
        MachineAccessCheck, MachineAccessDecision, ManagedArtifactSource, PortErrorKind, ProfileId,
        ProjectStorePort, SessionId, SessionMetaSnapshot, StaticMachineIdentity, StorageLeaseMode,
        StreamsSyncToken, TurnDiffSummary, TurnId, UnavailableAutomationSandbox,
        UnavailableAutomationStore, UnavailableGithubPollerClient, UnavailablePrPollerStore,
        UnavailablePtyPort, UnavailableScheduleLedger, UnavailableScheduleRepo,
        UploadedSessionFile, UploadedSessionImage, WellKnownDiscoveryDocument, WorkspaceId,
        WorkspaceSecurityMode, WorktreeLease, WorktreePort,
    };
    use parking_lot::Mutex;
    use serde_json::json;
    use std::collections::BTreeMap;

    struct StubEngine;
    impl EnginePort for StubEngine {
        fn is_connected(&self) -> bool {
            false
        }
        fn read_workspace_security_mode(
            &self,
            _: &WorkspaceId,
        ) -> PortResult<WorkspaceSecurityMode> {
            Ok(WorkspaceSecurityMode::Plaintext)
        }
        fn read_session_meta(
            &self,
            _: &WorkspaceId,
            _: &SessionId,
        ) -> PortResult<Option<SessionMetaSnapshot>> {
            Ok(None)
        }
        fn upsert_session_meta(&self, _: &SessionMetaSnapshot) -> PortResult<()> {
            Ok(())
        }
        fn set_message_queue_paused(
            &self,
            _: &WorkspaceId,
            _: &SessionId,
            _: bool,
        ) -> PortResult<()> {
            Ok(())
        }
    }

    struct StubInbox;
    impl InboxStorePort for StubInbox {
        fn admit_turn(&self, _: &AdmittedTurnInput) -> PortResult<lody_ports::AdmissionVerdict> {
            Ok(lody_ports::AdmissionVerdict::Admitted)
        }
        fn update_submission_stage(
            &self,
            _: &WorkspaceId,
            _: &SessionId,
            _: &TurnId,
            _: lody_ports::SubmissionStage,
        ) -> PortResult<()> {
            Ok(())
        }
        fn claim_next_runnable(
            &self,
            _: &WorkspaceId,
            _: &SessionId,
        ) -> PortResult<Option<AdmittedTurnInput>> {
            Ok(None)
        }
        fn record_delegated_result(
            &self,
            _: &lody_ports::DelegatedResultRecord,
        ) -> PortResult<bool> {
            Ok(true)
        }
        fn set_inbox_paused(&self, _: &WorkspaceId, _: &SessionId, _: bool) -> PortResult<()> {
            Ok(())
        }
    }

    struct StubHistory;
    impl HistoryPort for StubHistory {
        fn backend_name(&self) -> &'static str {
            "stub"
        }
        fn upsert_turn_record(
            &self,
            _: &WorkspaceId,
            _: &SessionId,
            _: &HistoryTurnRecord,
        ) -> PortResult<()> {
            Ok(())
        }
        fn read_session_turns(
            &self,
            _: &WorkspaceId,
            _: &SessionId,
        ) -> PortResult<Vec<HistoryTurnRecord>> {
            Ok(Vec::new())
        }
        fn is_user_turn_durable(
            &self,
            _: &WorkspaceId,
            _: &SessionId,
            _: &TurnId,
        ) -> PortResult<bool> {
            Ok(true)
        }
    }

    struct StubDiff;
    impl DiffStorePort for StubDiff {
        fn capture_turn_snapshot(
            &self,
            _: &WorkspaceId,
            sid: &SessionId,
            tid: &TurnId,
            _: &Path,
            _: &DiffCaptureScope,
            _: i64,
        ) -> PortResult<TurnDiffSummary> {
            Ok(TurnDiffSummary {
                session_id: sid.clone(),
                turn_id: tid.clone(),
                files: Vec::new(),
            })
        }
        fn read_turn_diff(
            &self,
            _: &WorkspaceId,
            _: &SessionId,
            _: &TurnId,
            _: i64,
        ) -> PortResult<Option<TurnDiffSummary>> {
            Ok(None)
        }
    }

    struct StubArtifacts(ManagedArtifactSource);
    impl lody_ports::ArtifactRegistryPort for StubArtifacts {
        fn source(&self) -> &ManagedArtifactSource {
            &self.0
        }
        fn resolve_acp_launch_spec(
            &self,
            cfg: &lody_ports::AgentConfigRecord,
            cwd: &Path,
            _: Vec<lody_ports::McpServerMount>,
        ) -> PortResult<AcpSpawnSpec> {
            Ok(AcpSpawnSpec {
                adapter_id: cfg.agent_type.clone(),
                command: PathBuf::from("true"),
                args: Vec::new(),
                env: BTreeMap::new(),
                cwd: cwd.to_path_buf(),
                mcp_mounts: Vec::new(),
                resume_session_id: None,
                session_config: None,
            })
        }
        fn ensure_installed(&self, _: &str, _: &str) -> PortResult<InstalledArtifact> {
            Err(PortError::new(PortErrorKind::Unavailable, "stub"))
        }
    }

    struct StubLauncher;
    impl AcpLauncherPort for StubLauncher {
        fn max_concurrent_starts(&self) -> usize {
            2
        }
        fn launch_session(
            &self,
            _: &AcpSpawnSpec,
            _: Arc<dyn AcpEventSink>,
        ) -> PortResult<Box<dyn AcpSessionPort>> {
            Err(PortError::new(PortErrorKind::Unavailable, "stub"))
        }
    }

    struct StubProjects;
    impl ProjectStorePort for StubProjects {
        fn register_project(&self, name: &str, root: &Path) -> PortResult<LocalProjectRecord> {
            Ok(LocalProjectRecord {
                project_id: LocalProjectId("p1".to_string()),
                name: name.to_string(),
                root_path: root.to_path_buf(),
                git_summary: None,
            })
        }
        fn get_project(&self, _: &LocalProjectId) -> PortResult<Option<LocalProjectRecord>> {
            Ok(None)
        }
        fn list_projects(&self) -> PortResult<Vec<LocalProjectRecord>> {
            Ok(Vec::new())
        }
    }

    struct StubWorktree;
    impl WorktreePort for StubWorktree {
        fn supports_git_worktree(&self) -> bool {
            false
        }
        fn acquire_worktree(
            &self,
            pid: &LocalProjectId,
            root: &Path,
            sid: &SessionId,
            base_branch: Option<&str>,
        ) -> PortResult<WorktreeLease> {
            Ok(WorktreeLease {
                project_id: pid.clone(),
                session_id: sid.clone(),
                worktree_path: root.to_path_buf(),
                branch_name: format!("branch-{}", sid.0),
                base_branch: base_branch.map(ToOwned::to_owned),
            })
        }
        fn release_worktree(&self, _: &WorktreeLease) -> PortResult<()> {
            Ok(())
        }
    }

    struct RecordingDataPlane {
        mutations: Mutex<Vec<LoroSessionDocMutation>>,
    }

    impl DataPlaneSyncPort for RecordingDataPlane {
        fn export_room_delta(
            &self,
            _: &WorkspaceId,
            _: &DataPlaneRoom,
            _: Option<&str>,
        ) -> PortResult<DataPlaneSyncResult> {
            Ok(DataPlaneSyncResult {
                server_version: None,
                payload: None,
            })
        }
        fn import_room_delta(
            &self,
            _: &WorkspaceId,
            _: &DataPlaneRoom,
            _: DataPlaneDelta,
        ) -> PortResult<Option<String>> {
            Ok(None)
        }
        fn read_session_meta_entry(
            &self,
            _: &WorkspaceId,
            session_id: &str,
        ) -> PortResult<Option<LoroMetaSessionInfo>> {
            Ok(Some(LoroMetaSessionInfo {
                session_id: session_id.to_string(),
                machine_id: "m-local".to_string(),
                owner_user_id: Some("u-1".to_string()),
                agent_config_id: None,
                cli_type: "claude".to_string(),
                agent_type: "claude".to_string(),
                project_kind: None,
                local_project_id: None,
                local_project_path: None,
                use_worktree: false,
                is_worktree: false,
                project_branch: None,
                base_branch: None,
                branch_name: None,
                parent_session_id: None,
                repo_full_name: None,
                gitlab_base_url: None,
                gitlab_repo_path: None,
                acp_session_id: None,
                history_backend: Some("loro".to_string()),
                message_queue_updated_at: None,
                latest_user_msg_id: None,
                last_handled_user_msg_id: None,
                processing_user_msg_id: None,
                last_canceled_turn: None,
                is_archived: false,
                is_deleted: false,
            }))
        }
        fn mutate_loro_session_doc(
            &self,
            _: &WorkspaceId,
            _: &str,
            _: bool,
            mutation: &LoroSessionDocMutation,
        ) -> PortResult<Option<String>> {
            self.mutations.lock().push(mutation.clone());
            Ok(Some("ok".to_string()))
        }
    }

    struct StubCloudUploader {
        file_bytes: Vec<u8>,
        image_bytes: Vec<u8>,
    }

    impl CloudAttachmentUploadPort for StubCloudUploader {
        fn base_url(&self) -> Option<&str> {
            Some("https://mock.lody.local")
        }
        fn upload_session_image(
            &self,
            _: &WorkspaceId,
            _: &SessionId,
            _: &Path,
            _: Option<&str>,
        ) -> PortResult<UploadedSessionImage> {
            Err(PortError::new(PortErrorKind::Unavailable, "unused"))
        }
        fn upload_session_file(
            &self,
            _: &WorkspaceId,
            _: &SessionId,
            _: &Path,
            _: Option<&str>,
        ) -> PortResult<UploadedSessionFile> {
            Err(PortError::new(PortErrorKind::Unavailable, "unused"))
        }
        fn download_session_file_bytes(
            &self,
            _: &WorkspaceId,
            _: &SessionId,
            _: &str,
        ) -> PortResult<Vec<u8>> {
            Ok(self.file_bytes.clone())
        }
        fn download_session_image_bytes(
            &self,
            _: &WorkspaceId,
            _: &SessionId,
            _: &str,
        ) -> PortResult<Vec<u8>> {
            Ok(self.image_bytes.clone())
        }
    }

    struct StubControlPlane;
    impl ControlPlanePort for StubControlPlane {
        fn verify_machine_access(
            &self,
            _: &MachineAccessCheck,
        ) -> PortResult<MachineAccessDecision> {
            Ok(MachineAccessDecision::Allowed)
        }
        fn verify_delegated_machine_access(
            &self,
            _: &MachineAccessCheck,
        ) -> PortResult<MachineAccessDecision> {
            Ok(MachineAccessDecision::Allowed)
        }
        fn register_machine(&self, _: &WorkspaceId, _: &MachineId) -> PortResult<()> {
            Ok(())
        }
        fn mint_streams_sync_token(&self, _: &WorkspaceId) -> PortResult<StreamsSyncToken> {
            Err(PortError::capability_unavailable("stub"))
        }
        fn verify_session_history_read(
            &self,
            _: &WorkspaceId,
            _: &MachineId,
            _: &SessionId,
            _: &str,
        ) -> PortResult<bool> {
            Ok(true)
        }
    }

    struct StubBackend {
        profile: BackendProfile,
        control: StubControlPlane,
        uploader: StubCloudUploader,
    }

    impl BackendPort for StubBackend {
        fn profile(&self) -> &BackendProfile {
            &self.profile
        }
        fn control_plane(&self) -> &dyn ControlPlanePort {
            &self.control
        }
        fn cloud_attachment_upload(&self) -> Option<&dyn CloudAttachmentUploadPort> {
            Some(&self.uploader)
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn attachment_only_turn_materializes_local_and_cloud_files_and_images_and_records_history()
     {
        let dir = tempfile::tempdir().expect("tempdir");
        let dp: Arc<RecordingDataPlane> = Arc::new(RecordingDataPlane {
            mutations: Mutex::new(Vec::new()),
        });
        let cloud_file = b"cloud file attachment body".to_vec();
        let cloud_file_sha = sha256_hex(&cloud_file);
        let cloud_png = b"\x89PNG\r\n\x1a\nmockpng".to_vec();
        let clock: Arc<dyn ClockPort> = Arc::new(SystemClock::new());
        let ids: Arc<dyn IdGeneratorPort> = Arc::new(SystemIdGenerator::new());
        let attachments: Arc<dyn SessionAttachmentPort> =
            Arc::new(LocalSessionAttachmentStore::new(
                "m-local".to_string(),
                dir.path().to_path_buf(),
                Arc::clone(&clock),
                Arc::clone(&ids),
            ));
        let backend: Arc<dyn BackendPort> = Arc::new(StubBackend {
            profile: BackendProfile {
                profile_id: ProfileId("prof-att-test".to_string()),
                server_origin: "https://mock.lody.local".to_string(),
                discovery: WellKnownDiscoveryDocument {
                    schema_version: 1,
                    instance_id: "inst-att".to_string(),
                    control_api_url: "https://mock.lody.local".to_string(),
                    auth_issuer_url: "https://mock.lody.local".to_string(),
                    site_origin: None,
                    auth_methods: Vec::new(),
                    streams_sync_url: None,
                    blob_service_url: None,
                    artifact_mirror_url: None,
                    preview_tunnel_url: None,
                    iroh_relays: None,
                    capabilities: CapabilitySet::local_only(),
                },
                network: BackendNetworkPolicy::default(),
            },
            control: StubControlPlane,
            uploader: StubCloudUploader {
                file_bytes: cloud_file.clone(),
                image_bytes: cloud_png.clone(),
            },
        });
        let mid = MachineId("m-local".to_string());
        let deps = Arc::new(DaemonDependencies {
            machine_id: mid.clone(),
            identity: Arc::new(StaticMachineIdentity(mid)),
            default_cwd: dir.path().to_path_buf(),
            shell_command: ("/bin/sh".to_string(), Vec::new()),
            agent_env_builder: Arc::new(|_| BTreeMap::new()),
            terminal_env_builder: Arc::new(|_| BTreeMap::new()),
            storage_lease_mode: StorageLeaseMode::OnlineHost,
            storage_lease: None,
            engine: Arc::new(StubEngine),
            history: Arc::new(StubHistory),
            inbox: Arc::new(StubInbox),
            projects: Arc::new(StubProjects),
            schedule_repo: Arc::new(UnavailableScheduleRepo),
            schedule_ledger: Arc::new(UnavailableScheduleLedger),
            automation_store: Arc::new(UnavailableAutomationStore),
            automation_sandbox: Arc::new(UnavailableAutomationSandbox),
            pr_poller_store: Arc::new(UnavailablePrPollerStore),
            github_poller: Arc::new(UnavailableGithubPollerClient),
            diff_store: Arc::new(StubDiff),
            artifacts: Arc::new(StubArtifacts(ManagedArtifactSource::Disabled)),
            acp: Arc::new(StubLauncher),
            pty: Arc::new(UnavailablePtyPort),
            worktree: Arc::new(StubWorktree),
            backend: Some(backend),
            clock,
            ids,
        });

        let ws = WorkspaceId("ws-cloud".to_string());
        let sid = SessionId("sess-att-1".to_string());
        let local_src = dir.path().join("local-note.txt");
        fs::write(&local_src, b"local attachment text").expect("write local");
        let sent = attachments
            .send_local_files(&SendLocalFilesRequest {
                workspace_id: ws.clone(),
                session_id: sid.clone(),
                paths: vec![local_src],
            })
            .expect("send local file");
        assert_eq!(sent.len(), 1);

        let dp_dyn: Arc<dyn DataPlaneSyncPort> = Arc::clone(&dp) as Arc<dyn DataPlaneSyncPort>;
        let rec = record_uploaded_session_attachments_with(
            &deps,
            &dp_dyn,
            None,
            None,
            &ws,
            &sid,
            "images",
            &[json!({
                "imageId": "img-cloud-1",
                "mimeType": "image/png",
                "fileName": "snap.png",
                "sizeBytes": 16,
                "downloadUrl": "https://mock.lody.local/secret-url",
            })],
        )
        .expect("record images")
        .expect("some entry");
        assert_eq!(rec.1, "new_entry");
        {
            let mutations = dp.mutations.lock();
            assert_eq!(mutations.len(), 1);
            let LoroSessionDocMutation::UpsertSystemNotice { entry, .. } = &mutations[0] else {
                panic!("expected UpsertSystemNotice");
            };
            assert_eq!(entry["items"][0]["type"], "image_group");
            assert!(entry["items"][0]["images"][0].get("downloadUrl").is_none());
        }

        let turn = LoroPendingUserTurn {
            turn_id: "t-att-only".to_string(),
            user_id: Some("u-1".to_string()),
            prompt: "   ".to_string(),
            input_blocks: vec![
                json!({
                    "type": "file",
                    "fileId": sent[0].file_id,
                    "fileName": "local-note.txt",
                    "mimeType": "text/plain",
                    "sizeBytes": sent[0].size_bytes,
                    "sha256": sent[0].sha256,
                    "transport": "local",
                    "machineId": "m-local",
                }),
                json!({
                    "type": "file",
                    "fileId": "file-cloud-1",
                    "fileName": "remote.md",
                    "mimeType": "text/markdown",
                    "sizeBytes": cloud_file.len(),
                    "sha256": cloud_file_sha,
                    "transport": "r2",
                }),
                json!({
                    "type": "image",
                    "imageId": "img-cloud-1",
                    "mimeType": "image/png",
                    "fileName": "snap.png",
                    "sizeBytes": cloud_png.len(),
                }),
            ],
            mcp_server_ids: Vec::new(),
            agent_config_id: None,
            cli_type: None,
            agent_type: None,
            mode_id: None,
            model_id: None,
            config_option_values: BTreeMap::new(),
            status: "pending".to_string(),
        };

        let workdir = dir.path().join("workdir");
        fs::create_dir_all(&workdir).expect("mkdir workdir");
        let effective = materialize_turn_async(
            Arc::clone(&deps),
            Arc::clone(&attachments),
            None,
            &ws,
            &sid.0,
            &workdir,
            &turn,
            false,
        )
        .await
        .turn;
        let prompt_blocks =
            build_loro_prompt_blocks(&attachments, &ws, &sid.0, &effective, false, Some("u-1"))
                .await
                .expect("build_loro_prompt_blocks");

        let resource_links: Vec<_> = prompt_blocks
            .iter()
            .filter(|b| matches!(b, AcpPromptBlock::ResourceLink { .. }))
            .collect();
        let images: Vec<_> = prompt_blocks
            .iter()
            .filter(|b| matches!(b, AcpPromptBlock::Image { .. }))
            .collect();
        assert_eq!(
            resource_links.len(),
            2,
            "both local sent file and downloaded cloud file must produce resource_link blocks"
        );
        assert_eq!(
            images.len(),
            1,
            "downloaded cloud image must inline as ACP image block"
        );
    }

    #[tokio::test]
    async fn e2ee_attachments_materialize_trusted_links_and_inlined_images_while_blocking_raw_crdt_local_paths()
     {
        use crate::loro_prompt_blocks::build_loro_prompt_blocks_with_trusted;

        struct StubE2eeControl {
            file_bytes: Vec<u8>,
            image_bytes: Vec<u8>,
        }

        impl crate::LocalE2eeControlPort for StubE2eeControl {
            fn handle_local_e2ee_pairing(
                &self,
                _payload: serde_json::Value,
            ) -> lody_ports::PortResult<serde_json::Value> {
                unreachable!()
            }
            fn handle_local_e2ee_reset_identity(
                &self,
                _payload: serde_json::Value,
            ) -> lody_ports::PortResult<serde_json::Value> {
                unreachable!()
            }
            fn pair_remote_machine_offer(
                &self,
                _offer_token: &str,
                _json_output: bool,
            ) -> lody_ports::PortResult<serde_json::Value> {
                unreachable!()
            }
            fn download_encrypted_file(
                &self,
                _workspace_id: &str,
                _session_id: &str,
                manifest: &serde_json::Value,
                dest_path: &std::path::Path,
            ) -> lody_ports::PortResult<serde_json::Value> {
                let rid = manifest
                    .get("resourceId")
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or("");
                let bytes = if rid == "res-img" {
                    &self.image_bytes
                } else {
                    &self.file_bytes
                };
                if let Some(parent) = dest_path.parent() {
                    fs::create_dir_all(parent).unwrap();
                }
                fs::write(dest_path, bytes).unwrap();
                Ok(serde_json::json!({ "ok": true }))
            }
        }

        let dir = tempfile::tempdir().expect("tempdir");
        let workdir = dir.path().join("workdir");
        fs::create_dir_all(&workdir).expect("mkdir workdir");
        let clock: Arc<dyn ClockPort> = Arc::new(SystemClock::new());
        let ids: Arc<dyn IdGeneratorPort> = Arc::new(SystemIdGenerator::new());
        let mid = MachineId("m-e2ee".to_string());
        let attachments: Arc<dyn SessionAttachmentPort> =
            Arc::new(LocalSessionAttachmentStore::new(
                mid.0.clone(),
                dir.path().join("att"),
                Arc::clone(&clock),
                Arc::clone(&ids),
            ));
        let deps = Arc::new(DaemonDependencies {
            machine_id: mid.clone(),
            identity: Arc::new(StaticMachineIdentity(mid)),
            default_cwd: dir.path().to_path_buf(),
            shell_command: ("/bin/sh".to_string(), Vec::new()),
            agent_env_builder: Arc::new(|_| BTreeMap::new()),
            terminal_env_builder: Arc::new(|_| BTreeMap::new()),
            storage_lease_mode: StorageLeaseMode::OnlineHost,
            storage_lease: None,
            engine: Arc::new(StubEngine),
            history: Arc::new(StubHistory),
            inbox: Arc::new(StubInbox),
            projects: Arc::new(StubProjects),
            schedule_repo: Arc::new(UnavailableScheduleRepo),
            schedule_ledger: Arc::new(UnavailableScheduleLedger),
            automation_store: Arc::new(UnavailableAutomationStore),
            automation_sandbox: Arc::new(UnavailableAutomationSandbox),
            pr_poller_store: Arc::new(UnavailablePrPollerStore),
            github_poller: Arc::new(UnavailableGithubPollerClient),
            diff_store: Arc::new(StubDiff),
            artifacts: Arc::new(StubArtifacts(ManagedArtifactSource::Disabled)),
            acp: Arc::new(StubLauncher),
            pty: Arc::new(UnavailablePtyPort),
            worktree: Arc::new(StubWorktree),
            backend: None,
            clock,
            ids,
        });

        let file_bytes = b"decrypted E2EE file payload".to_vec();
        let file_sha = sha256_hex(&file_bytes);
        let img_bytes = b"\x89PNG\r\n\x1a\nE2EE_IMG".to_vec();
        let ctrl: Arc<dyn crate::LocalE2eeControlPort> = Arc::new(StubE2eeControl {
            file_bytes: file_bytes.clone(),
            image_bytes: img_bytes.clone(),
        });

        let ws = WorkspaceId("ws-e2ee".to_string());
        let sid = SessionId("sess-e2ee".to_string());
        let turn = LoroPendingUserTurn {
            turn_id: "t-e2ee-1".to_string(),
            user_id: Some("u-sender".to_string()),
            prompt: String::new(),
            input_blocks: vec![
                json!({
                    "type": "file",
                    "fileId": "f-e2ee-1",
                    "fileName": "secret.txt",
                    "mimeType": "text/plain",
                    "sizeBytes": file_bytes.len(),
                    "sha256": file_sha,
                    "transport": "e2ee",
                    "encryption": { "resourceId": "res-file", "parts": ["f-e2ee-1"] }
                }),
                json!({
                    "type": "image",
                    "imageId": "img-e2ee-1",
                    "fileName": "pic.png",
                    "mimeType": "image/png",
                    "sizeBytes": img_bytes.len(),
                    "transport": "e2ee",
                    "encryption": { "resourceId": "res-img", "parts": ["img-e2ee-1"] }
                }),
            ],
            mcp_server_ids: Vec::new(),
            agent_config_id: None,
            cli_type: None,
            agent_type: None,
            mode_id: None,
            model_id: None,
            config_option_values: BTreeMap::new(),
            status: "pending".to_string(),
        };

        let materialized = materialize_turn_async(
            deps,
            Arc::clone(&attachments) as Arc<dyn SessionAttachmentPort>,
            Some(ctrl),
            &ws,
            &sid.0,
            &workdir,
            &turn,
            true,
        )
        .await;
        let blocks = build_loro_prompt_blocks_with_trusted(
            &(attachments.clone() as Arc<dyn SessionAttachmentPort>),
            &ws,
            &sid.0,
            &materialized.turn,
            true,
            Some("u-other-owner"),
            &materialized.trusted_local_paths,
        )
        .await
        .expect("e2ee attachment-only turn must succeed");
        assert_eq!(
            blocks
                .iter()
                .filter(|b| matches!(b, AcpPromptBlock::ResourceLink { .. }))
                .count(),
            1
        );
        assert_eq!(
            blocks
                .iter()
                .filter(|b| matches!(b, AcpPromptBlock::Image { .. }))
                .count(),
            1
        );

        let spoofed_path = workdir.join("spoofed.txt");
        fs::write(&spoofed_path, b"untrusted").unwrap();
        let spoofed_turn = LoroPendingUserTurn {
            input_blocks: vec![json!({
                "type": "local_attachment",
                "machineId": "m-e2ee",
                "path": spoofed_path.to_string_lossy(),
                "kind": "file",
                "fileName": "spoofed.txt",
                "mimeType": "text/plain",
                "sizeBytes": 9
            })],
            ..turn
        };
        let err = build_loro_prompt_blocks_with_trusted(
            &(attachments as Arc<dyn SessionAttachmentPort>),
            &ws,
            &sid.0,
            &spoofed_turn,
            true,
            Some("u-other-owner"),
            &materialized.trusted_local_paths,
        )
        .await
        .expect_err("untrusted CRDT local_attachment must remain blocked in E2EE workspace");
        assert_eq!(err.kind, lody_ports::PortErrorKind::Forbidden);
    }

    #[tokio::test]
    async fn materialize_remote_image_downloads_even_when_sender_local_image_id_present() {
        let dir = tempfile::tempdir().unwrap();
        let ws = WorkspaceId("ws-remote-img".to_string());
        let sid = SessionId("s-remote-img".to_string());
        let png_bytes = b"\x89PNG\r\n\x1a\nremote-png-bytes".to_vec();
        let clock: Arc<dyn ClockPort> = Arc::new(SystemClock::new());
        let ids: Arc<dyn IdGeneratorPort> = Arc::new(SystemIdGenerator::new());
        let mid = MachineId("m-receiver".to_string());
        let attachments: Arc<dyn SessionAttachmentPort> =
            Arc::new(LocalSessionAttachmentStore::new(
                mid.0.clone(),
                dir.path().join("att"),
                Arc::clone(&clock),
                Arc::clone(&ids),
            ));
        let deps = Arc::new(DaemonDependencies {
            machine_id: mid.clone(),
            identity: Arc::new(StaticMachineIdentity(mid)),
            default_cwd: dir.path().to_path_buf(),
            shell_command: ("/bin/sh".to_string(), Vec::new()),
            agent_env_builder: Arc::new(|_| BTreeMap::new()),
            terminal_env_builder: Arc::new(|_| BTreeMap::new()),
            storage_lease_mode: StorageLeaseMode::OnlineHost,
            storage_lease: None,
            engine: Arc::new(StubEngine),
            history: Arc::new(StubHistory),
            inbox: Arc::new(StubInbox),
            projects: Arc::new(StubProjects),
            schedule_repo: Arc::new(UnavailableScheduleRepo),
            schedule_ledger: Arc::new(UnavailableScheduleLedger),
            automation_store: Arc::new(UnavailableAutomationStore),
            automation_sandbox: Arc::new(UnavailableAutomationSandbox),
            pr_poller_store: Arc::new(UnavailablePrPollerStore),
            github_poller: Arc::new(UnavailableGithubPollerClient),
            diff_store: Arc::new(StubDiff),
            artifacts: Arc::new(StubArtifacts(ManagedArtifactSource::Disabled)),
            acp: Arc::new(StubLauncher),
            pty: Arc::new(UnavailablePtyPort),
            worktree: Arc::new(StubWorktree),
            backend: Some(Arc::new(StubBackend {
                profile: BackendProfile {
                    profile_id: ProfileId("prof-remote-img".to_string()),
                    server_origin: "https://mock.lody.local".to_string(),
                    discovery: WellKnownDiscoveryDocument {
                        schema_version: 1,
                        instance_id: "inst-remote-img".to_string(),
                        control_api_url: "https://mock.lody.local".to_string(),
                        auth_issuer_url: "https://mock.lody.local".to_string(),
                        site_origin: None,
                        auth_methods: Vec::new(),
                        streams_sync_url: None,
                        blob_service_url: None,
                        artifact_mirror_url: None,
                        preview_tunnel_url: None,
                        iroh_relays: None,
                        capabilities: CapabilitySet::local_only(),
                    },
                    network: BackendNetworkPolicy::default(),
                },
                control: StubControlPlane,
                uploader: StubCloudUploader {
                    file_bytes: Vec::new(),
                    image_bytes: png_bytes.clone(),
                },
            })),
            clock,
            ids,
        });
        let turn = lody_ports::LoroPendingUserTurn {
            turn_id: "u-remote-img".to_string(),
            prompt: "inspect".to_string(),
            user_id: Some("u1".to_string()),
            input_blocks: vec![serde_json::json!({
                "type": "image",
                "imageId": "img-r2-99",
                "localImageId": "local-on-sender",
                "machineId": "m-sender",
                "mimeType": "image/png",
                "fileName": "remote.png",
                "transport": "r2",
                "storageSessionId": sid.0,
            })],
            mcp_server_ids: Vec::new(),
            agent_config_id: None,
            cli_type: None,
            agent_type: None,
            mode_id: None,
            model_id: None,
            config_option_values: std::collections::BTreeMap::new(),
            status: "pending".to_string(),
        };

        let materialized = materialize_turn_async(
            deps,
            attachments,
            None,
            &ws,
            &sid.0,
            dir.path(),
            &turn,
            false,
        )
        .await;
        assert_eq!(materialized.turn.input_blocks.len(), 1);
        assert_eq!(
            materialized.turn.input_blocks[0]["data"].as_str(),
            Some(STANDARD.encode(&png_bytes).as_str())
        );
    }

    #[test]
    fn prepare_attachment_allows_empty_files_and_validates_images() {
        let dir = tempfile::tempdir().unwrap();
        let store = LocalSessionAttachmentStore::new(
            "m-1".to_string(),
            dir.path().join("data"),
            Arc::new(SystemClock::new()),
            Arc::new(SystemIdGenerator::new()),
        );
        let ws = WorkspaceId("ws-att".to_string());
        let sid = SessionId("s-att".to_string());

        let empty_txt = dir.path().join("empty.txt");
        fs::write(&empty_txt, b"").unwrap();
        let prepared_file = store
            .prepare_attachment(&PrepareAttachmentRequest {
                workspace_id: ws.clone(),
                session_id: sid.clone(),
                path: empty_txt,
                kind: "file".to_string(),
                file_name: "empty.txt".to_string(),
                mime_type: "text/plain".to_string(),
            })
            .expect("empty regular file should be allowed");
        assert_eq!(prepared_file.size_bytes, 0);

        let empty_png = dir.path().join("empty.png");
        fs::write(&empty_png, b"").unwrap();
        assert!(
            store
                .prepare_attachment(&PrepareAttachmentRequest {
                    workspace_id: ws.clone(),
                    session_id: sid.clone(),
                    path: empty_png,
                    kind: "image".to_string(),
                    file_name: "empty.png".to_string(),
                    mime_type: "image/png".to_string(),
                })
                .is_err()
        );

        let fake_pdf = dir.path().join("evil.png");
        fs::write(&fake_pdf, b"%PDF-1.7 fake").unwrap();
        assert!(
            store
                .prepare_attachment(&PrepareAttachmentRequest {
                    workspace_id: ws.clone(),
                    session_id: sid.clone(),
                    path: fake_pdf,
                    kind: "image".to_string(),
                    file_name: "evil.png".to_string(),
                    mime_type: "image/png".to_string(),
                })
                .is_err()
        );

        let qq_jpg = dir.path().join("qq.png");
        fs::write(
            &qq_jpg,
            [
                0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
            ],
        )
        .unwrap();
        let prepared_img = store
            .prepare_attachment(&PrepareAttachmentRequest {
                workspace_id: ws,
                session_id: sid,
                path: qq_jpg,
                kind: "image".to_string(),
                file_name: "qq.png".to_string(),
                mime_type: "image/png".to_string(),
            })
            .expect("mislabeled JPEG should heal");
        assert_eq!(prepared_img.mime_type, "image/jpeg");
    }
}
