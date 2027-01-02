import { snapshotBindings, type SnapshotSource } from './raw-snapshots';
import { querySessions } from './workspace-sessions';
import { useSyncExternalStore, useEffect, useState } from 'react';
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
import type { ClientHostBindings, LodyClient } from '@lody/plugin-sdk/client';

type Catalog = {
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
  projects: readonly ProjectSummary[];
  agentRoles: { items: readonly AgentRoleSummary[]; synced: boolean };
};

type LodyQueryId = (typeof lodyQueries)[keyof typeof lodyQueries]['id'];

type QueryResolver =
  | {
      readonly kind: 'sync';
      readonly run: (
        catalog: Catalog,
        target: ScopeTarget<PluginScope>,
        input: unknown,
        pluginId: string
      ) => unknown;
    }
  | {
      readonly kind: 'async';
      readonly run: (
        catalog: Catalog | undefined,
        target: ScopeTarget<PluginScope>,
        input: unknown,
        pluginId: string,
        signal: AbortSignal
      ) => Promise<unknown>;
    };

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
    const s = catalog?.sessions?.find(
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
    run: (catalog, _target, input) => {
      const limit = (input as { limit?: number } | undefined)?.limit;
      if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1))
        throw Error('Invalid machine limit');
      return { items: structuredClone(catalog.machines?.slice(0, limit) ?? []) };
    },
  },
  projects: {
    kind: 'sync',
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
    run: (catalog) => structuredClone(catalog.agentRoles),
  },
  agentConfigs: {
    kind: 'sync',
    run: (catalog) => ({
      items: (catalog.machines ?? []).flatMap((m) =>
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
    run: (catalog) => ({ items: structuredClone(catalog.plugins ?? []) }),
  },
  members: {
    kind: 'sync',
    run: (catalog) => ({ items: structuredClone(catalog.members ?? []) }),
  },
  schedules: {
    kind: 'sync',
    run: (catalog, target, input) => ({
      items: structuredClone(
        (catalog.schedules ?? []).filter(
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
    run: (catalog, target, input, pluginId) =>
      querySessions(catalog.sessions ?? [], target, pluginId, input),
  },
  worktrees: {
    kind: 'sync',
    run: (catalog, target, input) => {
      if (!('projectId' in target)) throw Error('Project target required');
      const rows = (catalog.worktrees ?? []).filter(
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

const getQueryResolver = (id: string): QueryResolver | undefined =>
  Object.hasOwn(QUERY_RESOLVERS, id) ? QUERY_RESOLVERS[id as LodyQueryId] : undefined;

export class WorkspacePluginReads {
  private catalog?: Catalog;
  private listeners = new Set<() => void>();
  constructor(private readonly workspaceId: string) {}
  publish(catalog?: Catalog) {
    this.catalog = catalog;
    for (const fn of this.listeners) fn();
  }
  bindings(signal: AbortSignal, pluginId = '', allowSnapshot = false) {
    const subscribe = (fn: () => void) => {
      this.listeners.add(fn);
      signal.addEventListener('abort', fn);
      return () => {
        this.listeners.delete(fn);
        signal.removeEventListener('abort', fn);
      };
    };
    const snapshot = () => (signal.aborted ? undefined : this.catalog);
    const resolve = (
      target: ScopeTarget<PluginScope>,
      id: string,
      input?: unknown,
      requestSignal = signal
    ) => {
      signal.throwIfAborted();
      if (target.workspaceId !== this.workspaceId) throw Error('Workspace target mismatch');
      const resolver = getQueryResolver(id);
      if (!resolver) throw Error(`Workspace query unavailable: ${id}`);
      if (resolver.kind === 'async')
        return resolver.run(this.catalog, target, input, pluginId, requestSignal);
      if (!this.catalog) throw Error(`Workspace query unavailable: ${id}`);
      return resolver.run(this.catalog, target, input, pluginId);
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
    ) => {
      const current = useSyncExternalStore(subscribe, snapshot, snapshot);
      const resolver = getQueryResolver(query.id);
      const isAsync = resolver?.kind === 'async';
      const key = JSON.stringify([target, query.id, args[0]]);
      const [result, setResult] = useState<{
        key: string;
        catalog: typeof current;
        value: import('@lody/plugin-sdk/client').QueryResult<O>;
      }>();
      const [revision, setRevision] = useState(0);
      useEffect(() => {
        if (!isAsync || !current || signal.aborted) return;
        const controller = new AbortController();
        const req = AbortSignal.any([signal, controller.signal]);
        const [ref, id, input] = JSON.parse(key);
        const refresh = () => setRevision((r) => r + 1);
        Promise.resolve()
          .then(() => resolve(ref, id, input, req))
          .then(
            (data) => {
              if (!req.aborted)
                setResult({
                  key,
                  catalog: current,
                  value: { status: 'ready', data: data as O, refresh },
                });
            },
            (error) => {
              if (!req.aborted)
                setResult({
                  key,
                  catalog: current,
                  value: { status: 'error', message: String(error), refresh },
                });
            }
          );
        return () => controller.abort();
      }, [current, isAsync, key, revision]);
      const refresh = () => {};
      if (signal.aborted || target.workspaceId !== this.workspaceId)
        return { status: 'unavailable', reason: 'forbidden', refresh };
      if (isAsync)
        return result?.key === key && result.catalog === current
          ? result.value
          : { status: 'loading' };
      if (!this.catalog) return { status: 'loading' };
      if (!resolver) return { status: 'unavailable', reason: 'unknown', refresh };
      return {
        status: 'ready',
        data: resolve(target, query.id, args[0]) as O,
        refresh,
      };
    };
    return {
      read,
      useLodyQuery,
      ...snapshotBindings(
        this.workspaceId,
        pluginId,
        signal,
        () => (allowSnapshot ? this.catalog?.snapshots : undefined),
        subscribe
      ),
    };
  }
}
