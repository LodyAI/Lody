//! Bound the user-visible approval summary without copying provider metadata.

pub const MAX_PERM_TITLE_BYTES: usize = 256;
pub const MAX_PERM_KIND_BYTES: usize = 64;

const FALLBACK_PERM_TITLE: &str = "permission request";

/// Sanitizes an optional short permission text field to a bounded, control-free UTF-8 string.
pub fn sanitize_perm_text(raw: Option<&str>, max_bytes: usize) -> Option<String> {
    let raw = raw?;
    let mut cleaned = String::with_capacity(raw.len().min(max_bytes));
    let mut last_was_space = false;
    for ch in raw.chars() {
        if ch == '\0' {
            continue;
        }
        let normalized = if ch.is_control() || ch.is_whitespace() {
            ' '
        } else {
            ch
        };
        if normalized == ' ' {
            if cleaned.is_empty() || last_was_space {
                continue;
            }
            last_was_space = true;
        } else {
            last_was_space = false;
        }
        if cleaned.len().saturating_add(normalized.len_utf8()) > max_bytes {
            break;
        }
        cleaned.push(normalized);
    }
    let trimmed = cleaned.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_owned())
}

/// Sanitizes a permission title and rejects blank values or the generic
/// `"Permission request"` reader fallback so callers cannot blind-approve.
pub fn sanitize_perm_title(raw: Option<&str>) -> Option<String> {
    let cleaned = sanitize_perm_text(raw, MAX_PERM_TITLE_BYTES)?;
    (!cleaned.eq_ignore_ascii_case(FALLBACK_PERM_TITLE)).then_some(cleaned)
}

/// Tight closed allowlist for provider-supplied ACP `toolCall.kind` values.
/// Never reads `_meta`.
pub fn sanitize_perm_kind(raw: Option<&str>) -> Option<String> {
    let cleaned = sanitize_perm_text(raw, MAX_PERM_KIND_BYTES)?;
    let lower = cleaned.to_ascii_lowercase();
    match lower.as_str() {
        "read" | "edit" | "delete" | "move" | "search" | "execute" | "think" | "fetch"
        | "switch_mode" | "other" => Some(lower),
        _ => None,
    }
}

/// Closed allowlist for ACP permission option kinds (`allow_once`, `allow_always`,
/// `reject_once`, `reject_always`). Never coerces missing or unknown kinds.
pub fn sanitize_perm_option_kind(raw: Option<&str>) -> Option<String> {
    let cleaned = sanitize_perm_text(raw, MAX_PERM_KIND_BYTES)?;
    match cleaned.as_str() {
        "allow_once" | "allow_always" | "reject_once" | "reject_always" => Some(cleaned),
        _ => None,
    }
}
