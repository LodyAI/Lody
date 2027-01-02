import { describe, expect, it } from 'vitest';
import { patchSessionBotMarker, readSessionBotTurnState } from '../src/bot-session';
import { createBotPromiseDoc, rescheduleBotPromise } from '../src/bot-promises';
import {
  createDefaultBoardStatuses,
  findUnresolvedTicketBlockers,
  wouldCreateTicketDependencyCycle,
  type BotBoardDoc,
  type BotTicketDoc,
} from '../src/bot-board';
import {
  groupWatchedPrStacks,
  normalizeGitHubRepoFullName,
  parseGitHubPrCoordinate,
  type BotWatchedPrDoc,
} from '../src/bot-watched-prs';
import { selectHistoryActionRows } from '../src/session-data/history-selection';
import type { BotId, SessionId } from '../src/ids';
import {
  BOT_INBOX_RETENTION_LIMIT,
  BotInboxAttachmentInputSchema,
  BotInboxAttachmentSchema,
  BotInboxSubjectSchema,
  applyAgentInboxMutation,
  applyHumanInboxAction,
  createAgentInboxCardDoc,
  normalizeBotInboxCardDoc,
  selectOpenBotInboxCards,
  selectPrunableBotInboxCardIds,
  sortBotInboxCards,
  type BotInboxCardDoc,
  type CreateAgentInboxCardInput,
} from '../src/bot-inbox';

const baseInput = (
  overrides: Partial<CreateAgentInboxCardInput> = {}
): CreateAgentInboxCardInput => ({
  id: 'card_1',
  forUserId: 'user_1',
  botId: 'bot:primary:ws:user_1',
  sourceSessionId: 'sess_1',
  kind: 'decision',
  title: 'Choose a base branch',
  options: [
    { id: 'main', label: 'main', recommended: true },
    { id: 'develop', label: 'develop' },
  ],
  createdAt: 1000,
  ...overrides,
});

const createCard = (overrides: Partial<CreateAgentInboxCardInput> = {}): BotInboxCardDoc =>
  createAgentInboxCardDoc(baseInput(overrides));

describe('Bot session turn state marker', () => {
  it('preserves and clears turn state with null patch semantics', () => {
    const blocked = patchSessionBotMarker(
      { version: 1, botId: 'bot:primary:ws:user' },
      {
        turnState: 'blocked',
        userActionRequired: 'Pick a branch',
      }
    );
    expect(readSessionBotTurnState({ bot: blocked })).toEqual({
      turnState: 'blocked',
      userActionRequired: 'Pick a branch',
    });
    const working = patchSessionBotMarker(blocked, {
      turnState: 'working',
      userActionRequired: null,
    });
    expect(working).toMatchObject({ turnState: 'working' });
    expect(working.userActionRequired).toBeUndefined();
    expect(readSessionBotTurnState({ bot: working })).toEqual({ turnState: 'working' });
    expect(readSessionBotTurnState(undefined)).toBeNull();
  });
});

describe('bot inbox card contract', () => {
  it('normalizes defaults and preserves explicit engagement fields', () => {
    const created = createCard({ priority: 0 });
    expect(created).toMatchObject({
      v: 1,
      status: 'active',
      priority: 0,
      isBlocking: false,
      urgency: 'important',
      engagementSource: 'auto',
      engagedAt: 1000,
      updatedAt: 1000,
    });

    const parsed = normalizeBotInboxCardDoc({
      ...created,
      engagementSource: 'human',
      engagedAt: 2000,
      priorityChangedAt: 1500,
    });
    expect(parsed?.engagementSource).toBe('human');
    expect(parsed?.engagedAt).toBe(2000);
    expect(parsed?.priorityChangedAt).toBe(1500);
    expect(normalizeBotInboxCardDoc({ ...created, v: 2 })).toBeUndefined();
    expect(normalizeBotInboxCardDoc({ ...created, title: '' })).toBeUndefined();
    expect(normalizeBotInboxCardDoc({ ...created, forUserId: '' })).toBeUndefined();
  });

  it('validates decision and freeform options', () => {
    expect(() => createCard({ options: undefined })).toThrow(/decision cards require/);
    expect(() =>
      createCard({
        options: [
          { id: 'a', label: 'A' },
          { id: 'b', label: 'B' },
        ],
      })
    ).toThrow(/exactly one recommended/);
    expect(() =>
      createCard({
        options: [
          { id: 'a', label: 'A', recommended: true },
          { id: 'b', label: 'B', recommended: true },
        ],
      })
    ).toThrow(/exactly one recommended/);
    expect(() =>
      createCard({
        options: [
          { id: 'a', label: 'A', recommended: true },
          { id: 'b', label: 'B' },
          { id: 'c', label: 'C' },
          { id: 'd', label: 'D' },
          { id: 'e', label: 'E' },
        ],
      })
    ).toThrow(/decision cards require/);

    expect(createCard({ kind: 'freeform', options: [] }).options).toBeUndefined();
    expect(() =>
      createCard({
        kind: 'freeform',
        options: [
          { id: 'a', label: 'A' },
          { id: 'b', label: 'B' },
          { id: 'c', label: 'C' },
          { id: 'd', label: 'D' },
        ],
      })
    ).toThrow(/freeform cards allow at most 3/);
  });

  it('rejects agent creation of domain kinds and invalid boundaries', () => {
    for (const kind of ['permission', 'secret', 'pr_gate', 'question'] as const) {
      expect(() => createCard({ kind })).toThrow(/agent cannot create/);
    }
    expect(() => createCard({ priority: 51 })).toThrow(/priority must be between/);
    expect(() => createCard({ priority: -51 })).toThrow(/priority must be between/);
    expect(() => createCard({ urgency: 'critical' as never })).toThrow(/invalid Bot inbox card/);
    expect(() => createCard({ attachments: [{ label: 'x', ref: 'file:///etc/passwd' }] })).toThrow(
      /invalid inbox attachment/
    );
    expect(() =>
      createCard({
        attachments: [{ label: 'x', ref: 'https://user:pass@example.com/a' }],
      })
    ).toThrow(/invalid inbox attachment/);
    expect(() =>
      createCard({
        status: 'snoozed',
        snoozeUntil: 900,
      })
    ).toThrow(/future/);
  });

  it('keeps engagement sticky across agent mutations', () => {
    const created = createCard({ priority: 10 });
    const human = applyHumanInboxAction(created, { kind: 'snooze', until: 5000 }, 2000);
    expect(human.engagementSource).toBe('human');
    expect(human.engagedAt).toBe(2000);
    expect(human.status).toBe('snoozed');
    expect(human.snoozeUntil).toBe(5000);

    const updated = applyAgentInboxMutation(
      human,
      {
        title: 'Updated title',
        priority: 0,
        summary: 'New summary',
        options: [
          { id: 'main', label: 'Main', recommended: true },
          { id: 'develop', label: 'Develop' },
        ],
      },
      3000
    );
    expect(updated.title).toBe('Updated title');
    expect(updated.summary).toBe('New summary');
    expect(updated.priority).toBe(0);
    expect(updated.priorityChangedAt).toBe(3000);
    expect(updated.engagementSource).toBe('human');
    expect(updated.engagedAt).toBe(2000);
    expect(updated.status).toBe('snoozed');
    expect(updated.snoozeUntil).toBe(5000);
    expect(updated.updatedAt).toBe(3000);
  });

  it('rejects agent mutation after settlement and domain close', () => {
    const resolved = applyHumanInboxAction(
      createCard(),
      { kind: 'resolve', optionId: 'main', note: 'ship it' },
      2000
    );
    expect(resolved.status).toBe('resolved');
    expect(resolved.resolution).toMatchObject({
      optionId: 'main',
      note: 'ship it',
      settledBy: 'human',
      resolvedAt: 2000,
    });
    expect(resolved.engagedAt).toBe(2000);
    expect(() => applyAgentInboxMutation(resolved, { title: 'x' }, 3000)).toThrow(/immutable/);
    expect(() =>
      applyHumanInboxAction(resolved, { kind: 'resolve', optionId: 'main' }, 3000)
    ).toThrow(/only active or snoozed/);

    const permission = normalizeBotInboxCardDoc({
      ...createCard(),
      kind: 'permission',
      options: [
        { id: 'allow', label: 'Allow', recommended: true },
        { id: 'deny', label: 'Deny' },
      ],
    })!;
    expect(() =>
      applyHumanInboxAction(permission, { kind: 'resolve', optionId: 'allow' }, 2000)
    ).toThrow(/domain inbox cards/);
    expect(() => applyAgentInboxMutation(permission, { close: { reason: 'done' } }, 2000)).toThrow(
      /cannot be mutated by agent/
    );
    expect(() =>
      applyAgentInboxMutation(permission, { title: 'Spoofed permission title' }, 2000)
    ).toThrow(/cannot be mutated by agent/);

    const collab = normalizeBotInboxCardDoc({
      ...createCard(),
      kind: 'approval',
      subjectRef: 'collab_request:req-1',
    })!;
    expect(() => applyAgentInboxMutation(collab, { close: { reason: 'hide' } }, 2000)).toThrow(
      /cannot be mutated by agent/
    );

    const prGate = normalizeBotInboxCardDoc({
      ...createCard(),
      kind: 'pr_gate',
      subjectRef: 'pr:sess-1:https://github.com/LodyAI/Lody/pull/42',
      subject: {
        kind: 'pr',
        url: 'https://github.com/LodyAI/Lody/pull/42',
        headSha: 'abc1234',
        base: 'main',
        mergeMethod: 'squash',
        actions: ['merge'],
      },
    })!;
    expect(() => applyAgentInboxMutation(prGate, { title: 'Tampered PR' }, 2000)).toThrow(
      /cannot be mutated by agent/
    );
    expect(() => applyHumanInboxAction(prGate, { kind: 'resolve', note: 'force' }, 2000)).toThrow(
      /domain inbox cards/
    );
    const snoozedPrGate = applyHumanInboxAction(prGate, { kind: 'snooze', until: 9000 }, 2000);
    expect(snoozedPrGate.status).toBe('snoozed');
    const dismissedPrGate = applyHumanInboxAction(prGate, { kind: 'dismiss' }, 2000);
    expect(dismissedPrGate.status).toBe('closed');
  });

  it('rejects GitHub repo traversal / injection and selects bot-question-settled rows', () => {
    expect(normalizeGitHubRepoFullName('LodyAI/Lody')).toBe('LodyAI/Lody');
    expect(normalizeGitHubRepoFullName('https://github.com/LodyAI/Lody.git/')).toBe('LodyAI/Lody');
    expect(normalizeGitHubRepoFullName('../../repos/victim/repo#')).toBeNull();
    expect(normalizeGitHubRepoFullName('owner/repo?foo=1')).toBeNull();
    expect(normalizeGitHubRepoFullName('../repo')).toBeNull();
    expect(parseGitHubPrCoordinate({ repo: '../../victim/repo#', prNumber: 1 })).toBeNull();
    expect(parseGitHubPrCoordinate('https://github.com/../repo/pull/1')).toBeNull();

    const rows = [
      { id: 't1', role: 'assistant', items: [{ type: 'bot_message', id: 'm1' }] },
      { id: 't2', role: 'assistant', items: [{ type: 'bot_question', id: 'q_123' }] },
    ];
    expect(
      selectHistoryActionRows(rows, {
        kind: 'bot-question-settled',
        questionId: 'q_123',
        status: 'answered',
        settledAt: 1000,
      })
    ).toEqual([1]);
  });

  it('validates option answers and human snooze transitions', () => {
    const card = createCard();
    expect(() =>
      applyHumanInboxAction(card, { kind: 'resolve', optionId: 'missing' }, 2000)
    ).toThrow(/unknown inbox option/);
    expect(() => applyHumanInboxAction(card, { kind: 'snooze', until: 1000 }, 2000)).toThrow(
      /future/
    );
    const snoozed = applyHumanInboxAction(card, { kind: 'snooze', until: 5000 }, 2000);
    expect(snoozed.status).toBe('snoozed');
    expect(snoozed.snoozeUntil).toBe(5000);
    expect(snoozed.automaticallyHeld).toBeUndefined();
    expect(() => applyHumanInboxAction(snoozed, { kind: 'snooze', until: 6000 }, 2500)).toThrow(
      /only active cards/
    );
    const active = applyHumanInboxAction(snoozed, { kind: 'unsnooze' }, 2600);
    expect(active.status).toBe('active');
    expect(active.snoozeUntil).toBeUndefined();
    expect(active.engagedAt).toBe(2600);
  });

  it('agent close requires a reason and records agent settlement', () => {
    const card = createCard();
    expect(() => applyAgentInboxMutation(card, { close: { reason: '  ' } }, 2000)).toThrow(
      /reason is required/
    );
    const closed = applyAgentInboxMutation(card, { close: { reason: 'superseded' } }, 2000);
    expect(closed.status).toBe('closed');
    expect(closed.resolution).toEqual({
      settledBy: 'agent',
      note: 'superseded',
      resolvedAt: 2000,
    });
    expect(closed.resolvedAt).toBe(2000);
    expect(closed.engagementSource).toBe('auto');
    expect(closed.engagedAt).toBe(1000);
  });

  it('sorts by priority, blocking, engagement, and id; prunes only oldest settled', () => {
    const low = createCard({ id: 'card_a', priority: 0, createdAt: 1000 });
    const high = createCard({ id: 'card_b', priority: 10, createdAt: 900 });
    const blocking = createCard({ id: 'card_c', priority: 10, isBlocking: true, createdAt: 800 });
    // Use a direct human resolve on one card for pruning checks.
    const resolved = applyHumanInboxAction(low, { kind: 'resolve', optionId: 'main' }, 2000);
    const closed = applyAgentInboxMutation(
      createCard({ id: 'card_e', options: baseInput().options, createdAt: 600 }),
      { close: { reason: 'old' } },
      1500
    );
    expect(sortBotInboxCards([low, high, blocking]).map((c) => c.id)).toEqual([
      'card_c',
      'card_b',
      'card_a',
    ]);
    expect(selectOpenBotInboxCards([low, high, resolved]).map((c) => c.id)).toEqual([
      'card_b',
      'card_a',
    ]);
    const cards = { [resolved.id]: resolved, [closed.id]: closed, [high.id]: high };
    expect(selectPrunableBotInboxCardIds(cards, 1)).toEqual(['card_e']);
    expect(selectPrunableBotInboxCardIds(cards, BOT_INBOX_RETENTION_LIMIT)).toEqual([]);
  });

  it('enforces promise reschedule cap, ticket dependency cycles/blockers, and PR stack ordering', () => {
    const botId = 'bot:primary:ws-1:alice' as BotId;
    const sessionId = 'sess-1' as SessionId;
    let promise = createBotPromiseDoc({
      id: 'prm-1',
      botId,
      ownerUserId: 'alice',
      sourceSessionId: sessionId,
      outcome: 'Post release note',
      dueAt: 5_000,
      now: 1_000,
    });
    promise = rescheduleBotPromise(promise, 6_000, 2_000);
    promise = rescheduleBotPromise(promise, 7_000, 3_000);
    promise = rescheduleBotPromise(promise, 8_000, 4_000);
    expect(promise.rescheduleCount).toBe(3);
    expect(() => rescheduleBotPromise(promise, 9_000, 4_500)).toThrow(/limit/);

    const board: BotBoardDoc = {
      v: 1,
      id: 'brd-1',
      botId,
      name: 'Launch',
      statuses: createDefaultBoardStatuses(),
      folders: [],
      createdAt: 1,
      updatedAt: 1,
    };
    const t1: BotTicketDoc = {
      v: 1,
      id: 't1',
      boardId: 'brd-1',
      botId,
      statusId: 'todo',
      title: 'Step 1',
      description: '',
      statusUpdates: [],
      prerequisiteIds: [],
      dispatchState: 'idle',
      createdAt: 1,
      updatedAt: 1,
    };
    const t2: BotTicketDoc = { ...t1, id: 't2', title: 'Step 2', prerequisiteIds: ['t1'] };
    const tickets = { t1, t2 };
    expect(findUnresolvedTicketBlockers(board, t2, tickets)).toEqual(['t1']);
    expect(wouldCreateTicketDependencyCycle('t1', 't2', tickets)).toBe(true);
    expect(
      findUnresolvedTicketBlockers(board, t2, { t1: { ...t1, statusId: 'done' }, t2 })
    ).toEqual([]);

    expect(parseGitHubPrCoordinate('https://github.com/LodyAI/Lody/pull/42')).toEqual({
      repoFullName: 'LodyAI/Lody',
      prNumber: 42,
      url: 'https://github.com/LodyAI/Lody/pull/42',
    });
    const basePr: BotWatchedPrDoc = {
      v: 1,
      key: 'lodyai/lody#10',
      botId,
      sourceSessionId: sessionId,
      repoFullName: 'LodyAI/Lody',
      prNumber: 10,
      url: 'https://github.com/LodyAI/Lody/pull/10',
      status: 'open',
      baseRef: 'main',
      headRef: 'feat/a',
      watchedAt: 1,
      updatedAt: 1,
    };
    const stackedPr: BotWatchedPrDoc = {
      ...basePr,
      key: 'lodyai/lody#11',
      prNumber: 11,
      url: 'https://github.com/LodyAI/Lody/pull/11',
      baseRef: 'feat/a',
      headRef: 'feat/b',
    };
    const stacks = groupWatchedPrStacks([stackedPr, basePr]);
    expect(stacks).toHaveLength(1);
    expect(stacks[0]!.prs.map((p) => p.prNumber)).toEqual([10, 11]);
  });

  it('supports recording attachments, preview subjects, and separates input paths from persisted refs', () => {
    const recording = BotInboxAttachmentSchema.parse({
      label: 'Test recording',
      ref: 'file:rec-1',
      kind: 'recording',
    });
    expect(recording.kind).toBe('recording');

    // Local workspace paths are valid MCP inputs, but never valid persisted refs.
    expect(
      BotInboxAttachmentInputSchema.safeParse({
        label: 'After fix',
        ref: 'screenshots/after.png',
      }).success
    ).toBe(true);
    expect(
      BotInboxAttachmentSchema.safeParse({
        label: 'After fix',
        ref: 'screenshots/after.png',
      }).success
    ).toBe(false);

    const previewSubject = BotInboxSubjectSchema.parse({
      kind: 'preview',
      previewKind: 'ios_simulator',
      targetSessionId: 'child-sim-1',
      deviceLabel: 'iPhone 16 Pro',
    });
    expect(previewSubject.previewKind).toBe('ios_simulator');

    const prWithPreview = BotInboxSubjectSchema.parse({
      kind: 'pr',
      url: 'https://github.com/LodyAI/Lody/pull/501',
      previewSessionId: 'child-web-1',
      previewKind: 'web',
      deviceLabel: 'localhost:3000',
    });
    expect(prWithPreview.previewSessionId).toBe('child-web-1');

    const card = createAgentInboxCardDoc({
      id: 'card-preview-1',
      forUserId: 'user-1',
      botId: 'bot-1',
      sourceSessionId: 'sess-1',
      kind: 'fyi',
      title: 'Inspect live iOS Simulator build',
      subject: previewSubject,
      attachments: [recording],
      createdAt: 1000,
    });
    expect(normalizeBotInboxCardDoc(card)).toMatchObject({
      subject: { kind: 'preview', previewKind: 'ios_simulator', targetSessionId: 'child-sim-1' },
      attachments: [{ label: 'Test recording', ref: 'file:rec-1', kind: 'recording' }],
    });
  });
});
