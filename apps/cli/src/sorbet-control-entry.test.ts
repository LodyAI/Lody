import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { openSorbetControl } from '@sorbetai/control';
import { runSorbetControlCommand } from './sorbet-control-entry';

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'lody-sorbet-control-'));
  vi.stubEnv('LODY_DATA_DIR', root);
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

it('refuses Provider writes, which belong to the shared Sorbet service', async () => {
  await expect(
    runSorbetControlCommand({ method: 'sorbet/providers-delete', params: { providerId: 'x' } })
  ).rejects.toThrow('Unsupported');
});
