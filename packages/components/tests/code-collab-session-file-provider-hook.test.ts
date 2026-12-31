// @vitest-environment jsdom
import { workspaceContentModeAtom } from '../src/atoms/workspace-content-mode';
import { localProbeResultAtom } from '../src/atoms/local-probe';

import { createHash } from 'node:crypto';
import { createElement, useEffect, type ReactNode } from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Provider, createStore } from 'jotai';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Flock } from '@loro-dev/flock-wasm';
import {
  encodeCodeCollabV3Base64,
  type CodeCollabV3Sha256Digest,
  type CodeCollabV3SaveRequest,
  type CodeCollabV3SaveResponse,
} from '@lody/shared/code-collab-v3';
import { SaveTextConflictError } from '../src/lib/code-collab-save-errors';
import {
  readCodeCollabFileIndexSnapshotFromFlock,
  getSessionRoomId,
  getMachineRoomId,
  type MachineMeta,
  type MachineId,
  type SessionId,
  type SessionMeta,
} from '@lody/shared';

import {
  useCodeCollabSessionFileProvider,
  type UseCodeCollabSessionFileProviderResult,
} from '../src/hooks/use-code-collab-session-file-provider';
import { sessionMetaCacheAtom, machineMetaCacheAtom } from '../src/atoms/doc-meta';
import { runtimeAtom, type WorkspaceRuntime } from '../src/atoms/runtime';
import {
  createCodeCollabFileIndexCache,
  type CodeCollabFileIndexCache,
} from '../src/lib/code-collab-file-index-cache';
import { nativeCodeCollabFileIndexOpener } from '../src/lib/code-collab-file-index-native';
import { NATIVE_FILE_INDEX_CHANNEL } from '@lody/shared/native-workspace-meta-ipc';
import { SessionAgentFileLinkMenuProvider } from '../src/components/sessions/session-agent-file-link-menu';
import { useSessionDiffSummary } from '../src/components/sessions/use-session-diff-summary';
import { useAgentFileLinkMatch } from '../src/components/ai-gui/agent-file-link-context';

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

let root: Root | null = null;
let container: HTMLDivElement | null = null;
const fileIndexCaches: CodeCollabFileIndexCache[] = [];

afterEach(async () => {
  if (root && container) {
    act(() => {
      root?.unmount();
    });
  }
  root = null;
  container?.remove();
  container = null;
  await Promise.all(fileIndexCaches.splice(0).map((cache) => cache.dispose()));
  vi.unstubAllGlobals();
});

const makeSyncedFlockRoom = (firstSyncedWithRemote: Promise<void> = Promise.resolve()) => {
  // The hook selects the readiness BINDING's first-sync promise (selection,
  // not merging), so the injected promise must live on the binding too.
  const binding = {
    transportId: 'cloud',
    status: 'joined' as const,
    onStatusChange: vi.fn(() => vi.fn()),
    firstSyncedWithRemote,
    waitUntilSynced: vi.fn(async () => undefined),
    rejoin: vi.fn(async () => undefined),
  };
  return {
    unsubscribe: vi.fn(),
    firstSyncedWithRemote,
    waitUntilSynced: vi.fn(async () => undefined),
    transportIds: () => ['cloud'],
    subscription: vi.fn(() => binding),
    subscriptions: () => [binding],
  };
};

const createRuntime = (overrides: Record<string, unknown>): WorkspaceRuntime => {
  const runtime = {
    workspaceId: 'workspace-1',
    workspaceSlug: 'workspace',
    prepareSessionTarget: vi.fn(async () => 'cloud' as const),
    ...overrides,
  } as unknown as WorkspaceRuntime;
  const fileIndexHandles = new Map<
    string,
    Promise<Awaited<ReturnType<WorkspaceRuntime['repo']['openFlockDoc']>>>
  >();
  const getFileIndexHandle = (
    flockDocId: string
  ): Promise<Awaited<ReturnType<WorkspaceRuntime['repo']['openFlockDoc']>>> => {
    let handlePromise = fileIndexHandles.get(flockDocId);
    if (!handlePromise) {
      handlePromise = runtime.repo.openFlockDoc(flockDocId);
      fileIndexHandles.set(flockDocId, handlePromise);
      void handlePromise.catch(() => {
        if (fileIndexHandles.get(flockDocId) === handlePromise) {
          fileIndexHandles.delete(flockDocId);
        }
      });
    }
    return handlePromise;
  };
  const cache = createCodeCollabFileIndexCache({
    acquireFlockDoc: async (flockDocId) => ({
      flock: (await getFileIndexHandle(flockDocId)).flock,
      release: async () => undefined,
    }),
    joinFlockDocRoom: async (flockDocId) => (await getFileIndexHandle(flockDocId)).joinRoom(),
    unloadFlockDoc: async (flockDocId) => {
      fileIndexHandles.delete(flockDocId);
    },
  });
  fileIndexCaches.push(cache);
  return { ...runtime, codeCollabFileIndexCache: cache };
};

describe('native file-index reader', () => {
  it('projects the rows main sends exactly as a Flock replica of the same room reads them', async () => {
    const replica = new Flock('daemon');
    replica.set(['src/a.ts'], { kind: 'text', change: { diff: [3, 1] } });
    replica.set(['src/a.ts', 'v'], { g: 'epoch.1' });
    replica.set(['src/b.ts'], true);
    replica.commit();
    const rows = (keys?: unknown[][]) =>
      [...replica.scan()]
        .filter(
          (row) => !keys || keys.some((key) => JSON.stringify(key) === JSON.stringify(row.key))
        )
        .map((row) => ({ key: row.key, value: row.value, deleted: row.value === undefined }));
    let observationId = '';
    const released: unknown[] = [];
    nativeIpc.api = {
      observeFileIndex: async (input: never) => {
        observationId = (input as { observationId: string }).observationId;
        nativeIpc.listeners.get(NATIVE_FILE_INDEX_CHANNEL)?.({
          observationId,
          event: { kind: 'snapshot', entries: rows() },
        } as never);
      },
      release: async (input: never) => void released.push(input),
    };
    try {
      const open = nativeCodeCollabFileIndexOpener('workspace');
      const resource = await open('workspace:fi:owner', () => {});
      const read = () => {
        const state = resource.getSnapshot();
        if (state.status !== 'ready') throw new Error('Index not ready.');
        return { fileIndex: state.snapshot.fileIndex, generations: state.snapshot.generations };
      };
      expect(read()).toEqual(readCodeCollabFileIndexSnapshotFromFlock(replica));

      replica.delete(['src/b.ts']);
      replica.set(['src/a.ts', 'v'], { g: 'epoch.2' });
      replica.commit();
      nativeIpc.listeners.get(NATIVE_FILE_INDEX_CHANNEL)?.({
        observationId,
        event: {
          kind: 'changes',
          entries: [{ key: ['src/b.ts'], deleted: true }, ...rows([['src/a.ts', 'v']])],
        },
      } as never);
      expect(read()).toEqual(readCodeCollabFileIndexSnapshotFromFlock(replica));
      await resource.dispose();
      expect(released).toEqual([{ observationId }]);
    } finally {
      nativeIpc.api = undefined;
    }
  });
});

describe('useCodeCollabSessionFileProvider', () => {
  it.each(['local', 'cloud'] as const)(
    'reads %s TS lists and refreshes visible directories without FI',
    async (plane) => {
      const store = createStore();
      const sessionId = 'ts-rpc' as SessionId;
      const machineId = 'ts-machine' as MachineId;
      const unexpected: string[] = [];
      const reject = (op: string) => async () => {
        unexpected.push(op);
        throw new Error(op);
      };
      let refreshed = false;
      const pages: string[] = [];
      store.set(
        runtimeAtom,
        createRuntime({
          prepareSessionTarget: async () => plane,
          requestLocalCodeCollabV3Context: async () => null,
          repo: { openFlockDoc: reject('FI') },
          requestCodeCollabInitDirectory: reject('init'),
          requestLocalCodeCollabFileIndex: reject('snapshot'),
          requestCodeCollabCheckPaths: reject('check'),
          requestCodeCollabSearchFiles: reject('search'),
          requestCodeCollabListDir: async (
            _machine: MachineId,
            req: { path: string; cursor?: string }
          ) => {
            pages.push(req.cursor ?? req.path);
            const more = !refreshed && !req.cursor;
            return {
              status: 'ok',
              path: req.path,
              truncated: more,
              ...(more ? { nextCursor: 'next' } : {}),
              entries: [
                { kind: 'file', name: refreshed ? 'new.ts' : req.cursor ? 'b.ts' : 'a.ts' },
              ],
            };
          },
          getDiffBlobTransportOptions: async () => ({
            supported: true,
            scope: plane,
            persist: false,
          }),
          requestCodeCollabOpenDiffManifest: async () => ({
            status: 'ok',
            base: 'base',
            nextCursor: null,
            entries: [
              {
                path: 'a.ts',
                status: 'ok',
                base: null,
                head: {
                  key: `sha256:${'1'.repeat(64)}`,
                  rawBytes: 6,
                  format: { encoding: 'utf8' },
                },
                add: 1,
                del: 0,
              },
            ],
          }),
          requestCodeCollabReadBlob: reject('body'),
        })
      );
      store.set(machineMetaCacheAtom, {
        [getMachineRoomId(machineId)]: {
          id: machineId,
          protocolCapabilities: { codeCollabOnDemandQueries: 1, codeCollabDiffBlobs: 1 },
        } as unknown as MachineMeta,
      });
      store.set(sessionMetaCacheAtom, {
        [getSessionRoomId(sessionId)]: {
          id: sessionId,
          machineId,
          userId: 'user-1',
        } as SessionMeta,
      });
      const updates: UseCodeCollabSessionFileProviderResult[] = [];
      render(
        createElement(
          Provider,
          { store },
          createElement(ProviderHarness, {
            sessionId,
            machineId,
            acquireFileIndex: true,
            onUpdate: (result) => updates.push(result),
          })
        )
      );
      await flushMicrotasks();
      expect(updates.at(-1)?.status).toBe('ready');
      const provider = updates.at(-1)?.provider;
      if (!provider) throw new Error('Missing provider');
      const paths = async () => (await provider.listFiles()).map((entry) => entry.path);
      await provider.initializeDirectory?.('.');
      expect(await paths()).toEqual(['a.ts']);
      expect(provider.getDirectoryPagingState?.('.')?.hasMore).toBe(true);
      await provider.loadMoreDirectory?.('.');
      expect(await paths()).toEqual(['a.ts', 'b.ts']);
      expect(provider.getDirectoryPagingState?.('.')?.hasMore).toBe(false);
      refreshed = true;
      await provider.refreshVisibleDirectories?.([]);
      expect(await paths()).toEqual(['new.ts']);
      expect(pages).toEqual(['.', 'next', '.']);
      expect(await provider.refreshChangedFiles?.()).toMatchObject({
        status: 'ready',
        files: [{ path: 'a.ts', add: 1, del: 0 }],
      });
      expect(unexpected).toEqual([]);
    }
  );

  it.each([
    ['local', true],
    ['cloud', true],
    ['local', false],
    ['cloud', false],
  ] as const)(
    'opens a full Changes list through the %s provider with blob transport %s and leaves bodies deferred',
    async (plane, blobs) => {
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
      const store = createStore();
      const sessionId = `changes-${plane}` as SessionId;
      const machineId = `machine-${plane}` as MachineId;
      const flock = new Flock(`changes-${plane}`);
      flock.set(['indexed.ts'], { kind: 'file', change: { diff: [1, 0] } });
      flock.commit();
      let bodyBytes = 0;
      let rootUnavailable = false;
      store.set(
        runtimeAtom,
        createRuntime({
          prepareSessionTarget: async () => plane,
          repo: {
            openFlockDoc: async () => ({ flock, joinRoom: async () => makeSyncedFlockRoom() }),
          },
          acquireSessionStore: () => new Promise(() => undefined),
          requestLocalCodeCollabFileIndex: async () => ({
            status: 'ok',
            ownerSessionId: sessionId,
            fileIndex: { 'indexed.ts': { kind: 'file', change: { diff: [1, 0] } } },
            updatedAtMs: 1,
          }),
          getDiffBlobTransportOptions: async () => ({
            supported: blobs,
            scope: plane,
            persist: false,
          }),
          requestCodeCollabInitDirectory: async () => ({ status: 'ok' }),
          requestCodeCollabOpenDiffManifest: async (
            _machine: MachineId,
            request: { cursor?: string }
          ) => ({
            status: 'ok',
            base: 'base',
            entries: [
              {
                path: request.cursor ? '\0lody-root:member:docs/unindexed.ts' : 'indexed.ts',
                status: 'ok',
                base: null,
                head: {
                  key: `sha256:${'1'.repeat(64)}`,
                  rawBytes: 6,
                  format: { encoding: 'utf8' },
                },
                add: 1,
                del: 0,
              },
            ],
            nextCursor: request.cursor ? null : 'page-2',
          }),
          requestCodeCollabOpenAllChangesDiff: async (
            _machine: MachineId,
            request: { rootId?: string; scope?: string }
          ) => {
            if (request.rootId && rootUnavailable)
              return { status: 'unavailable', reason: 'transient_io' };
            if (request.rootId && request.scope === 'uncommitted')
              return { status: 'unavailable', reason: 'not_a_git_worktree' };
            return {
              status: 'ok',
              base: 'base',
              entries: [
                {
                  status: 'deferred',
                  path: request.rootId ? 'unindexed.ts' : 'indexed.ts',
                  add: 1,
                  del: 0,
                },
              ],
              truncated: true,
            };
          },
          requestCodeCollabReadBlob: async () => {
            bodyBytes++;
            throw new Error('List reads must not load file bodies.');
          },
        })
      );
      store.set(sessionMetaCacheAtom, {
        [getSessionRoomId(sessionId)]: {
          id: sessionId,
          machineId,
          userId: 'user-1',
          projectRun: { members: { docs: { access: 'additional', path: 'docs' } } },
        } as unknown as SessionMeta,
      });
      let state: ReturnType<typeof useSessionDiffSummary> | undefined;
      let provider: UseCodeCollabSessionFileProviderResult['provider'] = null;
      function Harness() {
        const files = useCodeCollabSessionFileProvider({
          workspaceId: 'workspace-1',
          sessionId,
          enabled: true,
          machineId,
          requestedByUserId: 'user-1',
        });
        provider = files.provider;
        state = useSessionDiffSummary(sessionId, {
          fileProvider: files.provider,
          fileProviderPending: files.status === 'loading' || files.status === 'checking',
          refreshChanges: true,
        });
        return null;
      }
      render(createElement(Provider, { store }, createElement(Harness)));
      await flushMicrotasks(12);
      expect(state?.summary.changeFilePaths).toEqual(['docs/unindexed.ts', 'indexed.ts']);
      expect(state?.liveDiffStat).toEqual({ add: 2, del: 0, files: 2 });
      expect(bodyBytes).toBe(0);
      const activeProvider = provider as UseCodeCollabSessionFileProviderResult['provider'];
      if (!blobs) {
        await act(async () => {
          expect(await activeProvider?.getAllChangesDiff?.(undefined, 'uncommitted')).toMatchObject(
            {
              status: 'ready',
              entries: [{ path: 'indexed.ts' }],
            }
          );
        });
        expect(state?.summary.changeFilePaths).toEqual(['docs/unindexed.ts', 'indexed.ts']);
        rootUnavailable = true;
        await act(async () => {
          expect(await activeProvider?.refreshChangedFiles?.()).toMatchObject({
            status: 'unavailable',
          });
        });
        expect(await activeProvider?.listChangedFiles()).toMatchObject({
          files: [{ path: 'docs/unindexed.ts' }, { path: 'indexed.ts' }],
        });
      }
    }
  );

  it('releases a failed conversation borrower so the next Files open can recover', async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const store = createStore();
    const sessionId = 'conversation-index-recovery' as SessionId;
    const machineId = 'machine-remote' as MachineId;
    const session = { id: sessionId, machineId, userId: 'user-1' } as SessionMeta;
    const flock = new Flock('conversation-index-recovery');
    flock.set(['README.md'], { kind: 'text' });
    flock.commit();
    let rejectSync!: (error: unknown) => void;
    const firstSync = new Promise<void>((_, reject) => {
      rejectSync = reject;
    });
    let firstJoin = true;
    const originalError = new Error('file-index catchup failed');
    store.set(
      runtimeAtom,
      createRuntime({
        repo: {
          openFlockDoc: async () => ({
            flock,
            joinRoom: async () => {
              const pending = firstJoin;
              firstJoin = false;
              return makeSyncedFlockRoom(pending ? firstSync : Promise.resolve());
            },
          }),
        },
      })
    );
    store.set(sessionMetaCacheAtom, { [getSessionRoomId(sessionId)]: session });
    const updates: UseCodeCollabSessionFileProviderResult[] = [];
    const onUpdate = (result: UseCodeCollabSessionFileProviderResult) => updates.push(result);
    function Candidate() {
      const { matched } = useAgentFileLinkMatch('README.md');
      return createElement('span', { 'data-matched': matched }, 'README.md');
    }
    const surface = (filesOpen: boolean, visible = true) =>
      createElement(
        Provider,
        { store },
        createElement(SessionAgentFileLinkMenuProvider, {
          session,
          workspaceId: 'workspace-1',
          isVisible: visible,
          children: createElement(Candidate),
        }),
        filesOpen ? createElement(ProviderHarness, { sessionId, machineId, onUpdate }) : null
      );
    render(surface(false));
    await flushMicrotasks(8);
    // A pending catchup does not discard an already-confirmed cached snapshot.
    expect(container?.querySelector('span')?.dataset.matched).toBe('true');
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      rejectSync(originalError);
      await flushMicrotasks(8);
      expect(container?.querySelector('span')?.dataset.matched).toBe('false');
      // Leave the conversation visible: its optional borrower must no longer pin the error.
      act(() => root?.render(surface(true)));
      await flushMicrotasks(8);
      expect(updates.at(-1)?.status).toBe('ready');
      await expect(updates.at(-1)?.provider?.listFiles()).resolves.toEqual([
        expect.objectContaining({ path: 'README.md' }),
      ]);
      expect(warning.mock.calls).toContainEqual([
        '[Code Collab] conversation file-link index unavailable',
        expect.objectContaining({
          error: expect.objectContaining({ message: originalError.message }),
        }),
      ]);
      expect(container?.querySelector('span')?.dataset.matched).toBe('false');

      // Re-entering the conversation resumes confirmation against the recovered index.
      act(() => root?.render(surface(true, false)));
      await flushMicrotasks(8);
      act(() => root?.render(surface(true)));
      await flushMicrotasks(8);
      expect(container?.querySelector('span')?.dataset.matched).toBe('true');
      expect(updates.at(-1)?.status).toBe('ready');
    } finally {
      warning.mockRestore();
    }
  });

  it.each([
    [null, false],
    ['/original/workspace', false],
    [null, true],
    ['/original/workspace', true],
  ] as const)(
    'opens a desktop file while the daemon index is unavailable (root %s, encrypted %s)',
    async (workspaceRoot, encrypted) => {
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
      vi.stubGlobal('window', Object.assign(window, { __LODY_ELECTRON__: true }));
      const store = createStore();
      const sessionId = 'offline-session' as SessionId;
      const machineId = 'offline-machine' as MachineId;
      if (encrypted) {
        store.set(localProbeResultAtom, { ok: true, machineId });
        store.set(workspaceContentModeAtom, {
          accountId: 'user',
          workspaceSlug: 'encrypted',
          workspaceId: 'workspace-1',
          descriptor: { contentMode: 'e2ee', contentModeVersion: 1 },
        } as never);
      }
      const ownerSessionId = 'offline-parent' as SessionId;
      store.set(
        runtimeAtom,
        createRuntime({
          prepareSessionTarget: async () => {
            throw new Error('daemon offline');
          },
          repo: {
            openFlockDoc: async () => {
              throw new Error('metadata unavailable');
            },
          },
          requestFilePreview: async (
            _machine: MachineId,
            request: { path: string },
            options: unknown
          ) => {
            expect(options).toMatchObject({ ownerSessionId, workspaceRoot });
            return {
              status: 'ok',
              v: 3,
              path: request.path,
              external: true,
              digest: `sha256:${'0'.repeat(64)}`,
              kind: 'text',
              sizeBytes: 7,
              readonly: true,
              content: { encoding: 'utf8-plain', text: 'offline', rawBytes: 7 },
            };
          },
        })
      );
      store.set(sessionMetaCacheAtom, {
        [getSessionRoomId(sessionId)]: {
          id: sessionId,
          machineId,
          parentSessionId: ownerSessionId,
          userId: 'user-1',
        } as SessionMeta,
        [getSessionRoomId(ownerSessionId)]: {
          id: ownerSessionId,
          machineId,
          project: { kind: 'local', localProjectId: 'project-1' },
        } as SessionMeta,
      });
      if (workspaceRoot)
        store.set(machineMetaCacheAtom, {
          [getMachineRoomId(machineId)]: {
            id: machineId,
            localProjects: { 'project-1': { rootPath: workspaceRoot } },
          } as unknown as MachineMeta,
        });
      const updates: UseCodeCollabSessionFileProviderResult[] = [];
      render(
        createElement(
          Provider,
          { store },
          createElement(ProviderHarness, {
            sessionId,
            machineId,
            onUpdate: (result) => updates.push(result),
          })
        )
      );
      await flushMicrotasks(8);
      expect(updates.at(-1)?.status).toBe('error');
      await expect(updates.at(-1)?.provider?.openFile('/absolute/notes.md')).resolves.toMatchObject(
        {
          status: 'ready',
          snapshot: { kind: 'text', text: 'offline' },
          entry: { readonly: true },
        }
      );
      delete window.__LODY_ELECTRON__;
    }
  );

  it('uses the local IPC snapshot before subscribing to Flock updates', async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const store = createStore();
    const sessionId = 'session-local-file-index' as SessionId;
    const machineId = 'machine-local' as MachineId;
    let fileIndexListener:
      | ((batch: { events: readonly { key: readonly unknown[]; value?: unknown }[] }) => void)
      | null = null;
    const fileIndexFlock = {
      scan: vi.fn(() => []),
      subscribe: vi.fn((listener) => {
        fileIndexListener = listener;
        return vi.fn();
      }),
    };
    const firstSyncedWithRemote = new Promise<void>(() => undefined);
    const joinFileIndexRoom = vi.fn(async () => makeSyncedFlockRoom(firstSyncedWithRemote));
    const requestLocalCodeCollabFileIndex = vi.fn(async () => ({
      status: 'ok' as const,
      ownerSessionId: sessionId,
      fileIndex: {
        'src/local.ts': { kind: 'file' as const, change: { diff: [2, 1] as [number, number] } },
      },
      updatedAtMs: 123,
    }));
    const openFlockDoc = vi.fn(async (flockDocId: string) => {
      if (flockDocId !== 'workspace-1:fi:session-local-file-index') {
        throw new Error(`Unexpected Flock doc: ${flockDocId}`);
      }
      return {
        flock: fileIndexFlock,
        joinRoom: joinFileIndexRoom,
      };
    });
    const prepareSessionTarget = vi.fn(async () => 'local' as const);
    store.set(
      runtimeAtom,
      createRuntime({
        prepareSessionTarget,
        repo: { openFlockDoc },
        requestLocalCodeCollabFileIndex,
      })
    );
    store.set(sessionMetaCacheAtom, {
      [getSessionRoomId(sessionId)]: {
        id: sessionId,
        machineId,
        userId: 'user-1',
      } as SessionMeta,
    });

    const updates: UseCodeCollabSessionFileProviderResult[] = [];
    render(
      createElement(
        Provider,
        { store },
        createElement(ProviderHarness, {
          sessionId,
          machineId,
          onUpdate: (result) => updates.push(result),
        })
      )
    );

    await flushMicrotasks(8);

    expect(prepareSessionTarget).toHaveBeenCalledWith(sessionId, machineId);
    expect(requestLocalCodeCollabFileIndex).toHaveBeenCalledWith(
      machineId,
      { sessionId },
      { ownerSessionId: sessionId }
    );
    expect(openFlockDoc).toHaveBeenCalledWith('workspace-1:fi:session-local-file-index');
    expect(joinFileIndexRoom).toHaveBeenCalledTimes(1);
    expect(fileIndexListener).not.toBeNull();
    await expect(updates.at(-1)?.provider?.listFiles()).resolves.toEqual([
      expect.objectContaining({ path: 'src/local.ts' }),
    ]);
    await expect(updates.at(-1)?.provider?.listChangedFiles()).resolves.toMatchObject({
      status: 'ready',
      files: [expect.objectContaining({ path: 'src/local.ts', add: 2, del: 1 })],
    });

    await act(async () => {
      // Joining an old local Flock can momentarily import rows from before the
      // CLI's fresh IPC scan. The background CLI reconcile must later restore
      // the authoritative state through the same event subscription.
      fileIndexListener?.({
        events: [
          {
            key: ['src/stale.ts'],
            value: { kind: 'text', change: { diff: [1, 0] as [number, number] } },
          },
        ],
      });
    });
    await flushMicrotasks(8);

    await expect(updates.at(-1)?.provider?.listFiles()).resolves.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: 'src/local.ts' }),
        expect.objectContaining({ path: 'src/stale.ts' }),
      ])
    );
    await expect(updates.at(-1)?.provider?.listChangedFiles()).resolves.toMatchObject({
      status: 'ready',
      files: expect.arrayContaining([
        expect.objectContaining({ path: 'src/local.ts', add: 2, del: 1 }),
        expect.objectContaining({ path: 'src/stale.ts', add: 1, del: 0 }),
      ]),
    });

    await act(async () => {
      fileIndexListener?.({
        events: [{ key: ['src/stale.ts'] }],
      });
    });
    await flushMicrotasks(8);

    await expect(updates.at(-1)?.provider?.listFiles()).resolves.toEqual([
      expect.objectContaining({ path: 'src/local.ts' }),
    ]);
    await expect(updates.at(-1)?.provider?.listChangedFiles()).resolves.toMatchObject({
      status: 'ready',
      files: [expect.objectContaining({ path: 'src/local.ts', add: 2, del: 1 })],
    });
  });

  it.each(['write', 'read'] as const)(
    'keeps %s diff reads available while writer index activation is independent',
    async (role) => {
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
      const store = createStore();
      const sessionId = `diff-activation-${role}` as SessionId;
      const machineId = 'machine-1' as MachineId;
      const flock = {
        scan: () => [{ key: ['a.ts'], value: { kind: 'text', change: { diff: [1, 1] } } }],
        subscribe: () => () => undefined,
      };
      let watching = false;
      let releaseActivation!: () => void;
      const held = new Promise<void>((resolve) => {
        releaseActivation = resolve;
      });
      const runtime = createRuntime({
        repo: {
          openFlockDoc: async () => ({ flock, joinRoom: async () => makeSyncedFlockRoom() }),
        },
        getDiffBlobTransportOptions: async () => ({
          supported: true,
          scope: 'synthetic',
          persist: false,
        }),
        requestCodeCollabInitDirectory: async () => {
          watching = true;
          await held;
          throw new Error('Synthetic index publication unavailable');
        },
        requestCodeCollabOpenDiffManifest: async (
          _machineId: MachineId,
          request: { turnId?: string }
        ) =>
          request.turnId === 'retained-turn'
            ? { status: 'unavailable', reason: 'turn_unavailable', message: 'Evidence expired' }
            : {
                status: 'ok',
                entries: [
                  {
                    path: 'a.ts',
                    status: 'ok',
                    base: null,
                    head: {
                      key: `sha256:${'1'.repeat(64)}`,
                      rawBytes: 1,
                      format: { encoding: 'utf8' },
                    },
                  },
                ],
                nextCursor: null,
              },
      });
      store.set(runtimeAtom, runtime);
      store.set(sessionMetaCacheAtom, {
        [getSessionRoomId(sessionId)]: {
          id: sessionId,
          machineId,
          userId: 'user-1',
        } as SessionMeta,
      });
      let latest: UseCodeCollabSessionFileProviderResult | undefined;
      function Harness() {
        const result = useCodeCollabSessionFileProvider({
          workspaceId: 'workspace-1',
          sessionId,
          machineId,
          requestedRole: role,
        });
        useEffect(() => {
          latest = result;
        }, [result]);
        return null;
      }
      render(createElement(Provider, { store }, createElement(Harness)));
      await flushMicrotasks();
      // Opening historical evidence must not start a live watch or publish FI, even on a miss.
      expect(await latest!.provider!.getDiff('a.ts', 'retained-turn')).toMatchObject({
        status: 'unavailable',
        message: 'Evidence expired',
      });
      expect(watching).toBe(false);
      const result = await latest!.provider!.getAllChangesDiff!();
      expect(result).toMatchObject({
        status: 'ready',
        entries: [{ path: 'a.ts', diff: { status: 'deferred' } }],
      });
      expect(watching).toBe(role === 'write');
      releaseActivation();
      await flushMicrotasks();
      // Failure of the optional publisher leaves exact content reads usable.
      expect(await latest!.provider!.getAllChangesDiff!()).toMatchObject({ status: 'ready' });
      await flushMicrotasks();
    }
  );

  it('publishes the remote file index after a read-only Flock catchup', async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const store = createStore();
    const sessionId = 'session-remote-first-sync' as SessionId;
    const machineId = 'machine-1' as MachineId;
    let remoteVisible = false;
    const scan = vi.fn(() =>
      remoteVisible
        ? [{ key: ['README.md'], value: { kind: 'text', change: { diff: [1, 0] } } }]
        : []
    );
    const fakeFlock = {
      scan,
      subscribe: vi.fn(() => vi.fn()),
    };
    const initDirectory = vi.fn(
      () => new Promise<{ status: 'ok'; path: string; publishedEntries: number }>(() => undefined)
    );
    const syncOnce = vi.fn(async () => {
      remoteVisible = true;
    });
    const joinRoom = vi.fn(async () => {
      remoteVisible = true;
      return makeSyncedFlockRoom();
    });
    const openFlockDoc = vi.fn(async () => ({
      flock: fakeFlock,
      syncOnce,
      joinRoom,
    }));
    store.set(
      runtimeAtom,
      createRuntime({
        repo: { openFlockDoc },
        requestCodeCollabInitDirectory: initDirectory,
      })
    );
    store.set(sessionMetaCacheAtom, {
      [getSessionRoomId(sessionId)]: {
        id: sessionId,
        machineId,
        userId: 'user-1',
      } as SessionMeta,
    });

    const updates: UseCodeCollabSessionFileProviderResult[] = [];
    render(
      createElement(
        Provider,
        { store },
        createElement(ProviderHarness, {
          sessionId,
          machineId,
          onUpdate: (result) => updates.push(result),
        })
      )
    );

    await flushMicrotasks();
    expect(openFlockDoc).toHaveBeenCalledWith('workspace-1:fi:session-remote-first-sync');
    expect(syncOnce).not.toHaveBeenCalled();
    expect(joinRoom).toHaveBeenCalledTimes(1);
    expect(initDirectory).not.toHaveBeenCalled();
    expect(updates.at(-1)).toMatchObject({
      status: 'ready',
      role: 'write',
    });
    await expect(updates.at(-1)?.provider?.listFiles()).resolves.toEqual([
      expect.objectContaining({ path: 'README.md' }),
    ]);
  });

  it('publishes an empty file index after read-only catchup without initializing directories', async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const store = createStore();
    const sessionId = 'session-empty-catchup' as SessionId;
    const machineId = 'machine-1' as MachineId;
    const scan = vi.fn(() => []);
    const fakeFlock = {
      scan,
      subscribe: vi.fn(() => vi.fn()),
    };
    const initDirectory = vi.fn(async () => ({
      status: 'ok' as const,
      path: '.',
      publishedEntries: 1,
    }));
    const syncOnce = vi.fn(async () => undefined);
    const joinRoom = vi.fn(async () => makeSyncedFlockRoom());
    const openFlockDoc = vi.fn(async () => ({
      flock: fakeFlock,
      syncOnce,
      joinRoom,
    }));
    store.set(
      runtimeAtom,
      createRuntime({
        repo: { openFlockDoc },
        requestCodeCollabInitDirectory: initDirectory,
      })
    );
    store.set(sessionMetaCacheAtom, {
      [getSessionRoomId(sessionId)]: {
        id: sessionId,
        machineId,
        userId: 'user-1',
      } as SessionMeta,
    });

    const updates: UseCodeCollabSessionFileProviderResult[] = [];
    render(
      createElement(
        Provider,
        { store },
        createElement(ProviderHarness, {
          sessionId,
          machineId,
          onUpdate: (result) => updates.push(result),
        })
      )
    );

    await flushMicrotasks();
    expect(syncOnce).not.toHaveBeenCalled();
    expect(joinRoom).toHaveBeenCalledTimes(1);
    expect(initDirectory).not.toHaveBeenCalled();
    expect(updates.at(-1)?.status).toBe('empty');
  });

  it('stops exposing the old file index while the same workspace runtime is replaced', async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const store = createStore();
    const sessionId = 'session-runtime-replaced' as SessionId;
    const machineId = 'machine-runtime-replaced' as MachineId;
    const makeFlock = (path: string) => ({
      scan: vi.fn(() => [{ key: [path], value: { kind: 'text' } }]),
      version: vi.fn(() => ({
        'test-peer': { physicalTime: 1, logicalCounter: 0 },
      })),
      subscribe: vi.fn(() => vi.fn()),
    });
    const makeHandle = (path: string) => ({
      flock: makeFlock(path),
      syncOnce: vi.fn(),
      joinRoom: vi.fn(async () => makeSyncedFlockRoom()),
    });
    const firstRuntime = createRuntime({
      repo: { openFlockDoc: vi.fn(async () => makeHandle('old.ts')) },
    });
    let resolveSecondHandle!: (handle: ReturnType<typeof makeHandle>) => void;
    const secondHandle = new Promise<ReturnType<typeof makeHandle>>((resolve) => {
      resolveSecondHandle = resolve;
    });
    const secondRuntime = createRuntime({
      repo: { openFlockDoc: vi.fn(async () => await secondHandle) },
    });
    store.set(runtimeAtom, firstRuntime);
    store.set(sessionMetaCacheAtom, {
      [getSessionRoomId(sessionId)]: {
        id: sessionId,
        machineId,
        userId: 'user-1',
      } as SessionMeta,
    });

    const updates: UseCodeCollabSessionFileProviderResult[] = [];
    render(
      createElement(
        Provider,
        { store },
        createElement(ProviderHarness, {
          sessionId,
          machineId,
          onUpdate: (result) => updates.push(result),
        })
      )
    );
    await flushMicrotasks();
    await expect(updates.at(-1)?.provider?.listFiles()).resolves.toEqual([
      expect.objectContaining({ path: 'old.ts' }),
    ]);

    act(() => {
      store.set(runtimeAtom, secondRuntime);
    });
    await flushMicrotasks(2);
    expect(updates.at(-1)).toMatchObject({ status: 'loading', provider: null });

    resolveSecondHandle(makeHandle('new.ts'));
    await flushMicrotasks();
    await expect(updates.at(-1)?.provider?.listFiles()).resolves.toEqual([
      expect.objectContaining({ path: 'new.ts' }),
    ]);
  });

  it('keeps one stable provider identity across Flock updates and notifies subscribers in place', async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const store = createStore();
    const sessionId = 'session-stable-provider' as SessionId;
    const machineId = 'machine-stable' as MachineId;
    let fileIndexListener:
      | ((batch: { events: readonly { key: readonly unknown[]; value?: unknown }[] }) => void)
      | null = null;
    const flock = {
      scan: vi.fn(() => [{ key: ['a.ts'], value: { kind: 'text' } }]),
      subscribe: vi.fn((listener) => {
        fileIndexListener = listener;
        return vi.fn();
      }),
    };
    store.set(
      runtimeAtom,
      createRuntime({
        repo: {
          openFlockDoc: vi.fn(async () => ({
            flock,
            joinRoom: vi.fn(async () => makeSyncedFlockRoom()),
          })),
        },
      })
    );
    store.set(sessionMetaCacheAtom, {
      [getSessionRoomId(sessionId)]: {
        id: sessionId,
        machineId,
        userId: 'user-1',
      } as SessionMeta,
    });

    const updates: UseCodeCollabSessionFileProviderResult[] = [];
    render(
      createElement(
        Provider,
        { store },
        createElement(ProviderHarness, {
          sessionId,
          machineId,
          onUpdate: (result) => updates.push(result),
        })
      )
    );
    await flushMicrotasks();

    const firstProvider = updates.at(-1)?.provider;
    expect(firstProvider).not.toBeNull();
    const observedSnapshots: string[][] = [];
    const unsubscribe = firstProvider!.subscribeFiles!((entries) => {
      observedSnapshots.push(entries.map((entry) => entry.path));
    });

    await act(async () => {
      fileIndexListener?.({
        events: [
          {
            key: ['b.ts'],
            value: { kind: 'text', change: { diff: [3, 1] as [number, number] } },
          },
        ],
      });
    });
    await flushMicrotasks();

    expect(updates.at(-1)?.provider).toBe(firstProvider);
    expect(observedSnapshots).toEqual([['a.ts'], ['a.ts', 'b.ts']]);
    await expect(firstProvider!.listChangedFiles()).resolves.toMatchObject({
      status: 'ready',
      files: [expect.objectContaining({ path: 'b.ts', add: 3, del: 1 })],
    });
    unsubscribe();
  });

  it.each([
    {
      label: 'on-demand daemon',
      capabilities: { codeCollabOnDemandQueries: 1 },
      expectFlock: false,
    },
    { label: 'legacy daemon', capabilities: {}, expectFlock: true },
  ])(
    'gates file-index Flock subscription when acquireFileIndex is false ($label)',
    async ({ capabilities, expectFlock }) => {
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
      const store = createStore();
      const sessionId = `session-gate-${expectFlock ? 'legacy' : 'ondemand'}` as SessionId;
      const machineId = `machine-gate-${expectFlock ? 'legacy' : 'ondemand'}` as MachineId;
      const flock = {
        scan: vi.fn(() => [{ key: ['README.md'], value: { kind: 'text' } }]),
        subscribe: vi.fn(() => vi.fn()),
      };
      const openFlockDoc = vi.fn(async () => ({
        flock,
        joinRoom: vi.fn(async () => makeSyncedFlockRoom()),
      }));
      const requestLocalCodeCollabFileIndex = vi.fn();
      store.set(
        runtimeAtom,
        createRuntime({
          repo: { openFlockDoc },
          requestLocalCodeCollabFileIndex,
          requestCodeCollabSearchFiles: vi.fn(),
          requestCodeCollabListDir: vi.fn(),
          requestCodeCollabCheckPaths: vi.fn(),
        })
      );
      store.set(machineMetaCacheAtom, {
        [getMachineRoomId(machineId)]: {
          id: machineId,
          protocolCapabilities: capabilities,
        } as unknown as MachineMeta,
      });
      store.set(sessionMetaCacheAtom, {
        [getSessionRoomId(sessionId)]: {
          id: sessionId,
          machineId,
          userId: 'user-1',
        } as SessionMeta,
      });

      const updates: UseCodeCollabSessionFileProviderResult[] = [];
      render(
        createElement(
          Provider,
          { store },
          createElement(ProviderHarness, {
            sessionId,
            machineId,
            acquireFileIndex: false,
            onUpdate: (result) => updates.push(result),
          })
        )
      );
      await flushMicrotasks();

      const latest = updates.at(-1);
      expect(latest?.status).toBe('ready');
      expect(latest?.provider?.supportsOnDemandQueries).toBe(!expectFlock);
      expect(openFlockDoc).toHaveBeenCalledTimes(expectFlock ? 1 : 0);
      if (!expectFlock) {
        expect(requestLocalCodeCollabFileIndex).not.toHaveBeenCalled();
      } else {
        expect((await latest?.provider?.listFiles())?.map((entry) => entry.path)).toEqual([
          'README.md',
        ]);
      }
    }
  );

  it('uses E2EE v3 Browse and DiffList in encrypted workspaces without FI, serves file tree/links/diff list, keeps content on existing signed RPC, and never probes local v3-context', async () => {
    const store = createStore();
    const sessionId = 'session-e2ee-v3-list' as SessionId;
    const machineId = 'machine-e2ee-v3' as MachineId;
    const session = { id: sessionId, machineId, userId: 'user-1' } as SessionMeta;
    const HOST_A = 'a'.repeat(32);

    const openFlockDoc = vi.fn(async () => {
      throw new Error('FI Flock must not be opened when E2EE v3 Browse + DiffList are active');
    });
    const requestLocalCodeCollabV3Context = vi.fn(async () => {
      throw new Error('local v3-context must not be called for remote cloud target');
    });
    const requestCodeCollabV3Context = vi.fn(async (plane: string) => {
      expect(plane).toBe('e2ee');
      return {
        status: 'ok' as const,
        hostInstance: HOST_A,
        capabilityGeneration: 2,
        capabilities: {
          codeCollabV3E2eeBrowse: 1,
          codeCollabV3E2eeDiffList: 1,
        },
      };
    });
    const queryKinds: string[] = [];
    const requestCodeCollabV3Query = vi.fn(async (plane: string, _m: MachineId, params: any) => {
      expect(plane).toBe('e2ee');
      queryKinds.push(params.kind);
      if (params.kind === 'dir') {
        return {
          status: 'ok' as const,
          revision: 'rev-dir-1',
          entries: [{ name: 'README.md', kind: 'file' as const }],
          nextCursor: null,
          coverage: 'complete' as const,
          consistency: 'live' as const,
        };
      }
      if (params.kind === 'check') {
        return {
          status: 'ok' as const,
          revision: 'rev-chk-1',
          entries: [{ index: 0, kind: 'file' as const }],
          nextCursor: null,
          coverage: 'complete' as const,
          consistency: 'live' as const,
        };
      }
      return {
        status: 'ok' as const,
        revision: 'rev-s-1',
        entries: [{ path: 'README.md', score: 100 }],
        nextCursor: null,
        coverage: 'complete' as const,
        consistency: 'snapshot' as const,
      };
    });
    const requestCodeCollabV3Diff = vi.fn(async (plane: string) => {
      expect(plane).toBe('e2ee');
      return {
        status: 'ok' as const,
        revision: 'rev-diff-1',
        comparisonId: 'cmp-e2ee-1',
        base: 'main',
        entries: [{ path: 'README.md', status: 'ok' as const, add: 3, del: 1 }],
        nextCursor: null,
        coverage: 'complete' as const,
        consistency: 'snapshot' as const,
      };
    });
    const requestFilePreview = vi.fn(async () => ({
      status: 'ok' as const,
      kind: 'text' as const,
      path: 'README.md',
      content: { encoding: 'utf8-plain' as const, text: '# E2EE content\n' },
      digest: `sha256:${'1'.repeat(64)}`,
      rawBytes: 15,
    }));

    store.set(sessionMetaCacheAtom, { [getSessionRoomId(sessionId)]: session });
    store.set(
      runtimeAtom,
      createRuntime({
        streamsContent: { mode: 'protected' } as never,
        protectedRpcAvailable: true,
        protectedMemberRole: { get: () => 'owner', subscribe: () => () => undefined },
        prepareSessionTarget: async () => 'cloud',
        repo: { openFlockDoc },
        requestLocalCodeCollabV3Context,
        requestCodeCollabV3Context,
        requestCodeCollabV3Query,
        requestCodeCollabV3Diff,
        requestFilePreview,
      })
    );

    const updates: UseCodeCollabSessionFileProviderResult[] = [];
    function LinkProbe() {
      const { matched } = useAgentFileLinkMatch('README.md');
      return createElement('span', { 'data-matched': matched }, 'README.md');
    }
    render(
      createElement(
        Provider,
        { store },
        createElement(SessionAgentFileLinkMenuProvider, {
          session,
          workspaceId: 'workspace-1',
          isVisible: true,
          children: createElement(LinkProbe),
        }),
        createElement(ProviderHarness, {
          sessionId,
          machineId,
          onUpdate: (result) => updates.push(result),
        })
      )
    );
    await flushMicrotasks(10);

    const latest = updates.at(-1);
    expect(latest?.status).toBe('ready');
    expect(openFlockDoc).not.toHaveBeenCalled();
    expect(requestLocalCodeCollabV3Context).not.toHaveBeenCalled();
    expect(requestCodeCollabV3Context).toHaveBeenCalled();

    // File tree via E2EE v3-query(dir)
    await latest?.provider?.initializeDirectory?.('');
    expect((await latest?.provider?.listFiles())?.map((e) => e.path)).toEqual(['README.md']);

    // Diff list via E2EE v3-diff
    const changed = await latest?.provider?.refreshChangedFiles?.();
    expect(changed?.status).toBe('ready');
    if (changed?.status === 'ready') {
      expect(changed.files.map((f) => f.path)).toEqual(['README.md']);
    }

    // File content open stays on existing signed previewFile (NOT remote v3 content read)
    const opened = await latest?.provider?.openFile('README.md');
    expect(opened?.status).toBe('ready');
    expect(requestFilePreview).toHaveBeenCalledTimes(1);
    expect(queryKinds).not.toContain('file');
  });

  it('lets a Guest probe session-read v3 diffs, refuses silent FI downgrade on revocation, and never uses machine reads', async () => {
    // 1. A Guest probes the E2EE v3 context for its session; no context keeps the existing path.
    const guestStore = createStore();
    const sessionId = 'session-e2ee-guest' as SessionId;
    const machineId = 'machine-e2ee-guest' as MachineId;
    const session = { id: sessionId, machineId, userId: 'user-1' } as SessionMeta;
    const guestFlock = new Flock('guest-fi');
    guestFlock.set(['README.md'], { kind: 'text' });
    guestFlock.commit();
    const guestContextProbe = vi.fn(async () => null);
    guestStore.set(sessionMetaCacheAtom, { [getSessionRoomId(sessionId)]: session });
    guestStore.set(
      runtimeAtom,
      createRuntime({
        streamsContent: { mode: 'protected' } as never,
        protectedRpcAvailable: true,
        protectedMemberRole: { get: () => 'guest', subscribe: () => () => undefined },
        prepareSessionTarget: async () => 'cloud',
        repo: {
          openFlockDoc: async () => ({
            flock: guestFlock,
            joinRoom: async () => makeSyncedFlockRoom(Promise.resolve()),
          }),
        },
        requestCodeCollabV3Context: guestContextProbe,
        requestCodeCollabV3Query: vi.fn(async () => null),
        requestCodeCollabV3Diff: vi.fn(async () => null),
      })
    );
    const guestUpdates: UseCodeCollabSessionFileProviderResult[] = [];
    render(
      createElement(
        Provider,
        { store: guestStore },
        createElement(ProviderHarness, {
          sessionId,
          machineId,
          onUpdate: (result) => guestUpdates.push(result),
        })
      )
    );
    await flushMicrotasks(8);
    expect(guestContextProbe).toHaveBeenCalledWith(
      'e2ee',
      machineId,
      { sessionId },
      { ownerSessionId: sessionId }
    );
    expect(guestUpdates.at(-1)?.status).toBe('ready');

    // 2. Revocation error (permission_denied) surfaces status: 'error' without silently downgrading to FI.
    const revokedStore = createStore();
    const revokedFlockOpen = vi.fn(async () => {
      throw new Error('Must not silently downgrade to FI after permission_denied');
    });
    revokedStore.set(sessionMetaCacheAtom, { [getSessionRoomId(sessionId)]: session });
    revokedStore.set(
      runtimeAtom,
      createRuntime({
        streamsContent: { mode: 'protected' } as never,
        protectedRpcAvailable: true,
        protectedMemberRole: { get: () => 'member', subscribe: () => () => undefined },
        prepareSessionTarget: async () => 'cloud',
        repo: { openFlockDoc: revokedFlockOpen },
        requestCodeCollabV3Context: async () => ({
          status: 'error' as const,
          code: 'permission_denied' as const,
        }),
        requestCodeCollabV3Query: vi.fn(async () => null),
        requestCodeCollabV3Diff: vi.fn(async () => null),
      })
    );
    const revokedUpdates: UseCodeCollabSessionFileProviderResult[] = [];
    act(() => {
      root?.render(
        createElement(
          Provider,
          { store: revokedStore },
          createElement(ProviderHarness, {
            sessionId,
            machineId,
            onUpdate: (result) => revokedUpdates.push(result),
          })
        )
      );
    });
    await flushMicrotasks(8);
    expect(revokedUpdates.at(-1)?.status).toBe('error');
    expect(revokedFlockOpen).not.toHaveBeenCalled();

    // 3. Member and Guest both read DiffList/Diff only: Browse is offered but never used.
    for (const role of ['member', 'guest'] as const) {
      const memberStore = createStore();
      const memberFlock = new Flock(`${role}-fi`);
      memberFlock.set(['README.md'], { kind: 'text' });
      memberFlock.commit();
      const memberFlockOpen = vi.fn(async () => ({
        flock: memberFlock,
        joinRoom: async () => makeSyncedFlockRoom(Promise.resolve()),
      }));
      const memberV3Query = vi.fn(async () => {
        throw new Error(`v3-query (machineRead) must not be called for a non-owner ${role}`);
      });
      const memberV3Diff = vi.fn(async () => ({
        status: 'ok' as const,
        revision: `rev-diff-${role}`,
        comparisonId: `cmp-${role}-1`,
        base: 'main',
        entries: [{ path: 'README.md', status: 'ok' as const, add: 1, del: 0 }],
        nextCursor: null,
        coverage: 'complete' as const,
        consistency: 'snapshot' as const,
      }));
      memberStore.set(sessionMetaCacheAtom, { [getSessionRoomId(sessionId)]: session });
      memberStore.set(
        runtimeAtom,
        createRuntime({
          streamsContent: { mode: 'protected' } as never,
          protectedRpcAvailable: true,
          protectedMemberRole: { get: () => role, subscribe: () => () => undefined },
          prepareSessionTarget: async () => 'cloud',
          repo: { openFlockDoc: memberFlockOpen },
          requestCodeCollabV3Context: async () => ({
            status: 'ok' as const,
            hostInstance: 'a'.repeat(32),
            capabilityGeneration: 1,
            capabilities: {
              codeCollabV3E2eeBrowse: 1,
              codeCollabV3E2eeDiffList: 1,
            },
          }),
          requestCodeCollabV3Query: memberV3Query,
          requestCodeCollabV3Diff: memberV3Diff,
        })
      );
      const memberUpdates: UseCodeCollabSessionFileProviderResult[] = [];
      act(() => {
        root?.render(
          createElement(
            Provider,
            { store: memberStore },
            createElement(ProviderHarness, {
              sessionId,
              machineId,
              onUpdate: (result) => memberUpdates.push(result),
            })
          )
        );
      });
      await flushMicrotasks(10);
      const memberLatest = memberUpdates.at(-1);
      expect(memberLatest?.status).toBe('ready');
      expect(memberFlockOpen).toHaveBeenCalledTimes(1);
      expect((await memberLatest?.provider?.listFiles())?.map((e) => e.path)).toEqual([
        'README.md',
      ]);
      expect(memberV3Query).not.toHaveBeenCalled();
      const memberChanges = await memberLatest?.provider?.refreshChangedFiles?.();
      expect(memberChanges?.status).toBe('ready');
      expect(memberV3Diff).toHaveBeenCalledTimes(1);
    }
  });

  const remoteModes = [
    'e2ee',
    'e2ee-save',
    'streams',
    'streams-save',
    'streams-read-role',
  ] as const;
  it.each(remoteModes)('%s v3 reads and save gates', async (mode) => {
    const canSave = mode === 'streams-save' || mode === 'e2ee-save';
    const expectedPlane = mode.startsWith('e2ee') ? 'e2ee' : 'streams';
    const ordinary = expectedPlane === 'streams';
    const saves: CodeCollabV3SaveRequest[] = [];
    const draft = 'x'.repeat(65536) + '世界';
    const draftBytes = new TextEncoder().encode(draft);
    let epoch = 1;
    const listeners = new Set<() => void>();
    const sha256 = (bytes: Uint8Array): CodeCollabV3Sha256Digest =>
      `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
    const fullText = 'line1\nline2\nline3\n';
    const fullBytes = new TextEncoder().encode(fullText);
    const fullDigest = sha256(fullBytes);
    const part1 = fullBytes.subarray(0, 6);
    const part2 = fullBytes.subarray(6);
    const smallText = 'small\n';
    const smallBytes = new TextEncoder().encode(smallText);
    const smallDigest = sha256(smallBytes);
    const patchText = [
      'diff --git a/README.md b/README.md',
      '--- a/README.md',
      '+++ b/README.md',
      '@@ -1 +1 @@',
      '-old',
      '+new',
      '',
    ].join('\n');
    const patchBytes = new TextEncoder().encode(patchText);
    const patchDigest = sha256(patchBytes);

    const store = createStore();
    const sessionId = 'session-e2ee-v3-read' as SessionId;
    const machineId = 'machine-e2ee-read' as MachineId;
    const session = { id: sessionId, machineId, userId: 'user-1' } as SessionMeta;
    const HOST_A = 'a'.repeat(32);

    const legacyPreview = vi.fn(async () => {
      throw new Error('legacy previewFile must not be called when E2EE v3 Files is active');
    });
    const legacyDiff = vi.fn(async () => {
      throw new Error('legacy openCurrentDiff must not be called when E2EE v3 Diff is active');
    });
    const legacySave = vi.fn(async (_m: MachineId, req: { baseDigest: string }) => ({
      status: 'ok' as const,
      digest: `sha256:${'9'.repeat(64)}`,
      rawBytes: 12,
      baseDigestUsed: req.baseDigest,
    }));
    const v3ReadCalls: unknown[] = [];
    const v3DiffReadCalls: unknown[] = [];
    const v3VerifyDigestCalls: unknown[] = [];

    store.set(sessionMetaCacheAtom, { [getSessionRoomId(sessionId)]: session });
    store.set(
      runtimeAtom,
      createRuntime({
        streamsContent: { mode: ordinary ? 'plaintext' : 'protected' },
        streamsCodeCollabAccess: {
          getEpoch: () => epoch,
          subscribe: (listener: () => void) => {
            listeners.add(listener);
            return () => listeners.delete(listener);
          },
        },
        protectedRpcAvailable: true,
        protectedMemberRole: { get: () => 'owner', subscribe: () => () => undefined },
        prepareSessionTarget: async () => 'cloud',
        repo: {
          openFlockDoc: async () => {
            throw new Error('FI must not open when E2EE v3 Browse+DiffList active');
          },
        },
        requestFilePreview: legacyPreview,
        requestCodeCollabOpenCurrentDiff: legacyDiff,
        requestCodeCollabSaveText: legacySave,
        requestCodeCollabV3Save: async (
          plane: string,
          machine: MachineId,
          req: CodeCollabV3SaveRequest
        ): Promise<CodeCollabV3SaveResponse | null> => {
          expect(plane).toBe(expectedPlane);
          expect(machine).toBe(machineId);
          saves.push(req);
          switch (req.op) {
            case 'begin':
              return {
                status: 'ok',
                uploadId: 'upload-1',
                blockBytes: 65536,
                expiresAt: 9999999999999,
              };
            case 'put':
              return { status: 'ok', accepted: true, index: req.index };
            case 'single':
            case 'commit':
              return null;
            case 'status':
              if (saves.at(-2)?.op === 'single') return { status: 'error', code: 'unavailable' };
              return {
                status: 'ok',
                version: 'saved',
                rawBytes: draftBytes.byteLength,
                digest: sha256(draftBytes),
              };
            default:
              throw Error('unexpected save operation');
          }
        },
        requestCodeCollabV3Context: async (plane: string) => {
          expect(plane).toBe(expectedPlane);
          return {
            status: 'ok' as const,
            hostInstance: HOST_A,
            capabilityGeneration: 2,
            capabilities: ordinary
              ? {
                  codeCollabV3StreamsFiles: 1,
                  codeCollabV3StreamsDiff: 1,
                  ...(canSave || mode === 'streams-read-role'
                    ? { codeCollabV3StreamsSave: 1 }
                    : {}),
                }
              : {
                  codeCollabV3E2eeBrowse: 1,
                  codeCollabV3E2eeFiles: 1,
                  codeCollabV3E2eeDiffList: 1,
                  codeCollabV3E2eeDiff: 1,
                  ...(canSave ? { codeCollabV3E2eeSave: 1 } : {}),
                },
          };
        },
        requestCodeCollabV3Query: async (plane: string, _m: MachineId, params: any) => {
          expect(plane).toBe(expectedPlane);
          if (params.kind === 'file' && params.path === 'small.ts') {
            if (params.requireDigest && params.knownDigest === smallDigest) {
              v3VerifyDigestCalls.push(params);
              return { status: 'unchanged' as const, version: 'v-small-1' };
            }
            return {
              status: 'ok' as const,
              file: {
                handle: 'h-small',
                version: 'v-small-1',
                rawBytes: smallBytes.byteLength,
                kind: 'text' as const,
                format: { encoding: 'utf8' as const, eol: 'lf' as const, bom: false },
                blockBytes: 65536,
              },
              inlineBlocks: [
                {
                  version: 'v-small-1',
                  offset: 0,
                  rawLength: smallBytes.byteLength,
                  totalBytes: smallBytes.byteLength,
                  encoding: 'raw' as const,
                  encodedLength: smallBytes.byteLength,
                  blockDigest: smallDigest,
                  data: encodeCodeCollabV3Base64(smallBytes),
                },
              ],
              nextOffset: null,
            };
          }
          if (params.kind === 'file' && params.path === 'README.md') {
            return {
              status: 'ok' as const,
              file: {
                handle: 'h-readme',
                version: 'v-readme-1',
                rawBytes: fullBytes.byteLength,
                kind: 'text' as const,
                format: { encoding: 'utf8' as const, eol: 'lf' as const, bom: false },
                ...(params.requireDigest ? { digest: fullDigest } : {}),
                blockBytes: 6,
              },
              inlineBlocks: [
                {
                  version: 'v-readme-1',
                  offset: 0,
                  rawLength: part1.byteLength,
                  totalBytes: fullBytes.byteLength,
                  encoding: 'raw' as const,
                  encodedLength: part1.byteLength,
                  blockDigest: sha256(part1),
                  data: encodeCodeCollabV3Base64(part1),
                },
              ],
              nextOffset: part1.byteLength,
            };
          }
          return {
            status: 'ok' as const,
            revision: 'rev-1',
            entries: [],
            nextCursor: null,
            coverage: 'complete' as const,
            consistency: 'live' as const,
          };
        },
        requestCodeCollabV3Read: async (plane: string, _m: MachineId, params: any) => {
          expect(plane).toBe(expectedPlane);
          v3ReadCalls.push(params);
          return {
            status: 'ok' as const,
            blocks: [
              {
                version: 'v-readme-1',
                offset: part1.byteLength,
                rawLength: part2.byteLength,
                totalBytes: fullBytes.byteLength,
                encoding: 'raw' as const,
                encodedLength: part2.byteLength,
                blockDigest: sha256(part2),
                data: encodeCodeCollabV3Base64(part2),
              },
            ],
            nextOffset: null,
          };
        },
        requestCodeCollabV3Diff: async (plane: string, _m: MachineId, params: any) => {
          expect(plane).toBe(expectedPlane);
          if (params.path === 'README.md') {
            return {
              status: 'ok' as const,
              comparisonId: 'cmp-e2ee-read-1',
              details: [
                {
                  path: 'README.md',
                  status: 'ok' as const,
                  base: {
                    handle: 'h-base',
                    version: 'v0',
                    rawBytes: 4,
                    digest: sha256(new TextEncoder().encode('old\n')),
                    blockBytes: 65536,
                  },
                  head: {
                    handle: 'h-head',
                    version: 'v1',
                    rawBytes: 4,
                    digest: sha256(new TextEncoder().encode('new\n')),
                    blockBytes: 65536,
                  },
                  patch: {
                    status: 'available' as const,
                    segments: [
                      {
                        comparisonId: 'cmp-e2ee-read-1',
                        path: 'README.md',
                        handle: 'h-patch-0',
                        version: 'vp0',
                        segmentIndex: 0,
                        oldStartLine: 1,
                        oldLineCount: 1,
                        newStartLine: 1,
                        newLineCount: 1,
                        rawBytes: patchBytes.byteLength,
                        blockBytes: 65536,
                        digest: patchDigest,
                      },
                    ],
                    nextCursor: null,
                  },
                },
              ],
              nextCursor: null,
            };
          }
          return {
            status: 'ok' as const,
            revision: 'rev-d-1',
            comparisonId: 'cmp-e2ee-read-1',
            base: 'main',
            entries: [{ path: 'README.md', status: 'ok' as const, add: 1, del: 1 }],
            nextCursor: null,
            coverage: 'complete' as const,
            consistency: 'snapshot' as const,
          };
        },
        requestCodeCollabV3DiffRead: async (plane: string, _m: MachineId, params: any) => {
          expect(plane).toBe(expectedPlane);
          v3DiffReadCalls.push(params);
          return {
            status: 'ok' as const,
            results: [
              {
                index: 0,
                blocks: [
                  {
                    version: 'vp0',
                    offset: 0,
                    rawLength: patchBytes.byteLength,
                    totalBytes: patchBytes.byteLength,
                    encoding: 'raw' as const,
                    encodedLength: patchBytes.byteLength,
                    blockDigest: patchDigest,
                    data: encodeCodeCollabV3Base64(patchBytes),
                  },
                ],
                nextOffset: null,
              },
            ],
            nextIndex: null,
          };
        },
      })
    );

    const updates: UseCodeCollabSessionFileProviderResult[] = [];
    render(
      createElement(
        Provider,
        { store },
        createElement(ProviderHarness, {
          requestedRole: mode === 'streams-read-role' ? 'read' : 'write',
          sessionId,
          machineId,
          onUpdate: (result) => updates.push(result),
        })
      )
    );
    await flushMicrotasks(10);
    const provider = updates.at(-1)?.provider;
    expect(provider).toBeTruthy();

    const preview = await provider!.openFile('README.md');
    expect(preview.status).toBe('ready');
    if (preview.status === 'ready') {
      expect(preview.snapshot.kind).toBe('paged-text');
      expect(preview.entry.readonly).toBe(true);
    }
    expect((await provider!.saveText('README.md', 'truncated')).status).toBe('unavailable');
    expect(legacySave).not.toHaveBeenCalled();

    const full = await provider!.openFile('README.md', {
      previewSignal: new AbortController().signal,
      fullEdit: true,
    });
    expect(full.status).toBe('ready');
    expect(v3ReadCalls).toHaveLength(1);
    expect(legacyPreview).not.toHaveBeenCalled();
    const saved = await provider!.saveText('README.md', canSave ? draft : 'updated full\n');
    if (canSave) {
      expect(saved.status).toBe('ready');
      if (full.status === 'ready') expect(full.entry.readonly).toBe(false);
      expect(saves.map((r) => r.op)).toEqual(['begin', 'put', 'put', 'commit', 'status']);
      expect(new Set(saves.map((r) => r.saveId)).size).toBe(1);
      expect(saves[0]).toMatchObject({
        baseDigest: fullDigest,
        baseVersion: 'v-readme-1',
        newDigest: sha256(draftBytes),
      });
      const blocks = saves.filter((r) => r.op === 'put').sort((a, b) => a.index - b.index);
      expect(blocks.map((b) => Buffer.from(b.data, 'base64').toString()).join('')).toBe(draft);
      await expect(provider!.saveText('README.md', 'unconfirmed')).rejects.toThrow(/unknown/i);
      await expect(provider!.saveText('README.md', 'newer draft')).rejects.toThrow(/unknown/i);
      expect(saves.slice(5).map((r) => r.op)).toEqual(['single', 'status']);
      expect(saves[5]?.saveId).toEqual(saves[6]?.saveId);
      expect(legacySave).not.toHaveBeenCalled();
    } else if (ordinary) {
      expect(saved.status).toBe('unavailable');
      if (full.status === 'ready') expect(full.entry.readonly).toBe(true);
      expect(legacySave).not.toHaveBeenCalled();
    } else {
      expect(saved.status).toBe('ready');
      expect(legacySave).toHaveBeenCalledTimes(1);
      expect(legacySave.mock.calls[0]?.[1]?.baseDigest).toBe(fullDigest);

      await provider!.openFile('small.ts');
      const savedSmall = await provider!.saveText('small.ts', 'small updated\n');
      expect(savedSmall.status).toBe('ready');
      expect(v3VerifyDigestCalls).toHaveLength(1);
      expect(legacySave).toHaveBeenCalledTimes(2);
      expect(legacySave.mock.calls[1]?.[1]?.baseDigest).toBe(smallDigest);
    }
    if (!canSave) expect(saves).toEqual([]);
    const diffRes = await provider!.getDiff('README.md');
    expect(diffRes.status).toBe('ready-parsed');
    expect(v3DiffReadCalls).toHaveLength(1);
    expect(legacyDiff).not.toHaveBeenCalled();
    if (ordinary) {
      act(() => {
        epoch++;
        for (const listener of listeners) listener();
      });
      await flushMicrotasks(10);
      expect(updates.at(-1)?.provider).toBeTruthy();
      expect(updates.at(-1)?.provider).not.toBe(provider);
    }
  });

  it('blocks legacy save fallback on Local v3 without Save, supports E2EE pre-verify conflict override with confirmed diskDigest, fences mid-flight revocation, and clears stale v3Version', async () => {
    const sha256 = (bytes: Uint8Array): CodeCollabV3Sha256Digest =>
      `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
    const v1Bytes = new TextEncoder().encode('v1\n');
    const v1Digest = sha256(v1Bytes);
    const v2Bytes = new TextEncoder().encode('v2-disk\n');
    const v2Digest = sha256(v2Bytes);
    const HOST_A = 'a'.repeat(32);

    const localStore = createStore();
    const localSessionId = 'session-local-no-save' as SessionId;
    const localMachineId = 'machine-local-no-save' as MachineId;
    const localSession = {
      id: localSessionId,
      machineId: localMachineId,
      userId: 'user-1',
    } as SessionMeta;
    const localLegacySave = vi.fn(async () => ({
      status: 'ok' as const,
      digest: v2Digest,
      rawBytes: v2Bytes.byteLength,
    }));
    localStore.set(sessionMetaCacheAtom, { [getSessionRoomId(localSessionId)]: localSession });
    localStore.set(
      runtimeAtom,
      createRuntime({
        prepareSessionTarget: async () => 'local',
        requestCodeCollabSaveText: localLegacySave,
        requestLocalCodeCollabV3Context: async () => ({
          status: 'ok' as const,
          hostInstance: HOST_A,
          capabilityGeneration: 1,
          capabilities: {
            codeCollabV3LocalBrowse: 1,
            codeCollabV3LocalFiles: 1,
          },
        }),
        requestLocalCodeCollabV3Query: async () => ({
          status: 'ok' as const,
          file: {
            handle: 'h-local',
            version: 'v-local-1',
            rawBytes: v1Bytes.byteLength,
            kind: 'text' as const,
            format: { encoding: 'utf8' as const, eol: 'lf' as const, bom: false },
            digest: v1Digest,
            blockBytes: 65536,
          },
          inlineBlocks: [
            {
              version: 'v-local-1',
              offset: 0,
              rawLength: v1Bytes.byteLength,
              totalBytes: v1Bytes.byteLength,
              encoding: 'raw' as const,
              encodedLength: v1Bytes.byteLength,
              blockDigest: v1Digest,
              data: encodeCodeCollabV3Base64(v1Bytes),
            },
          ],
          nextOffset: null,
        }),
        requestLocalCodeCollabV3Read: async () => ({
          status: 'error' as const,
          code: 'unavailable',
        }),
      })
    );
    const localUpdates: UseCodeCollabSessionFileProviderResult[] = [];
    render(
      createElement(
        Provider,
        { store: localStore },
        createElement(ProviderHarness, {
          sessionId: localSessionId,
          machineId: localMachineId,
          onUpdate: (result) => localUpdates.push(result),
        })
      )
    );
    await flushMicrotasks(10);
    const localProvider = localUpdates.at(-1)?.provider!;
    await localProvider.openFile('local.ts');
    expect((await localProvider.saveText('local.ts', 'changed\n')).status).toBe('unavailable');
    expect(localLegacySave).not.toHaveBeenCalled();

    const e2eeStore = createStore();
    const e2eeSessionId = 'session-e2ee-override' as SessionId;
    const e2eeMachineId = 'machine-e2ee-override' as MachineId;
    const e2eeSession = {
      id: e2eeSessionId,
      machineId: e2eeMachineId,
      userId: 'user-1',
    } as SessionMeta;
    let role: 'owner' | 'guest' = 'owner';
    const roleListeners = new Set<() => void>();
    const setRole = (next: 'owner' | 'guest') => {
      role = next;
      for (const listener of roleListeners) listener();
    };
    let releaseLegacySave: () => void = () => undefined;
    let markEnteredLegacySave: () => void = () => undefined;
    let enteredLegacySave: Promise<void> = Promise.resolve();
    let holdLegacySave = false;
    const e2eeLegacySave = vi.fn(async (_m: MachineId, req: { baseDigest: string }) => {
      if (holdLegacySave) {
        holdLegacySave = false;
        markEnteredLegacySave();
        await new Promise<void>((resolve) => {
          releaseLegacySave = resolve;
        });
      }
      return {
        status: 'ok' as const,
        digest: `sha256:${'8'.repeat(64)}`,
        rawBytes: 10,
        baseDigestUsed: req.baseDigest,
      };
    });

    e2eeStore.set(sessionMetaCacheAtom, { [getSessionRoomId(e2eeSessionId)]: e2eeSession });
    e2eeStore.set(
      runtimeAtom,
      createRuntime({
        streamsContent: { mode: 'protected' } as never,
        protectedRpcAvailable: true,
        protectedMemberRole: {
          get: () => role,
          subscribe: (listener: () => void) => {
            roleListeners.add(listener);
            return () => roleListeners.delete(listener);
          },
        },
        prepareSessionTarget: async () => 'cloud',
        repo: {
          openFlockDoc: async () => {
            throw new Error('FI must not open');
          },
        },
        requestCodeCollabSaveText: e2eeLegacySave,
        requestCodeCollabV3Context: async () => ({
          status: 'ok' as const,
          hostInstance: HOST_A,
          capabilityGeneration: 1,
          capabilities: {
            codeCollabV3E2eeBrowse: 1,
            codeCollabV3E2eeFiles: 1,
            codeCollabV3E2eeDiffList: 1,
            codeCollabV3E2eeDiff: 1,
          },
        }),
        requestCodeCollabV3Query: async (_p: string, _m: MachineId, params: any) => {
          if (params.kind === 'file' && params.requireDigest) {
            return {
              status: 'ok' as const,
              file: {
                handle: 'h-v2',
                version: 'v2',
                rawBytes: v2Bytes.byteLength,
                kind: 'text' as const,
                format: { encoding: 'utf8' as const, eol: 'lf' as const, bom: false },
                digest: v2Digest,
                blockBytes: 65536,
              },
            };
          }
          return {
            status: 'ok' as const,
            file: {
              handle: 'h-v1',
              version: 'v1',
              rawBytes: v1Bytes.byteLength,
              kind: 'text' as const,
              format: { encoding: 'utf8' as const, eol: 'lf' as const, bom: false },
              blockBytes: 65536,
            },
            inlineBlocks: [
              {
                version: 'v1',
                offset: 0,
                rawLength: v1Bytes.byteLength,
                totalBytes: v1Bytes.byteLength,
                encoding: 'raw' as const,
                encodedLength: v1Bytes.byteLength,
                blockDigest: v1Digest,
                data: encodeCodeCollabV3Base64(v1Bytes),
              },
            ],
            nextOffset: null,
          };
        },
        requestCodeCollabV3Read: async () => ({ status: 'error' as const, code: 'unavailable' }),
        requestCodeCollabV3Diff: async () => ({ status: 'error' as const, code: 'unavailable' }),
        requestCodeCollabV3DiffRead: async () => ({
          status: 'error' as const,
          code: 'unavailable',
        }),
      })
    );
    const e2eeUpdates: UseCodeCollabSessionFileProviderResult[] = [];
    act(() => {
      root?.render(
        createElement(
          Provider,
          { store: e2eeStore },
          createElement(ProviderHarness, {
            sessionId: e2eeSessionId,
            machineId: e2eeMachineId,
            onUpdate: (result) => e2eeUpdates.push(result),
          })
        )
      );
    });
    await flushMicrotasks(10);
    const e2eeProvider = e2eeUpdates.at(-1)?.provider!;
    await e2eeProvider.openFile('conflict.ts');

    let conflictId: string | undefined;
    try {
      await e2eeProvider.saveText('conflict.ts', 'my draft\n');
      expect.fail('Expected SaveTextConflictError');
    } catch (error) {
      expect(error).toBeInstanceOf(SaveTextConflictError);
      conflictId = (error as SaveTextConflictError).conflictId;
    }
    expect(e2eeLegacySave).not.toHaveBeenCalled();

    await e2eeProvider.resolveSaveConflict!('conflict.ts', {
      conflictId: conflictId!,
      resolution: 'override',
    });
    expect(e2eeLegacySave).toHaveBeenCalledTimes(1);
    expect(e2eeLegacySave.mock.calls[0]?.[1]?.baseDigest).toBe(v2Digest);

    const emittedAfterRevoke: string[] = [];
    e2eeProvider.subscribeText!('conflict.ts', (t) => emittedAfterRevoke.push(t));
    holdLegacySave = true;
    enteredLegacySave = new Promise<void>((resolve) => {
      markEnteredLegacySave = resolve;
    });
    const inflightSave = e2eeProvider.saveText('conflict.ts', 'late-draft\n');
    await enteredLegacySave;
    act(() => {
      setRole('guest');
    });
    await flushMicrotasks(6);
    releaseLegacySave();
    const lateResult = await inflightSave;
    expect(lateResult.status).toBe('unavailable');
    expect(emittedAfterRevoke).toEqual([]);
  });

  it('keeps the provider instance stable when SessionMeta clones equal project and projectRun objects, and rebuilds when mounts change', async () => {
    const store = createStore();
    const sessionId = 'stable-mounts-session' as SessionId;
    const machineId = 'stable-mounts-machine' as MachineId;
    const HOST_A = 'c'.repeat(32);

    store.set(
      runtimeAtom,
      createRuntime({
        prepareSessionTarget: async () => 'local',
        requestLocalCodeCollabV3Context: async () => ({
          status: 'ok' as const,
          hostInstance: HOST_A,
          capabilityGeneration: 1,
          capabilities: {
            codeCollabV3LocalBrowse: 1,
            codeCollabV3LocalFiles: 1,
          },
        }),
        requestLocalCodeCollabV3Query: async () => ({
          status: 'ok' as const,
          revision: 'r1',
          entries: [],
          nextCursor: null,
          coverage: 'complete' as const,
          consistency: 'live' as const,
        }),
        requestLocalCodeCollabV3Read: async () => ({
          status: 'error' as const,
          code: 'unavailable',
        }),
      })
    );
    store.set(sessionMetaCacheAtom, {
      [getSessionRoomId(sessionId)]: {
        id: sessionId,
        machineId,
        userId: 'user-1',
        title: 'Initial title',
        project: { kind: 'github', repoFullName: 'loro-dev/lody', branch: 'main' },
        projectRun: {
          members: {
            docs: { access: 'additional', path: 'docs' },
          },
        },
      } as unknown as SessionMeta,
    });

    const updates: UseCodeCollabSessionFileProviderResult[] = [];
    render(
      createElement(
        Provider,
        { store },
        createElement(ProviderHarness, {
          sessionId,
          machineId,
          onUpdate: (result) => updates.push(result),
        })
      )
    );
    await flushMicrotasks(10);
    const initialProvider = updates.at(-1)?.provider;
    expect(initialProvider).toBeTruthy();

    // Update unrelated SessionMeta fields with freshly cloned equal project & projectRun objects.
    act(() => {
      store.set(sessionMetaCacheAtom, {
        [getSessionRoomId(sessionId)]: {
          id: sessionId,
          machineId,
          userId: 'user-1',
          title: 'Updated title after agent turn',
          project: { kind: 'github', repoFullName: 'loro-dev/lody', branch: 'main' },
          projectRun: {
            members: {
              docs: { access: 'additional', path: 'docs' },
            },
          },
        } as unknown as SessionMeta,
      });
    });
    await flushMicrotasks(6);
    expect(updates.at(-1)?.provider).toBe(initialProvider);

    // Changing the actual mounted roots rebuilds the provider so requests remap the new mount.
    act(() => {
      store.set(sessionMetaCacheAtom, {
        [getSessionRoomId(sessionId)]: {
          id: sessionId,
          machineId,
          userId: 'user-1',
          title: 'Added extra mount',
          project: { kind: 'github', repoFullName: 'loro-dev/lody', branch: 'main' },
          projectRun: {
            members: {
              docs: { access: 'additional', path: 'docs' },
              notes: { access: 'additional', path: 'notes' },
            },
          },
        } as unknown as SessionMeta,
      });
    });
    await flushMicrotasks(6);
    expect(updates.at(-1)?.provider).toBeTruthy();
    expect(updates.at(-1)?.provider).not.toBe(initialProvider);
  });
});

function ProviderHarness({
  requestedRole,
  sessionId,
  machineId,
  acquireFileIndex,
  onUpdate,
}: {
  readonly sessionId: SessionId;
  readonly machineId: MachineId;
  readonly acquireFileIndex?: boolean;
  readonly requestedRole?: 'read' | 'write';
  readonly onUpdate: (result: UseCodeCollabSessionFileProviderResult) => void;
}) {
  const result = useCodeCollabSessionFileProvider({
    workspaceId: 'workspace-1',
    sessionId,
    enabled: true,
    ...(acquireFileIndex === undefined ? {} : { acquireFileIndex }),
    requestedRole,
    machineId,
    requestedByUserId: 'user-1',
  });
  useEffect(() => {
    onUpdate(result);
  }, [onUpdate, result]);
  return null;
}

function render(node: ReactNode): void {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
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
