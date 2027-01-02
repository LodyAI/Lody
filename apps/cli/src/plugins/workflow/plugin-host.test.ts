import { registerTestExtension } from '../../../tests/internal-extension-fixture';
import { defineMachinePlugin } from '@lody/plugin-sdk/machine';
import { defineQuery } from '@lody/plugin-sdk';
import { z } from 'zod';
import { onTestFinished } from 'vitest';
import { describe, expect, it } from '@effect/vitest';
import { Deferred, Effect, Exit, Fiber, Option, Scope } from 'effect';
import { TestClock } from 'effect/testing';
import { makePluginInvocations } from './plugin-invocations';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { processLayer } from '@lody/shared/node/process';
import { PluginHost, makePluginHostLayer } from './plugin-host';
import { makePluginWorkflowHarness, type WorkflowContributions } from './plugin-workflow-harness';
import { PluginStateStore } from '../plugin-state-store';

describe('machine invocation ownership', () => {
  it.effect('settles a dispatched mutation as uncertain when its generation exits', () =>
    Effect.gen(function* () {
      const owner = makePluginInvocations();
      const sent = yield* Deferred.make<string>();
      const call = yield* owner
        .invoke(
          'mutation',
          (id) => Deferred.succeed(sent, id).pipe(Effect.asVoid),
          () => Effect.void
        )
        .pipe(Effect.flip, Effect.forkChild);
      const id = yield* Deferred.await(sent);
      yield* owner.close();
      yield* owner.settle(id, { ok: true, data: 'late' });
      expect((yield* Fiber.join(call)).code).toBe('outcome_unknown');
    })
  );
  it.effect('a tool keeps the longer deadline, then cancels the exact call without replay', () =>
    Effect.gen(function* () {
      const owner = makePluginInvocations();
      const sent = yield* Deferred.make<string>();
      const cancelled = yield* Deferred.make<string>();
      const call = yield* owner
        .invoke(
          'tool',
          (id) => Deferred.succeed(sent, id).pipe(Effect.asVoid),
          (id) => Deferred.succeed(cancelled, id).pipe(Effect.asVoid)
        )
        .pipe(Effect.flip, Effect.forkChild);
      const id = yield* Deferred.await(sent);
      yield* TestClock.adjust(599999);
      expect(yield* Deferred.isDone(cancelled)).toBe(false);
      yield* TestClock.adjust(1);
      expect(yield* Deferred.await(cancelled)).toBe(id);
      expect((yield* Fiber.join(call)).code).toBe('outcome_unknown');
    })
  );
});

it('keeps workflow children alive across an identical install and replaces them on change', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lody-workflow-generation-'));
  try {
    const entry = join(root, 'server.mjs');
    await writeFile(entry, 'setInterval(() => {}, 1000);');
    const server = { id: 'plugin:p:memory', title: 'Memory', transport: 'stdio' as const, entry };
    const contributions = (markdown: string): WorkflowContributions => ({
      root,
      pluginId: 'p',
      roles: new Map(),
      skills: new Map([['plugin:p:skill', { id: 'plugin:p:skill', name: 'skill', markdown }]]),
      mcpServers: new Map([[server.id, server]]),
      acpProviders: new Map(),
    });
    await Effect.runPromise(
      Effect.gen(function* () {
        const workflow = yield* makePluginWorkflowHarness();
        const scope = Scope.makeUnsafe();
        try {
          expect(yield* workflow.install('p', contributions('one'), {})).toBe(true);
          const { processHandle } = yield* Scope.provide(workflow.start(server.id), scope);
          const pid = processHandle.child.pid;
          if (!pid) throw new Error('Missing workflow child pid');
          expect(yield* workflow.install('p', contributions('one'), {})).toBe(false);
          process.kill(pid, 0);
          expect(yield* workflow.install('p', contributions('two'), {})).toBe(true);
          expect(
            Option.isSome(yield* processHandle.exited.pipe(Effect.timeoutOption('5 seconds')))
          ).toBe(true);
          expect(() => process.kill(pid, 0)).toThrowError(
            expect.objectContaining({ code: 'ESRCH' })
          );
        } finally {
          yield* Scope.close(scope, Exit.void);
          yield* workflow.remove('p');
        }
      }).pipe(Effect.scoped, Effect.provide(processLayer({})))
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('runs only a registered built-in and routes events through scoped host storage', async () => {
  const status = defineQuery('session', 'test.status', { input: z.object({}), output: z.json() });
  const definition = registerTestExtension(
    defineMachinePlugin((machine) => {
      machine.query(status, async (ctx) => (await ctx.storage.get('observed')) ?? null);
      machine.events.on(
        'session.turn.completed',
        async (ctx, event) => {
          await ctx.storage.get('checkpoint');
          await ctx.storage.set('observed', { turnId: event.turnId });
        },
        { resumeFromCursor: true }
      );
    })
  );
  const root = await mkdtemp(join(tmpdir(), 'internal-host-'));
  const state = new PluginStateStore(root);
  const requests: unknown[] = [];
  try {
    await Effect.runPromise(
      Effect.gen(function* () {
        const host = yield* PluginHost;
        const spec = {
          pluginId: definition.manifest.id,
          workspaceId: 'w',
          machineId: 'm',
          dataDir: root,
          config: { featureEnabled: true },
          manifest: definition.manifest,
        };
        yield* host.reload(spec);
        const project = { workspaceId: 'w', machineId: 'm', projectId: 'p' },
          session = { ...project, sessionId: 's' };
        yield* host.broadcast({
          type: 'event',
          eventId: 'completed-1',
          eventType: 'session.turn.completed',
          payload: {
            project,
            session,
            turnId: 't',
            stopReason: 'end_turn',
          },
        });
        const result = yield* host.invoke(spec.pluginId, {
          kind: 'query',
          scope: 'session',
          descriptorId: 'test.status',
          input: {},
          target: session,
          actorUserId: 'owner',
        });
        expect(result).toEqual({ turnId: 't' });
        expect(requests).toHaveLength(1);
        yield* host.disable(spec.pluginId);
        yield* host.broadcast({
          type: 'event',
          eventId: 'completed-2',
          eventType: 'session.turn.completed',
          payload: {
            project,
            session,
            turnId: 't2',
            stopReason: 'end_turn',
          },
        });
        expect(requests).toHaveLength(1);
        const rejected = yield* host
          .reload({ ...spec, pluginId: 'external', machineEntry: '/tmp/arbitrary.js' })
          .pipe(Effect.exit);
        expect(Exit.isFailure(rejected)).toBe(true);
      }).pipe(
        Effect.provide(
          makePluginHostLayer(async (call) => {
            if (call.op === 'storage.set') requests.push(call.payload.input);
            if (call.op.startsWith('storage.'))
              return state.storage(call.pluginId, call.op, call.payload.target, call.payload.input);
            throw Error('forbidden');
          }, state)
        )
      )
    );
  } finally {
    state.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('bounds stalled teardown, revokes authority and fences replacement until the real call settles', async () => {
  const { vi } = await import('vitest');
  const { ManagedRuntime } = await import('effect');
  const { internalExtensions } = await import('../internal');
  const status = defineQuery('session', 'test.status', { input: z.object({}), output: z.json() });
  const definition = registerTestExtension(
    defineMachinePlugin((machine) => {
      machine.query(status, async (ctx) => (await ctx.storage.get('observed')) ?? null);
      machine.events.on(
        'session.turn.completed',
        async (ctx, event) => {
          await ctx.storage.get('checkpoint');
          await ctx.storage.set('observed', { turnId: event.turnId });
        },
        { resumeFromCursor: true }
      );
    })
  );
  vi.useFakeTimers();
  let release!: (value: unknown) => void;
  let entered!: () => void;
  const accepted = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const pending = new Promise<unknown>((resolve) => {
    release = resolve;
  });
  let lateWrites = 0;
  const dispatch = async () => {
    entered();
    return pending;
  };
  const runtime = ManagedRuntime.make(
    makePluginHostLayer(async (call) => {
      if (call.op === 'storage.get') return dispatch();
      lateWrites++;
      return null;
    })
  );
  const next = ManagedRuntime.make(makePluginHostLayer());
  const spec = {
    pluginId: definition.manifest.id,
    workspaceId: 'stalled',
    machineId: 'm',
    dataDir: 'stalled-test',
    config: { featureEnabled: true },
    manifest: definition.manifest,
  };
  const previousDefinition = internalExtensions.get('independent');
  onTestFinished(() => {
    if (previousDefinition) internalExtensions.set('independent', previousDefinition);
    else internalExtensions.delete('independent');
  });
  internalExtensions.set('independent', {
    manifest: { id: 'independent', title: 'Independent', version: '1.0.0', machine: 'internal' },
    roles: {},
    skills: {},
    machine: { kind: 'machine-plugin', register() {} },
  });
  try {
    const host = await runtime.runPromise(PluginHost);
    await runtime.runPromise(host.reload(spec));
    const project = { workspaceId: 'stalled', machineId: 'm', projectId: 'p' },
      session = { ...project, sessionId: 's' };
    const event = runtime
      .runPromise(
        host.broadcast({
          type: 'event',
          eventId: 'stalled-event',
          eventType: 'session.turn.completed',
          payload: {
            project,
            session,
            turnId: 't',
            stopReason: 'end_turn',
          },
        })
      )
      .catch((error) => error);
    await accepted;
    const stopping = runtime.runPromise(host.disable(spec.pluginId)).catch((error) => error);
    await vi.advanceTimersByTimeAsync(2000);
    expect(await stopping).toMatchObject({ message: expect.stringContaining('remains fenced') });
    expect(host.inspect(spec.pluginId)).toMatchObject({
      lifecycle: 'Stopping',
      phase: 'draining',
      instanceId: undefined,
      pendingWork: ['event: session.turn.completed'],
      restartBlocker: { code: 'pending_work' },
      lastError: undefined,
    });
    const other = await next.runPromise(PluginHost);
    const replacement = next.runPromise(other.reload(spec)).catch((error) => error);
    await vi.advanceTimersByTimeAsync(2000);
    expect(await replacement).toBeInstanceOf(Error);
    expect(other.inspect(spec.pluginId)).toMatchObject({
      lifecycle: 'Stopping',
      phase: 'draining',
      pendingWork: ['event: session.turn.completed'],
      restartBlocker: { code: 'pending_work' },
    });
    await next.runPromise(
      other.reload({
        ...spec,
        pluginId: 'independent',
        manifest: internalExtensions.get('independent')!.manifest,
      })
    );
    expect(other.inspect('independent').lifecycle).toBe('Running');
    await runtime.runPromise(
      host.reload({
        ...spec,
        pluginId: 'independent',
        manifest: internalExtensions.get('independent')!.manifest,
      })
    );
    const hostLogsBeforeDispose = await runtime.runPromise(host.logs(spec.pluginId));
    expect(hostLogsBeforeDispose.some((line) => line.includes('Stopping generation #1'))).toBe(
      true
    );
    expect(hostLogsBeforeDispose.some((line) => line.includes('Shutdown wait timed out'))).toBe(
      true
    );
    const disposed = runtime.dispose().catch((error) => error);
    await vi.advanceTimersByTimeAsync(2000);
    expect(await disposed).toBeInstanceOf(Error);
    expect(host.inspect('independent')).toMatchObject({
      lifecycle: 'Stopped',
      phase: 'stopped',
    });
    release({ value: null });
    await event;
    await next.runPromise(other.reload(spec));
    expect(other.inspect(spec.pluginId)).toMatchObject({
      lifecycle: 'Running',
      phase: 'running',
      pendingWork: [],
      restartBlocker: undefined,
    });
    expect(lateWrites).toBe(0);
  } finally {
    release({ value: null });
    await next.dispose();
    internalExtensions.delete('independent');
    vi.useRealTimers();
  }
});

it('distinguishes startup failure, cleanup still in progress, retryable cleanup failure, and retired-host cleanup failure', async () => {
  const { vi } = await import('vitest');
  const { ManagedRuntime } = await import('effect');
  vi.useFakeTimers();

  let failStart = true;
  let stallCleanup: Promise<void> | undefined;
  let failCleanup = false;

  const definition = registerTestExtension(
    defineMachinePlugin((machine) => {
      machine.onStart(async () => {
        if (failStart) throw new Error('Migration v3 failed');
      });
      return async () => {
        if (stallCleanup) await stallCleanup;
        if (failCleanup) throw new Error('Lock file busy');
      };
    })
  );

  const runtime = ManagedRuntime.make(
    makePluginHostLayer(undefined, undefined, undefined, {
      workspaceId: 'diag-ws',
      machineId: 'diag-m',
    })
  );
  const successor = ManagedRuntime.make(
    makePluginHostLayer(undefined, undefined, undefined, {
      workspaceId: 'diag-ws',
      machineId: 'diag-m',
    })
  );
  const spec = {
    pluginId: definition.manifest.id,
    workspaceId: 'diag-ws',
    machineId: 'diag-m',
    dataDir: 'diag-data-retryable',
    config: {},
    manifest: definition.manifest,
  };

  try {
    const host = await runtime.runPromise(PluginHost);
    const other = await successor.runPromise(PluginHost);

    await expect(runtime.runPromise(host.reload(spec))).rejects.toThrow('Migration v3 failed');
    expect(host.inspect(spec.pluginId)).toMatchObject({
      lifecycle: 'Faulted',
      phase: 'start_failed',
      pendingWork: [],
      restartBlocker: undefined,
      lastError: { stage: 'start', message: 'Migration v3 failed' },
    });

    failStart = false;
    await runtime.runPromise(host.reload(spec));
    expect(host.inspect(spec.pluginId)).toMatchObject({
      lifecycle: 'Running',
      phase: 'running',
    });

    let finishCleanup!: () => void;
    stallCleanup = new Promise<void>((resolve) => {
      finishCleanup = resolve;
    });
    const disabling = runtime.runPromise(host.disable(spec.pluginId)).catch((e) => e);
    await vi.advanceTimersByTimeAsync(2000);
    expect(await disabling).toMatchObject({ message: expect.stringContaining('remains fenced') });
    expect(host.inspect(spec.pluginId)).toMatchObject({
      lifecycle: 'Stopping',
      phase: 'closing',
      pendingWork: ['cleanup'],
      restartBlocker: { code: 'closing' },
      lastError: undefined,
    });
    finishCleanup();
    stallCleanup = undefined;
    await vi.advanceTimersByTimeAsync(0);
    expect(host.inspect(spec.pluginId)).toMatchObject({
      lifecycle: 'Stopped',
      phase: 'stopped',
      pendingWork: [],
      restartBlocker: undefined,
    });

    await runtime.runPromise(host.reload(spec));
    failCleanup = true;
    await expect(runtime.runPromise(host.disable(spec.pluginId))).rejects.toThrow('Lock file busy');
    expect(host.inspect(spec.pluginId)).toMatchObject({
      lifecycle: 'Faulted',
      phase: 'cleanup_failed',
      pendingWork: [],
      restartBlocker: { code: 'cleanup_failed' },
      lastError: { stage: 'cleanup', message: 'Lock file busy' },
    });

    failCleanup = false;
    await runtime.runPromise(host.reload(spec));
    expect(host.inspect(spec.pluginId)).toMatchObject({
      lifecycle: 'Running',
      phase: 'running',
      lastError: undefined,
      restartBlocker: undefined,
    });

    const retiredSpec = { ...spec, dataDir: 'diag-data-retired' };
    await runtime.runPromise(host.reload(retiredSpec));
    failCleanup = true;
    await expect(runtime.dispose()).rejects.toThrow('Internal extension shutdown incomplete');
    await expect(successor.runPromise(other.reload(retiredSpec))).rejects.toThrow('Lock file busy');
    expect(other.inspect(retiredSpec.pluginId)).toMatchObject({
      lifecycle: 'Faulted',
      phase: 'cleanup_failed',
      pendingWork: [],
      restartBlocker: { code: 'retired_cleanup_failed' },
      lastError: { stage: 'cleanup', message: 'Lock file busy' },
    });
    const logs = await successor.runPromise(other.logs(retiredSpec.pluginId));
    expect(logs.some((line) => line.includes('cleanup failed in a retired host'))).toBe(true);
  } finally {
    failCleanup = false;
    await successor.dispose();
    vi.useRealTimers();
  }
});

it('re-evaluates live broadcast admit and cross-restart readmit when draining cursor-resumed events', async () => {
  const { ManagedRuntime } = await import('effect');
  const observed: string[] = [];
  let firstEntered!: () => void;
  const enteredFirst = new Promise<void>((resolve) => {
    firstEntered = resolve;
  });
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });

  const definition = registerTestExtension(
    defineMachinePlugin((machine) => {
      machine.events.on(
        'session.turn.completed',
        async (_ctx, event) => {
          observed.push(event.turnId);
          if (event.turnId === 't-1') {
            firstEntered();
            await firstGate;
          }
        },
        { resumeFromCursor: true }
      );
    })
  );

  const root = await mkdtemp(join(tmpdir(), 'internal-host-readmit-'));
  const state = new PluginStateStore(root);
  let allowSecondLive = true;
  let allowRestartReplay = false;

  const runtime1 = ManagedRuntime.make(makePluginHostLayer(undefined, state));
  const spec = {
    pluginId: definition.manifest.id,
    workspaceId: 'w-readmit',
    machineId: 'm',
    dataDir: root,
    config: { featureEnabled: true },
    manifest: definition.manifest,
  };
  const project = { workspaceId: 'w-readmit', machineId: 'm', projectId: 'p' };
  const session = { ...project, sessionId: 's' };

  try {
    const host1 = await runtime1.runPromise(PluginHost);
    await runtime1.runPromise(host1.reload(spec));

    const firstBroadcast = runtime1.runPromise(
      host1.broadcast(
        {
          type: 'event',
          eventId: 'cursor-admit-1',
          eventType: 'session.turn.completed',
          payload: { project, session, turnId: 't-1', stopReason: 'end_turn' },
        },
        async () => true
      )
    );
    await enteredFirst;

    const secondBroadcast = runtime1.runPromise(
      host1.broadcast(
        {
          type: 'event',
          eventId: 'cursor-admit-2',
          eventType: 'session.turn.completed',
          payload: { project, session, turnId: 't-2', stopReason: 'end_turn' },
        },
        async () => allowSecondLive
      )
    );

    // Withdraw admission while t-2 is queued behind t-1 on cursor drain.
    allowSecondLive = false;
    releaseFirst();
    await Promise.all([firstBroadcast, secondBroadcast]);
    expect(observed).toEqual(['t-1']);

    await runtime1.dispose();

    // Record an event while stopped while retaining the plugin's cursor, then verify cross-restart readmit.
    state.record({
      type: 'event',
      eventId: 'cursor-admit-3',
      eventType: 'session.turn.completed',
      payload: { project, session, turnId: 't-3', stopReason: 'end_turn' },
    });

    const runtime2 = ManagedRuntime.make(
      makePluginHostLayer(undefined, state, async () => allowRestartReplay)
    );
    try {
      const host2 = await runtime2.runPromise(PluginHost);
      await runtime2.runPromise(host2.reload(spec));
      expect(observed).toEqual(['t-1']);
    } finally {
      await runtime2.dispose();
    }
  } finally {
    releaseFirst();
    await runtime1.dispose().catch(() => undefined);
    state.close();
    await rm(root, { recursive: true, force: true });
  }
});
