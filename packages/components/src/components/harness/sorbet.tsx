/*
 * The bridge between the drawn harness and the real Sorbet agent. Sorbet owns
 * credentials and custom providers on its machine; Lody reads them over
 * Machine RPC (`sorbet/credentials-*`, `sorbet/providers-*`) and mirrors the
 * descriptors into the harness store so every panel can render them. Secrets
 * never cross the wire — a credential here is `{ providerId, type }`, and a
 * key the user types goes through the protected authentication interaction
 * into `control.authentication.login()` on the target machine.
 *
 * What the bridge resolves, in order: which machine the page is scoped to,
 * which agent config on it is Sorbet (`cliType === 'builtin'`,
 * `agentType === 'sorbet'`, lowest id like the old Lody Agent page), whether
 * the machine speaks the control protocols, then credentials, Providers, and
 * the available model catalog from the shared Sorbet data directory.
 */
import { useAtomValue, useSetAtom } from 'jotai';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  getMachineFlockSorbetStore,
  MACHINE_PROTOCOL_CAPABILITIES,
  machineSupportsProtocolCapability,
  SORBET_CREDENTIALS_PROTOCOL_VERSION,
  SORBET_HOST_SETTINGS_HARNESS_FEEDBACK_PROTOCOL_VERSION,
  SORBET_HOST_SETTINGS_CLEAR_PROTOCOL_VERSION,
  SORBET_HOST_SETTINGS_PROTOCOL_VERSION,
  SORBET_PROVIDERS_CATALOG_PROTOCOL_VERSION,
  SORBET_PROVIDERS_UPDATE_PROTOCOL_VERSION,
  SORBET_REMOTE_RPC_PROTOCOL_VERSION,
  type AgentConfigId,
  type AgentConfigMeta,
  type MachineFlockSorbetStore,
  type MachineId,
  type MachineViewMeta,
} from '@lody/shared';
import type { SorbetHostSettingsUpdate } from '@lody/shared/local-machine-rpc';

import {
  cmdPatchAgentConfigAtom,
  getAllProviderSetupsAtom,
  getAgentConfigsByMachineAtomFamily,
} from '@/atoms/agents';
import { localMachineIdAtom, localProbeAttemptedAtom } from '@/atoms/local-probe';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import { useMachineFlockAgentConfigsForMachineIds } from '@/hooks/use-machine-flock-agent-configs';
import { useMachineFlockRows } from '@/hooks/use-machine-flock-rows';
import { useRefreshMachineAcpCapabilities } from '@/hooks/use-refresh-machine-acp-capabilities';
import { isElectronRenderer } from '@/lib/electron';

import { useHarnessDevices } from './machines';
import {
  getHarness,
  harness,
  modelSelectorUsesProvider,
  onHarnessTargetClear,
  type EndpointProtocol,
  type HarnessState,
} from './store';

/** Where the page's reads and writes land, once resolved. */
export interface SorbetTarget {
  machineId: MachineId;
  configId: AgentConfigId;
  config: AgentConfigMeta;
}

const TargetContext = createContext<SorbetTarget | null>(null);
const ManagementTargetContext = createContext<SorbetTarget | null>(null);

/** Pending configs may manage endpoints while awaiting authentication or repairing failed verification. */
export const useSorbetManagementTarget = () => useContext(ManagementTargetContext);

/** The resolved machine + Sorbet config this page manages; null when unknown. */
export const useSorbetTarget = () => useContext(TargetContext);

const isSorbetConfig = (config: Pick<AgentConfigMeta, 'cliType' | 'agentType'>) =>
  config.cliType === 'builtin' && config.agentType === 'sorbet';

/**
 * What the providers page can say about the machine's store:
 *   loading      — the first read has not answered yet
 *   ready        — credentials and endpoints are what the machine reported
 *   error        — a read failed; the drawn lists are empty, not stale
 *   unsupported  — the machine speaks neither store protocol (older daemon)
 *   unreachable  — the machine speaks the store only to a client on that
 *                  machine, and this workspace has no encrypted plane; an
 *                  unaskable store is not an empty one
 *   no-agent     — no Sorbet config exists on this machine yet
 *   no-runtime   — the workspace runtime is gone, so nothing can be asked
 */
export type SorbetStatus =
  | 'loading'
  | 'ready'
  | 'error'
  | 'unsupported'
  | 'unreachable'
  | 'no-agent'
  | 'no-runtime';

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

/** The wire name for a stored key; the harness calls the same thing `key`. */
const wireMethod = (type: string): HarnessState['credentials'][string]['method'] =>
  type === 'oauth' ? 'oauth' : type === 'local' ? 'local' : 'key';

/**
 * One stored credential as a drawn row. Shared by the RPC read and the mirror
 * read so a plaintext workspace and the desktop cannot describe the same stored
 * key differently.
 */
function credentialRows(
  credentials: readonly { providerId: string; type: string }[]
): HarnessState['credentials'] {
  const rows: HarnessState['credentials'] = {};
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
 * What a machine mirrored into its Flock, as the drawn lists. `null` when the
 * connection list itself was never published: every control that offers a
 * connection is drawn from it, so without that family the page has nothing it
 * may claim. An absent row is never an empty store. The stamp is the oldest
 * family's: the newest list is only as good as the stalest one beside it.
 */
function mirroredStore(
  mirror: MachineFlockSorbetStore
): (Pick<HarnessState, 'credentials' | 'customs' | 'models'> & { mirroredAt: number }) | null {
  if (!mirror.credentials) return null;
  const credentials = mirror.credentials;
  const stamps = [credentials, mirror.providers, mirror.models]
    .filter((row) => row !== undefined)
    .map((row) => row.mirroredAt);
  return {
    credentials: credentialRows(credentials.credentials),
    customs: (mirror.providers?.providers ?? []).map((provider) => ({
      id: provider.id,
      name: provider.name,
      protocol: provider.protocol as EndpointProtocol,
      baseUrl: provider.baseUrl,
      models: provider.models.map((model) => ({ id: model.id, name: model.name })),
    })),
    models: (mirror.models?.models ?? []).map((model) => ({
      selector: model.selector,
      providerId: model.providerId,
      modelId: model.modelId,
      displayName: model.displayName,
    })),
    mirroredAt: Math.min(...stamps),
  };
}

/** How old a machine's mirrored read is, in the page's own words. */
export function formatMirrorAge(mirroredAt: number, nowMs = Date.now()): string {
  const elapsedMs = Math.max(0, nowMs - mirroredAt);
  if (elapsedMs < 60_000) return 'just now';
  const minutes = Math.floor(elapsedMs / 60_000);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  return `${Math.floor(hours / 24)} d ago`;
}

export interface SorbetActions {
  /** Logout and delete are writes on the machine; a re-read settles them. */
  disconnect: (providerId: string) => Promise<void>;
  createEndpoint: (endpoint: {
    name: string;
    protocol: EndpointProtocol;
    baseUrl: string;
    models?: { id: string; name?: string }[];
  }) => Promise<string>;
  /** Name, protocol and base URL; Sorbet keeps the endpoint's models. */
  updateEndpoint: (
    providerId: string,
    endpoint: { name: string; protocol: EndpointProtocol; baseUrl: string }
  ) => Promise<void>;
  checkEndpoint: (endpoint: {
    name: string;
    protocol: EndpointProtocol;
    baseUrl: string;
  }) => Promise<string | undefined>;
  reloadMethods: (providerId: string) => Promise<void>;
  deleteEndpoint: (providerId: string) => Promise<void>;
  /** Rediscovers models — every dynamic Provider, or just `providerId` — then re-reads. */
  refresh: (providerId?: string) => Promise<void>;
  /**
   * Merges a Host-settings patch on the machine (`sorbet/host-settings-update`)
   * and draws the settings it answers with, then re-reads as a recovery path.
   * No `configId`: Host settings are machine-wide, not per Provider.
   */
  updateHostSettings: (patch: SorbetHostSettingsUpdate) => Promise<void>;
}

const unavailable = () => Promise.reject(new Error('Lody Agent is unavailable'));
const noopUpdateHostSettings = () =>
  Promise.reject(new Error('This machine does not support Host settings'));
const noopActions: SorbetActions = {
  disconnect: unavailable,
  createEndpoint: unavailable,
  updateEndpoint: unavailable,
  checkEndpoint: unavailable,
  reloadMethods: unavailable,
  deleteEndpoint: unavailable,
  refresh: async () => {},
  updateHostSettings: unavailable,
};

/**
 * Module-scoped painted-target markers so unmounting and remounting the Lody
 * Agent tab (or unrelated Machine Flock writes) keeps the last verified lists
 * painted while background revalidation runs, while switching devices or
 * resetting the store immediately clears them.
 */
let paintedCatalogKey: string | null = null;
let paintedTargetKey: string | null = null;
let paintedHostKey: string | null = null;

onHarnessTargetClear(() => {
  paintedCatalogKey = null;
  paintedTargetKey = null;
  paintedHostKey = null;
});

/**
 * Keeps `state.credentials` and `state.customs` in the harness store in step
 * with what Sorbet reports, and exposes the mutations the rows call. Mounted
 * once at the top of the surface; everything below reads the store.
 */
export function SorbetBridge({ children }: { children: ReactNode }) {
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
  /**
   * Every Flock write replaces the rows object even when the 'sorbetStore' rows
   * are untouched, so the mirror is keyed by content: bare identity would restart
   * the live store read below on every unrelated write.
   */
  const mirrorKey = useMemo(
    () =>
      [
        mirror.credentials ? JSON.stringify(mirror.credentials) : '',
        mirror.providers ? JSON.stringify(mirror.providers) : '',
        mirror.models ? JSON.stringify(mirror.models) : '',
      ].join('\0'),
    [mirror]
  );
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const stableMirror = useMemo(() => mirror, [mirrorKey]);
  const refreshCapabilities = useRefreshMachineAcpCapabilities();
  // Bumping this after a sign-in or a mutation re-reads both lists.
  const [version, setVersion] = useState(0);
  const [endpointVersion, reloadEndpoints] = useState(0);
  const [hostSettingsVersion, reloadHostSettings] = useState(0);
  const catalogEpoch = useRef(0);
  const generation = useRef(0);
  const hostSettingsGeneration = useRef(0);

  const config = useMemo(
    () => configs.filter(isSorbetConfig).sort((a, b) => a.id.localeCompare(b.id))[0],
    [configs]
  );
  const publishedTarget: SorbetTarget | null =
    machineId && config ? { machineId, configId: config.id, config } : null;
  const pendingSetup = setups.find(
    (setup) => setup.machineId === machineId && isSorbetConfig(setup.config)
  );
  const pendingConfig =
    pendingSetup?.status === 'awaiting-auth' || pendingSetup?.status === 'failed'
      ? pendingSetup.config
      : undefined;
  const target =
    publishedTarget ??
    (machineId && pendingConfig
      ? { machineId, configId: pendingConfig.id, config: pendingConfig }
      : null);
  const hasMachine = !!machine;
  const access = machine ? sorbetStoreAccess(machine, localMachineId) : null;
  const supportsCatalog = !!machine && supportsSorbetCredentialsCatalog(machine, localMachineId);
  const workspaceScope = runtime?.workspaceId ?? '';

  const readCatalog = useCallback(async () => {
    if (!runtime || !machineId) throw new Error('Authentication directory unavailable');
    const epoch = ++catalogEpoch.current;
    const catalogKey = `${workspaceScope}\0${machineId}`;
    try {
      const result = await runtime.requestLocalSorbetCredentials(machineId, {
        method: 'sorbet/credentials-list',
        params: {},
      });
      if (epoch !== catalogEpoch.current) return undefined;
      if (result.type !== 'sorbet/credentials-list' || !result.authenticationMethods) {
        paintedCatalogKey = null;
        harness.applyAuthentication([], 'unsupported');
        return undefined;
      }
      paintedCatalogKey = catalogKey;
      harness.applyAuthentication(result.authenticationMethods, 'ready');
      return result.authenticationMethods;
    } catch (error) {
      if (epoch === catalogEpoch.current) {
        const keepMethods =
          paintedCatalogKey === catalogKey ? getHarness().authenticationMethods : [];
        if (!keepMethods.length) paintedCatalogKey = null;
        harness.applyAuthentication(keepMethods, 'error');
      }
      throw error;
    }
  }, [runtime, machineId, workspaceScope]);
  useLayoutEffect(() => {
    return () => {
      catalogEpoch.current++;
    };
  }, [readCatalog]);

  useEffect(() => {
    if (!runtime || !machineId || !supportsCatalog || effectiveLoading) {
      paintedCatalogKey = null;
      harness.applyAuthentication([], effectiveLoading ? 'loading' : 'unsupported');
      return;
    }
    const catalogKey = `${workspaceScope}\0${machineId}`;
    if (paintedCatalogKey !== catalogKey || getHarness().authenticationStatus !== 'ready') {
      harness.applyAuthentication([], 'loading');
    }
    void readCatalog().catch(() => {});
    return () => {
      catalogEpoch.current++;
    };
  }, [runtime, supportsCatalog, machineId, effectiveLoading, version, workspaceScope, readCatalog]);

  useEffect(() => {
    const current = ++generation.current;
    // First decide what the rows can even be told, then read — in that order,
    // so a machine switch never leaves a stale list painted as current.
    const empty = {
      credentials: {} as HarnessState['credentials'],
      customs: [] as HarnessState['customs'],
      models: [] as HarnessState['models'],
    };
    if (effectiveLoading) {
      paintedTargetKey = null;
      harness.applyRemote({ ...empty, mirroredAt: null, status: 'loading' });
      return;
    }
    if (!hasMachine) {
      paintedTargetKey = null;
      harness.applyRemote({ ...empty, mirroredAt: null, status: 'unsupported' });
      return;
    }
    if (access !== 'store') {
      // The machine's own read, for a client that cannot ask it.
      paintedTargetKey = null;
      const mirrored = mirroredStore(stableMirror);
      harness.applyRemote(
        mirrored
          ? { ...mirrored, status: 'mirrored' }
          : {
              ...empty,
              mirroredAt: null,
              status: access === 'needs-encryption' ? 'unreachable' : 'unsupported',
            }
      );
      return;
    }
    if (!target) {
      paintedTargetKey = null;
      harness.applyRemote({ ...empty, mirroredAt: null, status: 'no-agent' });
      return;
    }
    if (!runtime) {
      paintedTargetKey = null;
      harness.applyRemote({ ...empty, mirroredAt: null, status: 'no-runtime' });
      return;
    }
    const targetKey = `${workspaceScope}\0${target.machineId}\0${target.configId}`;
    const sameTarget = paintedTargetKey === targetKey;
    const previous = sameTarget ? getHarness() : null;
    const hasPaintedData =
      !!previous &&
      (previous.status === 'ready' ||
        Object.keys(previous.credentials).length > 0 ||
        previous.customs.length > 0 ||
        previous.models.length > 0);
    if (!hasPaintedData) {
      harness.applyRemote({ ...empty, mirroredAt: null, status: 'loading' });
    }
    paintedTargetKey = targetKey;
    void (async () => {
      // Overlap the three control reads so Web remote RPC pays one round-trip
      // window instead of three sequential prepare+execute handshakes, while
      // committing a single coherent generation when all three settle.
      const [credentials, customs, models] = await Promise.all([
        runtime
          .requestLocalSorbetCredentials(target.machineId, {
            method: 'sorbet/credentials-list',
            params: { configId: target.configId },
          })
          .then((result) =>
            result.type === 'sorbet/credentials-list' ? credentialRows(result.credentials) : null
          )
          .catch(() => null),
        runtime
          .requestLocalSorbetProviders(target.machineId, {
            method: 'sorbet/providers-list',
            params: { configId: target.configId },
          })
          .then((result) =>
            result.type === 'sorbet/providers-list'
              ? result.providers.map((provider) => ({
                  id: provider.id,
                  name: provider.name,
                  protocol: provider.protocol as EndpointProtocol,
                  baseUrl: provider.baseUrl,
                  models: provider.models.map((model) => ({ id: model.id, name: model.name })),
                }))
              : null
          )
          .catch(() => null),
        runtime
          .requestLocalSorbetProviders(target.machineId, {
            method: 'sorbet/models-list',
            params: { configId: target.configId },
          })
          .then((result) => (result.type === 'sorbet/models-list' ? result.models : null))
          .catch(() => null),
      ]);
      if (generation.current !== current) return;
      const storeReady = Boolean(credentials && customs);
      if (!storeReady && !hasPaintedData) paintedTargetKey = null;
      harness.applyRemote({
        // Cold reads that fail show nothing rather than another target's stale
        // connections; in-place refreshes on an already-painted target keep its
        // rows mounted so a transient error never collapses the page scroll.
        // A models-list failure alone keeps the store ready so broken custom
        // endpoints remain editable and removable.
        credentials: credentials ?? (hasPaintedData ? previous.credentials : {}),
        customs: customs ?? (hasPaintedData ? previous.customs : []),
        models: models ?? (hasPaintedData ? previous.models : []),
        mirroredAt: null,
        status: storeReady ? 'ready' : 'error',
      });
    })();
    return () => {
      generation.current++;
    };
  }, [
    runtime,
    target?.machineId,
    target?.configId,
    hasMachine,
    access,
    effectiveLoading,
    version,
    endpointVersion,
    workspaceScope,
    stableMirror,
  ]);

  const reread = useCallback(() => setVersion((value) => value + 1), []);
  const rereadStore = useCallback(() => reloadEndpoints((value) => value + 1), []);
  const rereadHostSettings = useCallback(() => reloadHostSettings((value) => value + 1), []);

  // Host settings are machine-scoped: the read depends on the host-settings
  // capability, not the Sorbet Provider config, so a machine without a Sorbet
  // config still reports them.
  const hostSettingsCapable = !!machine && supportsSorbetHostSettings(machine, localMachineId);
  const hostFeedbackCapable = !!machine && supportsSorbetHarnessFeedback(machine, localMachineId);
  const hostClearCapable = !!machine && supportsSorbetHostSettingsClear(machine, localMachineId);
  useEffect(() => {
    const current = ++hostSettingsGeneration.current;
    if (effectiveLoading) {
      paintedHostKey = null;
      harness.applyHostSettings(null, false, { status: 'loading', feedbackSupported: false });
      return;
    }
    if (!runtime || !machineId || !hostSettingsCapable) {
      paintedHostKey = null;
      harness.applyHostSettings(null, false, { status: 'unsupported', feedbackSupported: false });
      return;
    }
    const hostKey = `${workspaceScope}\0${machineId}`;
    const sameHost = paintedHostKey === hostKey;
    const previousSettings = sameHost ? getHarness().hostSettings : null;
    paintedHostKey = hostKey;
    harness.applyHostSettings(previousSettings, true, {
      status: previousSettings ? 'ready' : 'loading',
      feedbackSupported: hostFeedbackCapable,
      clearSupported: hostClearCapable,
    });
    void (async () => {
      try {
        const result = await runtime.requestLocalSorbetHostSettings(machineId, {
          method: 'sorbet/host-settings-get',
          params: {},
        });
        if (hostSettingsGeneration.current !== current) return;
        if (result.type === 'sorbet/host-settings-get') {
          harness.applyHostSettings(result.settings, true, {
            status: 'ready',
            feedbackSupported: hostFeedbackCapable && result.settings.harnessFeedback !== undefined,
            clearSupported: hostClearCapable,
          });
        }
      } catch {
        if (hostSettingsGeneration.current !== current) return;
        paintedHostKey = null;
        harness.applyHostSettings(previousSettings, true, {
          status: 'error',
          feedbackSupported: hostFeedbackCapable,
          clearSupported: hostClearCapable,
        });
      }
    })();
    return () => {
      hostSettingsGeneration.current++;
    };
    // `version` re-reads host settings alongside the store lists after a write.
  }, [
    runtime,
    machineId,
    effectiveLoading,
    hostSettingsCapable,
    hostFeedbackCapable,
    hostClearCapable,
    workspaceScope,
    version,
    hostSettingsVersion,
  ]);

  const machineIdRef = target?.machineId;
  const configIdRef = target?.configId;
  const hostSettingsReread = reread;

  // Host-settings writes need only the machine, not a Sorbet Provider config,
  // so this lives outside `actions` (which is gated on `configIdRef`).
  const updateHostSettings = useCallback(
    async (patch: SorbetHostSettingsUpdate) => {
      if (!runtime || !machineId || !hostSettingsCapable) {
        throw new Error('This machine does not support Host settings');
      }
      const generation = hostSettingsGeneration.current;
      try {
        const result = await runtime.requestLocalSorbetHostSettings(machineId, {
          method: 'sorbet/host-settings-update',
          params: { patch },
        });
        // The answer already carries the merged settings: drawing those is what
        // moves the control under the pointer, instead of waiting for the
        // re-read below, which is only the recovery path.
        if (generation === hostSettingsGeneration.current) {
          harness.applyHostSettings(result.settings, true, {
            status: 'ready',
            feedbackSupported: hostFeedbackCapable && result.settings.harnessFeedback !== undefined,
            clearSupported: hostClearCapable,
          });
        }
      } finally {
        // Re-reads both the Host settings and the store lists; an interrupted
        // update may still have landed on the machine.
        hostSettingsReread();
      }
    },
    [
      runtime,
      machineId,
      hostSettingsCapable,
      hostFeedbackCapable,
      hostClearCapable,
      hostSettingsReread,
    ]
  );
  useEffect(() => {
    currentHostSettingsUpdate.current = updateHostSettings;
    currentHostSettingsRefresh.current = rereadHostSettings;
    return () => {
      if (currentHostSettingsUpdate.current === updateHostSettings) {
        currentHostSettingsUpdate.current = noopUpdateHostSettings;
      }
      if (currentHostSettingsRefresh.current === rereadHostSettings) {
        currentHostSettingsRefresh.current = noopRefreshHostSettings;
      }
    };
  }, [updateHostSettings, rereadHostSettings]);

  const refreshCapabilitiesRef = useRef(refreshCapabilities);
  refreshCapabilitiesRef.current = refreshCapabilities;
  const publishedTargetRef = useRef(publishedTarget);
  publishedTargetRef.current = publishedTarget;
  const hostClearRef = useRef({ hostSettingsCapable, hostClearCapable, updateHostSettings });
  hostClearRef.current = { hostSettingsCapable, hostClearCapable, updateHostSettings };

  const reprobe = useCallback(async () => {
    const published = publishedTargetRef.current;
    if (!runtime || !published) return;
    const response = await refreshCapabilitiesRef.current({
      machineId: published.machineId,
      configId: published.configId,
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
        hostSettingsCapable: canHost,
        hostClearCapable: canClear,
        updateHostSettings: writeHost,
      } = hostClearRef.current;
      if (canHost && canClear) {
        const currentHost = getHarness().hostSettings;
        const clearChild = currentHost?.defaultChildModel?.providerId === providerId;
        const clearReviewer = currentHost?.approvalReviewer?.providerId === providerId;
        if (clearChild || clearReviewer) {
          await writeHost({
            ...(clearChild ? { defaultChildModel: null } : {}),
            ...(clearReviewer ? { approvalReviewer: null } : {}),
          }).catch(() => {});
        }
      }
    },
    [patchAgentConfig]
  );

  const actions = useMemo<SorbetActions>(() => {
    if (!runtime) return noopActions;
    if (!machineIdRef || !configIdRef) {
      // Catalog discovery is machine-wide and must remain retryable before setup.
      return { ...noopActions, refresh: async () => reread() };
    }
    const machineId = machineIdRef;
    const configId = configIdRef;
    return {
      disconnect: async (providerId) => {
        let disconnected = false;
        try {
          await runtime.requestLocalSorbetCredentials(machineId, {
            method: 'sorbet/credentials-logout',
            params: { configId, providerId },
          });
          disconnected = true;
        } finally {
          // An interrupted logout may still have happened on the machine; a
          // re-read settles the row either way.
          reread();
        }
        if (disconnected) {
          await clearOrphanedProviderModels(providerId);
          await reprobe().catch(() => {});
        }
      },
      createEndpoint: async (endpoint) => {
        const { models = [], ...rest } = endpoint;
        const result = await runtime.requestLocalSorbetProviders(machineId, {
          method: 'sorbet/providers-create',
          params: { configId, provider: { ...rest, models } },
        });
        if (result.type !== 'sorbet/providers-create') throw new Error('Unexpected response');
        reloadEndpoints((v) => v + 1);
        return result.provider.id;
      },
      checkEndpoint: async (endpoint) => {
        const result = await runtime.requestLocalSorbetProviders(machineId, {
          method: 'sorbet/providers-list',
          params: { configId },
        });
        if (result.type !== 'sorbet/providers-list') throw new Error('Unexpected response');
        reloadEndpoints((v) => v + 1);
        return result.providers.find(
          (p) =>
            p.name === endpoint.name &&
            p.protocol === endpoint.protocol &&
            p.baseUrl === endpoint.baseUrl
        )?.id;
      },
      reloadMethods: async (providerId) => {
        const methods = await readCatalog();
        if (!methods?.some((method) => method.providerId === providerId))
          throw new Error('Endpoint sign-in method unavailable');
      },
      updateEndpoint: async (providerId, endpoint) => {
        let updated = false;
        try {
          const result = await runtime.requestLocalSorbetProviders(machineId, {
            method: 'sorbet/providers-update',
            params: { configId, providerId, provider: endpoint },
          });
          if (result.type !== 'sorbet/providers-update') throw new Error('Unexpected response');
          updated = true;
        } finally {
          rereadStore();
        }
        if (updated) {
          await reprobe().catch(() => {});
        }
      },
      deleteEndpoint: async (providerId) => {
        let deleted = false;
        try {
          await runtime.requestLocalSorbetProviders(machineId, {
            method: 'sorbet/providers-delete',
            params: { configId, providerId },
          });
          deleted = true;
        } finally {
          // Same uncertainty as logout: the delete may have landed.
          reread();
        }
        // Removing a Provider removes its advertised sign-in method too, so the
        // capability probe runs again — a stale method would offer sign-in to
        // an endpoint that no longer exists.
        if (deleted) {
          // The Provider is gone for good, so its profile pick cannot become
          // valid on another read; a disconnect keeps the pick for re-login.
          harness.forgetProviderModels(providerId);
          await clearOrphanedProviderModels(providerId);
          await reprobe().catch(() => {});
        }
      },
      refresh: async (providerId) => {
        let refreshed = false;
        try {
          await runtime.requestLocalSorbetProviders(machineId, {
            method: 'sorbet/providers-refresh',
            params: providerId ? { configId, providerId } : { configId },
          });
          refreshed = true;
        } finally {
          if (providerId) rereadStore();
          else reread();
        }
        if (refreshed && publishedTargetRef.current) {
          await reprobe().catch(() => {});
        }
      },
      // Kept on the interface for shape; `sorbet.updateHostSettings` calls
      // `currentHostSettingsUpdate` directly so it works without a config.
      updateHostSettings: (patch) => currentHostSettingsUpdate.current(patch),
    };
  }, [
    runtime,
    machineIdRef,
    configIdRef,
    reread,
    rereadStore,
    reprobe,
    readCatalog,
    clearOrphanedProviderModels,
  ]);

  // Rows call the actions through this ref so an in-flight click never holds a
  // stale machineId after a machine switch.
  useLayoutEffect(() => {
    currentActions.current = actions;
    return () => {
      if (currentActions.current === actions) currentActions.current = noopActions;
    };
  }, [actions]);

  return (
    <TargetContext.Provider value={publishedTarget}>
      <ManagementTargetContext.Provider value={target}>{children}</ManagementTargetContext.Provider>
    </TargetContext.Provider>
  );
}

const currentActions: { current: SorbetActions } = { current: noopActions };
const noopRefreshHostSettings = () => {};
const currentHostSettingsRefresh: { current: () => void } = {
  current: noopRefreshHostSettings,
};
const currentHostSettingsUpdate: { current: (patch: SorbetHostSettingsUpdate) => Promise<void> } = {
  current: noopUpdateHostSettings,
};

/** Capture one target for a multi-step user action. */
export const captureSorbetActions = () => currentActions.current;

/** The resolved RPC actions; safe to call from any row's event handler. */
export const sorbet: Omit<SorbetActions, 'checkEndpoint' | 'reloadMethods'> & {
  refreshHostSettings: () => void;
} = {
  disconnect: (providerId) => currentActions.current.disconnect(providerId),
  createEndpoint: (endpoint) => currentActions.current.createEndpoint(endpoint),
  updateEndpoint: (providerId, endpoint) =>
    currentActions.current.updateEndpoint(providerId, endpoint),
  deleteEndpoint: (providerId) => currentActions.current.deleteEndpoint(providerId),
  refresh: (providerId) => currentActions.current.refresh(providerId),
  refreshHostSettings: () => currentHostSettingsRefresh.current(),
  // Host settings are machine-scoped; go straight to the update callback so
  // a machine with the capability but no Sorbet config can still be written.
  updateHostSettings: (patch) => currentHostSettingsUpdate.current(patch),
};
