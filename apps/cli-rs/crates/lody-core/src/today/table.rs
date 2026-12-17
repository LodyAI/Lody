//! GFM table text stored in a `kind: 'table'` node's `text` (contract §1).

use fancy_regex::Regex;
use serde::{Deserialize, Serialize};
use std::sync::LazyLock;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TodayTableAlign {
    Left,
    Center,
    Right,
}

/// A parsed table; `align` entries are `None` for unaligned columns.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct TodayTable {
    pub header: Vec<String>,
    pub align: Vec<Option<TodayTableAlign>>,
    pub rows: Vec<Vec<String>>,
}

static BR: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)<br\s*/?>").expect("static regex"));

fn is_delimiter_cell(cell: &str) -> bool {
    let body = cell.strip_prefix(':').unwrap_or(cell);
    let body = body.strip_suffix(':').unwrap_or(body);
    !body.is_empty() && body.bytes().all(|byte| byte == b'-')
}

/// Split one table line into raw cells, honouring `\|` escapes.
fn split_table_line(line: &str) -> Option<Vec<String>> {
    let mut body = line.trim();
    if !body.contains('|') {
        return None;
    }
    if let Some(rest) = body.strip_prefix('|') {
        body = rest;
    }
    if body.ends_with('|') && !body.ends_with("\\|") {
        body = &body[..body.len() - 1];
    }
    let mut cells = Vec::new();
    let mut current = String::new();
    let mut chars = body.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '\\' && chars.peek() == Some(&'|') {
            current.push_str("\\|");
            chars.next();
        } else if ch == '|' {
            cells.push(std::mem::take(&mut current));
        } else {
            current.push(ch);
        }
    }
    cells.push(current);
    Some(
        cells
            .into_iter()
            .map(|cell| cell.trim().to_string())
            .collect(),
    )
}

/// Raw cell markup → cell text: `\|` → `|`, `<br>` → line break.
pub fn decode_today_table_cell(raw: &str) -> String {
    BR.replace_all(&raw.replace("\\|", "|"), "\n").into_owned()
}

/// Cell text → raw cell markup.
pub fn encode_today_table_cell(text: &str) -> String {
    text.replace("\r\n", "\n")
        .replace('\r', "\n")
        .replace('|', "\\|")
        .split('\n')
        .map(str::trim)
        .collect::<Vec<_>>()
        .join("<br>")
}

/// True when `lines[index]` and `lines[index + 1]` open a GFM table.
pub fn is_today_table_start<S: AsRef<str>>(lines: &[S], index: usize) -> bool {
    let (Some(header), Some(delimiter)) = (
        lines
            .get(index)
            .and_then(|line| split_table_line(line.as_ref())),
        lines
            .get(index + 1)
            .and_then(|line| split_table_line(line.as_ref())),
    ) else {
        return false;
    };
    delimiter.len() == header.len() && delimiter.iter().all(|cell| is_delimiter_cell(cell))
}

/// A GFM table's text, or `None` when it is not one. Ragged rows are padded or cut to
/// the header width.
pub fn parse_today_table(text: &str) -> Option<TodayTable> {
    let normalized = text.replace("\r\n", "\n").replace('\r', "\n");
    let lines: Vec<&str> = normalized
        .split('\n')
        .filter(|line| !line.trim().is_empty())
        .collect();
    if lines.len() < 2 || !is_today_table_start(&lines, 0) {
        return None;
    }
    let header: Vec<String> = split_table_line(lines[0])?
        .iter()
        .map(|cell| decode_today_table_cell(cell))
        .collect();
    let align = split_table_line(lines[1])?
        .iter()
        .map(|cell| match (cell.starts_with(':'), cell.ends_with(':')) {
            (true, true) => Some(TodayTableAlign::Center),
            (false, true) => Some(TodayTableAlign::Right),
            (true, false) => Some(TodayTableAlign::Left),
            (false, false) => None,
        })
        .collect();
    let mut rows = Vec::new();
    for line in &lines[2..] {
        let Some(cells) = split_table_line(line) else {
            break;
        };
        let mut decoded: Vec<String> = cells
            .iter()
            .take(header.len())
            .map(|cell| decode_today_table_cell(cell))
            .collect();
        decoded.resize(header.len(), String::new());
        rows.push(decoded);
    }
    Some(TodayTable {
        header,
        align,
        rows,
    })
}

/// Canonical stored form: `| a | b |` lines, one delimiter row, no trailing newline.
pub fn serialize_today_table(table: &TodayTable) -> String {
    let width = table.header.len();
    let line = |cells: &[String]| {
        let padded: Vec<String> = (0..width)
            .map(|index| encode_today_table_cell(cells.get(index).map_or("", String::as_str)))
            .collect();
        format!("| {} |", padded.join(" | "))
    };
    let delimiter: Vec<&str> = (0..width)
        .map(|index| match table.align.get(index).copied().flatten() {
            Some(TodayTableAlign::Left) => ":--",
            Some(TodayTableAlign::Center) => ":-:",
            Some(TodayTableAlign::Right) => "--:",
            None => "---",
        })
        .collect();
    let mut out = vec![
        line(&table.header),
        format!("| {} |", delimiter.join(" | ")),
    ];
    out.extend(table.rows.iter().map(|row| line(row)));
    out.join("\n")
}

/// The canonical form of a table's text, or `None` when it is not a table.
pub fn normalize_today_table(text: &str) -> Option<String> {
    parse_today_table(text).map(|table| serialize_today_table(&table))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ragged_rows_normalize_and_cells_keep_pipes_and_line_breaks() {
        let text = "| a | b |\n|---|--:|\n| x \\| y<br>z |\n| 1 | 2 | 3 |";
        let table = parse_today_table(text).expect("table");
        assert_eq!(table.rows[0], vec!["x | y\nz".to_string(), String::new()]);
        assert_eq!(
            normalize_today_table(text).as_deref(),
            Some("| a | b |\n| --- | --: |\n| x \\| y<br>z |  |\n| 1 | 2 |")
        );
    }
}
