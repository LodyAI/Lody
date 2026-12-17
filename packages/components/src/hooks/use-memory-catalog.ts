import {
  DEFAULT_MEMORY_INDEX_CONTENT,
  LODY_MEMORY_PROVIDER_ID,
  buildDefaultSoulMarkdown,
  getAgentRoleTargets,
  isLodyMemoryBinding,
  isMemoryRepoAccessibleToUser,
  listAccessibleAgentRoles,
  normalizeMemoryRepoDoc,
  type AgentRole,
  type MachineId,
  type MachineMemoryRepoRequest,
  type MachineMemoryRepoResponse,
  type MemoryBinding,
  type MemoryRepoDoc,
  type MemoryRepoId,
  type WorkspaceBot,
  type WorkspaceId,
} from '@lody/shared';
import { useAtomValue } from 'jotai';
import { useCallback, useMemo } from 'react';
import { activeWorkspaceRuntimeAtom, type WorkspaceRuntime } from '@/atoms/runtime';
import { currentWorkspaceIdAtom } from '@/atoms/workspace-context';
import { useWorkspaceBotsCatalog } from '@/hooks/use-workspace-bots-catalog';
import { useWorkspaceCatalog } from '@/hooks/use-workspace-catalog';
import { useWorkspaceLocalAccountId } from '@/lib/e2ee-account';

/** Bots and Agent Roles currently linked to a Lody Memory repository. */
export type MemoryRepoUsage = {
  readonly bots: readonly WorkspaceBot[];
  readonly roles: readonly AgentRole[];
};

export type MemoryReposSnapshot = {
  /** Active Lody Memory repositories visible to the current user. */
  readonly repos: readonly MemoryRepoDoc[];
  /** Archived Lody Memory repositories owned by the current user. */
  readonly archivedRepos: readonly MemoryRepoDoc[];
  /** Every Lody Memory repository row in the workspace catalog. */
  readonly allRepos: readonly MemoryRepoDoc[];
  /** Accessible Bots and Agent Roles referencing each repository ID. */
  readonly usageByRepoId: ReadonlyMap<MemoryRepoId, MemoryRepoUsage>;
  readonly loaded: boolean;
  readonly synced: boolean;
};

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** `machine/memory-repo` request payload before attaching the active `workspaceId`. */
export type MemoryRepoActionPayload = DistributiveOmit<MachineMemoryRepoRequest, 'workspaceId'>;

type ActionInput<Action extends MachineMemoryRepoRequest['action']> = Omit<
  Extract<MachineMemoryRepoRequest, { action: Action }>,
  'action' | 'workspaceId'
>;

const unavailableResponse = (error: string): MachineMemoryRepoResponse => ({
  type: 'machine/memory-repo',
  ok: false,
  errorCode: 'unavailable',
  error,
});

/** Selects the machine that should serve RPC requests for a Lody Memory repository. */
export function resolveMemoryRepoTargetMachineId(
  repo: Pick<MemoryRepoDoc, 'storage'>,
  options: {
    readonly localMachineId?: MachineId | null;
    readonly preferredMachineId?: MachineId | null;
    readonly onlineMachineIds?: ReadonlySet<MachineId>;
  }
): MachineId | null {
  if (repo.storage.kind === 'local') {
    return repo.storage.machineId;
  }
  const { localMachineId, preferredMachineId, onlineMachineIds } = options;
  const isAvailable = (candidate: MachineId | null | undefined): candidate is MachineId =>
    Boolean(candidate) && (onlineMachineIds === undefined || onlineMachineIds.has(candidate!));
  if (isAvailable(localMachineId)) return localMachineId;
  if (isAvailable(preferredMachineId)) return preferredMachineId;
  if (onlineMachineIds) {
    for (const candidate of onlineMachineIds) {
      return candidate;
    }
  }
  return localMachineId ?? preferredMachineId ?? null;
}

/** Reactive Lody Memory catalog and reverse Bot/Role bindings for the active workspace. */
export function useMemoryRepos(): MemoryReposSnapshot {
  const { memoryRepos: allRepos, loaded, synced, roles } = useWorkspaceCatalog();
  const { bots } = useWorkspaceBotsCatalog();
  const currentUserId = useWorkspaceLocalAccountId();

  return useMemo(() => {
    const userId = currentUserId ?? '';
    const repos = allRepos.filter((repo) => isMemoryRepoAccessibleToUser(repo, userId));
    const archivedRepos = allRepos.filter(
      (repo) =>
        Boolean(repo.isArchived) && Boolean(currentUserId) && repo.ownerUserId === currentUserId
    );
    const visibleRoles = listAccessibleAgentRoles(roles, currentUserId);
    const usageByRepoId = new Map<MemoryRepoId, { bots: WorkspaceBot[]; roles: AgentRole[] }>();

    const ensureEntry = (memoryId: MemoryRepoId) => {
      let entry = usageByRepoId.get(memoryId);
      if (!entry) {
        entry = { bots: [], roles: [] };
        usageByRepoId.set(memoryId, entry);
      }
      return entry;
    };

    for (const bot of bots) {
      if (isLodyMemoryBinding(bot.memory)) {
        ensureEntry(bot.memory.memoryId).bots.push(bot);
      }
    }

    for (const role of visibleRoles) {
      const linkedRepoIds = new Set<MemoryRepoId>();
      for (const target of getAgentRoleTargets(role)) {
        const binding = target.runConfig?.memory;
        if (isLodyMemoryBinding(binding)) {
          linkedRepoIds.add(binding.memoryId);
        }
      }
      for (const memoryId of linkedRepoIds) {
        ensureEntry(memoryId).roles.push(role);
      }
    }

    return { repos, archivedRepos, allRepos, usageByRepoId, loaded, synced };
  }, [allRepos, bots, currentUserId, loaded, roles, synced]);
}

/** Creates a Lody Memory repository seeded with `SOUL.md` and `MEMORY.md` for a Bot. */
export async function createBotMemoryRepo(deps: {
  readonly runtime: WorkspaceRuntime;
  readonly workspaceId: WorkspaceId;
  readonly machineId: MachineId;
  readonly name: string;
  readonly soul?: string;
  readonly description?: string;
  readonly visibility?: 'private' | 'workspace';
  readonly storageKind?: 'local' | 'cloud';
}): Promise<{ readonly binding: MemoryBinding; readonly repo: MemoryRepoDoc }> {
  const { runtime, workspaceId, machineId, name, soul, description, visibility, storageKind } =
    deps;
  const response = await runtime.requestMemoryRepo(machineId, {
    action: 'createRepo',
    workspaceId,
    name: name.trim() || 'Memory',
    ...(description ? { description } : {}),
    visibility: visibility ?? 'private',
    storageKind: storageKind ?? 'local',
    initialSoul: soul !== undefined ? soul : buildDefaultSoulMarkdown({ name }),
    initialIndex: DEFAULT_MEMORY_INDEX_CONTENT,
  });
  const repo = response.repo ? normalizeMemoryRepoDoc(response.repo) : null;
  if (!response.ok || !repo) {
    throw new Error(response.error || 'Could not create memory repository.');
  }
  return {
    binding: { providerId: LODY_MEMORY_PROVIDER_ID, memoryId: repo.id },
    repo,
  };
}

/** Memoized `machine/memory-repo` RPC helpers bound to the active workspace runtime. */
export function useMemoryRepoActions() {
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const currentWorkspaceId = useAtomValue(currentWorkspaceIdAtom);

  const request = useCallback(
    async (
      machineId: MachineId,
      payload: MemoryRepoActionPayload
    ): Promise<MachineMemoryRepoResponse> => {
      const workspaceId = currentWorkspaceId ?? runtime?.workspaceId ?? null;
      if (!runtime || !workspaceId) {
        return unavailableResponse('Workspace runtime is unavailable.');
      }
      if (runtime.workspaceId !== workspaceId) {
        return unavailableResponse('Workspace runtime is switching.');
      }
      return await runtime.requestMemoryRepo(machineId, {
        ...payload,
        workspaceId,
      } as MachineMemoryRepoRequest);
    },
    [currentWorkspaceId, runtime]
  );

  return useMemo(
    () => ({
      request,
      getCloudStatus: (machineId: MachineId) => request(machineId, { action: 'cloudStatus' }),
      createRepo: (machineId: MachineId, input: ActionInput<'createRepo'>) =>
        request(machineId, { action: 'createRepo', ...input }),
      updateRepo: (machineId: MachineId, input: ActionInput<'updateRepo'>) =>
        request(machineId, { action: 'updateRepo', ...input }),
      migrateStorage: (machineId: MachineId, input: ActionInput<'migrateStorage'>) =>
        request(machineId, { action: 'migrateStorage', ...input }),
      listFiles: (machineId: MachineId, input: ActionInput<'listFiles'>) =>
        request(machineId, { action: 'listFiles', ...input }),
      readFile: (machineId: MachineId, input: ActionInput<'readFile'>) =>
        request(machineId, { action: 'readFile', ...input }),
      writeFile: (machineId: MachineId, input: ActionInput<'writeFile'>) =>
        request(machineId, { action: 'writeFile', ...input }),
      moveFile: (machineId: MachineId, input: ActionInput<'moveFile'>) =>
        request(machineId, { action: 'moveFile', ...input }),
      deleteFile: (machineId: MachineId, input: ActionInput<'deleteFile'>) =>
        request(machineId, { action: 'deleteFile', ...input }),
      search: (machineId: MachineId, input: ActionInput<'search'>) =>
        request(machineId, { action: 'search', ...input }),
      searchAll: (machineId: MachineId, input: ActionInput<'searchAll'>) =>
        request(machineId, { action: 'searchAll', ...input }),
      getRepoInfo: (machineId: MachineId, input: ActionInput<'getRepoInfo'>) =>
        request(machineId, { action: 'getRepoInfo', ...input }),
      listHistory: (machineId: MachineId, input: ActionInput<'listHistory'>) =>
        request(machineId, { action: 'listHistory', ...input }),
      revertCommit: (machineId: MachineId, input: ActionInput<'revertCommit'>) =>
        request(machineId, { action: 'revertCommit', ...input }),
      deleteRepo: (machineId: MachineId, input: ActionInput<'deleteRepo'>) =>
        request(machineId, { action: 'deleteRepo', ...input }),
    }),
    [request]
  );
}
