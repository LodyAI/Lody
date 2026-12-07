/** @vitest-environment jsdom */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Provider, createStore } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CodeCollabAllChangesScope, SessionId } from '@lody/shared';
import { allChangesDiffScopeAtom } from '../src/atoms/settings';
import { initI18n } from '../src/i18n';
import type { SessionFileProvider } from '../src/lib/session-file-provider';

// PR review threads are a separate, cloud-backed surface; these sessions have no PR.
vi.mock('../src/hooks/use-github-review-comments', () => ({
  useGitHubReviewComments: () => ({
    threads: [],
    error: null,
    refresh: async () => {},
    runWithToken: async () => undefined,
  }),
}));
import { TestCloudPlatformProvider } from './test-platform';
import {
  SessionConversationDiffPanel,
  shouldOpenDiffFileByDefault,
  type SessionConversationDiffPanelProps,
} from '../src/components/sessions/session-conversation-diff-panel';

describe('shouldOpenDiffFileByDefault', () => {
  it('opens only the focused file in both All Changes and turn diff modes', () => {
    expect(
      shouldOpenDiffFileByDefault({
        mode: 'base',
        filePath: 'src/target.ts',
        focusFilePath: 'src/target.ts',
      })
    ).toBe(true);
    expect(
      shouldOpenDiffFileByDefault({
        mode: 'base',
        filePath: 'src/other.ts',
        focusFilePath: 'src/target.ts',
      })
    ).toBe(false);
    expect(
      shouldOpenDiffFileByDefault({
        mode: 'conversation',
        filePath: 'src/target.ts',
        focusFilePath: 'src/target.ts',
      })
    ).toBe(true);
    expect(
      shouldOpenDiffFileByDefault({
        mode: 'conversation',
        filePath: 'src/other.ts',
        focusFilePath: 'src/target.ts',
      })
    ).toBe(false);
  });

  it('keeps unfocused conversation diffs expanded and All Changes collapsed', () => {
    expect(
      shouldOpenDiffFileByDefault({
        mode: 'conversation',
        filePath: 'src/other.ts',
      })
    ).toBe(true);
    expect(shouldOpenDiffFileByDefault({ mode: 'base', filePath: 'src/other.ts' })).toBe(false);
  });
});

describe('SessionConversationDiffPanel All Changes scope', () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

  const branchBase = '1234567890abcdef1234567890abcdef12345678';
  const headBase = 'abcdef1234567890abcdef1234567890abcdef12';
  const readyEntry = {
    path: 'worktree.txt',
    diff: {
      status: 'ready' as const,
      path: 'worktree.txt',
      oldSnapshot: { kind: 'text' as const, text: 'old\n' },
      newSnapshot: { kind: 'text' as const, text: 'old\nnew\n' },
    },
  };
  const committedEntry = {
    path: 'committed.txt',
    diff: {
      status: 'unavailable' as const,
      path: 'committed.txt',
      reason: 'metadata-only' as const,
    },
  };

  const makeProvider = (unavailable = false) =>
    ({
      getAllChangesDiff: async (_focusPath?: string, scope?: 'branch' | 'uncommitted') => {
        if (unavailable) {
          return {
            status: 'unavailable',
            reason: 'metadata-only',
            scopeReason: 'no_commits',
            message: 'no commits',
          };
        }
        return {
          status: 'ready',
          base: scope === 'uncommitted' ? headBase : branchBase,
          truncated: false,
          entries: scope === 'uncommitted' ? [readyEntry] : [committedEntry, readyEntry],
        };
      },
    }) as unknown as SessionFileProvider;

  let container: HTMLDivElement;
  let root: Root;

  beforeEach(async () => {
    localStorage.clear();
    await initI18n('en');
    globalThis.ResizeObserver ??= class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  const render = async (
    props: Partial<SessionConversationDiffPanelProps> & { scope?: CodeCollabAllChangesScope }
  ) => {
    const { scope = 'branch', ...panelProps } = props;
    const store = createStore();
    store.set(allChangesDiffScopeAtom, scope);
    await act(async () => {
      root.render(
        <Provider store={store}>
          <TestCloudPlatformProvider>
            <SessionConversationDiffPanel
              sessionId={'session-1' as SessionId}
              turnId="all-changes"
              mode="base"
              filePaths={['committed.txt', 'worktree.txt']}
              fileProvider={makeProvider()}
              allChangesScopeSupported
              {...panelProps}
            />
          </TestCloudPlatformProvider>
        </Provider>
      );
    });
  };

  it('renders the uncommitted set and explains a focused committed-only file', async () => {
    await render({ scope: 'uncommitted', fileProvider: makeProvider() });

    expect(container.textContent).toContain('worktree.txt');
    expect(container.textContent).not.toContain('committed.txt');
    expect(container.textContent).toContain('HEAD · abcdef1');

    await render({
      scope: 'uncommitted',
      focusFilePath: 'committed.txt',
      fileProvider: makeProvider(),
    });
    expect(container.textContent).toContain('This file has no uncommitted changes.');
  });

  it('hides the selector without capability and reports an explicit scope limitation', async () => {
    await render({ scope: 'branch', allChangesScopeSupported: false });
    expect(container.textContent).not.toContain('Uncommitted');

    await render({ scope: 'uncommitted', fileProvider: makeProvider(true) });
    expect(container.textContent).toContain('no commits yet');
  });

  it('does not fetch deferred All Changes blobs for collapsed cards until a card is expanded', async () => {
    const getDiff = vi.fn(async (filePath: string) => ({
      status: 'ready' as const,
      path: filePath,
      oldSnapshot: { kind: 'text' as const, text: 'before\n' },
      newSnapshot: { kind: 'text' as const, text: 'after\n' },
    }));
    const provider = {
      getAllChangesDiff: async () => ({
        status: 'ready' as const,
        base: branchBase,
        truncated: false,
        entries: [
          { path: 'alpha.txt', diff: { status: 'deferred' as const, path: 'alpha.txt' } },
          { path: 'beta.txt', diff: { status: 'deferred' as const, path: 'beta.txt' } },
        ],
      }),
      getDiff,
    } as unknown as SessionFileProvider;

    await render({
      scope: 'branch',
      filePaths: ['alpha.txt', 'beta.txt'],
      fileProvider: provider,
    });

    // Unfocused All Changes starts every card collapsed, so zero per-file blob loads run.
    expect(getDiff).not.toHaveBeenCalled();

    const betaHeader = [...container.querySelectorAll<HTMLElement>('[role="button"]')].find((el) =>
      el.textContent?.includes('beta.txt')
    );
    expect(betaHeader?.getAttribute('aria-expanded')).toBe('false');

    await act(async () => {
      betaHeader?.click();
      await Promise.resolve();
    });

    // Expanding beta.txt loads only beta.txt; alpha.txt stays collapsed and unloaded.
    expect(getDiff).toHaveBeenCalledTimes(1);
    expect(getDiff).toHaveBeenCalledWith('beta.txt', undefined, undefined, {
      allChangesScope: 'branch',
    });

    // Switching focusFilePath resets user-expanded overrides across BOTH viewport loading
    // and card UI state so beta.txt does not stay stranded open while unloaded.
    const originalScrollTo = HTMLElement.prototype.scrollTo;
    HTMLElement.prototype.scrollTo = () => {};
    try {
      await render({
        scope: 'branch',
        filePaths: ['alpha.txt', 'beta.txt'],
        focusFilePath: 'alpha.txt',
        fileProvider: provider,
      });
    } finally {
      HTMLElement.prototype.scrollTo = originalScrollTo;
    }
    const betaAfterFocus = container.querySelector('[data-diff-path="beta.txt"] [aria-expanded]');
    const alphaAfterFocus = container.querySelector('[data-diff-path="alpha.txt"] [aria-expanded]');
    expect(betaAfterFocus?.getAttribute('aria-expanded')).toBe('false');
    expect(alphaAfterFocus?.getAttribute('aria-expanded')).toBe('true');
    expect(getDiff).toHaveBeenCalledWith('alpha.txt', undefined, undefined, {
      allChangesScope: 'branch',
    });
  });

  it('refetches All Changes with the same stable provider when refreshToken or changed-file revision advances', async () => {
    const listeners = new Set<() => void>();
    const versions = ['v1.txt', 'v2.txt', 'v3.txt'];
    let index = 0;
    const stableProvider = {
      getAllChangesDiff: async () => {
        const currentPath = versions[Math.min(index, versions.length - 1)]!;
        index += 1;
        return {
          status: 'ready' as const,
          base: branchBase,
          truncated: false,
          entries: [{ path: currentPath, diff: { ...readyEntry.diff, path: currentPath } }],
        };
      },
      subscribeChangedFiles: (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    } as unknown as SessionFileProvider;

    await render({
      scope: 'branch',
      filePaths: ['v1.txt'],
      fileProvider: stableProvider,
      refreshToken: 1,
    });
    expect(container.textContent).toContain('v1.txt');

    await render({
      scope: 'branch',
      filePaths: ['v1.txt'],
      fileProvider: stableProvider,
      refreshToken: 2,
    });
    expect(container.textContent).toContain('v2.txt');

    await act(async () => {
      for (const listener of listeners) listener();
      await Promise.resolve();
    });
    expect(container.textContent).toContain('v3.txt');
  });
});
