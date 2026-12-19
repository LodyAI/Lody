/**
 * L5 Native Effect v4 turn prompt submission, handoff tail, and cancel-drain lifecycle
 * (`session/turn-prompt-lifecycle.ts`).
 *
 * Pure/Effect helpers consumed by `SessionExecutionService` that:
 * 1. Classify authoritative L3 `SubmissionOutcome` verdicts (`inserted`,
 *    `rejected_before_insert`, `transport_ambiguous`) so L5 never conflates a
 *    pre-insert refusal with transport ambiguity or double-replays an inserted turn.
 * 2. Run bounded cancel-drain on Effect `Clock` (`TestClock`-deterministic) before
 *    escalating to forced L4 `Session.terminate(true)`.
 * 3. Coordinate logical prompt handoff tails (`same`-turn V2 steer and legacy V1
 *    `handoff` steer) using Effect `Deferred` instead of ad-hoc `Promise.race` loops.
 */

import type { TurnStopReason } from '@lody/plugin-sdk';
import type { SubmissionOutcome } from '@lody/shared/agent-domain';
import { getSubmissionOutcomeFromError } from '@/agent/runtime/session-runtime';
import type { OutOfTurnPresenceKind } from '@/lib/loro/session-active-presence';
import { isAgentDisconnectedError } from './acp-error-classification';
import { Cause, Deferred, Duration, Effect, Exit } from 'effect';

/** Normalized classification of a turn's prompt failure using authoritative L3 receipts. */
export interface TurnSubmissionFailureClassification {
  readonly outcome?: SubmissionOutcome;
  readonly disconnectedTransport: boolean;
  readonly provablyNotInserted: boolean;
  readonly isAuthRequired: boolean;
  readonly isAmbiguousTransport: boolean;
}

/**
 * Derive authoritative disconnect / insertion / auth facts for a failed turn from
 * `recordedOutcome` (captured via `onSubmissionOutcome`) and/or a typed L3 error.
 */
export const classifyTurnSubmissionFailure = (
  error: unknown,
  recordedOutcome?: SubmissionOutcome
): TurnSubmissionFailureClassification => {
  const verdict = recordedOutcome ?? getSubmissionOutcomeFromError(error) ?? undefined;
  if (verdict?.status === 'rejected_before_insert') {
    return {
      outcome: verdict,
      disconnectedTransport: false,
      provablyNotInserted: true,
      isAuthRequired: verdict.isAuthRequired === true,
      isAmbiguousTransport: false,
    };
  }
  if (verdict?.status === 'transport_ambiguous') {
    return {
      outcome: verdict,
      disconnectedTransport: true,
      provablyNotInserted: false,
      isAuthRequired: false,
      isAmbiguousTransport: true,
    };
  }
  const disconnected = isAgentDisconnectedError(error);
  return {
    ...(verdict ? { outcome: verdict } : {}),
    disconnectedTransport: disconnected,
    provablyNotInserted: false,
    isAuthRequired: false,
    isAmbiguousTransport: disconnected,
  };
};

/** Resolve the durable `operation-batch-status` projection for a finishing turn. */
export const resolveOperationBatchDeliveryStatus = (args: {
  readonly promptStarted: boolean;
  readonly promptFailed: boolean;
  readonly outcome: string;
  readonly submissionOutcome?: SubmissionOutcome;
}): 'not_submitted' | 'settled' | 'unknown' => {
  if (!args.promptStarted || args.submissionOutcome?.status === 'rejected_before_insert') {
    return 'not_submitted';
  }
  if (args.outcome === 'completed' && !args.promptFailed) {
    return 'settled';
  }
  return 'unknown';
};

/** Hooks supplied by L5 `SessionExecutionService` for bounded cancel-drain execution. */
export interface DrainCancelledPromptHooks {
  readonly cancelDrainMs: number;
  readonly getPendingWork: () => readonly Promise<void>[];
  readonly isStillCurrentOwner: () => boolean;
  readonly onDrainTimeout: (timeoutError: Error) => Effect.Effect<void>;
  readonly terminateSessionForce: () => Effect.Effect<void, unknown>;
  readonly onTerminateFailed: (error: unknown) => Effect.Effect<void>;
}

/**
 * Wait up to `cancelDrainMs` (on Effect `Clock`) for raw ACP prompt/steer work to settle.
 * If work is still pending after the deadline and this runtime still owns the session,
 * escalate to forced L4 session termination before allowing agent reuse.
 */
export const drainCancelledPromptEffect = Effect.fnUntraced(function* (
  hooks: DrainCancelledPromptHooks
): Effect.fn.Return<void, unknown> {
  const initialPending = hooks.getPendingWork();
  if (initialPending.length === 0) return;

  const awaitPending = Effect.promise(() =>
    Promise.allSettled(initialPending).then(() => 'settled' as const)
  );
  const timeoutBudgetMs = Math.max(0, hooks.cancelDrainMs);
  const raced = yield* Effect.raceFirst(
    awaitPending,
    Effect.sleep(Duration.millis(timeoutBudgetMs)).pipe(Effect.as('timed_out' as const))
  );

  if (raced === 'settled') return;

  // A terminal response may have settled just as the deadline elapsed.
  if (hooks.getPendingWork().length === 0) return;
  if (!hooks.isStillCurrentOwner()) return;

  const timeoutError = new Error('ACP prompt cancellation timed out');
  yield* hooks.onDrainTimeout(timeoutError);

  const termExit = yield* Effect.exit(hooks.terminateSessionForce());
  if (Exit.isFailure(termExit)) {
    const cause = Cause.squash(termExit.cause);
    yield* hooks.onTerminateFailed(cause);
    return yield* Effect.fail(cause);
  }
});

export type OutOfTurnStopMode =
  | { readonly _tag: 'Orphaned' }
  | { readonly _tag: 'NativeRunning' }
  | { readonly _tag: 'LateStream' };

export type OutOfTurnRetireReason =
  | 'cancel-failed'
  | 'cancel-timed-out'
  | 'native-work-remained-active'
  | 'late-stream-continued';

export type OutOfTurnStopOutcome =
  | { readonly _tag: 'ClearedOrphaned' }
  | { readonly _tag: 'Settled' }
  | { readonly _tag: 'Retired'; readonly reason: OutOfTurnRetireReason }
  | { readonly _tag: 'SkippedStale' };

/**
 * Classify whether an inactive session has live out-of-turn work to stop.
 * Returns `null` for ordinary idle warm sessions so Stop never disturbs them.
 */
export const classifyOutOfTurnStop = (input: {
  readonly hasLiveAcpSession: boolean;
  readonly nativeWorkRunning: boolean;
  readonly reportsSessionActivity: boolean;
  readonly outOfTurnPresence: OutOfTurnPresenceKind | null;
}): OutOfTurnStopMode | null => {
  if (!input.nativeWorkRunning && input.outOfTurnPresence === null) return null;
  if (!input.hasLiveAcpSession) return { _tag: 'Orphaned' };
  if (input.nativeWorkRunning || input.reportsSessionActivity) return { _tag: 'NativeRunning' };
  return { _tag: 'LateStream' };
};

export interface StopOutOfTurnActivityHooks {
  readonly mode: OutOfTurnStopMode;
  readonly cancelDrainMs: number;
  readonly trailingGraceMs?: number;
  readonly agentCleanupMs: number;
  /** False once shutdown starts, a newer Turn registers, or the live session changes/exits. */
  readonly isStillEligible: () => boolean;
  /** False once shutdown starts or a newer Turn registers (safe to clear presence after exit). */
  readonly canClearOutOfTurnPresence: () => boolean;
  readonly isNativeWorkRunning: () => boolean;
  readonly isLateActivityActive: () => boolean;
  readonly clearOutOfTurnPresence: (scope: 'late-stream' | 'all') => void;
  readonly sendCancel: () => Effect.Effect<void, unknown>;
  /** Resolves when the session exits/terminates (or native work leaves `running`). */
  readonly awaitSettled: Effect.Effect<void>;
  readonly retireSession: () => Effect.Effect<void, unknown>;
  readonly onCancelFailed?: (error: unknown) => Effect.Effect<void>;
  readonly onRetire?: (reason: OutOfTurnRetireReason) => Effect.Effect<void>;
  readonly onRetireFailed?: (error: unknown) => Effect.Effect<void>;
}

const awaitBoundedExit = <A, E>(
  effect: Effect.Effect<A, E>,
  timeoutMs: number
): Effect.Effect<Exit.Exit<A, E> | 'timed_out'> =>
  Effect.raceFirst(
    Effect.exit(effect),
    Effect.sleep(Duration.millis(Math.max(0, timeoutMs))).pipe(Effect.as('timed_out' as const))
  );

/**
 * Stop out-of-turn agent activity on Effect `Clock` (`TestClock`-deterministic):
 * 1. `Orphaned`: clears presence immediately without touching ACP.
 * 2. `NativeRunning`: sends ACP cancel, then waits up to `cancelDrainMs` for
 *    native work to leave `running` before retiring the unresponsive process.
 * 3. `LateStream`: sends ACP cancel, waits a short trailing-wire grace (`1s`
 *    default) and clears late activity again, then waits the remainder of
 *    `cancelDrainMs`; continued late output proves the agent ignored cancel and
 *    retires the process, while silence preserves the warm process for reuse.
 */
export const stopOutOfTurnActivityEffect = Effect.fnUntraced(function* (
  hooks: StopOutOfTurnActivityHooks
): Effect.fn.Return<OutOfTurnStopOutcome> {
  if (hooks.mode._tag === 'Orphaned') {
    hooks.clearOutOfTurnPresence('all');
    return { _tag: 'ClearedOrphaned' };
  }

  hooks.clearOutOfTurnPresence('late-stream');

  const retireIfEligible = Effect.fnUntraced(function* (
    reason: OutOfTurnRetireReason
  ): Effect.fn.Return<OutOfTurnStopOutcome> {
    if (!hooks.isStillEligible()) return { _tag: 'SkippedStale' };
    if (hooks.onRetire) yield* hooks.onRetire(reason);
    const retireResult = yield* awaitBoundedExit(hooks.retireSession(), hooks.agentCleanupMs);
    if (retireResult === 'timed_out') {
      if (hooks.onRetireFailed) {
        yield* hooks.onRetireFailed(new Error('Retiring unresponsive out-of-turn agent timed out'));
      }
    } else if (Exit.isFailure(retireResult) && hooks.onRetireFailed) {
      yield* hooks.onRetireFailed(Cause.squash(retireResult.cause));
    }
    if (hooks.canClearOutOfTurnPresence()) {
      hooks.clearOutOfTurnPresence('all');
    }
    return { _tag: 'Retired', reason };
  });

  const cancelBudgetMs = Math.max(0, hooks.cancelDrainMs);
  const cancelResult = yield* awaitBoundedExit(hooks.sendCancel(), cancelBudgetMs);
  if (cancelResult === 'timed_out') {
    if (hooks.onCancelFailed) {
      yield* hooks.onCancelFailed(new Error('Out-of-turn ACP cancel timed out'));
    }
    return yield* retireIfEligible('cancel-timed-out');
  }
  if (Exit.isFailure(cancelResult)) {
    if (hooks.onCancelFailed) {
      yield* hooks.onCancelFailed(Cause.squash(cancelResult.cause));
    }
    return yield* retireIfEligible('cancel-failed');
  }

  if (!hooks.isStillEligible()) return { _tag: 'SkippedStale' };

  if (hooks.mode._tag === 'NativeRunning') {
    if (!hooks.isNativeWorkRunning()) {
      if (hooks.canClearOutOfTurnPresence()) hooks.clearOutOfTurnPresence('all');
      return { _tag: 'Settled' };
    }
    const raced = yield* Effect.raceFirst(
      hooks.awaitSettled.pipe(Effect.as('settled' as const)),
      Effect.sleep(Duration.millis(cancelBudgetMs)).pipe(Effect.as('timed_out' as const))
    );
    if (raced === 'settled' || !hooks.isNativeWorkRunning()) {
      if (hooks.canClearOutOfTurnPresence()) hooks.clearOutOfTurnPresence('all');
      return { _tag: 'Settled' };
    }
    return yield* retireIfEligible('native-work-remained-active');
  }

  const trailingGraceMs = Math.min(Math.max(0, hooks.trailingGraceMs ?? 1_000), cancelBudgetMs);
  const graceRaced = yield* Effect.raceFirst(
    hooks.awaitSettled.pipe(Effect.as('settled' as const)),
    Effect.sleep(Duration.millis(trailingGraceMs)).pipe(Effect.as('timed_out' as const))
  );
  if (graceRaced === 'settled') return { _tag: 'Settled' };
  if (!hooks.isStillEligible()) return { _tag: 'SkippedStale' };
  hooks.clearOutOfTurnPresence('late-stream');

  const remainingMs = Math.max(0, cancelBudgetMs - trailingGraceMs);
  const verifyRaced = yield* Effect.raceFirst(
    hooks.awaitSettled.pipe(Effect.as('settled' as const)),
    Effect.sleep(Duration.millis(remainingMs)).pipe(Effect.as('timed_out' as const))
  );
  if (verifyRaced === 'settled') return { _tag: 'Settled' };
  if (!hooks.isStillEligible()) return { _tag: 'SkippedStale' };
  if (hooks.isLateActivityActive()) {
    return yield* retireIfEligible('late-stream-continued');
  }
  return { _tag: 'Settled' };
});

/** Outcome of one logical prompt promise tracked by `PromptHandoffRun`. */
export type PromptRunOutcome =
  | { readonly status: 'fulfilled'; readonly stopReason: TurnStopReason }
  | { readonly status: 'rejected'; readonly error: unknown };

/** Logical prompt tail handle owned by the single session-owner fiber. */
export interface PromptHandoffRun {
  readonly turnId: string;
  readonly promptOutcome: Promise<PromptRunOutcome>;
  readonly successorDeferred: Deferred.Deferred<void>;
  readonly signalSuccessor: () => void;
  successor?: PromptHandoffRun;
}

/** Create one Effect-`Deferred`-backed `PromptHandoffRun` for a logical turn. */
export const createPromptHandoffRun = (options: {
  readonly turnId: string;
  readonly promptPromise: Promise<unknown>;
}): PromptHandoffRun => {
  const successorDeferred = Deferred.makeUnsafe<void>();
  return {
    turnId: options.turnId,
    promptOutcome: options.promptPromise.then(
      (result): PromptRunOutcome => {
        const reason =
          result && typeof result === 'object' && 'stopReason' in result
            ? result.stopReason
            : undefined;
        return {
          status: 'fulfilled',
          stopReason:
            reason === 'end_turn' || reason === 'max_tokens' || reason === 'cancelled'
              ? reason
              : 'unknown',
        };
      },
      (error: unknown) => ({ status: 'rejected' as const, error })
    ),
    successorDeferred,
    signalSuccessor: () => {
      Deferred.doneUnsafe(successorDeferred, Exit.void);
    },
  };
};

/** Decision returned by the serialized steer mutation queue when a run settles or hands off. */
export type PromptHandoffStepDecision =
  | { readonly type: 'owner-closed' }
  | { readonly type: 'successor'; readonly run: PromptHandoffRun }
  | { readonly type: 'completed'; readonly outcome: PromptRunOutcome };

/**
 * Follow a session's active logical prompt tail across zero or more steers (both V2
 * same-turn steers and legacy V1 handoff steers) using Effect `Deferred` and `raceFirst`.
 */
export const awaitPromptHandoffTailEffect = Effect.fnUntraced(function* (args: {
  readonly initialRun: PromptHandoffRun;
  readonly setActiveRun: (run: PromptHandoffRun) => void;
  readonly isHandoffVerdictPending: () => boolean;
  readonly onPromptSettledWithoutSuccessor: () => void;
  readonly resolveTransition: (
    run: PromptHandoffRun,
    settled:
      | { readonly type: 'prompt'; readonly outcome: PromptRunOutcome }
      | { readonly type: 'successor' }
  ) => Effect.Effect<PromptHandoffStepDecision, unknown>;
  readonly drainIfNeeded: () => Effect.Effect<void, unknown>;
}): Effect.fn.Return<TurnStopReason | undefined, unknown> {
  let run = args.initialRun;
  args.setActiveRun(run);

  while (true) {
    const settled = yield* Effect.raceFirst(
      Effect.promise(() =>
        run.promptOutcome.then((outcome) => ({ type: 'prompt' as const, outcome }))
      ),
      Deferred.await(run.successorDeferred).pipe(Effect.as({ type: 'successor' as const }))
    );

    // A V1 handoff adapter answers the yielded prompt BEFORE confirming the steer.
    // Keep that steer's wait alive while its verdict is pending; V2 same-turn steers
    // never set `isHandoffVerdictPending()`.
    if (settled.type === 'prompt' && !run.successor && !args.isHandoffVerdictPending()) {
      args.onPromptSettledWithoutSuccessor();
    }

    const decision = yield* args.resolveTransition(run, settled);
    if (decision.type === 'owner-closed') {
      return;
    }
    if (decision.type === 'successor') {
      run = decision.run;
      continue;
    }

    yield* args.drainIfNeeded();
    if (decision.outcome.status === 'rejected') {
      return yield* Effect.fail(decision.outcome.error);
    }
    return decision.outcome.stopReason;
  }
});
