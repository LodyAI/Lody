/** @vitest-environment jsdom */
import React, { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GlobalInboxIslandView,
  INBOX_PEEK_DURATION_MS,
  InboxProvider,
  filterInboxItems,
  resolveInboxItems,
  summarizeInboxItems,
  useInbox,
  useRegisterInboxSource,
  type InboxItem,
} from '../src/inbox';
import { initI18n } from '../src/i18n';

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

describe('Global decoupled Inbox core and Dynamic Island', () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    vi.useRealTimers();
    if (root) {
      act(() => {
        root!.unmount();
      });
      root = null;
    }
    if (container) {
      container.remove();
      container = null;
    }
  });

  it('sorts action ahead of notice, prioritizes current context, and lets rich sources replace coarse dedupe keys', () => {
    const coarseBotDecision = makeItem({
      id: 'bot-decision-meta:bot-1:100',
      sourceId: 'bot:metadata',
      category: 'bot',
      urgency: 'action',
      dedupeKey: 'bot-decision:bot-1',
      priority: 0,
      timestamp: 100,
    });
    const activeBotDecisionA = makeItem({
      id: 'bot-decision-active:bot-1:a',
      sourceId: 'bot:active-decisions:bot-1',
      category: 'bot',
      urgency: 'action',
      priority: 20,
      isCurrentContext: true,
      timestamp: 110,
    });
    const activeBotDecisionB = makeItem({
      id: 'bot-decision-active:bot-1:b',
      sourceId: 'bot:active-decisions:bot-1',
      category: 'bot',
      urgency: 'action',
      priority: 20,
      isCurrentContext: true,
      timestamp: 90,
    });
    const plainSessionWaiting = makeItem({
      id: 'session-await:s-child',
      sourceId: 'session:attention',
      category: 'session',
      urgency: 'action',
      dedupeKey: 'session-attention:s-child',
      priority: 0,
      timestamp: 200,
    });
    const botOwnedChildWaiting = makeItem({
      id: 'bot-task-await:s-child',
      sourceId: 'bot:metadata',
      category: 'bot',
      urgency: 'action',
      dedupeKey: 'session-attention:s-child',
      priority: 10,
      timestamp: 200,
    });
    const todayNotice = makeItem({
      id: 'today-todo:2026-12-16:n1',
      sourceId: 'today:todos',
      category: 'today',
      urgency: 'notice',
      timestamp: 500,
    });

    const resolved = resolveInboxItems([
      { sourceId: 'bot:metadata', items: [coarseBotDecision, botOwnedChildWaiting] },
      {
        sourceId: 'bot:active-decisions:bot-1',
        items: [activeBotDecisionA, activeBotDecisionB],
        replacesDedupeKeys: ['bot-decision:bot-1'],
      },
      { sourceId: 'session:attention', items: [plainSessionWaiting] },
      { sourceId: 'today:todos', items: [todayNotice] },
    ]);

    expect(resolved.map((i) => i.id)).toEqual([
      'bot-decision-active:bot-1:a',
      'bot-decision-active:bot-1:b',
      'bot-task-await:s-child',
      'today-todo:2026-12-16:n1',
    ]);

    const summary = summarizeInboxItems(resolved);
    expect(summary.actionCount).toBe(3);
    expect(summary.noticeCount).toBe(1);
    expect(summary.countsByCategory).toEqual({ bot: 3, today: 1 });
    expect(filterInboxItems(resolved, 'action').length).toBe(3);
    expect(filterInboxItems(resolved, 'today').map((i) => i.id)).toEqual([
      'today-todo:2026-12-16:n1',
    ]);
  });

  it('aggregates multiple decoupled sources, peeks only newly arrived urgent items, runs inline actions, and renders detail views', async () => {
    await initI18n('zh_CN');
    vi.useFakeTimers();

    const executed: string[] = [];
    const opened: string[] = [];

    function Harness() {
      const [todayItems, setTodayItems] = useState<InboxItem[]>([
        makeItem({
          id: 'today:1',
          sourceId: 'today:todos',
          category: 'today',
          urgency: 'notice',
          eyebrow: 'Today · 待办',
          title: '发布前检查 iOS 音频回归',
          timestamp: 1000,
          visual: { kind: 'icon', icon: 'check_square', tone: 'success' },
          actions: [
            {
              id: 'complete',
              label: '完成',
              tone: 'secondary',
              onExecute: () => {
                executed.push('today:complete');
                setTodayItems([]);
              },
            },
          ],
          onOpen: () => opened.push('today:1'),
        }),
      ]);

      const [collabItems, setCollabItems] = useState<InboxItem[]>([]);
      const [botItems, setBotItems] = useState<InboxItem[]>([]);
      const [customPluginItems, setCustomPluginItems] = useState<InboxItem[]>([]);

      useRegisterInboxSource('today:todos', todayItems);
      useRegisterInboxSource('bot:collab', collabItems);
      useRegisterInboxSource('bot:active', botItems);
      useRegisterInboxSource('plugin:pr-review', customPluginItems);

      const inbox = useInbox();

      return React.createElement(
        'div',
        null,
        React.createElement(GlobalInboxIslandView, { controller: inbox, shortcutHint: '⌘⇧A' }),
        React.createElement(
          'button',
          {
            type: 'button',
            'data-test-toggle-inbox': '',
            onClick: () => inbox.toggle(),
          },
          'toggle-inbox'
        ),
        React.createElement(
          'button',
          {
            type: 'button',
            'data-test-add-notice': '',
            onClick: () => {
              setCustomPluginItems([
                makeItem({
                  id: 'pr:42',
                  sourceId: 'plugin:pr-review',
                  category: 'github',
                  urgency: 'notice',
                  eyebrow: 'GitHub · PR #42',
                  title: 'CI 已全部通过，可以合并',
                  timestamp: 1500,
                  visual: { kind: 'icon', icon: 'bell', tone: 'accent' },
                }),
              ]);
            },
          },
          'add-notice'
        ),
        React.createElement(
          'button',
          {
            type: 'button',
            'data-test-add-collab': '',
            onClick: () => {
              setCollabItems([
                makeItem({
                  id: 'collab:req-1',
                  sourceId: 'bot:collab',
                  category: 'collab',
                  urgency: 'action',
                  eyebrow: 'Chief · 待审批请求',
                  title: 'Alice: 帮我查一下本周发布进度',
                  timestamp: 2000,
                  visual: { kind: 'icon', icon: 'shield', tone: 'warning' },
                  actions: [
                    {
                      id: 'approve',
                      label: '同意并回复',
                      tone: 'primary',
                      onExecute: () => {
                        executed.push('collab:approve');
                        setCollabItems([]);
                      },
                    },
                  ],
                }),
              ]);
            },
          },
          'add-collab'
        ),
        React.createElement(
          'button',
          {
            type: 'button',
            'data-test-add-bot-detail': '',
            onClick: () => {
              setBotItems([
                makeItem({
                  id: 'bot:decision-1',
                  sourceId: 'bot:active',
                  category: 'bot',
                  urgency: 'action',
                  eyebrow: 'Chief · 需要你拍板',
                  title: '是否直接合并 PR #88？',
                  timestamp: 3000,
                  isCurrentContext: true,
                  openLabel: '定位原文',
                  onOpen: () => opened.push('bot:decision-1'),
                  renderDetail: ({ backToList }) =>
                    React.createElement(
                      'div',
                      { 'data-test-bot-detail-body': '' },
                      React.createElement('p', null, '详细提议内容'),
                      React.createElement(
                        'button',
                        {
                          type: 'button',
                          'data-test-resolve-detail': '',
                          onClick: () => {
                            executed.push('bot:resolve');
                            setBotItems([]);
                            backToList();
                          },
                        },
                        '确认执行'
                      )
                    ),
                }),
              ]);
            },
          },
          'add-bot-detail'
        )
      );
    }

    await act(async () => {
      root!.render(
        React.createElement(InboxProvider, { scopeKey: 'ws-1' }, React.createElement(Harness))
      );
    });

    // Starts with 0 urgent actions + 1 Today notice -> nothing floats on screen.
    expect(container!.querySelector('[data-global-inbox-anchor]')).toBeNull();
    expect(container!.querySelector('[data-global-inbox-peek]')).toBeNull();

    // Still openable via shortcut / toggle when 0 urgent items await.
    await act(async () => {
      container!.querySelector<HTMLButtonElement>('[data-test-toggle-inbox]')!.click();
    });
    expect(container!.querySelector('[data-global-inbox-panel="list"]')).not.toBeNull();
    expect(container!.textContent).toContain('发布前检查 iOS 音频回归');
    await act(async () => {
      container!.querySelector<HTMLButtonElement>('[data-test-toggle-inbox]')!.click();
    });
    expect(container!.querySelector('[data-global-inbox-anchor]')).toBeNull();

    // Adding a new notice-tier item from a 3rd-party plugin NEVER floats or peeks.
    await act(async () => {
      container!.querySelector<HTMLButtonElement>('[data-test-add-notice]')!.click();
    });
    expect(container!.querySelector('[data-global-inbox-anchor]')).toBeNull();
    expect(container!.querySelector('[data-global-inbox-peek]')).toBeNull();

    // Newly arriving urgent collab approval triggers Peek pop-in.
    await act(async () => {
      container!.querySelector<HTMLButtonElement>('[data-test-add-collab]')!.click();
    });
    const peek = container!.querySelector('[data-global-inbox-peek="collab:req-1"]');
    expect(peek).not.toBeNull();
    expect(peek!.textContent).toContain('Alice: 帮我查一下本周发布进度');

    // Auto-dismisses after INBOX_PEEK_DURATION_MS and settles into alert capsule.
    await act(async () => {
      vi.advanceTimersByTime(INBOX_PEEK_DURATION_MS);
    });
    expect(container!.querySelector('[data-global-inbox-peek]')).toBeNull();
    const alertCapsule = container!.querySelector<HTMLButtonElement>(
      '[data-global-inbox-capsule="alert"]'
    );
    expect(alertCapsule).not.toBeNull();
    expect(alertCapsule!.textContent).toContain('1 件事等你');
    expect(alertCapsule!.textContent).toContain('+2');

    // Add a Bot decision with inline renderDetail, then open Inbox list.
    await act(async () => {
      container!.querySelector<HTMLButtonElement>('[data-test-add-bot-detail]')!.click();
    });
    // Dismiss peek and open panel via alert capsule.
    await act(async () => {
      container!.querySelector<HTMLButtonElement>('[data-global-inbox-peek-dismiss]')!.click();
    });
    await act(async () => {
      container!.querySelector<HTMLButtonElement>('[data-global-inbox-capsule="alert"]')!.click();
    });

    const panel = container!.querySelector('[data-global-inbox-panel="list"]');
    expect(panel).not.toBeNull();
    // Both grouped sections are rendered cleanly.
    expect(panel!.querySelector('[data-inbox-section="action"]')).not.toBeNull();
    expect(panel!.querySelector('[data-inbox-section="notice"]')).not.toBeNull();
    // Dynamic 3rd-party category filter pill is automatically surfaced.
    expect(panel!.querySelector('[data-inbox-filter="github"]')).not.toBeNull();

    // Filter to Today and complete a todo inline.
    await act(async () => {
      panel!.querySelector<HTMLButtonElement>('[data-inbox-filter="today"]')!.click();
    });
    expect(panel!.querySelectorAll('[data-inbox-item]').length).toBe(1);
    await act(async () => {
      panel!.querySelector<HTMLButtonElement>('[data-inbox-item-action="complete"]')!.click();
    });
    expect(executed).toContain('today:complete');
    expect(panel!.querySelector('[data-inbox-empty]')).not.toBeNull();

    // Switch back to All and approve the cross-member collab request inline.
    await act(async () => {
      panel!.querySelector<HTMLButtonElement>('[data-inbox-filter="all"]')!.click();
    });
    await act(async () => {
      panel!
        .querySelector<HTMLButtonElement>(
          '[data-inbox-item="collab:req-1"] [data-inbox-item-action="approve"]'
        )!
        .click();
    });
    expect(executed).toContain('collab:approve');
    expect(panel!.querySelector('[data-inbox-item="collab:req-1"]')).toBeNull();

    // Click the Bot decision item to open its inline detail view inside the Dynamic Island.
    await act(async () => {
      panel!
        .querySelector<HTMLButtonElement>(
          '[data-inbox-item="bot:decision-1"] [data-inbox-item-open]'
        )!
        .click();
    });
    const detailPanel = container!.querySelector('[data-global-inbox-panel="detail"]');
    expect(detailPanel).not.toBeNull();
    expect(detailPanel!.querySelector('[data-test-bot-detail-body]')).not.toBeNull();

    // Back button returns cleanly to list view.
    await act(async () => {
      detailPanel!.querySelector<HTMLButtonElement>('[data-global-inbox-back]')!.click();
    });
    expect(container!.querySelector('[data-global-inbox-panel="list"]')).not.toBeNull();

    // Re-enter detail and resolve it inline -> returns cleanly to list with 0 urgent items.
    await act(async () => {
      container!
        .querySelector<HTMLButtonElement>(
          '[data-inbox-item="bot:decision-1"] [data-inbox-item-open]'
        )!
        .click();
    });
    await act(async () => {
      container!.querySelector<HTMLButtonElement>('[data-test-resolve-detail]')!.click();
    });
    expect(executed).toContain('bot:resolve');
    expect(container!.querySelector('[data-global-inbox-panel="list"]')).not.toBeNull();
    expect(container!.textContent).toContain('全部已处理');
    expect(opened).toEqual([]);
  });
});
