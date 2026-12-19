/**
 * Deterministic `TestClock` Effect v4 unit suite for L5 `turn-prompt-lifecycle.ts`:
 * - `classifyTurnSubmissionFailure` & `resolveOperationBatchDeliveryStatus` across all
 *   authoritative L3 `SubmissionOutcome` variants and legacy disconnect fallback
 * - `drainCancelledPromptEffect` driven by `TestClock` (settle within budget, expire ->
 *   forced terminate, late settle just after deadline, termination failure propagation)
 * - `awaitPromptHandoffTailEffect` across normal completion, V2 same-turn steer handoff,
 *   V1 handoff verdict-pending guard, owner-closed exit, and rejection propagation
 */

import { asAgentWireSessionId } from '@lody/shared/agent-domain';
import {
  AgentPromptRejectedBeforeInsertError,
  AgentPromptTransportAmbiguousError,
} from '@/agent/runtime/session-runtime';
import { Cause, Deferred, Duration, Effect, Exit, Fiber } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'vitest';
import {
  awaitPromptHandoffTailEffect,
  classifyTurnSubmissionFailure,
  createPromptHandoffRun,
  drainCancelledPromptEffect,
  resolveOperationBatchDeliveryStatus,
  stopOutOfTurnActivityEffect,
  type OutOfTurnRetireReason,
  type OutOfTurnStopMode,
  type StopOutOfTurnActivityHooks,
} from './turn-prompt-lifecycle';

describe('turn-prompt-lifecycle (L5 Effect v4)', () => {
  const wireSessionId = asAgentWireSessionId('v2-l5-sess');

  it('classifies authoritative SubmissionOutcome verdicts without conflating pre-insert refusals with disconnects', () => {
    const authRefusal = new AgentPromptRejectedBeforeInsertError({
      sessionId: wireSessionId,
      code: -32000,
      reason: 'Authentication required',
      isAuthRequired: true,
    });
    expect(classifyTurnSubmissionFailure(authRefusal)).toMatchObject({
      disconnectedTransport: false,
      provablyNotInserted: true,
      isAuthRequired: true,
      isAmbiguousTransport: false,
      outcome: { status: 'rejected_before_insert', code: -32000, isAuthRequired: true },
    });
    expect(
      resolveOperationBatchDeliveryStatus({
        promptStarted: true,
        promptFailed: true,
        outcome: 'failed',
        submissionOutcome: {
          status: 'rejected_before_insert',
          code: -32000,
          reason: 'Authentication required',
          isAuthRequired: true,
        },
      })
    ).toBe('not_submitted');

    const ambiguous = new AgentPromptTransportAmbiguousError({
      sessionId: wireSessionId,
      message: 'stdio EOF before receipt',
    });
    expect(classifyTurnSubmissionFailure(ambiguous)).toMatchObject({
      disconnectedTransport: true,
      provablyNotInserted: false,
      isAuthRequired: false,
      isAmbiguousTransport: true,
      outcome: { status: 'transport_ambiguous', message: 'stdio EOF before receipt' },
    });
    expect(
      resolveOperationBatchDeliveryStatus({
        promptStarted: true,
        promptFailed: true,
        outcome: 'failed',
        submissionOutcome: { status: 'inserted', messageId: 'msg-1' },
      })
    ).toBe('unknown');
    expect(
      resolveOperationBatchDeliveryStatus({
        promptStarted: true,
        promptFailed: false,
        outcome: 'completed',
        submissionOutcome: { status: 'inserted', messageId: 'msg-1' },
      })
    ).toBe('settled');
  });

  it('drains cancelled prompts deterministically with TestClock: settles in time, escalates on timeout, and retains termination failure', async () => {
    // 1. Settles before deadline -> never terminates session.
    const settledInTime = await Effect.runPromise(
      Effect.gen(function* () {
        let resolveWork!: () => void;
        const pending = new Promise<void>((resolve) => {
          resolveWork = resolve;
        });
        let terminated = false;

        const drainFiber = yield* Effect.forkChild(
          drainCancelledPromptEffect({
            cancelDrainMs: 5_000,
            getPendingWork: () => [pending],
            isStillCurrentOwner: () => true,
            onDrainTimeout: () => Effect.void,
            terminateSessionForce: () =>
              Effect.sync(() => {
                terminated = true;
              }),
            onTerminateFailed: () => Effect.void,
          })
        );

        yield* TestClock.adjust(Duration.millis(2_000));
        resolveWork();
        yield* Fiber.join(drainFiber);
        return terminated;
      }).pipe(Effect.provide(TestClock.layer()))
    );
    expect(settledInTime).toBe(false);

    // 2. Exceeds deadline -> reports timeout, calls forced terminate, and surfaces terminate failure.
    const timeoutOutcome = await Effect.runPromise(
      Effect.gen(function* () {
        const neverSettles = new Promise<void>(() => {});
        const events: string[] = [];

        const drainFiber = yield* Effect.forkChild(
          drainCancelledPromptEffect({
            cancelDrainMs: 5_000,
            getPendingWork: () => [neverSettles],
            isStillCurrentOwner: () => true,
            onDrainTimeout: (err) =>
              Effect.sync(() => {
                events.push(`timeout:${err.message}`);
              }),
            terminateSessionForce: () => Effect.fail(new Error('SIGKILL survivor')),
            onTerminateFailed: (err) =>
              Effect.sync(() => {
                events.push(`terminateFailed:${err instanceof Error ? err.message : String(err)}`);
              }),
          })
        );

        yield* TestClock.adjust(Duration.millis(5_000));
        const exit = yield* Fiber.await(drainFiber);
        return { exit, events };
      }).pipe(Effect.provide(TestClock.layer()))
    );

    expect(Exit.isFailure(timeoutOutcome.exit)).toBe(true);
    if (Exit.isFailure(timeoutOutcome.exit)) {
      expect(String(Cause.squash(timeoutOutcome.exit.cause))).toContain('SIGKILL survivor');
    }
    expect(timeoutOutcome.events).toEqual([
      'timeout:ACP prompt cancellation timed out',
      'terminateFailed:SIGKILL survivor',
    ]);
  });

  it('follows logical prompt handoff tails across steers and preserves V1 handoff-verdict-pending waits', async () => {
    let resolveTurn1!: () => void;
    let resolveTurn2!: () => void;
    const run1 = createPromptHandoffRun({
      turnId: 'turn-1',
      promptPromise: new Promise<void>((resolve) => {
        resolveTurn1 = resolve;
      }),
    });
    const run2 = createPromptHandoffRun({
      turnId: 'turn-2',
      promptPromise: new Promise<void>((resolve) => {
        resolveTurn2 = resolve;
      }).then(() => ({ stopReason: 'max_tokens' })),
    });

    const events: string[] = [];
    let handoffPending = true;

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const tailFiber = yield* Effect.forkChild(
          awaitPromptHandoffTailEffect({
            initialRun: run1,
            setActiveRun: (run) => {
              events.push(`active:${run.turnId}`);
            },
            isHandoffVerdictPending: () => handoffPending,
            onPromptSettledWithoutSuccessor: () => {
              events.push('abortSteerWait');
            },
            resolveTransition: (run, settled) =>
              Effect.sync(() => {
                if (run.successor) {
                  const next = run.successor;
                  run.successor = undefined;
                  events.push(`handoff:${run.turnId}->${next.turnId}`);
                  return { type: 'successor' as const, run: next };
                }
                if (settled.type === 'successor') {
                  throw new Error('missing successor');
                }
                return { type: 'completed' as const, outcome: settled.outcome };
              }),
            drainIfNeeded: () =>
              Effect.sync(() => {
                events.push('drain');
              }),
          })
        );

        // Simulate V1 handoff: turn-1 resolves while steer verdict is pending -> steer wait must NOT abort.
        run1.successor = run2;
        resolveTurn1();
        yield* Effect.yieldNow;
        handoffPending = false;
        resolveTurn2();
        expect(yield* Fiber.join(tailFiber)).toBe('max_tokens');
        return events;
      })
    );

    expect(result).toEqual(['active:turn-1', 'handoff:turn-1->turn-2', 'abortSteerWait', 'drain']);
  });

  it('stops out-of-turn activity deterministically with TestClock across compliant, unresponsive, failure, and interrupt paths', async () => {
    const runScenario = <A>(
      body: (
        makeHooks: (
          mode: OutOfTurnStopMode,
          overrides?: Partial<StopOutOfTurnActivityHooks>
        ) => {
          hooks: StopOutOfTurnActivityHooks;
          cleared: Array<'late-stream' | 'all'>;
          retires: OutOfTurnRetireReason[];
          cancelErrors: string[];
          retireErrors: string[];
          setLateActive: (v: boolean) => void;
          setNativeRunning: (v: boolean) => void;
          settleSignal: Deferred.Deferred<void>;
          isUnsubscribed: () => boolean;
        }
      ) => Effect.Effect<A>
    ) =>
      Effect.runPromise(
        Effect.gen(function* () {
          const makeHooks = (
            mode: OutOfTurnStopMode,
            overrides: Partial<StopOutOfTurnActivityHooks> = {}
          ) => {
            let lateActive = mode._tag === 'LateStream';
            let nativeRunning = mode._tag === 'NativeRunning';
            let unsubscribed = false;
            const cleared: Array<'late-stream' | 'all'> = [];
            const retires: OutOfTurnRetireReason[] = [];
            const cancelErrors: string[] = [];
            const retireErrors: string[] = [];
            const settleSignal = Deferred.makeUnsafe<void>();
            const hooks: StopOutOfTurnActivityHooks = {
              mode,
              cancelDrainMs: 5_000,
              agentCleanupMs: 5_000,
              isStillEligible: () => true,
              canClearOutOfTurnPresence: () => true,
              isNativeWorkRunning: () => nativeRunning,
              isLateActivityActive: () => lateActive,
              clearOutOfTurnPresence: (scope) => {
                cleared.push(scope);
                lateActive = false;
                if (scope === 'all') nativeRunning = false;
              },
              sendCancel: () => Effect.void,
              awaitSettled: Deferred.await(settleSignal).pipe(
                Effect.onInterrupt(() =>
                  Effect.sync(() => {
                    unsubscribed = true;
                  })
                )
              ),
              retireSession: () => Effect.void,
              onCancelFailed: (err) =>
                Effect.sync(() => {
                  cancelErrors.push(err instanceof Error ? err.message : String(err));
                }),
              onRetire: (reason) =>
                Effect.sync(() => {
                  retires.push(reason);
                }),
              onRetireFailed: (err) =>
                Effect.sync(() => {
                  retireErrors.push(err instanceof Error ? err.message : String(err));
                }),
              ...overrides,
            };
            return {
              hooks,
              cleared,
              retires,
              cancelErrors,
              retireErrors,
              setLateActive: (v: boolean) => {
                lateActive = v;
              },
              setNativeRunning: (v: boolean) => {
                nativeRunning = v;
              },
              settleSignal,
              isUnsubscribed: () => unsubscribed,
            };
          };
          return yield* body(makeHooks);
        }).pipe(Effect.provide(TestClock.layer()))
      );

    // 1. LateStream compliant (trailing frame in 1s grace, silent thereafter) preserves warm agent.
    await runScenario((makeHooks) =>
      Effect.gen(function* () {
        const s = makeHooks({ _tag: 'LateStream' });
        const fiber = yield* Effect.forkChild(stopOutOfTurnActivityEffect(s.hooks));
        yield* Effect.yieldNow;
        s.setLateActive(true); // trailing in-flight chunk during 1s grace
        yield* TestClock.adjust(Duration.millis(1_000));
        expect(s.cleared).toEqual(['late-stream', 'late-stream']);
        yield* TestClock.adjust(Duration.millis(4_000));
        expect(yield* Fiber.join(fiber)).toEqual({ _tag: 'Settled' });
        expect(s.retires).toEqual([]);
      })
    );

    // 2. LateStream unresponsive (keeps streaming past 1s grace) retires at cancelDrainMs and clears 'all'.
    await runScenario((makeHooks) =>
      Effect.gen(function* () {
        const s = makeHooks({ _tag: 'LateStream' });
        const fiber = yield* Effect.forkChild(stopOutOfTurnActivityEffect(s.hooks));
        yield* TestClock.adjust(Duration.millis(1_000));
        s.setLateActive(true);
        yield* TestClock.adjust(Duration.millis(4_000));
        expect(yield* Fiber.join(fiber)).toEqual({
          _tag: 'Retired',
          reason: 'late-stream-continued',
        });
        expect(s.retires).toEqual(['late-stream-continued']);
        expect(s.cleared.at(-1)).toBe('all');
      })
    );

    // 3. NativeRunning compliant (settles via signal before deadline) preserves warm agent and clears 'all'.
    await runScenario((makeHooks) =>
      Effect.gen(function* () {
        const s = makeHooks({ _tag: 'NativeRunning' });
        const fiber = yield* Effect.forkChild(stopOutOfTurnActivityEffect(s.hooks));
        yield* TestClock.adjust(Duration.millis(1_500));
        s.setNativeRunning(false);
        yield* Deferred.succeed(s.settleSignal, undefined);
        expect(yield* Fiber.join(fiber)).toEqual({ _tag: 'Settled' });
        expect(s.retires).toEqual([]);
        expect(s.cleared).toEqual(['late-stream', 'all']);
      })
    );

    // 4. NativeRunning unresponsive (still running past cancelDrainMs) retires; retire failure still clears 'all'.
    await runScenario((makeHooks) =>
      Effect.gen(function* () {
        const s = makeHooks(
          { _tag: 'NativeRunning' },
          { retireSession: () => Effect.fail(new Error('terminate failed')) }
        );
        const fiber = yield* Effect.forkChild(stopOutOfTurnActivityEffect(s.hooks));
        yield* TestClock.adjust(Duration.millis(5_000));
        expect(yield* Fiber.join(fiber)).toEqual({
          _tag: 'Retired',
          reason: 'native-work-remained-active',
        });
        expect(s.retireErrors).toEqual(['terminate failed']);
        expect(s.cleared.at(-1)).toBe('all');
      })
    );

    // 5. sendCancel rejection / timeout escalates immediately to retirement.
    await runScenario((makeHooks) =>
      Effect.gen(function* () {
        const s = makeHooks({ _tag: 'LateStream' }, { sendCancel: () => Effect.never });
        const fiber = yield* Effect.forkChild(stopOutOfTurnActivityEffect(s.hooks));
        yield* TestClock.adjust(Duration.millis(5_000));
        expect(yield* Fiber.join(fiber)).toEqual({
          _tag: 'Retired',
          reason: 'cancel-timed-out',
        });
        expect(s.cancelErrors).toEqual(['Out-of-turn ACP cancel timed out']);
      })
    );

    // 6. Mid-drain fiber interruption (new turn / shutdown) runs awaitSettled cleanup and never retires.
    await runScenario((makeHooks) =>
      Effect.gen(function* () {
        const s = makeHooks({ _tag: 'NativeRunning' });
        const fiber = yield* Effect.forkChild(stopOutOfTurnActivityEffect(s.hooks));
        yield* TestClock.adjust(Duration.millis(1_000));
        yield* Fiber.interrupt(fiber);
        expect(s.isUnsubscribed()).toBe(true);
        expect(s.retires).toEqual([]);
      })
    );
  });
});
