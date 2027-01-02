//! The only adapter that knows the layout of the existing personal daily outline.

use super::{Change, Row, Todo, invalid, stale, unavailable};
use crate::today::{
    TODAY_FRACTIONAL_INDEX_JITTER, TODAY_MENTION_CHAR, TODAY_OUTLINE_TREE,
    configure_today_text_styles, get_today_doc_id, parse_today_date,
};
use lody_ports::PortResult;
use loro::{
    Container, LoroDoc, LoroMap, LoroText, LoroTree, LoroValue, TextDelta, TreeID, TreeParentId,
    ValueOrContainer,
};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::Arc;

const MAX_VISIBLE: usize = 20_000;
const MAX_DEPTH: usize = 128;
const MAX_TEXT: usize = 4096;
const PAGE_BYTES: usize = 40 * 1024;

pub(super) fn id(owner: &str, date: &str) -> PortResult<String> {
    get_today_doc_id(owner, &parse_today_date(date).ok_or_else(invalid)?)
}

fn tree(doc: &LoroDoc) -> LoroTree {
    configure_today_text_styles(doc);
    let tree = doc.get_tree(TODAY_OUTLINE_TREE);
    tree.enable_fractional_index(TODAY_FRACTIONAL_INDEX_JITTER);
    tree
}

fn anchor(key: &str, tid: TreeID) -> String {
    let mut hash = Sha256::new();
    hash.update(key);
    hash.update([0]);
    hash.update(tid.to_string());
    let digest = hash.finalize();
    hex::encode(digest.get(..16).unwrap_or(digest.as_slice()))
}

struct Node {
    tid: TreeID,
    anchor: String,
    depth: usize,
    collapsed: bool,
    has_children: bool,
}

/// Only visible positions, with no copies of text, marks, image references or hidden subtrees.
pub(super) struct Index {
    nodes: Arc<[Node]>,
    positions: Arc<HashMap<String, usize>>,
    tree: LoroTree,
}

impl Index {
    pub(super) fn new(doc: &LoroDoc, key: &str) -> PortResult<Self> {
        let tree = tree(doc);
        let mut nodes = Vec::new();
        let mut positions = HashMap::new();
        let roots = tree.roots();
        if roots.len() > MAX_VISIBLE {
            return Err(unavailable());
        }
        let mut stack: Vec<_> = roots.into_iter().rev().map(|tid| (tid, 0usize)).collect();
        while let Some((tid, depth)) = stack.pop() {
            if depth > MAX_DEPTH {
                return Err(unavailable());
            }
            let meta = tree.get_meta(tid).map_err(|_| unavailable())?;
            let collapsed = matches!(
                meta.get("collapsed"),
                Some(ValueOrContainer::Value(LoroValue::Bool(true)))
            );
            let children = tree.children(tid).unwrap_or_default();
            let anchor = anchor(key, tid);
            if positions.insert(anchor.clone(), nodes.len()).is_some() {
                return Err(unavailable());
            }
            nodes.push(Node {
                tid,
                anchor,
                depth,
                collapsed,
                has_children: !children.is_empty(),
            });
            if !collapsed {
                if nodes.len() + stack.len() + children.len() > MAX_VISIBLE {
                    return Err(unavailable());
                }
                stack.extend(children.into_iter().rev().map(|id| (id, depth + 1)));
            }
        }
        Ok(Self {
            nodes: nodes.into(),
            positions: Arc::new(positions),
            tree,
        })
    }

    /// Replacing text or checking an item cannot change the visible layout.
    /// Reuse positions only with the exact confirmed fork, never a remote merge.
    pub(super) fn same_layout(&self, doc: &LoroDoc) -> Self {
        Self {
            nodes: self.nodes.clone(),
            positions: self.positions.clone(),
            tree: tree(doc),
        }
    }

    fn position(&self, anchor: &str) -> PortResult<usize> {
        self.positions.get(anchor).copied().ok_or_else(stale)
    }

    fn row(&self, node: &Node) -> PortResult<Row> {
        let meta = self.tree.get_meta(node.tid).map_err(|_| unavailable())?;
        let body = text_of(&meta);
        let mut text = String::new();
        let mut truncated = false;
        let mut plain = body.is_some();
        if let Some(body) = body {
            for span in body.to_delta() {
                let TextDelta::Insert { insert, attributes } = span else {
                    return Err(unavailable());
                };
                plain &= attributes.is_none_or(|a| a.is_empty());
                let mut end = insert.len().min(MAX_TEXT.saturating_sub(text.len()));
                while !insert.is_char_boundary(end) {
                    end = end.saturating_sub(1);
                }
                text.push_str(insert.get(..end).unwrap_or(""));
                if end < insert.len() {
                    truncated = true;
                    break;
                }
            }
        }
        let todo = match meta.get("todo") {
            Some(ValueOrContainer::Value(LoroValue::String(s))) if s.as_str() == "todo" => {
                Some(Todo::Todo)
            }
            Some(ValueOrContainer::Value(LoroValue::String(s))) if s.as_str() == "done" => {
                Some(Todo::Done)
            }
            _ => None,
        };
        let editable = plain
            && !truncated
            && !text.contains(TODAY_MENTION_CHAR)
            && (todo.is_some() || meta.get("todo").is_none())
            && ["kind", "lang", "image", "table"]
                .iter()
                .all(|key| meta.get(key).is_none());
        Ok(Row {
            anchor: node.anchor.clone(),
            depth: node.depth,
            text,
            truncated,
            todo,
            editable,
            collapsed: node.collapsed,
            has_children: node.has_children,
        })
    }

    pub(super) fn page(
        &self,
        after: Option<&str>,
        anchor: Option<&str>,
        limit: usize,
    ) -> PortResult<(Vec<Row>, Option<String>)> {
        let start = match (after, anchor) {
            (Some(id), None) => self.position(id)? + 1,
            (None, Some(id)) => self.position(id)?,
            (None, None) => 0,
            _ => return Err(invalid()),
        };
        let mut items = Vec::with_capacity(limit);
        let mut size = 0usize;
        for node in self.nodes.get(start..).unwrap_or(&[]).iter().take(limit) {
            let row = self.row(node)?;
            size += serde_json::to_vec(&row).map_err(|_| unavailable())?.len();
            if size > PAGE_BYTES {
                break;
            }
            items.push(row);
        }
        let next = if start + items.len() < self.nodes.len() {
            Some(items.last().ok_or_else(unavailable)?.anchor.clone())
        } else {
            None
        };
        Ok((items, next))
    }

    fn target(&self, tree: &LoroTree, anchor: &str) -> PortResult<(Row, LoroMap)> {
        let node = self.nodes.get(self.position(anchor)?).ok_or_else(stale)?;
        let row = self.row(node)?;
        if !row.editable {
            return Err(invalid());
        }
        let meta = tree.get_meta(node.tid).map_err(|_| stale())?;
        Ok((row, meta))
    }

    /// Apply exactly one intent on a detached fork of the already checked version.
    pub(super) fn apply(&self, doc: &LoroDoc, key: &str, change: Change) -> PortResult<String> {
        let tree = tree(doc);
        let edited = match change {
            Change::Append { text } => {
                if text.trim().is_empty() || self.nodes.len() == MAX_VISIBLE {
                    return Err(invalid());
                }
                validate_text(&text)?;
                let tid = tree
                    .create_at(TreeParentId::Root, tree.roots().len())
                    .map_err(|_| unavailable())?;
                let meta = tree.get_meta(tid).map_err(|_| unavailable())?;
                let body = meta
                    .insert_container("text", LoroText::new())
                    .map_err(|_| unavailable())?;
                body.insert_utf16(0, &text).map_err(|_| unavailable())?;
                anchor(key, tid)
            }
            Change::Replace {
                anchor,
                start,
                end,
                text,
            } => {
                let (row, meta) = self.target(&tree, &anchor)?;
                validate_text(&text)?;
                let from = offset(&row.text, start)?;
                let to = offset(&row.text, end)?;
                if from > to
                    || row.text.get(from..to) == Some(text.as_str())
                    || row
                        .text
                        .len()
                        .saturating_sub(to - from)
                        .saturating_add(text.len())
                        > MAX_TEXT
                {
                    return Err(invalid());
                }
                let body = text_of(&meta).ok_or_else(stale)?;
                if end > start {
                    body.delete_utf16(start, end - start).map_err(|_| stale())?;
                }
                if !text.is_empty() {
                    body.insert_utf16(start, &text).map_err(|_| stale())?;
                }
                anchor
            }
            Change::SetTodo { anchor, state } => {
                let (row, meta) = self.target(&tree, &anchor)?;
                if row.todo.unwrap_or(Todo::None) == state {
                    return Err(invalid());
                }
                match state {
                    Todo::Todo => meta.insert("todo", "todo"),
                    Todo::Done => meta.insert("todo", "done"),
                    Todo::None => meta.delete("todo"),
                }
                .map_err(|_| unavailable())?;
                anchor
            }
        };
        doc.commit();
        Ok(edited)
    }
}

fn text_of(meta: &LoroMap) -> Option<LoroText> {
    match meta.get("text") {
        Some(ValueOrContainer::Container(Container::Text(text))) => Some(text),
        _ => None,
    }
}

fn validate_text(text: &str) -> PortResult<()> {
    if text.len() > MAX_TEXT || text.contains(TODAY_MENTION_CHAR) {
        return Err(invalid());
    }
    Ok(())
}

/// Both offsets are in JS UTF-16 units. Reject half of a surrogate pair.
fn offset(text: &str, target: usize) -> PortResult<usize> {
    let mut units = 0;
    for (i, c) in text.char_indices() {
        if units == target {
            return Ok(i);
        }
        units += c.len_utf16();
    }
    (units == target).then_some(text.len()).ok_or_else(invalid)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::today::{
        TodayFragment, TodayMention, TodayOutline, TodayPastePosition, TodayTodoState,
    };
    use loro::ExportMode;

    #[test]
    fn read_existing_outline_then_merge_one_edit_without_exposing_or_changing_hidden_content() {
        let doc = LoroDoc::new();
        let legacy = TodayOutline::open(doc.clone());
        let key = id("local:owner", "2026-02-28").expect("canonical key");
        let rich = TodayFragment {
            text: TODAY_MENTION_CHAR.to_string(),
            mentions: vec![TodayMention {
                start: 0,
                kind: "session".into(),
                id: "private-reference".into(),
            }],
            ..Default::default()
        };
        let folded = TodayFragment {
            text: "folded".into(),
            children: vec![TodayFragment {
                text: "hidden child".into(),
                ..Default::default()
            }],
            collapsed: Some(true),
            ..Default::default()
        };
        legacy
            .paste(&TodayPastePosition::PageStart, &[folded, rich])
            .expect("existing page");
        let index = Index::new(&doc, &key).expect("index");
        let (page, next) = index.page(None, None, 20).expect("page");
        assert_eq!(page.len(), 2);
        assert!(next.is_none());
        assert!(page[0].collapsed && page[0].has_children);
        assert!(!page[1].editable);
        let projection = serde_json::to_string(&page).expect("wire rows");
        for private in [key.as_str(), "private-reference", "hidden child"] {
            assert!(!projection.contains(private));
        }
        let fork = doc.fork();
        let mark = |i: usize| Change::SetTodo {
            anchor: page[i].anchor.clone(),
            state: Todo::Done,
        };
        assert!(index.apply(&fork, &key, mark(1)).is_err());
        index.apply(&fork, &key, mark(0)).expect("mark folded");
        let update = fork
            .export(ExportMode::updates(&doc.oplog_vv()))
            .expect("one edit");
        doc.import(&update).expect("legacy import");
        let all = legacy.get_all_nodes();
        assert_eq!(all.len(), 3);
        assert_eq!(all[0].todo, Some(TodayTodoState::Done));
        assert_eq!(all[1].text, "hidden child");
        assert_eq!(all[2].mentions[0].id, "private-reference");
        legacy.set_collapsed(&all[0].id, false).expect("unfold");
        let refreshed = Index::new(&doc, &key).expect("refresh");
        let (at, _) = refreshed
            .page(None, Some(&page[1].anchor), 1)
            .expect("same logical row");
        assert_eq!(at[0].anchor, page[1].anchor);
    }

    #[test]
    fn escaped_rows_obey_the_wire_budget_and_long_unicode_rows_are_read_only() {
        let doc = LoroDoc::new();
        let legacy = TodayOutline::open(doc.clone());
        let mut rows = vec![
            TodayFragment {
                text: "\u{1}".repeat(MAX_TEXT),
                ..Default::default()
            };
            3
        ];
        rows[1].text = "花".repeat(MAX_TEXT);
        legacy
            .paste(&TodayPastePosition::PageStart, &rows)
            .expect("paste");
        let index = Index::new(&doc, "example").expect("index");
        let (page, next) = index.page(None, None, 40).expect("page");
        assert_eq!(page.len(), 2);
        assert!(page[1].truncated && !page[1].editable);
        assert!(page[1].text.len() <= MAX_TEXT);
        assert_eq!(next.as_ref(), Some(&page[1].anchor));
        let (last, next) = index.page(next.as_deref(), None, 40).expect("tail");
        assert_eq!(last.len(), 1);
        assert!(next.is_none());
    }
}
