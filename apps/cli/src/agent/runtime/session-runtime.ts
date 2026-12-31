/**
 * L3 Native Effect v4 `AgentSessionRuntime` (`runtime/session-runtime.ts`).
 *
 * Owns session-scoped ACP connection state, reactive `SubscriptionRef<SessionActivitySnapshot>`,
 * pure `AcpEntityStore` entity/cursor/echo/subagent transitions, atomic `Open -> Closing -> Closed`
 * raw execution tracking, single-active-turn foreground submission coordination, steer-application
 * barrier ownership, `Clock`-driven operation deadlines / periodic warnings / `Schedule` transport
 * retries, and bounded unblock-before-join shutdown.
 *
 * Boundary invariants:
 * - Zero imports from `@agentclientprotocol/sdk*` or `acp-extension-core`.
 * - Zero `Effect.run*`, `ManagedRuntime.run*`, `new Promise`, `setTimeout`, or `setInterval`.
 */

import {
  INITIAL_SESSION_ACTIVITY_SNAPSHOT,
  applyDomainEventToEntityStore,
  areActivitySnapshotsEqual,
  beginUserMessageSubmission,
  clearAcpEntityStore,
  createAcpEntityStore,
  endUserMessageSubmission,
  isChildEntitySession,
  isKnownEntitySession,
  markActiveSubagentsDisconnected,
  registerSubmittedUserMessageId,
  resolveEntityForkCursorId,
  resolveEntitySessionScope,
  setRootWireSession,
  type AgentDomainEvent,
  type AgentWireSessionId,
  type DomainAvailableCommand,
  type EntityStoreTransition,
  type IdleSessionActivitySnapshot,
  type RootSessionScope,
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
}> {
  override get message(): string {
    return this.reason;
  }
}

/** Tagged error raised when a prompt submission fails with ambiguous transport state. */
export class AgentPromptTransportAmbiguousError extends Data.TaggedError(
  'AgentPromptTransportAmbiguousError'
)<{
  readonly sessionId: string;
  readonly message: string;
  readonly cause?: unknown;
}> {}

/** Tagged error raised when the local ACP transport was already disconnected before sending `session/prompt`. */
export class AgentPromptDisconnectedBeforeSendError extends Data.TaggedError(
  'AgentPromptDisconnectedBeforeSendError'
)<{
  readonly sessionId: string;
  readonly message: string;
}> {}

/** Closed typed failure union for `AgentSessionRuntime.submitForegroundTurn`. */
export type ForegroundTurnError =
  | AgentRuntimeClosedError
  | AgentTurnAlreadyActiveError
  | AgentPromptRejectedBeforeInsertError
  | AgentPromptTransportAmbiguousError
  | AgentPromptDisconnectedBeforeSendError
  | AgentTurnAbortedError
  | AgentWireOperationError;

/** True when `error` (or any link in its `.cause` chain) failed before writing `session/prompt` to the wire. */
export const isDisconnectedBeforeSendError = (error: unknown): boolean => {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (typeof current === 'object' && current !== null && !seen.has(current)) {
    if (current instanceof AgentPromptDisconnectedBeforeSendError) {
      return true;
    }
    seen.add(current);
    current = 'cause' in current ? (current as { cause?: unknown }).cause : undefined;
  }
  return false;
};

/** Extract a provable `SubmissionOutcome` failure verdict directly from a thrown turn error. */
export const getSubmissionOutcomeFromError = (
  error: unknown
):
  | Extract<
      SubmissionOutcome,
      { readonly status: 'rejected_before_insert' | 'transport_ambiguous' }
    >
  | undefined => {
  if (error instanceof AgentPromptRejectedBeforeInsertError) {
    return {
      status: 'rejected_before_insert',
      code: error.code,
      reason: error.reason,
      isAuthRequired: error.isAuthRequired,
    };
  }
  if (error instanceof AgentPromptTransportAmbiguousError) {
    return {
      status: 'transport_ambiguous',
      message: error.message,
      cause: error.cause,
    };
  }
  if (
    typeof error === 'object' &&
    error !== null &&
    'cause' in error &&
    (error as { cause?: unknown }).cause !== undefined
  ) {
    return getSubmissionOutcomeFromError((error as { cause?: unknown }).cause);
  }
  return undefined;
};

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
      yield* Fiber.interrupt(workFiber);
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
 * Execute an unbounded long-running effect (such as a foreground prompt turn) with
 * `Clock`-driven periodic slow-operation diagnostic logs, automatically cancelled on exit.
 */
export const withSlowOperationWarning = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  options: {
    readonly sessionId: string;
    readonly operationName: string;
    readonly warningIntervalMs?: number;
    readonly diagnostics?: AgentRuntimeDiagnostics;
  }
): Effect.Effect<A, E, R> =>
  Effect.gen(function* () {
    const warningMs = Math.max(1, options.warningIntervalMs ?? 60_000);
    const startMs = yield* Clock.currentTimeMillis;

    const warningFiber = options.diagnostics
      ? yield* Effect.gen(function* () {
          const nowMs = yield* Clock.currentTimeMillis;
          const elapsedMs = Math.max(0, nowMs - startMs);
          options.diagnostics?.debug(
            `[${options.sessionId}] Operation "${options.operationName}" is still running after ${Math.round(
              elapsedMs / 1000
            )}s`
          );
        }).pipe(
          Effect.repeat(Schedule.spaced(Duration.millis(warningMs))),
          Effect.delay(Duration.millis(warningMs)),
          Effect.forkScoped
        )
      : undefined;

    return yield* effect.pipe(
      Effect.ensuring(warningFiber ? Fiber.interrupt(warningFiber) : Effect.void)
    );
  }).pipe(Effect.scoped);

/**
 * Execute an effectful transport call with linear `Clock` backoff (`baseDelayMs * attempt`)
 * via Effect `Schedule` on transient transport errors. Non-transient errors fail immediately;
 * exhausting retries degrades to `undefined` after reporting through `diagnostics`.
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
): Effect.Effect<A | undefined, unknown, R> => {
  const maxRetries = Math.max(0, options.maxRetries ?? 2);
  const baseDelayMs = Math.max(1, options.baseDelayMs ?? 100);
  const retrySchedule = Schedule.recurs(maxRetries).pipe(
    Schedule.modifyDelay(({ attempt }) => {
      const delayMs = baseDelayMs * attempt;
      options.diagnostics?.debug(
        `[${options.sessionId}] ${options.operationName} failed with transport error (attempt ${attempt}/${
          maxRetries + 1
        }), retrying in ${delayMs}ms...`
      );
      return Effect.succeed(Duration.millis(delayMs));
    })
  );

  return effect.pipe(
    Effect.retry({
      schedule: retrySchedule,
      while: isTransientAgentTransportError,
    }),
    Effect.catchIf(isTransientAgentTransportError, (err) =>
      Effect.sync(() => {
        const msg = err instanceof Error ? err.message : String(err);
        options.diagnostics?.debug(
          `[${options.sessionId}] ${options.operationName} failed after ${
            maxRetries + 1
          } attempt(s) with transport error: ${msg}`
        );
        options.diagnostics?.onTransportFailureFinal?.(options.operationName, err);
        return undefined;
      })
    )
  );
};

/** Shutdown hooks supplied by the active wire connection for bounded unblock-before-join teardown. */
export interface RuntimeShutdownHooks {
  readonly drainBudgetMs?: number;
  readonly closeProtocolSessionTimeoutMs?: number;
  readonly closeWireTransportTimeoutMs?: number;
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
      readonly deferred: Deferred.Deferred<IdleSessionActivitySnapshot, ForegroundTurnError>;
    };

/** Public Effect v4 interface of `AgentSessionRuntime`. */
export interface AgentSessionRuntimeApi {
  readonly lodySessionId: string;
  readonly activityRef: SubscriptionRef.SubscriptionRef<SessionActivitySnapshot>;
  readonly activityChanges: Stream.Stream<SessionActivitySnapshot>;
  readonly getChildActivitySnapshots: Effect.Effect<
    ReadonlyMap<AgentWireSessionId, SessionActivitySnapshot>
  >;

  resetSessionStartup: Effect.Effect<void>;
  setActiveWireSession: (
    wireSessionId: AgentWireSessionId,
    resetReplay?: boolean
  ) => Effect.Effect<void>;

  ingestEvent: (event: AgentDomainEvent) => Effect.Effect<EntityStoreTransition>;
  recordSubmittedUserMessageId: (
    wireSessionId: AgentWireSessionId,
    messageId: string
  ) => Effect.Effect<void>;
  submitUserMessage: <E>(args: {
    readonly wireSessionId: AgentWireSessionId;
    readonly submitEffect: Effect.Effect<SubmissionOutcome, E>;
  }) => Effect.Effect<SubmissionOutcome, E>;
  resolveSessionScope: (wireSessionId: AgentWireSessionId) => Effect.Effect<SessionScope>;
  isKnownSession: (wireSessionId: AgentWireSessionId) => Effect.Effect<boolean>;
  isChildSession: (wireSessionId: AgentWireSessionId) => Effect.Effect<boolean>;
  markSubagentsDisconnected: Effect.Effect<
    readonly Extract<EntityStoreTransition, { kind: 'subagent' }>[]
  >;
  resolveForkCursorId: (
    wireSessionId: AgentWireSessionId,
    targetId: string
  ) => Effect.Effect<string | undefined>;

  submitForegroundTurn: (args: {
    readonly scope: RootSessionScope;
    readonly submitEffect: Effect.Effect<SubmissionOutcome, AgentWireOperationError>;
    readonly onOutcome?: (outcome: SubmissionOutcome) => Effect.Effect<void>;
  }) => Effect.Effect<IdleSessionActivitySnapshot, ForegroundTurnError>;
  abortActiveTurns: (cause: unknown) => Effect.Effect<void>;

  withSteerBarrier: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  awaitSteerBarrier: Effect.Effect<void>;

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

const runBoundedShutdownHook = (
  hook: () => Effect.Effect<void, unknown>,
  timeoutMs: number
): Effect.Effect<void> => {
  const safeTimeoutMs = Math.max(0, timeoutMs);
  const work = hook().pipe(Effect.ignore);
  if (safeTimeoutMs === 0) return Effect.void;
  return Effect.raceFirst(work, Effect.sleep(Duration.millis(safeTimeoutMs))).pipe(Effect.asVoid);
};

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
    const childActivityRef = yield* Ref.make<
      ReadonlyMap<AgentWireSessionId, SessionActivitySnapshot>
    >(new Map());
    const entityStore = createAcpEntityStore();
    const activeWireSessionRef = yield* Ref.make<AgentWireSessionId | null>(null);
    const activityOwnerWireIdRef = yield* Ref.make<AgentWireSessionId | null>(null);
    const commandsOwnerWireIdRef = yield* Ref.make<AgentWireSessionId | null>(null);
    const commandsObservedRef = yield* Ref.make<readonly DomainAvailableCommand[] | undefined>(
      undefined
    );
    const commandWaitersRef = yield* Ref.make<
      ReadonlySet<Deferred.Deferred<readonly DomainAvailableCommand[]>>
    >(new Set());
    const foregroundTurnRef = yield* Ref.make<ForegroundTurnState>({ _tag: 'Idle' });
    const steerBarrierRef = yield* Ref.make<Deferred.Deferred<void> | null>(null);
    const lifecycleRef = yield* Ref.make<RuntimeLifecycleState>({
      _tag: 'Open',
      pending: new Set(),
    });

    const releaseSteerBarrier = Effect.gen(function* () {
      const barrier = yield* Ref.getAndSet(steerBarrierRef, null);
      if (barrier !== null) {
        yield* Deferred.succeed(barrier, undefined);
      }
    });

    const withSteerBarrier = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
      Effect.gen(function* () {
        const barrier = yield* Deferred.make<void>();
        const previous = yield* Ref.getAndSet(steerBarrierRef, barrier);
        if (previous !== null) {
          yield* Deferred.succeed(previous, undefined);
        }
        return yield* effect.pipe(
          Effect.ensuring(
            Effect.gen(function* () {
              yield* Ref.update(steerBarrierRef, (current) =>
                current === barrier ? null : current
              );
              yield* Deferred.succeed(barrier, undefined);
            })
          )
        );
      });

    const awaitSteerBarrier = Effect.gen(function* () {
      const barrier = yield* Ref.get(steerBarrierRef);
      if (barrier !== null) {
        yield* Deferred.await(barrier);
      }
    });

    const resetActivityIfChanged = Effect.gen(function* () {
      yield* Ref.set(activityOwnerWireIdRef, null);
      yield* Ref.set(childActivityRef, new Map());
      if (!areActivitySnapshotsEqual(activityRef.value, INITIAL_SESSION_ACTIVITY_SNAPSHOT)) {
        yield* SubscriptionRef.set(activityRef, INITIAL_SESSION_ACTIVITY_SNAPSHOT);
      }
    });

    const abortActiveTurns = Effect.fnUntraced(function* (cause: unknown) {
      yield* releaseSteerBarrier;
      yield* resetActivityIfChanged;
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

    const resetSessionStartup = Effect.gen(function* () {
      yield* abortActiveTurns(new Error('ACP session startup reset'));
      yield* Ref.set(activeWireSessionRef, null);
      yield* Ref.set(commandsOwnerWireIdRef, null);
      yield* Ref.set(commandsObservedRef, undefined);
      clearAcpEntityStore(entityStore);
    });

    const setActiveWireSession = Effect.fnUntraced(function* (
      wireSessionId: AgentWireSessionId,
      resetReplay = false
    ) {
      const previousWireId = yield* Ref.getAndSet(activeWireSessionRef, wireSessionId);
      const isSessionSwitch = previousWireId !== null && previousWireId !== wireSessionId;
      const commandsOwner = yield* Ref.get(commandsOwnerWireIdRef);
      const activityOwner = yield* Ref.get(activityOwnerWireIdRef);

      if (
        resetReplay ||
        isSessionSwitch ||
        (commandsOwner !== null && commandsOwner !== wireSessionId)
      ) {
        yield* Ref.set(commandsOwnerWireIdRef, null);
        yield* Ref.set(commandsObservedRef, undefined);
      }

      if (
        resetReplay ||
        isSessionSwitch ||
        (activityOwner !== null && activityOwner !== wireSessionId)
      ) {
        yield* resetActivityIfChanged;
      }

      setRootWireSession(entityStore, wireSessionId, resetReplay);
    });

    const ingestEvent = Effect.fnUntraced(function* (
      event: AgentDomainEvent
    ): Effect.fn.Return<EntityStoreTransition> {
      const transition = applyDomainEventToEntityStore(entityStore, event);

      const activeWireId = yield* Ref.get(activeWireSessionRef);
      if (
        event.kind === 'activity_changed' &&
        event.scope.kind === 'root' &&
        (activeWireId === null || event.scope.sessionId === activeWireId)
      ) {
        yield* Ref.set(activityOwnerWireIdRef, event.scope.sessionId);
        const prev = activityRef.value;
        if (!areActivitySnapshotsEqual(prev, event.snapshot)) {
          yield* SubscriptionRef.set(activityRef, event.snapshot);
        }
        if (event.authority === 'protocol' && event.snapshot.state === 'idle') {
          const idleSnapshot: IdleSessionActivitySnapshot = event.snapshot;
          const settled = yield* Ref.modify(foregroundTurnRef, (state) =>
            state._tag === 'Active' && state.sessionId === event.scope.sessionId
              ? ([state.deferred, { _tag: 'Idle' as const }] as const)
              : ([null, state] as const)
          );
          if (settled !== null) {
            yield* Deferred.succeed(settled, idleSnapshot);
          }
        }
      } else if (
        event.kind === 'activity_changed' &&
        event.scope.kind === 'child' &&
        (activeWireId === null || event.scope.rootSessionId === activeWireId)
      ) {
        yield* Ref.set(activityOwnerWireIdRef, event.scope.rootSessionId);
        yield* Ref.update(childActivityRef, (prev) => {
          const existing = prev.get(event.scope.sessionId);
          if (existing && areActivitySnapshotsEqual(existing, event.snapshot)) {
            return prev;
          }
          const next = new Map(prev);
          next.set(event.scope.sessionId, event.snapshot);
          return next;
        });
      }

      if (
        event.kind === 'commands_updated' &&
        event.scope.kind === 'root' &&
        (activeWireId === null || event.scope.sessionId === activeWireId)
      ) {
        yield* Ref.set(commandsOwnerWireIdRef, event.scope.sessionId);
        yield* Ref.set(commandsObservedRef, event.commands);
        const waiters = yield* Ref.getAndSet(commandWaitersRef, new Set());
        for (const waiter of waiters) {
          yield* Deferred.succeed(waiter, event.commands);
        }
      }

      return transition;
    });

    const recordSubmittedUserMessageId = Effect.fnUntraced(function* (
      wireSessionId: AgentWireSessionId,
      messageId: string
    ) {
      registerSubmittedUserMessageId(entityStore, wireSessionId, messageId);
    });

    const submitUserMessage = <E>(args: {
      readonly wireSessionId: AgentWireSessionId;
      readonly submitEffect: Effect.Effect<SubmissionOutcome, E>;
    }): Effect.Effect<SubmissionOutcome, E> =>
      Effect.acquireUseRelease(
        Effect.sync(() => beginUserMessageSubmission(entityStore, args.wireSessionId)),
        () =>
          args.submitEffect.pipe(
            Effect.tap((outcome) =>
              Effect.sync(() => {
                if (outcome.status === 'inserted' && outcome.messageId) {
                  registerSubmittedUserMessageId(
                    entityStore,
                    args.wireSessionId,
                    outcome.messageId
                  );
                }
              })
            )
          ),
        () => Effect.sync(() => endUserMessageSubmission(entityStore, args.wireSessionId))
      );

    const resolveSessionScope = Effect.fnUntraced(function* (wireSessionId: AgentWireSessionId) {
      return resolveEntitySessionScope(entityStore, wireSessionId);
    });

    const isKnownSession = Effect.fnUntraced(function* (wireSessionId: AgentWireSessionId) {
      return isKnownEntitySession(entityStore, wireSessionId);
    });

    const isChildSession = Effect.fnUntraced(function* (wireSessionId: AgentWireSessionId) {
      return isChildEntitySession(entityStore, wireSessionId);
    });

    const markSubagentsDisconnected = Effect.sync(() =>
      markActiveSubagentsDisconnected(entityStore)
    );

    const resolveForkCursorId = Effect.fnUntraced(function* (
      wireSessionId: AgentWireSessionId,
      targetId: string
    ) {
      return resolveEntityForkCursorId(entityStore, wireSessionId, targetId);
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
      readonly scope: RootSessionScope;
      readonly submitEffect: Effect.Effect<SubmissionOutcome, AgentWireOperationError>;
      readonly onOutcome?: (outcome: SubmissionOutcome) => Effect.Effect<void>;
    }): Effect.fn.Return<IdleSessionActivitySnapshot, ForegroundTurnError> {
      const turnId = Symbol('foreground-turn');
      const deferred = yield* Deferred.make<IdleSessionActivitySnapshot, ForegroundTurnError>();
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
          const outcome = yield* submitUserMessage({
            wireSessionId: args.scope.sessionId,
            submitEffect: args.submitEffect,
          });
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
     * Memoized, bounded, uninterruptible-safe shutdown following unblock-before-join order:
     * 1. Atomically transition `Open -> Closing` in `lifecycleRef`, sealing new admissions
     *    and returning the shared receipt to any concurrent `shutdown` callers.
     * 2. Wait up to `drainBudgetMs` (default 5s) for active raw executions via `Effect.raceFirst`.
     * 3. Run bounded protocol `session/close` or `session/delete` (default 5s cap).
     * 4. Close wire transport (default 1s cap) to unblock wedged SDK requests before final join.
     * 5. Release steer barrier, abort any active foreground turn waiter, join remaining tokens
     *    (1s cap), and seal `Closed`.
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
          const closeSessionTimeoutMs = hooks?.closeProtocolSessionTimeoutMs ?? 5_000;
          const closeTransportTimeoutMs = hooks?.closeWireTransportTimeoutMs ?? 1_000;

          const hasPending = getPendingTokens(yield* Ref.get(lifecycleRef)).size > 0;
          if (hasPending && drainBudgetMs > 0) {
            yield* Effect.raceFirst(
              awaitPendingExecutions,
              Effect.sleep(Duration.millis(drainBudgetMs))
            );
          }

          if (hooks?.closeProtocolSession) {
            yield* runBoundedShutdownHook(hooks.closeProtocolSession, closeSessionTimeoutMs);
          }

          if (hooks?.closeWireTransport) {
            yield* runBoundedShutdownHook(hooks.closeWireTransport, closeTransportTimeoutMs);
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
      getChildActivitySnapshots: Ref.get(childActivityRef),
      resetSessionStartup,
      setActiveWireSession,
      ingestEvent,
      recordSubmittedUserMessageId,
      submitUserMessage,
      resolveSessionScope,
      isKnownSession,
      isChildSession,
      markSubagentsDisconnected,
      resolveForkCursorId,
      submitForegroundTurn,
      abortActiveTurns,
      withSteerBarrier,
      awaitSteerBarrier,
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
