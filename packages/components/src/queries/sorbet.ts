import {
  queryOptions,
  useMutation,
  useMutationState,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { useCallback, useMemo } from 'react';
import type { AgentConfigId, MachineId } from '@lody/shared';
import type { SorbetHostSettings, SorbetHostSettingsUpdate } from '@lody/shared/local-machine-rpc';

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
}) {
  const {
    runtime,
    workspaceId,
    machineId,
    effectiveLoading,
    hostSettingsCapable,
    hostFeedbackCapable,
    hostClearCapable,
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
    onSuccess: (settings) => {
      queryClient.setQueryData(queryKey, settings);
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
      saving,
      update,
      retry,
    }),
    [clearSupported, effectiveSettings, feedbackSupported, retry, saving, status, supported, update]
  );
}
