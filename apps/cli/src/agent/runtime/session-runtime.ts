/**
 * L3 Native Effect v4 `AgentSessionRuntime` (`runtime/session-runtime.ts`).
 *
 * Owns session-scoped ACP connection state, reactive `SubscriptionRef<SessionActivitySnapshot>`,
 * pure `AcpEntityStore` transitions, atomic `Open -> Closing -> Closed` raw execution tracking,
 * single-active-turn foreground submission coordination, `Clock`-driven operation deadlines /
 * periodic warnings / transport retries, and ordered unblock-before-join shutdown.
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

/** Tagged error raised when a second foreground turn starts while another is active. */
export class AgentTurnAlreadyActiveError extends Data.TaggedError('AgentTurnAlreadyActiveError')<{
  readonly sessionId: string;
}> {}

/** Tagged error raised when an active foreground turn is aborted (peer close, reset, or shutdown). */
export class AgentTurnAbortedError extends Data.TaggedError('AgentTurnAbortedError')<{
  readonly sessionId: string;
  readonly cause: unknown;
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

/** Closed typed failure union for `AgentSessionRuntime.submitForegroundTurn`. */
export type ForegroundTurnError =
  | AgentRuntimeClosedError
  | AgentTurnAlreadyActiveError
  | AgentPromptRejectedBeforeInsertError
  | AgentPromptTransportAmbiguousError
  | AgentTurnAbortedError
  | AgentWireOperationError;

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
      if (!isTransientAgentTransportError(err)) {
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

/** Atomic lifecycle state sealing raw execution admission and memoizing shutdown in one `Ref`. */
type RuntimeLifecycleState =
  | { readonly _tag: 'Open'; readonly pending: ReadonlySet<Deferred.Deferred<void>> }
  | {
      readonly _tag: 'Closing';
      readonly receipt: Deferred.Deferred<void>;
      readonly pending: ReadonlySet<Deferred.Deferred<void>>;
    }
  | { readonly _tag: 'Closed'; readonly receipt: Deferred.Deferred<void> };

/** Single-active-turn foreground submission state machine. */
type ForegroundTurnState =
  | { readonly _tag: 'Idle' }
  | {
      readonly _tag: 'Active';
      readonly turnId: symbol;
      readonly sessionId: AgentWireSessionId;
      readonly deferred: Deferred.Deferred<SessionActivitySnapshot, ForegroundTurnError>;
    };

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

  ingestEvent: (event: AgentDomainEvent) => Effect.Effect<AcpEntityStore>;
  acknowledgePromptEcho: (scope: SessionScope, messageId: string) => Effect.Effect<AcpEntityStore>;

  submitForegroundTurn: (args: {
    readonly scope: SessionScope;
    readonly submitEffect: Effect.Effect<SubmissionOutcome, AgentWireOperationError>;
    readonly onOutcome?: (outcome: SubmissionOutcome) => Effect.Effect<void>;
  }) => Effect.Effect<SessionActivitySnapshot, ForegroundTurnError>;
  abortActiveTurns: (cause: unknown) => Effect.Effect<void>;

  getAvailableCommands: Effect.Effect<readonly DomainAvailableCommand[] | undefined>;
  waitForAvailableCommands: (
    timeoutMs: number
  ) => Effect.Effect<readonly DomainAvailableCommand[] | undefined>;

  trackRawExecution: <A, E, R>(
    effect: Effect.Effect<A, E, R>
  ) => Effect.Effect<A, E | AgentRuntimeClosedError, R>;
  hasPendingExecutions: Effect.Effect<boolean>;
  awaitPendingExecutions: Effect.Effect<void>;

  shutdown: (hooks?: RuntimeShutdownHooks) => Effect.Effect<void>;
  isClosed: Effect.Effect<boolean>;
}

const getPendingTokens = (state: RuntimeLifecycleState): ReadonlySet<Deferred.Deferred<void>> =>
  state._tag === 'Closed' ? new Set() : state.pending;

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
    const foregroundTurnRef = yield* Ref.make<ForegroundTurnState>({ _tag: 'Idle' });
    const lifecycleRef = yield* Ref.make<RuntimeLifecycleState>({
      _tag: 'Open',
      pending: new Set(),
    });

    const abortActiveTurns = Effect.fnUntraced(function* (cause: unknown) {
      const previous = yield* Ref.getAndSet(foregroundTurnRef, { _tag: 'Idle' });
      if (previous._tag === 'Active') {
        const failure: ForegroundTurnError =
          cause instanceof AgentRuntimeClosedError
            ? cause
            : new AgentTurnAbortedError({
                sessionId: previous.sessionId,
                cause,
              });
        yield* Deferred.fail(previous.deferred, failure);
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
      const nextStore = applyDomainEvent(currentStore, event);
      yield* Ref.set(storeRef, nextStore);

      const activeWireId = yield* Ref.get(activeWireSessionRef);
      if (
        event.kind === 'activity_changed' &&
        event.scope.kind === 'root' &&
        (activeWireId === null || event.scope.sessionId === activeWireId)
      ) {
        const prev = activityRef.value;
        if (!areActivitySnapshotsEqual(prev, event.snapshot)) {
          yield* SubscriptionRef.set(activityRef, event.snapshot);
        }
        if (event.snapshot.state === 'idle') {
          const settled = yield* Ref.modify(foregroundTurnRef, (state) =>
            state._tag === 'Active' && state.sessionId === event.scope.sessionId
              ? ([state.deferred, { _tag: 'Idle' as const }] as const)
              : ([null, state] as const)
          );
          if (settled !== null) {
            yield* Deferred.succeed(settled, event.snapshot);
          }
        }
      }

      if (
        event.kind === 'commands_updated' &&
        event.scope.kind === 'root' &&
        (activeWireId === null || event.scope.sessionId === activeWireId)
      ) {
        yield* Ref.set(commandsObservedRef, event.commands);
        const waiters = yield* Ref.getAndSet(commandWaitersRef, new Set());
        for (const waiter of waiters) {
          yield* Deferred.succeed(waiter, event.commands);
        }
      }

      return nextStore;
    });

    const acknowledgePromptEcho = Effect.fnUntraced(function* (
      scope: SessionScope,
      messageId: string
    ) {
      const currentStore = yield* Ref.get(storeRef);
      const nextStore = acknowledgePromptMessageId(currentStore, scope, messageId);
      yield* Ref.set(storeRef, nextStore);
      return nextStore;
    });

    const awaitPendingExecutions = Effect.gen(function* () {
      const state = yield* Ref.get(lifecycleRef);
      for (const token of getPendingTokens(state)) {
        yield* Deferred.await(token);
      }
    });

    const trackRawExecution = <A, E, R>(
      effect: Effect.Effect<A, E, R>
    ): Effect.Effect<A, E | AgentRuntimeClosedError, R> =>
      Effect.gen(function* () {
        const token = yield* Deferred.make<void>();
        const admitted = yield* Ref.modify(lifecycleRef, (state) => {
          if (state._tag !== 'Open') {
            return [false, state] as const;
          }
          const nextPending = new Set(state.pending);
          nextPending.add(token);
          return [true, { _tag: 'Open' as const, pending: nextPending }] as const;
        });

        if (!admitted) {
          return yield* new AgentRuntimeClosedError({
            sessionId: options.lodySessionId,
            operationName: 'trackRawExecution',
          });
        }

        return yield* effect.pipe(
          Effect.ensuring(
            Effect.gen(function* () {
              yield* Ref.update(lifecycleRef, (state) => {
                if (state._tag === 'Closed' || !state.pending.has(token)) return state;
                const nextPending = new Set(state.pending);
                nextPending.delete(token);
                return { ...state, pending: nextPending };
              });
              yield* Deferred.succeed(token, undefined);
            })
          )
        );
      });

    const submitForegroundTurn = Effect.fnUntraced(function* (args: {
      readonly scope: SessionScope;
      readonly submitEffect: Effect.Effect<SubmissionOutcome, AgentWireOperationError>;
      readonly onOutcome?: (outcome: SubmissionOutcome) => Effect.Effect<void>;
    }): Effect.fn.Return<SessionActivitySnapshot, ForegroundTurnError> {
      const turnId = Symbol('foreground-turn');
      const deferred = yield* Deferred.make<SessionActivitySnapshot, ForegroundTurnError>();
      const claimed = yield* Ref.modify(foregroundTurnRef, (state) =>
        state._tag === 'Idle'
          ? ([
              true,
              {
                _tag: 'Active' as const,
                turnId,
                sessionId: args.scope.sessionId,
                deferred,
              },
            ] as const)
          : ([false, state] as const)
      );
      if (!claimed) {
        return yield* new AgentTurnAlreadyActiveError({ sessionId: args.scope.sessionId });
      }

      return yield* trackRawExecution(
        Effect.gen(function* () {
          const outcome = yield* args.submitEffect;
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
        })
      ).pipe(
        Effect.ensuring(
          Ref.update(foregroundTurnRef, (state): ForegroundTurnState =>
            state._tag === 'Active' && state.turnId === turnId ? { _tag: 'Idle' } : state
          )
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
        Deferred.await(waiter),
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

    /**
     * Memoized, uninterruptible-safe shutdown following the v4 unblock-before-join order:
     * 1. Atomically transition `Open -> Closing` in `lifecycleRef`, sealing new admissions
     *    and returning the shared receipt to any concurrent `shutdown` callers.
     * 2. Wait up to `drainBudgetMs` (default 5s) for active raw executions via `Effect.raceFirst`.
     * 3. Run optional bounded protocol `session/close` or `session/delete`.
     * 4. Close wire transport to unblock wedged SDK requests before final join.
     * 5. Abort any active foreground turn waiter, join remaining tokens (1s bound), seal `Closed`.
     */
    const shutdown = Effect.fnUntraced(function* (hooks?: RuntimeShutdownHooks) {
      const candidateReceipt = yield* Deferred.make<void>();
      const existingReceipt = yield* Ref.modify(lifecycleRef, (state) =>
        state._tag === 'Open'
          ? ([
              null,
              {
                _tag: 'Closing' as const,
                receipt: candidateReceipt,
                pending: state.pending,
              },
            ] as const)
          : ([state.receipt, state] as const)
      );
      if (existingReceipt !== null) {
        return yield* Deferred.await(existingReceipt);
      }

      yield* Effect.uninterruptible(
        Effect.gen(function* () {
          const drainBudgetMs = Math.max(0, hooks?.drainBudgetMs ?? 5_000);

          const hasPending = getPendingTokens(yield* Ref.get(lifecycleRef)).size > 0;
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

          const stillPending = getPendingTokens(yield* Ref.get(lifecycleRef)).size > 0;
          if (stillPending) {
            yield* Effect.raceFirst(awaitPendingExecutions, Effect.sleep(Duration.millis(1_000)));
          }

          yield* Ref.set(lifecycleRef, { _tag: 'Closed', receipt: candidateReceipt });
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
      trackRawExecution,
      hasPendingExecutions: Ref.get(lifecycleRef).pipe(
        Effect.map((state) => getPendingTokens(state).size > 0)
      ),
      awaitPendingExecutions,
      shutdown,
      isClosed: Ref.get(lifecycleRef).pipe(Effect.map((state) => state._tag !== 'Open')),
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
