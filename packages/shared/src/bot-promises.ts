import {
  isPlainRecord,
  normalizeBoundedText,
  normalizeNonNegativeTimestamp,
} from './bot-normalize';
import type { BotId, SessionId } from './ids';

export const BOT_PROMISE_VERSION = 1 as const;
export const BOT_PROMISE_STATUSES = ['pending', 'delivered', 'withdrawn', 'unconfirmed'] as const;
export const BOT_PROMISE_MAX_RESCHEDULES = 3;
export const BOT_PROMISE_MAX_DUE_MS = 366 * 24 * 60 * 60_000;
export const BOT_PROMISE_OVERDUE_REMINDER_INTERVAL_MS = 24 * 60 * 60_000;
export const BOT_PROMISE_UNCONFIRMED_EXPIRY_MS = 7 * 24 * 60 * 60_000;
export const BOT_PROMISE_OUTCOME_MAX_CHARS = 500;
export const BOT_PROMISE_NOTE_MAX_CHARS = 1000;
export const BOT_PROMISE_RETENTION_LIMIT = 200;

export type BotPromiseStatus = (typeof BOT_PROMISE_STATUSES)[number];

/**
 * First-class conversational commitment (`['promise', promiseId]`) stored in the
 * owning Bot's lazy state Flock (`{workspaceId}:bot:{botKey}`).
 *
 * Lifecycle mirrors DevinBot's contract:
 * - Wakes the owning session at `dueAt`
 * - Sends at most one daily overdue reminder (`24h` cadence)
 * - Caps `reschedule` at `3` times
 * - Auto-closes as `unconfirmed` after `7` days overdue
 */
export type BotPromiseDoc = {
  readonly v: 1;
  readonly id: string;
  readonly botId: BotId;
  readonly ownerUserId: string;
  readonly sourceSessionId: SessionId;
  readonly outcome: string;
  readonly replyTo?: string;
  readonly dueAt: number;
  readonly status: BotPromiseStatus;
  readonly rescheduleCount: number;
  readonly lastReminderAt?: number;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly closedAt?: number;
  readonly note?: string;
};

const PROMISE_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;

export const normalizeBotPromiseId = (raw: unknown): string | undefined => {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return PROMISE_ID_PATTERN.test(trimmed) ? trimmed : undefined;
};

export const normalizeBotPromiseDoc = (
  raw: unknown,
  fallbackId?: string
): BotPromiseDoc | undefined => {
  if (!isPlainRecord(raw) || raw.v !== BOT_PROMISE_VERSION) return undefined;
  const id = normalizeBotPromiseId(raw.id ?? fallbackId);
  const botId = normalizeBoundedText(raw.botId, 200, { collapseWhitespace: true });
  const ownerUserId = normalizeBoundedText(raw.ownerUserId, 200, { collapseWhitespace: true });
  const sourceSessionId = normalizeBoundedText(raw.sourceSessionId, 200, {
    collapseWhitespace: true,
  });
  const outcome = normalizeBoundedText(raw.outcome, BOT_PROMISE_OUTCOME_MAX_CHARS, {
    collapseWhitespace: true,
  });
  if (!id || !botId || !ownerUserId || !sourceSessionId || !outcome) return undefined;

  const statusRaw = raw.status;
  if (
    statusRaw !== 'pending' &&
    statusRaw !== 'delivered' &&
    statusRaw !== 'withdrawn' &&
    statusRaw !== 'unconfirmed'
  ) {
    return undefined;
  }
  const dueAt =
    typeof raw.dueAt === 'number' && Number.isFinite(raw.dueAt) && raw.dueAt > 0
      ? raw.dueAt
      : undefined;
  if (dueAt === undefined) return undefined;

  const rescheduleCount =
    typeof raw.rescheduleCount === 'number' && Number.isFinite(raw.rescheduleCount)
      ? Math.max(0, Math.min(BOT_PROMISE_MAX_RESCHEDULES, Math.floor(raw.rescheduleCount)))
      : 0;
  const createdAt = normalizeNonNegativeTimestamp(raw.createdAt, 0);
  const updatedAt = normalizeNonNegativeTimestamp(raw.updatedAt, createdAt);
  const lastReminderAt =
    typeof raw.lastReminderAt === 'number' &&
    Number.isFinite(raw.lastReminderAt) &&
    raw.lastReminderAt >= 0
      ? raw.lastReminderAt
      : undefined;
  const closedAt =
    typeof raw.closedAt === 'number' && Number.isFinite(raw.closedAt) && raw.closedAt >= 0
      ? raw.closedAt
      : undefined;
  const replyTo = normalizeBoundedText(raw.replyTo, 200, { collapseWhitespace: true });
  const note = normalizeBoundedText(raw.note, BOT_PROMISE_NOTE_MAX_CHARS);

  return {
    v: BOT_PROMISE_VERSION,
    id,
    botId: botId as BotId,
    ownerUserId,
    sourceSessionId: sourceSessionId as SessionId,
    outcome,
    ...(replyTo ? { replyTo } : {}),
    dueAt,
    status: statusRaw,
    rescheduleCount,
    ...(lastReminderAt !== undefined ? { lastReminderAt } : {}),
    createdAt,
    updatedAt,
    ...(closedAt !== undefined ? { closedAt } : {}),
    ...(note ? { note } : {}),
  };
};

export function createBotPromiseDoc(input: {
  readonly id: string;
  readonly botId: BotId;
  readonly ownerUserId: string;
  readonly sourceSessionId: SessionId;
  readonly outcome: string;
  readonly replyTo?: string;
  readonly dueAt: number;
  readonly note?: string;
  readonly now: number;
}): BotPromiseDoc {
  if (!Number.isFinite(input.dueAt) || input.dueAt <= input.now) {
    throw new Error('dueAt must be a future timestamp');
  }
  if (input.dueAt > input.now + BOT_PROMISE_MAX_DUE_MS) {
    throw new Error('dueAt must be within 366 days');
  }
  const doc = normalizeBotPromiseDoc({
    v: BOT_PROMISE_VERSION,
    id: input.id,
    botId: input.botId,
    ownerUserId: input.ownerUserId,
    sourceSessionId: input.sourceSessionId,
    outcome: input.outcome,
    ...(input.replyTo ? { replyTo: input.replyTo } : {}),
    dueAt: input.dueAt,
    status: 'pending',
    rescheduleCount: 0,
    createdAt: input.now,
    updatedAt: input.now,
    ...(input.note ? { note: input.note } : {}),
  });
  if (!doc) throw new Error('Invalid promise input');
  return doc;
}

export function rescheduleBotPromise(
  existing: BotPromiseDoc,
  dueAt: number,
  now: number,
  note?: string,
  outcome?: string
): BotPromiseDoc {
  if (existing.status !== 'pending') {
    throw new Error(`cannot reschedule promise in status ${existing.status}`);
  }
  if (existing.rescheduleCount >= BOT_PROMISE_MAX_RESCHEDULES) {
    throw new Error(`promise reschedule limit (${BOT_PROMISE_MAX_RESCHEDULES}) reached`);
  }
  if (!Number.isFinite(dueAt) || dueAt <= now) {
    throw new Error('dueAt must be a future timestamp');
  }
  if (dueAt > now + BOT_PROMISE_MAX_DUE_MS) {
    throw new Error('dueAt must be within 366 days');
  }
  const trimmedNote =
    note !== undefined ? normalizeBoundedText(note, BOT_PROMISE_NOTE_MAX_CHARS) : undefined;
  const nextNote = trimmedNote || existing.note;
  const nextOutcome =
    outcome !== undefined
      ? normalizeBoundedText(outcome, BOT_PROMISE_OUTCOME_MAX_CHARS, {
          collapseWhitespace: true,
        }) || existing.outcome
      : existing.outcome;
  return {
    ...existing,
    outcome: nextOutcome,
    dueAt,
    rescheduleCount: existing.rescheduleCount + 1,
    lastReminderAt: undefined,
    updatedAt: now,
    ...(nextNote ? { note: nextNote } : {}),
  };
}

export function closeBotPromise(
  existing: BotPromiseDoc,
  status: 'delivered' | 'withdrawn' | 'unconfirmed',
  now: number,
  note?: string
): BotPromiseDoc {
  if (existing.status !== 'pending') {
    throw new Error(`promise is already closed (${existing.status})`);
  }
  const nextNote =
    note !== undefined ? normalizeBoundedText(note, BOT_PROMISE_NOTE_MAX_CHARS) : existing.note;
  return {
    ...existing,
    status,
    closedAt: now,
    updatedAt: now,
    ...(nextNote ? { note: nextNote } : {}),
  };
}

export type BotPromiseTickAction =
  | {
      readonly kind: 'wake';
      readonly promise: BotPromiseDoc;
      readonly bucket: string;
      readonly overdueDays: number;
    }
  | { readonly kind: 'expire_unconfirmed'; readonly promise: BotPromiseDoc };

/**
 * Pure scheduler evaluation for a Bot's promises at timestamp `now`.
 * - Overdue >= 7 days → auto-close as `unconfirmed`.
 * - Due (`now >= dueAt`) with no reminder yet → wake once immediately (`bucket: 'due'`).
 * - Still overdue and `>= 24h` since last reminder → daily overdue wake (`bucket: 'day:<n>'`).
 */
export function evaluateBotPromisesTick(
  promises: readonly BotPromiseDoc[],
  now: number
): BotPromiseTickAction[] {
  const actions: BotPromiseTickAction[] = [];
  for (const promise of promises) {
    if (promise.status !== 'pending') continue;
    const overdueMs = now - promise.dueAt;
    if (overdueMs < 0) continue;

    if (overdueMs >= BOT_PROMISE_UNCONFIRMED_EXPIRY_MS) {
      actions.push({
        kind: 'expire_unconfirmed',
        promise: closeBotPromise(
          promise,
          'unconfirmed',
          now,
          'Auto-closed as unconfirmed after 7 days overdue.'
        ),
      });
      continue;
    }

    const overdueDays = Math.floor(overdueMs / BOT_PROMISE_OVERDUE_REMINDER_INTERVAL_MS);
    if (promise.lastReminderAt === undefined) {
      actions.push({
        kind: 'wake',
        promise: {
          ...promise,
          lastReminderAt: now,
          updatedAt: now,
        },
        bucket: 'due',
        overdueDays,
      });
      continue;
    }

    if (now - promise.lastReminderAt >= BOT_PROMISE_OVERDUE_REMINDER_INTERVAL_MS) {
      actions.push({
        kind: 'wake',
        promise: {
          ...promise,
          lastReminderAt: now,
          updatedAt: now,
        },
        bucket: `day:${overdueDays}`,
        overdueDays,
      });
    }
  }
  return actions;
}

export function formatBotPromiseWakePrompt(args: {
  readonly promise: BotPromiseDoc;
  readonly overdueDays: number;
}): string {
  const { promise, overdueDays } = args;
  const age = overdueDays > 0 ? `overdue by ${overdueDays}d` : 'due now';
  const lines = [
    `[Promise ${age}: ${promise.outcome} (id: ${promise.id})]`,
    ...(promise.replyTo ? [`reply_to: ${promise.replyTo}`] : []),
    `reschedules used: ${promise.rescheduleCount}/${BOT_PROMISE_MAX_RESCHEDULES}`,
    'Deliver the promised outcome now and close the promise via lody_bot_promise, or send a one-line status update to the human and reschedule dueAt (max 3 reschedules).',
  ];
  return lines.join('\n');
}

export function selectPrunableBotPromiseIds(
  promises: Readonly<Record<string, BotPromiseDoc>>,
  limit: number = BOT_PROMISE_RETENTION_LIMIT
): string[] {
  const maxRetained = Math.max(0, Math.floor(limit));
  const closed = Object.values(promises).filter((p) => p.status !== 'pending');
  if (closed.length <= maxRetained) return [];
  closed.sort(
    (a, b) => (a.closedAt ?? a.updatedAt) - (b.closedAt ?? b.updatedAt) || a.id.localeCompare(b.id)
  );
  return closed.slice(0, closed.length - maxRetained).map((p) => p.id);
}
