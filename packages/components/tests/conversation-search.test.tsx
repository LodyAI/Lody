// @vitest-environment jsdom
import { act, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createStore, Provider } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionId } from '@lody/shared';
import type {
  ConversationSearchResult,
  ConversationSearchStatus,
} from '@lody/shared/native-workspace-meta-ipc';
import { conversationSearchJumpTargetAtom } from '../src/atoms';
import {
  CommandPaletteView,
  type ConversationSearchViewProps,
} from '../src/components/commands/command-palette-view';
import {
  useConversationSearch,
  type FlatConversationSearchHit,
} from '../src/components/commands/use-conversation-search';
import { useConversationSearchJump } from '../src/hooks/use-conversation-search-jump';
import type { ConversationView } from '../src/lib/conversation-view';

const searchMock = vi.fn<(...args: unknown[]) => Promise<ConversationSearchResult | null>>();
const cancelMock = vi.fn<(...args: unknown[]) => Promise<void>>();
const statusMock = vi.fn<(...args: unknown[]) => Promise<ConversationSearchStatus | null>>();
const workspaceAvailableMock = vi.fn<(workspaceId: string) => Promise<boolean>>();
let searchAvailable = true;

vi.mock('../src/lib/conversation-search-native', () => ({
  isConversationSearchAvailable: () => searchAvailable,
  checkWorkspaceConversationSearchAvailable: (workspaceId: string) =>
    workspaceAvailableMock(workspaceId),
  searchWorkspaceConversations: (...args: unknown[]) => searchMock(...args),
  cancelWorkspaceConversationSearch: (...args: unknown[]) => cancelMock(...args),
  getWorkspaceConversationSearchStatus: (...args: unknown[]) => statusMock(...args),
}));

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  workspaceAvailableMock.mockResolvedValue(true);
  if (typeof globalThis.ResizeObserver === 'undefined') {
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
  }
  if (!Element.prototype.scrollIntoView) {
    Element.prototype.scrollIntoView = () => {};
  }
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
  searchMock.mockReset();
  cancelMock.mockReset();
  statusMock.mockReset();
  workspaceAvailableMock.mockReset();
  searchAvailable = true;
});

function renderEl(el: ReactElement) {
  act(() => {
    root.render(el);
  });
}

const baseLabels = {
  placeholder: 'Search commands and chats...',
  empty: 'No results found.',
  navigate: 'Navigate',
  select: 'Select',
  close: 'Close',
};

const baseSearchLabels: ConversationSearchViewProps['labels'] = {
  sectionHeading: 'Messages',
  orderRecent: 'Recent',
  orderRelevant: 'Most relevant',
  sourceUser: 'User',
  sourceAssistant: 'AI',
  sourcePlan: 'Plan',
  matchCount: (count, capped) => (capped ? `${count}+ matches` : `${count} matches`),
  previousMatch: 'Previous match',
  nextMatch: 'Next match',
  searching: 'Searching...',
  coverage: (status) =>
    status.coveredSince != null
      ? `${status.indexedSessions} of ${status.totalReadableSessions} sessions indexed · since Nov 3`
      : `${status.indexedSessions} of ${status.totalReadableSessions} sessions indexed`,
  indexingNewContent: 'Indexing new content...',
  unsyncedSessions: (count) => `${count} not yet synced to this device`,
};

describe('CommandPaletteView conversation search', () => {
  it('renders grouped session hits, source badges, UTF-16 highlights, order toggle, coverage, and prev/next navigation', () => {
    const onOrderChange = vi.fn();
    const onSelectHit = vi.fn();
    const onStepPrev = vi.fn();
    const onStepNext = vi.fn();
    const onOpenChange = vi.fn();

    renderEl(
      <CommandPaletteView
        open
        onOpenChange={onOpenChange}
        query="rollback"
        onQueryChange={() => {}}
        results={[]}
        labels={baseLabels}
        conversationSearch={{
          enabled: true,
          isSearching: true,
          order: 'recent',
          onOrderChange,
          loading: false,
          status: {
            enabled: true,
            indexedSessions: 812,
            totalLocalSessions: 950,
            totalReadableSessions: 1000,
            unsyncedSessions: 50,
            pendingSessions: 2,
            coveredSince: Date.UTC(2026, 10, 3),
            building: true,
          },
          groups: [
            {
              sessionId: 'sess-1',
              title: 'Deploy pipeline',
              latestHitTimeLabel: '2m',
              hitCount: 50,
              hitCountCapped: true,
              hits: [
                {
                  messageId: 'm1',
                  source: 'user',
                  time: 2000,
                  score: 10,
                  snippet: { text: 'Need rollback plan now', highlights: [[5, 13]] },
                },
                {
                  messageId: 'm2',
                  source: 'plan',
                  time: 1000,
                  score: 8,
                  snippet: { text: 'Step 1: rollback db', highlights: [[8, 16]] },
                },
                {
                  messageId: 'm3',
                  source: 'assistant',
                  time: 500,
                  score: 5,
                  snippet: { text: 'Third hit should be hidden', highlights: [[0, 5]] },
                },
              ],
            },
          ],
          activeHit: { sessionId: 'sess-1', messageId: 'm1' },
          activeHitPosition: { current: 1, total: 2 },
          onSelectHit,
          onStepPrev,
          onStepNext,
          labels: baseSearchLabels,
        }}
      />
    );

    const text = document.body.textContent ?? '';
    expect(text).toContain('Deploy pipeline');
    expect(text).toContain('50+ matches');
    expect(text).toContain('User');
    expect(text).toContain('Plan');
    expect(text).not.toContain('Third hit should be hidden');

    // UTF-16 highlighted <mark> elements
    const marks = document.querySelectorAll('mark');
    expect(Array.from(marks).map((m) => m.textContent)).toEqual(['rollback', 'rollback']);

    // Coverage bar shows progress, indexing indicator, and unsynced count
    const coverage = document.querySelector('[data-testid="conversation-search-coverage"]');
    expect(coverage?.textContent).toContain('812 of 1000 sessions indexed');
    expect(coverage?.textContent).toContain('Indexing new content...');
    expect(coverage?.textContent).toContain('50 not yet synced to this device');

    // Toggle order to Most relevant
    const buttons = Array.from(document.querySelectorAll('button'));
    const relevantBtn = buttons.find((b) => b.textContent === 'Most relevant');
    expect(relevantBtn).toBeTruthy();
    act(() => relevantBtn!.click());
    expect(onOrderChange).toHaveBeenCalledWith('relevant');

    // Prev/Next match buttons
    const nextBtn = document.querySelector('button[aria-label="Next match"]') as HTMLButtonElement;
    const prevBtn = document.querySelector(
      'button[aria-label="Previous match"]'
    ) as HTMLButtonElement;
    act(() => nextBtn.click());
    expect(onStepNext).toHaveBeenCalledTimes(1);
    act(() => prevBtn.click());
    expect(onStepPrev).toHaveBeenCalledTimes(1);

    // Selecting a snippet navigates without closing the palette
    const secondSnippet = Array.from(document.querySelectorAll('[cmdk-item]')).find((el) =>
      el.textContent?.includes('Step 1:')
    ) as HTMLElement | undefined;
    expect(secondSnippet).toBeTruthy();
    act(() => secondSnippet!.click());
    expect(onSelectHit).toHaveBeenCalledWith('sess-1', 'm2', 1);
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
  });
});

describe('useConversationSearch', () => {
  it('debounces typing, cancels in-flight query on new input, ignores stale responses, and steps across sessions', async () => {
    vi.useFakeTimers();
    const status: ConversationSearchStatus = {
      enabled: true,
      indexedSessions: 2,
      totalLocalSessions: 2,
      totalReadableSessions: 2,
      unsyncedSessions: 0,
      pendingSessions: 0,
      coveredSince: null,
      building: false,
    };
    statusMock.mockResolvedValue(status);
    cancelMock.mockResolvedValue(undefined);

    let resolveFirst!: (val: ConversationSearchResult) => void;
    const firstPromise = new Promise<ConversationSearchResult>((r) => {
      resolveFirst = r;
    });
    searchMock.mockReturnValueOnce(firstPromise).mockResolvedValueOnce({
      groups: [
        {
          sessionId: 's1',
          latestHitTime: 2000,
          hitCount: 1,
          hitCountCapped: false,
          hits: [{ messageId: 'm1', source: 'user', time: 2000, score: 5 }],
        },
        {
          sessionId: 's2',
          latestHitTime: 1000,
          hitCount: 1,
          hitCountCapped: false,
          hits: [{ messageId: 'm2', source: 'assistant', time: 1000, score: 3 }],
        },
      ],
      status,
    });

    const navigated: FlatConversationSearchHit[] = [];
    let latest!: ReturnType<typeof useConversationSearch>;

    function Harness({ query }: { query: string }) {
      latest = useConversationSearch({
        open: true,
        workspaceId: 'ws-1',
        query,
        debounceMs: 100,
        onNavigateHit: (hit) => navigated.push(hit),
      });
      return null;
    }

    renderEl(<Harness query="fir" />);
    await act(async () => {
      vi.advanceTimersByTime(100);
    });
    expect(searchMock).toHaveBeenCalledTimes(1);
    const firstQueryId = (searchMock.mock.calls[0]?.[0] as { queryId: string }).queryId;

    // Typing a new query cancels the previous in-flight query
    renderEl(<Harness query="first" />);
    expect(cancelMock).toHaveBeenCalledWith('ws-1', firstQueryId);

    await act(async () => {
      vi.advanceTimersByTime(100);
      await Promise.resolve();
    });

    // Late resolution of the cancelled first query must be ignored
    await act(async () => {
      resolveFirst({
        groups: [
          {
            sessionId: 'stale',
            latestHitTime: 1,
            hitCount: 1,
            hitCountCapped: false,
            hits: [{ messageId: 'stale-m', source: 'user', time: 1, score: 1 }],
          },
        ],
        status,
      });
      await Promise.resolve();
    });

    expect(latest.groups.map((g) => g.sessionId)).toEqual(['s1', 's2']);

    // Cross-session Prev/Next stepping
    act(() => latest.stepNext());
    expect(navigated.at(-1)).toMatchObject({ sessionId: 's1', messageId: 'm1' });
    act(() => latest.stepNext());
    expect(navigated.at(-1)).toMatchObject({ sessionId: 's2', messageId: 'm2' });
    act(() => latest.stepPrev());
    expect(navigated.at(-1)).toMatchObject({ sessionId: 's1', messageId: 'm1' });
  });

  it('paginates with nextCursor via loadMore and hides search when workspace native engine is unavailable', async () => {
    vi.useFakeTimers();
    const status: ConversationSearchStatus = {
      enabled: true,
      indexedSessions: 2,
      totalLocalSessions: 2,
      totalReadableSessions: 2,
      unsyncedSessions: 0,
      pendingSessions: 0,
      coveredSince: null,
      building: false,
    };
    statusMock.mockResolvedValue(status);
    searchMock
      .mockResolvedValueOnce({
        groups: [
          {
            sessionId: 's1',
            latestHitTime: 2000,
            hitCount: 1,
            hitCountCapped: false,
            hits: [{ messageId: 'm1', source: 'user', time: 2000, score: 5 }],
          },
        ],
        nextCursor: 'cursor-page-2',
        status,
      })
      .mockResolvedValueOnce({
        groups: [
          {
            sessionId: 's2',
            latestHitTime: 1000,
            hitCount: 1,
            hitCountCapped: false,
            hits: [{ messageId: 'm2', source: 'assistant', time: 1000, score: 4 }],
          },
        ],
        status,
      });

    let latest!: ReturnType<typeof useConversationSearch>;
    function Harness({ workspaceId, query }: { workspaceId: string; query: string }) {
      latest = useConversationSearch({
        open: true,
        workspaceId,
        query,
        debounceMs: 50,
      });
      return null;
    }

    renderEl(<Harness workspaceId="ws-page" query="needle" />);
    await act(async () => {
      vi.advanceTimersByTime(60);
      await Promise.resolve();
    });
    expect(latest.groups.map((g) => g.sessionId)).toEqual(['s1']);
    expect(latest.hasMore).toBe(true);

    await act(async () => {
      latest.loadMore();
      await Promise.resolve();
    });
    expect(latest.groups.map((g) => g.sessionId)).toEqual(['s1', 's2']);
    expect(latest.hasMore).toBe(false);
    expect(searchMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ cursor: 'cursor-page-2', typing: false })
    );

    workspaceAvailableMock.mockResolvedValueOnce(false);
    renderEl(<Harness workspaceId="ws-legacy-fallback" query="needle" />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(latest.available).toBe(false);
  });

  it('auto-refreshes open results as indexing progresses, preserves active hit, throttles, and stops when idle', async () => {
    vi.useFakeTimers();
    const s1: ConversationSearchStatus = {
      enabled: true,
      indexedSessions: 1,
      totalLocalSessions: 3,
      totalReadableSessions: 3,
      unsyncedSessions: 0,
      pendingSessions: 2,
      coveredSince: null,
      building: true,
    };
    const s2: ConversationSearchStatus = {
      ...s1,
      indexedSessions: 2,
      pendingSessions: 1,
    };
    const sDone: ConversationSearchStatus = {
      ...s1,
      indexedSessions: 3,
      pendingSessions: 0,
      building: false,
    };

    statusMock
      .mockResolvedValueOnce(s1)
      .mockResolvedValueOnce(s1) // no progress -> no refresh
      .mockResolvedValueOnce(s2) // progressed -> refresh
      .mockResolvedValueOnce(sDone); // finished -> final refresh, then polling stops

    searchMock
      .mockResolvedValueOnce({
        groups: [
          {
            sessionId: 's1',
            latestHitTime: 1000,
            hitCount: 1,
            hitCountCapped: false,
            hits: [{ messageId: 'm1', source: 'user', time: 1000, score: 5 }],
          },
        ],
        status: s1,
      })
      .mockResolvedValueOnce({
        groups: [
          {
            sessionId: 's2',
            latestHitTime: 2000,
            hitCount: 1,
            hitCountCapped: false,
            hits: [{ messageId: 'm2', source: 'assistant', time: 2000, score: 6 }],
          },
          {
            sessionId: 's1',
            latestHitTime: 1000,
            hitCount: 1,
            hitCountCapped: false,
            hits: [{ messageId: 'm1', source: 'user', time: 1000, score: 5 }],
          },
        ],
        status: s2,
      })
      .mockResolvedValueOnce({
        groups: [
          {
            sessionId: 's3',
            latestHitTime: 3000,
            hitCount: 1,
            hitCountCapped: false,
            hits: [{ messageId: 'm3', source: 'user', time: 3000, score: 7 }],
          },
          {
            sessionId: 's2',
            latestHitTime: 2000,
            hitCount: 1,
            hitCountCapped: false,
            hits: [{ messageId: 'm2', source: 'assistant', time: 2000, score: 6 }],
          },
          {
            sessionId: 's1',
            latestHitTime: 1000,
            hitCount: 1,
            hitCountCapped: false,
            hits: [{ messageId: 'm1', source: 'user', time: 1000, score: 5 }],
          },
        ],
        status: sDone,
      });

    let latest!: ReturnType<typeof useConversationSearch>;
    function Harness({ open, query }: { open: boolean; query: string }) {
      latest = useConversationSearch({
        open,
        workspaceId: 'ws-live',
        query,
        debounceMs: 50,
      });
      return null;
    }

    renderEl(<Harness open query="needle" />);
    await act(async () => {
      vi.advanceTimersByTime(60);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(searchMock).toHaveBeenCalledTimes(1);
    expect(latest.groups.map((g) => g.sessionId)).toEqual(['s1']);

    // Select s1/m1 before new rows appear above it.
    act(() => latest.selectHit('s1', 'm1', 0));
    expect(latest.activeHit).toMatchObject({ sessionId: 's1', messageId: 'm1' });

    // Poll 1: status unchanged (still 1/3) -> must NOT re-query.
    await act(async () => {
      vi.advanceTimersByTime(2000);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(searchMock).toHaveBeenCalledTimes(1);

    // Poll 2: indexing advanced to 2/3 -> refreshes quietly (loading stays false) & preserves s1/m1.
    await act(async () => {
      vi.advanceTimersByTime(2000);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(searchMock).toHaveBeenCalledTimes(2);
    expect(searchMock).toHaveBeenLastCalledWith(expect.objectContaining({ typing: false }));
    expect(latest.loading).toBe(false);
    expect(latest.groups.map((g) => g.sessionId)).toEqual(['s2', 's1']);
    expect(latest.activeHit).toMatchObject({ sessionId: 's1', messageId: 'm1' });
    expect(latest.activeHitIndex).toBe(1);

    // Poll 3: indexing finishes (3/3, building: false) -> final refresh & keeps s1/m1 at index 2.
    await act(async () => {
      vi.advanceTimersByTime(2000);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(searchMock).toHaveBeenCalledTimes(3);
    expect(latest.groups.map((g) => g.sessionId)).toEqual(['s3', 's2', 's1']);
    expect(latest.activeHit).toMatchObject({ sessionId: 's1', messageId: 'm1' });
    expect(latest.activeHitIndex).toBe(2);

    // Idle after completion: zero further status or search requests.
    const statusCallsWhenDone = statusMock.mock.calls.length;
    await act(async () => {
      vi.advanceTimersByTime(10_000);
      await Promise.resolve();
    });
    expect(searchMock).toHaveBeenCalledTimes(3);
    expect(statusMock).toHaveBeenCalledTimes(statusCallsWhenDone);
  });

  it('sends no search requests when closed or query is empty while indexing', async () => {
    vi.useFakeTimers();
    const sBuilding: ConversationSearchStatus = {
      enabled: true,
      indexedSessions: 1,
      totalLocalSessions: 5,
      totalReadableSessions: 5,
      unsyncedSessions: 0,
      pendingSessions: 4,
      coveredSince: null,
      building: true,
    };
    const sNext: ConversationSearchStatus = {
      ...sBuilding,
      indexedSessions: 2,
      pendingSessions: 3,
    };
    statusMock.mockResolvedValueOnce(sBuilding).mockResolvedValueOnce(sNext);

    function Harness({ open, query }: { open: boolean; query: string }) {
      useConversationSearch({ open, workspaceId: 'ws-empty', query, debounceMs: 50 });
      return null;
    }

    renderEl(<Harness open query="   " />);
    await act(async () => {
      vi.advanceTimersByTime(5000);
      await Promise.resolve();
    });
    expect(searchMock).not.toHaveBeenCalled();

    renderEl(<Harness open={false} query="needle" />);
    await act(async () => {
      vi.advanceTimersByTime(5000);
      await Promise.resolve();
    });
    expect(searchMock).not.toHaveBeenCalled();
  });
});

describe('useConversationSearchJump', () => {
  it('acquires directory and ~30 messages before/after target, scrolls, and highlights target turn', async () => {
    vi.useFakeTimers();
    const store = createStore();
    store.set(conversationSearchJumpTargetAtom, {
      sessionId: 'sess-jump' as SessionId,
      messageId: 'turn-45',
      query: 'target',
      nonce: 1,
    });

    let directoryLoaded = false;
    const acquireDirectory = vi.fn(() => {
      directoryLoaded = true;
      return { ready: Promise.resolve(), release: vi.fn() };
    });
    const acquireRange = vi.fn(() => ({ ready: Promise.resolve(), release: vi.fn() }));
    const view = {
      sessionId: 'sess-jump' as SessionId,
      turnCount: 100,
      version: 1,
      structureVersion: 1,
      lastUpdateAt: null,
      ready: Promise.resolve(),
      index: () => undefined,
      indexOf: (id: string) => (directoryLoaded && id === 'turn-45' ? 45 : -1),
      readAll: async () => [],
      readMetadata: async () => [],
      turn: () => undefined,
      isHydrated: () => false,
      acquireDirectory,
      acquireRange,
      subscribe: () => () => {},
      dispose: () => {},
    } as unknown as ConversationView;

    const scrollToIndex = vi.fn();
    const revealContent = vi.fn();
    const messageEl = document.createElement('div');
    messageEl.setAttribute('data-conversation-turn-id', 'turn-45');
    messageEl.scrollIntoView = vi.fn();
    const msgRoot = document.createElement('div');
    msgRoot.appendChild(messageEl);

    const suppressStickyAutoScrollRef = { current: false };

    function JumpHarness() {
      useConversationSearchJump({
        sessionId: 'sess-jump' as SessionId,
        conversationView: view,
        chatStreamRef: { current: { scrollToIndex, revealContent } },
        messageAreaRef: { current: msgRoot },
        suppressStickyAutoScrollRef,
      });
      return null;
    }

    renderEl(
      <Provider store={store}>
        <JumpHarness />
      </Provider>
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(acquireDirectory).toHaveBeenCalledWith('turn-45');
    expect(acquireRange).toHaveBeenCalledWith(15, 76);
    expect(scrollToIndex).toHaveBeenCalledWith(45, false);

    await act(async () => {
      vi.advanceTimersByTime(100);
    });

    expect(revealContent).toHaveBeenCalledWith(messageEl, { smooth: false });
    expect(messageEl.scrollIntoView).not.toHaveBeenCalled();
    expect(messageEl.getAttribute('data-search-jump-highlighted')).toBe('true');

    await act(async () => {
      vi.advanceTimersByTime(2300);
    });
    expect(messageEl.getAttribute('data-search-jump-highlighted')).toBeNull();
    expect(store.get(conversationSearchJumpTargetAtom)).toBeNull();
  });

  it('retries scrollToIndex until virtualized turn mounts and clears target on unmount after reveal', async () => {
    vi.useFakeTimers();
    const store = createStore();
    store.set(conversationSearchJumpTargetAtom, {
      sessionId: 'sess-late' as SessionId,
      messageId: 'turn-120',
      query: 'late',
      nonce: 2,
    });

    const acquireRange = vi.fn(() => ({ ready: Promise.resolve(), release: vi.fn() }));
    const view = {
      sessionId: 'sess-late' as SessionId,
      turnCount: 200,
      version: 1,
      structureVersion: 1,
      lastUpdateAt: null,
      ready: Promise.resolve(),
      index: () => undefined,
      indexOf: (id: string) => (id === 'turn-120' ? 120 : -1),
      readAll: async () => [],
      readMetadata: async () => [],
      turn: () => undefined,
      isHydrated: () => false,
      acquireRange,
      subscribe: () => () => {},
      dispose: () => {},
    } as unknown as ConversationView;

    const msgRoot = document.createElement('div');
    const lateEl = document.createElement('div');
    lateEl.setAttribute('data-conversation-turn-id', 'turn-120');
    lateEl.scrollIntoView = vi.fn();

    let scrollCalls = 0;
    const revealContent = vi.fn();
    const scrollToIndex = vi.fn(() => {
      scrollCalls += 1;
      // Simulate virtualizer only mounting the row after the second scrollToIndex call
      // once useConversationVersion has committed hydrated rows.
      if (scrollCalls >= 2 && !msgRoot.contains(lateEl)) {
        msgRoot.appendChild(lateEl);
      }
    });

    function JumpHarness() {
      useConversationSearchJump({
        sessionId: 'sess-late' as SessionId,
        conversationView: view,
        chatStreamRef: { current: { scrollToIndex, revealContent } },
        messageAreaRef: { current: msgRoot },
        suppressStickyAutoScrollRef: { current: false },
      });
      return null;
    }

    renderEl(
      <Provider store={store}>
        <JumpHarness />
      </Provider>
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      vi.advanceTimersByTime(220);
    });

    expect(scrollToIndex).toHaveBeenCalledTimes(2);
    expect(revealContent).toHaveBeenCalledWith(lateEl, { smooth: false });
    expect(lateEl.scrollIntoView).not.toHaveBeenCalled();
    expect(lateEl.getAttribute('data-search-jump-highlighted')).toBe('true');

    // Navigating away before highlight ends still clears the consumed jump target.
    renderEl(
      <Provider store={store}>
        <div />
      </Provider>
    );
    expect(store.get(conversationSearchJumpTargetAtom)).toBeNull();
  });

  it('preserves active highlight across conversationView replacement on the same session and clears on expiry', async () => {
    vi.useFakeTimers();
    const store = createStore();
    store.set(conversationSearchJumpTargetAtom, {
      sessionId: 'sess-rerender' as SessionId,
      messageId: 'turn-10',
      query: 'needle',
      nonce: 3,
    });

    const makeView = () =>
      ({
        sessionId: 'sess-rerender' as SessionId,
        turnCount: 50,
        version: 1,
        structureVersion: 1,
        lastUpdateAt: null,
        ready: Promise.resolve(),
        index: () => undefined,
        indexOf: (id: string) => (id === 'turn-10' ? 10 : -1),
        readAll: async () => [],
        readMetadata: async () => [],
        turn: () => undefined,
        isHydrated: () => true,
        acquireRange: () => ({ ready: Promise.resolve(), release: vi.fn() }),
        subscribe: () => () => {},
        dispose: () => {},
      }) as unknown as ConversationView;

    const msgRoot = document.createElement('div');
    const targetEl = document.createElement('div');
    targetEl.setAttribute('data-conversation-turn-id', 'turn-10');
    msgRoot.appendChild(targetEl);

    const scrollToIndex = vi.fn();
    const revealContent = vi.fn();
    const chatStreamRef = { current: { scrollToIndex, revealContent } };
    const messageAreaRef = { current: msgRoot };
    const suppressStickyAutoScrollRef = { current: false };

    function JumpHarness({ view }: { view: ConversationView }) {
      useConversationSearchJump({
        sessionId: 'sess-rerender' as SessionId,
        conversationView: view,
        chatStreamRef,
        messageAreaRef,
        suppressStickyAutoScrollRef,
      });
      return null;
    }

    renderEl(
      <Provider store={store}>
        <JumpHarness view={makeView()} />
      </Provider>
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      vi.advanceTimersByTime(32);
    });
    expect(targetEl.getAttribute('data-search-jump-highlighted')).toBe('true');

    // Re-rendering with a new ConversationView instance on the same session must
    // not clear the active highlight prematurely or replay the jump.
    renderEl(
      <Provider store={store}>
        <JumpHarness view={makeView()} />
      </Provider>
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(targetEl.getAttribute('data-search-jump-highlighted')).toBe('true');
    expect(scrollToIndex).toHaveBeenCalledTimes(1);

    await act(async () => {
      vi.advanceTimersByTime(2250);
    });
    expect(targetEl.getAttribute('data-search-jump-highlighted')).toBeNull();
    expect(store.get(conversationSearchJumpTargetAtom)).toBeNull();
  });
});
