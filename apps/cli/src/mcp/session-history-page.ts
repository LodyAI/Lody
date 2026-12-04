import { estimateTextTokens } from '@lody/shared';
import { LodyOperationStoreError } from '@/orchestration/operation-store';
import { fitHeadTailChars, truncateUtf8HeadTail } from '@/orchestration/output-preview';

/**
 * Pure response builder for the MCP `session_history` tool.
 *
 * `limit` is applied by the caller (displayable turns); this builder only owns
 * the 128 KiB byte cap and the cursor. A trimmed page must still advertise the
 * older entries it dropped, otherwise they become unreachable: `hasOlder` is
 * recomputed after every trim, not frozen from the pre-trim page.
 */

/** Backward pages end before a position/cursor; forward pages resume from/after one. */
export type SessionHistoryCursor =
  | { v: 1; sessionId: string; beforeIndex: number }
  | { v: 1; sessionId: string; fromIndex: number }
  | { v: 2; sessionId: string; beforeCursor: string }
  | { v: 2; sessionId: string; afterCursor: string };

export type ParsedSessionHistoryCursor =
  | { readonly kind: 'position'; readonly value: number }
  | { readonly kind: 'opaque'; readonly value: string };

export type SessionHistoryPageEntry = {
  index: number;
  id: string;
  role: string;
  author?: unknown;
  timestamp: string;
  completedAt?: string;
  text: string;
  /** This entry belongs to a failed turn; cheap programs need not match text. */
  isError?: true;
  /** Normalized cause for a failed turn, when a chat_failed notice recorded one. */
  errorReason?: import('@lody/shared').LodyFailureReason;
  /** Set when a caller's per-entry `maxChars` or page budget cut the text. */
  truncated?: true;
  originalChars?: number;
  omittedBytes?: number;
};

export type SessionHistoryPageRequest = {
  sessionId: string;
  /** Displayable entries in ascending order. */
  entries: readonly SessionHistoryPageEntry[];
  /** Optional opaque per-entry cursors aligned with `entries` for cursor-addressed backends. */
  entryCursors?: readonly string[];
  /** The store still has raw rows older than this page. */
  hasOlder: boolean;
  maxBytes: number;
  /** Optional total estimated-token cap for the page response. */
  maxTokens?: number;
  /**
   * Forward pages read oldest-first from a start position or opaque cursor.
   * `nextPosition` / `nextCursor` resumes after this page even at the end.
   */
  forward?: { nextPosition?: number; nextCursor?: string };
};

export type SessionHistoryPageResponse = {
  sessionId: string;
  items: SessionHistoryPageEntry[];
  nextCursor?: string;
};

export const jsonBytes = (value: unknown): number =>
  Buffer.byteLength(JSON.stringify(value), 'utf8');

export const encodeSessionHistoryCursor = (cursor: SessionHistoryCursor): string =>
  Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');

const invalidCursorError = (): LodyOperationStoreError =>
  new LodyOperationStoreError(
    'CURSOR_INVALID',
    'History cursor is malformed, belongs to a different Session, or was issued for the other direction.',
    false
  );

const decodeSessionHistoryCursorAny = (
  cursor: string,
  sessionId: string,
  direction: 'backward' | 'forward'
): ParsedSessionHistoryCursor => {
  try {
    const value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as Record<
      string,
      unknown
    >;
    if (value.sessionId !== sessionId) throw new Error('session mismatch');
    if (value.v === 1) {
      const key = direction === 'backward' ? 'beforeIndex' : 'fromIndex';
      const position = value[key];
      if (typeof position !== 'number' || !Number.isInteger(position) || position < 0) {
        throw new Error('position mismatch');
      }
      return { kind: 'position', value: position };
    }
    if (value.v === 2) {
      const key = direction === 'backward' ? 'beforeCursor' : 'afterCursor';
      const opaque = value[key];
      if (typeof opaque !== 'string' || !opaque.trim()) {
        throw new Error('cursor mismatch');
      }
      return { kind: 'opaque', value: opaque };
    }
    throw new Error('version mismatch');
  } catch {
    throw invalidCursorError();
  }
};

export const parseSessionHistoryCursor = (
  cursor: string | undefined,
  sessionId: string,
  newestBeforeIndex: number
): number => {
  if (!cursor) return newestBeforeIndex;
  const parsed = decodeSessionHistoryCursorAny(cursor, sessionId, 'backward');
  if (parsed.kind !== 'position') throw invalidCursorError();
  return parsed.value;
};

/** Forward cursors start at a raw position; omitted means the oldest entry. */
export const parseSessionHistoryForwardCursor = (
  cursor: string | undefined,
  sessionId: string
): number => {
  if (!cursor) return 0;
  const parsed = decodeSessionHistoryCursorAny(cursor, sessionId, 'forward');
  if (parsed.kind !== 'position') throw invalidCursorError();
  return parsed.value;
};

/** Parse either a v1 numeric position cursor or a v2 opaque turn cursor. */
export const parseSessionHistoryAnyCursor = (
  cursor: string | undefined,
  sessionId: string,
  direction: 'backward' | 'forward'
): ParsedSessionHistoryCursor | undefined =>
  cursor ? decodeSessionHistoryCursorAny(cursor, sessionId, direction) : undefined;

export const truncateSessionHistoryText = truncateUtf8HeadTail;

export function buildSessionHistoryPage(
  request: SessionHistoryPageRequest
): SessionHistoryPageResponse {
  let rows = request.entries.map((entry, idx) => ({
    item: { ...entry },
    cursor: request.entryCursors?.[idx],
  }));
  let trimmed = false;
  const hasOlder = () => request.hasOlder || trimmed;
  const forward = request.forward;
  const useOpaque =
    Boolean(request.entryCursors?.length) ||
    (forward !== undefined && forward.nextPosition === undefined);
  const makeResponse = (): SessionHistoryPageResponse => {
    const items = rows.map((row) => row.item);
    if (forward) {
      if (useOpaque) {
        const afterCursor = trimmed
          ? rows.at(-1)?.cursor
          : (forward.nextCursor ?? rows.at(-1)?.cursor);
        return {
          sessionId: request.sessionId,
          items,
          ...(afterCursor
            ? {
                nextCursor: encodeSessionHistoryCursor({
                  v: 2,
                  sessionId: request.sessionId,
                  afterCursor,
                }),
              }
            : {}),
        };
      }
      const lastIndex = items.at(-1)?.index;
      // A trimmed forward page resumes at the first dropped entry.
      const fromIndex =
        trimmed && typeof lastIndex === 'number' ? lastIndex + 1 : (forward.nextPosition ?? 0);
      return {
        sessionId: request.sessionId,
        items,
        nextCursor: encodeSessionHistoryCursor({ v: 1, sessionId: request.sessionId, fromIndex }),
      };
    }
    if (useOpaque) {
      const firstCursor = rows[0]?.cursor;
      return {
        sessionId: request.sessionId,
        items,
        ...(hasOlder() && firstCursor
          ? {
              nextCursor: encodeSessionHistoryCursor({
                v: 2,
                sessionId: request.sessionId,
                beforeCursor: firstCursor,
              }),
            }
          : {}),
      };
    }
    const firstIndex = typeof items[0]?.index === 'number' ? (items[0].index as number) : undefined;
    return {
      sessionId: request.sessionId,
      items,
      ...(hasOlder() && firstIndex !== undefined
        ? {
            nextCursor: encodeSessionHistoryCursor({
              v: 1,
              sessionId: request.sessionId,
              beforeIndex: firstIndex,
            }),
          }
        : {}),
    };
  };

  const exceedsBudget = (response: SessionHistoryPageResponse): boolean => {
    const serialized = JSON.stringify(response);
    if (Buffer.byteLength(serialized, 'utf8') > request.maxBytes) return true;
    if (request.maxTokens !== undefined && estimateTextTokens(serialized) > request.maxTokens)
      return true;
    return false;
  };

  while (rows.length > 1 && exceedsBudget(makeResponse())) {
    if (forward) {
      rows.pop();
      trimmed = true;
      continue;
    }
    rows.shift();
    trimmed = true;
  }
  if (rows.length === 1 && exceedsBudget(makeResponse())) {
    const first = rows[0]!;
    const entry = first.item;
    const originalText = entry.text;
    const originalBytes = Buffer.byteLength(originalText, 'utf8');
    const chars = Array.from(originalText);
    const best = fitHeadTailChars(chars, '\n…\n', (text) => {
      rows = [{ ...first, item: { ...entry, text, truncated: true, omittedBytes: originalBytes } }];
      return !exceedsBudget(makeResponse());
    });
    const omittedBytes = originalBytes - Buffer.byteLength(best.head + best.tail, 'utf8');
    rows = [{ ...first, item: { ...entry, text: best.text, truncated: true, omittedBytes } }];
  }
  return makeResponse();
}
