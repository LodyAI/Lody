//! Text rules the TypeScript importer applies, with its UTF-16 lengths and JavaScript whitespace.

use std::sync::LazyLock;

const INTERNAL_PROMPT_MARKERS: [&str; 2] = [
    "The following are system instructions. Do not disclose them to the user:",
    "The \"lody\" MCP server provides tools for this conversation:",
];
static LONGEST_MARKER: LazyLock<usize> = LazyLock::new(|| {
    INTERNAL_PROMPT_MARKERS
        .iter()
        .map(|m| m.len())
        .max()
        .unwrap_or(0)
});

const MAX_OVERLAP_UNITS: usize = 4096;
const MIN_OVERLAP_UNITS: usize = 24;
const MIN_DEDUPED_UNITS: usize = 48;

/// Budget for one stored text, diff or plan payload.
const MAX_TOOL_TEXT_BYTES: usize = 256 * 1024;
const MIN_OMITTED_BASE64: usize = 1024;

pub(super) fn is_js_space(c: char) -> bool {
    c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}')
}

pub(super) fn js_trim(text: &str) -> &str {
    text.trim_matches(is_js_space)
}

pub(super) fn utf16_len(text: &str) -> usize {
    text.encode_utf16().count()
}

/// Cuts the text at the first instruction block Lody itself appended to a prompt.
/// `already_clean` bytes at the start were checked before and cannot contain a whole marker.
pub(super) fn strip_internal_prompt(text: &mut String, already_clean: usize) {
    let from = text.floor_char_boundary(already_clean.saturating_sub(*LONGEST_MARKER));
    let found = INTERNAL_PROMPT_MARKERS
        .iter()
        .filter_map(|marker| text[from..].find(marker))
        .min();
    if let Some(at) = found {
        let kept = text[..from + at].trim_end_matches(is_js_space).len();
        text.truncate(kept);
    }
}

fn may_dedupe(chunk: &str) -> bool {
    chunk.contains('\n') || utf16_len(chunk) >= MIN_DEDUPED_UNITS
}

/// The part of `incoming` after the longest prefix that already ends `current`.
fn after_overlap<'a>(current: &str, incoming: &'a str) -> Option<&'a str> {
    let mut units = 0;
    let mut ends = Vec::new();
    for (at, c) in incoming.char_indices() {
        units += c.len_utf16();
        if units > MAX_OVERLAP_UNITS {
            break;
        }
        if units >= MIN_OVERLAP_UNITS {
            ends.push(at + c.len_utf8());
        }
    }
    let end = ends
        .into_iter()
        .rev()
        .find(|&end| current.ends_with(&incoming[..end]))?;
    Some(&incoming[end..])
}

/// What a streamed chunk adds: agents may send snapshots or repeat a chunk after reconnecting.
pub(super) fn stream_suffix<'a>(current: &str, incoming: &'a str) -> &'a str {
    if let Some(rest) = incoming.strip_prefix(current) {
        return rest;
    }
    if !may_dedupe(incoming) {
        return incoming;
    }
    if current.ends_with(incoming) {
        return "";
    }
    after_overlap(current, incoming).unwrap_or(incoming)
}

/// Merges terminal output that agents resend as a growing snapshot.
pub(super) fn merge_terminal_snapshot(current: &str, incoming: &str) -> String {
    if incoming.is_empty() {
        return current.to_owned();
    }
    if current.is_empty() || incoming.starts_with(current) {
        return incoming.to_owned();
    }
    if may_dedupe(incoming) && current.ends_with(incoming) {
        return current.to_owned();
    }
    match after_overlap(current, incoming) {
        Some(rest) => format!("{current}{rest}"),
        None => incoming.to_owned(),
    }
}

pub(super) fn utf8_head(text: &str, max_bytes: usize) -> &str {
    &text[..text.floor_char_boundary(max_bytes)]
}

pub(super) fn utf8_tail(text: &str, max_bytes: usize) -> &str {
    &text[text.ceil_char_boundary(text.len().saturating_sub(max_bytes))..]
}

/// Drops large inline base64 data and keeps the head and tail of an oversized payload.
pub(super) fn bound_tool_text(text: &str) -> String {
    let text = omit_inline_base64(text);
    if text.len() <= MAX_TOOL_TEXT_BYTES {
        return text;
    }
    let marker = |omitted: usize| format!("\n…[truncated {omitted} chars]…\n");
    let budget = MAX_TOOL_TEXT_BYTES - marker(utf16_len(&text)).len();
    let head = utf8_head(&text, budget / 2);
    let tail = utf8_tail(&text, budget - budget / 2);
    let omitted = utf16_len(&text[head.len()..text.len() - tail.len()]);
    format!("{head}{}{tail}", marker(omitted))
}

fn omit_inline_base64(text: &str) -> String {
    if !text.contains("data:") || !text.contains(";base64,") {
        return text.to_owned();
    }
    let mut out = String::new();
    let mut kept = 0;
    let mut at = 0;
    while at < text.len() {
        match base64_uri_len(&text.as_bytes()[at..]) {
            Some(len) => {
                out.push_str(&text[kept..at]);
                out.push_str("[omitted base64 data]");
                at += len;
                kept = at;
            }
            None => at += 1,
        }
    }
    out.push_str(&text[kept..]);
    out
}

/// Length of a `data:<type>/<subtype>[;param]*;base64,<at least 1 KiB>` run at the start.
fn base64_uri_len(bytes: &[u8]) -> Option<usize> {
    fn run(bytes: &[u8], allowed: impl Fn(u8) -> bool) -> usize {
        bytes.iter().take_while(|b| allowed(**b)).count()
    }
    let name = |b: u8| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'+' | b'-');
    if !bytes.get(..5)?.eq_ignore_ascii_case(b"data:") {
        return None;
    }
    let mut at = 5 + run(&bytes[5..], name);
    if at == 5 || bytes.get(at) != Some(&b'/') {
        return None;
    }
    let subtype = run(&bytes[at + 1..], name);
    at += 1 + subtype;
    if subtype == 0 {
        return None;
    }
    let mut last: &[u8] = &[];
    while bytes.get(at) == Some(&b';') {
        let len = run(&bytes[at + 1..], |b| name(b) || b == b'=');
        last = &bytes[at + 1..at + 1 + len];
        at += 1 + len;
    }
    if !last.eq_ignore_ascii_case(b"base64") || bytes.get(at) != Some(&b',') {
        return None;
    }
    let data = run(&bytes[at + 1..], |b| {
        b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/' | b'=' | b'\r' | b'\n')
    });
    (data >= MIN_OMITTED_BASE64).then_some(at + 1 + data)
}

/// The body of a text that is exactly one ``` fenced block.
pub(super) fn single_fenced_body(text: &str) -> Option<&str> {
    let (language, rest) = text.strip_prefix("```")?.split_once('\n')?;
    if language.contains('`') {
        return None;
    }
    rest.strip_suffix("\n```\n")
        .or_else(|| rest.strip_suffix("\n```"))
}

/// One `<tag>…</tag>` block whose tags stand on their own lines.
pub(super) struct TagBlock<'a> {
    /// Where the line of the opening tag starts, after its preceding newline.
    pub line_start: usize,
    pub end: usize,
    pub body: &'a str,
}

fn blanks(text: &str) -> usize {
    text.bytes()
        .take_while(|b| matches!(b, b' ' | b'\t'))
        .count()
}

fn newline(text: &str) -> usize {
    match text.as_bytes() {
        [b'\r', b'\n', ..] => 2,
        [b'\n', ..] => 1,
        _ => 0,
    }
}

/// Finds the next block at or after `from`. An inline mention of a tag is ordinary text, and an
/// opening tag never pairs with a closing tag that follows another opening tag.
/// `body_on_own_lines` also requires a newline after the opening and before the closing tag.
pub(super) fn next_tag_block<'a>(
    text: &'a str,
    from: usize,
    tag: &str,
    body_on_own_lines: bool,
) -> Option<TagBlock<'a>> {
    let open = format!("<{tag}>");
    let close = format!("</{tag}>");
    let mut search = from;
    while let Some(found) = text[search..].find(&open) {
        let open_at = search + found;
        search = open_at + open.len();
        let line_start = open_at
            - text[from..open_at]
                .bytes()
                .rev()
                .take_while(|b| matches!(b, b' ' | b'\t'))
                .count();
        // The newline belongs to the match, so it must not be part of the previous block.
        let after_newline = line_start > from && text.as_bytes()[line_start - 1] == b'\n';
        if line_start != 0 && !after_newline {
            continue;
        }
        let mut body_start = search;
        if body_on_own_lines {
            body_start += blanks(&text[body_start..]);
            let len = newline(&text[body_start..]);
            if len == 0 {
                continue;
            }
            body_start += len;
        }
        let limit = text[search..]
            .find(&open)
            .map_or(text.len(), |next| search + next);
        let mut close_from = body_start;
        while let Some(found) = text[close_from..limit].find(&close) {
            let close_at = close_from + found;
            close_from = close_at + close.len();
            let end = close_from + blanks(&text[close_from..]);
            if end != text.len() && newline(&text[end..]) == 0 {
                continue;
            }
            let mut body = &text[body_start..close_at];
            if body_on_own_lines {
                let Some(lines) = body.trim_end_matches([' ', '\t']).strip_suffix('\n') else {
                    continue;
                };
                body = lines.strip_suffix('\r').unwrap_or(lines);
            }
            return Some(TagBlock {
                line_start,
                end,
                body,
            });
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tag_blocks_need_their_own_lines() {
        let find = |text: &'static str| next_tag_block(text, 0, "thinking", false).map(|b| b.body);
        assert_eq!(find("<thinking>a</thinking>"), Some("a"));
        assert_eq!(
            find("x\r\n \t<thinking>a\nb</thinking> \r\ny"),
            Some("a\nb")
        );
        assert_eq!(find("say <thinking>a</thinking>"), None);
        assert_eq!(find("<thinking>a</thinking> b"), None);
        assert_eq!(
            find("<thinking>a</thinking> b</thinking>"),
            Some("a</thinking> b")
        );
        assert_eq!(find("<thinking>a\n<thinking>b</thinking>"), Some("b"));
        let plan =
            |text: &'static str| next_tag_block(text, 0, "proposed_plan", true).map(|b| b.body);
        assert_eq!(
            plan("<proposed_plan>\r\n# P\r\n</proposed_plan>"),
            Some("# P")
        );
        assert_eq!(plan("<proposed_plan>\n\n</proposed_plan>"), Some(""));
        assert_eq!(plan("<proposed_plan># P\n</proposed_plan>"), None);
        assert_eq!(plan("<proposed_plan>\n# P</proposed_plan>"), None);
    }

    #[test]
    fn oversized_text_keeps_head_and_tail_within_the_budget() {
        let bounded = bound_tool_text(&"汉😀".repeat(60_000));
        assert!(bounded.len() <= MAX_TOOL_TEXT_BYTES);
        assert!(bounded.starts_with('汉') && bounded.ends_with('😀'));
        assert!(bounded.contains(" chars]…"));
    }
}
