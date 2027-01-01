// @vitest-environment jsdom
import { act, createElement, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Provider, createStore } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getSessionRoomId,
  getMachineRoomId,
  readSessionOperationTargets,
  type MachineId,
  type SessionId,
  type SessionMeta,
  type WorkspaceId,
} from '@lody/shared';
import {
  CLOUD_PLATFORM_CAPABILITIES,
  createStaticStore,
  type CloudApi,
  type PlatformProvider,
} from '@lody/platform';
import { PlatformContext } from '@lody/platform/react';
import { runtimeAtom, type WorkspaceRuntime } from '../src/atoms/runtime';
import { userAtom } from '../src/atoms';
import {
  docMetaCacheReadyAtom,
  machineMetaCacheAtom,
  sessionMetaCacheAtom,
} from '../src/atoms/doc-meta';
import { currentWorkspaceIdAtom, currentWorkspaceSlugAtom } from '../src/atoms/workspace-context';
import {
  setCanonicalWorkspaceTransportProvider,
  type CanonicalWorkspaceCommandTransport,
} from '../src/providers/canonical-app-server-registry';
import { useSessionActions, type SessionActions } from '../src/hooks/use-session-actions';
import { useWorkspacePinSectionActions } from '../src/hooks/use-pin-section-actions';
import { buildVisibleMachineIndex } from '../src/lib/visible-machine-index';
import { createSessionMetaRepo } from './use-session-actions-test-helpers';

const { sendIpcMock } = vi.hoisted(() => ({ sendIpcMock: vi.fn() }));

vi.mock('../src/hooks/use-visible-machine-metas', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/hooks/use-visible-machine-metas')>();
  return {
    ...actual,
    useVisibleMachineMetas: () =>
      buildVisibleMachineIndex({
        rawMachines: new Map([
          ['m-1' as MachineId, { id: 'm-1' as MachineId, ownerUserId: 'user-1' } as never],
        ]),
        convexAccessRows: [],
        currentUserId: 'user-1',
      }),
  };
});

vi.mock('@/lib/auth-bootstrap', () => ({
  readBootstrappedCurrentUser: () => null,
  readStoredAuthToken: () => null,
}));

vi.mock('../src/lib/electron-ipc-client', () => ({
  sendIpc: sendIpcMock,
}));

vi.mock('../src/hooks/use-authenticated-convex', () => ({
  useAuthenticatedConvex: () => ({
    isAuthenticated: false,
    requestAuthRecovery: vi.fn(),
  }),
}));

const testCloudApi = {
  useQuery: () => undefined,
  useMutation: () => vi.fn(async () => ({})),
  useAction: () => vi.fn(async () => undefined),
} as CloudApi;

const testPlatform: PlatformProvider = {
  kind: 'cloud',
  identity: {
    session: createStaticStore({
      status: 'authenticated',
      user: { id: 'user-1', email: 'test@example.test', name: 'Test User' },
    }),
    signOut: () => Promise.resolve(),
  },
  workspaces: {
    state: createStaticStore({
      status: 'ready',
      workspaces: [],
      activeWorkspaceId: null,
    }),
    setActive: () => Promise.resolve(),
  },
  capabilities: CLOUD_PLATFORM_CAPABILITIES,
  cloudApi: testCloudApi,
  sync: { mode: 'cloud' },
};

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

function ActionsProbe({ onReady }: { onReady: (actions: SessionActions) => void }) {
  const actions = useSessionActions();
  useEffect(() => {
    onReady(actions);
  }, [actions, onReady]);
  return null;
}

function createFakeCommandTransport(
  overrides: Partial<CanonicalWorkspaceCommandTransport> = {}
): CanonicalWorkspaceCommandTransport {
  const unexpected = () => Promise.reject(new Error('unexpected canonical command'));
  return {
    createSession: unexpected,
    renameSession: vi.fn(async ({ sessionId, title }) => ({
      sessionId,
      title,
      revision: 2,
    })),
    setSessionArchived: vi.fn(async ({ sessionId, archived }) => ({
      sessionId,
      archived,
      revision: 2,
    })),
    setSessionPinned: vi.fn(async ({ sessionId, pinned, pinSectionId }) => ({
      sessionId,
      pinned,
      ...(pinSectionId !== undefined ? { pinSectionId } : {}),
      revision: 2,
    })),
    deleteSession: unexpected,
    batchSessions: vi.fn(async ({ op, sessionIds }) => ({
      op,
      outcomes: sessionIds.map((sessionId) => ({ sessionId, applied: true })),
    })),
    createSessionTab: unexpected,
    createChildSession: unexpected,
    changeSettings: unexpected,
    saveSchedule: unexpected,
    runSchedule: unexpected,
    configureAutomation: unexpected,
    cancelAutomation: unexpected,
    installProvider: unexpected,
    probeProvider: unexpected,
    authenticateProvider: unexpected,
    createCatalogEntity: unexpected,
    updateCatalogEntity: unexpected,
    deleteCatalogEntity: unexpected,
    addProject: unexpected,
    removeProject: unexpected,
    archiveProject: unexpected,
    enableProject: unexpected,
    stopProject: unexpected,
    renameAgent: unexpected,
    deleteAgent: unexpected,
    selectSessionModel: unexpected,
    ...overrides,
  };
}

describe('useSessionActions canonical workspace command cutover', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    sendIpcMock.mockReset();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    setCanonicalWorkspaceTransportProvider(null);
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  async function mountActions(sessions: readonly SessionMeta[]) {
    const store = createStore();
    const repoHandle = createSessionMetaRepo(sessions);
    const upsertDocMeta = vi.fn(repoHandle.repo.upsertDocMeta);
    const workspaceId = 'lw_canon_1' as WorkspaceId;
    const runtime = {
      workspaceId,
      workspaceSlug: 'lw-canon-1',
      accountId: 'user-1',
      repo: repoHandle.repo,
      writer: {
        upsertDocMeta,
        deleteDoc: vi.fn(async () => undefined),
        flockRowPut: vi.fn(async () => undefined),
        flockRowDelete: vi.fn(async () => undefined),
      },
      readSessionOperationTargets: (
        sessionId: SessionId,
        operation: 'archive' | 'archive-tree' | 'restore' | 'delete' | 'collaboration'
      ) => readSessionOperationTargets(repoHandle.repo, sessionId, operation),
      releaseSessionStore: vi.fn(async () => undefined),
    } as unknown as WorkspaceRuntime;

    store.set(userAtom, { id: 'user-1', name: 'Test User' } as never);
    store.set(currentWorkspaceIdAtom, workspaceId);
    store.set(currentWorkspaceSlugAtom, 'lw-canon-1');
    store.set(runtimeAtom, runtime);
    store.set(machineMetaCacheAtom, {
      [getMachineRoomId('m-1' as MachineId)]: {
        id: 'm-1' as MachineId,
        userId: 'user-1',
        name: 'Local Machine',
      } as never,
    });
    store.set(
      sessionMetaCacheAtom,
      Object.fromEntries(sessions.map((session) => [getSessionRoomId(session.id), session]))
    );

    let actions!: SessionActions;
    await act(async () => {
      root.render(
        createElement(
          PlatformContext.Provider,
          { value: testPlatform },
          createElement(
            Provider,
            { store },
            createElement(ActionsProbe, {
              onReady: (next) => {
                actions = next;
              },
            })
          )
        )
      );
    });
    return { actions, upsertDocMeta, repoHandle, runtime };
  }

  function installCommandTransport(transport: CanonicalWorkspaceCommandTransport) {
    setCanonicalWorkspaceTransportProvider({
      createHistoryTransport: () => null,
      createWorkspaceCommandTransport: () => transport,
    });
  }

  const baseSession = (id: string, extra: Partial<SessionMeta> = {}): SessionMeta =>
    ({
      id: id as SessionId,
      machineId: 'm-1' as MachineId,
      userId: 'user-1',
      title: `Session ${id}`,
      isArchived: false,
      createdAt: '2026-12-01T00:00:00.000Z',
      historyBackend: 'roost',
      ...extra,
    }) as SessionMeta;

  it('routes archiveSession and restoreSession through canonical setSessionArchived without legacy Meta writes', async () => {
    const s1 = baseSession('s-1');
    const s2 = baseSession('s-2', { isArchived: true });
    const commandTransport = createFakeCommandTransport();
    installCommandTransport(commandTransport);

    const { actions, upsertDocMeta } = await mountActions([s1, s2]);

    await act(async () => {
      await actions.archiveSession(s1.id);
      await actions.restoreSession(s2.id);
    });

    expect(commandTransport.setSessionArchived).toHaveBeenNthCalledWith(1, {
      sessionId: 's-1',
      archived: true,
    });
    expect(commandTransport.setSessionArchived).toHaveBeenNthCalledWith(2, {
      sessionId: 's-2',
      archived: false,
    });
    expect(upsertDocMeta).not.toHaveBeenCalled();
  });

  it('routes archiveSessions through canonical batchSessions without legacy Meta writes', async () => {
    const s1 = baseSession('s-1');
    const s2 = baseSession('s-2');
    const commandTransport = createFakeCommandTransport();
    installCommandTransport(commandTransport);

    const { actions, upsertDocMeta } = await mountActions([s1, s2]);

    const result = await actions.archiveSessions([s1.id, s2.id]);
    expect([...result.archived].sort()).toEqual(['s-1', 's-2']);
    expect(result.firstError).toBeUndefined();
    expect(commandTransport.batchSessions).toHaveBeenCalledWith({
      sessionIds: ['s-1', 's-2'],
      op: 'archive',
    });
    expect(upsertDocMeta).not.toHaveBeenCalled();
  });

  it('routes plain rename and plain pin toggle through canonical commands without legacy Meta writes', async () => {
    const s1 = baseSession('s-1');
    const commandTransport = createFakeCommandTransport();
    installCommandTransport(commandTransport);

    const { actions, upsertDocMeta } = await mountActions([s1]);

    await act(async () => {
      await actions.updateSessionTitle(s1.id, '  New Title  ');
      await actions.setSessionPinned(s1.id, true);
    });

    expect(commandTransport.renameSession).toHaveBeenCalledWith({
      sessionId: 's-1',
      title: 'New Title',
    });
    expect(commandTransport.setSessionPinned).toHaveBeenCalledWith({
      sessionId: 's-1',
      pinned: true,
    });
    expect(upsertDocMeta).not.toHaveBeenCalled();
  });

  it('propagates non-unsupported errors without falling back to legacy Meta writes', async () => {
    const s1 = baseSession('s-1');
    const s2 = baseSession('s-2', { isArchived: true });
    const unauthorizedError = Object.assign(new Error('unauthorized'), { code: 'unauthorized' });
    const staleError = Object.assign(new Error('stale'), { code: 'stale' });
    const commandTransport = createFakeCommandTransport({
      setSessionArchived: vi.fn(async ({ archived }) => {
        throw archived ? unauthorizedError : staleError;
      }),
      batchSessions: vi.fn(async () => {
        throw unauthorizedError;
      }),
      renameSession: vi.fn(async () => {
        throw staleError;
      }),
      setSessionPinned: vi.fn(async () => {
        throw unauthorizedError;
      }),
    });
    installCommandTransport(commandTransport);

    const { actions, upsertDocMeta } = await mountActions([s1, s2]);

    await expect(actions.archiveSession(s1.id)).rejects.toBe(unauthorizedError);
    await expect(actions.restoreSession(s2.id)).rejects.toBe(staleError);
    const batchResult = await actions.archiveSessions([s1.id]);
    expect(batchResult.archived.size).toBe(0);
    expect(batchResult.firstError).toBe(unauthorizedError);
    await expect(actions.updateSessionTitle(s1.id, 'Blocked')).rejects.toBe(staleError);
    await expect(actions.setSessionPinned(s1.id, true)).rejects.toBe(unauthorizedError);
    expect(upsertDocMeta).not.toHaveBeenCalled();
  });

  it('falls back cleanly to legacy Meta writes on explicit unsupported error', async () => {
    const s1 = baseSession('s-1');
    const s2 = baseSession('s-2', { isArchived: true });
    const unsupportedError = Object.assign(new Error('Method not found'), { code: -32601 });
    const unavailableUnsupported = Object.assign(new Error('Unavailable'), {
      code: -32005,
      data: { code: 'unsupported' },
    });
    const commandTransport = createFakeCommandTransport({
      setSessionArchived: vi.fn(async () => {
        throw unsupportedError;
      }),
      batchSessions: vi.fn(async () => {
        throw unavailableUnsupported;
      }),
      renameSession: vi.fn(async () => {
        throw unsupportedError;
      }),
      setSessionPinned: vi.fn(async () => {
        throw unavailableUnsupported;
      }),
    });
    installCommandTransport(commandTransport);

    const { actions, upsertDocMeta, repoHandle } = await mountActions([s1, s2]);

    await actions.archiveSession(s1.id);
    expect(repoHandle.getSession(s1.id)?.isArchived).toBe(true);

    await actions.restoreSession(s2.id);
    expect(repoHandle.getSession(s2.id)?.isArchived).toBe(false);

    const batchResult = await actions.archiveSessions([s2.id]);
    expect([...batchResult.archived]).toEqual(['s-2']);
    expect(batchResult.firstError).toBeUndefined();
    expect(repoHandle.getSession(s2.id)?.isArchived).toBe(true);

    await actions.updateSessionTitle(s1.id, 'Fallback Title');
    expect(repoHandle.getSession(s1.id)?.title).toBe('Fallback Title');

    await actions.setSessionPinned(s1.id, true);
    expect(repoHandle.getSession(s1.id)?.isPinned).toBe(true);

    expect(upsertDocMeta).toHaveBeenCalled();
  });

  it('bypasses Roost-only canonical commands for legacy loro sessions and mixed batches', async () => {
    const loro1 = baseSession('s-loro-1', { historyBackend: 'loro' });
    const loro2 = baseSession('s-loro-2', { historyBackend: 'loro', isArchived: true });
    const roost1 = baseSession('s-roost-1', { historyBackend: 'roost' });
    const unauthorizedError = Object.assign(new Error('unauthorized'), { code: 'unauthorized' });
    const commandTransport = createFakeCommandTransport({
      setSessionArchived: vi.fn(async () => {
        throw unauthorizedError;
      }),
      batchSessions: vi.fn(async () => {
        throw unauthorizedError;
      }),
      renameSession: vi.fn(async () => {
        throw unauthorizedError;
      }),
      setSessionPinned: vi.fn(async () => {
        throw unauthorizedError;
      }),
    });
    installCommandTransport(commandTransport);

    const { actions, upsertDocMeta, repoHandle } = await mountActions([loro1, loro2, roost1]);

    await act(async () => {
      await actions.updateSessionTitle(loro1.id, 'Renamed Legacy Loro');
      await actions.setSessionPinned(loro1.id, true);
      await actions.archiveSession(loro1.id);
      await actions.restoreSession(loro2.id);
    });
    expect(repoHandle.getSession(loro1.id)?.title).toBe('Renamed Legacy Loro');
    expect(repoHandle.getSession(loro1.id)?.isPinned).toBe(true);
    expect(repoHandle.getSession(loro1.id)?.isArchived).toBe(true);
    expect(repoHandle.getSession(loro2.id)?.isArchived).toBe(false);

    const mixedBatch = await actions.archiveSessions([loro2.id, roost1.id]);
    expect([...mixedBatch.archived].sort()).toEqual(['s-loro-2', 's-roost-1']);
    expect(mixedBatch.firstError).toBeUndefined();
    expect(repoHandle.getSession(loro2.id)?.isArchived).toBe(true);
    expect(repoHandle.getSession(roost1.id)?.isArchived).toBe(true);

    expect(commandTransport.renameSession).not.toHaveBeenCalled();
    expect(commandTransport.setSessionPinned).not.toHaveBeenCalled();
    expect(commandTransport.setSessionArchived).not.toHaveBeenCalled();
    expect(commandTransport.batchSessions).not.toHaveBeenCalled();
    expect(upsertDocMeta).toHaveBeenCalled();
  });

  it('reads unreadMessageAt, expired snooze, failure id, and parent session from repo when cache is cold in markSessionRead', async () => {
    const rootSession = baseSession('s-root', {
      historyBackend: 'loro',
      lastMessageAt: 1_000,
      lastReadAt: 1_000,
      snoozedUntil: 2_000,
    });
    const tabSession = baseSession('s-tab', {
      historyBackend: 'roost',
      parentSessionId: 's-root' as SessionId,
      lastMessageAt: 1_500,
      unreadMessageAt: 2_500,
      lastReadAt: 1_000,
      lastFailedUserMsgId: 'u-fail-1',
      lastHandledUserMsgId: 'u-fail-1',
    });

    const store = createStore();
    const repoHandle = createSessionMetaRepo([rootSession, tabSession]);
    const upsertDocMeta = vi.fn(repoHandle.repo.upsertDocMeta);
    const workspaceId = 'ws_cloud_1' as WorkspaceId;
    const runtime = {
      workspaceId,
      workspaceSlug: 'ws-cloud-1',
      accountId: 'user-1',
      repo: repoHandle.repo,
      writer: {
        upsertDocMeta,
        deleteDoc: vi.fn(async () => undefined),
        flockRowPut: vi.fn(async () => undefined),
        flockRowDelete: vi.fn(async () => undefined),
      },
      readSessionOperationTargets: (
        sessionId: SessionId,
        operation: 'archive' | 'archive-tree' | 'restore' | 'delete' | 'collaboration'
      ) => readSessionOperationTargets(repoHandle.repo, sessionId, operation),
      releaseSessionStore: vi.fn(async () => undefined),
    } as unknown as WorkspaceRuntime;

    store.set(userAtom, { id: 'user-1', name: 'Test User' } as never);
    store.set(currentWorkspaceIdAtom, workspaceId);
    store.set(currentWorkspaceSlugAtom, 'ws-cloud-1');
    store.set(runtimeAtom, runtime);
    store.set(machineMetaCacheAtom, {
      [getMachineRoomId('m-1' as MachineId)]: {
        id: 'm-1' as MachineId,
        userId: 'user-1',
        name: 'Cloud Machine',
      } as never,
    });
    // Intentionally leave sessionMetaCacheAtom empty to simulate canonical sidebar mode.
    store.set(sessionMetaCacheAtom, {});

    let actions!: SessionActions;
    await act(async () => {
      root.render(
        createElement(
          PlatformContext.Provider,
          { value: testPlatform },
          createElement(
            Provider,
            { store },
            createElement(ActionsProbe, {
              onReady: (next) => {
                actions = next;
              },
            })
          )
        )
      );
    });

    await act(async () => {
      await actions.markSessionRead(tabSession.id, 1_500);
    });

    expect(repoHandle.getSession('s-tab')?.lastReadAt).toBe(2_500);
    expect(repoHandle.getSession('s-tab')?.lastSeenFailedUserMsgId).toBe('u-fail-1');
    expect(repoHandle.getSession('s-root')?.lastReadAt).toBe(2_000);
  });

  it('orders moveToSection before unopened siblings via listDoc when docMetaCacheReadyAtom is false', async () => {
    const store = createStore();
    const workspaceId = 'ws_cloud_1' as WorkspaceId;
    const existingSibling = baseSession('s-sib', {
      isPinned: true,
      pinSectionId: undefined,
      orderKey: 'm',
    });
    const movingSession = baseSession('s-move', {
      isPinned: false,
      pinSectionId: undefined,
      orderKey: undefined,
    });
    const repoHandle = createSessionMetaRepo([existingSibling, movingSession]);
    const listDoc = vi.fn(async () => [
      { docId: getSessionRoomId(existingSibling.id), meta: existingSibling, deleted: false },
      { docId: getSessionRoomId(movingSession.id), meta: movingSession, deleted: false },
    ]);
    const upsertDocMeta = vi.fn(async (roomId: string, next: unknown) => {
      await repoHandle.repo.upsertDocMeta(roomId, next as SessionMeta);
    });
    const runtime = {
      workspaceId,
      workspaceSlug: 'ws-cloud-1',
      accountId: 'user-1',
      repo: { ...repoHandle.repo, listDoc },
      writer: {
        upsertDocMeta,
        deleteDoc: vi.fn(async () => undefined),
        flockRowPut: vi.fn(async () => undefined),
        flockRowDelete: vi.fn(async () => undefined),
      },
      readSessionOperationTargets: (
        sessionId: SessionId,
        operation: 'archive' | 'archive-tree' | 'restore' | 'delete' | 'collaboration'
      ) => readSessionOperationTargets(repoHandle.repo, sessionId, operation),
      releaseSessionStore: vi.fn(async () => undefined),
    } as unknown as WorkspaceRuntime;

    store.set(userAtom, { id: 'user-1', name: 'Test User' } as never);
    store.set(currentWorkspaceIdAtom, workspaceId);
    store.set(currentWorkspaceSlugAtom, 'ws-cloud-1');
    store.set(runtimeAtom, runtime);
    store.set(machineMetaCacheAtom, {
      [getMachineRoomId('m-1' as MachineId)]: {
        id: 'm-1' as MachineId,
        userId: 'user-1',
        name: 'Cloud Machine',
      } as never,
    });
    store.set(docMetaCacheReadyAtom, false);
    // Only the active session is cached; the pinned sibling was never opened.
    store.set(sessionMetaCacheAtom, {
      [getSessionRoomId(movingSession.id)]: movingSession,
    });

    function PinProbe({
      onReady,
    }: {
      onReady: (next: ReturnType<typeof useWorkspacePinSectionActions>) => void;
    }) {
      const pinActions = useWorkspacePinSectionActions({ enabled: false, workspaceRole: 'owner' });
      useEffect(() => {
        onReady(pinActions);
      }, [onReady, pinActions]);
      return null;
    }

    let pinActions!: ReturnType<typeof useWorkspacePinSectionActions>;
    await act(async () => {
      root.render(
        createElement(
          PlatformContext.Provider,
          { value: testPlatform },
          createElement(
            Provider,
            { store },
            createElement(PinProbe, {
              onReady: (next) => {
                pinActions = next;
              },
            })
          )
        )
      );
    });

    await act(async () => {
      await pinActions.moveToSection(movingSession.id, null);
    });

    const moved = repoHandle.getSession('s-move');
    expect(moved?.isPinned).toBe(true);
    expect(typeof moved?.orderKey).toBe('string');
    expect(moved!.orderKey! < 'm').toBe(true);
    expect(listDoc).toHaveBeenCalledTimes(1);
  });
});
