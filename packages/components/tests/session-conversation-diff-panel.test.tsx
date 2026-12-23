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
import { SessionChangesSidebar } from '../src/components/sessions/session-changes-sidebar';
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
  let originalScrollTo: typeof HTMLElement.prototype.scrollTo;

  beforeEach(async () => {
    localStorage.clear();
    await initI18n('en');
    globalThis.ResizeObserver ??= class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
    originalScrollTo = HTMLElement.prototype.scrollTo;
    HTMLElement.prototype.scrollTo = vi.fn();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    HTMLElement.prototype.scrollTo = originalScrollTo;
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
    await render({
      scope: 'branch',
      filePaths: ['alpha.txt', 'beta.txt'],
      focusFilePath: 'alpha.txt',
      fileProvider: provider,
    });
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

  it('paginates All Changes via v3 DiffList on click without draining cursor or calling initDirectory', async () => {
    const initDirectory = vi.fn(async () => ({ status: 'ok' as const, files: [] }));
    const transportActivateFlags: boolean[] = [];
    const { CodeCollabV3ContextClient } = await import('../src/lib/code-collab-v3');
    const { CodeCollabSessionFileProvider } =
      await import('../src/lib/code-collab-session-file-provider');
    const { createCodeCollabRuntime } = await import('./code-collab-test-helpers');

    const { EMPTY_SESSION_FILE_ROOT_MOUNTS } = await import('../src/lib/session-file-root-mounts');
    const v3Client = new CodeCollabV3ContextClient({
      sessionId: 'session-1' as SessionId,
      initialContext: {
        status: 'ok',
        hostInstance: 'a'.repeat(32),
        capabilityGeneration: 1,
        capabilities: { codeCollabV3LocalDiffList: 1 },
      },
      transport: {
        requestContext: async () => ({
          status: 'ok',
          hostInstance: 'a'.repeat(32),
          capabilityGeneration: 1,
          capabilities: { codeCollabV3LocalDiffList: 1 },
        }),
        query: async () => null,
        diff: async (params: import('@lody/shared/code-collab-v3').CodeCollabV3DiffRequest) => {
          if (params.cursor === 'page-2') {
            return {
              status: 'ok',
              revision: 'r1',
              comparisonId: 'c1',
              base: branchBase,
              entries: [{ path: 'second-diff.ts', status: 'ok', add: 1, del: 0 }],
              nextCursor: null,
              coverage: 'complete',
              consistency: 'snapshot',
            };
          }
          return {
            status: 'ok',
            revision: 'r1',
            comparisonId: 'c1',
            base: branchBase,
            entries: [{ path: 'first-diff.ts', status: 'ok', add: 2, del: 1 }],
            nextCursor: 'page-2',
            coverage: 'partial',
            consistency: 'snapshot',
          };
        },
      },
    });

    const provider = new CodeCollabSessionFileProvider({
      runtime: {
        ...createCodeCollabRuntime({ initDirectory }),
        diffBlobTransportOptions: async (opts: { activateDiffIndex?: boolean }) => {
          transportActivateFlags.push(Boolean(opts.activateDiffIndex));
          return { supported: true, scope: 'branch', persist: false };
        },
        readDiffFile: async () => ({ status: 'unavailable' as const, reason: 'missing' }),
        v3: { client: v3Client, mounts: EMPTY_SESSION_FILE_ROOT_MOUNTS },
      } as never,
    });

    await render({
      scope: 'branch',
      filePaths: [],
      fileProvider: provider,
    });

    expect(container.textContent).toContain('first-diff.ts');
    expect(container.textContent).not.toContain('second-diff.ts');
    const loadMoreButton = [...container.querySelectorAll('button')].find((button) =>
      button.textContent?.includes('Load more')
    );
    expect(loadMoreButton).toBeDefined();

    await act(async () => {
      loadMoreButton?.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.textContent).toContain('second-diff.ts');
    expect(initDirectory).not.toHaveBeenCalled();
    expect(transportActivateFlags.every((flag) => flag === false)).toBe(true);
  });

  it('shows a Diff | File segmented toggle in the header and switches to full file on click', async () => {
    const onOpenFile = vi.fn();
    await render({
      scope: 'uncommitted',
      focusFilePath: 'worktree.txt',
      onOpenFile,
    });

    const viewModeTabs = container.querySelector('[role="tablist"][aria-label="View mode"]');
    expect(viewModeTabs).not.toBeNull();
    const diffTab = [...viewModeTabs!.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(
      (btn) => btn.textContent === 'Diff'
    );
    const fileTab = [...viewModeTabs!.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(
      (btn) => btn.textContent === 'File'
    );
    expect(diffTab?.getAttribute('aria-selected')).toBe('true');
    expect(fileTab?.getAttribute('aria-selected')).toBe('false');

    await act(async () => {
      diffTab?.click();
    });
    expect(onOpenFile).not.toHaveBeenCalled();

    await act(async () => {
      fileTab?.click();
    });
    expect(onOpenFile).toHaveBeenCalledWith('worktree.txt');
  });

  it('keeps the Diff | File header when diff is unavailable and normalizes blank focusFilePath', async () => {
    const onOpenFile = vi.fn();
    await render({
      mode: 'conversation',
      filePaths: ['src/auth.ts'],
      focusFilePath: '   ',
      fileProvider: null,
      fileProviderPending: false,
      onOpenFile,
    });

    expect(container.textContent).toContain('Diff unavailable');
    const viewModeTabs = container.querySelector('[role="tablist"][aria-label="View mode"]');
    expect(viewModeTabs).not.toBeNull();
    const fileTab = [...viewModeTabs!.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(
      (btn) => btn.textContent === 'File'
    );
    await act(async () => {
      fileTab?.click();
    });
    expect(onOpenFile).toHaveBeenCalledWith('src/auth.ts');
  });
});

describe('SessionChangesSidebar metric deduplication and diff opening', () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

  let container: HTMLDivElement;
  let root: Root;

  beforeEach(async () => {
    await initI18n('en');
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  const countOccurrences = (text: string, needle: string): number => text.split(needle).length - 1;

  it('keeps right-aligned header +N/-M unified with the single file row without duplicating on the sole category', async () => {
    const onOpenChangesDiff = vi.fn();
    await act(async () => {
      root.render(
        <SessionChangesSidebar
          ready
          synced
          changeEntries={[{ filePath: 'src/auth.ts', add: 24, del: 11 }]}
          changeFilePaths={['src/auth.ts']}
          onOpenChangesDiff={onOpenChangesDiff}
        />
      );
    });

    const text = container.textContent ?? '';
    // Header total + file row each render +24 / −11 once in the right-aligned
    // column; the sole single-file Code category omits the redundant 3rd copy.
    expect(countOccurrences(text, '+24')).toBe(2);
    expect(countOccurrences(text, '−11')).toBe(2);

    const fileRow = container.querySelector<HTMLButtonElement>(
      'button[data-id="change:src/auth.ts"]'
    );
    expect(fileRow).not.toBeNull();
    await act(async () => {
      fileRow?.click();
    });
    expect(onOpenChangesDiff).toHaveBeenCalledWith('src/auth.ts', ['src/auth.ts']);
  });

  it('omits duplicate category totals for a single category and single-file categories', async () => {
    await act(async () => {
      root.render(
        <SessionChangesSidebar
          ready
          synced
          changeEntries={[
            { filePath: 'src/a.ts', add: 10, del: 5 },
            { filePath: 'src/b.ts', add: 14, del: 6 },
          ]}
          changeFilePaths={['src/a.ts', 'src/b.ts']}
          onOpenChangesDiff={() => undefined}
        />
      );
    });

    const singleCatText = container.textContent ?? '';
    expect(countOccurrences(singleCatText, '+24')).toBe(1);
    expect(countOccurrences(singleCatText, '−11')).toBe(1);

    await act(async () => {
      root.render(
        <SessionChangesSidebar
          ready
          synced
          changeEntries={[
            { filePath: 'src/a.ts', add: 10, del: 5 },
            { filePath: 'src/b.ts', add: 14, del: 6 },
            { filePath: 'tests/a.test.ts', add: 7, del: 2 },
          ]}
          changeFilePaths={['src/a.ts', 'src/b.ts', 'tests/a.test.ts']}
          onOpenChangesDiff={() => undefined}
        />
      );
    });

    const multiCatText = container.textContent ?? '';
    expect(countOccurrences(multiCatText, '+31')).toBe(1);
    expect(countOccurrences(multiCatText, '+24')).toBe(1);
    expect(countOccurrences(multiCatText, '+7')).toBe(1);
  });

  it('anchors Types | Files ahead of the Changes count so large counts never shift the tabs', async () => {
    const entries = Array.from({ length: 128 }, (_, i) => ({
      filePath: `src/file-${i + 1}.ts`,
      add: i === 0 ? 1113 : 1,
      del: i === 0 ? 765 : 1,
    }));
    await act(async () => {
      root.render(
        <SessionChangesSidebar
          ready
          synced
          hasMoreChanges
          changeEntries={entries}
          changeFilePaths={entries.map((entry) => entry.filePath)}
          onOpenChangesDiff={() => undefined}
        />
      );
    });

    const viewModeList = container.querySelector('[role="tablist"][aria-label="View mode"]');
    expect(viewModeList).not.toBeNull();
    const header = viewModeList!.parentElement!.parentElement!;
    const children = [...header.children];
    const tabsRootIndex = children.findIndex((child) => child.contains(viewModeList));
    const titleGroupIndex = children.findIndex(
      (child) => child.textContent?.includes('Changes') && child.textContent?.includes('128+')
    );
    expect(tabsRootIndex).toBe(0);
    expect(titleGroupIndex).toBeGreaterThan(tabsRootIndex);
    expect(header.textContent).toContain('+1240');
    expect(header.textContent).toContain('−892');
  });
});
