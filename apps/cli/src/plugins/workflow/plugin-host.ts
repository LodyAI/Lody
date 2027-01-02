import { randomUUID } from 'node:crypto';
import { makeInternalMachineRuntime } from '../internal-machine-runtime';
import { Context, Effect, Layer } from 'effect';
import type { DispatchMachineHostCall, MachineHostOrigin } from '../machine-host-port';
import type { InternalMachineInput } from '@lody/shared/plugins/internal-machine-contract';
import { invocationDeadlineMs, lostInvocationCode } from '../pure/call-policy';
import type { PluginManifest } from '@lody/shared/plugins/manifest-schema';
import type {
  PluginErrorStage,
  PluginLastError,
  PluginRestartBlocker,
} from '@lody/shared/plugins/machine-rpc';

export interface InvocationFailure {
  readonly code: string;
  readonly message: string;
}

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
export type PluginHostPhase =
  | 'stopped'
  | 'starting'
  | 'running'
  | 'draining'
  | 'closing'
  | 'start_failed'
  | 'cleanup_failed'
  | 'faulted';
export interface PluginHostInspection {
  instanceId?: number;
  installationId?: string;
  machineDigest?: string;
  lifecycle: 'Stopped' | 'Starting' | 'Running' | 'Stopping' | 'Faulted';
  phase: PluginHostPhase;
  pid?: number;
  registrations: string[];
  invalidations: number;
  pendingWork: string[];
  lastError?: PluginLastError;
  restartBlocker?: PluginRestartBlocker;
}
interface Api {
  broadcast: (frame: HostEvent, admit?: () => Promise<boolean>) => Effect.Effect<void, unknown>;
  event: (id: string, frame: HostEvent) => Effect.Effect<void, unknown>;
  reload: (spec: PluginLaunchSpec) => Effect.Effect<Status, unknown>;
  remove: (id: string) => Effect.Effect<void, unknown>;
  disable: (id: string) => Effect.Effect<void, unknown>;
  clearDiagnostics: (id: string) => void;
  recordLog: (id: string, stage: PluginErrorStage | 'stop' | 'fence', message: string) => void;
  inspect: (id: string) => PluginHostInspection;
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

const MAX_LOGS_PER_PLUGIN = 200;
const MAX_TRACKED_PLUGINS = 128;
const MAX_MESSAGE_CHARS = 512;

export function sanitizePluginDiagnosticText(
  value: unknown,
  fallback = 'Unexpected extension error'
): string {
  const raw = value instanceof Error ? value.message : typeof value === 'string' ? value : fallback;
  const cleaned = raw.replace(/[\u0000-\u001f\u007f-\u009f\s]+/g, ' ').trim();
  return (cleaned || fallback).slice(0, MAX_MESSAGE_CHARS);
}

function extractErrorCode(value: unknown): string | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const code = Reflect.get(value, 'code');
  return typeof code === 'string' && code.length > 0
    ? sanitizePluginDiagnosticText(code, '').slice(0, 128) || undefined
    : undefined;
}

export function summarizePendingWork(labels: Iterable<string>): string[] {
  const counts = new Map<string, number>();
  for (const label of labels) counts.set(label, (counts.get(label) ?? 0) + 1);
  return [...counts.entries()]
    .slice(0, 32)
    .map(([label, count]) => (count > 1 ? `${label} (${count})` : label));
}

class ShutdownWaitTimeoutError extends Error {
  constructor() {
    super('Internal extension shutdown incomplete; generation remains fenced');
  }
}

interface RetiringGeneration {
  readonly workspaceId: string;
  readonly machineId: string;
  readonly pluginId: string;
  readonly dataDir: string;
  readonly isOwnerAlive: () => boolean;
  release: Promise<void>;
  readonly snapshot: () => {
    phase: 'draining' | 'closing' | 'cleanup_failed';
    pendingWork: string[];
    lastError?: PluginLastError;
  };
}

// A retired host keeps its unresolved generation fenced until actual completion or process exit.
const retiringGenerations = new Map<string, RetiringGeneration>();
const releaseKey = (spec: PluginLaunchSpec) =>
  JSON.stringify([spec.workspaceId, spec.machineId, spec.pluginId, spec.dataDir]);

const awaitRelease = async (release: Promise<void>) => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      release,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new ShutdownWaitTimeoutError()), 2000);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
};

export interface PluginHostScope {
  readonly workspaceId: string;
  readonly machineId: string;
}

export const makePluginHostLayer = (
  dispatch?: DispatchMachineHostCall,
  store?: import('../plugin-state-store').PluginStateStore,
  readmit?: (frame: HostEvent) => Promise<boolean>,
  hostScope?: PluginHostScope
) =>
  Layer.effect(
    PluginHost,
    Effect.gen(function* () {
      type ActiveStage =
        | 'starting'
        | 'running'
        | 'draining'
        | 'closing'
        | 'cleanup_failed'
        | 'faulted';
      type ActiveGeneration = {
        spec: PluginLaunchSpec;
        instance: number;
        runtime: ReturnType<typeof makeInternalMachineRuntime>;
        life: AbortController;
        tasks: Map<Promise<unknown>, string>;
        origins: Map<string, MachineHostOrigin>;
        invalidations: number;
        events: Promise<void>;
        stage: ActiveStage;
        closingLabel?: 'uninstall' | 'cleanup';
        lastError?: PluginLastError;
        release?: Promise<void>;
      };
      const active = new Map<string, ActiveGeneration>();
      const knownSpecs = new Map<string, PluginLaunchSpec>();
      const lastFailures = new Map<string, { phase: 'start_failed'; lastError: PluginLastError }>();
      const lastErrors = new Map<string, PluginLastError>();
      const logBuffers = new Map<string, string[]>();
      let hostDisposed = false;
      let generation = 0;

      const trimTrackedMap = <T>(map: Map<string, T>, incomingId: string) => {
        if (map.has(incomingId) || map.size < MAX_TRACKED_PLUGINS) return;
        for (const candidate of map.keys()) {
          if (!active.has(candidate)) {
            map.delete(candidate);
            return;
          }
        }
      };
      const appendLog = (id: string, tag: string, message: string) => {
        trimTrackedMap(logBuffers, id);
        const line = `${new Date().toISOString()} [${tag}] ${sanitizePluginDiagnosticText(message)}`;
        const prior = logBuffers.get(id) ?? [];
        logBuffers.set(id, [...prior.slice(-(MAX_LOGS_PER_PLUGIN - 1)), line]);
      };
      const recordError = (
        id: string,
        stage: PluginErrorStage,
        error: unknown,
        prefix?: string,
        explicitCode?: string
      ): PluginLastError => {
        const detail = sanitizePluginDiagnosticText(error);
        const code = explicitCode ?? extractErrorCode(error);
        const entry: PluginLastError = {
          stage,
          message: detail,
          ...(code ? { code } : {}),
          at: new Date().toISOString(),
        };
        trimTrackedMap(lastErrors, id);
        lastErrors.set(id, entry);
        appendLog(id, stage, prefix ? `${prefix}: ${detail}` : detail);
        return entry;
      };
      const pendingWorkFor = (g: ActiveGeneration) =>
        summarizePendingWork([...g.tasks.values(), ...(g.closingLabel ? [g.closingLabel] : [])]);
      const isAccepting = (g: ActiveGeneration | undefined): g is ActiveGeneration =>
        Boolean(g && (g.stage === 'starting' || g.stage === 'running'));
      const findRetiring = (id: string): RetiringGeneration | undefined => {
        const spec = knownSpecs.get(id);
        if (spec) {
          const exact = retiringGenerations.get(releaseKey(spec));
          if (exact) return exact;
        }
        if (!hostScope) return undefined;
        for (const entry of retiringGenerations.values()) {
          if (
            entry.workspaceId === hostScope.workspaceId &&
            entry.machineId === hostScope.machineId &&
            entry.pluginId === id
          )
            return entry;
        }
        return undefined;
      };

      const io = <A>(f: () => Promise<A>) => Effect.tryPromise({ try: f, catch: (e) => e });
      const stop = async (id: string, uninstall = false) => {
        const g = active.get(id);
        if (!g) return;
        g.life.abort();
        g.runtime.abort();
        g.origins.clear();
        if (!g.release) {
          const drainingLabels = summarizePendingWork(g.tasks.values());
          g.stage = g.tasks.size > 0 ? 'draining' : 'closing';
          g.closingLabel = g.tasks.size > 0 ? undefined : uninstall ? 'uninstall' : 'cleanup';
          appendLog(
            id,
            'stop',
            drainingLabels.length > 0
              ? `Stopping generation #${g.instance} (draining: ${drainingLabels.join(', ')})`
              : `Stopping generation #${g.instance}`
          );
          const key = releaseKey(g.spec);
          const retiringEntry: RetiringGeneration = {
            workspaceId: g.spec.workspaceId,
            machineId: g.spec.machineId,
            pluginId: g.spec.pluginId,
            dataDir: g.spec.dataDir,
            isOwnerAlive: () => !hostDisposed && active.get(id) === g,
            release: Promise.resolve(),
            snapshot: () => ({
              phase:
                g.stage === 'cleanup_failed'
                  ? 'cleanup_failed'
                  : g.tasks.size > 0
                    ? 'draining'
                    : 'closing',
              pendingWork: pendingWorkFor(g),
              lastError: g.lastError,
            }),
          };
          const release = (async () => {
            await Promise.allSettled([...g.tasks.keys()]);
            g.stage = 'closing';
            g.closingLabel = uninstall ? 'uninstall' : 'cleanup';
            const contextId = randomUUID();
            if (uninstall) g.origins.set(contextId, { type: 'uninstall' });
            try {
              await g.runtime.close(uninstall ? contextId : undefined);
            } catch (error) {
              g.closingLabel = undefined;
              g.stage = 'cleanup_failed';
              g.lastError = recordError(
                id,
                'cleanup',
                error,
                `Cleanup failed for generation #${g.instance}`
              );
              throw error;
            } finally {
              g.origins.clear();
            }
            g.closingLabel = undefined;
            if (active.get(id) === g) active.delete(id);
            appendLog(id, 'stop', `Generation #${g.instance} stopped`);
          })();
          retiringEntry.release = release;
          g.release = release;
          retiringGenerations.set(key, retiringEntry);
          void release.then(
            () => {
              if (retiringGenerations.get(key) === retiringEntry) retiringGenerations.delete(key);
            },
            () => {
              // A failed cleanup remains fenced; a later explicit stop retries it.
              g.release = undefined;
            }
          );
        }
        try {
          await awaitRelease(g.release);
        } catch (error) {
          if (error instanceof ShutdownWaitTimeoutError) {
            const work = pendingWorkFor(g);
            appendLog(
              id,
              'stop',
              `Shutdown wait timed out; generation #${g.instance} remains fenced (${g.stage}${work.length ? `: ${work.join(', ')}` : ''})`
            );
          }
          throw error;
        }
      };
      yield* Effect.addFinalizer(() =>
        io(async () => {
          try {
            const results = await Promise.allSettled([...active.keys()].map((id) => stop(id)));
            const failures = results.flatMap((result) =>
              result.status === 'rejected' ? [result.reason] : []
            );
            if (failures.length)
              throw new AggregateError(failures, 'Internal extension shutdown incomplete');
          } finally {
            hostDisposed = true;
            liveAdmissions.clear();
          }
        }).pipe(Effect.orDie)
      );
      const liveAdmissions = new Map<number, () => Promise<boolean>>();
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
      const tracked = async <A>(g: ActiveGeneration, label: string, work: Promise<A>) => {
        g.tasks.set(work, label);
        try {
          return await work;
        } finally {
          g.tasks.delete(work);
        }
      };
      const deliver = async (id: string, frame: HostEvent, admit?: () => Promise<boolean>) => {
        const g = active.get(id);
        if (!isAccepting(g) || !g.runtime.subscriptions.includes(frame.eventType)) return;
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
            } catch (error) {
              const code = extractErrorCode(error);
              if (code !== 'forbidden' && code !== 'not_found') {
                g.lastError = recordError(
                  id,
                  'event',
                  error,
                  `Event ${frame.eventType} failed`,
                  code
                );
              }
              throw error;
            } finally {
              g.origins.delete(contextId);
            }
          });
        g.events = next;
        await tracked(g, `event: ${frame.eventType}`, next);
      };
      const drains = new Map<string, Promise<void>>();
      const drainRaw = async (id: string) => {
        const g = active.get(id);
        if (!g) return;
        for (;;) {
          const row = store?.next(id, g.runtime.resumeEvents);
          if (!row || g.life.signal.aborted) return;
          try {
            await deliver(id, row.frame, liveAdmissions.get(row.seq));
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
            const id = spec.pluginId;
            trimTrackedMap(knownSpecs, id);
            knownSpecs.set(id, spec);
            const old = active.get(id);
            if (old && old.stage === 'running' && JSON.stringify(old.spec) === JSON.stringify(spec))
              return { instanceId: old.instance };
            await stop(id);
            const retiring = retiringGenerations.get(releaseKey(spec));
            if (retiring) {
              try {
                await awaitRelease(retiring.release);
              } catch (error) {
                const snap = retiring.snapshot();
                appendLog(
                  id,
                  'fence',
                  snap.phase === 'cleanup_failed'
                    ? `Replacement blocked: previous generation cleanup failed${retiring.isOwnerAlive() ? '' : ' in a retired host'}`
                    : `Replacement blocked while previous generation is ${snap.phase}${snap.pendingWork.length ? ` (${snap.pendingWork.join(', ')})` : ''}`
                );
                throw error;
              }
            }
            const instance = ++generation,
              life = new AbortController(),
              origins = new Map<string, MachineHostOrigin>();
            let runtime: ReturnType<typeof makeInternalMachineRuntime>;
            try {
              runtime = makeInternalMachineRuntime(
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
                  const current = active.get(id);
                  if (current) current.invalidations++;
                }
              );
            } catch (error) {
              const lastError = recordError(id, 'start', error, 'Registration failed');
              trimTrackedMap(lastFailures, id);
              lastFailures.set(id, { phase: 'start_failed', lastError });
              throw error;
            }
            const g: ActiveGeneration = {
              spec,
              instance,
              runtime,
              life,
              origins,
              tasks: new Map(),
              invalidations: 0,
              events: Promise.resolve(),
              stage: 'starting',
            };
            active.set(id, g);
            appendLog(
              id,
              'start',
              spec.previousVersion &&
                spec.manifest?.version &&
                spec.previousVersion !== spec.manifest.version
                ? `Starting generation #${instance} (upgrade ${spec.previousVersion} -> ${spec.manifest.version})`
                : `Starting generation #${instance}`
            );
            const contextId = randomUUID();
            origins.set(contextId, { type: 'start' });
            try {
              await tracked(g, 'start', runtime.start(contextId, spec.previousVersion));
            } catch (e) {
              const lastError = recordError(
                id,
                'start',
                e,
                `Startup failed for generation #${instance}`
              );
              g.lastError = lastError;
              trimTrackedMap(lastFailures, id);
              lastFailures.set(id, { phase: 'start_failed', lastError });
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
              void tracked(g, 'service', runtime.service(serviceId))
                .catch((error) => {
                  if (g.stage === 'starting' || g.stage === 'running') {
                    g.stage = 'faulted';
                    g.lastError = recordError(
                      id,
                      'service',
                      error,
                      `Background service faulted in generation #${instance}`
                    );
                    life.abort();
                    runtime.abort();
                  }
                })
                .finally(() => origins.delete(serviceId));
            }
            try {
              await drain(id);
            } catch (error) {
              const lastError =
                g.lastError ??
                recordError(id, 'start', error, `Initial event replay failed for #${instance}`);
              g.lastError = lastError;
              trimTrackedMap(lastFailures, id);
              lastFailures.set(id, { phase: 'start_failed', lastError });
              await stop(id);
              throw error;
            }
            if (g.stage === 'starting') g.stage = 'running';
            lastFailures.delete(id);
            lastErrors.delete(id);
            appendLog(
              id,
              'start',
              `Generation #${instance} running (${runtime.registrations.length} registration(s))`
            );
            return { instanceId: instance };
          }),
        remove: (id) =>
          io(async () => {
            await stop(id, true);
            knownSpecs.delete(id);
            lastFailures.delete(id);
            lastErrors.delete(id);
            logBuffers.delete(id);
          }),
        disable: (id) =>
          io(async () => {
            await stop(id);
            store?.unsubscribe(id);
          }),
        clearDiagnostics: (id) => {
          if (!active.has(id) && !findRetiring(id)) {
            lastFailures.delete(id);
            lastErrors.delete(id);
          }
        },
        recordLog: (id, stage, message) => {
          appendLog(id, stage, message);
        },
        event: (id, frame) => io(() => deliver(id, frame)),
        broadcast: (frame, admit) =>
          io(async () => {
            if (admit && !(await admit())) return;
            const seq = store?.record(frame);
            if (seq !== undefined && admit) {
              liveAdmissions.set(seq, admit);
              if (liveAdmissions.size > 4096) {
                const oldest = liveAdmissions.keys().next().value;
                if (oldest !== undefined) liveAdmissions.delete(oldest);
              }
            }
            const results = await Promise.allSettled(
              [...active.entries()].map(async ([id, g]) => {
                if (store && g.runtime.resumeEvents.includes(frame.eventType)) await drain(id);
                else await deliver(id, frame, admit);
              })
            );
            const failed = results.find((r) => r.status === 'rejected');
            if (failed?.status === 'rejected') throw failed.reason;
          }),
        inspect: (id) => {
          const g = active.get(id);
          if (g) {
            const pendingWork = pendingWorkFor(g);
            const lifecycle =
              g.stage === 'starting'
                ? 'Starting'
                : g.stage === 'running'
                  ? 'Running'
                  : g.stage === 'draining' || g.stage === 'closing'
                    ? 'Stopping'
                    : 'Faulted';
            const restartBlocker: PluginRestartBlocker | undefined =
              g.stage === 'draining' || (g.stage === 'faulted' && pendingWork.length > 0)
                ? { code: 'pending_work' }
                : g.stage === 'closing'
                  ? { code: 'closing' }
                  : g.stage === 'cleanup_failed'
                    ? { code: hostDisposed ? 'retired_cleanup_failed' : 'cleanup_failed' }
                    : undefined;
            return {
              lifecycle,
              phase: g.stage,
              instanceId: isAccepting(g) ? g.instance : undefined,
              installationId: g.spec.installationId,
              machineDigest: g.spec.machineDigest,
              invalidations: g.invalidations,
              registrations: g.runtime.registrations,
              pendingWork,
              lastError: g.lastError ?? lastErrors.get(id),
              restartBlocker,
            };
          }
          const retiring = findRetiring(id);
          if (retiring) {
            const snap = retiring.snapshot();
            const isFailed = snap.phase === 'cleanup_failed';
            return {
              lifecycle: isFailed ? 'Faulted' : 'Stopping',
              phase: snap.phase,
              instanceId: undefined,
              installationId: knownSpecs.get(id)?.installationId,
              machineDigest: knownSpecs.get(id)?.machineDigest,
              invalidations: 0,
              registrations: [],
              pendingWork: snap.pendingWork,
              lastError: snap.lastError ?? lastErrors.get(id),
              restartBlocker: {
                code: isFailed
                  ? retiring.isOwnerAlive()
                    ? 'cleanup_failed'
                    : 'retired_cleanup_failed'
                  : snap.phase === 'draining'
                    ? 'pending_work'
                    : 'closing',
              },
            };
          }
          const failure = lastFailures.get(id);
          if (failure) {
            return {
              lifecycle: 'Faulted',
              phase: 'start_failed',
              instanceId: undefined,
              installationId: knownSpecs.get(id)?.installationId,
              machineDigest: knownSpecs.get(id)?.machineDigest,
              invalidations: 0,
              registrations: [],
              pendingWork: [],
              lastError: failure.lastError,
              restartBlocker: undefined,
            };
          }
          return {
            lifecycle: 'Stopped',
            phase: 'stopped',
            instanceId: undefined,
            installationId: knownSpecs.get(id)?.installationId,
            machineDigest: knownSpecs.get(id)?.machineDigest,
            invalidations: 0,
            registrations: [],
            pendingWork: [],
            lastError: lastErrors.get(id),
            restartBlocker: undefined,
          };
        },
        tools: (id) => {
          const g = active.get(id);
          return g && g.stage === 'running' ? g.runtime.tools : [];
        },
        logs: (id) => Effect.sync(() => [...(logBuffers.get(id) ?? [])]),
        invoke: (id, frame, execute, onDispatch) =>
          Effect.tryPromise({
            try: async (signal) => {
              const g = active.get(id);
              if (!isAccepting(g)) throw Error('Extension unavailable');
              const callId = randomUUID(),
                invocation = { ...frame, type: 'invoke' as const, callId };
              onDispatch?.(callId);
              g.origins.set(callId, { type: 'invoke', frame: invocation, execute });
              try {
                return await tracked(
                  g,
                  `${frame.kind}: ${frame.descriptorId}`,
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
              } catch (error) {
                const code = lostInvocationCode(frame.kind, 'exit');
                g.lastError = recordError(
                  id,
                  'invoke',
                  error,
                  `${frame.kind} ${frame.descriptorId} failed`,
                  code
                );
                throw error;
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
            Effect.mapError((err) => {
              if (err && typeof err === 'object' && 'code' in err && typeof err.code === 'string')
                return err;
              const code = lostInvocationCode(frame.kind, 'timeout');
              recordError(
                id,
                'invoke',
                Error('Invocation timed out'),
                `${frame.kind} ${frame.descriptorId} timed out`,
                code
              );
              return {
                code,
                message: 'Internal extension invocation failed or timed out',
              };
            })
          ),
      });
    })
  );
export const pluginHostLayer = makePluginHostLayer();
