import { LoroMap, LoroMovableList, LoroText } from 'loro-crdt';
import {
  parseTodayTable,
  serializeTodayTable,
  type TodayTable,
  type TodayTableAlign,
} from './today-rich-node';

/**
 * Structured Today tables (.agents/docs/today-rich-nodes.md §1, owner decision
 * 2026-12-17). A table node's data map holds a `table` LoroMap:
 *
 * - `cols`: LoroMovableList of column ids; `rows`: LoroMovableList of row ids,
 *   `rows[0]` being the header row.
 * - `cells`: LoroMap from `<rowId>:<colId>` to a LoroText; a missing cell reads
 *   as empty and is created on its first edit.
 * - `align`: LoroMap from column id to `'left' | 'center' | 'right'`.
 *
 * The node's `text` holds the GFM projection, rewritten (by diff) in the same
 * commit as every change made here, for agents and clients that predate the
 * structure. Readers that know `table` ignore `text`. The Rust port in
 * `lody-core::today` mirrors these functions.
 */
export const TODAY_TABLE_KEY = 'table';

const ID_ALPHABET = '0123456789abcdefghjkmnpqrstvwxyz';

function randomId(prefix: 'r' | 'c'): string {
  const bytes = crypto.getRandomValues(new Uint8Array(10));
  let id = `${prefix}_`;
  for (const byte of bytes) id += ID_ALPHABET[byte % 32]!;
  return id;
}

const cellKey = (rowId: string, colId: string) => `${rowId}:${colId}`;
const ALIGNS: readonly unknown[] = ['left', 'center', 'right'];

type TableContainers = {
  map: LoroMap;
  cols: LoroMovableList;
  rows: LoroMovableList;
  cells: LoroMap;
  align: LoroMap;
};

function containers(data: LoroMap): TableContainers | undefined {
  const map = data.get(TODAY_TABLE_KEY);
  if (!(map instanceof LoroMap)) return undefined;
  const cols = map.get('cols');
  const rows = map.get('rows');
  const cells = map.get('cells');
  const align = map.get('align');
  if (
    !(cols instanceof LoroMovableList) ||
    !(rows instanceof LoroMovableList) ||
    !(cells instanceof LoroMap) ||
    !(align instanceof LoroMap)
  ) {
    return undefined;
  }
  return { map, cols, rows, cells, align };
}

const ids = (list: LoroMovableList): string[] =>
  (list.toArray() as unknown[]).filter((value): value is string => typeof value === 'string');

/** True when the node data holds a structured table. */
export function hasTodayTableStructure(data: LoroMap): boolean {
  return containers(data) !== undefined;
}

/** The table a node's data holds, or undefined when it has no structure. */
export function readTodayTableStructure(data: LoroMap): TodayTable | undefined {
  const c = containers(data);
  if (!c) return undefined;
  const colIds = ids(c.cols);
  const rowIds = ids(c.rows);
  const cell = (rowId: string, colId: string) => {
    const value = c.cells.get(cellKey(rowId, colId));
    return value instanceof LoroText ? value.toString() : '';
  };
  const [headerId, ...bodyIds] = rowIds;
  return {
    header: colIds.map((colId) => (headerId ? cell(headerId, colId) : '')),
    align: colIds.map((colId) => {
      const value = c.align.get(colId);
      return ALIGNS.includes(value) ? (value as TodayTableAlign) : null;
    }),
    rows: bodyIds.map((rowId) => colIds.map((colId) => cell(rowId, colId))),
  };
}

/** Minimal splice turning `text` into `next` (common prefix and suffix kept). */
export function diffIntoLoroText(text: LoroText, next: string): boolean {
  const current = text.toString();
  if (current === next) return false;
  let start = 0;
  const max = Math.min(current.length, next.length);
  while (start < max && current[start] === next[start]) start += 1;
  let endCurrent = current.length;
  let endNext = next.length;
  while (endCurrent > start && endNext > start && current[endCurrent - 1] === next[endNext - 1]) {
    endCurrent -= 1;
    endNext -= 1;
  }
  if (endCurrent > start) text.delete(start, endCurrent - start);
  if (endNext > start) text.insert(start, next.slice(start, endNext));
  return true;
}

function writeProjection(data: LoroMap): void {
  const table = readTodayTableStructure(data);
  const text = data.get('text');
  if (table && text instanceof LoroText) diffIntoLoroText(text, serializeTodayTable(table));
}

function cellText(c: TableContainers, rowId: string, colId: string): LoroText {
  const key = cellKey(rowId, colId);
  const existing = c.cells.get(key);
  return existing instanceof LoroText ? existing : c.cells.setContainer(key, new LoroText());
}

/**
 * Build the structure from a table on a node without one (a new table node,
 * or one whose `text` predates the structure), then write the projection.
 */
export function createTodayTableStructure(data: LoroMap, table: TodayTable): void {
  const map = data.setContainer(TODAY_TABLE_KEY, new LoroMap());
  const cols = map.setContainer('cols', new LoroMovableList());
  const rows = map.setContainer('rows', new LoroMovableList());
  map.setContainer('cells', new LoroMap());
  const align = map.setContainer('align', new LoroMap());
  const colIds = table.header.map(() => randomId('c'));
  colIds.forEach((id, index) => {
    cols.push(id);
    const value = table.align[index];
    if (value) align.set(id, value);
  });
  const c = containers(data)!;
  for (const values of [table.header, ...table.rows]) {
    const rowId = randomId('r');
    rows.push(rowId);
    colIds.forEach((colId, index) => {
      const value = values[index] ?? '';
      const text = cellText(c, rowId, colId);
      if (value) text.insert(0, value);
    });
  }
  writeProjection(data);
}

/** The structure, building it from `text` first when a table node has none. */
function ensure(data: LoroMap): TableContainers | undefined {
  const existing = containers(data);
  if (existing) return existing;
  const text = data.get('text');
  const parsed = parseTodayTable(text instanceof LoroText ? text.toString() : '') ?? {
    header: [''],
    align: [null],
    rows: [],
  };
  createTodayTableStructure(data, parsed);
  return containers(data);
}

/** Set one cell (row 0 is the header) by a minimal text edit. False when out of range. */
export function setTodayTableStructureCell(
  data: LoroMap,
  row: number,
  col: number,
  value: string
): boolean {
  const c = ensure(data);
  if (!c) return false;
  const rowId = ids(c.rows)[row];
  const colId = ids(c.cols)[col];
  if (rowId === undefined || colId === undefined) return false;
  const changed = diffIntoLoroText(cellText(c, rowId, colId), value);
  writeProjection(data);
  return changed;
}

/** Insert an empty body row at `index` (1..rows; the header stays first). */
export function insertTodayTableRow(data: LoroMap, index: number): boolean {
  const c = ensure(data);
  if (!c) return false;
  const length = c.rows.length;
  const at = Math.min(Math.max(index, 1), length);
  const rowId = randomId('r');
  c.rows.insert(at, rowId);
  for (const colId of ids(c.cols)) cellText(c, rowId, colId);
  writeProjection(data);
  return true;
}

/** Insert an empty column at `index`. */
export function insertTodayTableColumn(data: LoroMap, index: number): boolean {
  const c = ensure(data);
  if (!c) return false;
  const at = Math.min(Math.max(index, 0), c.cols.length);
  const colId = randomId('c');
  c.cols.insert(at, colId);
  for (const rowId of ids(c.rows)) cellText(c, rowId, colId);
  writeProjection(data);
  return true;
}

/** Delete a body row (never the header). */
export function deleteTodayTableRow(data: LoroMap, row: number): boolean {
  const c = ensure(data);
  if (!c || row < 1 || row >= c.rows.length) return false;
  const rowId = ids(c.rows)[row]!;
  c.rows.delete(row, 1);
  for (const colId of ids(c.cols)) c.cells.delete(cellKey(rowId, colId));
  writeProjection(data);
  return true;
}

/** Delete a column; the last column stays. */
export function deleteTodayTableColumn(data: LoroMap, col: number): boolean {
  const c = ensure(data);
  if (!c || col < 0 || col >= c.cols.length || c.cols.length <= 1) return false;
  const colId = ids(c.cols)[col]!;
  c.cols.delete(col, 1);
  c.align.delete(colId);
  for (const rowId of ids(c.rows)) c.cells.delete(cellKey(rowId, colId));
  writeProjection(data);
  return true;
}

/** Move a body row or a column within the table. */
export function moveTodayTableRow(data: LoroMap, from: number, to: number): boolean {
  const c = ensure(data);
  if (!c || from < 1 || to < 1 || from >= c.rows.length || to >= c.rows.length) return false;
  if (from === to) return false;
  c.rows.move(from, to);
  writeProjection(data);
  return true;
}

export function moveTodayTableColumn(data: LoroMap, from: number, to: number): boolean {
  const c = ensure(data);
  if (!c || from < 0 || to < 0 || from >= c.cols.length || to >= c.cols.length) return false;
  if (from === to) return false;
  c.cols.move(from, to);
  writeProjection(data);
  return true;
}

export function setTodayTableAlign(data: LoroMap, col: number, align: TodayTableAlign): boolean {
  const c = ensure(data);
  const colId = c && ids(c.cols)[col];
  if (!c || colId === undefined) return false;
  if (align) c.align.set(colId, align);
  else c.align.delete(colId);
  writeProjection(data);
  return true;
}

/**
 * Replace the whole table (an agent's or a paste's GFM) while keeping row and
 * column ids by position: cells change by minimal edits, extra rows and
 * columns are added or removed at the end.
 */
export function replaceTodayTableStructure(data: LoroMap, table: TodayTable): void {
  const c = containers(data);
  if (!c) {
    createTodayTableStructure(data, table);
    return;
  }
  const width = Math.max(1, table.header.length);
  while (c.cols.length < width) insertTodayTableColumn(data, c.cols.length);
  while (c.cols.length > width) deleteTodayTableColumn(data, c.cols.length - 1);
  const height = table.rows.length + 1;
  while (c.rows.length < height) insertTodayTableRow(data, c.rows.length);
  while (c.rows.length > height) deleteTodayTableRow(data, c.rows.length - 1);
  const rowIds = ids(c.rows);
  const colIds = ids(c.cols);
  [table.header, ...table.rows].forEach((values, row) => {
    colIds.forEach((colId, col) => {
      diffIntoLoroText(cellText(c, rowIds[row]!, colId), values[col] ?? '');
    });
  });
  colIds.forEach((colId, col) => {
    const value = table.align[col] ?? null;
    if (value) c.align.set(colId, value);
    else c.align.delete(colId);
  });
  writeProjection(data);
}
