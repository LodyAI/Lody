#![forbid(unsafe_code)]

use crate::code_collab::{
    CodeCollabTextFormat, is_valid_v3_id, is_valid_v3_opaque_token, is_valid_v3_root_id,
};
use crate::code_collab_v3::{
    CODE_COLLAB_V3_MAX_LIMIT, CODE_COLLAB_V3_MAX_MESSAGE_BYTES, CODE_COLLAB_V3_MAX_PATH_BYTES,
    CodeCollabV3DiffRequest, CodeCollabV3DiffResponse, CodeCollabV3DiffSource,
    CodeCollabV3ErrorCode, CodeCollabV3ErrorResponse, CodeCollabV3OkStatus,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashSet;

pub use crate::code_collab_v3_files::CodeCollabV3DataBlock as CodeCollabV3ReadBlock;
use crate::code_collab_v3_files::{
    CODE_COLLAB_V3_MAX_KNOWN_KEYS, CODE_COLLAB_V3_MAX_READ_RAW_BYTES, CodeCollabV3BlockEncoding,
};

/// Maximum number of paths in a `v3-diff` viewport batch (`paths`).
pub const CODE_COLLAB_V3_MAX_DIFF_PATHS: usize = 16;
/// Maximum number of range reads in a `v3-diff-read` batch (`reads`).
pub const CODE_COLLAB_V3_MAX_DIFF_READS: usize = 16;
/// Maximum number of encodings listed in `acceptEncodings`.
pub const CODE_COLLAB_V3_MAX_ACCEPT_ENCODINGS: usize = 3;

const MAX_SAFE_INTEGER: u64 = (1u64 << 53) - 1;

fn present_non_null<'de, D, T>(deserializer: D) -> Result<Option<T>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    T::deserialize(deserializer).map(Some)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeCollabV3DiffBlobDescriptor {
    pub handle: String,
    pub version: String,
    pub raw_bytes: u64,
    pub digest: String,
    pub block_bytes: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub format: Option<CodeCollabTextFormat>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CodeCollabV3DiffDetailStatus {
    Ok,
    Binary,
    Missing,
    TooLarge,
    NotChanged,
    Unavailable,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CodeCollabV3PatchStatus {
    Deferred,
    Available,
    TooLarge,
    NotChanged,
    Unavailable,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeCollabV3PatchSegmentDescriptor {
    pub comparison_id: String,
    pub path: String,
    pub segment_index: usize,
    pub handle: String,
    pub version: String,
    pub raw_bytes: u64,
    pub digest: String,
    pub block_bytes: usize,
    pub old_start_line: u32,
    pub old_line_count: u32,
    pub new_start_line: u32,
    pub new_line_count: u32,
    pub skipped_lines: u32,
    pub continued: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeCollabV3DiffPatchDescriptor {
    pub status: CodeCollabV3PatchStatus,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub segments: Vec<CodeCollabV3PatchSegmentDescriptor>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeCollabV3DiffInlinePatch {
    pub segment: CodeCollabV3PatchSegmentDescriptor,
    pub blocks: Vec<CodeCollabV3ReadBlock>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CodeCollabV3DiffSide {
    Base,
    Head,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeCollabV3DiffInlineBlocks {
    pub side: CodeCollabV3DiffSide,
    pub blocks: Vec<CodeCollabV3ReadBlock>,
    pub next_offset: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeCollabV3DiffDetail {
    pub path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub previous_path: Option<String>,
    pub status: CodeCollabV3DiffDetailStatus,
    pub base: Option<CodeCollabV3DiffBlobDescriptor>,
    pub head: Option<CodeCollabV3DiffBlobDescriptor>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub patch: Option<CodeCollabV3DiffPatchDescriptor>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub inline_blocks: Option<CodeCollabV3DiffInlineBlocks>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub inline_patch: Option<CodeCollabV3DiffInlinePatch>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeCollabV3DiffDetailsOk {
    pub status: CodeCollabV3OkStatus,
    pub comparison_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base: Option<String>,
    pub details: Vec<CodeCollabV3DiffDetail>,
    pub next_cursor: Option<String>,
}

// --- v3-diff-read ---

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodeCollabV3DiffReadItem {
    pub handle: String,
    pub offset: u64,
    pub length: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodeCollabV3DiffReadRequest {
    pub session_id: String,
    pub root_id: String,
    pub host_instance: String,
    pub capability_generation: u64,
    pub comparison_id: String,
    pub reads: Vec<CodeCollabV3DiffReadItem>,
    #[serde(default, deserialize_with = "present_non_null")]
    pub accept_encodings: Option<Vec<CodeCollabV3BlockEncoding>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeCollabV3DiffReadItemError {
    pub code: CodeCollabV3ErrorCode,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retryable: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeCollabV3DiffReadItemOk {
    pub index: usize,
    pub blocks: Vec<CodeCollabV3ReadBlock>,
    pub next_offset: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeCollabV3DiffReadItemErr {
    pub index: usize,
    pub error: CodeCollabV3DiffReadItemError,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum CodeCollabV3DiffReadItemResult {
    Ok(CodeCollabV3DiffReadItemOk),
    Error(CodeCollabV3DiffReadItemErr),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeCollabV3DiffReadOk {
    pub status: CodeCollabV3OkStatus,
    pub results: Vec<CodeCollabV3DiffReadItemResult>,
    pub next_index: Option<usize>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum CodeCollabV3DiffReadResponse {
    Ok(CodeCollabV3DiffReadOk),
    Error(CodeCollabV3ErrorResponse),
}

impl CodeCollabV3DiffReadResponse {
    pub fn ok(results: Vec<CodeCollabV3DiffReadItemResult>, next_index: Option<usize>) -> Self {
        Self::Ok(CodeCollabV3DiffReadOk {
            status: CodeCollabV3OkStatus::Ok,
            results,
            next_index,
        })
    }

    pub fn error(code: CodeCollabV3ErrorCode) -> Self {
        Self::Error(CodeCollabV3ErrorResponse::new(code))
    }
}

/// Result of reading a verified v3 Git blob or disk file on `CodeCollabFilesPort`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CodeCollabV3VerifiedFileRead {
    Missing,
    Unsupported,
    TooLarge,
    Stale,
    Bytes {
        bytes: Vec<u8>,
        disk_version: Option<String>,
    },
}

/// Validates a non-empty relative path per Code Collab v3 rules.
pub fn is_valid_v3_diff_rel_path(path: &str) -> bool {
    if path.is_empty()
        || path.len() > CODE_COLLAB_V3_MAX_PATH_BYTES
        || path.starts_with('/')
        || path.bytes().any(|b| b.is_ascii_control() || b == b'\\')
    {
        return false;
    }
    let bytes = path.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return false;
    }
    !path
        .split('/')
        .any(|seg| seg.is_empty() || seg == "." || seg == ".." || seg.eq_ignore_ascii_case(".git"))
}

pub fn validate_accept_encodings(encodings: Option<&[CodeCollabV3BlockEncoding]>) -> bool {
    let Some(list) = encodings else {
        return true;
    };
    if list.is_empty() || list.len() > CODE_COLLAB_V3_MAX_ACCEPT_ENCODINGS {
        return false;
    }
    let mut seen = HashSet::with_capacity(list.len());
    let mut has_raw = false;
    for &enc in list {
        if !seen.insert(enc) {
            return false;
        }
        if enc == CodeCollabV3BlockEncoding::Raw {
            has_raw = true;
        }
    }
    has_raw
}

fn validate_known_keys(known_keys: Option<&[String]>) -> bool {
    let Some(keys) = known_keys else {
        return true;
    };
    if keys.len() > CODE_COLLAB_V3_MAX_KNOWN_KEYS {
        return false;
    }
    let mut seen = HashSet::with_capacity(keys.len());
    for key in keys {
        if !is_valid_v3_opaque_token(key) || !seen.insert(key.as_str()) {
            return false;
        }
    }
    true
}

fn is_valid_host_instance(raw: &str) -> bool {
    raw.len() == 32 && raw.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

pub fn validate_v3_diff_request_extended(
    req: &CodeCollabV3DiffRequest,
) -> Result<(), Box<CodeCollabV3DiffResponse>> {
    let invalid = || {
        Box::new(CodeCollabV3DiffResponse::error(
            CodeCollabV3ErrorCode::InvalidRequest,
        ))
    };

    if !is_valid_v3_id(&req.session_id) || !is_valid_v3_root_id(&req.root_id) {
        return Err(invalid());
    }
    if !is_valid_host_instance(&req.host_instance) {
        return Err(invalid());
    }
    if req.capability_generation == 0 || req.capability_generation > MAX_SAFE_INTEGER {
        return Err(invalid());
    }
    if let Some(limit) = req.limit
        && (limit == 0 || limit > CODE_COLLAB_V3_MAX_LIMIT)
    {
        return Err(invalid());
    }
    if let Some(cursor) = &req.cursor
        && !is_valid_v3_opaque_token(cursor)
    {
        return Err(invalid());
    }
    if let Some(if_revision) = &req.if_revision
        && !is_valid_v3_opaque_token(if_revision)
    {
        return Err(invalid());
    }
    if let Some(cid) = &req.comparison_id
        && !is_valid_v3_opaque_token(cid)
    {
        return Err(invalid());
    }
    if let CodeCollabV3DiffSource::Turn { turn_id } = &req.source
        && !is_valid_v3_id(turn_id)
    {
        return Err(invalid());
    }
    if !validate_accept_encodings(req.accept_encodings.as_deref()) {
        return Err(invalid());
    }
    if !validate_known_keys(req.known_keys.as_deref()) {
        return Err(invalid());
    }
    if let Some(budget) = req.inline_budget_bytes
        && budget > CODE_COLLAB_V3_MAX_MESSAGE_BYTES
    {
        return Err(invalid());
    }

    // Mutually exclusive selector combinations.
    let has_path = req.path.is_some();
    let has_paths = req.paths.is_some();
    let has_focus = req.focus_path.is_some();
    if usize::from(has_path) + usize::from(has_paths) + usize::from(has_focus) > 1 {
        return Err(invalid());
    }

    if let Some(path) = &req.path
        && !is_valid_v3_diff_rel_path(path)
    {
        return Err(invalid());
    }
    if let Some(focus) = &req.focus_path
        && !is_valid_v3_diff_rel_path(focus)
    {
        return Err(invalid());
    }
    if let Some(paths) = &req.paths {
        if paths.is_empty()
            || paths.len() > CODE_COLLAB_V3_MAX_DIFF_PATHS
            || !paths.iter().all(|p| is_valid_v3_diff_rel_path(p))
        {
            return Err(invalid());
        }
        // Viewport batch detail mode requires an existing comparisonId and forbids inline/knownKeys.
        if req.comparison_id.is_none()
            || req.inline_budget_bytes.is_some()
            || req.known_keys.is_some()
        {
            return Err(invalid());
        }
    }

    // `ifRevision` only applies to list first page (no cursor, details, inline, knownKeys, comparisonId).
    if req.if_revision.is_some()
        && (req.cursor.is_some()
            || has_path
            || has_paths
            || req.comparison_id.is_some()
            || req.inline_budget_bytes.is_some()
            || req.known_keys.is_some())
    {
        return Err(invalid());
    }

    // Continuation pages cannot request inline payloads or knownKeys.
    if req.cursor.is_some() && (req.inline_budget_bytes.is_some() || req.known_keys.is_some()) {
        return Err(invalid());
    }

    // List mode without `focusPath` cannot request inline payloads or knownKeys.
    if !has_path
        && !has_paths
        && !has_focus
        && (req.inline_budget_bytes.is_some() || req.known_keys.is_some())
    {
        return Err(invalid());
    }

    // List mode cannot take an explicit comparisonId (it uses cursor for continuation).
    if !has_path && !has_paths && req.comparison_id.is_some() {
        return Err(invalid());
    }

    Ok(())
}

pub fn parse_v3_diff_read_request(
    params: &Value,
) -> Result<CodeCollabV3DiffReadRequest, Box<CodeCollabV3DiffReadResponse>> {
    let req = CodeCollabV3DiffReadRequest::deserialize(params).map_err(|_| {
        Box::new(CodeCollabV3DiffReadResponse::error(
            CodeCollabV3ErrorCode::InvalidRequest,
        ))
    })?;
    validate_v3_diff_read_request(&req)?;
    Ok(req)
}

pub fn validate_v3_diff_read_request(
    req: &CodeCollabV3DiffReadRequest,
) -> Result<(), Box<CodeCollabV3DiffReadResponse>> {
    let invalid = || {
        Box::new(CodeCollabV3DiffReadResponse::error(
            CodeCollabV3ErrorCode::InvalidRequest,
        ))
    };

    if !is_valid_v3_id(&req.session_id)
        || !is_valid_v3_root_id(&req.root_id)
        || !is_valid_host_instance(&req.host_instance)
        || req.capability_generation == 0
        || req.capability_generation > MAX_SAFE_INTEGER
        || !is_valid_v3_opaque_token(&req.comparison_id)
        || !validate_accept_encodings(req.accept_encodings.as_deref())
    {
        return Err(invalid());
    }

    if req.reads.is_empty() || req.reads.len() > CODE_COLLAB_V3_MAX_DIFF_READS {
        return Err(invalid());
    }

    let mut total_requested: usize = 0;
    for item in &req.reads {
        if !is_valid_v3_opaque_token(&item.handle) {
            return Err(invalid());
        }
        if item.length == 0 || item.length > CODE_COLLAB_V3_MAX_READ_RAW_BYTES {
            return Err(invalid());
        }
        if item.offset > MAX_SAFE_INTEGER {
            return Err(invalid());
        }
        let Some(end) = item.offset.checked_add(item.length as u64) else {
            return Err(invalid());
        };
        if end > MAX_SAFE_INTEGER {
            return Err(invalid());
        }
        let Some(next_total) = total_requested.checked_add(item.length) else {
            return Err(invalid());
        };
        if next_total > CODE_COLLAB_V3_MAX_READ_RAW_BYTES {
            return Err(invalid());
        }
        total_requested = next_total;
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::code_collab::parse_v3_diff_request;
    use serde_json::json;

    #[test]
    fn v3_diff_request_rejects_delta_from_and_invalid_combinations() {
        let base = json!({
            "sessionId": "s1",
            "rootId": "main",
            "hostInstance": "0123456789abcdef0123456789abcdef",
            "capabilityGeneration": 1,
            "source": { "kind": "current" },
            "path": "src/a.rs"
        });
        assert!(parse_v3_diff_request(&base).is_ok());

        let mut with_delta_from = base.clone();
        with_delta_from["deltaFrom"] = json!("h_123");
        assert!(parse_v3_diff_request(&with_delta_from).is_err());

        let mut path_and_paths = base.clone();
        path_and_paths["paths"] = json!(["src/b.rs"]);
        path_and_paths["comparisonId"] = json!("cmp_1");
        assert!(parse_v3_diff_request(&path_and_paths).is_err());

        let mut paths_without_cid = json!({
            "sessionId": "s1",
            "rootId": "main",
            "hostInstance": "0123456789abcdef0123456789abcdef",
            "capabilityGeneration": 1,
            "source": { "kind": "current" },
            "paths": ["src/a.rs"]
        });
        assert!(parse_v3_diff_request(&paths_without_cid).is_err());
        paths_without_cid["comparisonId"] = json!("cmp_1");
        assert!(parse_v3_diff_request(&paths_without_cid).is_ok());

        let mut gzip_without_raw = base.clone();
        gzip_without_raw["acceptEncodings"] = json!(["gzip"]);
        assert!(parse_v3_diff_request(&gzip_without_raw).is_err());

        let mut valid_encodings = base.clone();
        valid_encodings["acceptEncodings"] = json!(["raw", "gzip"]);
        assert!(parse_v3_diff_request(&valid_encodings).is_ok());
    }

    #[test]
    fn v3_diff_read_request_validates_sum_and_overflow() {
        let ok_req = json!({
            "sessionId": "s1",
            "rootId": "main",
            "hostInstance": "0123456789abcdef0123456789abcdef",
            "capabilityGeneration": 1,
            "comparisonId": "cmp_1",
            "reads": [
                { "handle": "h_1", "offset": 0, "length": 131072 },
                { "handle": "h_2", "offset": 0, "length": 131072 }
            ]
        });
        assert!(parse_v3_diff_read_request(&ok_req).is_ok());

        let over_sum = json!({
            "sessionId": "s1",
            "rootId": "main",
            "hostInstance": "0123456789abcdef0123456789abcdef",
            "capabilityGeneration": 1,
            "comparisonId": "cmp_1",
            "reads": [
                { "handle": "h_1", "offset": 0, "length": 131072 },
                { "handle": "h_2", "offset": 0, "length": 131073 }
            ]
        });
        assert!(parse_v3_diff_read_request(&over_sum).is_err());

        let overflow = json!({
            "sessionId": "s1",
            "rootId": "main",
            "hostInstance": "0123456789abcdef0123456789abcdef",
            "capabilityGeneration": 1,
            "comparisonId": "cmp_1",
            "reads": [
                { "handle": "h_1", "offset": 9007199254740991_u64, "length": 1 }
            ]
        });
        assert!(parse_v3_diff_read_request(&overflow).is_err());
    }
}
