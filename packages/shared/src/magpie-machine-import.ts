import type {
  AgentConfigControlOperation,
  AgentConfigControlResult,
  OwnerAgentConfigView,
} from './agent-config-control';
import type { AgentConfigId, MachineId } from './ids';
import type { SorbetProvidersResult } from './local-machine-rpc';
import {
  magpieProviderSettings,
  normalizeMagpieGateway,
  type MagpieImport,
  type MagpieTarget,
} from './magpie-import';
import { supportsBuiltinProviderSetup } from './ai';

export type MagpieImportedProvider = {
  target: MagpieTarget;
  agentConfigId: AgentConfigId;
  status: string;
};

export type MagpieSorbetProviderControl = (
  request:
    | { method: 'sorbet/providers-list'; params: { configId: AgentConfigId } }
    | {
        method: 'sorbet/providers-create';
        params: {
          configId: AgentConfigId;
          provider: {
            name: string;
            protocol: 'openai-completions';
            baseUrl: string;
            authMode?: 'api_key';
            presetId?: 'magpie';
            models: Array<{ id: string; name?: string }>;
          };
        };
      }
    | {
        method: 'sorbet/providers-refresh';
        params: { configId: AgentConfigId; providerId: string };
      }
) => Promise<
  | SorbetProvidersResult
  | { type: 'sorbet/providers-list'; providers: Array<{ id: string; baseUrl: string }> }
  | { type: 'sorbet/providers-create'; provider: { id: string } }
  | { type: 'sorbet/providers-refresh' }
>;

async function ensureSorbetMagpieGateway(input: {
  configId: AgentConfigId;
  gatewayUrl: string;
  sorbetProviders: MagpieSorbetProviderControl;
  sorbetAuthModeSupported?: boolean;
}): Promise<void> {
  const providerBaseUrl = `${normalizeMagpieGateway(input.gatewayUrl)}/v1`;
  const listed = await input.sorbetProviders({
    method: 'sorbet/providers-list',
    params: { configId: input.configId },
  });
  if (listed.type !== 'sorbet/providers-list') {
    throw new Error('Unexpected Sorbet providers list response');
  }
  const existing = listed.providers.find((provider) => provider.baseUrl === providerBaseUrl);
  if (existing) {
    await input
      .sorbetProviders({
        method: 'sorbet/providers-refresh',
        params: { configId: input.configId, providerId: existing.id },
      })
      .catch(() => undefined);
    return;
  }
  const created = await input.sorbetProviders({
    method: 'sorbet/providers-create',
    params: {
      configId: input.configId,
      provider: {
        name: 'Magpie',
        protocol: 'openai-completions',
        baseUrl: providerBaseUrl,
        ...(input.sorbetAuthModeSupported === false
          ? {}
          : { authMode: 'api_key', presetId: 'magpie' }),
        models: [],
      },
    },
  });
  if (created.type !== 'sorbet/providers-create') {
    throw new Error('Unexpected Sorbet provider creation response');
  }
}

/** Adds the requested providers through the machine that owns them; existing ones stay as they are. */
export async function importMagpieToMachine(input: {
  machineId: MachineId;
  request: MagpieImport;
  control: (operation: AgentConfigControlOperation) => Promise<AgentConfigControlResult>;
  newId: (target: MagpieTarget) => AgentConfigId;
  sorbetProviders?: MagpieSorbetProviderControl;
  sorbetAuthModeSupported?: boolean;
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
      (target === 'sorbet' || config.magpieGatewayUrl === input.request.gatewayUrl);
    const known = [...configs, ...pendingReview].find(matches);
    const setup = preparing.find((entry) => matches(entry.config));
    const existing = known ?? setup?.config;
    if (existing) {
      const agentConfigId = existing.id as AgentConfigId;
      if (target === 'sorbet' && input.sorbetProviders) {
        await ensureSorbetMagpieGateway({
          configId: agentConfigId,
          gatewayUrl: input.request.gatewayUrl,
          sorbetProviders: input.sorbetProviders,
          sorbetAuthModeSupported: input.sorbetAuthModeSupported,
        });
      }
      const retry =
        !known &&
        (setup?.status === 'failed' ||
          (target === 'sorbet' &&
            setup?.status === 'awaiting-auth' &&
            Boolean(input.sorbetProviders)));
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
    if (target === 'sorbet' && input.sorbetProviders) {
      await ensureSorbetMagpieGateway({
        configId: agentConfigId,
        gatewayUrl: input.request.gatewayUrl,
        sorbetProviders: input.sorbetProviders,
        sorbetAuthModeSupported: input.sorbetAuthModeSupported,
      });
      const refreshed = await run({ action: 'list' });
      const currentSetup = refreshed.preparing?.find((entry) => entry.config.id === agentConfigId);
      if (currentSetup?.status === 'awaiting-auth' || currentSetup?.status === 'failed') {
        await run({
          action: 'setup-retry',
          operationId: crypto.randomUUID(),
          id: agentConfigId,
        });
      }
    }
    imported.push({ target, agentConfigId, status: setupFirst ? 'queued' : 'created' });
  }
  return imported;
}
