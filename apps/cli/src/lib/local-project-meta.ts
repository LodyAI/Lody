import { writePluginAnnotation } from '@lody/shared/plugins/annotations';
import {
  deleteMachineFlockRowFromFlock,
  getMachineFlockDocId,
  getMachineFlockLocalProjects,
  getMachineRoomId,
  getServerNow,
  isDefaultGitHubRemoteRepo,
  machineFlockKeys,
  readMachineFlockRowsFromFlock,
  type LocalProjectGitSummary,
  type LocalProjectId,
  type LocalProjectMeta,
  type MachineDeleteLocalProjectCommand,
  type MachineId,
  type RemoteRepoRef,
  type SessionMeta,
  type WorkspaceId,
  type WorkspaceProject,
  writeMachineFlockRowToFlock,
} from '@lody/shared';
import type { MachineLegacyMetaFields } from '@lody/shared';
import type { LoroRepo } from 'loro-repo';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { localProjectsLegacy } from '@lody/shared/node/local-project';

import { getDefaultGitHostService } from './git-hosts';
import { readTimeoutEnv, withTimeout } from './loro/timeout-utils';

export type MachineFlockSyncScheduler = {
  markMachineFlockDocDirty: (machineId: MachineId, options?: { reason?: string }) => void;
};

// Path reconciliation and history providers rewrite the same Flock project row.
// Serialize their read-modify-write cycles so one cannot drop the other's fields.
const machineCatalogWriteChains = new Map<string, Promise<unknown>>();

export async function withMachineCatalogWriteLock<T>(
  machineRoomId: string,
  fn: () => Promise<T>
): Promise<T> {
  const previous = machineCatalogWriteChains.get(machineRoomId);
  const current = (async () => {
    if (previous) await previous.catch(() => undefined);
    return fn();
  })();
  machineCatalogWriteChains.set(machineRoomId, current);
  try {
    return await current;
  } finally {
    if (machineCatalogWriteChains.get(machineRoomId) === current) {
      machineCatalogWriteChains.delete(machineRoomId);
    }
  }
}

function canonicalLocalProjectRootPath(rootPath: string): string {
  try {
    const resolved = realpathSync.native(rootPath);
    return statSync(resolved).isDirectory()
      ? localProjectsLegacy.normalizeLocalProjectRootPath(resolved)
      : rootPath;
  } catch {
    return rootPath;
  }
}

export function shouldApplyMachineDeleteLocalProjectCommand(
  project: Pick<LocalProjectMeta, 'createdAtMs'>,
  command: Pick<MachineDeleteLocalProjectCommand, 'requestedAt'>
): boolean {
  return project.createdAtMs <= command.requestedAt;
}

export function isSessionInLocalProjectRemovalScope(
  session: Pick<SessionMeta, 'machineId' | 'project'>,
  target: { machineId: MachineId; localProjectId: LocalProjectId }
): boolean {
  return (
    session.machineId === target.machineId &&
    session.project?.kind === 'local' &&
    session.project.localProjectId === target.localProjectId
  );
}

function readLegacyMachineLocalProjects(
  machineMeta: MachineLegacyMetaFields | undefined
): Record<LocalProjectId, LocalProjectMeta> {
  const localProjects = machineMeta?.localProjects;
  if (!localProjects || typeof localProjects !== 'object') {
    return {};
  }
  return localProjects;
}

export async function readMachineLocalProjects(
  repo: LoroRepo,
  workspaceId: WorkspaceId,
  machineId: MachineId
): Promise<Record<LocalProjectId, LocalProjectMeta>> {
  const machineRoomId = getMachineRoomId(machineId);
  const [machineMetaDoc, flockHandle] = await Promise.all([
    repo.getDocMeta(machineRoomId),
    repo.openFlockDoc(getMachineFlockDocId(workspaceId, machineId)),
  ]);
  const legacyLocalProjects = readLegacyMachineLocalProjects(
    machineMetaDoc?.meta as MachineLegacyMetaFields | undefined
  );
  const flockLocalProjects = getMachineFlockLocalProjects(
    readMachineFlockRowsFromFlock(flockHandle.flock, { families: ['localProject'] })
  );
  return {
    ...legacyLocalProjects,
    ...flockLocalProjects,
  };
}

export async function upsertMachineLocalProject(
  repo: LoroRepo,
  workspaceId: WorkspaceId,
  machineId: MachineId,
  project: LocalProjectMeta,
  nowMs = getServerNow(),
  options: {
    sync?: MachineFlockSyncScheduler;
    reason?: string;
    refreshGitHubRemote?: boolean;
    observedGitSummary?: LocalProjectGitSummary;
    standaloneVisible?: boolean;
    /** A name the user gave. Without it a registered project keeps the one it has. */
    name?: string;
  } = {}
): Promise<{ name: string }> {
  const handle = await repo.openFlockDoc(getMachineFlockDocId(workspaceId, machineId));
  const rootPath = canonicalLocalProjectRootPath(project.rootPath);
  let observedSummary: LocalProjectGitSummary | null | undefined = options.observedGitSummary;
  if (observedSummary === undefined && options.refreshGitHubRemote) {
    if (existsSync(rootPath)) {
      try {
        observedSummary = await localProjectsLegacy.getLocalProjectGitSummaryAtRootPath(rootPath, {
          gitHostInstances: getDefaultGitHostService().listDescriptors(),
        });
      } catch {
        observedSummary = null;
      }
    } else {
      observedSummary = null;
    }
  }
  const current = getMachineFlockLocalProjects(
    readMachineFlockRowsFromFlock(handle.flock, { families: ['localProject'] })
  )[project.id];
  const githubRepoFullName =
    observedSummary !== undefined
      ? observedSummary?.git
        ? (observedSummary.githubRepoFullName ?? undefined)
        : undefined
      : current
        ? current.githubRepoFullName
        : project.githubRepoFullName;
  const remoteRepo =
    observedSummary !== undefined
      ? observedSummary?.git
        ? (observedSummary.remoteRepo ?? undefined)
        : undefined
      : current
        ? current.remoteRepo
        : project.remoteRepo;
  const git =
    observedSummary !== undefined
      ? observedSummary === null
        ? undefined
        : observedSummary.git
      : (current?.git ?? project.git);
  const defaultBranch =
    observedSummary !== undefined
      ? observedSummary?.git
        ? observedSummary.defaultBranch
        : undefined
      : current && 'defaultBranch' in current
        ? current.defaultBranch
        : project.defaultBranch;
  const currentBranch =
    observedSummary !== undefined
      ? observedSummary?.git
        ? observedSummary.currentBranch
        : undefined
      : current && 'currentBranch' in current
        ? current.currentBranch
        : project.currentBranch;
  const canonicalProject: LocalProjectMeta = {
    ...project,
    annotations: current?.annotations ?? project.annotations,
    // The Git probe above can take seconds; a rename made meanwhile must survive it.
    name: options.name ?? current?.name ?? project.name,
    rootPath,
    standaloneVisible:
      options.standaloneVisible ?? current?.standaloneVisible ?? project.standaloneVisible,
    githubRepoFullName,
    remoteRepo,
    git,
    defaultBranch,
    currentBranch,
  };
  if (canonicalProject.githubRepoFullName === undefined) delete canonicalProject.githubRepoFullName;
  if (canonicalProject.remoteRepo === undefined) delete canonicalProject.remoteRepo;
  if (canonicalProject.git === undefined) delete canonicalProject.git;
  if (canonicalProject.defaultBranch === undefined) delete canonicalProject.defaultBranch;
  if (canonicalProject.currentBranch === undefined) delete canonicalProject.currentBranch;
  const changed = writeMachineFlockRowToFlock(
    handle.flock,
    {
      key: machineFlockKeys.localProject(project.id),
      value: canonicalProject,
    },
    nowMs
  );
  if (!changed) {
    return { name: canonicalProject.name };
  }
  await repo.flush();
  if (options.sync) {
    options.sync.markMachineFlockDocDirty(machineId, {
      reason: options.reason ?? 'local-project-upsert',
    });
  } else {
    await handle.syncOnce().catch(() => undefined);
  }
  return { name: canonicalProject.name };
}

/**
 * Renames a registered project; `null` when it is not registered. Reads and writes
 * the row without an await between them, so it needs no catalog write lock and never
 * waits behind startup Git probes.
 */
export async function renameMachineLocalProject(
  repo: LoroRepo,
  workspaceId: WorkspaceId,
  machineId: MachineId,
  localProjectId: LocalProjectId,
  name: string,
  sync: MachineFlockSyncScheduler
): Promise<LocalProjectMeta | null> {
  const legacy = (await readMachineLocalProjects(repo, workspaceId, machineId))[localProjectId];
  const handle = await repo.openFlockDoc(getMachineFlockDocId(workspaceId, machineId));
  const project =
    getMachineFlockLocalProjects(
      readMachineFlockRowsFromFlock(handle.flock, { families: ['localProject'] })
    )[localProjectId] ?? legacy;
  if (!project) return null;
  const renamed: LocalProjectMeta = { ...project, name };
  const changed = writeMachineFlockRowToFlock(
    handle.flock,
    { key: machineFlockKeys.localProject(localProjectId), value: renamed },
    getServerNow()
  );
  if (changed) {
    await repo.flush();
    sync.markMachineFlockDocDirty(machineId, { reason: 'local-project-rename' });
  }
  return renamed;
}

/** Startup-only reconciliation of canonical paths and daemon-observed GitHub remotes. */
export async function reconcileMachineLocalProjectRootPaths(
  repo: LoroRepo,
  workspaceId: WorkspaceId,
  machineId: MachineId,
  sync: MachineFlockSyncScheduler,
  signal?: AbortSignal,
  options: { verifyProjectIdentity?: boolean } = {}
): Promise<void> {
  await withMachineCatalogWriteLock(getMachineRoomId(machineId), async () => {
    const projects = await readMachineLocalProjects(repo, workspaceId, machineId);
    for (const project of Object.values(projects)) {
      if (signal?.aborted) return;
      const canonicalRootPath = canonicalLocalProjectRootPath(project.rootPath);
      if (options.verifyProjectIdentity) {
        try {
          if (localProjectsLegacy.createLocalProjectId(canonicalRootPath) !== project.id) {
            continue;
          }
        } catch {
          continue;
        }
      }
      await upsertMachineLocalProject(
        repo,
        workspaceId,
        machineId,
        {
          ...project,
          rootPath: canonicalRootPath,
        },
        undefined,
        { sync, reason: 'local-project-path-reconcile', refreshGitHubRemote: true }
      );
    }
  });
}

export async function reconcileMissingLocalProjectGitSummaries(
  repo: LoroRepo,
  workspaceId: WorkspaceId,
  machineId: MachineId,
  sync: MachineFlockSyncScheduler,
  options: { verifyProjectIdentity?: boolean; signal?: AbortSignal } = {}
): Promise<void> {
  await withMachineCatalogWriteLock(getMachineRoomId(machineId), async () => {
    const projects = await readMachineLocalProjects(repo, workspaceId, machineId);
    for (const project of Object.values(projects)) {
      if (options.signal?.aborted) return;
      if (typeof project.git === 'boolean') continue;
      const canonicalRootPath = canonicalLocalProjectRootPath(project.rootPath);
      if (!existsSync(canonicalRootPath)) continue;
      if (options.verifyProjectIdentity) {
        try {
          if (localProjectsLegacy.createLocalProjectId(canonicalRootPath) !== project.id) {
            continue;
          }
        } catch {
          continue;
        }
      }
      await upsertMachineLocalProject(
        repo,
        workspaceId,
        machineId,
        {
          ...project,
          rootPath: canonicalRootPath,
        },
        undefined,
        { sync, reason: 'local-project-git-summary', refreshGitHubRemote: true }
      );
    }
  });
}

export async function updateMachineLocalProjectGitSummaryFields(
  repo: LoroRepo,
  workspaceId: WorkspaceId,
  machineId: MachineId,
  localProjectId: LocalProjectId,
  patch: {
    git: boolean;
    defaultBranch?: string | null;
    currentBranch?: string | null;
    githubRepoFullName?: string | null;
    remoteRepo?: RemoteRepoRef | null;
  },
  sync: MachineFlockSyncScheduler
): Promise<void> {
  await withMachineCatalogWriteLock(getMachineRoomId(machineId), async () => {
    const handle = await repo.openFlockDoc(getMachineFlockDocId(workspaceId, machineId));
    const current = getMachineFlockLocalProjects(
      readMachineFlockRowsFromFlock(handle.flock, { families: ['localProject'] })
    )[localProjectId];
    if (!current) return;
    const next: LocalProjectMeta = {
      ...current,
      git: patch.git,
    };
    if (!patch.git) {
      delete next.defaultBranch;
      delete next.currentBranch;
      delete next.githubRepoFullName;
      delete next.remoteRepo;
    } else {
      if (patch.defaultBranch !== undefined) next.defaultBranch = patch.defaultBranch;
      if (patch.currentBranch !== undefined) next.currentBranch = patch.currentBranch;
      if (patch.githubRepoFullName !== undefined) {
        if (patch.githubRepoFullName) next.githubRepoFullName = patch.githubRepoFullName;
        else delete next.githubRepoFullName;
      }
      if (patch.remoteRepo !== undefined) {
        if (patch.remoteRepo) next.remoteRepo = patch.remoteRepo;
        else delete next.remoteRepo;
      }
    }
    const changed = writeMachineFlockRowToFlock(
      handle.flock,
      {
        key: machineFlockKeys.localProject(localProjectId),
        value: next,
      },
      getServerNow()
    );
    if (!changed) return;
    await repo.flush();
    sync.markMachineFlockDocDirty(machineId, { reason: 'local-project-git-summary-refresh' });
  });
}

export async function removeMachineLocalProject(
  repo: LoroRepo,
  workspaceId: WorkspaceId,
  machineId: MachineId,
  localProjectId: LocalProjectId,
  nowMs = getServerNow(),
  options: { sync?: MachineFlockSyncScheduler; reason?: string } = {}
): Promise<void> {
  const handle = await repo.openFlockDoc(getMachineFlockDocId(workspaceId, machineId));
  const changed = deleteMachineFlockRowFromFlock(
    handle.flock,
    machineFlockKeys.localProject(localProjectId),
    nowMs
  );
  if (changed) {
    await repo.flush();
    if (options.sync) {
      options.sync.markMachineFlockDocDirty(machineId, {
        reason: options.reason ?? 'local-project-remove',
      });
    } else {
      await handle.syncOnce().catch(() => undefined);
    }
  }

  const machineRoomId = getMachineRoomId(machineId);
  const current = await repo.getDocMeta(machineRoomId);
  const legacyLocalProjects = readLegacyMachineLocalProjects(
    current?.meta as MachineLegacyMetaFields | undefined
  );
  if (!(localProjectId in legacyLocalProjects)) {
    return;
  }
  await repo.upsertDocMeta(machineRoomId, {
    localProjects: undefined,
  } as Parameters<LoroRepo['upsertDocMeta']>[1]);
}

export async function resolveWorkspaceLocalProjectRootPath(
  repo: LoroRepo,
  workspaceId: WorkspaceId,
  machineId: MachineId,
  localProjectId: LocalProjectId
): Promise<string | null> {
  const localProject = await resolveWorkspaceLocalProject(
    repo,
    workspaceId,
    machineId,
    localProjectId
  );
  const rootPath = localProject?.rootPath;
  if (typeof rootPath !== 'string') {
    return null;
  }
  const trimmed = rootPath.trim();
  return trimmed || null;
}

export async function resolveWorkspaceLocalProject(
  repo: LoroRepo,
  workspaceId: WorkspaceId,
  machineId: MachineId,
  localProjectId: LocalProjectId
): Promise<LocalProjectMeta | null> {
  const localProjects = await readMachineLocalProjects(repo, workspaceId, machineId);
  return localProjects[localProjectId] ?? null;
}

export type ResolveLocalProjectRootPathRetryOptions = {
  /**
   * Machine Flock pull, awaited (bounded by `syncTimeoutMs`) after each miss so
   * a row that only exists remotely (e.g. a session dispatch that lands before
   * the first Flock sync after a cold start) can arrive. Rejections and
   * timeouts are swallowed — the next read is the verdict.
   *
   * Note this is not state-free: the coordinator's `syncNow` dedupes onto any
   * in-flight sync, and a failed attempt marks the coordinator dirty and arms
   * its own retry loop. For a machine that is a pure flock reader that dirty
   * flag is load-bearing — it is what keeps the room's rejoin loop alive.
   */
  requestSync?: () => Promise<unknown>;
  /**
   * Encrypted workspaces: any member can write a synced registry row, but this machine
   * derived each ID from the canonical root it registered. A row whose `rootPath` no
   * longer hashes to its ID is treated as missing, so a rewritten path cannot redirect
   * an authorized project to another directory.
   */
  verifyProjectIdentity?: boolean;
  /** Total reads including the first. Default: LODY_LOCAL_PROJECT_RESOLVE_MAX_ATTEMPTS or 4. */
  maxAttempts?: number;
  /** Wait between attempts. Default: LODY_LOCAL_PROJECT_RESOLVE_RETRY_DELAY_MS or 400. */
  retryDelayMs?: number;
  /**
   * Bound on each `requestSync` await. The coordinator dedupes onto an
   * in-flight sync with its own deadline, so each attempt is bounded here.
   * Default: LODY_LOCAL_PROJECT_RESOLVE_SYNC_TIMEOUT_MS or 10000.
   */
  syncTimeoutMs?: number;
  /** Injectable for tests; defaults to setTimeout. */
  sleep?: (ms: number) => Promise<void>;
  /** Called after each miss, before the sync wait (attempt is 1-based). */
  onRetry?: (attempt: number, maxAttempts: number) => void;
};

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

export async function resolveWorkspaceLocalProjectWithSyncOnMiss(
  repo: LoroRepo,
  workspaceId: WorkspaceId,
  machineId: MachineId,
  localProjectId: LocalProjectId,
  options: { requestSync?: () => Promise<boolean>; syncTimeoutMs?: number } = {}
): Promise<LocalProjectMeta | null> {
  const existing = await resolveWorkspaceLocalProject(repo, workspaceId, machineId, localProjectId);
  if (existing || !options.requestSync) return existing;
  const syncTimeoutMs =
    options.syncTimeoutMs ?? readTimeoutEnv('LODY_LOCAL_PROJECT_RESOLVE_SYNC_TIMEOUT_MS', 1_500);
  try {
    await withTimeout(
      options.requestSync(),
      syncTimeoutMs,
      `Timeout waiting for machine Flock sync (localProject=${localProjectId})`
    );
  } catch {
    // Project registration is local-first. A cloud pull can reveal an existing
    // row and avoid overwriting its display/history fields, but cloud
    // unavailability must not reject a brand-new local directory. The Machine
    // Flock coordinator owns background retry and eventual convergence.
  }
  return resolveWorkspaceLocalProject(repo, workspaceId, machineId, localProjectId);
}

/**
 * Per-attempt Machine Flock sync budget for root-path resolution. A miss fails
 * the turn's session init, so the three syncs between four reads give a row
 * that has not synced down yet about 30s in total.
 */
export const readLocalProjectRootResolveSyncTimeoutMs = (): number =>
  readTimeoutEnv('LODY_LOCAL_PROJECT_RESOLVE_SYNC_TIMEOUT_MS', 10_000);

/**
 * Session create/restore resolves a local project's workdir from the machine
 * Flock doc — synced CRDT state that a single point-in-time read can miss
 * transiently (cold start before the first remote sync, or a row written by a
 * previous process that has not synced down yet). Failing that read kills the
 * user's turn with a durable "session init failed" notice even though the
 * project exists, so miss paths retry briefly instead of giving up at once.
 * The happy path (row already local) still costs exactly one read.
 */
export async function resolveWorkspaceLocalProjectRootPathWithRetry(
  repo: LoroRepo,
  workspaceId: WorkspaceId,
  machineId: MachineId,
  localProjectId: LocalProjectId,
  options: ResolveLocalProjectRootPathRetryOptions = {}
): Promise<string | null> {
  const maxAttempts = Math.max(
    1,
    options.maxAttempts ?? readTimeoutEnv('LODY_LOCAL_PROJECT_RESOLVE_MAX_ATTEMPTS', 4)
  );
  const retryDelayMs =
    options.retryDelayMs ?? readTimeoutEnv('LODY_LOCAL_PROJECT_RESOLVE_RETRY_DELAY_MS', 400);
  const syncTimeoutMs = options.syncTimeoutMs ?? readLocalProjectRootResolveSyncTimeoutMs();
  const sleep = options.sleep ?? defaultSleep;

  for (let attempt = 1; ; attempt += 1) {
    const rootPath = await resolveWorkspaceLocalProjectRootPath(
      repo,
      workspaceId,
      machineId,
      localProjectId
    );
    if (rootPath !== null) {
      if (!options.verifyProjectIdentity) return rootPath;
      // Same native canonicalization as registration (`prepareProject`) and root
      // reconciliation, so on-disk case and symlinks hash identically on every host.
      try {
        return localProjectsLegacy.createLocalProjectId(rootPath) === localProjectId
          ? rootPath
          : null;
      } catch {
        return null;
      }
    }
    if (attempt >= maxAttempts) {
      return null;
    }
    options.onRetry?.(attempt, maxAttempts);
    if (options.requestSync) {
      // try/catch (not .catch) so a synchronously-throwing stub is also tolerated.
      try {
        await withTimeout(
          options.requestSync(),
          syncTimeoutMs,
          `Timeout waiting for machine Flock sync (localProject=${localProjectId})`
        );
      } catch {
        // Best-effort pull — the next read is the verdict.
      }
    }
    await sleep(retryDelayMs);
  }
}

/** Catalog members and existing group runs can both retain a local registration. */
export function isLocalProjectReferenced(
  project: LocalProjectMeta,
  machineId: MachineId,
  projects: readonly WorkspaceProject[],
  sessions: readonly SessionMeta[]
): boolean {
  const projectGitHubRepo =
    project.githubRepoFullName ??
    (project.remoteRepo && isDefaultGitHubRemoteRepo(project.remoteRepo)
      ? project.remoteRepo.repoPath
      : undefined);
  const matches = (source: WorkspaceProject['members'][number]['source']) =>
    source.kind === 'local'
      ? source.machineId === machineId && source.localProjectId === project.id
      : source.preferLocal === true &&
        !!projectGitHubRepo &&
        source.repoFullName.toLowerCase() === projectGitHubRepo.toLowerCase();
  return (
    projects.some((group) => group.members.some((member) => matches(member.source))) ||
    sessions.some(
      (session) =>
        session.machineId === machineId &&
        session.projectRun &&
        Object.values(session.projectRun.members).some((member) =>
          member.repositoryCheckout
            ? member.repositoryCheckout.kind === 'local' &&
              member.repositoryCheckout.machineId === machineId &&
              member.repositoryCheckout.localProjectId === project.id
            : matches(member.src)
        )
    )
  );
}

export async function updateMachineLocalProjectAnnotation(
  repo: LoroRepo,
  workspaceId: WorkspaceId,
  machineId: MachineId,
  localProjectId: LocalProjectId,
  pluginId: string,
  input: Parameters<typeof writePluginAnnotation>[2],
  check: () => void,
  sync: MachineFlockSyncScheduler
): Promise<void> {
  await withMachineCatalogWriteLock(getMachineRoomId(machineId), async () => {
    const handle = await repo.openFlockDoc(getMachineFlockDocId(workspaceId, machineId));
    const current = getMachineFlockLocalProjects(
      readMachineFlockRowsFromFlock(handle.flock, { families: ['localProject'] })
    )[localProjectId];
    if (!current) throw Error('Project unavailable');
    check();
    const changed = writeMachineFlockRowToFlock(handle.flock, {
      key: machineFlockKeys.localProject(localProjectId),
      value: {
        ...current,
        annotations: writePluginAnnotation(current.annotations, pluginId, input),
      },
    });
    if (!changed) return;
    await repo.flush();
    sync.markMachineFlockDocDirty(machineId, { reason: 'local-project-annotation' });
  });
}
