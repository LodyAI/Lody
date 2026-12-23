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
