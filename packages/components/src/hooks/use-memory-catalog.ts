import {
  executeMemoryContentAction,
  memoryErrorResponse,
  toCloudMemoryRepoRef,
  type MemoryContentActionRequest,
  type PlatformProvider,
} from '@lody/platform';
import { PlatformContext } from '@lody/platform/react';
import {
  DEFAULT_MEMORY_INDEX_CONTENT,
  LODY_MEMORY_PROVIDER_ID,
  buildDefaultSoulMarkdown,
  isCloudMemoryRepo,
  isLodyMemoryBinding,
  isMemoryRepoAccessibleToUser,
  normalizeMemoryRepoDoc,
  type MachineId,
  type MachineMemoryRepoRequest,
  type MachineMemoryRepoResponse,
  type MemoryBinding,
  type MemoryRepoDoc,
  type MemoryRepoId,
  type WorkspaceBot,
  type WorkspaceId,
} from '@lody/shared';
import { useAtomValue, useStore } from 'jotai';
import { useCallback, useContext, useMemo } from 'react';
import { userAtom } from '@/atoms';
import { activeWorkspaceRuntimeAtom, type WorkspaceRuntime } from '@/atoms/runtime';
import {
  workspaceContentModeAtom,
  type WorkspaceContentMode,
} from '@/atoms/workspace-content-mode';
import { currentWorkspaceIdAtom, currentWorkspaceSlugAtom } from '@/atoms/workspace-context';
import { useWorkspaceBotsCatalog } from '@/hooks/use-workspace-bots-catalog';
import { useWorkspaceCatalogSelector } from '@/hooks/use-workspace-catalog';
import { useWorkspaceLocalAccountId } from '@/lib/e2ee-account';
import { resolveLegacyWorkspaceQueryStatus } from '@/lib/legacy-workspace-admission';
import { useWorkspaceRouteTargetSlug } from '../providers/workspace-route-target';

/** Bots currently linked to a Lody Memory repository. */
export type MemoryRepoUsage = {
  readonly bots: readonly WorkspaceBot[];
};

export type MemoryReposSnapshot = {
  /** Active Lody Memory repositories visible to the current user. */
  readonly repos: readonly MemoryRepoDoc[];
  /** Archived Lody Memory repositories owned by the current user. */
  readonly archivedRepos: readonly MemoryRepoDoc[];
  /** Every Lody Memory repository row in the workspace catalog. */
  readonly allRepos: readonly MemoryRepoDoc[];
  /** Accessible Bots referencing each repository ID. */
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

/** Distinct Cloud Memory admission states so local OSS and E2EE workspaces are never conflated. */
export type CloudMemoryAdmissionStatus = 'allowed' | 'pending' | 'blocked_e2ee' | 'blocked_local';

const DIRECT_CLOUD_ACTIONS = new Set<MachineMemoryRepoRequest['action']>([
  'cloudStatus',
  'listFiles',
  'readFile',
  'writeFile',
  'moveFile',
  'deleteFile',
  'search',
  'searchAll',
  'listHistory',
  'revertCommit',
]);

function isDirectCloudAction(
  request: MachineMemoryRepoRequest
): request is MemoryContentActionRequest {
  return DIRECT_CLOUD_ACTIONS.has(request.action);
}

/**
 * Evaluates whether hosted plaintext Cloud Memory operations are admitted for `workspaceId`.
 *
 * Delegates directly to the authoritative `resolveLegacyWorkspaceQueryStatus` verdict and
 * requires a confirmed `plaintext` v1 descriptor, so local builds (`blocked_local`), E2EE
 * workspaces (`blocked_e2ee`), and unverified/unclassified modes (`pending`) all fail closed.
 */
export function resolveCloudMemoryAdmissionStatus(input: {
  readonly workspaceId: string | null | undefined;
  readonly platform: PlatformProvider | null;
  readonly mode: WorkspaceContentMode | null;
  readonly runtime: WorkspaceRuntime | null;
  readonly accountId: string | null;
  readonly currentWorkspaceId: string | null;
  readonly routeSlug: string | null;
}): CloudMemoryAdmissionStatus {
  const { workspaceId, platform, mode, runtime, accountId, currentWorkspaceId, routeSlug } = input;
  if (platform?.kind === 'local') return 'blocked_local';
  const legacyStatus = resolveLegacyWorkspaceQueryStatus({
    workspaceId,
    platformKind: platform?.kind ?? 'cloud',
    mode,
    runtime,
    accountId,
    currentWorkspaceId,
    routeSlug,
    workspacesState: platform?.workspaces.state.get() ?? { status: 'loading' },
  });
  if (legacyStatus === 'blocked') return 'blocked_e2ee';
  if (legacyStatus === 'pending') return 'pending';
  const descriptor = mode?.descriptor;
  return descriptor &&
    'contentMode' in descriptor &&
    descriptor.contentMode === 'plaintext' &&
    descriptor.contentModeVersion === 1
    ? 'allowed'
    : 'pending';
}

/** Reactive Cloud Memory admission verdict for the active workspace. */
export function useCloudMemoryAdmissionStatus(
  workspaceId?: string | null
): CloudMemoryAdmissionStatus {
  const platform = useContext(PlatformContext);
  const mode = useAtomValue(workspaceContentModeAtom);
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const accountId = useAtomValue(userAtom)?.id ?? null;
  const currentWorkspaceId = useAtomValue(currentWorkspaceIdAtom);
  const currentWorkspaceSlug = useAtomValue(currentWorkspaceSlugAtom);
  const routeSlug = useWorkspaceRouteTargetSlug() ?? currentWorkspaceSlug;
  const targetWorkspaceId = workspaceId ?? currentWorkspaceId ?? runtime?.workspaceId ?? null;

  return resolveCloudMemoryAdmissionStatus({
    workspaceId: targetWorkspaceId,
    platform,
    mode,
    runtime,
    accountId,
    currentWorkspaceId,
    routeSlug,
  });
}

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

/** Reactive Lody Memory catalog and reverse Bot bindings for the active workspace. */
export function useMemoryRepos(): MemoryReposSnapshot {
  const { memoryRepos: allRepos, loaded, synced } = useWorkspaceCatalogSelector(
    (snapshot) => ({
      memoryRepos: snapshot.memoryRepos,
      loaded: snapshot.loaded,
      synced: snapshot.synced,
    }),
    (a, b) => a.memoryRepos === b.memoryRepos && a.loaded === b.loaded && a.synced === b.synced
  );
  const { bots } = useWorkspaceBotsCatalog();
  const currentUserId = useWorkspaceLocalAccountId();

  return useMemo(() => {
    const userId = currentUserId ?? '';
    const repos = allRepos.filter((repo) => isMemoryRepoAccessibleToUser(repo, userId));
    const archivedRepos = allRepos.filter(
      (repo) =>
        Boolean(repo.isArchived) && Boolean(currentUserId) && repo.ownerUserId === currentUserId
    );
    const usageByRepoId = new Map<MemoryRepoId, { bots: WorkspaceBot[] }>();

    for (const bot of bots) {
      if (isLodyMemoryBinding(bot.memory)) {
        const memoryId = bot.memory.memoryId;
        let entry = usageByRepoId.get(memoryId);
        if (!entry) {
          entry = { bots: [] };
          usageByRepoId.set(memoryId, entry);
        }
        entry.bots.push(bot);
      }
    }

    return { repos, archivedRepos, allRepos, usageByRepoId, loaded, synced };
  }, [allRepos, bots, currentUserId, loaded, synced]);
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
  if (!response.ok) {
    throw new Error(response.error || 'Could not create memory repository.');
  }
  const repo = response.repo ? normalizeMemoryRepoDoc(response.repo) : null;
  if (!repo) {
    throw new Error('Could not create memory repository.');
  }
  return {
    binding: { providerId: LODY_MEMORY_PROVIDER_ID, memoryId: repo.id },
    repo,
  };
}

/** Memoized `machine/memory-repo` and direct Cloud Memory helpers bound to the active workspace. */
export function useMemoryRepoActions() {
  const store = useStore();
  const platform = useContext(PlatformContext);
  const cloudMemoryPort =
    platform && platform.capabilities.has('cloudMemory') ? (platform.cloudMemory ?? null) : null;
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const currentWorkspaceId = useAtomValue(currentWorkspaceIdAtom);
  const currentWorkspaceSlug = useAtomValue(currentWorkspaceSlugAtom);
  const routeSlug = useWorkspaceRouteTargetSlug() ?? currentWorkspaceSlug;
  const allRepos = useWorkspaceCatalogSelector((snapshot) => snapshot.memoryRepos);
  const currentUserId = useWorkspaceLocalAccountId();
  const cloudAdmission = useCloudMemoryAdmissionStatus(
    currentWorkspaceId ?? runtime?.workspaceId ?? null
  );

  const reposById = useMemo(
    () => new Map<MemoryRepoId, MemoryRepoDoc>(allRepos.map((repo) => [repo.id, repo])),
    [allRepos]
  );

  const accessibleCloudRepos = useMemo(() => {
    const userId = currentUserId ?? '';
    return allRepos.filter(
      (repo) => isCloudMemoryRepo(repo) && isMemoryRepoAccessibleToUser(repo, userId)
    );
  }, [allRepos, currentUserId]);

  const canUseDirectCloud = Boolean(cloudMemoryPort && cloudAdmission === 'allowed');

  const checkLiveCloudAdmission = useCallback(
    (workspaceId: WorkspaceId): CloudMemoryAdmissionStatus =>
      resolveCloudMemoryAdmissionStatus({
        workspaceId,
        platform,
        mode: store.get(workspaceContentModeAtom),
        runtime: store.get(activeWorkspaceRuntimeAtom),
        accountId: store.get(userAtom)?.id ?? null,
        currentWorkspaceId: store.get(currentWorkspaceIdAtom),
        routeSlug,
      }),
    [platform, routeSlug, store]
  );

  const request = useCallback(
    async (
      machineId: MachineId | null,
      payload: MemoryRepoActionPayload
    ): Promise<MachineMemoryRepoResponse> => {
      const workspaceId = (currentWorkspaceId ??
        runtime?.workspaceId ??
        null) as WorkspaceId | null;
      if (!workspaceId) {
        return memoryErrorResponse('unavailable', 'Workspace runtime is unavailable.');
      }
      if (runtime && runtime.workspaceId !== workspaceId) {
        return memoryErrorResponse('unavailable', 'Workspace runtime is switching.');
      }

      const targetRepo = 'memoryId' in payload ? (reposById.get(payload.memoryId) ?? null) : null;
      const targetsCloud =
        payload.action === 'cloudStatus' ||
        (payload.action === 'createRepo' && payload.storageKind === 'cloud') ||
        (payload.action === 'migrateStorage' && payload.targetKind === 'cloud') ||
        (targetRepo !== null && isCloudMemoryRepo(targetRepo));
      const wantsDirectSearchAll =
        Boolean(cloudMemoryPort) && payload.action === 'searchAll' && machineId === null;

      let admission: CloudMemoryAdmissionStatus | null = null;
      if (targetsCloud || wantsDirectSearchAll) {
        admission = checkLiveCloudAdmission(workspaceId);
        if (targetsCloud && admission !== 'allowed') {
          return memoryErrorResponse(
            admission === 'blocked_e2ee' || admission === 'blocked_local'
              ? 'access_denied'
              : 'unavailable',
            admission === 'blocked_e2ee'
              ? 'Cloud memory is unavailable in end-to-end encrypted workspaces.'
              : admission === 'blocked_local'
                ? 'Cloud memory is unavailable in local-only builds.'
                : 'Workspace security mode is still being verified. Please try again.'
          );
        }
      }

      const fullRequest = { ...payload, workspaceId } as MachineMemoryRepoRequest;
      if (
        cloudMemoryPort &&
        admission === 'allowed' &&
        isDirectCloudAction(fullRequest) &&
        (fullRequest.action === 'cloudStatus' ||
          wantsDirectSearchAll ||
          (targetRepo !== null && isCloudMemoryRepo(targetRepo)))
      ) {
        return await executeMemoryContentAction(fullRequest, {
          requesterUserId: currentUserId ?? '',
          getCloudStatus: (sig) => cloudMemoryPort.getStatus(workspaceId, sig),
          getRepoDoc: (id) => reposById.get(id) ?? null,
          listAccessibleRepos: () => accessibleCloudRepos,
          resolveBackend: (repo) =>
            isCloudMemoryRepo(repo)
              ? cloudMemoryPort.openRepo(toCloudMemoryRepoRef(workspaceId, repo))
              : null,
        });
      }

      if (!runtime || !machineId) {
        return memoryErrorResponse(
          'unavailable',
          'No online machine is available for this memory repository.'
        );
      }
      return await runtime.requestMemoryRepo(machineId, fullRequest);
    },
    [
      accessibleCloudRepos,
      checkLiveCloudAdmission,
      cloudMemoryPort,
      currentUserId,
      currentWorkspaceId,
      reposById,
      runtime,
    ]
  );

  return useMemo(
    () => ({
      canUseDirectCloud,
      cloudAdmission,
      request,
      getCloudStatus: (machineId: MachineId | null) =>
        request(machineId, { action: 'cloudStatus' }),
      createRepo: (machineId: MachineId, input: ActionInput<'createRepo'>) =>
        request(machineId, { action: 'createRepo', ...input }),
      updateRepo: (machineId: MachineId, input: ActionInput<'updateRepo'>) =>
        request(machineId, { action: 'updateRepo', ...input }),
      migrateStorage: (machineId: MachineId, input: ActionInput<'migrateStorage'>) =>
        request(machineId, { action: 'migrateStorage', ...input }),
      listFiles: (machineId: MachineId | null, input: ActionInput<'listFiles'>) =>
        request(machineId, { action: 'listFiles', ...input }),
      readFile: (machineId: MachineId | null, input: ActionInput<'readFile'>) =>
        request(machineId, { action: 'readFile', ...input }),
      writeFile: (machineId: MachineId | null, input: ActionInput<'writeFile'>) =>
        request(machineId, { action: 'writeFile', ...input }),
      moveFile: (machineId: MachineId | null, input: ActionInput<'moveFile'>) =>
        request(machineId, { action: 'moveFile', ...input }),
      deleteFile: (machineId: MachineId | null, input: ActionInput<'deleteFile'>) =>
        request(machineId, { action: 'deleteFile', ...input }),
      search: (machineId: MachineId | null, input: ActionInput<'search'>) =>
        request(machineId, { action: 'search', ...input }),
      searchAll: (machineId: MachineId | null, input: ActionInput<'searchAll'>) =>
        request(machineId, { action: 'searchAll', ...input }),
      getRepoInfo: (machineId: MachineId, input: ActionInput<'getRepoInfo'>) =>
        request(machineId, { action: 'getRepoInfo', ...input }),
      listHistory: (machineId: MachineId | null, input: ActionInput<'listHistory'>) =>
        request(machineId, { action: 'listHistory', ...input }),
      revertCommit: (machineId: MachineId | null, input: ActionInput<'revertCommit'>) =>
        request(machineId, { action: 'revertCommit', ...input }),
      deleteRepo: (machineId: MachineId, input: ActionInput<'deleteRepo'>) =>
        request(machineId, { action: 'deleteRepo', ...input }),
    }),
    [canUseDirectCloud, cloudAdmission, request]
  );
}
