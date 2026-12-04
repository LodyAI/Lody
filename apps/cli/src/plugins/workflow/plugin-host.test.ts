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
    expect(host.inspect(spec.pluginId).lifecycle).toBe('Faulted');
    expect(host.inspect(spec.pluginId).instanceId).toBeUndefined();
    const other = await next.runPromise(PluginHost);
    const replacement = next.runPromise(other.reload(spec)).catch((error) => error);
    await vi.advanceTimersByTimeAsync(2000);
    expect(await replacement).toBeInstanceOf(Error);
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
    const disposed = runtime.dispose().catch((error) => error);
    await vi.advanceTimersByTimeAsync(2000);
    expect(await disposed).toBeInstanceOf(Error);
    expect(host.inspect('independent').lifecycle).toBe('Faulted');
    release({ value: null });
    await event;
    await next.runPromise(other.reload(spec));
    expect(other.inspect(spec.pluginId).lifecycle).toBe('Running');
    expect(lateWrites).toBe(0);
  } finally {
    release({ value: null });
    await next.dispose();
    internalExtensions.delete('independent');
    vi.useRealTimers();
  }
});
