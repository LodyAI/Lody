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
      const listed = (await run({ action: 'list' })) as {
        plugins: { pluginId: string; enabled: boolean }[];
      };
      expect(listed.plugins.map((plugin) => plugin.pluginId)).not.toContain('external');
      expect(listed.plugins).toContainEqual(
        expect.objectContaining({ pluginId: 'test-extension', enabled: false })
      );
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
    const retired = (await runtime.runPromise(
      Effect.flatMap(Registry, (r) => r.dispatch({ action: 'list' }))
    )) as { plugins: { pluginId: string }[] };
    expect(retired.plugins.map((plugin) => plugin.pluginId)).not.toContain('sorbet-workflow');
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

it('surfaces missing configuration, startup failure, unfinished disable draining, and retryable cleanup failure in registry inspection', async () => {
  const { vi, onTestFinished } = await import('vitest');
  const { defineMachinePlugin } = await import('@lody/plugin-sdk/machine');
  const { internalExtensions } = await import('./internal');
  const { PluginHost } = await import('./workflow/plugin-host');

  let shouldFailStart = true;
  let stallEvent: Promise<void> | undefined;
  let eventEntered: (() => void) | undefined;
  let eventAborted: (() => void) | undefined;
  let shouldFailCleanup = false;

  const previous = internalExtensions.get('diag-extension');
  onTestFinished(() => {
    if (previous) internalExtensions.set('diag-extension', previous);
    else internalExtensions.delete('diag-extension');
  });

  internalExtensions.set('diag-extension', {
    manifest: {
      id: 'diag-extension',
      title: 'Diagnostics Extension',
      version: '1.0.0',
      machine: 'internal',
      config: {
        apiKey: {
          type: 'secret',
          label: 'API Key',
          scope: 'machine',
          required: true,
        },
        endpoint: {
          type: 'string',
          label: 'Endpoint',
          scope: 'client',
          required: true,
        },
      },
    },
    roles: {},
    skills: {},
    machine: defineMachinePlugin((machine) => {
      machine.onStart(async () => {
        if (shouldFailStart) throw new Error('Schema handshake rejected');
      });
      machine.events.on('session.turn.completed', async (ctx) => {
        ctx.signal.addEventListener('abort', () => eventAborted?.(), { once: true });
        eventEntered?.();
        if (stallEvent) await stallEvent;
      });
      return async () => {
        if (shouldFailCleanup) throw new Error('Storage flush failed');
      };
    }),
  });

  const secrets = new Map<string, string>();
  const vault = {
    read: async (k: string) => secrets.get(k),
    write: async (k: string, v: string) => {
      secrets.set(k, v);
    },
  };
  const root = await mkdtemp(join(tmpdir(), 'diag-registry-'));
  const runtime = makePluginRuntime(root, 'workspace', 'machine', () => {}, vault);
  const run = (request: unknown) =>
    runtime.runPromise(Effect.flatMap(Registry, (r) => r.dispatch(request)));

  try {
    await run({
      action: 'enable',
      pluginId: 'diag-extension',
      changes: {},
    });
    expect(await run({ action: 'inspect', pluginId: 'diag-extension' })).toMatchObject({
      lifecycle: 'PendingConfiguration',
      phase: 'pending_configuration',
      restartBlocker: { code: 'missing_configuration', missingFields: ['apiKey', 'endpoint'] },
      recoveryActions: ['configure', 'disable'],
    });

    await run({
      action: 'configure',
      pluginId: 'diag-extension',
      key: 'apiKey',
      value: 'super-secret-token',
    });
    await expect(
      run({
        action: 'configure-many',
        pluginId: 'diag-extension',
        changes: { endpoint: 'https://example.test' },
      })
    ).rejects.toThrow('Schema handshake rejected');

    const startFailed = (await run({
      action: 'inspect',
      pluginId: 'diag-extension',
    })) as Record<string, unknown>;
    expect(startFailed).toMatchObject({
      lifecycle: 'Faulted',
      phase: 'start_failed',
      pendingWork: [],
      restartBlocker: undefined,
      lastError: { stage: 'start', message: 'Schema handshake rejected' },
      recoveryActions: ['configure', 'reload', 'disable'],
    });
    expect(JSON.stringify(startFailed)).not.toContain('super-secret-token');

    shouldFailStart = false;
    await run({ action: 'reload', pluginId: 'diag-extension' });
    const running = (await run({
      action: 'inspect',
      pluginId: 'diag-extension',
    })) as { lifecycle: string; phase: string; logs: string[] };
    expect(running).toMatchObject({
      lifecycle: 'Running',
      phase: 'running',
    });
    expect(running.logs.length).toBeGreaterThan(0);

    let finishEvent!: () => void;
    stallEvent = new Promise<void>((resolve) => {
      finishEvent = resolve;
    });
    const enteredPromise = new Promise<void>((resolve) => {
      eventEntered = resolve;
    });
    const abortedPromise = new Promise<void>((resolve) => {
      eventAborted = resolve;
    });
    const broadcast = runtime.runPromise(
      Effect.flatMap(PluginHost, (h) =>
        h.broadcast({
          type: 'event',
          eventId: 'ev-1',
          eventType: 'session.turn.completed',
          payload: {},
        })
      )
    );
    await enteredPromise;

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const disableAttempt = run({ action: 'disable', pluginId: 'diag-extension' }).catch((e) => e);
    await abortedPromise;
    await vi.advanceTimersByTimeAsync(2000);
    vi.useRealTimers();
    expect(await disableAttempt).toMatchObject({
      message: expect.stringContaining('remains fenced'),
    });
    const persistedCatalog = JSON.parse(
      await readFile(join(root, 'catalog.json'), 'utf8')
    ) as Array<{
      enabled: boolean;
    }>;
    expect(persistedCatalog[0]?.enabled).toBe(false);
    expect(await run({ action: 'inspect', pluginId: 'diag-extension' })).toMatchObject({
      lifecycle: 'Stopping',
      phase: 'draining',
      pendingWork: ['event: session.turn.completed'],
      restartBlocker: { code: 'pending_work' },
      recoveryActions: ['wait_pending_work', 'restart_daemon'],
    });

    finishEvent();
    stallEvent = undefined;
    await broadcast;
    expect(await run({ action: 'inspect', pluginId: 'diag-extension' })).toMatchObject({
      lifecycle: 'Disabled',
      phase: 'disabled',
      pendingWork: [],
      restartBlocker: undefined,
      recoveryActions: [],
    });

    await run({ action: 'enable', pluginId: 'diag-extension', changes: {} });
    shouldFailCleanup = true;
    await expect(run({ action: 'disable', pluginId: 'diag-extension' })).rejects.toThrow(
      'Storage flush failed'
    );
    expect(await run({ action: 'inspect', pluginId: 'diag-extension' })).toMatchObject({
      lifecycle: 'Faulted',
      phase: 'cleanup_failed',
      pendingWork: [],
      lastError: { stage: 'cleanup', message: 'Storage flush failed' },
      restartBlocker: { code: 'cleanup_failed' },
      recoveryActions: ['disable', 'enable', 'restart_daemon'],
    });

    shouldFailCleanup = false;
    await run({ action: 'disable', pluginId: 'diag-extension' });
    expect(await run({ action: 'inspect', pluginId: 'diag-extension' })).toMatchObject({
      lifecycle: 'Disabled',
      phase: 'disabled',
      lastError: undefined,
      restartBlocker: undefined,
      recoveryActions: [],
    });
  } finally {
    shouldFailCleanup = false;
    await runtime.dispose();
    await rm(root, { recursive: true, force: true });
    vi.useRealTimers();
  }
});
