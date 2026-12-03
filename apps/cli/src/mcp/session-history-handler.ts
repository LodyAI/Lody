import { describeChatFailure, readChatFailureNotice } from '@lody/shared';
import { pageVisibleTranscript, type SessionHistoryReader } from '@lody/shared/session-data';
import { isVisibleTranscriptTurn, toSessionTranscriptEntry } from '@/commands/session';
import { LodyOperationStoreError } from '@/orchestration/operation-store';
import { assistantOutputText } from '@/orchestration/coordinator-model';
import {
  buildSessionHistoryPage,
  parseSessionHistoryAnyCursor,
  type SessionHistoryPageEntry,
  type SessionHistoryPageResponse,
} from './session-history-page';

/**
 * The production composition behind the MCP `session_history` tool: parse the
 * opaque cursor, page the displayable transcript through the session-data
 * reader and apply the 128 KiB byte cap. It is split from the tool handler (which
 * only resolves auth/workspace/manager) so this exact logic can be regression
 * tested against real Loro and Roost readers without the auth/manager wiring.
 */
export type SessionHistoryReadFilters = {
  /** `backward` (default) pages newest-first; `forward` pages oldest-first. */
  direction?: 'backward' | 'forward';
  role?: 'user' | 'assistant';
  /** Only entries at or after this instant. */
  since?: string;
  /** Per-entry character cap; longer text is truncated, never dropped. */
  maxChars?: number;
  /** Return each entry's complete author record instead of the compact one. */
  verbose?: boolean;
};

/**
 * Who wrote an entry, without routing and configuration fields: kind, name, Role and
 * model name. An author from another Session keeps its Session and Turn, which name
 * the source an agent-origin input came from.
 */
export const compactHistoryAuthor = (author: unknown, sessionId: string): unknown => {
  if (typeof author !== 'object' || author === null) return author;
  const record = author as Record<string, unknown>;
  const text = (value: unknown) => (typeof value === 'string' ? value : undefined);
  const nested = (value: unknown, key: string) =>
    typeof value === 'object' && value !== null
      ? text((value as Record<string, unknown>)[key])
      : undefined;
  const name = text(record.name);
  const role = nested(record.role, 'name');
  const model = nested(record.model, 'name') ?? nested(record.model, 'id');
  const source = text(record.sessionId);
  const externalSource = record.kind === 'external' ? text(record.source) : undefined;
  const label = record.kind === 'external' ? text(record.label) : undefined;
  const artifact = record.kind === 'external' ? text(record.artifact) : undefined;
  return {
    kind: record.kind,
    ...(name ? { name } : {}),
    ...(role ? { role } : {}),
    ...(model ? { model } : {}),
    ...(externalSource ? { source: externalSource } : {}),
    ...(label ? { label } : {}),
    ...(artifact ? { artifact } : {}),
    ...(source && source !== sessionId
      ? { sessionId: source, ...(text(record.turnId) ? { turnId: record.turnId } : {}) }
      : {}),
  };
};

const capEntryText = (entry: SessionHistoryPageEntry, maxChars: number | undefined) => {
  if (maxChars === undefined) return entry;
  const characters = Array.from(entry.text);
  if (characters.length <= maxChars) return entry;
  return {
    ...entry,
    text: characters.slice(0, maxChars).join(''),
    truncated: true as const,
    originalChars: characters.length,
  };
};

const FAILURE_NOTICE_SCAN_ROWS = 16;

/** Read the system-notice rows between a failed user Turn and the next input. */
const readFollowingChatFailure = async (
  history: SessionHistoryReader,
  target: { readonly position?: number; readonly cursor?: string }
): Promise<ReturnType<typeof readChatFailureNotice>> => {
  const notices: import('@lody/shared/session-data').SessionTurn[] = [];
  if (target.cursor && history.readNewerDirectoryPage) {
    const newer = await history.readNewerDirectoryPage(target.cursor, FAILURE_NOTICE_SCAN_ROWS);
    for (const row of newer.rows) {
      if (row.state !== 'ready' || !row.turnId) continue;
      if (row.scalars?.role === 'user') break;
      if (row.scalars?.role === 'system') {
        const read = await history.readTurn(row.turnId);
        if (read.state === 'ready' && read.turn.role === 'system') notices.push(read.turn);
      }
    }
    return readChatFailureNotice(notices);
  }
  if (target.position === undefined) return undefined;
  const total = await history.count();
  const end = Math.min(total, target.position + FAILURE_NOTICE_SCAN_ROWS);
  for (let index = target.position + 1; index < end; index += 1) {
    const read = await history.readAt(index);
    if (read.state !== 'ready') continue;
    if (read.turn.role === 'user') break;
    if (read.turn.role === 'system') notices.push(read.turn);
  }
  return readChatFailureNotice(notices);
};

export async function buildSessionHistoryForReader(
  params: {
    sessionId: string;
    history: SessionHistoryReader;
    limit: number;
    cursor?: string;
    maxBytes: number;
  } & SessionHistoryReadFilters
): Promise<SessionHistoryPageResponse> {
  const forward = params.direction === 'forward';
  const sinceMs = params.since === undefined ? undefined : Date.parse(params.since);
  const isVisible = (turn: Parameters<typeof isVisibleTranscriptTurn>[0]) =>
    isVisibleTranscriptTurn(turn) &&
    (params.role === undefined || turn.role === params.role) &&
    (sinceMs === undefined || Date.parse(turn.timestamp) >= sinceMs);
  const parsedCursor = parseSessionHistoryAnyCursor(
    params.cursor,
    params.sessionId,
    forward ? 'forward' : 'backward'
  );
  const cursorArg =
    parsedCursor?.kind === 'opaque'
      ? parsedCursor.value
      : parsedCursor?.kind === 'position'
        ? String(parsedCursor.value)
        : undefined;
  const page = await pageVisibleTranscript(params.history, {
    limit: params.limit,
    ...(forward ? { direction: 'forward' as const } : {}),
    ...(cursorArg !== undefined ? { cursor: cursorArg } : {}),
    isVisible,
  });
  const isOpaquePage = Boolean(page.cursors && page.positions.length === 0);
  const formattedEntries: Array<{
    entry: SessionHistoryPageEntry;
    turn: (typeof page.turns)[number];
    cursor?: string;
  }> = [];
  page.turns.forEach((turn, offset) => {
    const formatted = toSessionTranscriptEntry(page.positions[offset] ?? offset, turn);
    if (formatted) {
      formattedEntries.push({
        entry: capEntryText(formatted, params.maxChars),
        turn,
        cursor: page.cursors?.[offset],
      });
    }
  });
  const failedTurns = new Map<string, ReturnType<typeof describeChatFailure>>();
  for (const [offset, turn] of page.turns.entries()) {
    if (turn.role !== 'user' || turn.status !== 'failed') continue;
    const notice = await readFollowingChatFailure(params.history, {
      position: page.positions[offset],
      cursor: page.cursors?.[offset],
    }).catch(() => undefined);
    const noticeAt = notice?.at ? Date.parse(notice.at) : Number.NaN;
    const turnAt = Date.parse(turn.timestamp);
    failedTurns.set(
      turn.id,
      describeChatFailure(
        notice,
        Number.isFinite(noticeAt) ? noticeAt : Number.isFinite(turnAt) ? turnAt : Date.now()
      )
    );
  }
  const entries = formattedEntries.map(({ entry, turn }) => {
    const failure =
      turn.role === 'assistant' && turn.userTurnId
        ? failedTurns.get(turn.userTurnId)
        : failedTurns.get(turn.id);
    const authored =
      params.verbose || !('author' in entry)
        ? entry
        : { ...entry, author: compactHistoryAuthor(entry.author, params.sessionId) };
    return failure
      ? { ...authored, isError: true as const, errorReason: failure.reason }
      : authored;
  });
  const entryCursors = isOpaquePage
    ? formattedEntries.map(({ cursor }) => cursor ?? '')
    : undefined;
  return buildSessionHistoryPage({
    sessionId: params.sessionId,
    entries,
    ...(entryCursors ? { entryCursors } : {}),
    hasOlder: page.hasMore,
    maxBytes: params.maxBytes,
    ...(forward
      ? isOpaquePage
        ? { forward: { nextCursor: page.nextCursor } }
        : {
            forward: {
              nextPosition: Number(
                page.nextCursor ?? (parsedCursor?.kind === 'position' ? parsedCursor.value : 0)
              ),
            },
          }
      : {}),
  });
}

/** Characters one by-turn read returns unless `maxChars` asks for another amount. */
export const DEFAULT_TURN_READ_CHARS = 8_000;

export type SessionHistoryTurnRead = {
  sessionId: string;
  item: Record<string, unknown>;
};

/**
 * One entry's text from `offset`, for continuing an Operation output preview or a
 * truncated entry. An assistant entry pages every visible text item joined, the text
 * an output preview was cut from; other entries page their transcript text. Offsets
 * count Unicode code points, and the reply stays within `maxBytes`.
 */
export async function readSessionHistoryTurn(params: {
  sessionId: string;
  history: SessionHistoryReader;
  turnId: string;
  offset?: number;
  maxChars?: number;
  maxBytes: number;
  verbose?: boolean;
}): Promise<SessionHistoryTurnRead> {
  const read = await params.history.readTurn(params.turnId);
  if (read.state === 'unavailable')
    throw new LodyOperationStoreError(
      'SESSION_HISTORY_UNAVAILABLE',
      `Turn ${params.turnId} is not readable yet; retry the same read.`,
      true
    );
  const transcript = read.state === 'ready' ? toSessionTranscriptEntry(0, read.turn) : undefined;
  if (read.state !== 'ready' || !transcript)
    throw new LodyOperationStoreError(
      'TURN_NOT_FOUND',
      `No visible entry ${params.turnId} in Session ${params.sessionId}.`,
      false
    );
  const text =
    (read.turn.role === 'assistant' ? assistantOutputText(read.turn) : undefined) ??
    transcript.text;
  const characters = Array.from(text);
  const offset = Math.min(params.offset ?? 0, characters.length);
  const author =
    transcript.author === undefined
      ? {}
      : {
          author: params.verbose
            ? transcript.author
            : compactHistoryAuthor(transcript.author, params.sessionId),
        };
  const render = (count: number): SessionHistoryTurnRead => {
    const end = offset + count;
    return {
      sessionId: params.sessionId,
      item: {
        id: transcript.id,
        role: transcript.role,
        ...author,
        timestamp: transcript.timestamp,
        totalChars: characters.length,
        offset,
        ...(end < characters.length ? { nextOffset: end } : {}),
        text: characters.slice(offset, end).join(''),
      },
    };
  };
  let count = Math.min(params.maxChars ?? DEFAULT_TURN_READ_CHARS, characters.length - offset);
  let reply = render(count);
  while (count > 0 && Buffer.byteLength(JSON.stringify(reply), 'utf8') > params.maxBytes) {
    count = Math.floor(count / 2);
    reply = render(count);
  }
  return reply;
}
