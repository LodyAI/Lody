// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Provider, createStore } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getMachineRoomId,
  getSessionRoomId,
  type MachineId,
  type MachineMeta,
  type ProjectMemberId,
  type SessionId,
  type SessionMeta,
} from '@lody/shared';
import type {
  CodeCollabV3ContextResponse,
  CodeCollabV3DiffRequest,
  CodeCollabV3DiffResponse,
  CodeCollabV3QueryRequest,
  CodeCollabV3QueryResponse,
} from '@lody/shared/code-collab-v3';

const nativeIpc = vi.hoisted(() => ({
  api: undefined as Record<string, (input: never) => Promise<unknown>> | undefined,
  listeners: new Map<string, (message: never) => void>(),
}));
vi.mock('../src/lib/electron-ipc-client', async (original) => ({
  ...(await original<typeof import('../src/lib/electron-ipc-client')>()),
  getIpcServices: () => (nativeIpc.api ? { nativeWorkspaceMeta: nativeIpc.api } : undefined),
  onIpcEvent: (channel: string, listener: (message: never) => void) => {
    nativeIpc.listeners.set(channel, listener);
    return () => nativeIpc.listeners.delete(channel);
  },
}));
vi.mock('../src/hooks/use-session-file-actions', () => ({
  useSessionFileActions: () => ({ buildMarkdownLinkMenuItems: () => [] }),
}));
vi.mock('../src/hooks/use-code-collab-requested-role', () => ({
  useCodeCollabRequestedRole: () => 'read',
}));
vi.mock('../src/components/ai-gui/markdown-renderer', async () => ({
  AgentFileLinkContextMenuItemsContext: (await import('react')).createContext(undefined),
}));

import { machineMetaCacheAtom, sessionMetaCacheAtom } from '../src/atoms/doc-meta';
import { localProbeResultAtom } from '../src/atoms/local-probe';
import { runtimeAtom, type WorkspaceRuntime } from '../src/atoms/runtime';
import { useAgentFileLinkMatch } from '../src/components/ai-gui/agent-file-link-context';
import { MobileProjectFileBrowser } from '../src/components/files/mobile-project-file-browser';
import { FileTreeProviderView } from '../src/components/sessions/components/file-tree-view';
import { SessionAgentFileLinkMenuProvider } from '../src/components/sessions/session-agent-file-link-menu';
import { SessionChangesSidebar } from '../src/components/sessions/session-changes-sidebar';
import { useSessionDiffSummary } from '../src/components/sessions/use-session-diff-summary';
import {
  useCodeCollabSessionFileProvider,
  type UseCodeCollabSessionFileProviderResult,
} from '../src/hooks/use-code-collab-session-file-provider';
import { initI18n } from '../src/i18n';
import {
  createCodeCollabFileIndexCache,
  type CodeCollabFileIndexCache,
} from '../src/lib/code-collab-file-index-cache';
import {
  CodeCollabSessionFileProvider,
  type CodeCollabSessionFileProviderRuntime,
} from '../src/lib/code-collab-session-file-provider';
import {
  CODE_COLLAB_V3_MAX_CHECK_JSON_BATCH_BYTES,
  CODE_COLLAB_V3_MAX_CONCURRENT_RPCS,
  CODE_COLLAB_V3_MAX_EMPTY_SEARCH_HOPS,
  CodeCollabV3ContextClient,
  searchV3MultiRootSessionFiles,
  splitV3CheckPathsByJsonBytes,
  type CodeCollabV3ContextOk,
} from '../src/lib/code-collab-v3';
import { SessionFileQuickOpen } from '../src/components/sessions/session-file-quick-open';
import { clearFileTreeViewStates } from '../src/lib/file-tree-view-state';
import {
  EMPTY_SESSION_FILE_ROOT_MOUNTS,
  type SessionFileRootMounts,
} from '../src/lib/session-file-root-mounts';
import {
  TEST_DIGEST_1 as DIGEST_1,
  createCodeCollabRuntime,
  previewOk,
} from './code-collab-test-helpers';
import { TestCloudPlatformProvider } from './test-platform';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const HOST_A = 'a'.repeat(32);
const HOST_B = 'b'.repeat(32);
const SESSION_ID = 'session-v3-1' as SessionId;
const MACHINE_ID = 'machine-v3-1' as MachineId;

const OK_V3_CONTEXT = (
  capabilities: {
    codeCollabV3LocalBrowse?: 1;
    codeCollabV3LocalDiffList?: 1;
  } = { codeCollabV3LocalBrowse: 1, codeCollabV3LocalDiffList: 1 },
  hostInstance = HOST_A
): CodeCollabV3ContextOk => ({
  status: 'ok',
  hostInstance,
  capabilityGeneration: 1,
  capabilities,
});

const MULTI_ROOT_MOUNTS: SessionFileRootMounts = [
  { rootId: 'member:docs', memberId: 'docs' as ProjectMemberId, mountPath: 'docs' },
  { rootId: 'member:web', memberId: 'web' as ProjectMemberId, mountPath: 'web' },
];

type V3TransportHandlers = {
  requestContext?: () => Promise<CodeCollabV3ContextResponse | null>;
  query?: (params: CodeCollabV3QueryRequest) => Promise<CodeCollabV3QueryResponse | null>;
  diff?: (params: CodeCollabV3DiffRequest) => Promise<CodeCollabV3DiffResponse | null>;
};

function makeV3Client(
  handlers: V3TransportHandlers,
  initialContext: CodeCollabV3ContextOk | null = OK_V3_CONTEXT()
): CodeCollabV3ContextClient {
  return new CodeCollabV3ContextClient({
    sessionId: SESSION_ID,
    initialContext,
    transport: {
      requestContext: () =>
        handlers.requestContext ? handlers.requestContext() : Promise.resolve(initialContext),
      query: (params) => (handlers.query ? handlers.query(params) : Promise.resolve(null)),
      diff: (params) => (handlers.diff ? handlers.diff(params) : Promise.resolve(null)),
    },
  });
}

let root: Root | null = null;
let container: HTMLDivElement | null = null;
const fileIndexCaches: CodeCollabFileIndexCache[] = [];

function createWorkspaceRuntimeWithFlock(overrides: Record<string, unknown>): WorkspaceRuntime {
  const runtime = {
    workspaceId: 'workspace-1',
    workspaceSlug: 'workspace',
    prepareSessionTarget: vi.fn(async () => 'local' as const),
    ...overrides,
  } as unknown as WorkspaceRuntime;
  const handles = new Map<
    string,
    Promise<Awaited<ReturnType<WorkspaceRuntime['repo']['openFlockDoc']>>>
  >();
  const getHandle = (flockDocId: string) => {
    let p = handles.get(flockDocId);
    if (!p) {
      p = runtime.repo.openFlockDoc(flockDocId);
      handles.set(flockDocId, p);
    }
    return p;
  };
  const cache = createCodeCollabFileIndexCache({
    acquireFlockDoc: async (flockDocId) => ({
      flock: (await getHandle(flockDocId)).flock,
      release: async () => undefined,
    }),
    joinFlockDocRoom: async (flockDocId) => (await getHandle(flockDocId)).joinRoom(),
    unloadFlockDoc: async (flockDocId) => {
      handles.delete(flockDocId);
    },
  });
  fileIndexCaches.push(cache);
  return { ...runtime, codeCollabFileIndexCache: cache };
}

beforeEach(async () => {
  await initI18n('en');
  clearFileTreeViewStates();
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
});

afterEach(async () => {
  vi.useRealTimers();
  if (root && container) {
    act(() => {
      root?.unmount();
    });
  }
  root = null;
  container?.remove();
  container = null;
  await Promise.all(fileIndexCaches.splice(0).map((cache) => cache.dispose()));
  clearFileTreeViewStates();
  vi.unstubAllGlobals();
});

function render(node: ReactNode): HTMLDivElement {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root?.render(node);
  });
  return container;
}

async function flushMicrotasks(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

async function click(element: HTMLElement): Promise<void> {
  await act(async () => {
    element.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await Promise.resolve();
  });
}

function makeSyncedFlockRoom() {
  const binding = {
    transportId: 'cloud',
    firstSyncedWithRemote: Promise.resolve(),
    isSyncedWithRemote: () => true,
  };
  return {
    transportId: 'cloud',
    firstSyncedWithRemote: Promise.resolve(),
    isSyncedWithRemote: () => true,
    unsubscribe: vi.fn(async () => {}),
    waitUntilSynced: vi.fn(async () => undefined),
    transportIds: () => ['cloud'],
    subscription: vi.fn(() => binding),
    subscriptions: () => [binding],
  };
}

describe('Code Collab v3 provider, handshake, pagination & UI', () => {
  it('paginates dir lazily on initial open, skips init-directory, preserves symlinks/special, and refreshes visible page 1 with ifRevision only', async () => {
    const queryCalls: CodeCollabV3QueryRequest[] = [];
    const initDirectory = vi.fn(async () => ({ status: 'ok' as const, files: [] }));
    let rev = 'rev-1';
    let page1Files: Array<{ name: string; kind: 'dir' | 'file' | 'symlink' | 'special' }> = [
      { name: 'src', kind: 'dir' },
      { name: 'README.md', kind: 'file' },
      { name: 'link', kind: 'symlink' },
    ];

    const v3Client = makeV3Client(
      {
        query: async (params) => {
          queryCalls.push(params);
          if (params.kind !== 'dir') {
            return {
              status: 'ok',
              revision: rev,
              entries: [],
              nextCursor: null,
              coverage: 'complete',
              consistency: 'live',
            };
          }
          if (params.cursor === 'page-2') {
            return {
              status: 'ok',
              revision: rev,
              entries: [
                { name: 'z-last.ts', kind: 'file' },
                { error: 'item_too_large', itemId: 'giant' },
              ],
              nextCursor: null,
              coverage: 'limited',
              limitedReason: 'entry_limit',
              consistency: 'live',
            };
          }
          if (params.ifRevision === rev) {
            return { status: 'unchanged', revision: rev };
          }
          return {
            status: 'ok',
            revision: rev,
            entries: page1Files,
            nextCursor: 'page-2',
            coverage: 'partial',
            consistency: 'live',
          };
        },
      },
      OK_V3_CONTEXT({ codeCollabV3LocalBrowse: 1 })
    );

    const provider = new CodeCollabSessionFileProvider({
      runtime: {
        ...createCodeCollabRuntime({ initDirectory }),
        v3: { client: v3Client, mounts: EMPTY_SESSION_FILE_ROOT_MOUNTS },
      } as CodeCollabSessionFileProviderRuntime,
    });

    await provider.initializeDirectory('');
    expect(initDirectory).not.toHaveBeenCalled();
    expect(queryCalls).toHaveLength(1);
    expect(queryCalls[0]).toMatchObject({
      kind: 'dir',
      path: '',
      rootId: 'main',
      limit: 64,
    });
    expect(
      queryCalls[0] && 'cursor' in queryCalls[0] ? queryCalls[0].cursor : undefined
    ).toBeUndefined();

    expect(provider.getDirectoryPagingState('')).toMatchObject({
      hasMore: true,
      coverage: 'partial',
    });

    const listedBefore = await provider.listFiles();
    expect(listedBefore.map((e) => e.path)).toEqual(['link', 'README.md', 'src']);

    await provider.refreshVisibleDirectories(['']);
    expect(
      queryCalls[1] && 'ifRevision' in queryCalls[1] ? queryCalls[1].ifRevision : undefined
    ).toBe('rev-1');
    expect(
      queryCalls[1] && 'cursor' in queryCalls[1] ? queryCalls[1].cursor : undefined
    ).toBeUndefined();
    expect(provider.getDirectoryPagingState('')?.hasMore).toBe(true);

    await provider.loadMoreDirectory('');
    expect(queryCalls[2] && 'cursor' in queryCalls[2] ? queryCalls[2].cursor : undefined).toBe(
      'page-2'
    );
    expect(
      queryCalls[2] && 'ifRevision' in queryCalls[2] ? queryCalls[2].ifRevision : undefined
    ).toBeUndefined();
    expect(provider.getDirectoryPagingState('')).toMatchObject({
      hasMore: false,
      coverage: 'limited',
      limitedReason: 'entry_limit',
    });
    expect((await provider.listFiles()).map((e) => e.path)).toContain('z-last.ts');

    rev = 'rev-2';
    page1Files = [{ name: 'added.ts', kind: 'file' }, ...page1Files];
    await provider.refreshVisibleDirectories(['']);
    expect((await provider.listFiles()).map((e) => e.path)).toContain('added.ts');
  });

  it('recovers once on context_mismatch by refreshing context and clearing cursors, and stops on repeated mismatch', async () => {
    let contextCalls = 0;
    let queryCalls = 0;

    const v3Client = makeV3Client(
      {
        requestContext: async () => {
          contextCalls += 1;
          return OK_V3_CONTEXT({ codeCollabV3LocalBrowse: 1 }, HOST_B);
        },
        query: async (params) => {
          queryCalls += 1;
          if (params.hostInstance === HOST_A) {
            return { status: 'error', code: 'context_mismatch' };
          }
          return {
            status: 'ok',
            revision: 'rev-b',
            entries: [{ name: 'restarted.ts', kind: 'file' }],
            nextCursor: null,
            coverage: 'complete',
            consistency: 'live',
          };
        },
      },
      OK_V3_CONTEXT({ codeCollabV3LocalBrowse: 1 }, HOST_A)
    );

    const provider = new CodeCollabSessionFileProvider({
      runtime: {
        ...createCodeCollabRuntime(),
        v3: { client: v3Client, mounts: EMPTY_SESSION_FILE_ROOT_MOUNTS },
      } as CodeCollabSessionFileProviderRuntime,
    });

    await provider.initializeDirectory('');
    expect(contextCalls).toBe(1);
    expect(queryCalls).toBe(2);
    expect((await provider.listFiles()).map((e) => e.path)).toEqual(['restarted.ts']);

    let loopContextCalls = 0;
    let loopQueryCalls = 0;
    const alwaysMismatchClient = makeV3Client(
      {
        requestContext: async () => {
          loopContextCalls += 1;
          return OK_V3_CONTEXT({ codeCollabV3LocalBrowse: 1 }, HOST_B);
        },
        query: async () => {
          loopQueryCalls += 1;
          return { status: 'error', code: 'context_mismatch' };
        },
      },
      OK_V3_CONTEXT({ codeCollabV3LocalBrowse: 1 }, HOST_A)
    );
    const badProvider = new CodeCollabSessionFileProvider({
      runtime: {
        ...createCodeCollabRuntime(),
        v3: { client: alwaysMismatchClient, mounts: EMPTY_SESSION_FILE_ROOT_MOUNTS },
      } as CodeCollabSessionFileProviderRuntime,
    });
    await expect(badProvider.initializeDirectory('')).rejects.toBeDefined();
    expect(loopContextCalls).toBe(1);
    expect(loopQueryCalls).toBe(2);
  });

  it('truncates v3 search q cleanly at <=512 UTF-8 bytes, merges ranked multi-root results deterministically, isolates root failures, and chunks check <=96KiB', async () => {
    const observedQueries: string[] = [];
    const checkBatches: Array<{ rootId: string; count: number; bytes: number }> = [];
    let docsShouldFail = false;

    const v3Client = makeV3Client(
      {
        query: async (params) => {
          if (params.kind === 'search') {
            observedQueries.push(params.q);
            if (params.rootId === 'main') {
              return {
                status: 'ok',
                revision: 'r-main',
                order: 'ranked',
                rankProfile: 'fuzzy-v1',
                entries: [
                  { path: 'z.ts', score: 10 },
                  { path: 'a.ts', score: 10 },
                ],
                nextCursor: null,
                coverage: 'complete',
                consistency: 'live',
              };
            }
            if (params.rootId === 'member:web') {
              return {
                status: 'ok',
                revision: 'r-web',
                order: 'ranked',
                rankProfile: 'fuzzy-v1',
                entries: [{ path: 'web-top.ts', score: 25 }],
                nextCursor: null,
                coverage: 'complete',
                consistency: 'live',
              };
            }
            if (docsShouldFail) {
              return { status: 'error', code: 'unavailable' };
            }
            return {
              status: 'ok',
              revision: 'r-docs',
              order: 'ranked',
              rankProfile: 'fuzzy-v1',
              entries: [{ path: 'docs-mid.md', score: 10 }],
              nextCursor: null,
              coverage: 'complete',
              consistency: 'live',
            };
          }
          if (params.kind === 'check') {
            const bytes = params.paths.reduce(
              (sum, p) => sum + new TextEncoder().encode(p).byteLength,
              0
            );
            checkBatches.push({ rootId: params.rootId, count: params.paths.length, bytes });
            if (params.paths.length > 4) {
              return { status: 'error', code: 'budget_too_small' };
            }
            return {
              status: 'ok',
              revision: 'r-check',
              entries: params.paths.map((p, index) => ({
                index,
                kind:
                  p === 'missing.ts'
                    ? ('missing' as const)
                    : p === 'busy.ts'
                      ? ('unavailable' as const)
                      : ('file' as const),
              })),
              nextCursor: null,
              coverage: 'complete',
              consistency: 'live',
            };
          }
          return {
            status: 'ok',
            revision: 'r-dir',
            entries: [],
            nextCursor: null,
            coverage: 'complete',
            consistency: 'live',
          };
        },
      },
      OK_V3_CONTEXT({ codeCollabV3LocalBrowse: 1 })
    );

    const provider = new CodeCollabSessionFileProvider({
      runtime: {
        ...createCodeCollabRuntime(),
        v3: { client: v3Client, mounts: MULTI_ROOT_MOUNTS },
      } as CodeCollabSessionFileProviderRuntime,
    });

    const longUtf8 = '中'.repeat(180);
    const rankedMatches = await provider.searchFiles(longUtf8);
    expect(new TextEncoder().encode(observedQueries[0]!).byteLength).toBeLessThanOrEqual(512);
    expect(rankedMatches.map((m) => m.path)).toEqual([
      'web/web-top.ts',
      'a.ts',
      'z.ts',
      'docs/docs-mid.md',
    ]);

    docsShouldFail = true;
    const isolatedMatches = await provider.searchFiles('mid');
    expect(isolatedMatches.map((m) => m.path)).toContain('web/web-top.ts');
    expect(isolatedMatches.map((m) => m.path)).toContain('a.ts');
    expect(isolatedMatches.map((m) => m.path)).not.toContain('docs/docs-mid.md');

    const checkTargets = Array.from({ length: 8 }, (_, idx) => `file-${idx}.ts`).concat([
      'missing.ts',
      'busy.ts',
      'x'.repeat(5000), // > 4096 UTF-8 bytes ignored safely
    ]);
    const checked = await provider.checkPaths(checkTargets);
    expect(checkBatches.some((b) => b.bytes <= 96 * 1024 && b.count <= 4)).toBe(true);
    expect(checked?.existing).toContain('file-0.ts');
    expect(checked?.existing).not.toContain('missing.ts');
    expect(checked?.existing).not.toContain('busy.ts');
    expect(checked?.existing).not.toContain('x'.repeat(5000));
  });

  it('implements v3 DiffList pagination, isolates non-git uncommitted member roots, preserves equal-stat version changes, and sets activateDiffIndex=false on getDiff', async () => {
    let turnExpired = false;
    const diffCalls: CodeCollabV3DiffRequest[] = [];
    const initDirectory = vi.fn(async () => ({ status: 'ok' as const, files: [] }));
    const openDiffManifest = vi.fn(async () => {
      throw new Error('v3 DiffList must not call openDiffManifest');
    });
    let branchRev = 'diff-rev-1';
    let fileVersion = 'ver-1';

    const v3Client = makeV3Client(
      {
        diff: async (params) => {
          diffCalls.push(params);
          if (params.source.kind === 'turn') {
            if (turnExpired) return { status: 'error', code: 'turn_unavailable' };
            if (params.rootId === 'main') {
              return { status: 'error', code: 'turn_unavailable' };
            }
            if (params.rootId === 'member:docs') {
              return { status: 'error', code: 'unavailable' };
            }
            return {
              status: 'ok',
              revision: 'turn-rev',
              comparisonId: 'turn-cmp',
              entries: [
                { path: params.cursor ? 'z.ts' : 'web-turn.ts', status: 'ok', add: 2, del: 1 },
              ],
              nextCursor: params.cursor ? null : 'turn-p2',
              coverage: params.cursor ? 'complete' : 'partial',
              consistency: 'snapshot',
            };
          }
          if (params.rootId === 'member:docs') {
            return { status: 'error', code: 'unavailable' };
          }
          if (params.rootId === 'member:web') {
            return {
              status: 'ok',
              revision: 'web-rev',
              comparisonId: 'cmp-branch',
              base: 'origin/main',
              entries: [{ path: 'index.ts', status: 'ok', add: 1, del: 1, version: 'w1' }],
              nextCursor: null,
              coverage: 'complete',
              consistency: 'snapshot',
            };
          }
          if (params.cursor === 'diff-p2') {
            return {
              status: 'ok',
              revision: branchRev,
              comparisonId: 'cmp-branch',
              base: 'origin/main',
              entries: [{ path: 'b.ts', status: 'ok', add: 4, del: 2, version: 'vb1' }],
              nextCursor: null,
              coverage: 'complete',
              consistency: 'snapshot',
            };
          }
          if (params.ifRevision === branchRev) {
            return { status: 'unchanged', revision: branchRev };
          }
          return {
            status: 'ok',
            revision: branchRev,
            comparisonId: 'cmp-branch',
            base: 'origin/main',
            entries: [{ path: 'a.ts', status: 'ok', add: 1, del: 0, version: fileVersion }],
            nextCursor: 'diff-p2',
            coverage: 'partial',
            consistency: 'snapshot',
          };
        },
      },
      OK_V3_CONTEXT({ codeCollabV3LocalDiffList: 1 })
    );

    const runtime = {
      ...createCodeCollabRuntime({
        initDirectory,
        previewFile: async (pathOrFileId: string) => previewOk(pathOrFileId, 'base', DIGEST_1),
      }),
      openDiffManifest,
      readDiffBlob: async () => ({ status: 'unavailable' as const, reason: 'missing' }),
      saveText: async () => ({ status: 'ok' as const, baseDigest: DIGEST_1 }),
      v3: { client: v3Client, mounts: MULTI_ROOT_MOUNTS },
    } as unknown as CodeCollabSessionFileProviderRuntime;

    const provider = new CodeCollabSessionFileProvider({ runtime });
    expect(provider.supportsV3DiffList).toBe(true);

    const first = await provider.refreshChangedFiles();
    expect(first.status).toBe('ready');
    if (first.status === 'ready') {
      expect(first.files.map((f) => f.path)).toEqual(['a.ts', 'web/index.ts']);
    }
    expect(provider.getChangedFilesPagingState()).toMatchObject({
      hasMore: true,
      coverage: 'limited',
    });

    diffCalls.length = 0;
    const allUncommitted = await provider.getAllChangesDiff(undefined, 'uncommitted');
    expect(allUncommitted.status).toBe('ready');
    if (allUncommitted.status === 'ready') {
      expect(allUncommitted.entries.map((e) => e.path)).toEqual(['a.ts', 'web/index.ts']);
    }

    const second = await provider.loadMoreChangedFiles();
    expect(second.status).toBe('ready');
    if (second.status === 'ready') {
      expect(second.files.map((f) => f.path)).toContain('b.ts');
    }
    expect(provider.getChangedFilesPagingState()).toMatchObject({
      hasMore: false,
      isComplete: false,
      coverage: 'limited',
    });

    let notifications = 0;
    const unsub = provider.subscribeChangedFiles(() => {
      notifications += 1;
    });
    branchRev = 'diff-rev-2';
    fileVersion = 'ver-2';
    await provider.refreshChangedFiles();
    expect(notifications).toBe(1);
    unsub();

    diffCalls.length = 0;
    const turnChanges = await provider.listChangedFiles('turn-missing');
    expect(turnChanges.status).toBe('ready');
    if (turnChanges.status === 'ready') {
      expect(turnChanges.files.map((f) => f.path)).toEqual(['web/web-turn.ts']);
    }
    if (turnChanges.status !== 'ready' || !turnChanges.loadMore)
      throw new Error('missing Turn continuation');
    const continued = await turnChanges.loadMore();
    expect(continued).toMatchObject({
      status: 'ready',
      coverage: 'limited',
      files: [{ path: 'web/web-turn.ts' }, { path: 'web/z.ts' }],
    });
    turnExpired = true;
    expect(await turnChanges.loadMore()).toMatchObject({
      status: 'unavailable',
      reason: 'metadata-only',
    });
    expect(await provider.listChangedFiles('turn-missing')).toMatchObject({
      status: 'unavailable',
      reason: 'metadata-only',
    });
    expect(diffCalls.every((c) => c.source.kind === 'turn')).toBe(true);

    await provider.getDiff('a.ts');
    expect(initDirectory).not.toHaveBeenCalled();
    expect(openDiffManifest).not.toHaveBeenCalled();
  });

  it('keeps the latest search cursors and never loses hits at a root boundary', async () => {
    let resume!: () => void;
    const first = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const client = makeV3Client({
      query: async (params) => {
        if (params.kind !== 'search') throw new Error('Expected search');
        if (params.q === 'old') await first;
        const start = Number(params.cursor ?? 0);
        const end = Math.min(40, start + (params.limit ?? 64));
        return {
          status: 'ok',
          revision: 'r1',
          consistency: 'snapshot',
          order: 'ranked',
          rankProfile: 'r',
          coverage: end < 40 ? 'partial' : 'complete',
          nextCursor: end < 40 ? String(end) : null,
          entries: Array.from({ length: end - start }, (_, i) => ({
            path: params.q + (start + i) + '.ts',
            score: 1,
          })),
        };
      },
    });
    const provider = new CodeCollabSessionFileProvider({
      runtime: { ...createCodeCollabRuntime(), v3: { client, mounts: MULTI_ROOT_MOUNTS } },
    });
    const old = provider.searchFiles('old');
    const page = await provider.searchFiles('new');
    resume();
    await old;
    expect(page.length).toBeLessThanOrEqual(64);
    expect(provider.getSearchPagingState('new')?.hasMore).toBe(true);
    const hits = await provider.loadMoreSearchFiles('new');
    expect(new Set(hits.map((hit) => hit.path)).size).toBe(120);
    expect(provider.getSearchPagingState('new')?.hasMore).toBe(false);
  });

  it('does not let closing one Changes view cancel another view of the same comparison', async () => {
    let resume!: () => void;
    const gate = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const client = makeV3Client({
      diff: async () => {
        await gate;
        return {
          status: 'ok',
          revision: 'r1',
          comparisonId: 'c1',
          consistency: 'snapshot',
          entries: [{ path: 'current.ts', status: 'ok' }],
          coverage: 'complete',
          nextCursor: null,
        };
      },
    });
    const provider = new CodeCollabSessionFileProvider({
      runtime: { ...createCodeCollabRuntime(), v3: { client, mounts: [] } },
    });
    const controller = new AbortController();
    const panel = provider.getAllChangesDiff(undefined, undefined, controller.signal);
    const sidebar = provider.refreshChangedFiles();
    controller.abort();
    resume();
    expect(await panel).toMatchObject({ status: 'unavailable' });
    expect(await sidebar).toMatchObject({ status: 'ready', files: [{ path: 'current.ts' }] });
  });

  it('reopens stale comparisons, preserves unchanged loaded pages and discards denied snapshots', async () => {
    let revision = 'old';
    let denied = false;
    const client = makeV3Client({
      diff: async ({ cursor, ifRevision }) => {
        if (denied) return { status: 'error', code: 'permission_denied' };
        if (cursor && cursor !== revision) return { status: 'error', code: 'stale' };
        if (ifRevision === revision) return { status: 'unchanged', revision };
        return {
          status: 'ok',
          revision,
          comparisonId: revision,
          entries: [{ path: revision + (cursor ? '-second.ts' : '-first.ts'), status: 'ok' }],
          consistency: 'snapshot',
          coverage: cursor ? 'complete' : 'partial',
          nextCursor: cursor ? null : revision,
        };
      },
    });
    const provider = new CodeCollabSessionFileProvider({
      runtime: { ...createCodeCollabRuntime(), v3: { client, mounts: [] } },
    });
    await provider.refreshChangedFiles();
    revision = 'new';
    expect(await provider.loadMoreChangedFiles()).toMatchObject({
      status: 'ready',
      files: [{ path: 'new-first.ts' }],
    });
    await provider.loadMoreChangedFiles();
    expect(await provider.getAllChangesDiff()).toMatchObject({
      status: 'ready',
      entries: [{ path: 'new-first.ts' }, { path: 'new-second.ts' }],
    });
    revision = 'latest';
    await provider.refreshChangedFiles();
    denied = true;
    expect(await provider.loadMoreChangedFiles()).toMatchObject({
      status: 'unavailable',
      reason: 'permission-denied',
    });
    expect(provider.getChangedFilesPagingState()).toBeNull();
    expect(await provider.listChangedFiles()).toEqual({ status: 'ready', files: [] });
  });

  it.each(['unsupported', 'permission_denied', 'unavailable', 'exception'] as const)(
    'uses the old index for Quick Open only on explicit local incompatibility (%s)',
    async (outcome) => {
      const store = createStore();
      store.set(localProbeResultAtom, { machineId: MACHINE_ID } as never);
      store.set(sessionMetaCacheAtom, {
        [getSessionRoomId(SESSION_ID)]: {
          id: SESSION_ID,
          machineId: MACHINE_ID,
          userId: 'user-1',
        } as SessionMeta,
      });
      const openFlockDoc = vi.fn(async () => ({
        flock: {
          scan: () => [{ key: ['legacy.ts'], value: { kind: 'file' } }],
          subscribe: () => vi.fn(),
        },
        joinRoom: async () => makeSyncedFlockRoom(),
      }));
      const index = vi.fn(async () => ({
        status: 'ok',
        ownerSessionId: SESSION_ID,
        fileIndex: { 'legacy.ts': { kind: 'file' } },
        updatedAtMs: 123,
      }));
      store.set(
        runtimeAtom,
        createWorkspaceRuntimeWithFlock({
          repo: { openFlockDoc },
          requestLocalCodeCollabFileIndex: index,
          requestLocalCodeCollabV3Context: async () => {
            if (outcome === 'exception') throw new Error('offline');
            return outcome === 'unsupported' ? null : { status: 'error', code: outcome };
          },
        })
      );
      const states: UseCodeCollabSessionFileProviderResult[] = [];
      function Harness() {
        states.push(
          useCodeCollabSessionFileProvider({
            workspaceId: 'ws-legacy',
            sessionId: SESSION_ID,
            machineId: MACHINE_ID,
            acquireBrowseIndex: false,
            acquireDiffIndex: false,
            acquireFileIndex: false,
          })
        );
        return null;
      }
      render(createElement(Provider, { store }, createElement(Harness)));
      await flushMicrotasks();
      const latest = states.at(-1);
      if (outcome === 'unsupported') {
        expect(await latest?.provider?.listFiles()).toMatchObject([{ path: 'legacy.ts' }]);
      } else {
        expect(latest).toMatchObject({ status: 'error', provider: null });
        expect(states.every((state) => !state.provider)).toBe(true);
        expect(index).not.toHaveBeenCalled();
        expect(openFlockDoc).not.toHaveBeenCalled();
      }
    }
  );

  it('negotiates Local v3 capabilities in useCodeCollabSessionFileProvider with zero Flock/get-file-index/init-directory while leaving Cloud and legacy untouched', async () => {
    const store = createStore();
    store.set(localProbeResultAtom, { machineId: MACHINE_ID } as never);
    store.set(machineMetaCacheAtom, {
      [getMachineRoomId(MACHINE_ID)]: {
        id: MACHINE_ID,
        protocolCapabilities: { codeCollabOnDemandQueries: 1 },
      } as unknown as MachineMeta,
    });
    store.set(sessionMetaCacheAtom, {
      [getSessionRoomId(SESSION_ID)]: {
        id: SESSION_ID,
        machineId: MACHINE_ID,
        userId: 'user-1',
      } as SessionMeta,
    });

    const openFlockDoc = vi.fn(async () => ({
      flock: { scan: vi.fn(() => []), subscribe: vi.fn(() => vi.fn()) },
      joinRoom: vi.fn(async () => makeSyncedFlockRoom()),
    }));
    const requestLocalCodeCollabFileIndex = vi.fn(async () => ({ ok: true }));
    const initDirectory = vi.fn(async () => ({ status: 'ok' as const, files: [] }));
    const requestLocalCodeCollabV3Context = vi.fn(async () => OK_V3_CONTEXT());
    const requestLocalCodeCollabV3Query = vi.fn(async (): Promise<CodeCollabV3QueryResponse> => ({
      status: 'ok',
      revision: 'r1',
      entries: [{ name: 'index.ts', kind: 'file' }],
      nextCursor: null,
      coverage: 'complete',
      consistency: 'live',
    }));
    const requestLocalCodeCollabV3Diff = vi.fn(async (): Promise<CodeCollabV3DiffResponse> => ({
      status: 'ok',
      revision: 'd1',
      comparisonId: 'c1',
      entries: [{ path: 'index.ts', status: 'ok', add: 1, del: 0 }],
      nextCursor: null,
      coverage: 'complete',
      consistency: 'snapshot',
    }));

    store.set(
      runtimeAtom,
      createWorkspaceRuntimeWithFlock({
        repo: { openFlockDoc },
        requestLocalCodeCollabFileIndex,
        requestCodeCollabInitDirectory: initDirectory,
        getDiffBlobTransportOptions: async () => ({
          supported: true,
          scope: 'branch',
          persist: false,
        }),
        requestCodeCollabOpenDiffManifest: async () => ({
          status: 'ok',
          base: 'origin/main',
          entries: [
            {
              path: 'index.ts',
              status: 'ok',
              base: null,
              head: null,
            },
          ],
          nextCursor: null,
        }),
        requestCodeCollabReadBlob: async () => ({ status: 'unavailable', reason: 'missing' }),
        requestLocalCodeCollabV3Context,
        requestLocalCodeCollabV3Query,
        requestLocalCodeCollabV3Diff,
      })
    );

    const updates: UseCodeCollabSessionFileProviderResult[] = [];
    function Harness() {
      const result = useCodeCollabSessionFileProvider({
        workspaceId: 'ws-local',
        sessionId: SESSION_ID,
        enabled: true,
        acquireFileIndex: true,
        acquireBrowseIndex: true,
        acquireDiffIndex: true,
        machineId: MACHINE_ID,
        requestedByUserId: 'user-1',
      });
      updates.push(result);
      return null;
    }

    render(createElement(Provider, { store }, createElement(Harness)));
    await flushMicrotasks();

    const latest = updates.at(-1);
    expect(latest?.status).toBe('ready');
    expect(Boolean(latest?.handshakePending)).toBe(false);
    const localProvider = latest?.provider as CodeCollabSessionFileProvider | null;
    expect(localProvider?.supportsV3Browse).toBe(true);
    expect(localProvider?.supportsV3DiffList).toBe(true);
    await localProvider?.getDiff('index.ts');
    expect(openFlockDoc).not.toHaveBeenCalled();
    expect(requestLocalCodeCollabFileIndex).not.toHaveBeenCalled();
    expect(initDirectory).not.toHaveBeenCalled();

    const partialStore = createStore();
    const partialFlock = vi.fn(async () => ({
      flock: { scan: vi.fn(() => []), subscribe: vi.fn(() => vi.fn()) },
      joinRoom: vi.fn(async () => makeSyncedFlockRoom()),
    }));
    const partialFi = vi.fn(async () => ({ ok: true }));
    partialStore.set(machineMetaCacheAtom, {
      [getMachineRoomId(MACHINE_ID)]: {
        id: MACHINE_ID,
        protocolCapabilities: {},
      } as unknown as MachineMeta,
    });
    partialStore.set(sessionMetaCacheAtom, {
      [getSessionRoomId(SESSION_ID)]: {
        id: SESSION_ID,
        machineId: MACHINE_ID,
        userId: 'user-1',
      } as SessionMeta,
    });
    partialStore.set(
      runtimeAtom,
      createWorkspaceRuntimeWithFlock({
        repo: { openFlockDoc: partialFlock },
        requestLocalCodeCollabFileIndex: partialFi,
        requestLocalCodeCollabV3Context: vi.fn(async () =>
          OK_V3_CONTEXT({ codeCollabV3LocalBrowse: 1 })
        ),
        requestLocalCodeCollabV3Query,
      })
    );
    const partialUpdates: UseCodeCollabSessionFileProviderResult[] = [];
    function PartialBrowseHarness() {
      partialUpdates.push(
        useCodeCollabSessionFileProvider({
          workspaceId: 'ws-partial',
          sessionId: SESSION_ID,
          enabled: true,
          acquireFileIndex: true,
          acquireBrowseIndex: true,
          acquireDiffIndex: false,
          machineId: MACHINE_ID,
          requestedByUserId: 'user-1',
        })
      );
      return null;
    }
    act(() => {
      root?.unmount();
    });
    render(createElement(Provider, { store: partialStore }, createElement(PartialBrowseHarness)));
    await flushMicrotasks();
    const partialProvider = partialUpdates.at(-1)?.provider as CodeCollabSessionFileProvider | null;
    expect(partialProvider?.supportsV3Browse).toBe(true);
    expect(partialProvider?.supportsV3DiffList).toBe(false);
    expect(partialFlock).not.toHaveBeenCalled();
    expect(partialFi).not.toHaveBeenCalled();

    const cloudStore = createStore();
    const cloudV3Context = vi.fn(async () => OK_V3_CONTEXT());
    const cloudOpenFlock = vi.fn(async () => ({
      flock: { scan: vi.fn(() => []), subscribe: vi.fn(() => vi.fn()) },
      joinRoom: vi.fn(async () => makeSyncedFlockRoom()),
    }));
    cloudStore.set(machineMetaCacheAtom, {
      [getMachineRoomId(MACHINE_ID)]: {
        id: MACHINE_ID,
        protocolCapabilities: {},
      } as unknown as MachineMeta,
    });
    cloudStore.set(sessionMetaCacheAtom, {
      [getSessionRoomId(SESSION_ID)]: {
        id: SESSION_ID,
        machineId: MACHINE_ID,
        userId: 'user-1',
      } as SessionMeta,
    });
    cloudStore.set(
      runtimeAtom,
      createWorkspaceRuntimeWithFlock({
        prepareSessionTarget: vi.fn(async () => 'cloud' as const),
        repo: { openFlockDoc: cloudOpenFlock },
        requestLocalCodeCollabV3Context: cloudV3Context,
      })
    );
    const cloudUpdates: UseCodeCollabSessionFileProviderResult[] = [];
    function CloudHarness() {
      cloudUpdates.push(
        useCodeCollabSessionFileProvider({
          workspaceId: 'ws-cloud',
          sessionId: SESSION_ID,
          enabled: true,
          acquireFileIndex: true,
          machineId: MACHINE_ID,
          requestedByUserId: 'user-1',
        })
      );
      return null;
    }
    act(() => {
      root?.unmount();
    });
    render(createElement(Provider, { store: cloudStore }, createElement(CloudHarness)));
    await flushMicrotasks();

    expect(cloudV3Context).not.toHaveBeenCalled();
    expect(cloudOpenFlock).toHaveBeenCalledTimes(1);
    const cloudProvider = cloudUpdates.at(-1)?.provider as CodeCollabSessionFileProvider | null;
    expect(cloudProvider?.supportsV3Browse).toBe(false);
    expect(cloudProvider?.supportsV3DiffList).toBe(false);
  });

  it('uses Local v3-query(check) in SessionAgentFileLinkMenuProvider without subscribing to Flock', async () => {
    vi.useFakeTimers();
    const store = createStore();
    const openFlockDoc = vi.fn(async () => ({
      flock: { scan: vi.fn(() => []), subscribe: vi.fn(() => vi.fn()) },
      joinRoom: vi.fn(async () => makeSyncedFlockRoom()),
    }));
    const queryCalls: CodeCollabV3QueryRequest[] = [];
    store.set(
      runtimeAtom,
      createWorkspaceRuntimeWithFlock({
        repo: { openFlockDoc },
        requestLocalCodeCollabV3Context: async () => OK_V3_CONTEXT({ codeCollabV3LocalBrowse: 1 }),
        requestLocalCodeCollabV3Query: async (
          _machineId: string,
          params: CodeCollabV3QueryRequest
        ) => {
          queryCalls.push(params);
          if (params.kind !== 'check') return null;
          return {
            status: 'ok',
            revision: 'check-1',
            entries: params.paths.map((_, index) => ({ index, kind: 'file' as const })),
            nextCursor: null,
            coverage: 'complete',
            consistency: 'live',
          };
        },
        requestLocalCodeCollabV3Diff: async () => null,
      })
    );

    const session = {
      id: SESSION_ID,
      machineId: MACHINE_ID,
      userId: 'user-1',
      createdAt: '2026-09-17T00:00:00.000Z',
    } as SessionMeta;

    let resolved: ReturnType<typeof useAgentFileLinkMatch> | undefined;
    function Probe() {
      resolved = useAgentFileLinkMatch('src/app.ts');
      return null;
    }

    render(
      createElement(
        TestCloudPlatformProvider,
        null,
        createElement(
          Provider,
          { store },
          createElement(SessionAgentFileLinkMenuProvider, {
            session,
            children: createElement(Probe),
          })
        )
      )
    );
    await flushMicrotasks();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(25);
    });
    await flushMicrotasks();

    expect(openFlockDoc).not.toHaveBeenCalled();
    expect(queryCalls.some((q) => q.kind === 'check' && q.paths.includes('src/app.ts'))).toBe(true);
    expect(resolved).toMatchObject({ matched: true, valid: true });
  });

  it('renders bounded FileTreeProviderView pagination and visible ifRevision refresh while skipping hidden refreshes', async () => {
    let rev = 'tree-1';
    const dirQueries: CodeCollabV3QueryRequest[] = [];
    const v3Client = makeV3Client(
      {
        query: async (params) => {
          dirQueries.push(params);
          if (params.kind !== 'dir') return null;
          if (params.cursor === 'tree-p2') {
            return {
              status: 'ok',
              revision: rev,
              entries: [{ name: 'loaded-page-2.ts', kind: 'file' }],
              nextCursor: null,
              coverage: 'complete',
              consistency: 'live',
            };
          }
          return {
            status: 'ok',
            revision: rev,
            entries: [{ name: rev === 'tree-1' ? 'first.ts' : 'updated-first.ts', kind: 'file' }],
            nextCursor: 'tree-p2',
            coverage: 'partial',
            consistency: 'live',
          };
        },
      },
      OK_V3_CONTEXT({ codeCollabV3LocalBrowse: 1 })
    );

    const provider = new CodeCollabSessionFileProvider({
      runtime: {
        ...createCodeCollabRuntime(),
        v3: { client: v3Client, mounts: EMPTY_SESSION_FILE_ROOT_MOUNTS },
      } as CodeCollabSessionFileProviderRuntime,
    });

    const host = render(
      createElement(FileTreeProviderView, {
        fileProvider: provider,
        fileProviderPending: false,
        handleOpenFile: () => {},
        isVisible: true,
        refreshTrigger: 1,
        viewStateKey: 'v3-tree-test',
      })
    );
    await flushMicrotasks();

    expect(host.textContent).toContain('first.ts');
    expect(host.textContent).toContain('Load more');
    expect(host.textContent).not.toContain('loaded-page-2.ts');

    const loadMoreRow = [...host.querySelectorAll('[role="treeitem"]')].find((el) =>
      el.textContent?.includes('Load more')
    ) as HTMLElement | undefined;
    expect(loadMoreRow).toBeDefined();
    await click(loadMoreRow!);
    await flushMicrotasks();
    expect(host.textContent).toContain('loaded-page-2.ts');

    const countBeforeHidden = dirQueries.length;
    await act(async () => {
      root?.render(
        createElement(FileTreeProviderView, {
          fileProvider: provider,
          fileProviderPending: false,
          handleOpenFile: () => {},
          isVisible: false,
          refreshTrigger: 2,
          viewStateKey: 'v3-tree-test',
        })
      );
    });
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    await flushMicrotasks();
    expect(dirQueries.length).toBe(countBeforeHidden);

    rev = 'tree-2';
    await act(async () => {
      root?.render(
        createElement(FileTreeProviderView, {
          fileProvider: provider,
          fileProviderPending: false,
          handleOpenFile: () => {},
          isVisible: true,
          refreshTrigger: 3,
          viewStateKey: 'v3-tree-test',
        })
      );
    });
    await flushMicrotasks();
    expect(dirQueries.some((q) => q.kind === 'dir' && q.ifRevision === 'tree-1')).toBe(true);
    expect(host.textContent).toContain('updated-first.ts');
  });

  it('renders MobileProjectFileBrowser Load more button and appends page 2 cleanly', async () => {
    const v3Client = makeV3Client(
      {
        query: async (params) => {
          if (params.kind !== 'dir') return null;
          if (params.cursor === 'mob-p2') {
            return {
              status: 'ok',
              revision: 'm1',
              entries: [{ name: 'mobile-two.ts', kind: 'file' }],
              nextCursor: null,
              coverage: 'complete',
              consistency: 'live',
            };
          }
          return {
            status: 'ok',
            revision: 'm1',
            entries: [{ name: 'mobile-one.ts', kind: 'file' }],
            nextCursor: 'mob-p2',
            coverage: 'partial',
            consistency: 'live',
          };
        },
      },
      OK_V3_CONTEXT({ codeCollabV3LocalBrowse: 1 })
    );
    const provider = new CodeCollabSessionFileProvider({
      runtime: {
        ...createCodeCollabRuntime(),
        v3: { client: v3Client, mounts: EMPTY_SESSION_FILE_ROOT_MOUNTS },
      } as CodeCollabSessionFileProviderRuntime,
    });

    const host = render(
      createElement(
        TestCloudPlatformProvider,
        null,
        createElement(MobileProjectFileBrowser, {
          provider,
          pending: false,
          onOpenFile: () => {},
        })
      )
    );
    await flushMicrotasks();
    expect(host.textContent).toContain('mobile-one.ts');
    const loadMoreBtn = [...host.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Load more')
    );
    expect(loadMoreBtn).toBeDefined();
    await click(loadMoreBtn!);
    await flushMicrotasks();
    expect(host.textContent).toContain('mobile-two.ts');
  });

  it('wires SessionChangesSidebar + useSessionDiffSummary for bounded Changes pagination, incomplete stat withholding, and manual Refresh', async () => {
    const store = createStore();
    let rev = 'chg-1';
    const v3Client = makeV3Client(
      {
        diff: async (params) => {
          if (params.cursor === 'chg-p2') {
            return {
              status: 'ok',
              revision: rev,
              comparisonId: 'cmp',
              entries: [{ path: 'second-change.ts', status: 'ok', add: 5, del: 1 }],
              nextCursor: null,
              coverage: 'complete',
              consistency: 'snapshot',
            };
          }
          return {
            status: 'ok',
            revision: rev,
            comparisonId: 'cmp',
            entries: [
              {
                path: rev === 'chg-1' ? 'first-change.ts' : 'refreshed-change.ts',
                status: 'ok',
                add: 2,
                del: 0,
              },
            ],
            nextCursor: 'chg-p2',
            coverage: 'partial',
            consistency: 'snapshot',
          };
        },
      },
      OK_V3_CONTEXT({ codeCollabV3LocalDiffList: 1 })
    );

    const provider = new CodeCollabSessionFileProvider({
      runtime: {
        ...createCodeCollabRuntime(),
        v3: { client: v3Client, mounts: EMPTY_SESSION_FILE_ROOT_MOUNTS },
      } as CodeCollabSessionFileProviderRuntime,
    });

    let latestSummary: ReturnType<typeof useSessionDiffSummary> | undefined;
    function ChangesHarness() {
      const summary = useSessionDiffSummary(SESSION_ID, {
        enabled: true,
        fileProvider: provider,
        fileProviderPending: false,
        refreshChanges: true,
      });
      latestSummary = summary;
      return createElement(SessionChangesSidebar, {
        ready: summary.changesReady ?? summary.ready,
        synced: summary.changesSynced ?? summary.synced,
        unavailableMessage: summary.changesUnavailableMessage ?? summary.unavailableMessage,
        hasMoreChanges: summary.changesHasMore,
        loadingMoreChanges: summary.changesLoadingMore,
        incompleteChanges: summary.changesIncomplete,
        onLoadMoreChanges: summary.loadMoreChanges,
        onRefreshChanges: summary.refreshChangesNow,
        changeEntries: summary.summary.changeEntries,
        changeFilePaths: summary.summary.changeFilePaths,
        onOpenChangesDiff: () => {},
      });
    }

    const host = render(
      createElement(
        TestCloudPlatformProvider,
        null,
        createElement(Provider, { store }, createElement(ChangesHarness))
      )
    );
    await flushMicrotasks();

    expect(host.textContent).toContain('first-change.ts');
    expect(latestSummary?.changesHasMore).toBe(true);
    expect(latestSummary?.liveDiffStat).toBeUndefined();

    const loadMoreBtn = [...host.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Load more')
    );
    expect(loadMoreBtn).toBeDefined();
    await click(loadMoreBtn!);
    await flushMicrotasks();

    expect(host.textContent).toContain('second-change.ts');
    expect(Boolean(latestSummary?.changesHasMore)).toBe(false);
    expect(latestSummary?.liveDiffStat).toEqual({
      add: 7,
      del: 1,
      files: 2,
    });

    rev = 'chg-2';
    const refreshBtn = host.querySelector('button[aria-label="Refresh"]');
    expect(refreshBtn).not.toBeNull();
    await click(refreshBtn as HTMLElement);
    await flushMicrotasks();
    expect(host.textContent).toContain('refreshed-change.ts');
  });

  it('splits check batches by JSON-escaped byte length, caps multi-root RPC concurrency, adopts inline context_mismatch hints, and discards stale in-flight context results', async () => {
    const quoteHeavyPaths = Array.from(
      { length: 60 },
      (_, idx) => `dir-${idx}/${'"'.repeat(900)}.txt`
    );
    const jsonChunks = splitV3CheckPathsByJsonBytes({
      paths: quoteHeavyPaths,
      sessionId: SESSION_ID,
      rootId: 'main',
    });
    expect(jsonChunks.length).toBeGreaterThan(1);
    for (const chunk of jsonChunks) {
      const encodedLen = new TextEncoder().encode(JSON.stringify(chunk)).byteLength;
      expect(encodedLen).toBeLessThanOrEqual(CODE_COLLAB_V3_MAX_CHECK_JSON_BATCH_BYTES);
    }

    const manyMounts: SessionFileRootMounts = Array.from({ length: 7 }, (_, i) => ({
      rootId: `member:r${i}`,
      memberId: `r${i}` as ProjectMemberId,
      mountPath: `root-${i}`,
    }));
    let activeInflight = 0;
    let peakInflight = 0;
    const concurrencyClient = makeV3Client(
      {
        query: async (params) => {
          activeInflight += 1;
          peakInflight = Math.max(peakInflight, activeInflight);
          await Promise.resolve();
          await Promise.resolve();
          activeInflight -= 1;
          if (params.kind !== 'search') return null;
          return {
            status: 'ok',
            revision: `rev-${params.rootId}`,
            order: 'ranked',
            rankProfile: 'fuzzy-v1',
            entries: [{ path: `${params.rootId}.ts`, score: 1 }],
            nextCursor: null,
            coverage: 'complete',
            consistency: 'live',
          };
        },
      },
      OK_V3_CONTEXT({ codeCollabV3LocalBrowse: 1 })
    );
    const manyProvider = new CodeCollabSessionFileProvider({
      runtime: {
        ...createCodeCollabRuntime(),
        v3: { client: concurrencyClient, mounts: manyMounts },
      } as CodeCollabSessionFileProviderRuntime,
    });
    const searchHits = await manyProvider.searchFiles('ts');
    expect(searchHits).toHaveLength(8);
    expect(peakInflight).toBeLessThanOrEqual(CODE_COLLAB_V3_MAX_CONCURRENT_RPCS);
    expect(peakInflight).toBeGreaterThan(1);

    let requestContextCalls = 0;
    let resolvePendingDir: ((res: CodeCollabV3QueryResponse | null) => void) | undefined;
    let phase: 'inline_mismatch' | 'stale_midflight' = 'inline_mismatch';
    const inlineClient = makeV3Client(
      {
        requestContext: async () => {
          requestContextCalls += 1;
          return OK_V3_CONTEXT({ codeCollabV3LocalBrowse: 1 }, HOST_B);
        },
        query: async (params) => {
          if (phase === 'inline_mismatch') {
            if (params.hostInstance === HOST_A) {
              return {
                status: 'error',
                code: 'context_mismatch',
                hostInstance: HOST_B,
                capabilityGeneration: 2,
                capabilities: { codeCollabV3LocalBrowse: 1 },
              };
            }
            return {
              status: 'ok',
              revision: 'inline-ok',
              entries: [{ name: 'inline-recovered.ts', kind: 'file' }],
              nextCursor: null,
              coverage: 'complete',
              consistency: 'live',
            };
          }
          return await new Promise<CodeCollabV3QueryResponse | null>((resolve) => {
            resolvePendingDir = resolve;
          });
        },
      },
      OK_V3_CONTEXT({ codeCollabV3LocalBrowse: 1 }, HOST_A)
    );

    const inlineProvider = new CodeCollabSessionFileProvider({
      runtime: {
        ...createCodeCollabRuntime(),
        v3: { client: inlineClient, mounts: EMPTY_SESSION_FILE_ROOT_MOUNTS },
      } as CodeCollabSessionFileProviderRuntime,
    });
    await inlineProvider.initializeDirectory('');
    expect(requestContextCalls).toBe(0);
    expect(inlineClient.getContext()?.hostInstance).toBe(HOST_B);
    expect((await inlineProvider.listFiles()).map((e) => e.path)).toEqual(['inline-recovered.ts']);

    phase = 'stale_midflight';
    const inflightRead = inlineClient.runQuery('codeCollabV3LocalBrowse', (ctx) => ({
      sessionId: SESSION_ID,
      rootId: 'main',
      hostInstance: ctx.hostInstance,
      capabilityGeneration: ctx.capabilityGeneration,
      kind: 'dir',
      path: 'sub',
    }));
    inlineClient.setContext(null);
    resolvePendingDir?.({
      status: 'ok',
      revision: 'stale-rev',
      entries: [{ name: 'should-be-discarded.ts', kind: 'file' }],
      nextCursor: null,
      coverage: 'complete',
      consistency: 'live',
    });
    await expect(inflightRead).resolves.toBeNull();
  });

  it('auto-advances empty search candidate windows boundedly, preserves per-root cursors, and supports manual Load more in provider & SessionFileQuickOpen', async () => {
    const searchTraces: Array<{ rootId: string; cursor?: string }> = [];
    const multiMounts: SessionFileRootMounts = [
      { rootId: 'member:web', memberId: 'web' as ProjectMemberId, mountPath: 'web' },
    ];

    const v3Client = makeV3Client(
      {
        query: async (params) => {
          if (params.kind !== 'search') return null;
          searchTraces.push({ rootId: params.rootId, cursor: params.cursor });
          if (params.q === 'late') {
            if (params.rootId === 'member:web') {
              return {
                status: 'ok',
                revision: 'r-w',
                order: 'ranked',
                rankProfile: 'fuzzy-v1',
                entries: [],
                nextCursor: null,
                coverage: 'complete',
                consistency: 'live',
              };
            }
            if (params.cursor === undefined) {
              return {
                status: 'ok',
                revision: 'r-1',
                order: 'ranked',
                rankProfile: 'fuzzy-v1',
                entries: [],
                nextCursor: 'cand-2',
                coverage: 'partial',
                consistency: 'live',
              };
            }
            if (params.cursor === 'cand-2') {
              return {
                status: 'ok',
                revision: 'r-1',
                order: 'ranked',
                rankProfile: 'fuzzy-v1',
                entries: [{ path: 'late-hit.ts', score: 15 }],
                nextCursor: 'cand-3',
                coverage: 'partial',
                consistency: 'live',
              };
            }
            return {
              status: 'ok',
              revision: 'r-1',
              order: 'ranked',
              rankProfile: 'fuzzy-v1',
              entries: [{ path: 'even-later.ts', score: 12 }],
              nextCursor: null,
              coverage: 'complete',
              consistency: 'live',
            };
          }

          if (params.rootId === 'member:web') {
            return {
              status: 'ok',
              revision: 'r-dw',
              order: 'ranked',
              rankProfile: 'fuzzy-v1',
              entries: [],
              nextCursor: null,
              coverage: 'complete',
              consistency: 'live',
            };
          }
          const pageIdx = params.cursor ? Number(params.cursor.replace('deep-', '')) : 0;
          if (pageIdx <= CODE_COLLAB_V3_MAX_EMPTY_SEARCH_HOPS) {
            return {
              status: 'ok',
              revision: 'r-d',
              order: 'ranked',
              rankProfile: 'fuzzy-v1',
              entries: [],
              nextCursor: `deep-${pageIdx + 1}`,
              coverage: 'partial',
              consistency: 'live',
            };
          }
          return {
            status: 'ok',
            revision: 'r-d',
            order: 'ranked',
            rankProfile: 'fuzzy-v1',
            entries: [{ path: 'deep-found.ts', score: 9 }],
            nextCursor: null,
            coverage: 'complete',
            consistency: 'live',
          };
        },
      },
      OK_V3_CONTEXT({ codeCollabV3LocalBrowse: 1 })
    );

    const provider = new CodeCollabSessionFileProvider({
      runtime: {
        ...createCodeCollabRuntime(),
        v3: { client: v3Client, mounts: multiMounts },
      } as CodeCollabSessionFileProviderRuntime,
    });

    const latePage1 = await searchV3MultiRootSessionFiles({
      client: v3Client,
      sessionId: SESSION_ID,
      query: 'late',
      mounts: multiMounts,
    });
    expect(latePage1?.status).toBe('ok');
    if (latePage1?.status === 'ok') {
      expect(latePage1.paths).toEqual(['late-hit.ts']);
      expect(latePage1.hasMore).toBe(true);
      expect(latePage1.cursorsByRoot).toEqual({ main: 'cand-3' });
      const latePage2 = await searchV3MultiRootSessionFiles({
        client: v3Client,
        sessionId: SESSION_ID,
        query: 'late',
        mounts: multiMounts,
        cursors: latePage1.cursorsByRoot,
      });
      expect(latePage2?.status).toBe('ok');
      if (latePage2?.status === 'ok') {
        expect(latePage2.paths).toEqual(['even-later.ts']);
        expect(latePage2.hasMore).toBe(false);
        expect(latePage2.cursorsByRoot).toEqual({});
      }
    }

    const originalScrollTo = HTMLElement.prototype.scrollTo;
    HTMLElement.prototype.scrollTo = () => {};
    try {
      render(
        createElement(
          TestCloudPlatformProvider,
          null,
          createElement(SessionFileQuickOpen, {
            open: true,
            onOpenChange: () => {},
            provider,
            onOpenFile: () => {},
          })
        )
      );
      await flushMicrotasks();

      searchTraces.length = 0;
      const initialDeep = await provider.searchFiles('deep');
      expect(initialDeep).toEqual([]);
      expect(searchTraces.filter((t) => t.rootId === 'main')).toHaveLength(
        CODE_COLLAB_V3_MAX_EMPTY_SEARCH_HOPS + 1
      );
      expect(provider.getSearchPagingState('deep')).toMatchObject({
        hasMore: true,
      });

      const inputEl = document.body.querySelector('input') as HTMLInputElement | null;
      expect(inputEl).not.toBeNull();
      const valueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      await act(async () => {
        valueSetter?.call(inputEl, 'deep');
        inputEl?.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await flushMicrotasks();
      expect(document.body.textContent).not.toContain('deep-found.ts');
      const loadMoreBtn = [...document.body.querySelectorAll('button')].find((b) =>
        b.textContent?.includes('Load more')
      );
      expect(loadMoreBtn).toBeDefined();
      await click(loadMoreBtn!);
      await flushMicrotasks();
      expect(document.body.textContent).toContain('deep-found.ts');
      expect(provider.getSearchPagingState('deep')?.hasMore).toBe(false);
    } finally {
      HTMLElement.prototype.scrollTo = originalScrollTo;
    }
  });

  it('drops old accumulated dir pages and cursors on page-2 context_mismatch and reopens page 1 on new host without ever sending old cursor to host2', async () => {
    const wireTrace: Array<{ hostInstance: string; cursor?: string }> = [];
    let serverHost = HOST_A;

    const v3Client = makeV3Client(
      {
        requestContext: async () => OK_V3_CONTEXT({ codeCollabV3LocalBrowse: 1 }, serverHost),
        query: async (params) => {
          if (params.kind !== 'dir') return null;
          wireTrace.push({
            hostInstance: params.hostInstance,
            ...(params.cursor === undefined ? {} : { cursor: params.cursor }),
          });
          if (params.hostInstance !== serverHost) {
            return {
              status: 'error',
              code: 'context_mismatch',
              hostInstance: serverHost,
              capabilityGeneration: 2,
              capabilities: { codeCollabV3LocalBrowse: 1 },
            };
          }
          if (serverHost === HOST_A) {
            return {
              status: 'ok',
              revision: 'rev-a1',
              entries: [{ name: 'host1-page1.ts', kind: 'file' }],
              nextCursor: 'old-cursor',
              coverage: 'partial',
              consistency: 'live',
            };
          }
          return {
            status: 'ok',
            revision: 'rev-b1',
            entries: [{ name: 'host2-fresh-p1.ts', kind: 'file' }],
            nextCursor: 'new-cursor',
            coverage: 'partial',
            consistency: 'live',
          };
        },
      },
      OK_V3_CONTEXT({ codeCollabV3LocalBrowse: 1 }, HOST_A)
    );

    const provider = new CodeCollabSessionFileProvider({
      runtime: {
        ...createCodeCollabRuntime(),
        v3: { client: v3Client, mounts: EMPTY_SESSION_FILE_ROOT_MOUNTS },
      } as CodeCollabSessionFileProviderRuntime,
    });

    await provider.initializeDirectory('');
    expect((await provider.listFiles()).map((e) => e.path)).toEqual(['host1-page1.ts']);
    expect(provider.getDirectoryPagingState('')?.hasMore).toBe(true);

    serverHost = HOST_B;
    await provider.loadMoreDirectory('');

    expect(wireTrace).toEqual([
      { hostInstance: HOST_A },
      { hostInstance: HOST_A, cursor: 'old-cursor' },
      { hostInstance: HOST_B },
    ]);
    expect((await provider.listFiles()).map((e) => e.path)).toEqual(['host2-fresh-p1.ts']);
    expect(provider.getDirectoryPagingState('')?.hasMore).toBe(true);
  });
});
