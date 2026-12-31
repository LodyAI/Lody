import { resolveLogicalParentRowId } from './opened-by-tree';

/**
 * The Status view's tiers in display order:
 * - `focus`   (进行中): expanded by default, manually ordered via `orderKey`
 * - `later`   (稍后):   collapsed by default, snoozed until `snoozedUntil`, sorted by wake-up time ascending
 * - `settled` (已完成): collapsed by default, explicitly settled only, newest settle first
 *
 * Seven quiet days never settle a conversation; they only mark it idle (`statusViewIdle`).
 *
 * Pure: every time-dependent rule takes `nowMs` on the synced server clock.
 * Behavior: specs/sidebar-status-view.md.
 */
export const STATUS_VIEW_TIERS = ['focus', 'later', 'settled'] as const;

export type StatusViewTier = (typeof STATUS_VIEW_TIERS)[number];

/** Quiet window after which an active conversation reads as idle (7 days). Display only. */
export const STATUS_VIEW_IDLE_AFTER_MS = 7 * 24 * 60 * 60 * 1000;

/** Window during which an expired snooze shows its quiet woken alarm mark (24 hours). Display only. */
export const STATUS_VIEW_WOKEN_DURATION_MS = 24 * 60 * 60 * 1000;

/** Rows past this many top-level entries fold behind "Show all" in Settled. */
export const STATUS_VIEW_SETTLED_FOLD_THRESHOLD = 20;

/** What classification needs of one row. */
export type StatusViewTierInput = {
  /** Latest activity in epoch ms; 0 or null when unknown. */
  activityAt?: number | null;
  lastReadAt?: number | null;
  isWorking?: boolean;
  isWaitingPermission?: boolean;
  snoozedUntil?: number | null;
  settledAt?: number | null;
  focusRestoredAt?: number | null;
};

const finite = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;

export type UnreadRelation = {
  parentSessionId?: string | null;
  parentConversationId?: string | null;
  openedBySessionId?: string | null;
};

/** Logical children report through their parent. Internal Tabs keep their own receipts. */
export function isAttachedConversation(session: UnreadRelation): boolean {
  return !session.parentSessionId && resolveLogicalParentRowId(session) !== undefined;
}

export type SessionUnreadRecord = {
  lastMessageAt?: number | null;
  unreadMessageAt?: number | null;
};

/**
 * Normalizes a persisted `unreadMessageAt` tri-state without coercing
 * `undefined` (legacy fallback to `lastMessageAt`) into `null` (explicitly quiet).
 */
export const normalizeUnreadMessageAt = (value: unknown): number | null | undefined =>
  value === null ? null : (finite(value) ?? undefined);

/**
 * Resolves the effective message timestamp that drives human unread indicators.
 *
 * - `unreadMessageAt === null`: explicitly quiet (e.g. only Agent-consumed turns).
 * - Finite `unreadMessageAt`: latest human-alertable turn completion.
 * - `unreadMessageAt === undefined`: legacy fallback to `lastMessageAt`.
 */
export function resolveSessionEffectiveUnreadAt(
  session: SessionUnreadRecord | null | undefined
): number | null {
  if (!session) return null;
  if (session.unreadMessageAt === null) return null;
  const unreadAt = finite(session.unreadMessageAt);
  if (unreadAt !== null) return unreadAt;
  return finite(session.lastMessageAt);
}

/**
 * Later and Settled start collapsed so Focus remains the sole active list.
 * Surfaces own the stored override; this is only the default.
 */
export function isStatusTierCollapsedByDefault(key: string): boolean {
  return key === 'later' || key === 'settled';
}

/**
 * The elapsed `snoozedUntil` once `nowMs >= snoozedUntil`, otherwise `null`.
 * Derives quiet wake-up marks and 7-day idle grace without background writes.
 */
export function expiredSnoozeTimestamp(
  snoozedUntil: number | null | undefined,
  nowMs: number
): number | null {
  const until = finite(snoozedUntil);
  if (until === null) return null;
  return until <= nowMs ? until : null;
}

/**
 * The wake-up time of a row still showing its quiet woken alarm mark, or `null`.
 * The mark clears when opened (`lastReadAt >= wokeAt`), manually placed or restored
 * (`focusRestoredAt >= wokeAt`), or after `STATUS_VIEW_WOKEN_DURATION_MS` (24 hours).
 */
export function statusViewWokenAt(
  snoozedUntil: number | null | undefined,
  focusRestoredAt: number | null | undefined,
  nowMs: number,
  lastReadAt?: number | null
): number | null {
  const wokeAt = expiredSnoozeTimestamp(snoozedUntil, nowMs);
  if (wokeAt === null) return null;
  if (nowMs - wokeAt >= STATUS_VIEW_WOKEN_DURATION_MS) return null;
  if (wokeAt <= (finite(focusRestoredAt) ?? 0)) return null;
  const read = finite(lastReadAt);
  if (read !== null && read >= wokeAt) return null;
  return wokeAt;
}

/** Real activity timestamp of a row; an expired snooze never bumps displayed or sorted time. */
export function statusViewActivityAt(
  activityAt: number | null | undefined,
  _snoozedUntil?: number | null,
  _nowMs?: number
): number {
  return finite(activityAt) ?? 0;
}

/**
 * Latest activity a quiet-time rule measures from: real messages, an expired
 * snooze (preventing an old woken row from turning idle immediately), or a
 * restore to Focus.
 */
export function statusViewAttentionAt(input: StatusViewTierInput, nowMs: number): number {
  return Math.max(
    finite(input.activityAt) ?? 0,
    expiredSnoozeTimestamp(input.snoozedUntil, nowMs) ?? 0,
    finite(input.focusRestoredAt) ?? 0
  );
}

/**
 * Unread when the latest human-alertable message is newer than the read receipt.
 * `unreadMessageAt === null` suppresses unread for quiet Agent-consumed turns;
 * `undefined` falls back to `lastMessageAt`. Expired snoozes never mark unread.
 */
export function statusViewUnread(
  input: UnreadRelation & {
    lastMessageAt?: number | null;
    unreadMessageAt?: number | null;
    lastReadAt?: number | null;
    snoozedUntil?: number | null;
  },
  _nowMs?: number
): boolean {
  if (isAttachedConversation(input)) return false;
  const effective = resolveSessionEffectiveUnreadAt(input);
  if (effective === null) return false;
  const read = finite(input.lastReadAt);
  return read === null || effective > read;
}

/**
 * Classify one non-pinned, non-archived conversation into Focus, Later or Settled.
 *
 * Snooze expiry is derived, so no background writer is needed across offline
 * replicas. Only an explicit settle (`settledAt` with no newer activity) settles.
 */
export function statusViewTier(input: StatusViewTierInput, nowMs: number): StatusViewTier {
  // Blocked permission approvals always surface in Focus so they are never hidden.
  if (input.isWaitingPermission) return 'focus';

  const snoozedUntil = finite(input.snoozedUntil);
  if (snoozedUntil !== null && snoozedUntil > nowMs) return 'later';

  const effectiveMessageMs = Math.max(
    finite(input.activityAt) ?? 0,
    expiredSnoozeTimestamp(snoozedUntil, nowMs) ?? 0
  );
  const settledAt = finite(input.settledAt);
  if (settledAt !== null && settledAt > 0 && effectiveMessageMs <= settledAt) return 'settled';

  return 'focus';
}

/**
 * Display-only idle mark: a Focus (or pinned) conversation that has been quiet for
 * `STATUS_VIEW_IDLE_AFTER_MS`, is not working and is not waiting for approval.
 * Later and Settled rows are never idle. It changes no tier and writes nothing.
 */
export function statusViewIdle(input: StatusViewTierInput, nowMs: number): boolean {
  if (input.isWaitingPermission || input.isWorking) return false;
  if (statusViewTier(input, nowMs) !== 'focus') return false;
  const at = statusViewAttentionAt(input, nowMs);
  return at > 0 && nowMs - at >= STATUS_VIEW_IDLE_AFTER_MS;
}

/**
 * The next instant after `nowMs` at which this row's tier, woken mark or idle
 * mark can change by time alone, or `null`.
 */
export function statusViewTierChangeAt(input: StatusViewTierInput, nowMs: number): number | null {
  const snoozedUntil = finite(input.snoozedUntil);
  if (snoozedUntil !== null && snoozedUntil > nowMs) return snoozedUntil;
  if (statusViewTier(input, nowMs) !== 'focus') return null;
  let next: number | null = null;
  const consider = (at: number | null) => {
    if (at !== null && at > nowMs && (next === null || at < next)) next = at;
  };
  const wokeAt = statusViewWokenAt(
    input.snoozedUntil,
    input.focusRestoredAt,
    nowMs,
    input.lastReadAt
  );
  if (wokeAt !== null) {
    consider(wokeAt + STATUS_VIEW_WOKEN_DURATION_MS);
  }
  if (!input.isWaitingPermission && !input.isWorking) {
    const at = statusViewAttentionAt(input, nowMs);
    if (at > 0) consider(at + STATUS_VIEW_IDLE_AFTER_MS);
  }
  return next;
}

/**
 * Compact countdown label for a snoozed conversation in Later, e.g. `3d`,
 * `2h`, `45m`, `<1m`. Returns `null` once expired.
 */
export function formatSnoozeCountdown(snoozedUntilMs: number, nowMs: number): string | null {
  const remainingMs = snoozedUntilMs - nowMs;
  if (!Number.isFinite(remainingMs) || remainingMs <= 0) return null;

  const minuteMs = 60_000;
  const hourMs = 60 * minuteMs;
  const dayMs = 24 * hourMs;

  if (remainingMs < minuteMs) return '<1m';
  if (remainingMs < 59.5 * minuteMs) return `${Math.ceil(remainingMs / minuteMs)}m`;
  if (remainingMs < 23.5 * hourMs) return `${Math.ceil(remainingMs / hourMs)}h`;
  return `${Math.max(1, Math.round(remainingMs / dayMs))}d`;
}

export type SnoozePresetId = 'oneHour' | 'laterToday' | 'tomorrowMorning' | 'nextWeek';

export type SnoozePreset = {
  id: SnoozePresetId;
  timestamp: number;
  countdown: string;
};

/**
 * Quick snooze targets relative to `now`. Morning anchors use the host's local
 * wall clock (the person's time zone), so the result depends on it.
 */
export function buildSnoozePresets(now: Date | number): SnoozePreset[] {
  const nowDate = new Date(typeof now === 'number' ? now : now.getTime());
  const nowMs = nowDate.getTime();
  const oneHour = nowMs + 60 * 60 * 1000;
  const laterToday = nowMs + 3 * 60 * 60 * 1000;

  const tomorrow = new Date(nowMs);
  tomorrow.setDate(tomorrow.getDate() + 1);
  tomorrow.setHours(9, 0, 0, 0);
  const tomorrowMorning = tomorrow.getTime();

  const nextMonday = new Date(nowMs);
  const dayOfWeek = nextMonday.getDay(); // 0=Sun..6=Sat
  // On Sunday, tomorrow morning is already Monday 9:00, so Next week targets the following Monday.
  const daysUntilMonday = dayOfWeek === 0 ? 8 : 8 - dayOfWeek;
  nextMonday.setDate(nextMonday.getDate() + daysUntilMonday);
  nextMonday.setHours(9, 0, 0, 0);
  const nextWeek = nextMonday.getTime();

  return [
    { id: 'oneHour', timestamp: oneHour, countdown: formatSnoozeCountdown(oneHour, nowMs) ?? '1h' },
    {
      id: 'laterToday',
      timestamp: laterToday,
      countdown: formatSnoozeCountdown(laterToday, nowMs) ?? '3h',
    },
    {
      id: 'tomorrowMorning',
      timestamp: tomorrowMorning,
      countdown: formatSnoozeCountdown(tomorrowMorning, nowMs) ?? '1d',
    },
    {
      id: 'nextWeek',
      timestamp: nextWeek,
      countdown: formatSnoozeCountdown(nextWeek, nowMs) ?? '7d',
    },
  ];
}
