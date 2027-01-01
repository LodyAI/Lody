import {
  isPlainRecord,
  normalizeBoundedText,
  normalizeNonNegativeTimestamp,
} from './bot-normalize';
import type { BotId, SessionId } from './ids';

export const BOT_CHILD_WATCH_VERSION = 1 as const;
export const BOT_CHILD_WATCH_STATUSES = ['armed', 'notified', 'cancelled'] as const;
export const BOT_CHILD_WATCH_NOTE_MAX_CHARS = 500;
export const BOT_CHILD_WATCH_RETENTION_LIMIT = 200;

export type BotChildWatchStatus = (typeof BOT_CHILD_WATCH_STATUSES)[number];

/**
 * Durable one-shot child-settle subscription (`['childWatch', childSessionId]`)
 * stored inside the owning Bot's lazy state Flock (`{workspaceId}:bot:{botKey}`).
 *
 * When a watched child session completes, fails, or blocks awaiting the user
 * (even while the parent Bot session is `sleeping`), the daemon wakes
 * `parentSessionId` once and marks this record `notified` so it never double-fires.
 */
export type BotChildWatchDoc = {
  readonly v: 1;
  readonly childSessionId: SessionId;
  readonly parentSessionId: SessionId;
  readonly botId: BotId;
  readonly ownerUserId: string;
  readonly notifyOnResponse: boolean;
  readonly status: BotChildWatchStatus;
  readonly armedAt: number;
  readonly watchId?: string;
  readonly updatedAt: number;
  readonly notifiedAt?: number;
  readonly blockedNotifiedAt?: number;
  readonly settledReason?: 'completed' | 'failed' | 'blocked' | 'cancelled';
  readonly note?: string;
};

export const normalizeBotChildWatchDoc = (
  raw: unknown,
  fallbackChildSessionId?: string
): BotChildWatchDoc | undefined => {
  if (!isPlainRecord(raw) || raw.v !== BOT_CHILD_WATCH_VERSION) return undefined;
  const childSessionId = normalizeBoundedText(raw.childSessionId ?? fallbackChildSessionId, 200, {
    collapseWhitespace: true,
  });
  const parentSessionId = normalizeBoundedText(raw.parentSessionId, 200, {
    collapseWhitespace: true,
  });
  const botId = normalizeBoundedText(raw.botId, 200, { collapseWhitespace: true });
  const ownerUserId = normalizeBoundedText(raw.ownerUserId, 200, { collapseWhitespace: true });
  if (!childSessionId || !parentSessionId || !botId || !ownerUserId) return undefined;
  if (childSessionId === parentSessionId) return undefined;

  const statusRaw = raw.status;
  if (statusRaw !== 'armed' && statusRaw !== 'notified' && statusRaw !== 'cancelled') {
    return undefined;
  }
  const armedAt = normalizeNonNegativeTimestamp(raw.armedAt, 0);
  const watchId = normalizeBoundedText(raw.watchId, 128, { collapseWhitespace: true });
  const updatedAt = normalizeNonNegativeTimestamp(raw.updatedAt, armedAt);
  const notifiedAt =
    typeof raw.notifiedAt === 'number' && Number.isFinite(raw.notifiedAt) && raw.notifiedAt >= 0
      ? raw.notifiedAt
      : undefined;
  const blockedNotifiedAt =
    typeof raw.blockedNotifiedAt === 'number' &&
    Number.isFinite(raw.blockedNotifiedAt) &&
    raw.blockedNotifiedAt >= 0
      ? raw.blockedNotifiedAt
      : undefined;
  const settledReason =
    raw.settledReason === 'completed' ||
    raw.settledReason === 'failed' ||
    raw.settledReason === 'blocked' ||
    raw.settledReason === 'cancelled'
      ? raw.settledReason
      : undefined;
  const note = normalizeBoundedText(raw.note, BOT_CHILD_WATCH_NOTE_MAX_CHARS);

  return {
    v: BOT_CHILD_WATCH_VERSION,
    childSessionId: childSessionId as SessionId,
    parentSessionId: parentSessionId as SessionId,
    botId: botId as BotId,
    ownerUserId,
    notifyOnResponse: raw.notifyOnResponse !== false,
    status: statusRaw,
    armedAt,
    ...(watchId ? { watchId } : {}),
    updatedAt,
    ...(notifiedAt !== undefined ? { notifiedAt } : {}),
    ...(blockedNotifiedAt !== undefined ? { blockedNotifiedAt } : {}),
    ...(settledReason ? { settledReason } : {}),
    ...(note ? { note } : {}),
  };
};

export function createBotChildWatchDoc(input: {
  readonly childSessionId: SessionId;
  readonly parentSessionId: SessionId;
  readonly botId: BotId;
  readonly ownerUserId: string;
  readonly notifyOnResponse?: boolean;
  readonly note?: string;
  readonly watchId?: string;
  readonly now: number;
}): BotChildWatchDoc {
  if (input.childSessionId === input.parentSessionId) {
    throw new Error('A Bot session cannot watch itself');
  }
  const note = normalizeBoundedText(input.note, BOT_CHILD_WATCH_NOTE_MAX_CHARS);
  const watchId = normalizeBoundedText(input.watchId, 128, { collapseWhitespace: true });
  const doc: BotChildWatchDoc = {
    v: BOT_CHILD_WATCH_VERSION,
    childSessionId: input.childSessionId,
    parentSessionId: input.parentSessionId,
    botId: input.botId,
    ownerUserId: input.ownerUserId,
    notifyOnResponse: input.notifyOnResponse !== false,
    status: 'armed',
    armedAt: input.now,
    ...(watchId ? { watchId } : {}),
    updatedAt: input.now,
    ...(note ? { note } : {}),
  };
  const normalized = normalizeBotChildWatchDoc(doc);
  if (!normalized) throw new Error('Invalid child watch input');
  return normalized;
}

export function formatBotChildWatchWakePrompt(args: {
  readonly childSessionId: SessionId;
  readonly childTitle?: string;
  readonly reason: 'completed' | 'failed' | 'blocked';
  readonly note?: string;
  readonly summary?: string;
}): string {
  const title = args.childTitle?.trim() || args.childSessionId;
  const header = `[Watched child ${args.reason}: ${title} (session: ${args.childSessionId})]`;
  const lines = [header];
  if (args.note?.trim()) lines.push(`Watch note: ${args.note.trim()}`);
  if (args.summary?.trim()) lines.push(`Latest update: ${args.summary.trim()}`);
  return lines.join('\n');
}

export function selectPrunableBotChildWatchIds(
  watches: Readonly<Record<string, BotChildWatchDoc>>,
  limit: number = BOT_CHILD_WATCH_RETENTION_LIMIT
): string[] {
  const maxRetained = Math.max(0, Math.floor(limit));
  const settled = Object.values(watches).filter((w) => w.status !== 'armed');
  if (settled.length <= maxRetained) return [];
  settled.sort(
    (a, b) =>
      (a.notifiedAt ?? a.updatedAt) - (b.notifiedAt ?? b.updatedAt) ||
      a.childSessionId.localeCompare(b.childSessionId)
  );
  return settled.slice(0, settled.length - maxRetained).map((w) => w.childSessionId);
}
