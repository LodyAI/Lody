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
