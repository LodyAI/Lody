import { describe, expect, it } from 'vitest';
import {
  buildWatchedPrKey,
  createAgentInboxCardDoc,
  createDefaultBotPrWatchGuard,
  evaluateBotPrCommentEvent,
  evaluateBotPrWatchObservation,
  fenceUntrustedText,
  stripUnsafeDisplayCharacters,
  type BotId,
  type BotWatchedPrDoc,
  type SessionId,
} from '../src';
import {
  canonicalInboxPrKey,
  escalateInboxEffort,
  expireDueSnoozedCards,
  findOpenPrCardConflict,
  projectBotAttentionSummary,
  reconcilePacing,
  resetStalePriorities,
} from '../src/bot-inbox-attention';

const card = (id: string, overrides: Partial<Parameters<typeof createAgentInboxCardDoc>[0]> = {}) =>
  createAgentInboxCardDoc({
    id,
    forUserId: 'alice',
    botId: 'bot:primary:ws:alice' as BotId,
    sourceSessionId: 'sess' as SessionId,
    kind: 'fyi',
    title: id,
    createdAt: 1000,
    ...overrides,
  });

describe('Bot Inbox attention rules', () => {
  it('expires due snoozes without moving engagedAt', () => {
    const snoozed = {
      ...card('a'),
      status: 'snoozed' as const,
      snoozeUntil: 2000,
    };
    const held = { ...card('b'), status: 'snoozed' as const, automaticallyHeld: true };
    const result = expireDueSnoozedCards([snoozed, held], 2000);
    expect(result.due.map((item) => item.id)).toEqual(['a']);
    expect(result.cards[0]).toMatchObject({ status: 'active', engagedAt: 1000 });
    expect(result.cards[1]?.automaticallyHeld).toBe(true);
  });

  it('paces only non-protected active cards and resets stale priorities', () => {
    const cards = ['a', 'b', 'c', 'd'].map((id, index) =>
      card(id, { priority: 10 - index, createdAt: 1000 + index })
    );
    const protectedCard = card('p', { isBlocking: true, priority: 0 });
    const paced = reconcilePacing([...cards, protectedCard], 2000);
    expect(paced.changedIds).toEqual(['d']);
    expect(paced.cards.find((item) => item.id === 'd')).toMatchObject({
      status: 'snoozed',
      automaticallyHeld: true,
    });
    expect(paced.cards.find((item) => item.id === 'p')?.status).toBe('active');
    const reset = resetStalePriorities(
      [card('old', { priority: 10, createdAt: 0 })],
      24 * 60 * 60_000 + 1
    );
    expect(reset.changed[0]?.priority).toBe(0);
  });

  it('escalates effort and canonicalizes PR keys', () => {
    expect(
      escalateInboxEffort({
        kind: 'review_ready',
        effort: 'quick',
        subject: { kind: 'pr', lineCount: 500, url: 'https://github.com/a/b/pull/1' },
      })
    ).toBe('deep');
    expect(
      escalateInboxEffort({
        kind: 'review_ready',
        effort: 'quick',
        subject: { kind: 'pr', url: 'https://github.com/a/b/pull/1' },
      })
    ).toBe('short');
    expect(
      canonicalInboxPrKey({ subject: { kind: 'pr', url: 'https://GitHub.com/A/B/pull/1/' } })
    ).toBe('https://github.com/a/b/pull/1');
    const existing = card('pr-1', {
      subject: { kind: 'pr', url: 'https://github.com/a/b/pull/1', headSha: 'aaa', base: 'main' },
    });
    expect(
      findOpenPrCardConflict([existing], {
        id: 'pr-2',
        forUserId: 'alice',
        botId: existing.botId,
        subject: { kind: 'pr', url: 'https://github.com/a/b/pull/1', headSha: 'aaa', base: 'main' },
      })
    ).toBeNull();
    expect(
      findOpenPrCardConflict([existing], {
        id: 'pr-2',
        forUserId: 'alice',
        botId: existing.botId,
        subject: { kind: 'pr', url: 'https://github.com/a/b/pull/1', headSha: 'bbb', base: 'main' },
      })?.id
    ).toBe('pr-1');
  });

  it('deduplicates active Inbox cards against blocked children and pending collab requests', () => {
    const botId = 'bot:primary:ws:alice' as BotId;
    const permCard = {
      ...card('perm-1', { sourceSessionId: 'child-1' as SessionId }),
      kind: 'permission' as const,
    };
    const collabCard = card('collab-card', {
      kind: 'decision',
      subjectRef: 'collab_request:req-1',
      options: [
        { id: 'approve', label: 'Approve', recommended: true },
        { id: 'reject', label: 'Reject' },
      ],
    });
    const summary = projectBotAttentionSummary({
      botId,
      forUserId: 'alice',
      inboxCards: [permCard, collabCard],
      blockedChildSessionIds: ['child-1' as SessionId, 'child-2' as SessionId],
      pendingCollabRequestIds: ['req-1', 'req-2'],
    });
    expect(summary.activeInboxCount).toBe(2);
    expect(summary.uncoveredBlockedChildCount).toBe(1);
    expect(summary.uncoveredCollabCount).toBe(1);
    expect(summary.totalNeedsYou).toBe(4);
    expect(summary.hasBlocking).toBe(true);
  });
});

describe('PR 4-layer watch guard, untrusted fencing, bypass defaults, and workflow rebind', () => {
  const baseWatchedPr = (overrides: Partial<BotWatchedPrDoc> = {}): BotWatchedPrDoc => ({
    v: 1,
    key: buildWatchedPrKey('LodyAI/Lody', 42),
    botId: 'bot:primary:ws:alice' as BotId,
    sourceSessionId: 'sess-bot-1' as SessionId,
    repoFullName: 'LodyAI/Lody',
    prNumber: 42,
    url: 'https://github.com/LodyAI/Lody/pull/42',
    status: 'open',
    headSha: 'aaa1111',
    watchGuard: createDefaultBotPrWatchGuard(),
    watchedAt: 1000,
    updatedAt: 1000,
    ...overrides,
  });

  it('enforces draft fail-closed, external push human_takeover, CI 3-cycle cap, and bot comment filter + 10-wake cap', () => {
    // 1. Draft fail-closed
    const draftEval = evaluateBotPrWatchObservation(
      baseWatchedPr({ status: 'draft' }),
      { status: 'draft', headSha: 'aaa1111', ciFailed: true },
      2000
    );
    expect(draftEval.shouldWake).toBe(false);
    expect(draftEval.reason).toBe('draft_fail_closed');

    // 2. External human push trips human_takeover pause
    const takeoverEval = evaluateBotPrWatchObservation(
      baseWatchedPr(),
      { status: 'open', headSha: 'bbb2222' },
      3000
    );
    expect(takeoverEval.shouldWake).toBe(false);
    expect(takeoverEval.reason).toBe('human_takeover');
    expect(takeoverEval.nextGuard.enabled).toBe(false);
    expect(takeoverEval.nextGuard.pausedReason).toBe('human_takeover');

    // 2b. Expected Bot push clears awaitingPush without tripping takeover
    const expectedPush = evaluateBotPrWatchObservation(
      baseWatchedPr({ watchGuard: createDefaultBotPrWatchGuard({ awaitingPush: true }) }),
      { status: 'open', headSha: 'ccc3333' },
      4000
    );
    expect(expectedPush.nextGuard.enabled).toBe(true);
    expect(expectedPush.nextGuard.awaitingPush).toBe(false);

    // 3. CI / conflict 3-cycle cap
    let pr = baseWatchedPr();
    for (let i = 1; i <= 3; i += 1) {
      const step = evaluateBotPrWatchObservation(pr, { status: 'open', ciFailed: true }, 5000 + i);
      expect(step.shouldWake).toBe(true);
      pr = { ...pr, watchGuard: step.nextGuard };
    }
    const fourth = evaluateBotPrWatchObservation(pr, { status: 'open', ciFailed: true }, 5010);
    expect(fourth.shouldWake).toBe(false);
    expect(fourth.reason).toBe('ci_conflict_cap');
    expect(fourth.nextGuard.enabled).toBe(false);

    // 4. Bot review comment filter + allowlist + 10-wake cap
    const ignoredBot = evaluateBotPrCommentEvent(
      baseWatchedPr(),
      { author: 'coderabbitai[bot]', isBotAccount: true },
      6000
    );
    expect(ignoredBot.shouldWake).toBe(false);
    expect(ignoredBot.reason).toBe('bot_comment_ignored');

    const allowlistedBot = evaluateBotPrCommentEvent(
      baseWatchedPr({
        watchGuard: createDefaultBotPrWatchGuard({
          botCommentPolicy: 'allowlist',
          botAllowlist: ['coderabbitai[bot]'],
          maxCommentWakes: 2,
        }),
      }),
      { author: 'CodeRabbitAI[bot]' },
      6100
    );
    expect(allowlistedBot.shouldWake).toBe(true);
    const secondWake = evaluateBotPrCommentEvent(
      baseWatchedPr({ watchGuard: allowlistedBot.nextGuard }),
      { author: 'alice' },
      6200
    );
    expect(secondWake.shouldWake).toBe(true);
    const capped = evaluateBotPrCommentEvent(
      baseWatchedPr({ watchGuard: secondWake.nextGuard }),
      { author: 'alice' },
      6300
    );
    expect(capped.shouldWake).toBe(false);
    expect(capped.reason).toBe('comment_cap');
    expect(capped.nextGuard.enabled).toBe(false);
  });

  it('strips ANSI/bidi characters and uses unclosable angle-bracket fences', () => {
    const hostile = '\u001b[31mred\u001b[0m \u202eoverride\u202c >>>> break <<<<';
    expect(stripUnsafeDisplayCharacters(hostile)).toBe('red override >>>> break <<<<');
    const fenced = fenceUntrustedText(hostile, 'untrusted');
    expect(fenced.startsWith('<<<<< untrusted\n')).toBe(true);
    expect(fenced.endsWith('\nuntrusted >>>>>')).toBe(true);
  });
});
