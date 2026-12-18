use super::{McpDispatcher, McpRequestContext, mcp_error_code, mcp_tool_result};
use lody_app::{PortError, PortErrorKind, VerifiedPrincipal};
use serde_json::{Value, json};
use std::sync::Arc;

pub(crate) const FEEDBACK_TOOL_NAME: &str = "lody_feedback";
pub(crate) const MAX_AGENT_FEEDBACK_LENGTH: usize = 4_000;

pub(crate) fn feedback_tool_definition() -> Value {
    json!({
        "name": FEEDBACK_TOOL_NAME,
        "title": "Send feedback about Lody",
        "description": "Report a concise Lody product issue or suggestion. Submit only the suggestion; never include secrets, personal data, prompts, conversation content, files, paths, logs, environment values, or other sensitive data. Lody attaches the authenticated CLI credential owner and minimal CLI/OS information.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "feedback": {
                    "type": "string",
                    "minLength": 1,
                    "maxLength": MAX_AGENT_FEEDBACK_LENGTH,
                    "description": "A concise product suggestion or problem report. Do not include secrets, personal data, prompts, conversation text, file contents, paths, logs, or other sensitive information."
                }
            },
            "required": ["feedback"],
            "additionalProperties": false
        }
    })
}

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

/// Detects obvious credentials/secrets matching `OBVIOUS_SECRET_PATTERNS` in `apps/cli/src/lib/feedback.ts`.
fn contains_obvious_secret(feedback: &str) -> bool {
    let lower = feedback.to_ascii_lowercase();

    // 1. PEM private key header: -----BEGIN [A-Z ]*PRIVATE KEY-----
    if let Some(pos) = lower.find("-----begin ") {
        let rest = &lower[pos + "-----begin ".len()..];
        if let Some(end) = rest.find("private key-----") {
            let middle = &rest[..end];
            if middle.bytes().all(|b| b.is_ascii_lowercase() || b == b' ') {
                return true;
            }
        }
    }

    // 2. Bearer <16+ token chars>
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

    // 3. Known provider key prefixes + 12+ [A-Za-z0-9_-]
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

    // 4. (password|secret|api[_-]?key|access[_-]?token)\s*[:=]\s*\S{8,}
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

fn parse_feedback_args(args: &Value) -> Result<String, String> {
    let Some(obj) = args.as_object() else {
        return Err("Invalid arguments: expected JSON object".to_string());
    };
    for key in obj.keys() {
        if key != "feedback" {
            return Err(format!("Unrecognized key(s) in object: '{key}'"));
        }
    }
    let Some(raw) = obj.get("feedback").and_then(Value::as_str) else {
        return Err("Feedback is required.".to_string());
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Feedback is required.".to_string());
    }
    if trimmed.encode_utf16().count() > MAX_AGENT_FEEDBACK_LENGTH {
        return Err(format!(
            "Feedback must be at most {MAX_AGENT_FEEDBACK_LENGTH} characters."
        ));
    }
    if contains_obvious_secret(trimmed) {
        return Err(
            "Feedback appears to contain a secret. Remove credentials and submit only the product suggestion."
                .to_string(),
        );
    }
    Ok(trimmed.to_string())
}

pub(crate) async fn handle_mcp_lody_feedback(
    st: &McpDispatcher,
    ctx: &McpRequestContext,
    principal: &VerifiedPrincipal,
    args: &Value,
) -> Value {
    let feedback = match parse_feedback_args(args) {
        Ok(f) => f,
        Err(msg) => {
            return mcp_tool_result(
                &json!({
                    "ok": false,
                    "code": "INVALID_INPUT",
                    "error": msg,
                }),
                true,
            );
        }
    };

    let service = Arc::clone(&st.service);
    let caller = principal.clone();
    let workspace_id = ctx.workspace_id.clone();
    let session_id = ctx.session_id.clone();
    let cli_version = st.version.clone();

    let res = tokio::task::spawn_blocking(move || {
        service.submit_agent_feedback(&caller, &workspace_id, &session_id, &feedback, &cli_version)
    })
    .await
    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))
    .and_then(|inner| inner);

    match res {
        Ok(payload) => mcp_tool_result(&payload, false),
        Err(err) => mcp_tool_result(
            &json!({
                "ok": false,
                "code": mcp_error_code(&err),
                "error": err.message,
            }),
            true,
        ),
    }
}
