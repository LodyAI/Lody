/**
 * L4 Native Effect v4 `SessionTerminationCoordinator` (`session/session-termination.ts`).
 *
 * Replaces `Session.terminate()`'s hand-rolled Promise/escalation mutex with an Effect v4
 * `Ref` + `Deferred` coordinator enforcing Lody's failure-containment invariants:
 * - Concurrent calls coalesce on one shared `Deferred` receipt so `terminated` emits once.
 * - A forced `terminate(true)` arriving during a graceful run atomically escalates `forceRef`,
 *   completes `escalated` to unblock graceful waits, and triggers immediate forced kills.
 * - Completed or failed runs reset state back to `Idle` (failures are never cached) so a
 *   later call can retry physical cleanup on surviving process trees or unresolved sandboxes.
 * - Sibling physical terminations and post-cleanup steps run independently and aggregate all
 *   failures; surviving trees retain process handles, sandbox, and credentials until confirmed
 *   release.
 */

import { Cause, Deferred, Effect, Exit, Fiber, Ref } from 'effect';

/** Physical & logical teardown hooks supplied by the owning L4 `Session`. */
export interface SessionTerminationHooks {
  readonly sessionId: string;
  readonly onStartStopping: (force: boolean) => Effect.Effect<void>;
  readonly onEscalateForce: () => Effect.Effect<void>;
  readonly disposeTerminals: () => Effect.Effect<void>;
  readonly closeAcpSession: () => Effect.Effect<void>;
  readonly terminateActiveProcess: (force: boolean) => Effect.Effect<void, unknown>;
  readonly terminateAgentProcess: (force: boolean) => Effect.Effect<void, unknown>;
  readonly terminateSandbox: (force: boolean) => Effect.Effect<void, unknown>;
  readonly onPhysicalTerminationFailed: (failures: readonly unknown[]) => Effect.Effect<void>;
  readonly cleanupSandbox: () => Effect.Effect<void, unknown>;
  readonly onSandboxCleanupFailed: (error: unknown) => Effect.Effect<void>;
  readonly shutdownAgentRuntime: () => Effect.Effect<void, unknown>;
  readonly releaseCredentials: () => Effect.Effect<void, unknown>;
  readonly cleanupExternalMcp: () => Effect.Effect<void, unknown>;
  readonly onFinalized: (hasPostCleanupFailures: boolean) => Effect.Effect<void>;
}

/** Effect v4 L4 session termination coordinator interface. */
export interface SessionTerminationCoordinator {
  readonly terminate: (force?: boolean) => Effect.Effect<void, unknown>;
  readonly isTerminating: Effect.Effect<boolean>;
}

type CoordinatorRun = {
  readonly id: symbol;
  readonly forceRef: Ref.Ref<boolean>;
  readonly escalated: Deferred.Deferred<void>;
  readonly receipt: Deferred.Deferred<void, unknown>;
};

type CoordinatorState =
  | { readonly _tag: 'Idle' }
  | { readonly _tag: 'Running'; readonly run: CoordinatorRun };

const collectFailures = (outcomes: ReadonlyArray<Exit.Exit<void, unknown>>): readonly unknown[] => {
  const failures: unknown[] = [];
  for (const outcome of outcomes) {
    if (Exit.isFailure(outcome)) {
      failures.push(Cause.squash(outcome.cause));
    }
  }
  return failures;
};

const runParallelSettled = (
  effects: ReadonlyArray<Effect.Effect<void, unknown>>
): Effect.Effect<readonly unknown[]> =>
  Effect.all(
    effects.map((eff) => Effect.exit(eff)),
    { concurrency: 'unbounded' }
  ).pipe(Effect.map(collectFailures));

/** Build a pure Effect v4 `SessionTerminationCoordinator` for one L4 `Session`. */
export const makeSessionTerminationCoordinator = Effect.fnUntraced(function* (
  hooks: SessionTerminationHooks
): Effect.fn.Return<SessionTerminationCoordinator> {
  const stateRef = yield* Ref.make<CoordinatorState>({ _tag: 'Idle' });

  const executeRun = Effect.fnUntraced(function* (
    run: CoordinatorRun
  ): Effect.fn.Return<void, unknown> {
    const initialForce = yield* Ref.get(run.forceRef);
    yield* hooks.onStartStopping(initialForce);

    // Start disposing ACP terminals immediately; graceful stops wait on it (raced
    // against forced escalation), while forced stops proceed straight to SIGKILL.
    const terminalsFiber = yield* Effect.forkChild(hooks.disposeTerminals().pipe(Effect.ignore));

    if (!(yield* Ref.get(run.forceRef))) {
      yield* Effect.raceFirst(
        Fiber.await(terminalsFiber).pipe(Effect.asVoid),
        Deferred.await(run.escalated)
      );
    }

    if (!(yield* Ref.get(run.forceRef))) {
      yield* Effect.raceFirst(
        hooks.closeAcpSession().pipe(Effect.ignore),
        Deferred.await(run.escalated)
      );
    }

    const forceNow = yield* Ref.get(run.forceRef);
    const physicalFailures = yield* runParallelSettled([
      hooks.terminateActiveProcess(forceNow),
      hooks.terminateAgentProcess(forceNow),
      hooks.terminateSandbox(forceNow),
    ]);

    // Always await terminal disposal before inspecting physical survival or cleaning sandbox.
    yield* Fiber.await(terminalsFiber);

    if (physicalFailures.length > 0) {
      yield* hooks.onPhysicalTerminationFailed(physicalFailures);
      return yield* Effect.fail(
        new AggregateError(
          [...physicalFailures],
          `Session ${hooks.sessionId} resources were not released`
        )
      );
    }

    const sandboxCleanupExit = yield* Effect.exit(hooks.cleanupSandbox());
    if (Exit.isFailure(sandboxCleanupExit)) {
      const cause = Cause.squash(sandboxCleanupExit.cause);
      yield* hooks.onSandboxCleanupFailed(cause);
      return yield* Effect.fail(
        new Error(`Session ${hooks.sessionId} sandbox cleanup is unresolved`, { cause })
      );
    }

    const postFailures = yield* runParallelSettled([
      hooks.shutdownAgentRuntime(),
      hooks.releaseCredentials(),
      hooks.cleanupExternalMcp(),
    ]);

    yield* hooks.onFinalized(postFailures.length > 0);

    if (postFailures.length > 0) {
      return yield* Effect.fail(postFailures[0]);
    }
  });

  const terminate = Effect.fnUntraced(function* (
    force: boolean = false
  ): Effect.fn.Return<void, unknown> {
    const candidateForceRef = yield* Ref.make(force);
    const candidateEscalated = yield* Deferred.make<void>();
    if (force) {
      yield* Deferred.succeed(candidateEscalated, undefined);
    }
    const candidateReceipt = yield* Deferred.make<void, unknown>();
    const candidateRun: CoordinatorRun = {
      id: Symbol('session-termination'),
      forceRef: candidateForceRef,
      escalated: candidateEscalated,
      receipt: candidateReceipt,
    };

    const existing = yield* Ref.modify(stateRef, (state) =>
      state._tag === 'Running'
        ? ([state.run, state] as const)
        : ([null, { _tag: 'Running' as const, run: candidateRun }] as const)
    );

    if (existing !== null) {
      if (force) {
        const shouldEscalate = yield* Ref.modify(existing.forceRef, (wasForced) =>
          wasForced ? ([false, true] as const) : ([true, true] as const)
        );
        if (shouldEscalate) {
          // Run escalation notification before unblocking graceful waits so forced kills
          // fire immediately even if the joining fiber returns right after the receipt settles.
          yield* Effect.forkDetach(hooks.onEscalateForce().pipe(Effect.ignore));
          yield* Deferred.succeed(existing.escalated, undefined);
        }
      }
      return yield* Deferred.await(existing.receipt);
    }

    const runExit = yield* Effect.uninterruptible(Effect.exit(executeRun(candidateRun))).pipe(
      Effect.ensuring(
        Ref.update(stateRef, (state): CoordinatorState =>
          state._tag === 'Running' && state.run.id === candidateRun.id
            ? { _tag: 'Idle' as const }
            : state
        )
      )
    );

    if (Exit.isSuccess(runExit)) {
      yield* Deferred.succeed(candidateRun.receipt, undefined);
      return;
    }

    const failure = Cause.squash(runExit.cause);
    yield* Deferred.fail(candidateRun.receipt, failure);
    return yield* Effect.fail(failure);
  });

  const isTerminating = Ref.get(stateRef).pipe(Effect.map((state) => state._tag === 'Running'));

  return {
    terminate,
    isTerminating,
  };
});

/** Promise-based hooks for the temporary `Session` class compatibility bridge. */
export interface LegacySessionTerminationHooks {
  readonly sessionId: string;
  readonly onStartStopping: (force: boolean) => void;
  readonly onEscalateForce: () => Promise<void>;
  readonly disposeTerminals: () => Promise<void>;
  readonly closeAcpSession: () => Promise<void>;
  readonly terminateActiveProcess: (force: boolean) => Promise<void>;
  readonly terminateAgentProcess: (force: boolean) => Promise<void>;
  readonly terminateSandbox: (force: boolean) => Promise<void>;
  readonly onPhysicalTerminationFailed: (failures: readonly unknown[]) => void;
  readonly cleanupSandbox: () => Promise<void>;
  readonly onSandboxCleanupFailed: (error: unknown) => void;
  readonly shutdownAgentRuntime: () => Promise<void>;
  readonly releaseCredentials: () => Promise<void>;
  readonly cleanupExternalMcp: () => Promise<void>;
  readonly onFinalized: (hasPostCleanupFailures: boolean) => void;
}

const wrapPromiseHook = (fn: () => Promise<void>): Effect.Effect<void, unknown> =>
  Effect.tryPromise({
    try: () => Promise.resolve().then(fn),
    catch: (cause) => cause,
  });

/**
 * @deprecated Registered Promise bridge over `SessionTerminationCoordinator` for the
 * unmigrated `Session` class. Delete once L4 `AgentSession` composes Effect scopes directly.
 */
export class SessionTerminationLegacyController {
  private readonly coordinator: SessionTerminationCoordinator;

  constructor(hooks: LegacySessionTerminationHooks) {
    this.coordinator = Effect.runSync(
      makeSessionTerminationCoordinator({
        sessionId: hooks.sessionId,
        onStartStopping: (force) => Effect.sync(() => hooks.onStartStopping(force)),
        onEscalateForce: () => wrapPromiseHook(hooks.onEscalateForce).pipe(Effect.ignore),
        disposeTerminals: () => wrapPromiseHook(hooks.disposeTerminals).pipe(Effect.ignore),
        closeAcpSession: () => wrapPromiseHook(hooks.closeAcpSession).pipe(Effect.ignore),
        terminateActiveProcess: (force) =>
          wrapPromiseHook(() => hooks.terminateActiveProcess(force)),
        terminateAgentProcess: (force) => wrapPromiseHook(() => hooks.terminateAgentProcess(force)),
        terminateSandbox: (force) => wrapPromiseHook(() => hooks.terminateSandbox(force)),
        onPhysicalTerminationFailed: (failures) =>
          Effect.sync(() => hooks.onPhysicalTerminationFailed(failures)),
        cleanupSandbox: () => wrapPromiseHook(hooks.cleanupSandbox),
        onSandboxCleanupFailed: (error) => Effect.sync(() => hooks.onSandboxCleanupFailed(error)),
        shutdownAgentRuntime: () => wrapPromiseHook(hooks.shutdownAgentRuntime),
        releaseCredentials: () => wrapPromiseHook(hooks.releaseCredentials),
        cleanupExternalMcp: () => wrapPromiseHook(hooks.cleanupExternalMcp),
        onFinalized: (hasPostCleanupFailures) =>
          Effect.sync(() => hooks.onFinalized(hasPostCleanupFailures)),
      })
    );
  }

  isTerminatingSync(): boolean {
    return Effect.runSync(this.coordinator.isTerminating);
  }

  terminate(force: boolean = false): Promise<void> {
    return Effect.runPromiseExit(this.coordinator.terminate(force)).then((exit) => {
      if (Exit.isSuccess(exit)) return;
      throw Cause.squash(exit.cause);
    });
  }
}
