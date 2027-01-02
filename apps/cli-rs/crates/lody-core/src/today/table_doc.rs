//! Structured Today tables (contract §1; TS `packages/shared/src/today-table.ts`). A table
//! node's data map holds a `table` LoroMap:
//!
//! - `cols` / `rows`: LoroMovableList of column ids (`c_`) and row ids (`r_`), `rows[0]`
//!   being the header row;
//! - `cells`: LoroMap `<rowId>:<colId>` → LoroText (a missing cell reads as `''`);
//! - `align`: LoroMap colId → `'left' | 'center' | 'right'`.
//!
//! Every write here also rewrites the node's `text` (by minimal diff, same commit) to the
//! GFM projection for clients and agents that predate the structure. Readers that know
//! `table` ignore `text`. Callers commit.

use super::table::{TodayTable, TodayTableAlign, parse_today_table, serialize_today_table};
use lody_ports::{PortError, PortErrorKind, PortResult};
use loro::{LoroMap, LoroMovableList, LoroText, LoroValue, ValueOrContainer};

pub const TODAY_TABLE_KEY: &str = "table";
const ID_ALPHABET: &[u8; 32] = b"0123456789abcdefghjkmnpqrstvwxyz";

/// One structured-table edit (row 0 is the header), as TS `TodayTableEdit`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TodayTableEdit {
    Cell {
        row: usize,
        col: usize,
        value: String,
    },
    InsertRow {
        index: usize,
    },
    InsertColumn {
        index: usize,
    },
    DeleteRow {
        row: usize,
    },
    DeleteColumn {
        col: usize,
    },
    MoveRow {
        from: usize,
        to: usize,
    },
    MoveColumn {
        from: usize,
        to: usize,
    },
    Align {
        col: usize,
        align: Option<TodayTableAlign>,
    },
    /// A whole table (an agent's or a paste's GFM): ids kept by position, cells changed by
    /// minimal edits, extra rows and columns added or removed at the end.
    Replace(TodayTable),
}

fn loro_err(err: loro::LoroError) -> PortError {
    PortError::new(
        PortErrorKind::Internal,
        format!("Today table write failed: {err}"),
    )
}

fn random_id(prefix: char) -> PortResult<String> {
    let mut bytes = [0u8; 10];
    getrandom::fill(&mut bytes).map_err(|err| {
        PortError::new(
            PortErrorKind::Internal,
            format!("Today table id randomness failed: {err}"),
        )
    })?;
    let mut id = format!("{prefix}_");
    id.extend(
        bytes
            .iter()
            .map(|byte| ID_ALPHABET[usize::from(*byte % 32)] as char),
    );
    Ok(id)
}

fn cell_key(row_id: &str, col_id: &str) -> String {
    format!("{row_id}:{col_id}")
}

struct Containers {
    cols: LoroMovableList,
    rows: LoroMovableList,
    cells: LoroMap,
    align: LoroMap,
}

fn child_map(map: &LoroMap, key: &str) -> Option<LoroMap> {
    match map.get(key)? {
        ValueOrContainer::Container(container) => container.into_map().ok(),
        ValueOrContainer::Value(_) => None,
    }
}

fn child_list(map: &LoroMap, key: &str) -> Option<LoroMovableList> {
    match map.get(key)? {
        ValueOrContainer::Container(container) => container.into_movable_list().ok(),
        ValueOrContainer::Value(_) => None,
    }
}

fn containers(data: &LoroMap) -> Option<Containers> {
    let map = child_map(data, TODAY_TABLE_KEY)?;
    Some(Containers {
        cols: child_list(&map, "cols")?,
        rows: child_list(&map, "rows")?,
        cells: child_map(&map, "cells")?,
        align: child_map(&map, "align")?,
    })
}

fn ids(list: &LoroMovableList) -> Vec<String> {
    list.to_vec()
        .into_iter()
        .filter_map(|value| match value {
            LoroValue::String(id) => Some(id.to_string()),
            _ => None,
        })
        .collect()
}

fn text_of(map: &LoroMap, key: &str) -> Option<LoroText> {
    match map.get(key)? {
        ValueOrContainer::Container(container) => container.into_text().ok(),
        ValueOrContainer::Value(_) => None,
    }
}

fn align_of(align: &LoroMap, col_id: &str) -> Option<TodayTableAlign> {
    match align.get(col_id)? {
        ValueOrContainer::Value(LoroValue::String(value)) => match value.as_str() {
            "left" => Some(TodayTableAlign::Left),
            "center" => Some(TodayTableAlign::Center),
            "right" => Some(TodayTableAlign::Right),
            _ => None,
        },
        _ => None,
    }
}

fn align_str(align: TodayTableAlign) -> &'static str {
    match align {
        TodayTableAlign::Left => "left",
        TodayTableAlign::Center => "center",
        TodayTableAlign::Right => "right",
    }
}

/// True when the node data holds a structured table.
pub fn has_today_table_structure(data: &LoroMap) -> bool {
    containers(data).is_some()
}

/// The table a node's data holds, or `None` when it has no structure.
pub fn read_today_table_structure(data: &LoroMap) -> Option<TodayTable> {
    let c = containers(data)?;
    let col_ids = ids(&c.cols);
    let row_ids = ids(&c.rows);
    let cell = |row_id: &str, col_id: &str| {
        text_of(&c.cells, &cell_key(row_id, col_id))
            .map(|text| text.to_string())
            .unwrap_or_default()
    };
    let header = row_ids.first().map_or_else(
        || vec![String::new(); col_ids.len()],
        |header_id| col_ids.iter().map(|col| cell(header_id, col)).collect(),
    );
    Some(TodayTable {
        header,
        align: col_ids.iter().map(|col| align_of(&c.align, col)).collect(),
        rows: row_ids
            .iter()
            .skip(1)
            .map(|row| col_ids.iter().map(|col| cell(row, col)).collect())
            .collect(),
    })
}

/// A table node's table: its structure, else its `text` parsed (old clients, old versions).
pub fn read_today_table(data: &LoroMap) -> Option<TodayTable> {
    read_today_table_structure(data)
        .or_else(|| text_of(data, "text").and_then(|text| parse_today_table(&text.to_string())))
}

/// Minimal splice turning `text` into `next` (common prefix and suffix kept).
pub fn diff_into_loro_text(text: &LoroText, next: &str) -> PortResult<bool> {
    let current: Vec<char> = text.to_string().chars().collect();
    let target: Vec<char> = next.chars().collect();
    if current == target {
        return Ok(false);
    }
    let max = current.len().min(target.len());
    let mut start = 0;
    while start < max && current[start] == target[start] {
        start += 1;
    }
    let (mut end_current, mut end_target) = (current.len(), target.len());
    while end_current > start
        && end_target > start
        && current[end_current - 1] == target[end_target - 1]
    {
        end_current -= 1;
        end_target -= 1;
    }
    if end_current > start {
        text.delete(start, end_current - start).map_err(loro_err)?;
    }
    if end_target > start {
        let inserted: String = target[start..end_target].iter().collect();
        text.insert(start, &inserted).map_err(loro_err)?;
    }
    Ok(true)
}

fn write_projection(data: &LoroMap) -> PortResult<()> {
    if let (Some(table), Some(text)) = (read_today_table_structure(data), text_of(data, "text")) {
        diff_into_loro_text(&text, &serialize_today_table(&table))?;
    }
    Ok(())
}

fn cell_text(c: &Containers, row_id: &str, col_id: &str) -> PortResult<LoroText> {
    let key = cell_key(row_id, col_id);
    if let Some(text) = text_of(&c.cells, &key) {
        return Ok(text);
    }
    c.cells
        .insert_container(&key, LoroText::new())
        .map_err(loro_err)
}

/// Builds the structure from `table` on a node without one, then writes the projection.
pub fn create_today_table_structure(data: &LoroMap, table: &TodayTable) -> PortResult<()> {
    let map = data
        .insert_container(TODAY_TABLE_KEY, LoroMap::new())
        .map_err(loro_err)?;
    let cols = map
        .insert_container("cols", LoroMovableList::new())
        .map_err(loro_err)?;
    let rows = map
        .insert_container("rows", LoroMovableList::new())
        .map_err(loro_err)?;
    let cells = map
        .insert_container("cells", LoroMap::new())
        .map_err(loro_err)?;
    let align = map
        .insert_container("align", LoroMap::new())
        .map_err(loro_err)?;
    let width = table.header.len().max(1);
    let mut col_ids = Vec::with_capacity(width);
    for index in 0..width {
        let id = random_id('c')?;
        cols.push(id.as_str()).map_err(loro_err)?;
        if let Some(Some(value)) = table.align.get(index) {
            align.insert(&id, align_str(*value)).map_err(loro_err)?;
        }
        col_ids.push(id);
    }
    let c = Containers {
        cols,
        rows,
        cells,
        align,
    };
    for values in std::iter::once(&table.header).chain(&table.rows) {
        let row_id = random_id('r')?;
        c.rows.push(row_id.as_str()).map_err(loro_err)?;
        for (index, col_id) in col_ids.iter().enumerate() {
            let text = cell_text(&c, &row_id, col_id)?;
            if let Some(value) = values.get(index).filter(|value| !value.is_empty()) {
                text.insert(0, value).map_err(loro_err)?;
            }
        }
    }
    write_projection(data)
}

/// The structure, built from `text` first when a table node has none (lazy upgrade).
fn ensure(data: &LoroMap) -> PortResult<Containers> {
    if let Some(existing) = containers(data) {
        return Ok(existing);
    }
    let text = text_of(data, "text")
        .map(|text| text.to_string())
        .unwrap_or_default();
    let parsed = parse_today_table(&text).unwrap_or(TodayTable {
        header: vec![text.trim().to_string()],
        align: vec![None],
        rows: Vec::new(),
    });
    create_today_table_structure(data, &parsed)?;
    containers(data).ok_or_else(|| PortError::new(PortErrorKind::Internal, "Today table missing"))
}

fn insert_row(c: &Containers, index: usize) -> PortResult<()> {
    let at = index.max(1).min(c.rows.len());
    let row_id = random_id('r')?;
    c.rows.insert(at, row_id.as_str()).map_err(loro_err)?;
    for col_id in ids(&c.cols) {
        cell_text(c, &row_id, &col_id)?;
    }
    Ok(())
}

fn insert_column(c: &Containers, index: usize) -> PortResult<()> {
    let at = index.min(c.cols.len());
    let col_id = random_id('c')?;
    c.cols.insert(at, col_id.as_str()).map_err(loro_err)?;
    for row_id in ids(&c.rows) {
        cell_text(c, &row_id, &col_id)?;
    }
    Ok(())
}

fn delete_row(c: &Containers, row: usize) -> PortResult<bool> {
    let row_ids = ids(&c.rows);
    if row < 1 || row >= row_ids.len() {
        return Ok(false);
    }
    c.rows.delete(row, 1).map_err(loro_err)?;
    for col_id in ids(&c.cols) {
        c.cells
            .delete(&cell_key(&row_ids[row], &col_id))
            .map_err(loro_err)?;
    }
    Ok(true)
}

fn delete_column(c: &Containers, col: usize) -> PortResult<bool> {
    let col_ids = ids(&c.cols);
    if col >= col_ids.len() || col_ids.len() <= 1 {
        return Ok(false);
    }
    let col_id = &col_ids[col];
    c.cols.delete(col, 1).map_err(loro_err)?;
    c.align.delete(col_id).map_err(loro_err)?;
    for row_id in ids(&c.rows) {
        c.cells
            .delete(&cell_key(&row_id, col_id))
            .map_err(loro_err)?;
    }
    Ok(true)
}

fn set_align(c: &Containers, col_id: &str, align: Option<TodayTableAlign>) -> PortResult<()> {
    match align {
        Some(value) => c.align.insert(col_id, align_str(value)),
        None => c.align.delete(col_id),
    }
    .map_err(loro_err)
}

fn replace(data: &LoroMap, table: &TodayTable) -> PortResult<()> {
    let Some(c) = containers(data) else {
        return create_today_table_structure(data, table);
    };
    let width = table.header.len().max(1);
    while c.cols.len() < width {
        insert_column(&c, c.cols.len())?;
    }
    while c.cols.len() > width {
        delete_column(&c, c.cols.len() - 1)?;
    }
    let height = table.rows.len() + 1;
    while c.rows.len() < height {
        insert_row(&c, c.rows.len())?;
    }
    while c.rows.len() > height {
        delete_row(&c, c.rows.len() - 1)?;
    }
    let row_ids = ids(&c.rows);
    let col_ids = ids(&c.cols);
    for (row, values) in std::iter::once(&table.header)
        .chain(&table.rows)
        .enumerate()
    {
        for (col, col_id) in col_ids.iter().enumerate() {
            let value = values.get(col).map_or("", String::as_str);
            diff_into_loro_text(&cell_text(&c, &row_ids[row], col_id)?, value)?;
        }
    }
    for (col, col_id) in col_ids.iter().enumerate() {
        set_align(&c, col_id, table.align.get(col).copied().flatten())?;
    }
    Ok(())
}

/// Applies one edit to a table node's data (building its structure first when it has
/// none) and rewrites the projection. `false` when the edit is out of range or a no-op.
pub fn edit_today_table(data: &LoroMap, edit: &TodayTableEdit) -> PortResult<bool> {
    if let TodayTableEdit::Replace(table) = edit {
        replace(data, table)?;
        write_projection(data)?;
        return Ok(true);
    }
    let c = ensure(data)?;
    let changed = match edit {
        TodayTableEdit::Cell { row, col, value } => {
            match (ids(&c.rows).get(*row), ids(&c.cols).get(*col)) {
                (Some(row_id), Some(col_id)) => {
                    diff_into_loro_text(&cell_text(&c, row_id, col_id)?, value)?
                }
                _ => false,
            }
        }
        TodayTableEdit::InsertRow { index } => {
            insert_row(&c, *index)?;
            true
        }
        TodayTableEdit::InsertColumn { index } => {
            insert_column(&c, *index)?;
            true
        }
        TodayTableEdit::DeleteRow { row } => delete_row(&c, *row)?,
        TodayTableEdit::DeleteColumn { col } => delete_column(&c, *col)?,
        TodayTableEdit::MoveRow { from, to } => {
            let len = c.rows.len();
            let valid = *from >= 1 && *to >= 1 && *from < len && *to < len && from != to;
            if valid {
                c.rows.mov(*from, *to).map_err(loro_err)?;
            }
            valid
        }
        TodayTableEdit::MoveColumn { from, to } => {
            let len = c.cols.len();
            let valid = *from < len && *to < len && from != to;
            if valid {
                c.cols.mov(*from, *to).map_err(loro_err)?;
            }
            valid
        }
        TodayTableEdit::Align { col, align } => match ids(&c.cols).get(*col) {
            Some(col_id) => {
                set_align(&c, col_id, *align)?;
                true
            }
            None => false,
        },
        TodayTableEdit::Replace(_) => {
            lody_telemetry::tracing::error!("unexpected TodayTableEdit::Replace after branch");
            return Err(PortError::new(
                PortErrorKind::Internal,
                "unexpected table replace edit",
            ));
        }
    };
    write_projection(data)?;
    Ok(changed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use loro::LoroDoc;

    const GFM: &str = "| a | b |\n| --- | --: |\n| 1 | 2 |";

    /// A node data map with `text` and `kind: table`, as the outline writes it.
    fn table_doc(peer: u64) -> LoroDoc {
        let doc = LoroDoc::new();
        doc.set_peer_id(peer).unwrap();
        let data = doc.get_map("node");
        let text = data.insert_container("text", LoroText::new()).unwrap();
        text.insert(0, GFM).unwrap();
        data.insert("kind", "table").unwrap();
        create_today_table_structure(&data, &parse_today_table(GFM).unwrap()).unwrap();
        doc.commit();
        doc
    }

    fn fork(doc: &LoroDoc, peer: u64) -> LoroDoc {
        let copy = LoroDoc::new();
        copy.set_peer_id(peer).unwrap();
        copy.import(&doc.export(loro::ExportMode::Snapshot).unwrap())
            .unwrap();
        copy
    }

    fn sync(a: &LoroDoc, b: &LoroDoc) {
        a.import(&b.export(loro::ExportMode::all_updates()).unwrap())
            .unwrap();
        b.import(&a.export(loro::ExportMode::all_updates()).unwrap())
            .unwrap();
    }

    fn edit(doc: &LoroDoc, edit: TodayTableEdit) -> bool {
        let changed = edit_today_table(&doc.get_map("node"), &edit).unwrap();
        doc.commit();
        changed
    }

    fn cell(row: usize, col: usize, value: &str) -> TodayTableEdit {
        TodayTableEdit::Cell {
            row,
            col,
            value: value.to_string(),
        }
    }

    fn projection(doc: &LoroDoc) -> String {
        text_of(&doc.get_map("node"), "text").unwrap().to_string()
    }

    #[test]
    fn concurrent_column_inserts_and_cell_edits_keep_a_valid_table() {
        let left = table_doc(1);
        let right = fork(&left, 2);
        edit(&left, TodayTableEdit::InsertColumn { index: 1 });
        edit(&left, cell(0, 1, "L"));
        edit(&right, TodayTableEdit::InsertColumn { index: 2 });
        edit(&right, cell(0, 2, "R"));
        edit(&right, cell(1, 0, "10"));
        edit(&left, cell(1, 1, "x|y"));
        sync(&left, &right);

        let a = read_today_table_structure(&left.get_map("node")).unwrap();
        let b = read_today_table_structure(&right.get_map("node")).unwrap();
        assert_eq!(a, b);
        assert_eq!(a.header.len(), 4);
        for value in ["a", "b", "L", "R"] {
            assert!(a.header.iter().any(|h| h == value), "{a:?}");
        }
        for value in ["10", "x|y", "2"] {
            assert!(a.rows[0].iter().any(|v| v == value), "{a:?}");
        }
        // The projection is the canonical GFM of the merged structure after the next write.
        edit(&left, cell(1, 0, "10"));
        assert_eq!(parse_today_table(&projection(&left)), Some(a));
    }

    #[test]
    fn an_old_text_table_gets_its_structure_on_the_first_edit() {
        let doc = LoroDoc::new();
        let data = doc.get_map("node");
        let text = data.insert_container("text", LoroText::new()).unwrap();
        text.insert(0, GFM).unwrap();
        data.insert("kind", "table").unwrap();
        doc.commit();
        assert!(!has_today_table_structure(&data));
        assert_eq!(read_today_table(&data), parse_today_table(GFM));

        assert!(edit(&doc, cell(1, 1, "3")));
        assert!(has_today_table_structure(&data));
        assert_eq!(projection(&doc), "| a | b |\n| --- | --: |\n| 1 | 3 |");
        // The header row is never deleted.
        assert!(!edit(&doc, TodayTableEdit::DeleteRow { row: 0 }));
    }

    #[test]
    fn replace_keeps_row_and_column_identity_by_position() {
        let left = table_doc(1);
        let right = fork(&left, 2);
        edit(
            &left,
            TodayTableEdit::Replace(TodayTable {
                header: vec!["a".into(), "b".into()],
                align: vec![None, Some(TodayTableAlign::Right)],
                rows: vec![vec!["1".into(), "2".into()], vec!["5".into(), "6".into()]],
            }),
        );
        edit(&right, cell(1, 0, "1!"));
        sync(&left, &right);
        let table = read_today_table_structure(&left.get_map("node")).unwrap();
        assert_eq!(
            table.rows,
            vec![
                vec!["1!".to_string(), "2".into()],
                vec!["5".into(), "6".into()]
            ]
        );
    }
}
