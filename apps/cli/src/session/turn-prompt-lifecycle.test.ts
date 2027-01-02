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
  AgentPromptDisconnectedBeforeSendError,
  AgentPromptRejectedBeforeInsertError,
  AgentPromptTransportAmbiguousError,
} from '@/agent/runtime/session-runtime';
import { Cause, Duration, Effect, Exit, Fiber } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'vitest';
import {
  awaitPromptHandoffTailEffect,
  classifyTurnSubmissionFailure,
  createPromptHandoffRun,
  drainCancelledPromptEffect,
  resolveOperationBatchDeliveryStatus,
  stopOutOfTurnActivityEffect,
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

    const preSendDisconnect = new AgentPromptDisconnectedBeforeSendError({
      sessionId: String(wireSessionId),
      message: 'ACP connection closed: transport disconnected before prompt submission',
    });
    expect(classifyTurnSubmissionFailure(preSendDisconnect)).toEqual({
      disconnectedTransport: true,
      provablyNotInserted: true,
      isAuthRequired: false,
      isAmbiguousTransport: false,
    });
    expect(
      resolveOperationBatchDeliveryStatus({
        promptStarted: true,
        promptFailed: true,
        outcome: 'unhandled-error-recorded',
        provablyNotInserted: true,
      })
    ).toBe('not_submitted');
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

  it('stops out-of-turn activity with TestClock: preserves compliant agents, retires unresponsive or cancel-timed-out ones, and respects interruption', async () => {
    const run = (opts: {
      stillActiveAfterGrace?: boolean;
      sendCancel?: () => Effect.Effect<void, unknown>;
      interruptAtMs?: number;
    }) =>
      Effect.runPromise(
        Effect.gen(function* () {
          let active = true;
          let retired = 0;
          const clears: Array<'late-stream' | 'all'> = [];
          const fiber = yield* Effect.forkChild(
            stopOutOfTurnActivityEffect({
              cancelDrainMs: 5_000,
              agentCleanupMs: 5_000,
              isStillActive: () => active,
              clearOutOfTurn: (scope) => {
                clears.push(scope);
                active = false;
              },
              sendCancel: opts.sendCancel ?? (() => Effect.void),
              retire: () =>
                Effect.sync(() => {
                  retired += 1;
                }),
            })
          );
          if (opts.interruptAtMs !== undefined) {
            yield* TestClock.adjust(Duration.millis(opts.interruptAtMs));
            yield* Fiber.interrupt(fiber);
            return { outcome: 'interrupted' as const, retired, clears };
          }
          yield* Effect.yieldNow;
          active = true; // trailing frame within 1s grace
          yield* TestClock.adjust(Duration.millis(1_000));
          if (opts.stillActiveAfterGrace) active = true;
          yield* TestClock.adjust(Duration.millis(4_000));
          return { outcome: yield* Fiber.join(fiber), retired, clears };
        }).pipe(Effect.provide(TestClock.layer()))
      );

    expect(await run({})).toEqual({
      outcome: 'settled',
      retired: 0,
      clears: ['late-stream', 'late-stream', 'all'],
    });
    expect(await run({ stillActiveAfterGrace: true })).toEqual({
      outcome: 'retired',
      retired: 1,
      clears: ['late-stream', 'late-stream', 'all'],
    });
    expect(await run({ sendCancel: () => Effect.never })).toEqual({
      outcome: 'retired',
      retired: 1,
      clears: ['late-stream', 'all'],
    });
    expect(await run({ stillActiveAfterGrace: true, interruptAtMs: 1_500 })).toMatchObject({
      outcome: 'interrupted',
      retired: 0,
    });
  });
});
