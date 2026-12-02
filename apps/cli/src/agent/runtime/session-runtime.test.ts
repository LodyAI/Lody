/**
 * Deterministic `TestClock` unit suite for L3 `AgentSessionRuntime`:
 * deadlines, transport retries, reactive activity deduplication, atomic
 * unblock-before-join shutdown, single-active-turn fast-idle race, and abort wakeup.
 */

import {
  asAgentWireSessionId,
  childSessionScope,
  rootSessionScope,
  type SessionActivitySnapshot,
} from '@lody/shared/agent-domain';
import { Deferred, Effect, Exit, Fiber, Layer, Ref, Stream } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'vitest';
import {
  AgentOperationTimeoutError,
  AgentRuntimeClosedError,
  AgentSessionRuntime,
  AgentTurnAbortedError,
  AgentTurnAlreadyActiveError,
  withAgentTransportRetry,
  withBoundedAgentOperation,
} from './session-runtime';

const makeRuntimeTestLayer = (lodySessionId = 'lody-sess-1') =>
  AgentSessionRuntime.layer({ lodySessionId }).pipe(Layer.provideMerge(TestClock.layer()));

describe('withBoundedAgentOperation and withAgentTransportRetry (TestClock)', () => {
  it('bounds operation deadlines with periodic warnings and stops warnings after early completion', async () => {
    const timeoutLogs: string[] = [];
    const timeoutExit = await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(
          withBoundedAgentOperation(Effect.never, {
            sessionId: 'sess-timeout',
            operationName: 'connection.initialize',
            timeoutMs: 25_000,
            warningIntervalMs: 10_000,
            diagnostics: {
              debug: (msg) => timeoutLogs.push(msg),
              warn: (msg) => timeoutLogs.push(msg),
            },
          })
        );

        yield* TestClock.adjust(10_000);
        expect(timeoutLogs).toHaveLength(1);
        yield* TestClock.adjust(10_000);
        expect(timeoutLogs).toHaveLength(2);
        yield* TestClock.adjust(5_000);
        return yield* Fiber.await(fiber);
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer()))
    );

    expect(Exit.isFailure(timeoutExit)).toBe(true);
    if (Exit.isFailure(timeoutExit)) {
      const err = Exit.findErrorOption(timeoutExit);
      expect(err._tag).toBe('Some');
      if (err._tag === 'Some') {
        expect(err.value).toBeInstanceOf(AgentOperationTimeoutError);
        expect(err.value).toMatchObject({
          operationName: 'connection.initialize',
          timeoutMs: 25_000,
          sessionId: 'sess-timeout',
        });
      }
    }

    const fastLogs: string[] = [];
    const fastResult = await Effect.runPromise(
      Effect.gen(function* () {
        const gate = yield* Deferred.make<string>();
        const fiber = yield* Effect.forkChild(
          withBoundedAgentOperation(Deferred.await(gate), {
            sessionId: 'sess-fast',
            operationName: 'connection.newSession',
            timeoutMs: 30_000,
            warningIntervalMs: 10_000,
            diagnostics: {
              debug: (msg) => fastLogs.push(msg),
              warn: (msg) => fastLogs.push(msg),
            },
          })
        );

        yield* TestClock.adjust(4_000);
        yield* Deferred.succeed(gate, 'session-ready');
        const value = yield* Fiber.join(fiber);
        yield* TestClock.adjust(60_000);
        return value;
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer()))
    );

    expect(fastResult).toBe('session-ready');
    expect(fastLogs).toEqual([]);
  });

  it('retries transient transport errors with linear TestClock backoff and fails fast on protocol errors', async () => {
    const logs: string[] = [];
    const finals: Array<{ op: string; err: unknown }> = [];

    const recovered = await Effect.runPromise(
      Effect.gen(function* () {
        const attempts = yield* Ref.make(0);
        const fiber = yield* Effect.forkChild(
          withAgentTransportRetry(
            Effect.gen(function* () {
              const current = yield* Ref.updateAndGet(attempts, (n) => n + 1);
              if (current < 3) {
                return yield* Effect.fail(new Error('ProcessTransport is not ready for writing'));
              }
              return 'applied' as const;
            }),
            {
              sessionId: 'sess-retry',
              operationName: 'setSessionConfigOption',
              maxRetries: 2,
              diagnostics: {
                debug: (m) => logs.push(m),
                warn: (m) => logs.push(m),
                onTransportFailureFinal: (op, err) => finals.push({ op, err }),
              },
            }
          )
        );

        yield* TestClock.adjust(100);
        yield* TestClock.adjust(200);
        return yield* Fiber.join(fiber);
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer()))
    );

    expect(recovered).toBe('applied');
    expect(logs).toHaveLength(2);
    expect(finals).toEqual([]);

    const exhausted = await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(
          withAgentTransportRetry(Effect.fail(new Error('transport closed temporarily')), {
            sessionId: 'sess-retry',
            operationName: 'setSessionMode',
            maxRetries: 1,
            diagnostics: {
              debug: (m) => logs.push(m),
              warn: (m) => logs.push(m),
              onTransportFailureFinal: (op, err) => finals.push({ op, err }),
            },
          })
        );
        yield* TestClock.adjust(100);
        return yield* Fiber.join(fiber);
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer()))
    );

    expect(exhausted).toBeUndefined();
    expect(finals).toHaveLength(1);
    expect(finals[0]?.op).toBe('setSessionMode');

    const nonTransientExit = await Effect.runPromise(
      Effect.exit(
        withAgentTransportRetry(
          Effect.fail(Object.assign(new Error('Invalid Request'), { code: -32600 })),
          {
            sessionId: 'sess-retry',
            operationName: 'setSessionModel',
            maxRetries: 2,
          }
        ).pipe(Effect.provide(TestClock.layer()))
      )
    );
    expect(Exit.isFailure(nonTransientExit)).toBe(true);
  });
});

describe('AgentSessionRuntime state, reactive SubscriptionRef, and unblock-before-join shutdown', () => {
  it('publishes deduplicated root activity snapshots and wakes command waiters via Deferred', async () => {
    const wire1 = asAgentWireSessionId('wire-1');
    const detachedWire = asAgentWireSessionId('detached-wire');
    const child1 = asAgentWireSessionId('child-1');

    const snapshots = await Effect.runPromise(
      Effect.gen(function* () {
        const rt = yield* AgentSessionRuntime;
        const observed: SessionActivitySnapshot[] = [];

        const collector = yield* Stream.runForEach(
          rt.activityChanges.pipe(Stream.drop(1)),
          (snap) =>
            Effect.sync(() => {
              observed.push(snap);
            })
        ).pipe(Effect.forkScoped);

        yield* TestClock.adjust(0);
        yield* rt.resetSessionStartup;

        const cmdWaiter = yield* Effect.forkChild(rt.waitForAvailableCommands(5_000));
        yield* TestClock.adjust(0);

        /** Commands arriving BEFORE setActiveWireSession (during session/new or session/load) are retained. */
        yield* rt.ingestEvent({
          kind: 'commands_updated',
          scope: rootSessionScope(wire1),
          commands: [{ kind: 'command', name: 'compact', description: 'Compact context' }],
        });
        yield* rt.setActiveWireSession(wire1, '/workspace');

        const resolvedCommands = yield* Fiber.join(cmdWaiter);
        expect(resolvedCommands).toEqual([
          { kind: 'command', name: 'compact', description: 'Compact context' },
        ]);

        yield* rt.ingestEvent({
          kind: 'activity_changed',
          scope: rootSessionScope(wire1),
          snapshot: { state: 'running', background: [] },
        });
        /** Duplicate snapshot must be suppressed. */
        yield* rt.ingestEvent({
          kind: 'activity_changed',
          scope: rootSessionScope(wire1),
          snapshot: { state: 'running', background: [] },
        });
        /** Child-session activity must not overwrite root activityRef. */
        yield* rt.ingestEvent({
          kind: 'activity_changed',
          scope: childSessionScope(rootSessionScope(wire1), child1),
          snapshot: { state: 'idle', background: [] },
        });
        /** Detached wire session must be ignored. */
        yield* rt.ingestEvent({
          kind: 'activity_changed',
          scope: rootSessionScope(detachedWire),
          snapshot: { state: 'idle', background: [] },
        });
        yield* rt.ingestEvent({
          kind: 'activity_changed',
          scope: rootSessionScope(wire1),
          snapshot: {
            state: 'idle',
            background: [{ kind: 'subagent', id: 'sub-1', title: 'Researcher' }],
          },
        });
        yield* rt.ingestEvent({
          kind: 'activity_changed',
          scope: rootSessionScope(wire1),
          snapshot: { state: 'idle', background: [] },
        });

        yield* TestClock.adjust(0);
        yield* Fiber.interrupt(collector);
        return observed;
      }).pipe(Effect.scoped, Effect.provide(makeRuntimeTestLayer()))
    );

    expect(snapshots).toEqual([
      { state: 'running', background: [] },
      { state: 'idle', background: [{ kind: 'subagent', id: 'sub-1', title: 'Researcher' }] },
      { state: 'idle', background: [] },
    ]);
  });

  it('executes atomic unblock-before-join shutdown in bounded order and memoizes concurrent calls', async () => {
    const sequence: string[] = [];

    await Effect.runPromise(
      Effect.gen(function* () {
        const rt = yield* AgentSessionRuntime;
        const transportClosed = yield* Deferred.make<void>();

        const inFlight = yield* Effect.forkChild(
          rt.trackRawExecution(
            Effect.gen(function* () {
              sequence.push('execution:start');
              yield* Deferred.await(transportClosed);
              sequence.push('execution:unblocked');
              return 'done';
            })
          )
        );
        yield* TestClock.adjust(0);
        expect(yield* rt.hasPendingExecutions).toBe(true);

        const hooks = {
          drainBudgetMs: 1_500,
          closeProtocolSession: () =>
            Effect.sync(() => {
              sequence.push('hook:closeProtocolSession');
            }),
          closeWireTransport: () =>
            Effect.gen(function* () {
              sequence.push('hook:closeWireTransport');
              yield* Deferred.succeed(transportClosed, undefined);
            }),
        };

        const s1 = yield* Effect.forkChild(rt.shutdown(hooks));
        const s2 = yield* Effect.forkChild(rt.shutdown(hooks));
        yield* TestClock.adjust(0);

        /** New executions after shutdown starts must fail immediately with AgentRuntimeClosedError. */
        const rejectedExit = yield* Effect.exit(rt.trackRawExecution(Effect.succeed('late')));
        expect(Exit.isFailure(rejectedExit)).toBe(true);
        if (Exit.isFailure(rejectedExit)) {
          const errOpt = Exit.findErrorOption(rejectedExit);
          expect(errOpt._tag).toBe('Some');
          if (errOpt._tag === 'Some') {
            expect(errOpt.value).toBeInstanceOf(AgentRuntimeClosedError);
          }
        }

        /** Before drainBudgetMs elapses, close hooks have not fired yet. */
        yield* TestClock.adjust(1_000);
        expect(sequence).toEqual(['execution:start']);

        /** Advancing past drainBudgetMs triggers closeProtocolSession -> closeWireTransport -> final join. */
        yield* TestClock.adjust(500);
        yield* Fiber.join(s1);
        yield* Fiber.join(s2);
        yield* Fiber.join(inFlight);
        expect(yield* rt.isClosed).toBe(true);
        expect(yield* rt.hasPendingExecutions).toBe(false);
      }).pipe(Effect.scoped, Effect.provide(makeRuntimeTestLayer()))
    );

    expect(sequence).toEqual([
      'execution:start',
      'hook:closeProtocolSession',
      'hook:closeWireTransport',
      'execution:unblocked',
    ]);
  });
});

describe('AgentSessionRuntime submitForegroundTurn state machine', () => {
  it('handles 0-chunk fast-idle race, ignores subagent idle, and rejects overlapping foreground turns', async () => {
    const rootId = asAgentWireSessionId('v2-turn-1');
    const scope = rootSessionScope(rootId);
    const subScope = childSessionScope(scope, asAgentWireSessionId('v2-sub-1'));

    const snapshot = await Effect.runPromise(
      Effect.gen(function* () {
        const rt = yield* AgentSessionRuntime;
        yield* rt.setActiveWireSession(rootId, '/workspace');

        /** Case 1: `state_update(idle)` arrives INSIDE `submitEffect` (0-chunk fast turn race). */
        const fastIdle = yield* rt.submitForegroundTurn({
          scope,
          submitEffect: Effect.gen(function* () {
            /** Overlapping foreground turn must fail with AgentTurnAlreadyActiveError. */
            const overlapExit = yield* Effect.exit(
              rt.submitForegroundTurn({
                scope,
                submitEffect: Effect.succeed({ status: 'inserted' as const }),
              })
            );
            expect(Exit.isFailure(overlapExit)).toBe(true);
            if (Exit.isFailure(overlapExit)) {
              const err = Exit.findErrorOption(overlapExit);
              expect(err._tag).toBe('Some');
              if (err._tag === 'Some') {
                expect(err.value).toBeInstanceOf(AgentTurnAlreadyActiveError);
              }
            }

            yield* rt.ingestEvent({
              kind: 'activity_changed',
              scope: subScope,
              snapshot: { state: 'idle', stopReason: 'end_turn', background: [] },
            });
            yield* rt.ingestEvent({
              kind: 'activity_changed',
              scope,
              snapshot: { state: 'idle', stopReason: 'max_tokens', background: [] },
            });
            return { status: 'inserted' as const, messageId: 'msg-fast-1' };
          }),
        });
        expect(fastIdle).toEqual({ state: 'idle', stopReason: 'max_tokens', background: [] });

        const store = yield* rt.ingestEvent({
          kind: 'message_chunk',
          scope,
          role: 'user',
          messageId: 'msg-fast-1',
          block: { type: 'text', text: 'echoed user prompt' },
        });
        expect(
          store.partitions.get(rootId)?.messages.get('msg-fast-1')?.isAcknowledgedLocalEcho
        ).toBe(true);

        return fastIdle;
      }).pipe(Effect.provide(makeRuntimeTestLayer('lody-turn-1')))
    );

    expect(snapshot.state).toBe('idle');
    if (snapshot.state === 'idle') {
      expect(snapshot.stopReason).toBe('max_tokens');
    }
  });

  it('unblocks active submitForegroundTurn waiter immediately on abortActiveTurns', async () => {
    const rootId = asAgentWireSessionId('v2-turn-abort');
    const scope = rootSessionScope(rootId);

    const exit = await Effect.runPromise(
      Effect.gen(function* () {
        const rt = yield* AgentSessionRuntime;
        yield* rt.setActiveWireSession(rootId, '/workspace');
        const insertedGate = yield* Deferred.make<void>();

        const turnFiber = yield* Effect.forkChild(
          rt.submitForegroundTurn({
            scope,
            submitEffect: Effect.succeed({
              status: 'inserted' as const,
              messageId: 'msg-abort-1',
            }),
            onOutcome: () => Deferred.succeed(insertedGate, undefined).pipe(Effect.asVoid),
          })
        );

        yield* Deferred.await(insertedGate);
        yield* rt.abortActiveTurns(new Error('peer stdio closed unexpectedly'));
        return yield* Fiber.await(turnFiber);
      }).pipe(Effect.scoped, Effect.provide(makeRuntimeTestLayer('lody-turn-abort')))
    );

    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const err = Exit.findErrorOption(exit);
      expect(err._tag).toBe('Some');
      if (err._tag === 'Some') {
        expect(err.value).toBeInstanceOf(AgentTurnAbortedError);
      }
    }
  });
});
