import { useQuery, type QueryClient } from '@tanstack/react-query';
import {
  builtinClientCatalog,
  subscribeBuiltinClientPluginConfig,
  subscribeBuiltinClientPluginEnabled,
} from './builtins/catalog';
import { usePlatform } from '@lody/platform/react';
import { useAtomValue, useSetAtom, useStore } from 'jotai';
import { writeProjectConfig } from './project-config-write';
import { canManagePlaintextPluginMachine } from '../hooks/use-machine-access';
import {
  getMachineFlockRateLimits,
  getWorkspaceFlockDocId,
  type MachineId,
  type SessionId,
  type SessionMeta,
} from '@lody/shared';
import { uploadWorkspaceCatalog } from '../lib/workspace-catalog-write';
import { workspaceSnapshotSource } from './workspace-snapshot-source';
import { usePendingInteractionMap } from './pending-interaction';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
} from 'react';
import type {
  InstalledPluginSummary,
  MachineRef,
  PendingInteractionSummary,
  ProjectRef,
  SessionSummary,
} from '@lody/plugin-sdk';
import { readWorkspaceResource } from './workspace-resources';
import { localProbeResultAtom } from '../atoms/local-probe';
import { machineFlockRowsByWorkspaceAtom } from '../atoms/machine-flock';
import {
  resolveMachineDotlodyPath,
  resolveSessionWorkspacePath,
} from '../lib/session-workspace-path';
import { eventRefs } from './session-events';
import { useSchedules } from '../hooks/use-schedules';
import { clearPluginSidebarRows, publishPluginSidebarRows } from './shell-surfaces';
import { readPluginHistory } from './workspace-history';
import { summarizeSession } from './workspace-sessions';
import {
  useVisibleArchivedSessionMetas,
  useVisibleSessionMetas as usePluginVisibleSessions,
} from '../hooks/use-visible-session-metas';
import { docMetaCacheReadyAtom } from '../atoms/doc-meta';
import { usePluginSessionMetaEvents } from './use-session-events';
import { useWorkspaceMembers } from '../hooks/use-workspace-members';
import { useVisibleMachineMetas } from '../hooks/use-visible-machine-metas';
import { getAllAgentConfigAtom, workflowCatalogAtom } from '../atoms/agents';
import { useVisibleLocalProjects } from '../hooks/use-visible-local-projects';
import { WorkspacePluginReads } from './workspace-client';
import {
  useAgentRoleAvailability,
  useWorkspaceAgentRoles,
} from '../hooks/use-workspace-agent-roles';
import { activeWorkspaceRuntimeAtom } from '../atoms/runtime';
import { useOnlineMachines } from '../hooks/use-online-machines';
import { useWorkspaceLocalAccountId } from '../lib/e2ee-account';
import { useLodyQueryClient } from '../lib/query-client';
import {
  invalidatePluginMachineRpc,
  pluginCatalogQueryOptions,
  pluginQueryKeys,
  useObservedMachinePluginIdsKey,
  usePluginsSettingsRouteState,
  type MachinePluginCatalogSnapshot,
} from '../queries/plugins';
import { canonicalJsonKey, sameCatalogMachines, type CanonicalJsonKey } from './identity';
import type { CatalogMachine, RequestPlugin } from './workspace-catalog';
import {
  useWorkspaceClientPlugins,
  type ClientCatalogInstallation,
  type WorkspaceClientPlugins,
} from './client-host-provider';
import { createWorkspacePluginRegistry } from './workspace-plugin-registry';

const noSubscribe = () => () => {};
const zero = () => 0;
const EMPTY_SESSION_IDS: readonly SessionId[] = Object.freeze([]);

function sameIdList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

function MachinePluginCatalogWatcher({
  queryClient,
  workspaceId,
  target,
  requestPlugin,
  makeRegistry,
  getOwner,
  isPluginsSettingsOpen,
  onSnapshot,
}: {
  queryClient: QueryClient;
  workspaceId: string;
  target: CatalogMachine;
  requestPlugin: RequestPlugin | null;
  makeRegistry: (entry: ClientCatalogInstallation) => ClientCatalogInstallation['registry'];
  getOwner: () => WorkspaceClientPlugins | null;
  isPluginsSettingsOpen: boolean;
  onSnapshot: (machineId: string, snapshot: MachinePluginCatalogSnapshot) => void;
}) {
  const observedPluginIdsKey = useObservedMachinePluginIdsKey(
    queryClient,
    workspaceId,
    target.machineId
  );
  void observedPluginIdsKey;

  const prevOwnerFlagRef = useRef(target.owner);
  useEffect(() => {
    if (prevOwnerFlagRef.current !== target.owner) {
      prevOwnerFlagRef.current = target.owner;
      void queryClient.invalidateQueries({
        queryKey: pluginQueryKeys.catalog(workspaceId, target.machineId),
      });
    }
  }, [queryClient, target.machineId, target.owner, workspaceId]);

  const query = useQuery(
    pluginCatalogQueryOptions({
      queryClient,
      workspaceId,
      target,
      requestPlugin,
      makeRegistry,
      getOwner,
      enabled: true,
      isPluginsSettingsOpen,
    }),
    queryClient
  );

  useEffect(() => {
    if (query.data) {
      onSnapshot(target.machineId, query.data);
    }
  }, [onSnapshot, query.data, target.machineId]);

  return null;
}

function usePluginWorkflowCatalogSync(
  owner: WorkspaceClientPlugins | null,
  activeWorkspaceId: string | undefined,
  revision: number
) {
  const publishWorkflowCatalog = useSetAtom(workflowCatalogAtom);
  const lastKeyRef = useRef<CanonicalJsonKey | null>(null);

  useEffect(() => {
    if (!owner || owner.workspaceId !== activeWorkspaceId) return;
    const entries = owner
      .installations()
      .filter((i) => i.enabled && i.dev.owner && i.workflowPrompts);
    const nextCatalog = {
      workspaceId: owner.workspaceId,
      providers: entries.flatMap((i) =>
        (i.dev.manifest.acpProviders ?? []).map((p) => ({
          id: `plugin:${i.pluginId}:${p.id}` as import('@lody/shared').AgentConfigId,
          machineId: i.machineId as MachineId,
          name: p.title,
          description: p.description,
          env: {},
          cliType: 'builtin' as const,
          agentType: p.managedAgent,
        }))
      ),
      servers: [] as never[],
    };
    const nextKey = canonicalJsonKey(nextCatalog);
    if (lastKeyRef.current === nextKey) return;
    lastKeyRef.current = nextKey;
    publishWorkflowCatalog(nextCatalog);
  }, [owner, activeWorkspaceId, revision, publishWorkflowCatalog]);

  useEffect(
    () => () => {
      lastKeyRef.current = null;
      publishWorkflowCatalog(null);
    },
    [owner, publishWorkflowCatalog]
  );
}

function usePluginProjectConfigSync(
  owner: WorkspaceClientPlugins | null,
  runtime: ReturnType<typeof useAtomValue<typeof activeWorkspaceRuntimeAtom>>,
  account: string | null
) {
  const store = useStore();
  const sharing = usePlatform().e2eeWorkspaces?.runtime;

  useEffect(() => {
    if (!owner || !runtime || owner.workspaceId !== runtime.workspaceId) return;
    let active = true;
    owner.projectWriter = async (entry, machine, project, changes) => {
      const encrypted = runtime.contentMode === 'e2ee';
      const check = () => {
        if (
          !active ||
          !account ||
          !project ||
          !owner
            .installations()
            .some(
              (i) =>
                i.sourceKey === entry.sourceKey &&
                i.pluginId === entry.pluginId &&
                i.digest === entry.digest &&
                !!i.definition
            ) ||
          store.get(activeWorkspaceRuntimeAtom) !== runtime ||
          (encrypted
            ? runtime.accountId !== account || runtime.protectedCodeCollabRole?.get() !== 'write'
            : !canManagePlaintextPluginMachine({
                store,
                runtime,
                machineId: machine as MachineId,
                currentUserId: account,
              }))
        )
          throw Error('Project configuration forbidden');
      };
      await writeProjectConfig({
        workspaceId: runtime.workspaceId,
        machine,
        project,
        manifest: entry.dev.manifest,
        changes,
        writer: runtime.writer,
        check,
        readSharing: encrypted
          ? async () => sharing?.readMachineSharing?.(runtime.workspaceId, machine)
          : undefined,
      });
      void uploadWorkspaceCatalog(runtime);
    };
    let stop: (() => void) | undefined;
    void runtime.repo
      .openFlockDoc(getWorkspaceFlockDocId(runtime.workspaceId))
      .then(({ flock }) => {
        if (!active) return;
        const refresh = () =>
          void owner
            .setProjectRows(Array.from(flock.scan({ prefix: ['projectPluginConfig'] })))
            .catch((e) => console.error('Project configuration unavailable', e));
        refresh();
        stop = flock.subscribe((batch) => {
          if (batch.events.some((e) => e.key[0] === 'projectPluginConfig')) refresh();
        });
      })
      .catch((e) => console.error('Project configuration unavailable', e));
    return () => {
      active = false;
      stop?.();
      owner.projectWriter = undefined;
    };
  }, [owner, runtime, account, sharing, store]);
}

export function PluginCatalogSubscriber() {
  const queryClient = useLodyQueryClient();
  const owner = useWorkspaceClientPlugins();
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const account = useWorkspaceLocalAccountId();
  const machines = useOnlineMachines();
  const revision = useSyncExternalStore(
    owner?.subscribe ?? noSubscribe,
    owner?.snapshot ?? zero,
    zero
  );
  const isWorkspaceActive = Boolean(owner && runtime && runtime.workspaceId === owner.workspaceId);
  const workspaceId = owner?.workspaceId ?? '';
  const { isPluginsSettingsOpen, routeProbe } = usePluginsSettingsRouteState();

  owner?.bindQueryClient(queryClient);

  usePluginWorkflowCatalogSync(owner, runtime?.workspaceId, revision);
  usePluginProjectConfigSync(owner, runtime, account);

  const visible = usePluginVisibleSessions();
  const { archivedSessions } = useVisibleArchivedSessionMetas();
  const metaReady = useAtomValue(docMetaCacheReadyAtom);

  const allVisibleSessions = useMemo(
    () => [...visible.allActiveSessions, ...archivedSessions],
    [visible.allActiveSessions, archivedSessions]
  );

  usePluginSessionMetaEvents(
    owner?.workspaceId,
    metaReady && !visible.isLoading && isWorkspaceActive,
    allVisibleSessions
  );

  useLayoutEffect(() => {
    if (!owner || !isWorkspaceActive) return;
    const map = new Map<SessionId, SessionMeta>();
    for (const s of allVisibleSessions) {
      map.set(s.id, s);
    }
    owner.setVisibleNavigationScope(map, visible.visibleMachineIds);
  }, [owner, isWorkspaceActive, allVisibleSessions, visible.visibleMachineIds]);

  const waitingIdsRef = useRef<readonly SessionId[]>(EMPTY_SESSION_IDS);
  const waitingSessionIds = useMemo(() => {
    const next = visible.allActiveSessions
      .filter((s) => s.status?.type === 'requestPermission')
      .map((s) => s.id)
      .sort();
    if (next.length === 0) {
      waitingIdsRef.current = EMPTY_SESSION_IDS;
      return EMPTY_SESSION_IDS;
    }
    if (sameIdList(waitingIdsRef.current, next)) {
      return waitingIdsRef.current;
    }
    waitingIdsRef.current = next;
    return next;
  }, [visible.allActiveSessions]);

  const pendingBySession = usePendingInteractionMap(
    isWorkspaceActive ? runtime : null,
    waitingSessionIds
  );

  const reads = useMemo(() => new WorkspacePluginReads(owner?.workspaceId ?? ''), [owner]);

  useEffect(() => {
    if (!owner) return;
    const id = owner.workspaceId;
    return () => {
      owner.clearVisibleNavigationScope();
      clearPluginSidebarRows(id);
      reads.clear();
    };
  }, [owner, reads]);

  const { roles, synced } = useWorkspaceAgentRoles();
  const { projects } = useVisibleLocalProjects();
  const { members } = useWorkspaceMembers();
  const { machines: visibleMachines } = useVisibleMachineMetas();
  const schedule = useSchedules();
  const flock = useAtomValue(machineFlockRowsByWorkspaceAtom);
  const workspaceFlock = workspaceId ? flock[workspaceId] : undefined;
  const configs = useAtomValue(getAllAgentConfigAtom);
  const local = useAtomValue(localProbeResultAtom)?.machineId;
  const availability = useAgentRoleAvailability(roles);

  const onlineIdSet = useMemo(() => {
    const set = new Set<string>();
    for (const m of machines) set.add(m.id);
    return set;
  }, [machines]);

  const sessionSummaryCacheRef = useRef(
    new Map<
      string,
      {
        meta: SessionMeta;
        account: string | null;
        online: boolean;
        pending: PendingInteractionSummary | undefined;
        summary: SessionSummary;
        digest: CanonicalJsonKey;
      }
    >()
  );
  const prevSummariesListRef = useRef<readonly SessionSummary[]>([]);

  const summariesSlice = useMemo<readonly SessionSummary[]>(() => {
    if (!workspaceId) return [];
    const cache = sessionSummaryCacheRef.current;
    const nextCache = new Map<
      string,
      {
        meta: SessionMeta;
        account: string | null;
        online: boolean;
        pending: PendingInteractionSummary | undefined;
        summary: SessionSummary;
        digest: CanonicalJsonKey;
      }
    >();
    const nextList: SessionSummary[] = [];

    for (const s of allVisibleSessions) {
      const online = onlineIdSet.has(s.machineId);
      const pending =
        s.status?.type === 'requestPermission' ? pendingBySession.get(s.id) : undefined;
      const prior = cache.get(s.id);
      if (
        prior &&
        prior.meta === s &&
        prior.account === account &&
        prior.online === online &&
        prior.pending === pending
      ) {
        nextCache.set(s.id, prior);
        nextList.push(prior.summary);
        continue;
      }
      const computed: SessionSummary = {
        ...summarizeSession(workspaceId, s, account, online),
        pendingInteraction: pending,
      };
      const digest = canonicalJsonKey(computed);
      if (prior && prior.digest === digest) {
        const retained = {
          meta: s,
          account,
          online,
          pending,
          summary: prior.summary,
          digest,
        };
        nextCache.set(s.id, retained);
        nextList.push(prior.summary);
      } else {
        nextCache.set(s.id, {
          meta: s,
          account,
          online,
          pending,
          summary: computed,
          digest,
        });
        nextList.push(computed);
      }
    }

    sessionSummaryCacheRef.current = nextCache;
    const prevList = prevSummariesListRef.current;
    if (
      prevList.length === nextList.length &&
      prevList.every((item, index) => item === nextList[index])
    ) {
      return prevList;
    }
    prevSummariesListRef.current = nextList;
    return nextList;
  }, [workspaceId, allVisibleSessions, onlineIdSet, account, pendingBySession]);

  useEffect(() => {
    if (!owner || !isWorkspaceActive) return;
    publishPluginSidebarRows(owner.workspaceId, summariesSlice);
  }, [owner, isWorkspaceActive, summariesSlice]);

  const pluginsSlice = useMemo<readonly InstalledPluginSummary[]>(() => {
    void revision;
    if (!owner) return [];
    return owner.installations().map((i) => {
      const lifecycle = i.inspection?.lifecycle.toLowerCase();
      const state: InstalledPluginSummary['state'] =
        lifecycle === 'stopping' || lifecycle === 'faulted'
          ? lifecycle
          : !i.enabled
            ? 'disabled'
            : lifecycle === 'running'
              ? 'running'
              : 'starting';
      return {
        pluginId: i.pluginId,
        title: i.dev.manifest.title,
        version: i.dev.manifest.version,
        enabled: i.enabled,
        state,
        clientDigest: i.digest,
        machine: { workspaceId: owner.workspaceId, machineId: i.dev.machineId } as MachineRef,
      };
    });
  }, [owner, revision]);

  const scheduleRowsWithNextRunAt = useMemo(
    () =>
      schedule.rows.map((r) => {
        const nextRunAt = schedule.runtimes.find((v) => v.scheduleId === r.scheduleId)
          ?.nextScheduledAt;
        return nextRunAt !== undefined ? { ...r, nextRunAt } : r;
      }),
    [schedule.rows, schedule.runtimes]
  );

  const schedulesSlice = useMemo(
    () =>
      !workspaceId
        ? []
        : schedule.rows.map((r) => ({
            scheduleId: r.scheduleId,
            title: r.title,
            enabled: r.enabled,
            machine: { workspaceId, machineId: r.machineId } as MachineRef,
            ...(r.projectKey
              ? {
                  project: {
                    workspaceId,
                    machineId: r.machineId,
                    projectId: r.projectKey,
                  } as ProjectRef,
                }
              : {}),
            nextRunAt: schedule.runtimes.find((v) => v.scheduleId === r.scheduleId)
              ?.nextScheduledAt,
          })),
    [workspaceId, schedule.rows, schedule.runtimes]
  );

  const worktreesSlice = useMemo(
    () =>
      !workspaceId
        ? []
        : visible.allActiveSessions.flatMap((s) => {
            if (!s.isWorktree || s.parentSessionId) return [];
            const project = s.project;
            const root =
              project?.kind === 'local'
                ? projects.get(`${s.machineId}:${project.localProjectId}`)?.project.rootPath
                : null;
            const path = resolveSessionWorkspacePath({
              sessionId: s.id,
              isWorktree: true,
              project: s.project,
              localProjectRootPath: root,
              repoFullName: s.repoFullName,
              dotlodyPath: resolveMachineDotlodyPath(workspaceFlock?.[s.machineId] ?? {}),
              legacyWorkspacePath: visibleMachines.get(s.machineId)?.workspacePaths?.[s.id],
            });
            return path
              ? [
                  {
                    path,
                    branch: s.branchName ?? null,
                    locked: null,
                    rootSession: eventRefs(workspaceId, s).session,
                  },
                ]
              : [];
          }),
    [workspaceId, visible.allActiveSessions, projects, workspaceFlock, visibleMachines]
  );

  const membersSlice = useMemo(
    () =>
      members.map((m) => ({
        userId: m.userId,
        displayName: m.name,
        avatarUrl: m.image ?? undefined,
      })),
    [members]
  );

  const machinesSlice = useMemo(
    () =>
      !workspaceId
        ? []
        : [...visibleMachines.values()].map((m) => ({
            machine: { workspaceId, machineId: String(m.id) } as MachineRef,
            name: m.name || m.id,
            presence: onlineIdSet.has(m.id) ? ('online' as const) : ('offline' as const),
            agentConfigs: configs
              .filter((c) => c.machineId === m.id)
              .map((c) => ({ agentConfigId: c.id, cliType: c.cliType, label: c.name })),
          })),
    [workspaceId, visibleMachines, onlineIdSet, configs]
  );

  const projectsSlice = useMemo(
    () =>
      !workspaceId
        ? []
        : [...projects.values()]
            .sort((a, b) => a.key.localeCompare(b.key))
            .map(({ machineId, project }) => ({
              annotations: project.annotations,
              name: project.name || project.id,
              project: {
                workspaceId,
                machineId: String(machineId),
                projectId: String(project.id),
              } as ProjectRef,
              repository: project.githubRepoFullName ?? undefined,
            })),
    [workspaceId, projects]
  );

  const agentRolesSlice = useMemo(
    () => ({
      synced,
      items: roles.map((role) => {
        const kind = availability.resolve(role).kind;
        return {
          roleId: role.id,
          name: role.name,
          description: role.description,
          emoji: role.emoji,
          visibility: role.visibility,
          availability: kind === 'available' ? ('ready' as const) : kind,
        };
      }),
    }),
    [roles, synced, availability]
  );

  const snapshotsSource = useMemo(
    () =>
      !runtime || !isWorkspaceActive
        ? undefined
        : workspaceSnapshotSource(
            runtime,
            account,
            visible.allActiveSessions,
            archivedSessions,
            projects,
            roles,
            scheduleRowsWithNextRunAt,
            {
              machines: visibleMachines,
              rateLimits: (key: string) => {
                for (const machine of visibleMachines.keys()) {
                  const prefix = machine + ':';
                  if (key.startsWith(prefix))
                    return getMachineFlockRateLimits(workspaceFlock?.[machine] ?? {})[
                      key.slice(prefix.length)
                    ];
                }
              },
            }
          ),
    [
      runtime,
      isWorkspaceActive,
      account,
      visible.allActiveSessions,
      archivedSessions,
      projects,
      roles,
      scheduleRowsWithNextRunAt,
      visibleMachines,
      workspaceFlock,
    ]
  );

  useEffect(() => {
    if (!owner || !runtime || !isWorkspaceActive) return;
    reads.publish({
      snapshots: snapshotsSource,
      plugins: pluginsSlice,
      resource: (target, id, input, signal) =>
        readWorkspaceResource(
          runtime,
          account,
          new Set(visibleMachines.keys()),
          projects,
          allVisibleSessions,
          local,
          target,
          id,
          input,
          signal
        ),
      schedules: schedulesSlice,
      git: async (target) => {
        if (!account || !('projectId' in target)) throw Error('Project unavailable');
        const project = [...projects.values()].find(
          (p) => p.machineId === target.machineId && p.project.id === target.projectId
        );
        if (!project) throw Error('Project unavailable');
        const r = await runtime.requestLocalProjectGitState(
          project.machineId,
          project.project.id,
          account
        );
        if (!r?.success) throw Error('Git state unavailable');
        const g = r.state;
        return {
          hasRepository: g.git,
          branch: g.git ? g.currentBranch : null,
          baseBranch: g.git ? g.defaultBranch : null,
          dirty: g.git && g.workingTree !== undefined && !g.workingTree.clean,
          ...(g.git ? g.workingTree?.upstream : undefined),
        };
      },
      worktrees: worktreesSlice,
      history: (s, id, input, signal) => readPluginHistory(runtime, s, id, input, signal),
      sessions: summariesSlice,
      members: membersSlice,
      machines: machinesSlice,
      projects: projectsSlice,
      agentRoles: agentRolesSlice,
    });
  }, [
    owner,
    runtime,
    isWorkspaceActive,
    reads,
    snapshotsSource,
    pluginsSlice,
    schedulesSlice,
    worktreesSlice,
    summariesSlice,
    membersSlice,
    machinesSlice,
    projectsSlice,
    agentRolesSlice,
    account,
    visibleMachines,
    projects,
    allVisibleSessions,
    local,
  ]);

  const nextTargets = useMemo<readonly CatalogMachine[]>(
    () =>
      machines
        .map((m) => ({
          machineId: m.id,
          owner: !!account && account === m.ownerUserId,
        }))
        .sort((a, b) => a.machineId.localeCompare(b.machineId)),
    [machines, account]
  );
  const targetsRef = useRef<readonly CatalogMachine[]>(nextTargets);
  if (!sameCatalogMachines(targetsRef.current, nextTargets)) {
    targetsRef.current = nextTargets;
  }
  const targets = targetsRef.current;

  const ownerRef = useRef(owner);
  ownerRef.current = owner;
  const readsRef = useRef(reads);
  readsRef.current = reads;

  const getOwner = useCallback(() => ownerRef.current, []);
  const makeRegistry = useCallback(
    (entry: ClientCatalogInstallation) => {
      const liveOwner = ownerRef.current;
      if (!liveOwner) return () => ({}) as never;
      return createWorkspacePluginRegistry(entry, readsRef.current, liveOwner);
    },
    []
  );

  const snapshotsRef = useRef(new Map<string, MachinePluginCatalogSnapshot>());
  const flushRef = useRef<() => void>(() => {});
  const seenOnlineIdsRef = useRef(new Set<string>());

  useEffect(() => {
    if (!owner || !runtime || runtime.workspaceId !== owner.workspaceId) return;
    let active = true;
    let inFlight = false;
    let dirty = false;

    const flush = async () => {
      if (!active || ownerRef.current !== owner) return;
      if (inFlight) {
        dirty = true;
        return;
      }
      inFlight = true;
      do {
        dirty = false;
        try {
          const currentTargets = targetsRef.current;
          const onlineIds = currentTargets.map((t) => t.machineId);
          owner.setOnlineMachines(onlineIds);
          const localOnlyIds: string[] = [];
          const machineEntries: ClientCatalogInstallation[] = [];
          for (const t of currentTargets) {
            const snap = snapshotsRef.current.get(t.machineId);
            if (!snap) continue;
            if (snap.localOnly) {
              localOnlyIds.push(t.machineId);
            } else {
              machineEntries.push(...snap.entries);
            }
          }
          owner.setLocalOnlyMachines(localOnlyIds);
          const defaultMachineId = currentTargets[0]?.machineId ?? 'workspace';
          const builtins = builtinClientCatalog(runtime.workspaceId, defaultMachineId, makeRegistry);
          await owner.update([...builtins, ...machineEntries]);
          if (active) owner.finishCatalogPoll();
        } catch (error) {
          console.error('Built-in extension registration failed', error);
        }
      } while (dirty && active);
      inFlight = false;
    };

    flushRef.current = () => {
      void flush();
    };

    const unsubscribeBuiltins = subscribeBuiltinClientPluginEnabled(() => {
      void flush();
    });
    const unsubscribeBuiltinConfig = subscribeBuiltinClientPluginConfig(() => {
      void flush();
    });
    void flush();

    return () => {
      active = false;
      flushRef.current = () => {};
      snapshotsRef.current.clear();
      seenOnlineIdsRef.current.clear();
      unsubscribeBuiltins();
      unsubscribeBuiltinConfig();
    };
  }, [owner, runtime, makeRegistry]);

  useEffect(() => {
    if (!owner || !runtime || runtime.workspaceId !== owner.workspaceId) return;
    const nextOnlineIds = new Set<string>(targets.map((t) => t.machineId));
    const prevOnlineIds = seenOnlineIdsRef.current;
    owner.setOnlineMachines([...nextOnlineIds]);

    for (const id of [...snapshotsRef.current.keys()]) {
      if (!nextOnlineIds.has(id)) {
        snapshotsRef.current.delete(id);
      }
    }

    for (const id of nextOnlineIds) {
      if (!prevOnlineIds.has(id) && prevOnlineIds.size > 0) {
        invalidatePluginMachineRpc(queryClient, runtime.workspaceId, id);
      }
    }
    seenOnlineIdsRef.current = nextOnlineIds;
    flushRef.current();
  }, [owner, runtime, targets, queryClient]);

  const handleMachineSnapshot = useCallback(
    (machineId: string, snapshot: MachinePluginCatalogSnapshot) => {
      snapshotsRef.current.set(machineId, snapshot);
      flushRef.current();
    },
    []
  );

  return (
    <>
      {routeProbe}
      {isWorkspaceActive && runtime
        ? targets.map((target) => (
            <MachinePluginCatalogWatcher
              key={target.machineId}
              queryClient={queryClient}
              workspaceId={runtime.workspaceId}
              target={target}
              requestPlugin={runtime.requestPlugin}
              makeRegistry={makeRegistry}
              getOwner={getOwner}
              isPluginsSettingsOpen={isPluginsSettingsOpen}
              onSnapshot={handleMachineSnapshot}
            />
          ))
        : null}
    </>
  );
}
