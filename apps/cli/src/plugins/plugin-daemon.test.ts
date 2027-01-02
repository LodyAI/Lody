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

it('enforces strict clientDigest equality on plugin/query and plugin/mutate while allowing undefined for internal machine extensions', async () => {
  const { onTestFinished } = await import('vitest');
  const { defineMutation, defineQuery } = await import('@lody/plugin-sdk');
  const { defineMachinePlugin } = await import('@lody/plugin-sdk/machine');
  const { z } = await import('zod');
  const { internalExtensions } = await import('./internal');

  const pingQuery = defineQuery('machine', 'ping', {
    input: z.object({}),
    output: z.object({ ok: z.boolean() }),
  });
  const bumpMutation = defineMutation('machine', 'bump', {
    input: z.object({}),
    output: z.object({ bumped: z.boolean() }),
  });
  const machine = defineMachinePlugin((m) => {
    m.query(pingQuery, async () => ({ ok: true }));
    m.mutation(bumpMutation, async () => ({ bumped: true }));
  });

  const digest = 'a'.repeat(64);
  const wrongDigest = 'b'.repeat(64);

  const priorDigested = internalExtensions.get('digest-fenced-ext');
  const priorInternal = internalExtensions.get('internal-only-ext');
  onTestFinished(() => {
    if (priorDigested) internalExtensions.set('digest-fenced-ext', priorDigested);
    else internalExtensions.delete('digest-fenced-ext');
    if (priorInternal) internalExtensions.set('internal-only-ext', priorInternal);
    else internalExtensions.delete('internal-only-ext');
  });

  internalExtensions.set(
    'digest-fenced-ext',
    Object.assign(
      {
        manifest: {
          id: 'digest-fenced-ext',
          title: 'Digest Fenced Extension',
          version: '1.0.0',
          machine: 'internal',
        },
        roles: {},
        skills: {},
        machine,
      },
      { clientDigest: digest }
    )
  );
  internalExtensions.set('internal-only-ext', {
    manifest: {
      id: 'internal-only-ext',
      title: 'Internal Only Extension',
      version: '1.0.0',
      machine: 'internal',
    },
    roles: {},
    skills: {},
    machine,
  });

  const root = await mkdtemp(join(tmpdir(), 'digest-fence-registry-'));
  const runtime = makePluginRuntime(root, 'ws-digest', 'm-digest', () => {});
  const dispatch = (req: unknown) =>
    runtime.runPromise(Effect.flatMap(Registry, (r) => r.dispatch(req)));
  const rpc = (request: Parameters<typeof Registry.Service.machineRpc>[0]) =>
    runtime.runPromise(
      Effect.flatMap(Registry, (r) =>
        r.machineRpc(request, { userId: 'owner-1', machineOwner: true })
      )
    );

  try {
    await dispatch({ action: 'enable', pluginId: 'digest-fenced-ext', changes: {} });
    await dispatch({ action: 'enable', pluginId: 'internal-only-ext', changes: {} });
    const target = { workspaceId: 'ws-digest', machineId: 'm-digest' };

    // Omitting clientDigest when item.current.clientDigest is defined must reject on query and mutate.
    await expect(
      rpc({
        method: 'plugin/query',
        workspaceId: 'ws-digest',
        machineId: 'm-digest',
        params: {
          pluginId: 'digest-fenced-ext',
          descriptorId: 'ping',
          scope: 'machine',
          target,
          input: {},
        },
      })
    ).rejects.toThrow('Stale plugin generation');

    await expect(
      rpc({
        method: 'plugin/mutate',
        workspaceId: 'ws-digest',
        machineId: 'm-digest',
        params: {
          pluginId: 'digest-fenced-ext',
          descriptorId: 'bump',
          scope: 'machine',
          target,
          input: {},
        },
      })
    ).rejects.toThrow('Stale plugin generation');

    await expect(
      rpc({
        method: 'plugin/query',
        workspaceId: 'ws-digest',
        machineId: 'm-digest',
        params: {
          pluginId: 'digest-fenced-ext',
          descriptorId: 'ping',
          clientDigest: wrongDigest,
          scope: 'machine',
          target,
          input: {},
        },
      })
    ).rejects.toThrow('Stale plugin generation');

    // Exact matching clientDigest succeeds.
    await expect(
      rpc({
        method: 'plugin/query',
        workspaceId: 'ws-digest',
        machineId: 'm-digest',
        params: {
          pluginId: 'digest-fenced-ext',
          descriptorId: 'ping',
          clientDigest: digest,
          scope: 'machine',
          target,
          input: {},
        },
      })
    ).resolves.toEqual({ type: 'plugin/query', data: { ok: true } });

    await expect(
      rpc({
        method: 'plugin/mutate',
        workspaceId: 'ws-digest',
        machineId: 'm-digest',
        params: {
          pluginId: 'digest-fenced-ext',
          descriptorId: 'bump',
          clientDigest: digest,
          scope: 'machine',
          target,
          input: {},
        },
      })
    ).resolves.toEqual({ type: 'plugin/mutate', data: { bumped: true } });

    // Bundled internal machine extensions without clientDigest allow undefined === undefined and reject stale/empty digests.
    await expect(
      rpc({
        method: 'plugin/query',
        workspaceId: 'ws-digest',
        machineId: 'm-digest',
        params: {
          pluginId: 'internal-only-ext',
          descriptorId: 'ping',
          scope: 'machine',
          target,
          input: {},
        },
      })
    ).resolves.toEqual({ type: 'plugin/query', data: { ok: true } });

    await expect(
      rpc({
        method: 'plugin/mutate',
        workspaceId: 'ws-digest',
        machineId: 'm-digest',
        params: {
          pluginId: 'internal-only-ext',
          descriptorId: 'bump',
          scope: 'machine',
          target,
          input: {},
        },
      })
    ).resolves.toEqual({ type: 'plugin/mutate', data: { bumped: true } });

    await expect(
      rpc({
        method: 'plugin/query',
        workspaceId: 'ws-digest',
        machineId: 'm-digest',
        params: {
          pluginId: 'internal-only-ext',
          descriptorId: 'ping',
          clientDigest: '',
          scope: 'machine',
          target,
          input: {},
        },
      })
    ).rejects.toThrow('Stale plugin generation');
  } finally {
    await runtime.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

it('redacts secret values, summarizes changes keys, rejects oversized or bidi prompts, and gates concurrent/aborted dialogs in makePluginApproval', async () => {
  const { makePluginApproval } = await import('./plugin-control-approval');
  const prompts: string[] = [];
  let pendingResolve:
    | ((res: { code: number; signal: null; stdout: string; stderr: string }) => void)
    | undefined;
  let dialogEntered: (() => void) | undefined;

  const approve = makePluginApproval(async (spec) => {
    const rendered = [...(spec.args ?? []), spec.env?.LODY_PLUGIN_APPROVAL_TEXT ?? ''].join('\n');
    prompts.push(rendered);
    dialogEntered?.();
    if (pendingResolve) {
      return await new Promise<{ code: number; signal: null; stdout: string; stderr: string }>(
        (resolve) => {
          pendingResolve = resolve;
        }
      );
    }
    return { code: 0, signal: null, stdout: '', stderr: '' };
  });

  // 1. Secret `value` never appears in prompt text; `changes` values are reduced to keys only.
  const secretOk = await approve({
    method: 'plugin/control',
    params: {
      action: 'set-secret',
      pluginId: 'instabox',
      fieldKey: 'apiKey',
      value: 'ibk_top_secret_token_999',
      changes: {
        templateId: 'secret-template-value',
        bootstrapCommand: 'curl https://private.internal/bootstrap.sh',
      },
    },
  });
  expect(secretOk).toBe(true);
  expect(prompts).toHaveLength(1);
  expect(prompts[0]).not.toContain('ibk_top_secret_token_999');
  expect(prompts[0]).not.toContain('secret-template-value');
  expect(prompts[0]).not.toContain('https://private.internal/bootstrap.sh');
  expect(prompts[0]).toContain('templateId');
  expect(prompts[0]).toContain('bootstrapCommand');
  expect(prompts[0]).toContain('Request SHA-256:');

  // 2. Oversized (>4096 chars) and bidi-override (\u202e) inputs return false without spawning a dialog.
  prompts.length = 0;
  expect(
    await approve({
      action: 'enable',
      pluginId: 'x'.repeat(5000),
    })
  ).toBe(false);
  expect(
    await approve({
      action: 'enable',
      pluginId: 'spoof\u202eplugin',
    })
  ).toBe(false);
  expect(prompts).toHaveLength(0);

  // 3. Concurrent calls while pending return false without spawning a second dialog, and aborting rejects approval.
  const controller = new AbortController();
  const entered = new Promise<void>((resolve) => {
    dialogEntered = resolve;
  });
  pendingResolve = () => {};
  const firstCall = approve({ action: 'disable', pluginId: 'instabox' }, controller.signal);
  await entered;

  expect(await approve({ action: 'reload', pluginId: 'instabox' })).toBe(false);
  expect(prompts).toHaveLength(1);

  controller.abort();
  const finishDialog = pendingResolve;
  pendingResolve = undefined;
  dialogEntered = undefined;
  finishDialog({ code: 0, signal: null, stdout: '', stderr: '' });
  expect(await firstCall).toBe(false);

  // Already-aborted signal returns false immediately without spawning a dialog.
  prompts.length = 0;
  expect(await approve({ action: 'enable', pluginId: 'instabox' }, AbortSignal.abort())).toBe(
    false
  );
  expect(prompts).toHaveLength(0);
});

it('returns non-secret machine preferences in owner inspection while keeping secrets out of preferences and supporting optional clearing', async () => {
  const { onTestFinished } = await import('vitest');
  const { defineMachinePlugin } = await import('@lody/plugin-sdk/machine');
  const { internalExtensions } = await import('./internal');

  let activeResolvedConfig: Readonly<Record<string, unknown>> | null = null;
  const previous = internalExtensions.get('machine-cfg-extension');
  onTestFinished(() => {
    if (previous) internalExtensions.set('machine-cfg-extension', previous);
    else internalExtensions.delete('machine-cfg-extension');
  });

  internalExtensions.set('machine-cfg-extension', {
    manifest: {
      id: 'machine-cfg-extension',
      title: 'Machine Config Extension',
      version: '1.0.0',
      machine: 'internal',
      config: {
        apiKey: {
          type: 'secret',
          label: 'API Key',
          required: true,
        },
        registrationToken: {
          type: 'secret',
          label: 'Optional Pairing Token',
        },
        templateId: {
          type: 'string',
          scope: 'machine',
          label: 'Template',
          default: 'agent-browser',
        },
        autoSuspendSeconds: {
          type: 'number',
          scope: 'machine',
          label: 'Suspend when idle',
          default: 1800,
          min: 300,
          max: 1800,
        },
        bootstrapCommand: {
          type: 'string',
          scope: 'machine',
          label: 'Bootstrap command',
        },
      },
    },
    roles: {},
    skills: {},
    machine: defineMachinePlugin((machine) => {
      machine.onStart(async (ctx) => {
        activeResolvedConfig = { ...ctx.config };
      });
    }),
  });

  const secrets = new Map<string, string>();
  const vault = {
    read: async (k: string) => secrets.get(k),
    write: async (k: string, v: string) => {
      secrets.set(k, v);
    },
    remove: async (k: string) => secrets.delete(k),
  };

  const root = await mkdtemp(join(tmpdir(), 'machine-cfg-registry-'));
  const runtime = makePluginRuntime(root, 'workspace', 'machine', () => {}, vault);
  const runRpc = (
    request: import('@lody/shared/plugins/machine-rpc').PluginMachineRequest,
    machineOwner: boolean
  ) =>
    runtime.runPromise(
      Effect.flatMap(Registry, (r) =>
        r.machineRpc(request, {
          userId: machineOwner ? 'owner-1' : 'member-2',
          machineOwner,
        })
      )
    );

  try {
    await runRpc(
      {
        workspaceId: 'workspace',
        machineId: 'machine',
        method: 'plugin/control',
        params: {
          action: 'set-secret',
          pluginId: 'machine-cfg-extension',
          fieldKey: 'apiKey',
          value: 'ibk_top_secret',
        },
      },
      true
    );
    await runRpc(
      {
        workspaceId: 'workspace',
        machineId: 'machine',
        method: 'plugin/control',
        params: {
          action: 'set-secret',
          pluginId: 'machine-cfg-extension',
          fieldKey: 'registrationToken',
          value: 'pair_optional_secret',
        },
      },
      true
    );

    const enabled = await runRpc(
      {
        workspaceId: 'workspace',
        machineId: 'machine',
        method: 'plugin/control',
        params: {
          action: 'enable',
          pluginId: 'machine-cfg-extension',
          changes: {
            templateId: 'custom-box',
            autoSuspendSeconds: 600,
            bootstrapCommand: 'echo hello',
          },
        },
      },
      true
    );
    expect(enabled).toMatchObject({
      type: 'plugin/control',
      inspection: {
        lifecycle: 'Running',
        preferences: {
          templateId: 'custom-box',
          autoSuspendSeconds: 600,
          bootstrapCommand: 'echo hello',
        },
        configured: expect.arrayContaining([
          'apiKey',
          'registrationToken',
          'templateId',
          'autoSuspendSeconds',
          'bootstrapCommand',
        ]),
      },
    });
    expect(JSON.stringify(enabled)).not.toContain('ibk_top_secret');
    expect(JSON.stringify(enabled)).not.toContain('pair_optional_secret');
    expect(activeResolvedConfig).toEqual({
      apiKey: 'ibk_top_secret',
      registrationToken: 'pair_optional_secret',
      templateId: 'custom-box',
      autoSuspendSeconds: 600,
      bootstrapCommand: 'echo hello',
    });

    // Non-owner catalog reads never receive inspection or machine preferences.
    const memberCatalog = await runRpc(
      {
        workspaceId: 'workspace',
        machineId: 'machine',
        method: 'plugin/catalog',
        params: {},
      },
      false
    );
    if (memberCatalog.type !== 'plugin/catalog') throw new Error('Expected catalog');
    const memberEntry = memberCatalog.installations.find(
      (i) => i.manifest.id === 'machine-cfg-extension'
    );
    expect(memberEntry?.inspection).toBeUndefined();

    // Clearing optional machine string via null removes it from preferences, configured, and runtime ctx.config.
    const afterClearString = await runRpc(
      {
        workspaceId: 'workspace',
        machineId: 'machine',
        method: 'plugin/control',
        params: {
          action: 'configure-many',
          pluginId: 'machine-cfg-extension',
          changes: { bootstrapCommand: null, templateId: null },
        },
      },
      true
    );
    if (afterClearString.type !== 'plugin/control' || !('inspection' in afterClearString)) {
      throw new Error('Expected control inspection');
    }
    expect(afterClearString.inspection.preferences).toEqual({
      autoSuspendSeconds: 600,
    });
    expect(afterClearString.inspection.configured).not.toContain('bootstrapCommand');
    expect(afterClearString.inspection.configured).toContain('templateId');
    expect(activeResolvedConfig).toEqual({
      apiKey: 'ibk_top_secret',
      registrationToken: 'pair_optional_secret',
      templateId: 'agent-browser',
      autoSuspendSeconds: 600,
    });

    // Clearing optional secret via empty string removes it from configured, while required secret rejects empty string.
    const afterClearOptionalSecret = await runRpc(
      {
        workspaceId: 'workspace',
        machineId: 'machine',
        method: 'plugin/control',
        params: {
          action: 'set-secret',
          pluginId: 'machine-cfg-extension',
          fieldKey: 'registrationToken',
          value: '',
        },
      },
      true
    );
    if (
      afterClearOptionalSecret.type !== 'plugin/control' ||
      !('inspection' in afterClearOptionalSecret)
    ) {
      throw new Error('Expected control inspection');
    }
    expect(afterClearOptionalSecret.inspection.configured).not.toContain('registrationToken');
    expect(afterClearOptionalSecret.inspection.configured).toContain('apiKey');

    await expect(
      runRpc(
        {
          workspaceId: 'workspace',
          machineId: 'machine',
          method: 'plugin/control',
          params: {
            action: 'set-secret',
            pluginId: 'machine-cfg-extension',
            fieldKey: 'apiKey',
            value: '',
          },
        },
        true
      )
    ).rejects.toThrow();
  } finally {
    await runtime.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

it('reads unconfigured projects as empty, prunes obsolete manifest keys, and persists valid updates in projectConfigStore', async () => {
  const { projectConfigPrefix } = await import('@lody/shared');
  type WorkspaceId = import('@lody/shared').WorkspaceId;
  const { projectConfigStore } = await import('./project-config-store');

  const rows = new Map<string, { key: string[]; value: unknown }>();
  let commits = 0;
  let flushes = 0;
  const fakeFlock = {
    scan({ prefix }: { prefix: string[] }) {
      return [...rows.values()].filter((row) => prefix.every((part, idx) => row.key[idx] === part));
    },
    set(key: string[], value: unknown) {
      rows.set(JSON.stringify(key), { key, value });
    },
    commit() {
      commits += 1;
    },
  };
  const store = projectConfigStore(
    () => ({
      syncFlockDocOrThrow: async () => {},
      repo: {
        openFlockDoc: async () => ({ flock: fakeFlock }) as never,
        flush: async () => {
          flushes += 1;
        },
      },
    }),
    'ws-proj' as WorkspaceId,
    'm-1'
  );

  const manifest: import('@lody/shared/plugins/manifest-schema').PluginManifest = {
    id: 'triage-proj',
    title: 'Triage Project',
    version: '2.0.0',
    machine: 'internal',
    config: {
      branchPrefix: { type: 'string', scope: 'project', label: 'Branch prefix' },
      maxRetries: { type: 'number', scope: 'project', label: 'Max retries', min: 1, max: 5 },
    },
  };

  // Unconfigured project returns {} without throwing or writing.
  expect(await store(manifest, 'proj-unconfigured')).toEqual({});
  expect(commits).toBe(0);

  // Seed legacy Flock row containing a removed v1 key and an out-of-range narrowed number.
  const key = [...projectConfigPrefix('m-1', 'triage-proj'), 'proj-1'];
  fakeFlock.set(key, {
    branchPrefix: 'feat/',
    obsoleteV1Key: 'legacy-value',
    maxRetries: 99,
  });

  // Read prunes obsolete/narrowed entries without throwing.
  expect(await store(manifest, 'proj-1')).toEqual({ branchPrefix: 'feat/' });

  // Write merges valid updates, prunes obsolete keys in persisted row, and supports null field clearing.
  const updated = await store(manifest, 'proj-1', { maxRetries: 3 });
  expect(updated).toEqual({ branchPrefix: 'feat/', maxRetries: 3 });
  expect(rows.get(JSON.stringify(key))?.value).toEqual({ branchPrefix: 'feat/', maxRetries: 3 });
  expect(commits).toBe(1);
  expect(flushes).toBe(1);

  const afterClear = await store(manifest, 'proj-1', { branchPrefix: null });
  expect(afterClear).toEqual({ maxRetries: 3 });
  expect(rows.get(JSON.stringify(key))?.value).toEqual({ maxRetries: 3 });
});
