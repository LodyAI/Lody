use crate::ipc::{ServerState, session_control_ok};
use axum::http::HeaderMap;
use axum::response::Response;
use lody_app::{
    LocalImageSource, PrepareAttachmentRequest, PrepareLocalImageRequest, ResolveLocalImageRequest,
    SendLocalFilesRequest, SessionId, WorkspaceId,
};
use lody_wire::{
    SessionAttachmentPrepareResponse, SessionFileSendLocalResponse,
    SessionImagePrepareLocalResponse, SessionImageResolveLocalResponse,
};
use serde::Serialize;
use serde_json::Value;
use std::path::PathBuf;
use std::sync::Arc;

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
    if !st.service.is_workspace_encrypted(&workspace_id.0) {
        return wire_response(
            headers,
            &serde_json::json!({
                "type": "session/file-upload_response",
                "sessionId": session_id_str,
                "workspaceId": ws_opt,
                "success": false,
                "error": "upload_failed",
                "message": "Plaintext remote file upload is unsupported in local daemon; use session/file-send-local",
            }),
        );
    }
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
            &serde_json::json!({
                "type": "session/file-upload_response",
                "sessionId": session_id_str,
                "workspaceId": ws_opt,
                "success": false,
                "error": "invalid_file",
                "message": "missing paths",
            }),
        );
    }
    if paths.len() > lody_app::SESSION_FILE_MAX_COUNT {
        return wire_response(
            headers,
            &serde_json::json!({
                "type": "session/file-upload_response",
                "sessionId": session_id_str,
                "workspaceId": ws_opt,
                "success": false,
                "error": "too_many_files",
                "message": format!("At most {} files are allowed per upload", lody_app::SESSION_FILE_MAX_COUNT),
            }),
        );
    }
    let mime_override = payload
        .get("mimeType")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);
    let kind_str = payload
        .get("kind")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| matches!(*s, "image" | "file"))
        .unwrap_or("file")
        .to_string();

    let service = Arc::clone(&st.service);
    let ws_id = workspace_id.0.clone();
    let sid = session_id_str.clone();
    let upload_res = tokio::task::spawn_blocking(move || {
        let mut uploaded = Vec::new();
        for path in paths {
            let meta = std::fs::metadata(&path).map_err(|err| {
                lody_app::PortError::new(
                    lody_app::PortErrorKind::InvalidInput,
                    format!("cannot read attachment '{}': {err}", path.display()),
                )
            })?;
            if !meta.is_file()
                || meta.len() == 0
                || meta.len() > lody_app::SESSION_FILE_MAX_SIZE_BYTES
            {
                return Err(lody_app::PortError::new(
                    lody_app::PortErrorKind::InvalidInput,
                    format!("invalid attachment size or type for '{}'", path.display()),
                ));
            }
            let file_name = path
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("attachment.bin")
                .to_string();
            let mime = mime_override
                .clone()
                .unwrap_or_else(|| "application/octet-stream".to_string());
            let record =
                service.upload_encrypted_file(&ws_id, &sid, &kind_str, &path, &file_name, &mime)?;
            uploaded.push(record);
        }
        Ok::<Vec<Value>, lody_app::PortError>(uploaded)
    })
    .await;

    match upload_res {
        Ok(Ok(files)) => wire_response(
            headers,
            &serde_json::json!({
                "type": "session/file-upload_response",
                "sessionId": session_id_str,
                "workspaceId": ws_opt,
                "success": true,
                "files": files,
            }),
        ),
        Ok(Err(err)) => wire_response(
            headers,
            &serde_json::json!({
                "type": "session/file-upload_response",
                "sessionId": session_id_str,
                "workspaceId": ws_opt,
                "success": false,
                "error": "upload_failed",
                "message": err.message,
            }),
        ),
        Err(err) => wire_response(
            headers,
            &serde_json::json!({
                "type": "session/file-upload_response",
                "sessionId": session_id_str,
                "workspaceId": ws_opt,
                "success": false,
                "error": "upload_failed",
                "message": err.to_string(),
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
