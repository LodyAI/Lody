import { resolveMemoryRepoScope } from '@lody/cloud-api';
import type { CloudMemoryStoragePort, PlatformProvider } from '@lody/platform';
import { PlatformContext } from '@lody/platform/react';
import {
  DEFAULT_MEMORY_INDEX_CONTENT,
  LODY_MEMORY_PROVIDER_ID,
  MEMORY_FILE_MAX_BYTES,
  MEMORY_INDEX_FILE,
  MEMORY_REPO_COMMIT_ID_PATTERN,
  MemoryRepoErrorCodeSchema,
  buildDefaultSoulMarkdown,
  isLodyMemoryBinding,
  isMemoryRepoAccessibleToUser,
  normalizeMemoryRepoDoc,
  validateMemoryPrefix,
  validateMemoryRelativePath,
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
import { useWorkspaceCatalog } from '@/hooks/use-workspace-catalog';
import { useWorkspaceLocalAccountId } from '@/lib/e2ee-account';
import {
  resolveLegacyWorkspaceQueryStatus,
  type LegacyWorkspaceQueryStatus,
} from '@/lib/legacy-workspace-admission';
import { useWorkspaceRouteTargetSlug } from '@/providers/workspace-route-target';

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

const VALID_ERROR_CODES = new Set<string>(MemoryRepoErrorCodeSchema.options);
const UTF8_ENCODER = new TextEncoder();

const errorResponse = (
  errorCode: NonNullable<MachineMemoryRepoResponse['errorCode']>,
  error: string,
  revision?: number
): MachineMemoryRepoResponse => ({
  type: 'machine/memory-repo',
  ok: false,
  errorCode,
  error,
  ...(revision !== undefined ? { revision } : {}),
});

const unavailableResponse = (error: string): MachineMemoryRepoResponse =>
  errorResponse('unavailable', error);

function normalizeCloudMemoryError(error: unknown): MachineMemoryRepoResponse {
  if (error && typeof error === 'object') {
    const record = error as {
      code?: unknown;
      currentRevision?: unknown;
      revision?: unknown;
      message?: unknown;
    };
    const revision =
      typeof record.currentRevision === 'number' && Number.isInteger(record.currentRevision)
        ? record.currentRevision
        : typeof record.revision === 'number' && Number.isInteger(record.revision)
          ? record.revision
          : undefined;
    const message =
      typeof record.message === 'string' && record.message
        ? record.message
        : 'Cloud memory request failed.';
    if (typeof record.code === 'string' && VALID_ERROR_CODES.has(record.code)) {
      return errorResponse(
        record.code as NonNullable<MachineMemoryRepoResponse['errorCode']>,
        message,
        revision
      );
    }
    return unavailableResponse(message);
  }
  return unavailableResponse(
    error instanceof Error ? error.message : 'Cloud memory request failed.'
  );
}

/**
 * Evaluates whether hosted plaintext Cloud Memory operations are admitted for `workspaceId`.
 *
 * Reuses the authoritative `resolveLegacyWorkspaceQueryStatus` verdict so confirmed E2EE
 * workspaces (`blocked`) and unverified/unknown modes (`pending`) fail closed across
 * status probes, creation, migration, and direct cloud reads/writes.
 */
export function resolveCloudMemoryAdmissionStatus(input: {
  readonly workspaceId: string | null | undefined;
  readonly platform: PlatformProvider | null;
  readonly mode: WorkspaceContentMode | null;
  readonly runtime: WorkspaceRuntime | null;
  readonly accountId: string | null;
  readonly currentWorkspaceId: string | null;
  readonly routeSlug: string | null;
}): LegacyWorkspaceQueryStatus {
  const { workspaceId, platform, mode, runtime, accountId, currentWorkspaceId, routeSlug } = input;
  if (platform) {
    if (platform.kind === 'local') return 'blocked';
    return resolveLegacyWorkspaceQueryStatus({
      workspaceId,
      platformKind: platform.kind,
      mode,
      runtime,
      accountId,
      currentWorkspaceId,
      routeSlug,
      workspacesState: platform.workspaces.state.get(),
    });
  }
  if (!workspaceId) return 'pending';
  if (
    (mode?.workspaceId === workspaceId &&
      mode.descriptor &&
      'contentMode' in mode.descriptor &&
      mode.descriptor.contentMode === 'e2ee') ||
    (runtime?.workspaceId === workspaceId && runtime.contentMode === 'e2ee')
  ) {
    return 'blocked';
  }
  if (!mode || !mode.descriptor || mode.workspaceId !== workspaceId) {
    return 'pending';
  }
  const descriptor = mode.descriptor;
  return ('contentMode' in descriptor &&
    descriptor.contentMode === 'plaintext' &&
    descriptor.contentModeVersion === 1) ||
    ('admission' in descriptor && descriptor.admission === 'legacy-unclassified')
    ? 'allowed'
    : 'pending';
}

/** Reactive Cloud Memory admission verdict for the active workspace (`allowed` | `pending` | `blocked`). */
export function useCloudMemoryAdmissionStatus(
  workspaceId?: string | null
): LegacyWorkspaceQueryStatus {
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
  const { memoryRepos: allRepos, loaded, synced } = useWorkspaceCatalog();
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
  const repo = response.repo ? normalizeMemoryRepoDoc(response.repo) : null;
  if (!response.ok || !repo) {
    throw new Error(response.error || 'Could not create memory repository.');
  }
  return {
    binding: { providerId: LODY_MEMORY_PROVIDER_ID, memoryId: repo.id },
    repo,
  };
}

async function executeDirectCloudAction(
  cloudMemory: CloudMemoryStoragePort,
  workspaceId: WorkspaceId,
  payload: MemoryRepoActionPayload,
  targetRepo: MemoryRepoDoc | null,
  accessibleCloudRepos: readonly MemoryRepoDoc[]
): Promise<MachineMemoryRepoResponse | null> {
  const openCloudRepo = (repo: MemoryRepoDoc) =>
    cloudMemory.openRepo({
      workspaceId,
      memoryId: repo.id,
      ownerUserId: repo.ownerUserId,
      scope: resolveMemoryRepoScope(repo),
    });

  try {
    switch (payload.action) {
      case 'cloudStatus':
        return {
          type: 'machine/memory-repo',
          ok: true,
          cloudStatus: await cloudMemory.getStatus(workspaceId),
        };
      case 'listFiles': {
        if (!targetRepo)
          return errorResponse('not_found', `Memory repository not found: ${payload.memoryId}`);
        const prefix = validateMemoryPrefix(payload.prefix);
        if (!prefix.ok) return errorResponse('invalid_path', prefix.error);
        const backend = openCloudRepo(targetRepo);
        const entries = await backend.list(prefix.prefix || undefined);
        return { type: 'machine/memory-repo', ok: true, entries: [...entries] };
      }
      case 'readFile': {
        if (!targetRepo)
          return errorResponse('not_found', `Memory repository not found: ${payload.memoryId}`);
        const validated = validateMemoryRelativePath(payload.path);
        if (!validated.ok) return errorResponse('invalid_path', validated.error);
        const backend = openCloudRepo(targetRepo);
        const file = await backend.read(validated.path);
        return { type: 'machine/memory-repo', ok: true, file };
      }
      case 'writeFile': {
        if (!targetRepo)
          return errorResponse('not_found', `Memory repository not found: ${payload.memoryId}`);
        const validated = validateMemoryRelativePath(payload.path);
        if (!validated.ok) return errorResponse('invalid_path', validated.error);
        if (UTF8_ENCODER.encode(payload.content).byteLength > MEMORY_FILE_MAX_BYTES) {
          return errorResponse(
            'payload_too_large',
            `Memory file ${validated.path} exceeds ${MEMORY_FILE_MAX_BYTES} bytes`
          );
        }
        const backend = openCloudRepo(targetRepo);
        const writeResult = await backend.write(validated.path, payload.content, {
          ...(payload.mode !== undefined ? { mode: payload.mode } : {}),
          ...(payload.expectedRevision !== undefined
            ? { expectedRevision: payload.expectedRevision }
            : {}),
          ...(payload.tags !== undefined ? { tags: payload.tags } : {}),
          ...(payload.description !== undefined ? { description: payload.description } : {}),
        });
        return { type: 'machine/memory-repo', ok: true, writeResult };
      }
      case 'moveFile': {
        if (!targetRepo)
          return errorResponse('not_found', `Memory repository not found: ${payload.memoryId}`);
        const from = validateMemoryRelativePath(payload.fromPath);
        if (!from.ok) return errorResponse('invalid_path', from.error);
        const to = validateMemoryRelativePath(payload.toPath);
        if (!to.ok) return errorResponse('invalid_path', to.error);
        if (from.path === MEMORY_INDEX_FILE) {
          return errorResponse('invalid_path', 'MEMORY.md cannot be moved');
        }
        if (from.path === to.path) {
          return errorResponse('invalid_path', 'Source and destination paths must differ');
        }
        const backend = openCloudRepo(targetRepo);
        const writeResult = await backend.move(from.path, to.path, {
          ...(payload.overwrite !== undefined ? { overwrite: payload.overwrite } : {}),
          ...(payload.expectedRevision !== undefined
            ? { expectedRevision: payload.expectedRevision }
            : {}),
        });
        return { type: 'machine/memory-repo', ok: true, writeResult };
      }
      case 'deleteFile': {
        if (!targetRepo)
          return errorResponse('not_found', `Memory repository not found: ${payload.memoryId}`);
        const validated = validateMemoryRelativePath(payload.path);
        if (!validated.ok) return errorResponse('invalid_path', validated.error);
        if (validated.path === MEMORY_INDEX_FILE) {
          return errorResponse('invalid_path', 'MEMORY.md cannot be deleted');
        }
        const backend = openCloudRepo(targetRepo);
        const { deleted } = await backend.delete(validated.path, {
          ...(payload.expectedRevision !== undefined
            ? { expectedRevision: payload.expectedRevision }
            : {}),
        });
        return { type: 'machine/memory-repo', ok: true, deleted };
      }
      case 'search': {
        if (!targetRepo)
          return errorResponse('not_found', `Memory repository not found: ${payload.memoryId}`);
        const prefix = validateMemoryPrefix(payload.prefix);
        if (!prefix.ok) return errorResponse('invalid_path', prefix.error);
        const backend = openCloudRepo(targetRepo);
        const hits = await backend.search({
          query: payload.query,
          ...(prefix.prefix ? { prefix: prefix.prefix } : {}),
          ...(payload.limit !== undefined ? { limit: payload.limit } : {}),
        });
        return { type: 'machine/memory-repo', ok: true, hits: [...hits] };
      }
      case 'searchAll': {
        const query = payload.query.trim();
        if (!query) return { type: 'machine/memory-repo', ok: true, hits: [] };
        const limit = Math.min(100, Math.max(1, Math.floor(payload.limit ?? 30)));
        const hits: NonNullable<MachineMemoryRepoResponse['hits']> = [];
        for (const repo of accessibleCloudRepos) {
          try {
            const backend = openCloudRepo(repo);
            const repoHits = await backend.search({ query, limit });
            for (const hit of repoHits) {
              hits.push({ ...hit, memoryId: repo.id });
            }
          } catch {
            // Skip unreachable repositories during cross-repository search.
          }
        }
        hits.sort(
          (left, right) =>
            (right.score ?? 0) - (left.score ?? 0) ||
            (left.memoryId ?? '').localeCompare(right.memoryId ?? '') ||
            left.path.localeCompare(right.path) ||
            (left.line ?? 0) - (right.line ?? 0)
        );
        return { type: 'machine/memory-repo', ok: true, hits: hits.slice(0, limit) };
      }
      case 'listHistory': {
        if (!targetRepo)
          return errorResponse('not_found', `Memory repository not found: ${payload.memoryId}`);
        const relPath =
          payload.path !== undefined ? validateMemoryRelativePath(payload.path) : null;
        if (relPath && !relPath.ok) return errorResponse('invalid_path', relPath.error);
        const backend = openCloudRepo(targetRepo);
        if (typeof backend.listHistory !== 'function') {
          return { type: 'machine/memory-repo', ok: true, commits: [] };
        }
        const commits = await backend.listHistory({
          ...(relPath ? { path: relPath.path } : {}),
          ...(payload.limit !== undefined ? { limit: payload.limit } : {}),
        });
        return { type: 'machine/memory-repo', ok: true, commits: [...commits] };
      }
      case 'revertCommit': {
        if (!targetRepo)
          return errorResponse('not_found', `Memory repository not found: ${payload.memoryId}`);
        if (!MEMORY_REPO_COMMIT_ID_PATTERN.test(payload.sha)) {
          return errorResponse('invalid_path', `Invalid commit identifier: ${payload.sha}`);
        }
        const relPath =
          payload.path !== undefined ? validateMemoryRelativePath(payload.path) : null;
        if (relPath && !relPath.ok) return errorResponse('invalid_path', relPath.error);
        const backend = openCloudRepo(targetRepo);
        if (typeof backend.revertCommit !== 'function') {
          return unavailableResponse('Snapshot restore is not supported by this cloud backend.');
        }
        const { restoredFiles } = await backend.revertCommit(payload.sha, {
          ...(relPath ? { path: relPath.path } : {}),
        });
        return { type: 'machine/memory-repo', ok: true, restoredFiles };
      }
      default:
        return null;
    }
  } catch (error) {
    return normalizeCloudMemoryError(error);
  }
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
  const { memoryRepos: allRepos } = useWorkspaceCatalog();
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
      (repo) => repo.storage.kind === 'cloud' && isMemoryRepoAccessibleToUser(repo, userId)
    );
  }, [allRepos, currentUserId]);

  const canUseDirectCloud = Boolean(cloudMemoryPort && cloudAdmission === 'allowed');

  const checkLiveCloudAdmission = useCallback(
    (workspaceId: WorkspaceId): LegacyWorkspaceQueryStatus =>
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
        return unavailableResponse('Workspace runtime is unavailable.');
      }
      if (runtime && runtime.workspaceId !== workspaceId) {
        return unavailableResponse('Workspace runtime is switching.');
      }

      const targetRepo = 'memoryId' in payload ? (reposById.get(payload.memoryId) ?? null) : null;
      const targetsCloud =
        payload.action === 'cloudStatus' ||
        (payload.action === 'createRepo' && payload.storageKind === 'cloud') ||
        (payload.action === 'migrateStorage' && payload.targetKind === 'cloud') ||
        targetRepo?.storage.kind === 'cloud';

      if (targetsCloud) {
        const admission = checkLiveCloudAdmission(workspaceId);
        if (admission !== 'allowed') {
          return errorResponse(
            admission === 'blocked' ? 'access_denied' : 'unavailable',
            admission === 'blocked'
              ? 'Cloud memory is unavailable in end-to-end encrypted workspaces.'
              : 'Workspace security mode is still being verified. Please try again.'
          );
        }
      }

      const canRouteDirect =
        Boolean(cloudMemoryPort) &&
        checkLiveCloudAdmission(workspaceId) === 'allowed' &&
        (payload.action === 'cloudStatus' ||
          (payload.action === 'searchAll' && machineId === null) ||
          targetRepo?.storage.kind === 'cloud');

      if (canRouteDirect && cloudMemoryPort) {
        const directResult = await executeDirectCloudAction(
          cloudMemoryPort,
          workspaceId,
          payload,
          targetRepo,
          accessibleCloudRepos
        );
        if (directResult !== null) {
          return directResult;
        }
      }

      if (!runtime || !machineId) {
        return unavailableResponse('No online machine is available for this memory repository.');
      }
      return await runtime.requestMemoryRepo(machineId, {
        ...payload,
        workspaceId,
      } as MachineMemoryRepoRequest);
    },
    [
      accessibleCloudRepos,
      checkLiveCloudAdmission,
      cloudMemoryPort,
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
