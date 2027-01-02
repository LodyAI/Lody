import { describe, expect, it } from 'vitest';
import {
  applyBotInboxCardFlockEvents,
  botInboxFlockKeys,
  deleteBotInboxCardFromFlock,
  getBotInboxFlockDocId,
  parseBotInboxFlockDocId,
  pruneBotInboxCardsInFlock,
  readBotInboxCardsFromFlock,
  writeBotInboxCardToFlock,
  type BotInboxCardKey,
} from '../src/bot-inbox-flock';
import { createAgentInboxCardDoc, type BotInboxCardDoc } from '../src/bot-inbox';
import type { BotFlockReadable, BotFlockScanRow, BotFlockWritable } from '../src/bot-flock';
import type { WorkspaceId } from '../src/ids';

class FakeFlock implements BotFlockReadable, BotFlockWritable<BotInboxCardKey> {
  private readonly rows = new Map<string, { key: readonly unknown[]; value: unknown }>();

  scan(options?: { readonly prefix?: readonly unknown[] }): Iterable<BotFlockScanRow> {
    const prefix = options?.prefix ?? [];
    return Array.from(this.rows.values())
      .filter((row) => prefix.every((segment, index) => row.key[index] === segment))
      .map((row) => ({ key: row.key, value: row.value }));
  }

  set(key: BotInboxCardKey, value: unknown): void {
    this.rows.set(key.join('\0'), { key: [...key], value });
  }

  delete(key: BotInboxCardKey): void {
    this.rows.delete(key.join('\0'));
  }

  commit(): void {}
}

const card = (
  id: string,
  overrides: Partial<Parameters<typeof createAgentInboxCardDoc>[0]> = {}
): BotInboxCardDoc =>
  createAgentInboxCardDoc({
    id,
    forUserId: 'user:1',
    botId: 'bot:primary:ws:user:1',
    sourceSessionId: 'sess_1',
    kind: 'decision',
    title: `Card ${id}`,
    options: [
      { id: 'yes', label: 'Yes', recommended: true },
      { id: 'no', label: 'No' },
    ],
    createdAt: 1000,
    ...overrides,
  });

describe('bot inbox flock storage', () => {
  it('encodes and parses per-user Inbox doc ids without delimiter collisions', () => {
    const ws = 'ws-123' as WorkspaceId;
    const a = getBotInboxFlockDocId(ws, 'user:1');
    const b = getBotInboxFlockDocId(ws, 'user:2');
    expect(a).toMatch(/^ws-123:bi:[A-Za-z0-9_-]+$/);
    expect(a).not.toBe(b);
    expect(parseBotInboxFlockDocId(a)).toEqual({ workspaceId: ws, userKey: 'user:1' });
    expect(parseBotInboxFlockDocId(b)).toEqual({ workspaceId: ws, userKey: 'user:2' });
    expect(parseBotInboxFlockDocId('ws-123:bi:')).toBeNull();
    expect(parseBotInboxFlockDocId('ws-123:bot:abc')).toBeNull();
    expect(parseBotInboxFlockDocId('bad:bi:abc')).toBeNull();
    expect(() => getBotInboxFlockDocId(ws, '  ')).toThrow(/userKey/);
  });

  it('reads, writes idempotently, deletes, and applies events', () => {
    const flock = new FakeFlock();
    const first = card('card_1', { priority: 5, createdAt: 1000 });
    const second = card('card_2', { createdAt: 2000 });

    expect(writeBotInboxCardToFlock(flock, first)).toBe(true);
    expect(writeBotInboxCardToFlock(flock, first)).toBe(false);
    expect(writeBotInboxCardToFlock(flock, second)).toBe(true);
    expect(readBotInboxCardsFromFlock(flock)).toEqual({
      card_1: first,
      card_2: second,
    });

    const previous = readBotInboxCardsFromFlock(flock);
    const updated = { ...first, title: 'Updated' };
    const changed = applyBotInboxCardFlockEvents(previous, [
      { key: botInboxFlockKeys.card('card_1'), value: updated },
    ]);
    expect(changed.card_1?.title).toBe('Updated');
    expect(previous.card_1?.title).toBe('Card card_1');

    const unchanged = applyBotInboxCardFlockEvents(changed, [
      { key: botInboxFlockKeys.card('card_1'), value: updated },
    ]);
    expect(unchanged).toBe(changed);

    const afterDelete = applyBotInboxCardFlockEvents(unchanged, [
      { key: botInboxFlockKeys.card('card_2') },
    ]);
    expect(afterDelete.card_2).toBeUndefined();

    const malformed = applyBotInboxCardFlockEvents(afterDelete, [
      { key: ['card', 'card_1'], value: { v: 99 } },
    ]);
    expect(malformed.card_1).toBeUndefined();

    expect(deleteBotInboxCardFromFlock(flock, 'card_1')).toBe(true);
    expect(deleteBotInboxCardFromFlock(flock, 'card_1')).toBe(false);
    expect(readBotInboxCardsFromFlock(flock).card_1).toBeUndefined();
  });

  it('prunes settled cards while keeping open cards', () => {
    const flock = new FakeFlock();
    const open = card('card_open', { createdAt: 5000 });
    const resolved = createAgentInboxCardDoc({
      id: 'card_resolved',
      forUserId: 'user:1',
      botId: 'bot:primary:ws:user:1',
      sourceSessionId: 'sess_1',
      kind: 'decision',
      title: 'Resolved',
      options: [
        { id: 'yes', label: 'Yes', recommended: true },
        { id: 'no', label: 'No' },
      ],
      createdAt: 1000,
    });
    const closed = createAgentInboxCardDoc({
      id: 'card_closed',
      forUserId: 'user:1',
      botId: 'bot:primary:ws:user:1',
      sourceSessionId: 'sess_1',
      kind: 'decision',
      title: 'Closed',
      options: [
        { id: 'yes', label: 'Yes', recommended: true },
        { id: 'no', label: 'No' },
      ],
      createdAt: 900,
    });
    // Build settled docs through the public normalizer with valid resolution fields.
    const resolvedDoc = {
      ...resolved,
      status: 'resolved' as const,
      resolvedAt: 1500,
      resolution: { settledBy: 'human' as const, resolvedAt: 1500 },
    };
    const closedDoc = {
      ...closed,
      status: 'closed' as const,
      resolvedAt: 1200,
      resolution: { settledBy: 'agent' as const, resolvedAt: 1200 },
    };
    writeBotInboxCardToFlock(flock, open);
    writeBotInboxCardToFlock(flock, resolvedDoc);
    writeBotInboxCardToFlock(flock, closedDoc);

    expect(pruneBotInboxCardsInFlock(flock, 1)).toEqual(['card_closed']);
    const stored = readBotInboxCardsFromFlock(flock);
    expect(stored.card_open).toBeDefined();
    expect(stored.card_resolved).toBeDefined();
    expect(stored.card_closed).toBeUndefined();
  });
});
