// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createStore, Provider } from 'jotai';
import {
  dateBucketIdFor,
  groupChats,
  MobileChatList,
  MobileChatListCard,
} from '../src/components/mobile/mobile-chat-list';
import {
  type MobileConversationItem,
  ConversationRow,
} from '../src/components/mobile/mobile-project-screen';
import { sidebarCollapsedOpenedBySessionsAtom } from '../src/atoms/focus-layer';
import { MobileInitialLetterAvatar } from '../src/components/mobile/mobile-initial-letter-avatar';
import { MobileHomeScreen } from '../src/components/mobile/mobile-home-screen';
import { initI18n } from '../src/i18n';
import { flushSync } from 'react-dom';

describe('mobile-chat-list-opened-by', () => {
  /**
   * The mobile chat list renders the SAME opened-by model as the desktop sidebar
   * (`lib/session-opened-by-tree.ts`): a Session created by the
   * `lody_session_create` MCP tool indents one level under its opener, and the
   * opener carries a fold control backed by the shared collapse atom.
   */

  const HOUR = 60 * 60 * 1000;
  const NOW = Date.UTC(2026, 3, 22, 10, 0, 0);

  function makeItem(overrides: Partial<MobileConversationItem> & { id: string }) {
    return {
      kind: 'chat',
      title: `Session ${overrides.id}`,
      latestMessageAt: NOW - HOUR,
      ...overrides,
    } satisfies MobileConversationItem;
  }

  /** Opener + three opened independent Sessions, plus one unrelated row. */
  function makeOpenerItems(): MobileConversationItem[] {
    return [
      makeItem({ id: 'opener', latestMessageAt: NOW }),
      makeItem({
        id: 'opened-1',
        openedBySessionId: 'opener',
        openedByRowSessionId: 'opener',
        latestMessageAt: NOW - HOUR,
      }),
      makeItem({
        id: 'opened-2',
        openedBySessionId: 'opener',
        openedByRowSessionId: 'opener',
        latestMessageAt: NOW - 2 * HOUR,
      }),
      makeItem({
        id: 'opened-3',
        openedBySessionId: 'opener',
        openedByRowSessionId: 'opener',
        latestMessageAt: NOW - 3 * HOUR,
      }),
      makeItem({ id: 'unrelated', latestMessageAt: NOW - 4 * HOUR }),
    ];
  }

  let container: HTMLDivElement;
  let root: Root;
  let store: ReturnType<typeof createStore>;

  beforeEach(async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    await initI18n();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    store = createStore();
  });

  afterEach(async () => {
    // Unmount and drain React work before jsdom removes window. flushSync alone
    // leaves scheduled work behind even when the DOM is already up to date.
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  async function render(chats: MobileConversationItem[]) {
    await act(async () => {
      root.render(
        <Provider store={store}>
          <MobileChatListCard chats={chats} />
        </Provider>
      );
    });
    return rows();
  }

  function rows(): HTMLElement[] {
    return Array.from(container.querySelectorAll<HTMLElement>('.mobile-project-conversation-row'));
  }

  function titles(list: HTMLElement[]): string[] {
    return list.map((row) => row.textContent?.trim() ?? '');
  }

  function isNested(row: HTMLElement): boolean {
    return row.querySelector('[data-conversation-tree-connector]') !== null;
  }

  /** The opener's fold control is a SIBLING of the row button, never a child. */
  function toggleFor(row: HTMLElement): HTMLButtonElement | null {
    return (
      row.parentElement?.querySelector<HTMLButtonElement>('[data-conversation-tree-toggle]') ?? null
    );
  }

  describe('mobile chat list opened-by tree', () => {
    it('renders opened sessions directly after their opener', async () => {
      const list = await render(makeOpenerItems());
      expect(titles(list)).toEqual([
        'Session opener',
        'Session opened-1',
        'Session opened-2',
        'Session opened-3',
        'Session unrelated',
      ]);
      expect(list.map(isNested)).toEqual([false, true, true, true, false]);
    });

    it('gives an ACTIVE opened session its status instead of the connector', async () => {
      // One node, one meaning: "this session needs you" outranks "this session
      // was opened by that one". Same rule the desktop sidebar row applies.
      const list = await render([
        makeItem({ id: 'opener', latestMessageAt: NOW }),
        makeItem({
          id: 'busy',
          isWorking: true,
          openedBySessionId: 'opener',
          openedByRowSessionId: 'opener',
          latestMessageAt: NOW - HOUR,
        }),
        makeItem({
          id: 'idle',
          openedBySessionId: 'opener',
          openedByRowSessionId: 'opener',
          latestMessageAt: NOW - 2 * HOUR,
        }),
      ]);
      expect(isNested(list[1]!)).toBe(false);
      expect(isNested(list[2]!)).toBe(true);
      // It still indents — losing the lines must not also lose the hierarchy.
      expect(
        list[1]
          ?.querySelector('[data-conversation-row-leading-slot]')
          ?.getAttribute('data-conversation-row-slot')
      ).toBe('nested');
    });

    it('gives an ACTIVE opener its status instead of the fold control', async () => {
      const list = await render([
        makeItem({ id: 'opener', isWorking: true, latestMessageAt: NOW }),
        makeItem({
          id: 'opened',
          openedBySessionId: 'opener',
          openedByRowSessionId: 'opener',
          latestMessageAt: NOW - HOUR,
        }),
      ]);
      expect(toggleFor(list[0]!)).toBeNull();
      // The tree itself is untouched — only the affordance yields.
      expect(isNested(list[1]!)).toBe(true);
    });

    it('folds and unfolds the opened sessions when the control is tapped', async () => {
      // Assert the fold STATE, not the row count: `AnimatePresence` keeps a
      // removed row mounted for its 400ms exit, so counting DOM rows right after
      // the tap would be a race on the animation clock.
      await render(makeOpenerItems());
      await act(async () => {
        toggleFor(rows()[0]!)!.click();
      });
      expect(store.get(sidebarCollapsedOpenedBySessionsAtom)).toEqual({ opener: true });
      expect(toggleFor(rows()[0]!)!.getAttribute('aria-expanded')).toBe('false');

      await act(async () => {
        toggleFor(rows()[0]!)!.click();
      });
      expect(store.get(sidebarCollapsedOpenedBySessionsAtom)).toEqual({ opener: false });
      expect(toggleFor(rows()[0]!)!.getAttribute('aria-expanded')).toBe('true');
    });

    it('reads its folded state from the shared sidebar atom', async () => {
      // Folding in the sidebar drawer and in the mobile list must never disagree.
      store.set(sidebarCollapsedOpenedBySessionsAtom, { opener: true });
      const list = await render(makeOpenerItems());
      expect(titles(list)).toEqual(['Session opener', 'Session unrelated']);
    });

    it('shows what a folded opener hides, highest status first, with counts', async () => {
      store.set(sidebarCollapsedOpenedBySessionsAtom, { opener: true });
      const items = makeOpenerItems().map((item) =>
        item.id === 'opened-1'
          ? { ...item, isWorking: true }
          : item.id === 'opened-2'
            ? { ...item, isWaitingPermission: true }
            : item.id === 'opened-3'
              ? { ...item, hasFailedTurn: true }
              : item
      );
      const list = await render(items);
      const toggle = toggleFor(list[0]!)!;
      // Waiting outranks working and failed; the fold stays one tap away.
      expect(toggle.querySelector('[aria-label="waiting permission"]')).not.toBeNull();
      expect(toggle.getAttribute('title')).toBe('1 waiting for approval · 1 working · 1 failed');
      expect(toggle.getAttribute('aria-label')).toContain('1 waiting for approval');
      await act(async () => toggle.click());
      expect(store.get(sidebarCollapsedOpenedBySessionsAtom)).toEqual({ opener: false });

      // Unfolded, the opener draws only its own state again.
      expect(toggleFor(rows()[0]!)!.getAttribute('title')).toBeNull();
    });

    it('keeps a session whose opener is missing from this list at top level', async () => {
      // The orphan fallback: an opener that is archived, filtered out, or in
      // another bucket must never hide the Session it opened.
      const list = await render([
        makeItem({ id: 'visible', latestMessageAt: NOW }),
        makeItem({
          id: 'orphan',
          openedBySessionId: 'gone',
          openedByRowSessionId: 'gone',
          latestMessageAt: NOW - HOUR,
        }),
      ]);
      expect(titles(list)).toEqual(['Session visible', 'Session orphan']);
      expect(list.map(isNested)).toEqual([false, false]);
    });

    it('ranks an opener by its freshest opened session', async () => {
      // The opener is the oldest row in the list but it opened the newest one, so
      // the whole group must still sort above the mid-aged standalone row —
      // otherwise nesting would silently break the list's recency order.
      const list = await render([
        makeItem({ id: 'stale-opener', latestMessageAt: NOW - 5 * HOUR }),
        makeItem({ id: 'standalone', latestMessageAt: NOW - 2 * HOUR }),
        makeItem({
          id: 'fresh-child',
          openedBySessionId: 'stale-opener',
          openedByRowSessionId: 'stale-opener',
          latestMessageAt: NOW,
        }),
      ]);
      expect(titles(list)).toEqual([
        'Session stale-opener',
        'Session fresh-child',
        'Session standalone',
      ]);
    });

    it('keeps a pinned opener above an unpinned one with fresher opened sessions', async () => {
      const list = await render([
        makeItem({ id: 'pinned', isPinned: true, latestMessageAt: NOW - 9 * HOUR }),
        makeItem({ id: 'unpinned', latestMessageAt: NOW - HOUR }),
        makeItem({
          id: 'unpinned-child',
          openedBySessionId: 'unpinned',
          openedByRowSessionId: 'unpinned',
          latestMessageAt: NOW,
        }),
      ]);
      expect(titles(list)).toEqual([
        'Session pinned',
        'Session unpinned',
        'Session unpinned-child',
      ]);
    });
  });

  describe('mobile project buckets follow the opener', () => {
    /** A Local Project opener whose Roles ran elsewhere: a plain chat and a GitHub repo. */
    const items = (): MobileConversationItem[] => [
      makeItem({
        id: 'remote-chat',
        openedBySessionId: 'opener',
        openedByRowSessionId: 'opener',
        latestMessageAt: NOW,
      }),
      makeItem({
        id: 'repo-child',
        kind: 'github',
        projectKey: 'loro-dev/lody',
        projectLabel: 'loro-dev/lody',
        openedBySessionId: 'opener',
        openedByRowSessionId: 'opener',
        latestMessageAt: NOW - HOUR,
      }),
      makeItem({
        id: 'opener',
        kind: 'local',
        projectKey: 'machine-1:project-1',
        projectLabel: 'Project One',
        latestMessageAt: NOW - 2 * HOUR,
      }),
      makeItem({ id: 'plain-chat', latestMessageAt: NOW - 3 * HOUR }),
    ];

    it('paints a solid background behind the initial letter even with a caller class', async () => {
      await act(async () => {
        root.render(
          <>
            <MobileInitialLetterAvatar name="loro-dev/lody" hashSeed="loro-dev/lody" />
            <MobileInitialLetterAvatar
              name="anthropic/claude-code"
              hashSeed="anthropic/claude-code"
              className="avatar"
            />
          </>
        );
      });
      const avatars = container.querySelectorAll<HTMLSpanElement>('span');
      expect(avatars).toHaveLength(2);
      expect(avatars[0]?.textContent).toBe('L');
      expect(avatars[0]?.style.backgroundColor).toBeTruthy();
      expect(avatars[1]?.textContent).toBe('A');
      expect(avatars[1]?.classList.contains('avatar')).toBe(true);
      expect(avatars[1]?.style.backgroundColor).toBeTruthy();
    });

    it('localizes unassigned and pinned bucket headings without exposing raw sentinel ids', async () => {
      const chats = [
        makeItem({ id: 'pin', isPinned: true }),
        makeItem({ id: 'plain' }),
        makeItem({
          id: 'real-dunder',
          kind: 'local',
          projectKey: '__custom__',
          projectLabel: '__custom__',
        }),
      ];
      try {
        await initI18n('en');
        await act(async () => {
          root.render(
            <Provider store={store}>
              <MobileChatList chats={chats} groupBy="project" />
            </Provider>
          );
        });
        const enHeadings = Array.from(
          container.querySelectorAll('button[aria-expanded]'),
          (button) => button.textContent?.trim()
        );
        expect(enHeadings).toContain('Pinned');
        expect(enHeadings).toContain('Chat');
        expect(enHeadings).toContain('__custom__');
        expect(container.textContent).not.toContain('__no-project__');
        expect(container.textContent).not.toContain('__pinned__');

        await initI18n('zh_CN');
        await act(async () => {
          root.render(
            <Provider store={store}>
              <MobileChatList chats={chats} groupBy="project" />
            </Provider>
          );
        });
        const zhHeadings = Array.from(
          container.querySelectorAll('button[aria-expanded]'),
          (button) => button.textContent?.trim()
        );
        expect(zhHeadings).toContain('置顶');
        expect(zhHeadings).toContain('对话');
        expect(container.textContent).not.toContain('__no-project__');
        expect(container.textContent).not.toContain('__pinned__');
      } finally {
        await initI18n('en');
      }
    });

    it('localizes MobileHomeScreen search placeholder and bottom tabbar defaults', async () => {
      const originalMatchMedia = window.matchMedia;
      Object.defineProperty(window, 'matchMedia', {
        configurable: true,
        value: vi.fn().mockImplementation((query: string) => ({
          matches: false,
          media: query,
          onchange: null,
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
          addListener: vi.fn(),
          removeListener: vi.fn(),
          dispatchEvent: vi.fn(),
        })),
      });
      vi.stubGlobal(
        'ResizeObserver',
        class ResizeObserver {
          observe() {}
          unobserve() {}
          disconnect() {}
        }
      );
      try {
        for (const [lang, expected] of [
          [
            'en',
            {
              placeholder: 'Search conversations',
              tabs: ['Chat', 'Schedules', 'Projects'],
              tablist: 'Primary navigation',
              newChat: 'New chat',
            },
          ],
          [
            'zh_CN',
            {
              placeholder: '搜索对话',
              tabs: ['对话', '定时任务', '项目'],
              tablist: '主导航',
              newChat: '新建对话',
            },
          ],
        ] as const) {
          await initI18n(lang);
          await act(async () => {
            root.render(
              <Provider store={store}>
                <MobileHomeScreen
                  workspace={{ id: 'ws-1', name: 'Lody' }}
                  machines={[]}
                  selectedTab="chat"
                  localProjects={[]}
                  githubRepositories={[]}
                  chats={[makeItem({ id: 'c1' })]}
                  onNewChat={() => {}}
                />
              </Provider>
            );
          });
          const searchInput = container.querySelector<HTMLInputElement>('input[type="search"]');
          expect(searchInput?.getAttribute('placeholder')).toBe(expected.placeholder);
          const tablist = container.querySelector('[role="tablist"]');
          expect(tablist?.getAttribute('aria-label')).toBe(expected.tablist);
          const tabLabels = Array.from(container.querySelectorAll('[role="tab"]'), (tab) =>
            tab.getAttribute('aria-label')
          );
          expect(tabLabels).toEqual(expected.tabs);
          expect(
            container.querySelector(`button[aria-label="${expected.newChat}"]`)
          ).not.toBeNull();
        }
      } finally {
        Object.defineProperty(window, 'matchMedia', {
          configurable: true,
          value: originalMatchMedia,
        });
        await initI18n('en');
      }
    });

    it('dates a whole opened-by tree by its freshest member', () => {
      const DAY = 24 * HOUR;
      const chats = [
        makeItem({
          id: 'fresh-child',
          openedBySessionId: 'old-opener',
          openedByRowSessionId: 'old-opener',
          latestMessageAt: NOW,
        }),
        makeItem({ id: 'old-opener', latestMessageAt: NOW - 40 * DAY }),
        makeItem({
          id: 'old-child',
          openedBySessionId: 'old-opener',
          openedByRowSessionId: 'old-opener',
          latestMessageAt: NOW - 45 * DAY,
        }),
        makeItem({ id: 'old-plain', latestMessageAt: NOW - 40 * DAY }),
      ];
      // Bucket ids come from the same function, so the case holds in any time zone.
      expect(dateBucketIdFor(NOW - 40 * DAY, NOW)).not.toBe(dateBucketIdFor(NOW, NOW));
      expect(
        groupChats(chats, 'date', NOW).map(({ id, items: bucket }) => [
          id,
          bucket.map((chat) => chat.id),
        ])
      ).toEqual([
        [dateBucketIdFor(NOW, NOW), ['fresh-child', 'old-opener', 'old-child']],
        [dateBucketIdFor(NOW - 40 * DAY, NOW), ['old-plain']],
        ['status:settled', []],
      ]);
    });

    it('indents them under the opener and keeps the bucket named after its own project', async () => {
      await act(async () => {
        root.render(
          <Provider store={store}>
            <MobileChatList chats={items()} groupBy="project" />
          </Provider>
        );
      });
      const rowTitles = Array.from(
        container.querySelectorAll<HTMLElement>('.mobile-project-conversation-row')
      ).map((row) => row.textContent?.trim() ?? '');
      expect(rowTitles.slice(0, 3)).toEqual([
        expect.stringContaining('Session opener'),
        expect.stringContaining('Session remote-chat'),
        expect.stringContaining('Session repo-child'),
      ]);
      expect(container.textContent).toContain('Project One');
      expect(container.textContent).not.toContain('loro-dev/lody');
    });
  });

  it('marks read-only conversations and leaves them out of destructive swipe actions', async () => {
    await act(async () => {
      root.render(
        <Provider store={store}>
          <MobileChatListCard
            chats={[makeItem({ id: 'shared', readOnly: true })]}
            rowActions={{ onTogglePin: () => {}, onArchive: () => {} }}
          />
        </Provider>
      );
    });
    expect(container.querySelector('[aria-label="Team read-only"]')).not.toBeNull();
    expect(container.querySelector('[aria-label="Archive"]')).toBeNull();
    expect(container.querySelector('.mobile-project-conversation-row')?.textContent).toContain(
      'Session shared'
    );
  });
});

describe('mobile-conversation-row-pr', () => {
  /**
   * The mobile conversation row must surface PR status the same way the desktop
   * sidebar row does (`session-list-pr-badge.test.ts` covers that surface): the
   * shared `SessionPrIcon` at the row's right edge, carrying the PR-status tone
   * plus the CI verdict badge.
   */
  describe('mobile ConversationRow PR status', () => {
    let root: Root | undefined;
    let container: HTMLDivElement | undefined;

    beforeEach(async () => {
      await initI18n('en');
    });

    afterEach(() => {
      if (root) {
        flushSync(() => {
          root?.unmount();
        });
      }
      root = undefined;
      container?.remove();
      container = undefined;
      vi.restoreAllMocks();
    });

    function renderRow(conversation: MobileConversationItem, selected = false) {
      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);
      flushSync(() => {
        root?.render(createElement(ConversationRow, { conversation, selected }));
      });
      return container;
    }

    const readyPr: MobileConversationItem = {
      id: 'ready-session',
      title: 'Ready PR',
      kind: 'github',
      prNumber: 52,
      prStatus: 'open',
      prUrl: 'https://github.com/loro-dev/lody/pull/52',
      prCiState: 's',
      prReadiness: 'y',
      addedLines: 12,
      deletedLines: 4,
    };

    it('hides the pill on the open conversation, whose info bar owns merging', () => {
      const row = renderRow(readyPr, true);

      expect(row.querySelector('[data-session-mergeable-pill]')).toBeNull();
      // The diff does not come back either — the slot stays quiet on the active row.
      expect(row.querySelector('.text-github-addition')).toBeNull();
      expect(row.querySelector('[data-pr-ci-verdict]')).not.toBeNull();
    });

    it('drops a stale readiness record once the PR is merged or closed', () => {
      for (const prStatus of ['merged', 'closed'] as const) {
        const row = renderRow({ ...readyPr, id: `${prStatus}-session`, prStatus });
        expect(row.querySelector('[data-session-mergeable-pill]')).toBeNull();
        expect(row.textContent).toContain('+12');
        flushSync(() => root?.unmount());
        root = undefined;
        container?.remove();
        container = undefined;
      }
    });
  });
});
