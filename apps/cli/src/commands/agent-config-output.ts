import { formatCustomAcpCommandLine, type AgentConfigMeta } from '@lody/shared';

// A presentation contract, never a persisted/launch config. Explicit fields keep
// future runtime credentials out of output without depending on secret names.
export type AgentConfigOutput = Pick<
  AgentConfigMeta,
  'id' | 'machineId' | 'name' | 'agentType' | 'description' | 'prompt' | 'titleGeneration'
> & {
  launchCommand?: string;
  envKeys: string[];
  env?: Record<string, string>;
};

export function toAgentConfigOutput(
  config: AgentConfigMeta,
  showSecrets = false
): AgentConfigOutput {
  const launchSpec =
    config.cliType === 'custom' ? config.customAcp : config.runtimeOverrides?.launchCommand;
  return {
    id: config.id,
    machineId: config.machineId,
    name: config.name,
    agentType: config.agentType,
    description: config.description,
    ...(launchSpec ? { launchCommand: formatCustomAcpCommandLine(launchSpec) } : {}),
    prompt: config.prompt,
    titleGeneration: config.titleGeneration
      ? { configOptionValues: config.titleGeneration.configOptionValues }
      : undefined,
    envKeys: Object.keys(config.env).sort(),
    ...(showSecrets ? { env: { ...config.env } } : {}),
  };
}
