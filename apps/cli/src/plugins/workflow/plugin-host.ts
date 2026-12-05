import { randomUUID } from 'node:crypto';
import { makeInternalMachineRuntime } from '../internal-machine-runtime';
import { Context, Effect, Layer } from 'effect';
import type { DispatchMachineHostCall, MachineHostOrigin } from '../machine-host-port';
import type { InternalMachineInput } from '@lody/shared/plugins/internal-machine-contract';
import { invocationDeadlineMs, lostInvocationCode } from '../pure/call-policy';
import type { InvocationFailure } from './plugin-invocations';
import type { PluginManifest } from '@lody/shared/plugins/manifest-schema';

type Init = Extract<InternalMachineInput, { type: 'init' }>;
type Invoke = Omit<Extract<InternalMachineInput, { type: 'invoke' }>, 'type' | 'callId'>;
export interface PluginLaunchSpec {
  previousVersion?: string;
  installationId?: string;
  pluginId: string;
  workspaceId: string;
  machineId: string;
  dataDir: string;
  config: Init['config'];
  machineEntry?: string;
  machineDigest?: string;
  manifest?: PluginManifest;
  clientDigest?: string;
}
interface Status {
  instanceId?: number;
  pid?: number;
  clientDigest?: string;
}
type HostEvent = Omit<Extract<InternalMachineInput, { type: 'event' }>, 'contextId'>;
interface PluginMcpDescriptor {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}
interface Api {
  broadcast: (frame: HostEvent, admit?: () => Promise<boolean>) => Effect.Effect<void, unknown>;
  event: (id: string, frame: HostEvent) => Effect.Effect<void, unknown>;
  reload: (spec: PluginLaunchSpec) => Effect.Effect<Status, unknown>;
  remove: (id: string) => Effect.Effect<void, unknown>;
  disable: (id: string) => Effect.Effect<void, unknown>;
  inspect: (id: string) => {
    instanceId?: number;
    installationId?: string;
    machineDigest?: string;
    lifecycle: string;
    pid?: number;
    registrations: string[];
    invalidations: number;
  };
  tools: (id: string) => readonly PluginMcpDescriptor[];
  logs: (id: string) => Effect.Effect<readonly string[]>;
  invoke: (
    id: string,
    frame: Invoke,
    execute?: DispatchMachineHostCall,
    onDispatch?: (callId: string) => void
  ) => Effect.Effect<unknown, InvocationFailure>;
}
export class PluginHost extends Context.Service<PluginHost, Api>()('lody/plugins/PluginHost') {}
// A retired host keeps its unresolved generation fenced until actual completion or process exit.
const retiringGenerations = new Map<string, Promise<void>>();
const releaseKey = (spec: PluginLaunchSpec) =>
  JSON.stringify([spec.workspaceId, spec.machineId, spec.pluginId, spec.dataDir]);
const awaitRelease = async (release: Promise<void>) => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      release,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(new Error('Internal extension shutdown incomplete; generation remains fenced')),
          2000
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
};
export const makePluginHostLayer = (
  dispatch?: DispatchMachineHostCall,
  store?: import('../plugin-state-store').PluginStateStore,
  readmit?: (frame: HostEvent) => Promise<boolean>
) =>
  Layer.effect(
    PluginHost,
    Effect.gen(function* () {
      const active = new Map<
        string,
        {
          spec: PluginLaunchSpec;
          instance: number;
          runtime: ReturnType<typeof makeInternalMachineRuntime>;
          life: AbortController;
          tasks: Set<Promise<unknown>>;
          origins: Map<string, MachineHostOrigin>;
          invalidations: number;
          events: Promise<void>;
          faulted: boolean;
          release?: Promise<void>;
        }
      >();
      let generation = 0;
      const io = <A>(f: () => Promise<A>) => Effect.tryPromise({ try: f, catch: (e) => e });
      const stop = async (id: string, uninstall = false) => {
        const g = active.get(id);
        if (!g) return;
        g.faulted = true;
        g.life.abort();
        g.runtime.abort();
        g.origins.clear();
        if (!g.release) {
          const key = releaseKey(g.spec);
          const release = (async () => {
            await Promise.allSettled([...g.tasks]);
            const contextId = randomUUID();
            if (uninstall) g.origins.set(contextId, { type: 'uninstall' });
            try {
              await g.runtime.close(uninstall ? contextId : undefined);
            } finally {
              g.origins.clear();
            }
            if (active.get(id) === g) active.delete(id);
          })();
          g.release = release;
          retiringGenerations.set(key, release);
          void release.then(
            () => {
              if (retiringGenerations.get(key) === release) retiringGenerations.delete(key);
            },
            () => {
              // A failed cleanup remains fenced; a later explicit stop retries it.
              g.release = undefined;
            }
          );
        }
        await awaitRelease(g.release);
      };
      yield* Effect.addFinalizer(() =>
        io(async () => {
          const results = await Promise.allSettled([...active.keys()].map((id) => stop(id)));
          const failures = results.flatMap((result) =>
            result.status === 'rejected' ? [result.reason] : []
          );
          if (failures.length)
            throw new AggregateError(failures, 'Internal extension shutdown incomplete');
        }).pipe(Effect.orDie)
      );
      const locks = new Map<string, Promise<unknown>>();
      const serialize = <A>(id: string, f: () => Promise<A>) =>
        io(async () => {
          const previous = locks.get(id);
          const next = Promise.resolve(previous)
            .catch(() => {})
            .then(f);
          locks.set(id, next);
          try {
            return await next;
          } finally {
            if (locks.get(id) === next) locks.delete(id);
          }
        });
      const tracked = async <A>(
        g: NonNullable<ReturnType<typeof active.get>>,
        work: Promise<A>
      ) => {
        g.tasks.add(work);
        try {
          return await work;
        } finally {
          g.tasks.delete(work);
        }
      };
      const deliver = async (id: string, frame: HostEvent, admit?: () => Promise<boolean>) => {
        const g = active.get(id);
        if (!g || g.faulted || !g.runtime.subscriptions.includes(frame.eventType)) return;
        const next = g.events
          .catch(() => {})
          .then(async () => {
            if (
              g.life.signal.aborted ||
              (admit && !(await admit())) ||
              (readmit && !(await readmit(frame)))
            )
              return;
            const contextId = randomUUID();
            g.origins.set(contextId, { type: 'event', frame });
            try {
              await g.runtime.event(
                contextId,
                { ...frame, contextId },
                AbortSignal.any([g.life.signal, AbortSignal.timeout(30000)])
              );
            } finally {
              g.origins.delete(contextId);
            }
          });
        g.events = next;
        await tracked(g, next);
      };
      const drains = new Map<string, Promise<void>>();
      const drainRaw = async (id: string) => {
        const g = active.get(id);
        if (!g) return;
        for (;;) {
          const row = store?.next(id, g.runtime.resumeEvents);
          if (!row || g.life.signal.aborted) return;
          try {
            await deliver(id, row.frame);
          } catch (error) {
            if (
              !(error instanceof Error) ||
              !['forbidden', 'not_found'].includes(String(Reflect.get(error, 'code')))
            )
              throw error;
          }
          store?.ack(id, row.frame.eventType, row.seq);
        }
      };
      const drain = async (id: string) => {
        const next = (drains.get(id) ?? Promise.resolve()).catch(() => {}).then(() => drainRaw(id));
        drains.set(id, next);
        try {
          await next;
        } finally {
          if (drains.get(id) === next) drains.delete(id);
        }
      };
      return PluginHost.of({
        reload: (spec) =>
          serialize(spec.pluginId, async () => {
            const id = spec.pluginId,
              old = active.get(id);
            if (old && !old.faulted && JSON.stringify(old.spec) === JSON.stringify(spec))
              return { instanceId: old.instance };
            await stop(id);
            const retiring = retiringGenerations.get(releaseKey(spec));
            if (retiring) await awaitRelease(retiring);
            const instance = ++generation,
              life = new AbortController(),
              origins = new Map<string, MachineHostOrigin>();
            const runtime = makeInternalMachineRuntime(
              id,
              spec.workspaceId,
              spec.machineId,
              spec.config,
              spec.dataDir,
              async (contextId, op, payload, signal) => {
                const origin = origins.get(contextId);
                const permission =
                  op === 'lody.execute'
                    ? payload.descriptorId === 'sessionRespondInteraction'
                      ? 'sessions.approve'
                      : [
                            'sessionCreate',
                            'sessionSend',
                            'sessionStop',
                            'sessionArchive',
                            'sessionRestore',
                            'sessionFork',
                          ].includes(payload.descriptorId ?? '')
                        ? 'sessions.write'
                        : undefined
                    : undefined;
                if (
                  !origin ||
                  !dispatch ||
                  (life.signal.aborted &&
                    !(origin.type === 'uninstall' && op.startsWith('storage.'))) ||
                  (permission &&
                    (!spec.manifest?.permissions?.includes(permission) ||
                      (origin.type !== 'invoke' &&
                        !spec.manifest?.permissions?.includes('workflow.autonomous')))) ||
                  (op === 'lody.unstable.readSnapshot' &&
                    !spec.manifest?.permissions?.includes('unstable.rawState'))
                )
                  throw Object.assign(Error('Host call has no active authority'), {
                    code: 'forbidden',
                  });
                signal.throwIfAborted();
                return dispatch(
                  {
                    pluginId: id,
                    workspaceId: spec.workspaceId,
                    machineId: spec.machineId,
                    instanceId: instance,
                    origin,
                    op,
                    payload,
                  },
                  signal
                );
              },
              () => {
                const g = active.get(id);
                if (g) g.invalidations++;
              }
            );
            const g = {
              spec,
              instance,
              runtime,
              life,
              origins,
              tasks: new Set<Promise<unknown>>(),
              invalidations: 0,
              events: Promise.resolve(),
              faulted: false,
            };
            active.set(id, g);
            const contextId = randomUUID();
            origins.set(contextId, { type: 'start' });
            try {
              await tracked(g, runtime.start(contextId, spec.previousVersion));
            } catch (e) {
              g.faulted = true;
              await stop(id);
              throw e;
            } finally {
              origins.delete(contextId);
            }
            life.signal.throwIfAborted();
            for (const type of runtime.resumeEvents) store?.subscribe(id, type);
            if (runtime.service) {
              const serviceId = randomUUID();
              origins.set(serviceId, { type: 'service' });
              void tracked(g, runtime.service(serviceId))
                .catch(() => {
                  g.faulted = true;
                  life.abort();
                })
                .finally(() => origins.delete(serviceId));
            }
            await drain(id);
            return { instanceId: instance };
          }),
        remove: (id) => io(() => stop(id, true)),
        disable: (id) =>
          io(async () => {
            await stop(id);
            store?.unsubscribe(id);
          }),
        event: (id, frame) => io(() => deliver(id, frame)),
        broadcast: (frame, admit) =>
          io(async () => {
            if (admit && !(await admit())) return;
            store?.record(frame);
            const results = await Promise.allSettled(
              [...active.keys()].map(async (id) => {
                const g = active.get(id)!;
                if (store && g.runtime.resumeEvents.includes(frame.eventType)) await drain(id);
                else await deliver(id, frame, admit);
              })
            );
            const failed = results.find((r) => r.status === 'rejected');
            if (failed?.status === 'rejected') throw failed.reason;
          }),
        inspect: (id) => {
          const g = active.get(id);
          return {
            lifecycle: !g || g.faulted ? 'Faulted' : 'Running',
            instanceId: g && !g.faulted ? g.instance : undefined,
            installationId: g?.spec.installationId,
            machineDigest: g?.spec.machineDigest,
            invalidations: g?.invalidations ?? 0,
            registrations: g?.runtime.registrations ?? [],
          };
        },
        tools: (id) => {
          const g = active.get(id);
          return g && !g.faulted ? g.runtime.tools : [];
        },
        logs: () => Effect.succeed([]),
        invoke: (id, frame, execute, onDispatch) =>
          Effect.tryPromise({
            try: async (signal) => {
              const g = active.get(id);
              if (!g || g.faulted) throw Error('Extension unavailable');
              const callId = randomUUID(),
                invocation = { ...frame, type: 'invoke' as const, callId };
              onDispatch?.(callId);
              g.origins.set(callId, { type: 'invoke', frame: invocation, execute });
              try {
                return await tracked(
                  g,
                  g.runtime.invoke(
                    callId,
                    invocation,
                    AbortSignal.any([
                      signal,
                      g.life.signal,
                      AbortSignal.timeout(frame.kind === 'tool' ? 600000 : 30000),
                    ])
                  )
                );
              } finally {
                g.origins.delete(callId);
              }
            },
            catch: () => ({
              code: lostInvocationCode(frame.kind, 'exit'),
              message: 'Internal extension invocation failed',
            }),
          }).pipe(
            Effect.timeout(invocationDeadlineMs(frame.kind)),
            Effect.mapError(() => ({
              code: lostInvocationCode(frame.kind, 'timeout'),
              message: 'Internal extension invocation failed or timed out',
            }))
          ),
      });
    })
  );
export const pluginHostLayer = makePluginHostLayer();
