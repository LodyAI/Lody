import { normalizeBotBlockerDoc, normalizeBotBlockerId, type BotBlockerDoc } from './bot-blockers';
import {
  normalizeBotBoardDoc,
  normalizeBotBoardEntityId,
  normalizeBotTicketDoc,
  type BotBoardDoc,
  type BotTicketDoc,
} from './bot-board';
import { normalizeBotChildWatchDoc, type BotChildWatchDoc } from './bot-child-watch';
import {
  isPlainRecord,
  normalizeBoundedText,
  normalizeNonNegativeTimestamp,
} from './bot-normalize';
import {
  normalizeBotBudgetDoc,
  normalizeBotMetricDoc,
  normalizeBotOutcomeEntityId,
  type BotBudgetDoc,
  type BotMetricDoc,
} from './bot-outcomes';
import {
  normalizeBotAutoMergeFenceDoc,
  normalizeBotAutoMergeFenceId,
  type BotAutoMergeFenceDoc,
} from './bot-pr-fences';
import { normalizeBotPromiseDoc, normalizeBotPromiseId, type BotPromiseDoc } from './bot-promises';
import {
  BOT_COLLAB_HISTORY_LIMIT,
  isTerminalBotCollabRequestStatus,
  normalizeBotCollabRequestDoc,
  normalizeBotCollabRequestId,
  type BotCollabRequestDoc,
} from './bot-requests';
import { normalizeBotWatchedPrDoc, type BotWatchedPrDoc } from './bot-watched-prs';
import {
  normalizeBotWorkItemDoc,
  normalizeWorkItemId,
  type BotWorkItemDoc,
} from './bot-work-items';
import type { BotId, SessionId, WorkspaceId } from './ids';
import { isValidLoroStreamsResourceId, isValidLoroStreamsSpaceId } from './loro-streams-routing';
import { BOT_AVATAR_REV_MAX_CHARS, BOT_AVATAR_URL_MAX_CHARS } from './workspace-bot';

/**
 * Dedicated lazy Flock documents for Bot operational state, collaboration
 * requests, and custom Bot avatars.
 *
 * Separating these from `{workspaceId}:wf:workspace` keeps the always-synced
 * workspace catalog small (~8–20 KB) and quiet:
 * - `{workspaceId}:bot:{botKey}`: owner-private per-Bot operational state
 *   (WorkItems, and the owner's own copy of settled collaboration requests),
 *   opened only while viewing a Bot's task view or
 *   executing a turn/trigger/channel for that Bot.
 * - `{workspaceId}:br`: cross-member Bot collaboration requests, gated on Bot
 *   mode and isolated from MCP/Role/Project/Bot catalog churn.
 * - `{workspaceId}:ba`: custom Bot avatar blobs (`data:image/...`), opened in
 *   the UI only when at least one active Bot declares an `avatarRev` (never
 *   opened by CLI daemons or mobile clients).
 *
 * Every stream ID begins with `{workspaceId}:` to satisfy the Loro Streams
 * UserSpace contract (`.agents/docs/loro-streams-user-space.md`).
 */

export const BOT_STATE_FLOCK_STREAM_SEGMENT = 'bot';
export const BOT_REQUESTS_FLOCK_STREAM_SEGMENT = 'br';
export const BOT_AVATARS_FLOCK_STREAM_SEGMENT = 'ba';

const BASE64URL_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const BASE64URL_LOOKUP = (() => {
  const table = new Int16Array(128).fill(-1);
  for (let i = 0; i < BASE64URL_ALPHABET.length; i += 1) {
    table[BASE64URL_ALPHABET.charCodeAt(i)] = i;
  }
  return table;
})();

const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });
const BOT_FLOCK_KEY_PATTERN = /^[A-Za-z0-9_-]{1,320}$/;

/**
 * Deterministically encodes a `BotId` (which contains `:` delimiters) into a
 * single URL-safe base64url path segment with zero delimiter collisions.
 */
export const encodeBotFlockKey = (botId: BotId): string => {
  const bytes = UTF8_ENCODER.encode(botId.trim());
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i]!;
    const has1 = i + 1 < bytes.length;
    const has2 = i + 2 < bytes.length;
    const b1 = has1 ? bytes[i + 1]! : 0;
    const b2 = has2 ? bytes[i + 2]! : 0;
    out += BASE64URL_ALPHABET[b0 >> 2];
    out += BASE64URL_ALPHABET[((b0 & 3) << 4) | (b1 >> 4)];
    if (has1) out += BASE64URL_ALPHABET[((b1 & 15) << 2) | (b2 >> 6)];
    if (has2) out += BASE64URL_ALPHABET[b2 & 63];
  }
  return out;
};

/** Reverses `encodeBotFlockKey`, rejecting non-canonical or invalid UTF-8 keys. */
export const decodeBotFlockKey = (key: string): BotId | null => {
  if (!BOT_FLOCK_KEY_PATTERN.test(key) || key.length % 4 === 1) return null;
  const byteLength = Math.floor((key.length * 3) / 4);
  const bytes = new Uint8Array(byteLength);
  let outIndex = 0;
  for (let i = 0; i < key.length; i += 4) {
    const c0 = key.charCodeAt(i);
    const c1 = key.charCodeAt(i + 1);
    const v0 = c0 < 128 ? BASE64URL_LOOKUP[c0]! : -1;
    const v1 = c1 < 128 ? BASE64URL_LOOKUP[c1]! : -1;
    if (v0 < 0 || v1 < 0) return null;
    bytes[outIndex++] = (v0 << 2) | (v1 >> 4);
    if (i + 2 < key.length) {
      const c2 = key.charCodeAt(i + 2);
      const v2 = c2 < 128 ? BASE64URL_LOOKUP[c2]! : -1;
      if (v2 < 0) return null;
      bytes[outIndex++] = ((v1 & 15) << 4) | (v2 >> 2);
      if (i + 3 < key.length) {
        const c3 = key.charCodeAt(i + 3);
        const v3 = c3 < 128 ? BASE64URL_LOOKUP[c3]! : -1;
        if (v3 < 0) return null;
        bytes[outIndex++] = ((v2 & 3) << 6) | v3;
      }
    }
  }
  try {
    const decoded = UTF8_DECODER.decode(bytes).trim() as BotId;
    if (!decoded || encodeBotFlockKey(decoded) !== key) return null;
    return decoded;
  } catch {
    return null;
  }
};

export const getBotStateFlockDocId = (workspaceId: WorkspaceId, botId: BotId): string =>
  `${workspaceId}:${BOT_STATE_FLOCK_STREAM_SEGMENT}:${encodeBotFlockKey(botId)}`;

export const parseBotStateFlockDocId = (
  flockDocId: string
): { readonly workspaceId: WorkspaceId; readonly botId: BotId } | null => {
  if (!isValidLoroStreamsResourceId(flockDocId)) return null;
  const firstSep = flockDocId.indexOf(':');
  if (firstSep <= 0) return null;
  const workspaceId = flockDocId.slice(0, firstSep);
  if (!isValidLoroStreamsSpaceId(workspaceId)) return null;
  const rest = flockDocId.slice(firstSep + 1);
  const prefix = `${BOT_STATE_FLOCK_STREAM_SEGMENT}:`;
  if (!rest.startsWith(prefix)) return null;
  const key = rest.slice(prefix.length);
  if (!key || key.includes(':')) return null;
  const botId = decodeBotFlockKey(key);
  if (!botId) return null;
  return { workspaceId: workspaceId as WorkspaceId, botId };
};

export const getBotRequestsFlockDocId = (workspaceId: WorkspaceId): string =>
  `${workspaceId}:${BOT_REQUESTS_FLOCK_STREAM_SEGMENT}`;

export const isBotRequestsFlockDocId = (workspaceId: string, flockDocId: string): boolean =>
  flockDocId === getBotRequestsFlockDocId(workspaceId as WorkspaceId);

export const getBotAvatarsFlockDocId = (workspaceId: WorkspaceId): string =>
  `${workspaceId}:${BOT_AVATARS_FLOCK_STREAM_SEGMENT}`;

export const isBotAvatarsFlockDocId = (workspaceId: string, flockDocId: string): boolean =>
  flockDocId === getBotAvatarsFlockDocId(workspaceId as WorkspaceId);

/** Whether `flockDocId` is one of the workspace's dedicated Bot Flock rooms (`:bot:*`, `:br`, `:ba`). */
export const isBotWorkspaceFlockDocId = (workspaceId: string, flockDocId: string): boolean => {
  if (
    isBotRequestsFlockDocId(workspaceId, flockDocId) ||
    isBotAvatarsFlockDocId(workspaceId, flockDocId)
  ) {
    return true;
  }
  const parsed = parseBotStateFlockDocId(flockDocId);
  return parsed !== null && parsed.workspaceId === workspaceId;
};

export type BotFlockScanRow = {
  readonly key: readonly unknown[];
  readonly value?: unknown;
};

export type BotFlockReadable = {
  scan(options?: { readonly prefix?: readonly unknown[] }): Iterable<BotFlockScanRow>;
};

export type BotFlockWritable<TKey extends readonly string[] = readonly string[]> =
  BotFlockReadable & {
    set(key: TKey, value: unknown, timestamp?: number): void;
    delete(key: TKey, timestamp?: number): void;
    commit(): void;
  };

const jsonEqual = (left: unknown, right: unknown): boolean =>
  left === right ||
  (left !== undefined && right !== undefined && JSON.stringify(left) === JSON.stringify(right));

const readExactRow = (
  flock: BotFlockReadable,
  key: readonly string[]
): BotFlockScanRow | undefined => {
  for (const candidate of flock.scan({ prefix: key })) {
    if (
      candidate.key.length === key.length &&
      candidate.key.every((segment, index) => segment === key[index])
    ) {
      return candidate;
    }
  }
  return undefined;
};

// ---------------------------------------------------------------------------
// 1. Per-Bot State Flock (`{workspaceId}:bot:{botKey}`) — WorkItems
// ---------------------------------------------------------------------------

export type BotStateWorkItemKey = ['workItem', string];
export type BotStateCollabKey = ['collab', string];
export type BotStateChildWatchKey = ['childWatch', string];
export type BotStatePromiseKey = ['promise', string];
export type BotStateBoardKey = ['board', string];
export type BotStateTicketKey = ['ticket', string];
export type BotStateWatchedPrKey = ['watchedPr', string];
export type BotStateAutoMergeFenceKey = ['autoMergeFence', string];
export type BotStateTurnDigestKey = ['turnDigest', string];
export type BotStateMetricKey = ['metric', string];
export type BotStateBudgetKey = ['budget', string];
export type BotStateBlockerKey = ['blocker', string];
export type BotStateFlockKey =
  | BotStateWorkItemKey
  | BotStateCollabKey
  | BotStateChildWatchKey
  | BotStatePromiseKey
  | BotStateBoardKey
  | BotStateTicketKey
  | BotStateWatchedPrKey
  | BotStateAutoMergeFenceKey
  | BotStateTurnDigestKey
  | BotStateMetricKey
  | BotStateBudgetKey
  | BotStateBlockerKey;

export const botStateFlockKeys = {
  workItem: (workItemId: string): BotStateWorkItemKey => ['workItem', workItemId],
  collab: (requestId: string): BotStateCollabKey => ['collab', requestId],
  childWatch: (childSessionId: string): BotStateChildWatchKey => ['childWatch', childSessionId],
  promise: (promiseId: string): BotStatePromiseKey => ['promise', promiseId],
  board: (boardId: string): BotStateBoardKey => ['board', boardId],
  ticket: (ticketId: string): BotStateTicketKey => ['ticket', ticketId],
  watchedPr: (prKey: string): BotStateWatchedPrKey => ['watchedPr', prKey],
  autoMergeFence: (fenceId: string): BotStateAutoMergeFenceKey => ['autoMergeFence', fenceId],
  turnDigest: (sessionId: string): BotStateTurnDigestKey => ['turnDigest', sessionId],
  metric: (metricId: string): BotStateMetricKey => ['metric', metricId],
  budget: (budgetId: string): BotStateBudgetKey => ['budget', budgetId],
  blocker: (blockerId: string): BotStateBlockerKey => ['blocker', blockerId],
} as const;

export type BotTurnDigestPointer = {
  readonly id: string;
  readonly body: string;
};

export const readBotTurnDigestFromBotFlock = (
  flock: BotFlockReadable,
  sessionId: string
): BotTurnDigestPointer | undefined => {
  const row = readExactRow(flock, botStateFlockKeys.turnDigest(sessionId));
  if (!row || !row.value || typeof row.value !== 'object') return undefined;
  const rec = row.value as { id?: unknown; body?: unknown };
  if (typeof rec.id !== 'string' || !rec.id || typeof rec.body !== 'string') return undefined;
  return { id: rec.id, body: rec.body };
};

export const writeBotTurnDigestToBotFlock = (
  flock: BotFlockWritable<BotStateTurnDigestKey>,
  sessionId: string,
  pointer: BotTurnDigestPointer
): void => {
  if (!sessionId || !pointer.id) return;
  const key = botStateFlockKeys.turnDigest(sessionId);
  const existing = readExactRow(flock, key);
  if (existing && jsonEqual(existing.value, pointer)) return;
  flock.set(key, { id: pointer.id, body: pointer.body });
};

const parseBotWorkItemRow = (
  key: readonly unknown[],
  value: unknown
): { readonly key: BotStateWorkItemKey; readonly value: BotWorkItemDoc } | undefined => {
  if (key.length !== 2 || key[0] !== 'workItem' || typeof key[1] !== 'string') return undefined;
  const workItemId = normalizeWorkItemId(key[1]);
  if (!workItemId) return undefined;
  const doc = normalizeBotWorkItemDoc(value, workItemId);
  if (!doc || doc.id !== workItemId) return undefined;
  return { key: botStateFlockKeys.workItem(workItemId), value: doc };
};

export const readBotWorkItemsFromBotFlock = (
  flock: BotFlockReadable
): Record<string, BotWorkItemDoc> => {
  const out: Record<string, BotWorkItemDoc> = {};
  for (const candidate of flock.scan({ prefix: ['workItem'] })) {
    const parsed = parseBotWorkItemRow(candidate.key, candidate.value);
    if (parsed) out[parsed.value.id] = parsed.value;
  }
  return out;
};

export const writeBotWorkItemToBotFlock = (
  flock: BotFlockWritable<BotStateWorkItemKey>,
  workItem: BotWorkItemDoc
): boolean => {
  const normalized = normalizeBotWorkItemDoc(workItem, workItem.id);
  if (!normalized) return false;
  const key = botStateFlockKeys.workItem(normalized.id);
  const existing = readExactRow(flock, key);
  const prevParsed = existing ? parseBotWorkItemRow(existing.key, existing.value) : undefined;
  if (prevParsed && jsonEqual(prevParsed.value, normalized)) return false;
  flock.set(key, normalized);
  flock.commit();
  return true;
};

export const deleteBotWorkItemFromBotFlock = (
  flock: BotFlockWritable<BotStateWorkItemKey>,
  workItemId: string
): boolean => {
  const normalizedId = normalizeWorkItemId(workItemId);
  if (!normalizedId) return false;
  const key = botStateFlockKeys.workItem(normalizedId);
  if (!readExactRow(flock, key)) return false;
  flock.delete(key);
  flock.commit();
  return true;
};

/**
 * Folds change events for `[family, id]` rows into `previous`, which is returned as is
 * when nothing changed so subscribers can compare by identity. A removed or unreadable
 * row drops its entry.
 */
const applyKeyedRowEvents = <T>(
  previous: Readonly<Record<string, T>>,
  events: readonly BotFlockScanRow[],
  family: string,
  readId: (raw: string) => string | undefined,
  readRow: (row: BotFlockScanRow) => T | undefined
): Readonly<Record<string, T>> => {
  let next: Record<string, T> | null = null;
  for (const event of events) {
    const [eventFamily, rawId] = event.key;
    if (event.key.length !== 2 || eventFamily !== family || typeof rawId !== 'string') continue;
    const id = readId(rawId);
    if (!id) continue;
    const current: Readonly<Record<string, T>> = next ?? previous;
    const row = event.value === undefined ? undefined : readRow(event);
    if (row === undefined ? !Object.hasOwn(current, id) : jsonEqual(current[id], row)) continue;
    next ??= { ...previous };
    if (row === undefined) delete next[id];
    else next[id] = row;
  }
  return next ?? previous;
};

export const applyBotWorkItemFlockEvents = (
  previous: Readonly<Record<string, BotWorkItemDoc>>,
  events: readonly BotFlockScanRow[]
): Readonly<Record<string, BotWorkItemDoc>> =>
  applyKeyedRowEvents(
    previous,
    events,
    'workItem',
    normalizeWorkItemId,
    (row) => parseBotWorkItemRow(row.key, row.value)?.value
  );

const parseBotCollabHistoryRow = (row: BotFlockScanRow): BotCollabRequestDoc | undefined => {
  if (row.key.length !== 2 || row.key[0] !== 'collab') return undefined;
  const id = normalizeBotCollabRequestId(row.key[1]);
  if (!id) return undefined;
  const doc = normalizeBotCollabRequestDoc(row.value, id);
  return doc && doc.id === id && isTerminalBotCollabRequestStatus(doc.status) ? doc : undefined;
};

/** One person's own copy of the settled requests they sent or received. */
export const readBotCollabHistoryFromBotFlock = (
  flock: BotFlockReadable
): Record<string, BotCollabRequestDoc> => {
  const out: Record<string, BotCollabRequestDoc> = {};
  for (const row of flock.scan({ prefix: ['collab'] })) {
    const doc = parseBotCollabHistoryRow(row);
    if (doc) out[doc.id] = doc;
  }
  return out;
};

/** Saves settled requests that are missing or changed, keeping the newest `limit`. */
export const saveBotCollabHistoryToBotFlock = (
  flock: BotFlockWritable<BotStateCollabKey>,
  requests: Iterable<BotCollabRequestDoc>,
  limit: number = BOT_COLLAB_HISTORY_LIMIT
): boolean => {
  const existing = readBotCollabHistoryFromBotFlock(flock);
  const next: Record<string, BotCollabRequestDoc> = { ...existing };
  for (const request of requests) {
    const doc = normalizeBotCollabRequestDoc(request, request.id);
    if (doc && isTerminalBotCollabRequestStatus(doc.status)) next[doc.id] = doc;
  }
  const kept = new Set(
    Object.values(next)
      .sort((a, b) => b.updatedAt - a.updatedAt || b.id.localeCompare(a.id))
      .slice(0, limit)
      .map((doc) => doc.id)
  );
  let changed = false;
  for (const doc of Object.values(next)) {
    const key = botStateFlockKeys.collab(doc.id);
    if (!kept.has(doc.id)) {
      if (existing[doc.id]) {
        flock.delete(key);
        changed = true;
      }
    } else if (!existing[doc.id] || !jsonEqual(existing[doc.id], doc)) {
      flock.set(key, doc);
      changed = true;
    }
  }
  if (changed) flock.commit();
  return changed;
};

export const applyBotCollabHistoryFlockEvents = (
  previous: Readonly<Record<string, BotCollabRequestDoc>>,
  events: readonly BotFlockScanRow[]
): Readonly<Record<string, BotCollabRequestDoc>> =>
  applyKeyedRowEvents(
    previous,
    events,
    'collab',
    normalizeBotCollabRequestId,
    parseBotCollabHistoryRow
  );

// ---------------------------------------------------------------------------
// 1b. Per-Bot State Flock — Child Watches, Promises, Boards, Tickets, Watched PRs
// ---------------------------------------------------------------------------

export const readBotChildWatchesFromBotFlock = (
  flock: BotFlockReadable
): Record<string, BotChildWatchDoc> => {
  const out: Record<string, BotChildWatchDoc> = {};
  for (const row of flock.scan({ prefix: ['childWatch'] })) {
    if (row.key.length !== 2 || row.key[0] !== 'childWatch' || typeof row.key[1] !== 'string') {
      continue;
    }
    const doc = normalizeBotChildWatchDoc(row.value, row.key[1]);
    if (doc) out[doc.childSessionId] = doc;
  }
  return out;
};

export const writeBotChildWatchToBotFlock = (
  flock: BotFlockWritable<BotStateChildWatchKey>,
  watch: BotChildWatchDoc
): boolean => {
  const normalized = normalizeBotChildWatchDoc(watch, watch.childSessionId);
  if (!normalized) return false;
  const key = botStateFlockKeys.childWatch(normalized.childSessionId);
  const existing = readExactRow(flock, key);
  const prev = existing
    ? normalizeBotChildWatchDoc(existing.value, normalized.childSessionId)
    : undefined;
  if (prev && jsonEqual(prev, normalized)) return false;
  flock.set(key, normalized);
  flock.commit();
  return true;
};

export const deleteBotChildWatchFromBotFlock = (
  flock: BotFlockWritable<BotStateChildWatchKey>,
  childSessionId: string
): boolean => {
  const key = botStateFlockKeys.childWatch(childSessionId.trim());
  if (!readExactRow(flock, key)) return false;
  flock.delete(key);
  flock.commit();
  return true;
};

export const readBotPromisesFromBotFlock = (
  flock: BotFlockReadable
): Record<string, BotPromiseDoc> => {
  const out: Record<string, BotPromiseDoc> = {};
  for (const row of flock.scan({ prefix: ['promise'] })) {
    if (row.key.length !== 2 || row.key[0] !== 'promise' || typeof row.key[1] !== 'string') {
      continue;
    }
    const doc = normalizeBotPromiseDoc(row.value, row.key[1]);
    if (doc) out[doc.id] = doc;
  }
  return out;
};

export const writeBotPromiseToBotFlock = (
  flock: BotFlockWritable<BotStatePromiseKey>,
  promise: BotPromiseDoc
): boolean => {
  const normalized = normalizeBotPromiseDoc(promise, promise.id);
  if (!normalized) return false;
  const key = botStateFlockKeys.promise(normalized.id);
  const existing = readExactRow(flock, key);
  const prev = existing ? normalizeBotPromiseDoc(existing.value, normalized.id) : undefined;
  if (prev && jsonEqual(prev, normalized)) return false;
  flock.set(key, normalized);
  flock.commit();
  return true;
};

export const deleteBotPromiseFromBotFlock = (
  flock: BotFlockWritable<BotStatePromiseKey>,
  promiseId: string
): boolean => {
  const id = normalizeBotPromiseId(promiseId);
  if (!id) return false;
  const key = botStateFlockKeys.promise(id);
  if (!readExactRow(flock, key)) return false;
  flock.delete(key);
  flock.commit();
  return true;
};

export const readBotBoardsFromBotFlock = (flock: BotFlockReadable): Record<string, BotBoardDoc> => {
  const out: Record<string, BotBoardDoc> = {};
  for (const row of flock.scan({ prefix: ['board'] })) {
    if (row.key.length !== 2 || row.key[0] !== 'board' || typeof row.key[1] !== 'string') continue;
    const doc = normalizeBotBoardDoc(row.value, row.key[1]);
    if (doc) out[doc.id] = doc;
  }
  return out;
};

export const writeBotBoardToBotFlock = (
  flock: BotFlockWritable<BotStateBoardKey>,
  board: BotBoardDoc
): boolean => {
  const normalized = normalizeBotBoardDoc(board, board.id);
  if (!normalized) return false;
  const key = botStateFlockKeys.board(normalized.id);
  const existing = readExactRow(flock, key);
  const prev = existing ? normalizeBotBoardDoc(existing.value, normalized.id) : undefined;
  if (prev && jsonEqual(prev, normalized)) return false;
  flock.set(key, normalized);
  flock.commit();
  return true;
};

export const deleteBotBoardFromBotFlock = (
  flock: BotFlockWritable<BotStateBoardKey>,
  boardId: string
): boolean => {
  const id = normalizeBotBoardEntityId(boardId);
  if (!id) return false;
  const key = botStateFlockKeys.board(id);
  if (!readExactRow(flock, key)) return false;
  flock.delete(key);
  flock.commit();
  return true;
};

export const readBotAutoMergeFencesFromBotFlock = (
  flock: BotFlockReadable
): Record<string, BotAutoMergeFenceDoc> => {
  const out: Record<string, BotAutoMergeFenceDoc> = {};
  for (const row of flock.scan({ prefix: ['autoMergeFence'] })) {
    if (row.key.length !== 2 || row.key[0] !== 'autoMergeFence' || typeof row.key[1] !== 'string') {
      continue;
    }
    const doc = normalizeBotAutoMergeFenceDoc(row.value, row.key[1]);
    if (doc) out[doc.id] = doc;
  }
  return out;
};

export const writeBotAutoMergeFenceToBotFlock = (
  flock: BotFlockWritable<BotStateAutoMergeFenceKey>,
  fence: BotAutoMergeFenceDoc
): boolean => {
  const normalized = normalizeBotAutoMergeFenceDoc(fence, fence.id);
  if (!normalized) return false;
  const key = botStateFlockKeys.autoMergeFence(normalized.id);
  const existing = readExactRow(flock, key);
  const prev = existing ? normalizeBotAutoMergeFenceDoc(existing.value, normalized.id) : undefined;
  if (prev && jsonEqual(prev, normalized)) return false;
  flock.set(key, normalized);
  flock.commit();
  return true;
};

export const deleteBotAutoMergeFenceFromBotFlock = (
  flock: BotFlockWritable<BotStateAutoMergeFenceKey>,
  fenceId: string
): boolean => {
  const id = normalizeBotAutoMergeFenceId(fenceId);
  if (!id) return false;
  const key = botStateFlockKeys.autoMergeFence(id);
  if (!readExactRow(flock, key)) return false;
  flock.delete(key);
  flock.commit();
  return true;
};

export const readBotTicketsFromBotFlock = (
  flock: BotFlockReadable
): Record<string, BotTicketDoc> => {
  const out: Record<string, BotTicketDoc> = {};
  for (const row of flock.scan({ prefix: ['ticket'] })) {
    if (row.key.length !== 2 || row.key[0] !== 'ticket' || typeof row.key[1] !== 'string') continue;
    const doc = normalizeBotTicketDoc(row.value, row.key[1]);
    if (doc) out[doc.id] = doc;
  }
  return out;
};

export const writeBotTicketToBotFlock = (
  flock: BotFlockWritable<BotStateTicketKey>,
  ticket: BotTicketDoc
): boolean => {
  const normalized = normalizeBotTicketDoc(ticket, ticket.id);
  if (!normalized) return false;
  const key = botStateFlockKeys.ticket(normalized.id);
  const existing = readExactRow(flock, key);
  const prev = existing ? normalizeBotTicketDoc(existing.value, normalized.id) : undefined;
  if (prev && jsonEqual(prev, normalized)) return false;
  flock.set(key, normalized);
  flock.commit();
  return true;
};

export const deleteBotTicketFromBotFlock = (
  flock: BotFlockWritable<BotStateTicketKey>,
  ticketId: string
): boolean => {
  const id = normalizeBotBoardEntityId(ticketId);
  if (!id) return false;
  const key = botStateFlockKeys.ticket(id);
  if (!readExactRow(flock, key)) return false;
  flock.delete(key);
  flock.commit();
  return true;
};

export const applyBotBoardFlockEvents = (
  previous: Readonly<Record<string, BotBoardDoc>>,
  events: readonly BotFlockScanRow[]
): Readonly<Record<string, BotBoardDoc>> => {
  let next: Record<string, BotBoardDoc> | null = null;
  const mutable = (): Record<string, BotBoardDoc> => {
    next ??= { ...previous };
    return next;
  };
  for (const event of events) {
    if (event.key.length !== 2 || event.key[0] !== 'board' || typeof event.key[1] !== 'string') {
      continue;
    }
    const boardId = normalizeBotBoardEntityId(event.key[1]);
    if (!boardId) continue;
    const current = next ?? previous;
    const doc = event.value === undefined ? undefined : normalizeBotBoardDoc(event.value, boardId);
    if (!doc) {
      if (Object.prototype.hasOwnProperty.call(current, boardId)) {
        delete mutable()[boardId];
      }
      continue;
    }
    if (!jsonEqual(current[boardId], doc)) {
      mutable()[boardId] = doc;
    }
  }
  return next ?? previous;
};

export const applyBotTicketFlockEvents = (
  previous: Readonly<Record<string, BotTicketDoc>>,
  events: readonly BotFlockScanRow[]
): Readonly<Record<string, BotTicketDoc>> => {
  let next: Record<string, BotTicketDoc> | null = null;
  const mutable = (): Record<string, BotTicketDoc> => {
    next ??= { ...previous };
    return next;
  };
  for (const event of events) {
    if (event.key.length !== 2 || event.key[0] !== 'ticket' || typeof event.key[1] !== 'string') {
      continue;
    }
    const ticketId = normalizeBotBoardEntityId(event.key[1]);
    if (!ticketId) continue;
    const current = next ?? previous;
    const doc =
      event.value === undefined ? undefined : normalizeBotTicketDoc(event.value, ticketId);
    if (!doc) {
      if (Object.prototype.hasOwnProperty.call(current, ticketId)) {
        delete mutable()[ticketId];
      }
      continue;
    }
    if (!jsonEqual(current[ticketId], doc)) {
      mutable()[ticketId] = doc;
    }
  }
  return next ?? previous;
};

export const readBotWatchedPrsFromBotFlock = (
  flock: BotFlockReadable
): Record<string, BotWatchedPrDoc> => {
  const out: Record<string, BotWatchedPrDoc> = {};
  for (const row of flock.scan({ prefix: ['watchedPr'] })) {
    if (row.key.length !== 2 || row.key[0] !== 'watchedPr' || typeof row.key[1] !== 'string') {
      continue;
    }
    const doc = normalizeBotWatchedPrDoc(row.value, row.key[1]);
    if (doc) out[doc.key] = doc;
  }
  return out;
};

export const writeBotWatchedPrToBotFlock = (
  flock: BotFlockWritable<BotStateWatchedPrKey>,
  pr: BotWatchedPrDoc
): boolean => {
  const normalized = normalizeBotWatchedPrDoc(pr, pr.key);
  if (!normalized) return false;
  const key = botStateFlockKeys.watchedPr(normalized.key);
  const existing = readExactRow(flock, key);
  const prev = existing ? normalizeBotWatchedPrDoc(existing.value, normalized.key) : undefined;
  if (prev && jsonEqual(prev, normalized)) return false;
  flock.set(key, normalized);
  flock.commit();
  return true;
};

export const deleteBotWatchedPrFromBotFlock = (
  flock: BotFlockWritable<BotStateWatchedPrKey>,
  prKey: string
): boolean => {
  const trimmed = prKey.trim().toLowerCase();
  if (!trimmed) return false;
  const key = botStateFlockKeys.watchedPr(trimmed);
  if (!readExactRow(flock, key)) return false;
  flock.delete(key);
  flock.commit();
  return true;
};

export const readBotMetricsFromBotFlock = (
  flock: BotFlockReadable
): Record<string, BotMetricDoc> => {
  const out: Record<string, BotMetricDoc> = {};
  for (const row of flock.scan({ prefix: ['metric'] })) {
    if (row.key.length !== 2 || row.key[0] !== 'metric' || typeof row.key[1] !== 'string') {
      continue;
    }
    const doc = normalizeBotMetricDoc(row.value, row.key[1]);
    if (doc) out[doc.id] = doc;
  }
  return out;
};

export const writeBotMetricToBotFlock = (
  flock: BotFlockWritable<BotStateMetricKey>,
  metric: BotMetricDoc
): boolean => {
  const normalized = normalizeBotMetricDoc(metric, metric.id);
  if (!normalized) return false;
  const key = botStateFlockKeys.metric(normalized.id);
  const existing = readExactRow(flock, key);
  const prev = existing ? normalizeBotMetricDoc(existing.value, normalized.id) : undefined;
  if (prev && jsonEqual(prev, normalized)) return false;
  flock.set(key, normalized);
  flock.commit();
  return true;
};

export const deleteBotMetricFromBotFlock = (
  flock: BotFlockWritable<BotStateMetricKey>,
  metricId: string
): boolean => {
  const normalizedId = normalizeBotOutcomeEntityId(metricId);
  if (!normalizedId) return false;
  const key = botStateFlockKeys.metric(normalizedId);
  if (!readExactRow(flock, key)) return false;
  flock.delete(key);
  flock.commit();
  return true;
};

export const applyBotMetricFlockEvents = (
  previous: Readonly<Record<string, BotMetricDoc>>,
  events: readonly BotFlockScanRow[]
): Readonly<Record<string, BotMetricDoc>> =>
  applyKeyedRowEvents(previous, events, 'metric', normalizeBotOutcomeEntityId, (row) =>
    normalizeBotMetricDoc(row.value, typeof row.key[1] === 'string' ? row.key[1] : undefined)
  );

export const readBotBudgetsFromBotFlock = (
  flock: BotFlockReadable
): Record<string, BotBudgetDoc> => {
  const out: Record<string, BotBudgetDoc> = {};
  for (const row of flock.scan({ prefix: ['budget'] })) {
    if (row.key.length !== 2 || row.key[0] !== 'budget' || typeof row.key[1] !== 'string') {
      continue;
    }
    const doc = normalizeBotBudgetDoc(row.value, row.key[1]);
    if (doc) out[doc.id] = doc;
  }
  return out;
};

export const writeBotBudgetToBotFlock = (
  flock: BotFlockWritable<BotStateBudgetKey>,
  budget: BotBudgetDoc
): boolean => {
  const normalized = normalizeBotBudgetDoc(budget, budget.id);
  if (!normalized) return false;
  const key = botStateFlockKeys.budget(normalized.id);
  const existing = readExactRow(flock, key);
  const prev = existing ? normalizeBotBudgetDoc(existing.value, normalized.id) : undefined;
  if (prev && jsonEqual(prev, normalized)) return false;
  flock.set(key, normalized);
  flock.commit();
  return true;
};

export const applyBotBudgetFlockEvents = (
  previous: Readonly<Record<string, BotBudgetDoc>>,
  events: readonly BotFlockScanRow[]
): Readonly<Record<string, BotBudgetDoc>> =>
  applyKeyedRowEvents(previous, events, 'budget', normalizeBotOutcomeEntityId, (row) =>
    normalizeBotBudgetDoc(row.value, typeof row.key[1] === 'string' ? row.key[1] : undefined)
  );

export const readBotBlockersFromBotFlock = (
  flock: BotFlockReadable
): Record<string, BotBlockerDoc> => {
  const out: Record<string, BotBlockerDoc> = {};
  for (const row of flock.scan({ prefix: ['blocker'] })) {
    if (row.key.length !== 2 || row.key[0] !== 'blocker' || typeof row.key[1] !== 'string') {
      continue;
    }
    const doc = normalizeBotBlockerDoc(row.value, row.key[1]);
    if (doc) out[doc.id] = doc;
  }
  return out;
};

export const writeBotBlockerToBotFlock = (
  flock: BotFlockWritable<BotStateBlockerKey>,
  blocker: BotBlockerDoc
): boolean => {
  const normalized = normalizeBotBlockerDoc(blocker, blocker.id);
  if (!normalized) return false;
  const key = botStateFlockKeys.blocker(normalized.id);
  const existing = readExactRow(flock, key);
  const prev = existing ? normalizeBotBlockerDoc(existing.value, normalized.id) : undefined;
  if (prev && jsonEqual(prev, normalized)) return false;
  flock.set(key, normalized);
  flock.commit();
  return true;
};

export const deleteBotBlockerFromBotFlock = (
  flock: BotFlockWritable<BotStateBlockerKey>,
  blockerId: string
): boolean => {
  const normalizedId = normalizeBotBlockerId(blockerId);
  if (!normalizedId) return false;
  const key = botStateFlockKeys.blocker(normalizedId);
  if (!readExactRow(flock, key)) return false;
  flock.delete(key);
  flock.commit();
  return true;
};

export const applyBotBlockerFlockEvents = (
  previous: Readonly<Record<string, BotBlockerDoc>>,
  events: readonly BotFlockScanRow[]
): Readonly<Record<string, BotBlockerDoc>> =>
  applyKeyedRowEvents(previous, events, 'blocker', normalizeBotBlockerId, (row) =>
    normalizeBotBlockerDoc(row.value, typeof row.key[1] === 'string' ? row.key[1] : undefined)
  );

export interface BotWorkflowRebindCounts {
  readonly promises: number;
  readonly childWatches: number;
  readonly watchedPrs: number;
}

/**
 * Rebinds open workflow pointers (pending promises, armed child watches, and
 * open watched PRs) in a Bot's state Flock from `previousSessionId` to
 * `nextSessionId` during Bot conversation reset or machine switch so pending
 * commitments and PR/child notifications never strand on the archived shell.
 */
export const rebindBotActiveSessionWorkflowsInFlock = (
  flock: BotFlockReadable &
    BotFlockWritable<BotStatePromiseKey | BotStateChildWatchKey | BotStateWatchedPrKey>,
  previousSessionId: SessionId,
  nextSessionId: SessionId,
  now: number
): BotWorkflowRebindCounts => {
  if (!previousSessionId || !nextSessionId || previousSessionId === nextSessionId) {
    return { promises: 0, childWatches: 0, watchedPrs: 0 };
  }
  let promises = 0;
  let childWatches = 0;
  let watchedPrs = 0;
  let dirty = false;

  for (const promise of Object.values(readBotPromisesFromBotFlock(flock))) {
    if (promise.status !== 'pending' || promise.sourceSessionId !== previousSessionId) continue;
    flock.set(botStateFlockKeys.promise(promise.id), {
      ...promise,
      sourceSessionId: nextSessionId,
      updatedAt: Math.max(promise.updatedAt, now),
    });
    promises += 1;
    dirty = true;
  }

  for (const watch of Object.values(readBotChildWatchesFromBotFlock(flock))) {
    if (watch.status !== 'armed' || watch.parentSessionId !== previousSessionId) continue;
    flock.set(botStateFlockKeys.childWatch(watch.childSessionId), {
      ...watch,
      parentSessionId: nextSessionId,
      updatedAt: Math.max(watch.updatedAt, now),
    });
    childWatches += 1;
    dirty = true;
  }

  for (const pr of Object.values(readBotWatchedPrsFromBotFlock(flock))) {
    if (
      pr.status === 'merged' ||
      pr.status === 'closed' ||
      pr.sourceSessionId !== previousSessionId
    ) {
      continue;
    }
    flock.set(botStateFlockKeys.watchedPr(pr.key), {
      ...pr,
      sourceSessionId: nextSessionId,
      updatedAt: Math.max(pr.updatedAt, now),
    });
    watchedPrs += 1;
    dirty = true;
  }

  if (dirty) {
    flock.commit();
  }
  return { promises, childWatches, watchedPrs };
};

// ---------------------------------------------------------------------------
// 2. Workspace Bot Collaboration Requests Flock (`{workspaceId}:br`)
// ---------------------------------------------------------------------------

export type BotRequestsFlockKey = ['request', BotId, string];

export const botRequestsFlockKeys = {
  request: (toBotId: BotId, requestId: string): BotRequestsFlockKey => [
    'request',
    toBotId,
    requestId,
  ],
} as const;

const parseBotRequestRow = (
  key: readonly unknown[],
  value: unknown
): { readonly key: BotRequestsFlockKey; readonly value: BotCollabRequestDoc } | undefined => {
  if (
    key.length !== 3 ||
    key[0] !== 'request' ||
    typeof key[1] !== 'string' ||
    typeof key[2] !== 'string'
  ) {
    return undefined;
  }
  const botId = key[1].trim() as BotId;
  const requestId = normalizeBotCollabRequestId(key[2]);
  if (!botId || !requestId) return undefined;
  const doc = normalizeBotCollabRequestDoc(value, requestId);
  if (!doc || doc.id !== requestId || doc.toBotId !== botId) return undefined;
  return { key: botRequestsFlockKeys.request(botId, requestId), value: doc };
};

export const readAllBotRequestsFromFlock = (flock: BotFlockReadable): BotCollabRequestDoc[] => {
  const out: BotCollabRequestDoc[] = [];
  for (const candidate of flock.scan({ prefix: ['request'] })) {
    const parsed = parseBotRequestRow(candidate.key, candidate.value);
    if (parsed) out.push(parsed.value);
  }
  return out;
};

export const readAllBotRequestsByBotFromFlock = (
  flock: BotFlockReadable
): Record<string, Record<string, BotCollabRequestDoc>> => {
  const byBot: Record<string, Record<string, BotCollabRequestDoc>> = {};
  for (const candidate of flock.scan({ prefix: ['request'] })) {
    const parsed = parseBotRequestRow(candidate.key, candidate.value);
    if (!parsed) continue;
    (byBot[parsed.value.toBotId] ??= {})[parsed.value.id] = parsed.value;
  }
  return byBot;
};

export const readBotRequestsForBotFromFlock = (
  flock: BotFlockReadable,
  botId: BotId
): Record<string, BotCollabRequestDoc> => {
  const out: Record<string, BotCollabRequestDoc> = {};
  for (const candidate of flock.scan({ prefix: ['request', botId] })) {
    const parsed = parseBotRequestRow(candidate.key, candidate.value);
    if (parsed && parsed.value.toBotId === botId) {
      out[parsed.value.id] = parsed.value;
    }
  }
  return out;
};

export const readBotRequestFromFlock = (
  flock: BotFlockReadable,
  botId: BotId,
  requestId: string
): BotCollabRequestDoc | undefined => {
  const normalizedId = normalizeBotCollabRequestId(requestId);
  if (!normalizedId) return undefined;
  const existing = readExactRow(flock, botRequestsFlockKeys.request(botId, normalizedId));
  return existing ? parseBotRequestRow(existing.key, existing.value)?.value : undefined;
};

export const writeBotRequestToFlock = (
  flock: BotFlockWritable<BotRequestsFlockKey>,
  request: BotCollabRequestDoc
): boolean => {
  const normalized = normalizeBotCollabRequestDoc(request, request.id);
  if (!normalized) return false;
  const key = botRequestsFlockKeys.request(normalized.toBotId, normalized.id);
  const existing = readExactRow(flock, key);
  const prevParsed = existing ? parseBotRequestRow(existing.key, existing.value) : undefined;
  if (prevParsed && jsonEqual(prevParsed.value, normalized)) return false;
  flock.set(key, normalized);
  flock.commit();
  return true;
};

export const deleteBotRequestFromFlock = (
  flock: BotFlockWritable<BotRequestsFlockKey>,
  botId: BotId,
  requestId: string
): boolean => {
  const normalizedId = normalizeBotCollabRequestId(requestId);
  if (!normalizedId) return false;
  const key = botRequestsFlockKeys.request(botId, normalizedId);
  if (!readExactRow(flock, key)) return false;
  flock.delete(key);
  flock.commit();
  return true;
};

export const applyBotRequestsFlockEvents = (
  previous: Readonly<Record<string, Readonly<Record<string, BotCollabRequestDoc>>>>,
  events: readonly BotFlockScanRow[]
): Readonly<Record<string, Readonly<Record<string, BotCollabRequestDoc>>>> => {
  let next: Record<string, Record<string, BotCollabRequestDoc>> | null = null;
  const cloneBotMap = (botId: string): Record<string, BotCollabRequestDoc> => {
    next ??= { ...(previous as Record<string, Record<string, BotCollabRequestDoc>>) };
    if (next[botId] === previous[botId]) {
      next[botId] = { ...(previous[botId] ?? {}) };
    } else if (!next[botId]) {
      next[botId] = {};
    }
    return next[botId]!;
  };
  for (const event of events) {
    if (
      event.key.length !== 3 ||
      event.key[0] !== 'request' ||
      typeof event.key[1] !== 'string' ||
      typeof event.key[2] !== 'string'
    ) {
      continue;
    }
    const botId = event.key[1].trim() as BotId;
    const requestId = normalizeBotCollabRequestId(event.key[2]);
    if (!botId || !requestId) continue;
    const currentByBot = next ?? previous;
    const currentMap = currentByBot[botId];
    const parsed =
      event.value === undefined ? undefined : parseBotRequestRow(event.key, event.value);
    if (!parsed) {
      if (currentMap && Object.prototype.hasOwnProperty.call(currentMap, requestId)) {
        const botMap = cloneBotMap(botId);
        delete botMap[requestId];
        if (Object.keys(botMap).length === 0) {
          delete next![botId];
        }
      }
      continue;
    }
    if (!jsonEqual(currentMap?.[requestId], parsed.value)) {
      cloneBotMap(botId)[requestId] = parsed.value;
    }
  }
  return next ?? previous;
};

// ---------------------------------------------------------------------------
// 3. Workspace Bot Avatars Flock (`{workspaceId}:ba`)
// ---------------------------------------------------------------------------

export const BOT_AVATAR_ROW_VERSION = 1 as const;

export type BotAvatarRow = {
  readonly v: 1;
  readonly rev: string;
  readonly dataUrl: string;
  readonly updatedAt: number;
};

export type BotAvatarsFlockKey = ['avatar', BotId];

export const botAvatarsFlockKeys = {
  avatar: (botId: BotId): BotAvatarsFlockKey => ['avatar', botId],
} as const;

export const normalizeBotAvatarRow = (raw: unknown): BotAvatarRow | undefined => {
  if (!isPlainRecord(raw)) return undefined;
  if (raw.v !== BOT_AVATAR_ROW_VERSION) return undefined;
  const rev = normalizeBoundedText(raw.rev, BOT_AVATAR_REV_MAX_CHARS);
  const rawUrl = typeof raw.dataUrl === 'string' ? raw.dataUrl.trim() : '';
  if (!rev || !rawUrl.startsWith('data:image/') || rawUrl.length > BOT_AVATAR_URL_MAX_CHARS) {
    return undefined;
  }
  const updatedAt = normalizeNonNegativeTimestamp(raw.updatedAt, 0);
  return {
    v: BOT_AVATAR_ROW_VERSION,
    rev,
    dataUrl: rawUrl,
    updatedAt,
  };
};

const parseBotAvatarEntry = (
  key: readonly unknown[],
  value: unknown
): { readonly botId: BotId; readonly value: BotAvatarRow } | undefined => {
  if (key.length !== 2 || key[0] !== 'avatar' || typeof key[1] !== 'string') return undefined;
  const botId = key[1].trim() as BotId;
  if (!botId) return undefined;
  const row = normalizeBotAvatarRow(value);
  return row ? { botId, value: row } : undefined;
};

export const readBotAvatarsFromFlock = (flock: BotFlockReadable): Record<string, BotAvatarRow> => {
  const out: Record<string, BotAvatarRow> = {};
  for (const candidate of flock.scan({ prefix: ['avatar'] })) {
    const parsed = parseBotAvatarEntry(candidate.key, candidate.value);
    if (parsed) out[parsed.botId] = parsed.value;
  }
  return out;
};

export const writeBotAvatarToFlock = (
  flock: BotFlockWritable<BotAvatarsFlockKey>,
  botId: BotId,
  row: BotAvatarRow
): boolean => {
  const normalized = normalizeBotAvatarRow(row);
  if (!normalized) return false;
  const key = botAvatarsFlockKeys.avatar(botId);
  const existing = readExactRow(flock, key);
  const prevParsed = existing ? parseBotAvatarEntry(existing.key, existing.value) : undefined;
  if (prevParsed && jsonEqual(prevParsed.value, normalized)) return false;
  flock.set(key, normalized);
  flock.commit();
  return true;
};

export const deleteBotAvatarFromFlock = (
  flock: BotFlockWritable<BotAvatarsFlockKey>,
  botId: BotId
): boolean => {
  const key = botAvatarsFlockKeys.avatar(botId);
  if (!readExactRow(flock, key)) return false;
  flock.delete(key);
  flock.commit();
  return true;
};

export const applyBotAvatarsFlockEvents = (
  previous: Readonly<Record<string, BotAvatarRow>>,
  events: readonly BotFlockScanRow[]
): Readonly<Record<string, BotAvatarRow>> =>
  applyKeyedRowEvents(
    previous,
    events,
    'avatar',
    (raw) => raw.trim() || undefined,
    (row) => parseBotAvatarEntry(row.key, row.value)?.value
  );
