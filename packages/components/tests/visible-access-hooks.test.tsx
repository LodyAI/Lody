// @vitest-environment jsdom
import { workspaceContentModeAtom } from '../src/atoms/workspace-content-mode';

import { act, createElement, useEffect, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Provider, createStore, type Store } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getMachineRoomId,
  getSessionRoomId,
  AGENT_ROLE_VERSION,
  type AgentConfigId,
  type AgentRole,
  type AgentRoleId,
  type LocalProjectId,
  type MachineLegacyMetaFields,
  type MachineId,
  type MachineMeta,
  type SessionId,
  type SessionMeta,
  type WorkspaceId,
} from '@lody/shared';
import { getFunctionName } from 'convex/server';

const queryMocks = vi.hoisted(() => ({
  machineRows: undefined as unknown,
  localProjectRows: undefined as unknown,
  useQuery: vi.fn(),
}));

const machineFlockMocks = vi.hoisted(() => {
  const emptyState = {
    rowsByMachineId: new Map(),
    remoteSyncedMachineIds: new Set(),
  };
  return {
    useMachineFlockRowsByMachineIdsState: vi.fn(() => emptyState),
  };
});
const sharedMachineProjectIndexProbeRender = vi.fn();
const catalogMocks = vi.hoisted(() => ({ roles: [] as unknown[], synced: false }));
vi.mock('../src/hooks/use-workspace-catalog', () => ({
  useWorkspaceCatalog: () => catalogMocks,
  useWorkspaceCatalogSelector: <T,>(selector: (snapshot: typeof catalogMocks) => T) =>
    selector(catalogMocks),
}));

vi.mock('../src/hooks/use-authenticated-convex', () => ({
  useAuthenticatedConvex: () => ({ isAuthenticated: true, isLoading: false }),
}));

vi.mock('../src/hooks/use-recoverable-convex-query', () => ({
  usePublicConvexQuery: () => undefined,
  useRecoverableConvexQuery: (...args: unknown[]) => queryMocks.useQuery(...args),
}));

vi.mock('@/hooks/use-machine-flock-rows', () => machineFlockMocks);
vi.mock('../src/hooks/use-machine-flock-rows', () => machineFlockMocks);

import { createSessionSubmission } from '../src/lib/session-submission';
import { buildDraftUserHistoryEntry } from '../src/lib/session-attachment-draft';
import { createSessionMetaRepo } from './use-session-actions-test-helpers';
import { localProbeResultAtom } from '../src/atoms/local-probe';
import { userAtom } from '../src/atoms';
import { runtimeAtom, type WorkspaceRuntime } from '../src/atoms/runtime';
import { useWorkspaceAgentRoles } from '../src/hooks/use-workspace-agent-roles';
import {
  docMetaCacheReadyAtom,
  machineMetaCacheAtom,
  sessionMetaCacheAtom,
  setDocMetaByRoomIdAtom,
} from '../src/atoms/doc-meta';

import { currentWorkspaceIdAtom, currentWorkspaceSlugAtom } from '../src/atoms/workspace-context';
import {
  useVisibleLocalProjects,
  useVisibleLocalProjectsFromMachineIndex,
} from '../src/hooks/use-visible-local-projects';
import { useVisibleMachineMetas } from '../src/hooks/use-visible-machine-metas';
import {
  useVisibleArchivedSessionMetas,
  useVisibleSessionMetas,
} from '../src/hooks/use-visible-session-metas';
import { WorkspaceRouteTargetProvider } from '../src/providers/workspace-route-target';
import {
  resolveSessionDetailVisibilityState,
  type SessionDetailPresenceState,
} from '../src/lib/session-detail-presence';
import { TEST_CLOUD_PLATFORM, TestCloudPlatformProvider } from './test-platform';
import { PlatformContext } from '@lody/platform/react';
import type { PlatformProvider } from '@lody/platform';
import {
  notifyE2eeLedgerChanged,
  notifyE2eeMachineSharingChanged,
  subscribeE2eeLedgerChanges,
} from '../src/providers/e2ee-runtime-notifications';
import { ENCRYPTED_SHARED_MACHINE_REFRESH_MS } from '../src/lib/encrypted-shared-machines';
import { withoutEncryptedSharedMachines } from '../src/lib/visible-machine-index';
import { availableLocalHistoryMachineIds } from '../src/lib/session-visibility';
import {
  SessionManagementDeniedError,
  useSessionManagementGuard,
} from '../src/hooks/use-session-management-guard';
import { SessionHistoryAccessBoundary } from '../src/components/sessions/session-history-access-boundary';
vi.mock('../src/components/sessions/session-history-reader', () => ({
  SessionHistoryReader: ({ sessionId }: { sessionId: string }) => (
    <article aria-label="Read-only history">{sessionId}</article>
  ),
}));

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

type AccessSnapshot = {
  accessKeys: string[];
  isLoading: boolean;
};

type MachineAuthorizationSnapshot = AccessSnapshot & {
  convexAuthorizedKeys: string[];
};

type SessionVisibilitySnapshot = {
  visibleSessionIds: string[];
  detailState: SessionDetailPresenceState;
  isLoading: boolean;
};

function VisibleMachineProbe({ onSnapshot }: { onSnapshot: (value: AccessSnapshot) => void }) {
  const { accessByMachineId, isLoading } = useVisibleMachineMetas({
    includeMachineFlock: false,
  });

  useEffect(() => {
    onSnapshot({ accessKeys: [...accessByMachineId.keys()], isLoading });
  }, [accessByMachineId, isLoading, onSnapshot]);

  return null;
}

function VisibleMachineAuthorizationProbe({
  onSnapshot,
}: {
  onSnapshot: (value: MachineAuthorizationSnapshot) => void;
}) {
  const { accessByMachineId, convexAuthorizedMachineIds, isLoading } = useVisibleMachineMetas({
    includeMachineFlock: false,
  });

  useEffect(() => {
    onSnapshot({
      accessKeys: [...accessByMachineId.keys()],
      convexAuthorizedKeys: [...convexAuthorizedMachineIds],
      isLoading,
    });
  }, [accessByMachineId, convexAuthorizedMachineIds, isLoading, onSnapshot]);

  return null;
}

function VisibleLocalProjectProbe({
  onSnapshot,
  enabled = true,
}: {
  onSnapshot: (value: AccessSnapshot) => void;
  enabled?: boolean;
}) {
  const { accessByProjectKey, isLoading } = useVisibleLocalProjects({
    enabled,
    includeMachineFlock: false,
  });

  useEffect(() => {
    onSnapshot({ accessKeys: [...accessByProjectKey.keys()], isLoading });
  }, [accessByProjectKey, isLoading, onSnapshot]);

  return null;
}

function SharedMachineProjectIndexProbe() {
  sharedMachineProjectIndexProbeRender();
  const machineIndex = useVisibleMachineMetas();
  useVisibleLocalProjectsFromMachineIndex(machineIndex);
  return null;
}

function VisibleSessionProbe({
  session,
  onSnapshot,
}: {
  session: SessionMeta;
  onSnapshot: (value: SessionVisibilitySnapshot) => void;
}) {
  const { sessions, visibleMachineIds, visibleLocalProjectKeys, isLoading } =
    useVisibleSessionMetas();
  const detailState = resolveSessionDetailVisibilityState({
    baseState: 'resolved',
    session,
    visibleMachineIds,
    visibleLocalProjectKeys,
    machineVisibilityLoading: isLoading,
    localProjectVisibilityLoading: false,
    currentUserId: 'viewer-user',
  });

  useEffect(() => {
    onSnapshot({
      visibleSessionIds: sessions.map((item) => item.id),
      detailState,
      isLoading,
    });
  }, [detailState, isLoading, onSnapshot, sessions]);

  return null;
}

function RouteScopedVisibilityProbe({
  onSnapshot,
}: {
  onSnapshot: (value: { activeIds: string[]; archivedIds: string[] }) => void;
}) {
  const { sessions } = useVisibleSessionMetas();
  const { archivedSessions } = useVisibleArchivedSessionMetas();

  useEffect(() => {
    onSnapshot({
      activeIds: sessions.map((session) => session.id),
      archivedIds: archivedSessions.map((session) => session.id),
    });
  }, [archivedSessions, onSnapshot, sessions]);

  return null;
}

function OfflineVisibilityProbe({
  onSnapshot,
}: {
  onSnapshot: (value: {
    machines: string[];
    projects: string[];
    sessions: string[];
    archived: string[];
    roles: string[];
    isLoading: boolean;
  }) => void;
}) {
  const machines = useVisibleMachineMetas({ includeMachineFlock: false });
  const projects = useVisibleLocalProjects({ includeMachineFlock: false });
  const sessions = useVisibleSessionMetas();
  const archived = useVisibleArchivedSessionMetas();
  const { roles } = useWorkspaceAgentRoles();
  useEffect(() => {
    onSnapshot({
      machines: [...machines.machines.keys()],
      projects: [...projects.projects.keys()],
      sessions: sessions.sessions.map((session) => session.id),
      archived: archived.archivedSessions.map((session) => session.id),
      roles: roles.map((role) => role.id),
      isLoading: machines.isLoading || projects.isLoading || sessions.isLoading,
    });
  }, [machines, projects, sessions, archived, roles, onSnapshot]);
  return null;
}

function createCachedSession(userId: string): SessionMeta {
  return {
    id: 'cached-session' as SessionId,
    machineId: 'shared-machine' as MachineId,
    createdAt: '2026-07-19T00:00:00.000Z',
    userId,
    status: { type: 'idle' },
    cliType: 'builtin',
    agentType: 'codex',
  };
}

describe('visible access hooks', () => {
  let container: HTMLDivElement | undefined;
  let root: Root | undefined;
  let store: Store;
  let sessionSnapshot: SessionVisibilitySnapshot | undefined;

  async function render(node: ReactNode) {
    await act(async () => {
      root?.render(
        <TestCloudPlatformProvider>
          <Provider store={store}>{node}</Provider>
        </TestCloudPlatformProvider>
      );
    });
  }

  async function mount(workspaceId: string, node: ReactNode) {
    store.set(currentWorkspaceSlugAtom, workspaceId);
    store.set(currentWorkspaceIdAtom, workspaceId as WorkspaceId);
    const accountId = store.get(userAtom)?.id;
    if (accountId)
      store.set(workspaceContentModeAtom, {
        accountId,
        workspaceId,
        workspaceSlug: workspaceId,
        descriptor: { workspaceId, contentMode: 'plaintext', contentModeVersion: 1 },
      });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await render(node);
  }

  function cacheSession(session: SessionMeta) {
    store.set(sessionMetaCacheAtom, {
      [getSessionRoomId(session.id)]: session,
    });
  }

  function sessionProbe(session: SessionMeta) {
    return createElement(VisibleSessionProbe, {
      session,
      onSnapshot: (value) => {
        sessionSnapshot = value;
      },
    });
  }

  function expectSessionSnapshot(
    visibleSessionIds: string[],
    detailState: SessionDetailPresenceState,
    isLoading: boolean
  ) {
    expect(sessionSnapshot).toEqual({ visibleSessionIds, detailState, isLoading });
  }

  async function unmount() {
    if (root) {
      await act(async () => {
        root?.unmount();
      });
    }
    root = undefined;
    container?.remove();
    container = undefined;
  }

  beforeEach(() => {
    sessionSnapshot = undefined;
    queryMocks.machineRows = undefined;
    queryMocks.localProjectRows = [];
    catalogMocks.roles = [];
    catalogMocks.synced = false;
    queryMocks.useQuery.mockReset();
    queryMocks.useQuery.mockImplementation((query) => {
      const queryName = getFunctionName(query as Parameters<typeof getFunctionName>[0]);
      if (queryName === 'machines:listVisibleMachines') {
        return queryMocks.machineRows;
      }
      if (queryName === 'localProjects:listVisibleLocalProjects') {
        return queryMocks.localProjectRows;
      }
      throw new Error(`Unexpected Convex query: ${queryName}`);
    });
    store = createStore();
    store.set(userAtom, {
      id: 'viewer-user',
      name: 'Viewer',
      email: 'viewer@example.com',
    });
  });

  afterEach(async () => {
    await unmount();
    vi.clearAllMocks();
  });

  it('fails closed for active and archived sessions while a new route scope is not ready', async () => {
    queryMocks.machineRows = [
      {
        machineId: 'shared-machine',
        ownerUserId: 'viewer-user',
        sharedWithTeam: false,
        updatedAt: 1,
      },
    ];
    const activeSession = createCachedSession('viewer-user');
    const archivedSession = {
      ...createCachedSession('viewer-user'),
      id: 'archived-session' as SessionId,
      isArchived: true,
    };
    cacheSession(activeSession);
    store.set(sessionMetaCacheAtom, {
      [getSessionRoomId(activeSession.id)]: activeSession,
      [getSessionRoomId(archivedSession.id)]: archivedSession,
    });
    let snapshot: { activeIds: string[]; archivedIds: string[] } | undefined;

    await mount(
      'workspace-a',
      createElement(
        WorkspaceRouteTargetProvider,
        { slug: 'workspace-b' },
        createElement(RouteScopedVisibilityProbe, {
          onSnapshot: (value) => {
            snapshot = value;
          },
        })
      )
    );

    expect(snapshot).toEqual({ activeIds: [], archivedIds: [] });
    const queryArgs = queryMocks.useQuery.mock.calls.map(([, args]) => args);
    expect(queryArgs.length).toBeGreaterThan(0);
    expect(queryArgs.every((args) => args === 'skip')).toBe(true);
    expect(machineFlockMocks.useMachineFlockRowsByMachineIdsState).toHaveBeenCalledWith([], {
      families: expect.any(Array),
      syncRemote: false,
      remoteMachineIds: [],
    });
  });

  it('keeps the local owner fallback out of the Convex-authorized machine set', async () => {
    const machineId = 'owner-fallback-machine' as MachineId;
    store.set(machineMetaCacheAtom, {
      [getMachineRoomId(machineId)]: {
        id: machineId,
        name: 'Owner fallback',
        ownerUserId: 'viewer-user',
        cliVersion: '0.1.0',
        os: 'linux',
        sessions: [],
      },
    });
    queryMocks.machineRows = [];
    let snapshot: MachineAuthorizationSnapshot | undefined;

    await mount(
      'workspace-owner-fallback',
      createElement(VisibleMachineAuthorizationProbe, {
        onSnapshot: (value) => {
          snapshot = value;
        },
      })
    );

    expect(snapshot).toEqual({
      accessKeys: [machineId],
      convexAuthorizedKeys: [],
      isLoading: false,
    });
  });

  it('replaces a written local root with the opening pane only after both machine ownership sources disappear', async () => {
    const account = 'viewer-user';
    const workspaceId = 'same-workspace' as WorkspaceId;
    const machineId = 'local-cli' as MachineId;
    const machine = {
      id: machineId,
      name: 'Local',
      ownerUserId: account,
      cliVersion: '0.1.0',
      os: 'linux',
      sessions: [],
    };
    const machineKey = getMachineRoomId(machineId);
    const { repo, getSession } = createSessionMetaRepo([]);
    const inputIds: string[] = [];
    const receiptDoc = {};
    const runtime = {
      accountId: account,
      workspaceId,
      workspaceSlug: workspaceId,
      contentMode: 'plaintext',
      repo,
      ensureDocStream: async () => {},
      writer: {
        upsertDocMeta: repo.upsertDocMeta,
        appendSessionTurn: async (_id: string, turn: { id: string }) => {
          inputIds.push(turn.id);
        },
      },
      sendResources: {
        withSessionStore: async (_id: string, run: (value: unknown) => unknown) =>
          run({
            getState: () => receiptDoc,
            setState: (write: (doc: object) => void) => write(receiptDoc),
          }),
      },
    } as unknown as WorkspaceRuntime;
    store.set(runtimeAtom, runtime);
    store.set(localProbeResultAtom, { ok: true, machineId });
    store.set(machineMetaCacheAtom, { [machineKey]: machine });
    queryMocks.machineRows = [
      { machineId, ownerUserId: account, sharedWithTeam: false, updatedAt: 1 },
    ];
    await mount(workspaceId, <VisibleMachineProbe onSnapshot={() => {}} />);
    const { startSession } = createSessionSubmission({
      runtime,
      assertSessionCreateAllowed: () => {},
      recordWorkspaceActivity: () => {},
      publishSessionMeta: (room, meta) => store.set(setDocMetaByRoomIdAtom, room, meta),
      readSessionMeta: getSession,
      recordChat: () => {},
      onRpcDelivered: () => {},
    });
    const inputBlocks = [{ type: 'text' as const, text: 'Synthetic first turn' }];
    const firstTurn = buildDraftUserHistoryEntry({
      userId: account,
      inputBlocks,
      timestamp: '2026-01-01T00:00:00.000Z',
      inputConfig: { inputBlocks },
    });
    const { sessionId, historyEntry } = await startSession(
      {
        sessionId: 'new-local-root' as SessionId,
        userId: account,
        machineId,
        agentConfigId: 'local-agent' as AgentConfigId,
        cliType: 'builtin',
        agentType: 'codex',
        env: {},
      },
      firstTurn!
    );
    expect(inputIds).toEqual([historyEntry.id]);
    const detail = () => (
      <SessionHistoryAccessBoundary sessionId={sessionId}>
        <textarea aria-label="Composer" />
      </SessionHistoryAccessBoundary>
    );
    await render(detail());
    const original = container!.querySelector('textarea');
    expect(original).not.toBeNull();

    // The query is pending in both frames. The local owner row alone keeps the original composer mounted.
    queryMocks.machineRows = undefined;
    await render(detail());
    expect(container!.querySelector('textarea')).toBe(original);
    await act(async () => store.set(machineMetaCacheAtom, {}));
    expect(original!.isConnected).toBe(false);
    const wait = container!.querySelector('[data-loading-placeholder-scope="content"]');
    expect(wait?.querySelector('img.lody-boot-shell__mark')).toBeTruthy();
    expect(wait?.querySelector('[role="status"]')?.textContent).toBe('sessions.access.opening');
    expect(store.get(sessionMetaCacheAtom)[getSessionRoomId(sessionId)]?.machineId).toBe(machineId);

    await act(async () => store.set(machineMetaCacheAtom, { [machineKey]: machine }));
    expect(container!.querySelector('[data-loading-placeholder-scope]')).toBeNull();
    const restored = container!.querySelector('textarea');
    expect(restored).not.toBeNull();
    expect(restored).not.toBe(original);
  });

  it('removes cached ordinary project authority when the guard consumer is disabled', async () => {
    queryMocks.localProjectRows = [
      {
        machineId: 'cached-machine',
        localProjectId: 'cached-project',
        ownerUserId: 'other-member',
        sharedWithTeam: true,
        updatedAt: 1,
      },
    ];
    let result: AccessSnapshot | undefined;
    const onSnapshot = (next: AccessSnapshot) => {
      result = next;
    };
    await mount('cached-projects', <VisibleLocalProjectProbe onSnapshot={onSnapshot} />);
    expect(result?.accessKeys).toEqual(['cached-machine:cached-project']);
    await render(<VisibleLocalProjectProbe enabled={false} onSnapshot={onSnapshot} />);
    expect(result?.accessKeys).toEqual([]);
  });

  it('does not reuse local-project access rows while a later mount is loading', async () => {
    queryMocks.machineRows = [
      {
        machineId: 'shared-machine',
        ownerUserId: 'owner-user',
        sharedWithTeam: true,
        updatedAt: 1,
      },
    ];
    queryMocks.localProjectRows = [
      {
        machineId: 'shared-machine',
        localProjectId: 'shared-project',
        ownerUserId: 'owner-user',
        sharedWithTeam: true,
        updatedAt: 1,
      },
    ];
    let snapshot: AccessSnapshot | undefined;

    await mount(
      'workspace-project-cache',
      createElement(VisibleLocalProjectProbe, {
        onSnapshot: (value) => {
          snapshot = value;
        },
      })
    );
    expect(snapshot).toEqual({
      accessKeys: ['shared-machine:shared-project'],
      isLoading: false,
    });

    await unmount();
    queryMocks.localProjectRows = undefined;
    await mount(
      'workspace-project-cache',
      createElement(VisibleLocalProjectProbe, {
        onSnapshot: (value) => {
          snapshot = value;
        },
      })
    );

    expect(snapshot).toEqual({ accessKeys: [], isLoading: true });
  });

  it('hides a cached teammate session and keeps detail loading after sharing is revoked', async () => {
    const session = createCachedSession('owner-user');
    cacheSession(session);
    queryMocks.machineRows = [
      {
        machineId: 'shared-machine',
        ownerUserId: 'owner-user',
        sharedWithTeam: true,
        updatedAt: 1,
      },
    ];

    await mount('workspace-revoked-share', sessionProbe(session));
    expectSessionSnapshot(['cached-session'], 'resolved', false);

    await unmount();
    queryMocks.machineRows = undefined;
    await mount('workspace-revoked-share', sessionProbe(session));

    expectSessionSnapshot([], 'loading', true);
  });

  it('keeps a newly shared cached session pending until the access row arrives', async () => {
    const session = createCachedSession('owner-user');
    cacheSession(session);

    await mount('workspace-new-share', sessionProbe(session));
    expectSessionSnapshot([], 'loading', true);

    queryMocks.machineRows = [
      {
        machineId: 'shared-machine',
        ownerUserId: 'owner-user',
        sharedWithTeam: true,
        updatedAt: 2,
      },
    ];
    await render(sessionProbe(session));

    expectSessionSnapshot(['cached-session'], 'resolved', false);
  });

  it('shows metadata-owned sessions read-only while machine authority is loading', async () => {
    const session = createCachedSession('viewer-user');
    cacheSession(session);

    await mount('workspace-owner-session', sessionProbe(session));

    expectSessionSnapshot(['cached-session'], 'resolved', true);
  });

  for (const scenario of [
    {
      name: 'retains E2EE owner data after the renderer auth snapshot has expired',
      mode: 'e2ee',
      userId: null,
      runtimeWorkspace: 'offline-workspace',
      visible: true,
    },
    {
      name: 'keeps ordinary workspace filtering unchanged without a renderer user',
      mode: 'plaintext',
      userId: null,
      runtimeWorkspace: 'offline-workspace',
      visible: false,
    },
    {
      name: 'preserves ordinary owner visibility with a current renderer user',
      mode: 'plaintext',
      userId: 'viewer-user',
      runtimeWorkspace: 'offline-workspace',
      visible: true,
    },
    {
      name: 'fails closed when the logged-in user differs from the E2EE owner',
      mode: 'e2ee',
      userId: 'different-user',
      runtimeWorkspace: 'offline-workspace',
      visible: false,
    },
    {
      name: 'does not borrow the identity of another workspace runtime',
      mode: 'e2ee',
      userId: null,
      runtimeWorkspace: 'other-workspace',
      visible: false,
    },
  ] as const) {
    it(scenario.name, async () => {
      queryMocks.machineRows = undefined;
      queryMocks.localProjectRows = undefined;
      store.set(
        userAtom,
        scenario.userId ? { id: scenario.userId, name: 'Other', email: 'other@example.test' } : null
      );
      store.set(runtimeAtom, {
        workspaceId: scenario.runtimeWorkspace as WorkspaceId,
        workspaceSlug: scenario.runtimeWorkspace,
        contentMode: scenario.mode,
        accountId: 'viewer-user',
      } as WorkspaceRuntime);
      const machineId = 'shared-machine' as MachineId;
      const projectId = 'offline-project' as LocalProjectId;
      const machine: MachineMeta & MachineLegacyMetaFields = {
        id: machineId,
        name: 'Cached owner machine',
        ownerUserId: 'viewer-user',
        cliVersion: '0.1.0',
        os: 'linux',
        sessions: [],
        localProjects: {
          [projectId]: {
            id: projectId,
            name: 'Cached project',
            rootPath: '/synthetic/project',
            createdAtMs: 1,
          },
        },
      };
      store.set(machineMetaCacheAtom, { [getMachineRoomId(machineId)]: machine });
      const session = {
        ...createCachedSession('viewer-user'),
        project: { kind: 'local' as const, localProjectId: projectId },
      };
      const archived = { ...session, id: 'archived-offline' as SessionId, isArchived: true };
      store.set(sessionMetaCacheAtom, {
        [getSessionRoomId(session.id)]: session,
        [getSessionRoomId(archived.id)]: archived,
      });
      const privateRole: AgentRole = {
        v: AGENT_ROLE_VERSION,
        id: 'offline-role' as AgentRoleId,
        name: 'Cached private role',
        ownerUserId: 'viewer-user',
        visibility: 'private',
        machineId,
        agentConfigId: 'offline-config' as AgentConfigId,
        runConfig: {},
        revision: 1,
        createdAt: 1,
        updatedAt: 1,
      };
      catalogMocks.roles = [
        privateRole,
        { ...privateRole, id: 'other-private-role' as AgentRoleId, ownerUserId: 'teammate' },
      ];
      let snapshot:
        | Parameters<Parameters<typeof OfflineVisibilityProbe>[0]['onSnapshot']>[0]
        | undefined;
      await mount(
        'offline-workspace',
        createElement(OfflineVisibilityProbe, {
          onSnapshot: (value) => {
            snapshot = value;
          },
        })
      );
      expect(snapshot).toEqual({
        machines: scenario.visible ? [machineId] : [],
        projects: scenario.visible ? [`${machineId}:${projectId}`] : [],
        sessions: scenario.visible ? [session.id] : [],
        archived: scenario.visible ? [archived.id] : [],
        roles: scenario.visible ? [privateRole.id] : [],
        isLoading: scenario.mode !== 'e2ee' || scenario.runtimeWorkspace !== 'offline-workspace',
      });
    });
  }

  it('allows dispatching, editing, and viewing local-project sessions on a shared Cloud Machine without per-project Convex rows or legacy machine localProjects', async () => {
    const workspaceId = 'ws-cloud-1' as WorkspaceId;
    const cloudMachineId = 'cloud-machine-1' as MachineId;
    const projectId = 'cloud-folder-1' as LocalProjectId;
    const sessionId = 'cloud-session-1' as SessionId;
    const sessionMeta: SessionMeta = {
      ...createCachedSession('teammate-user'),
      id: sessionId,
      machineId: cloudMachineId,
      project: { kind: 'local', localProjectId: projectId },
    };
    const cloudMachineMeta: MachineMeta = {
      id: cloudMachineId,
      name: 'Lody Cloud',
      ownerUserId: `svc_ws_${workspaceId}`,
      hostType: 'cloud',
      cliVersion: '0.1.0',
      os: 'linux',
      sessions: [],
    };
    const { repo } = createSessionMetaRepo([sessionMeta]);
    const runtime = {
      workspaceId,
      workspaceSlug: workspaceId,
      contentMode: 'plaintext',
      accountId: 'viewer-user',
      repo,
    } as unknown as WorkspaceRuntime;

    queryMocks.machineRows = [
      {
        machineId: cloudMachineId,
        ownerUserId: `svc_ws_${workspaceId}`,
        sharedWithTeam: true,
        updatedAt: 100,
      },
    ];
    queryMocks.localProjectRows = [];
    store.set(userAtom, { id: 'viewer-user', name: 'Viewer', email: 'viewer@example.test' });
    store.set(runtimeAtom, runtime);
    store.set(machineMetaCacheAtom, { [getMachineRoomId(cloudMachineId)]: cloudMachineMeta });
    store.set(sessionMetaCacheAtom, { [getSessionRoomId(sessionId)]: sessionMeta });

    let guardFn: ReturnType<typeof useSessionManagementGuard> | undefined;
    let visibleIds: string[] = [];
    let readOnlyIds: string[] = [];
    function CloudProbe() {
      guardFn = useSessionManagementGuard(runtime);
      const visible = useVisibleSessionMetas();
      useEffect(() => {
        visibleIds = visible.sessions.map((row) => row.id);
        readOnlyIds = [...visible.historyOnlySessionIds];
      }, [visible]);
      return (
        <SessionHistoryAccessBoundary sessionId={sessionId}>
          <input aria-label="Cloud execution composer" />
        </SessionHistoryAccessBoundary>
      );
    }

    const authenticatedSession = {
      status: 'authenticated' as const,
      user: { id: 'viewer-user', name: 'Viewer', email: 'viewer@example.test' },
    };
    const authenticatedPlatform: PlatformProvider = {
      ...TEST_CLOUD_PLATFORM,
      identity: {
        ...TEST_CLOUD_PLATFORM.identity,
        session: {
          get: () => authenticatedSession,
          subscribe: () => () => {},
        },
      },
    };

    await mount(
      workspaceId,
      createElement(
        PlatformContext.Provider,
        { value: authenticatedPlatform },
        createElement(CloudProbe)
      )
    );
    expect(visibleIds).toEqual([sessionId]);
    expect(readOnlyIds).toEqual([]);
    expect(container.querySelector('input[aria-label="Cloud execution composer"]')).not.toBeNull();
    expect(container.querySelector('article[aria-label="Read-only history"]')).toBeNull();
    await expect(guardFn!([sessionId])).resolves.toBeUndefined();

    // Fail closed if the service principal belongs to a different workspace.
    queryMocks.machineRows = [
      {
        machineId: cloudMachineId,
        ownerUserId: 'svc_ws_other-workspace',
        sharedWithTeam: true,
        updatedAt: 100,
      },
    ];
    await mount(
      workspaceId,
      createElement(
        PlatformContext.Provider,
        { value: authenticatedPlatform },
        createElement(CloudProbe)
      )
    );
    expect(container.querySelector('input[aria-label="Cloud execution composer"]')).toBeNull();
    await expect(guardFn!([sessionId])).rejects.toBeInstanceOf(SessionManagementDeniedError);
  });
});

describe('encrypted shared machine visibility', () => {
  const workspaceId = 'encrypted-team' as WorkspaceId;
  const member = 'member-user';
  const owner = 'owner-user';
  type View = import('@lody/platform').E2eeMachineSharingView;
  const view = (machineId: string, overrides: Partial<View> = {}): View => ({
    machineId,
    ownerMembershipId: '11'.repeat(16),
    generation: '22'.repeat(16),
    head: { revision: 1, digest: '33'.repeat(32) },
    sharedWithTeam: true,
    projects: ['shared-project'],
    sessions: [],
    canManage: false,
    signer: '44'.repeat(32),
    needsResign: false,
    ...overrides,
  });
  const machine = (id: string, ownerUserId: string): MachineMeta & MachineLegacyMetaFields => ({
    id: id as MachineId,
    name: id,
    ownerUserId,
    cliVersion: '0.1.0',
    os: 'linux',
    sessions: [],
    localProjects: Object.fromEntries(
      ['shared-project', 'private-project'].map((projectId) => [
        projectId,
        { id: projectId, name: projectId, rootPath: `/synthetic/${projectId}`, createdAtMs: 1 },
      ])
    ) as MachineMeta['localProjects'],
  });

  let container: HTMLDivElement;
  let root: Root;
  let store: Store;
  let views: Map<string, View | Error>;
  let reads: string[];
  // A machine whose policy read waits here until the test releases it.
  let held: Map<string, Promise<void>>;
  let snapshot:
    | {
        machines: string[];
        projects: string[];
        managed?: string[];
        ownShared?: boolean;
      }
    | undefined;

  let renderTree: (node: ReactNode) => Promise<void>;
  const privateDirectory = vi.fn(async (_workspace: string) => ({ member, sessions: [] }));
  const privateRole = vi.fn<(workspace: string, session: string) => Promise<'owner' | 'reader'>>();
  const consumer: Record<string, string[]> = {};
  function Consumer({ name, enabled }: { name: string; enabled: boolean }) {
    const index = useVisibleMachineMetas({ includeMachineFlock: false, enabled });
    useEffect(() => {
      consumer[name] = [...index.machines.keys()].sort();
    }, [index, name]);
    return null;
  }
  function Probe() {
    const machines = useVisibleMachineMetas({ includeMachineFlock: false });
    const projects = useVisibleLocalProjectsFromMachineIndex(machines);
    useEffect(() => {
      snapshot = {
        machines: [...machines.machines.keys()].sort(),
        projects: [...projects.projects.keys()].sort(),
        managed: [...withoutEncryptedSharedMachines(machines.machines, machines).keys()].sort(),
        ownShared: machines.accessByMachineId.get('own-machine' as MachineId)?.sharedWithTeam,
      };
    }, [machines, projects]);
    return null;
  }

  beforeEach(async () => {
    vi.useFakeTimers();
    store = createStore();
    views = new Map();
    reads = [];
    held = new Map();
    snapshot = undefined;
    queryMocks.machineRows = undefined;
    queryMocks.localProjectRows = undefined;
    store.set(userAtom, { id: member, name: 'Member', email: 'member@example.test' });
    store.set(currentWorkspaceSlugAtom, workspaceId);
    store.set(currentWorkspaceIdAtom, workspaceId);
    store.set(workspaceContentModeAtom, {
      accountId: member,
      workspaceId,
      workspaceSlug: workspaceId,
      descriptor: { workspaceId, contentMode: 'e2ee', contentModeVersion: 1 },
    } as never);
    store.set(runtimeAtom, {
      workspaceId,
      workspaceSlug: workspaceId,
      contentMode: 'e2ee',
      accountId: member,
    } as WorkspaceRuntime);
    store.set(machineMetaCacheAtom, {
      [getMachineRoomId('own-machine' as MachineId)]: machine('own-machine', member),
      [getMachineRoomId('shared-machine' as MachineId)]: machine('shared-machine', owner),
      [getMachineRoomId('private-machine' as MachineId)]: machine('private-machine', owner),
      [getMachineRoomId('failing-machine' as MachineId)]: machine('failing-machine', owner),
    });
    views.set('shared-machine', view('shared-machine'));
    views.set(
      'private-machine',
      view('private-machine', { sharedWithTeam: false, deniedReason: 'e2ee_machine_not_shared' })
    );
    views.set('failing-machine', new Error('e2ee_sharing_unavailable'));
    const platform = {
      ...TEST_CLOUD_PLATFORM,
      sessionAccess: {
        list: async () =>
          [...views.values()]
            .filter((value): value is View => !(value instanceof Error))
            .map((value) => ({
              machineId: value.machineId,
              canManage: value.canManage,
              generation: value.generation,
              readSharedSessionIds: value.unavailable
                ? []
                : value.sessions.map((row) => row.sessionId),
            })),
        read: async (_workspace: string, machineId: string) => {
          await held.get(machineId);
          const value = views.get(machineId);
          if (!value || value instanceof Error) throw new Error('missing');
          return {
            machineId,
            canManage: value.canManage,
            generation: value.generation,
            readSharedSessionIds: value.sessions.map((row) => row.sessionId),
          };
        },
        set: async () => ({ status: 'saved' }),
        subscribe: (_workspace: string, invalidate: () => void) =>
          subscribeE2eeLedgerChanges(member, workspaceId, invalidate),
      },
      e2eeWorkspaces: {
        ...TEST_CLOUD_PLATFORM.e2eeWorkspaces,
        runtime: {
          privateRole,
          privateDirectory,
          readMachineSharing: async (id: string, machineId: string) => {
            // Reads for another workspace are recorded apart and never share its views.
            reads.push(id === workspaceId ? machineId : `${id}/${machineId}`);
            const value = views.get(id === workspaceId ? machineId : `${id}/${machineId}`);
            if (!value || value instanceof Error) throw value ?? new Error('missing');
            return value;
          },
        },
      },
    } as unknown as PlatformProvider;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    renderTree = (node) =>
      act(async () => {
        root.render(
          <PlatformContext.Provider value={platform}>
            <Provider store={store}>{node}</Provider>
          </PlatformContext.Provider>
        );
      });
    await renderTree(<Probe />);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.useRealTimers();
  });

  it('shows another member machine and its signed shared projects only when the verified view allows it', async () => {
    // Selection and execution only: automatic catalog writers and machine-RPC surfaces
    // (migration, bug reports, memory settings) never see the shared encrypted machine.
    expect(snapshot?.managed).toEqual(['own-machine']);
    expect(snapshot).toMatchObject({
      machines: ['own-machine', 'shared-machine'],
      projects: [
        'own-machine:private-project',
        'own-machine:shared-project',
        'shared-machine:shared-project',
      ],
    });
    // Own machines are read for their verified sharing badge, while staying out of sharedProjectIdsByMachineId.
    expect(reads.sort()).toEqual([
      'failing-machine',
      'own-machine',
      'private-machine',
      'shared-machine',
    ]);
    expect(snapshot?.ownShared).toBe(false);
  });

  it('reflects verified sharedWithTeam state for an owned machine and refreshes on sharing save', async () => {
    views.set('own-machine', view('own-machine', { canManage: true, sharedWithTeam: true }));
    await act(async () => notifyE2eeMachineSharingChanged(member, workspaceId));
    expect(snapshot?.ownShared).toBe(true);
    expect(snapshot?.managed).toEqual(['own-machine']);
    expect(snapshot?.projects).toEqual([
      'own-machine:private-project',
      'own-machine:shared-project',
      'shared-machine:shared-project',
    ]);

    views.set('own-machine', view('own-machine', { canManage: true, sharedWithTeam: false }));
    await act(async () => notifyE2eeMachineSharingChanged(member, workspaceId));
    expect(snapshot?.ownShared).toBe(false);
  });

  it('hides encrypted history on an unshared machine by default without adding execution access', async () => {
    const history = {
      ...createCachedSession(owner),
      id: 'history-on-owner-machine' as SessionId,
      machineId: 'private-machine' as MachineId,
    };
    const archived = { ...history, id: 'archived-owner-history' as SessionId, isArchived: true };
    store.set(sessionMetaCacheAtom, {
      [getSessionRoomId(history.id)]: history,
      [getSessionRoomId(archived.id)]: archived,
    });
    let result: { activeIds: string[]; archivedIds: string[] } | undefined;
    await renderTree(
      <>
        <Probe />
        <RouteScopedVisibilityProbe
          onSnapshot={(next) => {
            result = next;
          }}
        />
      </>
    );
    expect(result).toEqual({ activeIds: [], archivedIds: [] });
    expect(snapshot?.machines).toEqual(['own-machine', 'shared-machine']);
    expect(snapshot?.projects).not.toContain('private-machine:private-project');
  });

  it('keeps newly readable archive history out of management and automatic machine readers', async () => {
    const privateHistory = {
      ...createCachedSession(owner),
      id: 'foreign-private-archive' as SessionId,
      machineId: 'private-machine' as MachineId,
      project: { kind: 'local' as const, localProjectId: 'private-project' as LocalProjectId },
      isArchived: true,
    };
    const ownHistory = {
      ...privateHistory,
      id: 'own-private-archive' as SessionId,
      userId: member,
    };
    const available = {
      ...privateHistory,
      id: 'available-archive' as SessionId,
      machineId: 'own-machine' as MachineId,
    };
    store.set(
      sessionMetaCacheAtom,
      Object.fromEntries(
        [privateHistory, ownHistory, available].map((session) => [
          getSessionRoomId(session.id),
          session,
        ])
      )
    );
    let result: { ids: string[]; readOnly: string[]; automaticReaders: string[] } | undefined;
    let firstReadOnly: ReadonlySet<string> | undefined;
    let currentReadOnly: ReadonlySet<string> | undefined;
    function ArchiveProbe() {
      const access = useVisibleArchivedSessionMetas();
      useEffect(() => {
        currentReadOnly = access.historyOnlySessionIds;
        firstReadOnly ??= currentReadOnly;
        result = {
          ids: access.archivedSessions.map((session) => session.id).sort(),
          readOnly: [...access.historyOnlySessionIds].sort(),
          automaticReaders: availableLocalHistoryMachineIds(
            access.archivedSessions,
            access.visibleMachineIds,
            access.visibleLocalProjectKeys
          ),
        };
      }, [access]);
      return null;
    }
    views.set(
      'private-machine',
      view('private-machine', {
        sharedWithTeam: false,
        sessions: [
          { sessionId: privateHistory.id, audience: 'team', level: 'read' },
          { sessionId: ownHistory.id, audience: 'team', level: 'read' },
        ],
      })
    );
    await renderTree(<ArchiveProbe />);
    expect(result).toEqual({
      ids: [available.id, privateHistory.id, ownHistory.id].sort(),
      readOnly: [privateHistory.id, ownHistory.id].sort(),
      automaticReaders: ['own-machine'],
    });
    firstReadOnly = currentReadOnly;
    // Assignment never changes read-only permission or adds machine readers.
    await act(async () =>
      store.set(sessionMetaCacheAtom, (previous) => ({
        ...previous,
        [getSessionRoomId(privateHistory.id)]: { ...privateHistory, title: 'New title' },
      }))
    );
    expect(currentReadOnly).toBe(firstReadOnly);
    expect(result?.automaticReaders).toEqual(['own-machine']);
  });

  it.each(
    ['own-machine', 'shared-machine'].flatMap((machineId) =>
      ['draft:new-tab', 'empty', 'session:root', 'session:child'].map((urlTab) => ({
        machineId,
        urlTab,
      }))
    )
  )(
    'keeps the composer available on $machineId through the $urlTab route',
    async ({ machineId, urlTab }) => {
      const parent = {
        ...createCachedSession(owner),
        id: 'root' as SessionId,
        machineId: machineId as MachineId,
      };
      views.set(
        machineId,
        view(machineId, { sessions: [{ sessionId: parent.id, audience: 'team', level: 'read' }] })
      );
      const child = { ...parent, id: 'child' as SessionId, parentSessionId: parent.id };
      store.set(sessionMetaCacheAtom, {
        [getSessionRoomId(parent.id)]: parent,
        [getSessionRoomId(child.id)]: child,
      });
      await renderTree(
        <SessionHistoryAccessBoundary sessionId={parent.id} urlTab={urlTab}>
          <input aria-label="Execution composer" />
        </SessionHistoryAccessBoundary>
      );
      expect(container.querySelector('input')).not.toBeNull();
      expect(container.querySelector('article')).toBeNull();
    }
  );

  it.each(['draft:new-tab', 'empty', undefined])(
    'never grants a composer to a read-only viewer through %s',
    async (urlTab) => {
      const parent = {
        ...createCachedSession(owner),
        id: 'root' as SessionId,
        machineId: 'private-machine' as MachineId,
      };
      store.set(sessionMetaCacheAtom, { [getSessionRoomId(parent.id)]: parent });
      views.set(
        parent.machineId,
        view(parent.machineId, {
          sharedWithTeam: false,
          sessions: [{ sessionId: parent.id, audience: 'team', level: 'read' }],
        })
      );
      await renderTree(
        <SessionHistoryAccessBoundary sessionId={parent.id} urlTab={urlTab}>
          <input aria-label="Execution composer" />
        </SessionHistoryAccessBoundary>
      );
      expect(container.querySelector('input')).toBeNull();
      expect(container.querySelector('article')?.textContent).toBe(parent.id);
    }
  );

  it('keeps a private chat editable through offline refresh and retries without a sidebar', async () => {
    privateRole.mockResolvedValue('owner');
    privateDirectory.mockClear().mockRejectedValueOnce(new Error('offline'));
    await renderTree(
      <SessionHistoryAccessBoundary sessionId={'ps1_private-draft' as SessionId}>
        <input aria-label="Execution composer" />
      </SessionHistoryAccessBoundary>
    );
    const composer = container.querySelector('input');
    expect(composer).not.toBeNull();
    expect(privateDirectory).toHaveBeenCalledWith(workspaceId);
    privateDirectory.mockClear();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(privateDirectory).toHaveBeenCalledWith(workspaceId);
    expect(container.querySelector('input')).toBe(composer);
    await renderTree(null);
    privateDirectory.mockClear();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(privateDirectory).not.toHaveBeenCalled();
  });

  it('owning a machine gives no private history and a later read grant never mounts the composer', async () => {
    const chat = {
      ...createCachedSession(owner),
      id: 'ps1_private-on-my-machine' as SessionId,
      machineId: 'own-machine' as MachineId,
    };
    store.set(sessionMetaCacheAtom, { [getSessionRoomId(chat.id)]: chat });
    privateRole.mockRejectedValue(new Error('unauthorized'));
    await renderTree(
      <SessionHistoryAccessBoundary sessionId={chat.id}>
        <input aria-label="Execution composer" />
      </SessionHistoryAccessBoundary>
    );
    expect(container.querySelector('input, article')).toBeNull();
    const retry = [...container.querySelectorAll('button')].find(
      (button) => button.textContent === 'common.retry'
    )!;
    privateRole.mockResolvedValue('reader');
    await act(async () => retry.click());
    expect(container.querySelector('article')?.textContent).toBe(chat.id);
    expect(container.querySelector('input')).toBeNull();
  });

  it('says a failed sharing check failed, not that the session is unshared, and retries it', async () => {
    const shared = {
      ...createCachedSession(owner),
      id: 'shared-on-failing-machine' as SessionId,
      machineId: 'failing-machine' as MachineId,
    };
    store.set(sessionMetaCacheAtom, { [getSessionRoomId(shared.id)]: shared });
    // The machine's policy cannot be read right now (the harness rejects it).
    await renderTree(
      <SessionHistoryAccessBoundary sessionId={shared.id}>
        <input aria-label="Execution composer" />
      </SessionHistoryAccessBoundary>
    );
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'sessions.access.readFailed'
    );
    expect(container.textContent).not.toContain('sessions.access.unavailable');
    expect(container.querySelector('article')).toBeNull();
    // Once the policy reads, retry shows the shared conversation read-only.
    views.set(
      'failing-machine',
      view('failing-machine', {
        sharedWithTeam: false,
        sessions: [{ sessionId: shared.id, audience: 'team', level: 'read' }],
      })
    );
    const retry = [...container.querySelectorAll('button')].find(
      (button) => button.textContent === 'common.retry'
    )!;
    await act(async () => retry.click());
    for (let tick = 0; tick < 5; tick++) await act(async () => {});
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.querySelector('article')?.textContent).toBe(shared.id);
    expect(container.querySelector('input')).toBeNull();
  });

  it('holds an unconfirmed conversation in the pane wait, then says it is not shared', async () => {
    const unshared = {
      ...createCachedSession(owner),
      id: 'unshared-on-private-machine' as SessionId,
      machineId: 'private-machine' as MachineId,
    };
    store.set(sessionMetaCacheAtom, { [getSessionRoomId(unshared.id)]: unshared });
    let release!: () => void;
    held.set('private-machine', new Promise<void>((resolve) => (release = resolve)));
    await renderTree(
      <SessionHistoryAccessBoundary sessionId={unshared.id}>
        <input aria-label="Execution composer" />
      </SessionHistoryAccessBoundary>
    );
    const wait = container.querySelector(
      '[data-loading-placeholder-scope="content"] [role="status"]'
    );
    expect(wait?.textContent).toBe('sessions.access.opening');
    expect(container.querySelector('input')).toBeNull();
    expect(container.querySelector('article')).toBeNull();

    await act(async () => release());
    for (let tick = 0; tick < 5; tick++) await act(async () => {});
    expect(container.querySelector('[data-loading-placeholder-scope]')).toBeNull();
    const page = container.querySelector('[data-status-page="pane"][role="status"]');
    expect(page?.querySelector('h2')?.textContent).toBe('sessions.access.unavailable');
    expect(page?.textContent).toContain('sessions.access.unavailableDescription');
    expect(container.querySelector('input')).toBeNull();
    expect(container.querySelector('article')).toBeNull();
  });

  it('leaves new sessions without persisted metadata to the draft composer', async () => {
    await renderTree(
      <SessionHistoryAccessBoundary sessionId={'new-draft' as SessionId}>
        <input aria-label="Execution composer" />
      </SessionHistoryAccessBoundary>
    );
    expect(container.querySelector('input')).not.toBeNull();
  });

  it('opens a newly created contained Side Chat for an editor', async () => {
    const parent = { ...createCachedSession(owner), id: 'root' as SessionId };
    const child = {
      ...parent,
      id: 'side-chat' as SessionId,
      parentSessionId: parent.id,
      childSessionPlacement: 'side-panel' as const,
    };
    store.set(sessionMetaCacheAtom, {
      [getSessionRoomId(parent.id)]: parent,
      [getSessionRoomId(child.id)]: child,
    });
    await renderTree(
      <SessionHistoryAccessBoundary sessionId={child.id}>
        <input aria-label="Execution composer" />
      </SessionHistoryAccessBoundary>
    );
    expect(container.querySelector('input')).not.toBeNull();
  });

  it('waits for the root machine binding instead of denying partially hydrated metadata', async () => {
    const parent = { ...createCachedSession(owner), id: 'root' as SessionId };
    store.set(sessionMetaCacheAtom, {
      [getSessionRoomId(parent.id)]: { ...parent, machineId: '' as MachineId },
    });
    await renderTree(
      <SessionHistoryAccessBoundary sessionId={parent.id} urlTab="draft:new-tab">
        <input aria-label="Execution composer" />
      </SessionHistoryAccessBoundary>
    );
    expect(
      container.querySelector('[data-loading-placeholder-scope="content"] [role="status"]')
        ?.textContent
    ).toBe('sessions.access.opening');
    expect(container.querySelector('input')).toBeNull();
    await act(async () =>
      store.set(sessionMetaCacheAtom, { [getSessionRoomId(parent.id)]: parent })
    );
    expect(container.querySelector('input')).not.toBeNull();
  });

  it('keeps a newly persisted child pending while its metadata is hydrating', async () => {
    const parent = { ...createCachedSession(owner), id: 'root' as SessionId };
    store.set(sessionMetaCacheAtom, { [getSessionRoomId(parent.id)]: parent });
    await renderTree(
      <SessionHistoryAccessBoundary sessionId={parent.id} urlTab="session:hydrating">
        <input aria-label="Execution composer" />
      </SessionHistoryAccessBoundary>
    );
    expect(container.querySelector('input')).toBeNull();
    expect(
      container.querySelector('[data-loading-placeholder-scope="content"] [role="status"]')
        ?.textContent
    ).toBe('sessions.access.opening');
    await act(async () =>
      store.set(sessionMetaCacheAtom, (cache) => ({
        ...cache,
        [getSessionRoomId('hydrating' as SessionId)]: {
          ...parent,
          id: 'hydrating' as SessionId,
          parentSessionId: parent.id,
        },
      }))
    );
    expect(container.querySelector('input')).not.toBeNull();
  });

  it('unblocks a settled-absent child tab for an editable root and still rejects a late forged child', async () => {
    const parent = {
      ...createCachedSession(member),
      id: 'root' as SessionId,
      machineId: 'own-machine' as MachineId,
    };
    store.set(sessionMetaCacheAtom, { [getSessionRoomId(parent.id)]: parent });
    await renderTree(
      <SessionHistoryAccessBoundary sessionId={parent.id} urlTab="session:deleted-child">
        <input aria-label="Execution composer" />
      </SessionHistoryAccessBoundary>
    );
    expect(container.querySelector('input')).toBeNull();
    expect(
      container.querySelector('[data-loading-placeholder-scope="content"] [role="status"]')
        ?.textContent
    ).toBe('sessions.access.opening');

    await act(async () => store.set(docMetaCacheReadyAtom, true));
    expect(container.querySelector('[data-loading-placeholder-scope]')).toBeNull();
    expect(container.querySelector('input')).not.toBeNull();

    await act(async () =>
      store.set(sessionMetaCacheAtom, (cache) => ({
        ...cache,
        [getSessionRoomId('deleted-child' as SessionId)]: {
          ...parent,
          id: 'deleted-child' as SessionId,
          parentSessionId: parent.id,
          machineId: 'private-machine' as MachineId,
        },
      }))
    );
    expect(container.querySelector('input')).toBeNull();
    expect(container.querySelector('article')).toBeNull();
  });

  it('settles a missing child tab to the read-only root when shared, or unavailable when unshared', async () => {
    const sharedRoot = {
      ...createCachedSession(owner),
      id: 'shared-root' as SessionId,
      machineId: 'private-machine' as MachineId,
    };
    const unsharedRoot = {
      ...createCachedSession(owner),
      id: 'unshared-root' as SessionId,
      machineId: 'private-machine' as MachineId,
    };
    store.set(sessionMetaCacheAtom, {
      [getSessionRoomId(sharedRoot.id)]: sharedRoot,
      [getSessionRoomId(unsharedRoot.id)]: unsharedRoot,
    });
    store.set(docMetaCacheReadyAtom, true);
    views.set(
      'private-machine',
      view('private-machine', {
        sharedWithTeam: false,
        sessions: [{ sessionId: sharedRoot.id, audience: 'team', level: 'read' }],
      })
    );

    await renderTree(
      <SessionHistoryAccessBoundary sessionId={sharedRoot.id} urlTab="session:deleted-child">
        <input aria-label="Execution composer" />
      </SessionHistoryAccessBoundary>
    );
    expect(container.querySelector('[data-loading-placeholder-scope]')).toBeNull();
    expect(container.querySelector('input')).toBeNull();
    expect(container.querySelector('article')?.textContent).toBe(sharedRoot.id);

    await renderTree(
      <SessionHistoryAccessBoundary sessionId={unsharedRoot.id} urlTab="session:deleted-child">
        <input aria-label="Execution composer" />
      </SessionHistoryAccessBoundary>
    );
    expect(container.querySelector('[data-loading-placeholder-scope]')).toBeNull();
    expect(container.querySelector('input')).toBeNull();
    expect(container.querySelector('article')).toBeNull();
    expect(container.querySelector('[data-status-page="pane"] h2')?.textContent).toBe(
      'sessions.access.unavailable'
    );
  });

  it('never mounts execution/probe controls for unshared history, including the author’s own session', async () => {
    const history = { ...createCachedSession(member), machineId: 'private-machine' as MachineId };
    store.set(sessionMetaCacheAtom, { [getSessionRoomId(history.id)]: history });
    let mountedControls = 0;
    function InteractiveControls() {
      useEffect(() => {
        mountedControls++;
      }, []);
      return <input aria-label="Execution composer" />;
    }
    views.set(
      'private-machine',
      view('private-machine', {
        sharedWithTeam: false,
        sessions: [{ sessionId: history.id, audience: 'team', level: 'read' }],
      })
    );
    const tree = (
      <SessionHistoryAccessBoundary sessionId={history.id}>
        <InteractiveControls />
      </SessionHistoryAccessBoundary>
    );
    await renderTree(tree);
    expect(container.querySelector('article')?.textContent).toBe(history.id);
    expect(container.querySelector('input')).toBeNull();
    expect(mountedControls).toBe(0);
    views.set('private-machine', view('private-machine'));
    await act(async () => notifyE2eeLedgerChanged(member, workspaceId));
    expect(container.querySelector('input')?.getAttribute('aria-label')).toBe('Execution composer');
    expect(mountedControls).toBe(1);
    views.set(
      'private-machine',
      view('private-machine', {
        sharedWithTeam: false,
        sessions: [{ sessionId: history.id, audience: 'team', level: 'read' }],
      })
    );
    await act(async () => notifyE2eeLedgerChanged(member, workspaceId));
    expect(container.querySelector('article')?.textContent).toBe(history.id);
    expect(container.querySelector('input')).toBeNull();
    expect(mountedControls).toBe(1);
  });

  it.each(['tab', 'direct'] as const)(
    'reads a private project or child through a %s link without granting other projects',
    async (route) => {
      const parent = { ...createCachedSession(owner), id: 'root' as SessionId };
      const child = {
        ...parent,
        id: 'child' as SessionId,
        parentSessionId: parent.id,
        project: { kind: 'local', localProjectId: 'private-project' as LocalProjectId },
      } as SessionMeta;
      store.set(sessionMetaCacheAtom, {
        [getSessionRoomId(parent.id)]: parent,
        [getSessionRoomId(child.id)]: child,
      });
      views.set(
        parent.machineId,
        view(parent.machineId, {
          sessions: [{ sessionId: parent.id, audience: 'team', level: 'read' }],
        })
      );
      await renderTree(
        <SessionHistoryAccessBoundary
          sessionId={route === 'direct' ? child.id : parent.id}
          urlTab={route === 'tab' ? `session:${child.id}` : undefined}
        >
          <input aria-label="Execution composer" />
        </SessionHistoryAccessBoundary>
      );
      expect(container.querySelector('article')?.textContent).toBe(child.id);
      expect(container.querySelector('input')).toBeNull();
      await act(async () => {
        store.set(userAtom, { id: 'different-account' } as never);
      });
      expect(container.querySelector('article')).toBeNull();
      expect(container.querySelector('input')).toBeNull();
    }
  );

  it.each(['sidebar', 'other-machine', 'nested'] as const)(
    'rejects a forged %s parent relation in a read-only tab deep link',
    async (kind) => {
      const parent = {
        ...createCachedSession(owner),
        id: 'root' as SessionId,
        ...(kind === 'nested' ? { parentSessionId: 'outer' as SessionId } : {}),
      };
      const child = {
        ...parent,
        id: 'forged-child' as SessionId,
        parentSessionId: parent.id,
        ...(kind === 'sidebar' ? { childSessionPlacement: 'sidebar' } : {}),
        ...(kind === 'other-machine' ? { machineId: 'different-machine' as MachineId } : {}),
      } as unknown as SessionMeta;
      store.set(sessionMetaCacheAtom, {
        [getSessionRoomId(parent.id)]: parent,
        [getSessionRoomId(child.id)]: child,
      });
      views.set(
        parent.machineId,
        view(parent.machineId, {
          sharedWithTeam: false,
          sessions: [{ sessionId: parent.id, audience: 'team', level: 'read' }],
        })
      );
      await renderTree(
        <SessionHistoryAccessBoundary sessionId={parent.id} urlTab={`session:${child.id}`}>
          <input aria-label="Execution composer" />
        </SessionHistoryAccessBoundary>
      );
      expect(container.querySelector('article')).toBeNull();
      expect(container.querySelector('input')).toBeNull();
    }
  );

  it('removes a withdrawn machine on the next ledger change and on the bounded refresh', async () => {
    views.set(
      'shared-machine',
      view('shared-machine', { sharedWithTeam: false, deniedReason: 'e2ee_machine_not_shared' })
    );
    await act(async () => notifyE2eeLedgerChanged(member, workspaceId));
    expect(snapshot?.machines).toEqual(['own-machine']);
    views.set('shared-machine', view('shared-machine'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ENCRYPTED_SHARED_MACHINE_REFRESH_MS);
    });
    expect(snapshot?.machines).toEqual(['own-machine', 'shared-machine']);
    // A read failure removes access immediately rather than keeping the old grant.
    views.set('shared-machine', new Error('e2ee_sharing_unavailable'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ENCRYPTED_SHARED_MACHINE_REFRESH_MS);
    });
    expect(snapshot?.machines).toEqual(['own-machine']);
  });

  it('hides a shared machine from a Guest, whom core denies', async () => {
    views.set(
      'shared-machine',
      view('shared-machine', { deniedReason: 'e2ee_machine_not_shared' })
    );
    await act(async () => notifyE2eeLedgerChanged(member, workspaceId));
    expect(snapshot).toMatchObject({
      machines: ['own-machine'],
      projects: ['own-machine:private-project', 'own-machine:shared-project'],
    });
  });

  it("keeps a consumer's shared machines when another consumer of the same store is disabled", async () => {
    await renderTree(
      <>
        <Consumer name="a" enabled />
        <Consumer name="b" enabled />
      </>
    );
    expect(consumer.a).toEqual(['own-machine', 'shared-machine']);
    await renderTree(
      <>
        <Consumer name="a" enabled />
        <Consumer name="b" enabled={false} />
      </>
    );
    expect(consumer.a).toEqual(['own-machine', 'shared-machine']);
    // The remaining consumer still refreshes: withdrawal is observed on the interval.
    views.set(
      'shared-machine',
      view('shared-machine', { sharedWithTeam: false, deniedReason: 'e2ee_machine_not_shared' })
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ENCRYPTED_SHARED_MACHINE_REFRESH_MS);
    });
    expect(consumer.a).toEqual(['own-machine']);
  });

  it('does not carry shared machines across a workspace switch', async () => {
    const other = 'encrypted-other' as WorkspaceId;
    await act(async () => {
      store.set(currentWorkspaceSlugAtom, other);
      store.set(currentWorkspaceIdAtom, other);
      store.set(workspaceContentModeAtom, {
        accountId: member,
        workspaceId: other,
        workspaceSlug: other,
        descriptor: { workspaceId: other, contentMode: 'e2ee', contentModeVersion: 1 },
      } as never);
      store.set(runtimeAtom, {
        workspaceId: other,
        workspaceSlug: other,
        contentMode: 'e2ee',
        accountId: member,
      } as WorkspaceRuntime);
    });
    expect(snapshot?.machines).toEqual(['own-machine']);
    expect(reads).toContain(`${other}/shared-machine`);
  });
});
