import { registerTestExtension } from '../../tests/internal-extension-fixture';
import { describe, it, expect } from 'vitest';
import { Effect } from 'effect';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makePluginRuntime, Registry } from './plugin-runtime';

describe('internal extension catalog', () => {
  it('ignores external persisted generations, exposes only registered definitions, and preserves enable/config across restart', async () => {
    registerTestExtension();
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
        plugins: [{ pluginId: 'test-extension', enabled: false }],
      });
      await expect(run({ action: 'link', path: '/arbitrary', dev: true })).rejects.toThrow();
      await run({
        action: 'enable',
        pluginId: 'test-extension',
        changes: { featureEnabled: false },
      });
      expect(await run({ action: 'inspect', pluginId: 'test-extension' })).toMatchObject({
        lifecycle: 'Running',
        preferences: { featureEnabled: false },
      });
      await runtime.dispose();
      runtime = makePluginRuntime(root, 'workspace', 'machine', () => {});
      expect(await run({ action: 'inspect', pluginId: 'test-extension' })).toMatchObject({
        lifecycle: 'Running',
        preferences: { featureEnabled: false },
      });
      await run({ action: 'disable', pluginId: 'test-extension' });
      expect(await run({ action: 'inspect', pluginId: 'test-extension' })).toMatchObject({
        lifecycle: 'Disabled',
      });
    } finally {
      await runtime.dispose();
      await rm(root, { recursive: true, force: true });
    }
  });
});

it('does not activate removed persisted definitions or delete their retained data', async () => {
  const root = await mkdtemp(join(tmpdir(), 'retired-extension-'));
  const runtime = makePluginRuntime(root, 'workspace', 'machine', () => {});
  const catalog = JSON.stringify([
    {
      enabled: true,
      current: {
        manifest: {
          id: 'sorbet-workflow',
          title: 'Retired',
          version: '0.1.0',
          machine: 'machine.js',
        },
        provenance: { kind: 'builtin' },
        directory: 'internal/sorbet-workflow',
      },
    },
  ]);
  try {
    await mkdir(join(root, 'data', 'sorbet-workflow'), { recursive: true });
    await writeFile(join(root, 'data', 'sorbet-workflow', 'retained'), 'retained state');
    await writeFile(join(root, 'catalog.json'), catalog);
    expect(
      await runtime.runPromise(Effect.flatMap(Registry, (r) => r.dispatch({ action: 'list' })))
    ).toEqual({ plugins: [] });
    await expect(
      runtime.runPromise(
        Effect.flatMap(Registry, (r) =>
          r.dispatch({ action: 'enable', pluginId: 'sorbet-workflow', changes: {} })
        )
      )
    ).rejects.toThrow('not installed');
    expect(await readFile(join(root, 'catalog.json'), 'utf8')).toBe(catalog);
    expect(await readFile(join(root, 'data', 'sorbet-workflow', 'retained'), 'utf8')).toBe(
      'retained state'
    );
  } finally {
    await runtime.dispose();
    await rm(root, { recursive: true, force: true });
  }
});
