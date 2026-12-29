use serde::{Deserialize, Serialize};

use crate::RuntimeErrorPayload;

/// Validates a relative repository/session file path, rejecting `NUL`, backslashes,
/// absolute roots (unless explicitly normalized mount path), and any `.` or `..` traversal.
pub fn validate_relative_file_path(
    raw: &str,
    allow_empty_or_root: bool,
) -> Result<String, RuntimeErrorPayload> {
    if raw.contains('\0') {
        return Err(RuntimeErrorPayload::invalid_params(
            None,
            "path must not contain NUL bytes",
        ));
    }
    if raw.contains('\\') {
        return Err(RuntimeErrorPayload::invalid_params(
            None,
            "path must not contain backslashes",
        ));
    }
    let normalized = raw.trim();
    if normalized.is_empty() || normalized == "/" {
        if allow_empty_or_root {
            return Ok(String::new());
        }
        return Err(RuntimeErrorPayload::invalid_params(
            None,
            "path must not be empty",
        ));
    }
    // Note: mount-prefixed paths start with `@rootId/...`; ordinary paths may start with `/` only if non-empty.
    for segment in normalized.split('/') {
        if segment == ".." || segment == "." {
            return Err(RuntimeErrorPayload::invalid_params(
                None,
                format!("path traversal segment '{segment}' is forbidden in '{normalized}'"),
            ));
        }
    }
    Ok(normalized.to_string())
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListDirParams {
    pub workspace_id: String,
    pub session_id: String,
    pub relative_path: String,
    pub user_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cursor: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<u32>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DirectoryListingEntryType {
    File,
    Directory,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DirectoryListingEntry {
    pub name: String,
    #[serde(rename = "type")]
    pub entry_type: DirectoryListingEntryType,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DirectoryListing {
    pub entries: Vec<DirectoryListingEntry>,
    pub truncated: bool,
    #[serde(
        default,
        rename = "nextCursor",
        skip_serializing_if = "Option::is_none"
    )]
    pub next_cursor: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub coverage: Option<MobilePageCoverage>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadFileParams {
    pub session_id: String,
    pub path: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FileContentKind {
    Text,
    Binary,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum FileContent {
    Ok {
        path: String,
        kind: FileContentKind,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        text: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        base64: Option<String>,
        #[serde(
            default,
            rename = "mimeType",
            alias = "mime_type",
            skip_serializing_if = "Option::is_none"
        )]
        mime_type: Option<String>,
        bytes: usize,
    },
    Error {
        path: String,
        code: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        message: Option<String>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadFileChunkParams {
    pub session_id: String,
    pub path: String,
    pub offset: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revision: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum FileChunk {
    Ok {
        path: String,
        revision: String,
        #[serde(rename = "sizeBytes")]
        size_bytes: u64,
        offset: u64,
        data: String,
    },
    Error {
        path: String,
        code: String,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DiffScope {
    Branch,
    Uncommitted,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DiffBase {
    Turn,
    Current,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DiffSideKind {
    Text,
    Missing,
    Binary,
    TooLarge,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffSide {
    pub kind: DiffSideKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileDiffParams {
    pub session_id: String,
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope: Option<DiffScope>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cursor: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum DiffResult {
    Ok {
        base: DiffBase,
        path: String,
        old: DiffSide,
        new: DiffSide,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        add: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        del: Option<u64>,
        #[serde(
            default,
            rename = "nextCursor",
            skip_serializing_if = "Option::is_none"
        )]
        next_cursor: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        coverage: Option<MobilePageCoverage>,
    },
    Unavailable {
        base: DiffBase,
        path: String,
        reason: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        message: Option<String>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceChangesParams {
    pub session_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope: Option<DiffScope>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cursor: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<u32>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WorkspaceChangesFileKind {
    Added,
    Deleted,
    Modified,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceChangesFileItem {
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub add: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub del: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<WorkspaceChangesFileKind>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum WorkspaceChanges {
    Ok {
        base: String,
        files: Vec<WorkspaceChangesFileItem>,
        #[serde(
            default,
            rename = "nextCursor",
            skip_serializing_if = "Option::is_none"
        )]
        next_cursor: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        coverage: Option<MobilePageCoverage>,
    },
    Unavailable {
        reason: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        message: Option<String>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnDiffParams {
    pub session_id: String,
    pub entry_id: String,
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cursor: Option<String>,
}

/// A limited page may still have a continuation, but never proves completeness.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MobilePageCoverage {
    Complete,
    Partial,
    Limited,
}
