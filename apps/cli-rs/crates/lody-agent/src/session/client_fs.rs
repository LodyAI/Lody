//! Client-side ACP `fs/read_text_file` and `fs/write_text_file` handlers matching
//! TS `apps/cli/src/agent/agent-client.ts:1643-1687,3962-3988`.

use serde_json::{Value, json};
use std::io::ErrorKind;
use std::path::{Component, Path, PathBuf};

pub(crate) const JSONRPC_RESOURCE_NOT_FOUND_CODE: i64 = -32002;
pub(crate) const JSONRPC_INVALID_PARAMS_CODE: i64 = -32602;
pub(crate) const JSONRPC_INTERNAL_ERROR_CODE: i64 = -32603;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct FsRpcError {
    pub(crate) code: i64,
    pub(crate) message: String,
    pub(crate) data: Option<Value>,
}

impl FsRpcError {
    pub(crate) fn invalid_params(message: impl Into<String>) -> Self {
        Self {
            code: JSONRPC_INVALID_PARAMS_CODE,
            message: message.into(),
            data: None,
        }
    }

    pub(crate) fn resource_not_found(resolved_path: &Path) -> Self {
        Self {
            code: JSONRPC_RESOURCE_NOT_FOUND_CODE,
            message: "Resource not found".to_string(),
            data: Some(json!({ "uri": resolved_path.to_string_lossy() })),
        }
    }

    pub(crate) fn internal(message: impl Into<String>) -> Self {
        Self {
            code: JSONRPC_INTERNAL_ERROR_CODE,
            message: message.into(),
            data: None,
        }
    }

    pub(crate) fn to_json(&self) -> Value {
        let mut obj = serde_json::Map::new();
        obj.insert("code".to_string(), json!(self.code));
        obj.insert("message".to_string(), json!(self.message));
        if let Some(data) = &self.data {
            obj.insert("data".to_string(), data.clone());
        }
        Value::Object(obj)
    }
}

/// Resolve `input_path` against `workdir` matching Node's `path.resolve(base, inputPath)`.
pub(crate) fn resolve_path(workdir: &Path, input_path: &str) -> PathBuf {
    let raw = Path::new(input_path);
    let joined = if raw.is_absolute() {
        raw.to_path_buf()
    } else {
        workdir.join(raw)
    };
    let mut normalized = PathBuf::new();
    for component in joined.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                if !normalized.pop() {
                    normalized.push(component.as_os_str());
                } else if normalized.as_os_str().is_empty() && joined.is_absolute() {
                    normalized.push(Component::RootDir.as_os_str());
                }
            }
            other => normalized.push(other.as_os_str()),
        }
    }
    if normalized.as_os_str().is_empty() && joined.is_absolute() {
        PathBuf::from(Component::RootDir.as_os_str())
    } else {
        normalized
    }
}

/// Slice text by 1-based `line` and `limit`, matching TS `sliceTextByLines`.
pub(crate) fn slice_text_by_lines(content: &str, line: Option<i64>, limit: Option<i64>) -> String {
    if line.is_none() && limit.is_none() {
        return content.to_string();
    }
    let lines: Vec<&str> = content
        .split('\n')
        .map(|s| s.strip_suffix('\r').unwrap_or(s))
        .collect();
    let start = line.unwrap_or(1).saturating_sub(1).max(0) as usize;
    if start >= lines.len() {
        return String::new();
    }
    let end = match limit {
        Some(l) => start.saturating_add(l.max(0) as usize).min(lines.len()),
        None => lines.len(),
    };
    lines[start..end].join("\n")
}

fn parse_optional_i64(value: Option<&Value>, field: &str) -> Result<Option<i64>, FsRpcError> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Number(n)) => n
            .as_i64()
            .map(Some)
            .ok_or_else(|| FsRpcError::invalid_params(format!("Invalid integer for '{field}'"))),
        Some(_) => Err(FsRpcError::invalid_params(format!(
            "Invalid integer for '{field}'"
        ))),
    }
}

pub(crate) fn handle_read_text_file(workdir: &Path, params: &Value) -> Result<Value, FsRpcError> {
    let Some(path_str) = params.get("path").and_then(Value::as_str) else {
        return Err(FsRpcError::invalid_params("Missing or invalid 'path'"));
    };
    let line = parse_optional_i64(params.get("line"), "line")?;
    let limit = parse_optional_i64(params.get("limit"), "limit")?;
    let resolved = resolve_path(workdir, path_str);
    let bytes = std::fs::read(&resolved).map_err(|err| {
        if err.kind() == ErrorKind::NotFound {
            FsRpcError::resource_not_found(&resolved)
        } else {
            FsRpcError::internal(err.to_string())
        }
    })?;
    let content = String::from_utf8_lossy(&bytes);
    let sliced = slice_text_by_lines(&content, line, limit);
    Ok(json!({ "content": sliced }))
}

pub(crate) fn handle_write_text_file(workdir: &Path, params: &Value) -> Result<Value, FsRpcError> {
    let Some(path_str) = params.get("path").and_then(Value::as_str) else {
        return Err(FsRpcError::invalid_params("Missing or invalid 'path'"));
    };
    let Some(content) = params.get("content").and_then(Value::as_str) else {
        return Err(FsRpcError::invalid_params("Missing or invalid 'content'"));
    };
    let resolved = resolve_path(workdir, path_str);
    if let Some(parent) = resolved.parent()
        && !parent.as_os_str().is_empty()
    {
        std::fs::create_dir_all(parent).map_err(|err| FsRpcError::internal(err.to_string()))?;
    }
    std::fs::write(&resolved, content).map_err(|err| FsRpcError::internal(err.to_string()))?;
    Ok(json!({}))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolve_path_matches_node_resolve_for_relative_parent_and_absolute_paths() {
        let base = Path::new("/tmp/work/sub");
        assert_eq!(
            resolve_path(base, "a/./b.txt"),
            PathBuf::from("/tmp/work/sub/a/b.txt")
        );
        assert_eq!(
            resolve_path(base, "../other.txt"),
            PathBuf::from("/tmp/work/other.txt")
        );
        assert_eq!(
            resolve_path(base, "/abs/path/../file.md"),
            PathBuf::from("/abs/file.md")
        );
    }

    #[test]
    fn read_text_file_handles_slicing_missing_and_non_directory_errors() {
        let dir = tempfile::tempdir().expect("tempdir");
        let missing = resolve_path(dir.path(), "missing-plan.md");
        let err = handle_read_text_file(dir.path(), &json!({ "path": "missing-plan.md" }))
            .expect_err("missing file must return resource not found");
        assert_eq!(err.code, JSONRPC_RESOURCE_NOT_FOUND_CODE);
        assert_eq!(err.data, Some(json!({ "uri": missing.to_string_lossy() })));

        let plan = dir.path().join("plan.md");
        std::fs::write(&plan, "first\r\nsecond\nthird\n").expect("write plan");

        let full =
            handle_read_text_file(dir.path(), &json!({ "path": "plan.md" })).expect("read full");
        assert_eq!(full, json!({ "content": "first\r\nsecond\nthird\n" }));

        let slice = handle_read_text_file(
            dir.path(),
            &json!({ "path": plan.to_string_lossy(), "line": 2, "limit": 1 }),
        )
        .expect("read slice");
        assert_eq!(slice, json!({ "content": "second" }));

        let empty_slice = handle_read_text_file(
            dir.path(),
            &json!({ "path": "plan.md", "line": 2, "limit": 0 }),
        )
        .expect("read empty slice");
        assert_eq!(empty_slice, json!({ "content": "" }));

        let invalid_utf8 = dir.path().join("invalid.txt");
        std::fs::write(&invalid_utf8, b"ok-\xff-end").expect("write invalid utf8");
        let lossy = handle_read_text_file(dir.path(), &json!({ "path": "invalid.txt" }))
            .expect("invalid utf8 must replace bad bytes like Node readFile('utf8')");
        assert_eq!(lossy, json!({ "content": "ok-\u{FFFD}-end" }));

        let not_dir = plan.join("child");
        let err = handle_read_text_file(dir.path(), &json!({ "path": not_dir.to_string_lossy() }))
            .expect_err("ENOTDIR must fail");
        assert_eq!(err.code, JSONRPC_INTERNAL_ERROR_CODE);
    }

    #[test]
    fn write_text_file_creates_parent_directories_and_writes_utf8_content() {
        let dir = tempfile::tempdir().expect("tempdir");
        let res = handle_write_text_file(
            dir.path(),
            &json!({ "path": "nested/dir/out.txt", "content": "hello rust fs" }),
        )
        .expect("write");
        assert_eq!(res, json!({}));
        let written = std::fs::read_to_string(dir.path().join("nested/dir/out.txt")).expect("read");
        assert_eq!(written, "hello rust fs");
    }
}
