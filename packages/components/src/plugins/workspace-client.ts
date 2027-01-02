import { snapshotBindings, type SnapshotSource } from './raw-snapshots';
import { querySessions } from './workspace-sessions';
import { canonicalJsonKey, type CanonicalJsonKey } from './identity';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type {
  AgentRoleSummary,
  MachineSummary,
  InstalledPluginSummary,
  WorktreeEntry,
  ScheduleSummary,
  RepositoryGitState,
  SessionSummary,
  WorkspaceMemberSummary,
  ProjectSummary,
  PluginScope,
  ScopeTarget,
  LodyQueryDescriptor,
  lodyQueries,
} from '@lody/plugin-sdk';
import type { ClientHostBindings, LodyClient, QueryResult } from '@lody/plugin-sdk/client';

export type Catalog = {
  snapshots?: SnapshotSource;
  resource?: (
    target: ScopeTarget<PluginScope>,
    id: string,
    input: unknown,
    signal: AbortSignal
  ) => Promise<unknown>;
  schedules?: readonly ScheduleSummary[];
  worktrees?: readonly WorktreeEntry[];
  git?: (target: ScopeTarget<PluginScope>) => Promise<RepositoryGitState>;
  sessions?: readonly SessionSummary[];
  history?: (
    s: SessionSummary,
    id: string,
    input: unknown,
    signal: AbortSignal
  ) => Promise<unknown>;
  plugins?: readonly InstalledPluginSummary[];
  machines?: readonly MachineSummary[];
  members?: readonly WorkspaceMemberSummary[];
  projects?: readonly ProjectSummary[];
  agentRoles?: { items: readonly AgentRoleSummary[]; synced: boolean };
};

export type ReadSliceName =
  | 'sessions'
  | 'projects'
  | 'machines'
  | 'agentRoles'
  | 'schedules'
  | 'worktrees'
  | 'plugins'
  | 'members'
  | 'handlers';

type SliceData = {
  sessions: readonly SessionSummary[];
  projects: readonly ProjectSummary[];
  machines: readonly MachineSummary[];
  agentRoles: { items: readonly AgentRoleSummary[]; synced: boolean };
  schedules: readonly ScheduleSummary[];
  worktrees: readonly WorktreeEntry[];
  plugins: readonly InstalledPluginSummary[];
  members: readonly WorkspaceMemberSummary[];
};

type SliceHandlers = {
  resource?: Catalog['resource'];
  git?: Catalog['git'];
  history?: Catalog['history'];
};

type ResolvedCatalogView = SliceData & SliceHandlers & { snapshots?: SnapshotSource };

type LodyQueryId = (typeof lodyQueries)[keyof typeof lodyQueries]['id'];

type QueryResolver =
  | {
      readonly kind: 'sync';
      readonly slice: Exclude<ReadSliceName, 'handlers'>;
      readonly run: (
        catalog: ResolvedCatalogView,
        target: ScopeTarget<PluginScope>,
        input: unknown,
        pluginId: string
      ) => unknown;
    }
  | {
      readonly kind: 'async';
      readonly run: (
        catalog: ResolvedCatalogView | undefined,
        target: ScopeTarget<PluginScope>,
        input: unknown,
        pluginId: string,
        signal: AbortSignal
      ) => Promise<unknown>;
    };

const EMPTY_AGENT_ROLES: SliceData['agentRoles'] = Object.freeze({
  items: Object.freeze([]),
  synced: false,
});

function createEmptySliceData(): SliceData {
  return {
    sessions: [],
    projects: [],
    machines: [],
    agentRoles: EMPTY_AGENT_ROLES,
    schedules: [],
    worktrees: [],
    plugins: [],
    members: [],
  };
}

function sameArraySlice<T>(prev: readonly T[], next: readonly T[]): boolean {
  if (Object.is(prev, next)) return true;
  if (prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i++) {
    if (!Object.is(prev[i], next[i]) && canonicalJsonKey(prev[i]) !== canonicalJsonKey(next[i])) {
      return false;
    }
  }
  return true;
}

function sameAgentRolesSlice(prev: SliceData['agentRoles'], next: SliceData['agentRoles']): boolean {
  if (Object.is(prev, next)) return true;
  return prev.synced === next.synced && sameArraySlice(prev.items, next.items);
}

function handlersSignature(handlers: SliceHandlers): string {
  return `${handlers.resource ? 1 : 0}:${handlers.git ? 1 : 0}:${handlers.history ? 1 : 0}`;
}

const resourceResolver = (id: LodyQueryId): QueryResolver => ({
  kind: 'async',
  run: (catalog, target, input, _pluginId, signal) => {
    if (!catalog?.resource) throw Error(`Workspace query unavailable: ${id}`);
    return catalog.resource(target, id, input, signal).then((x) => {
      signal.throwIfAborted();
      return x;
    });
  },
});

const historyResolver = (id: LodyQueryId): QueryResolver => ({
  kind: 'async',
  run: (catalog, target, input, pluginId, signal) => {
    const s = catalog?.sessions.find(
      (row) =>
        'sessionId' in target &&
        target.sessionId === row.session.sessionId &&
        target.machineId === row.session.machineId
    );
    if (!s || !catalog?.history) throw Error('Session unavailable');
    const { businessKey: _businessKey, ...rest } = s;
    return catalog.history(s.createdByPluginId === pluginId ? s : rest, id, input, signal);
  },
});

const QUERY_RESOLVERS = {
  machines: {
    kind: 'sync',
    slice: 'machines',
    run: (catalog, _target, input) => {
      const limit = (input as { limit?: number } | undefined)?.limit;
      if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1))
        throw Error('Invalid machine limit');
      return { items: structuredClone(catalog.machines.slice(0, limit)) };
    },
  },
  projects: {
    kind: 'sync',
    slice: 'projects',
    run: (catalog, _target, input) => {
      const { cursor, limit } = (input ?? {}) as { cursor?: string; limit?: number };
      const start = cursor === undefined ? 0 : Number(cursor);
      if (
        !Number.isSafeInteger(start) ||
        start < 0 ||
        (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1))
      )
        throw Error('Invalid project page');
      const items = structuredClone(catalog.projects.slice(start, start + (limit ?? 100)));
      const next = start + items.length;
      return {
        items,
        ...(next < catalog.projects.length ? { nextCursor: String(next) } : {}),
      };
    },
  },
  agentRoles: {
    kind: 'sync',
    slice: 'agentRoles',
    run: (catalog) => structuredClone(catalog.agentRoles),
  },
  agentConfigs: {
    kind: 'sync',
    slice: 'machines',
    run: (catalog) => ({
      items: catalog.machines.flatMap((m) =>
        m.agentConfigs.map((c) => ({
          providerId: c.agentConfigId,
          cliType: c.cliType,
          label: c.label,
          source: c.agentConfigId.startsWith('plugin:') ? 'plugin' : 'builtin',
          machine: structuredClone(m.machine),
          availability: m.presence === 'online' ? 'ready' : 'offline',
        }))
      ),
    }),
  },
  plugins: {
    kind: 'sync',
    slice: 'plugins',
    run: (catalog) => ({ items: structuredClone(catalog.plugins) }),
  },
  members: {
    kind: 'sync',
    slice: 'members',
    run: (catalog) => ({ items: structuredClone(catalog.members) }),
  },
  schedules: {
    kind: 'sync',
    slice: 'schedules',
    run: (catalog, target, input) => ({
      items: structuredClone(
        catalog.schedules.filter(
          (s) =>
            (!('machineId' in target) || s.machine?.machineId === target.machineId) &&
            (!('projectId' in target) || s.project?.projectId === target.projectId) &&
            (!(input as { enabledOnly?: boolean })?.enabledOnly || s.enabled)
        )
      ),
    }),
  },
  sessions: {
    kind: 'sync',
    slice: 'sessions',
    run: (catalog, target, input, pluginId) =>
      querySessions(catalog.sessions, target, pluginId, input),
  },
  worktrees: {
    kind: 'sync',
    slice: 'worktrees',
    run: (catalog, target, input) => {
      if (!('projectId' in target)) throw Error('Project target required');
      const rows = catalog.worktrees.filter(
        (w) =>
          w.rootSession.machineId === target.machineId &&
          w.rootSession.projectId === target.projectId
      );
      const { limit = 100, cursor = '0' } = (input ?? {}) as { limit?: number; cursor?: string };
      const start = Number(cursor);
      if (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(limit) || limit < 1)
        throw Error('Invalid worktree page');
      return structuredClone({
        items: rows.slice(start, start + limit),
        ...(start + limit < rows.length ? { nextCursor: String(start + limit) } : {}),
      });
    },
  },
  gitState: {
    kind: 'async',
    run: (catalog, target, _input, _pluginId, signal) => {
      if (!catalog?.git) throw Error('Workspace query unavailable: gitState');
      return catalog.git(target).then((x) => {
        signal.throwIfAborted();
        return x;
      });
    },
  },
  sessionDetail: historyResolver('sessionDetail'),
  sessionTurns: historyResolver('sessionTurns'),
  subagentRun: historyResolver('subagentRun'),
  automations: resourceResolver('automations'),
  sessionDiff: resourceResolver('sessionDiff'),
  filePreview: resourceResolver('filePreview'),
  pullRequests: resourceResolver('pullRequests'),
  skills: resourceResolver('skills'),
} satisfies Record<LodyQueryId, QueryResolver>;

const ALL_SLICES: readonly ReadSliceName[] = [
  'sessions',
  'projects',
  'machines',
  'agentRoles',
  'schedules',
  'worktrees',
  'plugins',
  'members',
  'handlers',
];

const getQueryResolver = (id: string): QueryResolver | undefined =>
  Object.hasOwn(QUERY_RESOLVERS, id) ? QUERY_RESOLVERS[id as LodyQueryId] : undefined;

function asyncTargetSlices(
  queryId: string,
  target: ScopeTarget<PluginScope>
): readonly ReadSliceName[] {
  if ('sessionId' in target) return ['handlers', 'sessions'];
  if ('projectId' in target) {
    return queryId === 'gitState'
      ? ['handlers', 'projects', 'machines', 'worktrees']
      : ['handlers', 'projects', 'machines'];
  }
  if ('machineId' in target) return ['handlers', 'machines'];
  return ['handlers'];
}

export class WorkspacePluginReads {
  private published = false;
  private data: SliceData = createEmptySliceData();
  private handlers: SliceHandlers = {};
  private snapshots?: SnapshotSource;
  private versions: Record<ReadSliceName, number> = {
    sessions: 0,
    projects: 0,
    machines: 0,
    agentRoles: 0,
    schedules: 0,
    worktrees: 0,
    plugins: 0,
    members: 0,
    handlers: 0,
  };
  private readonly sliceListeners = new Map<ReadSliceName, Set<() => void>>(
    ALL_SLICES.map((name) => [name, new Set()])
  );
  private readonly snapshotListeners = new Set<() => void>();
  private readonly objectDigests = new WeakMap<object, CanonicalJsonKey>();

  constructor(private readonly workspaceId: string) {}

  private digestObject(value: object): CanonicalJsonKey {
    let cached = this.objectDigests.get(value);
    if (!cached) {
      cached = canonicalJsonKey(value);
      this.objectDigests.set(value, cached);
    }
    return cached;
  }

  private get catalogView(): ResolvedCatalogView | undefined {
    if (!this.published) return undefined;
    return {
      ...this.data,
      ...this.handlers,
      snapshots: this.snapshots,
    };
  }

  private notifySlices(changed: ReadonlySet<ReadSliceName>, notifySnapshots: boolean): void {
    const toCall = new Set<() => void>();
    for (const slice of changed) {
      const set = this.sliceListeners.get(slice);
      if (set) {
        for (const fn of set) toCall.add(fn);
      }
    }
    if (notifySnapshots) {
      for (const fn of this.snapshotListeners) toCall.add(fn);
    }
    for (const fn of toCall) fn();
  }

  clear(): void {
    if (!this.published && this.snapshots === undefined) return;
    this.published = false;
    this.data = createEmptySliceData();
    this.handlers = {};
    const hadSnapshots = this.snapshots !== undefined;
    this.snapshots = undefined;
    const changed = new Set<ReadSliceName>();
    for (const slice of ALL_SLICES) {
      if (this.versions[slice] !== 0) {
        this.versions[slice] = 0;
        changed.add(slice);
      }
    }
    this.notifySlices(changed, hadSnapshots);
  }

  updateSlices(partial: Partial<Catalog>): void {
    const firstPublish = !this.published;
    this.published = true;
    const changed = new Set<ReadSliceName>();

    const updateArray = <K extends Exclude<keyof SliceData, 'agentRoles'>>(
      slice: K,
      nextValue: SliceData[K] | undefined
    ) => {
      const resolved = (nextValue ?? []) as SliceData[K];
      if (firstPublish || !sameArraySlice<unknown>(this.data[slice], resolved)) {
        this.data[slice] = resolved;
        this.versions[slice] = firstPublish ? Math.max(1, this.versions[slice] + 1) : this.versions[slice] + 1;
        changed.add(slice);
      }
    };

    if (firstPublish) {
      for (const slice of ALL_SLICES) {
        if (this.versions[slice] === 0) {
          this.versions[slice] = 1;
          changed.add(slice);
        }
      }
    }

    if ('sessions' in partial) updateArray('sessions', partial.sessions);
    if ('projects' in partial) updateArray('projects', partial.projects);
    if ('machines' in partial) updateArray('machines', partial.machines);
    if ('schedules' in partial) updateArray('schedules', partial.schedules);
    if ('worktrees' in partial) updateArray('worktrees', partial.worktrees);
    if ('plugins' in partial) updateArray('plugins', partial.plugins);
    if ('members' in partial) updateArray('members', partial.members);

    if ('agentRoles' in partial) {
      const nextRoles = partial.agentRoles ?? EMPTY_AGENT_ROLES;
      if (firstPublish || !sameAgentRolesSlice(this.data.agentRoles, nextRoles)) {
        this.data.agentRoles = nextRoles;
        if (!firstPublish) this.versions.agentRoles += 1;
        changed.add('agentRoles');
      }
    }

    if ('resource' in partial || 'git' in partial || 'history' in partial) {
      const prevSig = handlersSignature(this.handlers);
      this.handlers = {
        resource: 'resource' in partial ? partial.resource : this.handlers.resource,
        git: 'git' in partial ? partial.git : this.handlers.git,
        history: 'history' in partial ? partial.history : this.handlers.history,
      };
      if (firstPublish || handlersSignature(this.handlers) !== prevSig) {
        if (!firstPublish) this.versions.handlers += 1;
        changed.add('handlers');
      }
    }

    let notifySnapshots = false;
    if ('snapshots' in partial && this.snapshots !== partial.snapshots) {
      this.snapshots = partial.snapshots;
      notifySnapshots = true;
    }

    if (changed.size > 0 || notifySnapshots) {
      this.notifySlices(changed, notifySnapshots);
    }
  }

  publish(catalog?: Catalog): void {
    if (!catalog) {
      this.clear();
      return;
    }
    this.updateSlices({
      snapshots: catalog.snapshots,
      resource: catalog.resource,
      schedules: catalog.schedules ?? [],
      worktrees: catalog.worktrees ?? [],
      git: catalog.git,
      sessions: catalog.sessions ?? [],
      history: catalog.history,
      plugins: catalog.plugins ?? [],
      machines: catalog.machines ?? [],
      members: catalog.members ?? [],
      projects: catalog.projects ?? [],
      agentRoles: catalog.agentRoles ?? EMPTY_AGENT_ROLES,
    });
  }

  private getTargetEntityRevision(queryId: string, target: ScopeTarget<PluginScope>): string | null {
    if (!this.published) return null;
    const hasHandler =
      queryId === 'gitState'
        ? Boolean(this.handlers.git)
        : queryId === 'sessionDetail' || queryId === 'sessionTurns' || queryId === 'subagentRun'
          ? Boolean(this.handlers.history)
          : Boolean(this.handlers.resource);
    const prefix = hasHandler ? '1' : '0';

    if ('sessionId' in target) {
      const session = this.data.sessions.find(
        (row) =>
          row.session.sessionId === target.sessionId && row.session.machineId === target.machineId
      );
      return `${prefix}:s:${session ? this.digestObject(session) : 'none'}`;
    }

    if ('projectId' in target) {
      const project = this.data.projects.find(
        (row) =>
          row.project.machineId === target.machineId && row.project.projectId === target.projectId
      );
      const machine = this.data.machines.find(
        (row) => row.machine.machineId === target.machineId
      );
      const worktreePart =
        queryId === 'gitState'
          ? this.data.worktrees
              .filter(
                (w) =>
                  w.rootSession.machineId === target.machineId &&
                  w.rootSession.projectId === target.projectId
              )
              .map((w) => this.digestObject(w))
              .join('|')
          : '';
      return `${prefix}:p:${machine?.presence ?? 'u'}:${project ? this.digestObject(project) : 'none'}:${worktreePart}`;
    }

    if ('machineId' in target) {
      const machine = this.data.machines.find(
        (row) => row.machine.machineId === target.machineId
      );
      return `${prefix}:m:${machine?.presence ?? 'u'}`;
    }

    return `${prefix}:w`;
  }

  bindings(signal: AbortSignal, pluginId = '', allowSnapshot = false) {
    const workspaceId = this.workspaceId;

    const subscribeSlices = (slices: readonly ReadSliceName[], fn: () => void) => {
      if (signal.aborted) return () => {};
      for (const slice of slices) {
        this.sliceListeners.get(slice)?.add(fn);
      }
      signal.addEventListener('abort', fn);
      return () => {
        for (const slice of slices) {
          this.sliceListeners.get(slice)?.delete(fn);
        }
        signal.removeEventListener('abort', fn);
      };
    };

    const subscribeSnapshots = (fn: () => void) => {
      if (signal.aborted) return () => {};
      this.snapshotListeners.add(fn);
      signal.addEventListener('abort', fn);
      return () => {
        this.snapshotListeners.delete(fn);
        signal.removeEventListener('abort', fn);
      };
    };

    const resolve = (
      target: ScopeTarget<PluginScope>,
      id: string,
      input?: unknown,
      requestSignal = signal
    ) => {
      signal.throwIfAborted();
      if (target.workspaceId !== workspaceId) throw Error('Workspace target mismatch');
      const resolver = getQueryResolver(id);
      if (!resolver) throw Error(`Workspace query unavailable: ${id}`);
      const view = this.catalogView;
      if (resolver.kind === 'async') {
        return resolver.run(view, target, input, pluginId, requestSignal);
      }
      if (!view) throw Error(`Workspace query unavailable: ${id}`);
      return resolver.run(view, target, input, pluginId);
    };

    const read: LodyClient['read'] = async <S extends PluginScope, I, O>(
      target: ScopeTarget<S>,
      query: LodyQueryDescriptor<S, I, O>,
      ...args: [void] extends [I] ? [input?: I] : [input: I]
    ) => resolve(target, query.id, args[0]) as O;

    const useLodyQuery: ClientHostBindings['useLodyQuery'] = <S extends PluginScope, I, O>(
      target: ScopeTarget<S>,
      query: LodyQueryDescriptor<S, I, O>,
      ...args: [void] extends [I] ? [input?: I] : [input: I]
    ): QueryResult<O> => {
      const resolver = getQueryResolver(query.id);
      const isAsync = resolver?.kind === 'async';
      const syncSlice = resolver?.kind === 'sync' ? resolver.slice : null;
      const key = canonicalJsonKey([target, query.id, args[0]]);

      const latestArgsRef = useRef<{
        key: CanonicalJsonKey;
        target: ScopeTarget<PluginScope>;
        id: string;
        input: unknown;
      } | null>(null);
      if (!latestArgsRef.current || latestArgsRef.current.key !== key) {
        latestArgsRef.current = { key, target, id: query.id, input: args[0] };
      }

      const slicesKey = syncSlice ?? asyncTargetSlices(query.id, target).join(',');
      const subscribe = useCallback(
        (fn: () => void) => {
          if (syncSlice) return subscribeSlices([syncSlice], fn);
          if (isAsync) {
            return subscribeSlices(
              latestArgsRef.current
                ? asyncTargetSlices(latestArgsRef.current.id, latestArgsRef.current.target)
                : ['handlers'],
              fn
            );
          }
          return () => {};
        },
        // eslint-disable-next-line react-hooks/exhaustive-deps
        [isAsync, syncSlice, slicesKey]
      );

      const getStoreSnapshot = useCallback(() => {
        if (signal.aborted) return 'aborted';
        if (syncSlice) {
          return this.published ? String(this.versions[syncSlice]) : '0';
        }
        if (isAsync && latestArgsRef.current) {
          return (
            this.getTargetEntityRevision(
              latestArgsRef.current.id,
              latestArgsRef.current.target
            ) ?? 'unready'
          );
        }
        return this.published ? '1' : '0';
      }, [isAsync, syncSlice]);

      const storeState = useSyncExternalStore(subscribe, getStoreSnapshot, getStoreSnapshot);
      const [manualRevision, setManualRevision] = useState(0);
      const refresh = useCallback(() => {
        setManualRevision((r) => r + 1);
      }, []);

      const [asyncState, setAsyncState] = useState<{
        key: CanonicalJsonKey;
        value: QueryResult<O>;
      }>();

      const runnerRef = useRef<{
        key: CanonicalJsonKey;
        controller: AbortController;
        inFlight: boolean;
        dirty: boolean;
        lastSignature: string;
      } | null>(null);

      useEffect(() => {
        if (!isAsync) return;
        const runner = {
          key,
          controller: new AbortController(),
          inFlight: false,
          dirty: false,
          lastSignature: '',
        };
        runnerRef.current = runner;
        return () => {
          runner.controller.abort();
          if (runnerRef.current === runner) {
            runnerRef.current = null;
          }
        };
      }, [isAsync, key]);

      const targetEntityRevision =
        isAsync && storeState !== 'aborted' && storeState !== 'unready' ? storeState : null;
      const targetMismatch = target.workspaceId !== workspaceId;

      useEffect(() => {
        if (!isAsync || targetEntityRevision === null || signal.aborted || targetMismatch) return;
        const runner = runnerRef.current;
        if (!runner || runner.key !== key || runner.controller.signal.aborted) return;

        const signature = `${manualRevision}:${targetEntityRevision}`;
        if (runner.lastSignature === signature) return;
        const isManualRetry = !runner.lastSignature.startsWith(`${manualRevision}:`) && manualRevision > 0;
        runner.lastSignature = signature;

        if (runner.inFlight) {
          runner.dirty = true;
          return;
        }

        const startFetch = (activeRunner: typeof runner, manual: boolean) => {
          if (activeRunner.controller.signal.aborted || signal.aborted) return;
          activeRunner.inFlight = true;
          activeRunner.dirty = false;
          const req = AbortSignal.any([signal, activeRunner.controller.signal]);
          const callArgs = latestArgsRef.current;
          if (!callArgs || callArgs.key !== key) {
            activeRunner.inFlight = false;
            return;
          }
          setAsyncState((prev) => {
            if (prev && prev.key === key) {
              if (prev.value.status === 'ready') return prev;
              if (!manual && prev.value.status === 'loading') return prev;
            }
            return { key, value: { status: 'loading' } };
          });
          Promise.resolve()
            .then(() => resolve(callArgs.target, callArgs.id, callArgs.input, req))
            .then(
              (data) => {
                if (!req.aborted) {
                  setAsyncState({
                    key,
                    value: { status: 'ready', data: data as O, refresh },
                  });
                }
              },
              (error) => {
                if (!req.aborted) {
                  setAsyncState({
                    key,
                    value: { status: 'error', message: String(error), refresh },
                  });
                }
              }
            )
            .finally(() => {
              if (runnerRef.current !== activeRunner) return;
              activeRunner.inFlight = false;
              if (activeRunner.dirty && !req.aborted) {
                startFetch(activeRunner, false);
              }
            });
        };

        startFetch(runner, isManualRetry);
      }, [isAsync, key, manualRevision, refresh, targetEntityRevision, targetMismatch]);

      const syncResult = useMemo<QueryResult<O> | null>(() => {
        if (isAsync) return null;
        if (storeState === 'aborted' || signal.aborted || targetMismatch) {
          return { status: 'unavailable', reason: 'forbidden', refresh };
        }
        if (!resolver) {
          return { status: 'unavailable', reason: 'unknown', refresh };
        }
        if (storeState === '0') {
          return { status: 'loading' };
        }
        const callArgs = latestArgsRef.current;
        if (!callArgs) return { status: 'loading' };
        try {
          return {
            status: 'ready',
            data: resolve(callArgs.target, callArgs.id, callArgs.input) as O,
            refresh,
          };
        } catch (err) {
          return {
            status: 'error',
            message: String(err),
            refresh,
          };
        }
      }, [isAsync, key, manualRevision, refresh, resolver, storeState, targetMismatch]);

      if (!isAsync) {
        return syncResult ?? { status: 'loading' };
      }
      if (storeState === 'aborted' || signal.aborted || targetMismatch) {
        return { status: 'unavailable', reason: 'forbidden', refresh };
      }
      if (targetEntityRevision === null) {
        return asyncState?.key === key && asyncState.value.status === 'ready'
          ? asyncState.value
          : { status: 'loading' };
      }
      return asyncState?.key === key ? asyncState.value : { status: 'loading' };
    };

    return {
      read,
      useLodyQuery,
      ...snapshotBindings(
        workspaceId,
        pluginId,
        signal,
        () => (allowSnapshot ? this.snapshots : undefined),
        subscribeSnapshots
      ),
    };
  }
}
