/*
 * Declarative Sorbet control layer for the harness surface.
 *
 * Remote reads and writes go through TanStack Query (`queries/sorbet.ts`) keyed
 * by `(workspaceId, machineId, configId)` instead of `useEffect` + module-global
 * singletons. When a machine cannot be reached over RPC, read-only Machine Flock
 * `sorbetStore` mirrors are derived directly in render without ever entering the
 * RPC query cache.
 */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useAtomValue, useSetAtom } from 'jotai';
import { createContext, useCallback, useContext, useMemo, useRef, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  getMachineFlockSorbetStore,
  MACHINE_PROTOCOL_CAPABILITIES,
  machineSupportsProtocolCapability,
  SORBET_CREDENTIALS_PROTOCOL_VERSION,
  SORBET_HOST_SETTINGS_CLEAR_PROTOCOL_VERSION,
  SORBET_HOST_SETTINGS_HARNESS_FEEDBACK_PROTOCOL_VERSION,
  SORBET_HOST_SETTINGS_LOCALE_PROTOCOL_VERSION,
  SORBET_HOST_SETTINGS_PROTOCOL_VERSION,
  SORBET_LOCAL_PROVIDERS_PROTOCOL_VERSION,
  SORBET_PLUGINS_COMPATIBILITY_PROTOCOL_VERSION,
  SORBET_PLUGINS_PROTOCOL_VERSION,
  SORBET_PROVIDER_ACCOUNTS_PROTOCOL_VERSION,
  SORBET_PROVIDER_ENDPOINTS_PROTOCOL_VERSION,
  SORBET_PROVIDERS_AUTH_MODE_PROTOCOL_VERSION,
  SORBET_PROVIDERS_CATALOG_PROTOCOL_VERSION,
  SORBET_PROVIDERS_UPDATE_PROTOCOL_VERSION,
  SORBET_REMOTE_RPC_PROTOCOL_VERSION,
  type AgentConfigId,
  type AgentConfigMeta,
  type MachineFlockSorbetStore,
  type MachineId,
  type MachineViewMeta,
} from '@lody/shared';
import type { SorbetHostSettings, SorbetHostSettingsUpdate } from '@lody/shared/local-machine-rpc';

import {
  cmdPatchAgentConfigAtom,
  getAgentConfigsByMachineAtomFamily,
  getAllProviderSetupsAtom,
} from '@/atoms/agents';
import { localMachineIdAtom, localProbeAttemptedAtom } from '@/atoms/local-probe';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import { useMachineFlockAgentConfigsForMachineIds } from '@/hooks/use-machine-flock-agent-configs';
import { useMachineFlockRows } from '@/hooks/use-machine-flock-rows';
import { useRefreshMachineAcpCapabilities } from '@/hooks/use-refresh-machine-acp-capabilities';
import { isElectronRenderer } from '@/lib/electron';
import { EnsureQueryClientProvider } from '@/lib/query-client';
import {
  credentialRows,
  sorbetAuthCatalogQueryOptions,
  sorbetCredentialsQueryOptions,
  sorbetLocalProbeQueryOptions,
  sorbetModelsQueryOptions,
  sorbetProviderAccountsQueryOptions,
  sorbetProviderEndpointsQueryOptions,
  sorbetProvidersQueryOptions,
  sorbetQueryKeys,
  useSorbetHostSettingsQuery,
  useSorbetPluginsQuery,
  type SorbetAuthCatalogStatus,
  type SorbetPluginsStatus,
  type SorbetStoreStatus,
} from '@/queries/sorbet';

import type { AuthenticationMethod } from './catalog';
import { useHarnessDevices } from './machines';
import {
  modelSelectorUsesProvider,
  type ConfigurableEndpoint,
  type Credential,
  type CustomProvider,
  type EndpointAuthMode,
  type EndpointKind,
  type EndpointProtocol,
  type HostSettingsStatus,
  type LocalGatewayProbeResult,
  type ProviderAccount,
  type SorbetModel,
} from './store';

/** Where the page's reads and writes land, once resolved. */
export interface SorbetTarget {
  machineId: MachineId;
  configId: AgentConfigId;
  config: AgentConfigMeta;
}

/**
 * What the providers page can say about the machine's store:
 *   loading      — the first read has not answered yet
 *   ready        — credentials and endpoints are what the machine reported
 *   error        — a read failed; cold reads stay empty, refreshes keep cached rows
 *   unsupported  — the machine speaks neither store protocol (older daemon)
 *   unreachable  — the machine speaks the store only to a client on that
 *                  machine, and this workspace has no encrypted plane
 *   mirrored     — read-only snapshot from the machine's Flock `sorbetStore` rows
 *   no-agent     — no Sorbet config exists on this machine yet
 *   no-runtime   — the workspace runtime is gone, so nothing can be asked
 */
export type SorbetStatus = SorbetStoreStatus;

export interface SorbetState {
  status: SorbetStoreStatus;
  mirroredAt: number | null;
  credentials: Record<string, Credential>;
  customs: CustomProvider[];
  accounts: ProviderAccount[];
  models: SorbetModel[];
  authenticationMethods: AuthenticationMethod[];
  authenticationStatus: SorbetAuthCatalogStatus;
  configurableEndpoints: ConfigurableEndpoint[];
  localProbeResults: LocalGatewayProbeResult[];
  localProbeScanning: boolean;
  credentialsFetching: boolean;
  modelsFetching: boolean;
}

export interface SorbetHostSettingsState {
  settings: SorbetHostSettings | null;
  supported: boolean;
  status: HostSettingsStatus;
  feedbackSupported: boolean;
  clearSupported: boolean;
  localeSupported: boolean;
  saving: boolean;
  update: (patch: SorbetHostSettingsUpdate) => Promise<void>;
  retry: () => void;
}

export interface SorbetActions {
  /** Logout and delete are writes on the machine; targeted invalidation settles them. */
  disconnect: (providerId: string) => Promise<void>;
  createEndpoint: (endpoint: {
    name: string;
    protocol: EndpointProtocol;
    baseUrl: string;
    authMode?: EndpointAuthMode;
    kind?: EndpointKind;
    presetId?: string;
    models?: { id: string; name?: string }[];
  }) => Promise<string>;
  /** Name, protocol, base URL and optional authMode/kind/presetId; Sorbet keeps the endpoint's models. */
  updateEndpoint: (
    providerId: string,
    endpoint: {
      name: string;
      protocol: EndpointProtocol;
      baseUrl: string;
      authMode?: EndpointAuthMode;
      kind?: EndpointKind;
      presetId?: string;
    }
  ) => Promise<void>;
  checkEndpoint: (endpoint: {
    name: string;
    protocol: EndpointProtocol;
    baseUrl: string;
  }) => Promise<string | undefined>;
  reloadMethods: (providerId: string) => Promise<void>;
  deleteEndpoint: (providerId: string) => Promise<void>;
  /** Creates a derived official provider account instance on the selected machine. */
  createAccount: (account: { baseProviderId: string; name: string }) => Promise<ProviderAccount>;
  /** Renames an existing derived official provider account instance. */
  updateAccount: (providerId: string, account: { name: string }) => Promise<ProviderAccount>;
  /** Deletes a derived official provider account instance and clears orphaned model refs. */
  deleteAccount: (providerId: string) => Promise<void>;
  /** Overrides an official provider's endpoint URL on the selected machine. */
  setProviderEndpoint: (providerId: string, apiType: string, baseUrl: string) => Promise<void>;
  /** Resets an official provider's endpoint back to its native default URL. */
  resetProviderEndpoint: (providerId: string) => Promise<void>;
  /** Triggers an on-demand loopback probe of local runtimes & gateways on the selected machine. */
  scanLocalProviders: () => Promise<void>;
  /** Rediscovers models — every dynamic Provider, or just `providerId` — then re-reads. */
  refresh: (providerId?: string) => Promise<void>;
  /** Re-reads local store and auth catalog queries without running network discovery or a second capability probe. */
  syncStore: () => Promise<void>;
  /**
   * Merges a Host-settings patch on the machine (`sorbet/host-settings-update`)
   * with serialized optimistic updates. No `configId`: machine-wide.
   */
  updateHostSettings: (patch: SorbetHostSettingsUpdate) => Promise<void>;
}

const unavailable = () => Promise.reject(new Error('Lody Agent is unavailable'));
const noopUpdateHostSettings = () =>
  Promise.reject(new Error('This machine does not support Host settings'));

const defaultSorbetState: SorbetState = {
  status: 'loading',
  mirroredAt: null,
  credentials: {},
  customs: [],
  accounts: [],
  models: [],
  authenticationMethods: [],
  authenticationStatus: 'loading',
  configurableEndpoints: [],
  localProbeResults: [],
  localProbeScanning: false,
  credentialsFetching: false,
  modelsFetching: false,
};

const defaultHostSettingsState: SorbetHostSettingsState = {
  settings: null,
  supported: false,
  status: 'unsupported',
  feedbackSupported: false,
  clearSupported: false,
  localeSupported: false,
  saving: false,
  update: noopUpdateHostSettings,
  retry: () => {},
};

const noopActions: SorbetActions = {
  disconnect: unavailable,
  createEndpoint: unavailable,
  updateEndpoint: unavailable,
  checkEndpoint: unavailable,
  reloadMethods: unavailable,
  deleteEndpoint: unavailable,
  createAccount: unavailable,
  updateAccount: unavailable,
  deleteAccount: unavailable,
  setProviderEndpoint: unavailable,
  resetProviderEndpoint: unavailable,
  scanLocalProviders: async () => {},
  refresh: async () => {},
  syncStore: async () => {},
  updateHostSettings: unavailable,
};

const TargetContext = createContext<SorbetTarget | null>(null);
const ManagementTargetContext = createContext<SorbetTarget | null>(null);
const SorbetStateContext = createContext<SorbetState>(defaultSorbetState);
const SorbetHostSettingsContext = createContext<SorbetHostSettingsState>(defaultHostSettingsState);
const SorbetActionsContext = createContext<SorbetActions>(noopActions);

/** Pending configs may manage endpoints while awaiting authentication or repairing failed verification. */
export const useSorbetManagementTarget = () => useContext(ManagementTargetContext);

/** The resolved machine + Sorbet config this page manages; null when unknown. */
export const useSorbetTarget = () => useContext(TargetContext);

/** Resolved Sorbet store and auth catalog state for the active machine. */
export const useSorbetState = () => useContext(SorbetStateContext);

/** Resolved machine-wide Host settings and optimistic serialized mutation handle. */
export const useSorbetHostSettings = () => useContext(SorbetHostSettingsContext);

/** Target-bound RPC mutations for the active machine/config. */
export const useSorbetActions = () => useContext(SorbetActionsContext);

const isSorbetConfig = (config: Pick<AgentConfigMeta, 'cliType' | 'agentType'>) =>
  config.cliType === 'builtin' && config.agentType === 'sorbet';

/**
 * The machine this page manages is the harness's own device selection
 * (`useHarnessDevices`): the device switcher in the pane header is the one
 * source of truth, so the Providers rows and the scoped pages never disagree
 * about which machine they describe.
 */
export function useHarnessMachine() {
  const { machines, activeDevice, select, isLoading } = useHarnessDevices();
  const machineId = (activeDevice as MachineId | null) ?? null;
  const machine = machineId ? machines.get(machineId) : undefined;
  return { machines, machine, machineId, isLoading, select };
}

/**
 * Which channel can reach the machine's Sorbet store. A daemon publishes the
 * `Remote` capabilities describe the owner-verified encrypted path. Plain
 * shared workspaces advertise the separate closed Sorbet RPC capability.
 */
export type SorbetStoreAccess = 'store' | 'outdated' | 'needs-encryption';

/** The wire version this store operation needs, on either channel. */
const storeProtocolVersion = (capability: 'sorbetCredentials' | 'sorbetProviders') =>
  capability === 'sorbetProviders' ? SORBET_PROVIDERS_CATALOG_PROTOCOL_VERSION : 1;

/** Whether the machine serves both store protocols over one channel. */
function servesStore(machine: MachineViewMeta, local: boolean): boolean {
  if (
    !local &&
    machineSupportsProtocolCapability(
      machine,
      MACHINE_PROTOCOL_CAPABILITIES.sorbetRemoteRpc,
      SORBET_REMOTE_RPC_PROTOCOL_VERSION
    )
  )
    return true;
  const over = (capability: 'sorbetCredentials' | 'sorbetProviders') =>
    machineSupportsProtocolCapability(
      machine,
      local ? capability : `${capability}Remote`,
      storeProtocolVersion(capability)
    );
  return over('sorbetProviders') && over('sorbetCredentials');
}

export function sorbetStoreAccess(
  machine: MachineViewMeta,
  localMachineId: MachineId | null
): SorbetStoreAccess {
  const local = machine.id === localMachineId;
  if (servesStore(machine, local)) return 'store';
  return !local && servesStore(machine, true) ? 'needs-encryption' : 'outdated';
}

/** Whether the machine can edit a stored endpoint in place (`sorbet/providers-update`). */
export function supportsSorbetEndpointEdit(
  machine: MachineViewMeta,
  localMachineId: MachineId | null
) {
  return (
    machineSupportsProtocolCapability(
      machine,
      machine.id === localMachineId ? 'sorbetProviders' : 'sorbetProvidersRemote',
      SORBET_PROVIDERS_UPDATE_PROTOCOL_VERSION
    ) ||
    (machine.id !== localMachineId &&
      machineSupportsProtocolCapability(
        machine,
        MACHINE_PROTOCOL_CAPABILITIES.sorbetRemoteRpc,
        SORBET_REMOTE_RPC_PROTOCOL_VERSION
      ) &&
      machineSupportsProtocolCapability(
        machine,
        'sorbetProviders',
        SORBET_PROVIDERS_UPDATE_PROTOCOL_VERSION
      ))
  );
}

/** Whether the machine accepts `authMode`/`kind`/`presetId` on `sorbet/providers-{create,update}`. */
export function supportsSorbetProviderAuthMode(
  machine: MachineViewMeta,
  localMachineId: MachineId | null
) {
  return (
    machineSupportsProtocolCapability(
      machine,
      machine.id === localMachineId ? 'sorbetProviders' : 'sorbetProvidersRemote',
      SORBET_PROVIDERS_AUTH_MODE_PROTOCOL_VERSION
    ) ||
    (machine.id !== localMachineId &&
      machineSupportsProtocolCapability(
        machine,
        MACHINE_PROTOCOL_CAPABILITIES.sorbetRemoteRpc,
        SORBET_REMOTE_RPC_PROTOCOL_VERSION
      ) &&
      machineSupportsProtocolCapability(
        machine,
        'sorbetProviders',
        SORBET_PROVIDERS_AUTH_MODE_PROTOCOL_VERSION
      ))
  );
}

/** Whether the machine exposes `sorbet/provider-accounts-{list,create,update,delete}`. */
export function supportsSorbetProviderAccounts(
  machine: MachineViewMeta,
  localMachineId: MachineId | null
) {
  return (
    machineSupportsProtocolCapability(
      machine,
      machine.id === localMachineId
        ? MACHINE_PROTOCOL_CAPABILITIES.sorbetProviderAccounts
        : MACHINE_PROTOCOL_CAPABILITIES.sorbetProviderAccountsRemote,
      SORBET_PROVIDER_ACCOUNTS_PROTOCOL_VERSION
    ) ||
    (machine.id !== localMachineId &&
      machineSupportsProtocolCapability(
        machine,
        MACHINE_PROTOCOL_CAPABILITIES.sorbetRemoteRpc,
        SORBET_REMOTE_RPC_PROTOCOL_VERSION
      ) &&
      machineSupportsProtocolCapability(
        machine,
        MACHINE_PROTOCOL_CAPABILITIES.sorbetProviderAccounts,
        SORBET_PROVIDER_ACCOUNTS_PROTOCOL_VERSION
      ))
  );
}

/** Whether the machine exposes `sorbet/provider-endpoints-{list,set,reset}`. */
export function supportsSorbetProviderEndpoints(
  machine: MachineViewMeta,
  localMachineId: MachineId | null
) {
  return (
    machineSupportsProtocolCapability(
      machine,
      machine.id === localMachineId
        ? MACHINE_PROTOCOL_CAPABILITIES.sorbetProviderEndpoints
        : MACHINE_PROTOCOL_CAPABILITIES.sorbetProviderEndpointsRemote,
      SORBET_PROVIDER_ENDPOINTS_PROTOCOL_VERSION
    ) ||
    (machine.id !== localMachineId &&
      machineSupportsProtocolCapability(
        machine,
        MACHINE_PROTOCOL_CAPABILITIES.sorbetRemoteRpc,
        SORBET_REMOTE_RPC_PROTOCOL_VERSION
      ) &&
      machineSupportsProtocolCapability(
        machine,
        MACHINE_PROTOCOL_CAPABILITIES.sorbetProviderEndpoints,
        SORBET_PROVIDER_ENDPOINTS_PROTOCOL_VERSION
      ))
  );
}

/** Whether the machine exposes `sorbet/local-providers-probe`. */
export function supportsSorbetLocalProviders(
  machine: MachineViewMeta,
  localMachineId: MachineId | null
) {
  return (
    machineSupportsProtocolCapability(
      machine,
      machine.id === localMachineId
        ? MACHINE_PROTOCOL_CAPABILITIES.sorbetLocalProviders
        : MACHINE_PROTOCOL_CAPABILITIES.sorbetLocalProvidersRemote,
      SORBET_LOCAL_PROVIDERS_PROTOCOL_VERSION
    ) ||
    (machine.id !== localMachineId &&
      machineSupportsProtocolCapability(
        machine,
        MACHINE_PROTOCOL_CAPABILITIES.sorbetRemoteRpc,
        SORBET_REMOTE_RPC_PROTOCOL_VERSION
      ) &&
      machineSupportsProtocolCapability(
        machine,
        MACHINE_PROTOCOL_CAPABILITIES.sorbetLocalProviders,
        SORBET_LOCAL_PROVIDERS_PROTOCOL_VERSION
      ))
  );
}

/** Whether the machine serves credential-free authentication catalog discovery. */
export function supportsSorbetCredentialsCatalog(
  machine: MachineViewMeta,
  localMachineId: MachineId | null
) {
  const local = machine.id === localMachineId;
  return (
    machineSupportsProtocolCapability(
      machine,
      local ? 'sorbetCredentials' : 'sorbetCredentialsRemote',
      SORBET_CREDENTIALS_PROTOCOL_VERSION
    ) ||
    (!local &&
      machineSupportsProtocolCapability(
        machine,
        MACHINE_PROTOCOL_CAPABILITIES.sorbetRemoteRpc,
        SORBET_REMOTE_RPC_PROTOCOL_VERSION
      ) &&
      machineSupportsProtocolCapability(
        machine,
        'sorbetCredentials',
        SORBET_CREDENTIALS_PROTOCOL_VERSION
      ))
  );
}

/**
 * Whether the machine answers `sorbet/host-settings-*`. Machine-scoped like
 * the stores: the local daemon uses the direct capability, a remote machine
 * the `Remote` variant over the encrypted plane.
 */
export function supportsSorbetHostSettings(
  machine: MachineViewMeta,
  localMachineId: MachineId | null,
  minimumVersion = SORBET_HOST_SETTINGS_PROTOCOL_VERSION
) {
  return (
    machineSupportsProtocolCapability(
      machine,
      machine.id === localMachineId ? 'sorbetHostSettings' : 'sorbetHostSettingsRemote',
      minimumVersion
    ) ||
    (machine.id !== localMachineId &&
      machineSupportsProtocolCapability(
        machine,
        MACHINE_PROTOCOL_CAPABILITIES.sorbetRemoteRpc,
        SORBET_REMOTE_RPC_PROTOCOL_VERSION
      ) &&
      machineSupportsProtocolCapability(machine, 'sorbetHostSettings', minimumVersion))
  );
}

/** Whether the machine's Host settings include `harnessFeedback` (protocol v2+). */
export function supportsSorbetHarnessFeedback(
  machine: MachineViewMeta,
  localMachineId: MachineId | null
) {
  return supportsSorbetHostSettings(
    machine,
    localMachineId,
    SORBET_HOST_SETTINGS_HARNESS_FEEDBACK_PROTOCOL_VERSION
  );
}

/** Whether the machine's Host-settings updates may null a field to clear it (protocol v3+). */
export function supportsSorbetHostSettingsClear(
  machine: MachineViewMeta,
  localMachineId: MachineId | null
) {
  return supportsSorbetHostSettings(
    machine,
    localMachineId,
    SORBET_HOST_SETTINGS_CLEAR_PROTOCOL_VERSION
  );
}

/** Whether the machine's Host settings support `locale` (protocol v4+). */
export function supportsSorbetHostSettingsLocale(
  machine: MachineViewMeta,
  localMachineId: MachineId | null
) {
  return supportsSorbetHostSettings(
    machine,
    localMachineId,
    SORBET_HOST_SETTINGS_LOCALE_PROTOCOL_VERSION
  );
}

/** Whether the machine serves `sorbet/plugins-{scan,config-*,entry-configure}` over local, sealed, or E2EE RPC. */
export function supportsSorbetPlugins(
  machine: MachineViewMeta,
  localMachineId: MachineId | null,
  minimumVersion = SORBET_PLUGINS_PROTOCOL_VERSION
) {
  return (
    machineSupportsProtocolCapability(
      machine,
      machine.id === localMachineId ? 'sorbetPlugins' : 'sorbetPluginsRemote',
      minimumVersion
    ) ||
    (machine.id !== localMachineId &&
      machineSupportsProtocolCapability(
        machine,
        MACHINE_PROTOCOL_CAPABILITIES.sorbetRemoteRpc,
        SORBET_REMOTE_RPC_PROTOCOL_VERSION
      ) &&
      machineSupportsProtocolCapability(machine, 'sorbetPlugins', minimumVersion))
  );
}

/** Whether the machine's `sorbet/plugins-scan` supports v2 compatibility reports (`'degraded'` status & surfaces). */
export function supportsSorbetPluginCompatibility(
  machine: MachineViewMeta,
  localMachineId: MachineId | null
) {
  return supportsSorbetPlugins(
    machine,
    localMachineId,
    SORBET_PLUGINS_COMPATIBILITY_PROTOCOL_VERSION
  );
}

export type { SorbetPluginsStatus };

/**
 * Lazily scans external Lody Agent & Pi plugins on the currently selected harness
 * machine. Mounted only inside `PluginsPanel` so other harness tabs never run
 * filesystem / AST preflight scans unnecessarily.
 */
export function useSorbetPlugins() {
  const { i18n } = useTranslation();
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const localMachineId = useAtomValue(localMachineIdAtom);
  const localProbeAttempted = useAtomValue(localProbeAttemptedAtom);
  const { machine, machineId, isLoading } = useHarnessMachine();
  const effectiveLoading =
    (!machine && isLoading) || (isElectronRenderer() && !localProbeAttempted);
  const workspaceScope = runtime?.workspaceId ?? '';
  const pluginsCapable = Boolean(machine && supportsSorbetPlugins(machine, localMachineId));
  const includeCompatibility = Boolean(
    machine && supportsSorbetPluginCompatibility(machine, localMachineId)
  );

  return useSorbetPluginsQuery({
    runtime,
    workspaceId: workspaceScope,
    machineId,
    effectiveLoading,
    pluginsCapable,
    includeCompatibility,
    locale: i18n.resolvedLanguage || i18n.language,
  });
}

/**
 * What a machine mirrored into its Flock, as the drawn lists. `null` when the
 * connection list itself was never published: every control that offers a
 * connection is drawn from it, so without that family the page has nothing it
 * may claim. An absent row is never an empty store. The stamp is the oldest
 * family's: the newest list is only as good as the stalest one beside it.
 */
function mirroredStore(mirror: MachineFlockSorbetStore):
  | (Pick<SorbetState, 'credentials' | 'customs' | 'accounts' | 'models'> & {
      mirroredAt: number | null;
    })
  | null {
  if (!mirror.credentials) return null;
  const credentials = mirror.credentials;
  const stamps = [credentials, mirror.providers, mirror.models, mirror.accounts]
    .filter((row) => row !== undefined)
    .map((row) => row.mirroredAt)
    .filter((stamp): stamp is number => typeof stamp === 'number' && Number.isFinite(stamp));
  return {
    credentials: credentialRows(credentials.credentials),
    customs: (mirror.providers?.providers ?? []).map((provider) => ({
      id: provider.id,
      name: provider.name,
      protocol: provider.protocol as EndpointProtocol,
      baseUrl: provider.baseUrl,
      ...(provider.authMode !== undefined ? { authMode: provider.authMode } : {}),
      ...(provider.kind !== undefined ? { kind: provider.kind } : {}),
      ...(provider.presetId !== undefined ? { presetId: provider.presetId } : {}),
      models: provider.models.map((model) => ({ id: model.id, name: model.name })),
    })),
    accounts: (mirror.accounts?.accounts ?? []).map((account) => ({
      id: account.id,
      baseProviderId: account.baseProviderId,
      name: account.name,
    })),
    models: (mirror.models?.models ?? []).map((model) => ({
      selector: model.selector,
      providerId: model.providerId,
      modelId: model.modelId,
      displayName: model.displayName,
    })),
    mirroredAt: stamps.length > 0 ? Math.min(...stamps) : null,
  };
}

/** How old a machine's mirrored read is, in the page's own words. */
export function formatMirrorAge(mirroredAt: number, nowMs = Date.now()): string {
  if (!Number.isFinite(mirroredAt)) return '';
  const elapsedMs = Math.max(0, nowMs - mirroredAt);
  if (elapsedMs < 60_000) return 'just now';
  const minutes = Math.floor(elapsedMs / 60_000);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  return `${Math.floor(hours / 24)} d ago`;
}

const EMPTY_CREDENTIALS: Record<string, Credential> = {};
const EMPTY_CUSTOMS: CustomProvider[] = [];
const EMPTY_ACCOUNTS: ProviderAccount[] = [];
const EMPTY_MODELS: SorbetModel[] = [];
const EMPTY_AUTH_METHODS: AuthenticationMethod[] = [];
const EMPTY_ENDPOINTS: ConfigurableEndpoint[] = [];
const EMPTY_LOCAL_PROBES: LocalGatewayProbeResult[] = [];

/**
 * Provides the declarative Sorbet query/mutation contexts for the harness
 * surface. Wraps children in `EnsureQueryClientProvider` so standalone mounts
 * (tests, stories) work identically to mounts under `RootApp`.
 */
export function SorbetBridge({ children }: { children: ReactNode }) {
  return (
    <EnsureQueryClientProvider>
      <SorbetBridgeInner>{children}</SorbetBridgeInner>
    </EnsureQueryClientProvider>
  );
}

function SorbetBridgeInner({ children }: { children: ReactNode }) {
  const queryClient = useQueryClient();
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const localMachineId = useAtomValue(localMachineIdAtom);
  const localProbeAttempted = useAtomValue(localProbeAttemptedAtom);
  const { machines, machine, machineId, isLoading } = useHarnessMachine();
  const effectiveLoading =
    (!machine && isLoading) || (isElectronRenderer() && !localProbeAttempted);
  const machineIds = useMemo(() => [...machines.keys()], [machines]);
  useMachineFlockAgentConfigsForMachineIds(machineIds);
  const configs = useAtomValue(getAgentConfigsByMachineAtomFamily(machineId ?? undefined));
  const setups = useAtomValue(getAllProviderSetupsAtom);
  const patchAgentConfig = useSetAtom(cmdPatchAgentConfigAtom);
  const mirrorRows = useMachineFlockRows(machineId, { families: ['sorbetStore'] });
  const mirror = useMemo(() => getMachineFlockSorbetStore(mirrorRows), [mirrorRows]);
  const mirrored = useMemo(() => mirroredStore(mirror), [mirror]);
  const refreshCapabilities = useRefreshMachineAcpCapabilities();

  const config = useMemo(
    () => configs.filter(isSorbetConfig).sort((a, b) => a.id.localeCompare(b.id))[0],
    [configs]
  );
  const publishedTarget = useMemo<SorbetTarget | null>(
    () => (machineId && config ? { machineId, configId: config.id, config } : null),
    [config, machineId]
  );
  const pendingSetup = setups.find(
    (setup) => setup.machineId === machineId && isSorbetConfig(setup.config)
  );
  const pendingConfig =
    pendingSetup?.status === 'awaiting-auth' || pendingSetup?.status === 'failed'
      ? pendingSetup.config
      : undefined;
  const target = useMemo<SorbetTarget | null>(
    () =>
      publishedTarget ??
      (machineId && pendingConfig
        ? { machineId, configId: pendingConfig.id, config: pendingConfig }
        : null),
    [machineId, pendingConfig, publishedTarget]
  );

  const hasMachine = Boolean(machine);
  const access = machine ? sorbetStoreAccess(machine, localMachineId) : null;
  const supportsCatalog = Boolean(
    machine && supportsSorbetCredentialsCatalog(machine, localMachineId)
  );
  const workspaceScope = runtime?.workspaceId ?? '';

  const catalogEnabled = !effectiveLoading && Boolean(runtime && machineId && supportsCatalog);
  const authCatalogQuery = useQuery(
    sorbetAuthCatalogQueryOptions({
      runtime,
      workspaceId: workspaceScope,
      machineId,
      enabled: catalogEnabled,
    })
  );

  const storeRpcEnabled =
    !effectiveLoading && hasMachine && access === 'store' && Boolean(target) && Boolean(runtime);

  const credentialsQuery = useQuery(
    sorbetCredentialsQueryOptions({
      runtime,
      workspaceId: workspaceScope,
      machineId: target?.machineId ?? null,
      configId: target?.configId ?? null,
      enabled: storeRpcEnabled,
    })
  );
  const providersQuery = useQuery(
    sorbetProvidersQueryOptions({
      runtime,
      workspaceId: workspaceScope,
      machineId: target?.machineId ?? null,
      configId: target?.configId ?? null,
      enabled: storeRpcEnabled,
    })
  );
  const modelsQuery = useQuery(
    sorbetModelsQueryOptions({
      runtime,
      workspaceId: workspaceScope,
      machineId: target?.machineId ?? null,
      configId: target?.configId ?? null,
      enabled: storeRpcEnabled,
    })
  );

  const endpointsCapable = Boolean(
    machine && supportsSorbetProviderEndpoints(machine, localMachineId)
  );
  const providerAccountsCapable = Boolean(
    machine && supportsSorbetProviderAccounts(machine, localMachineId)
  );
  const localProvidersCapable = Boolean(
    machine && supportsSorbetLocalProviders(machine, localMachineId)
  );
  const authModeCapable = Boolean(
    machine && supportsSorbetProviderAuthMode(machine, localMachineId)
  );

  const providerAccountsQuery = useQuery(
    sorbetProviderAccountsQueryOptions({
      runtime,
      workspaceId: workspaceScope,
      machineId: target?.machineId ?? null,
      configId: target?.configId ?? null,
      enabled: Boolean(storeRpcEnabled && providerAccountsCapable),
    })
  );

  const providerEndpointsQuery = useQuery(
    sorbetProviderEndpointsQueryOptions({
      runtime,
      workspaceId: workspaceScope,
      machineId,
      configId: target?.configId ?? null,
      enabled: !effectiveLoading && Boolean(runtime && machineId && endpointsCapable),
    })
  );
  const localProbeQuery = useQuery(
    sorbetLocalProbeQueryOptions({
      runtime,
      workspaceId: workspaceScope,
      machineId,
      enabled: !effectiveLoading && Boolean(runtime && machineId && localProvidersCapable),
    })
  );

  const hostSettingsCapable = Boolean(
    machine && supportsSorbetHostSettings(machine, localMachineId)
  );
  const hostFeedbackCapable = Boolean(
    machine && supportsSorbetHarnessFeedback(machine, localMachineId)
  );
  const hostClearCapable = Boolean(
    machine && supportsSorbetHostSettingsClear(machine, localMachineId)
  );
  const hostLocaleCapable = Boolean(
    machine && supportsSorbetHostSettingsLocale(machine, localMachineId)
  );

  const hostSettings = useSorbetHostSettingsQuery({
    runtime,
    workspaceId: workspaceScope,
    machineId,
    effectiveLoading,
    hostSettingsCapable,
    hostFeedbackCapable,
    hostClearCapable,
    hostLocaleCapable,
  });

  const sorbetState = useMemo<SorbetState>(() => {
    let authenticationMethods = EMPTY_AUTH_METHODS;
    let authenticationStatus: SorbetAuthCatalogStatus = 'unsupported';
    if (effectiveLoading) {
      authenticationStatus = 'loading';
    } else if (catalogEnabled) {
      if (authCatalogQuery.data) {
        authenticationMethods = authCatalogQuery.data.methods;
        authenticationStatus = authCatalogQuery.isError
          ? 'error'
          : authCatalogQuery.data.supported
            ? 'ready'
            : 'unsupported';
      } else if (authCatalogQuery.isError) {
        authenticationStatus = 'error';
      } else {
        authenticationStatus = 'loading';
      }
    }

    const configurableEndpoints = providerEndpointsQuery.data ?? EMPTY_ENDPOINTS;
    const localProbeResults = localProbeQuery.data ?? EMPTY_LOCAL_PROBES;
    const localProbeScanning = Boolean(localProvidersCapable && localProbeQuery.isFetching);

    if (effectiveLoading) {
      return {
        status: 'loading',
        mirroredAt: null,
        credentials: EMPTY_CREDENTIALS,
        customs: EMPTY_CUSTOMS,
        accounts: EMPTY_ACCOUNTS,
        models: EMPTY_MODELS,
        authenticationMethods,
        authenticationStatus,
        configurableEndpoints: EMPTY_ENDPOINTS,
        localProbeResults: EMPTY_LOCAL_PROBES,
        localProbeScanning: false,
        credentialsFetching: false,
        modelsFetching: false,
      };
    }
    if (!hasMachine) {
      return {
        status: 'unsupported',
        mirroredAt: null,
        credentials: EMPTY_CREDENTIALS,
        customs: EMPTY_CUSTOMS,
        accounts: EMPTY_ACCOUNTS,
        models: EMPTY_MODELS,
        authenticationMethods,
        authenticationStatus,
        configurableEndpoints: EMPTY_ENDPOINTS,
        localProbeResults: EMPTY_LOCAL_PROBES,
        localProbeScanning: false,
        credentialsFetching: false,
        modelsFetching: false,
      };
    }
    if (access !== 'store') {
      // Read-only Machine Flock mirror; never merged with or cached as RPC data.
      if (mirrored) {
        return {
          status: 'mirrored',
          mirroredAt: mirrored.mirroredAt,
          credentials: mirrored.credentials,
          customs: mirrored.customs,
          accounts: mirrored.accounts,
          models: mirrored.models,
          authenticationMethods,
          authenticationStatus,
          configurableEndpoints: EMPTY_ENDPOINTS,
          localProbeResults: EMPTY_LOCAL_PROBES,
          localProbeScanning: false,
          credentialsFetching: false,
          modelsFetching: false,
        };
      }
      return {
        status: access === 'needs-encryption' ? 'unreachable' : 'unsupported',
        mirroredAt: null,
        credentials: EMPTY_CREDENTIALS,
        customs: EMPTY_CUSTOMS,
        accounts: EMPTY_ACCOUNTS,
        models: EMPTY_MODELS,
        authenticationMethods,
        authenticationStatus,
        configurableEndpoints: EMPTY_ENDPOINTS,
        localProbeResults: EMPTY_LOCAL_PROBES,
        localProbeScanning: false,
        credentialsFetching: false,
        modelsFetching: false,
      };
    }
    if (!target) {
      return {
        status: 'no-agent',
        mirroredAt: null,
        credentials: EMPTY_CREDENTIALS,
        customs: EMPTY_CUSTOMS,
        accounts: EMPTY_ACCOUNTS,
        models: EMPTY_MODELS,
        authenticationMethods,
        authenticationStatus,
        configurableEndpoints,
        localProbeResults,
        localProbeScanning,
        credentialsFetching: false,
        modelsFetching: false,
      };
    }
    if (!runtime) {
      return {
        status: 'no-runtime',
        mirroredAt: null,
        credentials: EMPTY_CREDENTIALS,
        customs: EMPTY_CUSTOMS,
        accounts: EMPTY_ACCOUNTS,
        models: EMPTY_MODELS,
        authenticationMethods,
        authenticationStatus,
        configurableEndpoints: EMPTY_ENDPOINTS,
        localProbeResults: EMPTY_LOCAL_PROBES,
        localProbeScanning: false,
        credentialsFetching: false,
        modelsFetching: false,
      };
    }

    const hasCredentials = credentialsQuery.data !== undefined;
    const hasProviders = providersQuery.data !== undefined;
    const coreError = credentialsQuery.isError || providersQuery.isError;
    const coreLoading =
      (!hasCredentials && credentialsQuery.isPending) ||
      (!hasProviders && providersQuery.isPending);

    // A models-list failure alone keeps the store ready so broken custom
    // endpoints remain editable and removable.
    const status: SorbetStoreStatus = coreError ? 'error' : coreLoading ? 'loading' : 'ready';

    return {
      status,
      mirroredAt: null,
      credentials: credentialsQuery.data ?? EMPTY_CREDENTIALS,
      customs: providersQuery.data ?? EMPTY_CUSTOMS,
      accounts: providerAccountsCapable
        ? (providerAccountsQuery.data ?? EMPTY_ACCOUNTS)
        : EMPTY_ACCOUNTS,
      models: modelsQuery.data ?? EMPTY_MODELS,
      authenticationMethods,
      authenticationStatus,
      configurableEndpoints,
      localProbeResults,
      localProbeScanning,
      credentialsFetching: Boolean(storeRpcEnabled && credentialsQuery.isFetching),
      modelsFetching: Boolean(storeRpcEnabled && modelsQuery.isFetching),
    };
  }, [
    access,
    authCatalogQuery.data,
    authCatalogQuery.isError,
    catalogEnabled,
    credentialsQuery.data,
    credentialsQuery.isError,
    credentialsQuery.isFetching,
    credentialsQuery.isPending,
    effectiveLoading,
    hasMachine,
    localProbeQuery.data,
    localProbeQuery.isFetching,
    localProvidersCapable,
    mirrored,
    modelsQuery.data,
    modelsQuery.isFetching,
    providerAccountsCapable,
    providerAccountsQuery.data,
    providerEndpointsQuery.data,
    providersQuery.data,
    providersQuery.isError,
    providersQuery.isPending,
    runtime,
    storeRpcEnabled,
    target,
  ]);

  const refreshCapabilitiesRef = useRef(refreshCapabilities);
  refreshCapabilitiesRef.current = refreshCapabilities;
  const publishedTargetRef = useRef(publishedTarget);
  publishedTargetRef.current = publishedTarget;
  const hostClearRef = useRef({
    machineId,
    workspaceScope,
    hostSettingsCapable,
    hostClearCapable,
    updateHostSettings: hostSettings.update,
  });
  hostClearRef.current = {
    machineId,
    workspaceScope,
    hostSettingsCapable,
    hostClearCapable,
    updateHostSettings: hostSettings.update,
  };

  const reprobe = useCallback(async () => {
    const published = publishedTargetRef.current;
    if (!runtime || !published) return;
    const response = await refreshCapabilitiesRef.current({
      machineId: published.machineId,
      configId: published.configId,
      runtimeOverrides: published.config.runtimeOverrides,
    });
    // A Provider without credentials makes the agent ask for sign-in: that
    // is the expected next step after adding an endpoint, not a failure.
    if (!response.success && !response.authRequired) {
      throw new Error(response.error ?? 'Capability refresh failed');
    }
  }, [runtime]);

  const clearOrphanedProviderModels = useCallback(
    async (providerId: string) => {
      const matchesProvider = (selector: unknown): selector is string =>
        modelSelectorUsesProvider(selector, providerId);
      const published = publishedTargetRef.current;
      if (published) {
        const currentDefaults = published.config.sessionDefaults;
        const currentValues = currentDefaults?.configOptionValues ?? {};
        const hasOrphanModel =
          matchesProvider(currentDefaults?.modelId) ||
          Object.entries(currentValues).some(([k, v]) => k === 'model' && matchesProvider(v)) ||
          Object.keys(currentDefaults?.modelConfigOptionValues ?? {}).some((k) =>
            matchesProvider(k)
          );
        if (hasOrphanModel) {
          await patchAgentConfig({
            config: published.config,
            patch: (latest) => {
              const defaults = latest.sessionDefaults;
              if (!defaults) return {};
              const nextConfigValues = { ...defaults.configOptionValues };
              if (matchesProvider(nextConfigValues.model)) {
                delete nextConfigValues.model;
              }
              const nextModelConfigValues = defaults.modelConfigOptionValues
                ? Object.fromEntries(
                    Object.entries(defaults.modelConfigOptionValues).filter(
                      ([k]) => !matchesProvider(k)
                    )
                  )
                : undefined;
              const nextDefaults = { ...defaults };
              if (matchesProvider(nextDefaults.modelId)) delete nextDefaults.modelId;
              nextDefaults.configOptionValues = nextConfigValues;
              if (nextModelConfigValues && Object.keys(nextModelConfigValues).length > 0) {
                nextDefaults.modelConfigOptionValues = nextModelConfigValues;
              } else {
                delete nextDefaults.modelConfigOptionValues;
              }
              return { sessionDefaults: nextDefaults };
            },
          }).catch(() => {});
        }
      }
      const {
        machineId: activeMachineId,
        workspaceScope: activeWorkspace,
        hostSettingsCapable: canHost,
        hostClearCapable: canClear,
        updateHostSettings: writeHost,
      } = hostClearRef.current;
      if (canHost && canClear && activeMachineId) {
        const currentHost = queryClient.getQueryData<SorbetHostSettings>(
          sorbetQueryKeys.hostSettings(activeWorkspace, activeMachineId)
        );
        const clearDefault = currentHost?.defaultModel?.providerId === providerId;
        const clearChild = currentHost?.defaultChildModel?.providerId === providerId;
        const clearReviewer = currentHost?.approvalReviewer?.providerId === providerId;
        if (clearDefault || clearChild || clearReviewer) {
          await writeHost({
            ...(clearDefault ? { defaultModel: null } : {}),
            ...(clearChild ? { defaultChildModel: null } : {}),
            ...(clearReviewer ? { approvalReviewer: null } : {}),
          }).catch(() => {});
        }
      }
    },
    [patchAgentConfig, queryClient]
  );

  const targetMachineId = target?.machineId ?? null;
  const targetConfigId = target?.configId ?? null;

  const actions = useMemo<SorbetActions>(() => {
    if (!runtime) return noopActions;
    if (!targetMachineId || !targetConfigId) {
      // Catalog discovery and local probing are machine-wide and remain retryable before setup.
      return {
        ...noopActions,
        scanLocalProviders: async () => {
          if (machineId && localProvidersCapable) {
            await queryClient.invalidateQueries({
              queryKey: sorbetQueryKeys.localProbe(workspaceScope, machineId),
            });
          }
        },
        setProviderEndpoint: async (providerId, apiType, baseUrl) => {
          if (!machineId || !endpointsCapable) throw new Error('Provider endpoints unavailable');
          await runtime.requestLocalSorbetProviders(machineId, {
            method: 'sorbet/provider-endpoints-set',
            params: { providerId, apiType, baseUrl },
          });
          await queryClient.invalidateQueries({
            queryKey: sorbetQueryKeys.providerEndpoints(workspaceScope, machineId),
          });
        },
        resetProviderEndpoint: async (providerId) => {
          if (!machineId || !endpointsCapable) throw new Error('Provider endpoints unavailable');
          await runtime.requestLocalSorbetProviders(machineId, {
            method: 'sorbet/provider-endpoints-reset',
            params: { providerId },
          });
          await queryClient.invalidateQueries({
            queryKey: sorbetQueryKeys.providerEndpoints(workspaceScope, machineId),
          });
        },
        refresh: async () => {
          if (machineId) {
            await queryClient.invalidateQueries({
              queryKey: sorbetQueryKeys.authCatalog(workspaceScope, machineId),
            });
          }
        },
        syncStore: async () => {
          if (machineId) {
            await queryClient.invalidateQueries({
              queryKey: sorbetQueryKeys.authCatalog(workspaceScope, machineId),
            });
          }
        },
        updateHostSettings: (patch) => hostClearRef.current.updateHostSettings(patch),
      };
    }

    const activeMachineId = targetMachineId;
    const activeConfigId = targetConfigId;
    const storePrefix = sorbetQueryKeys.store(workspaceScope, activeMachineId, activeConfigId);
    const catalogKey = sorbetQueryKeys.authCatalog(workspaceScope, activeMachineId);

    const invalidateStore = () => queryClient.invalidateQueries({ queryKey: storePrefix });
    const invalidateStoreAndCatalog = () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: storePrefix }),
        queryClient.invalidateQueries({ queryKey: catalogKey }),
      ]);

    return {
      disconnect: async (providerId) => {
        let disconnected = false;
        let refreshPromise: Promise<void>;
        try {
          await runtime.requestLocalSorbetCredentials(activeMachineId, {
            method: 'sorbet/credentials-logout',
            params: { configId: activeConfigId, providerId },
          });
          disconnected = true;
        } finally {
          // An interrupted logout may still have happened on the machine; a
          // targeted store/catalog re-read settles the row either way without
          // re-fetching unrelated host settings.
          refreshPromise = invalidateStoreAndCatalog()
            .then(() => undefined)
            .catch(() => undefined);
          if (!disconnected) {
            await refreshPromise;
          }
        }
        await Promise.all([
          refreshPromise,
          clearOrphanedProviderModels(providerId).then(() => reprobe().catch(() => {})),
        ]);
      },
      createEndpoint: async (endpoint) => {
        const { models = [], authMode, kind, presetId, ...rest } = endpoint;
        const provider = {
          ...rest,
          ...(authModeCapable && authMode !== undefined ? { authMode } : {}),
          ...(authModeCapable && kind !== undefined ? { kind } : {}),
          ...(authModeCapable && presetId !== undefined ? { presetId } : {}),
          models,
        };
        const result = await runtime.requestLocalSorbetProviders(activeMachineId, {
          method: 'sorbet/providers-create',
          params: { configId: activeConfigId, provider },
        });
        if (result.type !== 'sorbet/providers-create') throw new Error('Unexpected response');
        void invalidateStore();
        return result.provider.id;
      },
      checkEndpoint: async (endpoint) => {
        const result = await runtime.requestLocalSorbetProviders(activeMachineId, {
          method: 'sorbet/providers-list',
          params: { configId: activeConfigId },
        });
        if (result.type !== 'sorbet/providers-list') throw new Error('Unexpected response');
        const mapped: CustomProvider[] = result.providers.map((provider) => ({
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
        queryClient.setQueryData(
          sorbetQueryKeys.providers(workspaceScope, activeMachineId, activeConfigId),
          mapped
        );
        void queryClient.invalidateQueries({
          queryKey: sorbetQueryKeys.models(workspaceScope, activeMachineId, activeConfigId),
        });
        return result.providers.find(
          (p) =>
            p.name === endpoint.name &&
            p.protocol === endpoint.protocol &&
            p.baseUrl === endpoint.baseUrl
        )?.id;
      },
      reloadMethods: async (providerId) => {
        const catalog = await queryClient.fetchQuery({
          ...sorbetAuthCatalogQueryOptions({
            runtime,
            workspaceId: workspaceScope,
            machineId: activeMachineId,
            enabled: true,
          }),
          staleTime: 0,
        });
        if (
          !catalog.supported ||
          !catalog.methods.some((method) => method.providerId === providerId)
        )
          throw new Error('Endpoint sign-in method unavailable');
      },
      updateEndpoint: async (providerId, endpoint) => {
        const { authMode, kind, presetId, ...rest } = endpoint;
        const provider = {
          ...rest,
          ...(authModeCapable && authMode !== undefined ? { authMode } : {}),
          ...(authModeCapable && kind !== undefined ? { kind } : {}),
          ...(authModeCapable && presetId !== undefined ? { presetId } : {}),
        };
        let updated = false;
        try {
          const result = await runtime.requestLocalSorbetProviders(activeMachineId, {
            method: 'sorbet/providers-update',
            params: { configId: activeConfigId, providerId, provider },
          });
          if (result.type !== 'sorbet/providers-update') throw new Error('Unexpected response');
          updated = true;
        } finally {
          void invalidateStore();
        }
        if (updated) {
          await reprobe().catch(() => {});
        }
      },
      setProviderEndpoint: async (providerId, apiType, baseUrl) => {
        let updated = false;
        try {
          await runtime.requestLocalSorbetProviders(activeMachineId, {
            method: 'sorbet/provider-endpoints-set',
            params: { configId: activeConfigId, providerId, apiType, baseUrl },
          });
          updated = true;
        } finally {
          void Promise.all([
            queryClient.invalidateQueries({
              queryKey: sorbetQueryKeys.providerEndpoints(workspaceScope, activeMachineId),
            }),
            invalidateStoreAndCatalog(),
          ]);
        }
        if (updated) {
          await reprobe().catch(() => {});
        }
      },
      resetProviderEndpoint: async (providerId) => {
        let reset = false;
        try {
          await runtime.requestLocalSorbetProviders(activeMachineId, {
            method: 'sorbet/provider-endpoints-reset',
            params: { configId: activeConfigId, providerId },
          });
          reset = true;
        } finally {
          void Promise.all([
            queryClient.invalidateQueries({
              queryKey: sorbetQueryKeys.providerEndpoints(workspaceScope, activeMachineId),
            }),
            invalidateStoreAndCatalog(),
          ]);
        }
        if (reset) {
          await reprobe().catch(() => {});
        }
      },
      scanLocalProviders: async () => {
        if (!localProvidersCapable) return;
        await queryClient.invalidateQueries({
          queryKey: sorbetQueryKeys.localProbe(workspaceScope, activeMachineId),
        });
      },
      deleteEndpoint: async (providerId) => {
        let deleted = false;
        try {
          await runtime.requestLocalSorbetProviders(activeMachineId, {
            method: 'sorbet/providers-delete',
            params: { configId: activeConfigId, providerId },
          });
          deleted = true;
        } finally {
          // Same uncertainty as logout: the delete may have landed.
          void invalidateStoreAndCatalog();
        }
        // Removing a Provider removes its advertised sign-in method too, so the
        // capability probe runs again — a stale method would offer sign-in to
        // an endpoint that no longer exists.
        if (deleted) {
          await clearOrphanedProviderModels(providerId);
          // Re-probing can wait on a cold agent start; the Provider is already gone
          // and must not keep the row's deletion spinner alive meanwhile.
          void reprobe().catch(() => {});
        }
      },
      createAccount: async (account) => {
        if (!providerAccountsCapable) {
          throw new Error('Sorbet provider accounts unavailable');
        }
        const result = await runtime.requestLocalSorbetProviders(activeMachineId, {
          method: 'sorbet/provider-accounts-create',
          params: { configId: activeConfigId, account },
        });
        if (result.type !== 'sorbet/provider-accounts-create') {
          throw new Error('Unexpected response');
        }
        void Promise.all([
          invalidateStoreAndCatalog(),
          endpointsCapable
            ? queryClient.invalidateQueries({
                queryKey: sorbetQueryKeys.providerEndpoints(workspaceScope, activeMachineId),
              })
            : Promise.resolve(),
        ]);
        return {
          id: result.account.id,
          baseProviderId: result.account.baseProviderId,
          name: result.account.name,
        };
      },
      updateAccount: async (providerId, account) => {
        if (!providerAccountsCapable) {
          throw new Error('Sorbet provider accounts unavailable');
        }
        let updated: ProviderAccount | null = null;
        try {
          const result = await runtime.requestLocalSorbetProviders(activeMachineId, {
            method: 'sorbet/provider-accounts-update',
            params: { configId: activeConfigId, providerId, account },
          });
          if (result.type !== 'sorbet/provider-accounts-update') {
            throw new Error('Unexpected response');
          }
          updated = {
            id: result.account.id,
            baseProviderId: result.account.baseProviderId,
            name: result.account.name,
          };
        } finally {
          void invalidateStoreAndCatalog();
        }
        if (updated) {
          await reprobe().catch(() => {});
          return updated;
        }
        throw new Error('Account update failed');
      },
      deleteAccount: async (providerId) => {
        if (!providerAccountsCapable) {
          throw new Error('Sorbet provider accounts unavailable');
        }
        let deleted = false;
        try {
          await runtime.requestLocalSorbetProviders(activeMachineId, {
            method: 'sorbet/provider-accounts-delete',
            params: { configId: activeConfigId, providerId },
          });
          deleted = true;
        } finally {
          void Promise.all([
            invalidateStoreAndCatalog(),
            endpointsCapable
              ? queryClient.invalidateQueries({
                  queryKey: sorbetQueryKeys.providerEndpoints(workspaceScope, activeMachineId),
                })
              : Promise.resolve(),
            hostClearRef.current.hostSettingsCapable
              ? queryClient.invalidateQueries({
                  queryKey: sorbetQueryKeys.hostSettings(workspaceScope, activeMachineId),
                })
              : Promise.resolve(),
          ]);
        }
        if (deleted) {
          await clearOrphanedProviderModels(providerId);
          void reprobe().catch(() => {});
        }
      },
      refresh: async (providerId) => {
        let refreshed = false;
        try {
          await runtime.requestLocalSorbetProviders(activeMachineId, {
            method: 'sorbet/providers-refresh',
            params: providerId
              ? { configId: activeConfigId, providerId }
              : { configId: activeConfigId },
          });
          refreshed = true;
        } finally {
          if (providerId) void invalidateStore();
          else void invalidateStoreAndCatalog();
        }
        if (refreshed && publishedTargetRef.current) {
          await reprobe().catch(() => {});
        }
      },
      syncStore: async () => {
        await invalidateStoreAndCatalog();
      },
      updateHostSettings: (patch) => hostClearRef.current.updateHostSettings(patch),
    };
  }, [
    authModeCapable,
    clearOrphanedProviderModels,
    endpointsCapable,
    localProvidersCapable,
    machineId,
    providerAccountsCapable,
    queryClient,
    reprobe,
    runtime,
    targetConfigId,
    targetMachineId,
    workspaceScope,
  ]);

  return (
    <TargetContext.Provider value={publishedTarget}>
      <ManagementTargetContext.Provider value={target}>
        <SorbetStateContext.Provider value={sorbetState}>
          <SorbetHostSettingsContext.Provider value={hostSettings}>
            <SorbetActionsContext.Provider value={actions}>
              {children}
            </SorbetActionsContext.Provider>
          </SorbetHostSettingsContext.Provider>
        </SorbetStateContext.Provider>
      </ManagementTargetContext.Provider>
    </TargetContext.Provider>
  );
}
