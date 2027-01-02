#![expect(clippy::disallowed_methods, reason = "test helper task")]
#![forbid(unsafe_code)]

use axum::body::Bytes;
use axum::extract::{Path as AxumPath, State};
use axum::http::{HeaderMap, StatusCode};
use axum::routing::{delete, get, post, put};
use axum::{Json, Router};
use lody_backend::{CloudAttachmentClient, is_text_previewable};
use lody_ports::{
    BackendNetworkPolicy, CloudAttachmentUploadPort, PortErrorKind, SESSION_FILE_MAX_SIZE_BYTES,
    SESSION_IMAGE_MAX_SIZE_BYTES, SessionId, WorkspaceId,
};
use parking_lot::Mutex;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::Arc;
use tempfile::TempDir;
use tokio::net::TcpListener;

#[derive(Default)]
struct MockCloudStorage {
    expected_token: String,
    images: HashMap<(String, String), (Vec<u8>, String)>,
    files: HashMap<(String, String), Vec<u8>>,
    multipart_uploads: HashMap<String, MultipartSession>,
    fail_part2_once: bool,
    fail_all_parts: bool,
    aborted_uploads: Vec<String>,
}

struct MultipartSession {
    session_id: String,
    file_id: String,
    file_name: String,
    mime_type: String,
    sha256: String,
    size_bytes: u64,
    text_preview: bool,
    parts: HashMap<u64, Vec<u8>>,
}

fn check_auth(headers: &HeaderMap, expected: &str) -> Result<(), (StatusCode, String)> {
    let actual = headers
        .get(axum::http::header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    if actual != format!("Bearer {expected}") {
        return Err((StatusCode::UNAUTHORIZED, "unauthorized".to_string()));
    }
    Ok(())
}

async fn upload_image(
    State(st): State<Arc<Mutex<MockCloudStorage>>>,
    AxumPath(_ws): AxumPath<String>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<Value>, (StatusCode, String)> {
    let ct = headers
        .get(axum::http::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .ok_or((StatusCode::BAD_REQUEST, "missing content-type".to_string()))?;
    let boundary = ct
        .split("boundary=")
        .nth(1)
        .map(str::trim)
        .ok_or((StatusCode::BAD_REQUEST, "missing boundary".to_string()))?;
    let raw = body.to_vec();
    let delim = format!("--{boundary}").into_bytes();
    let mut parts = Vec::new();
    let mut cursor = 0usize;
    while let Some(pos) = raw[cursor..]
        .windows(delim.len())
        .position(|w| w == delim.as_slice())
    {
        let start = cursor + pos + delim.len();
        if raw[start..].starts_with(b"--") {
            break;
        }
        let part_start = if raw[start..].starts_with(b"\r\n") {
            start + 2
        } else {
            start
        };
        if let Some(next_rel) = raw[part_start..]
            .windows(delim.len())
            .position(|w| w == delim.as_slice())
        {
            let mut part_end = part_start + next_rel;
            if part_end >= 2 && &raw[part_end - 2..part_end] == b"\r\n" {
                part_end -= 2;
            }
            parts.push(&raw[part_start..part_end]);
            cursor = part_start + next_rel;
        } else {
            break;
        }
    }

    let mut session_id = String::new();
    let mut file_name = String::new();
    let mut mime_type = String::new();
    let mut file_bytes = Vec::new();
    for part in parts {
        let sep = part
            .windows(4)
            .position(|w| w == b"\r\n\r\n")
            .ok_or((StatusCode::BAD_REQUEST, "bad part headers".to_string()))?;
        let hdr_str = std::str::from_utf8(&part[..sep])
            .map_err(|_| (StatusCode::BAD_REQUEST, "bad utf8 headers".to_string()))?;
        let payload = &part[sep + 4..];
        if hdr_str.contains("name=\"sessionId\"") {
            session_id = String::from_utf8_lossy(payload).to_string();
        } else if hdr_str.contains("name=\"file\"") {
            file_bytes = payload.to_vec();
            if let Some(fname_part) = hdr_str.split("filename=\"").nth(1) {
                file_name = fname_part.split('"').next().unwrap_or("image").to_string();
            }
            for line in hdr_str.lines() {
                if let Some(ct_val) = line.strip_prefix("Content-Type:") {
                    mime_type = ct_val.trim().to_string();
                }
            }
        }
    }
    if session_id.is_empty() || file_bytes.is_empty() {
        return Err((
            StatusCode::BAD_REQUEST,
            "missing sessionId or file part".to_string(),
        ));
    }

    let mut guard = st.lock();
    check_auth(&headers, &guard.expected_token)?;
    let image_id = format!("img-{}", guard.images.len() + 1);
    let size_bytes = file_bytes.len() as u64;
    guard.images.insert(
        (session_id.clone(), image_id.clone()),
        (file_bytes, mime_type.clone()),
    );
    Ok(Json(json!({
        "image": {
            "imageId": image_id,
            "storageId": "r2-img-1",
            "mimeType": mime_type,
            "fileName": file_name,
            "sizeBytes": size_bytes,
            "uploadedAt": 1_700_000_000_000u64,
        }
    })))
}

async fn download_image(
    State(st): State<Arc<Mutex<MockCloudStorage>>>,
    AxumPath((_ws, sid, image_id)): AxumPath<(String, String, String)>,
    headers: HeaderMap,
) -> Result<Vec<u8>, (StatusCode, String)> {
    let guard = st.lock();
    check_auth(&headers, &guard.expected_token)?;
    guard
        .images
        .get(&(sid, image_id))
        .map(|(b, _)| b.clone())
        .ok_or((StatusCode::NOT_FOUND, "image not found".to_string()))
}

fn header_str(headers: &HeaderMap, name: &str) -> Result<String, (StatusCode, String)> {
    headers
        .get(name)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string())
        .ok_or((StatusCode::BAD_REQUEST, format!("missing header {name}")))
}

fn decode_percent_utf8(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && i + 2 < bytes.len()
            && let Ok(hex_str) = std::str::from_utf8(&bytes[i + 1..i + 3])
            && let Ok(val) = u8::from_str_radix(hex_str, 16)
        {
            out.push(val);
            i += 3;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

async fn upload_file_single(
    State(st): State<Arc<Mutex<MockCloudStorage>>>,
    AxumPath(_ws): AxumPath<String>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<Value>, (StatusCode, String)> {
    let mut guard = st.lock();
    check_auth(&headers, &guard.expected_token)?;
    let session_id = header_str(&headers, "x-session-id")?;
    let file_name = decode_percent_utf8(&header_str(&headers, "x-file-name")?);
    let mime_type = header_str(&headers, "x-file-mime-type")?;
    let sha256 = header_str(&headers, "x-file-sha256")?;
    let size_bytes: u64 = header_str(&headers, "x-file-size-bytes")?
        .parse()
        .map_err(|_| (StatusCode::BAD_REQUEST, "bad size".to_string()))?;
    let text_preview = header_str(&headers, "x-file-text-preview")? == "true";

    let actual_sha = hex::encode(Sha256::digest(&body));
    if actual_sha != sha256 || body.len() as u64 != size_bytes {
        return Err((StatusCode::BAD_REQUEST, "hash/size mismatch".to_string()));
    }
    let file_id = format!("file-{}", guard.files.len() + 1);
    guard
        .files
        .insert((session_id, file_id.clone()), body.to_vec());
    Ok(Json(json!({
        "file": {
            "type": "file",
            "fileId": file_id,
            "fileName": file_name,
            "mimeType": mime_type,
            "sizeBytes": size_bytes,
            "sha256": sha256,
            "textPreview": text_preview,
            "storageId": "r2-file-1",
            "uploadedAt": 1_700_000_000_123u64,
        }
    })))
}

async fn multipart_create(
    State(st): State<Arc<Mutex<MockCloudStorage>>>,
    AxumPath(_ws): AxumPath<String>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, String)> {
    let mut guard = st.lock();
    check_auth(&headers, &guard.expected_token)?;
    let session_id = header_str(&headers, "x-session-id")?;
    let file_name = decode_percent_utf8(&header_str(&headers, "x-file-name")?);
    let mime_type = header_str(&headers, "x-file-mime-type")?;
    let sha256 = header_str(&headers, "x-file-sha256")?;
    let size_bytes: u64 = header_str(&headers, "x-file-size-bytes")?
        .parse()
        .map_err(|_| (StatusCode::BAD_REQUEST, "bad size".to_string()))?;
    let text_preview = header_str(&headers, "x-file-text-preview")? == "true";

    let upload_id = format!("up-{}", guard.multipart_uploads.len() + 1);
    let file_id = format!("mfile-{}", guard.multipart_uploads.len() + 1);
    guard.multipart_uploads.insert(
        upload_id.clone(),
        MultipartSession {
            session_id,
            file_id: file_id.clone(),
            file_name,
            mime_type,
            sha256,
            size_bytes,
            text_preview,
            parts: HashMap::new(),
        },
    );
    Ok(Json(json!({
        "uploadId": upload_id,
        "fileId": file_id,
    })))
}

async fn multipart_part(
    State(st): State<Arc<Mutex<MockCloudStorage>>>,
    AxumPath((_ws, upload_id, part_number)): AxumPath<(String, String, u64)>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<Value>, (StatusCode, String)> {
    let mut guard = st.lock();
    check_auth(&headers, &guard.expected_token)?;
    if guard.fail_all_parts {
        return Err((
            StatusCode::INTERNAL_SERVER_ERROR,
            "forced part error".to_string(),
        ));
    }
    if part_number == 2 && guard.fail_part2_once {
        guard.fail_part2_once = false;
        return Err((
            StatusCode::INTERNAL_SERVER_ERROR,
            "transient part 2 failure".to_string(),
        ));
    }
    let session = guard
        .multipart_uploads
        .get_mut(&upload_id)
        .ok_or((StatusCode::NOT_FOUND, "unknown upload".to_string()))?;
    session.parts.insert(part_number, body.to_vec());
    Ok(Json(json!({
        "etag": format!("etag-{part_number}")
    })))
}

async fn multipart_complete(
    State(st): State<Arc<Mutex<MockCloudStorage>>>,
    AxumPath((_ws, upload_id)): AxumPath<(String, String)>,
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> Result<Json<Value>, (StatusCode, String)> {
    let mut guard = st.lock();
    check_auth(&headers, &guard.expected_token)?;
    let session = guard
        .multipart_uploads
        .remove(&upload_id)
        .ok_or((StatusCode::NOT_FOUND, "unknown upload".to_string()))?;
    let mut combined = Vec::new();
    let parts = payload["parts"]
        .as_array()
        .ok_or((StatusCode::BAD_REQUEST, "missing parts".to_string()))?;
    for part in parts {
        let num = part["partNumber"].as_u64().unwrap_or(0);
        let bytes = session
            .parts
            .get(&num)
            .ok_or((StatusCode::BAD_REQUEST, format!("missing part {num}")))?;
        combined.extend_from_slice(bytes);
    }
    let actual_sha = hex::encode(Sha256::digest(&combined));
    if actual_sha != session.sha256 || combined.len() as u64 != session.size_bytes {
        return Err((
            StatusCode::BAD_REQUEST,
            "multipart sha mismatch".to_string(),
        ));
    }
    guard
        .files
        .insert((session.session_id, session.file_id.clone()), combined);
    Ok(Json(json!({
        "file": {
            "type": "file",
            "fileId": session.file_id,
            "fileName": session.file_name,
            "mimeType": session.mime_type,
            "sizeBytes": session.size_bytes,
            "sha256": session.sha256,
            "textPreview": session.text_preview,
            "storageId": "r2-multi-1",
            "uploadedAt": 1_700_000_000_456u64,
        }
    })))
}

async fn multipart_abort(
    State(st): State<Arc<Mutex<MockCloudStorage>>>,
    AxumPath((_ws, upload_id)): AxumPath<(String, String)>,
    headers: HeaderMap,
) -> Result<StatusCode, (StatusCode, String)> {
    let mut guard = st.lock();
    check_auth(&headers, &guard.expected_token)?;
    guard.aborted_uploads.push(upload_id);
    Ok(StatusCode::NO_CONTENT)
}

async fn download_file(
    State(st): State<Arc<Mutex<MockCloudStorage>>>,
    AxumPath((_ws, sid, file_id)): AxumPath<(String, String, String)>,
    headers: HeaderMap,
) -> Result<Vec<u8>, (StatusCode, String)> {
    let guard = st.lock();
    check_auth(&headers, &guard.expected_token)?;
    guard
        .files
        .get(&(sid, file_id))
        .cloned()
        .ok_or((StatusCode::NOT_FOUND, "file not found".to_string()))
}

async fn start_mock_cloud() -> (String, Arc<Mutex<MockCloudStorage>>) {
    let storage = Arc::new(Mutex::new(MockCloudStorage {
        expected_token: "secret-cloud-token".to_string(),
        fail_part2_once: true,
        ..Default::default()
    }));
    let router = Router::new()
        .route(
            "/api/workspaces/{ws}/session-images/upload",
            post(upload_image),
        )
        .route(
            "/api/workspaces/{ws}/session-images/{sid}/{image_id}",
            get(download_image),
        )
        .route(
            "/api/workspaces/{ws}/session-files/upload",
            post(upload_file_single),
        )
        .route(
            "/api/workspaces/{ws}/session-files/multipart/create",
            post(multipart_create),
        )
        .route(
            "/api/workspaces/{ws}/session-files/multipart/{upload_id}/part/{part_number}",
            put(multipart_part),
        )
        .route(
            "/api/workspaces/{ws}/session-files/multipart/{upload_id}/complete",
            post(multipart_complete),
        )
        .route(
            "/api/workspaces/{ws}/session-files/multipart/{upload_id}",
            delete(multipart_abort),
        )
        .route(
            "/api/workspaces/{ws}/session-files/{sid}/{file_id}",
            get(download_file),
        )
        .with_state(Arc::clone(&storage));
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    tokio::spawn(async move {
        drop(axum::serve(listener, router).await);
    });
    (format!("http://{addr}"), storage)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cloud_attachment_client_uploads_images_files_and_retries_multipart() {
    let (base_url, storage) = start_mock_cloud().await;
    let dir = TempDir::new().expect("tempdir");

    let img_path = dir.path().join("shot.png");
    let png_bytes = b"\x89PNG\r\n\x1a\nhello-png";
    std::fs::write(&img_path, png_bytes).expect("write png");

    let txt_path = dir.path().join("report 2026.log");
    let txt_bytes = b"line 1\nline 2\n";
    std::fs::write(&txt_path, txt_bytes).expect("write log");

    let multi_path = dir.path().join("archive.bin");
    let multi_bytes: Vec<u8> = (0..300u32).map(|i| (i % 251) as u8).collect();
    std::fs::write(&multi_path, &multi_bytes).expect("write bin");

    let client = CloudAttachmentClient::new(
        &base_url,
        Some("secret-cloud-token".to_string()),
        &BackendNetworkPolicy::default(),
    )
    .expect("client")
    .with_multipart_part_size_bytes(128);

    let ws = WorkspaceId("ws-cloud".to_string());
    let sid = SessionId("sess-cloud-1".to_string());

    let uploaded_img = client
        .upload_session_image(&ws, &sid, &img_path, None)
        .expect("upload image");
    assert_eq!(uploaded_img.mime_type, "image/png");
    assert_eq!(uploaded_img.file_name.as_deref(), Some("shot.png"));
    assert_eq!(uploaded_img.size_bytes, png_bytes.len() as u64);
    assert!(
        uploaded_img
            .download_url
            .as_deref()
            .is_some_and(|u| u.ends_with(&format!(
                "/api/workspaces/ws-cloud/session-images/sess-cloud-1/{}",
                uploaded_img.image_id
            )))
    );
    let downloaded_img = client
        .download_session_image_bytes(&ws, &sid, &uploaded_img.image_id)
        .expect("download image");
    assert_eq!(downloaded_img, png_bytes);

    let uploaded_txt = client
        .upload_session_file(&ws, &sid, &txt_path, None)
        .expect("upload single file");
    assert_eq!(uploaded_txt.file_name, "report 2026.log");
    assert_eq!(uploaded_txt.mime_type, "text/plain");
    assert!(uploaded_txt.text_preview);
    assert_eq!(uploaded_txt.transport.as_deref(), Some("r2"));
    assert_eq!(uploaded_txt.sha256, hex::encode(Sha256::digest(txt_bytes)));
    assert_eq!(
        client
            .download_session_file_bytes(&ws, &sid, &uploaded_txt.file_id)
            .expect("download txt"),
        txt_bytes
    );

    // > part_size_bytes (300 > 128) exercises create -> PUT part (part 2 fails once & retries) -> complete
    let uploaded_multi = client
        .upload_session_file(&ws, &sid, &multi_path, None)
        .expect("upload multipart file with retry");
    assert!(!uploaded_multi.text_preview);
    assert_eq!(uploaded_multi.size_bytes, multi_bytes.len() as u64);
    assert_eq!(
        uploaded_multi.sha256,
        hex::encode(Sha256::digest(&multi_bytes))
    );
    assert_eq!(
        client
            .download_session_file_bytes(&ws, &sid, &uploaded_multi.file_id)
            .expect("download multi"),
        multi_bytes
    );

    // Permanent part failure triggers multipart abort DELETE.
    storage.lock().fail_all_parts = true;
    let err = client
        .upload_session_file(&ws, &sid, &multi_path, None)
        .expect_err("all parts fail");
    assert_eq!(err.kind, PortErrorKind::Unavailable);
    assert!(!storage.lock().aborted_uploads.is_empty());

    // Symlink, empty file, bad extension, oversized validation errors.
    #[cfg(unix)]
    {
        let link_path = dir.path().join("link.txt");
        std::os::unix::fs::symlink(&txt_path, &link_path).expect("symlink");
        let sym_err = client
            .upload_session_file(&ws, &sid, &link_path, None)
            .expect_err("reject symlink");
        assert_eq!(sym_err.kind, PortErrorKind::InvalidInput);
    }

    let empty_path = dir.path().join("empty.txt");
    std::fs::write(&empty_path, b"").expect("empty");
    let empty_err = client
        .upload_session_file(&ws, &sid, &empty_path, None)
        .expect_err("reject empty");
    assert_eq!(empty_err.kind, PortErrorKind::InvalidInput);

    let bad_img = dir.path().join("bad.svg");
    std::fs::write(&bad_img, b"<svg/>").expect("svg");
    let svg_err = client
        .upload_session_image(&ws, &sid, &bad_img, None)
        .expect_err("reject svg image");
    assert_eq!(svg_err.kind, PortErrorKind::InvalidInput);

    let big_img = dir.path().join("big.png");
    let oversized_img = vec![1u8; (SESSION_IMAGE_MAX_SIZE_BYTES + 1) as usize];
    std::fs::write(&big_img, oversized_img).expect("big img");
    assert_eq!(
        client
            .upload_session_image(&ws, &sid, &big_img, None)
            .expect_err("oversize img")
            .kind,
        PortErrorKind::InvalidInput
    );

    // Huge sparse file > 100 MiB rejected without reading whole file.
    let sparse_path = dir.path().join("huge.bin");
    let f = std::fs::File::create(&sparse_path).expect("create sparse");
    f.set_len(SESSION_FILE_MAX_SIZE_BYTES + 1).expect("set_len");
    assert_eq!(
        client
            .upload_session_file(&ws, &sid, &sparse_path, None)
            .expect_err("oversize file")
            .kind,
        PortErrorKind::InvalidInput
    );
}

#[test]
fn text_preview_handles_utf8_boundaries_and_binary_control_bytes() {
    let mut boundary = vec![b'a'; 8190];
    boundary.extend_from_slice("é".as_bytes()); // 2-byte UTF-8: only byte 8190..8192 fits, wait:
    assert_eq!(boundary.len(), 8192);
    assert!(is_text_previewable("notes.md", "text/markdown", &boundary));

    let mut split_char = vec![b'a'; 8191];
    split_char.push(0xC3); // partial leading byte of 2-byte UTF-8 at index 8191
    assert!(is_text_previewable(
        "notes.md",
        "text/markdown",
        &split_char
    ));

    let with_nul = b"hello\0world";
    assert!(!is_text_previewable("notes.txt", "text/plain", with_nul));
    assert!(!is_text_previewable(
        "doc.pdf",
        "application/pdf",
        b"%PDF-1.4"
    ));
    assert!(is_text_previewable(
        "README",
        "application/octet-stream",
        b"# Hello"
    ));
}
