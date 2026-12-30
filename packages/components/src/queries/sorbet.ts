import {
  queryOptions,
  useMutation,
  useMutationState,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { useCallback, useMemo } from 'react';
import type { AgentConfigId, MachineId } from '@lody/shared';
import type {
  SorbetConfigurePluginEntryInput,
  SorbetHostSettings,
  SorbetHostSettingsUpdate,
  SorbetPluginEntryConfig,
  SorbetPluginScanDiagnostic,
  SorbetPluginScanResult,
  SorbetPluginScanSource,
  SorbetPluginWorkspaceConfig,
  SorbetPluginsConfig,
  SorbetScannedPluginEntry,
} from '@lody/shared/local-machine-rpc';

import type { WorkspaceRuntime } from '@/atoms/runtime';
import type { AuthenticationMethod } from '@/components/harness/catalog';
import type {
  Credential,
  CustomProvider,
  EndpointProtocol,
  HostSettingsStatus,
  SorbetModel,
} from '@/components/harness/store';
import { machineRpcKeys } from '@/lib/query-client';

export type SorbetStoreStatus =
  | 'loading'
  | 'ready'
  | 'error'
  | 'unsupported'
  | 'unreachable'
  | 'mirrored'
  | 'no-agent'
  | 'no-runtime';

export type SorbetAuthCatalogStatus = 'loading' | 'ready' | 'error' | 'unsupported';

export type SorbetAuthCatalogResult =
  | { supported: true; methods: AuthenticationMethod[] }
  | { supported: false; methods: AuthenticationMethod[] };

/** The wire name for a stored key; the harness calls the same thing `key`. */
const wireMethod = (type: string): Credential['method'] =>
  type === 'oauth' ? 'oauth' : type === 'local' ? 'local' : 'key';

/**
 * One stored credential as a drawn row. Shared by the RPC read and the mirror
 * read so a plaintext workspace and the desktop cannot describe the same stored
 * key differently.
 */
export function credentialRows(
  credentials: readonly { providerId: string; type: string }[]
): Record<string, Credential> {
  const rows: Record<string, Credential> = {};
  for (const credential of credentials) {
    rows[credential.providerId] = {
      provider: credential.providerId,
      method: wireMethod(credential.type),
      account:
        credential.type === 'oauth'
          ? 'Signed in'
          : credential.type === 'local'
            ? 'Local'
            : 'API key',
      addedAt: Date.now(),
    };
  }
  return rows;
}

/**
 * Applies a Host-settings update patch with the same merge/clear semantics as
 * the daemon's `JsonSorbetHostSettingsStore` (`null` on model refs clears them).
 */
export function applySorbetHostSettingsPatch(
  base: SorbetHostSettings,
  patch: SorbetHostSettingsUpdate
): SorbetHostSettings {
  const next: SorbetHostSettings = { ...base };
  if (patch.locale === null) {
    delete next.locale;
  } else if (patch.locale !== undefined) {
    next.locale = patch.locale;
  }
  if (patch.sandboxMode !== undefined) {
    next.sandboxMode = patch.sandboxMode;
  }
  if (patch.permissionModeCeiling !== undefined) {
    next.permissionModeCeiling = patch.permissionModeCeiling;
  }
  if (patch.network !== undefined) {
    next.network = {
      ...base.network,
      ...patch.network,
    };
  }
  if (patch.defaultModel === null) {
    delete next.defaultModel;
  } else if (patch.defaultModel !== undefined) {
    next.defaultModel = patch.defaultModel;
  }
  if (patch.approvalReviewer === null) {
    delete next.approvalReviewer;
  } else if (patch.approvalReviewer !== undefined) {
    next.approvalReviewer = patch.approvalReviewer;
  }
  if (patch.defaultChildModel === null) {
    delete next.defaultChildModel;
  } else if (patch.defaultChildModel !== undefined) {
    next.defaultChildModel = patch.defaultChildModel;
  }
  if (patch.harnessFeedback !== undefined) {
    next.harnessFeedback = {
      ...base.harnessFeedback,
      ...patch.harnessFeedback,
    };
  }
  if (patch.tools !== undefined) {
    next.tools = patch.tools;
  }
  return next;
}

export const sorbetQueryKeys = {
  all: (workspaceId: string, machineId: string) =>
    [...machineRpcKeys.machine(workspaceId, machineId), 'sorbet'] as const,
  authCatalog: (workspaceId: string, machineId: string) =>
    [...machineRpcKeys.machine(workspaceId, machineId), 'sorbet', 'auth-catalog'] as const,
  hostSettings: (workspaceId: string, machineId: string) =>
    [...machineRpcKeys.machine(workspaceId, machineId), 'sorbet', 'host-settings'] as const,
  hostSettingsUpdate: (workspaceId: string, machineId: string) =>
    [
      ...machineRpcKeys.machine(workspaceId, machineId),
      'sorbet',
      'host-settings',
      'update',
    ] as const,
  pluginsScan: (workspaceId: string, machineId: string, workspaces: readonly string[] = []) =>
    [
      ...machineRpcKeys.machine(workspaceId, machineId),
      'sorbet',
      'plugins-scan',
      ...workspaces,
    ] as const,
  pluginsMutate: (workspaceId: string, machineId: string) =>
    [...machineRpcKeys.machine(workspaceId, machineId), 'sorbet', 'plugins', 'mutate'] as const,
  store: (workspaceId: string, machineId: string, configId: AgentConfigId) =>
    [...machineRpcKeys.machine(workspaceId, machineId), 'sorbet', 'store', configId] as const,
  credentials: (workspaceId: string, machineId: string, configId: AgentConfigId) =>
    [
      ...machineRpcKeys.machine(workspaceId, machineId),
      'sorbet',
      'store',
      configId,
      'credentials',
    ] as const,
  providers: (workspaceId: string, machineId: string, configId: AgentConfigId) =>
    [
      ...machineRpcKeys.machine(workspaceId, machineId),
      'sorbet',
      'store',
      configId,
      'providers',
    ] as const,
  models: (workspaceId: string, machineId: string, configId: AgentConfigId) =>
    [
      ...machineRpcKeys.machine(workspaceId, machineId),
      'sorbet',
      'store',
      configId,
      'models',
    ] as const,
};

export function sorbetAuthCatalogQueryOptions(args: {
  runtime: WorkspaceRuntime | null;
  workspaceId: string;
  machineId: MachineId | null;
  enabled: boolean;
}) {
  const { runtime, workspaceId, machineId, enabled } = args;
  return queryOptions<SorbetAuthCatalogResult>({
    queryKey: sorbetQueryKeys.authCatalog(workspaceId, machineId ?? ''),
    enabled: Boolean(enabled && runtime && machineId),
    queryFn: async () => {
      if (!runtime || !machineId) {
        throw new Error('Authentication directory unavailable');
      }
      const result = await runtime.requestLocalSorbetCredentials(machineId, {
        method: 'sorbet/credentials-list',
        params: {},
      });
      if (result.type !== 'sorbet/credentials-list' || !result.authenticationMethods) {
        return { supported: false, methods: [] };
      }
      return { supported: true, methods: result.authenticationMethods };
    },
  });
}

export function sorbetCredentialsQueryOptions(args: {
  runtime: WorkspaceRuntime | null;
  workspaceId: string;
  machineId: MachineId | null;
  configId: AgentConfigId | null;
  enabled: boolean;
}) {
  const { runtime, workspaceId, machineId, configId, enabled } = args;
  return queryOptions<Record<string, Credential>>({
    queryKey: sorbetQueryKeys.credentials(
      workspaceId,
      machineId ?? '',
      (configId ?? '') as AgentConfigId
    ),
    enabled: Boolean(enabled && runtime && machineId && configId),
    queryFn: async () => {
      if (!runtime || !machineId || !configId) {
        throw new Error('Sorbet credentials unavailable');
      }
      const result = await runtime.requestLocalSorbetCredentials(machineId, {
        method: 'sorbet/credentials-list',
        params: { configId },
      });
      if (result.type !== 'sorbet/credentials-list') {
        throw new Error('Unexpected credentials response');
      }
      return credentialRows(result.credentials);
    },
  });
}

export function sorbetProvidersQueryOptions(args: {
  runtime: WorkspaceRuntime | null;
  workspaceId: string;
  machineId: MachineId | null;
  configId: AgentConfigId | null;
  enabled: boolean;
}) {
  const { runtime, workspaceId, machineId, configId, enabled } = args;
  return queryOptions<CustomProvider[]>({
    queryKey: sorbetQueryKeys.providers(
      workspaceId,
      machineId ?? '',
      (configId ?? '') as AgentConfigId
    ),
    enabled: Boolean(enabled && runtime && machineId && configId),
    queryFn: async () => {
      if (!runtime || !machineId || !configId) {
        throw new Error('Sorbet providers unavailable');
      }
      const result = await runtime.requestLocalSorbetProviders(machineId, {
        method: 'sorbet/providers-list',
        params: { configId },
      });
      if (result.type !== 'sorbet/providers-list') {
        throw new Error('Unexpected providers response');
      }
      return result.providers.map((provider) => ({
        id: provider.id,
        name: provider.name,
        protocol: provider.protocol as EndpointProtocol,
        baseUrl: provider.baseUrl,
        models: provider.models.map((model) => ({ id: model.id, name: model.name })),
      }));
    },
  });
}

export function sorbetModelsQueryOptions(args: {
  runtime: WorkspaceRuntime | null;
  workspaceId: string;
  machineId: MachineId | null;
  configId: AgentConfigId | null;
  enabled: boolean;
}) {
  const { runtime, workspaceId, machineId, configId, enabled } = args;
  return queryOptions<SorbetModel[]>({
    queryKey: sorbetQueryKeys.models(
      workspaceId,
      machineId ?? '',
      (configId ?? '') as AgentConfigId
    ),
    enabled: Boolean(enabled && runtime && machineId && configId),
    queryFn: async () => {
      if (!runtime || !machineId || !configId) {
        throw new Error('Sorbet models unavailable');
      }
      const result = await runtime.requestLocalSorbetProviders(machineId, {
        method: 'sorbet/models-list',
        params: { configId },
      });
      if (result.type !== 'sorbet/models-list') {
        throw new Error('Unexpected models response');
      }
      return result.models;
    },
  });
}

export function sorbetHostSettingsQueryOptions(args: {
  runtime: WorkspaceRuntime | null;
  workspaceId: string;
  machineId: MachineId | null;
  enabled: boolean;
}) {
  const { runtime, workspaceId, machineId, enabled } = args;
  return queryOptions<SorbetHostSettings>({
    queryKey: sorbetQueryKeys.hostSettings(workspaceId, machineId ?? ''),
    enabled: Boolean(enabled && runtime && machineId),
    queryFn: async () => {
      if (!runtime || !machineId) {
        throw new Error('Host settings unavailable');
      }
      const result = await runtime.requestLocalSorbetHostSettings(machineId, {
        method: 'sorbet/host-settings-get',
        params: {},
      });
      if (result.type !== 'sorbet/host-settings-get') {
        throw new Error('Unexpected host settings response');
      }
      return result.settings;
    },
  });
}

/**
 * Reads Sorbet's machine-wide Host settings and overlays any pending serialized
 * update patches from the shared MutationCache, giving frame-0 optimistic UI
 * without polluting the verified server cache or dropping rapid clicks.
 */
export function useSorbetHostSettingsQuery(args: {
  runtime: WorkspaceRuntime | null;
  workspaceId: string;
  machineId: MachineId | null;
  effectiveLoading: boolean;
  hostSettingsCapable: boolean;
  hostFeedbackCapable: boolean;
  hostClearCapable: boolean;
  hostLocaleCapable: boolean;
  hostToolsCapable: boolean;
}) {
  const {
    runtime,
    workspaceId,
    machineId,
    effectiveLoading,
    hostSettingsCapable,
    hostFeedbackCapable,
    hostClearCapable,
    hostLocaleCapable,
    hostToolsCapable,
  } = args;
  const queryClient = useQueryClient();
  const canAsk = !effectiveLoading && Boolean(runtime && machineId && hostSettingsCapable);
  const queryKey = sorbetQueryKeys.hostSettings(workspaceId, machineId ?? '');
  const mutationKey = sorbetQueryKeys.hostSettingsUpdate(workspaceId, machineId ?? '');

  const query = useQuery(
    sorbetHostSettingsQueryOptions({
      runtime,
      workspaceId,
      machineId,
      enabled: canAsk,
    })
  );

  const pendingPatches = useMutationState({
    filters: { mutationKey, status: 'pending' },
    select: (mutation) => mutation.state.variables as SorbetHostSettingsUpdate,
  });

  const updateMutation = useMutation({
    mutationKey,
    // FIFO serial execution per machine prevents concurrent RPC races without
    // dropping clicks during in-flight writes.
    scope: { id: `sorbet-host-settings:${workspaceId}:${machineId ?? ''}` },
    mutationFn: async (patch: SorbetHostSettingsUpdate) => {
      if (!runtime || !machineId || !hostSettingsCapable) {
        throw new Error('This machine does not support Host settings');
      }
      // Cancel any in-flight host-settings-get right before this queued write hits
      // the wire so an older GET response can never overwrite the write's result.
      await queryClient.cancelQueries({ queryKey });
      const result = await runtime.requestLocalSorbetHostSettings(machineId, {
        method: 'sorbet/host-settings-update',
        params: { patch },
      });
      return result.settings;
    },
    onSuccess: (settings, patch) => {
      queryClient.setQueryData<SorbetHostSettings>(queryKey, (previous) =>
        // Older v2-v5 daemons omit harnessFeedback on non-feedback writes; preserve
        // the previously read value so Support does not falsely report an outdated daemon.
        settings.harnessFeedback === undefined &&
        patch.harnessFeedback === undefined &&
        previous?.harnessFeedback !== undefined
          ? { ...settings, harnessFeedback: previous.harnessFeedback }
          : settings
      );
    },
    onError: () => {
      // An interrupted write may still have landed on the machine; once no newer
      // write is queued behind this one, re-read only host settings to settle truth.
      if (queryClient.isMutating({ mutationKey }) <= 1) {
        void queryClient.invalidateQueries({ queryKey });
      }
    },
  });

  const effectiveSettings = useMemo<SorbetHostSettings | null>(() => {
    if (!canAsk) return null;
    if (query.data === undefined) return null;
    if (pendingPatches.length === 0) return query.data;
    return pendingPatches.reduce<SorbetHostSettings>(
      (acc, patch) => applySorbetHostSettingsPatch(acc, patch),
      query.data
    );
  }, [canAsk, pendingPatches, query.data]);

  const status: HostSettingsStatus = effectiveLoading
    ? 'loading'
    : !canAsk
      ? 'unsupported'
      : query.data !== undefined
        ? query.isError
          ? 'error'
          : 'ready'
        : query.isError
          ? 'error'
          : 'loading';

  const supported = !effectiveLoading && canAsk;
  const feedbackSupported =
    supported &&
    hostFeedbackCapable &&
    (effectiveSettings === null || effectiveSettings.harnessFeedback !== undefined);
  const clearSupported = supported && hostClearCapable;
  const localeSupported = supported && hostLocaleCapable;
  const toolsSupported = supported && hostToolsCapable;

  const mutateAsync = updateMutation.mutateAsync;
  const refetch = query.refetch;
  const update = useCallback(
    (patch: SorbetHostSettingsUpdate) => mutateAsync(patch).then(() => undefined),
    [mutateAsync]
  );
  const retry = useCallback(() => {
    if (canAsk) {
      void refetch();
    }
  }, [canAsk, refetch]);

  const saving = pendingPatches.length > 0;

  return useMemo(
    () => ({
      settings: effectiveSettings,
      supported,
      status,
      feedbackSupported,
      clearSupported,
      localeSupported,
      toolsSupported,
      saving,
      update,
      retry,
    }),
    [
      clearSupported,
      effectiveSettings,
      feedbackSupported,
      localeSupported,
      retry,
      saving,
      status,
      supported,
      toolsSupported,
      update,
    ]
  );
}

export type SorbetPluginsStatus = 'loading' | 'ready' | 'error' | 'unsupported';

type SorbetPluginsMutation =
  | { kind: 'update-config'; patch: SorbetPluginsConfig }
  | { kind: 'configure-entry'; input: SorbetConfigurePluginEntryInput };

/** A scanned entry plus the canonical folder that produced a `pi:workspace:` entry. */
export type SorbetPluginEntryView = SorbetScannedPluginEntry & {
  readonly workspace?: string;
};

export type SorbetPluginScanView = Omit<SorbetPluginScanResult, 'entries'> & {
  readonly entries: readonly SorbetPluginEntryView[];
};

/**
 * Merges one machine's per-folder scans into the single view the panel reads.
 * Primary and user entries repeat in every report and appear once; workspace
 * entries keep their folder so toggling targets the right `plugins.json` key.
 */
export function mergeSorbetPluginScans(
  reports: readonly SorbetPluginScanResult[]
): SorbetPluginScanView {
  const first = reports[0];
  if (first === undefined) throw new Error('No plugin scan result');
  const sources: SorbetPluginScanSource[] = [];
  const sourceKeys = new Set<string>();
  const entries: SorbetPluginEntryView[] = [];
  const entryKeys = new Set<string>();
  const diagnostics: SorbetPluginScanDiagnostic[] = [];
  const diagnosticKeys = new Set<string>();
  for (const report of reports) {
    for (const source of report.sources) {
      const key = `${source.id}\u0000${source.canonicalPath}`;
      if (sourceKeys.has(key)) continue;
      sourceKeys.add(key);
      sources.push(source);
    }
    for (const entry of report.entries) {
      const workspace = entry.sourceId === 'pi-workspace' ? report.workspace : undefined;
      const key = `${entry.sourceId}\u0000${entry.entryId}\u0000${workspace ?? ''}`;
      if (entryKeys.has(key)) continue;
      entryKeys.add(key);
      entries.push(workspace === undefined ? entry : { ...entry, workspace });
    }
    for (const diagnostic of report.diagnostics) {
      const key = JSON.stringify([
        diagnostic.severity,
        diagnostic.code,
        diagnostic.message,
        diagnostic.sourceId ?? null,
        diagnostic.entryId ?? null,
        diagnostic.path ?? null,
      ]);
      if (diagnosticKeys.has(key)) continue;
      diagnosticKeys.add(key);
      diagnostics.push(diagnostic);
    }
  }
  return {
    dataDirectory: first.dataDirectory,
    ...(reports.length === 1 && first.workspace !== undefined
      ? { workspace: first.workspace }
      : {}),
    config: first.config,
    sources,
    entries,
    diagnostics,
  };
}

function configuredEntryEnabled(
  config: SorbetPluginsConfig,
  entry: Pick<SorbetPluginEntryView, 'entryId' | 'workspace'>
): boolean | undefined {
  const workspaceEntry =
    entry.workspace === undefined
      ? undefined
      : config.workspaces?.[entry.workspace]?.entries?.[entry.entryId];
  return workspaceEntry?.enabled ?? config.entries?.[entry.entryId]?.enabled;
}

function overlayPluginsConfig(
  base: SorbetPluginScanView,
  config: SorbetPluginsConfig
): SorbetPluginScanView {
  const sources = base.sources.map((source) => {
    if (source.kind === 'pi-user' && config.discovery?.piUser !== undefined) {
      return { ...source, enabled: config.discovery.piUser };
    }
    if (source.kind === 'pi-workspace' && config.discovery?.piWorkspace !== undefined) {
      return { ...source, enabled: config.discovery.piWorkspace };
    }
    return source;
  });
  const sourceEnabledById = new Map(sources.map((source) => [source.id, source.enabled]));
  const entries = base.entries.map((entry) => {
    const sourceEnabled = sourceEnabledById.get(entry.sourceId) ?? true;
    const defaultEnabled = entry.sourceId === 'primary';
    const configured = configuredEntryEnabled(config, entry);
    const effectiveEnabled =
      sourceEnabled && entry.status !== 'invalid' && (configured ?? defaultEnabled);
    const updated: SorbetPluginEntryView = { ...entry, effectiveEnabled };
    if (configured === undefined) delete updated.configuredEnabled;
    else updated.configuredEnabled = configured;
    return updated;
  });
  return { ...base, config, sources, entries };
}

function withEntryEnabled(
  config: SorbetPluginsConfig,
  input: Pick<SorbetConfigurePluginEntryInput, 'entryId' | 'workspace' | 'enabled'>
): SorbetPluginsConfig {
  const { entryId, workspace, enabled } = input;
  if (enabled === undefined) return config;
  const applyEnabled = (
    current: SorbetPluginEntryConfig | undefined
  ): SorbetPluginEntryConfig | undefined => {
    const entry: { enabled?: boolean; config?: SorbetPluginEntryConfig['config'] } =
      current === undefined ? {} : { ...current };
    if (enabled === null) delete entry.enabled;
    else entry.enabled = enabled;
    return entry.enabled === undefined && entry.config === undefined
      ? undefined
      : (entry as SorbetPluginEntryConfig);
  };
  const next: {
    discovery?: SorbetPluginsConfig['discovery'];
    entries?: Record<string, SorbetPluginEntryConfig>;
    workspaces?: Record<string, SorbetPluginWorkspaceConfig>;
  } = {
    ...config,
    ...(config.entries === undefined ? {} : { entries: { ...config.entries } }),
    ...(config.workspaces === undefined ? {} : { workspaces: { ...config.workspaces } }),
  };
  if (workspace === undefined) {
    const entries = { ...(next.entries ?? {}) };
    const updated = applyEnabled(entries[entryId]);
    if (updated === undefined) delete entries[entryId];
    else entries[entryId] = updated;
    if (Object.keys(entries).length === 0) delete next.entries;
    else next.entries = entries;
    return next;
  }
  const workspaces = { ...(next.workspaces ?? {}) };
  const workspaceConfig = workspaces[workspace];
  const entries = { ...(workspaceConfig?.entries ?? {}) };
  const updated = applyEnabled(entries[entryId]);
  if (updated === undefined) delete entries[entryId];
  else entries[entryId] = updated;
  if (Object.keys(entries).length === 0) delete workspaces[workspace];
  else workspaces[workspace] = { entries };
  if (Object.keys(workspaces).length === 0) delete next.workspaces;
  else next.workspaces = workspaces;
  return next;
}

/**
 * Optimistically overlays pending plugin configuration mutations onto a scan
 * snapshot without mutating the verified TanStack Query server cache.
 */
export function applySorbetPluginsMutation(
  base: SorbetPluginScanView,
  mutation: SorbetPluginsMutation
): SorbetPluginScanView {
  if (mutation.kind === 'update-config') {
    const nextConfig: SorbetPluginsConfig = {
      ...base.config,
      ...mutation.patch,
      ...(mutation.patch.discovery
        ? { discovery: { ...base.config.discovery, ...mutation.patch.discovery } }
        : {}),
    };
    return overlayPluginsConfig(base, nextConfig);
  }
  if (mutation.input.enabled === undefined) return base;
  return overlayPluginsConfig(base, withEntryEnabled(base.config, mutation.input));
}

export function sorbetPluginsScanQueryOptions(args: {
  runtime: WorkspaceRuntime | null;
  workspaceId: string;
  machineId: MachineId | null;
  enabled: boolean;
  workspaces?: readonly string[];
  includeCompatibility?: boolean;
}) {
  const { runtime, workspaceId, machineId, enabled } = args;
  const workspaces = args.workspaces ?? [];
  const includeCompatibility = args.includeCompatibility === true;
  return queryOptions<SorbetPluginScanView>({
    queryKey: sorbetQueryKeys.pluginsScan(workspaceId, machineId ?? '', workspaces),
    enabled: Boolean(enabled && runtime?.requestLocalSorbetPlugins && machineId),
    queryFn: async () => {
      const requestLocalSorbetPlugins = runtime?.requestLocalSorbetPlugins;
      if (!requestLocalSorbetPlugins || !machineId) {
        throw new Error('Sorbet plugins unavailable');
      }
      const scan = async (workspace: string | undefined): Promise<SorbetPluginScanResult> => {
        const result = await requestLocalSorbetPlugins(machineId, {
          method: 'sorbet/plugins-scan',
          params: {
            ...(workspace === undefined ? {} : { workspace }),
            ...(includeCompatibility ? { includeCompatibility: true as const } : {}),
          },
        });
        if (result.type !== 'sorbet/plugins-scan') {
          throw new Error('Unexpected plugins scan response');
        }
        return result.scan;
      };
      const reports =
        workspaces.length === 0
          ? [await scan(undefined)]
          : await Promise.all(workspaces.map((workspace) => scan(workspace)));
      return mergeSorbetPluginScans(reports);
    },
  });
}

/**
 * Scans external Sorbet & Pi plugins on the selected machine and serializes
 * `plugins.json` mutations through the shared TanStack MutationCache.
 */
export function useSorbetPluginsQuery(args: {
  runtime: WorkspaceRuntime | null;
  workspaceId: string;
  machineId: MachineId | null;
  effectiveLoading: boolean;
  pluginsCapable: boolean;
  workspaces?: readonly string[];
  includeCompatibility?: boolean;
}) {
  const {
    runtime,
    workspaceId,
    machineId,
    effectiveLoading,
    pluginsCapable,
    workspaces = [],
    includeCompatibility = false,
  } = args;
  const queryClient = useQueryClient();
  const canAsk =
    !effectiveLoading && Boolean(runtime?.requestLocalSorbetPlugins && machineId && pluginsCapable);
  const queryKey = sorbetQueryKeys.pluginsScan(workspaceId, machineId ?? '', workspaces);
  const mutationKey = sorbetQueryKeys.pluginsMutate(workspaceId, machineId ?? '');

  const query = useQuery(
    sorbetPluginsScanQueryOptions({
      runtime,
      workspaceId,
      machineId,
      enabled: canAsk,
      workspaces,
      includeCompatibility,
    })
  );

  const pendingMutations = useMutationState({
    filters: { mutationKey, status: 'pending' },
    select: (mutation) => mutation.state.variables as SorbetPluginsMutation,
  });

  const mutation = useMutation({
    mutationKey,
    scope: { id: `sorbet-plugins:${workspaceId}:${machineId ?? ''}` },
    mutationFn: async (op: SorbetPluginsMutation) => {
      if (!runtime?.requestLocalSorbetPlugins || !machineId || !pluginsCapable) {
        throw new Error('This machine does not support external plugin configuration');
      }
      await queryClient.cancelQueries({ queryKey });
      if (op.kind === 'update-config') {
        const result = await runtime.requestLocalSorbetPlugins(machineId, {
          method: 'sorbet/plugins-config-update',
          params: { patch: op.patch },
        });
        if (result.type !== 'sorbet/plugins-config-update') {
          throw new Error('Unexpected plugins config update response');
        }
        return result.config;
      }
      const result = await runtime.requestLocalSorbetPlugins(machineId, {
        method: 'sorbet/plugins-entry-configure',
        params: op.input,
      });
      if (result.type !== 'sorbet/plugins-entry-configure') {
        throw new Error('Unexpected plugin entry configure response');
      }
      return result.config;
    },
    onSettled: () => {
      if (queryClient.isMutating({ mutationKey }) <= 1) {
        void queryClient.invalidateQueries({ queryKey });
      }
    },
  });

  const effectiveScan = useMemo<SorbetPluginScanView | null>(() => {
    if (!canAsk || query.data === undefined) return null;
    if (pendingMutations.length === 0) return query.data;
    return pendingMutations.reduce<SorbetPluginScanView>(
      (acc, op) => applySorbetPluginsMutation(acc, op),
      query.data
    );
  }, [canAsk, pendingMutations, query.data]);

  const status: SorbetPluginsStatus = effectiveLoading
    ? 'loading'
    : !canAsk
      ? 'unsupported'
      : query.data !== undefined
        ? query.isError
          ? 'error'
          : 'ready'
        : query.isError
          ? 'error'
          : 'loading';

  const supported = !effectiveLoading && canAsk;
  const mutateAsync = mutation.mutateAsync;
  const refetch = query.refetch;

  const updateConfig = useCallback(
    (patch: SorbetPluginsConfig) =>
      mutateAsync({ kind: 'update-config', patch }).then(() => undefined),
    [mutateAsync]
  );
  const configureEntry = useCallback(
    (input: SorbetConfigurePluginEntryInput) =>
      mutateAsync({ kind: 'configure-entry', input }).then(() => undefined),
    [mutateAsync]
  );
  const rescan = useCallback(() => {
    if (canAsk) {
      void refetch();
    }
  }, [canAsk, refetch]);

  const saving = pendingMutations.length > 0;
  const rescanning = query.isFetching && !query.isPending;

  return useMemo(
    () => ({
      scan: effectiveScan,
      supported,
      status,
      saving,
      rescanning,
      rescan,
      updateConfig,
      configureEntry,
    }),
    [configureEntry, effectiveScan, rescan, rescanning, saving, status, supported, updateConfig]
  );
}
