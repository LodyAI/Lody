import { describe, expect, it } from 'vitest';
import {
  buildWatchedPrKey,
  createAgentInboxCardDoc,
  createBotChildWatchDoc,
  createBotPromiseDoc,
  createDefaultBotPrWatchGuard,
  evaluateBotPrCommentEvent,
  evaluateBotPrWatchObservation,
  fenceUntrustedText,
  normalizeWorkspaceBot,
  rebindBotActiveSessionWorkflowsInFlock,
  resolveBotChildPermissionPolicy,
  resolveBypassPermissionDispatchDefault,
  stripUnsafeDisplayCharacters,
  type BotId,
  type BotWatchedPrDoc,
  type MachineId,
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

  it('resolves bypass permission defaults per provider and normalizes WorkspaceBot.childPermissionPolicy', () => {
    expect(
      resolveBypassPermissionDispatchDefault({ cliType: 'builtin', agentType: 'claude' })
    ).toEqual({
      modeId: 'bypassPermissions',
    });
    expect(
      resolveBypassPermissionDispatchDefault({ cliType: 'builtin', agentType: 'codex' })
    ).toEqual({
      modeId: 'agent-full-access',
    });
    expect(
      resolveBypassPermissionDispatchDefault({ cliType: 'builtin', agentType: 'grok' })
    ).toEqual({
      configOptionValues: { permission_mode: 'always-approve' },
    });
    expect(
      resolveBypassPermissionDispatchDefault({ cliType: 'builtin', agentType: 'kimi' })
    ).toEqual({
      configOptionValues: { permission_mode: 'yolo' },
    });

    const baseBot = {
      v: 1,
      id: 'bot:primary:ws:alice' as BotId,
      kind: 'primary' as const,
      ownerUserId: 'alice',
      visibility: 'workspace' as const,
      name: 'Lody',
      activeSessionId: 'sess-1' as SessionId,
      machineId: 'machine-1' as MachineId,
      createdAt: 1000,
      updatedAt: 1000,
      revision: 1,
    };
    expect(resolveBotChildPermissionPolicy(normalizeWorkspaceBot(baseBot))).toBe('bypass');
    expect(
      resolveBotChildPermissionPolicy(
        normalizeWorkspaceBot({ ...baseBot, childPermissionPolicy: 'ask' })
      )
    ).toBe('ask');
  });

  it('rebinds open promises, armed child watches, and open watched PRs across Bot session reset', () => {
    const store = new Map<string, { key: readonly string[]; value: unknown }>();
    const flock = {
      scan: ({ prefix }: { prefix: readonly string[] }) =>
        [...store.values()].filter((row) =>
          prefix.every((segment, index) => row.key[index] === segment)
        ),
      set: (key: readonly string[], value: unknown) => {
        store.set(JSON.stringify(key), { key, value });
      },
      delete: (key: readonly string[]) => {
        store.delete(JSON.stringify(key));
      },
      commit: () => {},
    };
    const oldSession = 'sess-old' as SessionId;
    const newSession = 'sess-new' as SessionId;
    const botId = 'bot:primary:ws:alice' as BotId;
    const pendingPromise = createBotPromiseDoc({
      id: 'prm_1',
      botId,
      ownerUserId: 'alice',
      sourceSessionId: oldSession,
      outcome: 'Follow up on release',
      dueAt: 50_000,
      now: 1000,
    });
    const deliveredPromise = { ...pendingPromise, id: 'prm_done', status: 'delivered' as const };
    const watch = createBotChildWatchDoc({
      childSessionId: 'child-1' as SessionId,
      parentSessionId: oldSession,
      botId,
      ownerUserId: 'alice',
      watchId: 'w1',
      now: 1000,
    });
    const openPr = baseWatchedPr({ sourceSessionId: oldSession });
    const mergedPr = baseWatchedPr({
      key: buildWatchedPrKey('LodyAI/Lody', 43),
      prNumber: 43,
      url: 'https://github.com/LodyAI/Lody/pull/43',
      sourceSessionId: oldSession,
      status: 'merged',
    });

    flock.set(['promise', pendingPromise.id], pendingPromise);
    flock.set(['promise', deliveredPromise.id], deliveredPromise);
    flock.set(['childWatch', watch.childSessionId], watch);
    flock.set(['watchedPr', openPr.key], openPr);
    flock.set(['watchedPr', mergedPr.key], mergedPr);

    const counts = rebindBotActiveSessionWorkflowsInFlock(
      flock as never,
      oldSession,
      newSession,
      9000
    );
    expect(counts).toEqual({ promises: 1, childWatches: 1, watchedPrs: 1 });
    expect(
      (store.get(JSON.stringify(['promise', 'prm_1']))?.value as { sourceSessionId: string })
        .sourceSessionId
    ).toBe(newSession);
    expect(
      (store.get(JSON.stringify(['promise', 'prm_done']))?.value as { sourceSessionId: string })
        .sourceSessionId
    ).toBe(oldSession);
    expect(
      (store.get(JSON.stringify(['childWatch', 'child-1']))?.value as { parentSessionId: string })
        .parentSessionId
    ).toBe(newSession);
    expect(
      (store.get(JSON.stringify(['watchedPr', openPr.key]))?.value as { sourceSessionId: string })
        .sourceSessionId
    ).toBe(newSession);
    expect(
      (store.get(JSON.stringify(['watchedPr', mergedPr.key]))?.value as { sourceSessionId: string })
        .sourceSessionId
    ).toBe(oldSession);
  });
});
