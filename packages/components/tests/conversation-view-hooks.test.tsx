import { createHistoryWriter } from '@lody/shared/history-writer';
// @vitest-environment jsdom
import { TestCloudPlatformProvider } from './test-platform';
import { openReaderView, flushReaderChanges, writeStoredField } from './conversation-view-fixtures';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LoroMap } from 'loro-crdt';
import { createLoroSessionData } from '@lody/shared/session-data';
import { resolveSessionAcpRuntimeConfig, resolveSessionConversationConfig } from '@lody/shared';
import {
  useConversationVersion,
  useConversationIndexRows,
  useConversationTail,
  useTurnRange,
} from '../src/hooks/use-conversation-view';
import { useIncrementalSearchBlocks } from '../src/hooks/use-incremental-search-blocks';
import { useRoostInSessionSearch } from '../src/hooks/use-roost-in-session-search';
import {
  getElectronIpcBridgeOverride,
  setElectronIpcBridgeOverride,
} from '../src/lib/electron-ipc-client';
import {
  createConversationSession,
  createConversationViewFromReader,
  collectConversationConfigSources,
  type ConversationView,
} from '../src/lib/conversation-view';
import { buildSessionSearchResults, type SessionSearchBlock } from '../src/lib/session-chat-search';
import {
  buildFixtureHistory,
  buildSessionDoc,
  createManualIdle,
  FIXTURE_SESSION_ID,
  reimport,
} from './conversation-view-fixtures';
import { useConversationStreamItems } from '../src/hooks/use-conversation-stream-items';
import {
  latestGoalFromFacts,
  latestProposedPlanFromFacts,
  permissionRequestsFromFacts,
  schedulingEntriesFromFacts,
  useSessionTurnFacts,
} from '../src/components/sessions/session-turn-facts';
import type {
  SessionDataChangeListener,
  SessionHistoryReader,
  SessionTurn,
  SessionTurnFactsSnapshot,
} from '@lody/shared/session-data';
import { useSessionMcpSelection } from '../src/hooks/use-session-mcp-selection';
import { FloatingPermissionRequest } from '../src/components/sessions/floating-permission-request';
import { initI18n } from '../src/i18n';
import {
  buildAcpSessionConfigCandidates,
  EMPTY_ACP_SESSION_USER_CONFIG_EDITS,
} from '../src/lib/acp-session-config-selection';

let root: Root;
let container: HTMLDivElement;
const views: ConversationView[] = [];
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  for (const view of views.splice(0)) view.dispose();
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
async function openView(rounds: number, maxHydrated = 4) {
  const doc = reimport(buildSessionDoc(buildFixtureHistory(rounds)));
  const idle = createManualIdle();
  const view = await openReaderView(doc, {
    sessionId: FIXTURE_SESSION_ID,
    maxHydrated,
    tailKeep: 2,
    scheduleIdle: idle.scheduleIdle,
    yieldToEventLoop: () => Promise.resolve(),
  });
  views.push(view);
  return { doc, view, idle };
}
const flush = async () => {
  await act(async () => {
    await vi.runAllTimersAsync();
  });
};

describe('conversation view React readers', () => {
  it.each(['surface', 'document'] as const)(
    'holds optional history work while %s is hidden and refreshes facts on return',
    async (hiddenBy) => {
      const doc = buildSessionDoc(buildFixtureHistory(30));
      const data = createLoroSessionData({ doc, sessionId: FIXTURE_SESSION_ID });
      const view = createConversationViewFromReader(data.history, {
        sessionId: FIXTURE_SESSION_ID,
        tailKeep: 2,
        maxHydrated: 4,
      });
      views.push(view);
      let facts!: ReturnType<typeof useSessionTurnFacts>;
      const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
      function Probe({ visible }: { visible: boolean }) {
        facts = useSessionTurnFacts(view, visible);
        const rows = useConversationIndexRows(view, {
          includeSummary: false,
          enabled: visible && document.visibilityState !== 'hidden',
        });
        return (
          <span data-rows={rows.length}>
            {facts.ordered.find((fact) => fact.id === 'a-0')?.fileDiff?.length ?? 0}
          </span>
        );
      }
      try {
        await act(async () => root.render(<Probe visible />));
        await flush();
        expect(facts.complete).toBe(true);
        expect(view.turn(view.indexOf('a-0'))).toBeUndefined();
        const retained = facts.ordered.find((fact) => fact.id === 'a-1');
        await act(async () => {
          if (hiddenBy === 'surface') root.render(<Probe visible={false} />);
          else {
            visibility.mockReturnValue('hidden');
            document.dispatchEvent(new Event('visibilitychange'));
          }
        });
        await act(async () => {
          await writeStoredField(data, 'a-0', 'fileDiff', {
            kind: 'set',
            value: [{ filePath: 'changed-while-away.ts', add: 1, del: 0 }],
          });
        });
        await flush();
        await act(async () => root.render(<Probe visible={hiddenBy !== 'surface'} />));
        expect(container.querySelector('span')?.getAttribute('data-rows')).toBe('60');
        expect(view.turn(view.indexOf('a-0'))).toBeUndefined();
        await act(async () => {
          if (hiddenBy === 'surface') root.render(<Probe visible />);
          else {
            visibility.mockReturnValue('visible');
            document.dispatchEvent(new Event('visibilitychange'));
          }
        });
        await flush();
        expect(facts.complete).toBe(true);
        expect(container.textContent).toBe('1');
        expect(facts.ordered.find((fact) => fact.id === 'a-1')).toBe(retained);
        await act(async () => root.render(<Probe visible={false} />));
        await act(async () => {
          data.writer.append({
            id: 'while-away',
            role: 'user',
            timestamp: 'synthetic',
            items: [{ type: 'text', text: 'Synthetic update while away' }],
          });
          doc.commit();
        });
        await flush();
        await act(async () => root.render(<Probe visible={false} />));
        expect(container.querySelector('span')?.getAttribute('data-rows')).toBe('60');
        await act(async () => root.render(<Probe visible />));
        await flush();
        expect(container.querySelector('span')?.getAttribute('data-rows')).toBe('61');
      } finally {
        visibility.mockRestore();
        await act(async () => root.render(null));
        view.dispose();
        data.dispose();
        doc.free();
      }
    }
  );
  it.each([false, true])(
    'shows a synced Core question while older history is blocked (existing tool: %s)',
    async (existingTool) => {
      await initI18n('en');
      const history = buildFixtureHistory(2);
      const active = history.at(-1)!;
      active.finished = false;
      delete active.endedAt;
      const source = buildSessionDoc(history);
      const peer = reimport(source);
      const idle = createManualIdle();
      const session = createConversationSession(source, {
        sessionId: FIXTURE_SESSION_ID,
        scheduleIdle: idle.scheduleIdle,
      });
      const data = createLoroSessionData({ sessionId: FIXTURE_SESSION_ID, doc: peer });
      let releaseOlder!: () => void;
      const olderGate = new Promise<void>((resolve) => {
        releaseOlder = resolve;
      });
      const view = createConversationViewFromReader(
        {
          ...data.history,
          readTurnForDisplay: async (id) => {
            if (id !== active.id) await olderGate;
            return data.history.readTurnForDisplay(id);
          },
        },
        {
          sessionId: FIXTURE_SESSION_ID,
          tailKeep: 1,
          hydrateChunkSize: 1,
          scheduleIdle: idle.scheduleIdle,
          yieldToEventLoop: () => Promise.resolve(),
        }
      );
      await flushReaderChanges();
      views.push(view);
      function QuestionSurface() {
        const tail = useConversationTail(view, { extendToLastUserTurn: true });
        const current = view.turn(view.turnCount - 1);
        const text = current?.items.filter((item) => item.type === 'text').at(-1);
        return (
          <>
            <output>{text?.type === 'text' ? text.text : ''}</output>
            <FloatingPermissionRequest
              sessionId={FIXTURE_SESSION_ID}
              sessionStatus={{ type: 'requestPermission' }}
              sessionHistory={
                tail.availableTurns as Parameters<
                  typeof FloatingPermissionRequest
                >[0]['sessionHistory']
              }
            />
          </>
        );
      }
      try {
        await act(async () => root.render(<QuestionSurface />));
        await flush();
        expect(container.textContent).not.toContain('Which storage should we use?');
        createHistoryWriter(source).updateEntry(active.id, (entry) => {
          entry.items.push({ type: 'text', text: 'Concurrent output is still arriving' });
          return entry;
        });
        source.commit();
        const result = await session.sessionData.commands.applyHistoryAction({
          kind: 'permission-request',
          requestId: 'question-request',
          request: {
            sessionId: 'acp-test',
            toolCall: { toolCallId: existingTool ? 'tc-1' : 'synthetic-question', kind: 'think' },
            options: [{ optionId: 'answer', name: 'Submit answers', kind: 'allow_once' }],
            _meta: {
              lody: {
                elicitation: {
                  version: 1,
                  questions: [
                    {
                      id: 'question_0',
                      header: 'Storage',
                      question: 'Which storage should we use?',
                      options: [{ label: 'SQLite' }, { label: 'Files' }],
                      multiSelect: false,
                    },
                  ],
                },
              },
            },
          },
        });
        expect(result.matched).toBe(true);
        await act(async () => {
          peer.import(source.export({ mode: 'update', from: peer.version() }));
          await flushReaderChanges();
        });
        await flush();
        expect(container.querySelector('output')?.textContent).toBe(
          'Concurrent output is still arriving'
        );
        expect(view.turn(0)).toBeUndefined();
        expect(view.turn(view.turnCount - 1)?.finished).toBe(false);
        expect(container.textContent).toContain('Which storage should we use?');
        expect(container.textContent).toContain('SQLite');
        expect(container.textContent).toContain('Files');
        // Resolving unrelated old bodies neither unlocks nor duplicates the form.
        await act(async () => {
          releaseOlder();
          await flushReaderChanges();
        });
        await flush();
        expect(view.turn(0)).toBeDefined();
        expect(container.textContent?.split('Which storage should we use?')).toHaveLength(2);
      } finally {
        releaseOlder();
        view.dispose();
        data.dispose();
        session.dispose();
      }
    }
  );

  it('renders requested history and selected turns without promoting other cached bodies', async () => {
    const { view } = await openView(150, 200);
    let stream!: ReturnType<typeof useConversationStreamItems>;
    function Probe() {
      stream = useConversationStreamItems(view, FIXTURE_SESSION_ID);
      return null;
    }
    await act(async () => root.render(<Probe />));
    await flush();
    const itemFor = (id: string) =>
      stream.items.find((item) =>
        item.type === 'message'
          ? item.message.id === id
          : item.type === 'placeholder' && item.row.id === id
      );
    await act(async () => stream.onVisibleTurnRangeChange({ from: 20, to: 28 }));
    await flush();
    expect(itemFor('a-10')?.type).toBe('message');
    const selected = view.acquireRange(21, 22);
    await selected.ready;
    await act(async () => {
      stream.onRetainedTurnIdsChange(new Set(['a-10']));
      stream.onVisibleTurnRangeChange({ from: 100, to: 108 });
    });
    await flush();
    expect(itemFor('a-10')?.type).toBe('message');
    expect(itemFor('a-50')?.type).toBe('message');
    expect(itemFor('a-149')?.type).toBe('message');
    expect(itemFor('a-11')?.type).toBe('placeholder');
    expect(view.isHydrated(23)).toBe(true);
    await act(async () => stream.onRetainedTurnIdsChange(new Set()));
    selected.release();
    await flush();
    expect(itemFor('a-10')?.type).toBe('placeholder');
  });

  it('loads a restored reading turn far from the tail before the first viewport report', async () => {
    const { view, idle } = await openView(150, 200);
    idle.runAll();
    let stream!: ReturnType<typeof useConversationStreamItems>;
    function Probe() {
      stream = useConversationStreamItems(view, FIXTURE_SESSION_ID, { initialFocusTurnId: 'a-40' });
      return null;
    }
    await act(async () => root.render(<Probe />));
    await flush();
    const itemFor = (id: string) =>
      stream.items.find((item) =>
        item.type === 'message'
          ? item.message.id === id
          : item.type === 'placeholder' && item.row.id === id
      );
    expect(stream.initialWindowReady).toBe(true);
    // The focus turn and its neighbours render as rows, not placeholders.
    expect(itemFor('a-40')?.type).toBe('message');
    expect(itemFor('a-45')?.type).toBe('message');
    expect(itemFor('a-5')?.type).not.toBe('message');
    // The first real report takes over from the focus (a round is a user and
    // an assistant turn, so round 100 sits at turn index 201).
    await act(async () => stream.onVisibleTurnRangeChange({ from: 200, to: 208 }));
    await flush();
    expect(itemFor('a-5')?.type).not.toBe('message');
    expect(itemFor('a-100')?.type).toBe('message');
  });

  it('keeps revealed content and its reading window while new turns land', async () => {
    const { doc, view } = await openView(150);
    const writer = createHistoryWriter(doc);
    let stream!: ReturnType<typeof useConversationStreamItems>;
    function Probe({ current }: { current: ConversationView }) {
      stream = useConversationStreamItems(current, FIXTURE_SESSION_ID);
      return (
        <span style={{ visibility: stream.initialWindowReady ? 'visible' : 'hidden' }}>
          Conversation
        </span>
      );
    }
    await act(async () => root.render(<Probe current={view} />));
    await act(async () => stream.onVisibleTurnRangeChange({ from: 20, to: 28 }));
    await flush();
    const acquire = view.acquireRange.bind(view);
    let releaseReady!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseReady = resolve;
    });
    vi.spyOn(view, 'acquireRange').mockImplementation((...args) => {
      const lease = acquire(...args);
      return { ...lease, ready: lease.ready.then(() => gate) };
    });
    for (let landed = 0; landed < 3; landed++) {
      await act(async () => {
        writer.append({ ...buildFixtureHistory(1)[0]!, id: `landed-${landed}` });
        await flushReaderChanges();
      });
      await act(async () => root.render(<Probe current={view} />));
      await flush();
      expect(view.indexOf(`landed-${landed}`)).toBe(view.turnCount - 1);
      expect(getComputedStyle(container.firstElementChild!).visibility).toBe('visible');
      expect(view.isHydrated(20)).toBe(true);
    }
    await act(async () => releaseReady());
  });

  it.each([false, true])(
    'requires a new source to load even with the same session id; previous ready=%s',
    async (firstReady) => {
      const { view: first } = await openView(30);
      const { view: second } = await openView(31);
      const releases: (() => void)[] = [];
      for (const view of [first, second]) {
        const acquire = view.acquireRange.bind(view);
        const gate = new Promise<void>((resolve) => {
          releases.push(resolve);
        });
        vi.spyOn(view, 'acquireRange').mockImplementation((...args) => {
          const lease = acquire(...args);
          return { ...lease, ready: lease.ready.then(() => gate) };
        });
      }
      function Probe({ view }: { view: ConversationView }) {
        const stream = useConversationStreamItems(view, FIXTURE_SESSION_ID);
        return <span>{String(stream.initialWindowReady)}</span>;
      }
      await act(async () => root.render(<Probe view={first} />));
      if (firstReady) {
        await act(async () => releases[0]!());
        expect(container.textContent).toBe('true');
      }
      await act(async () => root.render(<Probe view={second} />));
      await act(async () => {
        releases[0]!();
      });
      expect(container.textContent).toBe('false');
      await act(async () => {
        releases[1]!();
      });
      expect(container.textContent).toBe('true');
    }
  );

  it('rehydrates a mounted viewport after same-length replacement and releases it on unmount', async () => {
    const { doc, view, idle } = await openView(150);
    idle.runAll();
    const directory = view.acquireDirectory!();
    await act(async () => {
      await vi.runAllTimersAsync();
      await directory.ready;
    });
    function Probe() {
      useConversationVersion(view);
      useTurnRange(view, 20, 30);
      return <span>{view.turn(20)?.id ?? 'placeholder'}</span>;
    }
    await act(async () => root.render(<Probe />));
    await flush();
    expect(container.textContent).toBe('u-10');
    await act(async () => {
      const list = doc.getList('history');
      list.delete(20, 10);
      for (let i = 0; i < 10; i++) {
        const turn = list.insertContainer(20 + i, new LoroMap());
        turn.set('id', `replacement-${i}`);
        turn.set('role', 'assistant');
      }
      doc.commit();
      await flushReaderChanges();
      idle.runAll();
    });
    await flush();
    expect(container.textContent).toBe('replacement-0');
    for (let i = 20; i < 30; i++) expect(view.isHydrated(i)).toBe(true);
    act(() => root.render(null));
    directory.release();
    expect(
      Array.from({ length: view.turnCount }, (_, i) => view.isHydrated(i)).filter(Boolean).length
    ).toBeLessThanOrEqual(4);
  });

  it('keeps original hit positions across long-turn yields and discards a closed search', async () => {
    const { view } = await openView(1);
    const turn = {
      ...buildFixtureHistory(1)[1]!,
      items: Array.from({ length: 160 }, (_, i) => ({ type: 'text' as const, text: `step ${i}` })),
    };
    const long: ConversationView = {
      ...view,
      turnCount: 1,
      turn: () => turn,
      acquireRange: () => ({ ready: Promise.resolve(), release: () => undefined }),
    };
    let blocks: SessionSearchBlock[] = [];
    function Probe({ open }: { open: boolean }) {
      blocks = useIncrementalSearchBlocks(long, open);
      return null;
    }
    let resume!: () => void;
    const gate = new Promise<void>((resolve) => {
      resume = resolve;
    });
    let paused = false;
    let now = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => (now += 5));
    vi.stubGlobal('scheduler', {
      yield: () => {
        paused = true;
        return gate;
      },
    });
    try {
      await act(async () => root.render(<Probe open />));
      expect(paused).toBe(true);
      await act(async () => root.render(<Probe open={false} />));
      await act(async () => resume());
      expect(blocks).toEqual([]);
      await act(async () => root.render(<Probe open />));
      expect(blocks).toHaveLength(160);
      expect(blocks.at(-1)).toMatchObject({ messageIndex: 0, itemIndex: 159, text: 'step 159' });
    } finally {
      resume();
      clock.mockRestore();
    }
  });

  it('indexes bulk appends while search remains open and releases all history on close', async () => {
    const { doc, view, idle } = await openView(1);
    let blocks: SessionSearchBlock[] = [];
    function Probe({ open }: { open: boolean }) {
      blocks = useIncrementalSearchBlocks(view, open);
      return null;
    }
    await act(async () => root.render(<Probe open />));
    const peer = reimport(doc);
    const writer = createHistoryWriter(peer);
    for (const entry of buildFixtureHistory(51).slice(2)) writer.append(entry);
    await act(async () => {
      doc.import(peer.export({ mode: 'update', from: doc.version() }));
      idle.runAll();
    });
    await flush();
    expect(new Set(blocks.map((block) => block.messageId)).size).toBe(102);
    expect(blocks.some((block) => block.messageId === 'u-1')).toBe(true);
    await act(async () => root.render(<Probe open={false} />));
    expect(blocks).toEqual([]);
    expect(
      Array.from({ length: view.turnCount }, (_, i) => view.isHydrated(i)).filter(Boolean).length
    ).toBeLessThanOrEqual(4);
  });

  it('refreshes literal search text on streamed turn replacements and keeps settled blocks', async () => {
    const { doc, view } = await openView(1);
    let blocks: SessionSearchBlock[] = [];
    function Probe({ open = true }: { open?: boolean }) {
      blocks = useIncrementalSearchBlocks(view, open);
      return null;
    }
    await act(async () => root.render(<Probe />));
    const userBlock = blocks.find((block) => block.messageId === 'u-0');
    const writer = createHistoryWriter(doc);
    for (const source of ['QA_RESUMED', 'QA_RESUMED_OK —', '**QA_RESUMED_OK** —']) {
      await act(async () => {
        writer.updateEntry('a-0', (entry) => {
          entry.items = [{ type: 'text', text: source }];
          return entry;
        });
        doc.commit();
        await flushReaderChanges();
      });
      await flush();
      expect(blocks.find((block) => block.messageId === 'u-0')).toBe(userBlock);
      expect(buildSessionSearchResults(blocks, 'QA_RESUMED_OK')).toHaveLength(
        source === 'QA_RESUMED' ? 0 : 1
      );
      expect(buildSessionSearchResults(blocks, 'QARESUMEDOK')).toEqual([]);
    }
    await act(async () => root.render(<Probe open={false} />));
    expect(blocks).toEqual([]);
    await act(async () => root.render(<Probe />));
    expect(buildSessionSearchResults(blocks, 'QA_RESUMED_OK')).toHaveLength(1);
  });

  it('acquires only loaded positions when opening search on a paged view', async () => {
    const { view } = await openView(5);
    const loadedFrom = 6;
    const acquired: Array<[number, number]> = [];
    const pagedView: ConversationView = {
      ...view,
      get turnCount() {
        return view.turnCount;
      },
      get loadedFrom() {
        return loadedFrom;
      },
      get hasMoreOlder() {
        return true;
      },
      acquireDirectory: () => ({ ready: Promise.resolve(), release: () => undefined }),
      acquireRange: (from, to) => {
        acquired.push([from, to]);
        return view.acquireRange(from, to);
      },
    };
    let blocks: SessionSearchBlock[] = [];
    function Probe() {
      blocks = useIncrementalSearchBlocks(pagedView, true);
      return null;
    }
    await act(async () => root.render(<Probe />));
    await flush();
    expect(acquired).toEqual([[loadedFrom, view.turnCount]]);
    expect(blocks.every((block) => block.messageIndex >= loadedFrom)).toBe(true);
    await act(async () => root.render(null));
  });

  it('acquires only newly prepended ranges on structure updates without releasing existing leases', async () => {
    const makeTurn = (id: string, text: string): SessionHistory => ({
      id,
      role: 'user',
      timestamp: '2026-12-10T00:00:00.000Z',
      items: [{ type: 'text', text }],
    });
    const initialTurns = [makeTurn('t-3', 'newest message'), makeTurn('t-4', 'tail reply')];
    const allTurns = [
      makeTurn('t-1', 'older match'),
      makeTurn('t-2', 'older reply'),
      ...initialTurns,
    ];
    let currentTurns = initialTurns;
    let listeners = new Set<(change: { kind: 'structure'; from: number; to: number }) => void>();
    const acquired: Array<{ ids: string[]; released: boolean }> = [];
    const mockView: ConversationView = {
      sessionId: 'sess-no-churn' as never,
      get turnCount() {
        return currentTurns.length;
      },
      version: 1,
      structureVersion: 1,
      lastUpdateAt: null,
      ready: Promise.resolve(),
      index: (i) => {
        const t = currentTurns[i];
        return t ? { id: t.id, role: t.role, itemCount: 1 } : undefined;
      },
      indexOf: (id) => currentTurns.findIndex((t) => t.id === id),
      readAll: async () => currentTurns,
      readMetadata: async () => [],
      turn: (i) => currentTurns[i],
      isHydrated: () => true,
      acquireDirectory: () => ({ ready: Promise.resolve(), release: () => undefined }),
      acquireRange: (from, to) => {
        const record = {
          ids: currentTurns.slice(from, to).map((t) => t.id),
          released: false,
        };
        acquired.push(record);
        return {
          ready: Promise.resolve(),
          release: () => {
            record.released = true;
          },
        };
      },
      subscribe: (listener) => {
        listeners.add(listener as never);
        return () => listeners.delete(listener as never);
      },
      dispose: () => undefined,
    };

    function Probe() {
      useIncrementalSearchBlocks(mockView, true);
      return null;
    }
    await act(async () => root.render(<Probe />));
    await flush();
    expect(acquired).toEqual([{ ids: ['t-3', 't-4'], released: false }]);

    // Prepend two older turns: only ['t-1', 't-2'] is acquired and the first lease stays alive.
    currentTurns = allTurns;
    await act(async () => {
      for (const listener of listeners) listener({ kind: 'structure', from: 0, to: 4 });
    });
    await flush();
    expect(acquired).toEqual([
      { ids: ['t-3', 't-4'], released: false },
      { ids: ['t-1', 't-2'], released: false },
    ]);

    // Unmount releases both leases.
    await act(async () => root.render(null));
    expect(acquired.every((entry) => entry.released)).toBe(true);
  });
});

describe('useRoostInSessionSearch', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.useRealTimers();
  });

  it('stays searching while indexing, then returns exact chronological verified matches with tail merge', async () => {
    vi.useFakeTimers();
    const prev = getElectronIpcBridgeOverride();
    let callCount = 0;
    setElectronIpcBridgeOverride({
      nativeWorkspaceMeta: true,
      invoke: async (channel) => {
        if (channel !== 'nativeWorkspaceMeta.searchSessionMessages') return null;
        callCount += 1;
        if (callCount === 1) {
          return { status: 'indexing', matches: [], truncated: false };
        }
        return {
          status: 'ready',
          matches: [
            { messageId: 'm-1', timeMs: 1_000 },
            // False positive from NFKC/fast2s folding — UI exact matcher must exclude it.
            { messageId: 'm-false-pos', timeMs: 2_000 },
            { messageId: 'm-3', timeMs: 3_000 },
          ],
          truncated: false,
        };
      },
    });

    const makeAssistantTurn = (id: string, text: string): SessionHistory => ({
      id,
      role: 'assistant',
      timestamp: '2026-12-10T00:00:00.000Z',
      items: [{ type: 'text', text }],
    });
    const tailTurn = makeAssistantTurn('m-tail', 'Tail unsynced NEEDLE 中文');
    const fetchedMap = new Map<string, SessionHistory>([
      ['m-1', makeAssistantTurn('m-1', 'Earliest needle 中文')],
      ['m-false-pos', makeAssistantTurn('m-false-pos', '繁體字 only no needle here')],
      ['m-3', makeAssistantTurn('m-3', 'Middle **needle** 中文')],
    ]);
    const readTurnsById = vi.fn(async (ids: readonly string[]) => {
      const out = new Map<string, SessionHistory>();
      for (const id of ids) {
        const hit = fetchedMap.get(id);
        if (hit) out.set(id, hit);
      }
      return out;
    });
    const mockView: ConversationView = {
      sessionId: 's-roost' as never,
      turnCount: 1,
      version: 1,
      structureVersion: 1,
      lastUpdateAt: null,
      ready: Promise.resolve(),
      index: (i) => (i === 0 ? { id: tailTurn.id, role: tailTurn.role, itemCount: 1 } : undefined),
      indexOf: (id) => (id === tailTurn.id ? 0 : -1),
      readAll: async () => [tailTurn],
      readMetadata: async () => [],
      turn: (i) => (i === 0 ? tailTurn : undefined),
      isHydrated: () => true,
      readTurnsById,
      acquireRange: () => ({ ready: Promise.resolve(), release: () => undefined }),
      subscribe: () => () => undefined,
      dispose: () => undefined,
    };

    let latest: ReturnType<typeof useRoostInSessionSearch> | undefined;
    function Harness() {
      latest = useRoostInSessionSearch({
        enabled: true,
        isSearchOpen: true,
        workspaceId: 'ws-1',
        sessionId: 's-roost',
        view: mockView,
        normalizedQuery: 'needle',
      });
      return null;
    }

    try {
      await act(async () => root.render(<Harness />));
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(latest?.isSearching).toBe(true);
      expect(latest?.fallbackToFullScan).toBe(false);

      await act(async () => {
        vi.advanceTimersByTime(300);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(latest?.isSearching).toBe(false);
      expect(latest?.fallbackToFullScan).toBe(false);
      expect(readTurnsById).toHaveBeenCalledWith(['m-1', 'm-false-pos', 'm-3']);
      expect(latest?.blocks.map((b) => b.messageId)).toEqual([
        'm-1',
        'm-false-pos',
        'm-3',
        'm-tail',
      ]);
      // Exact UI markdown stripping turned "**needle**" into "needle" for m-3.
      expect(latest?.blocks.find((b) => b.messageId === 'm-3')?.text).toBe('Middle needle 中文');
    } finally {
      setElectronIpcBridgeOverride(prev);
    }
  });

  it('retries transient busy errors from readTurnsById instead of falling back to full scan', async () => {
    vi.useFakeTimers();
    const prev = getElectronIpcBridgeOverride();
    setElectronIpcBridgeOverride({
      nativeWorkspaceMeta: true,
      invoke: async (channel) => {
        if (channel !== 'nativeWorkspaceMeta.searchSessionMessages') return null;
        return {
          status: 'ready',
          matches: [{ messageId: 'm-1', timeMs: 1_000 }],
          truncated: false,
        };
      },
    });
    const turn: SessionHistory = {
      id: 'm-1',
      role: 'user',
      timestamp: '2026-12-10T00:00:00.000Z',
      items: [{ type: 'text', text: 'Earliest needle' }],
    };
    let readAttempts = 0;
    const readTurnsById = vi.fn(async () => {
      readAttempts += 1;
      if (readAttempts === 1) {
        throw Object.assign(new Error('busy'), { code: -32001 });
      }
      return new Map<string, SessionHistory>([['m-1', turn]]);
    });
    const mockView: ConversationView = {
      sessionId: 's-roost' as never,
      turnCount: 0,
      version: 1,
      structureVersion: 1,
      lastUpdateAt: null,
      ready: Promise.resolve(),
      index: () => undefined,
      indexOf: () => -1,
      readAll: async () => [],
      readMetadata: async () => [],
      turn: () => undefined,
      isHydrated: () => false,
      readTurnsById,
      acquireRange: () => ({ ready: Promise.resolve(), release: () => undefined }),
      subscribe: () => () => undefined,
      dispose: () => undefined,
    };

    let latest: ReturnType<typeof useRoostInSessionSearch> | undefined;
    function Harness() {
      latest = useRoostInSessionSearch({
        enabled: true,
        isSearchOpen: true,
        workspaceId: 'ws-1',
        sessionId: 's-roost',
        view: mockView,
        normalizedQuery: 'needle',
      });
      return null;
    }

    try {
      await act(async () => root.render(<Harness />));
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(readAttempts).toBe(1);
      expect(latest?.isSearching).toBe(true);
      expect(latest?.fallbackToFullScan).toBe(false);

      await act(async () => {
        vi.advanceTimersByTime(150);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(readAttempts).toBe(2);
      expect(latest?.isSearching).toBe(false);
      expect(latest?.fallbackToFullScan).toBe(false);
      expect(latest?.blocks.map((b) => b.messageId)).toEqual(['m-1']);
    } finally {
      setElectronIpcBridgeOverride(prev);
    }
  });

  it('falls back to incremental scan when backend reports disabled', async () => {
    const prev = getElectronIpcBridgeOverride();
    setElectronIpcBridgeOverride({
      nativeWorkspaceMeta: true,
      invoke: async () => ({ status: 'disabled', matches: [], truncated: false }),
    });
    const mockView: ConversationView = {
      sessionId: 's-roost' as never,
      turnCount: 0,
      version: 1,
      structureVersion: 1,
      lastUpdateAt: null,
      ready: Promise.resolve(),
      index: () => undefined,
      indexOf: () => -1,
      readAll: async () => [],
      readMetadata: async () => [],
      turn: () => undefined,
      isHydrated: () => false,
      readTurnsById: async () => new Map(),
      acquireRange: () => ({ ready: Promise.resolve(), release: () => undefined }),
      subscribe: () => () => undefined,
      dispose: () => undefined,
    };
    let latest: ReturnType<typeof useRoostInSessionSearch> | undefined;
    function Harness() {
      latest = useRoostInSessionSearch({
        enabled: true,
        isSearchOpen: true,
        workspaceId: 'ws-1',
        sessionId: 's-roost',
        view: mockView,
        normalizedQuery: 'needle',
      });
      return null;
    }
    try {
      await act(async () => root.render(<Harness />));
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(latest?.fallbackToFullScan).toBe(true);
      expect(latest?.isSearching).toBe(false);
    } finally {
      setElectronIpcBridgeOverride(prev);
    }
  });

  it('shows existing hits and stays searching on stale status until ready catches up', async () => {
    vi.useFakeTimers();
    const prev = getElectronIpcBridgeOverride();
    let calls = 0;
    setElectronIpcBridgeOverride({
      nativeWorkspaceMeta: true,
      invoke: async () => {
        calls += 1;
        if (calls === 1) {
          return {
            status: 'stale',
            matches: [{ messageId: 'm-old', timeMs: 1_000 }],
            truncated: false,
          };
        }
        return {
          status: 'ready',
          matches: [
            { messageId: 'm-old', timeMs: 1_000 },
            { messageId: 'm-new', timeMs: 2_000 },
          ],
          truncated: false,
        };
      },
    });
    const turns = new Map<string, SessionHistory>([
      [
        'm-old',
        { id: 'm-old', role: 'user', timestamp: '', items: [{ type: 'text', text: 'old needle' }] },
      ],
      [
        'm-new',
        { id: 'm-new', role: 'user', timestamp: '', items: [{ type: 'text', text: 'new needle' }] },
      ],
    ]);
    const mockView: ConversationView = {
      sessionId: 's-roost' as never,
      turnCount: 0,
      version: 1,
      structureVersion: 1,
      lastUpdateAt: null,
      ready: Promise.resolve(),
      index: () => undefined,
      indexOf: () => -1,
      readAll: async () => [],
      readMetadata: async () => [],
      turn: () => undefined,
      isHydrated: () => false,
      readTurnsById: async (ids) => {
        const out = new Map<string, SessionHistory>();
        for (const id of ids) {
          const hit = turns.get(id);
          if (hit) out.set(id, hit);
        }
        return out;
      },
      acquireRange: () => ({ ready: Promise.resolve(), release: () => undefined }),
      subscribe: () => () => undefined,
      dispose: () => undefined,
    };
    let latest: ReturnType<typeof useRoostInSessionSearch> | undefined;
    function Harness() {
      latest = useRoostInSessionSearch({
        enabled: true,
        isSearchOpen: true,
        workspaceId: 'ws-1',
        sessionId: 's-roost',
        view: mockView,
        normalizedQuery: 'needle',
      });
      return null;
    }
    try {
      await act(async () => root.render(<Harness />));
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(latest?.isSearching).toBe(true);
      expect(latest?.fallbackToFullScan).toBe(false);
      expect(latest?.blocks.map((b) => b.messageId)).toEqual(['m-old']);

      await act(async () => {
        vi.advanceTimersByTime(300);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(latest?.isSearching).toBe(false);
      expect(latest?.fallbackToFullScan).toBe(false);
      expect(latest?.blocks.map((b) => b.messageId)).toEqual(['m-old', 'm-new']);
    } finally {
      setElectronIpcBridgeOverride(prev);
    }
  });

  it('falls back to full scan when backend reports truncated results', async () => {
    const prev = getElectronIpcBridgeOverride();
    setElectronIpcBridgeOverride({
      nativeWorkspaceMeta: true,
      invoke: async () => ({
        status: 'ready',
        matches: [{ messageId: 'm-1', timeMs: 1_000 }],
        truncated: true,
      }),
    });
    const mockView: ConversationView = {
      sessionId: 's-roost' as never,
      turnCount: 0,
      version: 1,
      structureVersion: 1,
      lastUpdateAt: null,
      ready: Promise.resolve(),
      index: () => undefined,
      indexOf: () => -1,
      readAll: async () => [],
      readMetadata: async () => [],
      turn: () => undefined,
      isHydrated: () => false,
      readTurnsById: async () => new Map(),
      acquireRange: () => ({ ready: Promise.resolve(), release: () => undefined }),
      subscribe: () => () => undefined,
      dispose: () => undefined,
    };
    let latest: ReturnType<typeof useRoostInSessionSearch> | undefined;
    function Harness() {
      latest = useRoostInSessionSearch({
        enabled: true,
        isSearchOpen: true,
        workspaceId: 'ws-1',
        sessionId: 's-roost',
        view: mockView,
        normalizedQuery: 'common',
      });
      return null;
    }
    try {
      await act(async () => root.render(<Harness />));
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(latest?.fallbackToFullScan).toBe(true);
      expect(latest?.isSearching).toBe(false);
    } finally {
      setElectronIpcBridgeOverride(prev);
    }
  });

  it('updates live on streaming content changes and rechecks backend on structure appends', async () => {
    vi.useFakeTimers();
    const prev = getElectronIpcBridgeOverride();
    let backendCalls = 0;
    setElectronIpcBridgeOverride({
      nativeWorkspaceMeta: true,
      invoke: async () => {
        backendCalls += 1;
        return {
          status: 'ready',
          matches: [],
          truncated: false,
        };
      },
    });
    const listeners = new Set<Parameters<ConversationView['subscribe']>[0]>();
    let tailTurns: SessionHistory[] = [
      { id: 't-1', role: 'assistant', timestamp: '', items: [{ type: 'text', text: 'initial' }] },
    ];
    const mockView: ConversationView = {
      sessionId: 's-roost' as never,
      get turnCount() {
        return tailTurns.length;
      },
      version: 1,
      structureVersion: 1,
      lastUpdateAt: null,
      ready: Promise.resolve(),
      index: (i) => (tailTurns[i] ? { id: tailTurns[i]!.id, role: tailTurns[i]!.role } : undefined),
      indexOf: (id) => tailTurns.findIndex((t) => t.id === id),
      readAll: async () => tailTurns,
      readMetadata: async () => [],
      turn: (i) => tailTurns[i],
      isHydrated: () => true,
      readTurnsById: async () => new Map(),
      acquireRange: () => ({ ready: Promise.resolve(), release: () => undefined }),
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      dispose: () => undefined,
    };
    let latest: ReturnType<typeof useRoostInSessionSearch> | undefined;
    function Harness() {
      latest = useRoostInSessionSearch({
        enabled: true,
        isSearchOpen: true,
        workspaceId: 'ws-1',
        sessionId: 's-roost',
        view: mockView,
        normalizedQuery: 'streamed',
      });
      return null;
    }
    try {
      await act(async () => root.render(<Harness />));
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(backendCalls).toBe(1);
      expect(latest?.blocks.map((b) => b.text)).toEqual(['initial']);

      // Streaming content update reaches blocks live with zero extra backend calls.
      tailTurns = [
        {
          id: 't-1',
          role: 'assistant',
          timestamp: '',
          items: [{ type: 'text', text: 'streamed needle arrived' }],
        },
      ];
      await act(async () => {
        for (const l of listeners) l({ kind: 'content', id: 't-1' } as never);
        vi.advanceTimersByTime(32);
        await Promise.resolve();
      });
      expect(latest?.blocks.map((b) => b.text)).toEqual(['streamed needle arrived']);
      expect(backendCalls).toBe(1);

      // Structure change schedules a debounced backend recheck.
      tailTurns = [
        ...tailTurns,
        { id: 't-2', role: 'user', timestamp: '', items: [{ type: 'text', text: 'follow up' }] },
      ];
      await act(async () => {
        for (const l of listeners) l({ kind: 'structure', from: 0, to: tailTurns.length });
        vi.advanceTimersByTime(300);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(backendCalls).toBe(2);
      expect(latest?.blocks.map((b) => b.messageId)).toEqual(['t-1', 't-2']);
    } finally {
      setElectronIpcBridgeOverride(prev);
    }
  });

  it('falls back to full scan after bounded retries when indexing never finishes', async () => {
    vi.useFakeTimers();
    const prev = getElectronIpcBridgeOverride();
    let calls = 0;
    setElectronIpcBridgeOverride({
      nativeWorkspaceMeta: true,
      invoke: async () => {
        calls += 1;
        return { status: 'indexing', matches: [], truncated: false };
      },
    });
    const mockView: ConversationView = {
      sessionId: 's-roost' as never,
      turnCount: 0,
      version: 1,
      structureVersion: 1,
      lastUpdateAt: null,
      ready: Promise.resolve(),
      index: () => undefined,
      indexOf: () => -1,
      readAll: async () => [],
      readMetadata: async () => [],
      turn: () => undefined,
      isHydrated: () => false,
      readTurnsById: async () => new Map(),
      acquireRange: () => ({ ready: Promise.resolve(), release: () => undefined }),
      subscribe: () => () => undefined,
      dispose: () => undefined,
    };
    let latest: ReturnType<typeof useRoostInSessionSearch> | undefined;
    function Harness() {
      latest = useRoostInSessionSearch({
        enabled: true,
        isSearchOpen: true,
        workspaceId: 'ws-1',
        sessionId: 's-roost',
        view: mockView,
        normalizedQuery: 'needle',
      });
      return null;
    }
    try {
      await act(async () => root.render(<Harness />));
      for (let step = 0; step < 15; step += 1) {
        await act(async () => {
          vi.advanceTimersByTime(2_100);
          await Promise.resolve();
          await Promise.resolve();
        });
      }
      expect(calls).toBe(13);
      expect(latest?.fallbackToFullScan).toBe(true);
      expect(latest?.isSearching).toBe(false);
    } finally {
      setElectronIpcBridgeOverride(prev);
    }
  });

  it('keeps using the index and clears Searching during a 60s streaming reply while cursors advance', async () => {
    vi.useFakeTimers();
    const prev = getElectronIpcBridgeOverride();
    let calls = 0;
    let indexed = 10_000;
    let target = 10_001;
    setElectronIpcBridgeOverride({
      nativeWorkspaceMeta: true,
      invoke: async () => {
        calls += 1;
        const res = {
          status: 'stale' as const,
          matches: [{ messageId: 'm-old', timeMs: 1_000 }],
          truncated: false,
          indexedCursor: indexed,
          supplementalCursor: indexed,
          targetCursor: target,
        };
        // Simulate index continuously advancing while a long streaming reply pushes target ahead.
        indexed += 1;
        target += 1;
        return res;
      },
    });
    const readTurnsById = vi.fn(
      async () =>
        new Map<string, SessionHistory>([
          [
            'm-old',
            {
              id: 'm-old',
              role: 'user',
              timestamp: '',
              items: [{ type: 'text', text: 'old needle' }],
            },
          ],
        ])
    );
    const mockView: ConversationView = {
      sessionId: 's-roost' as never,
      turnCount: 0,
      version: 1,
      structureVersion: 1,
      lastUpdateAt: null,
      ready: Promise.resolve(),
      index: () => undefined,
      indexOf: () => -1,
      readAll: async () => [],
      readMetadata: async () => [],
      turn: () => undefined,
      isHydrated: () => false,
      readTurnsById,
      acquireRange: () => ({ ready: Promise.resolve(), release: () => undefined }),
      subscribe: () => () => undefined,
      dispose: () => undefined,
    };
    let latest: ReturnType<typeof useRoostInSessionSearch> | undefined;
    function Harness() {
      latest = useRoostInSessionSearch({
        enabled: true,
        isSearchOpen: true,
        workspaceId: 'ws-1',
        sessionId: 's-roost',
        view: mockView,
        normalizedQuery: 'needle',
      });
      return null;
    }
    try {
      await act(async () => root.render(<Harness />));
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(latest?.blocks.map((b) => b.messageId)).toEqual(['m-old']);
      expect(latest?.isSearching).toBe(true);
      expect(latest?.fallbackToFullScan).toBe(false);

      // Poll 30+ times (well past MAX_INDEX_RETRY_ATTEMPTS = 12): index advances each time.
      for (let step = 0; step < 30; step += 1) {
        await act(async () => {
          vi.advanceTimersByTime(300);
          await Promise.resolve();
          await Promise.resolve();
        });
      }
      expect(calls).toBeGreaterThan(25);
      expect(latest?.fallbackToFullScan).toBe(false);
      expect(latest?.isSearching).toBe(false);
      expect(latest?.blocks.map((b) => b.messageId)).toEqual(['m-old']);
      // Old cached message is fetched only once across all streaming polls.
      expect(readTurnsById).toHaveBeenCalledTimes(1);
    } finally {
      setElectronIpcBridgeOverride(prev);
    }
  });

  it('evicts cached unhydrated ids removed or edited out after recheck', async () => {
    vi.useFakeTimers();
    const prev = getElectronIpcBridgeOverride();
    let call = 0;
    setElectronIpcBridgeOverride({
      nativeWorkspaceMeta: true,
      invoke: async () => {
        call += 1;
        if (call === 1) {
          return {
            status: 'ready',
            matches: [
              { messageId: 'm-1', timeMs: 1_000 },
              { messageId: 'm-2', timeMs: 2_000 },
            ],
            truncated: false,
            indexedCursor: 10,
            supplementalCursor: 10,
            targetCursor: 10,
          };
        }
        if (call === 2) {
          // m-1 was recalled/edited so it is no longer returned by backend.
          return {
            status: 'ready',
            matches: [{ messageId: 'm-2', timeMs: 2_000 }],
            truncated: false,
            indexedCursor: 11,
            supplementalCursor: 11,
            targetCursor: 11,
          };
        }
        // Even a stale response with empty matches must clear previously cached ids.
        return {
          status: 'stale',
          matches: [],
          truncated: false,
          indexedCursor: 12,
          supplementalCursor: 12,
          targetCursor: 13,
        };
      },
    });
    const listeners = new Set<Parameters<ConversationView['subscribe']>[0]>();
    const turns = new Map<string, SessionHistory>([
      [
        'm-1',
        { id: 'm-1', role: 'user', timestamp: '', items: [{ type: 'text', text: 'first needle' }] },
      ],
      [
        'm-2',
        {
          id: 'm-2',
          role: 'user',
          timestamp: '',
          items: [{ type: 'text', text: 'second needle' }],
        },
      ],
    ]);
    const mockView: ConversationView = {
      sessionId: 's-roost' as never,
      turnCount: 0,
      version: 1,
      structureVersion: 1,
      lastUpdateAt: null,
      ready: Promise.resolve(),
      index: () => undefined,
      indexOf: () => -1,
      readAll: async () => [],
      readMetadata: async () => [],
      turn: () => undefined,
      isHydrated: () => false,
      readTurnsById: async (ids) => {
        const out = new Map<string, SessionHistory>();
        for (const id of ids) {
          const hit = turns.get(id);
          if (hit) out.set(id, hit);
        }
        return out;
      },
      acquireRange: () => ({ ready: Promise.resolve(), release: () => undefined }),
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      dispose: () => undefined,
    };
    let latest: ReturnType<typeof useRoostInSessionSearch> | undefined;
    function Harness() {
      latest = useRoostInSessionSearch({
        enabled: true,
        isSearchOpen: true,
        workspaceId: 'ws-1',
        sessionId: 's-roost',
        view: mockView,
        normalizedQuery: 'needle',
      });
      return null;
    }
    try {
      await act(async () => root.render(<Harness />));
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(latest?.blocks.map((b) => b.messageId)).toEqual(['m-1', 'm-2']);

      await act(async () => {
        for (const l of listeners) l({ kind: 'structure', from: 0, to: 1 });
        vi.advanceTimersByTime(300);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(latest?.blocks.map((b) => b.messageId)).toEqual(['m-2']);

      await act(async () => {
        for (const l of listeners) l({ kind: 'structure', from: 0, to: 1 });
        vi.advanceTimersByTime(300);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(latest?.blocks.map((b) => b.messageId)).toEqual([]);
    } finally {
      setElectronIpcBridgeOverride(prev);
    }
  });
});

vi.mock('../src/hooks/use-workspace-catalog', () => {
  const getSnapshot = () => ({
    servers: CATALOG,
    roles: [],
    projectMcpDefaults: {},
    loaded: true,
    failed: false,
    synced: true,
  });
  return {
    useWorkspaceCatalog: getSnapshot,
    useWorkspaceCatalogSelector: <T,>(selector: (s: ReturnType<typeof getSnapshot>) => T) =>
      selector(getSnapshot()),
  };
});
const CATALOG = [{ id: 'default-mcp', name: 'Default', enabledByDefault: true }];
// Deterministic (manual idle, an explicit `yieldToEventLoop` gate, fake timers)
// but genuinely CPU-heavy: 50 turns whose assistant bodies carry 400 items each,
// mirrored and hydrated through React. It runs in ~2s idle, which leaves no room
// under Vitest's 5s default when eight workers share the machine — the timeout
// then reports as a test failure that says nothing about the behavior. The
// explicit budget below removes that machine-load dependency; it is not covering
// for a hang, since nothing here waits on wall-clock time.
const MCP_SELECTION_HYDRATION_TIMEOUT_MS = 30_000;
it.each([false, true])(
  'preserves MCP selection and reported Plan exit while composer history hydrates: windowed=%s',
  async (windowed) => {
    const host = container;
    const history = buildFixtureHistory(25);
    for (const turn of history)
      if (turn.role === 'assistant')
        turn.items = Array.from({ length: 400 }, () => ({ type: 'text', text: 'body' }));
    history[48]!.inputConfig = {
      ...history[48]!.inputConfig,
      agentRoleId: null,
      mcpServerIds: [],
      configOptionValues: { effort: 'high', plan_mode: true },
    };
    const doc = buildSessionDoc(history);
    const idle = createManualIdle();
    let resume!: () => void;
    const gate = new Promise<void>((r) => (resume = r));
    const session = createConversationSession(doc, {
      sessionId: FIXTURE_SESSION_ID,
      windowed,
      scheduleIdle: idle.scheduleIdle,
      yieldToEventLoop: () => gate,
    });
    const view = windowed
      ? createConversationViewFromReader(
          {
            ...session.sessionData.history,
            readTurnForDisplay: async (id) => {
              if (id === history[48]!.id) await gate;
              return session.sessionData.history.readTurnForDisplay(id);
            },
          },
          {
            sessionId: FIXTURE_SESSION_ID,
            scheduleIdle: idle.scheduleIdle,
            yieldToEventLoop: () => gate,
          }
        )
      : session.history;
    await flushReaderChanges();
    const runtimeSnapshot = {
      acpSessionId: 'synthetic-agent-session',
      basedOnUserTurnId: history[48]!.id,
      revision: 1,
      configOptionValues: { effort: 'high', plan_mode: false },
    };
    let sent: readonly string[] | undefined;
    let sentPlan: unknown;
    let selected: readonly string[] = [];
    let selectedPlan: unknown;
    let legacyPlan: unknown;
    let tailHasUserTurn = false;
    function Stream() {
      useConversationStreamItems(view, FIXTURE_SESSION_ID);
      return null;
    }
    function Composer() {
      const tail = useConversationTail(view, { extendToLastUserTurn: true });
      const sources = collectConversationConfigSources(view, tail.from);
      const config = resolveSessionConversationConfig(sources);
      const runtimeConfig = resolveSessionAcpRuntimeConfig(sources, [], runtimeSnapshot);
      selectedPlan = buildAcpSessionConfigCandidates({
        edits: EMPTY_ACP_SESSION_USER_CONFIG_EDITS,
        preferences: config,
        runtimePreferences: runtimeConfig,
      }).configOptionValues.plan_mode;
      legacyPlan = buildAcpSessionConfigCandidates({
        edits: EMPTY_ACP_SESSION_USER_CONFIG_EDITS,
        preferences: config,
        runtimePreferences: resolveSessionAcpRuntimeConfig(sources, [], undefined),
      }).configOptionValues.plan_mode;
      tailHasUserTurn = tail.turns.some((turn) => turn.id === runtimeSnapshot.basedOnUserTurnId);
      useSessionTurnFacts(view);
      selected = useSessionMcpSelection(config.mcpServerIds, { existingSession: true }).selectedIds;
      return (
        <>
          <Stream />
          <button
            onClick={() => {
              sent = [...selected];
              sentPlan = selectedPlan;
            }}
          >
            send
          </button>
        </>
      );
    }
    try {
      await act(async () =>
        root.render(
          <TestCloudPlatformProvider>
            <Composer />
          </TestCloudPlatformProvider>
        )
      );
      await act(async () => vi.runAllTimersAsync());
      act(() => host.querySelector('button')!.click());
      const before = sent;
      expect(sentPlan, 'send before body hydration keeps the reported Plan exit').toBe(false);
      expect(legacyPlan, 'an older daemon without a snapshot keeps its turn config').toBe(true);
      if (windowed) expect(tailHasUserTurn, 'exercise the unloaded body path').toBe(false);
      resume();
      await act(async () => {
        await gate;
        await Promise.resolve();
        await vi.runAllTimersAsync();
      });
      expect(selected, 'after hydration').toEqual([]);
      expect(selectedPlan, 'hydration must not change the reported Plan exit').toBe(false);
      expect(before, 'send while range loading').toEqual([]);
    } finally {
      resume();
      await act(async () => root.render(null));
      if (view !== session.history) view.dispose();
      session.history.dispose();
      session.mirror.dispose();
      doc.free();
    }
  },
  MCP_SELECTION_HYDRATION_TIMEOUT_MS
);

it('uses readSessionFacts without scanning directory pages and coalesces version bumps', async () => {
  const allTurns = buildFixtureHistory(40);
  let listener: SessionDataChangeListener | undefined;
  let readOlderCalls = 0;
  let readDirectoryCalls = 0;
  let readTurnCalls = 0;
  let factsCalls = 0;
  let pendingResolve: ((value: SessionTurnFactsSnapshot | null) => void) | undefined;
  let currentFacts: SessionTurnFactsSnapshot = {
    latestGoal: {
      type: 'goal',
      threadId: 'goal-1',
      objective: 'Ship bounded facts',
      status: 'active',
    },
    latestProposedPlan: {
      key: 'a-5:plan-1',
      entryId: 'a-5',
      turnId: 'plan-1',
    },
    pendingPermissionIds: ['perm-1'],
    scheduledTaskRefs: [
      {
        turnId: 'a-2',
        timestamp: '2026-12-01T00:00:00.000Z',
        items: [
          {
            type: 'tool_call',
            toolCallId: 'cron-1',
            title: 'CronCreate',
            status: 'completed',
          } as never,
        ],
      },
    ],
  };

  const reader: SessionHistoryReader = {
    maxDirectoryPageLimit: 128,
    count: async () => allTurns.length,
    readAt: async () => {
      throw new Error('unexpected readAt');
    },
    readTurn: async (id) => {
      readTurnCalls += 1;
      const found = allTurns.find((entry) => entry.id === id);
      return found ? { state: 'ready', turn: found as SessionTurn } : { state: 'missing' };
    },
    readRange: async () => {
      throw new Error('unexpected readRange');
    },
    readDirectory: async () => {
      readDirectoryCalls += 1;
      return [];
    },
    readAll: async () => allTurns,
    readTurnOutput: async () => [],
    readLatestDirectoryPage: async (limit) => {
      const slice = allTurns.slice(-limit);
      return {
        rows: slice.map((entry) => ({
          state: 'ready' as const,
          turnId: entry.id,
          scalars: {
            id: entry.id,
            role: entry.role,
            timestamp: entry.timestamp,
          },
        })),
        hasMoreOlder: allTurns.length > slice.length,
        cursor: allTurns.length > slice.length ? `id:${slice[0]!.id}` : null,
      };
    },
    readOlderDirectoryPage: async () => {
      readOlderCalls += 1;
      return { rows: [], hasMoreOlder: false, cursor: null };
    },
    readSessionFacts: async () => {
      factsCalls += 1;
      if (pendingResolve) {
        return new Promise<SessionTurnFactsSnapshot | null>((resolve) => {
          pendingResolve = resolve;
        });
      }
      return currentFacts;
    },
    observe: (cb) => {
      listener = cb;
      const latest = allTurns.slice(-10);
      return {
        initial: Promise.resolve(
          latest.map((entry) => ({
            state: 'ready' as const,
            turnId: entry.id,
            scalars: {
              id: entry.id,
              role: entry.role,
              timestamp: entry.timestamp,
            },
          }))
        ),
        initialPage: Promise.resolve({
          rows: latest.map((entry) => ({
            state: 'ready' as const,
            turnId: entry.id,
            scalars: {
              id: entry.id,
              role: entry.role,
              timestamp: entry.timestamp,
            },
          })),
          hasMoreOlder: true,
          cursor: `id:${latest[0]!.id}`,
        }),
        unsubscribe: () => {
          listener = undefined;
        },
      };
    },
  };

  const idle = createManualIdle();
  const view = createConversationViewFromReader(reader, {
    sessionId: FIXTURE_SESSION_ID,
    tailKeep: 0,
    maxHydrated: 4,
    scheduleIdle: idle.scheduleIdle,
  });
  views.push(view);
  const acquireDirectorySpy = vi.spyOn(view, 'acquireDirectory');
  const readDetachedSpy = vi.spyOn(view, 'readDetached');

  let result!: ReturnType<typeof useSessionTurnFacts>;
  function Probe() {
    result = useSessionTurnFacts(view, true);
    return <span data-complete={String(result.complete)}>{result.ordered.length}</span>;
  }

  await act(async () => {
    root.render(<Probe />);
  });
  await flush();
  await act(async () => {
    idle.runAll();
    await Promise.resolve();
  });
  await view.ready;

  expect(result.complete).toBe(true);
  expect(latestGoalFromFacts(result.ordered)?.objective).toBe('Ship bounded facts');
  expect(latestProposedPlanFromFacts(result.ordered)).toEqual({
    key: 'a-5:plan-1',
    entryId: 'a-5',
    turnId: 'plan-1',
  });
  expect(schedulingEntriesFromFacts(result.ordered)).toHaveLength(1);
  expect(permissionRequestsFromFacts(result.ordered).map((entry) => entry.requestId)).toEqual([
    'perm-1',
  ]);
  expect(factsCalls).toBe(1);
  expect(acquireDirectorySpy).not.toHaveBeenCalled();
  expect(readDetachedSpy).not.toHaveBeenCalled();
  expect(readOlderCalls).toBe(0);
  expect(readDirectoryCalls).toBe(0);
  expect(readTurnCalls).toBe(0);

  // Trigger a slow in-flight facts read and bump the view version multiple times.
  const resolvers: Array<(value: SessionTurnFactsSnapshot | null) => void> = [];
  reader.readSessionFacts = () =>
    new Promise<SessionTurnFactsSnapshot | null>((resolve) => {
      factsCalls += 1;
      resolvers.push(resolve);
    });

  await act(async () => {
    listener?.({ kind: 'changed', ids: [allTurns.at(-1)!.id] });
    await Promise.resolve();
    await vi.runAllTimersAsync();
  });
  expect(factsCalls).toBe(2);
  expect(resolvers).toHaveLength(1);

  await act(async () => {
    listener?.({ kind: 'changed', ids: [allTurns.at(-1)!.id] });
    listener?.({ kind: 'changed', ids: [allTurns.at(-1)!.id] });
    await vi.runAllTimersAsync();
  });
  // Still only 1 in-flight request; additional bumps coalesce into a single rerun.
  expect(factsCalls).toBe(2);

  currentFacts = {
    latestGoal: {
      type: 'goal',
      threadId: 'goal-2',
      objective: 'Updated goal',
      status: 'active',
    },
  };
  await act(async () => {
    resolvers[0]!(currentFacts);
    await Promise.resolve();
    await vi.runAllTimersAsync();
  });
  expect(factsCalls).toBe(3);
  expect(resolvers).toHaveLength(2);

  await act(async () => {
    resolvers[1]!(currentFacts);
    await Promise.resolve();
    await vi.runAllTimersAsync();
  });
  expect(latestGoalFromFacts(result.ordered)?.objective).toBe('Updated goal');
  expect(acquireDirectorySpy).not.toHaveBeenCalled();
  expect(readOlderCalls).toBe(0);
  expect(readDirectoryCalls).toBe(0);
});

describe('useTurnRange loadOlder transient busy retry', () => {
  const makeError = (code: string) => Object.assign(new Error(code), { code });

  function makeStubView(loadOlder: () => Promise<boolean>): ConversationView {
    let rows = [{ id: 'turn-10', role: 'assistant' as const, index: 0 }];
    const listeners = new Set<() => void>();
    return {
      get turnCount() {
        return rows.length;
      },
      get loadedFrom() {
        return 0;
      },
      get hasMoreOlder() {
        return true;
      },
      get structureVersion() {
        return rows.length;
      },
      index: (i: number) => rows[i],
      indexOf: (id: string) => rows.findIndex((r) => r.id === id),
      isHydrated: () => true,
      turn: () => undefined,
      acquireRange: () => ({ ready: Promise.resolve(), release: () => {} }),
      subscribe: (listener: (event: { kind: string }) => void) => {
        listeners.add(listener as () => void);
        return () => listeners.delete(listener as () => void);
      },
      dispose: () => {},
      loadOlder: async () => {
        const ok = await loadOlder();
        if (ok) {
          rows = [
            { id: 'turn-9', role: 'assistant' as const, index: 0 },
            { id: 'turn-10', role: 'assistant' as const, index: 1 },
          ];
          for (const l of listeners)
            (l as (event: { kind: string }) => void)({ kind: 'structure' });
        }
        return ok;
      },
    } as unknown as ConversationView;
  }

  it('retries transient busy errors with bounded backoff and clears error once loadOlder succeeds', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    let attempts = 0;
    const view = makeStubView(async () => {
      attempts += 1;
      if (attempts < 3) throw makeError('busy');
      return true;
    });

    function Probe({ v }: { v: ConversationView }) {
      useTurnRange(v, 0, 1, { loadOlderAtStart: true, loadOlderAtPosition: 0 });
      return null;
    }

    try {
      await act(async () => root.render(<Probe v={view} />));
      expect(attempts).toBe(1);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(150);
      });
      expect(attempts).toBe(2);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(250);
      });
      expect(attempts).toBe(3);
      expect(view.turnCount).toBe(2);
      expect(errSpy).not.toHaveBeenCalled();
    } finally {
      errSpy.mockRestore();
    }
  });

  it('does not retry permanent errors such as unauthorized and still allows a later scroll to retry', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    let attempts = 0;
    const view = makeStubView(async () => {
      attempts += 1;
      if (attempts === 1) throw makeError('unauthorized');
      return true;
    });

    function Probe({ v, to }: { v: ConversationView; to: number }) {
      useTurnRange(v, 0, to, { loadOlderAtStart: true, loadOlderAtPosition: 0 });
      return null;
    }

    try {
      await act(async () => root.render(<Probe v={view} to={1} />));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000);
      });
      expect(attempts).toBe(1);
      expect(errSpy).toHaveBeenCalledTimes(1);

      // A later scroll / range change must still be able to load older history.
      await act(async () => root.render(<Probe v={view} to={2} />));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(50);
      });
      expect(attempts).toBe(2);
      expect(view.turnCount).toBe(2);
    } finally {
      errSpy.mockRestore();
    }
  });

  it('cancels pending busy backoff timers on unmount', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    let attempts = 0;
    const view = makeStubView(async () => {
      attempts += 1;
      throw makeError('busy');
    });

    function Probe({ v }: { v: ConversationView }) {
      useTurnRange(v, 0, 1, { loadOlderAtStart: true, loadOlderAtPosition: 0 });
      return null;
    }

    try {
      await act(async () => root.render(<Probe v={view} />));
      expect(attempts).toBe(1);
      await act(async () => root.unmount());
      root = createRoot(container);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000);
      });
      expect(attempts).toBe(1);
    } finally {
      errSpy.mockRestore();
    }
  });

  it('stops after bounded busy retries and allows a subsequent scroll to trigger loadOlder again', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    let attempts = 0;
    let shouldFail = true;
    const view = makeStubView(async () => {
      attempts += 1;
      if (shouldFail) throw makeError('busy');
      return true;
    });

    function Probe({ v, to }: { v: ConversationView; to: number }) {
      useTurnRange(v, 0, to, { loadOlderAtStart: true, loadOlderAtPosition: 0 });
      return null;
    }

    try {
      await act(async () => root.render(<Probe v={view} to={1} />));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000);
      });
      expect(attempts).toBe(5);
      expect(errSpy).toHaveBeenCalledTimes(1);

      shouldFail = false;
      await act(async () => root.render(<Probe v={view} to={2} />));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(50);
      });
      expect(attempts).toBe(6);
      expect(view.turnCount).toBe(2);
    } finally {
      errSpy.mockRestore();
    }
  });
});
