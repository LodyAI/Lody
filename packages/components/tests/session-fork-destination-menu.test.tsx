// @vitest-environment jsdom
import { createStore } from 'jotai';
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
import type { MachineId, SessionHistory, SessionId, SessionMeta } from '@lody/shared';
import { SessionChatStreamView } from '../src/components/ai-gui/view';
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
