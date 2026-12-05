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

pub fn redact_log_text(input: &str) -> String {
    let after_bearer = redact_bearer_tokens(input);
    redact_secret_query_params(&after_bearer)
}

fn redact_bearer_tokens(input: &str) -> String {
    let bytes = input.as_bytes();
    let lower = input.to_ascii_lowercase();
    let lower_bytes = lower.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0usize;
    while i < bytes.len() {
        let at_word_boundary = i == 0 || !bytes[i - 1].is_ascii_alphanumeric();
        if at_word_boundary && lower_bytes[i..].starts_with(b"bearer") {
            let mut j = i + 6;
            while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                j += 1;
            }
            if j > i + 6 {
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
