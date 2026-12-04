use crate::ipc::{ServerState, session_control_ok};
use axum::http::HeaderMap;
use axum::response::Response;
use lody_app::{
    LocalImageSource, PrepareAttachmentRequest, PrepareLocalImageRequest, ResolveLocalImageRequest,
    SendLocalFilesRequest, SessionId, WorkspaceId,
};
use serde_json::{Value, json};
use std::path::PathBuf;
use std::sync::Arc;

pub(crate) async fn handle_session_image_prepare_local(
    st: &Arc<ServerState>,
    headers: &HeaderMap,
    workspace_id: WorkspaceId,
    session_id: SessionId,
    payload: &Value,
) -> Response {
    let session_id_str = session_id.0.clone();
    let Some(store) = st.service.session_attachments() else {
        return session_control_ok(
            headers,
            &[json!({
                "type": "session/image-prepare-local_response",
                "sessionId": session_id_str,
                "success": false,
                "error": "session attachment store unavailable",
            })],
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
                return session_control_ok(
                    headers,
                    &[json!({
                        "type": "session/image-prepare-local_response",
                        "sessionId": session_id_str,
                        "success": false,
                        "error": "missing source.base64 or source.path",
                    })],
                );
            }
        }
        None => {
            return session_control_ok(
                headers,
                &[json!({
                    "type": "session/image-prepare-local_response",
                    "sessionId": session_id_str,
                    "success": false,
                    "error": "missing source",
                })],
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
        Ok(Ok(image)) => session_control_ok(
            headers,
            &[json!({
                "type": "session/image-prepare-local_response",
                "sessionId": session_id_str,
                "success": true,
                "image": image,
            })],
        ),
        Ok(Err(err)) => session_control_ok(
            headers,
            &[json!({
                "type": "session/image-prepare-local_response",
                "sessionId": session_id_str,
                "success": false,
                "error": err.to_string(),
            })],
        ),
        Err(err) => session_control_ok(
            headers,
            &[json!({
                "type": "session/image-prepare-local_response",
                "sessionId": session_id_str,
                "success": false,
                "error": err.to_string(),
            })],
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
        return session_control_ok(
            headers,
            &[json!({
                "type": "session/image-resolve-local_response",
                "sessionId": session_id_str,
                "success": false,
                "error": "session attachment store unavailable",
            })],
        );
    };
    let Some(img) = payload.get("image").and_then(Value::as_object) else {
        return session_control_ok(
            headers,
            &[json!({
                "type": "session/image-resolve-local_response",
                "sessionId": session_id_str,
                "success": false,
                "error": "missing image payload",
            })],
        );
    };
    let req = ResolveLocalImageRequest {
        workspace_id,
        session_id,
        image_id: img
            .get("imageId")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        local_image_id: img
            .get("localImageId")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned),
        storage_session_id: img
            .get("storageSessionId")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned),
        machine_id: img
            .get("machineId")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned),
    };
    let res = tokio::task::spawn_blocking(move || store.resolve_local_image(&req)).await;
    match res {
        Ok(Ok(path)) => session_control_ok(
            headers,
            &[json!({
                "type": "session/image-resolve-local_response",
                "sessionId": session_id_str,
                "success": true,
                "path": path.to_string_lossy(),
            })],
        ),
        Ok(Err(err)) => session_control_ok(
            headers,
            &[json!({
                "type": "session/image-resolve-local_response",
                "sessionId": session_id_str,
                "success": false,
                "error": err.to_string(),
            })],
        ),
        Err(err) => session_control_ok(
            headers,
            &[json!({
                "type": "session/image-resolve-local_response",
                "sessionId": session_id_str,
                "success": false,
                "error": err.to_string(),
            })],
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
        return session_control_ok(
            headers,
            &[json!({
                "type": "session/attachment-prepare_response",
                "sessionId": session_id_str,
                "success": false,
                "error": "session attachment store unavailable",
            })],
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
        return session_control_ok(
            headers,
            &[json!({
                "type": "session/attachment-prepare_response",
                "sessionId": session_id_str,
                "success": false,
                "error": "missing path, kind, or fileName",
            })],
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
        Ok(Ok(attachment)) => session_control_ok(
            headers,
            &[json!({
                "type": "session/attachment-prepare_response",
                "sessionId": session_id_str,
                "success": true,
                "attachment": attachment,
            })],
        ),
        Ok(Err(err)) => session_control_ok(
            headers,
            &[json!({
                "type": "session/attachment-prepare_response",
                "sessionId": session_id_str,
                "success": false,
                "error": err.to_string(),
            })],
        ),
        Err(err) => session_control_ok(
            headers,
            &[json!({
                "type": "session/attachment-prepare_response",
                "sessionId": session_id_str,
                "success": false,
                "error": err.to_string(),
            })],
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
    let Some(store) = st.service.session_attachments() else {
        return session_control_ok(
            headers,
            &[json!({
                "type": "session/file-send-local_response",
                "sessionId": session_id_str,
                "success": false,
                "error": "session attachment store unavailable",
            })],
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
        return session_control_ok(
            headers,
            &[json!({
                "type": "session/file-send-local_response",
                "sessionId": session_id_str,
                "success": false,
                "error": "missing paths",
            })],
        );
    }
    let req = SendLocalFilesRequest {
        workspace_id,
        session_id,
        paths,
    };
    let res = tokio::task::spawn_blocking(move || store.send_local_files(&req)).await;
    match res {
        Ok(Ok(files)) => {
            let mut resp = serde_json::Map::new();
            resp.insert(
                "type".to_string(),
                json!("session/file-send-local_response"),
            );
            resp.insert("sessionId".to_string(), json!(session_id_str));
            if let Some(ws) = ws_opt {
                resp.insert("workspaceId".to_string(), json!(ws));
            }
            resp.insert("success".to_string(), json!(true));
            resp.insert("files".to_string(), json!(files));
            session_control_ok(headers, &[Value::Object(resp)])
        }
        Ok(Err(err)) => session_control_ok(
            headers,
            &[json!({
                "type": "session/file-send-local_response",
                "sessionId": session_id_str,
                "success": false,
                "error": err.to_string(),
            })],
        ),
        Err(err) => session_control_ok(
            headers,
            &[json!({
                "type": "session/file-send-local_response",
                "sessionId": session_id_str,
                "success": false,
                "error": err.to_string(),
            })],
        ),
    }
}
