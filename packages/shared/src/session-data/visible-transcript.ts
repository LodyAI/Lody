import type { SessionHistoryDirectoryPage, SessionHistoryReader } from './types';
import type { SessionDirectoryRow, SessionTurn, SessionTurnRead } from './domain';

// # Shared visible-transcript paging
//
// This is session business logic, not a storage capability, so it lives once for
// every backend and is called by the CLI/MCP instead of being a method on the
// reader. `limit` counts displayable turns; position-addressed readers use raw
// positions while cursor-addressed readers (Roost) use opaque per-turn cursors,
// so hidden/empty rows never shift the caller and a tail of hidden rows is never
// reported as an empty history.

export type VisibleTranscriptRequest = {
  readonly limit: number;
  /**
   * `backward` (default) pages newest-first: the cursor is the raw position or
   * opaque turn cursor the next older page ends before. `forward` pages
   * oldest-first: the cursor is the raw position or opaque turn cursor the next
   * page resumes after, and is returned even at the end so a caller can resume
   * after later turns are appended.
   */
  readonly direction?: 'backward' | 'forward';
  /** Raw position or opaque turn cursor from a previous page; omit for newest/oldest. */
  readonly cursor?: string;
  /** Decides whether a raw turn is part of the displayable transcript. */
  readonly isVisible: (turn: SessionTurn) => boolean;
};

export type VisibleTranscriptPage = {
  readonly turns: readonly SessionTurn[];
  /** Raw position of each turn in `turns`, aligned by index (position-addressed backends). */
  readonly positions: readonly number[];
  /** Opaque per-turn cursors aligned with `turns` (cursor-addressed backends). */
  readonly cursors?: readonly string[];
  readonly nextCursor?: string;
  readonly hasMore: boolean;
};

const isNumericCursor = (cursor: string): boolean => /^(0|[1-9]\d{0,15})$/.test(cursor);

const parseCursor = (cursor: string | undefined, total: number, fallback = total): number => {
  if (cursor === undefined) return fallback;
  const parsed = Number.parseInt(cursor, 10);
  if (!Number.isFinite(parsed)) return total;
  return Math.max(0, Math.min(total, parsed));
};

async function readRowsBatch(
  reader: SessionHistoryReader,
  rows: readonly SessionDirectoryRow[]
): Promise<Map<string, SessionTurnRead>> {
  const turnIds: string[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    if (row.state !== 'ready' || !row.turnId || seen.has(row.turnId)) continue;
    seen.add(row.turnId);
    turnIds.push(row.turnId);
  }
  const map = new Map<string, SessionTurnRead>();
  if (!turnIds.length) return map;
  if (reader.readTurns) {
    const reads = await reader.readTurns(turnIds);
    turnIds.forEach((id, index) => {
      const read = reads[index];
      if (read) map.set(id, read);
    });
    return map;
  }
  const reads = await Promise.all(turnIds.map((id) => reader.readTurn(id)));
  turnIds.forEach((id, index) => {
    const read = reads[index];
    if (read) map.set(id, read);
  });
  return map;
}

const rowCursorOf = (row: SessionDirectoryRow): string | undefined => row.cursor ?? row.turnId;

async function pageBackwardByCursor(
  reader: SessionHistoryReader,
  request: VisibleTranscriptRequest,
  limit: number,
  initialPage: SessionHistoryDirectoryPage
): Promise<VisibleTranscriptPage> {
  const batchSize = Math.min(100, Math.max(limit * 2, 16));
  const selected: Array<{ turn: SessionTurn; cursor: string }> = [];
  const seenCursors = new Set<string>();
  if (request.cursor) seenCursors.add(request.cursor);
  let page: SessionHistoryDirectoryPage | undefined = initialPage;
  let hasMore = false;

  while (page) {
    const reads = await readRowsBatch(reader, page.rows);
    for (let index = page.rows.length - 1; index >= 0; index -= 1) {
      const row = page.rows[index];
      if (!row?.turnId || row.state !== 'ready') continue;
      const read = reads.get(row.turnId);
      if (!read || read.state !== 'ready' || !request.isVisible(read.turn)) continue;
      if (selected.length >= limit) {
        hasMore = true;
        break;
      }
      const cursor = rowCursorOf(row);
      if (cursor !== undefined) {
        selected.push({ turn: read.turn, cursor });
      }
    }
    if (hasMore || !page.hasMoreOlder || !page.cursor || !reader.readOlderDirectoryPage) break;
    if (seenCursors.has(page.cursor)) break;
    seenCursors.add(page.cursor);
    page = await reader.readOlderDirectoryPage(page.cursor, batchSize);
  }

  const ordered = selected.reverse();
  const nextCursor = hasMore ? ordered[0]?.cursor : undefined;
  return {
    turns: ordered.map((entry) => entry.turn),
    positions: [],
    cursors: ordered.map((entry) => entry.cursor),
    ...(nextCursor !== undefined ? { nextCursor } : {}),
    hasMore: hasMore && nextCursor !== undefined,
  };
}

async function pageForwardByCursor(
  reader: SessionHistoryReader,
  request: VisibleTranscriptRequest,
  limit: number,
  initialPage: SessionHistoryDirectoryPage
): Promise<VisibleTranscriptPage> {
  const batchSize = Math.min(100, Math.max(limit * 2, 16));
  const turns: SessionTurn[] = [];
  const cursors: string[] = [];
  const seenCursors = new Set<string>();
  if (request.cursor) seenCursors.add(request.cursor);
  let page: SessionHistoryDirectoryPage | undefined = initialPage;
  let lastScannedCursor = request.cursor;
  let hasMore = false;

  while (page) {
    const reads = await readRowsBatch(reader, page.rows);
    for (const row of page.rows) {
      const rowCursor = rowCursorOf(row);
      if (row.state !== 'ready' || !row.turnId) {
        if (rowCursor) lastScannedCursor = rowCursor;
        continue;
      }
      const read = reads.get(row.turnId);
      if (!read || read.state !== 'ready' || !request.isVisible(read.turn)) {
        if (rowCursor) lastScannedCursor = rowCursor;
        continue;
      }
      if (turns.length >= limit) {
        hasMore = true;
        break;
      }
      if (rowCursor) {
        turns.push(read.turn);
        cursors.push(rowCursor);
        lastScannedCursor = rowCursor;
      }
    }
    if (hasMore || !page.hasMoreNewer || !page.forwardCursor || !reader.readNewerDirectoryPage) {
      break;
    }
    if (seenCursors.has(page.forwardCursor)) break;
    seenCursors.add(page.forwardCursor);
    page = await reader.readNewerDirectoryPage(page.forwardCursor, batchSize);
  }

  const nextCursor = hasMore ? cursors.at(-1) : lastScannedCursor;
  return {
    turns,
    positions: [],
    cursors,
    ...(nextCursor !== undefined ? { nextCursor } : {}),
    hasMore,
  };
}

export async function pageVisibleTranscript(
  reader: SessionHistoryReader,
  request: VisibleTranscriptRequest
): Promise<VisibleTranscriptPage> {
  const limit = Math.max(0, Math.floor(request.limit));
  if (limit === 0) return { turns: [], positions: [], hasMore: false };

  const batchSize = Math.min(100, Math.max(limit * 2, 16));
  const cursorIsOpaque = request.cursor !== undefined && !isNumericCursor(request.cursor);

  if (request.direction === 'forward') {
    if (
      reader.readOldestDirectoryPage &&
      reader.readNewerDirectoryPage &&
      (request.cursor === undefined || cursorIsOpaque)
    ) {
      const firstPage = request.cursor
        ? await reader.readNewerDirectoryPage(request.cursor, batchSize)
        : await reader.readOldestDirectoryPage(batchSize);
      if (cursorIsOpaque || firstPage.startPosition === undefined) {
        return pageForwardByCursor(reader, request, limit, firstPage);
      }
    }
    const total = await reader.count();
    return pageForward(reader, request, limit, total);
  }

  if (
    reader.readLatestDirectoryPage &&
    reader.readOlderDirectoryPage &&
    (request.cursor === undefined || cursorIsOpaque)
  ) {
    const firstPage = request.cursor
      ? await reader.readOlderDirectoryPage(request.cursor, batchSize)
      : await reader.readLatestDirectoryPage(batchSize);
    if (cursorIsOpaque || firstPage.startPosition === undefined) {
      return pageBackwardByCursor(reader, request, limit, firstPage);
    }
  }

  const total = await reader.count();
  let index = parseCursor(request.cursor, total) - 1;
  const page: Array<{ index: number; turn: SessionTurn }> = [];
  let hasMore = false;
  for (; index >= 0; index -= 1) {
    const read = await reader.readAt(index);
    if (read.state !== 'ready' || !request.isVisible(read.turn)) continue;
    if (page.length >= limit) {
      hasMore = true;
      break;
    }
    page.push({ index, turn: read.turn });
  }
  const nextCursor = index + 1 > 0 ? String(index + 1) : undefined;
  const ordered = page.reverse();
  return {
    turns: ordered.map((entry) => entry.turn),
    positions: ordered.map((entry) => entry.index),
    ...(nextCursor !== undefined ? { nextCursor } : {}),
    hasMore: hasMore && nextCursor !== undefined,
  };
}

async function pageForward(
  reader: SessionHistoryReader,
  request: VisibleTranscriptRequest,
  limit: number,
  total: number
): Promise<VisibleTranscriptPage> {
  let index = parseCursor(request.cursor, total, 0);
  const turns: SessionTurn[] = [];
  const positions: number[] = [];
  let hasMore = false;
  for (; index < total; index += 1) {
    const read = await reader.readAt(index);
    if (read.state !== 'ready' || !request.isVisible(read.turn)) continue;
    if (turns.length >= limit) {
      hasMore = true;
      break;
    }
    turns.push(read.turn);
    positions.push(index);
  }
  return { turns, positions, nextCursor: String(index), hasMore };
}
