// @vitest-environment jsdom
import {
  createConversationViewFromHistory,
  createForkPreviewConversationView,
} from '../src/lib/conversation-view';
import {
  buildOptimisticForkMeta,
  createForkReadyWaiter,
  getForkReadyWaiter,
  settleForkReadyWaiter,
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

    preview!.dispose();
    // Disposing the preview leaves sourceView alive.
    expect(sourceView.turnCount).toBe(5);
    sourceView.dispose();
  });

  it('settles fork readiness waiters and derives optimistic metadata per placement', async () => {
    const targetId = 'opt-target-1' as SessionId;
    const waiter = createForkReadyWaiter(targetId);
    expect(getForkReadyWaiter(targetId)).toBe(waiter);
    settleForkReadyWaiter(targetId, true);
    expect(await waiter).toBe(true);
    // Settled target resolves immediately for late callers.
    expect(await getForkReadyWaiter(targetId)).toBe(true);

    const source: SessionMeta = {
      id: 'source-root' as SessionId,
      machineId: 'machine-1' as MachineId,
      createdAt: '2026-10-01T00:00:00.000Z',
      title: 'Root Session',
      userId: 'user-1',
      cliType: 'builtin',
      agentType: 'codex',
      project: { kind: 'local', localProjectId: 'proj-1' as never, useWorktree: false },
      branchName: 'main',
    };
    const tabMeta = buildOptimisticForkMeta(source, {
      targetSessionId: targetId,
      placement: 'tab',
      requestedByUserId: 'user-1',
      now: 1234,
    });
    expect(tabMeta.parentSessionId).toBe('source-root');
    expect(tabMeta.childSessionPlacement).toBeUndefined();

    const sideMeta = buildOptimisticForkMeta(source, {
      targetSessionId: targetId,
      placement: 'side-panel',
      requestedByUserId: 'user-1',
      now: 1234,
    });
    expect(sideMeta.parentSessionId).toBe('source-root');
    expect(sideMeta.childSessionPlacement).toBe('side-panel');

    const worktreeMeta = buildOptimisticForkMeta(source, {
      targetSessionId: targetId,
      placement: 'worktree',
      requestedByUserId: 'user-1',
      now: 1234,
    });
    expect(worktreeMeta.parentSessionId).toBeUndefined();
    expect(worktreeMeta.isWorktree).toBe(true);
    expect(worktreeMeta.project).toEqual({
      kind: 'local',
      localProjectId: 'proj-1',
      useWorktree: true,
    });
  });
});
