/**
 * L3 Native Effect v4 `AgentSessionRuntime` (`runtime/session-runtime.ts`).
 *
 * Owns session-scoped ACP connection state, reactive `SubscriptionRef<SessionActivitySnapshot>`,
 * pure `AcpEntityStore` transitions, raw in-flight execution tracking, `Clock`-driven
 * operation deadlines / periodic warnings / transport retries, and ordered unblock-before-join
 * shutdown.
 *
 * Boundary invariants:
 * - Zero imports from `@agentclientprotocol/sdk*` or `acp-extension-core`.
 * - Zero `Effect.run*`, `ManagedRuntime.run*`, `new Promise`, `setTimeout`, or `setInterval`.
 */

import {
  INITIAL_SESSION_ACTIVITY_SNAPSHOT,
  acknowledgePromptMessageId,
  applyDomainEvent,
  areActivitySnapshotsEqual,
  createAcpEntityStore,
  resetSessionForReplay,
  type AcpEntityStore,
  type AgentDomainEvent,
  type AgentWireSessionId,
  type DomainAvailableCommand,
  type DomainConfigOption,
  type EntityStoreStep,
  type SessionActivitySnapshot,
  type SessionScope,
  type SubmissionOutcome,
} from '@lody/shared/agent-domain';
import {
  Clock,
  Context,
  Data,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  Ref,
  Schedule,
  Stream,
  SubscriptionRef,
} from 'effect';

/** Tagged timeout error raised when a bounded ACP operation exceeds its `Clock` deadline. */
export class AgentOperationTimeoutError extends Data.TaggedError('AgentOperationTimeoutError')<{
  readonly operationName: string;
  readonly timeoutMs: number;
  readonly sessionId: string;
}> {}

/** Tagged error raised when an operation is attempted after runtime shutdown began. */
export class AgentRuntimeClosedError extends Data.TaggedError('AgentRuntimeClosedError')<{
  readonly sessionId: string;
  readonly operationName: string;
}> {}

/** Tagged error wrapping non-timeout wire failures. */
export class AgentWireOperationError extends Data.TaggedError('AgentWireOperationError')<{
  readonly operationName: string;
  readonly cause: unknown;
}> {}

/** Tagged error raised when the agent provably rejects a prompt before inserting it into the turn. */
export class AgentPromptRejectedBeforeInsertError extends Data.TaggedError(
  'AgentPromptRejectedBeforeInsertError'
)<{
  readonly sessionId: string;
  readonly code: number;
  readonly reason: string;
  readonly isAuthRequired: boolean;
}> {}

/** Tagged error raised when a prompt submission fails with ambiguous transport state. */
export class AgentPromptTransportAmbiguousError extends Data.TaggedError(
  'AgentPromptTransportAmbiguousError'
)<{
  readonly sessionId: string;
  readonly message: string;
  readonly cause?: unknown;
}> {}

/** Diagnostic sink injected into `AgentSessionRuntime` so workflow tests stay silent or observable. */
export interface AgentRuntimeDiagnostics {
  debug(message: string): void;
  warn(message: string): void;
  onTransportFailureFinal?(operationName: string, error: unknown): void;
}

/** Detect transient stdio/process write-readiness transport errors eligible for bounded retry. */
export const isTransientAgentTransportError = (err: unknown): boolean => {
  if (!(err instanceof Error)) return false;
  const msg = err.message?.toLowerCase() ?? '';
  return (
    msg.includes('not ready for writing') ||
    msg.includes('transport') ||
    (msg.includes('process') && msg.includes('not ready'))
  );
};

/**
 * Execute an effectful operation with a `Clock`-driven deadline and periodic slow-operation
 * diagnostic logs. Uses `Fiber.await` + `Effect.raceFirst` against `Effect.sleep` so the
 * waiter respects `TestClock` and works deterministically.
 */
export const withBoundedAgentOperation = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  options: {
    readonly sessionId: string;
    readonly operationName: string;
    readonly timeoutMs: number;
    readonly warningIntervalMs?: number;
    readonly diagnostics?: AgentRuntimeDiagnostics;
  }
): Effect.Effect<A, E | AgentOperationTimeoutError, R> =>
  Effect.gen(function* () {
    const timeoutMs = Math.max(0, options.timeoutMs);
    const warningMs = Math.max(1, options.warningIntervalMs ?? 10_000);
    const startMs = yield* Clock.currentTimeMillis;

    const warningFiber = options.diagnostics
      ? yield* Effect.gen(function* () {
          const nowMs = yield* Clock.currentTimeMillis;
          const elapsedMs = Math.max(0, nowMs - startMs);
          const remainingMs = timeoutMs - elapsedMs;
          options.diagnostics?.debug(
            `[${options.sessionId}] Operation "${options.operationName}" is still pending after ${Math.round(
              elapsedMs / 1000
            )}s (timeout in ${Math.round(remainingMs / 1000)}s)`
          );
        }).pipe(
          Effect.repeat(Schedule.spaced(Duration.millis(warningMs))),
          Effect.delay(Duration.millis(warningMs)),
          Effect.forkScoped
        )
      : undefined;

    const workFiber = yield* Effect.forkScoped(effect);
    const raceOutcome = yield* Effect.raceFirst(
      Fiber.await(workFiber).pipe(Effect.map((exit) => ({ kind: 'done' as const, exit }))),
      Effect.sleep(Duration.millis(timeoutMs)).pipe(Effect.as({ kind: 'timeout' as const }))
    );

    if (warningFiber) {
      yield* Fiber.interrupt(warningFiber);
    }

    if (raceOutcome.kind === 'timeout') {
      yield* Effect.forkChild(Fiber.interrupt(workFiber));
      return yield* new AgentOperationTimeoutError({
        operationName: options.operationName,
        timeoutMs,
        sessionId: options.sessionId,
      });
    }

    if (Exit.isSuccess(raceOutcome.exit)) {
      return raceOutcome.exit.value;
    }
    return yield* Effect.failCause(raceOutcome.exit.cause);
  }).pipe(Effect.scoped);

/**
 * Execute an effectful transport call with linear `Clock` backoff (`100ms * attempt`) on
 * transient transport errors. Non-transient errors fail immediately; exhausting retries
 * degrades to `undefined` after reporting through `diagnostics`.
 */
export const withAgentTransportRetry = <A, R>(
  effect: Effect.Effect<A, unknown, R>,
  options: {
    readonly sessionId: string;
    readonly operationName: string;
    readonly maxRetries?: number;
    readonly baseDelayMs?: number;
    readonly diagnostics?: AgentRuntimeDiagnostics;
  }
): Effect.Effect<A | undefined, unknown, R> =>
  Effect.gen(function* () {
    const maxRetries = Math.max(0, options.maxRetries ?? 2);
    const baseDelayMs = Math.max(1, options.baseDelayMs ?? 100);

    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      const exit = yield* Effect.exit(effect);
      if (Exit.isSuccess(exit)) {
        return exit.value;
      }
      const failure = Exit.findErrorOption(exit);
      const err = failure._tag === 'Some' ? failure.value : exit.cause;
      const isTransient = isTransientAgentTransportError(err);
      if (!isTransient) {
        return yield* Effect.failCause(exit.cause);
      }
      if (attempt < maxRetries) {
        const delayMs = baseDelayMs * (attempt + 1);
        options.diagnostics?.debug(
          `[${options.sessionId}] ${options.operationName} failed with transport error (attempt ${
            attempt + 1
          }/${maxRetries + 1}), retrying in ${delayMs}ms...`
        );
        yield* Effect.sleep(Duration.millis(delayMs));
        continue;
      }
      const msg = err instanceof Error ? err.message : String(err);
      options.diagnostics?.debug(
        `[${options.sessionId}] ${options.operationName} failed after ${
          attempt + 1
        } attempt(s) with transport error: ${msg}`
      );
      options.diagnostics?.onTransportFailureFinal?.(options.operationName, err);
      return undefined;
    }
    return undefined;
  });

/** Shutdown hooks supplied by the active wire connection for unblock-before-join teardown. */
export interface RuntimeShutdownHooks {
  readonly drainBudgetMs?: number;
  readonly closeProtocolSession?: () => Effect.Effect<void, unknown>;
  readonly closeWireTransport?: () => Effect.Effect<void>;
}

/** Public Effect v4 interface of `AgentSessionRuntime`. */
export interface AgentSessionRuntimeApi {
  readonly lodySessionId: string;
  readonly activityRef: SubscriptionRef.SubscriptionRef<SessionActivitySnapshot>;
  readonly activityChanges: Stream.Stream<SessionActivitySnapshot>;

  getStore: Effect.Effect<AcpEntityStore>;
  getActiveWireSessionId: Effect.Effect<AgentWireSessionId | null>;
  resetSessionStartup: Effect.Effect<void>;
  setActiveWireSession: (
    wireSessionId: AgentWireSessionId,
    cwd?: string | null,
    resetReplay?: boolean
  ) => Effect.Effect<void>;

  ingestEvent: (event: AgentDomainEvent) => Effect.Effect<EntityStoreStep>;
  acknowledgePromptEcho: (scope: SessionScope, messageId: string) => Effect.Effect<EntityStoreStep>;

  submitForegroundTurn: (args: {
    readonly scope: SessionScope;
    readonly submitEffect: Effect.Effect<SubmissionOutcome, unknown>;
    readonly onOutcome?: (outcome: SubmissionOutcome) => Effect.Effect<void>;
  }) => Effect.Effect<
    SessionActivitySnapshot,
    | AgentRuntimeClosedError
    | AgentPromptRejectedBeforeInsertError
    | AgentPromptTransportAmbiguousError
    | unknown
  >;
  abortActiveTurns: (cause: unknown) => Effect.Effect<void>;

  getAvailableCommands: Effect.Effect<readonly DomainAvailableCommand[] | undefined>;
  waitForAvailableCommands: (
    timeoutMs: number
  ) => Effect.Effect<readonly DomainAvailableCommand[] | undefined>;

  getConfigOptions: Effect.Effect<readonly DomainConfigOption[]>;

  trackRawExecution: <A, E, R>(
    effect: Effect.Effect<A, E, R>
  ) => Effect.Effect<A, E | AgentRuntimeClosedError, R>;
  hasPendingExecutions: Effect.Effect<boolean>;
  awaitPendingExecutions: Effect.Effect<void>;

  shutdown: (hooks?: RuntimeShutdownHooks) => Effect.Effect<void>;
  isClosed: Effect.Effect<boolean>;
}

/** Effect Service tag for `AgentSessionRuntime`. */
export class AgentSessionRuntime extends Context.Service<
  AgentSessionRuntime,
  AgentSessionRuntimeApi
>()('lody/cli/agent/runtime/AgentSessionRuntime') {
  static readonly make = Effect.fnUntraced(function* (options: {
    readonly lodySessionId: string;
    readonly diagnostics?: AgentRuntimeDiagnostics;
  }) {
    const activityRef = yield* SubscriptionRef.make<SessionActivitySnapshot>(
      INITIAL_SESSION_ACTIVITY_SNAPSHOT
    );
    const storeRef = yield* Ref.make<AcpEntityStore>(createAcpEntityStore());
    const activeWireSessionRef = yield* Ref.make<AgentWireSessionId | null>(null);
    const commandsObservedRef = yield* Ref.make<readonly DomainAvailableCommand[] | undefined>(
      undefined
    );
    const commandWaitersRef = yield* Ref.make<
      ReadonlySet<Deferred.Deferred<readonly DomainAvailableCommand[]>>
    >(new Set());
    const turnWaitersRef = yield* Ref.make<
      ReadonlySet<{
        readonly sessionId: AgentWireSessionId;
        readonly deferred: Deferred.Deferred<SessionActivitySnapshot, unknown>;
      }>
    >(new Set());
    const pendingRawTokensRef = yield* Ref.make<ReadonlySet<Deferred.Deferred<void>>>(new Set());
    const closedRef = yield* Ref.make<boolean>(false);
    const shutdownReceiptRef = yield* Ref.make<Deferred.Deferred<void> | null>(null);

    const abortActiveTurns = Effect.fnUntraced(function* (cause: unknown) {
      const waiters = yield* Ref.getAndSet(turnWaitersRef, new Set());
      for (const waiter of waiters) {
        yield* Deferred.fail(waiter.deferred, cause);
      }
    });

    const resetActivityIfChanged = Effect.gen(function* () {
      if (!areActivitySnapshotsEqual(activityRef.value, INITIAL_SESSION_ACTIVITY_SNAPSHOT)) {
        yield* SubscriptionRef.set(activityRef, INITIAL_SESSION_ACTIVITY_SNAPSHOT);
      }
    });

    const resetSessionStartup = Effect.gen(function* () {
      yield* abortActiveTurns(new Error('ACP session startup reset'));
      yield* Ref.set(activeWireSessionRef, null);
      yield* Ref.set(commandsObservedRef, undefined);
      yield* resetActivityIfChanged;
      yield* Ref.set(storeRef, createAcpEntityStore());
    });

    const setActiveWireSession = Effect.fnUntraced(function* (
      wireSessionId: AgentWireSessionId,
      cwd?: string | null,
      resetReplay = false
    ) {
      const previousWireId = yield* Ref.getAndSet(activeWireSessionRef, wireSessionId);
      const currentStore = yield* Ref.get(storeRef);
      const existingPartition = currentStore.partitions.get(wireSessionId);

      if (resetReplay || (!existingPartition && previousWireId !== wireSessionId)) {
        yield* Ref.set(commandsObservedRef, undefined);
        yield* resetActivityIfChanged;
      }

      if (resetReplay) {
        yield* Ref.set(
          storeRef,
          existingPartition
            ? resetSessionForReplay(currentStore, wireSessionId)
            : createAcpEntityStore({ rootSessionId: wireSessionId, cwd: cwd ?? null })
        );
        return;
      }

      if (existingPartition) {
        if (
          currentStore.rootSessionId !== wireSessionId ||
          (cwd != null && existingPartition.cwd !== cwd)
        ) {
          const nextPartitions = new Map(currentStore.partitions);
          if (cwd != null && existingPartition.cwd !== cwd) {
            nextPartitions.set(wireSessionId, { ...existingPartition, cwd });
          }
          yield* Ref.set(storeRef, {
            ...currentStore,
            rootSessionId: wireSessionId,
            partitions: nextPartitions,
          });
        }
        return;
      }

      yield* Ref.set(
        storeRef,
        createAcpEntityStore({ rootSessionId: wireSessionId, cwd: cwd ?? null })
      );
    });

    const ingestEvent = Effect.fnUntraced(function* (event: AgentDomainEvent) {
      const currentStore = yield* Ref.get(storeRef);
      const step = applyDomainEvent(currentStore, event);
      yield* Ref.set(storeRef, step.store);

      const activeWireId = yield* Ref.get(activeWireSessionRef);
      if (
        event.kind === 'activity_changed' &&
        event.scope.parentSessionId === null &&
        (activeWireId === null || event.scope.sessionId === activeWireId)
      ) {
        const prev = activityRef.value;
        if (!areActivitySnapshotsEqual(prev, event.snapshot)) {
          yield* SubscriptionRef.set(activityRef, event.snapshot);
        }
        if (event.snapshot.state === 'idle') {
          const currentWaiters = yield* Ref.get(turnWaitersRef);
          const matching: Array<{
            readonly sessionId: AgentWireSessionId;
            readonly deferred: Deferred.Deferred<SessionActivitySnapshot, unknown>;
          }> = [];
          const remaining = new Set<(typeof matching)[number]>();
          for (const waiter of currentWaiters) {
            if (waiter.sessionId === event.scope.sessionId) {
              matching.push(waiter);
            } else {
              remaining.add(waiter);
            }
          }
          if (matching.length > 0) {
            yield* Ref.set(turnWaitersRef, remaining);
            for (const waiter of matching) {
              yield* Deferred.succeed(waiter.deferred, event.snapshot);
            }
          }
        }
      }

      if (
        event.kind === 'commands_updated' &&
        event.scope.parentSessionId === null &&
        (activeWireId === null || event.scope.sessionId === activeWireId)
      ) {
        yield* Ref.set(commandsObservedRef, event.commands);
        const waiters = yield* Ref.getAndSet(commandWaitersRef, new Set());
        for (const waiter of waiters) {
          yield* Deferred.succeed(waiter, event.commands);
        }
      }

      return step;
    });

    const acknowledgePromptEcho = Effect.fnUntraced(function* (
      scope: SessionScope,
      messageId: string
    ) {
      const currentStore = yield* Ref.get(storeRef);
      const step = acknowledgePromptMessageId(currentStore, scope, messageId);
      yield* Ref.set(storeRef, step.store);
      return step;
    });

    const submitForegroundTurn = Effect.fnUntraced(function* (args: {
      readonly scope: SessionScope;
      readonly submitEffect: Effect.Effect<SubmissionOutcome, unknown>;
      readonly onOutcome?: (outcome: SubmissionOutcome) => Effect.Effect<void>;
    }) {
      const deferred = yield* Deferred.make<SessionActivitySnapshot, unknown>();
      const waiter = { sessionId: args.scope.sessionId, deferred };
      yield* Ref.update(turnWaitersRef, (set) => {
        const next = new Set(set);
        next.add(waiter);
        return next;
      });

      return yield* Effect.gen(function* () {
        const outcome = yield* trackRawExecution(args.submitEffect);
        if (args.onOutcome) {
          yield* args.onOutcome(outcome);
        }
        if (outcome.status === 'rejected_before_insert') {
          return yield* new AgentPromptRejectedBeforeInsertError({
            sessionId: args.scope.sessionId,
            code: outcome.code,
            reason: outcome.reason,
            isAuthRequired: outcome.isAuthRequired ?? false,
          });
        }
        if (outcome.status === 'transport_ambiguous') {
          return yield* new AgentPromptTransportAmbiguousError({
            sessionId: args.scope.sessionId,
            message: outcome.message,
            cause: outcome.cause,
          });
        }
        if (outcome.messageId) {
          yield* acknowledgePromptEcho(args.scope, outcome.messageId);
        }
        return yield* Deferred.await(deferred);
      }).pipe(
        Effect.ensuring(
          Ref.update(turnWaitersRef, (set) => {
            if (!set.has(waiter)) return set;
            const next = new Set(set);
            next.delete(waiter);
            return next;
          })
        )
      );
    });

    const waitForAvailableCommands = Effect.fnUntraced(function* (timeoutMs: number) {
      const existing = yield* Ref.get(commandsObservedRef);
      if (existing !== undefined) return existing;

      const waiter = yield* Deferred.make<readonly DomainAvailableCommand[]>();
      yield* Ref.update(commandWaitersRef, (set) => {
        const next = new Set(set);
        next.add(waiter);
        return next;
      });

      const recheck = yield* Ref.get(commandsObservedRef);
      if (recheck !== undefined) {
        yield* Ref.update(commandWaitersRef, (set) => {
          const next = new Set(set);
          next.delete(waiter);
          return next;
        });
        return recheck;
      }

      const raced = yield* Effect.raceFirst(
        Deferred.await(waiter).pipe(Effect.map((cmds) => cmds)),
        Effect.sleep(Duration.millis(Math.max(0, timeoutMs))).pipe(Effect.as(undefined))
      ).pipe(
        Effect.ensuring(
          Ref.update(commandWaitersRef, (set) => {
            if (!set.has(waiter)) return set;
            const next = new Set(set);
            next.delete(waiter);
            return next;
          })
        )
      );

      return raced ?? (yield* Ref.get(commandsObservedRef));
    });

    const getConfigOptions = Effect.gen(function* () {
      const store = yield* Ref.get(storeRef);
      const activeId = yield* Ref.get(activeWireSessionRef);
      const rootId = activeId ?? store.rootSessionId;
      if (!rootId) return [];
      return store.partitions.get(rootId)?.configOptions ?? [];
    });

    const awaitPendingExecutions = Effect.gen(function* () {
      const tokens = yield* Ref.get(pendingRawTokensRef);
      for (const token of tokens) {
        yield* Deferred.await(token);
      }
    });

    const trackRawExecution = <A, E, R>(
      effect: Effect.Effect<A, E, R>
    ): Effect.Effect<A, E | AgentRuntimeClosedError, R> =>
      Effect.gen(function* () {
        const isClosed = yield* Ref.get(closedRef);
        if (isClosed) {
          return yield* new AgentRuntimeClosedError({
            sessionId: options.lodySessionId,
            operationName: 'trackRawExecution',
          });
        }
        const token = yield* Deferred.make<void>();
        yield* Ref.update(pendingRawTokensRef, (set) => {
          const next = new Set(set);
          next.add(token);
          return next;
        });
        return yield* effect.pipe(
          Effect.ensuring(
            Effect.gen(function* () {
              yield* Ref.update(pendingRawTokensRef, (set) => {
                const next = new Set(set);
                next.delete(token);
                return next;
              });
              yield* Deferred.succeed(token, undefined);
            })
          )
        );
      });

    /**
     * Memoized, uninterruptible-safe shutdown following the v4 unblock-before-join order:
     * 1. First caller claims `shutdownReceipt`; concurrent callers await the same receipt.
     * 2. Seal admission (`closedRef = true`).
     * 3. Wait up to `drainBudgetMs` (default 5s) for active raw executions via `Effect.raceFirst`
     *    against `Effect.sleep` (safe inside uninterruptible finalizers).
     * 4. Run optional bounded protocol `session/close` or `session/delete`.
     * 5. Close wire transport to reject any hung SDK requests before final join.
     * 6. Join remaining raw execution tokens within a bounded safety window.
     */
    const shutdown = Effect.fnUntraced(function* (hooks?: RuntimeShutdownHooks) {
      const candidateReceipt = yield* Deferred.make<void>();
      const claimed = yield* Ref.modify(shutdownReceiptRef, (existing) =>
        existing !== null ? ([existing, existing] as const) : ([null, candidateReceipt] as const)
      );
      if (claimed !== null) {
        return yield* Deferred.await(claimed);
      }

      yield* Effect.uninterruptible(
        Effect.gen(function* () {
          yield* Ref.set(closedRef, true);
          const drainBudgetMs = Math.max(0, hooks?.drainBudgetMs ?? 5_000);

          const hasPending = (yield* Ref.get(pendingRawTokensRef)).size > 0;
          if (hasPending && drainBudgetMs > 0) {
            yield* Effect.raceFirst(
              awaitPendingExecutions,
              Effect.sleep(Duration.millis(drainBudgetMs))
            );
          }

          if (hooks?.closeProtocolSession) {
            yield* hooks.closeProtocolSession().pipe(Effect.ignore);
          }

          if (hooks?.closeWireTransport) {
            yield* hooks.closeWireTransport().pipe(Effect.ignore);
          }

          yield* abortActiveTurns(
            new AgentRuntimeClosedError({
              sessionId: options.lodySessionId,
              operationName: 'shutdown',
            })
          );

          const stillPending = (yield* Ref.get(pendingRawTokensRef)).size > 0;
          if (stillPending) {
            yield* Effect.raceFirst(awaitPendingExecutions, Effect.sleep(Duration.millis(1_000)));
          }

          yield* Deferred.succeed(candidateReceipt, undefined);
        })
      );
    });

    return AgentSessionRuntime.of({
      lodySessionId: options.lodySessionId,
      activityRef,
      activityChanges: SubscriptionRef.changes(activityRef),
      getStore: Ref.get(storeRef),
      getActiveWireSessionId: Ref.get(activeWireSessionRef),
      resetSessionStartup,
      setActiveWireSession,
      ingestEvent,
      acknowledgePromptEcho,
      submitForegroundTurn,
      abortActiveTurns,
      getAvailableCommands: Ref.get(commandsObservedRef),
      waitForAvailableCommands,
      getConfigOptions,
      trackRawExecution,
      hasPendingExecutions: Ref.get(pendingRawTokensRef).pipe(Effect.map((s) => s.size > 0)),
      awaitPendingExecutions,
      shutdown,
      isClosed: Ref.get(closedRef),
    });
  });

  static readonly layer = (options: {
    readonly lodySessionId: string;
    readonly diagnostics?: AgentRuntimeDiagnostics;
  }) =>
    Layer.effect(
      AgentSessionRuntime,
      Effect.acquireRelease(AgentSessionRuntime.make(options), (rt) => rt.shutdown())
    );
}
