/** @vitest-environment jsdom */
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InboxProvider, useInbox, useRegisterInboxSource } from '../src/inbox/inbox-context';
import {
  isSettledCollabOutcomeUnread,
  resolvePrimaryBotCollabReadWatermark,
} from '../src/inbox/sources/bot-collab-inbox-source';
import {
  INBOX_PEEK_DURATION_MS,
  filterInboxItems,
  resolveInboxItems,
  summarizeInboxItems,
} from '../src/inbox/model';
import type { InboxController, InboxItem } from '../src/inbox/types';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

function makeItem(overrides: Partial<InboxItem> & Pick<InboxItem, 'id' | 'sourceId'>): InboxItem {
  return {
    category: 'session',
    urgency: 'action',
    eyebrow: 'Session',
    title: overrides.id,
    timestamp: 1_700_000_000_000,
    visual: { kind: 'icon', icon: 'hand', tone: 'warning' },
    ...overrides,
  };
}

describe('Inbox model and provider state', () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    vi.useRealTimers();
    const activeRoot = root;
    root = null;
    try {
      if (activeRoot) {
        await act(async () => {
          activeRoot.unmount();
        });
      }
    } finally {
      container?.remove();
      container = null;
    }
  });

  it('sorts action ahead of notice, prioritizes current context, and lets rich sources replace coarse dedupe keys', () => {
    const resolved = resolveInboxItems([
      {
        sourceId: 'bot:metadata',
        items: [
          makeItem({
            id: 'bot-decision-meta:bot-1:100',
            sourceId: 'bot:metadata',
            category: 'bot',
            dedupeKey: 'bot-decision:bot-1',
            priority: 0,
            timestamp: 100,
          }),
          makeItem({
            id: 'bot-task-await:s-child',
            sourceId: 'bot:metadata',
            category: 'bot',
            dedupeKey: 'session-attention:s-child',
            priority: 10,
            timestamp: 200,
          }),
        ],
      },
      {
        sourceId: 'bot:active-decisions:bot-1',
        replacesDedupeKeys: ['bot-decision:bot-1'],
        items: [
          makeItem({
            id: 'bot-decision-active:bot-1:a',
            sourceId: 'bot:active-decisions:bot-1',
            category: 'bot',
            priority: 20,
            isCurrentContext: true,
            timestamp: 110,
          }),
          makeItem({
            id: 'bot-decision-active:bot-1:b',
            sourceId: 'bot:active-decisions:bot-1',
            category: 'bot',
            priority: 20,
            isCurrentContext: true,
            timestamp: 90,
          }),
        ],
      },
      {
        sourceId: 'session:attention',
        items: [
          makeItem({
            id: 'session-await:s-child',
            sourceId: 'session:attention',
            dedupeKey: 'session-attention:s-child',
            priority: 0,
            timestamp: 200,
          }),
        ],
      },
      {
        sourceId: 'today:todos',
        items: [
          makeItem({
            id: 'today-todo:2026-12-16:n1',
            sourceId: 'today:todos',
            category: 'today',
            urgency: 'notice',
            timestamp: 500,
          }),
        ],
      },
    ]);

    expect(resolved.map((i) => i.id)).toEqual([
      'bot-decision-active:bot-1:a',
      'bot-decision-active:bot-1:b',
      'bot-task-await:s-child',
      'today-todo:2026-12-16:n1',
    ]);
    expect(summarizeInboxItems(resolved)).toMatchObject({
      actionCount: 3,
      noticeCount: 1,
      countsByCategory: { bot: 3, today: 1 },
    });
    expect(filterInboxItems(resolved, 'action')).toHaveLength(3);
    expect(filterInboxItems(resolved, 'today').map((i) => i.id)).toEqual([
      'today-todo:2026-12-16:n1',
    ]);
  });

  it('peeks only newly arrived action items, supports manual and timed dismiss, and resets state across scopeKey changes', async () => {
    vi.useFakeTimers();
    let latest!: InboxController;

    function Probe({ items }: { items: readonly InboxItem[] }) {
      useRegisterInboxSource('src:alerts', items);
      latest = useInbox();
      return null;
    }

    const render = async (scopeKey: string, items: readonly InboxItem[]) => {
      await act(async () => {
        root!.render(
          React.createElement(InboxProvider, { scopeKey }, React.createElement(Probe, { items }))
        );
      });
    };

    const initialAction = makeItem({ id: 'a-initial', sourceId: 'src:alerts', timestamp: 100 });
    const notice = makeItem({
      id: 'n-1',
      sourceId: 'src:alerts',
      urgency: 'notice',
      timestamp: 150,
    });
    const freshOne = makeItem({ id: 'a-fresh-1', sourceId: 'src:alerts', timestamp: 200 });
    const freshTwo = makeItem({ id: 'a-fresh-2', sourceId: 'src:alerts', timestamp: 300 });

    await render('ws-1', [initialAction]);
    expect(latest.peekItem).toBeNull();

    await render('ws-1', [initialAction, notice]);
    expect(latest.peekItem).toBeNull();

    await render('ws-1', [initialAction, notice, freshOne]);
    expect(latest.peekItem?.id).toBe('a-fresh-1');

    await act(async () => {
      latest.dismissPeek();
    });
    expect(latest.peekItem).toBeNull();

    await render('ws-1', [initialAction, notice, freshOne, freshTwo]);
    expect(latest.peekItem?.id).toBe('a-fresh-2');
    await act(async () => {
      vi.advanceTimersByTime(INBOX_PEEK_DURATION_MS);
    });
    expect(latest.peekItem).toBeNull();

    await act(async () => {
      latest.open({ filter: 'session' });
    });
    expect(latest.isOpen).toBe(true);
    expect(latest.activeFilter).toBe('session');

    // Switching scopeKey clears UI state and silently baselines the new scope's items.
    await render('ws-2', [
      makeItem({ id: 'a-ws2-existing', sourceId: 'src:alerts', timestamp: 400 }),
    ]);
    expect(latest.isOpen).toBe(false);
    expect(latest.activeFilter).toBe('all');
    expect(latest.peekItem).toBeNull();
  });

  it('keeps historical settled Bot collab messages read after resetting to a fresh empty Bot conversation', () => {
    const resetAt = Date.parse('2026-12-21T03:00:00.000Z');
    const oldSettledAt = resetAt - 60_000;
    const newSettledAt = resetAt + 60_000;

    // Missing/unhydrated active Primary Bot session must never fall back to 0.
    expect(resolvePrimaryBotCollabReadWatermark(null)).toBeNull();
    expect(
      isSettledCollabOutcomeUnread({
        req: {
          id: 'req-old',
          kind: 'request',
          status: 'completed',
          replyText: 'Done earlier',
          createdAt: oldSettledAt - 5_000,
          updatedAt: oldSettledAt,
          completedAt: oldSettledAt,
        },
        readWatermark: resolvePrimaryBotCollabReadWatermark(null),
        dismissedCollabIds: new Set(),
      })
    ).toBe(false);

    // Freshly created empty Bot session without lastReadAt uses createdAt as the read watermark.
    const freshEmptyWatermark = resolvePrimaryBotCollabReadWatermark({
      createdAt: '2026-12-21T03:00:00.000Z',
      lastReadAt: undefined,
    });
    expect(freshEmptyWatermark).toBe(resetAt);

    expect(
      isSettledCollabOutcomeUnread({
        req: {
          id: 'req-old',
          kind: 'request',
          status: 'completed',
          replyText: 'Done earlier',
          createdAt: oldSettledAt - 5_000,
          updatedAt: oldSettledAt,
          completedAt: oldSettledAt,
        },
        readWatermark: freshEmptyWatermark,
        dismissedCollabIds: new Set(),
      })
    ).toBe(false);

    // A collaboration reply arriving after the reset still alerts until read or dismissed.
    const postResetReq = {
      id: 'req-new',
      kind: 'request' as const,
      status: 'completed' as const,
      replyText: 'Fresh answer',
      createdAt: resetAt + 10_000,
      updatedAt: newSettledAt,
      completedAt: newSettledAt,
    };
    expect(
      isSettledCollabOutcomeUnread({
        req: postResetReq,
        readWatermark: freshEmptyWatermark,
        dismissedCollabIds: new Set(),
      })
    ).toBe(true);
    expect(
      isSettledCollabOutcomeUnread({
        req: postResetReq,
        readWatermark: freshEmptyWatermark,
        dismissedCollabIds: new Set(['req-new']),
      })
    ).toBe(false);

    // Advancing lastReadAt past the reply clears the unread alert.
    const readWatermark = resolvePrimaryBotCollabReadWatermark({
      createdAt: '2026-12-21T03:00:00.000Z',
      lastReadAt: newSettledAt,
    });
    expect(
      isSettledCollabOutcomeUnread({
        req: postResetReq,
        readWatermark,
        dismissedCollabIds: new Set(),
      })
    ).toBe(false);
  });
});
