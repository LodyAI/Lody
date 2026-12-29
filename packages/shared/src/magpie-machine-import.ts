import type {
  AgentConfigControlOperation,
  AgentConfigControlResult,
  OwnerAgentConfigView,
} from './agent-config-control';
import type { AgentConfigId, MachineId } from './ids';
import { magpieProviderSettings, type MagpieImport, type MagpieTarget } from './magpie-import';
import { supportsBuiltinProviderSetup } from './ai';

export type MagpieImportedProvider = {
  target: MagpieTarget;
  agentConfigId: AgentConfigId;
  status: string;
};

/** Adds the requested providers through the machine that owns them; existing ones stay as they are. */
export async function importMagpieToMachine(input: {
  machineId: MachineId;
  request: MagpieImport;
  control: (operation: AgentConfigControlOperation) => Promise<AgentConfigControlResult>;
  newId: (target: MagpieTarget) => AgentConfigId;
}): Promise<MagpieImportedProvider[]> {
  const run = async (operation: AgentConfigControlOperation) => {
    const outcome = await input.control(operation);
    if (!outcome.ok) throw new Error(outcome.error);
    return outcome;
  };
  const { configs = [], preparing = [], pendingReview = [] } = await run({ action: 'list' });
  const imported: MagpieImportedProvider[] = [];
  for (const target of input.request.targets) {
    const { agentType, env, ...settings } = magpieProviderSettings(
      target,
      input.request.gatewayUrl
    );
    const matches = (config: OwnerAgentConfigView) =>
      config.cliType === 'builtin' &&
      config.agentType === agentType &&
      config.magpieGatewayUrl === input.request.gatewayUrl;
    const known = [...configs, ...pendingReview].find(matches);
    const setup = preparing.find((entry) => matches(entry.config));
    const existing = known ?? setup?.config;
    if (existing) {
      const agentConfigId = existing.id as AgentConfigId;
      const retry = !known && setup?.status === 'failed';
      if (retry)
        await run({
          action: 'setup-retry',
          operationId: crypto.randomUUID(),
          id: agentConfigId,
        });
      const status = known ? 'existing' : retry ? 'queued' : (setup?.status ?? 'queued');
      imported.push({ target, agentConfigId, status });
      continue;
    }
    const agentConfigId = input.newId(target);
    const setupFirst = supportsBuiltinProviderSetup(agentType);
    await run({
      action: 'save',
      operationId: crypto.randomUUID(),
      expectedRevision: null,
      config: { ...settings, agentType, env, id: agentConfigId, machineId: input.machineId },
      ...(setupFirst ? { setup: true } : {}),
    });
    imported.push({ target, agentConfigId, status: setupFirst ? 'queued' : 'created' });
  }
  return imported;
}
