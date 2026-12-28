use crate::text::non_empty_str;
use lody_app::{PortError, PortErrorKind, PortResult, WorkspaceId};
use lody_ports::{DataPlaneRoom, DataPlaneSyncPort, encode_uri_component};
use loro::{
    Container, ExpandType, LoroDoc, LoroMap, LoroText, LoroValue, StyleConfig, StyleConfigMap,
    TextDelta, ValueOrContainer,
};
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use url::Url;

pub(super) const TODAY_MENTION_CHAR: char = '\u{FFFC}';
const TODAY_MENTION_STR: &str = "\u{FFFC}";
const TODAY_MENTION_MARK: &str = "mention";
const STATUS_VIEW_SETTLE_INACTIVITY_MS: f64 = 7.0 * 24.0 * 60.0 * 60.0 * 1000.0;
const SESSION_LINK_SCHEMES: &[&str] = &["lody", "ai.lody.stable", "ai.lody.nightly", "lody-oss"];

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct TodayMentionTarget {
    pub(super) kind: String,
    pub(super) id: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct TodayMention {
    /// UTF-16 code unit offset of the `U+FFFC` placeholder in `text`.
    pub(super) start: usize,
    pub(super) kind: String,
    pub(super) id: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(super) struct TodayRichText {
    pub(super) text: String,
    pub(super) mentions: Vec<TodayMention>,
}

fn map_loro_err(err: loro::LoroError) -> PortError {
    PortError::from_source(PortErrorKind::Internal, "today loro operation failed", err)
}

fn utf16_len(s: &str) -> usize {
    s.encode_utf16().count()
}

fn utf16_offset_to_byte_index(s: &str, target_utf16: usize) -> usize {
    let mut utf16_pos = 0usize;
    for (byte_idx, ch) in s.char_indices() {
        if utf16_pos >= target_utf16 {
            return byte_idx;
        }
        utf16_pos = utf16_pos.saturating_add(ch.len_utf16());
    }
    s.len()
}

fn utf16_to_unicode_pos(s: &str, target_utf16: usize) -> usize {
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

fn utf16_char_at(s: &str, pos_utf16: usize) -> Option<char> {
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

fn utf16_slice(s: &str, start_utf16: usize, end_utf16: usize) -> String {
    if start_utf16 >= end_utf16 {
        return String::new();
    }
    let start_byte = utf16_offset_to_byte_index(s, start_utf16);
    let end_byte = utf16_offset_to_byte_index(s, end_utf16);
    if start_byte >= end_byte {
        return String::new();
    }
    s[start_byte..end_byte].to_string()
}

/// Configures the `mention` mark with `expand: none` so adjacent typing never inherits it.
pub(super) fn configure_today_text_styles(doc: &LoroDoc) {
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

pub(super) fn read_today_text(text: &LoroText) -> TodayRichText {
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

pub(super) fn read_node_rich_text(meta: &LoroMap) -> TodayRichText {
    match meta.get("text") {
        Some(ValueOrContainer::Container(Container::Text(text))) => read_today_text(&text),
        Some(ValueOrContainer::Value(LoroValue::String(s))) => TodayRichText {
            text: s.to_string(),
            mentions: Vec::new(),
        },
        _ => TodayRichText::default(),
    }
}

fn slice_today_rich(rich: &TodayRichText, start: usize, end: usize) -> TodayRichText {
    let total_utf16 = utf16_len(&rich.text);
    let clamped_end = end.min(total_utf16);
    if start >= clamped_end {
        return TodayRichText::default();
    }
    let sliced_text = utf16_slice(&rich.text, start, clamped_end);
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

fn diff_minimal_rich_text(
    old_rich: &TodayRichText,
    next_rich: &TodayRichText,
) -> Option<(usize, usize, usize)> {
    let old_units = to_rich_units(old_rich);
    let new_units = to_rich_units(next_rich);
    let old_len = old_units.len();
    let new_len = new_units.len();
    let min_len = old_len.min(new_len);

    let mut prefix = 0usize;
    while prefix < min_len && old_units[prefix] == new_units[prefix] {
        prefix = prefix.saturating_add(1);
    }

    let mut suffix = 0usize;
    while suffix < min_len.saturating_sub(prefix)
        && old_units[old_len - 1 - suffix] == new_units[new_len - 1 - suffix]
    {
        suffix = suffix.saturating_add(1);
    }

    if prefix > 0
        && let (Some(RichUnit::Char(prev_c)), Some(RichUnit::Char(_))) =
            (old_units.get(prefix - 1), old_units.get(prefix))
        && (0xD800..=0xDBFF).contains(prev_c)
    {
        prefix = prefix.saturating_sub(1);
    }
    if suffix > 0
        && let (Some(RichUnit::Char(prev_c)), Some(RichUnit::Char(_))) = (
            old_units.get(old_len.saturating_sub(suffix + 1)),
            old_units.get(old_len.saturating_sub(suffix)),
        )
        && (0xD800..=0xDBFF).contains(prev_c)
    {
        suffix = suffix.saturating_sub(1);
    }

    let delete_count = old_len.saturating_sub(prefix).saturating_sub(suffix);
    let insert_end = new_len.saturating_sub(suffix);
    if delete_count == 0 && insert_end <= prefix {
        return None;
    }
    Some((prefix, delete_count, insert_end))
}

fn insert_today_rich_at_unicode(
    text: &LoroText,
    at_unicode: usize,
    rich: &TodayRichText,
) -> PortResult<()> {
    if rich.text.is_empty() {
        return Ok(());
    }
    let mut by_start: HashMap<usize, &TodayMention> = HashMap::new();
    for mention in &rich.mentions {
        if utf16_char_at(&rich.text, mention.start) == Some(TODAY_MENTION_CHAR) {
            by_start.insert(mention.start, mention);
        }
    }
    let mut delta: Vec<TextDelta> = Vec::new();
    if at_unicode > 0 {
        delta.push(TextDelta::Retain {
            retain: at_unicode,
            attributes: None,
        });
    }

    let mut run = String::new();
    let mut utf16_pos = 0usize;
    for ch in rich.text.chars() {
        let mention = if ch == TODAY_MENTION_CHAR {
            by_start.get(&utf16_pos).copied()
        } else {
            None
        };
        utf16_pos = utf16_pos.saturating_add(ch.len_utf16());
        match mention {
            Some(m) if !m.kind.is_empty() && !m.id.is_empty() => {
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

    text.apply_delta(&delta).map_err(map_loro_err)
}

pub(super) fn write_node_rich_text(meta: &LoroMap, next: &TodayRichText) -> PortResult<()> {
    let text_container = match meta.get("text") {
        Some(ValueOrContainer::Container(Container::Text(existing))) => existing,
        _ => meta
            .insert_container("text", LoroText::new())
            .map_err(map_loro_err)?,
    };
    let old_rich = read_today_text(&text_container);
    let Some((prefix_utf16, delete_utf16, insert_end_utf16)) =
        diff_minimal_rich_text(&old_rich, next)
    else {
        return Ok(());
    };
    let prefix_unicode = utf16_to_unicode_pos(&old_rich.text, prefix_utf16);
    if delete_utf16 > 0 {
        let delete_end_unicode = utf16_to_unicode_pos(&old_rich.text, prefix_utf16 + delete_utf16);
        let delete_unicode = delete_end_unicode.saturating_sub(prefix_unicode);
        if delete_unicode > 0 {
            text_container
                .delete(prefix_unicode, delete_unicode)
                .map_err(map_loro_err)?;
        }
    }
    if insert_end_utf16 > prefix_utf16 {
        let inserted = slice_today_rich(next, prefix_utf16, insert_end_utf16);
        insert_today_rich_at_unicode(&text_container, prefix_unicode, &inserted)?;
    }
    Ok(())
}

fn is_link_id(s: &str) -> bool {
    !s.is_empty()
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn is_encoded_segment(s: &str) -> bool {
    !s.is_empty()
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'~' | b'%' | b'-'))
}

fn percent_decode_segment(raw: &str) -> Option<String> {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut idx = 0usize;
    while idx < bytes.len() {
        if bytes[idx] == b'%' {
            if idx + 2 >= bytes.len() {
                return None;
            }
            let hi = (bytes[idx + 1] as char).to_digit(16)?;
            let lo = (bytes[idx + 2] as char).to_digit(16)?;
            out.push(((hi << 4) | lo) as u8);
            idx += 3;
        } else {
            out.push(bytes[idx]);
            idx += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// Parses a Lody session link matching `parseSessionLink` in `packages/shared/src/session-link.ts`.
fn parse_session_link(raw: &str) -> Option<(String, Option<String>)> {
    if raw.len() > 8192
        || raw
            .chars()
            .any(|c| c.is_whitespace() || c == '\\' || c == '%')
    {
        return None;
    }
    if let Some(rest) = raw.strip_prefix("session://") {
        let sid = rest.strip_suffix('/').unwrap_or(rest);
        if is_link_id(sid) {
            return Some((sid.to_string(), None));
        }
        return None;
    }
    let (scheme, after_scheme) = raw.split_once("://")?;
    if scheme.is_empty()
        || !scheme
            .bytes()
            .all(|b| b.is_ascii_alphabetic() || b == b'.' || b == b'-')
    {
        return None;
    }
    let after_host = after_scheme.strip_prefix("session/")?;
    let (session_part, query_part) = match after_host.split_once('?') {
        Some((s, q)) => {
            if q.contains('#') {
                return None;
            }
            (s, Some(q))
        }
        None => (after_host, None),
    };
    if !is_link_id(session_part) {
        return None;
    }
    let parsed = Url::parse(raw).ok()?;
    if !SESSION_LINK_SCHEMES.contains(&parsed.scheme())
        || parsed.host_str() != Some("session")
        || parsed.port().is_some()
        || !parsed.username().is_empty()
        || parsed.password().is_some()
    {
        return None;
    }
    let mut workspace: Option<String> = None;
    let mut tab: Option<String> = None;
    if query_part.is_some() {
        for (k, v) in parsed.query_pairs() {
            let val = v.into_owned();
            if !is_link_id(&val) {
                return None;
            }
            match k.as_ref() {
                "workspace" => {
                    if workspace.is_some() {
                        return None;
                    }
                    workspace = Some(val);
                }
                "tab" => {
                    if tab.is_some() {
                        return None;
                    }
                    tab = Some(val);
                }
                _ => return None,
            }
        }
    }
    Some((tab.unwrap_or_else(|| session_part.to_string()), workspace))
}

/// Hydrates one URL into a [`TodayMentionTarget`], matching `createTodayMentionHydrator`.
fn hydrate_mention_url(raw_url: &str, workspace_id: &str) -> Option<TodayMentionTarget> {
    if let Some((session_id, link_ws)) = parse_session_link(raw_url) {
        if link_ws.as_deref().is_some_and(|w| w != workspace_id) {
            return None;
        }
        return Some(TodayMentionTarget {
            kind: "session".to_string(),
            id: session_id,
        });
    }
    if let Some(encoded) = raw_url.strip_prefix("lody://member/") {
        if !is_encoded_segment(encoded) {
            return None;
        }
        let id = percent_decode_segment(encoded)?;
        if !id.is_empty() && encode_uri_component(&id) == encoded {
            return Some(TodayMentionTarget {
                kind: "member".to_string(),
                id,
            });
        }
        return None;
    }
    if let Some(rest) = raw_url.strip_prefix("lody://mention/") {
        let (raw_kind, raw_id) = rest.split_once('/')?;
        if !is_encoded_segment(raw_kind) || !is_encoded_segment(raw_id) {
            return None;
        }
        let kind = percent_decode_segment(raw_kind)?;
        let id = percent_decode_segment(raw_id)?;
        if !kind.is_empty() && !id.is_empty() {
            return Some(TodayMentionTarget { kind, id });
        }
    }
    None
}

/// Tries to match `[label](url)` starting at `start` in `source` (no unescaped `]` or `\n` in label).
/// Returns `(url_slice, match_end_byte)` on match.
fn match_markdown_link(source: &str, start: usize) -> Option<(&str, usize)> {
    let bytes = source.as_bytes();
    if bytes.get(start) != Some(&b'[') {
        return None;
    }
    let mut i = start + 1;
    while i < bytes.len() {
        match bytes[i] {
            b'\n' => return None,
            b'\\' => {
                if i + 1 >= bytes.len() || bytes[i + 1] == b'\n' {
                    return None;
                }
                // Advance past the escaped character (UTF-8 aware).
                let next_ch_len = source[i + 1..].chars().next().map_or(1, char::len_utf8);
                i += 1 + next_ch_len;
            }
            b']' => break,
            _ => {
                let ch_len = source[i..].chars().next().map_or(1, char::len_utf8);
                i += ch_len;
            }
        }
    }
    if bytes.get(i) != Some(&b']') || bytes.get(i + 1) != Some(&b'(') {
        return None;
    }
    let url_start = i + 2;
    let mut j = url_start;
    while j < bytes.len() {
        let ch = source[j..].chars().next()?;
        if ch == ')' {
            break;
        }
        if ch.is_whitespace() {
            return None;
        }
        j += ch.len_utf8();
    }
    if j == url_start || bytes.get(j) != Some(&b')') {
        return None;
    }
    Some((&source[url_start..j], j + 1))
}

/// Tries to match a bare URL `[a-zA-Z][a-zA-Z.+-]*://[^\s)\]]+` starting at `start`.
/// Returns `(trimmed_url_slice, raw_match_end_byte)` on match.
fn match_bare_url(source: &str, start: usize) -> Option<(&str, usize)> {
    let bytes = source.as_bytes();
    if !bytes.get(start).is_some_and(u8::is_ascii_alphabetic) {
        return None;
    }
    let mut i = start + 1;
    while i < bytes.len() {
        let b = bytes[i];
        if b.is_ascii_alphabetic() || matches!(b, b'.' | b'+' | b'-') {
            i += 1;
        } else {
            break;
        }
    }
    if !source[i..].starts_with("://") {
        return None;
    }
    let body_start = i + 3;
    let mut j = body_start;
    while j < bytes.len() {
        let ch = source[j..].chars().next()?;
        if ch.is_whitespace() || ch == ')' || ch == ']' {
            break;
        }
        j += ch.len_utf8();
    }
    if j == body_start {
        return None;
    }
    let raw = &source[start..j];
    let trimmed = raw.trim_end_matches(['.', ',', ';', ':', '!', '?', '\'', '"']);
    Some((trimmed, j))
}

fn hydrate_line_mentions(line: &str, workspace_id: &str) -> TodayRichText {
    let source = line.replace(TODAY_MENTION_CHAR, "");
    let mut text = String::new();
    let mut out_utf16 = 0usize;
    let mut mentions = Vec::new();
    let mut cursor = 0usize;
    let mut idx = 0usize;

    while idx < source.len() {
        let bytes = source.as_bytes();
        if bytes[idx] == b'['
            && let Some((url, match_end)) = match_markdown_link(&source, idx)
        {
            if let Some(target) = hydrate_mention_url(url, workspace_id) {
                let prefix = &source[cursor..idx];
                text.push_str(prefix);
                out_utf16 = out_utf16.saturating_add(utf16_len(prefix));
                mentions.push(TodayMention {
                    start: out_utf16,
                    kind: target.kind,
                    id: target.id,
                });
                text.push(TODAY_MENTION_CHAR);
                out_utf16 = out_utf16.saturating_add(1);
                cursor = match_end;
            }
            idx = match_end;
            continue;
        }
        if bytes[idx].is_ascii_alphabetic()
            && let Some((trimmed_url, raw_end)) = match_bare_url(&source, idx)
        {
            if let Some(target) = hydrate_mention_url(trimmed_url, workspace_id) {
                let prefix = &source[cursor..idx];
                text.push_str(prefix);
                out_utf16 = out_utf16.saturating_add(utf16_len(prefix));
                mentions.push(TodayMention {
                    start: out_utf16,
                    kind: target.kind,
                    id: target.id,
                });
                text.push(TODAY_MENTION_CHAR);
                out_utf16 = out_utf16.saturating_add(1);
                cursor = idx + trimmed_url.len();
            }
            idx = raw_end;
            continue;
        }
        let ch_len = source[idx..].chars().next().map_or(1, char::len_utf8);
        idx += ch_len;
    }

    text.push_str(&source[cursor..]);
    TodayRichText { text, mentions }
}

fn parse_fence_token(line: &str) -> Option<(char, usize)> {
    let trimmed_start = line.trim_start_matches([' ', '\t']);
    let first = trimmed_start.chars().next()?;
    if first != '`' && first != '~' {
        return None;
    }
    let count = trimmed_start.chars().take_while(|&c| c == first).count();
    if count >= 3 {
        Some((first, count))
    } else {
        None
    }
}

/// Hydrates `lody://` session/member/generic mentions while leaving fenced code blocks untouched.
/// Matches `hydrateTodayText` in `packages/shared/src/today-outline-ops.ts`.
pub(super) fn hydrate_today_text(input: &str, workspace_id: &str) -> TodayRichText {
    let normalized = input.replace("\r\n", "\n").replace('\r', "\n");
    let mut out = String::new();
    let mut out_utf16 = 0usize;
    let mut mentions = Vec::new();
    let mut active_fence: Option<(char, usize)> = None;

    for (index, line) in normalized.split('\n').enumerate() {
        if index > 0 {
            out.push('\n');
            out_utf16 = out_utf16.saturating_add(1);
        }
        if let Some((fence_ch, fence_len)) = parse_fence_token(line) {
            match active_fence {
                None => {
                    active_fence = Some((fence_ch, fence_len));
                    let cleaned = line.replace(TODAY_MENTION_CHAR, "");
                    out_utf16 = out_utf16.saturating_add(utf16_len(&cleaned));
                    out.push_str(&cleaned);
                    continue;
                }
                Some((open_ch, open_len))
                    if open_ch == fence_ch
                        && fence_len >= open_len
                        && line.trim().len() == fence_len
                        && line.trim().chars().all(|c| c == fence_ch) =>
                {
                    active_fence = None;
                    let cleaned = line.replace(TODAY_MENTION_CHAR, "");
                    out_utf16 = out_utf16.saturating_add(utf16_len(&cleaned));
                    out.push_str(&cleaned);
                    continue;
                }
                _ => {}
            }
        }
        if active_fence.is_some() {
            let cleaned = line.replace(TODAY_MENTION_CHAR, "");
            out_utf16 = out_utf16.saturating_add(utf16_len(&cleaned));
            out.push_str(&cleaned);
            continue;
        }
        let hydrated = hydrate_line_mentions(line, workspace_id);
        let offset = out_utf16;
        out.push_str(&hydrated.text);
        out_utf16 = out_utf16.saturating_add(utf16_len(&hydrated.text));
        for mut mention in hydrated.mentions {
            mention.start = offset.saturating_add(mention.start);
            mentions.push(mention);
        }
    }

    TodayRichText {
        text: out,
        mentions,
    }
}

fn mention_multiset(mentions: &[TodayMention]) -> BTreeMap<String, usize> {
    let mut counts = BTreeMap::new();
    for mention in mentions {
        if mention.kind.is_empty() {
            continue;
        }
        let key = format!("{}:{}", mention.kind, mention.id);
        *counts.entry(key).or_insert(0) += 1;
    }
    counts
}

/// Rejects edits that would drop any existing mention unless `allow_drop_mentions` is true.
pub(super) fn check_mentions_preserved(
    existing: &[TodayMention],
    next: &[TodayMention],
    allow_drop_mentions: bool,
) -> PortResult<()> {
    if allow_drop_mentions || existing.is_empty() {
        return Ok(());
    }
    let before = mention_multiset(existing);
    let after = mention_multiset(next);
    let mut missing = Vec::new();
    for (key, count) in before {
        if after.get(&key).copied().unwrap_or(0) < count {
            missing.push(key);
        }
    }
    if !missing.is_empty() {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!(
                "Edit would drop existing mention(s): {}. Include their lody:// link(s) or pass allowDropMentions: true.",
                missing.join(", ")
            ),
        ));
    }
    Ok(())
}

#[derive(Debug, Clone, Default)]
struct TodaySessionMeta {
    title: Option<String>,
    user_id: Option<String>,
    is_archived: bool,
    last_message_at: Option<f64>,
    /// Tri-state: `None` = absent (legacy fallback to `last_message_at`),
    /// `Some(None)` = explicit `null` (quiet), `Some(Some(ms))` = finite timestamp.
    unread_message_at: Option<Option<f64>>,
    last_read_at: Option<f64>,
    snoozed_until: Option<f64>,
    settled_at: Option<f64>,
    focus_restored_at: Option<f64>,
    opened_by_session_id: Option<String>,
    import_fence_workspace_id: Option<String>,
}

fn finite_f64(val: Option<&Value>) -> Option<f64> {
    val.and_then(Value::as_f64).filter(|v| v.is_finite())
}

fn expired_snooze_timestamp(snoozed_until: Option<f64>, now_ms: f64) -> Option<f64> {
    let until = snoozed_until.filter(|v| v.is_finite())?;
    (until <= now_ms).then_some(until)
}

fn status_view_activity_at(
    activity_at: Option<f64>,
    snoozed_until: Option<f64>,
    now_ms: f64,
) -> f64 {
    let a = activity_at.filter(|v| v.is_finite()).unwrap_or(0.0);
    let b = expired_snooze_timestamp(snoozed_until, now_ms).unwrap_or(0.0);
    a.max(b)
}

fn derive_persistent_session_status(meta: &TodaySessionMeta, now_ms: f64) -> Option<&'static str> {
    if meta.is_archived {
        return Some("archived");
    }
    if let Some(until) = meta.snoozed_until.filter(|v| v.is_finite())
        && until > now_ms
    {
        return Some("later");
    }
    let effective_message_ms =
        status_view_activity_at(meta.last_message_at, meta.snoozed_until, now_ms);
    if let Some(settled_at) = meta.settled_at.filter(|v| v.is_finite())
        && settled_at > 0.0
        && effective_message_ms <= settled_at
    {
        return Some("done");
    }
    let effective_activity_ms = effective_message_ms.max(
        meta.focus_restored_at
            .filter(|v| v.is_finite())
            .unwrap_or(0.0),
    );
    if effective_activity_ms > 0.0
        && now_ms - effective_activity_ms >= STATUS_VIEW_SETTLE_INACTIVITY_MS
    {
        return Some("done");
    }
    if meta.opened_by_session_id.is_none() {
        let message = match meta.unread_message_at {
            Some(None) => None,
            Some(Some(ms)) if ms.is_finite() => Some(ms),
            _ => meta.last_message_at.filter(|v| v.is_finite()),
        };
        let woken = expired_snooze_timestamp(meta.snoozed_until, now_ms);
        let effective = match (message, woken) {
            (Some(m), Some(w)) => Some(m.max(w)),
            (Some(m), None) => Some(m),
            (None, Some(w)) => Some(w),
            (None, None) => None,
        };
        if let Some(eff) = effective {
            let unread = match meta.last_read_at.filter(|v| v.is_finite()) {
                None => true,
                Some(read) => eff > read,
            };
            if unread {
                return Some("unread");
            }
        }
    }
    None
}

fn escape_markdown_label(label: &str) -> String {
    let mut out = String::with_capacity(label.len());
    for ch in label.chars() {
        if matches!(ch, '[' | ']' | '\\') {
            out.push('\\');
        }
        out.push(ch);
    }
    out
}

pub(super) struct TodayMentionResolver {
    workspace_id: String,
    requester_user_id: String,
    now_ms: f64,
    sessions_by_id: HashMap<String, TodaySessionMeta>,
}

impl TodayMentionResolver {
    pub(super) fn load(
        dp: &dyn DataPlaneSyncPort,
        workspace_id: &WorkspaceId,
        requester_user_id: &str,
        now_ms: i64,
    ) -> PortResult<Self> {
        let existence_rows = dp.flock_scan_prefix(workspace_id, &DataPlaneRoom::Meta, &["e"])?;
        let mut active_rooms = BTreeSet::new();
        for (key, val) in existence_rows {
            if key.len() == 2 && key[1].starts_with("session-") && val.as_bool() == Some(true) {
                active_rooms.insert(key[1].clone());
            }
        }

        let mut grouped: HashMap<String, Map<String, Value>> = HashMap::new();
        let mut import_fence_ws: HashMap<String, String> = HashMap::new();
        if !active_rooms.is_empty() {
            let meta_rows = dp.flock_scan_prefix(workspace_id, &DataPlaneRoom::Meta, &["m"])?;
            for (key, val) in meta_rows {
                if key.len() < 2 || !active_rooms.contains(&key[1]) {
                    continue;
                }
                let fields = grouped.entry(key[1].clone()).or_default();
                if key.len() == 2
                    && let Some(obj) = val.as_object()
                {
                    for (k, v) in obj {
                        fields.insert(k.clone(), v.clone());
                    }
                } else if key.len() == 3 {
                    fields.insert(key[2].clone(), val);
                } else if key.len() == 4
                    && key[2] == "importFence"
                    && key[3] == "workspaceId"
                    && let Some(ws) = val.as_str().map(str::trim).filter(|s| !s.is_empty())
                {
                    import_fence_ws.insert(key[1].clone(), ws.to_string());
                }
            }
        }

        let mut sessions_by_id = HashMap::new();
        for room_id in active_rooms {
            let fields = grouped.remove(&room_id).unwrap_or_default();
            if fields.get("deletedAt").is_some_and(|v| !v.is_null()) {
                continue;
            }
            let Some(fallback_id) = room_id.strip_prefix("session-") else {
                continue;
            };
            let id = non_empty_str(fields.get("id"))
                .unwrap_or(fallback_id)
                .to_owned();
            let fence_ws = import_fence_ws.remove(&room_id).or_else(|| {
                fields
                    .get("importFence")
                    .and_then(Value::as_object)
                    .and_then(|obj| non_empty_str(obj.get("workspaceId")))
                    .map(ToOwned::to_owned)
            });
            let unread_message_at = match fields.get("unreadMessageAt") {
                None => None,
                Some(Value::Null) => Some(None),
                Some(v) => Some(finite_f64(Some(v))),
            };
            let meta = TodaySessionMeta {
                title: non_empty_str(fields.get("title")).map(ToOwned::to_owned),
                user_id: non_empty_str(fields.get("userId")).map(ToOwned::to_owned),
                is_archived: fields
                    .get("isArchived")
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
                last_message_at: finite_f64(fields.get("lastMessageAt")),
                unread_message_at,
                last_read_at: finite_f64(fields.get("lastReadAt")),
                snoozed_until: finite_f64(fields.get("snoozedUntil")),
                settled_at: finite_f64(fields.get("settledAt")),
                focus_restored_at: finite_f64(fields.get("focusRestoredAt")),
                opened_by_session_id: non_empty_str(fields.get("openedBySessionId"))
                    .map(ToOwned::to_owned),
                import_fence_workspace_id: fence_ws,
            };
            sessions_by_id.insert(id, meta);
        }

        Ok(Self {
            workspace_id: workspace_id.0.clone(),
            requester_user_id: requester_user_id.to_string(),
            now_ms: now_ms as f64,
            sessions_by_id,
        })
    }

    fn is_session_visible(&self, meta: &TodaySessionMeta) -> bool {
        if self.requester_user_id.is_empty() {
            return false;
        }
        if !self.workspace_id.is_empty()
            && meta.import_fence_workspace_id.as_deref() == Some(self.workspace_id.as_str())
        {
            return true;
        }
        meta.user_id.as_deref() == Some(self.requester_user_id.as_str())
    }

    fn build_session_link(&self, session_id: &str) -> String {
        format!(
            "lody://session/{}?workspace={}",
            encode_uri_component(session_id),
            encode_uri_component(&self.workspace_id)
        )
    }

    pub(super) fn resolve_mention(&self, mention: &TodayMention) -> Value {
        if mention.kind == "session" {
            let link = self.build_session_link(&mention.id);
            let Some(meta) = self.sessions_by_id.get(&mention.id) else {
                return json!({
                    "kind": "session",
                    "id": mention.id,
                    "accessible": false,
                    "link": link,
                });
            };
            if !self.is_session_visible(meta) {
                return json!({
                    "kind": "session",
                    "id": mention.id,
                    "accessible": false,
                    "link": link,
                });
            }
            let title = meta
                .title
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(&mention.id);
            let mut obj = Map::new();
            obj.insert("kind".into(), json!("session"));
            obj.insert("id".into(), json!(mention.id));
            obj.insert("accessible".into(), json!(true));
            obj.insert("title".into(), json!(title));
            if let Some(status) = derive_persistent_session_status(meta, self.now_ms) {
                obj.insert("status".into(), json!(status));
            }
            obj.insert("link".into(), json!(link));
            return Value::Object(obj);
        }
        if mention.kind == "member" {
            return json!({
                "kind": "member",
                "id": mention.id,
                "link": format!("lody://member/{}", encode_uri_component(&mention.id)),
            });
        }
        json!({
            "kind": "unsupported",
            "mentionKind": mention.kind,
            "id": mention.id,
            "link": format!(
                "lody://mention/{}/{}",
                encode_uri_component(&mention.kind),
                encode_uri_component(&mention.id)
            ),
        })
    }

    pub(super) fn format_mention(&self, mention: &TodayMention) -> String {
        if mention.kind == "session" {
            let link = self.build_session_link(&mention.id);
            let Some(meta) = self.sessions_by_id.get(&mention.id) else {
                return format!("[Unavailable session]({link})");
            };
            if !self.is_session_visible(meta) {
                return format!("[Unavailable session]({link})");
            }
            let title = meta
                .title
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(&mention.id);
            let base = format!("[@{}]({link})", escape_markdown_label(title));
            return match derive_persistent_session_status(meta, self.now_ms) {
                Some(status) => format!("{base} ({status})"),
                None => base,
            };
        }
        if mention.kind == "member" {
            return format!(
                "[@{}](lody://member/{})",
                escape_markdown_label(&mention.id),
                encode_uri_component(&mention.id)
            );
        }
        format!(
            "[Unsupported reference](lody://mention/{}/{})",
            encode_uri_component(&mention.kind),
            encode_uri_component(&mention.id)
        )
    }

    pub(super) fn render_rich_text(&self, rich: &TodayRichText) -> String {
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
            if let Some(mention) = by_start.get(&idx)
                && !mention.kind.is_empty()
            {
                out.push_str(&self.format_mention(mention));
            }
        }
        out
    }

    pub(super) fn resolve_mentions(&self, mentions: &[TodayMention]) -> Vec<Value> {
        mentions
            .iter()
            .filter(|m| !m.kind.is_empty())
            .map(|m| self.resolve_mention(m))
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hydrates_session_member_generic_links_and_skips_fences_and_other_workspaces() {
        let input = concat!(
            "Pair with [@Alice](lody://member/local%3Aalice) on ",
            "lody://session/ses_1?workspace=ws1, ",
            "[Tab](lody://session/ses_root?workspace=ws1&tab=ses_tab), ",
            "session://ses_legacy. ",
            "Ignore lody://session/ses_other?workspace=ws2 and ",
            "lody://member/local:bad.\n",
            "```\n",
            "lody://session/ses_in_fence?workspace=ws1\n",
            "```\n",
            "After [ref](lody://mention/pr/42)!"
        );
        let rich = hydrate_today_text(input, "ws1");
        let pairs: Vec<(&str, &str)> = rich
            .mentions
            .iter()
            .map(|m| (m.kind.as_str(), m.id.as_str()))
            .collect();
        assert_eq!(
            pairs,
            vec![
                ("member", "local:alice"),
                ("session", "ses_1"),
                ("session", "ses_tab"),
                ("session", "ses_legacy"),
                ("pr", "42"),
            ]
        );
        assert!(rich.text.contains("lody://session/ses_other?workspace=ws2"));
        assert!(rich.text.contains("lody://member/local:bad"));
        assert!(
            rich.text
                .contains("lody://session/ses_in_fence?workspace=ws1")
        );
        // Trailing punctuation preserved outside bare URLs.
        assert!(rich.text.contains("\u{FFFC}, "));
        assert!(rich.text.contains("\u{FFFC}. "));
    }

    #[test]
    fn check_mentions_preserved_uses_multiset_equality() {
        let existing = vec![
            TodayMention {
                start: 0,
                kind: "session".into(),
                id: "s1".into(),
            },
            TodayMention {
                start: 2,
                kind: "member".into(),
                id: "u1".into(),
            },
        ];
        // Reordered but same multiset -> ok.
        let reordered = vec![
            TodayMention {
                start: 0,
                kind: "member".into(),
                id: "u1".into(),
            },
            TodayMention {
                start: 5,
                kind: "session".into(),
                id: "s1".into(),
            },
        ];
        assert!(check_mentions_preserved(&existing, &reordered, false).is_ok());

        // Swapping s1 -> s2 must be rejected even though total count is 2.
        let swapped = vec![
            TodayMention {
                start: 0,
                kind: "session".into(),
                id: "s2".into(),
            },
            TodayMention {
                start: 2,
                kind: "member".into(),
                id: "u1".into(),
            },
        ];
        assert_eq!(
            check_mentions_preserved(&existing, &swapped, false)
                .unwrap_err()
                .kind,
            PortErrorKind::InvalidInput
        );
        assert!(check_mentions_preserved(&existing, &swapped, true).is_ok());
    }

    #[test]
    fn loro_rich_text_roundtrips_marks_with_non_ascii_and_minimal_diff() {
        let doc = LoroDoc::new();
        configure_today_text_styles(&doc);
        let map = doc.get_map("node");
        let rich = hydrate_today_text(
            "🚀 Review lody://session/s1?workspace=ws1 with lody://member/u_1",
            "ws1",
        );
        write_node_rich_text(&map, &rich).unwrap();
        let read_back = read_node_rich_text(&map);
        assert_eq!(read_back, rich);

        // Minimal diff edit preserving both mentions.
        let updated = hydrate_today_text(
            "🚀 Done reviewing lody://session/s1?workspace=ws1 with lody://member/u_1!",
            "ws1",
        );
        write_node_rich_text(&map, &updated).unwrap();
        let read_back_2 = read_node_rich_text(&map);
        assert_eq!(read_back_2, updated);
    }
}
