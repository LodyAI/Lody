import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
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

it('refuses Provider writes, which belong to the shared Sorbet service', async () => {
  await expect(
    runSorbetControlCommand({ method: 'sorbet/providers-delete', params: { providerId: 'x' } })
  ).rejects.toThrow('Unsupported');
});
