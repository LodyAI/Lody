import { describe, expect, it } from 'vitest';
import { patchSessionBotMarker, readSessionBotTurnState } from '../src/bot-session';
import {
  BOT_INBOX_RETENTION_LIMIT,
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
      /cannot be closed by agent/
    );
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
});
