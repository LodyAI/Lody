use crate::DaemonRuntime;
use lody_app::{PortError, PortErrorKind, PortResult, SessionId, VerifiedPrincipal, WorkspaceId};
use serde_json::{Value, json};
use std::time::Duration;

const MAX_AGENT_FEEDBACK_LENGTH: usize = 4_000;
const FEEDBACK_HTTP_TIMEOUT_SECS: u64 = 15;

fn is_word_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

fn is_token_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'~' | b'+' | b'/' | b'=' | b'-')
}

fn is_secret_token_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-')
}

fn has_word_boundary_before(bytes: &[u8], idx: usize) -> bool {
    idx == 0 || !is_word_byte(bytes[idx - 1])
}

/// Defense-in-depth secret check matching `OBVIOUS_SECRET_PATTERNS` in `apps/cli/src/lib/feedback.ts`.
pub(crate) fn contains_obvious_secret(feedback: &str) -> bool {
    let lower = feedback.to_ascii_lowercase();

    if let Some(pos) = lower.find("-----begin ") {
        let rest = &lower[pos + "-----begin ".len()..];
        if let Some(end) = rest.find("private key-----") {
            let middle = &rest[..end];
            if middle.bytes().all(|b| b.is_ascii_lowercase() || b == b' ') {
                return true;
            }
        }
    }

    let lower_bytes = lower.as_bytes();
    let mut search_from = 0;
    while let Some(rel) = lower[search_from..].find("bearer") {
        let pos = search_from + rel;
        let after = pos + "bearer".len();
        if has_word_boundary_before(lower_bytes, pos) {
            let ws_count = lower_bytes[after..]
                .iter()
                .take_while(|b| b.is_ascii_whitespace())
                .count();
            if ws_count > 0 {
                let tok_start = after + ws_count;
                let tok_len = feedback.as_bytes()[tok_start..]
                    .iter()
                    .take_while(|&&b| is_token_byte(b))
                    .count();
                if tok_len >= 16 {
                    return true;
                }
            }
        }
        search_from = after;
    }

    const PREFIXES: &[&str] = &[
        "sk-",
        "ghp_",
        "gho_",
        "ghu_",
        "ghs_",
        "ghr_",
        "github_pat_",
        "xoxb-",
        "xoxa-",
        "xoxp-",
        "xoxr-",
        "xoxs-",
        "AKIA",
    ];
    let raw_bytes = feedback.as_bytes();
    for prefix in PREFIXES {
        let mut from = 0;
        while let Some(rel) = feedback[from..].find(prefix) {
            let pos = from + rel;
            let after = pos + prefix.len();
            if has_word_boundary_before(raw_bytes, pos) {
                let tok_len = raw_bytes[after..]
                    .iter()
                    .take_while(|&&b| is_secret_token_byte(b))
                    .count();
                if tok_len >= 12 {
                    return true;
                }
            }
            from = after;
        }
    }

    const KEY_LABELS: &[&str] = &[
        "password",
        "secret",
        "api_key",
        "api-key",
        "apikey",
        "access_token",
        "access-token",
        "accesstoken",
    ];
    for label in KEY_LABELS {
        let mut from = 0;
        while let Some(rel) = lower[from..].find(label) {
            let pos = from + rel;
            let after = pos + label.len();
            if has_word_boundary_before(lower_bytes, pos) {
                let ws1 = lower_bytes[after..]
                    .iter()
                    .take_while(|b| b.is_ascii_whitespace())
                    .count();
                let sep_idx = after + ws1;
                if matches!(lower_bytes.get(sep_idx), Some(b':' | b'=')) {
                    let ws2 = lower_bytes[sep_idx + 1..]
                        .iter()
                        .take_while(|b| b.is_ascii_whitespace())
                        .count();
                    let val_start = sep_idx + 1 + ws2;
                    let val_len = raw_bytes[val_start..]
                        .iter()
                        .take_while(|b| !b.is_ascii_whitespace())
                        .count();
                    if val_len >= 8 {
                        return true;
                    }
                }
            }
            from = after;
        }
    }

    false
}

fn node_platform_name() -> &'static str {
    match std::env::consts::OS {
        "macos" => "darwin",
        "windows" => "win32",
        other => other,
    }
}

fn node_arch_name() -> &'static str {
    match std::env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        "x86" => "ia32",
        other => other,
    }
}

fn read_cli_token(runtime: &DaemonRuntime) -> Option<String> {
    if let Some(data_dir) = runtime.project_catalog_data_dir.as_deref() {
        let creds_path = data_dir.join("credentials.json");
        if let Ok(raw) = std::fs::read_to_string(&creds_path)
            && let Ok(doc) = serde_json::from_str::<Value>(&raw)
            && let Some(tok) = doc
                .get("token")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
        {
            return Some(tok.to_string());
        }
    }
    None
}

pub(crate) fn handle_submit_agent_feedback(
    runtime: &DaemonRuntime,
    _caller: &VerifiedPrincipal,
    _workspace_id: &WorkspaceId,
    _session_id: &SessionId,
    feedback: &str,
    cli_version: &str,
) -> PortResult<Value> {
    let trimmed = feedback.trim();
    if trimmed.is_empty() {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "Feedback is required.",
        ));
    }
    if trimmed.encode_utf16().count() > MAX_AGENT_FEEDBACK_LENGTH {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("Feedback must be at most {MAX_AGENT_FEEDBACK_LENGTH} characters."),
        ));
    }
    if contains_obvious_secret(trimmed) {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "Feedback appears to contain a secret. Remove credentials and submit only the product suggestion.",
        ));
    }

    let Some(backend) = runtime.deps.backend.as_deref() else {
        return Err(PortError::new(
            PortErrorKind::Unauthorized,
            "Not logged in. Run `lody login` first.",
        ));
    };
    if backend.control_plane().has_authenticated_session() == Some(false) {
        return Err(PortError::new(
            PortErrorKind::Unauthorized,
            "Not logged in. Run `lody login` first.",
        ));
    }

    let control_api_url = backend.profile().discovery.control_api_url.trim();
    if control_api_url.is_empty() {
        return Err(PortError::new(
            PortErrorKind::Unavailable,
            "LODY_AUTH_URL is not configured.",
        ));
    }

    let Some(cli_token) = read_cli_token(runtime) else {
        return Err(PortError::new(
            PortErrorKind::Unauthorized,
            "Not logged in. Run `lody login` first.",
        ));
    };

    let endpoint = format!("{}/api/mutation", control_api_url.trim_end_matches('/'));
    let timeout_ms = backend
        .profile()
        .network
        .connect_timeout_ms
        .unwrap_or(FEEDBACK_HTTP_TIMEOUT_SECS * 1000);
    let body = json!({
        "path": "agentFeedback:submitFromCli",
        "args": {
            "cliToken": cli_token,
            "source": "mcp",
            "feedback": trimmed,
            "systemInfo": {
                "cliVersion": cli_version,
                "platform": node_platform_name(),
                "arch": node_arch_name(),
            }
        },
        "format": "json"
    });

    runtime.block_on_sync(
        "tokio runtime unavailable for feedback submission",
        submit_feedback_http(endpoint, body, Duration::from_millis(timeout_ms)),
    )
}

async fn submit_feedback_http(
    endpoint: String,
    body: Value,
    timeout: Duration,
) -> PortResult<Value> {
    let client = reqwest::Client::builder()
        .timeout(timeout)
        .build()
        .map_err(|err| {
            PortError::from_source(
                PortErrorKind::Internal,
                "failed to build HTTP client for feedback",
                err,
            )
        })?;
    let resp = client
        .post(&endpoint)
        .json(&body)
        .send()
        .await
        .map_err(|err| {
            PortError::from_source(
                PortErrorKind::Unavailable,
                "failed to reach feedback endpoint",
                err,
            )
        })?;
    let status = resp.status();
    let payload: Value = resp.json().await.map_err(|err| {
        PortError::from_source(
            PortErrorKind::Unavailable,
            "invalid JSON response from feedback endpoint",
            err,
        )
    })?;

    if status.as_u16() == 401 || status.as_u16() == 403 {
        let msg = payload
            .get("errorMessage")
            .or_else(|| payload.get("error"))
            .and_then(Value::as_str)
            .unwrap_or("Authentication required. Run `lody login` first.");
        return Err(PortError::new(PortErrorKind::Unauthorized, msg));
    }

    if payload.get("status").and_then(Value::as_str) == Some("error") || !status.is_success() {
        let msg = payload
            .get("errorMessage")
            .or_else(|| payload.get("error"))
            .and_then(Value::as_str)
            .unwrap_or("Feedback submission failed.");
        return Err(PortError::new(PortErrorKind::Unavailable, msg));
    }

    let value = payload.get("value").unwrap_or(&payload);
    let ok = value.get("ok").and_then(Value::as_bool).unwrap_or(false);
    let feedback_id = value
        .get("feedbackId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());

    if !ok || feedback_id.is_none() {
        return Err(PortError::new(
            PortErrorKind::Unavailable,
            "Feedback endpoint returned an unexpected payload.",
        ));
    }

    Ok(json!({
        "ok": true,
        "feedbackId": feedback_id,
    }))
}
