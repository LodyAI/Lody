//! File Preview v3 (`file/list-dir`, `file/preview`, `file/download-chunk`) and legacy
//! snapshot diffs (`code-collab/open-current-diff`, `open-all-changes-diff`, `open-turn-diff`).

use super::file_links_and_attachments::{
    download_local_attachment, download_remote_file_chunk, download_workspace_file_chunk,
    encrypted_markdown_link_error, parse_local_attachment, resolve_markdown_file_link,
};
use super::{ResolvedCodeCollabSession, RuntimeCodeCollabRpc, diff::detect_format};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use lody_app::{
    ApplicationService, CodeCollabErrorCode, CodeCollabRpcError, PortError, PortErrorKind,
    PortResult, SessionId, VerifiedPrincipal, WorkspaceId,
};
use lody_ports::{
    CODE_COLLAB_DIFF_MAX_RAW_BYTES, CodeCollabAllChangesScope, CodeCollabFileRead,
    CodeCollabFilesPort, TurnFileTexts, TurnId,
};
use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

const FILE_PREVIEW_PROTOCOL_VERSION: u32 = 3;
const FILE_PREVIEW_MAX_TEXT_BYTES: usize = 10 * 1024 * 1024;
const FILE_PREVIEW_MAX_BINARY_BYTES: usize = 5 * 1024 * 1024;
const FILE_PREVIEW_PLAIN_TEXT_BYTES: usize = 64 * 1024;
const FILE_PREVIEW_MAX_COMPRESSED_BYTES: usize = 1024 * 1024;
const FILE_DOWNLOAD_MAX_BYTES: usize = 100 * 1024 * 1024;
const DIFF_ALL_INLINE_BUDGET_BYTES: usize = 2 * 1024 * 1024;
const MAX_LIST_DIR_PATH_LEN: usize = 4096;
const MAX_LIST_DIR_LIMIT: usize = 10_000;

fn invalid_input(msg: impl Into<String>) -> PortError {
    PortError::new(PortErrorKind::InvalidInput, msg)
}

fn parse_params<T: DeserializeOwned>(params: &Value, method: &str) -> PortResult<T> {
    T::deserialize(params).map_err(|err| invalid_input(format!("invalid {method} params: {err}")))
}

fn non_empty_session(raw: &str) -> PortResult<SessionId> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(invalid_input("params.sessionId must not be empty"));
    }
    Ok(SessionId(trimmed.to_string()))
}

fn present_non_null<'de, D, T>(deserializer: D) -> Result<Option<T>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    T::deserialize(deserializer).map(Some)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SessionListDirParams {
    v: u32,
    session_id: String,
    path: String,
    #[serde(default, deserialize_with = "present_non_null")]
    limit: Option<usize>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct FilePreviewParams {
    v: u32,
    session_id: String,
    #[serde(default, deserialize_with = "present_non_null")]
    root_id: Option<String>,
    path: String,
    #[serde(default, deserialize_with = "present_non_null")]
    known_digest: Option<String>,
    #[serde(default, deserialize_with = "present_non_null")]
    resolve_markdown_link: Option<bool>,
    #[serde(default, deserialize_with = "present_non_null")]
    max_bytes: Option<usize>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct FileDownloadChunkParams {
    session_id: String,
    #[serde(default, deserialize_with = "present_non_null")]
    root_id: Option<String>,
    path: String,
    #[serde(default)]
    attachment: Option<Value>,
    offset: usize,
    #[serde(default, deserialize_with = "present_non_null")]
    revision: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct OpenCurrentDiffParams {
    session_id: String,
    #[serde(default, deserialize_with = "present_non_null")]
    root_id: Option<String>,
    path: String,
    #[serde(default, deserialize_with = "present_non_null")]
    scope: Option<CodeCollabAllChangesScope>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct OpenAllChangesDiffParams {
    session_id: String,
    #[serde(default, deserialize_with = "present_non_null")]
    root_id: Option<String>,
    #[serde(default, deserialize_with = "present_non_null")]
    focus_path: Option<String>,
    #[serde(default, deserialize_with = "present_non_null")]
    scope: Option<CodeCollabAllChangesScope>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct OpenTurnDiffParams {
    session_id: String,
    #[serde(default, deserialize_with = "present_non_null")]
    root_id: Option<String>,
    turn_id: String,
    path: String,
}

fn file_preview_err(code: &str, message: impl Into<String>, path: Option<&str>) -> Value {
    let mut err = json!({
        "status": "error",
        "v": FILE_PREVIEW_PROTOCOL_VERSION,
        "code": code,
        "message": message.into(),
    });
    if let Some(p) = path.filter(|s| !s.is_empty()) {
        err["path"] = json!(p);
    }
    err
}

fn map_code_collab_to_preview_code(code: CodeCollabErrorCode) -> &'static str {
    match code {
        CodeCollabErrorCode::SessionNotFound => "session_not_found",
        CodeCollabErrorCode::WorkspaceRootUnavailable => "workspace_root_unavailable",
        CodeCollabErrorCode::InvalidPath => "invalid_path",
        CodeCollabErrorCode::PermissionDenied => "path_not_allowed",
        CodeCollabErrorCode::FileNotFound => "file_not_found",
        CodeCollabErrorCode::UnsupportedBinary
        | CodeCollabErrorCode::UnsupportedSkipped
        | CodeCollabErrorCode::DecodeError => "not_a_file",
        CodeCollabErrorCode::TooLarge => "too_large",
        _ => "transient_io",
    }
}

fn file_preview_err_from_rpc(err: CodeCollabRpcError, path: Option<&str>) -> Value {
    let code = map_code_collab_to_preview_code(err.code);
    file_preview_err(code, err.message.unwrap_or_else(|| code.to_string()), path)
}

fn binary_mime_for_path(path: &str) -> Option<&'static str> {
    let ext = path.rsplit('.').next()?.to_ascii_lowercase();
    match ext.as_str() {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "gif" => Some("image/gif"),
        "webp" => Some("image/webp"),
        "bmp" => Some("image/bmp"),
        "ico" => Some("image/x-icon"),
        "pdf" => Some("application/pdf"),
        "mp3" => Some("audio/mpeg"),
        "wav" => Some("audio/wav"),
        "m4a" => Some("audio/mp4"),
        "aac" => Some("audio/aac"),
        "flac" => Some("audio/flac"),
        "ogg" | "oga" => Some("audio/ogg"),
        "opus" => Some("audio/ogg; codecs=opus"),
        "weba" => Some("audio/webm"),
        _ => None,
    }
}

fn encode_text_payload(
    files: &dyn CodeCollabFilesPort,
    bytes: &[u8],
    text: &str,
) -> Result<Value, Value> {
    if bytes.len() <= FILE_PREVIEW_PLAIN_TEXT_BYTES {
        return Ok(json!({
            "encoding": "utf8-plain",
            "text": text,
            "rawBytes": bytes.len(),
        }));
    }
    let b64 = files
        .gzip_base64(bytes)
        .map_err(|e| file_preview_err_from_rpc(e, None))?;
    let compressed_bytes = b64.len();
    if compressed_bytes > FILE_PREVIEW_MAX_COMPRESSED_BYTES {
        return Err(file_preview_err(
            "too_large",
            "Compressed file payload exceeds transfer budget.",
            None,
        ));
    }
    Ok(json!({
        "encoding": "utf8-gzip-base64",
        "data": b64,
        "rawBytes": bytes.len(),
        "compressedBytes": compressed_bytes,
    }))
}

fn encode_diff_snapshot(
    files: &dyn CodeCollabFilesPort,
    read: CodeCollabFileRead,
) -> Result<(Value, Option<String>, usize), CodeCollabRpcError> {
    match read {
        CodeCollabFileRead::Missing => Ok((json!({ "kind": "missing" }), Some(String::new()), 0)),
        CodeCollabFileRead::Unsupported => Ok((json!({ "kind": "binary" }), None, 0)),
        CodeCollabFileRead::TooLarge => Ok((json!({ "kind": "too_large" }), None, 0)),
        CodeCollabFileRead::Bytes { bytes, .. } => {
            if bytes.contains(&0) {
                return Ok((json!({ "kind": "binary" }), None, 0));
            }
            let Ok(text) = std::str::from_utf8(&bytes) else {
                return Ok((json!({ "kind": "binary" }), None, 0));
            };
            let fmt = detect_format(&bytes, text);
            let encoded = encode_text_payload(files, &bytes, text).map_err(|_| {
                CodeCollabRpcError::new(
                    CodeCollabErrorCode::TooLarge,
                    "Diff snapshot exceeds transfer budget.",
                )
            })?;
            let wire_bytes = encoded
                .get("data")
                .and_then(Value::as_str)
                .map(str::len)
                .unwrap_or(bytes.len());
            let mut snap = json!({
                "kind": "text",
                "text": encoded,
            });
            snap["format"] = json!({
                "bom": fmt.bom.unwrap_or(false),
                "eol": fmt.eol.unwrap_or_else(|| "unknown".to_string()),
            });
            Ok((snap, Some(text.to_string()), wire_bytes))
        }
    }
}

fn line_diff_counts(old_text: Option<&str>, new_text: Option<&str>) -> Option<(u32, u32)> {
    let old_lines: Vec<&str> = old_text?.lines().collect();
    let new_lines: Vec<&str> = new_text?.lines().collect();
    let mut prefix = 0;
    while prefix < old_lines.len()
        && prefix < new_lines.len()
        && old_lines[prefix] == new_lines[prefix]
    {
        prefix += 1;
    }
    let mut suffix = 0;
    while prefix + suffix < old_lines.len()
        && prefix + suffix < new_lines.len()
        && old_lines[old_lines.len() - 1 - suffix] == new_lines[new_lines.len() - 1 - suffix]
    {
        suffix += 1;
    }
    let del = u32::try_from(old_lines.len() - prefix - suffix).unwrap_or(u32::MAX);
    let add = u32::try_from(new_lines.len() - prefix - suffix).unwrap_or(u32::MAX);
    Some((add, del))
}

impl RuntimeCodeCollabRpc {
    pub(crate) fn dispatch_extended_rpc(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        owner_session_id_hint: Option<&str>,
        method: &str,
        params: &Value,
    ) -> PortResult<Value> {
        match method {
            "file/list-dir" => {
                self.rpc_file_list_dir(caller, workspace_id, owner_session_id_hint, params)
            }
            "file/preview" => {
                self.rpc_file_preview(caller, workspace_id, owner_session_id_hint, params)
            }
            "file/resolve-local" => {
                self.rpc_file_resolve_local(caller, workspace_id, owner_session_id_hint, params)
            }
            "file/download-chunk" => {
                self.rpc_file_download_chunk(caller, workspace_id, owner_session_id_hint, params)
            }
            "code-collab/open-current-diff" => {
                self.rpc_open_current_diff(caller, workspace_id, owner_session_id_hint, params)
            }
            "code-collab/open-all-changes-diff" => {
                self.rpc_open_all_changes_diff(caller, workspace_id, owner_session_id_hint, params)
            }
            "code-collab/open-turn-diff" => {
                self.rpc_open_turn_diff(caller, workspace_id, owner_session_id_hint, params)
            }
            _ => Err(invalid_input(format!(
                "unsupported extended code-collab method '{method}'"
            ))),
        }
    }

    fn resolve_session_and_files(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        owner_hint: Option<&str>,
        root_id: Option<&str>,
    ) -> PortResult<Result<(ResolvedCodeCollabSession, &dyn CodeCollabFilesPort), CodeCollabRpcError>>
    {
        let resolved = match self.resolve_session_extended(
            caller,
            workspace_id,
            session_id,
            owner_hint,
            root_id,
        )? {
            Ok(r) => r,
            Err(err) => return Ok(Err(err)),
        };
        let files = match self.files() {
            Ok(f) => f,
            Err(err) => return Ok(Err(err)),
        };
        Ok(Ok((resolved, files)))
    }

    fn rpc_file_list_dir(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        owner_hint: Option<&str>,
        params: &Value,
    ) -> PortResult<Value> {
        let p: SessionListDirParams = parse_params(params, "file/list-dir")?;
        if p.v != FILE_PREVIEW_PROTOCOL_VERSION {
            return Ok(json!({
                "status": "error",
                "v": FILE_PREVIEW_PROTOCOL_VERSION,
                "code": "unsupported_protocol",
            }));
        }
        let sid = non_empty_session(&p.session_id)?;
        if p.path.chars().count() > MAX_LIST_DIR_PATH_LEN {
            return Err(invalid_input("params.path exceeds maximum length"));
        }
        if let Some(limit) = p.limit
            && (limit == 0 || limit > MAX_LIST_DIR_LIMIT)
        {
            return Err(invalid_input("params.limit out of range"));
        }
        match self.list_dir_extended(caller, workspace_id, &sid, owner_hint, &p.path, p.limit)? {
            Ok(page) => {
                use lody_ports::CodeCollabDirEntryKind as Kind;
                let entries: Vec<_> = page
                    .entries
                    .into_iter()
                    .filter_map(|entry| {
                        let kind = match entry.kind {
                            Kind::Dir => "directory",
                            Kind::File => "file",
                            Kind::Symlink | Kind::Special => return None,
                        };
                        Some(json!({ "name": entry.name, "type": kind }))
                    })
                    .collect();
                Ok(json!({
                    "status": "ok",
                    "v": FILE_PREVIEW_PROTOCOL_VERSION,
                    "path": page.path,
                    "entries": entries,
                    "truncated": page.truncated,
                }))
            }
            Err(err) => Ok(file_preview_err_from_rpc(err, Some(&p.path))),
        }
    }

    fn rpc_file_preview(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        owner_hint: Option<&str>,
        params: &Value,
    ) -> PortResult<Value> {
        let p: FilePreviewParams = parse_params(params, "file/preview")?;
        if p.v != FILE_PREVIEW_PROTOCOL_VERSION {
            return Ok(file_preview_err(
                "unsupported_protocol",
                "Unsupported file preview protocol version.",
                Some(&p.path),
            ));
        }
        let sid = non_empty_session(&p.session_id)?;
        if p.path.is_empty() {
            return Ok(file_preview_err(
                "invalid_path",
                "Path must not be empty.",
                None,
            ));
        }
        if p.resolve_markdown_link == Some(true)
            && matches!(caller, VerifiedPrincipal::EncryptedMember { .. })
        {
            return Ok(encrypted_markdown_link_error(&p.path));
        }
        let (session, files) = match self.resolve_session_and_files(
            caller,
            workspace_id,
            &sid,
            owner_hint,
            p.root_id.as_deref(),
        )? {
            Ok(pair) => pair,
            Err(err) => {
                return Ok(file_preview_err_from_rpc(err, Some(&p.path)));
            }
        };
        if p.resolve_markdown_link == Some(true) {
            return Ok(resolve_markdown_file_link(&session.root, files, &p.path));
        }
        let rel = match files.resolve_file_path(&session.root, &p.path) {
            Ok(rel) => rel,
            Err(err) => {
                return Ok(file_preview_err_from_rpc(err, Some(&p.path)));
            }
        };
        let text_limit = p
            .max_bytes
            .unwrap_or(FILE_PREVIEW_MAX_TEXT_BYTES)
            .min(FILE_PREVIEW_MAX_TEXT_BYTES);
        let bytes = match files.read_disk_file(&session.root, &rel, text_limit) {
            Ok(CodeCollabFileRead::Bytes { bytes, .. }) => bytes,
            Ok(CodeCollabFileRead::Missing) => {
                return Ok(file_preview_err(
                    "file_not_found",
                    "File not found.",
                    Some(&rel),
                ));
            }
            Ok(CodeCollabFileRead::Unsupported) => {
                return Ok(file_preview_err(
                    "not_a_file",
                    "Path is not a regular file.",
                    Some(&rel),
                ));
            }
            Ok(CodeCollabFileRead::TooLarge) => {
                return Ok(file_preview_err(
                    "too_large",
                    "File exceeds preview size limit.",
                    Some(&rel),
                ));
            }
            Err(err) => {
                return Ok(file_preview_err_from_rpc(err, Some(&rel)));
            }
        };
        let digest = format!("sha256:{}", hex::encode(Sha256::digest(&bytes)));
        if p.known_digest.as_deref() == Some(digest.as_str()) {
            return Ok(json!({
                "status": "unchanged",
                "v": FILE_PREVIEW_PROTOCOL_VERSION,
                "path": rel,
                "digest": digest,
                "sizeBytes": bytes.len(),
            }));
        }

        let ext_mime = binary_mime_for_path(&rel);
        let is_binary =
            ext_mime.is_some() || bytes.contains(&0) || std::str::from_utf8(&bytes).is_err();
        if is_binary {
            let binary_limit = p
                .max_bytes
                .unwrap_or(FILE_PREVIEW_MAX_BINARY_BYTES)
                .min(FILE_PREVIEW_MAX_BINARY_BYTES);
            if bytes.len() > binary_limit {
                return Ok(file_preview_err(
                    "too_large",
                    "Binary file exceeds preview limit.",
                    Some(&rel),
                ));
            }
            let mime = ext_mime.unwrap_or("application/octet-stream");
            return Ok(json!({
                "status": "ok",
                "v": FILE_PREVIEW_PROTOCOL_VERSION,
                "path": rel,
                "digest": digest,
                "kind": "binary",
                "content": {
                    "encoding": "base64",
                    "data": STANDARD.encode(&bytes),
                    "rawBytes": bytes.len(),
                },
                "mimeType": mime,
                "sizeBytes": bytes.len(),
            }));
        }

        let text = String::from_utf8_lossy(&bytes);
        let content = match encode_text_payload(files, &bytes, &text) {
            Ok(content) => content,
            Err(err) => return Ok(err),
        };
        let fmt = detect_format(&bytes, &text);
        Ok(json!({
            "status": "ok",
            "v": FILE_PREVIEW_PROTOCOL_VERSION,
            "path": rel,
            "digest": digest,
            "kind": "text",
            "content": content,
            "format": {
                "bom": fmt.bom.unwrap_or(false),
                "eol": fmt.eol.unwrap_or_else(|| "unknown".to_string()),
            },
            "sizeBytes": bytes.len(),
        }))
    }

    fn rpc_file_resolve_local(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        owner_hint: Option<&str>,
        params: &Value,
    ) -> PortResult<Value> {
        if !matches!(caller, VerifiedPrincipal::LocalHost { .. }) {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "file/resolve-local is only available on local IPC",
            ));
        }
        let p: FilePreviewParams = parse_params(params, "file/resolve-local")?;
        if p.v != FILE_PREVIEW_PROTOCOL_VERSION {
            return Ok(file_preview_err(
                "unsupported_protocol",
                "Unsupported file preview protocol version.",
                Some(&p.path),
            ));
        }
        let sid = non_empty_session(&p.session_id)?;
        if p.path.contains('\0') {
            return Ok(file_preview_err(
                "invalid_path",
                "Path contains a NUL byte.",
                None,
            ));
        }
        let trimmed = p.path.trim();
        if trimmed.is_empty() {
            return Ok(file_preview_err("invalid_path", "Path is empty.", None));
        }

        let workspace_root = match self.resolve_session_extended(
            caller,
            workspace_id,
            &sid,
            owner_hint,
            p.root_id.as_deref(),
        )? {
            Ok(resolved) => Some(resolved.root),
            Err(err) if err.code == CodeCollabErrorCode::WorkspaceRootUnavailable => None,
            Err(err) if err.code == CodeCollabErrorCode::PermissionDenied => {
                return Ok(file_preview_err(
                    "permission_denied",
                    err.message
                        .unwrap_or_else(|| "Permission denied.".to_string()),
                    Some(&p.path),
                ));
            }
            Err(err) => return Ok(file_preview_err_from_rpc(err, Some(&p.path))),
        };

        let home_dir = lody_env::home_dir();
        let expand = |raw: &str| -> std::path::PathBuf {
            let raw = if cfg!(windows) {
                lody_ports::strip_leading_slash_windows_drive(raw)
            } else {
                raw
            };
            if let Some(ref home) = home_dir {
                if raw == "~" {
                    return home.clone();
                }
                if let Some(rest) = raw
                    .strip_prefix("~/")
                    .or_else(|| raw.strip_prefix(&format!("~{}", std::path::MAIN_SEPARATOR)))
                {
                    return home.join(rest);
                }
            }
            std::path::PathBuf::from(raw)
        };

        let mut spellings = vec![p.path.as_str()];
        if trimmed != p.path {
            spellings.push(trimmed);
        }
        let mut candidates = Vec::new();
        for spelling in spellings {
            let expanded = expand(spelling);
            if expanded.is_absolute() {
                if !candidates.contains(&expanded) {
                    candidates.push(expanded);
                }
            } else if let Some(ref root) = workspace_root {
                let joined = root.join(expanded);
                if !candidates.contains(&joined) {
                    candidates.push(joined);
                }
            }
        }
        if candidates.is_empty() {
            return Ok(file_preview_err(
                "workspace_root_unavailable",
                "Session workspace is unavailable. Use an absolute or home-rooted file path.",
                Some(&p.path),
            ));
        }

        let map_io_err = |err: &std::io::Error, fallback_msg: &str| -> Value {
            match err.kind() {
                std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory => {
                    file_preview_err("file_not_found", "File was not found.", Some(&p.path))
                }
                std::io::ErrorKind::PermissionDenied => {
                    file_preview_err("permission_denied", "Permission denied.", Some(&p.path))
                }
                _ => {
                    let mut res = file_preview_err("transient_io", fallback_msg, Some(&p.path));
                    res["retryable"] = json!(true);
                    res
                }
            }
        };

        let mut real_target: Option<std::path::PathBuf> = None;
        let mut non_missing_err: Option<std::io::Error> = None;
        for candidate in &candidates {
            match std::fs::canonicalize(candidate) {
                Ok(real) => {
                    real_target = Some(real);
                    break;
                }
                Err(err)
                    if matches!(
                        err.kind(),
                        std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory
                    ) => {}
                Err(err) => {
                    non_missing_err.get_or_insert(err);
                }
            }
        }
        let Some(real_target) = real_target else {
            return Ok(match non_missing_err {
                Some(ref err) => map_io_err(err, "File could not be resolved. Try again."),
                None => file_preview_err("file_not_found", "File was not found.", Some(&p.path)),
            });
        };

        let meta = match std::fs::metadata(&real_target) {
            Ok(meta) => meta,
            Err(ref err) => return Ok(map_io_err(err, "File could not be inspected.")),
        };
        if !meta.is_file() {
            return Ok(file_preview_err(
                "not_a_file",
                "Only regular files can be previewed.",
                Some(&p.path),
            ));
        }

        let canonical_root = workspace_root
            .as_ref()
            .map(|root| std::fs::canonicalize(root).unwrap_or_else(|_| root.clone()));
        let absolute_path = real_target.to_string_lossy().to_string();
        let (reported_path, external) = match canonical_root
            .as_ref()
            .and_then(|root| real_target.strip_prefix(root).ok())
        {
            Some(rel) if !rel.as_os_str().is_empty() => {
                let posix = rel
                    .components()
                    .map(|c| c.as_os_str().to_string_lossy())
                    .collect::<Vec<_>>()
                    .join("/");
                (posix, false)
            }
            _ => (absolute_path.clone(), true),
        };

        Ok(json!({
            "status": "local-file",
            "path": reported_path,
            "absolutePath": absolute_path,
            "external": external,
        }))
    }

    fn rpc_file_download_chunk(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        owner_hint: Option<&str>,
        params: &Value,
    ) -> PortResult<Value> {
        let p: FileDownloadChunkParams = parse_params(params, "file/download-chunk")?;
        let sid = non_empty_session(&p.session_id)?;
        if p.path.is_empty() {
            return Ok(json!({ "status": "error", "code": "invalid_path" }));
        }
        if p.offset > FILE_DOWNLOAD_MAX_BYTES {
            return Err(invalid_input("params.offset exceeds maximum"));
        }
        if p.offset > 0 && p.revision.is_none() {
            return Err(invalid_input("params.revision is required when offset > 0"));
        }
        if let Some(ref rev) = p.revision
            && (rev.len() != 64 || !rev.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')))
        {
            return Err(invalid_input(
                "params.revision must be 64 lowercase hex chars",
            ));
        }
        let (session, files) = match self.resolve_session_and_files(
            caller,
            workspace_id,
            &sid,
            owner_hint,
            p.root_id.as_deref(),
        )? {
            Ok(pair) => pair,
            Err(err) => {
                return Ok(json!({
                    "status": "error",
                    "code": map_code_collab_to_preview_code(err.code),
                }));
            }
        };
        let allow_remote_external = matches!(caller, VerifiedPrincipal::ConnectedMember { .. })
            && !self.runtime.is_workspace_encrypted(&workspace_id.0)
            // An unreadable security mode keeps the narrower workspace-only rule.
            && self
                .runtime
                .ensure_connected_member_plaintext_workspace(caller, workspace_id)
                .is_ok();
        if let Some(ref raw_attachment) = p.attachment {
            // Only authenticated local IPC callers may use the owner-local attachment reader.
            // Plaintext remote ConnectedMember callers follow stable Option B (non-sensitive
            // paths inside or outside the workspace, still plan-gated and machineId-checked).
            // Encrypted workspaces / EncryptedMember / other principals stay workspace-contained.
            if !matches!(caller, VerifiedPrincipal::LocalHost { .. }) {
                let Some(attachment) = parse_local_attachment(raw_attachment) else {
                    return Ok(json!({ "status": "error", "code": "invalid_path" }));
                };
                if attachment.machine_id != self.runtime.deps.machine_id.0 {
                    return Ok(json!({ "status": "error", "code": "invalid_path" }));
                }
                let entitlement = self
                    .runtime
                    .deps
                    .backend
                    .as_deref()
                    .and_then(|backend| backend.entitlement());
                if allow_remote_external {
                    return Ok(download_remote_file_chunk(
                        entitlement,
                        workspace_id,
                        &session.root,
                        &attachment.path,
                        p.offset,
                        p.revision.as_deref(),
                    ));
                }
                return Ok(download_workspace_file_chunk(
                    entitlement,
                    workspace_id,
                    &session.root,
                    files,
                    &attachment.path,
                    p.offset,
                    p.revision.as_deref(),
                ));
            }
            if self.runtime.is_workspace_encrypted(&workspace_id.0) {
                return Ok(json!({ "status": "error", "code": "unsupported_protocol" }));
            }
            return Ok(download_local_attachment(
                &self.runtime.deps.machine_id.0,
                raw_attachment,
                p.offset,
                p.revision.as_deref(),
            ));
        }
        let entitlement = self
            .runtime
            .deps
            .backend
            .as_deref()
            .and_then(|backend| backend.entitlement());
        if allow_remote_external {
            return Ok(download_remote_file_chunk(
                entitlement,
                workspace_id,
                &session.root,
                &p.path,
                p.offset,
                p.revision.as_deref(),
            ));
        }
        Ok(download_workspace_file_chunk(
            entitlement,
            workspace_id,
            &session.root,
            files,
            &p.path,
            p.offset,
            p.revision.as_deref(),
        ))
    }

    fn rpc_open_current_diff(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        owner_hint: Option<&str>,
        params: &Value,
    ) -> PortResult<Value> {
        let p: OpenCurrentDiffParams = parse_params(params, "code-collab/open-current-diff")?;
        let sid = non_empty_session(&p.session_id)?;
        if p.path.is_empty() {
            return Err(invalid_input("params.path must not be empty"));
        }
        let (session, files) = match self.resolve_session_and_files(
            caller,
            workspace_id,
            &sid,
            owner_hint,
            p.root_id.as_deref(),
        )? {
            Ok(pair) => pair,
            Err(err) => return Ok(serde_json::to_value(err).unwrap_or(Value::Null)),
        };
        let rel = match files.resolve_file_path(&session.root, &p.path) {
            Ok(rel) => rel,
            Err(err) => return Ok(serde_json::to_value(err).unwrap_or(Value::Null)),
        };
        let scope = p.scope.unwrap_or(session.default_scope);
        let base = match session.diff_root().resolve_base(files, scope) {
            Ok(base) => base,
            Err(reason) => {
                return Ok(json!({
                    "status": "unavailable",
                    "path": rel,
                    "reason": reason,
                }));
            }
        };
        let old_read = match session.diff_root().read_base_file(files, &base, &rel) {
            Ok(r) => r,
            Err(err) => return Ok(serde_json::to_value(err).unwrap_or(Value::Null)),
        };
        let new_read =
            match files.read_disk_file(&session.root, &rel, CODE_COLLAB_DIFF_MAX_RAW_BYTES) {
                Ok(r) => r,
                Err(err) => return Ok(serde_json::to_value(err).unwrap_or(Value::Null)),
            };
        let Ok((old_snap, old_txt, _)) = encode_diff_snapshot(files, old_read) else {
            return Ok(json!({
                "status": "unavailable",
                "path": rel,
                "reason": "transient_io",
            }));
        };
        let Ok((new_snap, new_txt, _)) = encode_diff_snapshot(files, new_read) else {
            return Ok(json!({
                "status": "unavailable",
                "path": rel,
                "reason": "transient_io",
            }));
        };
        if old_txt.is_some() && old_txt == new_txt {
            return Ok(json!({
                "status": "unavailable",
                "path": rel,
                "reason": "not_changed",
            }));
        }
        let mut resp = json!({
            "status": "ok",
            "path": rel,
            "oldSnapshot": old_snap,
            "newSnapshot": new_snap,
        });
        if let Some((add, del)) = line_diff_counts(old_txt.as_deref(), new_txt.as_deref()) {
            resp["add"] = json!(add);
            resp["del"] = json!(del);
        }
        Ok(resp)
    }

    fn rpc_open_all_changes_diff(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        owner_hint: Option<&str>,
        params: &Value,
    ) -> PortResult<Value> {
        let p: OpenAllChangesDiffParams =
            parse_params(params, "code-collab/open-all-changes-diff")?;
        let sid = non_empty_session(&p.session_id)?;
        let (session, files) = match self.resolve_session_and_files(
            caller,
            workspace_id,
            &sid,
            owner_hint,
            p.root_id.as_deref(),
        )? {
            Ok(pair) => pair,
            Err(err) => return Ok(serde_json::to_value(err).unwrap_or(Value::Null)),
        };
        let scope = p.scope.unwrap_or(session.default_scope);
        let base = match session.diff_root().resolve_base(files, scope) {
            Ok(base) => base,
            Err(reason) => {
                return Ok(json!({
                    "status": "unavailable",
                    "reason": reason,
                }));
            }
        };
        let mut changed = match session.diff_root().list_changes(files, scope) {
            Ok(set) => set.paths,
            Err(reason) => {
                return Ok(json!({
                    "status": "unavailable",
                    "reason": reason,
                }));
            }
        };
        if let Some(ref focus) = p.focus_path
            && let Some(idx) = changed.iter().position(|c| &c.path == focus)
        {
            let focused = changed.remove(idx);
            changed.insert(0, focused);
        }

        let mut entries = Vec::with_capacity(changed.len());
        let mut used_bytes = 0_usize;
        let mut truncated = false;
        for item in changed {
            if used_bytes >= DIFF_ALL_INLINE_BUDGET_BYTES {
                truncated = true;
                entries.push(json!({
                    "status": "deferred",
                    "path": item.path,
                    "add": item.add,
                    "del": item.del,
                }));
                continue;
            }
            let Ok(old_read) = session.diff_root().read_base_file(files, &base, &item.path) else {
                entries.push(json!({
                    "status": "deferred",
                    "path": item.path,
                    "add": item.add,
                    "del": item.del,
                }));
                truncated = true;
                continue;
            };
            let Ok(new_read) =
                files.read_disk_file(&session.root, &item.path, CODE_COLLAB_DIFF_MAX_RAW_BYTES)
            else {
                entries.push(json!({
                    "status": "deferred",
                    "path": item.path,
                    "add": item.add,
                    "del": item.del,
                }));
                truncated = true;
                continue;
            };
            let (Ok((old_snap, old_txt, old_b)), Ok((new_snap, new_txt, new_b))) = (
                encode_diff_snapshot(files, old_read),
                encode_diff_snapshot(files, new_read),
            ) else {
                entries.push(json!({
                    "status": "deferred",
                    "path": item.path,
                    "add": item.add,
                    "del": item.del,
                }));
                truncated = true;
                continue;
            };
            if old_txt.is_some() && old_txt == new_txt {
                entries.push(json!({
                    "status": "unavailable",
                    "path": item.path,
                    "reason": "not_changed",
                }));
                continue;
            }
            let cost = old_b.saturating_add(new_b);
            if used_bytes + cost > DIFF_ALL_INLINE_BUDGET_BYTES && !entries.is_empty() {
                truncated = true;
                entries.push(json!({
                    "status": "deferred",
                    "path": item.path,
                    "add": item.add,
                    "del": item.del,
                }));
                continue;
            }
            used_bytes += cost;
            let counts = line_diff_counts(old_txt.as_deref(), new_txt.as_deref());
            let mut entry = json!({
                "status": "ok",
                "path": item.path,
                "oldSnapshot": old_snap,
                "newSnapshot": new_snap,
            });
            if let Some(a) = item.add.or_else(|| counts.map(|(a, _)| a)) {
                entry["add"] = json!(a);
            }
            if let Some(d) = item.del.or_else(|| counts.map(|(_, d)| d)) {
                entry["del"] = json!(d);
            }
            entries.push(entry);
        }

        Ok(json!({
            "status": "ok",
            "base": base,
            "entries": entries,
            "truncated": truncated,
        }))
    }

    fn rpc_open_turn_diff(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        owner_hint: Option<&str>,
        params: &Value,
    ) -> PortResult<Value> {
        let p: OpenTurnDiffParams = parse_params(params, "code-collab/open-turn-diff")?;
        let sid = non_empty_session(&p.session_id)?;
        let turn_id_trimmed = p.turn_id.trim();
        if turn_id_trimmed.is_empty() {
            return Err(invalid_input("params.turnId must not be empty"));
        }
        if p.path.is_empty() {
            return Err(invalid_input("params.path must not be empty"));
        }
        let (session, files) = match self.resolve_session_and_files(
            caller,
            workspace_id,
            &sid,
            owner_hint,
            p.root_id.as_deref(),
        )? {
            Ok(pair) => pair,
            Err(err) => return Ok(serde_json::to_value(err).unwrap_or(Value::Null)),
        };
        let rel = match files.resolve_file_path(&session.root, &p.path) {
            Ok(rel) => rel,
            Err(err) => return Ok(serde_json::to_value(err).unwrap_or(Value::Null)),
        };
        let now_ms = self.runtime.deps.clock.now_epoch_ms().as_u64() as i64;
        let turn_id = TurnId(turn_id_trimmed.to_string());
        let mut candidates = vec![sid];
        if session.owner_session_id != candidates[0].0 {
            candidates.push(SessionId(session.owner_session_id));
        }
        for candidate in candidates {
            match self.runtime.deps.diff_store.read_turn_file_texts(
                workspace_id,
                &candidate,
                &turn_id,
                &rel,
                now_ms,
                CODE_COLLAB_DIFF_MAX_RAW_BYTES,
            )? {
                TurnFileTexts::Ready { old_text, new_text } => {
                    let old_read = match &old_text {
                        Some(t) => CodeCollabFileRead::Bytes {
                            bytes: t.as_bytes().to_vec(),
                            git_oid: None,
                        },
                        None => CodeCollabFileRead::Missing,
                    };
                    let new_read = match &new_text {
                        Some(t) => CodeCollabFileRead::Bytes {
                            bytes: t.as_bytes().to_vec(),
                            git_oid: None,
                        },
                        None => CodeCollabFileRead::Missing,
                    };
                    let Ok((old_snap, old_t, _)) = encode_diff_snapshot(files, old_read) else {
                        break;
                    };
                    let Ok((new_snap, new_t, _)) = encode_diff_snapshot(files, new_read) else {
                        break;
                    };
                    let mut resp = json!({
                        "status": "ok",
                        "path": rel,
                        "turnId": turn_id_trimmed,
                        "oldSnapshot": old_snap,
                        "newSnapshot": new_snap,
                    });
                    if let Some((add, del)) = line_diff_counts(old_t.as_deref(), new_t.as_deref()) {
                        resp["add"] = json!(add);
                        resp["del"] = json!(del);
                    }
                    return Ok(resp);
                }
                TurnFileTexts::TooLarge => {
                    return Ok(json!({
                        "status": "ok",
                        "path": rel,
                        "turnId": turn_id_trimmed,
                        "oldSnapshot": { "kind": "too_large" },
                        "newSnapshot": { "kind": "too_large" },
                    }));
                }
                TurnFileTexts::Unavailable => continue,
            }
        }
        Ok(json!({
            "status": "unavailable",
            "path": rel,
            "turnId": turn_id_trimmed,
            "reason": "turn_unavailable",
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extended_rpc_param_schemas_match_lody_client_payloads() {
        assert!(
            parse_params::<SessionListDirParams>(
                &json!({"v": 3, "sessionId": "s1", "path": "", "limit": 2000}),
                "file/list-dir"
            )
            .is_ok()
        );
        assert!(
            parse_params::<FilePreviewParams>(
                &json!({"v": 3, "sessionId": "s1", "maxBytes": 2097152, "path": "src/lib.rs"}),
                "file/preview"
            )
            .is_ok()
        );
        assert!(
            parse_params::<FileDownloadChunkParams>(
                &json!({"sessionId": "s1", "offset": 0, "path": "assets/blob.bin"}),
                "file/download-chunk"
            )
            .is_ok()
        );
        assert!(
            parse_params::<OpenCurrentDiffParams>(
                &json!({"sessionId": "s1", "path": "src/lib.rs"}),
                "code-collab/open-current-diff"
            )
            .is_ok()
        );
        assert!(
            parse_params::<OpenAllChangesDiffParams>(
                &json!({"sessionId": "s1"}),
                "code-collab/open-all-changes-diff"
            )
            .is_ok()
        );
        assert!(
            parse_params::<OpenTurnDiffParams>(
                &json!({"sessionId": "s1", "turnId": "t1", "path": "src/lib.rs"}),
                "code-collab/open-turn-diff"
            )
            .is_ok()
        );
    }
}
