import { describe, expect, it, vi } from 'vitest';
import {
  createAgentInboxCardDoc,
  type BotInboxCardDoc,
  type BotId,
  type SessionId,
  type WorkspaceBot,
} from '@lody/shared';
import { projectBotInboxCards } from '../src/inbox/sources/bot-inbox-source';
import { resolveSessionAttentionState } from '../src/inbox/sources/shared';

const bot: WorkspaceBot = {
  v: 1,
  id: 'bot:primary:ws:alice' as BotId,
  kind: 'primary',
  ownerUserId: 'alice',
  name: 'Alice Assistant',
  visibility: 'private',
  machineId: 'machine-1' as never,
  activeSessionId: 'sess-bot' as SessionId,
  createdAt: 100,
  updatedAt: 100,
  revision: 1,
};

const card = (
  id: string,
  overrides: Partial<Parameters<typeof createAgentInboxCardDoc>[0]> = {}
): BotInboxCardDoc =>
  createAgentInboxCardDoc({
    id,
    forUserId: 'alice',
    botId: bot.id,
    sourceSessionId: bot.activeSessionId,
    kind: 'fyi',
    title: `Card ${id}`,
    createdAt: 1000,
    ...overrides,
  });

describe('resolveSessionAttentionState', () => {
  it('centralizes failed/permission/awaiting attention predicates', () => {
    expect(
      resolveSessionAttentionState(
        { id: 's1' as SessionId, createdAt: '2026-01-01T00:00:00Z' },
        { isWaitingPermission: false },
        'failed'
      )
    ).toMatchObject({ isFailed: true, needsAttention: true });
    expect(
      resolveSessionAttentionState(
        { id: 's1' as SessionId, createdAt: '2026-01-01T00:00:00Z', awaitingUserSince: 500 },
        { isWaitingPermission: false, latestMessageAt: 450 },
        null
      )
    ).toMatchObject({ awaitingUserSince: 500, createdAt: 500, needsAttention: true });
    expect(
      resolveSessionAttentionState(
        { id: 's1' as SessionId, createdAt: '2026-01-01T00:00:00Z' },
        { isWaitingPermission: false, latestMessageAt: 450 },
        null
      )
    ).toMatchObject({ needsAttention: false });
  });
});

describe('projectBotInboxCards', () => {
  it('filters active cards, maps urgency/priority, and keeps current context', () => {
    const active = card('a', { priority: 5, isBlocking: true });
    const low = card('b', { urgency: 'low', priority: 1 });
    const snoozed = {
      ...card('s'),
      status: 'snoozed' as const,
      snoozeUntil: 9000,
    };
    const resolved = {
      ...card('r'),
      status: 'resolved' as const,
      resolvedAt: 2000,
      resolution: { settledBy: 'human' as const, resolvedAt: 2000 },
    };
    const items = projectBotInboxCards({
      cards: { a: active, b: low, s: snoozed, r: resolved },
      bots: [bot],
      avatarsByBotId: {},
      currentRouteTarget: bot.id as string,
      workspaceSlug: 'ws',
      translate: (_key, fallback) => fallback,
      openBot: vi.fn(),
      openDetail: () => undefined,
      dismiss: vi.fn(),
    });
    expect(items.map((item) => item.id)).toEqual(['bot-inbox:a', 'bot-inbox:b', 'bot-inbox:s']);
    const a = items.find((item) => item.id === 'bot-inbox:a')!;
    expect(a).toMatchObject({
      category: 'bot',
      urgency: 'action',
      priority: 1005,
      dedupeKey: 'bot-inbox:a',
      isCurrentContext: true,
      suppressedFromPeek: true,
      sourceId: 'bot:inbox',
    });
    const b = items.find((item) => item.id === 'bot-inbox:b')!;
    expect(b.urgency).toBe('notice');
    const s = items.find((item) => item.id === 'bot-inbox:s')!;
    expect(s).toMatchObject({
      eyebrow: bot.name,
      urgency: 'notice',
      badge: 'Snoozed',
      suppressedFromPeek: true,
      priority: -500,
    });
  });

  it('calls dismiss/open/unsnooze handlers with the card and bot', () => {
    const dismiss = vi.fn();
    const openBot = vi.fn();
    const unsnooze = vi.fn();
    const active = card('a');
    const snoozed = { ...card('s'), status: 'snoozed' as const, snoozeUntil: 9000 };
    const items = projectBotInboxCards({
      cards: { a: active, s: snoozed },
      bots: [bot],
      avatarsByBotId: {},
      currentRouteTarget: null,
      workspaceSlug: 'ws',
      translate: (_key, fallback) => fallback,
      openBot,
      openDetail: () => undefined,
      dismiss,
      unsnooze,
    });
    items[0]!.onDismiss?.();
    items[0]!.onOpen?.();
    items[1]!.actions?.[0]?.onExecute();
    expect(dismiss).toHaveBeenCalledWith(active);
    expect(openBot).toHaveBeenCalledWith(bot.id);
    expect(unsnooze).toHaveBeenCalledWith(snoozed);
  });

  it('uses shared bot-collab dedupeKey for collab_request cards', () => {
    const collab = card('collab_request_req-42', {
      kind: 'approval',
      subjectRef: 'collab_request:req-42',
    });
    const items = projectBotInboxCards({
      cards: { [collab.id]: collab },
      bots: [bot],
      avatarsByBotId: {},
      currentRouteTarget: null,
      workspaceSlug: 'ws',
      translate: (_key, fallback) => fallback,
      openBot: vi.fn(),
      openDetail: () => undefined,
      dismiss: vi.fn(),
    });
    expect(items[0]?.dedupeKey).toBe('bot-collab:req-42');
  });
});
