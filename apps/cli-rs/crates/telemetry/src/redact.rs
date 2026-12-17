use std::fmt;

#[derive(Clone, PartialEq, Eq, Hash)]
pub struct Redacted<T>(T);

impl<T> Redacted<T> {
    pub fn new(inner: T) -> Self {
        Self(inner)
    }

    pub fn expose(&self) -> &T {
        &self.0
    }

    pub fn into_inner(self) -> T {
        self.0
    }
}

impl<T> fmt::Debug for Redacted<T> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("[REDACTED]")
    }
}

impl<T> fmt::Display for Redacted<T> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("[REDACTED]")
    }
}

/// Safe non-secret metadata key allowlist that happens to contain `token`.
const SAFE_TOKEN_METADATA_KEYS: &[&str] = &[
    "token_count",
    "ui_token_count",
    "runner_token_count",
    "has_token",
    "max_tokens",
    "prompt_tokens",
    "completion_tokens",
    "total_tokens",
];

/// Returns `true` if a structured log field key refers to sensitive credentials, keys,
/// authorization headers, or plaintext document contents that must never reach logs.
pub fn is_sensitive_field_key(key: &str) -> bool {
    let lower = key.trim().to_ascii_lowercase();
    if lower.is_empty() {
        return false;
    }
    if SAFE_TOKEN_METADATA_KEYS.contains(&lower.as_str()) {
        return false;
    }
    let compact: String = lower.chars().filter(|c| *c != '_' && *c != '-').collect();
    if compact.contains("secret")
        || compact.contains("token")
        || compact.contains("authorization")
        || compact.contains("authheader")
        || compact.contains("keybytes")
        || compact.contains("privatekey")
        || compact.contains("passkey")
        || compact.contains("password")
        || compact.contains("credential")
        || compact.contains("plaintext")
        || compact.contains("doccontent")
        || compact.contains("docbody")
        || compact.contains("doctext")
        || compact.contains("documentbody")
        || compact.contains("documenttext")
        || compact.contains("snapshotbytes")
        || compact.contains("updatebytes")
        || compact.contains("rawpayload")
        || compact.contains("assertionb64")
    {
        return true;
    }
    // Match `kek`, `wrapped_kek`, `plaintext_kek`, `kek_b64`, etc. without matching unrelated words like `like`.
    compact == "kek"
        || compact.starts_with("kek")
        || compact.ends_with("kek")
        || compact.contains("kekb64")
        || compact.contains("wrappedkek")
        || compact.contains("plaintextkek")
}

/// Sanitizes a structured field value before writing to any log sink.
pub fn sanitize_log_field(key: &str, value: &str) -> String {
    if is_sensitive_field_key(key) {
        "[REDACTED]".to_string()
    } else {
        redact_log_text(value)
    }
}

pub fn redact_url_query(url: &str) -> String {
    let (without_fragment, fragment) = match url.split_once('#') {
        Some((before, frag)) => (before, Some(frag)),
        None => (url, None),
    };
    let (base, query) = match without_fragment.split_once('?') {
        Some((before, q)) => (before, Some(q)),
        None => (without_fragment, None),
    };

    let redacted_base = if let Some(scheme_idx) = base.find("://") {
        let after_scheme = &base[scheme_idx + 3..];
        let authority_end = after_scheme.find('/').unwrap_or(after_scheme.len());
        let authority = &after_scheme[..authority_end];
        if let Some(at_idx) = authority.rfind('@') {
            format!(
                "{}://[REDACTED]@{}",
                &base[..scheme_idx],
                &after_scheme[at_idx + 1..]
            )
        } else {
            base.to_string()
        }
    } else {
        base.to_string()
    };

    let mut out = redacted_base;
    if let Some(q) = query {
        out.push('?');
        let mut first = true;
        for part in q.split('&') {
            if !first {
                out.push('&');
            }
            first = false;
            if let Some((key, _)) = part.split_once('=') {
                out.push_str(key);
                out.push_str("=[REDACTED]");
            } else if !part.is_empty() {
                out.push_str("[REDACTED]");
            }
        }
    }
    if let Some(frag) = fragment {
        out.push('#');
        out.push_str(frag);
    }
    out
}

fn is_token_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'~' | b'+' | b'/' | b'=' | b'-')
}

fn is_query_val_char(b: u8) -> bool {
    !b.is_ascii_whitespace() && !matches!(b, b'&' | b'#' | b'"' | b'\'' | b'<' | b'>')
}

const SECRET_QUERY_KEYS: &[&str] = &[
    "token=",
    "access_token=",
    "refresh_token=",
    "id_token=",
    "session_token=",
    "ott=",
    "code=",
    "code_verifier=",
    "password=",
    "secret=",
    "key=",
    "api_key=",
];

const INLINE_KV_PREFIXES: &[&str] = &[
    "host_secret=",
    "hostsecret=",
    "secret=",
    "runner_token=",
    "ui_token=",
    "invocation_token=",
    "auth_token=",
    "access_token=",
    "refresh_token=",
    "token=",
    "authorization=",
    "plaintext_kek_b64=",
    "wrapped_kek_b64=",
    "kek=",
    "key_bytes=",
    "private_key=",
    "password=",
    "doc_content=",
    "plaintext=",
];

const JSON_SENSITIVE_KEYS: &[&str] = &[
    "secret",
    "hostsecret",
    "host_secret",
    "token",
    "uitoken",
    "ui_token",
    "runnertoken",
    "runner_token",
    "invocationtoken",
    "invocation_token",
    "accesstoken",
    "access_token",
    "refreshtoken",
    "refresh_token",
    "authorization",
    "kek",
    "plaintextkekb64",
    "plaintext_kek_b64",
    "wrappedkekb64",
    "wrapped_kek_b64",
    "keybytes",
    "key_bytes",
    "privatekey",
    "private_key",
    "password",
    "doccontent",
    "doc_content",
    "plaintext",
];

pub fn redact_log_text(input: &str) -> String {
    let after_bearer = redact_auth_schemes(input);
    let after_query = redact_secret_query_params(&after_bearer);
    let after_kv = redact_inline_kv_secrets(&after_query);
    redact_json_inline_secrets(&after_kv)
}

fn redact_auth_schemes(input: &str) -> String {
    let bytes = input.as_bytes();
    let lower = input.to_ascii_lowercase();
    let lower_bytes = lower.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0usize;
    while i < bytes.len() {
        let at_word_boundary = i == 0 || !bytes[i - 1].is_ascii_alphanumeric();
        let scheme_len = if at_word_boundary && lower_bytes[i..].starts_with(b"bearer") {
            Some(6)
        } else if at_word_boundary && lower_bytes[i..].starts_with(b"basic") {
            Some(5)
        } else {
            None
        };
        if let Some(slen) = scheme_len {
            let mut j = i + slen;
            while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                j += 1;
            }
            if j > i + slen {
                let mut k = j;
                while k < bytes.len() && is_token_char(bytes[k]) {
                    k += 1;
                }
                if k - j >= 8 {
                    out.push_str(&input[i..j]);
                    out.push_str("[REDACTED]");
                    i = k;
                    continue;
                }
            }
        }
        if let Some(ch) = input[i..].chars().next() {
            out.push(ch);
            i += ch.len_utf8();
        } else {
            break;
        }
    }
    out
}

fn redact_secret_query_params(input: &str) -> String {
    let bytes = input.as_bytes();
    let lower = input.to_ascii_lowercase();
    let lower_bytes = lower.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0usize;
    while i < bytes.len() {
        if matches!(bytes[i], b'?' | b'&' | b'#') {
            let mut matched_len = None;
            for key in SECRET_QUERY_KEYS {
                if lower_bytes[i + 1..].starts_with(key.as_bytes()) {
                    matched_len = Some(1 + key.len());
                    break;
                }
            }
            if let Some(prefix_len) = matched_len {
                let val_start = i + prefix_len;
                let mut val_end = val_start;
                while val_end < bytes.len() && is_query_val_char(bytes[val_end]) {
                    val_end += 1;
                }
                if val_end > val_start {
                    out.push_str(&input[i..val_start]);
                    out.push_str("[REDACTED]");
                    i = val_end;
                    continue;
                }
            }
        }
        if let Some(ch) = input[i..].chars().next() {
            out.push(ch);
            i += ch.len_utf8();
        } else {
            break;
        }
    }
    out
}

fn redact_inline_kv_secrets(input: &str) -> String {
    let bytes = input.as_bytes();
    let lower = input.to_ascii_lowercase();
    let lower_bytes = lower.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0usize;
    while i < bytes.len() {
        let at_boundary = i == 0 || (!bytes[i - 1].is_ascii_alphanumeric() && bytes[i - 1] != b'_');
        if at_boundary {
            let mut matched_len = None;
            for prefix in INLINE_KV_PREFIXES {
                if lower_bytes[i..].starts_with(prefix.as_bytes()) {
                    matched_len = Some(prefix.len());
                    break;
                }
            }
            if let Some(plen) = matched_len {
                let val_start = i + plen;
                if val_start < bytes.len() {
                    let val_end = if bytes[val_start] == b'"' {
                        let mut k = val_start + 1;
                        while k < bytes.len() && bytes[k] != b'"' {
                            if bytes[k] == b'\\' && k + 1 < bytes.len() {
                                k += 2;
                            } else {
                                k += 1;
                            }
                        }
                        if k < bytes.len() { k + 1 } else { k }
                    } else if bytes[val_start] == b'[' {
                        let mut k = val_start + 1;
                        while k < bytes.len() && bytes[k] != b']' {
                            k += 1;
                        }
                        if k < bytes.len() { k + 1 } else { k }
                    } else {
                        let mut k = val_start;
                        while k < bytes.len()
                            && !bytes[k].is_ascii_whitespace()
                            && !matches!(bytes[k], b',' | b';' | b')' | b'}')
                        {
                            k += 1;
                        }
                        k
                    };
                    if val_end > val_start {
                        out.push_str(&input[i..val_start]);
                        out.push_str("[REDACTED]");
                        i = val_end;
                        continue;
                    }
                }
            }
        }
        if let Some(ch) = input[i..].chars().next() {
            out.push(ch);
            i += ch.len_utf8();
        } else {
            break;
        }
    }
    out
}

fn redact_json_inline_secrets(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'"' {
            let mut key_end = i + 1;
            while key_end < bytes.len() && bytes[key_end] != b'"' && bytes[key_end] != b'\n' {
                if bytes[key_end] == b'\\' {
                    key_end = bytes.len();
                    break;
                }
                key_end += 1;
            }
            if key_end < bytes.len() && bytes[key_end] == b'"' {
                let key_name = &input[i + 1..key_end];
                let lower_key = key_name.to_ascii_lowercase();
                if JSON_SENSITIVE_KEYS.contains(&lower_key.as_str()) {
                    let mut colon = key_end + 1;
                    while colon < bytes.len() && bytes[colon].is_ascii_whitespace() {
                        colon += 1;
                    }
                    if colon < bytes.len() && bytes[colon] == b':' {
                        let mut val_start = colon + 1;
                        while val_start < bytes.len() && bytes[val_start].is_ascii_whitespace() {
                            val_start += 1;
                        }
                        if val_start < bytes.len() && bytes[val_start] == b'"' {
                            let mut val_end = val_start + 1;
                            while val_end < bytes.len() && bytes[val_end] != b'"' {
                                if bytes[val_end] == b'\\' && val_end + 1 < bytes.len() {
                                    val_end += 2;
                                } else {
                                    val_end += 1;
                                }
                            }
                            if val_end < bytes.len() {
                                out.push_str(&input[i..val_start]);
                                out.push_str("\"[REDACTED]\"");
                                i = val_end + 1;
                                continue;
                            }
                            out.push_str(&input[i..val_start]);
                            out.push_str("\"[REDACTED]\"");
                            i = val_end;
                            continue;
                        } else if val_start < bytes.len() && bytes[val_start] == b'[' {
                            let mut val_end = val_start + 1;
                            while val_end < bytes.len() && bytes[val_end] != b']' {
                                val_end += 1;
                            }
                            if val_end < bytes.len() {
                                out.push_str(&input[i..val_start]);
                                out.push_str("\"[REDACTED]\"");
                                i = val_end + 1;
                                continue;
                            }
                            out.push_str(&input[i..val_start]);
                            out.push_str("\"[REDACTED]\"");
                            i = val_end;
                            continue;
                        }
                    }
                }
            }
        }
        if let Some(ch) = input[i..].chars().next() {
            out.push(ch);
            i += ch.len_utf8();
        } else {
            break;
        }
    }
    out
}

/// Checks whether a serialized log line contains any unredacted forbidden secret literals.
pub fn assert_redacted_line_safe(line: &str, forbidden_literals: &[&str]) -> Result<(), String> {
    for literal in forbidden_literals {
        if !literal.is_empty() && line.contains(literal) {
            return Err(format!("log line leaked forbidden literal '{literal}'"));
        }
    }
    Ok(())
}
