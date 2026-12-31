// @vitest-environment jsdom
import { act, useEffect, type ReactNode } from 'react';
import { Provider, createStore } from 'jotai';
import { useSessionDiffSummary } from '../src/components/sessions/use-session-diff-summary';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionId } from '@lody/shared';
import { useSessionConversationDiffData } from '../src/components/sessions/use-session-conversation-diff-data';
import type { SessionConversationDiffMode } from '../src/components/sessions/use-session-conversation-diff-data';
import type { SessionFileProvider } from '../src/lib/session-file-provider';
import {
  CodeCollabSessionFileProvider,
  type CodeCollabSessionFileProviderRuntime,
} from '../src/lib/code-collab-session-file-provider';
import { useFileWorkspaceTree } from '../src/hooks/use-code-session';
import { manifestEntryToDiff } from '../src/lib/diff-blob-client';
import { useSessionAllChangesDiffData } from '../src/components/sessions/use-session-all-changes-diff-data';
import { PagedFileViewer } from '../src/components/sessions/paged-file-viewer';
import type { PagedFileSource } from '../src/lib/paged-file-source';

let root: Root | null = null;
let container: HTMLDivElement | null = null;
const README_PATHS = ['README.md'];

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(() => {
  vi.useRealTimers();
  if (root && container) {
    act(() => {
      root?.unmount();
    });
  }
  root = null;
  container?.remove();
  container = null;
});

describe('useSessionConversationDiffData', () => {
  it('loads the full paged Changes list on opening and reopening, without fetching bodies', async () => {
    let files = Array.from({ length: 1_025 }, (_, index) => `src/file-${index}.ts`);
    const secondPage = createDeferred<void>();
    const entered = createDeferred<void>();
    let holdPage = true;
    let bodyReads = 0;
    const provider = new CodeCollabSessionFileProvider({
      allChanges: { 'stale-index.ts': { diff: [1, 1] } },
      runtime: {
        sessionId: 'summary-test' as SessionId,
        diffBlobTransportOptions: async () => ({ supported: true, scope: 'test', persist: false }),
        openDiffManifest: async ({ cursor }: { cursor?: string }) => {
          const offset = Number(cursor ?? 0);
          if (offset === 64 && holdPage) {
            entered.resolve();
            await secondPage.promise;
          }
          return {
            status: 'ok',
            base: 'base',
            entries: files.slice(offset, offset + 64).map((path) => ({
              path,
              status: 'ok',
              base: null,
              head: {
                key: `sha256:${'1'.repeat(64)}`,
                rawBytes: 6,
                format: { encoding: 'utf8' },
              },
              add: 1,
              del: 0,
            })),
            nextCursor: offset + 64 < files.length ? String(offset + 64) : null,
          };
        },
        readDiffBlob: async () => {
          bodyReads++;
          throw new Error('Opening the list must not fetch bodies.');
        },
      } as unknown as CodeCollabSessionFileProviderRuntime,
    });
    const store = createStore();
    let state: ReturnType<typeof useSessionDiffSummary> | undefined;
    function Harness({ visible }: { visible: boolean }) {
      state = useSessionDiffSummary('summary-test' as SessionId, {
        fileProvider: provider,
        refreshChanges: visible,
      });
      return null;
    }
    const view = (visible: boolean) => (
      <Provider store={store}>
        <Harness visible={visible} />
      </Provider>
    );
    render(view(false));
    await flushMicrotasks();
    expect(state?.summary.changeFilePaths).toEqual(['stale-index.ts']);
    rerender(view(true));
    await act(async () => {
      await entered.promise;
    });
    expect(state?.changesReady).toBe(false);
    expect(state?.ready).toBe(true);
    expect(bodyReads).toBe(0);
    await act(async () => {
      secondPage.resolve();
    });
    expect(state?.summary.changeFilePaths).toHaveLength(1_025);
    expect(state?.liveDiffStat).toEqual({ add: 1_025, del: 0, files: 1_025 });
    expect(state?.synced).toBe(true);
    expect(bodyReads).toBe(0);

    rerender(view(false));
    holdPage = false;
    files = ['newly-saved.ts'];
    rerender(view(true));
    await flushMicrotasks();
    expect(state?.summary.changeFilePaths).toEqual(['newly-saved.ts']);
    expect(state?.liveDiffStat).toEqual({ add: 1, del: 0, files: 1 });
    expect(bodyReads).toBe(0);
  });

  it('keeps a partial manifest out of the sidebar and recovers when reopened', async () => {
    let failed = true;
    const provider = new CodeCollabSessionFileProvider({
      allChanges: { 'stale-index.ts': true },
      runtime: {
        sessionId: 'summary-test' as SessionId,
        diffBlobTransportOptions: async () => ({ supported: true, scope: 'test', persist: false }),
        openDiffManifest: async ({ cursor }: { cursor?: string }) => {
          if (cursor)
            return { status: 'error', code: 'permission_denied', message: 'Synthetic refusal.' };
          return {
            status: 'ok',
            entries: [{ path: 'live.ts', status: 'binary', base: null, head: null }],
            nextCursor: failed ? 'page-2' : null,
          };
        },
        readDiffBlob: async () => {
          throw new Error('No bodies needed.');
        },
      } as unknown as CodeCollabSessionFileProviderRuntime,
    });
    let state: ReturnType<typeof useSessionDiffSummary> | undefined;
    function Harness({ visible }: { visible: boolean }) {
      state = useSessionDiffSummary('summary-test' as SessionId, {
        fileProvider: provider,
        refreshChanges: visible,
      });
      return null;
    }
    render(<Harness visible />);
    await flushMicrotasks();
    expect(state?.changesUnavailableMessage).toBe('Synthetic refusal.');
    expect(state?.liveDiffStat).toBeUndefined();
    expect(await provider.listChangedFiles()).toMatchObject({
      files: [{ path: 'stale-index.ts' }],
    });
    rerender(<Harness visible={false} />);
    failed = false;
    rerender(<Harness visible />);
    await flushMicrotasks();
    expect(state?.unavailableMessage).toBeUndefined();
    expect(state?.summary.changeFilePaths).toEqual(['live.ts']);
    expect(state?.liveDiffStat).toEqual({ add: 0, del: 0, files: 1 });
  });

  it('ignores a pending list after closing and reopening Changes', async () => {
    const old = createDeferred<unknown>();
    const entered = createDeferred<void>();
    let pending = true;
    const provider = new CodeCollabSessionFileProvider({
      allChanges: { 'stale-index.ts': true },
      runtime: {
        sessionId: 'summary-test' as SessionId,
        diffBlobTransportOptions: async () => ({ supported: true, scope: 'test', persist: false }),
        openDiffManifest: async () => {
          if (pending) {
            entered.resolve();
            return old.promise;
          }
          return { status: 'ok', entries: [], nextCursor: null };
        },
        readDiffBlob: async () => {
          throw new Error('No bodies needed.');
        },
      } as unknown as CodeCollabSessionFileProviderRuntime,
    });
    let state: ReturnType<typeof useSessionDiffSummary> | undefined;
    function Harness({ visible }: { visible: boolean }) {
      state = useSessionDiffSummary('summary-test' as SessionId, {
        fileProvider: provider,
        refreshChanges: visible,
      });
      return null;
    }
    render(<Harness visible />);
    await act(async () => {
      await entered.promise;
    });
    rerender(<Harness visible={false} />);
    pending = false;
    rerender(<Harness visible />);
    await flushMicrotasks();
    await act(async () => {
      old.resolve({
        status: 'ok',
        entries: [{ path: 'obsolete.ts', status: 'binary', base: null, head: null }],
        nextCursor: null,
      });
    });
    expect(state?.ready).toBe(true);
    expect(state?.summary.changeFilePaths).toEqual([]);
    expect(state?.liveDiffStat).toEqual({ add: 0, del: 0, files: 0 });
    expect(await provider.listChangedFiles()).toMatchObject({ files: [] });
  });

  it('updates the sidebar summary from a completed live Branch manifest without waiting for history', async () => {
    let current = ['live.ts'];
    const provider = new CodeCollabSessionFileProvider({
      allChanges: { 'stale-index.ts': true },
      runtime: {
        sessionId: 'summary-test' as SessionId,
        diffBlobTransportOptions: async () => ({
          supported: true,
          scope: 'synthetic',
          persist: false,
        }),
        openDiffManifest: async ({ scope }: { scope?: string }) => ({
          status: 'ok',
          base: 'base',
          entries: (scope === 'uncommitted' ? [] : current).map((path) => ({
            path,
            status: 'binary',
            base: null,
            head: null,
            add: 1,
            del: 0,
          })),
          nextCursor: null,
        }),
        readDiffBlob: async () => {
          throw new Error('Metadata needs no body.');
        },
      } as unknown as CodeCollabSessionFileProviderRuntime,
    });
    let state: ReturnType<typeof useSessionDiffSummary> | undefined;
    function Harness() {
      const result = useSessionDiffSummary('summary-test' as SessionId, { fileProvider: provider });
      useEffect(() => {
        state = result;
      }, [result]);
      return null;
    }
    render(
      <Provider store={createStore()}>
        <Harness />
      </Provider>
    );
    await flushMicrotasks();
    expect(state?.summary.changeFilePaths).toEqual(['stale-index.ts']);
    await act(async () => {
      await provider.getAllChangesDiff();
    });
    expect(state?.summary.changeFilePaths).toEqual(['live.ts']);
    await act(async () => {
      await provider.getAllChangesDiff(undefined, 'uncommitted');
    });
    expect(state?.summary.changeFilePaths).toEqual(['live.ts']);
    current = [];
    await act(async () => {
      await provider.getAllChangesDiff();
    });
    expect(state?.summary.changeFilePaths).toEqual([]);
  });

  it('retains the coherent old batch during refresh and reuses verified unchanged viewer data', async () => {
    const paths = ['a.ts', 'b.ts'];
    let release!: () => void;
    let started!: () => void;
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    let updated = false;
    const provider = createDiffProvider(async (path) => ({
      status: 'ready',
      path,
      contentKey: path,
      oldSnapshot: { kind: 'text', text: 'old' },
      newSnapshot: { kind: 'text', text: 'new' },
    }));
    provider.getAllChangesDiff = async () => {
      if (updated) {
        started();
        await next;
      }
      return {
        status: 'ready',
        base: updated ? 'new-base' : 'old-base',
        truncated: false,
        entries: paths.map((path) => ({ path, diff: { status: 'deferred', contentKey: path } })),
      };
    };
    let state: ReturnType<typeof useSessionAllChangesDiffData> | undefined;
    function Harness() {
      const result = useSessionAllChangesDiffData({
        sessionId: 'retain-test' as SessionId,
        filePaths: paths,
        loadFilePaths: paths,
        fileProvider: provider,
      });
      useEffect(() => {
        state = result;
      }, [result]);
      return null;
    }
    render(<Harness />);
    await flushMicrotasks();
    const first = state!.resolvedByPath['a.ts'];
    expect(first?.status).toBe('ready');
    updated = true;
    act(() => state!.reload());
    await entered;
    expect(state!.refreshing).toBe(true);
    expect(state!.base).toBe('old-base');
    expect(state!.resolvedByPath['a.ts']).toBe(first);
    await act(async () => {
      release();
      await next;
    });
    await flushMicrotasks();
    expect(state!.base).toBe('new-base');
    expect(state!.refreshing).toBe(false);
    expect(state!.resolvedByPath['a.ts']).toBe(first);
  });

  it('rebinds a historical partial diff to the current runtime after reopening a workspace', async () => {
    const filePath = 'runtime-bound.ts';
    const paths = [filePath];
    const checkpoints = [
      {
        filePath,
        add: 1,
        del: 1,
        cc: {
          v: 1 as const,
          fileId: 'runtime-bound',
          opId: '2:1' as const,
          baseOpId: '1:1' as const,
        },
      },
    ];
    let retired = false;
    const makeProvider = (old: boolean) =>
      createDiffProvider(async () =>
        manifestEntryToDiff(
          {
            path: filePath,
            status: 'ok',
            base: { key: `sha256:${'1'.repeat(64)}`, rawBytes: 7, format: { encoding: 'utf8' } },
            head: { key: `sha256:${'2'.repeat(64)}`, rawBytes: 6, format: { encoding: 'utf8' } },
            hunks: '--- runtime-bound.ts\n+++ runtime-bound.ts\n@@ -1 +1 @@\n-before\n+after\n',
          },
          async (blob) => {
            if (old && retired) throw new Error('Retired workspace runtime');
            return new TextEncoder().encode(blob.key.includes('1111') ? 'before\n' : 'after\n');
          }
        )
      );
    let state: ReturnType<typeof useSessionConversationDiffData> | undefined;
    const props = {
      mode: 'conversation' as const,
      filePaths: paths,
      loadFilePaths: paths,
      fileDiffs: checkpoints,
      onUpdate: (next: ReturnType<typeof useSessionConversationDiffData>) => {
        state = next;
      },
    };
    render(<DiffDataHarness {...props} fileProvider={makeProvider(true)} />);
    await flushMicrotasks();
    const first = state?.resolvedByPath[paths[0]];
    expect(first?.status).toBe('ready-parsed');
    act(() => root!.unmount());
    root = null;
    container?.remove();
    container = null;
    retired = true;
    render(<DiffDataHarness {...props} fileProvider={makeProvider(false)} />);
    await flushMicrotasks();
    const current = state?.resolvedByPath[paths[0]];
    expect(current).not.toBe(first);
    if (current?.status !== 'ready-parsed' || !current.loadDiffFiles)
      throw new Error('Expected current loader.');
    expect(await current.loadDiffFiles(current.fileDiff)).toMatchObject({
      newFile: { contents: 'after\n' },
    });
  });
  it('keeps a legacy daemon result completed during scrolling instead of restarting it', async () => {
    const held = createDeferred<unknown>();
    const negotiated = createDeferred<{ supported: boolean; scope: string; persist: boolean }>();
    let opened = 0;
    const provider = new CodeCollabSessionFileProvider({
      runtime: {
        sessionId: 'session-1' as SessionId,
        diffBlobTransportOptions: () => negotiated.promise,
        openDiffManifest: async () => {
          throw new Error('Legacy manifest called.');
        },
        readDiffBlob: async () => {
          throw new Error('Legacy blob called.');
        },
        openCurrentDiff: async () => {
          opened++;
          return held.promise;
        },
      } as unknown as CodeCollabSessionFileProviderRuntime,
    });
    let state: ReturnType<typeof useSessionConversationDiffData> | undefined;
    const onUpdate = (next: ReturnType<typeof useSessionConversationDiffData>) => {
      state = next;
    };
    render(<DiffDataHarness fileProvider={provider} onUpdate={onUpdate} />);
    await flushMicrotasks();
    expect(provider.supportsCancellableDiffReads).toBe(true);
    rerender(<DiffDataHarness fileProvider={provider} loadPaused onUpdate={onUpdate} />);
    await flushMicrotasks();
    negotiated.resolve({ supported: false, scope: 'synthetic', persist: false });
    await flushMicrotasks();
    expect(provider.supportsCancellableDiffReads).toBe(false);
    held.resolve({
      status: 'ok',
      path: 'README.md',
      oldSnapshot: { kind: 'text', text: { encoding: 'plain', text: 'old\n', rawBytes: 4 } },
      newSnapshot: { kind: 'text', text: { encoding: 'plain', text: 'new\n', rawBytes: 4 } },
      add: 1,
      del: 1,
    });
    await flushMicrotasks();
    expect(state?.resolvedByPath['README.md']).toMatchObject({
      status: 'ready',
      newSnapshot: { text: 'new\n' },
    });
    rerender(<DiffDataHarness fileProvider={provider} onUpdate={onUpdate} />);
    await flushMicrotasks();
    expect(state?.resolvedByPath['README.md']).toMatchObject({
      status: 'ready',
      newSnapshot: { text: 'new\n' },
    });
    expect(opened).toBe(1);
  });

  it('cancels hidden page sequences without publishing their late result and permits reopening', async () => {
    const held = createDeferred<Awaited<ReturnType<SessionFileProvider['getDiff']>>>();
    let signal: AbortSignal | undefined;
    const provider = {
      ...createDiffProvider(async (_path, _turn, _file, options) => {
        signal = options?.signal;
        return held.promise;
      }),
      supportsCancellableDiffReads: true,
    };
    let state: ReturnType<typeof useSessionConversationDiffData> | undefined;
    const onUpdate = (next: ReturnType<typeof useSessionConversationDiffData>) => {
      state = next;
    };
    render(<DiffDataHarness fileProvider={provider} enabled onUpdate={onUpdate} />);
    await flushMicrotasks();
    expect(signal?.aborted).toBe(false);
    rerender(<DiffDataHarness fileProvider={provider} enabled={false} onUpdate={onUpdate} />);
    await flushMicrotasks();
    expect(signal?.aborted).toBe(true);
    held.resolve({
      status: 'ready',
      path: 'README.md',
      oldSnapshot: { kind: 'text', text: 'old' },
      newSnapshot: { kind: 'text', text: 'late' },
    });
    await flushMicrotasks();
    expect(state?.resolvedByPath['README.md']).toBeUndefined();
    const recovered = createDiffProvider(async (path) => ({
      status: 'ready',
      path,
      oldSnapshot: { kind: 'text', text: 'old' },
      newSnapshot: { kind: 'text', text: 'reopened' },
    }));
    rerender(<DiffDataHarness fileProvider={recovered} enabled onUpdate={onUpdate} />);
    await flushMicrotasks();
    expect(state?.resolvedByPath['README.md']).toMatchObject({
      status: 'ready',
      newSnapshot: { text: 'reopened' },
    });
  });

  it('retains an immutable turn snapshot while its provider is rebuilt', async () => {
    const filePath = 'immutable.ts';
    const paths = [filePath];
    const checkpoint = {
      filePath,
      add: 1,
      del: 1,
      cc: {
        v: 1 as const,
        fileId: 'immutable-file',
        opId: '2:9' as const,
        baseOpId: '1:9' as const,
      },
    };
    const provider = createDiffProvider(async (path) => ({
      status: 'ready',
      path,
      oldSnapshot: { kind: 'text', text: 'old' },
      newSnapshot: { kind: 'text', text: 'saved turn' },
    }));
    let state: ReturnType<typeof useSessionConversationDiffData> | undefined;
    const onUpdate = (result: ReturnType<typeof useSessionConversationDiffData>) => {
      state = result;
    };
    const props = {
      mode: 'conversation' as const,
      filePaths: paths,
      loadFilePaths: paths,
      fileDiffs: [checkpoint],
      onUpdate,
    };
    render(<DiffDataHarness {...props} fileProvider={provider} />);
    await flushMicrotasks();
    expect(state?.resolvedByPath[paths[0]]).toMatchObject({
      status: 'ready',
      newSnapshot: { text: 'saved turn' },
    });
    const rebuilt = createDiffProvider(() => new Promise(() => {}));
    rerender(<DiffDataHarness {...props} fileProvider={rebuilt} />);
    await flushMicrotasks();
    expect(state?.resolvedByPath[paths[0]]).toMatchObject({
      status: 'ready',
      newSnapshot: { text: 'saved turn' },
    });
  });
  it('loads All Changes deferred content on visibility and invalidates it for a new live batch', async () => {
    const paths = ['inline.ts', 'deferred.ts'];
    let version = 'first';
    const provider = createDiffProvider(async (path) => ({
      status: 'ready',
      path,
      oldSnapshot: { kind: 'text', text: 'old' },
      newSnapshot: { kind: 'text', text: version },
    }));
    provider.getAllChangesDiff = async () => ({
      status: 'ready',
      base: 'base',
      truncated: false,
      entries: [
        {
          path: paths[0],
          diff: {
            status: 'ready',
            path: paths[0],
            oldSnapshot: { kind: 'text', text: 'old' },
            newSnapshot: { kind: 'text', text: 'inline' },
          },
        },
        { path: paths[1], diff: { status: 'deferred' } },
      ],
    });
    let state: ReturnType<typeof useSessionAllChangesDiffData> | undefined;
    function Harness({ visible, active = true }: { visible: string[]; active?: boolean }) {
      const result = useSessionAllChangesDiffData({
        sessionId: 'all-changes-test' as SessionId,
        filePaths: paths,
        loadFilePaths: visible,
        fileProvider: provider,
        enabled: active,
      });
      useEffect(() => {
        state = result;
      }, [result]);
      return null;
    }
    render(<Harness visible={[paths[0]]} />);
    await flushMicrotasks();
    expect(state?.normalizedPaths).toEqual(['deferred.ts', 'inline.ts']);
    expect(state?.resolvedByPath[paths[0]]).toMatchObject({
      status: 'ready',
      newSnapshot: { text: 'inline' },
    });
    expect(state?.resolvedByPath[paths[1]]).toBeUndefined();
    rerender(<Harness visible={[paths[1]]} />);
    await flushMicrotasks();
    expect(state?.resolvedByPath[paths[1]]).toMatchObject({
      status: 'ready',
      newSnapshot: { text: 'first' },
    });
    rerender(<Harness visible={[paths[1]]} active={false} />);
    version = 'other';
    rerender(<Harness visible={[paths[1]]} />);
    await flushMicrotasks(8);
    expect(state?.resolvedByPath[paths[1]]).toMatchObject({
      status: 'ready',
      newSnapshot: { text: 'other' },
    });
  });
  it('refetches when the All Changes scope changes and renders the returned uncommitted file set', async () => {
    const paths = ['stale-index.ts'];
    const provider = createDiffProvider(async (path) => ({
      status: 'ready',
      path,
      oldSnapshot: { kind: 'text', text: 'old' },
      newSnapshot: { kind: 'text', text: 'new' },
    }));
    provider.getAllChangesDiff = async (_focusPath, scope) => {
      const entry = (path: string) => ({
        path,
        diff: { status: 'unavailable' as const, path, reason: 'metadata-only' as const },
      });
      return {
        status: 'ready',
        base: scope === 'uncommitted' ? 'head' : 'base',
        truncated: false,
        entries:
          scope === 'uncommitted'
            ? [entry('worktree.ts')]
            : [entry('committed.ts'), entry('worktree.ts')],
      };
    };
    let state: ReturnType<typeof useSessionAllChangesDiffData> | undefined;
    function Harness({ scope }: { scope: 'branch' | 'uncommitted' }) {
      const result = useSessionAllChangesDiffData({
        sessionId: 'all-changes-scope-test' as SessionId,
        filePaths: paths,
        fileProvider: provider,
        scope,
      });
      useEffect(() => {
        state = result;
      }, [result]);
      return null;
    }

    render(<Harness scope="branch" />);
    await flushMicrotasks();
    expect(state?.base).toBe('base');
    expect(state?.normalizedPaths).toEqual(['committed.ts', 'worktree.ts']);

    rerender(<Harness scope="uncommitted" />);
    await flushMicrotasks();
    expect(state?.base).toBe('head');
    expect(state?.normalizedPaths).toEqual(['worktree.ts']);
  });

  it('resolves only visible deferred files from a single viewport batch', async () => {
    const prefetched: Array<readonly string[]> = [];
    const provider = {
      kind: 'code-collab',
      getAllChangesDiff: async () => ({
        status: 'ready' as const,
        base: 'main',
        truncated: false,
        entries: [
          { path: 'a.ts', diff: { status: 'deferred' as const } },
          { path: 'b.ts', diff: { status: 'deferred' as const } },
          { path: 'c.ts', diff: { status: 'deferred' as const } },
        ],
      }),
      getDiff: async (path: string) => ({
        status: 'unavailable' as const,
        path,
        reason: 'metadata-only' as const,
      }),
      prefetchViewportDiffs: async (paths: readonly string[]) => {
        prefetched.push(paths);
      },
    } as unknown as SessionFileProvider;

    const visiblePaths = ['a.ts', 'b.ts'];
    let state: ReturnType<typeof useSessionAllChangesDiffData> | undefined;
    function Harness() {
      state = useSessionAllChangesDiffData({
        sessionId: 'session-1' as SessionId,
        filePaths: ['a.ts', 'b.ts', 'c.ts'],
        loadFilePaths: visiblePaths,
        fileProvider: provider,
        enabled: true,
      });
      return null;
    }

    render(<Harness />);
    await flushMicrotasks(8);
    expect(state?.resolvedByPath['a.ts']).toMatchObject({
      status: 'error',
      message: 'Diff is unavailable: metadata-only',
    });
    expect(state?.resolvedByPath['b.ts']).toMatchObject({
      status: 'error',
      message: 'Diff is unavailable: metadata-only',
    });
    expect(state?.resolvedByPath['c.ts']).toBeUndefined();
    expect(prefetched).toEqual([['a.ts', 'b.ts']]);
  });

  it('jumps PagedFileViewer via source.locateLine and exposes explicit onLoadFullForEdit action', async () => {
    const prevResizeObserver = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
    try {
      const readPages: number[] = [];
      const locateLines: number[] = [];
      const onLoadFullForEdit = vi.fn();
      const source: PagedFileSource = {
        sizeBytes: 200_000,
        pageBytes: 65_536,
        async readPage(page) {
          readPages.push(page);
          return `page-${page}-content`;
        },
        async locateLine(line) {
          locateLines.push(line);
          // Byte offset 140_000 lands on page 2 (Math.floor(140_000 / 65_536) === 2)
          return 140_000;
        },
      };

      render(
        <PagedFileViewer
          source={source}
          targetLine={420}
          focusRequestSeq={1}
          onLoadFullForEdit={onLoadFullForEdit}
        />
      );
      await flushMicrotasks(8);
      expect(locateLines).toEqual([420]);
      expect(readPages).toContain(2);

      const loadFullBtn = Array.from(container!.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('Load full file to edit')
      );
      expect(loadFullBtn).toBeDefined();
      act(() => {
        loadFullBtn!.click();
      });
      expect(onLoadFullForEdit).toHaveBeenCalledTimes(1);
    } finally {
      globalThis.ResizeObserver = prevResizeObserver;
    }
  });

  it('hydrates cached turn diffs synchronously on Frame 0 and skips the 1,200ms delay for >16 files with v3 batching', async () => {
    vi.useFakeTimers();
    const manyPaths = Array.from(
      { length: 18 },
      (_, i) => `src/file-${String(i).padStart(2, '0')}.ts`
    );
    const getDiffCalls: string[] = [];
    const prefetchedBatches: Array<readonly string[]> = [];
    const provider = {
      ...createDiffProvider(async (path) => {
        getDiffCalls.push(path);
        return {
          status: 'ready',
          path,
          oldSnapshot: { kind: 'text', text: `old:${path}` },
          newSnapshot: { kind: 'text', text: `new:${path}` },
        };
      }),
      prefetchViewportDiffs: async (paths: readonly string[]) => {
        prefetchedBatches.push(paths);
      },
    } as SessionFileProvider;

    let latest: ReturnType<typeof useSessionConversationDiffData> | undefined;
    render(
      <DiffDataHarness
        mode="conversation"
        filePaths={manyPaths}
        loadFilePaths={manyPaths}
        priorityFilePath={manyPaths[0]}
        fileProvider={provider}
        onUpdate={(next) => {
          latest = next;
        }}
      />
    );
    // Advance only microtasks (0ms wall time): non-priority files must NOT wait 1,200ms!
    await flushMicrotasks(12);
    expect(prefetchedBatches.length).toBeGreaterThan(0);
    expect(getDiffCalls.length).toBeGreaterThanOrEqual(4);
    expect(latest?.resolvedByPath[manyPaths[1]]?.status).toBe('ready');

    // Unmount and remount on the same cached turn: Frame 0 hits resolvedDiffCache synchronously.
    act(() => root!.unmount());
    root = null;
    container?.remove();
    container = null;

    let firstFrame: { hasFile0: boolean; hasFile1: boolean } | null = null;
    const cachedSubset = manyPaths.slice(0, 2);
    const stalledProvider = createDiffProvider(() => new Promise(() => {}));
    function SyncCacheProbe() {
      const result = useSessionConversationDiffData({
        sessionId: 'session-1' as SessionId,
        turnId: 'turn-1',
        mode: 'conversation',
        filePaths: cachedSubset,
        loadFilePaths: cachedSubset,
        fileProvider: stalledProvider,
      });
      if (!firstFrame) {
        firstFrame = {
          hasFile0: result.resolvedByPath[manyPaths[0]]?.status === 'ready',
          hasFile1: result.resolvedByPath[manyPaths[1]]?.status === 'ready',
        };
      }
      return null;
    }
    render(<SyncCacheProbe />);
    expect(firstFrame).toEqual({ hasFile0: true, hasFile1: true });
  });

  it('hydrates useFileWorkspaceTree synchronously from CodeCollabSessionFileProvider.getCachedFiles on Frame 0', () => {
    const provider = new CodeCollabSessionFileProvider({
      files: [
        { path: 'src/index.ts', kind: 'text', sourceState: 'live-readonly' },
        { path: 'README.md', kind: 'text', sourceState: 'live-readonly' },
      ],
    });
    expect(provider.getCachedFiles()).toHaveLength(2);

    let firstFrame: { ready: boolean; rootCount: number } | null = null;
    function TreeProbe() {
      const tree = useFileWorkspaceTree(provider);
      if (!firstFrame) {
        firstFrame = { ready: tree.ready, rootCount: tree.state.length };
      }
      return null;
    }
    render(<TreeProbe />);
    expect(firstFrame).toEqual({ ready: true, rootCount: 2 });
  });
});

function render(node: ReactNode): void {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  rerender(node);
}

function rerender(node: ReactNode): void {
  act(() => {
    root?.render(node);
  });
}

async function flushMicrotasks(rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

function createDeferred<T>(): {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (error: unknown) => void;
} {
  let resolve: ((value: T) => void) | undefined;
  let reject: ((error: unknown) => void) | undefined;
  const promise = new Promise<T>((nextResolve, nextReject) => {
    resolve = nextResolve;
    reject = nextReject;
  });
  if (!resolve || !reject) {
    throw new Error('Failed to create deferred promise');
  }
  return { promise, resolve, reject };
}

function DiffDataHarness({
  fileProvider,
  enabled = true,
  mode = 'base',
  filePaths = README_PATHS,
  loadFilePaths = README_PATHS,
  priorityFilePath = 'README.md',
  loadPaused = false,
  fileDiffs,
  allChangesScope,
  onUpdate,
}: {
  readonly fileProvider: SessionFileProvider;
  readonly enabled?: boolean;
  readonly loadPaused?: boolean;
  readonly mode?: SessionConversationDiffMode;
  readonly filePaths?: string[];
  readonly loadFilePaths?: string[];
  readonly priorityFilePath?: string;
  readonly fileDiffs?: Parameters<typeof useSessionConversationDiffData>[0]['fileDiffs'];
  readonly allChangesScope?: 'branch' | 'uncommitted';
  readonly onUpdate: (result: ReturnType<typeof useSessionConversationDiffData>) => void;
}) {
  const result = useSessionConversationDiffData({
    sessionId: 'session-1' as SessionId,
    turnId: mode === 'base' ? 'all-changes' : 'turn-1',
    mode,
    filePaths,
    loadFilePaths,
    loadPaused,
    priorityFilePath,
    fileDiffs,
    fileProvider,
    allChangesScope,
    enabled,
  });

  useEffect(() => {
    onUpdate(result);
  }, [onUpdate, result]);

  return null;
}

function createDiffProvider(getDiff: SessionFileProvider['getDiff']): SessionFileProvider {
  return {
    kind: 'code-collab',
    getDiff,
  } as SessionFileProvider;
}
