import {
  isPlainRecord,
  normalizeBoundedText,
  normalizeNonNegativeTimestamp,
} from './bot-normalize';
import type { BotId, SessionId } from './ids';

export const BOT_BOARD_VERSION = 1 as const;
export const BOT_BOARD_STATUS_CATEGORIES = ['unstarted', 'started', 'completed'] as const;
export const BOT_BOARD_NAME_MAX_CHARS = 120;
export const BOT_BOARD_LABEL_MAX_CHARS = 80;
export const BOT_BOARD_ICON_MAX_CHARS = 32;
export const BOT_TICKET_TITLE_MAX_CHARS = 160;
export const BOT_TICKET_DESCRIPTION_MAX_CHARS = 8000;
export const BOT_TICKET_STATUS_UPDATE_MAX_CHARS = 1000;
export const BOT_TICKET_STATUS_UPDATES_MAX = 20;
export const BOT_TICKET_PREREQUISITES_MAX = 20;
export const BOT_BOARD_RESERVED_DONE_FOLDER_LABEL = 'done';

export const isReservedBotBoardFolderLabel = (label: string): boolean =>
  label.trim().toLowerCase() === BOT_BOARD_RESERVED_DONE_FOLDER_LABEL;

export type ResolvedBotBoardFolder = {
  readonly id: string;
  readonly boardId: string;
  readonly label: string;
  readonly icon?: string;
};

export type BotBoardFolderProjection = {
  readonly folders: readonly ResolvedBotBoardFolder[];
  readonly folderIdBySessionId: ReadonlyMap<string, string>;
  readonly primaryTicketBySessionId: ReadonlyMap<string, BotTicketDoc>;
  readonly defaultBoardId: string | null;
};

export type BotBoardStatusCategory = (typeof BOT_BOARD_STATUS_CATEGORIES)[number];

export type BotBoardStatusDoc = {
  readonly id: string;
  readonly label: string;
  readonly category: BotBoardStatusCategory;
};

export type BotBoardFolderDoc = {
  readonly id: string;
  readonly label: string;
  readonly icon?: string;
};

/**
 * Shared Bot task board (`['board', boardId]`) stored in the owning Bot's lazy
 * state Flock (`{workspaceId}:bot:{botKey}`).
 */
export type BotBoardDoc = {
  readonly v: 1;
  readonly id: string;
  readonly botId: BotId;
  readonly name: string;
  readonly statuses: readonly BotBoardStatusDoc[];
  readonly folders: readonly BotBoardFolderDoc[];
  readonly createdAt: number;
  readonly updatedAt: number;
};

export type BotTicketDispatchState = 'idle' | 'pending_child' | 'claimed';

/**
 * Ticket belonging to a `BotBoardDoc` (`['ticket', ticketId]`) stored in the
 * owning Bot's lazy state Flock (`{workspaceId}:bot:{botKey}`).
 */
export type BotTicketDoc = {
  readonly v: 1;
  readonly id: string;
  readonly boardId: string;
  readonly botId: BotId;
  readonly statusId: string;
  readonly folderId?: string;
  readonly title: string;
  readonly description: string;
  readonly statusUpdates: readonly string[];
  readonly prerequisiteIds: readonly string[];
  readonly assignee?: 'human' | 'bot';
  readonly sessionId?: SessionId;
  readonly dispatchState: BotTicketDispatchState;
  readonly createdAt: number;
  readonly updatedAt: number;
};

const ID_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;

export const normalizeBotBoardEntityId = (raw: unknown): string | undefined => {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return ID_PATTERN.test(trimmed) ? trimmed : undefined;
};

export const createDefaultBoardStatuses = (): BotBoardStatusDoc[] => [
  { id: 'todo', label: 'To do', category: 'unstarted' },
  { id: 'in_progress', label: 'In progress', category: 'started' },
  { id: 'done', label: 'Done', category: 'completed' },
];

export const normalizeBotBoardDoc = (
  raw: unknown,
  fallbackId?: string
): BotBoardDoc | undefined => {
  if (!isPlainRecord(raw) || raw.v !== BOT_BOARD_VERSION) return undefined;
  const id = normalizeBotBoardEntityId(raw.id ?? fallbackId);
  const botId = normalizeBoundedText(raw.botId, 200, { collapseWhitespace: true });
  const name = normalizeBoundedText(raw.name, BOT_BOARD_NAME_MAX_CHARS, {
    collapseWhitespace: true,
  });
  if (!id || !botId || !name) return undefined;

  const statuses: BotBoardStatusDoc[] = [];
  const seenStatuses = new Set<string>();
  if (Array.isArray(raw.statuses)) {
    for (const item of raw.statuses) {
      if (!isPlainRecord(item)) continue;
      const statusId = normalizeBotBoardEntityId(item.id);
      const label = normalizeBoundedText(item.label, BOT_BOARD_LABEL_MAX_CHARS, {
        collapseWhitespace: true,
      });
      const category = item.category;
      if (
        !statusId ||
        !label ||
        seenStatuses.has(statusId) ||
        (category !== 'unstarted' && category !== 'started' && category !== 'completed')
      ) {
        continue;
      }
      seenStatuses.add(statusId);
      statuses.push({ id: statusId, label, category });
    }
  }
  if (statuses.length === 0) statuses.push(...createDefaultBoardStatuses());

  const folders: BotBoardFolderDoc[] = [];
  const seenFolders = new Set<string>();
  if (Array.isArray(raw.folders)) {
    for (const item of raw.folders) {
      if (!isPlainRecord(item)) continue;
      const folderId = normalizeBotBoardEntityId(item.id);
      const label = normalizeBoundedText(item.label, BOT_BOARD_LABEL_MAX_CHARS, {
        collapseWhitespace: true,
      });
      if (!folderId || !label || seenFolders.has(folderId)) continue;
      seenFolders.add(folderId);
      const icon = normalizeBoundedText(item.icon, BOT_BOARD_ICON_MAX_CHARS, {
        collapseWhitespace: true,
      });
      folders.push({ id: folderId, label, ...(icon ? { icon } : {}) });
    }
  }

  const createdAt = normalizeNonNegativeTimestamp(raw.createdAt, 0);
  const updatedAt = normalizeNonNegativeTimestamp(raw.updatedAt, createdAt);
  return {
    v: BOT_BOARD_VERSION,
    id,
    botId: botId as BotId,
    name,
    statuses,
    folders,
    createdAt,
    updatedAt,
  };
};

export const normalizeBotTicketDoc = (
  raw: unknown,
  fallbackId?: string
): BotTicketDoc | undefined => {
  if (!isPlainRecord(raw) || raw.v !== BOT_BOARD_VERSION) return undefined;
  const id = normalizeBotBoardEntityId(raw.id ?? fallbackId);
  const boardId = normalizeBotBoardEntityId(raw.boardId);
  const botId = normalizeBoundedText(raw.botId, 200, { collapseWhitespace: true });
  const statusId = normalizeBotBoardEntityId(raw.statusId);
  const title = normalizeBoundedText(raw.title, BOT_TICKET_TITLE_MAX_CHARS, {
    collapseWhitespace: true,
  });
  if (!id || !boardId || !botId || !statusId || !title) return undefined;

  const folderId = normalizeBotBoardEntityId(raw.folderId);
  const description =
    typeof raw.description === 'string'
      ? raw.description.trim().slice(0, BOT_TICKET_DESCRIPTION_MAX_CHARS)
      : '';
  const statusUpdates: string[] = [];
  if (Array.isArray(raw.statusUpdates)) {
    for (const item of raw.statusUpdates) {
      const normalized = normalizeBoundedText(item, BOT_TICKET_STATUS_UPDATE_MAX_CHARS);
      if (normalized) statusUpdates.push(normalized);
      if (statusUpdates.length >= BOT_TICKET_STATUS_UPDATES_MAX) break;
    }
  }
  const prerequisiteIds: string[] = [];
  const seenPrereqs = new Set<string>();
  if (Array.isArray(raw.prerequisiteIds)) {
    for (const item of raw.prerequisiteIds) {
      const pid = normalizeBotBoardEntityId(item);
      if (!pid || pid === id || seenPrereqs.has(pid)) continue;
      seenPrereqs.add(pid);
      prerequisiteIds.push(pid);
      if (prerequisiteIds.length >= BOT_TICKET_PREREQUISITES_MAX) break;
    }
  }
  const assignee = raw.assignee === 'human' || raw.assignee === 'bot' ? raw.assignee : undefined;
  const sessionId = normalizeBoundedText(raw.sessionId, 200, { collapseWhitespace: true }) as
    | SessionId
    | undefined;
  const dispatchState: BotTicketDispatchState =
    raw.dispatchState === 'pending_child' || raw.dispatchState === 'claimed'
      ? raw.dispatchState
      : sessionId
        ? 'claimed'
        : 'idle';
  const createdAt = normalizeNonNegativeTimestamp(raw.createdAt, 0);
  const updatedAt = normalizeNonNegativeTimestamp(raw.updatedAt, createdAt);

  return {
    v: BOT_BOARD_VERSION,
    id,
    boardId,
    botId: botId as BotId,
    statusId,
    ...(folderId ? { folderId } : {}),
    title,
    description,
    statusUpdates,
    prerequisiteIds,
    ...(assignee ? { assignee } : {}),
    ...(sessionId ? { sessionId } : {}),
    dispatchState,
    createdAt,
    updatedAt,
  };
};

export function findUnresolvedTicketBlockers(
  board: BotBoardDoc,
  ticket: BotTicketDoc,
  allTickets: Readonly<Record<string, BotTicketDoc>>
): string[] {
  const completedStatusIds = new Set(
    board.statuses.filter((status) => status.category === 'completed').map((status) => status.id)
  );
  const blockers: string[] = [];
  for (const prereqId of ticket.prerequisiteIds) {
    const prereq = allTickets[prereqId];
    if (!prereq || prereq.boardId !== ticket.boardId || !completedStatusIds.has(prereq.statusId)) {
      blockers.push(prereqId);
    }
  }
  return blockers;
}

export function wouldCreateTicketDependencyCycle(
  ticketId: string,
  prerequisiteId: string,
  allTickets: Readonly<Record<string, BotTicketDoc>>
): boolean {
  if (ticketId === prerequisiteId) return true;
  const visited = new Set<string>();
  const stack = [prerequisiteId];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (current === ticketId) return true;
    if (visited.has(current)) continue;
    visited.add(current);
    const doc = allTickets[current];
    if (!doc) continue;
    for (const next of doc.prerequisiteIds) {
      if (!visited.has(next)) stack.push(next);
    }
  }
  return false;
}

/**
 * Projects ordered Board project folders and session->folder assignments across
 * a Bot's boards and tickets (matching DevinBot's `dbe`/`MH`/`ZI` semantics:
 * non-completed tickets take precedence over completed ones for a session).
 */
export function resolveBotBoardFolderProjection(
  boards: Readonly<Record<string, BotBoardDoc>>,
  tickets: Readonly<Record<string, BotTicketDoc>>
): BotBoardFolderProjection {
  const orderedBoards = Object.values(boards).sort(
    (a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id)
  );
  const folders: ResolvedBotBoardFolder[] = [];
  const validFolderIds = new Set<string>();
  const completedStatusIdsByBoard = new Map<string, Set<string>>();

  for (const board of orderedBoards) {
    completedStatusIdsByBoard.set(
      board.id,
      new Set(board.statuses.filter((s) => s.category === 'completed').map((s) => s.id))
    );
    for (const folder of board.folders) {
      if (isReservedBotBoardFolderLabel(folder.label)) continue;
      if (validFolderIds.has(folder.id)) continue;
      validFolderIds.add(folder.id);
      folders.push({
        id: folder.id,
        boardId: board.id,
        label: folder.label,
        ...(folder.icon ? { icon: folder.icon } : {}),
      });
    }
  }

  const ticketsBySession = new Map<string, BotTicketDoc[]>();
  for (const ticket of Object.values(tickets)) {
    const sid = ticket.sessionId?.trim();
    if (!sid) continue;
    const list = ticketsBySession.get(sid);
    if (list) list.push(ticket);
    else ticketsBySession.set(sid, [ticket]);
  }

  const folderIdBySessionId = new Map<string, string>();
  const primaryTicketBySessionId = new Map<string, BotTicketDoc>();
  for (const [sessionId, list] of ticketsBySession) {
    const active = list.filter(
      (ticket) => !completedStatusIdsByBoard.get(ticket.boardId)?.has(ticket.statusId)
    );
    const pool = (active.length > 0 ? active : list)
      .slice()
      .sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt);
    const primary = pool[0];
    if (primary) primaryTicketBySessionId.set(sessionId, primary);
    const withFolder = pool.find((t) => Boolean(t.folderId && validFolderIds.has(t.folderId)));
    if (withFolder?.folderId) {
      folderIdBySessionId.set(sessionId, withFolder.folderId);
    }
  }

  return {
    folders,
    folderIdBySessionId,
    primaryTicketBySessionId,
    defaultBoardId: orderedBoards[0]?.id ?? null,
  };
}
