// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type {
  LocalProjectId,
  MachineId,
  WorkspaceId,
  WorktreeSetupScriptConfig,
} from '@lody/shared';
import type { VisibleLocalProjectEntry } from '../src/lib/visible-local-project-index';

const state = vi.hoisted(() => ({
  projects: new Map<string, VisibleLocalProjectEntry>(),
  online: new Set<MachineId>(),
  access: new Map(),
  machineAccess: new Map(),
  setup: {} as Record<string, WorktreeSetupScriptConfig>,
  cleanup: {} as Record<string, WorktreeSetupScriptConfig>,
  requests: [] as {
    type: string;
    localProjectId: string;
    resolve: (value: unknown) => void;
    reject: (error: Error) => void;
  }[],
}));
vi.mock('../src/atoms', async () => {
  const { atom } = await import('jotai');
  return {
    userAtom: atom({ id: 'owner' }),
    getAllAgentConfigAtom: atom([]),
    runtimeAtom: atom({
      requestLocalProjectControl: (request: { type: string; localProjectId: string }) =>
        new Promise((resolve, reject) => state.requests.push({ ...request, resolve, reject })),
    }),
  };
});
vi.mock('../src/atoms/doc-meta', async () => ({
  sessionMetaCacheAtom: (await import('jotai')).atom({}),
}));
vi.mock('../src/atoms/local-probe', async () => ({
  localMachineIdAtom: (await import('jotai')).atom(null),
}));
vi.mock('../src/atoms/workspace-context', async () => ({
  currentWorkspaceIdAtom: (await import('jotai')).atom('workspace'),
}));
vi.mock('../src/hooks/use-visible-local-projects', () => ({
  useVisibleLocalProjects: () => ({
    projects: state.projects,
    accessByProjectKey: state.access,
    accessByMachineId: state.machineAccess,
    isLoading: false,
  }),
}));
vi.mock('../src/hooks/use-machine-online-status', () => ({
  useOnlineMachineIds: () => state.online,
}));
vi.mock('../src/hooks/use-authenticated-convex', () => ({
  useAuthenticatedConvex: () => ({ isAuthenticated: true, isLoading: false }),
}));
vi.mock('../src/hooks/use-workspace-feature', () => ({
  useLegacyWorkspaceQueryStatus: () => 'allowed',
}));
vi.mock('../src/hooks/use-legacy-workspace-query', () => ({
  useLegacyWorkspaceMutation: () => async () => {},
}));
vi.mock('../src/hooks/use-convex-error-message', () => ({ useConvexErrorMessage: () => String }));
vi.mock('../src/lib/app-platform', () => ({ useAppCapability: () => false }));
vi.mock('../src/lib/cloud-api-operations', () => ({
  cloudOperations: { localProjects: { setLocalProjectSharedWithTeam: {} } },
}));
vi.mock('../src/lib/toast', () => ({ toast: { error: vi.fn() } }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (_key: string, fallback: string) => fallback }),
}));
vi.mock('../src/lib/project-history-control-client', () => ({
  canUseProjectHistoryProjectControl: () => false,
}));
vi.mock('../src/components/settings/project-settings', () => ({
  catalogFromProject: () => null,
  historyStateKey: (key: string) => key,
  sortProjectRows: (rows: unknown[]) => rows,
}));
vi.mock('../src/lib/local-storage-cache', () => ({
  worktreeSetupConfigCache: {
    readAll: () => ({ ...state.setup }),
    set: (key: string, value: WorktreeSetupScriptConfig) => {
      state.setup[key] = value;
    },
  },
  worktreeCleanupConfigCache: {
    readAll: () => ({ ...state.cleanup }),
    set: (key: string, value: WorktreeSetupScriptConfig) => {
      state.cleanup[key] = value;
    },
  },
}));

import {
  buildLocalProjectAdminSections,
  useLocalProjectsAdmin,
  type LocalProjectsAdminData,
} from '../src/hooks/use-local-projects-admin';
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true;
let root: Root;
let container: HTMLDivElement;
let data: LocalProjectsAdminData;
function Probe({ projectKey }: { projectKey?: string | null }) {
  data = useLocalProjectsAdmin(projectKey);
  return <output>{JSON.stringify(data.sections)}</output>;
}
async function render(projectKey?: string | null) {
  await act(async () => root.render(<Probe projectKey={projectKey} />));
}
function row(id: string) {
  return data.sections.flatMap((section) => section.rows).find((row) => row.project.id === id)!;
}
async function finish(config = { scripts: { bash: 'echo fresh' } }) {
  await act(async () => {
    for (const request of state.requests)
      request.resolve({ ok: true, type: request.type, result: config });
  });
}
beforeEach(() => {
  state.projects.clear();
  state.online.clear();
  state.access.clear();
  state.machineAccess.clear();
  state.requests = [];
  state.setup = {};
  state.cleanup = {};
  for (let i = 0; i < 20; i++) {
    const machineId = `machine-${i}` as MachineId;
    const id = `project-${i}` as LocalProjectId;
    const key = `${machineId}:${id}`;
    state.online.add(machineId);
    state.projects.set(key, {
      key,
      machineId,
      machine: { id: machineId, name: machineId, ownerUserId: 'owner', os: 'linux' },
      project: { id, name: id, rootPath: `/projects/${id}` },
      isMachineRegistered: true,
    } as VisibleLocalProjectEntry);
  }
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

it('lists all projects without script traffic, then loads only the opened project once', async () => {
  await render();
  expect(data.sections).toHaveLength(20);
  expect(state.requests).toEqual([]);
  await render('machine-3:project-3');
  expect(state.requests.map(({ type, localProjectId }) => ({ type, localProjectId }))).toEqual([
    { type: 'local-project/get-worktree-setup', localProjectId: 'project-3' },
    { type: 'local-project/get-worktree-cleanup', localProjectId: 'project-3' },
  ]);
  expect(row('project-3').isWorktreeSetupLoading).toBe(true);
  expect(row('project-4').isWorktreeSetupLoading).toBe(false);
  await finish();
  expect(row('project-3').worktreeSetup.scripts.bash).toBe('echo fresh');
  expect(state.setup['machine-3:project-3'].scripts.bash).toBe('echo fresh');
  await render(null);
  await render('machine-3:project-3');
  expect(row('project-3').isWorktreeSetupLoading).toBe(false);
  expect(state.requests).toHaveLength(2);
  await render('machine-4:project-4');
  await finish();
  expect(row('project-4').worktreeCleanup.scripts.bash).toBe('echo fresh');
});

it('renders persisted scripts during refresh and replaces them with fresh values', async () => {
  state.setup['machine-3:project-3'] = { scripts: { bash: 'echo cached' } };
  await render('machine-3:project-3');
  expect(row('project-3').worktreeSetup.scripts.bash).toBe('echo cached');
  expect(row('project-3').isWorktreeSetupLoading).toBe(false);
  await finish();
  expect(row('project-3').worktreeSetup.scripts.bash).toBe('echo fresh');
});

it('retains cached scripts on refresh failure and reports uncached load failure', async () => {
  state.setup['machine-3:project-3'] = { scripts: { bash: 'echo cached' } };
  await render('machine-3:project-3');
  await act(async () => {
    for (const request of state.requests) request.reject(new Error('unavailable'));
  });
  expect(row('project-3').worktreeSetup.scripts.bash).toBe('echo cached');
  expect(row('project-3').worktreeSetupError).toBeNull();
  expect(row('project-3').worktreeCleanupError).toBe('unavailable');
  expect(row('project-3').isWorktreeCleanupLoading).toBe(false);
});

it('waits for an opened remote project to come online without probing other projects', async () => {
  state.online.delete('machine-3' as MachineId);
  await render('machine-3:project-3');
  expect(state.requests).toEqual([]);
  state.online = new Set([...state.online, 'machine-3' as MachineId]);
  await render('machine-3:project-3');
  await finish();
  expect(row('project-3').worktreeSetup.scripts.bash).toBe('echo fresh');
  expect(row('project-4').worktreeSetup.scripts).toEqual({});
});

it('includes shared Cloud Machine projects as non-toggleable shared sections while isolating cross-workspace, unshared, and protected modes', () => {
  const cloudId = 'cloud-1' as MachineId;
  const ownRegId = 'own-reg' as MachineId;
  const ownUnregId = 'own-unreg' as MachineId;
  const otherCloudId = 'cloud-other' as MachineId;
  const unsharedCloudId = 'cloud-unshared' as MachineId;

  const mkEntry = (
    machineId: MachineId,
    ownerUserId: string,
    projectId: string,
    isMachineRegistered: boolean,
    hostType: 'cloud' | 'user' = 'cloud'
  ): VisibleLocalProjectEntry => ({
    key: `${machineId}:${projectId}`,
    machineId,
    machine: {
      id: machineId,
      name: machineId,
      ownerUserId,
      hostType,
      os: 'linux',
      sessions: [],
      raceLimits: {},
    },
    project: {
      id: projectId as LocalProjectId,
      name: projectId,
      rootPath: `/workspace/${projectId}`,
    },
    isMachineRegistered,
  });

  const projects = new Map<string, VisibleLocalProjectEntry>([
    [`${cloudId}:p-cloud`, mkEntry(cloudId, 'svc_ws_ws-1', 'p-cloud', true, 'cloud')],
    [`${ownRegId}:p-own`, mkEntry(ownRegId, 'member-1', 'p-own', true, 'user')],
    [`${ownUnregId}:p-prep`, mkEntry(ownUnregId, 'member-1', 'p-prep', false, 'user')],
    [`${otherCloudId}:p-other`, mkEntry(otherCloudId, 'svc_ws_ws-2', 'p-other', true, 'cloud')],
    [
      `${unsharedCloudId}:p-unshared`,
      mkEntry(unsharedCloudId, 'svc_ws_ws-1', 'p-unshared', true, 'cloud'),
    ],
  ]);
  const accessByMachineId = new Map([
    [
      cloudId,
      { machineId: cloudId, ownerUserId: 'svc_ws_ws-1', sharedWithTeam: true, updatedAt: 10 },
    ],
    [
      ownRegId,
      { machineId: ownRegId, ownerUserId: 'member-1', sharedWithTeam: true, updatedAt: 10 },
    ],
    [
      ownUnregId,
      { machineId: ownUnregId, ownerUserId: 'member-1', sharedWithTeam: false, updatedAt: 0 },
    ],
    [
      otherCloudId,
      { machineId: otherCloudId, ownerUserId: 'svc_ws_ws-2', sharedWithTeam: true, updatedAt: 10 },
    ],
    [
      unsharedCloudId,
      {
        machineId: unsharedCloudId,
        ownerUserId: 'svc_ws_ws-1',
        sharedWithTeam: false,
        updatedAt: 10,
      },
    ],
  ]);

  const sections = buildLocalProjectAdminSections({
    projects,
    accessByProjectKey: new Map(),
    accessByMachineId,
    currentUserId: 'member-1',
    localMachineId: null,
    workspaceId: 'ws-1' as WorkspaceId,
    security: { mode: 'plaintext', workspaceId: 'ws-1' as WorkspaceId },
    teamSharingAvailable: true,
    isAuthenticated: true,
    isConvexAuthLoading: false,
  });

  const rowsByProjectId = new Map(
    sections.flatMap((s) => s.rows.map((r) => [r.project.id as string, r] as const))
  );
  expect([...rowsByProjectId.keys()].sort()).toEqual(['p-cloud', 'p-own', 'p-prep']);
  expect(rowsByProjectId.get('p-cloud')?.sharing).toEqual({ kind: 'workspace_cloud_shared' });
  expect(rowsByProjectId.get('p-own')?.sharing).toEqual({
    kind: 'toggleable',
    sharedWithTeam: false,
    machineSharedWithTeam: true,
    isUpdating: false,
  });
  expect(rowsByProjectId.get('p-prep')?.sharing).toEqual({
    kind: 'preparing',
    sharedWithTeam: false,
    machineSharedWithTeam: false,
  });

  for (const security of [{ mode: 'e2ee' } as const, { mode: 'unverified' } as const]) {
    const blocked = buildLocalProjectAdminSections({
      projects,
      accessByProjectKey: new Map(),
      accessByMachineId,
      currentUserId: 'member-1',
      localMachineId: null,
      workspaceId: 'ws-1' as WorkspaceId,
      security,
      teamSharingAvailable: true,
      isAuthenticated: true,
      isConvexAuthLoading: false,
    });
    expect(blocked.flatMap((s) => s.rows.map((r) => r.project.id)).sort()).toEqual([
      'p-own',
      'p-prep',
    ]);
  }
});
