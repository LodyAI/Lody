//! Pure-L1 ECMAScript whitespace helpers matching JavaScript `String.prototype.trim()`
//! and `zod@4.6.7` `.trim()` (without introducing any `lody-core` dependency into L1).

use serde_json::Value;

/// Matches the exact 25 ECMAScript `WhiteSpace | LineTerminator` scalar values used by
/// JavaScript `String.prototype.trim()` and `zod@4.6.7` `.trim()` (explicitly excluding
/// `U+0085` NEL and including `U+FEFF` BOM).
pub(crate) fn is_js_whitespace(ch: char) -> bool {
    matches!(
        ch,
        '\u{0009}'..='\u{000D}'
            | '\u{0020}'
            | '\u{00A0}'
            | '\u{1680}'
            | '\u{2000}'..='\u{200A}'
            | '\u{2028}'
            | '\u{2029}'
            | '\u{202F}'
            | '\u{205F}'
            | '\u{3000}'
            | '\u{FEFF}'
    )
}

/// Trims leading and trailing ECMAScript whitespace (matching JS `String.prototype.trim()`).
pub(crate) fn js_trim(s: &str) -> &str {
    s.trim_matches(is_js_whitespace)
}

/// Returns the JS-trimmed string when `val` is a JSON string with non-empty JS-trimmed content.
pub(crate) fn js_trimmed_non_empty(val: Option<&Value>) -> Option<String> {
    let trimmed = js_trim(val?.as_str()?);
    (!trimmed.is_empty()).then(|| trimmed.to_string())
}
