/*
 * One-shot bridge from the Rust daemon to `@sorbetai/control`: one JSON command on
 * stdin, one JSON reply on stdout. Sorbet owns its store's format, locking and
 * migration, so the Rust daemon asks Sorbet's own library instead of parsing files.
 *
 * The caller has already authorized the request and resolved the Agent config.
 * Custom Provider writes never arrive here: they go to the shared Sorbet service.
 */
import { realpathSync } from 'node:fs';
import { text } from 'node:stream/consumers';
import { fileURLToPath } from 'node:url';
import type { AgentConfigId, MachineId } from '@lody/shared';
import { SorbetRemoteControlOperationSchema } from '@lody/shared/local-machine-rpc';
import {
  bindMagpieSorbetProviderToken,
  createSorbetCredentialsHandler,
} from '@/lib/sorbet-credentials';
import { readSorbetStore } from '@/lib/sorbet-store-mirror';

export const SORBET_STORE_MIRROR_METHOD = 'store-mirror';
export const SORBET_MAGPIE_BIND_TOKEN_METHOD = 'magpie-bind-token';

const configId = 'sorbet-control' as AgentConfigId;
const machineId = 'local' as MachineId;

export async function runSorbetControlCommand(raw: {
  method: string;
  params?: Record<string, unknown>;
}): Promise<unknown> {
  if (raw.method === SORBET_STORE_MIRROR_METHOD) {
    return await readSorbetStore();
  }
  if (raw.method === SORBET_MAGPIE_BIND_TOKEN_METHOD) {
    const providerId =
      typeof raw.params?.providerId === 'string' ? raw.params.providerId.trim() : '';
    if (!providerId) throw new Error('Missing Magpie Sorbet providerId');
    await bindMagpieSorbetProviderToken(providerId);
    return { ok: true };
  }
  const machineWide =
    /^sorbet\/(?:host-settings|plugins)-/u.test(raw.method) ||
    raw.method === 'sorbet/local-providers-probe';
  const operation = SorbetRemoteControlOperationSchema.parse({
    method: raw.method,
    params: { ...raw.params, ...(machineWide ? {} : { configId }) },
  });
  const sorbet = createSorbetCredentialsHandler(
    {
      getAgentConfigForMachineLaunch: async () =>
        ({ id: configId, machineId, cliType: 'builtin', agentType: 'sorbet' }) as never,
    },
    machineId
  );
  const type = operation.method;
  switch (operation.method) {
    case 'sorbet/credentials-list':
      return { type, ...(await sorbet.listWithCatalog(configId)) };
    case 'sorbet/credentials-logout':
      await sorbet.logout(configId, operation.params.providerId);
      return { type };
    case 'sorbet/providers-list':
      return { type, providers: await sorbet.listProviders(configId) };
    case 'sorbet/providers-refresh':
      await sorbet.refreshProviders(configId, operation.params.providerId);
      return { type };
    case 'sorbet/models-list':
      return { type, models: await sorbet.listModels(configId, operation.params.providerId) };
    case 'sorbet/provider-endpoints-list':
      return { type, endpoints: await sorbet.listProviderEndpoints(configId) };
    case 'sorbet/provider-endpoints-set':
      await sorbet.setProviderEndpoint(
        configId,
        operation.params.providerId,
        operation.params.apiType,
        operation.params.baseUrl
      );
      return { type };
    case 'sorbet/provider-endpoints-reset':
      await sorbet.resetProviderEndpoint(configId, operation.params.providerId);
      return { type };
    case 'sorbet/local-providers-probe':
      return { type, results: await sorbet.probeLocalProviders() };
    case 'sorbet/host-settings-get':
      return {
        type,
        settings: await sorbet.getHostSettings({
          includeHarnessFeedback: operation.params.includeHarnessFeedback === true,
          includeLocale: operation.params.includeLocale === true,
        }),
      };
    case 'sorbet/host-settings-update':
      return {
        type,
        settings: await sorbet.updateHostSettings(operation.params.patch, undefined, {
          includeLocale: operation.params.includeLocale === true,
        }),
      };
    case 'sorbet/plugins-scan':
      return { type, scan: await sorbet.scanPlugins(operation.params) };
    case 'sorbet/plugins-config-get':
      return { type, config: await sorbet.getPluginsConfig() };
    case 'sorbet/plugins-config-update':
      return { type, config: await sorbet.updatePluginsConfig(operation.params.patch) };
    case 'sorbet/plugins-entry-configure':
      return { type, config: await sorbet.configurePluginEntry(operation.params) };
    default:
      throw new Error(`Unsupported Sorbet control method: ${type}`);
  }
}

function sanitizeSorbetControlError(error: unknown): string {
  if (!(error instanceof Error)) return 'Error';
  const raw = error.message.trim();
  if (!raw) return error.name || 'Error';
  const redacted = raw
    .replace(/\b(?:Bearer|sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9_]{8,})\b/gi, '<redacted>')
    .replace(/\s+/g, ' ')
    .slice(0, 240);
  return error.name && error.name !== 'Error' ? `${error.name}: ${redacted}` : redacted;
}

async function main() {
  // stdout carries only the reply.
  console.log = console.error;
  console.info = console.error;
  let reply: { ok: true; result: unknown } | { ok: false; error: string };
  try {
    reply = {
      ok: true,
      result: await runSorbetControlCommand(JSON.parse(await text(process.stdin))),
    };
  } catch (error) {
    reply = { ok: false, error: sanitizeSorbetControlError(error) };
  }
  // Provider clients may leave timers behind; the reply is the end of this process.
  process.stdout.write(`${JSON.stringify(reply)}\n`, () => process.exit(0));
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
