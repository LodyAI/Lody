import type { AgentConfigMeta } from './schema';

/** Only the known registry identity is eligible, never a similarly named custom command. */
export function isLegacyPiProvider(value: unknown): value is AgentConfigMeta {
  if (!value || typeof value !== 'object') return false;
  const config = value as Partial<AgentConfigMeta>;
  return (
    config.cliType === 'registry' &&
    config.agentType === 'pi-acp' &&
    typeof config.id === 'string' &&
    typeof config.machineId === 'string'
  );
}
