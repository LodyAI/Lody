use crate::today::types::{
    TODAY_MENTION_CHAR, TODAY_MENTION_MARK, TODAY_MENTION_STR, TodayFragment, TodayMention,
    TodayMentionTarget, TodayRichText, TodayTodoState,
};
use lody_core::today::{TodayParsedFragment, today_node_markdown_lines};
use lody_ports::{PortError, PortErrorKind, PortResult, encode_uri_component};
use loro::cursor::PosType;
use loro::{ExpandType, LoroDoc, LoroText, LoroValue, StyleConfig, StyleConfigMap, TextDelta};
use percent_encoding::percent_decode_str;
use std::collections::HashMap;

/// Returns the UTF-16 code unit length of `s`.
pub fn utf16_len(s: &str) -> usize {
    s.encode_utf16().count()
}

/// Converts a UTF-16 code unit offset into a byte index within `s`, clamping to `s.len()`.
pub fn utf16_offset_to_byte_index(s: &str, target_utf16: usize) -> usize {
    let mut utf16_pos = 0usize;
    for (byte_idx, ch) in s.char_indices() {
        if utf16_pos >= target_utf16 {
            return byte_idx;
        }
        utf16_pos = utf16_pos.saturating_add(ch.len_utf16());
    }
    s.len()
}

/// Converts a UTF-16 code unit offset into a Unicode scalar offset within `s`.
pub fn utf16_to_unicode_pos(s: &str, target_utf16: usize) -> usize {
    let mut utf16_pos = 0usize;
    let mut unicode_pos = 0usize;
    for ch in s.chars() {
        if utf16_pos >= target_utf16 {
            return unicode_pos;
        }
        utf16_pos = utf16_pos.saturating_add(ch.len_utf16());
        unicode_pos = unicode_pos.saturating_add(1);
    }
    unicode_pos
}

/// Returns the character starting at exact UTF-16 offset `pos_utf16`, if any.
pub fn utf16_char_at(s: &str, pos_utf16: usize) -> Option<char> {
    let mut utf16_pos = 0usize;
    for ch in s.chars() {
        if utf16_pos == pos_utf16 {
            return Some(ch);
        }
        if utf16_pos > pos_utf16 {
            return None;
        }
        utf16_pos = utf16_pos.saturating_add(ch.len_utf16());
    }
    None
}

/// Slices `s` using UTF-16 `[start_utf16, end_utf16)` offsets.
pub fn utf16_slice(s: &str, start_utf16: usize, end_utf16: Option<usize>) -> String {
    let start_byte = utf16_offset_to_byte_index(s, start_utf16);
    let end_byte = match end_utf16 {
        Some(end) if end <= start_utf16 => return String::new(),
        Some(end) => utf16_offset_to_byte_index(s, end),
        None => s.len(),
    };
    if start_byte >= end_byte {
        return String::new();
    }
    s.get(start_byte..end_byte).unwrap_or("").to_string()
}

/// Configures the `mention` mark style with `expand: none` so adjacent typing never inherits it.
pub fn configure_today_text_styles(doc: &LoroDoc) {
    let mut styles = StyleConfigMap::new();
    styles.insert(
        TODAY_MENTION_MARK.into(),
        StyleConfig {
            expand: ExpandType::None,
        },
    );
    doc.config_text_style(styles);
}

fn read_mention_mark(value: Option<&LoroValue>) -> Option<TodayMentionTarget> {
    let map = value?.as_map()?;
    let kind = map.get("kind")?.as_string()?.as_str();
    let id = map.get("id")?.as_string()?.as_str();
    if kind.is_empty() || id.is_empty() {
        return None;
    }
    Some(TodayMentionTarget {
        kind: kind.to_string(),
        id: id.to_string(),
    })
}

/// Reads plain text plus one [`TodayMention`] per `U+FFFC` character in `text`.
///
/// Adjacent mentions sharing `{kind, id}` merge into a single Loro delta span, so
/// spans are split per `U+FFFC`; marks on any non-`U+FFFC` character are ignored.
pub fn read_today_text(text: &LoroText) -> TodayRichText {
    let mut out = String::new();
    let mut out_utf16 = 0usize;
    let mut mentions = Vec::new();
    for span in text.to_delta() {
        if let TextDelta::Insert { insert, attributes } = span {
            let mark = attributes
                .as_ref()
                .and_then(|attrs| read_mention_mark(attrs.get(TODAY_MENTION_MARK)));
            let mut local_utf16 = 0usize;
            for ch in insert.chars() {
                if ch == TODAY_MENTION_CHAR {
                    mentions.push(TodayMention {
                        start: out_utf16.saturating_add(local_utf16),
                        kind: mark.as_ref().map(|m| m.kind.clone()).unwrap_or_default(),
                        id: mark.as_ref().map(|m| m.id.clone()).unwrap_or_default(),
                    });
                }
                local_utf16 = local_utf16.saturating_add(ch.len_utf16());
            }
            out.push_str(&insert);
            out_utf16 = out_utf16.saturating_add(local_utf16);
        }
    }
    TodayRichText {
        text: out,
        mentions,
    }
}

/// Slices `[start, end)` (UTF-16 offsets) of `rich`, rebasing mentions.
pub fn slice_today_rich(rich: &TodayRichText, start: usize, end: Option<usize>) -> TodayRichText {
    let total_utf16 = utf16_len(&rich.text);
    let clamped_end = end.unwrap_or(total_utf16).min(total_utf16);
    if start >= clamped_end {
        return TodayRichText::default();
    }
    let sliced_text = utf16_slice(&rich.text, start, Some(clamped_end));
    let mentions = rich
        .mentions
        .iter()
        .filter(|m| m.start >= start && m.start < clamped_end)
        .map(|m| TodayMention {
            start: m.start.saturating_sub(start),
            kind: m.kind.clone(),
            id: m.id.clone(),
        })
        .collect();
    TodayRichText {
        text: sliced_text,
        mentions,
    }
}

fn valid_mentions(rich: &TodayRichText) -> Vec<TodayMention> {
    let mut out: Vec<TodayMention> = rich
        .mentions
        .iter()
        .filter(|m| utf16_char_at(&rich.text, m.start) == Some(TODAY_MENTION_CHAR))
        .cloned()
        .collect();
    out.sort_by_key(|m| m.start);
    out
}

/// Inserts `rich` at UTF-16 offset `at_utf16` using a single Loro `apply_delta`.
///
/// Every marked `U+FFFC` receives `{ mention: { kind, id } }`, while plain runs carry
/// `attributes: None` so they never inherit an adjacent mention mark.
pub fn insert_today_rich(text: &LoroText, at_utf16: usize, rich: &TodayRichText) -> PortResult<()> {
    if rich.text.is_empty() {
        return Ok(());
    }
    let by_start: HashMap<usize, TodayMention> = valid_mentions(rich)
        .into_iter()
        .map(|m| (m.start, m))
        .collect();
    let mut delta: Vec<TextDelta> = Vec::new();
    if at_utf16 > 0 {
        let retain_unicode = text
            .convert_pos(at_utf16, PosType::Utf16, PosType::Unicode)
            .unwrap_or_else(|| text.len_unicode());
        if retain_unicode > 0 {
            delta.push(TextDelta::Retain {
                retain: retain_unicode,
                attributes: None,
            });
        }
    }

    let mut run = String::new();
    let mut utf16_pos = 0usize;
    for ch in rich.text.chars() {
        let mention = if ch == TODAY_MENTION_CHAR {
            by_start.get(&utf16_pos)
        } else {
            None
        };
        utf16_pos = utf16_pos.saturating_add(ch.len_utf16());
        match mention {
            Some(m) if !m.kind.is_empty() => {
                if !run.is_empty() {
                    delta.push(TextDelta::Insert {
                        insert: std::mem::take(&mut run),
                        attributes: None,
                    });
                }
                let mut mark_map: HashMap<String, LoroValue> = HashMap::new();
                mark_map.insert("kind".to_string(), LoroValue::from(m.kind.as_str()));
                mark_map.insert("id".to_string(), LoroValue::from(m.id.as_str()));
                delta.push(TextDelta::Insert {
                    insert: TODAY_MENTION_STR.to_string(),
                    attributes: Some(
                        [(TODAY_MENTION_MARK.to_string(), LoroValue::from(mark_map))]
                            .into_iter()
                            .collect(),
                    ),
                });
            }
            _ => {
                run.push(ch);
            }
        }
    }
    if !run.is_empty() {
        delta.push(TextDelta::Insert {
            insert: run,
            attributes: None,
        });
    }

    text.apply_delta(&delta)
        .map_err(|err| PortError::new(PortErrorKind::Internal, format!("loro apply_delta: {err}")))
}

/// Returns `true` when both `TodayRichText` values have identical text and mentions.
pub fn same_today_rich(a: &TodayRichText, b: &TodayRichText) -> bool {
    a.text == b.text
        && a.mentions.len() == b.mentions.len()
        && a.mentions
            .iter()
            .zip(b.mentions.iter())
            .all(|(x, y)| x.start == y.start && x.kind == y.kind && x.id == y.id)
}

/// Builds a rich text value holding a single mention plus `suffix`.
pub fn mention_rich(mention: &TodayMentionTarget, suffix: &str) -> TodayRichText {
    let mut text = String::with_capacity(TODAY_MENTION_STR.len() + suffix.len());
    text.push(TODAY_MENTION_CHAR);
    text.push_str(suffix);
    TodayRichText {
        text,
        mentions: vec![TodayMention {
            start: 0,
            kind: mention.kind.clone(),
            id: mention.id.clone(),
        }],
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum RichUnit {
    Char(u16),
    Mention { kind: String, id: String },
}

fn to_rich_units(rich: &TodayRichText) -> Vec<RichUnit> {
    let by_start: HashMap<usize, &TodayMention> =
        rich.mentions.iter().map(|m| (m.start, m)).collect();
    let mut units = Vec::new();
    for (idx, code_unit) in rich.text.encode_utf16().enumerate() {
        if code_unit == TODAY_MENTION_CHAR as u16 {
            if let Some(m) = by_start.get(&idx) {
                units.push(RichUnit::Mention {
                    kind: m.kind.clone(),
                    id: m.id.clone(),
                });
            } else {
                units.push(RichUnit::Mention {
                    kind: String::new(),
                    id: String::new(),
                });
            }
        } else {
            units.push(RichUnit::Char(code_unit));
        }
    }
    units
}

/// Computes the minimal prefix/suffix diff between `old_rich` and `next_rich` and returns
/// `(prefix_utf16, delete_count_utf16, insert_end_utf16)`.
pub fn diff_minimal_rich_text(
    old_rich: &TodayRichText,
    next_rich: &TodayRichText,
) -> Option<(usize, usize, usize)> {
    let old_units = to_rich_units(old_rich);
    let new_units = to_rich_units(next_rich);
    let old_len = old_units.len();
    let new_len = new_units.len();
    let min_len = old_len.min(new_len);

    let mut prefix = 0usize;
    while prefix < min_len
        && old_units.get(prefix) == new_units.get(prefix)
        && old_units.get(prefix).is_some()
    {
        prefix = prefix.saturating_add(1);
    }

    let mut suffix = 0usize;
    while suffix < min_len.saturating_sub(prefix)
        && let (Some(oi), Some(ni)) = (
            old_len.checked_sub(1).and_then(|v| v.checked_sub(suffix)),
            new_len.checked_sub(1).and_then(|v| v.checked_sub(suffix)),
        )
        && old_units.get(oi) == new_units.get(ni)
    {
        suffix = suffix.saturating_add(1);
    }

    // Avoid splitting a UTF-16 surrogate pair across the boundary of a minimal diff.
    if prefix > 0
        && let (Some(RichUnit::Char(prev_c)), Some(RichUnit::Char(_))) =
            (old_units.get(prefix - 1), old_units.get(prefix))
        && (0xD800..=0xDBFF).contains(prev_c)
    {
        prefix = prefix.saturating_sub(1);
    }

    let delete_count = old_len.saturating_sub(prefix).saturating_sub(suffix);
    let insert_end = new_len.saturating_sub(suffix);
    if delete_count == 0 && insert_end <= prefix {
        return None;
    }
    Some((prefix, delete_count, insert_end))
}

fn indent_width(line: &str) -> usize {
    let mut width = 0usize;
    for ch in line.chars() {
        match ch {
            ' ' => width = width.saturating_add(1),
            '\t' => width = width.saturating_add(2),
            _ => break,
        }
    }
    width
}

fn strip_bullet(trimmed: &str) -> Option<&str> {
    let mut chars = trimmed.chars();
    let first = chars.next()?;
    if !matches!(first, '-' | '*' | '+' | '\u{2022}') {
        return None;
    }
    let rest = chars.as_str();
    let mut ws_len = 0usize;
    for ch in rest.chars() {
        if ch.is_whitespace() {
            ws_len = ws_len.saturating_add(ch.len_utf8());
        } else {
            break;
        }
    }
    if ws_len == 0 {
        return None;
    }
    rest.get(ws_len..)
}

fn strip_task(unbulleted: &str) -> Option<(TodayTodoState, &str)> {
    let rest = unbulleted.strip_prefix('[')?;
    let mut chars = rest.chars();
    let marker = chars.next()?;
    let state = match marker {
        ' ' => TodayTodoState::Todo,
        'x' | 'X' => TodayTodoState::Done,
        _ => return None,
    };
    let after_marker = chars.as_str().strip_prefix(']')?;
    let mut ws_len = 0usize;
    for ch in after_marker.chars() {
        if ch.is_whitespace() {
            ws_len = ws_len.saturating_add(ch.len_utf8());
        } else {
            break;
        }
    }
    if ws_len == 0 {
        return None;
    }
    after_marker.get(ws_len..).map(|tail| (state, tail))
}

/// Splits pasted text into outline fragments matching `parseTodayPasteText` in `today-outline.ts`.
pub fn parse_today_paste_text(input: &str) -> Vec<TodayFragment> {
    let normalized = input
        .replace("\r\n", "\n")
        .replace('\r', "\n")
        .replace(TODAY_MENTION_CHAR, "");
    let lines: Vec<&str> = normalized.split('\n').collect();

    struct StackItem {
        indent: usize,
        fragment: TodayFragment,
    }

    let mut roots: Vec<TodayFragment> = Vec::new();
    let mut stack: Vec<StackItem> = Vec::new();

    let flush_to_indent =
        |stack: &mut Vec<StackItem>, roots: &mut Vec<TodayFragment>, indent: usize| {
            while stack.last().is_some_and(|top| top.indent >= indent) {
                if let Some(popped) = stack.pop() {
                    if let Some(parent) = stack.last_mut() {
                        parent.fragment.children.push(popped.fragment);
                    } else {
                        roots.push(popped.fragment);
                    }
                }
            }
        };

    let mut index = 0usize;
    while let Some(&line) = lines.get(index) {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            index = index.saturating_add(1);
            continue;
        }
        let indent = indent_width(line);
        let fence = if trimmed.starts_with("```") {
            Some("```")
        } else if trimmed.starts_with("~~~") {
            Some("~~~")
        } else {
            None
        };

        if let Some(fence_token) = fence {
            let mut block = vec![trimmed.to_string()];
            let mut end = index.saturating_add(1);
            while let Some(&end_line) = lines.get(end)
                && !end_line.trim().starts_with(fence_token)
            {
                let skip = indent.min(indent_width(end_line));
                let body_line: String = end_line.chars().skip(skip).collect();
                block.push(body_line);
                end = end.saturating_add(1);
            }
            if let Some(&closing) = lines.get(end) {
                block.push(closing.trim().to_string());
            }
            flush_to_indent(&mut stack, &mut roots, indent);
            stack.push(StackItem {
                indent,
                fragment: TodayFragment {
                    text: block.join("\n"),
                    mentions: Vec::new(),
                    collapsed: None,
                    todo: None,
                    block: None,
                    image: None,
                    children: Vec::new(),
                },
            });
            index = end.saturating_add(1);
            continue;
        }

        let (text, todo) = if let Some(unbulleted) = strip_bullet(trimmed) {
            if let Some((state, task_text)) = strip_task(unbulleted) {
                (task_text.to_string(), Some(state))
            } else {
                (unbulleted.to_string(), None)
            }
        } else {
            (trimmed.to_string(), None)
        };

        flush_to_indent(&mut stack, &mut roots, indent);
        stack.push(StackItem {
            indent,
            fragment: TodayFragment {
                text,
                mentions: Vec::new(),
                collapsed: None,
                todo,
                block: None,
                image: None,
                children: Vec::new(),
            },
        });
        index = index.saturating_add(1);
    }

    while let Some(popped) = stack.pop() {
        if let Some(parent) = stack.last_mut() {
            parent.fragment.children.push(popped.fragment);
        } else {
            roots.push(popped.fragment);
        }
    }

    roots
}

fn is_session_id_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b == b'-'
}

fn is_workspace_enc_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b == b'%' || b == b'-'
}

fn eq_ascii_ignore_case_prefix(haystack: &str, prefix: &str) -> bool {
    haystack
        .get(..prefix.len())
        .is_some_and(|head| head.eq_ignore_ascii_case(prefix))
}

fn take_while_bytes(s: &str, pred: fn(u8) -> bool) -> (&str, &str) {
    let mut end = 0usize;
    for &b in s.as_bytes() {
        if pred(b) {
            end = end.saturating_add(1);
        } else {
            break;
        }
    }
    (s.get(..end).unwrap_or(""), s.get(end..).unwrap_or(""))
}

/// Hydrates `lody://session/...` links (bare or `[label](...)`) matching `workspace_id`
/// into `U+FFFC` session mentions, matching `parseSessionLinksInRichText` in `runtime/today.ts`.
pub fn parse_session_links_in_rich_text(text: &str, workspace_id: &str) -> TodayRichText {
    let mut out = String::new();
    let mut out_utf16 = 0usize;
    let mut mentions = Vec::new();
    let mut last_index = 0usize;
    let mut search_from = 0usize;

    while let Some(haystack) = text.get(search_from..)
        && !haystack.is_empty()
    {
        let Some(rel_scheme) = haystack.to_ascii_lowercase().find("lody://") else {
            break;
        };
        let scheme_start = search_from.saturating_add(rel_scheme);
        let after_scheme_pos = scheme_start.saturating_add("lody://".len());
        let Some(after_scheme) = text.get(after_scheme_pos..) else {
            break;
        };

        let parsed = if eq_ascii_ignore_case_prefix(after_scheme, "session/") {
            let Some(after_kind) = after_scheme.get("session/".len()..) else {
                break;
            };
            let (session_id, after_sid) = take_while_bytes(after_kind, is_session_id_byte);
            if !session_id.is_empty()
                && eq_ascii_ignore_case_prefix(after_sid, "?workspace=")
                && let Some(after_q) = after_sid.get("?workspace=".len()..)
            {
                let (raw_ws, rest) = take_while_bytes(after_q, is_workspace_enc_byte);
                if !raw_ws.is_empty() {
                    let consumed = "lody://session/"
                        .len()
                        .saturating_add(session_id.len())
                        .saturating_add("?workspace=".len())
                        .saturating_add(raw_ws.len());
                    Some((
                        session_id,
                        raw_ws,
                        scheme_start.saturating_add(consumed),
                        rest,
                    ))
                } else {
                    None
                }
            } else {
                None
            }
        } else {
            let (raw_ws, after_ws) = take_while_bytes(after_scheme, is_workspace_enc_byte);
            if !raw_ws.is_empty()
                && eq_ascii_ignore_case_prefix(after_ws, "/sessions/")
                && let Some(after_seg) = after_ws.get("/sessions/".len()..)
            {
                let (session_id, rest) = take_while_bytes(after_seg, is_session_id_byte);
                if !session_id.is_empty() {
                    let consumed = "lody://"
                        .len()
                        .saturating_add(raw_ws.len())
                        .saturating_add("/sessions/".len())
                        .saturating_add(session_id.len());
                    Some((
                        session_id,
                        raw_ws,
                        scheme_start.saturating_add(consumed),
                        rest,
                    ))
                } else {
                    None
                }
            } else {
                None
            }
        };

        let Some((session_id, raw_ws, url_end, rest)) = parsed else {
            search_from = after_scheme_pos;
            continue;
        };

        let (match_end, has_close_paren) = if rest.starts_with(')') {
            (url_end.saturating_add(1), true)
        } else {
            (url_end, false)
        };

        let mut match_start = scheme_start;
        let mut has_open_markdown = false;
        if let Some(before) = text
            .get(last_index..scheme_start)
            .and_then(|s| s.strip_suffix("]("))
            && let Some(open_bracket_rel) = before.find('[')
            && before
                .get(open_bracket_rel.saturating_add(1)..)
                .is_some_and(|s| !s.contains(']'))
        {
            // Regex `\[[^\]]*\]\(` matches when there is no `]` between `[` and `](`.
            match_start = last_index.saturating_add(open_bracket_rel);
            has_open_markdown = true;
        }

        if has_open_markdown && !has_close_paren {
            search_from = match_end;
            continue;
        }

        let decoded_ws = percent_decode_str(raw_ws)
            .decode_utf8()
            .map(|cow| cow.into_owned())
            .unwrap_or_default();
        if decoded_ws != workspace_id {
            search_from = match_end;
            continue;
        }

        let prefix_slice = text.get(last_index..match_start).unwrap_or("");
        out.push_str(prefix_slice);
        out_utf16 = out_utf16.saturating_add(utf16_len(prefix_slice));
        mentions.push(TodayMention {
            start: out_utf16,
            kind: "session".to_string(),
            id: session_id.to_string(),
        });
        out.push(TODAY_MENTION_CHAR);
        out_utf16 = out_utf16.saturating_add(1);
        last_index = match_end;
        search_from = match_end;
    }

    if let Some(tail) = text.get(last_index..) {
        out.push_str(tail);
    }
    TodayRichText {
        text: out,
        mentions,
    }
}

/// Hydrates session links inside fragment trees when a fragment carries no explicit mentions.
pub fn hydrate_session_links_in_fragments(
    fragments: Vec<TodayFragment>,
    workspace_id: &str,
) -> Vec<TodayFragment> {
    fragments
        .into_iter()
        .map(|fragment| {
            // Code and table text is verbatim: links there never become mentions.
            let hydrated = if !fragment.mentions.is_empty() || fragment.block.is_some() {
                TodayRichText {
                    text: fragment.text,
                    mentions: fragment.mentions,
                }
            } else {
                parse_session_links_in_rich_text(&fragment.text, workspace_id)
            };
            TodayFragment {
                text: hydrated.text,
                mentions: hydrated.mentions,
                collapsed: fragment.collapsed,
                todo: fragment.todo,
                block: fragment.block,
                image: fragment.image,
                children: hydrate_session_links_in_fragments(fragment.children, workspace_id),
            }
        })
        .collect()
}

/// Pasted text → fragments (contract §5 `parseTodayPaste`): Markdown by
/// `looks_like_today_markdown`, else the plain line rule. A table fragment carries its
/// canonical GFM; inserting it builds the structure (§1).
pub fn parse_today_paste(input: &str) -> Vec<TodayFragment> {
    fn convert(parsed: TodayParsedFragment) -> TodayFragment {
        TodayFragment {
            text: parsed.text,
            mentions: Vec::new(),
            collapsed: None,
            todo: parsed.todo,
            block: parsed.block,
            image: None,
            children: parsed.children.into_iter().map(convert).collect(),
        }
    }
    lody_core::today::parse_today_paste(input)
        .into_iter()
        .map(convert)
        .collect()
}

/// Renders one rich text node into Markdown, expanding `session` and `member` mentions.
pub fn serialize_rich_text_to_markdown<FS, FM>(
    rich: &TodayRichText,
    workspace_id: &str,
    resolve_session_title: &FS,
    resolve_member_name: &FM,
) -> String
where
    FS: Fn(&str) -> Option<String>,
    FM: Fn(&str) -> Option<String>,
{
    let by_start: HashMap<usize, &TodayMention> =
        rich.mentions.iter().map(|m| (m.start, m)).collect();
    let mut out = String::new();
    let mut utf16_pos = 0usize;
    for ch in rich.text.chars() {
        let idx = utf16_pos;
        utf16_pos = utf16_pos.saturating_add(ch.len_utf16());
        if ch != TODAY_MENTION_CHAR {
            out.push(ch);
            continue;
        }
        let Some(mention) = by_start.get(&idx) else {
            continue;
        };
        if mention.kind == "session" {
            let raw_title =
                resolve_session_title(&mention.id).unwrap_or_else(|| mention.id.clone());
            let title = raw_title.replace(']', "\\]");
            out.push_str(&format!(
                "[@{title}](lody://session/{}?workspace={})",
                encode_uri_component(&mention.id),
                encode_uri_component(workspace_id)
            ));
        } else if mention.kind == "member" {
            let name = resolve_member_name(&mention.id).unwrap_or_else(|| mention.id.clone());
            out.push('@');
            out.push_str(&name);
        }
    }
    out
}

/// Serializes outline fragments into 2-space indented Markdown lists matching `runtime/today.ts`.
pub fn serialize_fragments_to_markdown<FS, FM>(
    fragments: &[TodayFragment],
    workspace_id: &str,
    resolve_session_title: &FS,
    resolve_member_name: &FM,
    depth: usize,
) -> String
where
    FS: Fn(&str) -> Option<String>,
    FM: Fn(&str) -> Option<String>,
{
    let mut lines: Vec<String> = Vec::new();
    fn walk<FS, FM>(
        items: &[TodayFragment],
        level: usize,
        workspace_id: &str,
        resolve_session_title: &FS,
        resolve_member_name: &FM,
        lines: &mut Vec<String>,
    ) where
        FS: Fn(&str) -> Option<String>,
        FM: Fn(&str) -> Option<String>,
    {
        let indent = "  ".repeat(level);
        for item in items {
            let prefix = match item.todo {
                Some(TodayTodoState::Done) => "- [x] ",
                Some(TodayTodoState::Todo) => "- [ ] ",
                None => "- ",
            };
            // Code and tables export as fences / GFM (contract §5).
            let body_lines: Vec<String> = if item.block.is_some() {
                today_node_markdown_lines(&item.text, item.block.as_ref(), None, None)
            } else {
                serialize_rich_text_to_markdown(
                    &item.to_rich(),
                    workspace_id,
                    resolve_session_title,
                    resolve_member_name,
                )
                .split('\n')
                .map(str::to_string)
                .collect()
            };
            if item.block.is_some() {
                // A block is written alone at the node's indent (§5), no bullet.
                lines.extend(body_lines.iter().map(|line| format!("{indent}{line}")));
            } else {
                let mut body_lines = body_lines.iter();
                let first = body_lines.next().map_or("", String::as_str);
                lines.push(format!("{indent}{prefix}{first}"));
                for extra in body_lines {
                    lines.push(format!("{indent}  {extra}"));
                }
            }
            if !item.children.is_empty() {
                walk(
                    &item.children,
                    level.saturating_add(1),
                    workspace_id,
                    resolve_session_title,
                    resolve_member_name,
                    lines,
                );
            }
        }
    }

    walk(
        fragments,
        depth,
        workspace_id,
        resolve_session_title,
        resolve_member_name,
        &mut lines,
    );
    lines.join("\n")
}
