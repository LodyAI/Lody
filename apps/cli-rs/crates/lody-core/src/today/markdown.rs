//! Markdown import and export for Today (contract §5). Must produce the same
//! fragments as `packages/shared/src/today-markdown.ts` for every fixture in
//! `packages/shared/tests/fixtures/today-markdown`.

use super::rich_node::{TodayImageRef, TodayNodeBlock, TodayTodoState, normalize_today_code_lang};
use super::table::{is_today_table_start, parse_today_table, serialize_today_table};
use fancy_regex::{Captures, Regex};
use serde::{Deserialize, Serialize};
use std::sync::LazyLock;

const MENTION_CHAR: char = '\u{FFFC}';

/// One parsed outline node; serializes like the TS `TodayFragment` (no mentions).
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct TodayParsedFragment {
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub todo: Option<TodayTodoState>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub block: Option<TodayNodeBlock>,
    #[serde(default)]
    pub children: Vec<TodayParsedFragment>,
}

fn regex(pattern: &str) -> Regex {
    Regex::new(pattern).expect("static regex")
}

static FENCE: LazyLock<Regex> = LazyLock::new(|| regex(r"^(\s*)(`{3,}|~{3,})\s*([^`]*)$"));
static ATX_HEADING: LazyLock<Regex> =
    LazyLock::new(|| regex(r"^ {0,3}(#{1,6})(?:\s+(.*?))?\s*#*\s*$"));
static SETEXT_UNDERLINE: LazyLock<Regex> = LazyLock::new(|| regex(r"^ {0,3}(=+|-+)\s*$"));
static RULE: LazyLock<Regex> =
    LazyLock::new(|| regex(r"^ {0,3}(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})$"));
static LIST_ITEM: LazyLock<Regex> =
    LazyLock::new(|| regex(r"^(\s*)(?:[-*+•]|[0-9]{1,9}[.)])\s+(.*)$"));
static TASK: LazyLock<Regex> = LazyLock::new(|| regex(r"^\[([ xX])\]\s+"));
static QUOTE: LazyLock<Regex> = LazyLock::new(|| regex(r"^(\s*)>\s?"));
static MATH_FENCE: LazyLock<Regex> = LazyLock::new(|| regex(r"^(\s*)\$\$\s*$"));
static DETECT_HEADING: LazyLock<Regex> = LazyLock::new(|| regex(r"^ {0,3}#{1,6}[ \t]+\S"));
static DETECT_QUOTE: LazyLock<Regex> = LazyLock::new(|| regex(r"^\s*>"));
static FENCE_CLOSE: LazyLock<Regex> = LazyLock::new(|| regex(r"^[`~]+$"));

static INLINE_IMAGE: LazyLock<Regex> =
    LazyLock::new(|| regex(r#"!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)"#));
static INLINE_LINK: LazyLock<Regex> =
    LazyLock::new(|| regex(r#"\[([^\]]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)"#));
static INLINE_CODE: LazyLock<Regex> = LazyLock::new(|| regex(r"`([^`]+)`"));
static INLINE_STRONG: LazyLock<Regex> = LazyLock::new(|| regex(r"(\*\*|__)(?=\S)(.+?)(?<=\S)\1"));
static INLINE_STRIKE: LazyLock<Regex> = LazyLock::new(|| regex(r"~~(?=\S)(.+?)(?<=\S)~~"));
static INLINE_EM_STAR: LazyLock<Regex> =
    LazyLock::new(|| regex(r"(^|[^A-Za-z0-9_*])\*(?=\S)([^*]+?)(?<=\S)\*(?![A-Za-z0-9_*])"));
static INLINE_EM_UNDERSCORE: LazyLock<Regex> =
    LazyLock::new(|| regex(r"(^|[^A-Za-z0-9_])_(?=\S)([^_]+?)(?<=\S)_(?![A-Za-z0-9_])"));
static INLINE_ESCAPE: LazyLock<Regex> = LazyLock::new(|| regex(r"\\([\\`*_{}\[\]()#+\-.!|>~])"));

fn matches(pattern: &Regex, text: &str) -> bool {
    pattern.is_match(text).unwrap_or(false)
}

fn captures<'t>(pattern: &Regex, text: &'t str) -> Option<Captures<'t>> {
    pattern.captures(text).ok().flatten()
}

fn group<'t>(caps: &Captures<'t>, index: usize) -> &'t str {
    caps.get(index).map_or("", |m| m.as_str())
}

fn indent_of(line: &str) -> usize {
    let mut width = 0;
    for ch in line.chars() {
        match ch {
            ' ' => width += 1,
            '\t' => width += 4,
            _ => break,
        }
    }
    width
}

fn normalize_newlines(input: &str) -> String {
    input.replace("\r\n", "\n").replace('\r', "\n")
}

/// Input is parsed as Markdown when it has a code fence, a GFM table or a `$$` block, two
/// or more ATX headings, or one heading plus a list item or quote; otherwise as lines. One
/// `# comment` line alone (shell, Python) stays text.
pub fn looks_like_today_markdown(input: &str) -> bool {
    let normalized = normalize_newlines(input);
    let lines: Vec<&str> = normalized.split('\n').collect();
    let mut headings = 0;
    let mut list_or_quote = false;
    for (index, line) in lines.iter().enumerate() {
        if matches(&FENCE, line)
            || matches(&MATH_FENCE, line)
            || is_today_table_start(&lines, index)
        {
            return true;
        }
        if matches(&DETECT_HEADING, line) {
            headings += 1;
        } else if matches(&LIST_ITEM, line) || matches(&DETECT_QUOTE, line) {
            list_or_quote = true;
        }
    }
    headings >= 2 || (headings == 1 && list_or_quote)
}

/// Inline Markdown markers removed; the text itself kept (§5).
pub fn strip_today_inline_markdown(text: &str) -> String {
    let text = INLINE_IMAGE.replace_all(text, |caps: &Captures| {
        let (alt, url) = (group(caps, 1), group(caps, 2));
        if alt.is_empty() {
            url.to_string()
        } else {
            format!("{alt} ({url})")
        }
    });
    let text = INLINE_LINK.replace_all(&text, |caps: &Captures| {
        let (label, url) = (group(caps, 1), group(caps, 2));
        if label == url {
            url.to_string()
        } else {
            format!("{label} ({url})")
        }
    });
    let text = INLINE_CODE.replace_all(&text, "${1}");
    let text = INLINE_STRONG.replace_all(&text, "${2}");
    let text = INLINE_STRIKE.replace_all(&text, "${1}");
    let text = INLINE_EM_STAR.replace_all(&text, "${1}${2}");
    let text = INLINE_EM_UNDERSCORE.replace_all(&text, "${1}${2}");
    INLINE_ESCAPE.replace_all(&text, "${1}").into_owned()
}

fn starts_block(lines: &[String], index: usize) -> bool {
    let line = lines[index].as_str();
    matches(&FENCE, line)
        || matches(&MATH_FENCE, line)
        || matches(&ATX_HEADING, line)
        || matches(&RULE, line)
        || matches(&LIST_ITEM, line)
        || matches(&SETEXT_UNDERLINE, line)
        || is_today_table_start(lines, index)
}

/// Arena node: the parser keeps open headings and list items by index.
struct Node {
    fragment: TodayParsedFragment,
    children: Vec<usize>,
}

struct Builder {
    nodes: Vec<Node>,
    roots: Vec<usize>,
    /// Open headings, shallowest first: (level, node).
    headings: Vec<(usize, usize)>,
    /// Open list items under the current heading: (indent, node).
    items: Vec<(usize, usize)>,
}

impl Builder {
    fn heading_container(&self) -> Option<usize> {
        self.headings.last().map(|&(_, node)| node)
    }

    /// Where a block at `indent` goes: under the deepest list item indented less, else the heading.
    fn container_for(&mut self, indent: usize) -> Option<usize> {
        while self.items.last().is_some_and(|&(open, _)| open >= indent) {
            self.items.pop();
        }
        self.items
            .last()
            .map(|&(_, node)| node)
            .or_else(|| self.heading_container())
    }

    fn push(&mut self, parent: Option<usize>, fragment: TodayParsedFragment) -> usize {
        let index = self.nodes.len();
        self.nodes.push(Node {
            fragment,
            children: Vec::new(),
        });
        match parent {
            Some(parent) => self.nodes[parent].children.push(index),
            None => self.roots.push(index),
        }
        index
    }

    fn finish(mut self) -> Vec<TodayParsedFragment> {
        fn build(nodes: &mut [Node], index: usize) -> TodayParsedFragment {
            let children = std::mem::take(&mut nodes[index].children);
            let mut fragment = std::mem::take(&mut nodes[index].fragment);
            fragment.children = children
                .into_iter()
                .map(|child| build(nodes, child))
                .collect();
            fragment
        }
        let roots = std::mem::take(&mut self.roots);
        roots
            .into_iter()
            .map(|root| build(&mut self.nodes, root))
            .collect()
    }
}

fn leaf(text: String) -> TodayParsedFragment {
    TodayParsedFragment {
        text,
        ..TodayParsedFragment::default()
    }
}

/// Parse Markdown into outline fragments: headings nest by level, code and tables become blocks.
pub fn parse_today_markdown(input: &str) -> Vec<TodayParsedFragment> {
    let lines: Vec<String> = normalize_newlines(input)
        .replace(MENTION_CHAR, "")
        .split('\n')
        .map(|line| {
            // Blockquote markers go; their content is parsed like any other.
            let mut current = line.to_string();
            while matches(&QUOTE, &current) {
                current = QUOTE.replace(&current, "${1}").into_owned();
            }
            current
        })
        .collect();

    let mut builder = Builder {
        nodes: Vec::new(),
        roots: Vec::new(),
        headings: Vec::new(),
        items: Vec::new(),
    };

    let mut index = 0;
    while index < lines.len() {
        let line = lines[index].as_str();
        if line.trim().is_empty() {
            index += 1;
            continue;
        }
        let indent = indent_of(line);

        if let Some(fence) = captures(&FENCE, line) {
            let marker = group(&fence, 2);
            let closing = marker
                .chars()
                .next()
                .map(|ch| ch.to_string().repeat(marker.chars().count()))
                .unwrap_or_default();
            let mut body = Vec::new();
            let mut end = index + 1;
            while end < lines.len() {
                let candidate = lines[end].trim();
                if candidate.starts_with(&closing) && matches(&FENCE_CLOSE, candidate) {
                    break;
                }
                let raw = lines[end].as_str();
                body.push(
                    raw.chars()
                        .skip(indent.min(indent_of(raw)))
                        .collect::<String>(),
                );
                end += 1;
            }
            let parent = builder.container_for(indent);
            builder.push(
                parent,
                TodayParsedFragment {
                    block: Some(TodayNodeBlock::Code {
                        lang: normalize_today_code_lang(group(&fence, 3)),
                    }),
                    ..leaf(body.join("\n"))
                },
            );
            index = end + 1;
            continue;
        }

        if matches(&MATH_FENCE, line) {
            let mut body = Vec::new();
            let mut end = index + 1;
            while end < lines.len() && !matches(&MATH_FENCE, &lines[end]) {
                let raw = lines[end].as_str();
                body.push(
                    raw.chars()
                        .skip(indent.min(indent_of(raw)))
                        .collect::<String>(),
                );
                end += 1;
            }
            let parent = builder.container_for(indent);
            builder.push(
                parent,
                TodayParsedFragment {
                    block: Some(TodayNodeBlock::Code {
                        lang: "math".to_string(),
                    }),
                    ..leaf(body.join("\n"))
                },
            );
            index = end + 1;
            continue;
        }

        let heading = if indent < 4 {
            captures(&ATX_HEADING, line)
        } else {
            None
        };
        let setext = if heading.is_none()
            && !matches(&LIST_ITEM, line)
            && !matches(&RULE, line)
            && index + 1 < lines.len()
        {
            captures(&SETEXT_UNDERLINE, &lines[index + 1])
        } else {
            None
        };
        if heading.is_some() || setext.is_some() {
            let Some((level, raw_text)) = (match (&heading, &setext) {
                (Some(caps), _) => Some((group(caps, 1).len(), group(caps, 2).to_string())),
                (None, Some(caps)) => Some((
                    if group(caps, 1).starts_with('=') {
                        1
                    } else {
                        2
                    },
                    line.trim().to_string(),
                )),
                (None, None) => None,
            }) else {
                continue;
            };
            while builder
                .headings
                .last()
                .is_some_and(|&(open, _)| open >= level)
            {
                builder.headings.pop();
            }
            builder.items.clear();
            let parent = builder.heading_container();
            let node = builder.push(parent, leaf(strip_today_inline_markdown(&raw_text)));
            builder.headings.push((level, node));
            index += if setext.is_some() { 2 } else { 1 };
            continue;
        }

        if matches(&RULE, line) {
            index += 1;
            continue;
        }

        if is_today_table_start(&lines, index) {
            let mut end = index;
            while end < lines.len() && lines[end].contains('|') && !lines[end].trim().is_empty() {
                end += 1;
            }
            if let Some(mut table) = parse_today_table(&lines[index..end].join("\n")) {
                table.header = table
                    .header
                    .iter()
                    .map(|cell| strip_today_inline_markdown(cell))
                    .collect();
                table.rows = table
                    .rows
                    .iter()
                    .map(|row| {
                        row.iter()
                            .map(|cell| strip_today_inline_markdown(cell))
                            .collect()
                    })
                    .collect();
                let parent = builder.container_for(indent);
                builder.push(
                    parent,
                    TodayParsedFragment {
                        block: Some(TodayNodeBlock::Table),
                        ..leaf(serialize_today_table(&table))
                    },
                );
            }
            index = end;
            continue;
        }

        if let Some(item) = captures(&LIST_ITEM, line) {
            let mut text = group(&item, 2);
            let mut todo = None;
            if let Some(task) = captures(&TASK, text) {
                todo = Some(if group(&task, 1) == " " {
                    TodayTodoState::Todo
                } else {
                    TodayTodoState::Done
                });
                text = &text[group(&task, 0).len()..];
            }
            let mut fragment = leaf(strip_today_inline_markdown(text));
            fragment.todo = todo;
            // Lazy continuation lines join the item.
            while index + 1 < lines.len()
                && !lines[index + 1].trim().is_empty()
                && indent_of(&lines[index + 1]) > indent
                && !starts_block(&lines, index + 1)
            {
                index += 1;
                fragment.text.push('\n');
                fragment
                    .text
                    .push_str(&strip_today_inline_markdown(lines[index].trim()));
            }
            let parent = builder.container_for(indent);
            let node = builder.push(parent, fragment);
            builder.items.push((indent, node));
            index += 1;
            continue;
        }

        // A paragraph: consecutive plain lines, one node.
        let mut paragraph = vec![line.trim().to_string()];
        while index + 1 < lines.len()
            && !lines[index + 1].trim().is_empty()
            && !starts_block(&lines, index + 1)
        {
            index += 1;
            paragraph.push(lines[index].trim().to_string());
        }
        let parent = if indent > 0 {
            builder.container_for(indent)
        } else {
            builder.items.clear();
            builder.heading_container()
        };
        builder.push(
            parent,
            leaf(strip_today_inline_markdown(&paragraph.join("\n"))),
        );
        index += 1;
    }
    builder.finish()
}

fn strip_bullet(trimmed: &str) -> &str {
    let mut chars = trimmed.chars();
    match chars.next() {
        Some('-' | '*' | '+' | '•') => {
            let rest = chars.as_str();
            let body = rest.trim_start();
            if body.len() < rest.len() {
                body
            } else {
                trimmed
            }
        }
        _ => trimmed,
    }
}

/// Today's plain line rule: one node per line, indentation nests, `- [ ]` sets `todo`,
/// fenced blocks stay one node with their fences.
pub fn parse_today_paste_text(input: &str) -> Vec<TodayParsedFragment> {
    let normalized = normalize_newlines(input).replace(MENTION_CHAR, "");
    let lines: Vec<&str> = normalized.split('\n').collect();
    let mut builder = Builder {
        nodes: Vec::new(),
        roots: Vec::new(),
        headings: Vec::new(),
        items: Vec::new(),
    };
    let place = |builder: &mut Builder, indent: usize, fragment: TodayParsedFragment| {
        let parent = builder.container_for(indent);
        let node = builder.push(parent, fragment);
        builder.items.push((indent, node));
    };
    let mut index = 0;
    while index < lines.len() {
        let line = lines[index];
        let trimmed = line.trim();
        if trimmed.is_empty() {
            index += 1;
            continue;
        }
        let indent = indent_of(line);
        let fence = ["```", "~~~"]
            .into_iter()
            .find(|fence| trimmed.starts_with(fence));
        if let Some(fence) = fence {
            let mut block = vec![trimmed.to_string()];
            let mut end = index + 1;
            while end < lines.len() && !lines[end].trim().starts_with(fence) {
                block.push(
                    lines[end]
                        .chars()
                        .skip(indent.min(indent_of(lines[end])))
                        .collect(),
                );
                end += 1;
            }
            if end < lines.len() {
                block.push(lines[end].trim().to_string());
            }
            place(&mut builder, indent, leaf(block.join("\n")));
            index = end + 1;
            continue;
        }
        let unbulleted = strip_bullet(trimmed);
        let task = if unbulleted.len() == trimmed.len() {
            None
        } else {
            captures(&TASK, unbulleted)
        };
        let fragment = match task {
            Some(task) => TodayParsedFragment {
                todo: Some(if group(&task, 1) == " " {
                    TodayTodoState::Todo
                } else {
                    TodayTodoState::Done
                }),
                ..leaf(unbulleted[group(&task, 0).len()..].to_string())
            },
            None => leaf(unbulleted.to_string()),
        };
        place(&mut builder, indent, fragment);
        index += 1;
    }
    builder.finish()
}

/// Pasted text → fragments: Markdown when it looks like Markdown, else today's line rule.
pub fn parse_today_paste(input: &str) -> Vec<TodayParsedFragment> {
    if looks_like_today_markdown(input) {
        parse_today_markdown(input)
    } else {
        parse_today_paste_text(input)
    }
}

/// The Markdown body lines of one node, without its list marker (§5 export): code as a
/// fence (`math` as `$$`), tables as their GFM, images as `![alt](url)` after the text.
/// Callers write a code or table node's lines at the node's indent without a bullet. `image_url` maps
/// an image to the address written for it; without it images are omitted.
pub fn today_node_markdown_lines(
    text: &str,
    block: Option<&TodayNodeBlock>,
    image: Option<&TodayImageRef>,
    image_url: Option<&dyn Fn(&TodayImageRef) -> String>,
) -> Vec<String> {
    let mut lines: Vec<String> = Vec::new();
    match block {
        Some(TodayNodeBlock::Code { lang }) if lang == "math" => {
            lines.push("$$".to_string());
            lines.extend(text.split('\n').map(str::to_string));
            lines.push("$$".to_string());
        }
        Some(TodayNodeBlock::Code { lang }) => {
            let longest = text
                .split(|ch| ch != '`')
                .map(str::len)
                .max()
                .unwrap_or(0)
                .max(2);
            let fence = "`".repeat(longest + 1);
            lines.push(format!("{fence}{lang}"));
            lines.extend(text.split('\n').map(str::to_string));
            lines.push(fence);
        }
        Some(TodayNodeBlock::Table) => {
            let canonical = parse_today_table(text)
                .map(|table| serialize_today_table(&table))
                .unwrap_or_else(|| text.to_string());
            lines.extend(canonical.split('\n').map(str::to_string));
        }
        None if !text.is_empty() => lines.extend(text.split('\n').map(str::to_string)),
        None => {}
    }
    if let (Some(image), Some(image_url)) = (image, image_url) {
        let alt: String = image
            .alt
            .as_deref()
            .unwrap_or("")
            .chars()
            .filter(|ch| !matches!(ch, '[' | ']'))
            .collect();
        lines.push(format!("![{alt}]({})", image_url(image)));
    }
    lines
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn fixture_dir() -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../../../packages/shared/tests/fixtures/today-markdown")
    }

    #[test]
    fn a_lone_comment_heading_is_not_markdown() {
        for (input, expected) in [
            ("# just a shell comment\nls", false),
            ("# Title\n- item", true),
            ("# A\n## B", true),
            ("$$\nx\n$$", true),
            ("plain\nlines", false),
        ] {
            assert_eq!(looks_like_today_markdown(input), expected, "{input:?}");
        }
    }

    /// The shared fixtures are the conformance standard for TS and Rust alike.
    #[test]
    fn shared_markdown_fixtures_match() {
        let mut checked = 0;
        let mut entries: Vec<_> = std::fs::read_dir(fixture_dir())
            .expect("fixture dir")
            .map(|entry| entry.expect("entry").path())
            .collect();
        entries.sort();
        for path in entries {
            let ext = path.extension().and_then(|ext| ext.to_str()).unwrap_or("");
            let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
            if !matches!(ext, "md" | "txt") || name == "README.md" {
                continue;
            }
            let input = std::fs::read_to_string(&path).expect("input");
            let expected: serde_json::Value = serde_json::from_str(
                &std::fs::read_to_string(path.with_extension("json")).expect("expected json"),
            )
            .expect("json");
            let actual = serde_json::to_value(parse_today_paste(&input)).expect("serialize");
            assert_eq!(actual, expected, "fixture {name}");
            checked += 1;
        }
        assert!(
            checked >= 6,
            "expected the shared fixtures, found {checked}"
        );
    }

    #[test]
    fn code_export_fence_outgrows_inner_backticks() {
        let block = TodayNodeBlock::Code { lang: "md".into() };
        let lines = today_node_markdown_lines("a ```` b", Some(&block), None, None);
        assert_eq!(lines, vec!["`````md", "a ```` b", "`````"]);
    }

    #[test]
    fn math_exports_as_a_dollar_block_that_parses_back_to_math() {
        let math = parse_today_paste("$$\nE = mc^2\n$$").remove(0);
        let lines = today_node_markdown_lines(&math.text, math.block.as_ref(), None, None);
        assert_eq!(lines, vec!["$$", "E = mc^2", "$$"]);
        assert_eq!(parse_today_paste(&lines.join("\n")), vec![math]);
    }
}
