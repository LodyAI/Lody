// @vitest-environment jsdom
import { workspaceContentModeAtom } from '../src/atoms/workspace-content-mode';
import { localProbeResultAtom } from '../src/atoms/local-probe';

import { createElement, useEffect, type ReactNode } from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Provider, createStore } from 'jotai';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Flock } from '@loro-dev/flock-wasm';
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
  materializeCodeCollabV2FileIndexForFileProvider,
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

describe('materializeCodeCollabV2FileIndexForFileProvider', () => {
  it('shows a member root at its directory and rebuilds when the mounts change', () => {
    const fileIndex = {
      'api/main.go': true as const,
      '\0lody-root:member:docs/guide.md': {
        kind: 'file' as const,
        change: { diff: [2, 0] as [number, number] },
      },
    };
    const mounts = [{ rootId: 'member:docs', memberId: 'docs', mountPath: 'docs' }] as never;
    const state = materializeCodeCollabV2FileIndexForFileProvider({
      fileIndex,
      revision: 1,
      sourceState: 'live-collaborative',
      mounts,
    });
    expect(state?.files.map((entry) => entry.path)).toEqual(['api/main.go', 'docs/guide.md']);
    expect(state?.allChanges).toEqual({ 'docs/guide.md': { diff: [2, 0] } });
    // Same revision, new mounts: the display paths must not be reused.
    const renamed = materializeCodeCollabV2FileIndexForFileProvider({
      fileIndex,
      revision: 1,
      sourceState: 'live-collaborative',
      previous: state,
      mounts: [{ rootId: 'member:docs', memberId: 'docs', mountPath: 'notes' }] as never,
    });
    expect(renamed?.files.map((entry) => entry.path)).toContain('notes/guide.md');
  });
});

describe('file-index generation replication', () => {
  it('publishes generation-only updates without replacing legacy file rows', async () => {
    const flock = new Flock('generation-only');
    flock.set(['a.ts'], { kind: 'text', change: { diff: [1, 1] } });
    flock.set(['a.ts', 'v'], { g: 'epoch.1' });
    flock.commit();
    const runtime = createRuntime({
      repo: { openFlockDoc: async () => ({ flock, joinRoom: async () => makeSyncedFlockRoom() }) },
    });
    const lease = await runtime.codeCollabFileIndexCache!.acquire('workspace:fi:owner');
    try {
      await flushMicrotasks(8);
      const first = lease.resource.getSnapshot();
      if (first.status !== 'ready') throw new Error('Index not ready.');
      expect(first.snapshot.generations).toEqual({ 'a.ts': 'epoch.1' });
      flock.set(['a.ts', 'v'], { g: 'epoch.2' });
      flock.commit();
      const second = lease.resource.getSnapshot();
      if (second.status !== 'ready') throw new Error('Index not ready.');
      expect(second.snapshot.generations).toEqual({ 'a.ts': 'epoch.2' });
      expect(second.snapshot.fileIndex).toBe(first.snapshot.fileIndex);
      expect(second.snapshot.revision).toBeGreaterThan(first.snapshot.revision);
    } finally {
      await lease.release();
    }
  });
});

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
        } as SessionMeta,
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
      if (!blobs) {
        await act(async () => {
          expect(await provider?.getAllChangesDiff?.(undefined, 'uncommitted')).toMatchObject({
            status: 'ready',
            entries: [{ path: 'indexed.ts' }],
          });
        });
        expect(state?.summary.changeFilePaths).toEqual(['docs/unindexed.ts', 'indexed.ts']);
        rootUnavailable = true;
        await act(async () => {
          expect(await provider?.refreshChangedFiles?.()).toMatchObject({ status: 'unavailable' });
        });
        expect(await provider?.listChangedFiles()).toMatchObject({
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
        createElement(
          SessionAgentFileLinkMenuProvider,
          { session, workspaceId: 'workspace-1', isVisible: visible },
          createElement(Candidate)
        ),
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
        requestCodeCollabOpenDiffManifest: async () => ({
          status: 'ok',
          entries: [
            {
              path: 'a.ts',
              status: 'ok',
              base: null,
              head: { key: `sha256:${'1'.repeat(64)}`, rawBytes: 1, format: { encoding: 'utf8' } },
            },
          ],
          nextCursor: null,
        }),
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

  it('skips opening the file-index Flock when acquireFileIndex is false and the daemon supports on-demand queries', async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const store = createStore();
    const sessionId = 'session-on-demand-only' as SessionId;
    const machineId = 'machine-on-demand' as MachineId;
    const openFlockDoc = vi.fn();
    const requestLocalCodeCollabFileIndex = vi.fn();
    const requestCodeCollabSearchFiles = vi.fn(async () => ({
      status: 'ok' as const,
      paths: ['src/app.ts'],
      truncated: false,
    }));
    const requestCodeCollabListDir = vi.fn(async () => ({
      status: 'ok' as const,
      path: '.',
      entries: [{ name: 'src', kind: 'dir' as const }],
      truncated: false,
    }));
    const requestCodeCollabCheckPaths = vi.fn(async () => ({
      status: 'ok' as const,
      existing: ['src/app.ts'],
      directories: ['src'],
    }));
    store.set(
      runtimeAtom,
      createRuntime({
        repo: { openFlockDoc },
        requestLocalCodeCollabFileIndex,
        requestCodeCollabSearchFiles,
        requestCodeCollabListDir,
        requestCodeCollabCheckPaths,
      })
    );
    store.set(machineMetaCacheAtom, {
      [getMachineRoomId(machineId)]: {
        id: machineId,
        protocolCapabilities: { codeCollabOnDemandQueries: 1 },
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
    function OnDemandHarness() {
      const result = useCodeCollabSessionFileProvider({
        workspaceId: 'workspace-1',
        sessionId,
        enabled: true,
        acquireFileIndex: false,
        machineId,
        requestedByUserId: 'user-1',
      });
      useEffect(() => {
        updates.push(result);
      }, [result]);
      return null;
    }
    render(createElement(Provider, { store }, createElement(OnDemandHarness)));
    await flushMicrotasks();

    const latest = updates.at(-1);
    expect(latest?.status).toBe('ready');
    expect(openFlockDoc).not.toHaveBeenCalled();
    expect(requestLocalCodeCollabFileIndex).not.toHaveBeenCalled();
    expect(latest?.provider?.supportsOnDemandSearch).toBe(true);
    expect(latest?.provider?.supportsOnDemandListDir).toBe(true);
    expect(latest?.provider?.supportsOnDemandCheckPaths).toBe(true);

    await expect(latest?.provider?.searchFiles('app')).resolves.toEqual([
      expect.objectContaining({ path: 'src/app.ts' }),
    ]);
    await expect(latest?.provider?.listDirectory?.('.')).resolves.toEqual({
      status: 'ok',
      path: '.',
      entries: [{ name: 'src', kind: 'dir' }],
      truncated: false,
    });
    await expect(latest?.provider?.checkPaths?.(['src/app.ts', 'nope.ts'])).resolves.toEqual({
      existing: ['src/app.ts'],
      directories: ['src'],
    });
  });

  it('batch-checks Markdown file links via check-paths without opening the file-index Flock', async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.useFakeTimers();
    try {
      const store = createStore();
      const sessionId = 'session-link-check-paths' as SessionId;
      const machineId = 'machine-link-check-paths' as MachineId;
      const openFlockDoc = vi.fn();
      const requestCodeCollabCheckPaths = vi.fn(
        async (_machineId: MachineId, params: { paths: readonly string[] }) => ({
          status: 'ok' as const,
          existing: params.paths.filter((candidate) => candidate === 'src/real.ts'),
          directories: [],
        })
      );
      store.set(
        runtimeAtom,
        createRuntime({
          repo: { openFlockDoc },
          requestCodeCollabCheckPaths,
        })
      );
      store.set(machineMetaCacheAtom, {
        [getMachineRoomId(machineId)]: {
          id: machineId,
          protocolCapabilities: { codeCollabOnDemandQueries: 1 },
        } as unknown as MachineMeta,
      });
      const session = {
        id: sessionId,
        machineId,
        userId: 'user-1',
      } as SessionMeta;
      store.set(sessionMetaCacheAtom, { [getSessionRoomId(sessionId)]: session });

      function Candidates() {
        const real = useAgentFileLinkMatch('src/real.ts');
        const missing = useAgentFileLinkMatch('src/missing.ts');
        return createElement(
          'div',
          null,
          createElement('span', { 'data-id': 'real', 'data-matched': real.matched }),
          createElement('span', { 'data-id': 'missing', 'data-matched': missing.matched })
        );
      }

      render(
        createElement(
          Provider,
          { store },
          createElement(
            SessionAgentFileLinkMenuProvider,
            { session, workspaceId: 'workspace-1', isVisible: true },
            createElement(Candidates)
          )
        )
      );

      await act(async () => {
        await vi.advanceTimersByTimeAsync(20);
      });

      expect(openFlockDoc).not.toHaveBeenCalled();
      expect(requestCodeCollabCheckPaths).toHaveBeenCalledTimes(1);
      expect(requestCodeCollabCheckPaths).toHaveBeenCalledWith(
        machineId,
        expect.objectContaining({
          sessionId,
          paths: expect.arrayContaining(['src/real.ts', 'src/missing.ts']),
        }),
        { ownerSessionId: sessionId }
      );
      expect(container?.querySelector('[data-id="real"]')?.getAttribute('data-matched')).toBe(
        'true'
      );
      expect(container?.querySelector('[data-id="missing"]')?.getAttribute('data-matched')).toBe(
        'false'
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('retries Markdown file-link checks after transient failure and negative TTL expiry without falling back to Flock', async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.useFakeTimers();
    try {
      const store = createStore();
      const sessionId = 'session-link-retry' as SessionId;
      const machineId = 'machine-link-retry' as MachineId;
      const openFlockDoc = vi.fn();
      let attempt = 0;
      const requestCodeCollabCheckPaths = vi.fn(async () => {
        attempt += 1;
        if (attempt === 1) return null;
        if (attempt === 2) return { status: 'ok' as const, existing: [], directories: [] };
        return { status: 'ok' as const, existing: ['src/later.ts'], directories: [] };
      });
      store.set(
        runtimeAtom,
        createRuntime({ repo: { openFlockDoc }, requestCodeCollabCheckPaths })
      );
      store.set(machineMetaCacheAtom, {
        [getMachineRoomId(machineId)]: {
          id: machineId,
          protocolCapabilities: { codeCollabOnDemandQueries: 1 },
        } as unknown as MachineMeta,
      });
      const session = { id: sessionId, machineId, userId: 'user-1' } as SessionMeta;
      store.set(sessionMetaCacheAtom, { [getSessionRoomId(sessionId)]: session });

      function Candidate({ path }: { readonly path: string }) {
        const { matched } = useAgentFileLinkMatch(path);
        return createElement('span', { 'data-id': 'later', 'data-matched': matched });
      }
      const tree = (visible: boolean) =>
        createElement(
          Provider,
          { store },
          createElement(
            SessionAgentFileLinkMenuProvider,
            { session, workspaceId: 'workspace-1', isVisible: visible },
            createElement(Candidate, { path: 'src/later.ts' })
          )
        );

      render(tree(true));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(20);
      });
      // Attempt 1 returned null (transient timeout): must NOT fall back to Flock.
      expect(openFlockDoc).not.toHaveBeenCalled();
      expect(container?.querySelector('[data-id="later"]')?.getAttribute('data-matched')).toBe(
        'false'
      );

      // Re-showing triggers attempt 2 (file still missing -> negative cached briefly).
      act(() => root?.render(tree(false)));
      act(() => root?.render(tree(true)));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(20);
      });
      expect(requestCodeCollabCheckPaths).toHaveBeenCalledTimes(2);
      expect(container?.querySelector('[data-id="later"]')?.getAttribute('data-matched')).toBe(
        'false'
      );

      // After negative TTL expires, re-showing retries and confirms the newly created file.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(11_000);
      });
      act(() => root?.render(tree(false)));
      act(() => root?.render(tree(true)));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(20);
      });
      expect(requestCodeCollabCheckPaths).toHaveBeenCalledTimes(3);
      expect(openFlockDoc).not.toHaveBeenCalled();
      expect(container?.querySelector('[data-id="later"]')?.getAttribute('data-matched')).toBe(
        'true'
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('prunes deleted paths from cached on-demand directories and ranks multi-root search hits fairly', async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const store = createStore();
    const sessionId = 'session-multi-root-and-prune' as SessionId;
    const machineId = 'machine-multi-root' as MachineId;
    let fileIndexListener:
      | ((batch: { events: readonly { key: readonly unknown[]; value?: unknown }[] }) => void)
      | null = null;
    const flock = {
      scan: vi.fn(() => [
        { key: ['src/keep.ts'], value: { kind: 'text' } },
        { key: ['src/remove.ts'], value: { kind: 'text' } },
      ]),
      subscribe: vi.fn((listener) => {
        fileIndexListener = listener;
        return vi.fn();
      }),
    };
    const requestCodeCollabListDir = vi.fn(async () => ({
      status: 'ok' as const,
      path: 'src',
      entries: [
        { name: 'keep.ts', kind: 'file' as const },
        { name: 'remove.ts', kind: 'file' as const },
      ],
      truncated: false,
    }));
    const requestCodeCollabSearchFiles = vi.fn(
      async (_machineId: MachineId, params: { rootId?: string; query: string }) => {
        if (params.rootId === 'member:docs') {
          return { status: 'ok' as const, paths: ['guide.md'], truncated: false };
        }
        return {
          status: 'ok' as const,
          paths: ['a/guide-helper.ts', 'b/guide-util.ts'],
          truncated: false,
        };
      }
    );
    store.set(
      runtimeAtom,
      createRuntime({
        repo: {
          openFlockDoc: vi.fn(async () => ({
            flock,
            joinRoom: vi.fn(async () => makeSyncedFlockRoom()),
          })),
        },
        requestCodeCollabListDir,
        requestCodeCollabSearchFiles,
        requestCodeCollabCheckPaths: vi.fn(async () => ({ status: 'ok' as const, existing: [] })),
      })
    );
    store.set(machineMetaCacheAtom, {
      [getMachineRoomId(machineId)]: {
        id: machineId,
        protocolCapabilities: { codeCollabOnDemandQueries: 1 },
      } as unknown as MachineMeta,
    });
    store.set(sessionMetaCacheAtom, {
      [getSessionRoomId(sessionId)]: {
        id: sessionId,
        machineId,
        userId: 'user-1',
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
    await flushMicrotasks();

    const provider = updates.at(-1)!.provider!;
    await provider.initializeDirectory!('src');
    // Removing src/remove.ts from Flock must not let cached onDemandDirEntries resurrect it.
    await act(async () => {
      fileIndexListener?.({ events: [{ key: ['src/remove.ts'] }] });
    });
    await flushMicrotasks();
    const afterDelete = (await provider.listFiles()).map((entry) => entry.path);
    expect(afterDelete).toContain('src/keep.ts');
    expect(afterDelete).not.toContain('src/remove.ts');

    // Exact basename match in extra root ranks ahead of substring matches in primary root even with small limit.
    const hits = await provider.searchFiles('guide.md');
    expect(hits[0]?.path).toBe('docs/guide.md');
  });
});

function ProviderHarness({
  sessionId,
  machineId,
  onUpdate,
}: {
  readonly sessionId: SessionId;
  readonly machineId: MachineId;
  readonly onUpdate: (result: UseCodeCollabSessionFileProviderResult) => void;
}) {
  const result = useCodeCollabSessionFileProvider({
    workspaceId: 'workspace-1',
    sessionId,
    enabled: true,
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
