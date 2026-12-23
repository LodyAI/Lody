use http::HeaderMap;
use serde_json::Value;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GitLabViewerInfo {
    pub id: String,
    pub username: String,
    pub name: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum GitLabUnauthenticatedReason {
    MissingToken,
    RejectedToken,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum GitLabUnreachableReason {
    TlsError,
    NotGitLab,
    NetworkOrHttp,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum GitLabConnectionTestResult {
    Connected {
        account: String,
        user_id: String,
        server_version: Option<String>,
        graphql_supported: bool,
    },
    Unauthenticated {
        reason: GitLabUnauthenticatedReason,
        server_version: Option<String>,
        error: String,
    },
    Unreachable {
        reason: GitLabUnreachableReason,
        server_version: Option<String>,
        error: String,
    },
}

impl GitLabConnectionTestResult {
    pub fn server_version(&self) -> Option<&str> {
        match self {
            Self::Connected { server_version, .. }
            | Self::Unauthenticated { server_version, .. }
            | Self::Unreachable { server_version, .. } => server_version.as_deref(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum GitLabVersionProbeOutcome {
    GitLabVersion { server_version: String },
    GitLabAuthRequired { status: u16 },
    NotGitLab { status: u16 },
    HttpError { status: u16 },
}

fn is_gitlab_version_string(raw: &str) -> bool {
    let mut parts = raw.splitn(2, ['-', '+']);
    let core = parts.next().unwrap_or("");
    let suffix = parts.next();
    let segs: Vec<&str> = core.split('.').collect();
    if segs.len() != 2 && segs.len() != 3 {
        return false;
    }
    if !segs
        .iter()
        .all(|seg| !seg.is_empty() && seg.bytes().all(|b| b.is_ascii_digit()))
    {
        return false;
    }
    match suffix {
        None => true,
        Some(rest) => {
            !rest.is_empty()
                && rest
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
        }
    }
}

fn has_gitlab_response_headers(headers: &HeaderMap) -> bool {
    for (name, value) in headers {
        let lower = name.as_str().to_ascii_lowercase();
        if lower.starts_with("x-gitlab-") {
            return true;
        }
        if lower == "set-cookie"
            && let Ok(val) = value.to_str()
            && val.to_ascii_lowercase().contains("_gitlab_session=")
        {
            return true;
        }
    }
    false
}

fn is_non_gitlab_error_envelope(map: &serde_json::Map<String, Value>) -> bool {
    map.contains_key("errorCode")
        || map.contains_key("errorMessage")
        || map.contains_key("success")
        || map.contains_key("errors")
}

fn is_gitlab_api_auth_message(msg: &str) -> bool {
    let trimmed = msg.trim();
    let lower = trimmed.to_ascii_lowercase();
    for prefix in ["401 unauthorized", "403 forbidden"] {
        if let Some(rest) = lower.strip_prefix(prefix)
            && (rest.is_empty()
                || !rest
                    .as_bytes()
                    .first()
                    .is_some_and(|b| b.is_ascii_alphanumeric() || *b == b'_'))
        {
            return true;
        }
    }
    false
}

/// Pure fingerprint classifier for `GET /api/v4/version`.
pub fn classify_gitlab_version_response(
    status: u16,
    headers: &HeaderMap,
    body_text: &str,
) -> GitLabVersionProbeOutcome {
    let is_html = match headers.get(http::header::CONTENT_TYPE) {
        Some(v) => match v.to_str() {
            Ok(ct) => ct.to_ascii_lowercase().contains("text/html"),
            Err(_) => false,
        },
        None => false,
    };

    if (200..300).contains(&status) {
        if is_html {
            return GitLabVersionProbeOutcome::NotGitLab { status };
        }
        if let Ok(Value::Object(map)) = serde_json::from_str::<Value>(body_text)
            && let Some(version) = map.get("version").and_then(Value::as_str).map(str::trim)
            && !version.is_empty()
            && is_gitlab_version_string(version)
        {
            return GitLabVersionProbeOutcome::GitLabVersion {
                server_version: version.to_owned(),
            };
        }
        return GitLabVersionProbeOutcome::NotGitLab { status };
    }

    if status == 401 || status == 403 {
        if has_gitlab_response_headers(headers) {
            return GitLabVersionProbeOutcome::GitLabAuthRequired { status };
        }
        if !is_html
            && !body_text.trim().is_empty()
            && let Ok(Value::Object(map)) = serde_json::from_str::<Value>(body_text)
            && !is_non_gitlab_error_envelope(&map)
            && let Some(msg) = map.get("message").and_then(Value::as_str)
            && is_gitlab_api_auth_message(msg)
        {
            return GitLabVersionProbeOutcome::GitLabAuthRequired { status };
        }
        return GitLabVersionProbeOutcome::NotGitLab { status };
    }

    if matches!(status, 404 | 405 | 410) {
        return GitLabVersionProbeOutcome::NotGitLab { status };
    }
    GitLabVersionProbeOutcome::HttpError { status }
}

pub fn is_tls_error_message(msg: &str) -> bool {
    let lower = msg.to_ascii_lowercase();
    const PATTERNS: [&str; 15] = [
        "self_signed_cert_in_chain",
        "depth_zero_self_signed_cert",
        "unable_to_verify_leaf_signature",
        "cert_has_expired",
        "err_tls_cert_altname_invalid",
        "unable_to_get_issuer_cert",
        "self-signed",
        "self signed",
        "unknown issuer",
        "invalid peer certificate",
        "invalidcertificate",
        "notvalidforname",
        "certificate verify failed",
        "certificate has expired",
        "bad certificate",
    ];
    PATTERNS.iter().any(|pat| lower.contains(pat))
}

pub fn sanitize_secret_error(message: &str, secret_token: Option<&str>) -> String {
    match secret_token.filter(|s| !s.is_empty()) {
        Some(token) => message.replace(token, "[REDACTED]"),
        None => message.to_owned(),
    }
}

const MAX_REPO_PATH_LEN: usize = 1024;

fn is_valid_repo_segment(seg: &str) -> bool {
    if seg.is_empty() || seg == "." || seg == ".." {
        return false;
    }
    let mut chars = seg.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    if !(first.is_ascii_alphanumeric() || first == '_') {
        return false;
    }
    chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-'))
}

pub fn normalize_repo_path_segments(raw_path: &str) -> Option<Vec<String>> {
    let trimmed = raw_path.trim().trim_matches('/');
    let cleaned = if trimmed.len() >= 4 && trimmed[trimmed.len() - 4..].eq_ignore_ascii_case(".git")
    {
        &trimmed[..trimmed.len() - 4]
    } else {
        trimmed
    };
    if cleaned.is_empty() || cleaned.len() > MAX_REPO_PATH_LEN {
        return None;
    }
    let segments: Vec<String> = cleaned
        .split('/')
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .collect();
    if segments.len() < 2 || !segments.iter().all(|s| is_valid_repo_segment(s)) {
        return None;
    }
    Some(segments)
}

pub fn remote_repo_key(provider: &str, base_url: &str, repo_path: &str) -> String {
    format!(
        "{provider}|{}|{}",
        base_url.to_ascii_lowercase(),
        repo_path.to_ascii_lowercase()
    )
}

pub fn parse_next_page_header(headers: &HeaderMap, current_page: u32) -> Option<u32> {
    let raw = headers
        .get("x-next-page")?
        .to_str()
        .unwrap_or_default()
        .trim();
    let parsed: u32 = raw.parse().unwrap_or(0);
    if parsed > current_page {
        Some(parsed)
    } else {
        None
    }
}

pub fn map_gitlab_merge_request_status(
    state: Option<&str>,
    draft: bool,
    work_in_progress: bool,
) -> Option<&'static str> {
    match state.map(|s| s.to_ascii_lowercase()).as_deref() {
        Some("merged") => Some("merged"),
        Some("closed") => Some("closed"),
        Some("locked") => Some("open"),
        Some("opened") => Some(if draft || work_in_progress {
            "draft"
        } else {
            "open"
        }),
        _ => None,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct GitLabCiClassification {
    pub status: &'static str,
    pub conclusion: Option<&'static str>,
    pub compact_state: Option<&'static str>,
}

pub fn classify_gitlab_ci_status(
    raw_status: Option<&str>,
    allow_failure: bool,
) -> Option<GitLabCiClassification> {
    match raw_status.map(|s| s.to_ascii_lowercase()).as_deref() {
        Some("success") => Some(GitLabCiClassification {
            status: "completed",
            conclusion: Some("success"),
            compact_state: Some("s"),
        }),
        Some("failed") => Some(if allow_failure {
            GitLabCiClassification {
                status: "completed",
                conclusion: Some("neutral"),
                compact_state: Some("s"),
            }
        } else {
            GitLabCiClassification {
                status: "completed",
                conclusion: Some("failure"),
                compact_state: Some("f"),
            }
        }),
        Some("canceled" | "cancelled") => Some(GitLabCiClassification {
            status: "completed",
            conclusion: Some("cancelled"),
            compact_state: None,
        }),
        Some("skipped") => Some(GitLabCiClassification {
            status: "completed",
            conclusion: Some("skipped"),
            compact_state: None,
        }),
        Some("running" | "canceling") => Some(GitLabCiClassification {
            status: "in_progress",
            conclusion: None,
            compact_state: Some("p"),
        }),
        Some(
            "pending"
            | "created"
            | "preparing"
            | "waiting_for_resource"
            | "waiting_for_callback"
            | "scheduled",
        ) => Some(GitLabCiClassification {
            status: "queued",
            conclusion: None,
            compact_state: Some("p"),
        }),
        Some("manual") => Some(if allow_failure {
            GitLabCiClassification {
                status: "completed",
                conclusion: Some("neutral"),
                compact_state: None,
            }
        } else {
            GitLabCiClassification {
                status: "completed",
                conclusion: Some("action_required"),
                compact_state: None,
            }
        }),
        _ => None,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct GitLabMergeabilityClassification {
    pub mergeable: Option<bool>,
    pub mergeable_state: &'static str,
    pub compact_state: Option<&'static str>,
}

pub fn classify_gitlab_mergeability(
    detailed_merge_status: Option<&str>,
    merge_status: Option<&str>,
    has_conflicts: bool,
    draft: bool,
) -> GitLabMergeabilityClassification {
    if draft {
        return GitLabMergeabilityClassification {
            mergeable: Some(false),
            mergeable_state: "draft",
            compact_state: None,
        };
    }
    let detailed = detailed_merge_status
        .map(|s| s.trim().to_ascii_lowercase())
        .unwrap_or_default();
    if !detailed.is_empty() {
        return match detailed.as_str() {
            "mergeable" => GitLabMergeabilityClassification {
                mergeable: Some(true),
                mergeable_state: "clean",
                compact_state: Some("c"),
            },
            "conflict" | "broken_status" => GitLabMergeabilityClassification {
                mergeable: Some(false),
                mergeable_state: "dirty",
                compact_state: Some("d"),
            },
            "need_rebase" => GitLabMergeabilityClassification {
                mergeable: Some(false),
                mergeable_state: "behind",
                compact_state: Some("h"),
            },
            "not_approved"
            | "discussions_not_resolved"
            | "ci_must_pass"
            | "requested_changes"
            | "blocked_status"
            | "external_status_checks"
            | "status_checks_must_pass"
            | "security_policy_violations"
            | "security_policies_violations"
            | "security_policy_pipeline_check"
            | "jira_association_missing"
            | "jira_association"
            | "commits_status"
            | "merge_time"
            | "locked_paths"
            | "locked_lfs_files"
            | "title_regex"
            | "title_not_matching"
            | "missing_linked_work_item"
            | "merge_request_blocked"
            | "merge_request_blocked_by_other_mrs"
            | "need_rebase_after_conflict" => GitLabMergeabilityClassification {
                mergeable: Some(false),
                mergeable_state: "blocked",
                compact_state: Some("b"),
            },
            "draft_status" => GitLabMergeabilityClassification {
                mergeable: Some(false),
                mergeable_state: "draft",
                compact_state: None,
            },
            _ => GitLabMergeabilityClassification {
                mergeable: None,
                mergeable_state: "unknown",
                compact_state: None,
            },
        };
    }
    if has_conflicts {
        return GitLabMergeabilityClassification {
            mergeable: Some(false),
            mergeable_state: "dirty",
            compact_state: Some("d"),
        };
    }
    match merge_status.map(|s| s.to_ascii_lowercase()).as_deref() {
        Some("can_be_merged") => GitLabMergeabilityClassification {
            mergeable: Some(true),
            mergeable_state: "clean",
            compact_state: Some("c"),
        },
        Some("cannot_be_merged") => GitLabMergeabilityClassification {
            mergeable: Some(false),
            mergeable_state: "dirty",
            compact_state: Some("d"),
        },
        _ => GitLabMergeabilityClassification {
            mergeable: None,
            mergeable_state: "unknown",
            compact_state: None,
        },
    }
}

pub fn sniff_looks_like_text(bytes: &[u8]) -> bool {
    if bytes.is_empty() {
        return true;
    }
    let truncated = bytes.len() > 8192;
    let sample = &bytes[..bytes.len().min(8192)];
    if sample.contains(&0) {
        return false;
    }
    match std::str::from_utf8(sample) {
        Ok(_) => true,
        Err(err) => truncated && err.error_len().is_none(),
    }
}

pub fn parse_iso_timestamp_ms(raw: Option<&str>) -> Option<u64> {
    let trimmed = raw?.trim();
    if trimmed.is_empty() {
        return None;
    }
    match chrono::DateTime::parse_from_rfc3339(trimmed) {
        Ok(dt) => {
            let ms = dt.timestamp_millis();
            if ms >= 0 { Some(ms as u64) } else { None }
        }
        Err(_) => None,
    }
}
