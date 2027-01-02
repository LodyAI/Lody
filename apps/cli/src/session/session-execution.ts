import {
  describeChatFailure,
  getServerNow,
  readChatFailureNotice,
  resolveActiveAssistantTurnId,
  type LodyTurnFailure,
  type SessionHistoryInput,
  type SessionId,
} from '@lody/shared';
import {
  createLoroSessionData,
  historyStateStamp,
  type LoroSessionData,
  type SessionDirectoryRow,
  type SessionHistoryDirectoryPage,
  type SessionHistoryReader,
} from '@lody/shared/session-data';
import type { LoroDoc } from 'loro-crdt';
import type { SessionReadPort } from './session-backend';

/** Maximum opportunistic refreshes per workspace and transport. Direct reads
 * and live owners never wait for a list slot. */
export const SESSION_LIST_REFRESH_LIMIT = 8;
export type SessionListRead = { readonly list: 'replica' | 'refresh' };

const EXECUTION_DIRECTORY_LIMIT = 200;
const FAILURE_DIRECTORY_SCAN_ROWS = 64;
/** Following rows that may contain the failure notice. */
const FAILURE_NOTICE_SCAN_ROWS = 16;

/**
 * The latest failed user Turn and its following chat_failed notice. Status is a
 * bounded directory scan: it reads bodies only for the failed Turn and a short
 * notice window, never the full transcript or another Session.
 */
const readLastTurnFailure = async (
  history: SessionHistoryReader,
  directory: readonly SessionDirectoryRow[]
): Promise<LodyTurnFailure | undefined> => {
  const start = Math.max(0, directory.length - FAILURE_DIRECTORY_SCAN_ROWS);
  for (let index = directory.length - 1; index >= start; index -= 1) {
    const row = directory[index];
    const scalars = row?.scalars;
    if (row?.state !== 'ready' || !scalars || scalars.role !== 'user') continue;
    // The newest user Turn is authoritative: a queued, running, handled or
    // canceled Turn means the Session has no current failure to report, even
    // when an older Turn failed. Recovery clears this signal on the next call.
    if (scalars.status !== 'failed') return undefined;
    const notices: SessionHistoryInput[] = [];
    let assistantTurnId: string | undefined;
    const end = Math.min(directory.length, index + FAILURE_NOTICE_SCAN_ROWS);
    for (let next = index; next < end; next += 1) {
      const targetRow = directory[next];
      if (!targetRow) continue;
      const read = targetRow.turnId
        ? await history.readTurn(targetRow.turnId)
        : targetRow.position !== undefined
          ? await history.readAt(targetRow.position)
          : { state: 'missing' as const };
      if (read.state !== 'ready') continue;
      if (next > index && read.turn.role === 'user') break;
      if (read.turn.role === 'assistant' && read.turn.userTurnId === scalars.id)
        assistantTurnId = read.turn.id;
      if (read.turn.role === 'system') notices.push(read.turn as SessionHistoryInput);
    }
    const notice = readChatFailureNotice(notices);
    const noticeAt = notice?.at ? Date.parse(notice.at) : Number.NaN;
    const turnAt = Date.parse(scalars.timestamp);
    const referenceMs = Number.isFinite(noticeAt)
      ? noticeAt
      : Number.isFinite(turnAt)
        ? turnAt
        : getServerNow();
    const failure = describeChatFailure(notice, referenceMs);
    return {
      reason: failure.reason,
      ...(failure.detail ? { detail: failure.detail } : {}),
      at: failure.at ?? scalars.timestamp,
      ...(failure.resetAt ? { resetAt: failure.resetAt } : {}),
      turnId: scalars.id,
      ...(assistantTurnId ? { assistantTurnId } : {}),
    };
  }
  return undefined;
};

// The read intent belongs to the call, including on a cached Roost backend.
// Local readers are compatible without having to know about room admission.
interface ExecutionHistory extends SessionHistoryReader {
  readLatestDirectoryPage?(
    limit: number,
    read?: SessionListRead
  ): Promise<SessionHistoryDirectoryPage>;
  readOlderDirectoryPage?(
    cursor: string,
    limit: number,
    read?: SessionListRead
  ): Promise<SessionHistoryDirectoryPage>;
}

async function executionDirectory(history: ExecutionHistory, read?: SessionListRead) {
  if (!history.readLatestDirectoryPage) return history.readDirectory(0, Number.MAX_SAFE_INTEGER);
  if (!read) return (await history.readLatestDirectoryPage(EXECUTION_DIRECTORY_LIMIT)).rows;
  // A finished assistant stops the search too. Skipping it would resurrect
  // an older partial reply. Continue only when both tail rows are inconclusive.
  const page = await history.readLatestDirectoryPage(2, read);
  if (!page.hasMoreOlder || page.rows.some((row) => row.scalars?.role === 'assistant'))
    return page.rows;
  if (!page.cursor || !history.readOlderDirectoryPage)
    return (await history.readLatestDirectoryPage(EXECUTION_DIRECTORY_LIMIT, read)).rows;
  const older = await history.readOlderDirectoryPage(
    page.cursor,
    EXECUTION_DIRECTORY_LIMIT - page.rows.length,
    read
  );
  return older.rows;
}

function activeTurn(rows: readonly SessionDirectoryRow[]) {
  return resolveActiveAssistantTurnId(rows.map((row) => row.scalars));
}

/** Detailed status always includes both queue and history, even when live. */
export async function readStatusFacts(backend: SessionReadPort) {
  const [rows, queue] = await Promise.all([
    executionDirectory(backend.history),
    backend.getMessageQueue(),
  ]);
  return {
    activeTurnId: activeTurn(rows),
    queuedTurnCount: queue?.length,
    // Malformed bodies degrade the optional failure hint, never the status item.
    lastTurnFailure: await readLastTurnFailure(backend.history, rows).catch(() => undefined),
  };
}

// Only Loro keeps both queue and history in one document. Roost history
// and native readers may advance independently of the control document.
const activity = new WeakMap<LoroDoc, { stamp: string; busy: boolean }>();

/** Read one leased replica or an immutable detached SQLite snapshot. Count
 * paused and editing entries too. Never cache presence or requester data. */
export async function isLoroSessionBusy(
  sessionId: SessionId,
  doc: LoroDoc,
  existing?: LoroSessionData
): Promise<boolean> {
  const stamp = !doc.getPendingTxnLength() ? historyStateStamp(doc) : undefined;
  const cached = activity.get(doc);
  if (cached && cached.stamp === stamp) return cached.busy;
  let busy = doc.getMovableList('mq').length > 0;
  if (!busy) {
    const data = existing ?? createLoroSessionData({ sessionId, doc });
    try {
      busy = Boolean(activeTurn(await executionDirectory(data.history, { list: 'replica' })));
    } finally {
      if (!existing) data.dispose();
    }
  }
  if (stamp && !doc.getPendingTxnLength() && stamp === historyStateStamp(doc)) {
    activity.set(doc, { stamp, busy });
  }
  return busy;
}

export async function isSessionReplicaBusy(
  backend: SessionReadPort,
  read: SessionListRead
): Promise<boolean> {
  const queue = await backend.getMessageQueue();
  return Boolean(queue.length || activeTurn(await executionDirectory(backend.history, read)));
}
