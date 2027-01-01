//! Session input blocks built from cloud attachment upload replies.

use lody_ports::{UploadedSessionFile, UploadedSessionImage};
use serde_json::{Value, json};

/// Session input block for an uploaded image; `file_name` covers an upload reply without one.
pub fn cloud_image_block(uploaded: UploadedSessionImage, file_name: &str) -> Value {
    let mut map = serde_json::Map::new();
    map.insert("type".to_owned(), json!("image"));
    map.insert("imageId".to_owned(), json!(uploaded.image_id));
    if let Some(transport) = uploaded.transport.filter(|t| t == "r2" || t == "local") {
        map.insert("transport".to_owned(), json!(transport));
        if transport == "local" {
            if let Some(machine_id) = uploaded.machine_id {
                map.insert("machineId".to_owned(), json!(machine_id));
            }
            if let Some(local_image_id) = uploaded.local_image_id {
                map.insert("localImageId".to_owned(), json!(local_image_id));
            }
        }
    } else if let Some(machine_id) = uploaded.machine_id
        && let Some(local_image_id) = uploaded.local_image_id
    {
        map.insert("machineId".to_owned(), json!(machine_id));
        map.insert("localImageId".to_owned(), json!(local_image_id));
    }
    map.insert("mimeType".to_owned(), json!(uploaded.mime_type));
    if let Some(name) = uploaded
        .file_name
        .filter(|n| !n.trim().is_empty())
        .or_else(|| (!file_name.trim().is_empty()).then(|| file_name.to_owned()))
    {
        map.insert("fileName".to_owned(), json!(name));
    }
    map.insert("sizeBytes".to_owned(), json!(uploaded.size_bytes));
    if let Some(w) = uploaded.width.filter(|&v| v > 0) {
        map.insert("width".to_owned(), json!(w));
    }
    if let Some(h) = uploaded.height.filter(|&v| v > 0) {
        map.insert("height".to_owned(), json!(h));
    }
    if let Some(storage_session_id) = uploaded.storage_session_id {
        map.insert("storageSessionId".to_owned(), json!(storage_session_id));
    }
    Value::Object(map)
}

/// Session input block for an uploaded file.
pub fn cloud_file_block(uploaded: UploadedSessionFile) -> Value {
    let mut map = serde_json::Map::new();
    let transport = uploaded
        .transport
        .filter(|t| t == "r2" || t == "local")
        .unwrap_or_else(|| "r2".to_owned());
    map.insert("type".to_owned(), json!("file"));
    map.insert("fileId".to_owned(), json!(uploaded.file_id));
    map.insert("fileName".to_owned(), json!(uploaded.file_name));
    map.insert("mimeType".to_owned(), json!(uploaded.mime_type));
    map.insert("sizeBytes".to_owned(), json!(uploaded.size_bytes));
    map.insert("sha256".to_owned(), json!(uploaded.sha256));
    map.insert("textPreview".to_owned(), json!(uploaded.text_preview));
    map.insert("transport".to_owned(), json!(transport));
    map.insert("uploadedAt".to_owned(), json!(uploaded.uploaded_at));
    if let Some(storage_session_id) = uploaded.storage_session_id {
        map.insert("storageSessionId".to_owned(), json!(storage_session_id));
    }
    Value::Object(map)
}

/// The final path component of `file_name`, or `fallback` when it is not a plain name.
pub fn upload_file_name<'a>(file_name: &'a str, fallback: &'a str) -> &'a str {
    file_name
        .rsplit(['/', '\\'])
        .next()
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "." && *s != ".." && !s.chars().any(char::is_control))
        .unwrap_or(fallback)
}

/// Turn input for a plaintext cloud send: prompt, optional leading text block with any uploaded
/// attachment blocks, then the caller's run-config overrides.
pub fn cloud_turn_input(
    prompt: &str,
    text_block: Option<Value>,
    attachment_blocks: Vec<Value>,
    run_config_override: Option<Value>,
) -> Value {
    let mut map = serde_json::Map::new();
    map.insert("prompt".to_owned(), json!(prompt));
    let blocks: Vec<Value> = text_block.into_iter().chain(attachment_blocks).collect();
    if !blocks.is_empty() {
        map.insert("inputBlocks".to_owned(), Value::Array(blocks));
    }
    if let Some(Value::Object(overrides)) = run_config_override {
        map.extend(overrides);
    }
    Value::Object(map)
}
