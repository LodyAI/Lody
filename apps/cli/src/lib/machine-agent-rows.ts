import { isDeepStrictEqual } from 'node:util';
import {
  getMachineFlockAgentConfigs,
  getMachineFlockDocId,
  machineFlockKeys,
  readMachineFlockRowsFromFlock,
  type AgentConfigMeta,
  type MachineFlockWritableFlock,
  type MachineId,
  type WorkspaceId,
} from '@lody/shared';
import type { SessionConfig, SessionProviderLaunchConfig } from '@/session/types';
import type { MachineAgentStore } from './machine-agent-store';

/** Deep copy of the Provider launch fields, before Git credentials enter session env. */
export const snapshotSessionProviderLaunchConfig = (
  config: SessionConfig
): SessionProviderLaunchConfig => ({
  agentCliType: config.agentCliType,
  agentType: config.agentType,
  env: config.env ? { ...config.env } : undefined,
  customAcp: config.customAcp
    ? {
        ...config.customAcp,
        ...(config.customAcp.args ? { args: [...config.customAcp.args] } : {}),
      }
    : undefined,
  runtimeOverrides: config.runtimeOverrides ? structuredClone(config.runtimeOverrides) : undefined,
  magpieGatewayUrl: config.magpieGatewayUrl,
  codexAuth: config.codexAuth ? structuredClone(config.codexAuth) : undefined,
  accountProfile: config.accountProfile ? structuredClone(config.accountProfile) : undefined,
  profileSharedAssets: config.profileSharedAssets,
});

const sessionProviderLaunchIdentity = (config: SessionProviderLaunchConfig) => ({
  cliType: config.agentCliType,
  agentType: config.agentType,
  env: config.env ?? {},
  customAcp: config.customAcp,
  runtimeOverrides: config.runtimeOverrides,
  magpieGatewayUrl: config.magpieGatewayUrl,
  codexAuth: config.codexAuth,
  accountProfile: config.accountProfile,
  profileSharedAssets: config.profileSharedAssets,
});

const machineProviderLaunchIdentity = (config: AgentConfigMeta) => ({
  cliType: config.cliType,
  agentType: config.agentType,
  env: config.env,
  customAcp: config.customAcp,
  runtimeOverrides: config.runtimeOverrides,
  magpieGatewayUrl: config.magpieGatewayUrl,
  codexAuth: config.codexAuth,
  accountProfile: config.accountProfile,
  profileSharedAssets: config.profileSharedAssets,
});

/** Whether a frozen session launch still matches the currently stored Provider launch. */
export const sessionProviderLaunchMatchesConfig = (
  sessionConfig: SessionProviderLaunchConfig,
  providerConfig: AgentConfigMeta | undefined
): boolean =>
  providerConfig !== undefined &&
  isDeepStrictEqual(
    sessionProviderLaunchIdentity(sessionConfig),
    machineProviderLaunchIdentity(providerConfig)
  );

const stores = new WeakMap<object, MachineAgentStore>();

type RepoWithFlocks<Handle> = { openFlockDoc(docId: string): Promise<Handle> };

/** From now on this replica's own-machine Agent rows come from `store`, never from a document. */
export function bindMachineAgentStore(repo: object, store: MachineAgentStore): void {
  stores.set(repo, store);
}

/** This process's store for `machineId`, also while it still waits for its import. */
export function getBoundMachineAgentStore(
  repo: object,
  machineId?: MachineId
): MachineAgentStore | undefined {
  const store = stores.get(repo);
  return store && (machineId === undefined || store.machineId === machineId) ? store : undefined;
}

/** The store that owns `machineId`'s Agents in this process, if this process is that machine. */
export function getMachineAgentStore(
  repo: object,
  machineId?: MachineId
): MachineAgentStore | undefined {
  const store = getBoundMachineAgentStore(repo, machineId);
  return store?.ownsRows ? store : undefined;
}

/**
 * The only way to open `MACHINE_AGENT_ROW_FAMILIES` rows. Opening the Machine Flock directly
 * would read rows that any writer of that document can author.
 */
export async function openMachineAgentRows<Handle extends { flock: unknown }>(
  repo: RepoWithFlocks<Handle>,
  workspaceId: WorkspaceId,
  machineId: MachineId
): Promise<{ flock: Handle['flock'] | MachineFlockWritableFlock; syncOnce(): Promise<unknown> }> {
  const store = getMachineAgentStore(repo, machineId);
  if (store) return { flock: store.flock, syncOnce: async () => undefined };
  const handle = await repo.openFlockDoc(getMachineFlockDocId(workspaceId, machineId));
  return {
    flock: handle.flock,
    syncOnce: async () => {
      if ('syncOnce' in handle && typeof handle.syncOnce === 'function') await handle.syncOnce();
    },
  };
}

export class MachineAgentUnavailableError extends Error {}

/** Sessions of ordinary workspaces can be older than Agent ids; they name only a type. */
function findOnlyAgentOfType(
  store: MachineAgentStore,
  request: Pick<SessionConfig, 'agentCliType' | 'agentType'>
): AgentConfigMeta | undefined {
  if (!store.importsSharedAgents) return undefined;
  const matches = Object.values(
    getMachineFlockAgentConfigs(
      readMachineFlockRowsFromFlock(store.flock, { families: ['agentConfig'] })
    )
  ).filter(
    (config) => config.cliType === request.agentCliType && config.agentType === request.agentType
  );
  return matches.length === 1 ? matches[0] : undefined;
}

/** The stored Agent a launch may use; throws when the request names none of them. */
function requireMachineAgent(
  store: MachineAgentStore,
  request: Pick<SessionConfig, 'agentConfigId' | 'agentCliType' | 'agentType'>
): AgentConfigMeta {
  if (store.damaged)
    throw new MachineAgentUnavailableError(
      "The file that holds this machine's Agents is damaged. The machine's owner must restore or remove it."
    );
  const id = request.agentConfigId;
  if (id && store.needsReview(id))
    throw new MachineAgentUnavailableError(
      "This Agent was set up before this version of Lody. The machine's owner must review it in Settings > AI Providers before it can run."
    );
  if (!store.migrated)
    throw new MachineAgentUnavailableError(
      'Lody is still updating the Agents on this machine. Try again when the machine is online.'
    );
  const config = id
    ? getMachineFlockAgentConfigs(
        readMachineFlockRowsFromFlock(store.flock, { prefixes: [machineFlockKeys.agentConfig(id)] })
      )[id]
    : findOnlyAgentOfType(store, request);
  if (!config || config.cliType !== request.agentCliType || config.agentType !== request.agentType)
    throw new MachineAgentUnavailableError(
      "This Agent is not set up on this machine. Choose another Agent, or ask the machine's owner to add it."
    );
  return config;
}

/**
 * Last step before a session starts an Agent process: the request chooses the Agent by id,
 * and every launch field comes from the store whatever the request or its metadata carried.
 */
export function applyMachineAgentLaunch(
  repo: object,
  machineId: MachineId,
  request: SessionConfig
): void {
  const store = getMachineAgentStore(repo, machineId);
  if (!store) return;
  const config: Partial<AgentConfigMeta> = request.agentConfigId?.startsWith('plugin:')
    ? {}
    : requireMachineAgent(store, request);
  request.customAcp = config.customAcp;
  request.runtimeOverrides = config.runtimeOverrides;
  request.magpieGatewayUrl = config.magpieGatewayUrl;
  request.env = { ...config.env };
  request.codexAuth = config.codexAuth;
  request.accountProfile = config.accountProfile;
  request.profileSharedAssets = config.profileSharedAssets;
  request.worktreeSetup = undefined;
  request.worktreeCleanup = undefined;
}
