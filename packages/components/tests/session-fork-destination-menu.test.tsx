// @vitest-environment jsdom
import { createStore, Provider } from 'jotai';
import {
  useSessionForkController,
  type UseSessionForkControllerOptions,
} from '../src/hooks/use-optimistic-session-fork';
import {
  sessionTextDraftsCache,
  setSessionChatInputTextDraft,
} from '../src/lib/session-text-draft-cache';
import {
  createConversationViewFromHistory,
  createForkPreviewConversationView,
} from '../src/lib/conversation-view';
import {
  acceptOptimisticFork,
  buildOptimisticForkMeta,
  dismissOptimisticFork,
  failOptimisticFork,
  hasForkOriginNotice,
  markOptimisticForkDocReady,
  markOptimisticForkMetaReady,
  optimisticForkRegistryAtom,
  startOptimisticFork,
  waitForOptimisticForkSettlement,
} from '../src/lib/optimistic-session-fork';

import { act, createElement, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  FORKED_CONVERSATION_MIME_TYPE,
  formatAgentSwitchedTurnId,
  formatMessageQuote,
  type MachineId,
  type SessionHistory,
  type SessionHistoryParsed,
  type SessionId,
  type SessionMeta,
} from '@lody/shared';
import { MessageRowView, SessionChatStreamView } from '../src/components/ai-gui/view';
import { buildChatStreamItems as buildFromView } from '../src/components/ai-gui/build-chat-stream-items';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SessionForkDestinationMenu } from '../src/components/sessions/session-fork-destination-menu';
import { createTestI18n, withTestI18n } from './test-i18n';

const testI18n = createTestI18n();

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

describe('SessionForkDestinationMenu', () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      }
    );
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  const renderMenu = async (
    props: Partial<ComponentProps<typeof SessionForkDestinationMenu>> = {}
  ): Promise<void> => {
    await act(async () => {
      root.render(
        withTestI18n(
          createElement(
            SessionForkDestinationMenu,
            {
              open: true,
              worktreeAvailability: 'available',
              onSelect: vi.fn(),
              ...props,
            },
            createElement('button', { type: 'button' }, 'Fork')
          ),
          testI18n
        )
      );
      // Base UI defers the portal mount to a frame; jsdom's rAF is a real timer.
      await new Promise((resolve) => setTimeout(resolve, 40));
    });
  };

  it('keeps the Git status check inline on the disabled worktree row', async () => {
    await renderMenu({ worktreeAvailability: 'checking' });
    const worktree = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find(
      (item) => item.textContent?.startsWith('Fork to new worktree')
    );
    expect(worktree?.getAttribute('aria-disabled')).toBe('true');
    expect(worktree?.textContent).toContain('Checking Git status…');
  });

  it('offers Fork to new session for non-worktree chats and local Git repos while hiding it when unavailable', async () => {
    const selected: string[] = [];
    await renderMenu({
      worktreeAvailability: 'hidden',
      newSessionAvailable: true,
      onSelect: (destination) => {
        selected.push(destination);
      },
    });
    const chatItems = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]'));
    expect(chatItems.map((item) => item.dataset.testid)).toEqual([
      'fork-destination-shared',
      'fork-destination-new-session',
    ]);
    await act(async () => chatItems[1]?.click());
    expect(selected).toEqual(['new-session']);

    // Local Git repo without worktree enabled can offer both new-session and new-worktree.
    await renderMenu({
      worktreeAvailability: 'available',
      newSessionAvailable: true,
      onSelect: (destination) => {
        selected.push(destination);
      },
    });
    const localGitItems = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]'));
    expect(localGitItems.map((item) => item.dataset.testid)).toEqual([
      'fork-destination-shared',
      'fork-destination-new-session',
      'fork-destination-new-worktree',
    ]);
    await act(async () => localGitItems[1]?.click());
    expect(selected).toEqual(['new-session', 'new-session']);

    // Worktree-backed sessions or legacy daemons hide new-session while keeping existing options.
    await renderMenu({
      worktreeAvailability: 'available',
      newSessionAvailable: false,
    });
    const worktreeOnlyItems = Array.from(
      document.querySelectorAll<HTMLElement>('[role="menuitem"]')
    );
    expect(worktreeOnlyItems.map((item) => item.dataset.testid)).toEqual([
      'fork-destination-shared',
      'fork-destination-new-worktree',
    ]);

    await renderMenu({
      worktreeAvailability: 'hidden',
      newSessionAvailable: false,
    });
    const legacyChatItems = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]'));
    expect(legacyChatItems.map((item) => item.dataset.testid)).toEqual(['fork-destination-shared']);
  });

  it('offers copying when native fork is unavailable', async () => {
    let copied = false;
    await renderMenu({
      nativeForkAvailable: false,
      worktreeAvailability: 'hidden',
      onCopyContext: () => {
        copied = true;
      },
    });
    const items = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]'));
    expect(items).toHaveLength(1);
    expect(items[0]?.textContent).toContain('Copy context as Markdown');
    await act(async () => items[0]?.click());
    expect(copied).toBe(true);
  });

  it('offers forking as text above copying, also without a native fork', async () => {
    let forked = 0;
    await renderMenu({
      nativeForkAvailable: false,
      worktreeAvailability: 'hidden',
      onForkAsText: () => {
        forked += 1;
      },
      onCopyContext: () => {},
    });
    const items = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]'));
    expect(items.map((item) => item.dataset.testid)).toEqual(['fork-as-text', 'fork-copy-context']);
    await act(async () => items[0]?.click());
    expect(forked).toBe(1);
  });

  it.each([
    ['the forked history', FORKED_CONVERSATION_MIME_TYPE, true],
    ['an ordinary file', 'text/markdown', false],
  ])('names the source above a first message carrying %s', async (_label, mimeType, shown) => {
    const opened: unknown[] = [];
    await act(async () =>
      root.render(
        withTestI18n(
          createElement(MessageRowView, {
            sessionId: 'forked' as SessionId,
            onNavigateSession: (target) => opened.push(target),
            message: {
              id: 'first',
              role: 'user',
              timestamp: '2026-09-10T00:00:00Z',
              read: true,
              items: [
                {
                  type: 'local_attachment',
                  kind: 'file',
                  machineId: 'machine-1',
                  path: '/tmp/source.md',
                  fileName: 'source.md',
                  mimeType,
                  sizeBytes: 12,
                },
                { type: 'text', text: 'Continue' },
              ],
              inputConfig: {
                prompt: 'Continue',
                cliType: 'builtin',
                agentType: 'codex',
                forkContext: {
                  v: 1,
                  sourceSessionId: 'source',
                  sourceTitle: 'Synthetic source',
                  estimatedTokens: 38_000,
                },
              },
            } as SessionHistoryParsed,
          }),
          testI18n
        )
      )
    );
    expect(container.textContent?.includes('This conversation was forked from')).toBe(shown);
    const source = container.querySelector<HTMLElement>('button[title="Synthetic source"]');
    expect(source !== null).toBe(shown);
    if (source) {
      await act(async () => source.click());
      expect(opened).toEqual([{ sessionId: 'source' }]);
    }
  });

  it.each([
    ['plain text', true],
    ['no provider boundary', false],
    ['not finished', false],
    ['different sender', false],
    ['attachment', false],
    ['quote', false],
    ['agent switch', false],
    ['steered', false],
    ['busy fork', false],
    ['queued', false],
  ] as const)(
    'offers a new draft at the reply before a past user message only for safe history (%s)',
    async (example, eligible) => {
      const sessionId = 'fork-older' as SessionId;
      const reply = {
        id: 'before',
        role: 'assistant' as const,
        finished: example !== 'not finished',
        acpTurnId: example === 'no provider boundary' ? undefined : 'native-before',
        items: [{ type: 'text' as const, text: 'First answer' }],
      };
      const quote = formatMessageQuote('Original source');
      const question = {
        id: 'question',
        role: 'user' as const,
        status: example === 'queued' ? ('pending' as const) : ('handled' as const),
        userId: example === 'different sender' ? 'collaborator' : 'me',
        inputConfig: example === 'steered' ? { _lodyDeliveryKind: 'steer' } : undefined,
        items: [
          example === 'quote'
            ? {
                type: 'text',
                text: quote + '\n\nChange the example',
                spans: [
                  {
                    start: 0,
                    end: quote.length,
                    kind: 'message_quote',
                    quoteVersion: 1,
                    label: '[Quote]',
                    target: 'source-quote',
                  },
                ],
              }
            : { type: 'text', text: 'Change the example' },
          ...(example === 'attachment'
            ? [{ type: 'image', imageId: 'diagram', sizeBytes: 1, mimeType: 'image/png' }]
            : []),
        ],
      };
      const history = [
        reply,
        question,
        ...(example === 'agent switch'
          ? [{ id: formatAgentSwitchedTurnId('next'), role: 'system', items: [] }]
          : []),
        { ...reply, id: 'after', finished: true, acpTurnId: 'native-after' },
      ].map((turn) => ({
        ...turn,
        timestamp: '2026-09-10T00:00:00Z',
        fileDiff: [],
      })) as SessionHistory[];
      const view = createConversationViewFromHistory({
        sessionId,
        getHistory: () => history,
        subscribe: () => () => {},
      });
      const { items } = buildFromView(view, sessionId);
      view.dispose();
      const drafts: unknown[][] = [];
      await act(async () =>
        root.render(
          withTestI18n(
            createElement(SessionChatStreamView, {
              items,
              sessionId,
              forkDraftUserId: 'me',
              renderMessageRow: (props) => createElement(MessageRowView, props),
              onCopyContext: () => {},
              onForkLastAssistant: (...args) => {
                drafts.push(args);
              },
              lastAssistantMessageId: 'after',
              lastCompletedAssistantMessageId: 'after',
              forkingAssistantMessageId: example === 'busy fork' ? 'after' : null,
            }),
            testI18n
          )
        )
      );
      const fork = container.querySelector<HTMLElement>(
        '[data-user-message-actions] [aria-label="Fork session"]'
      );
      expect(fork).toBeTruthy();
      await act(async () => fork!.click());
      const edit = document.querySelector<HTMLElement>('[data-testid="fork-edit-draft"]');
      expect(document.querySelector('[data-testid="fork-copy-context"]')).toBeTruthy();
      expect(edit !== null).toBe(eligible);
      if (edit) {
        await act(async () => edit.click());
        expect(drafts).toEqual([['before', 'shared', 'Change the example']]);
      }
      expect(history[1]?.items).toEqual(question.items);
    }
  );

  it.each([false, true])('exposes context copying for a turn (finished=%s)', async (finished) => {
    const sessionId = 'copy-stream' as SessionId;
    const history = [
      {
        id: 'partial',
        role: 'assistant',
        timestamp: '2026-09-10T00:00:00Z',
        items: [{ type: 'text', text: 'Partial answer' }],
        fileDiff: [],
        finished,
      } as never,
    ];
    const view = createConversationViewFromHistory({
      sessionId,
      getHistory: () => history,
      subscribe: () => () => {},
    });
    const { items } = buildFromView(view, sessionId);
    view.dispose();
    let copied: string | undefined;
    await act(async () =>
      root.render(
        withTestI18n(
          createElement(SessionChatStreamView, {
            items,
            sessionId,
            renderMessageRow: () => null,
            onCopyContext: (id) => {
              copied = id;
            },
            onForkLastAssistant: () => undefined,
            lastAssistantMessageId: 'partial',
            lastCompletedAssistantMessageId: finished ? 'partial' : null,
            forkingAssistantMessageId: finished ? null : 'partial',
          }),
          testI18n
        )
      )
    );

    const fork = container.querySelector<HTMLElement>('[aria-label="Fork session"]');
    if (finished) {
      expect(fork).toBeTruthy();
      await act(async () => fork!.click());
    } else {
      expect(fork).toBeNull();
      expect(container.querySelector('[aria-label="Copy response"]')).toBeNull();
    }
    const copy = finished
      ? [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((item) =>
          item.textContent?.includes('Copy context as Markdown')
        )
      : container.querySelector<HTMLElement>('[aria-label="Copy context as Markdown"]');
    expect(copy).toBeTruthy();
    await act(async () => copy!.click());
    expect(copied).toBe('partial');
  });
});

describe('Optimistic fork preview & Send Gate helpers', () => {
  it('seeds only the fresh tab and keeps the draft out of the fork request and original chat', async () => {
    const source: SessionMeta = {
      id: 'draft-source' as SessionId,
      machineId: 'machine-1' as MachineId,
      createdAt: '2026-10-01T00:00:00.000Z',
      userId: 'me',
      cliType: 'builtin',
      agentType: 'codex',
    };
    const opened: Array<{ id: SessionId; text: string | undefined }> = [];
    const requests: unknown[] = [];
    const store = createStore();
    const runtime = {
      requestSessionFork: async (_machineId: MachineId, request: unknown) => {
        requests.push(request);
        return { success: true, partial: false, warnings: [] };
      },
    } as unknown as UseSessionForkControllerOptions['runtime'];
    let controller!: ReturnType<typeof useSessionForkController>;
    function Fixture() {
      controller = useSessionForkController({
        rootSessionId: source.id,
        hasRealRootMeta: true,
        realChildAndSideSessionIds: new Set<SessionId>(),
        runtime,
        userId: 'me',
        workspaceSlug: 'demo',
        canForkSession: () => true,
        onActivateTab: (id) => opened.push({ id, text: sessionTextDraftsCache.get(id) }),
        onActivateSidePanel: () => {},
        onDismissTab: () => {},
        onDismissSidePanel: () => {},
        onNavigateToSession: () => {},
        t: testI18n.t,
      });
      return null;
    }
    const root = createRoot(document.createElement('div'));
    setSessionChatInputTextDraft(source.id, 'Unsent work');
    try {
      await act(async () =>
        root.render(
          <Provider store={store}>
            <Fixture />
          </Provider>
        )
      );
      await act(async () =>
        controller.startFork(source, 'previous', 'tab', { draft: 'Revise this question' })
      );
      expect(opened).toHaveLength(1);
      const target = opened[0]!.id;
      expect(target).not.toBe(source.id);
      expect(opened[0]?.text).toBe('Revise this question');
      expect(requests).toEqual([
        {
          sourceSessionId: source.id,
          sourceTurnId: 'previous',
          targetSessionId: target,
          requestedByUserId: 'me',
        },
      ]);
      setSessionChatInputTextDraft(target, 'My edits in progress');
      await act(async () =>
        controller.startFork(source, 'previous', 'tab', { draft: 'Old question' })
      );
      expect(opened).toHaveLength(1);
      expect(sessionTextDraftsCache.get(target)).toBe('My edits in progress');
      expect(sessionTextDraftsCache.get(source.id)).toBe('Unsent work');
    } finally {
      await act(async () => root.unmount());
      setSessionChatInputTextDraft(source.id, '');
      for (const { id } of opened) setSessionChatInputTextDraft(id, '');
    }
  });

  it('routes a standalone new-session fork with targetContext new-session and standalone root meta', async () => {
    const source: SessionMeta = {
      id: 'chat-source' as SessionId,
      machineId: 'machine-1' as MachineId,
      createdAt: '2026-10-01T00:00:00.000Z',
      userId: 'me',
      cliType: 'builtin',
      agentType: 'codex',
    };
    const navigated: SessionId[] = [];
    const tabsActivated: SessionId[] = [];
    const requests: unknown[] = [];
    const store = createStore();
    const runtime = {
      requestSessionFork: async (_machineId: MachineId, request: unknown) => {
        requests.push(request);
        return { success: true, partial: false, warnings: [] };
      },
    } as unknown as UseSessionForkControllerOptions['runtime'];
    let controller!: ReturnType<typeof useSessionForkController>;
    function Fixture() {
      controller = useSessionForkController({
        rootSessionId: source.id,
        hasRealRootMeta: true,
        realChildAndSideSessionIds: new Set<SessionId>(),
        runtime,
        userId: 'me',
        workspaceSlug: 'demo',
        canForkSession: () => true,
        onActivateTab: (id) => tabsActivated.push(id),
        onActivateSidePanel: () => {},
        onDismissTab: () => {},
        onDismissSidePanel: () => {},
        onNavigateToSession: (id) => navigated.push(id),
        t: testI18n.t,
      });
      return null;
    }
    const root = createRoot(document.createElement('div'));
    try {
      await act(async () =>
        root.render(
          <Provider store={store}>
            <Fixture />
          </Provider>
        )
      );
      await act(async () => controller.startFork(source, 'turn-1', 'new-session'));
      expect(tabsActivated).toEqual([]);
      expect(navigated).toHaveLength(1);
      const targetId = navigated[0]!;
      expect(requests).toEqual([
        {
          sourceSessionId: source.id,
          sourceTurnId: 'turn-1',
          targetSessionId: targetId,
          requestedByUserId: 'me',
          targetContext: { kind: 'new-session' },
        },
      ]);
      const optimistic = store.get(optimisticForkRegistryAtom).active[targetId];
      expect(optimistic?.placement).toBe('new-session');
      expect(optimistic?.optimisticMeta.parentSessionId).toBeUndefined();
      expect(optimistic?.optimisticMeta.isWorktree).toBeUndefined();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('slices source history through sourceTurnId, appends origin notice, and ignores later source turns', async () => {
    const sourceSessionId = 'source-session' as SessionId;
    const targetSessionId = 'target-session' as SessionId;
    let listener: (() => void) | null = null;
    let history: SessionHistory[] = [
      {
        id: 'u-1',
        role: 'user',
        timestamp: '2026-10-01T00:00:00.000Z',
        items: [{ type: 'text', text: 'first prompt' }],
        fileDiff: [],
      },
      {
        id: 'a-1',
        role: 'assistant',
        timestamp: '2026-10-01T00:00:05.000Z',
        items: [{ type: 'text', text: 'first answer' }],
        fileDiff: [],
        finished: true,
      },
      {
        id: 'u-2',
        role: 'user',
        timestamp: '2026-10-01T00:00:10.000Z',
        items: [{ type: 'text', text: 'later prompt' }],
        fileDiff: [],
      },
    ];
    const sourceView = createConversationViewFromHistory({
      sessionId: sourceSessionId,
      getHistory: () => history,
      subscribe: (cb) => {
        listener = cb;
        return () => {
          listener = null;
        };
      },
    });
    const preview = createForkPreviewConversationView({
      sourceView,
      targetSessionId,
      sourceSessionId,
      sourceTurnId: 'a-1',
      sourceTitle: 'Source Session',
    });
    expect(preview).not.toBeNull();
    expect(preview!.turnCount).toBe(3);
    expect(preview!.index(0)?.id).toBe('u-1');
    expect(preview!.index(1)?.id).toBe('a-1');
    expect(preview!.index(2)?.id).toBe(`session-fork-origin:${targetSessionId}`);
    expect(preview!.indexOf('u-2')).toBe(-1);
    expect(preview!.turn(2)?.items?.[0]).toEqual({
      type: 'system_notice',
      name: 'session_fork_origin',
      meta: {
        sourceSessionId,
        sourceTurnId: 'a-1',
        sourceTitle: 'Source Session',
      },
    });

    const changeSpy = vi.fn();
    preview!.subscribe(changeSpy);
    // Source continues streaming a new turn after the fork boundary.
    history = [
      ...history,
      {
        id: 'a-2',
        role: 'assistant',
        timestamp: '2026-10-01T00:00:15.000Z',
        items: [{ type: 'text', text: 'streaming after fork' }],
        fileDiff: [],
        finished: false,
      },
    ];
    listener?.();
    expect(preview!.turnCount).toBe(3);
    expect(preview!.indexOf('a-2')).toBe(-1);

    // Prepending an older page shifts the boundary index without exposing later turns.
    history = [
      {
        id: 'u-0',
        role: 'user',
        timestamp: '2026-09-30T23:59:00.000Z',
        items: [{ type: 'text', text: 'older prompt' }],
        fileDiff: [],
      },
      ...history,
    ];
    listener?.();
    expect(preview!.turnCount).toBe(4);
    expect(preview!.index(0)?.id).toBe('u-0');
    expect(preview!.index(2)?.id).toBe('a-1');
    expect(preview!.index(3)?.id).toBe(`session-fork-origin:${targetSessionId}`);
    expect(changeSpy).toHaveBeenCalled();

    const all = await preview!.readAll();
    expect(all.map((entry) => entry.id)).toEqual([
      'u-0',
      'u-1',
      'a-1',
      `session-fork-origin:${targetSessionId}`,
    ]);
    const metadata = await preview!.readMetadata();
    expect(metadata.map((entry) => entry.id)).toEqual([
      'u-0',
      'u-1',
      'a-1',
      `session-fork-origin:${targetSessionId}`,
    ]);
    expect(hasForkOriginNotice(preview, targetSessionId)).toBe(true);

    // Clearing the source clamps to only the synthetic origin turn (never index 0).
    history = [];
    listener?.();
    expect(preview!.turnCount).toBe(1);
    expect(preview!.index(0)?.id).toBe(`session-fork-origin:${targetSessionId}`);

    preview!.dispose();
    sourceView.dispose();
  });

  it('requires both docReady and metaReady in either order and supports abort/dismiss/fail on Send Gate', async () => {
    const store = createStore();
    const source: SessionMeta = {
      id: 'source-root' as SessionId,
      machineId: 'machine-1' as MachineId,
      createdAt: '2026-10-01T00:00:00.000Z',
      title: 'Root Session',
      userId: 'user-1',
      cliType: 'builtin',
      agentType: 'codex',
    };
    const makeRecord = (targetSessionId: SessionId) => ({
      targetSessionId,
      sourceSessionId: source.id,
      sourceRootSessionId: source.id,
      sourceTurnId: 'a-1',
      sourceTitle: 'Root Session',
      source,
      placement: 'tab' as const,
      optimisticMeta: buildOptimisticForkMeta(source, {
        targetSessionId,
        placement: 'tab',
        requestedByUserId: 'user-1',
      }),
    });

    // Order 1: docReady before metaReady
    const t1 = 'opt-target-1' as SessionId;
    store.set(optimisticForkRegistryAtom, (prev) => startOptimisticFork(prev, makeRecord(t1)));
    const wait1 = waitForOptimisticForkSettlement(store, t1);
    store.set(optimisticForkRegistryAtom, (prev) => acceptOptimisticFork(prev, t1));
    store.set(optimisticForkRegistryAtom, (prev) => markOptimisticForkDocReady(prev, t1));
    expect(store.get(optimisticForkRegistryAtom).active[t1]?.status).toEqual({
      kind: 'awaiting-ready',
      docReady: true,
      metaReady: false,
      syncError: null,
    });
    store.set(optimisticForkRegistryAtom, (prev) => markOptimisticForkMetaReady(prev, t1));
    expect(store.get(optimisticForkRegistryAtom).active[t1]).toBeUndefined();
    expect(await wait1).toBe(true);

    // Order 2: metaReady before docReady
    const t2 = 'opt-target-2' as SessionId;
    store.set(optimisticForkRegistryAtom, (prev) => startOptimisticFork(prev, makeRecord(t2)));
    const wait2 = waitForOptimisticForkSettlement(store, t2);
    store.set(optimisticForkRegistryAtom, (prev) =>
      acceptOptimisticFork(prev, t2, { metaReady: true })
    );
    expect(store.get(optimisticForkRegistryAtom).active[t2]?.status).toEqual({
      kind: 'awaiting-ready',
      docReady: false,
      metaReady: true,
      syncError: null,
    });
    store.set(optimisticForkRegistryAtom, (prev) => markOptimisticForkDocReady(prev, t2));
    expect(await wait2).toBe(true);

    // AbortSignal resolves false immediately without mutating registry
    const t3 = 'opt-target-3' as SessionId;
    store.set(optimisticForkRegistryAtom, (prev) => startOptimisticFork(prev, makeRecord(t3)));
    const controller = new AbortController();
    const wait3 = waitForOptimisticForkSettlement(store, t3, controller.signal);
    controller.abort();
    expect(await wait3).toBe(false);
    expect(store.get(optimisticForkRegistryAtom).active[t3]).toBeDefined();

    // Dismiss resolves false even after record leaves active map
    const wait3Dismiss = waitForOptimisticForkSettlement(store, t3);
    store.set(optimisticForkRegistryAtom, (prev) => dismissOptimisticFork(prev, t3));
    expect(await wait3Dismiss).toBe(false);
    expect(await waitForOptimisticForkSettlement(store, t3)).toBe(false);

    // Failure records origin and resolves Send Gate with false while keeping banner record
    const t4 = 'opt-target-4' as SessionId;
    store.set(optimisticForkRegistryAtom, (prev) => startOptimisticFork(prev, makeRecord(t4)));
    const wait4 = waitForOptimisticForkSettlement(store, t4);
    store.set(optimisticForkRegistryAtom, (prev) =>
      failOptimisticFork(prev, t4, 'worktree failed', 'worktree-saga')
    );
    expect(await wait4).toBe(false);
    expect(store.get(optimisticForkRegistryAtom).active[t4]?.status).toEqual({
      kind: 'failed',
      errorMessage: 'worktree failed',
      origin: 'worktree-saga',
    });
  });
});
