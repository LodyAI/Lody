use super::{McpDispatcher, McpRequestContext};
use crate::attachments_ipc::{upload_session_files_core, upload_session_images_core};
use lody_app::{SESSION_FILE_MAX_COUNT, SESSION_FILE_MAX_SIZE_BYTES, SESSION_IMAGE_MAX_COUNT};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};

pub(crate) const UPLOAD_TOOL_NAME: &str = "lody_upload";

fn upload_text_result(text: String, is_error: bool) -> Value {
    json!({
        "content": [
            {
                "type": "text",
                "text": text,
            }
        ],
        "isError": is_error,
    })
}

pub(crate) fn upload_tool_definition() -> Value {
    let max_file_mb = SESSION_FILE_MAX_SIZE_BYTES / (1024 * 1024);
    let description = format!(
        "kind=images: Use this when the user explicitly asks you to send, attach, share, or show an image, screenshot, generated visual, or other image artifact in the current Lody chat. Upload 1-{SESSION_IMAGE_MAX_COUNT} local images (PNG, JPG, JPEG, WEBP, or GIF; max 5 MB each) so they appear inline for the user. Do not use this merely to inspect an image yourself; reading an image only helps you, while this tool publishes it to the conversation. Images are added to this conversation only; no reusable URL or attachment ID is returned, and nothing is written to the workspace file area. Paths may be absolute or relative to the current session workspace, which can differ from shell cwd; resize or compress files over 5 MB before uploading. Missing, unreadable, unsupported, or oversized files are rejected with an error.\n\nkind=files: Use this when the user explicitly asks you to send, attach, share, or provide a downloadable file artifact in the current Lody chat (logs, reports, data, archives, binaries, documents, etc.). Do not use this merely because a file exists in the workspace: Lody can show ordinary workspace files through its file browser, so give a workspace-relative path when the user only needs to inspect one. Upload 1-{SESSION_FILE_MAX_COUNT} local files of any type (max {max_file_mb} MB each). Each file is attached to this conversation as a downloadable attachment; the user can download it and, for plain-text files, preview it inline. No reusable URL is returned and nothing is written to the workspace file area. Paths may be absolute or relative to the current session workspace (which can differ from shell cwd). Missing, unreadable, oversized (> {max_file_mb} MB), or empty files are rejected with an error identifying which path failed and why."
    );
    json!({
        "name": UPLOAD_TOOL_NAME,
        "title": "Upload images or files to Lody conversation",
        "description": description,
        "inputSchema": {
            "type": "object",
            "properties": {
                "kind": {
                    "type": "string",
                    "enum": ["images", "files"]
                },
                "paths": {
                    "type": "array",
                    "items": {
                        "type": "string",
                        "minLength": 1
                    },
                    "minItems": 1,
                    "maxItems": SESSION_FILE_MAX_COUNT
                }
            },
            "required": ["kind", "paths"],
            "additionalProperties": false
        }
    })
}

fn parse_upload_args(args: &Value, workdir: &str) -> Result<(&'static str, Vec<PathBuf>), String> {
    let Some(obj) = args.as_object() else {
        return Err("Invalid arguments: expected JSON object".to_string());
    };
    for key in obj.keys() {
        if !matches!(key.as_str(), "kind" | "paths") {
            return Err(format!("Unrecognized key(s) in object: '{key}'"));
        }
    }
    let kind = match obj.get("kind").and_then(Value::as_str) {
        Some("images") => "images",
        Some("files") => "files",
        Some(other) => {
            return Err(format!(
                "Invalid kind '{other}': expected 'images' or 'files'"
            ));
        }
        None => return Err("Missing required field 'kind'".to_string()),
    };
    let Some(raw_paths) = obj.get("paths").and_then(Value::as_array) else {
        return Err("Missing required array field 'paths'".to_string());
    };
    let max_count = if kind == "images" {
        SESSION_IMAGE_MAX_COUNT
    } else {
        SESSION_FILE_MAX_COUNT
    };
    if raw_paths.is_empty() || raw_paths.len() > max_count {
        return Err(format!(
            "paths must contain 1-{max_count} entries for kind={kind}"
        ));
    }

    let mut resolved = Vec::with_capacity(raw_paths.len());
    for entry in raw_paths {
        let Some(raw) = entry.as_str() else {
            return Err("Each path entry must be a non-empty string".to_string());
        };
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return Err("Each path entry must be a non-empty string".to_string());
        }
        if trimmed.contains('\0') {
            return Err(format!("Path contains NUL byte: '{trimmed}'"));
        }
        let path = Path::new(trimmed);
        if path.is_absolute() {
            resolved.push(path.to_path_buf());
        } else {
            let wd = workdir.trim();
            if wd.is_empty() {
                return Err(format!(
                    "Cannot resolve relative upload path '{trimmed}' without session workdir"
                ));
            }
            resolved.push(Path::new(wd).join(path));
        }
    }
    Ok((kind, resolved))
}

pub(crate) async fn handle_mcp_lody_upload(
    st: &McpDispatcher,
    ctx: &McpRequestContext,
    args: &Value,
) -> Value {
    let (kind, paths) = match parse_upload_args(args, &ctx.workdir) {
        Ok(parsed) => parsed,
        Err(err) => {
            let kind_hint = if args.get("kind").and_then(Value::as_str) == Some("files") {
                "files"
            } else {
                "images"
            };
            return upload_text_result(format!("Failed to upload {kind_hint}: {err}"), true);
        }
    };

    if kind == "images" {
        return match upload_session_images_core(
            &st.service,
            &ctx.workspace_id,
            &ctx.session_id,
            paths,
        )
        .await
        {
            Ok(outcome) => {
                let count = outcome.images.len();
                let noun = if count == 1 { "image" } else { "images" };
                let suffix = outcome
                    .warning_message
                    .as_deref()
                    .filter(|s| !s.is_empty())
                    .map(|s| format!(" {s}"))
                    .unwrap_or_default();
                upload_text_result(
                    format!("Uploaded {count} {noun} to the current Lody conversation.{suffix}"),
                    false,
                )
            }
            Err(err) => upload_text_result(
                format!("Image upload failed: {} - {}", err.error_code, err.message),
                true,
            ),
        };
    }

    match upload_session_files_core(&st.service, &ctx.workspace_id, &ctx.session_id, paths, None)
        .await
    {
        Ok(outcome) => {
            let count = outcome.files.len();
            let noun = if count == 1 { "file" } else { "files" };
            let lines: Vec<String> = outcome
                .files
                .iter()
                .map(|file| {
                    let name = file
                        .get("fileName")
                        .and_then(Value::as_str)
                        .unwrap_or("file");
                    let fid = file.get("fileId").and_then(Value::as_str).unwrap_or("");
                    let size = file.get("sizeBytes").and_then(Value::as_u64).unwrap_or(0);
                    format!("- {name} (fileId={fid}, {size} bytes)")
                })
                .collect();
            let line_block = if lines.is_empty() {
                String::new()
            } else {
                format!("\n{}", lines.join("\n"))
            };
            let suffix = outcome
                .warning_message
                .as_deref()
                .filter(|s| !s.is_empty())
                .map(|s| format!("\n{s}"))
                .unwrap_or_default();
            upload_text_result(
                format!(
                    "Uploaded {count} {noun} to the current Lody conversation.{line_block}{suffix}"
                ),
                false,
            )
        }
        Err(err) => upload_text_result(
            format!("File upload failed: {} - {}", err.error_code, err.message),
            true,
        ),
    }
}
