import { describe, it, expect } from 'vitest';
import { Effect } from 'effect';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makePluginRuntime, Registry } from './plugin-runtime';

describe('internal extension catalog', () => {
  it('ignores external persisted generations, exposes Sorbet, and preserves enable/config across restart', async () => {
    const root = await mkdtemp(join(tmpdir(), 'internal-extension-'));
    let runtime = makePluginRuntime(root, 'workspace', 'machine', () => {});
    const run = (request: unknown) =>
      runtime.runPromise(Effect.flatMap(Registry, (r) => r.dispatch(request)));
    try {
      await writeFile(
        join(root, 'catalog.json'),
        JSON.stringify([
          {
            current: {
              manifest: { id: 'external', version: '1.0.0', title: 'External' },
              directory: '/arbitrary',
              provenance: { kind: 'local', origin: 'dir' },
              machineEntry: '/arbitrary/code.js',
            },
            source: '/arbitrary',
            dev: false,
            enabled: true,
          },
        ])
      );
      expect(await run({ action: 'list' })).toMatchObject({
        plugins: [{ pluginId: 'sorbet-workflow', enabled: false }],
      });
      await expect(run({ action: 'link', path: '/arbitrary', dev: true })).rejects.toThrow();
      await run({ action: 'enable', pluginId: 'sorbet-workflow', changes: { autoVerify: false } });
      expect(await run({ action: 'inspect', pluginId: 'sorbet-workflow' })).toMatchObject({
        lifecycle: 'Running',
        preferences: { autoVerify: false },
      });
      await runtime.dispose();
      runtime = makePluginRuntime(root, 'workspace', 'machine', () => {});
      expect(await run({ action: 'inspect', pluginId: 'sorbet-workflow' })).toMatchObject({
        lifecycle: 'Running',
        preferences: { autoVerify: false },
      });
      await run({ action: 'disable', pluginId: 'sorbet-workflow' });
      expect(await run({ action: 'inspect', pluginId: 'sorbet-workflow' })).toMatchObject({
        lifecycle: 'Disabled',
      });
    } finally {
      await runtime.dispose();
      await rm(root, { recursive: true, force: true });
    }
  });
});
