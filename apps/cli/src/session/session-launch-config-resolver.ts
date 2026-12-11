import {
  buildSessionLaunchConfig,
  getMachineFlockAgentConfigs,
  getMachineFlockSessionLaunchConfig,
  getSessionLaunchConfigLegacyFields,
  machineFlockKeys,
  mergeSessionLaunchConfig,
  readMachineFlockRowsFromFlock,
  type AgentConfigId,
  type AgentConfigMeta,
  type MachineFlockReadableFlock,
  type MachineId,
  type SessionId,
  type SessionLaunchConfig,
  type SessionMeta,
  type WorkspaceId,
} from '@lody/shared';
import { getMachineAgentStore, openMachineAgentRows } from '@/lib/machine-agent-rows';
import { formatErrorMessage } from '@/utils/format-error';

type LoggerLike = {
  debug(message: string): void;
};

type RepoLike = {
  openFlockDoc(docId: string): Promise<{ flock: MachineFlockReadableFlock }>;
};

export type AgentConfigLaunchFields = Pick<
  AgentConfigMeta,
  | 'customAcp'
  | 'runtimeOverrides'
  | 'magpieGatewayUrl'
  | 'env'
  | 'codexAuth'
  | 'accountProfile'
  | 'profileSharedAssets'
> &
  Partial<Pick<AgentConfigMeta, 'id' | 'machineId' | 'name' | 'cliType' | 'agentType'>>;

type WorkspaceDocumentLike = {
  repo: RepoLike;
  getAgentConfigById(
    agentConfigId: AgentConfigId,
    machineId?: MachineId
  ): Promise<AgentConfigLaunchFields | null>;
};

export type SessionLaunchConfigResolution = {
  config: SessionLaunchConfig | undefined;
  source: 'agent-config' | 'legacy-session' | 'none';
};

export type MachineSessionLaunchSnapshot = {
  legacy: SessionLaunchConfig | undefined;
  agentConfig: AgentConfigLaunchFields | null;
  resolution: SessionLaunchConfigResolution;
};

function preserveWorktreeScriptsOnly(
  legacy: SessionLaunchConfig | undefined
): SessionLaunchConfig | undefined {
  if (!legacy?.worktreeSetup && !legacy?.worktreeCleanup) return undefined;
  return {
    ...(legacy.worktreeSetup ? { worktreeSetup: legacy.worktreeSetup } : {}),
    ...(legacy.worktreeCleanup ? { worktreeCleanup: legacy.worktreeCleanup } : {}),
  };
}

function resolveSessionLaunchConfigFromSources(input: {
  legacy: SessionLaunchConfig | undefined;
  agentConfig: AgentConfigLaunchFields | null | undefined;
  preserveLegacyLaunchFields?: boolean;
}): SessionLaunchConfigResolution {
  if (!input.agentConfig) {
    const config =
      input.preserveLegacyLaunchFields === false
        ? preserveWorktreeScriptsOnly(input.legacy)
        : input.legacy;
    return {
      config,
      source: config ? 'legacy-session' : 'none',
    };
  }
  return {
    config: buildSessionLaunchConfig({
      codexAuth: input.agentConfig.codexAuth,
      accountProfile: input.agentConfig.accountProfile,
      profileSharedAssets: input.agentConfig.profileSharedAssets,
      customAcp: input.agentConfig.customAcp,
      runtimeOverrides: input.agentConfig.runtimeOverrides,
      magpieGatewayUrl: input.agentConfig.magpieGatewayUrl,
      env: input.agentConfig.env,
      worktreeSetup: input.legacy?.worktreeSetup,
      worktreeCleanup: input.legacy?.worktreeCleanup,
    }),
    source: 'agent-config',
  };
}

function buildSnapshot(
  legacy: SessionLaunchConfig | undefined,
  agentConfig: AgentConfigLaunchFields | null,
  preserveLegacyLaunchFields: boolean
): MachineSessionLaunchSnapshot {
  return {
    legacy,
    agentConfig,
    resolution: resolveSessionLaunchConfigFromSources({
      legacy,
      agentConfig,
      preserveLegacyLaunchFields,
    }),
  };
}

function isOverridingSessionAgent(
  agentConfigIdOverride: AgentConfigId | undefined,
  sessionMeta: SessionMeta | undefined
): boolean {
  return (
    agentConfigIdOverride !== undefined && agentConfigIdOverride !== sessionMeta?.agentConfigId
  );
}

export function readMachineSessionLaunchSnapshotFromFlock(input: {
  flock: MachineFlockReadableFlock;
  sessionId: SessionId;
  sessionMeta: SessionMeta | undefined;
  agentConfigIdOverride?: AgentConfigId;
}): MachineSessionLaunchSnapshot {
  const metaLegacy = getSessionLaunchConfigLegacyFields(input.sessionMeta);
  const agentConfigId = input.agentConfigIdOverride ?? input.sessionMeta?.agentConfigId;
  const rows = readMachineFlockRowsFromFlock(input.flock, {
    prefixes: [
      machineFlockKeys.sessionLaunchConfig(input.sessionId),
      ...(agentConfigId ? [machineFlockKeys.agentConfig(agentConfigId)] : []),
    ],
  });
  const legacy = mergeSessionLaunchConfig(
    getMachineFlockSessionLaunchConfig(rows, input.sessionId),
    metaLegacy
  );
  const agentConfig = agentConfigId
    ? (getMachineFlockAgentConfigs(rows)[agentConfigId] ?? null)
    : null;
  return buildSnapshot(
    legacy,
    agentConfig,
    !isOverridingSessionAgent(input.agentConfigIdOverride, input.sessionMeta)
  );
}

async function readMachineSessionLaunchSnapshot(input: {
  repo: RepoLike;
  workspaceId: WorkspaceId;
  machineId: MachineId;
  sessionId: SessionId;
  sessionMeta: SessionMeta | undefined;
  agentConfigIdOverride?: AgentConfigId;
}): Promise<MachineSessionLaunchSnapshot> {
  const handle = await openMachineAgentRows(input.repo, input.workspaceId, input.machineId);
  return readMachineSessionLaunchSnapshotFromFlock({
    flock: handle.flock,
    sessionId: input.sessionId,
    sessionMeta: input.sessionMeta,
    agentConfigIdOverride: input.agentConfigIdOverride,
  });
}

export async function readLegacySessionLaunchConfig(input: {
  repo: RepoLike;
  workspaceId: WorkspaceId;
  machineId: MachineId;
  sessionId: SessionId;
  sessionMeta: SessionMeta | undefined;
  logger: LoggerLike;
}): Promise<SessionLaunchConfig | undefined> {
  if (getMachineAgentStore(input.repo, input.machineId)) return undefined;
  const machineId = input.sessionMeta?.machineId ?? input.machineId;
  try {
    return (
      await readMachineSessionLaunchSnapshot({
        repo: input.repo,
        workspaceId: input.workspaceId,
        machineId,
        sessionId: input.sessionId,
        sessionMeta: input.sessionMeta,
      })
    ).legacy;
  } catch (error) {
    input.logger.debug(
      `[${input.sessionId}] Failed to read legacy session launch config row; using legacy meta fallback: ${formatErrorMessage(
        error
      )}`
    );
    return getSessionLaunchConfigLegacyFields(input.sessionMeta);
  }
}

/** Session data only names the Agent; the machine, not that data, says whose store is read. */
async function resolveMachineOwnedSnapshot(
  input: Parameters<typeof resolveSessionLaunchSnapshot>[0],
  agentConfigId: AgentConfigId | undefined
): Promise<MachineSessionLaunchSnapshot> {
  if (!agentConfigId) return buildSnapshot(undefined, null, false);
  const agentConfig = await input.workspaceDocument
    .getAgentConfigById(agentConfigId, input.machineId)
    .catch((error: unknown) => {
      input.logger.debug(
        `[${input.sessionId}] Failed to read agent config ${agentConfigId}: ${formatErrorMessage(error)}`
      );
      return null;
    });
  return buildSnapshot(undefined, agentConfig, false);
}

export async function resolveSessionLaunchSnapshot(input: {
  workspaceDocument: WorkspaceDocumentLike;
  workspaceId: WorkspaceId;
  machineId: MachineId;
  sessionId: SessionId;
  sessionMeta: SessionMeta | undefined;
  agentConfigIdOverride?: AgentConfigId;
  logger: LoggerLike;
}): Promise<MachineSessionLaunchSnapshot> {
  const agentConfigId = input.agentConfigIdOverride ?? input.sessionMeta?.agentConfigId;
  if (getMachineAgentStore(input.workspaceDocument.repo, input.machineId))
    return await resolveMachineOwnedSnapshot(input, agentConfigId);
  const machineId = input.sessionMeta?.machineId ?? input.machineId;
  const preserveLegacyLaunchFields = !isOverridingSessionAgent(
    input.agentConfigIdOverride,
    input.sessionMeta
  );
  let snapshot: MachineSessionLaunchSnapshot;
  try {
    snapshot = await readMachineSessionLaunchSnapshot({
      repo: input.workspaceDocument.repo,
      workspaceId: input.workspaceId,
      machineId,
      sessionId: input.sessionId,
      sessionMeta: input.sessionMeta,
      agentConfigIdOverride: input.agentConfigIdOverride,
    });
  } catch (error) {
    input.logger.debug(
      `[${input.sessionId}] Failed to read machine launch config rows; using legacy meta and agent config fallback: ${formatErrorMessage(
        error
      )}`
    );
    snapshot = buildSnapshot(
      getSessionLaunchConfigLegacyFields(input.sessionMeta),
      null,
      preserveLegacyLaunchFields
    );
  }

  if (!agentConfigId || snapshot.agentConfig) {
    return snapshot;
  }

  try {
    const agentConfig = await input.workspaceDocument.getAgentConfigById(agentConfigId, machineId);
    return buildSnapshot(snapshot.legacy, agentConfig ?? null, preserveLegacyLaunchFields);
  } catch (error) {
    input.logger.debug(
      `[${input.sessionId}] Failed to read agent config ${agentConfigId}; using legacy session launch config fallback: ${formatErrorMessage(
        error
      )}`
    );
    return buildSnapshot(snapshot.legacy, null, preserveLegacyLaunchFields);
  }
}

export async function resolveSessionLaunchConfig(input: {
  workspaceDocument: WorkspaceDocumentLike;
  workspaceId: WorkspaceId;
  machineId: MachineId;
  sessionId: SessionId;
  sessionMeta: SessionMeta | undefined;
  agentConfigIdOverride?: AgentConfigId;
  logger: LoggerLike;
}): Promise<SessionLaunchConfigResolution> {
  return (await resolveSessionLaunchSnapshot(input)).resolution;
}
