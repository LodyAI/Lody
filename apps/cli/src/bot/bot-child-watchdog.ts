import { Cause, Clock, Effect, Exit, Fiber, Ref, Result, Schedule, Scope, Semaphore } from 'effect';
import {
  formatBotWatchdogWakePrompt,
  isBotBackgroundContextSession,
  isBotSession,
  isChildSessionInBotScope,
  isSessionOwnedByBotWorkItems,
  normalizeBotWorkItemsMap,
  readSessionBotId,
  type BotChildSessionScope,
  type BotWatchdogReason,
  type BotWatchdogWakePayload,
  type MachineId,
  type SessionId,
  type SessionMeta,
} from '@lody/shared';
import { reportIfWasmFault } from '@/lib/loro/wasm-runtime-health';
import type { Logger } from '@/utils/logger';

const DEFAULT_WATCHDOG_SCAN_INTERVAL_MS = 30_000;
const DEFAULT_WATCHDOG_RUNTIME_DEAD_GRACE_MS = 90_000;
const DEFAULT_WATCHDOG_MACHINE_OFFLINE_GRACE_MS = 90_000;
const DEFAULT_WATCHDOG_STALL_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_WATCHDOG_PERMISSION_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_WATCHDOG_WAKE_COOLDOWN_MS = 10 * 60_000;
const DEFAULT_WATCHDOG_MAX_WAKES_PER_TURN = 2;
const DEFAULT_WATCHDOG_CIRCUIT_BREAKER_THRESHOLD = 3;

export type WatchdogMachinePresence = 'online' | 'offline' | 'unknown';

type WatchdogChildTurnSnapshot = {
  readonly finished: boolean;
  readonly fingerprint: string;
  readonly awaitingPermission: boolean;
  readonly lastActivitySummary?: string;
};

export type BotChildWatchdogPorts = {
  readonly machineId: MachineId;
  readonly logger: Pick<Logger, 'debug' | 'warn'>;
  readonly now?: () => number;
  readonly listSessionMetas: () => Promise<readonly SessionMeta[]>;
  readonly readSessionMeta: (sessionId: SessionId) => Promise<SessionMeta | undefined>;
  readonly readCoordinatorWorkContext: (coordinator: SessionMeta) => Promise<{
    readonly workItems: unknown;
    readonly childScope: BotChildSessionScope | null;
  }>;
  readonly hasLocalActiveTurn: (sessionId: SessionId) => boolean;
  readonly readMachinePresence: (
    machineId: MachineId
  ) => Promise<WatchdogMachinePresence> | WatchdogMachinePresence;
  readonly isOwnerViewingSession: (sessionId: SessionId, userId: string) => boolean;
  /**
   * Optional probe returning `true` when the child session is deliberately
   * waiting on an active sub-operation, schedule, or managed run so the
   * watchdog does not emit a false `stalled` wake.
   */
  readonly hasIntentionalWait?: (sessionId: SessionId) => Promise<boolean> | boolean;
  readonly readChildTurnSnapshot: (
    sessionId: SessionId,
    userTurnId: string,
    meta: SessionMeta
  ) => Promise<WatchdogChildTurnSnapshot | undefined>;
  readonly dispatchWake: (args: {
    coordinator: SessionMeta;
    payload: BotWatchdogWakePayload;
    prompt: string;
  }) => Promise<void>;
};

export type BotChildWatchdogOptions = {
  readonly scanIntervalMs?: number;
  readonly runtimeDeadGraceMs?: number;
  readonly machineOfflineGraceMs?: number;
  readonly stallTimeoutMs?: number;
  readonly permissionTimeoutMs?: number;
  readonly wakeCooldownMs?: number;
  readonly maxWakesPerTurn?: number;
  readonly circuitBreakerThreshold?: number;
};

type WatchdogConfig = Required<BotChildWatchdogOptions>;

type TrackedChildTurnState = {
  readonly lastFingerprint: string;
  readonly lastProgressAt: number;
  readonly deadSince?: number;
  readonly offlineSince?: number;
  readonly firedReasons: ReadonlySet<BotWatchdogReason>;
  readonly wakeCount: number;
  readonly lastWakeAt?: number;
};

type WatchdogTrigger = {
  readonly reason: BotWatchdogReason;
  readonly silentMs: number;
};

export type BotChildWatchdogKernel = {
  readonly start: Effect.Effect<void>;
  readonly scanOnce: Effect.Effect<void, unknown>;
};

function summarizeItemLength(value: unknown): number {
  if (typeof value === 'string') return value.length;
  if (!value || typeof value !== 'object') return 0;
  if (Array.isArray(value)) return value.length;
  return Object.keys(value).length;
}

type WatchdogAssistantTurnLike = {
  readonly finished?: boolean;
  readonly endedAt?: number;
  readonly items?: readonly unknown[];
  readonly fileDiff?: readonly unknown[];
};

export function buildChildTurnWatchdogSnapshot(
  assistantTurn: WatchdogAssistantTurnLike | undefined,
  meta: Pick<SessionMeta, 'lastMessageAt' | 'status'>
): WatchdogChildTurnSnapshot {
  if (!assistantTurn) {
    return {
      finished: false,
      fingerprint: `empty:${meta.lastMessageAt ?? 0}:${meta.status?.type ?? ''}`,
      awaitingPermission: false,
    };
  }
  const finished = assistantTurn.finished === true || typeof assistantTurn.endedAt === 'number';
  const items = assistantTurn.items ?? [];
  let awaitingPermission = false;
  let lastActivitySummary: string | undefined;
  const parts: string[] = [
    String(items.length),
    String(assistantTurn.fileDiff?.length ?? 0),
    String(meta.lastMessageAt ?? 0),
  ];

  const tailStart = Math.max(0, items.length - 6);
  for (let i = 0; i < items.length; i += 1) {
    const raw = items[i];
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as Record<string, unknown>;
    const type = typeof item.type === 'string' ? item.type : 'unknown';

    if (type === 'tool_call') {
      const perm = item.permissionRequest as { outcome?: unknown } | undefined;
      if (perm && typeof perm === 'object' && !perm.outcome) {
        awaitingPermission = true;
      }
      if (i >= tailStart) {
        const status = typeof item.status === 'string' ? item.status : '';
        const title = typeof item.title === 'string' ? item.title : '';
        const contentLen = Array.isArray(item.content) ? item.content.length : 0;
        parts.push(
          `tc:${status}:${title.length}:${contentLen}:${summarizeItemLength(item.rawOutput)}:${perm?.outcome ? 1 : perm ? 2 : 0}`
        );
      }
      const title = typeof item.title === 'string' ? item.title.trim() : '';
      const status = typeof item.status === 'string' ? item.status : '';
      if (title) {
        lastActivitySummary = status ? `tool ${title} (${status})` : `tool ${title}`;
      }
    } else if (type === 'text' || type === 'thought') {
      const text = typeof item.text === 'string' ? item.text : '';
      if (i >= tailStart) {
        parts.push(`${type}:${text.length}`);
      }
      if (type === 'text' && text.trim()) {
        lastActivitySummary = text.trim().slice(-160);
      }
    } else if (i >= tailStart) {
      parts.push(type);
    }
  }

  return {
    finished,
    fingerprint: parts.join('|'),
    awaitingPermission,
    ...(lastActivitySummary ? { lastActivitySummary } : {}),
  };
}

function resolveWatchdogConfig(options: BotChildWatchdogOptions = {}): WatchdogConfig {
  return {
    scanIntervalMs: options.scanIntervalMs ?? DEFAULT_WATCHDOG_SCAN_INTERVAL_MS,
    runtimeDeadGraceMs: options.runtimeDeadGraceMs ?? DEFAULT_WATCHDOG_RUNTIME_DEAD_GRACE_MS,
    machineOfflineGraceMs:
      options.machineOfflineGraceMs ?? DEFAULT_WATCHDOG_MACHINE_OFFLINE_GRACE_MS,
    stallTimeoutMs: options.stallTimeoutMs ?? DEFAULT_WATCHDOG_STALL_TIMEOUT_MS,
    permissionTimeoutMs: options.permissionTimeoutMs ?? DEFAULT_WATCHDOG_PERMISSION_TIMEOUT_MS,
    wakeCooldownMs: options.wakeCooldownMs ?? DEFAULT_WATCHDOG_WAKE_COOLDOWN_MS,
    maxWakesPerTurn: options.maxWakesPerTurn ?? DEFAULT_WATCHDOG_MAX_WAKES_PER_TURN,
    circuitBreakerThreshold:
      options.circuitBreakerThreshold ?? DEFAULT_WATCHDOG_CIRCUIT_BREAKER_THRESHOLD,
  };
}

function selectCoordinators(allMetas: readonly SessionMeta[], machineId: MachineId): SessionMeta[] {
  return allMetas.filter(
    (meta) =>
      isBotSession(meta) &&
      !isBotBackgroundContextSession(meta) &&
      !meta.isArchived &&
      !meta.collaborationStopped &&
      meta.machineId === machineId &&
      Boolean(meta.userId)
  );
}

function applyDownWindow(
  state: TrackedChildTurnState,
  field: 'deadSince' | 'offlineSince',
  isDown: boolean,
  now: number,
  graceMs: number,
  reason: BotWatchdogReason
): { readonly state: TrackedChildTurnState; readonly trigger: WatchdogTrigger | null } {
  const since = state[field];
  if (!isDown) {
    return {
      state: since === undefined ? state : { ...state, [field]: undefined, lastProgressAt: now },
      trigger: null,
    };
  }
  const nextSince = since ?? now;
  const duration = now - nextSince;
  return {
    state: since === undefined ? { ...state, [field]: nextSince } : state,
    trigger:
      duration >= graceMs && !state.firedReasons.has(reason)
        ? { reason, silentMs: duration }
        : null,
  };
}

const callPort = <A>(run: () => Promise<A> | A): Effect.Effect<A, unknown> =>
  Effect.tryPromise({
    try: async () => run(),
    catch: (error) => error,
  });

const callSyncPort = <A>(run: () => A): Effect.Effect<A, unknown> =>
  Effect.try({
    try: run,
    catch: (error) => error,
  });

/**
 * Scoped Effect kernel for coordinator child-turn liveness scanning.
 * Call `start` to fork the periodic `Schedule.spaced` scan fiber into the
 * owning scope; closing the scope interrupts periodic and in-flight scans and
 * clears tracked turn state.
 */
export const makeBotChildWatchdog = Effect.fnUntraced(function* (
  ports: BotChildWatchdogPorts,
  options: BotChildWatchdogOptions = {}
): Effect.fn.Return<BotChildWatchdogKernel, never, Scope.Scope> {
  const scope = yield* Scope.Scope;
  const config = resolveWatchdogConfig(options);
  const customNow = ports.now;
  const readNow: Effect.Effect<number, unknown> = customNow
    ? callSyncPort(() => customNow())
    : Clock.currentTimeMillis;

  const tracked = yield* Ref.make<ReadonlyMap<string, TrackedChildTurnState>>(new Map());
  const consecutiveFailuresByChild = yield* Ref.make<ReadonlyMap<SessionId, number>>(new Map());
  const scanGate = yield* Semaphore.make(1);
  const startedRef = yield* Ref.make(false);

  yield* Effect.addFinalizer(() =>
    Effect.all([Ref.set(tracked, new Map()), Ref.set(consecutiveFailuresByChild, new Map())], {
      discard: true,
    })
  );

  const setTracked = (key: string, state: TrackedChildTurnState) =>
    Ref.update(tracked, (map) => {
      const next = new Map(map);
      next.set(key, state);
      return next;
    });

  const deleteTracked = (key: string) =>
    Ref.update(tracked, (map) => {
      if (!map.has(key)) return map;
      const next = new Map(map);
      next.delete(key);
      return next;
    });

  const pruneTracked = (activeKeys: ReadonlySet<string>) =>
    Ref.update(tracked, (map) => {
      let next: Map<string, TrackedChildTurnState> | undefined;
      for (const key of map.keys()) {
        if (!activeKeys.has(key)) {
          next ??= new Map(map);
          next.delete(key);
        }
      }
      return next ?? map;
    });

  const evaluateChildTurn = Effect.fnUntraced(function* (
    coordinator: SessionMeta,
    child: SessionMeta,
    userTurnId: string,
    key: string
  ): Effect.fn.Return<void, unknown> {
    const now = yield* readNow;
    const existing = (yield* Ref.get(tracked)).get(key);
    let state: TrackedChildTurnState;
    if (existing) {
      state = existing;
    } else {
      state = {
        lastFingerprint: '',
        lastProgressAt: now,
        firedReasons: new Set(),
        wakeCount: 0,
      };
      yield* setTracked(key, state);
    }

    if (state.wakeCount >= config.maxWakesPerTurn) return;
    if (state.lastWakeAt !== undefined && now - state.lastWakeAt < config.wakeCooldownMs) {
      return;
    }

    let trigger: WatchdogTrigger | null = null;
    if (child.machineId === ports.machineId) {
      const isActive = yield* callSyncPort(() => ports.hasLocalActiveTurn(child.id));
      const next = applyDownWindow(
        state,
        'deadSince',
        !isActive,
        now,
        config.runtimeDeadGraceMs,
        'runtime_dead'
      );
      trigger = next.trigger;
      if (next.state !== state) {
        state = next.state;
        yield* setTracked(key, state);
      }
    } else if (child.machineId) {
      const remoteMachineId = child.machineId;
      const presence = yield* callPort(() => ports.readMachinePresence(remoteMachineId));
      const next = applyDownWindow(
        state,
        'offlineSince',
        presence === 'offline',
        now,
        config.machineOfflineGraceMs,
        'machine_offline'
      );
      trigger = next.trigger;
      if (next.state !== state) {
        state = next.state;
        yield* setTracked(key, state);
      }
    }

    const livenessDown = state.deadSince !== undefined || state.offlineSince !== undefined;
    const snapshot = yield* callPort(() =>
      ports.readChildTurnSnapshot(child.id, userTurnId, child)
    );
    if (snapshot?.finished) {
      yield* deleteTracked(key);
      yield* Ref.update(consecutiveFailuresByChild, (map) => {
        if (!map.has(child.id)) return map;
        const next = new Map(map);
        next.delete(child.id);
        return next;
      });
      return;
    }

    let lastActivitySummary: string | undefined;
    if (snapshot) {
      lastActivitySummary = snapshot.lastActivitySummary;
      if (state.lastFingerprint === '' || snapshot.fingerprint !== state.lastFingerprint) {
        state = { ...state, lastFingerprint: snapshot.fingerprint, lastProgressAt: now };
        yield* setTracked(key, state);
      } else if (!trigger && !livenessDown) {
        const elapsed = now - state.lastProgressAt;
        if (snapshot.awaitingPermission) {
          const ownerUserId = coordinator.userId;
          const ownerViewing = ownerUserId
            ? yield* callSyncPort(() => ports.isOwnerViewingSession(child.id, ownerUserId))
            : false;
          if (
            !ownerViewing &&
            elapsed >= config.permissionTimeoutMs &&
            !state.firedReasons.has('permission_timeout')
          ) {
            trigger = { reason: 'permission_timeout', silentMs: elapsed };
          }
        } else if (elapsed >= config.stallTimeoutMs && !state.firedReasons.has('stalled')) {
          const intentionallyWaiting = ports.hasIntentionalWait
            ? yield* callPort(() => ports.hasIntentionalWait!(child.id)).pipe(
                Effect.catch(() => Effect.succeed(false))
              )
            : false;
          if (intentionallyWaiting) {
            state = { ...state, lastProgressAt: now };
            yield* setTracked(key, state);
          } else {
            trigger = { reason: 'stalled', silentMs: elapsed };
          }
        }
      }
    }

    if (!trigger) return;

    const latestChildMeta = yield* callPort(() => ports.readSessionMeta(child.id));
    if (
      !latestChildMeta ||
      latestChildMeta.isArchived ||
      latestChildMeta.processingUserMsgId !== userTurnId
    ) {
      yield* deleteTracked(key);
      return;
    }

    const consecutiveFailures = yield* Ref.modify(consecutiveFailuresByChild, (map) => {
      const nextCount = (map.get(child.id) ?? 0) + 1;
      const next = new Map(map);
      next.set(child.id, nextCount);
      return [nextCount, next] as const;
    });
    const circuitBreakerTripped = consecutiveFailures >= config.circuitBreakerThreshold;

    const payload: BotWatchdogWakePayload = {
      childSessionId: child.id,
      ...(latestChildMeta.title?.trim() ? { childTitle: latestChildMeta.title.trim() } : {}),
      userTurnId,
      reason: trigger.reason,
      silentMs: trigger.silentMs,
      ...(latestChildMeta.machineId ? { machineId: latestChildMeta.machineId } : {}),
      ...(lastActivitySummary ? { lastActivitySummary } : {}),
      ...(circuitBreakerTripped ? { consecutiveFailures, circuitBreakerTripped: true } : {}),
    };
    const prompt = formatBotWatchdogWakePrompt(payload);

    yield* callPort(() => ports.dispatchWake({ coordinator, payload, prompt }));
    const firedReasons = new Set(state.firedReasons);
    firedReasons.add(trigger.reason);
    yield* setTracked(key, {
      ...state,
      firedReasons,
      wakeCount: state.wakeCount + 1,
      lastWakeAt: now,
    });
    ports.logger.debug(
      `[watchdog] Woke coordinator ${coordinator.id} for child ${child.id} (${trigger.reason}, silent=${Math.round(trigger.silentMs / 1000)}s)`
    );
  });

  const runScanOnce: Effect.Effect<void, unknown> = Effect.gen(function* () {
    const allMetas = yield* callPort(() => ports.listSessionMetas()).pipe(
      Effect.tapError((error) =>
        Effect.sync(() => {
          reportIfWasmFault(error);
        })
      )
    );
    const coordinators = selectCoordinators(allMetas, ports.machineId);
    if (coordinators.length === 0) {
      yield* Ref.set(tracked, new Map());
      return;
    }

    const activeKeys = new Set<string>();
    for (const coordinator of coordinators) {
      const contextResult = yield* Effect.result(
        callPort(() => ports.readCoordinatorWorkContext(coordinator))
      );
      if (Result.isFailure(contextResult)) {
        reportIfWasmFault(contextResult.failure);
        const current = yield* Ref.get(tracked);
        const prefix = `${coordinator.id}\0`;
        for (const trackedKey of current.keys()) {
          if (trackedKey.startsWith(prefix)) {
            activeKeys.add(trackedKey);
          }
        }
        ports.logger.warn(
          `[watchdog] Failed to read work items for coordinator ${coordinator.id}`,
          contextResult.failure
        );
        continue;
      }

      const { childScope } = contextResult.success;
      if (!childScope) continue;
      const workItems = normalizeBotWorkItemsMap(contextResult.success.workItems);
      const coordinatorBotId = readSessionBotId(coordinator);
      const activeChildren = allMetas.filter(
        (child) =>
          isChildSessionInBotScope(child, childScope) &&
          !child.isArchived &&
          Boolean(child.processingUserMsgId) &&
          isSessionOwnedByBotWorkItems(child, coordinator.id, workItems, coordinatorBotId)
      );

      for (const child of activeChildren) {
        const userTurnId = child.processingUserMsgId?.trim();
        if (!userTurnId) continue;
        const key = `${coordinator.id}\0${child.id}\0${userTurnId}`;
        activeKeys.add(key);
        yield* evaluateChildTurn(coordinator, child, userTurnId, key).pipe(
          Effect.catch((error) =>
            Effect.sync(() => {
              reportIfWasmFault(error);
              ports.logger.warn(
                `[watchdog] Failed to evaluate child ${child.id} for coordinator ${coordinator.id}`,
                error
              );
            })
          )
        );
      }
    }

    yield* pruneTracked(activeKeys);
  });

  const serializedScanOnce = scanGate.withPermit(runScanOnce);
  const scheduledLoop = serializedScanOnce.pipe(
    Effect.catch((error) =>
      Effect.sync(() => {
        reportIfWasmFault(error);
        ports.logger.warn('[watchdog] Coordinator child liveness scan failed', error);
      })
    ),
    Effect.repeat(Schedule.spaced(config.scanIntervalMs)),
    Effect.delay(config.scanIntervalMs),
    Effect.asVoid
  );

  const start: Effect.Effect<void> = Effect.uninterruptible(
    Effect.gen(function* () {
      if (scope.state._tag === 'Closed') return;
      const alreadyStarted = yield* Ref.modify(startedRef, (started) => [started, true]);
      if (alreadyStarted) return;
      yield* Scope.provide(
        Effect.forkScoped(scheduledLoop, { startImmediately: true, uninterruptible: false }),
        scope
      );
    })
  );

  const scanOnce: Effect.Effect<void, unknown> = Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      if (scope.state._tag === 'Closed') return yield* Effect.interrupt;
      const fiber = yield* Effect.forkIn(serializedScanOnce, scope, {
        startImmediately: true,
        uninterruptible: false,
      });
      return yield* restore(Fiber.join(fiber)).pipe(
        Effect.onInterrupt(() => Fiber.interrupt(fiber))
      );
    })
  );

  return { start, scanOnce };
});

/**
 * @deprecated Legacy Promise facade for `BotRuntimeService`. Remove once
 * `BotRuntimeService` and `MessageHandler` compose `makeBotChildWatchdog` directly.
 */
export class BotChildWatchdog {
  private scope: Scope.Closeable;
  private kernel: BotChildWatchdogKernel;
  private running = false;
  private stopped = false;
  private stopping: Promise<void> | undefined;

  constructor(
    private readonly ports: BotChildWatchdogPorts,
    private readonly options: BotChildWatchdogOptions = {}
  ) {
    const session = this.openSession();
    this.scope = session.scope;
    this.kernel = session.kernel;
  }

  private openSession(): { scope: Scope.Closeable; kernel: BotChildWatchdogKernel } {
    const scope = Effect.runSync(Scope.make());
    const kernel = Effect.runSync(
      Scope.provide(makeBotChildWatchdog(this.ports, this.options), scope)
    );
    return { scope, kernel };
  }

  start(): void {
    if (this.running) return;
    if (this.stopped) {
      const session = this.openSession();
      this.scope = session.scope;
      this.kernel = session.kernel;
      this.stopped = false;
      this.stopping = undefined;
    }
    this.running = true;
    Effect.runSync(this.kernel.start);
  }

  stop(): Promise<void> {
    this.running = false;
    this.stopped = true;
    this.stopping ??= Effect.runPromise(Scope.close(this.scope, Exit.void));
    return this.stopping;
  }

  scanOnce(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    return Effect.runPromiseExit(this.kernel.scanOnce).then((exit) => {
      if (Exit.isSuccess(exit) || Cause.hasInterruptsOnly(exit.cause)) return;
      throw Cause.squash(exit.cause);
    });
  }
}
