import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useAtomValue } from 'jotai';
import {
  KNOWN_SKILL_DIRS_VERSION,
  compareProjectSkillScope,
  getRegisteredGlobalSkillDirs,
  getRegisteredSkillDirs,
  getRegisteredSystemSkillDirs,
  getServerNow,
  getSkillScanCandidateDirs,
  githubFetchDefaultBranchHead,
  githubFetchProjectSkillsAtCommit,
  type AgentConfigMeta,
  type LocalProjectId,
  type MachineId,
  type ProjectSkillGroup,
  type WorkspaceId,
} from '@lody/shared';
import { getAllAgentConfigAtom, runtimeAtom, userAtom, type WorkspaceRuntime } from '@/atoms';
import { createLocalProjectSkillsTransport } from '@/lib/local-project-skills-provider';
import {
  getGitHubProjectSkillsCacheKey,
  getLocalProjectSkillsCacheKey,
  getMachineGlobalSkillsCacheKey,
  peekProjectSkillsCacheEntry,
  readProjectSkillsCacheEntry,
  writeProjectSkillsCacheEntry,
  type ProjectSkillsCacheEntry,
} from '@/lib/project-skills-cache';
import { withGitHubTokenRetry } from '@/lib/github-token';

export type ProjectSkillsSource =
  | {
      kind: 'local';
      workspaceId: string;
      machineId: string;
      localProjectId: string;
    }
  | {
      kind: 'github';
      workspaceId: string;
      repoFullName: string;
    }
  | {
      // Machine-global skills only (no project/repo) — for GitHub or plain-agent
      // chats that still run on a known machine.
      kind: 'global';
      workspaceId: string;
      machineId: string;
    };

export type ProjectSkillGroupRegistration = 'registered' | 'found';

export type ProjectSkillResolvedGroup = ProjectSkillGroup & {
  registration: ProjectSkillGroupRegistration;
};

export type ProjectSkillsStatus = 'idle' | 'loading' | 'ready' | 'refreshing' | 'error';

export type ProjectSkillsState = {
  status: ProjectSkillsStatus;
  groups: ProjectSkillResolvedGroup[];
  rawGroups: ProjectSkillGroup[];
  error?: string;
  stale: boolean;
  fetchedAt?: number;
  refresh: () => void;
};

type NormalizedProjectSkillsSource =
  | {
      kind: 'local';
      workspaceId: string;
      machineId: string;
      localProjectId: string;
    }
  | {
      kind: 'github';
      workspaceId: string;
      repoFullName: string;
    }
  | {
      kind: 'global';
      workspaceId: string;
      machineId: string;
    };

type ProjectSkillsInternalState = Omit<ProjectSkillsState, 'groups' | 'refresh'> & { key?: string };

type RegisteredSkillDirsByScope = {
  project: Set<string>;
  global: Set<string>;
  system: Set<string>;
};

const EMPTY_INTERNAL_STATE: ProjectSkillsInternalState = {
  status: 'idle',
  rawGroups: [],
  stale: false,
};

const SKILLS_FRESHNESS_WINDOW_MS = 60_000;

function isFreshSkillsCacheEntry(entry: ProjectSkillsCacheEntry, now: number): boolean {
  return now - entry.fetchedAt < SKILLS_FRESHNESS_WINDOW_MS;
}

const LOCAL_PROJECT_FINGERPRINT_PREFIX = 'project:';
const LOCAL_GLOBAL_FINGERPRINT_PREFIX = 'global:';

function formatLocalSkillsFingerprint(
  project: string | undefined,
  global: string | undefined
): string {
  return `${LOCAL_PROJECT_FINGERPRINT_PREFIX}${project ?? ''}|${LOCAL_GLOBAL_FINGERPRINT_PREFIX}${global ?? ''}`;
}

/** The host fingerprints a cached local entry was built from, to send back as `knownFingerprint`. */
function parseLocalSkillsFingerprint(
  value: string | undefined
): { project?: string; global?: string } | null {
  if (!value) return null;
  const [projectPart, globalPart] = value.split('|');
  if (
    !projectPart?.startsWith(LOCAL_PROJECT_FINGERPRINT_PREFIX) ||
    !globalPart?.startsWith(LOCAL_GLOBAL_FINGERPRINT_PREFIX)
  ) {
    return null;
  }
  const project = projectPart.slice(LOCAL_PROJECT_FINGERPRINT_PREFIX.length);
  const global = globalPart.slice(LOCAL_GLOBAL_FINGERPRINT_PREFIX.length);
  return { ...(project ? { project } : {}), ...(global ? { global } : {}) };
}

function parseGlobalSkillsFingerprint(value: string | undefined): string | undefined {
  if (!value?.startsWith(LOCAL_GLOBAL_FINGERPRINT_PREFIX) || value.includes('|')) return undefined;
  return value.slice(LOCAL_GLOBAL_FINGERPRINT_PREFIX.length) || undefined;
}

function normalizeSource(
  source: ProjectSkillsSource | null | undefined
): NormalizedProjectSkillsSource | null {
  if (!source) {
    return null;
  }
  const workspaceId = source.workspaceId.trim();
  if (!workspaceId) {
    return null;
  }

  if (source.kind === 'local') {
    const machineId = source.machineId.trim();
    const localProjectId = source.localProjectId.trim();
    if (!machineId || !localProjectId) {
      return null;
    }
    return {
      kind: 'local',
      workspaceId,
      machineId,
      localProjectId,
    };
  }

  if (source.kind === 'global') {
    const machineId = source.machineId.trim();
    if (!machineId) {
      return null;
    }
    return {
      kind: 'global',
      workspaceId,
      machineId,
    };
  }

  const repoFullName = source.repoFullName.trim();
  if (!repoFullName) {
    return null;
  }
  return {
    kind: 'github',
    workspaceId,
    repoFullName,
  };
}

function getAgentConfigsForSource(
  source: NormalizedProjectSkillsSource | null,
  agentConfigs: readonly AgentConfigMeta[]
): AgentConfigMeta[] {
  if (!source) {
    return [];
  }
  return source.kind === 'github'
    ? [...agentConfigs]
    : agentConfigs.filter((config) => config.machineId === source.machineId);
}

function getRegisteredDirsForSource(
  source: NormalizedProjectSkillsSource | null,
  agentConfigs: readonly AgentConfigMeta[]
): RegisteredSkillDirsByScope {
  const configs = getAgentConfigsForSource(source, agentConfigs);
  // System and global skills both ride the machine home scan, so they surface
  // for the same source kinds.
  const includesGlobal = source?.kind === 'local' || source?.kind === 'global';
  return {
    project: source?.kind === 'global' ? new Set() : getRegisteredSkillDirs(configs),
    global: includesGlobal ? getRegisteredGlobalSkillDirs(configs) : new Set(),
    system: includesGlobal ? getRegisteredSystemSkillDirs(configs) : new Set(),
  };
}

function annotateAndSortGroups(
  groups: readonly ProjectSkillGroup[],
  registeredDirs: RegisteredSkillDirsByScope
): ProjectSkillResolvedGroup[] {
  return groups
    .map((group) => {
      const scopeDirs =
        group.scope === 'system'
          ? registeredDirs.system
          : group.scope === 'global'
            ? registeredDirs.global
            : registeredDirs.project;
      const registration: ProjectSkillGroupRegistration = scopeDirs.has(group.dir)
        ? 'registered'
        : 'found';
      return {
        ...group,
        registration,
      };
    })
    .sort((left, right) => {
      if (left.scope !== right.scope) {
        return compareProjectSkillScope(left.scope, right.scope);
      }
      const leftIsLockfile = left.sourceKind === 'lockfile';
      const rightIsLockfile = right.sourceKind === 'lockfile';
      if (leftIsLockfile !== rightIsLockfile) {
        return leftIsLockfile ? 1 : -1;
      }
      if (left.registration !== right.registration) {
        return left.registration === 'registered' ? -1 : 1;
      }
      return left.dir.localeCompare(right.dir);
    });
}

function stateFromCache(
  entry: ProjectSkillsCacheEntry,
  status: ProjectSkillsStatus
): ProjectSkillsInternalState {
  return {
    status,
    key: entry.key,
    rawGroups: entry.groups,
    stale: false,
    fetchedAt: entry.fetchedAt,
  };
}

type ProjectSkillsLoadContext = {
  readonly key: string;
  readonly source: NormalizedProjectSkillsSource;
  readonly runtime: WorkspaceRuntime | null;
  readonly requestedByUserId: string | null;
  readonly magpieGatewayUrl?: string;
  readonly scanDirs: readonly string[];
  readonly cached: ProjectSkillsCacheEntry | null;
};

async function loadProjectSkillsEntry({
  key,
  source,
  runtime,
  requestedByUserId,
  magpieGatewayUrl,
  scanDirs,
  cached,
}: ProjectSkillsLoadContext): Promise<ProjectSkillsCacheEntry> {
  // SWR cache hit: the source is unchanged, so keep the cached groups and only
  // bump fetchedAt. Shared by the local (content fingerprint) and GitHub
  // (commit sha) freshness checks below.
  const reuseCachedEntry = async (
    entry: ProjectSkillsCacheEntry
  ): Promise<ProjectSkillsCacheEntry> => {
    const refreshed: ProjectSkillsCacheEntry = { ...entry, fetchedAt: getServerNow() };
    await writeProjectSkillsCacheEntry(refreshed);
    return refreshed;
  };

  if (source.kind === 'local') {
    if (!runtime || !requestedByUserId) {
      throw new Error('Local project control is unavailable.');
    }
    const transport = createLocalProjectSkillsTransport({
      workspaceId: source.workspaceId as WorkspaceId,
      machineId: source.machineId as MachineId,
      localProjectId: source.localProjectId as LocalProjectId,
      requestedByUserId,
      requestLocalProjectControl: (request, requestOptions) =>
        runtime.requestLocalProjectControl(request, requestOptions),
    });
    const knownParts = parseLocalSkillsFingerprint(cached?.contentFingerprint);
    const [projectResult, globalResult] = await Promise.all([
      transport.listSkills({ skillDirs: scanDirs, knownFingerprint: knownParts?.project }),
      transport.listGlobalSkills({ magpieGatewayUrl, knownFingerprint: knownParts?.global }),
    ]);

    const contentFingerprint = formatLocalSkillsFingerprint(
      projectResult.contentFingerprint,
      globalResult.contentFingerprint
    );
    if (cached && cached.contentFingerprint === contentFingerprint) {
      return reuseCachedEntry(cached);
    }
    const combinedGroups = [
      ...(projectResult.unchanged
        ? (cached?.groups.filter((group) => group.scope === 'project') ?? [])
        : projectResult.groups),
      ...(globalResult.unchanged
        ? (cached?.groups.filter((group) => group.scope !== 'project') ?? [])
        : globalResult.groups),
    ];

    const nextEntry: ProjectSkillsCacheEntry = {
      key,
      groups: combinedGroups,
      source: 'local',
      contentFingerprint,
      knownDirsVersion: KNOWN_SKILL_DIRS_VERSION,
      fetchedAt: getServerNow(),
    };
    await writeProjectSkillsCacheEntry(nextEntry);
    return nextEntry;
  }

  if (source.kind === 'global') {
    if (!runtime || !requestedByUserId) {
      throw new Error('Local project control is unavailable.');
    }
    const transport = createLocalProjectSkillsTransport({
      workspaceId: source.workspaceId as WorkspaceId,
      machineId: source.machineId as MachineId,
      requestedByUserId,
      requestLocalProjectControl: (request, requestOptions) =>
        runtime.requestLocalProjectControl(request, requestOptions),
    });
    const globalResult = await transport.listGlobalSkills({
      magpieGatewayUrl,
      knownFingerprint: parseGlobalSkillsFingerprint(cached?.contentFingerprint),
    });

    const contentFingerprint = `${LOCAL_GLOBAL_FINGERPRINT_PREFIX}${globalResult.contentFingerprint ?? ''}`;
    if (cached && cached.contentFingerprint === contentFingerprint) {
      return reuseCachedEntry(cached);
    }

    const nextEntry: ProjectSkillsCacheEntry = {
      key,
      groups: globalResult.groups,
      source: 'global',
      contentFingerprint,
      knownDirsVersion: KNOWN_SKILL_DIRS_VERSION,
      fetchedAt: getServerNow(),
    };
    await writeProjectSkillsCacheEntry(nextEntry);
    return nextEntry;
  }

  const head = await withGitHubTokenRetry(source.workspaceId, source.repoFullName, (token) =>
    githubFetchDefaultBranchHead(token, source.repoFullName)
  );

  if (cached && cached.commitSha === head.headSha) {
    return reuseCachedEntry(cached);
  }

  const result = await withGitHubTokenRetry(source.workspaceId, source.repoFullName, (token) =>
    githubFetchProjectSkillsAtCommit(token, source.repoFullName, head.headSha, scanDirs)
  );

  const nextEntry: ProjectSkillsCacheEntry = {
    key,
    groups: result.groups,
    source: 'github',
    commitSha: head.headSha,
    contentFingerprint: result.contentFingerprint,
    knownDirsVersion: KNOWN_SKILL_DIRS_VERSION,
    fetchedAt: getServerNow(),
  };
  await writeProjectSkillsCacheEntry(nextEntry);
  return nextEntry;
}

const inFlightProjectSkillsLoads = new Map<string, Promise<ProjectSkillsCacheEntry>>();
/**
 * Mount-time preloading must not turn rapid session/project switching into
 * repeated host scans. A successful validation keeps the cached entry
 * authoritative for this window; an explicit refresh bypasses it.
 */
const PROJECT_SKILLS_FRESH_FOR_MS = 60_000;
const projectSkillsValidatedAt = new Map<string, number>();
const runtimeLoadIds = new WeakMap<object, number>();
let nextRuntimeLoadId = 0;

function runtimeLoadId(runtime: WorkspaceRuntime | null): number {
  if (!runtime) {
    return 0;
  }
  const existing = runtimeLoadIds.get(runtime);
  if (existing !== undefined) {
    return existing;
  }
  nextRuntimeLoadId += 1;
  runtimeLoadIds.set(runtime, nextRuntimeLoadId);
  return nextRuntimeLoadId;
}

function projectSkillsFlightKey(key: string, runtime: WorkspaceRuntime | null): string {
  return `${key}|runtime:${runtimeLoadId(runtime)}`;
}

/**
 * Composer instances mounted for the same project/machine (and its expansion
 * hook) all preload the same skills key. Sharing the in-flight load keeps that
 * preload to one RPC per cache key; a later mount inside the freshness window
 * reuses the cached entry, and after it revalidates while cached groups stay
 * on screen.
 */
function isFreshProjectSkillsEntry(
  entry: ProjectSkillsCacheEntry,
  validatedAt: number | undefined
): boolean {
  if (validatedAt !== undefined && Date.now() - validatedAt < PROJECT_SKILLS_FRESH_FOR_MS) {
    return true;
  }
  return isFreshSkillsCacheEntry(entry, getServerNow());
}

function loadProjectSkillsShared(
  context: ProjectSkillsLoadContext,
  force: boolean
): Promise<ProjectSkillsCacheEntry> {
  const flightKey = projectSkillsFlightKey(context.key, context.runtime);
  const existing = inFlightProjectSkillsLoads.get(flightKey);
  if (existing) {
    return existing;
  }
  const validatedAt = projectSkillsValidatedAt.get(flightKey);
  if (!force && context.cached && isFreshProjectSkillsEntry(context.cached, validatedAt)) {
    return Promise.resolve(context.cached);
  }
  const promise = loadProjectSkillsEntry(context);
  inFlightProjectSkillsLoads.set(flightKey, promise);
  const settle = () => {
    if (inFlightProjectSkillsLoads.get(flightKey) === promise) {
      inFlightProjectSkillsLoads.delete(flightKey);
    }
  };
  promise.then(() => {
    projectSkillsValidatedAt.set(flightKey, Date.now());
    settle();
  }, settle);
  return promise;
}

/** Test seam: concurrent-load dedupe is module state shared across jsdom tests. */
export function __resetProjectSkillsLoadsForTests(): void {
  inFlightProjectSkillsLoads.clear();
  projectSkillsValidatedAt.clear();
}

function seededProjectSkillsState(
  key: string,
  runtime: WorkspaceRuntime | null
): ProjectSkillsInternalState {
  const cached = peekProjectSkillsCacheEntry(key);
  if (!cached) {
    return { status: 'loading', key, rawGroups: [], stale: false };
  }
  const validatedAt = projectSkillsValidatedAt.get(projectSkillsFlightKey(key, runtime));
  return stateFromCache(
    cached,
    isFreshProjectSkillsEntry(cached, validatedAt) ? 'ready' : 'refreshing'
  );
}

export function useProjectSkills(
  sourceInput: ProjectSkillsSource | null | undefined,
  magpieGatewayUrl?: string
): ProjectSkillsState {
  const runtime = useAtomValue(runtimeAtom);
  const requestedByUserId = useAtomValue(userAtom)?.id ?? null;
  const agentConfigs = useAtomValue(getAllAgentConfigAtom);
  const inputKind = sourceInput?.kind ?? null;
  const inputWorkspaceId = sourceInput?.workspaceId ?? '';
  const inputMachineId =
    sourceInput?.kind === 'local' || sourceInput?.kind === 'global' ? sourceInput.machineId : '';
  const inputLocalProjectId = sourceInput?.kind === 'local' ? sourceInput.localProjectId : '';
  const inputRepoFullName = sourceInput?.kind === 'github' ? sourceInput.repoFullName : '';
  const source = useMemo(() => {
    if (inputKind === 'local') {
      return normalizeSource({
        kind: 'local',
        workspaceId: inputWorkspaceId,
        machineId: inputMachineId,
        localProjectId: inputLocalProjectId,
      });
    }
    if (inputKind === 'global') {
      return normalizeSource({
        kind: 'global',
        workspaceId: inputWorkspaceId,
        machineId: inputMachineId,
      });
    }
    if (inputKind === 'github') {
      return normalizeSource({
        kind: 'github',
        workspaceId: inputWorkspaceId,
        repoFullName: inputRepoFullName,
      });
    }
    return null;
  }, [inputKind, inputLocalProjectId, inputMachineId, inputRepoFullName, inputWorkspaceId]);
  const [refreshNonce, setRefreshNonce] = useState(0);
  const handledRefreshNonceRef = useRef(0);
  const [loadedState, setState] = useState<ProjectSkillsInternalState>(EMPTY_INTERNAL_STATE);
  const scanDirs = useMemo(() => getSkillScanCandidateDirs(), []);
  const registeredDirs = useMemo(
    () => getRegisteredDirsForSource(source, agentConfigs),
    [agentConfigs, source]
  );
  const refresh = useCallback(() => {
    setRefreshNonce((value) => value + 1);
  }, []);
  const baseCacheKey = useMemo(() => {
    if (!source || !requestedByUserId) {
      return null;
    }
    if (source.kind === 'local') {
      return getLocalProjectSkillsCacheKey(
        requestedByUserId,
        source.workspaceId,
        source.machineId,
        source.localProjectId
      );
    }
    if (source.kind === 'global') {
      return getMachineGlobalSkillsCacheKey(
        requestedByUserId,
        source.workspaceId,
        source.machineId
      );
    }
    return getGitHubProjectSkillsCacheKey(
      requestedByUserId,
      source.workspaceId,
      source.repoFullName
    );
  }, [requestedByUserId, source]);

  const sourceCacheKey =
    baseCacheKey && magpieGatewayUrl && source?.kind !== 'github'
      ? baseCacheKey + ':magpie:' + encodeURIComponent(magpieGatewayUrl)
      : baseCacheKey;

  const state =
    sourceCacheKey === null
      ? EMPTY_INTERNAL_STATE
      : loadedState.key === sourceCacheKey
        ? loadedState
        : seededProjectSkillsState(sourceCacheKey, runtime);
  const groups = useMemo(
    () => annotateAndSortGroups(state.rawGroups, registeredDirs),
    [registeredDirs, state.rawGroups]
  );
  useEffect(() => {
    if (!source || !sourceCacheKey) {
      setState(EMPTY_INTERNAL_STATE);
      return undefined;
    }

    const key = sourceCacheKey;
    const force = refreshNonce > handledRefreshNonceRef.current;
    let cancelled = false;
    void (async () => {
      const cached = peekProjectSkillsCacheEntry(key) ?? (await readProjectSkillsCacheEntry(key));
      if (cancelled) {
        return;
      }
      const validatedAt = projectSkillsValidatedAt.get(projectSkillsFlightKey(key, runtime));
      if (!force && cached && isFreshProjectSkillsEntry(cached, validatedAt)) {
        setState(stateFromCache(cached, 'ready'));
        return;
      }
      setState(
        cached
          ? stateFromCache(cached, 'refreshing')
          : { status: 'loading', key, rawGroups: [], stale: false }
      );
      try {
        const entry = await loadProjectSkillsShared(
          {
            key,
            source,
            runtime,
            requestedByUserId,
            magpieGatewayUrl,
            scanDirs,
            cached,
          },
          force
        );
        if (!cancelled) {
          handledRefreshNonceRef.current = refreshNonce;
          setState(stateFromCache(entry, 'ready'));
        }
      } catch (error) {
        if (cancelled) {
          return;
        }
        handledRefreshNonceRef.current = refreshNonce;
        const message = error instanceof Error ? error.message : String(error);
        setState((previous) => {
          const sameKey = previous.key === key;
          const rawGroups = sameKey ? previous.rawGroups : [];
          return {
            ...(sameKey ? previous : EMPTY_INTERNAL_STATE),
            key,
            rawGroups,
            status: 'error',
            error: message,
            stale: rawGroups.length > 0,
          };
        });
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [
    magpieGatewayUrl,
    requestedByUserId,
    refreshNonce,
    runtime,
    scanDirs,
    source,
    sourceCacheKey,
  ]);

  return {
    ...state,
    groups,
    refresh,
  };
}
