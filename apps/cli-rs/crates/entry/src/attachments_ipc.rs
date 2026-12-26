use crate::ipc::{ServerState, session_control_ok};
use axum::http::HeaderMap;
use axum::response::Response;
use lody_app::{
    ApplicationService, ErrorCode, LocalImageSource, PortErrorKind, PrepareAttachmentRequest,
    PrepareLocalImageRequest, ResolveLocalImageRequest, SESSION_FILE_MAX_COUNT,
    SESSION_FILE_MAX_SIZE_BYTES, SESSION_IMAGE_MAX_COUNT, SESSION_IMAGE_MAX_SIZE_BYTES,
    SendLocalFilesRequest, SessionId, WorkspaceId,
};
use lody_ports::{SessionImageMime, names_local_workspace};
use lody_wire::{
    SessionAttachmentPrepareResponse, SessionFileSendLocalResponse,
    SessionImagePrepareLocalResponse, SessionImageResolveLocalResponse,
};
use serde::Serialize;
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

static LOCAL_IMAGE_SEQ: AtomicU64 = AtomicU64::new(1);

pub(crate) struct UploadedImagesOutcome {
    pub images: Vec<Value>,
    pub history_entry_id: Option<String>,
    pub attached_to: Option<String>,
    pub content: Value,
    pub warning_message: Option<String>,
}

pub(crate) struct UploadedFilesOutcome {
    pub files: Vec<Value>,
    pub history_entry_id: Option<String>,
    pub attached_to: Option<String>,
    pub warning_message: Option<String>,
}

pub(crate) struct UploadFailure {
    pub error_code: &'static str,
    pub message: String,
}

fn next_local_image_id() -> String {
    let seq = LOCAL_IMAGE_SEQ.fetch_add(1, Ordering::Relaxed);
    let pid = std::process::id();
    format!("img-{pid:x}-{seq:08x}")
}

fn sanitize_upload_file_name(raw: &str, fallback: &str) -> String {
    let normalized = raw.replace('\\', "/");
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

fn read_image_header_prefix(path: &Path) -> Result<Vec<u8>, UploadFailure> {
    use std::io::Read as _;
    let file = std::fs::File::open(path).map_err(|err| UploadFailure {
        error_code: "invalid_file",
        message: format!("cannot read image '{}': {err}", path.display()),
    })?;
    let mut header = Vec::new();
    file.take(4096)
        .read_to_end(&mut header)
        .map_err(|err| UploadFailure {
            error_code: "invalid_file",
            message: format!("cannot read image '{}': {err}", path.display()),
        })?;
    Ok(header)
}

fn resolve_upload_file_mime(path: &Path, mime_override: Option<&str>) -> String {
    if let Some(hint) = mime_override.map(str::trim).filter(|s| !s.is_empty()) {
        return hint
            .split(';')
            .next()
            .unwrap_or(hint)
            .trim()
            .to_ascii_lowercase();
    }
    let ext = path
        .extension()
        .and_then(|s| s.to_str())
        .map(str::trim)
        .unwrap_or("")
        .to_ascii_lowercase();
    match ext.as_str() {
        "txt" | "text" | "log" | "env" | "ini" | "cfg" | "conf" | "properties" | "diff"
        | "patch" | "rs" | "py" | "rb" | "go" | "java" | "kt" | "swift" | "c" | "cpp" | "h"
        | "hpp" | "cs" | "php" | "sql" | "proto" | "tf" | "hcl" | "tex" | "rst" | "sh" | "bash"
        | "zsh" => "text/plain".to_string(),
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
        "pdf" => "application/pdf".to_string(),
        "zip" => "application/zip".to_string(),
        "gz" | "gzip" => "application/gzip".to_string(),
        "tar" => "application/x-tar".to_string(),
        "png" => "image/png".to_string(),
        "jpg" | "jpeg" => "image/jpeg".to_string(),
        "webp" => "image/webp".to_string(),
        "gif" => "image/gif".to_string(),
        "svg" => "image/svg+xml".to_string(),
        _ => "application/octet-stream".to_string(),
    }
}

fn validate_regular_upload_file(
    path: &Path,
    max_bytes: u64,
    label: &str,
) -> Result<(), UploadFailure> {
    let sym_meta = std::fs::symlink_metadata(path).map_err(|err| UploadFailure {
        error_code: "invalid_file",
        message: format!("cannot access {label} '{}': {err}", path.display()),
    })?;
    if sym_meta.file_type().is_symlink() {
        return Err(UploadFailure {
            error_code: "invalid_file",
            message: format!("refusing symlink {label}: '{}'", path.display()),
        });
    }
    if !sym_meta.is_file() {
        return Err(UploadFailure {
            error_code: "invalid_file",
            message: format!("path is not a regular file: '{}'", path.display()),
        });
    }
    let len = sym_meta.len();
    if len == 0 {
        return Err(UploadFailure {
            error_code: "invalid_file",
            message: format!("cannot upload empty {label}: '{}'", path.display()),
        });
    }
    if len > max_bytes {
        return Err(UploadFailure {
            error_code: "invalid_file",
            message: format!(
                "{label} exceeds size limit ({len} bytes > {max_bytes} bytes): '{}'",
                path.display()
            ),
        });
    }
    Ok(())
}

fn map_history_record_error(err: lody_app::PortError) -> UploadFailure {
    let error_code = match err.code() {
        ErrorCode::SessionArchived => "session_archived",
        ErrorCode::SessionNotFound => "session_not_found",
        ErrorCode::Forbidden => "forbidden",
        _ => "upload_failed",
    };
    UploadFailure {
        error_code,
        message: err.message,
    }
}

fn map_port_upload_error(err: lody_app::PortError) -> UploadFailure {
    let error_code = match err.kind {
        PortErrorKind::InvalidInput | PortErrorKind::NotFound => "invalid_file",
        PortErrorKind::CapabilityUnavailable => "cloud_attachment_upload_unavailable",
        PortErrorKind::Unauthorized | PortErrorKind::Forbidden => "unauthorized",
        _ => "upload_failed",
    };
    UploadFailure {
        error_code,
        message: err.message,
    }
}

pub(crate) async fn upload_session_images_core(
    service: &Arc<dyn ApplicationService>,
    workspace_id: &WorkspaceId,
    session_id: &SessionId,
    paths: Vec<PathBuf>,
) -> Result<UploadedImagesOutcome, UploadFailure> {
    if paths.is_empty() {
        return Err(UploadFailure {
            error_code: "invalid_file",
            message: "missing paths".to_string(),
        });
    }
    if paths.len() > SESSION_IMAGE_MAX_COUNT {
        return Err(UploadFailure {
            error_code: "too_many_images",
            message: format!("At most {SESSION_IMAGE_MAX_COUNT} images are allowed per upload"),
        });
    }

    let svc = Arc::clone(service);
    let ws = workspace_id.clone();
    let sid = session_id.clone();
    tokio::task::spawn_blocking(move || -> Result<UploadedImagesOutcome, UploadFailure> {
        let mut validated = Vec::with_capacity(paths.len());
        for path in paths {
            validate_regular_upload_file(&path, SESSION_IMAGE_MAX_SIZE_BYTES, "image")?;
            let header = read_image_header_prefix(&path)?;
            let mime = SessionImageMime::validate_for_upload(&header, Some(&path), None)
                .map_err(map_port_upload_error)?
                .as_str();
            let file_name = sanitize_upload_file_name(
                path.file_name().and_then(|n| n.to_str()).unwrap_or("image"),
                "image",
            );
            validated.push((path, file_name, mime));
        }

        let encrypted = svc.is_workspace_encrypted(&ws.0);
        let local_ws = names_local_workspace(&ws.0);
        let mut images = Vec::with_capacity(validated.len());

        if encrypted {
            for (path, file_name, mime) in validated {
                let mut record = svc
                    .upload_encrypted_file(&ws.0, &sid.0, "image", &path, &file_name, mime)
                    .map_err(map_port_upload_error)?;
                if let Some(obj) = record.as_object_mut() {
                    if obj.get("transport").and_then(Value::as_str) == Some("e2ee") {
                        obj.insert("transport".to_string(), Value::String("r2".to_string()));
                    }
                    if !obj.contains_key("imageId")
                        && let Some(fid) = obj.get("fileId").cloned()
                    {
                        obj.insert("imageId".to_string(), fid);
                    }
                    obj.remove("fileId");
                    obj.remove("type");
                    obj.remove("textPreview");
                    obj.remove("sha256");
                    obj.remove("uploadedAt");
                }
                images.push(record);
            }
        } else if !local_ws {
            let uploader = svc.cloud_attachment_upload().ok_or_else(|| UploadFailure {
                error_code: "cloud_attachment_upload_unavailable",
                message: "Cloud image upload is unavailable without an authenticated cloud backend"
                    .to_string(),
            })?;
            for (path, _, mime) in validated {
                let uploaded = uploader
                    .upload_session_image(&ws, &sid, &path, Some(mime))
                    .map_err(map_port_upload_error)?;
                let val = serde_json::to_value(&uploaded).map_err(|err| UploadFailure {
                    error_code: "upload_failed",
                    message: err.to_string(),
                })?;
                images.push(val);
            }
        } else {
            let store = svc.session_attachments().ok_or_else(|| UploadFailure {
                error_code: "upload_failed",
                message: "session attachment store unavailable".to_string(),
            })?;
            for (path, file_name, mime) in validated {
                let req = PrepareLocalImageRequest {
                    workspace_id: ws.clone(),
                    session_id: sid.clone(),
                    image_id: next_local_image_id(),
                    source: LocalImageSource::Path { path },
                    file_name,
                    mime_type: mime.to_string(),
                };
                let prepared = store
                    .prepare_local_image(&req)
                    .map_err(map_port_upload_error)?;
                let val = serde_json::to_value(&prepared).map_err(|err| UploadFailure {
                    error_code: "upload_failed",
                    message: err.to_string(),
                })?;
                images.push(val);
            }
        }

        let history_res = svc
            .record_uploaded_session_attachments(&ws, &sid, "images", &images)
            .map_err(map_history_record_error)?;
        let (history_entry_id, attached_to) = match history_res {
            Some((entry_id, attached)) => (Some(entry_id), Some(attached)),
            None => (None, None),
        };
        let stripped_images: Vec<Value> = images
            .iter()
            .map(|img| {
                let Some(obj) = img.as_object() else {
                    return img.clone();
                };
                let mut cloned = obj.clone();
                cloned.remove("downloadUrl");
                Value::Object(cloned)
            })
            .collect();
        let content = json!({
            "type": "image_group",
            "images": stripped_images,
        });

        Ok(UploadedImagesOutcome {
            images,
            history_entry_id,
            attached_to,
            content,
            warning_message: None,
        })
    })
    .await
    .map_err(|err| UploadFailure {
        error_code: "upload_failed",
        message: err.to_string(),
    })?
}

pub(crate) async fn upload_session_files_core(
    service: &Arc<dyn ApplicationService>,
    workspace_id: &WorkspaceId,
    session_id: &SessionId,
    paths: Vec<PathBuf>,
    mime_override: Option<String>,
) -> Result<UploadedFilesOutcome, UploadFailure> {
    if paths.is_empty() {
        return Err(UploadFailure {
            error_code: "invalid_file",
            message: "missing paths".to_string(),
        });
    }
    if paths.len() > SESSION_FILE_MAX_COUNT {
        return Err(UploadFailure {
            error_code: "too_many_files",
            message: format!("At most {SESSION_FILE_MAX_COUNT} files are allowed per upload"),
        });
    }

    let svc = Arc::clone(service);
    let ws = workspace_id.clone();
    let sid = session_id.clone();
    tokio::task::spawn_blocking(move || -> Result<UploadedFilesOutcome, UploadFailure> {
        let mut validated = Vec::with_capacity(paths.len());
        for path in &paths {
            validate_regular_upload_file(path, SESSION_FILE_MAX_SIZE_BYTES, "file")?;
            let file_name = sanitize_upload_file_name(
                path.file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or("attachment.bin"),
                "file",
            );
            let mime = resolve_upload_file_mime(path, mime_override.as_deref());
            validated.push((path.clone(), file_name, mime));
        }

        let encrypted = svc.is_workspace_encrypted(&ws.0);
        let local_ws = names_local_workspace(&ws.0);
        let mut files = Vec::with_capacity(validated.len());

        if encrypted {
            for (path, file_name, mime) in validated {
                let mut record = svc
                    .upload_encrypted_file(&ws.0, &sid.0, "file", &path, &file_name, &mime)
                    .map_err(map_port_upload_error)?;
                if let Some(obj) = record.as_object_mut()
                    && obj.get("transport").and_then(Value::as_str) == Some("e2ee")
                {
                    obj.insert("transport".to_string(), Value::String("r2".to_string()));
                }
                files.push(record);
            }
        } else if !local_ws {
            let uploader = svc.cloud_attachment_upload().ok_or_else(|| UploadFailure {
                error_code: "cloud_attachment_upload_unavailable",
                message: "Cloud file upload is unavailable without an authenticated cloud backend"
                    .to_string(),
            })?;
            for (path, _, mime) in validated {
                let uploaded = uploader
                    .upload_session_file(&ws, &sid, &path, Some(&mime))
                    .map_err(map_port_upload_error)?;
                let val = serde_json::to_value(&uploaded).map_err(|err| UploadFailure {
                    error_code: "upload_failed",
                    message: err.to_string(),
                })?;
                files.push(val);
            }
        } else {
            let store = svc.session_attachments().ok_or_else(|| UploadFailure {
                error_code: "upload_failed",
                message: "session attachment store unavailable".to_string(),
            })?;
            let req = SendLocalFilesRequest {
                workspace_id: ws.clone(),
                session_id: sid.clone(),
                paths,
            };
            let sent = store
                .send_local_files(&req)
                .map_err(map_port_upload_error)?;
            for item in sent {
                let val = serde_json::to_value(&item).map_err(|err| UploadFailure {
                    error_code: "upload_failed",
                    message: err.to_string(),
                })?;
                files.push(val);
            }
        }

        let history_res = svc
            .record_uploaded_session_attachments(&ws, &sid, "files", &files)
            .map_err(map_history_record_error)?;
        let (history_entry_id, attached_to) = match history_res {
            Some((entry_id, attached)) => (Some(entry_id), Some(attached)),
            None => (None, None),
        };

        Ok(UploadedFilesOutcome {
            files,
            history_entry_id,
            attached_to,
            warning_message: None,
        })
    })
    .await
    .map_err(|err| UploadFailure {
        error_code: "upload_failed",
        message: err.to_string(),
    })?
}

fn wire_response<T: Serialize>(headers: &HeaderMap, item: &T) -> Response {
    let val = serde_json::to_value(item).unwrap_or(Value::Null);
    session_control_ok(headers, &[val])
}

pub(crate) async fn handle_session_image_prepare_local(
    st: &Arc<ServerState>,
    headers: &HeaderMap,
    workspace_id: WorkspaceId,
    session_id: SessionId,
    payload: &Value,
) -> Response {
    let session_id_str = session_id.0.clone();
    let Some(store) = st.service.session_attachments() else {
        return wire_response(
            headers,
            &SessionImagePrepareLocalResponse {
                kind: "session/image-prepare-local_response".to_string(),
                session_id: session_id_str,
                success: false,
                image: None,
                code: None,
                error: Some("session attachment store unavailable".to_string()),
            },
        );
    };
    let image_id = payload
        .get("imageId")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("")
        .to_string();
    let file_name = payload
        .get("fileName")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("image.png")
        .to_string();
    let mime_type = payload
        .get("mimeType")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("")
        .to_string();
    let source = match payload.get("source").and_then(Value::as_object) {
        Some(obj) => {
            if let Some(b64) = obj.get("base64").and_then(Value::as_str) {
                LocalImageSource::Base64 {
                    base64: b64.to_string(),
                }
            } else if let Some(p) = obj.get("path").and_then(Value::as_str) {
                LocalImageSource::Path {
                    path: PathBuf::from(p),
                }
            } else {
                return wire_response(
                    headers,
                    &SessionImagePrepareLocalResponse {
                        kind: "session/image-prepare-local_response".to_string(),
                        session_id: session_id_str,
                        success: false,
                        image: None,
                        code: None,
                        error: Some("missing source.base64 or source.path".to_string()),
                    },
                );
            }
        }
        None => {
            return wire_response(
                headers,
                &SessionImagePrepareLocalResponse {
                    kind: "session/image-prepare-local_response".to_string(),
                    session_id: session_id_str,
                    success: false,
                    image: None,
                    code: None,
                    error: Some("missing source".to_string()),
                },
            );
        }
    };

    let req = PrepareLocalImageRequest {
        workspace_id,
        session_id,
        image_id,
        source,
        file_name,
        mime_type,
    };
    let res = tokio::task::spawn_blocking(move || store.prepare_local_image(&req)).await;
    match res {
        Ok(Ok(image)) => wire_response(
            headers,
            &SessionImagePrepareLocalResponse {
                kind: "session/image-prepare-local_response".to_string(),
                session_id: session_id_str,
                success: true,
                image: Some(image),
                code: None,
                error: None,
            },
        ),
        Ok(Err(err)) => session_control_ok(
            headers,
            &[crate::error_map::session_control_err_envelope(
                "session/image-prepare-local_response",
                &session_id_str,
                &err,
            )],
        ),
        Err(err) => wire_response(
            headers,
            &SessionImagePrepareLocalResponse {
                kind: "session/image-prepare-local_response".to_string(),
                session_id: session_id_str,
                success: false,
                image: None,
                code: None,
                error: Some(err.to_string()),
            },
        ),
    }
}

pub(crate) async fn handle_session_image_resolve_local(
    st: &Arc<ServerState>,
    headers: &HeaderMap,
    workspace_id: WorkspaceId,
    session_id: SessionId,
    payload: &Value,
) -> Response {
    let session_id_str = session_id.0.clone();
    let Some(store) = st.service.session_attachments() else {
        return wire_response(
            headers,
            &SessionImageResolveLocalResponse {
                kind: "session/image-resolve-local_response".to_string(),
                session_id: session_id_str,
                success: false,
                path: None,
                code: None,
                error: Some("session attachment store unavailable".to_string()),
            },
        );
    };
    let Some(img_obj) = payload.get("image").and_then(Value::as_object) else {
        return wire_response(
            headers,
            &SessionImageResolveLocalResponse {
                kind: "session/image-resolve-local_response".to_string(),
                session_id: session_id_str,
                success: false,
                path: None,
                code: None,
                error: Some("missing image object".to_string()),
            },
        );
    };
    let image_id = img_obj
        .get("imageId")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("")
        .to_string();
    let local_image_id = img_obj
        .get("localImageId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);
    let storage_session_id = img_obj
        .get("storageSessionId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);
    let machine_id = img_obj
        .get("machineId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);

    let req = ResolveLocalImageRequest {
        workspace_id,
        session_id,
        image_id,
        local_image_id,
        storage_session_id,
        machine_id,
    };
    let res = tokio::task::spawn_blocking(move || store.resolve_local_image(&req)).await;
    match res {
        Ok(Ok(path)) => wire_response(
            headers,
            &SessionImageResolveLocalResponse {
                kind: "session/image-resolve-local_response".to_string(),
                session_id: session_id_str,
                success: true,
                path: Some(path.to_string_lossy().into_owned()),
                code: None,
                error: None,
            },
        ),
        Ok(Err(err)) => session_control_ok(
            headers,
            &[crate::error_map::session_control_err_envelope(
                "session/image-resolve-local_response",
                &session_id_str,
                &err,
            )],
        ),
        Err(err) => wire_response(
            headers,
            &SessionImageResolveLocalResponse {
                kind: "session/image-resolve-local_response".to_string(),
                session_id: session_id_str,
                success: false,
                path: None,
                code: None,
                error: Some(err.to_string()),
            },
        ),
    }
}

pub(crate) async fn handle_session_attachment_prepare(
    st: &Arc<ServerState>,
    headers: &HeaderMap,
    workspace_id: WorkspaceId,
    session_id: SessionId,
    payload: &Value,
) -> Response {
    let session_id_str = session_id.0.clone();
    let Some(store) = st.service.session_attachments() else {
        return wire_response(
            headers,
            &SessionAttachmentPrepareResponse {
                kind: "session/attachment-prepare_response".to_string(),
                session_id: session_id_str,
                success: false,
                attachment: None,
                code: None,
                error: Some("session attachment store unavailable".to_string()),
            },
        );
    };
    let raw_path = payload
        .get("path")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    let kind = payload
        .get("kind")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("")
        .to_string();
    let file_name = payload
        .get("fileName")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("")
        .to_string();
    let mime_type = payload
        .get("mimeType")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("application/octet-stream")
        .to_string();
    if raw_path.is_empty() || kind.is_empty() || file_name.is_empty() {
        return wire_response(
            headers,
            &SessionAttachmentPrepareResponse {
                kind: "session/attachment-prepare_response".to_string(),
                session_id: session_id_str,
                success: false,
                attachment: None,
                code: None,
                error: Some("missing path, kind, or fileName".to_string()),
            },
        );
    }
    let req = PrepareAttachmentRequest {
        workspace_id,
        session_id,
        path: PathBuf::from(raw_path),
        kind,
        file_name,
        mime_type,
    };
    let res = tokio::task::spawn_blocking(move || store.prepare_attachment(&req)).await;
    match res {
        Ok(Ok(attachment)) => wire_response(
            headers,
            &SessionAttachmentPrepareResponse {
                kind: "session/attachment-prepare_response".to_string(),
                session_id: session_id_str,
                success: true,
                attachment: Some(attachment),
                code: None,
                error: None,
            },
        ),
        Ok(Err(err)) => session_control_ok(
            headers,
            &[crate::error_map::session_control_err_envelope(
                "session/attachment-prepare_response",
                &session_id_str,
                &err,
            )],
        ),
        Err(err) => wire_response(
            headers,
            &SessionAttachmentPrepareResponse {
                kind: "session/attachment-prepare_response".to_string(),
                session_id: session_id_str,
                success: false,
                attachment: None,
                code: None,
                error: Some(err.to_string()),
            },
        ),
    }
}

pub(crate) async fn handle_session_file_send_local(
    st: &Arc<ServerState>,
    headers: &HeaderMap,
    workspace_id: WorkspaceId,
    session_id: SessionId,
    payload: &Value,
) -> Response {
    let session_id_str = session_id.0.clone();
    let ws_opt = payload
        .get("workspaceId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);
    if st.service.is_workspace_encrypted(&workspace_id.0) {
        return wire_response(
            headers,
            &SessionFileSendLocalResponse {
                kind: "session/file-send-local_response".to_string(),
                session_id: session_id_str,
                workspace_id: ws_opt,
                success: false,
                files: None,
                code: None,
                error: Some(
                    "Local file attachment preparation is unavailable for encrypted workspaces"
                        .to_string(),
                ),
                message: None,
            },
        );
    }
    let Some(store) = st.service.session_attachments() else {
        return wire_response(
            headers,
            &SessionFileSendLocalResponse {
                kind: "session/file-send-local_response".to_string(),
                session_id: session_id_str,
                workspace_id: ws_opt,
                success: false,
                files: None,
                code: None,
                error: Some("session attachment store unavailable".to_string()),
                message: None,
            },
        );
    };
    let paths: Vec<PathBuf> = payload
        .get("paths")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(PathBuf::from)
                .collect()
        })
        .unwrap_or_default();
    if paths.is_empty() {
        return wire_response(
            headers,
            &SessionFileSendLocalResponse {
                kind: "session/file-send-local_response".to_string(),
                session_id: session_id_str,
                workspace_id: ws_opt,
                success: false,
                files: None,
                code: None,
                error: Some("missing paths".to_string()),
                message: None,
            },
        );
    }
    let req = SendLocalFilesRequest {
        workspace_id,
        session_id,
        paths,
    };
    let res = tokio::task::spawn_blocking(move || store.send_local_files(&req)).await;
    match res {
        Ok(Ok(files)) => wire_response(
            headers,
            &SessionFileSendLocalResponse {
                kind: "session/file-send-local_response".to_string(),
                session_id: session_id_str,
                workspace_id: ws_opt,
                success: true,
                files: Some(files),
                code: None,
                error: None,
                message: None,
            },
        ),
        Ok(Err(err)) => session_control_ok(
            headers,
            &[crate::error_map::session_control_err_envelope(
                "session/file-send-local_response",
                &session_id_str,
                &err,
            )],
        ),
        Err(err) => wire_response(
            headers,
            &SessionFileSendLocalResponse {
                kind: "session/file-send-local_response".to_string(),
                session_id: session_id_str,
                workspace_id: ws_opt,
                success: false,
                files: None,
                code: None,
                error: Some(err.to_string()),
                message: None,
            },
        ),
    }
}

pub(crate) async fn handle_session_image_upload(
    st: &Arc<ServerState>,
    headers: &HeaderMap,
    workspace_id: WorkspaceId,
    session_id: SessionId,
    payload: &Value,
) -> Response {
    let session_id_str = session_id.0.clone();
    let ws_opt = payload
        .get("workspaceId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .or_else(|| Some(workspace_id.0.clone()));
    let paths: Vec<PathBuf> = payload
        .get("paths")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(PathBuf::from)
                .collect()
        })
        .unwrap_or_default();

    match upload_session_images_core(&st.service, &workspace_id, &session_id, paths).await {
        Ok(outcome) => {
            let mut body = json!({
                "type": "session/image-upload_response",
                "sessionId": session_id_str,
                "workspaceId": ws_opt,
                "success": true,
                "content": outcome.content,
                "images": outcome.images,
            });
            if let Some(obj) = body.as_object_mut() {
                if let Some(entry_id) = outcome.history_entry_id {
                    obj.insert("historyEntryId".to_string(), Value::String(entry_id));
                }
                if let Some(attached) = outcome.attached_to {
                    obj.insert("attachedTo".to_string(), Value::String(attached));
                }
                if let Some(msg) = outcome.warning_message {
                    obj.insert("message".to_string(), Value::String(msg));
                }
            }
            wire_response(headers, &body)
        }
        Err(err) => wire_response(
            headers,
            &json!({
                "type": "session/image-upload_response",
                "sessionId": session_id_str,
                "workspaceId": ws_opt,
                "success": false,
                "error": err.error_code,
                "message": err.message,
            }),
        ),
    }
}

pub(crate) async fn handle_session_file_upload(
    st: &Arc<ServerState>,
    headers: &HeaderMap,
    workspace_id: WorkspaceId,
    session_id: SessionId,
    payload: &Value,
) -> Response {
    let session_id_str = session_id.0.clone();
    let ws_opt = payload
        .get("workspaceId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .or_else(|| Some(workspace_id.0.clone()));
    let kind_str = payload
        .get("kind")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| matches!(*s, "image" | "file"))
        .unwrap_or("file");
    let paths: Vec<PathBuf> = payload
        .get("paths")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(PathBuf::from)
                .collect()
        })
        .unwrap_or_default();
    let mime_override = payload
        .get("mimeType")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);

    if kind_str == "image" && st.service.is_workspace_encrypted(&workspace_id.0) {
        return match upload_session_images_core(&st.service, &workspace_id, &session_id, paths)
            .await
        {
            Ok(outcome) => {
                let mut body = json!({
                    "type": "session/file-upload_response",
                    "sessionId": session_id_str,
                    "workspaceId": ws_opt,
                    "success": true,
                    "files": outcome.images,
                });
                if let Some(obj) = body.as_object_mut() {
                    if let Some(entry_id) = outcome.history_entry_id {
                        obj.insert("historyEntryId".to_string(), Value::String(entry_id));
                    }
                    if let Some(attached) = outcome.attached_to {
                        obj.insert("attachedTo".to_string(), Value::String(attached));
                    }
                }
                wire_response(headers, &body)
            }
            Err(err) => wire_response(
                headers,
                &json!({
                    "type": "session/file-upload_response",
                    "sessionId": session_id_str,
                    "workspaceId": ws_opt,
                    "success": false,
                    "error": err.error_code,
                    "message": err.message,
                }),
            ),
        };
    }

    match upload_session_files_core(
        &st.service,
        &workspace_id,
        &session_id,
        paths,
        mime_override,
    )
    .await
    {
        Ok(outcome) => {
            let mut body = json!({
                "type": "session/file-upload_response",
                "sessionId": session_id_str,
                "workspaceId": ws_opt,
                "success": true,
                "files": outcome.files,
            });
            if let Some(obj) = body.as_object_mut() {
                if let Some(entry_id) = outcome.history_entry_id {
                    obj.insert("historyEntryId".to_string(), Value::String(entry_id));
                }
                if let Some(attached) = outcome.attached_to {
                    obj.insert("attachedTo".to_string(), Value::String(attached));
                }
                if let Some(msg) = outcome.warning_message {
                    obj.insert("message".to_string(), Value::String(msg));
                }
            }
            wire_response(headers, &body)
        }
        Err(err) => wire_response(
            headers,
            &json!({
                "type": "session/file-upload_response",
                "sessionId": session_id_str,
                "workspaceId": ws_opt,
                "success": false,
                "error": err.error_code,
                "message": err.message,
            }),
        ),
    }
}

pub(crate) async fn handle_session_file_download(
    st: &Arc<ServerState>,
    headers: &HeaderMap,
    workspace_id: WorkspaceId,
    session_id: SessionId,
    payload: &Value,
) -> Response {
    let session_id_str = session_id.0.clone();
    let Some(manifest) = payload.get("encryption").cloned() else {
        return wire_response(
            headers,
            &serde_json::json!({
                "type": "session/file-download_response",
                "sessionId": session_id_str,
                "workspaceId": workspace_id.0,
                "success": false,
                "error": "invalid_request",
                "message": "missing encryption manifest",
            }),
        );
    };
    let Some(dest_str) = payload
        .get("destPath")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return wire_response(
            headers,
            &serde_json::json!({
                "type": "session/file-download_response",
                "sessionId": session_id_str,
                "workspaceId": workspace_id.0,
                "success": false,
                "error": "invalid_request",
                "message": "missing destPath",
            }),
        );
    };
    let dest_path = PathBuf::from(dest_str);
    let service = Arc::clone(&st.service);
    let ws_id = workspace_id.0.clone();
    let sid = session_id_str.clone();
    let res = tokio::task::spawn_blocking(move || {
        service.download_encrypted_file(&ws_id, &sid, &manifest, &dest_path)
    })
    .await;

    match res {
        Ok(Ok(val)) => wire_response(
            headers,
            &serde_json::json!({
                "type": "session/file-download_response",
                "sessionId": session_id_str,
                "workspaceId": workspace_id.0,
                "success": true,
                "sizeBytes": val.get("sizeBytes"),
                "sha256": val.get("sha256"),
                "path": val.get("path"),
            }),
        ),
        Ok(Err(err)) => wire_response(
            headers,
            &serde_json::json!({
                "type": "session/file-download_response",
                "sessionId": session_id_str,
                "workspaceId": workspace_id.0,
                "success": false,
                "error": "download_failed",
                "message": err.message,
            }),
        ),
        Err(err) => wire_response(
            headers,
            &serde_json::json!({
                "type": "session/file-download_response",
                "sessionId": session_id_str,
                "workspaceId": workspace_id.0,
                "success": false,
                "error": "download_failed",
                "message": err.to_string(),
            }),
        ),
    }
}
