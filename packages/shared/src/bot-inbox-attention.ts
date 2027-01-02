import type {
  BotInboxCardDoc,
  BotInboxEffort,
  BotInboxOption,
  BotInboxSubject,
  BotInboxCardKind,
} from './bot-inbox';

export const BOT_INBOX_STALE_PRIORITY_MS = 24 * 60 * 60_000;
export const BOT_INBOX_PACING_ACTIVE_NON_PROTECTED = 3;
export const BOT_TURN_DIGEST_MESSAGE_PREFIX = 'bot-digest:';

export interface BotTurnEndDigest {
  readonly markdown: string;
  readonly activeCount: number;
  readonly heldCount: number;
  readonly signature: string;
}

const digestOrder = (a: BotInboxCardDoc, b: BotInboxCardDoc): number => {
  if (a.priority !== b.priority) return b.priority - a.priority;
  if (a.isBlocking !== b.isBlocking) return a.isBlocking ? -1 : 1;
  if (a.engagedAt !== b.engagedAt) return b.engagedAt - a.engagedAt;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
};

/**
 * Builds one replaceable turn-end Needs-you digest covering active items and a
 * compact rollup of auto-paced (`automaticallyHeld`) items. Returns `null` when
 * nothing requires attention or is held.
 */
export function buildBotTurnEndDigest(
  cards: readonly BotInboxCardDoc[],
  options?: { readonly maxListed?: number }
): BotTurnEndDigest | null {
  const maxListed = Math.max(1, Math.min(10, Math.floor(options?.maxListed ?? 5)));
  const active = cards
    .filter((card) => card.status === 'active' && card.automaticallyHeld !== true)
    .sort(digestOrder);
  const held = cards
    .filter((card) => card.status === 'snoozed' && card.automaticallyHeld === true)
    .sort(digestOrder);
  if (active.length === 0 && held.length === 0) return null;

  const lines: string[] = [];
  if (active.length > 0) {
    lines.push(`**Needs you (${active.length})**`);
    for (const card of active.slice(0, maxListed)) {
      const tag = card.isBlocking || card.urgency === 'blocking' ? '[blocking] ' : '';
      lines.push(`- ${tag}${card.title}`);
    }
    if (active.length > maxListed) {
      lines.push(`- +${active.length - maxListed} more open in Needs you`);
    }
  }
  if (held.length > 0) {
    const label = held.length === 1 ? '1 item' : `${held.length} items`;
    lines.push(`On hold: ${label} deferred (auto-paced)`);
  }

  const signature = [
    ...active.map(
      (card) => `a:${card.id}:${card.priority}:${card.isBlocking ? 1 : 0}:${card.title}`
    ),
    ...held.map((card) => `h:${card.id}`),
  ].join('|');

  return {
    markdown: lines.join('\n'),
    activeCount: active.length,
    heldCount: held.length,
    signature,
  };
}

export function hasActionableInboxSweepOutcome(outcome: {
  readonly expired: number;
  readonly reset: number;
  readonly paced: number;
  readonly woken: number;
}): boolean {
  return outcome.expired > 0 || outcome.reset > 0 || outcome.paced > 0 || outcome.woken > 0;
}

export const isProtectedFromPacing = (
  card: Pick<BotInboxCardDoc, 'isBlocking' | 'kind'>
): boolean =>
  card.isBlocking ||
  card.kind === 'permission' ||
  card.kind === 'secret' ||
  card.kind === 'pr_gate';

export function expireDueSnoozedCards(
  cards: readonly BotInboxCardDoc[],
  now: number
): { cards: BotInboxCardDoc[]; due: BotInboxCardDoc[] } {
  const due: BotInboxCardDoc[] = [];
  const next = cards.map((card) => {
    if (
      card.status !== 'snoozed' ||
      card.automaticallyHeld === true ||
      card.snoozeUntil === undefined ||
      card.snoozeUntil > now
    ) {
      return card;
    }
    const active: BotInboxCardDoc = {
      ...card,
      status: 'active',
      updatedAt: now,
    };
    delete active.snoozeUntil;
    delete active.automaticallyHeld;
    due.push(active);
    return active;
  });
  return { cards: next, due };
}

const pacingOrder = (a: BotInboxCardDoc, b: BotInboxCardDoc): number => {
  if (a.priority !== b.priority) return b.priority - a.priority;
  if (a.engagementSource !== b.engagementSource) {
    return a.engagementSource === 'human' ? -1 : 1;
  }
  if (a.engagedAt !== b.engagedAt) return b.engagedAt - a.engagedAt;
  return a.id.localeCompare(b.id);
};

export function reconcilePacing(
  cards: readonly BotInboxCardDoc[],
  now: number
): { cards: BotInboxCardDoc[]; changedIds: string[] } {
  const candidates = cards
    .filter(
      (card) =>
        !isProtectedFromPacing(card) &&
        ((card.status === 'active' && card.automaticallyHeld !== true) ||
          (card.status === 'snoozed' && card.automaticallyHeld === true))
    )
    .sort(pacingOrder);
  const keepIds = new Set(
    candidates
      .filter((card) => card.status === 'active' && card.automaticallyHeld !== true)
      .slice(0, BOT_INBOX_PACING_ACTIVE_NON_PROTECTED)
      .map((card) => card.id)
  );
  // Human-snoozed cards are never candidates; held cards can only be released
  // into a free top slot when no other active non-protected card outranks them.
  for (const card of candidates) {
    if (card.status === 'snoozed' && card.automaticallyHeld === true) {
      if (keepIds.size < BOT_INBOX_PACING_ACTIVE_NON_PROTECTED) {
        keepIds.add(card.id);
      }
    }
  }
  const changedIds: string[] = [];
  const next = cards.map((card) => {
    if (isProtectedFromPacing(card)) return card;
    if (card.status === 'snoozed' && card.automaticallyHeld !== true) return card;
    if (card.status === 'snoozed' && card.automaticallyHeld === true) {
      if (keepIds.has(card.id)) {
        changedIds.push(card.id);
        const active: BotInboxCardDoc = { ...card, status: 'active', updatedAt: now };
        delete active.automaticallyHeld;
        delete active.snoozeUntil;
        return active;
      }
      return card;
    }
    if (card.status === 'active' && card.automaticallyHeld !== true && !keepIds.has(card.id)) {
      changedIds.push(card.id);
      const held: BotInboxCardDoc = {
        ...card,
        status: 'snoozed',
        automaticallyHeld: true,
        updatedAt: now,
      };
      delete held.snoozeUntil;
      return held;
    }
    return card;
  });
  return { cards: next, changedIds };
}

export function resetStalePriorities(
  cards: readonly BotInboxCardDoc[],
  now: number,
  opts?: { archivedBotIds?: ReadonlySet<string>; failedTreeIds?: ReadonlySet<string> }
): { cards: BotInboxCardDoc[]; changed: BotInboxCardDoc[] } {
  const changed: BotInboxCardDoc[] = [];
  const next = cards.map((card) => {
    const lastPriorityAt = Math.max(card.engagedAt, card.priorityChangedAt ?? card.createdAt);
    const stale = now - lastPriorityAt >= BOT_INBOX_STALE_PRIORITY_MS;
    const archived = opts?.archivedBotIds?.has(card.botId) === true;
    const failed = opts?.failedTreeIds?.has(card.sourceSessionId) === true;
    if (card.priority === 0 || (!stale && !archived && !failed)) return card;
    const reset: BotInboxCardDoc = {
      ...card,
      priority: 0,
      priorityChangedAt: now,
      updatedAt: now,
    };
    changed.push(reset);
    return reset;
  });
  return { cards: next, changed };
}

export function escalateInboxEffort(input: {
  kind: BotInboxCardKind;
  effort?: BotInboxEffort;
  subject?: BotInboxSubject;
  options?: readonly BotInboxOption[];
}): BotInboxEffort | undefined {
  let next = input.effort;
  if (input.subject) {
    const lines = input.subject.lineCount;
    const pages = input.subject.pageCount;
    if ((lines ?? 0) > 300 || (pages ?? 0) > 4) next = 'deep';
  }
  const hasPrAction =
    input.subject?.kind === 'pr' ||
    input.subject?.actions?.some((action) => action === 'merge' || action === 'approve_pr') ===
      true ||
    input.options?.some(
      (option) =>
        option.action?.intent.kind === 'client_command' &&
        option.action.intent.command.startsWith('github.pr_')
    ) === true;
  if (hasPrAction && next === 'quick') next = 'short';
  return next;
}

export function canonicalInboxPrKey(card: Pick<BotInboxCardDoc, 'subject'>): string | null {
  const url = card.subject?.kind === 'pr' ? card.subject.url?.trim() : undefined;
  if (!url) return null;
  try {
    const parsed = new URL(url);
    if (
      (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
      parsed.username ||
      parsed.password
    ) {
      return null;
    }
    parsed.hash = '';
    return parsed.toString().replace(/\/$/, '').toLowerCase();
  } catch {
    return null;
  }
}

export function findOpenPrCardConflict(
  cards: readonly BotInboxCardDoc[],
  candidate: Pick<BotInboxCardDoc, 'id' | 'forUserId' | 'botId' | 'subject'>
): BotInboxCardDoc | null {
  const key = canonicalInboxPrKey(candidate);
  if (!key) return null;
  const conflict = cards.find((card) => {
    if (card.id === candidate.id) return false;
    if (card.forUserId !== candidate.forUserId) return false;
    if (card.status !== 'active' && card.status !== 'snoozed') return false;
    if (canonicalInboxPrKey(card) !== key) return false;
    return (
      card.botId !== candidate.botId ||
      card.subject?.headSha !== candidate.subject?.headSha ||
      card.subject?.base !== candidate.subject?.base
    );
  });
  return conflict ?? null;
}

export interface BotAttentionSummary {
  readonly totalNeedsYou: number;
  readonly activeInboxCount: number;
  readonly uncoveredBlockedChildCount: number;
  readonly uncoveredCollabCount: number;
  readonly hasBlocking: boolean;
}

/**
 * Single source of truth unifying a Bot's Needs-you count across the top
 * `BotNeedsYouDeck`, right-hand `BotTaskBoard`, and left `BotNavigationList`.
 * Deduplicates blocked child sessions and pending collab requests already
 * represented by an active Inbox card so counts never drift or double-count.
 */
export function projectBotAttentionSummary(args: {
  readonly botId: string;
  readonly forUserId: string | null | undefined;
  readonly inboxCards?: readonly BotInboxCardDoc[];
  readonly blockedChildSessionIds?: readonly string[];
  readonly pendingCollabRequestIds?: readonly string[];
}): BotAttentionSummary {
  const activeInboxCards = (args.inboxCards ?? []).filter(
    (card) =>
      card.botId === args.botId &&
      card.status === 'active' &&
      card.automaticallyHeld !== true &&
      (!args.forUserId || card.forUserId === args.forUserId)
  );

  const coveredSessionIds = new Set<string>();
  const coveredCollabRequestIds = new Set<string>();
  let hasBlocking = false;

  for (const card of activeInboxCards) {
    if (card.isBlocking || card.urgency === 'blocking' || card.kind === 'permission') {
      hasBlocking = true;
    }
    if (card.kind === 'permission' || card.kind === 'pr_gate' || card.subject?.kind === 'pr') {
      if (card.sourceSessionId) coveredSessionIds.add(card.sourceSessionId);
    }
    if (card.subjectRef?.startsWith('collab_request:')) {
      const reqId = card.subjectRef.slice('collab_request:'.length).trim();
      if (reqId) coveredCollabRequestIds.add(reqId);
    }
  }

  let uncoveredBlockedChildCount = 0;
  const seenBlockedSessions = new Set<string>();
  for (const sessionId of args.blockedChildSessionIds ?? []) {
    if (!sessionId || seenBlockedSessions.has(sessionId) || coveredSessionIds.has(sessionId)) {
      continue;
    }
    seenBlockedSessions.add(sessionId);
    uncoveredBlockedChildCount += 1;
    hasBlocking = true;
  }

  let uncoveredCollabCount = 0;
  const seenCollabIds = new Set<string>();
  for (const reqId of args.pendingCollabRequestIds ?? []) {
    if (!reqId || seenCollabIds.has(reqId) || coveredCollabRequestIds.has(reqId)) {
      continue;
    }
    seenCollabIds.add(reqId);
    uncoveredCollabCount += 1;
  }

  return {
    totalNeedsYou: activeInboxCards.length + uncoveredBlockedChildCount + uncoveredCollabCount,
    activeInboxCount: activeInboxCards.length,
    uncoveredBlockedChildCount,
    uncoveredCollabCount,
    hasBlocking,
  };
}
