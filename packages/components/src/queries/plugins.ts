import {
  QueryClientContext,
  queryOptions,
  useMutation,
  useQuery,
  type Query,
  type QueryClient,
} from '@tanstack/react-query';
import { useRouter, useRouterState } from '@tanstack/react-router';
import { useAtomValue } from 'jotai';
import {
  createElement,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import type { MachineId } from '@lody/shared';
import type { ScopeTarget } from '@lody/plugin-sdk';
import type { MachinePluginScope, QueryResult } from '@lody/plugin-sdk/client';

import { settingsActiveTabAtom, settingsDialogOpenAtom } from '../atoms/settings';
import type { InspectorAction } from '../components/settings/plugin-inspector';
import { machineRpcKeys } from '../lib/query-client';
import type {
  ClientCatalogInstallation,
  WorkspaceClientPlugins,
} from '../plugins/client-host-provider';
import {
  readPluginCatalog,
  type CatalogMachine,
  type RequestPlugin,
} from '../plugins/workspace-catalog';

export const PLUGIN_CATALOG_POLL_INTERVAL_MS = 2_000;

export const pluginQueryKeys = {
  all: (workspaceId: string, machineId: string) =>
    [...machineRpcKeys.machine(workspaceId, machineId), 'plugin'] as const,
  catalog: (workspaceId: string, machineId: string) =>
    [...machineRpcKeys.machine(workspaceId, machineId), 'plugin', 'catalog'] as const,
  queries: (workspaceId: string, machineId: string) =>
    [...machineRpcKeys.machine(workspaceId, machineId), 'plugin', 'query'] as const,
  pluginQueries: (workspaceId: string, machineId: string, pluginId: string) =>
    [...machineRpcKeys.machine(workspaceId, machineId), 'plugin', 'query', pluginId] as const,
  query: (
    workspaceId: string,
    machineId: string,
    pluginId: string,
    descriptorId: string,
    scope: string,
    targetKey: string,
    canonicalInputKey: string
  ) =>
    [
      ...machineRpcKeys.machine(workspaceId, machineId),
      'plugin',
      'query',
      pluginId,
      descriptorId,
      scope,
      targetKey,
      canonicalInputKey,
    ] as const,
  control: (workspaceId: string, machineId: string) =>
    [...machineRpcKeys.machine(workspaceId, machineId), 'plugin', 'control'] as const,
};

export interface MachinePluginCatalogSnapshot {
  readonly machineId: MachineId;
  readonly owner: boolean;
  readonly localOnly: boolean;
  readonly entries: readonly ClientCatalogInstallation[];
}

function isPluginQueryForWorkspacePlugin(
  query: Query,
  workspaceId: string,
  pluginId: string,
  machineId?: string
): boolean {
  const key = query.queryKey;
  return (
    key[0] === 'machine-rpc' &&
    key[1] === workspaceId &&
    (machineId === undefined || key[2] === machineId) &&
    key[3] === 'plugin' &&
    key[4] === 'query' &&
    key[5] === pluginId
  );
}

export function invalidatePluginMachineRpc(
  queryClient: QueryClient,
  workspaceId: string,
  machineId: string
): void {
  void queryClient.invalidateQueries({
    queryKey: pluginQueryKeys.all(workspaceId, machineId),
  });
}

export function invalidatePluginQueriesForPlugin(
  queryClient: QueryClient,
  workspaceId: string,
  pluginId: string,
  machineId?: string
): void {
  if (machineId !== undefined) {
    void queryClient.invalidateQueries({
      queryKey: pluginQueryKeys.pluginQueries(workspaceId, machineId, pluginId),
    });
    return;
  }
  void queryClient.invalidateQueries({
    predicate: (query) => isPluginQueryForWorkspacePlugin(query, workspaceId, pluginId),
  });
}

export function removePluginQueriesForInstallation(
  queryClient: QueryClient,
  workspaceId: string,
  pluginId: string,
  machineId?: string
): void {
  const filters =
    machineId !== undefined
      ? { queryKey: pluginQueryKeys.pluginQueries(workspaceId, machineId, pluginId) }
      : {
          predicate: (query: Query) =>
            isPluginQueryForWorkspacePlugin(query, workspaceId, pluginId),
        };
  void queryClient.cancelQueries(filters);
  queryClient.removeQueries(filters);
}

export function isTransitionalPluginInspection(
  inspection: ClientCatalogInstallation['inspection']
): boolean {
  if (!inspection) return false;
  if (inspection.phase) {
    return (
      inspection.phase === 'starting' ||
      inspection.phase === 'draining' ||
      inspection.phase === 'closing'
    );
  }
  return inspection.lifecycle === 'Starting' || inspection.lifecycle === 'Stopping';
}

export function hasActiveDaemonPluginQueryObserver(
  queryClient: QueryClient,
  workspaceId: string,
  machineId: string,
  entries: readonly ClientCatalogInstallation[] | undefined
): boolean {
  if (!entries || entries.length === 0) return false;
  const enabledPluginIds = new Set<string>();
  for (const entry of entries) {
    if (entry.enabled && entry.sourceKey !== 'workspace') {
      enabledPluginIds.add(entry.pluginId);
    }
  }
  if (enabledPluginIds.size === 0) return false;
  const cachedQueries = queryClient.getQueryCache().findAll({
    queryKey: pluginQueryKeys.queries(workspaceId, machineId),
  });
  for (const query of cachedQueries) {
    const pluginId = query.queryKey[5];
    if (
      typeof pluginId === 'string' &&
      enabledPluginIds.has(pluginId) &&
      query.getObserversCount() > 0 &&
      (query.options as { enabled?: boolean }).enabled !== false
    ) {
      return true;
    }
  }
  return false;
}

export function useObservedMachinePluginIdsKey(
  queryClient: QueryClient,
  workspaceId: string,
  machineId: string
): string {
  const getSnapshot = useCallback(() => {
    const queries = queryClient.getQueryCache().findAll({
      queryKey: pluginQueryKeys.queries(workspaceId, machineId),
    });
    const activeIds = new Set<string>();
    for (const query of queries) {
      const pluginId = query.queryKey[5];
      if (
        typeof pluginId === 'string' &&
        query.getObserversCount() > 0 &&
        (query.options as { enabled?: boolean }).enabled !== false
      ) {
        activeIds.add(pluginId);
      }
    }
    if (activeIds.size === 0) return '';
    return [...activeIds].sort().join(',');
  }, [machineId, queryClient, workspaceId]);

  const subscribe = useCallback(
    (onStoreChange: () => void) =>
      queryClient.getQueryCache().subscribe((event) => {
        if (
          event.type !== 'observerAdded' &&
          event.type !== 'observerRemoved' &&
          event.type !== 'observerOptionsUpdated' &&
          event.type !== 'added' &&
          event.type !== 'removed'
        ) {
          return;
        }
        const key = event.query.queryKey;
        if (
          key[0] === 'machine-rpc' &&
          key[1] === workspaceId &&
          key[2] === machineId &&
          key[3] === 'plugin' &&
          key[4] === 'query'
        ) {
          onStoreChange();
        }
      }),
    [machineId, queryClient, workspaceId]
  );

  return useSyncExternalStore(subscribe, getSnapshot, () => '');
}

function RouterPluginsPathnameProbe({ onChange }: { onChange: (matched: boolean) => void }) {
  const matched = useRouterState({
    select: (state) => /\/settings\/plugins(?:\/|$)/.test(state.location.pathname),
  });
  useLayoutEffect(() => {
    onChange(matched);
  }, [matched, onChange]);
  return null;
}

export function usePluginsSettingsRouteState(): {
  readonly isPluginsSettingsOpen: boolean;
  readonly routeProbe: ReactNode;
} {
  const dialogOpen = useAtomValue(settingsDialogOpenAtom);
  const activeTab = useAtomValue(settingsActiveTabAtom);
  const router = useRouter({ warn: false });
  const [routeMatched, setRouteMatched] = useState(() =>
    Boolean(router && /\/settings\/plugins(?:\/|$)/.test(router.state.location.pathname))
  );

  useEffect(() => {
    if (!router) setRouteMatched(false);
  }, [router]);

  const desktopModalOpen = dialogOpen && activeTab === 'plugins';
  return {
    isPluginsSettingsOpen: desktopModalOpen || (Boolean(router) && routeMatched),
    routeProbe: router
      ? createElement(RouterPluginsPathnameProbe, { onChange: setRouteMatched })
      : null,
  };
}

async function executePluginControlMutation<T>(
  queryClient: QueryClient,
  workspaceId: string,
  machineId: string,
  fn: () => Promise<T>
): Promise<T> {
  const mutation = queryClient.getMutationCache().build(queryClient, {
    mutationKey: pluginQueryKeys.control(workspaceId, machineId),
    mutationFn: fn,
    retry: false,
    networkMode: 'always',
  });
  try {
    return await mutation.execute(undefined);
  } finally {
    invalidatePluginMachineRpc(queryClient, workspaceId, machineId);
  }
}

function instrumentCatalogEntries(
  queryClient: QueryClient,
  workspaceId: string,
  machineId: string,
  getOwner: () => WorkspaceClientPlugins | null,
  entries: ClientCatalogInstallation[]
): ClientCatalogInstallation[] {
  return entries.map((entry) => {
    const rawControl = entry.control;
    const rawSetSecret = entry.setSecret;
    const rawWorkflowApproval = entry.workflowApproval;

    if (rawControl) {
      entry.control = (
        action: InspectorAction,
        changes?: Record<string, string | number | boolean | null>,
        projectId?: string
      ) =>
        executePluginControlMutation(queryClient, workspaceId, machineId, async () => {
          const inspection = await rawControl(action, changes, projectId);
          getOwner()?.applyMachineInspection(entry.sourceKey, entry.pluginId, inspection);
          return inspection;
        });
    }

    if (rawSetSecret) {
      entry.setSecret = (fieldKey: string, value: string) =>
        executePluginControlMutation(queryClient, workspaceId, machineId, async () => {
          const inspection = await rawSetSecret(fieldKey, value);
          if (inspection) {
            getOwner()?.applyMachineInspection(entry.sourceKey, entry.pluginId, inspection);
          }
          return inspection;
        });
    }

    if (rawWorkflowApproval) {
      entry.workflowApproval = (...approvalArgs) =>
        executePluginControlMutation(queryClient, workspaceId, machineId, () =>
          rawWorkflowApproval(...approvalArgs)
        );
    }

    return entry;
  });
}

export function pluginCatalogQueryOptions(args: {
  queryClient: QueryClient;
  workspaceId: string;
  target: CatalogMachine;
  requestPlugin: RequestPlugin | null;
  makeRegistry: (entry: ClientCatalogInstallation) => ClientCatalogInstallation['registry'];
  getOwner: () => WorkspaceClientPlugins | null;
  enabled: boolean;
  isPluginsSettingsOpen: boolean;
}) {
  const {
    queryClient,
    workspaceId,
    target,
    requestPlugin,
    makeRegistry,
    getOwner,
    enabled,
    isPluginsSettingsOpen,
  } = args;

  return queryOptions<MachinePluginCatalogSnapshot>({
    queryKey: pluginQueryKeys.catalog(workspaceId, target.machineId),
    enabled: Boolean(enabled && workspaceId && requestPlugin),
    staleTime: 0,
    refetchIntervalInBackground: false,
    refetchInterval: (query) => {
      if (isPluginsSettingsOpen) return PLUGIN_CATALOG_POLL_INTERVAL_MS;
      const entries = query.state.data?.entries;
      if (entries?.some((entry) => isTransitionalPluginInspection(entry.inspection))) {
        return PLUGIN_CATALOG_POLL_INTERVAL_MS;
      }
      if (hasActiveDaemonPluginQueryObserver(queryClient, workspaceId, target.machineId, entries)) {
        return PLUGIN_CATALOG_POLL_INTERVAL_MS;
      }
      return false;
    },
    queryFn: async () => {
      if (!requestPlugin) {
        throw new Error('Plugin transport unavailable');
      }
      try {
        const rawEntries = await readPluginCatalog(
          workspaceId,
          target,
          requestPlugin,
          makeRegistry
        );
        const entries = instrumentCatalogEntries(
          queryClient,
          workspaceId,
          target.machineId,
          getOwner,
          rawEntries
        );
        return {
          machineId: target.machineId,
          owner: target.owner,
          localOnly: false,
          entries,
        };
      } catch (error) {
        if (
          typeof error === 'object' &&
          error !== null &&
          'code' in error &&
          error.code === 'local_only'
        ) {
          return {
            machineId: target.machineId,
            owner: target.owner,
            localOnly: true,
            entries: [],
          };
        }
        throw error;
      }
    },
  });
}

export function usePluginControlMutation<TVariables, TResult>(args: {
  queryClient?: QueryClient;
  workspaceId: string;
  machineId: string;
  mutationFn: (variables: TVariables) => Promise<TResult>;
}) {
  const ambient = useContext(QueryClientContext);
  const client = args.queryClient ?? ambient;
  return useMutation(
    {
      mutationKey: pluginQueryKeys.control(args.workspaceId, args.machineId),
      mutationFn: args.mutationFn,
      onSettled: () => {
        if (client) {
          invalidatePluginMachineRpc(client, args.workspaceId, args.machineId);
        }
      },
    },
    client ?? undefined
  );
}

export function usePluginRpcQuery<TOutput>(args: {
  fallbackQueryClient: QueryClient;
  workspaceId: string;
  pluginId: string;
  signal: AbortSignal;
  target: ScopeTarget<MachinePluginScope>;
  descriptorId: string;
  scope: string;
  targetKey: string;
  canonicalInputKey: string;
  fetchFn: (signal: AbortSignal) => Promise<TOutput>;
}): QueryResult<TOutput> {
  const {
    fallbackQueryClient,
    workspaceId,
    pluginId,
    signal,
    target,
    descriptorId,
    scope,
    targetKey,
    canonicalInputKey,
    fetchFn,
  } = args;

  const ambientClient = useContext(QueryClientContext);
  const queryClient = ambientClient ?? fallbackQueryClient;

  const isAborted = useSyncExternalStore(
    useCallback(
      (onAbort: () => void) => {
        if (signal.aborted) return () => {};
        signal.addEventListener('abort', onAbort, { once: true });
        return () => signal.removeEventListener('abort', onAbort);
      },
      [signal]
    ),
    () => signal.aborted,
    () => signal.aborted
  );

  const forbidden = isAborted || target.workspaceId !== workspaceId;
  const queryKey = pluginQueryKeys.query(
    workspaceId,
    target.machineId,
    pluginId,
    descriptorId,
    scope,
    targetKey,
    canonicalInputKey
  );

  const query = useQuery<TOutput>(
    {
      queryKey,
      enabled: !forbidden,
      staleTime: 0,
      retry: false,
      queryFn: async ({ signal: querySignal }) => {
        const reqSignal = AbortSignal.any([signal, querySignal]);
        reqSignal.throwIfAborted();
        return fetchFn(reqSignal);
      },
    },
    queryClient
  );

  const refetch = query.refetch;
  const refresh = useCallback(() => {
    if (!forbidden && !signal.aborted) {
      void refetch();
    }
  }, [forbidden, refetch, signal]);

  if (forbidden) {
    return { status: 'unavailable', reason: 'forbidden', refresh };
  }

  if (query.status === 'success') {
    return { status: 'ready', data: query.data, refresh };
  }

  if (query.status === 'error') {
    if (query.fetchStatus === 'fetching') {
      return { status: 'loading' };
    }
    const code = (query.error as { code?: unknown } | null)?.code;
    if (code === 'forbidden' || code === 'machine_offline' || code === 'not_found') {
      return { status: 'unavailable', reason: code, refresh };
    }
    return { status: 'error', message: String(query.error), refresh };
  }

  return { status: 'loading' };
}
