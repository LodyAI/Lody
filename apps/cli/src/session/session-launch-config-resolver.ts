import {
  buildSessionLaunchConfig,
  getMachineFlockAgentConfigs,
  getMachineFlockDocId,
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
import { formatErrorMessage } from '@/utils/format-error';

type LoggerLike = {
  debug(message: string): void;
};

type RepoLike = {
  openFlockDoc(docId: string): Promise<{ flock: MachineFlockReadableFlock }>;
};

export type AgentConfigLaunchFields = Pick<
  AgentConfigMeta,
  'customAcp' | 'runtimeOverrides' | 'magpieGatewayUrl' | 'env' | 'codexAuth'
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

export function readMachineSessionLaunchSnapshotFromFlock(input: {
  flock: MachineFlockReadableFlock;
  sessionId: SessionId;
  sessionMeta: SessionMeta | undefined;
  agentConfigIdOverride?: AgentConfigId;
}): MachineSessionLaunchSnapshot {
  const metaLegacy = getSessionLaunchConfigLegacyFields(input.sessionMeta);
  const agentConfigId = input.agentConfigIdOverride ?? input.sessionMeta?.agentConfigId;
  const overridingAgent =
    input.agentConfigIdOverride !== undefined &&
    input.agentConfigIdOverride !== input.sessionMeta?.agentConfigId;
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
  return {
    legacy,
    agentConfig,
    resolution: resolveSessionLaunchConfigFromSources({
      legacy,
      agentConfig,
      preserveLegacyLaunchFields: !overridingAgent,
    }),
  };
}

async function readMachineSessionLaunchSnapshot(input: {
  repo: RepoLike;
  workspaceId: WorkspaceId;
  machineId: MachineId;
  sessionId: SessionId;
  sessionMeta: SessionMeta | undefined;
  agentConfigIdOverride?: AgentConfigId;
}): Promise<MachineSessionLaunchSnapshot> {
  const handle = await input.repo.openFlockDoc(
    getMachineFlockDocId(input.workspaceId, input.machineId)
  );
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

export async function resolveSessionLaunchSnapshot(input: {
  workspaceDocument: WorkspaceDocumentLike;
  workspaceId: WorkspaceId;
  machineId: MachineId;
  sessionId: SessionId;
  sessionMeta: SessionMeta | undefined;
  agentConfigIdOverride?: AgentConfigId;
  logger: LoggerLike;
}): Promise<MachineSessionLaunchSnapshot> {
  const machineId = input.sessionMeta?.machineId ?? input.machineId;
  const agentConfigId = input.agentConfigIdOverride ?? input.sessionMeta?.agentConfigId;
  const overridingAgent =
    input.agentConfigIdOverride !== undefined &&
    input.agentConfigIdOverride !== input.sessionMeta?.agentConfigId;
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
    const legacy = getSessionLaunchConfigLegacyFields(input.sessionMeta);
    snapshot = {
      legacy,
      agentConfig: null,
      resolution: resolveSessionLaunchConfigFromSources({
        legacy,
        agentConfig: null,
        preserveLegacyLaunchFields: !overridingAgent,
      }),
    };
  }

  if (!agentConfigId || snapshot.agentConfig) {
    return snapshot;
  }

  try {
    const agentConfig = await input.workspaceDocument.getAgentConfigById(agentConfigId, machineId);
    if (!agentConfig) {
      return {
        ...snapshot,
        agentConfig: null,
        resolution: resolveSessionLaunchConfigFromSources({
          legacy: snapshot.legacy,
          agentConfig: null,
          preserveLegacyLaunchFields: !overridingAgent,
        }),
      };
    }
    return {
      ...snapshot,
      agentConfig,
      resolution: resolveSessionLaunchConfigFromSources({
        legacy: snapshot.legacy,
        agentConfig,
        preserveLegacyLaunchFields: !overridingAgent,
      }),
    };
  } catch (error) {
    input.logger.debug(
      `[${input.sessionId}] Failed to read agent config ${agentConfigId}; using legacy session launch config fallback: ${formatErrorMessage(
        error
      )}`
    );
    return {
      ...snapshot,
      agentConfig: null,
      resolution: resolveSessionLaunchConfigFromSources({
        legacy: snapshot.legacy,
        agentConfig: null,
        preserveLegacyLaunchFields: !overridingAgent,
      }),
    };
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
