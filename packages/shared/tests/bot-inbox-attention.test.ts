import { describe, expect, it } from 'vitest';
import { createAgentInboxCardDoc, type BotId, type SessionId } from '../src';
import {
  canonicalInboxPrKey,
  escalateInboxEffort,
  expireDueSnoozedCards,
  findOpenPrCardConflict,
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
});
