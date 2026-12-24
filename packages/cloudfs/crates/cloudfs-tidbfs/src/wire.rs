//! Drive9 / TiDB Cloud Filesystem HTTP wire encoding, DTOs, and error classification.

use base64::Engine as _;
use cloudfs_core::{CloudFsError, CloudFsResult, VolumePath};
use percent_encoding::{AsciiSet, CONTROLS, utf8_percent_encode};
use reqwest::StatusCode;
use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

/// Percent-encode set for single URI path segments (keeps unreserved RFC 3986 chars,
/// escapes `?`, `#`, `%`, spaces, and path-breaking punctuation).
const SEGMENT_ENCODE_SET: &AsciiSet = &CONTROLS
    .add(b' ')
    .add(b'"')
    .add(b'#')
    .add(b'%')
    .add(b'/')
    .add(b'<')
    .add(b'>')
    .add(b'?')
    .add(b'`')
    .add(b'{')
    .add(b'}')
    .add(b'+')
    .add(b'&')
    .add(b'=');

/// Encodes each segment of a [`VolumePath`] as an absolute Drive9 `/v1/fs` path suffix.
pub(crate) fn encoded_fs_path(path: &VolumePath) -> String {
    if path.is_root() {
        return "/".to_owned();
    }
    let mut out = String::with_capacity(path.as_str().len() + 8);
    for seg in path.segments() {
        out.push('/');
        out.extend(utf8_percent_encode(seg, SEGMENT_ENCODE_SET));
    }
    out
}

/// Inserts a Drive9 source path header (`X-Dat9-Copy-Source` or `X-Dat9-Rename-Source`),
/// automatically switching to `base64url` encoding when the path contains non-ASCII or
/// HTTP-header-unsafe bytes.
pub(crate) fn insert_source_path_header(
    headers: &mut HeaderMap,
    header_name: HeaderName,
    source_path: &VolumePath,
) -> CloudFsResult<()> {
    let absolute = source_path.to_remote_absolute();
    let needs_base64 = !absolute.is_ascii() || absolute.bytes().any(|b| b < 0x20 || b == 0x7F);
    if needs_base64 {
        let encoded = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(absolute.as_bytes());
        let hv = HeaderValue::from_str(&encoded).map_err(|err| CloudFsError::InvalidPath {
            path: source_path.to_string(),
            reason: format!("invalid encoded source header: {err}"),
        })?;
        headers.insert(header_name, hv);
        headers.insert(
            HeaderName::from_static("x-dat9-path-encoding"),
            HeaderValue::from_static("base64url"),
        );
    } else {
        let hv = HeaderValue::from_str(&absolute).map_err(|err| CloudFsError::InvalidPath {
            path: source_path.to_string(),
            reason: format!("invalid source header: {err}"),
        })?;
        headers.insert(header_name, hv);
    }
    Ok(())
}

/// Parses an HTTP error response body into the structured [`CloudFsError`] taxonomy.
pub(crate) async fn classify_http_error(
    resp: reqwest::Response,
    path_hint: Option<&str>,
) -> CloudFsError {
    let status = resp.status();
    let bytes = resp.bytes().await.unwrap_or_default();
    classify_status_and_body(status, &bytes, path_hint)
}

pub(crate) fn classify_status_and_body(
    status: StatusCode,
    body: &[u8],
    path_hint: Option<&str>,
) -> CloudFsError {
    let parsed = serde_json::from_slice::<serde_json::Value>(body).ok();
    let message = parsed
        .as_ref()
        .and_then(|v| {
            v.get("error")
                .or_else(|| v.get("message"))
                .and_then(|s| s.as_str())
                .map(ToOwned::to_owned)
        })
        .or_else(|| {
            let text = String::from_utf8_lossy(body).trim().to_owned();
            (!text.is_empty()).then_some(text)
        })
        .unwrap_or_else(|| format!("HTTP {}", status.as_u16()));

    let lower = message.to_ascii_lowercase();
    let path_str = path_hint.unwrap_or("").to_owned();

    if status == StatusCode::INSUFFICIENT_STORAGE
        || status == StatusCode::PAYMENT_REQUIRED
        || lower.contains("quota")
        || lower.contains("storage limit")
        || lower.contains("file count limit")
    {
        return CloudFsError::QuotaExceeded { message };
    }

    match status {
        StatusCode::UNAUTHORIZED => CloudFsError::TokenExpired { message },
        StatusCode::FORBIDDEN => CloudFsError::ScopeDenied {
            path: path_hint.map(ToOwned::to_owned),
            message,
        },
        StatusCode::NOT_FOUND => CloudFsError::NotFound { path: path_str },
        StatusCode::CONFLICT => {
            let server_revision = parsed
                .as_ref()
                .and_then(|v| v.get("server_revision").and_then(|n| n.as_i64()));
            if server_revision.is_some() || lower.contains("revision") {
                CloudFsError::RevisionConflict {
                    path: path_str,
                    expected: None,
                    actual: server_revision,
                    message,
                }
            } else {
                CloudFsError::AlreadyExists { path: path_str }
            }
        }
        StatusCode::PAYLOAD_TOO_LARGE => CloudFsError::PayloadTooLarge {
            path: path_hint.map(ToOwned::to_owned),
            message,
        },
        StatusCode::NOT_IMPLEMENTED => CloudFsError::Unsupported {
            operation: path_str,
            reason: message,
        },
        StatusCode::BAD_REQUEST | StatusCode::UNPROCESSABLE_ENTITY => CloudFsError::InvalidPath {
            path: path_str,
            reason: message,
        },
        _ => CloudFsError::Unavailable {
            message: format!("HTTP {}: {message}", status.as_u16()),
        },
    }
}

pub(crate) fn parse_header_i64(headers: &HeaderMap, name: &str) -> Option<i64> {
    headers
        .get(name)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<i64>().ok())
}

pub(crate) fn parse_header_u64(headers: &HeaderMap, name: &str) -> Option<u64> {
    headers
        .get(name)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<u64>().ok())
}

pub(crate) fn parse_header_bool(headers: &HeaderMap, name: &str) -> bool {
    headers
        .get(name)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|s| s.eq_ignore_ascii_case("true") || s == "1")
}

/// Parses an RFC 3339 or numeric epoch millisecond/second timestamp into milliseconds.
pub(crate) fn parse_mtime_ms(raw: Option<&str>) -> Option<i64> {
    let raw = raw?.trim();
    if raw.is_empty() {
        return None;
    }
    if let Ok(num) = raw.parse::<i64>() {
        // Drive9 `FileInfo.mtime` may be seconds (10 digits) or milliseconds (13 digits).
        return Some(if num.abs() < 10_000_000_000 {
            num.saturating_mul(1000)
        } else {
            num
        });
    }
    None
}

/// Parses a remote absolute Drive9 path back into a [`VolumePath`] relative to `root_prefix`.
pub(crate) fn rebase_remote_path(
    remote: &str,
    root_prefix: &VolumePath,
) -> CloudFsResult<VolumePath> {
    let trimmed = remote.trim().trim_matches('/');
    let abs_vol = VolumePath::parse_prefix(trimmed)?;
    abs_vol
        .strip_prefix(root_prefix)
        .ok_or_else(|| CloudFsError::InvalidPath {
            path: remote.to_owned(),
            reason: format!("remote path lies outside volume prefix `{root_prefix}`"),
        })
}

#[derive(Debug, Deserialize)]
pub(crate) struct WireListResponse {
    #[serde(default)]
    pub entries: Vec<WireFileInfo>,
    #[serde(default)]
    pub next: String,
}

#[derive(Debug, Deserialize)]
pub(crate) struct WireFileInfo {
    pub name: String,
    #[serde(default)]
    pub size: i64,
    #[serde(rename = "isDir", default)]
    pub is_dir: bool,
    pub mtime: Option<i64>,
    pub revision: Option<i64>,
}

#[derive(Debug, Deserialize)]
pub(crate) struct WireWriteResponse {
    pub revision: Option<i64>,
}

#[derive(Debug, Deserialize)]
pub(crate) struct WireSearchItem {
    pub path: String,
    #[serde(default)]
    pub size_bytes: i64,
    pub score: Option<f64>,
    pub snippet: Option<String>,
}

#[derive(Debug, Serialize)]
pub(crate) struct WireBatchStatRequest {
    pub paths: Vec<String>,
}

#[derive(Debug, Deserialize)]
pub(crate) struct WireBatchStatResponse {
    #[serde(default)]
    pub results: Vec<WireBatchStatEntry>,
}

#[derive(Debug, Deserialize)]
pub(crate) struct WireBatchStatEntry {
    pub path: String,
    pub status: u16,
    #[serde(rename = "isDir", default)]
    pub is_dir: bool,
    #[serde(default)]
    pub size: i64,
    pub revision: Option<i64>,
    pub mtime: Option<i64>,
    pub error: Option<String>,
}

#[derive(Debug, Serialize)]
pub(crate) struct WireBatchReadSmallRequest {
    pub paths: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_bytes: Option<u64>,
}

#[derive(Debug, Deserialize)]
pub(crate) struct WireBatchReadSmallResponse {
    #[serde(default)]
    pub results: Vec<WireBatchReadSmallEntry>,
}

#[derive(Debug, Deserialize)]
pub(crate) struct WireBatchReadSmallEntry {
    pub path: String,
    pub status: u16,
    pub data: Option<String>,
    #[serde(default)]
    pub size: i64,
    pub revision: Option<i64>,
    pub error: Option<String>,
}

#[derive(Debug, Serialize)]
pub(crate) struct WireBatchWriteRequest {
    pub items: Vec<WireBatchWriteEntry>,
}

#[derive(Debug, Serialize)]
pub(crate) struct WireBatchWriteEntry {
    pub path: String,
    pub data: String,
    pub expected_revision: i64,
}

#[derive(Debug, Deserialize)]
pub(crate) struct WireBatchWriteResponse {
    #[serde(default)]
    pub results: Vec<WireBatchWriteResultEntry>,
}

#[derive(Debug, Deserialize)]
pub(crate) struct WireBatchWriteResultEntry {
    pub path: String,
    pub status: u16,
    pub revision: Option<i64>,
    pub error: Option<String>,
}

#[derive(Debug, Serialize)]
pub(crate) struct WireUploadInitiateV2Request {
    pub path: String,
    pub total_size: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expected_revision: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

#[derive(Debug, Deserialize)]
pub(crate) struct WireUploadPlanV2 {
    pub upload_id: String,
    pub part_size: i64,
    pub total_parts: i32,
}

#[derive(Debug, Deserialize)]
pub(crate) struct WirePresignBatchResponse {
    #[serde(default)]
    pub parts: Vec<WirePresignedPart>,
}

#[derive(Debug, Deserialize)]
pub(crate) struct WirePresignedPart {
    pub number: i32,
    pub url: String,
    pub size: i64,
    #[serde(default)]
    pub headers: Option<BTreeMap<String, serde_json::Value>>,
}

#[derive(Debug, Serialize)]
pub(crate) struct WireCompletePart {
    pub number: i32,
    pub etag: String,
}
