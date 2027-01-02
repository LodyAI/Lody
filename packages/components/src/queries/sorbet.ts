import {
  queryOptions,
  useMutation,
  useMutationState,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { useCallback, useMemo, useRef } from 'react';
import type { AgentConfigId, MachineId } from '@lody/shared';
import type {
  SorbetConfigurePluginEntryInput,
  SorbetHostSettings,
  SorbetHostSettingsUpdate,
  SorbetPluginScanResult,
  SorbetPluginsConfig,
  SorbetScannedPluginEntry,
} from '@lody/shared/local-machine-rpc';

import type { WorkspaceRuntime } from '@/atoms/runtime';
import type { AuthenticationMethod } from '@/components/harness/catalog';
import type {
  ConfigurableEndpoint,
  Credential,
  CustomProvider,
  EndpointAuthMode,
  EndpointKind,
  EndpointProtocol,
  HostSettingsStatus,
  LocalGatewayProbeResult,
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
  pluginsScan: (workspaceId: string, machineId: string) =>
    [...machineRpcKeys.machine(workspaceId, machineId), 'sorbet', 'plugins-scan'] as const,
  pluginsConfig: (workspaceId: string, machineId: string) =>
    [...machineRpcKeys.machine(workspaceId, machineId), 'sorbet', 'plugins-config'] as const,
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
  providerEndpoints: (workspaceId: string, machineId: string) =>
    [...machineRpcKeys.machine(workspaceId, machineId), 'sorbet', 'provider-endpoints'] as const,
  localProbe: (workspaceId: string, machineId: string) =>
    [...machineRpcKeys.machine(workspaceId, machineId), 'sorbet', 'local-probe'] as const,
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
        ...(provider.authMode !== undefined
          ? { authMode: provider.authMode as EndpointAuthMode }
          : {}),
        ...(provider.kind !== undefined ? { kind: provider.kind as EndpointKind } : {}),
        ...(provider.presetId !== undefined ? { presetId: provider.presetId } : {}),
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

export function sorbetProviderEndpointsQueryOptions(args: {
  runtime: WorkspaceRuntime | null;
  workspaceId: string;
  machineId: MachineId | null;
  configId: AgentConfigId | null;
  enabled: boolean;
}) {
  const { runtime, workspaceId, machineId, configId, enabled } = args;
  return queryOptions<ConfigurableEndpoint[]>({
    queryKey: sorbetQueryKeys.providerEndpoints(workspaceId, machineId ?? ''),
    enabled: Boolean(enabled && runtime && machineId),
    queryFn: async () => {
      if (!runtime || !machineId) {
        throw new Error('Sorbet provider endpoints unavailable');
      }
      const result = await runtime.requestLocalSorbetProviders(machineId, {
        method: 'sorbet/provider-endpoints-list',
        params: configId ? { configId } : {},
      });
      if (result.type !== 'sorbet/provider-endpoints-list') {
        throw new Error('Unexpected provider endpoints response');
      }
      return result.endpoints;
    },
  });
}

export function sorbetLocalProbeQueryOptions(args: {
  runtime: WorkspaceRuntime | null;
  workspaceId: string;
  machineId: MachineId | null;
  enabled: boolean;
}) {
  const { runtime, workspaceId, machineId, enabled } = args;
  return queryOptions<LocalGatewayProbeResult[]>({
    queryKey: sorbetQueryKeys.localProbe(workspaceId, machineId ?? ''),
    enabled: Boolean(enabled && runtime && machineId),
    staleTime: 15_000,
    queryFn: async () => {
      if (!runtime || !machineId) {
        throw new Error('Local gateway probe unavailable');
      }
      const result = await runtime.requestLocalSorbetProviders(machineId, {
        method: 'sorbet/local-providers-probe',
        params: {},
      });
      if (result.type !== 'sorbet/local-providers-probe') {
        throw new Error('Unexpected local probe response');
      }
      return result.results;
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
        // Older v2-v4 daemons omit harnessFeedback on non-feedback writes; preserve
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
      update,
    ]
  );
}

export type SorbetPluginsStatus = 'loading' | 'ready' | 'error' | 'unsupported';

type SorbetPluginsMutation =
  | { kind: 'update-config'; patch: SorbetPluginsConfig }
  | { kind: 'configure-entry'; input: SorbetConfigurePluginEntryInput };

/**
 * Reconciles a verified `plugins.json` snapshot from the daemon onto the cached
 * scan result without waiting for a full disk/AST rescan.
 */
export function applySorbetPluginsConfig(
  base: SorbetPluginScanResult,
  config: SorbetPluginsConfig
): SorbetPluginScanResult {
  const nextSources = base.sources.map((source) => {
    if (source.kind === 'pi-user' && config.discovery?.piUser !== undefined) {
      return { ...source, enabled: config.discovery.piUser };
    }
    if (source.kind === 'pi-workspace' && config.discovery?.piWorkspace !== undefined) {
      return { ...source, enabled: config.discovery.piWorkspace };
    }
    return source;
  });
  const sourceEnabledById = new Map(nextSources.map((source) => [source.id, source.enabled]));
  const workspaceEntries = base.workspace
    ? config.workspaces?.[base.workspace]?.entries
    : undefined;
  const nextEntries = base.entries.map((entry) => {
    const sourceEnabled = sourceEnabledById.get(entry.sourceId) ?? true;
    const defaultEnabled = entry.sourceId === 'primary';
    const globalEntry = config.entries?.[entry.entryId];
    const workspaceEntry = workspaceEntries?.[entry.entryId];
    const nextConfigured = workspaceEntry?.enabled ?? globalEntry?.enabled;
    const nextEntryConfig =
      workspaceEntry?.config !== undefined ? workspaceEntry.config : globalEntry?.config;
    const nextEffective =
      sourceEnabled && entry.status === 'ready' && (nextConfigured ?? defaultEnabled);
    const updated: SorbetScannedPluginEntry = {
      ...entry,
      effectiveEnabled: nextEffective,
    };
    if (nextConfigured === undefined) delete updated.configuredEnabled;
    else updated.configuredEnabled = nextConfigured;
    if (nextEntryConfig === undefined) delete updated.config;
    else updated.config = nextEntryConfig;
    return updated;
  });
  return {
    ...base,
    config,
    sources: nextSources,
    entries: nextEntries,
  };
}

/**
 * Optimistically overlays pending plugin configuration mutations onto a scan
 * snapshot without mutating the verified TanStack Query server cache.
 */
export function applySorbetPluginsMutation(
  base: SorbetPluginScanResult,
  mutation: SorbetPluginsMutation
): SorbetPluginScanResult {
  if (mutation.kind === 'update-config') {
    const nextConfig: SorbetPluginsConfig = {
      ...base.config,
      ...mutation.patch,
      ...(mutation.patch.discovery
        ? { discovery: { ...base.config.discovery, ...mutation.patch.discovery } }
        : {}),
    };
    const nextSources = base.sources.map((source) => {
      if (source.kind === 'pi-user' && mutation.patch.discovery?.piUser !== undefined) {
        return { ...source, enabled: mutation.patch.discovery.piUser };
      }
      if (source.kind === 'pi-workspace' && mutation.patch.discovery?.piWorkspace !== undefined) {
        return { ...source, enabled: mutation.patch.discovery.piWorkspace };
      }
      return source;
    });
    const sourceEnabledById = new Map(nextSources.map((source) => [source.id, source.enabled]));
    const nextEntries = base.entries.map((entry) => {
      const sourceEnabled = sourceEnabledById.get(entry.sourceId) ?? true;
      const defaultEnabled = entry.sourceId === 'primary';
      const configured = entry.configuredEnabled ?? defaultEnabled;
      return {
        ...entry,
        effectiveEnabled: sourceEnabled && entry.status === 'ready' && configured,
      };
    });
    return {
      ...base,
      config: nextConfig,
      sources: nextSources,
      entries: nextEntries,
    };
  }

  const { entryId, enabled } = mutation.input;
  if (enabled === undefined) return base;
  const sourceEnabledById = new Map(base.sources.map((source) => [source.id, source.enabled]));
  const nextEntries = base.entries.map((entry) => {
    if (entry.entryId !== entryId) return entry;
    const sourceEnabled = sourceEnabledById.get(entry.sourceId) ?? true;
    const defaultEnabled = entry.sourceId === 'primary';
    const nextConfigured = enabled === null ? undefined : enabled;
    const nextEffective =
      sourceEnabled && entry.status === 'ready' && (nextConfigured ?? defaultEnabled);
    const updated = { ...entry, effectiveEnabled: nextEffective };
    if (nextConfigured === undefined) delete updated.configuredEnabled;
    else updated.configuredEnabled = nextConfigured;
    return updated;
  });
  return { ...base, entries: nextEntries };
}

export function sorbetPluginsScanQueryOptions(args: {
  runtime: WorkspaceRuntime | null;
  workspaceId: string;
  machineId: MachineId | null;
  enabled: boolean;
  includeCompatibility?: boolean;
  locale?: string;
}) {
  const { runtime, workspaceId, machineId, enabled, includeCompatibility = false, locale } = args;
  const trimmedLocale = includeCompatibility ? locale?.trim() || undefined : undefined;
  return queryOptions<SorbetPluginScanResult>({
    queryKey: [
      ...sorbetQueryKeys.pluginsScan(workspaceId, machineId ?? ''),
      includeCompatibility ? 'v2' : 'v1',
      ...(trimmedLocale ? [trimmedLocale] : []),
    ] as const,
    enabled: Boolean(enabled && runtime?.requestLocalSorbetPlugins && machineId),
    queryFn: async () => {
      if (!runtime?.requestLocalSorbetPlugins || !machineId) {
        throw new Error('Sorbet plugins unavailable');
      }
      const result = await runtime.requestLocalSorbetPlugins(machineId, {
        method: 'sorbet/plugins-scan',
        params: includeCompatibility
          ? {
              includeCompatibility: true,
              ...(trimmedLocale ? { locale: trimmedLocale } : {}),
            }
          : {},
      });
      if (result.type !== 'sorbet/plugins-scan') {
        throw new Error('Unexpected plugins scan response');
      }
      return result.scan;
    },
  });
}

/**
 * Scans external Lody Agent & Pi plugins on the selected machine and serializes
 * `plugins.json` mutations through the shared TanStack MutationCache.
 */
export function useSorbetPluginsQuery(args: {
  runtime: WorkspaceRuntime | null;
  workspaceId: string;
  machineId: MachineId | null;
  effectiveLoading: boolean;
  pluginsCapable: boolean;
  includeCompatibility?: boolean;
  locale?: string;
}) {
  const {
    runtime,
    workspaceId,
    machineId,
    effectiveLoading,
    pluginsCapable,
    includeCompatibility = false,
    locale,
  } = args;
  const queryClient = useQueryClient();
  const canAsk =
    !effectiveLoading && Boolean(runtime?.requestLocalSorbetPlugins && machineId && pluginsCapable);
  const trimmedLocale = includeCompatibility ? locale?.trim() || undefined : undefined;
  const queryKey = [
    ...sorbetQueryKeys.pluginsScan(workspaceId, machineId ?? ''),
    includeCompatibility ? 'v2' : 'v1',
    ...(trimmedLocale ? [trimmedLocale] : []),
  ] as const;
  const mutationKey = sorbetQueryKeys.pluginsMutate(workspaceId, machineId ?? '');

  const query = useQuery(
    sorbetPluginsScanQueryOptions({
      runtime,
      workspaceId,
      machineId,
      enabled: canAsk,
      includeCompatibility,
      locale: trimmedLocale,
    })
  );

  const pendingMutations = useMutationState({
    filters: { mutationKey, status: 'pending' },
    select: (mutation) => mutation.state.variables as SorbetPluginsMutation,
  });

  const pendingRescanScopesRef = useRef(new Set<string>());

  const mutation = useMutation({
    mutationKey,
    scope: { id: `sorbet-plugins:${workspaceId}:${machineId ?? ''}` },
    mutationFn: async (op: SorbetPluginsMutation) => {
      if (!runtime?.requestLocalSorbetPlugins || !machineId || !pluginsCapable) {
        throw new Error('This machine does not support external plugin configuration');
      }
      const targetQueryKey = queryKey;
      const targetMutationKey = sorbetQueryKeys.pluginsMutate(workspaceId, machineId);
      const targetScopeKey = `${workspaceId}:${machineId}`;
      await queryClient.cancelQueries({ queryKey: targetQueryKey });
      if (op.kind === 'update-config') {
        const result = await runtime.requestLocalSorbetPlugins(machineId, {
          method: 'sorbet/plugins-config-update',
          params: { patch: op.patch },
        });
        if (result.type !== 'sorbet/plugins-config-update') {
          throw new Error('Unexpected plugins config update response');
        }
        return {
          config: result.config,
          queryKey: targetQueryKey,
          mutationKey: targetMutationKey,
          scopeKey: targetScopeKey,
        };
      }
      const result = await runtime.requestLocalSorbetPlugins(machineId, {
        method: 'sorbet/plugins-entry-configure',
        params: op.input,
      });
      if (result.type !== 'sorbet/plugins-entry-configure') {
        throw new Error('Unexpected plugin entry configure response');
      }
      return {
        config: result.config,
        queryKey: targetQueryKey,
        mutationKey: targetMutationKey,
        scopeKey: targetScopeKey,
      };
    },
    onSuccess: (settled, op) => {
      // Commit the daemon's confirmed `plugins.json` into the scan cache before
      // this mutation leaves `pending`, preventing snap-back flicker while any
      // follow-up discovery rescan runs in the background.
      queryClient.setQueryData<SorbetPluginScanResult>(settled.queryKey, (previous) =>
        previous ? applySorbetPluginsConfig(previous, settled.config) : previous
      );
      if (op.kind === 'update-config') {
        pendingRescanScopesRef.current.add(settled.scopeKey);
      }
      if (
        pendingRescanScopesRef.current.has(settled.scopeKey) &&
        queryClient.isMutating({ mutationKey: settled.mutationKey }) <= 1
      ) {
        pendingRescanScopesRef.current.delete(settled.scopeKey);
        void queryClient.invalidateQueries({ queryKey: settled.queryKey });
      }
    },
    onError: () => {
      if (queryClient.isMutating({ mutationKey }) <= 1) {
        pendingRescanScopesRef.current.delete(`${workspaceId}:${machineId ?? ''}`);
        void queryClient.invalidateQueries({ queryKey });
      }
    },
  });

  const effectiveScan = useMemo<SorbetPluginScanResult | null>(() => {
    if (!canAsk || query.data === undefined) return null;
    if (pendingMutations.length === 0) return query.data;
    return pendingMutations.reduce<SorbetPluginScanResult>(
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

function applySorbetPluginConfigMutation(
  base: SorbetPluginsConfig,
  mutation: SorbetPluginsMutation
): SorbetPluginsConfig {
  if (mutation.kind === 'update-config') {
    return {
      ...base,
      ...mutation.patch,
      ...(mutation.patch.discovery
        ? { discovery: { ...base.discovery, ...mutation.patch.discovery } }
        : {}),
    };
  }
  const { entryId, enabled, config, clearConfig } = mutation.input;
  const currentEntry = base.entries?.[entryId] ?? {};
  const nextEntry = { ...currentEntry };
  if (enabled === null) delete nextEntry.enabled;
  else if (enabled !== undefined) nextEntry.enabled = enabled;
  if (clearConfig) delete nextEntry.config;
  else if (config !== undefined) nextEntry.config = config;
  return {
    ...base,
    entries: {
      ...base.entries,
      [entryId]: nextEntry,
    },
  };
}

export function sorbetPluginsConfigQueryOptions(args: {
  runtime: WorkspaceRuntime | null;
  workspaceId: string;
  machineId: MachineId | null;
  enabled: boolean;
}) {
  const { runtime, workspaceId, machineId, enabled } = args;
  return queryOptions<SorbetPluginsConfig>({
    queryKey: sorbetQueryKeys.pluginsConfig(workspaceId, machineId ?? ''),
    enabled: Boolean(enabled && runtime?.requestLocalSorbetPlugins && machineId),
    queryFn: async () => {
      if (!runtime?.requestLocalSorbetPlugins || !machineId) {
        throw new Error('Sorbet plugins unavailable');
      }
      const result = await runtime.requestLocalSorbetPlugins(machineId, {
        method: 'sorbet/plugins-config-get',
        params: {},
      });
      if (result.type !== 'sorbet/plugins-config-get') {
        throw new Error('Unexpected plugins config response');
      }
      return result.config;
    },
  });
}

/**
 * Lightweight `plugins.json` read/write hook for plugin-backed settings panels
 * (such as Tweaks) without triggering a full filesystem/AST plugin scan.
 */
export function useSorbetPluginsConfigQuery(args: {
  runtime: WorkspaceRuntime | null;
  workspaceId: string;
  machineId: MachineId | null;
  effectiveLoading: boolean;
  pluginsCapable: boolean;
}) {
  const { runtime, workspaceId, machineId, effectiveLoading, pluginsCapable } = args;
  const queryClient = useQueryClient();
  const canAsk =
    !effectiveLoading && Boolean(runtime?.requestLocalSorbetPlugins && machineId && pluginsCapable);
  const queryKey = sorbetQueryKeys.pluginsConfig(workspaceId, machineId ?? '');
  const mutationKey = sorbetQueryKeys.pluginsMutate(workspaceId, machineId ?? '');

  const query = useQuery(
    sorbetPluginsConfigQueryOptions({
      runtime,
      workspaceId,
      machineId,
      enabled: canAsk,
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
        throw new Error('This machine does not support plugin configuration');
      }
      const targetQueryKey = queryKey;
      await queryClient.cancelQueries({ queryKey: targetQueryKey });
      if (op.kind === 'update-config') {
        const result = await runtime.requestLocalSorbetPlugins(machineId, {
          method: 'sorbet/plugins-config-update',
          params: { patch: op.patch },
        });
        if (result.type !== 'sorbet/plugins-config-update') {
          throw new Error('Unexpected plugins config update response');
        }
        return { config: result.config, queryKey: targetQueryKey };
      }
      const result = await runtime.requestLocalSorbetPlugins(machineId, {
        method: 'sorbet/plugins-entry-configure',
        params: op.input,
      });
      if (result.type !== 'sorbet/plugins-entry-configure') {
        throw new Error('Unexpected plugin entry configure response');
      }
      return { config: result.config, queryKey: targetQueryKey };
    },
    onSuccess: (settled) => {
      queryClient.setQueryData<SorbetPluginsConfig>(settled.queryKey, settled.config);
    },
    onError: () => {
      if (queryClient.isMutating({ mutationKey }) <= 1) {
        void queryClient.invalidateQueries({ queryKey });
      }
    },
  });

  const effectiveConfig = useMemo<SorbetPluginsConfig | null>(() => {
    if (!canAsk || query.data === undefined) return null;
    if (pendingMutations.length === 0) return query.data;
    return pendingMutations.reduce<SorbetPluginsConfig>(
      (acc, op) => applySorbetPluginConfigMutation(acc, op),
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

  const configureEntry = useCallback(
    (input: SorbetConfigurePluginEntryInput) =>
      mutateAsync({ kind: 'configure-entry', input }).then(() => undefined),
    [mutateAsync]
  );
  const retry = useCallback(() => {
    if (canAsk) void refetch();
  }, [canAsk, refetch]);

  const saving = pendingMutations.length > 0;

  return useMemo(
    () => ({
      config: effectiveConfig,
      supported,
      status,
      saving,
      retry,
      configureEntry,
    }),
    [configureEntry, effectiveConfig, retry, saving, status, supported]
  );
}
