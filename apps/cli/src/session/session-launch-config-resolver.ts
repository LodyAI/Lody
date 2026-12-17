import {
  buildSessionLaunchConfig,
  type AgentConfigId,
  type AgentConfigMeta,
  type MachineId,
  type SessionId,
  type SessionLaunchConfig,
  type SessionMeta,
} from '@lody/shared';
import { formatErrorMessage } from '@/utils/format-error';

type LoggerLike = {
  debug(message: string): void;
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
  getAgentConfigById(
    agentConfigId: AgentConfigId,
    machineId?: MachineId
  ): Promise<AgentConfigLaunchFields | null>;
};

export type SessionLaunchConfigResolution = {
  config: SessionLaunchConfig | undefined;
  source: 'agent-config' | 'none';
};

export type MachineSessionLaunchSnapshot = {
  agentConfig: AgentConfigLaunchFields | null;
  resolution: SessionLaunchConfigResolution;
};

type ResolveInput = {
  workspaceDocument: WorkspaceDocumentLike;
  machineId: MachineId;
  sessionId: SessionId;
  sessionMeta: SessionMeta | undefined;
  agentConfigIdOverride?: AgentConfigId;
  logger: LoggerLike;
};

/** Session data only names the Agent. Every launch setting comes from this machine's Agents. */
export async function resolveSessionLaunchSnapshot(
  input: ResolveInput
): Promise<MachineSessionLaunchSnapshot> {
  const agentConfigId = input.agentConfigIdOverride ?? input.sessionMeta?.agentConfigId;
  let agentConfig: AgentConfigLaunchFields | null = null;
  if (agentConfigId) {
    try {
      agentConfig = await input.workspaceDocument.getAgentConfigById(
        agentConfigId,
        input.machineId
      );
    } catch (error) {
      input.logger.debug(
        `[${input.sessionId}] Failed to read agent config ${agentConfigId}: ${formatErrorMessage(error)}`
      );
    }
  }
  if (!agentConfig) return { agentConfig, resolution: { config: undefined, source: 'none' } };
  return {
    agentConfig,
    resolution: {
      config: buildSessionLaunchConfig({
        codexAuth: agentConfig.codexAuth,
        accountProfile: agentConfig.accountProfile,
        profileSharedAssets: agentConfig.profileSharedAssets,
        customAcp: agentConfig.customAcp,
        runtimeOverrides: agentConfig.runtimeOverrides,
        magpieGatewayUrl: agentConfig.magpieGatewayUrl,
        env: agentConfig.env,
      }),
      source: 'agent-config',
    },
  };
}

export async function resolveSessionLaunchConfig(
  input: ResolveInput
): Promise<SessionLaunchConfigResolution> {
  return (await resolveSessionLaunchSnapshot(input)).resolution;
}
