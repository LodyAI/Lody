import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { openSorbetControl } from '@sorbetai/control';
import { SorbetProvidersResultSchema } from '@lody/shared/local-machine-rpc';
import { runSorbetControlCommand } from './sorbet-control-entry';

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'lody-sorbet-control-'));
  vi.stubEnv('LODY_DATA_DIR', join(root, 'lody-data'));
  vi.stubEnv('SORBET_DATA_DIR', join(root, 'sorbet'));
  // Keep Pi user-extension discovery inside this test's home.
  vi.stubEnv('HOME', root);
  vi.stubEnv('USERPROFILE', root);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

it('reads and writes the store the TypeScript daemon uses', async () => {
  const control = await openSorbetControl({ dataDirectory: join(root, 'sorbet') });
  const provider = await control.providers.createCustom({
    name: 'Gateway',
    protocol: 'openai-responses',
    baseUrl: 'http://127.0.0.1:9/v1',
    models: [{ id: 'local-model' }],
  });
  const listed = await runSorbetControlCommand({ method: 'sorbet/providers-list' });
  expect(listed).toMatchObject({
    type: 'sorbet/providers-list',
    providers: [{ id: provider.id, models: [{ id: 'local-model' }] }],
  });

  await runSorbetControlCommand({
    method: 'sorbet/host-settings-update',
    params: {
      patch: {
        locale: 'zh',
        sandboxMode: 'workspace-read',
        defaultModel: { providerId: provider.id, modelId: 'local-model' },
      },
    },
  });
  expect(await control.hostSettings.get()).toMatchObject({
    locale: 'zh',
    sandboxMode: 'workspace-read',
    defaultModel: { providerId: provider.id, modelId: 'local-model' },
  });
  await runSorbetControlCommand({
    method: 'sorbet/host-settings-update',
    params: { patch: { defaultModel: null } },
  });
  expect(await control.hostSettings.get()).not.toHaveProperty('defaultModel');
  await control.close();

  expect(await runSorbetControlCommand({ method: 'store-mirror' })).toMatchObject({
    credentials: [],
    providers: [{ id: provider.id, name: 'Gateway' }],
  });
});

it('scans plugins and changes their configuration', async () => {
  const workspace = join(root, 'workspace');
  await mkdir(join(workspace, '.pi/extensions'), { recursive: true });
  await writeFile(join(workspace, '.pi/extensions/hello.ts'), 'export default () => {};');
  const run = (method: string, params: Record<string, unknown> = {}) =>
    runSorbetControlCommand({ method: `sorbet/plugins-${method}`, params });

  const patch = { discovery: { piWorkspace: true } };
  expect(await run('config-update', { patch })).toEqual({
    type: 'sorbet/plugins-config-update',
    config: patch,
  });
  const entryId = 'pi:workspace:hello.ts';
  await run('entry-configure', { entryId, workspace, enabled: false, config: { greeting: 'hi' } });
  expect(await run('scan', { workspace, skipPiPreflight: true })).toMatchObject({
    type: 'sorbet/plugins-scan',
    scan: { entries: [{ entryId, configuredEnabled: false, config: { greeting: 'hi' } }] },
  });
  await run('entry-configure', { entryId, workspace, enabled: null, clearConfig: true });
  expect(await run('config-get')).toEqual({ type: 'sorbet/plugins-config-get', config: patch });
});

it('lists, overrides, and resets provider endpoints and probes local gateways through real @sorbetai/control', async () => {
  const control = await openSorbetControl({ dataDirectory: join(root, 'sorbet') });
  const localProvider = await control.providers.createCustom({
    name: 'Ollama',
    protocol: 'openai-completions',
    baseUrl: 'http://127.0.0.1:11434/v1',
    authMode: 'none',
    kind: 'local',
    presetId: 'ollama',
    models: [{ id: 'qwen2.5:14b', name: 'Qwen 2.5 14B' }],
  });
  await control.close();

  const listed = SorbetProvidersResultSchema.parse(
    await runSorbetControlCommand({ method: 'sorbet/providers-list' })
  );
  expect(listed).toMatchObject({
    type: 'sorbet/providers-list',
    providers: [
      {
        id: localProvider.id,
        authMode: 'none',
        kind: 'local',
        presetId: 'ollama',
      },
    ],
  });
  expect(await runSorbetControlCommand({ method: 'store-mirror' })).toMatchObject({
    providers: [
      {
        id: localProvider.id,
        authMode: 'none',
        kind: 'local',
        presetId: 'ollama',
      },
    ],
  });

  const before = SorbetProvidersResultSchema.parse(
    await runSorbetControlCommand({ method: 'sorbet/provider-endpoints-list' })
  );
  expect(before.type).toBe('sorbet/provider-endpoints-list');
  if (before.type !== 'sorbet/provider-endpoints-list') throw new Error('unexpected type');
  const anthropicBefore = before.endpoints.find((entry) => entry.providerId === 'anthropic');
  expect(anthropicBefore).toBeDefined();
  expect(anthropicBefore?.defaultConfiguration).toBeDefined();
  expect(anthropicBefore?.overridden).toBe(false);

  const overrideUrl = 'http://127.0.0.1:3425';
  const apiType = anthropicBefore!.supported[0]!;
  expect(
    SorbetProvidersResultSchema.parse(
      await runSorbetControlCommand({
        method: 'sorbet/provider-endpoints-set',
        params: { providerId: 'anthropic', apiType, baseUrl: overrideUrl },
      })
    )
  ).toEqual({ type: 'sorbet/provider-endpoints-set' });

  const overridden = SorbetProvidersResultSchema.parse(
    await runSorbetControlCommand({ method: 'sorbet/provider-endpoints-list' })
  );
  if (overridden.type !== 'sorbet/provider-endpoints-list') throw new Error('unexpected type');
  expect(overridden.endpoints.find((entry) => entry.providerId === 'anthropic')).toMatchObject({
    providerId: 'anthropic',
    current: { apiType, baseUrl: overrideUrl },
    overridden: true,
  });

  expect(
    SorbetProvidersResultSchema.parse(
      await runSorbetControlCommand({
        method: 'sorbet/provider-endpoints-reset',
        params: { providerId: 'anthropic' },
      })
    )
  ).toEqual({ type: 'sorbet/provider-endpoints-reset' });

  const afterReset = SorbetProvidersResultSchema.parse(
    await runSorbetControlCommand({ method: 'sorbet/provider-endpoints-list' })
  );
  if (afterReset.type !== 'sorbet/provider-endpoints-list') throw new Error('unexpected type');
  expect(afterReset.endpoints.find((entry) => entry.providerId === 'anthropic')).toMatchObject({
    providerId: 'anthropic',
    overridden: false,
  });

  const probe = SorbetProvidersResultSchema.parse(
    await runSorbetControlCommand({ method: 'sorbet/local-providers-probe' })
  );
  if (probe.type !== 'sorbet/local-providers-probe') throw new Error('unexpected type');
  expect(probe.results.length).toBeGreaterThan(0);
  expect(probe.results.some((entry) => entry.presetId === 'ollama')).toBe(true);
});

it('refuses Provider writes, which belong to the shared Sorbet service', async () => {
  await expect(
    runSorbetControlCommand({ method: 'sorbet/providers-delete', params: { providerId: 'x' } })
  ).rejects.toThrow('Unsupported');
});
