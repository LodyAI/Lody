/**
 * Deterministic `TestClock` unit suite for L3 `AgentSessionRuntime`:
 * deadlines, `Schedule` transport retries, reactive activity deduplication,
 * bounded unblock-before-join shutdown, steer barrier auto-release,
 * single-active-turn fast-idle race, and abort wakeup.
 */

import {
  INITIAL_SESSION_ACTIVITY_SNAPSHOT,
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
  AgentPromptRejectedBeforeInsertError,
  AgentPromptTransportAmbiguousError,
  AgentRuntimeClosedError,
  AgentSessionRuntime,
  AgentTurnAbortedError,
  AgentTurnAlreadyActiveError,
  getSubmissionOutcomeFromError,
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
                debug: () => {},
                warn: () => {},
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
    expect(finals).toEqual([]);

    const exhausted = await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(
          withAgentTransportRetry(Effect.fail(new Error('transport closed temporarily')), {
            sessionId: 'sess-retry',
            operationName: 'setSessionMode',
            maxRetries: 1,
            diagnostics: {
              debug: () => {},
              warn: () => {},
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

describe('AgentSessionRuntime state, reactive SubscriptionRef, and bounded shutdown', () => {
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

        yield* rt.ingestEvent({
          kind: 'commands_updated',
          scope: rootSessionScope(wire1),
          commands: [{ kind: 'command', name: 'compact', description: 'Compact context' }],
        });
        yield* rt.ingestEvent({
          kind: 'activity_changed',
          authority: 'advisory',
          scope: rootSessionScope(wire1),
          snapshot: { state: 'idle', background: [{ kind: 'tool_call', id: 'v1-bg-startup' }] },
        });
        yield* rt.setActiveWireSession(wire1);

        expect(rt.activityRef.value).toEqual({
          state: 'idle',
          background: [{ kind: 'tool_call', id: 'v1-bg-startup' }],
        });
        const resolvedCommands = yield* Fiber.join(cmdWaiter);
        expect(resolvedCommands).toEqual([
          { kind: 'command', name: 'compact', description: 'Compact context' },
        ]);

        yield* rt.ingestEvent({
          kind: 'activity_changed',
          authority: 'protocol',
          scope: rootSessionScope(wire1),
          snapshot: { state: 'running', background: [] },
        });
        yield* rt.ingestEvent({
          kind: 'activity_changed',
          authority: 'protocol',
          scope: rootSessionScope(wire1),
          snapshot: { state: 'running', background: [] },
        });
        yield* rt.ingestEvent({
          kind: 'activity_changed',
          authority: 'protocol',
          scope: childSessionScope(rootSessionScope(wire1), child1),
          snapshot: { state: 'idle', background: [] },
        });
        yield* rt.ingestEvent({
          kind: 'activity_changed',
          authority: 'protocol',
          scope: rootSessionScope(detachedWire),
          snapshot: { state: 'idle', background: [] },
        });
        yield* rt.ingestEvent({
          kind: 'activity_changed',
          authority: 'protocol',
          scope: rootSessionScope(wire1),
          snapshot: {
            state: 'idle',
            background: [{ kind: 'subagent', id: 'sub-1', title: 'Researcher' }],
          },
        });
        yield* rt.ingestEvent({
          kind: 'activity_changed',
          authority: 'protocol',
          scope: rootSessionScope(wire1),
          snapshot: { state: 'idle', background: [] },
        });
        yield* rt.setActiveWireSession(asAgentWireSessionId('wire-2'));
        expect(rt.activityRef.value).toEqual(INITIAL_SESSION_ACTIVITY_SNAPSHOT);
        expect(yield* rt.getAvailableCommands).toBeUndefined();

        yield* TestClock.adjust(0);
        yield* Fiber.interrupt(collector);
        return observed;
      }).pipe(Effect.scoped, Effect.provide(makeRuntimeTestLayer()))
    );

    expect(snapshots).toEqual([
      { state: 'idle', background: [{ kind: 'tool_call', id: 'v1-bg-startup' }] },
      { state: 'running', background: [] },
      { state: 'idle', background: [{ kind: 'subagent', id: 'sub-1', title: 'Researcher' }] },
      { state: 'idle', background: [] },
      INITIAL_SESSION_ACTIVITY_SNAPSHOT,
    ]);
  });

  it('executes bounded unblock-before-join shutdown even when close hooks hang and memoizes concurrent calls', async () => {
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
          closeProtocolSessionTimeoutMs: 500,
          closeProtocolSession: () =>
            Effect.gen(function* () {
              sequence.push('hook:closeProtocolSession:hung');
              yield* Effect.never;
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

        const rejectedExit = yield* Effect.exit(rt.trackRawExecution(Effect.succeed('late')));
        expect(Exit.isFailure(rejectedExit)).toBe(true);
        if (Exit.isFailure(rejectedExit)) {
          const errOpt = Exit.findErrorOption(rejectedExit);
          expect(errOpt._tag).toBe('Some');
          if (errOpt._tag === 'Some') {
            expect(errOpt.value).toBeInstanceOf(AgentRuntimeClosedError);
          }
        }

        yield* TestClock.adjust(1_000);
        expect(sequence).toEqual(['execution:start']);

        /** Drain expires (500ms more) -> closeProtocolSession starts & times out after 500ms -> closeWireTransport runs. */
        yield* TestClock.adjust(500);
        expect(sequence).toEqual(['execution:start', 'hook:closeProtocolSession:hung']);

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
      'hook:closeProtocolSession:hung',
      'hook:closeWireTransport',
      'execution:unblocked',
    ]);
  });

  it('auto-releases steerBarrierRef on abortActiveTurns and tracks ForkCursorStore cursors', async () => {
    const rootId = asAgentWireSessionId('wire-barrier');

    await Effect.runPromise(
      Effect.gen(function* () {
        const rt = yield* AgentSessionRuntime;
        yield* rt.setActiveWireSession(rootId);
        yield* rt.ingestEvent({
          kind: 'cursor_updated',
          scope: rootSessionScope(rootId),
          cursorId: 'cur-1',
          targetType: 'turn',
          targetId: 'turn-1',
          canFork: true,
        });
        expect(yield* rt.resolveForkCursorId(rootId, 'turn-1')).toBe('cur-1');

        const barrierInstalled = yield* Deferred.make<void>();
        const holder = yield* Effect.forkChild(
          rt.withSteerBarrier(
            Effect.gen(function* () {
              yield* Deferred.succeed(barrierInstalled, undefined);
              yield* Effect.never;
            })
          )
        );
        yield* Deferred.await(barrierInstalled);

        const waiter = yield* Effect.forkChild(rt.awaitSteerBarrier);
        yield* TestClock.adjust(0);
        yield* rt.abortActiveTurns(new Error('peer closed'));
        yield* Fiber.join(waiter);
        yield* Fiber.interrupt(holder);

        yield* rt.setActiveWireSession(rootId, true);
        expect(yield* rt.resolveForkCursorId(rootId, 'turn-1')).toBeUndefined();
      }).pipe(Effect.scoped, Effect.provide(makeRuntimeTestLayer()))
    );
  });
});

describe('AgentSessionRuntime submitForegroundTurn state machine', () => {
  it('handles 0-chunk fast-idle race, ignores subagent idle, rejects overlap, and classifies SubmissionOutcome errors', async () => {
    const rootId = asAgentWireSessionId('v2-turn-1');
    const scope = rootSessionScope(rootId);
    const subScope = childSessionScope(scope, asAgentWireSessionId('v2-sub-1'));

    const snapshot = await Effect.runPromise(
      Effect.gen(function* () {
        const rt = yield* AgentSessionRuntime;
        yield* rt.setActiveWireSession(rootId);

        const fastIdle = yield* rt.submitForegroundTurn({
          scope,
          submitEffect: Effect.gen(function* () {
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
              authority: 'protocol',
              scope: subScope,
              snapshot: { state: 'idle', stopReason: 'end_turn', background: [] },
            });
            yield* rt.ingestEvent({
              kind: 'activity_changed',
              authority: 'protocol',
              scope,
              snapshot: { state: 'idle', stopReason: 'max_tokens', background: [] },
            });
            return { status: 'inserted' as const, messageId: 'msg-fast-1' };
          }),
        });
        return fastIdle;
      }).pipe(Effect.provide(makeRuntimeTestLayer('lody-turn-1')))
    );

    expect(snapshot).toEqual({ state: 'idle', stopReason: 'max_tokens', background: [] });

    expect(
      getSubmissionOutcomeFromError(
        new Error('wrapped', {
          cause: new AgentPromptRejectedBeforeInsertError({
            sessionId: rootId,
            code: -32000,
            reason: 'Auth required',
            isAuthRequired: true,
          }),
        })
      )
    ).toEqual({
      status: 'rejected_before_insert',
      code: -32000,
      reason: 'Auth required',
      isAuthRequired: true,
    });
    expect(
      getSubmissionOutcomeFromError(
        new AgentPromptTransportAmbiguousError({
          sessionId: rootId,
          message: 'stdio closed',
        })
      )
    ).toEqual({
      status: 'transport_ambiguous',
      message: 'stdio closed',
      cause: undefined,
    });
  });

  it('unblocks active submitForegroundTurn waiter immediately on abortActiveTurns', async () => {
    const rootId = asAgentWireSessionId('v2-turn-abort');
    const scope = rootSessionScope(rootId);

    const exit = await Effect.runPromise(
      Effect.gen(function* () {
        const rt = yield* AgentSessionRuntime;
        yield* rt.setActiveWireSession(rootId);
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
        yield* rt.ingestEvent({
          kind: 'activity_changed',
          authority: 'protocol',
          scope,
          snapshot: { state: 'running', background: [] },
        });
        expect(rt.activityRef.value).toEqual({ state: 'running', background: [] });
        yield* rt.abortActiveTurns(new Error('peer stdio closed unexpectedly'));
        expect(rt.activityRef.value).toEqual(INITIAL_SESSION_ACTIVITY_SNAPSHOT);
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

  it('auto-registers inserted messageId on submitForegroundTurn to suppress live user echoes and clears on replay reset', async () => {
    const rootId = asAgentWireSessionId('v2-turn-echo');
    const scope = rootSessionScope(rootId);

    const results = await Effect.runPromise(
      Effect.gen(function* () {
        const rt = yield* AgentSessionRuntime;
        yield* rt.setActiveWireSession(rootId);
        const insertedGate = yield* Deferred.make<void>();

        const turnFiber = yield* Effect.forkChild(
          rt.submitForegroundTurn({
            scope,
            submitEffect: Effect.succeed({
              status: 'inserted' as const,
              messageId: 'msg-echo-42',
            }),
            onOutcome: () => Deferred.succeed(insertedGate, undefined).pipe(Effect.asVoid),
          })
        );

        yield* Deferred.await(insertedGate);
        const liveEcho = yield* rt.ingestEvent({
          kind: 'message_upserted',
          scope,
          role: 'user',
          messageId: 'msg-echo-42',
          content: [{ type: 'text', text: 'echoed prompt' }],
        });
        yield* rt.ingestEvent({
          kind: 'activity_changed',
          authority: 'protocol',
          scope,
          snapshot: { state: 'idle', stopReason: 'end_turn', background: [] },
        });
        yield* Fiber.await(turnFiber);

        // Replay reset clears acknowledged echo IDs so history replay passes through.
        yield* rt.setActiveWireSession(rootId, true);
        const replayed = yield* rt.ingestEvent({
          kind: 'message_upserted',
          scope,
          role: 'user',
          messageId: 'msg-echo-42',
          content: [{ type: 'text', text: 'replayed prompt' }],
        });

        return { liveEcho, replayed };
      }).pipe(Effect.scoped, Effect.provide(makeRuntimeTestLayer('lody-turn-echo')))
    );

    expect(results.liveEcho).toEqual({ kind: 'none' });
    expect(results.replayed).toMatchObject({
      kind: 'message_snapshot',
      entity: { role: 'user', messageId: 'msg-echo-42' },
    });
  });

  it('suppresses pre-response live user_message_chunk echoes on foreground and steer submissions and releases bracket on rejection', async () => {
    const rootId = asAgentWireSessionId('v2-pre-response-echo');
    const scope = rootSessionScope(rootId);

    const results = await Effect.runPromise(
      Effect.gen(function* () {
        const rt = yield* AgentSessionRuntime;
        yield* rt.setActiveWireSession(rootId);

        const rpcStarted = yield* Deferred.make<void>();
        const releaseRpc = yield* Deferred.make<void>();

        const submitFiber = yield* Effect.forkChild(
          rt.submitUserMessage({
            wireSessionId: rootId,
            submitEffect: Effect.gen(function* () {
              yield* Deferred.succeed(rpcStarted, undefined);
              yield* Deferred.await(releaseRpc);
              return { status: 'inserted' as const, messageId: 'acp-prompt-v1:pre-echo' };
            }),
          })
        );

        yield* Deferred.await(rpcStarted);
        // Agent emits user_message_chunk on the stream BEFORE session/prompt RPC response arrives.
        const preResponseEcho = yield* rt.ingestEvent({
          kind: 'message_chunk',
          scope,
          role: 'user',
          messageId: 'acp-prompt-v1:pre-echo',
          block: { type: 'text', text: 'hello before rpc response' },
        });

        yield* Deferred.succeed(releaseRpc, undefined);
        yield* Fiber.await(submitFiber);

        // Post-response chunk for the same inserted messageId remains suppressed.
        const postResponseEcho = yield* rt.ingestEvent({
          kind: 'message_chunk',
          scope,
          role: 'user',
          messageId: 'acp-prompt-v1:pre-echo',
          block: { type: 'text', text: 'trailing chunk' },
        });

        // A rejected submission releases the in-flight bracket cleanly so later distinct user messages pass through.
        yield* rt.submitUserMessage({
          wireSessionId: rootId,
          submitEffect: Effect.succeed({
            status: 'rejected_before_insert' as const,
            reason: 'invalid params',
          }),
        });
        const externalAfterRejection = yield* rt.ingestEvent({
          kind: 'message_chunk',
          scope,
          role: 'user',
          messageId: 'other-user-msg',
          block: { type: 'text', text: 'external user message' },
        });

        return { preResponseEcho, postResponseEcho, externalAfterRejection };
      }).pipe(Effect.scoped, Effect.provide(makeRuntimeTestLayer('lody-pre-response-echo')))
    );

    expect(results.preResponseEcho).toEqual({ kind: 'none' });
    expect(results.postResponseEcho).toEqual({ kind: 'none' });
    expect(results.externalAfterRejection).toMatchObject({
      kind: 'message_delta',
      role: 'user',
      messageId: 'other-user-msg',
    });
  });

  it('updates activityRef without settling active submitForegroundTurn on advisory activity_changed', async () => {
    const rootId = asAgentWireSessionId('v2-turn-ext-idle');
    const scope = rootSessionScope(rootId);

    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const rt = yield* AgentSessionRuntime;
        yield* rt.setActiveWireSession(rootId);
        const insertedGate = yield* Deferred.make<void>();

        const turnFiber = yield* Effect.forkChild(
          rt.submitForegroundTurn({
            scope,
            submitEffect: Effect.succeed({ status: 'inserted' as const, messageId: 'msg-ext-1' }),
            onOutcome: () => Deferred.succeed(insertedGate, undefined).pipe(Effect.asVoid),
          })
        );

        yield* Deferred.await(insertedGate);
        yield* rt.ingestEvent({
          kind: 'activity_changed',
          authority: 'protocol',
          scope,
          snapshot: { state: 'running', background: [] },
        });
        yield* rt.ingestEvent({
          kind: 'activity_changed',
          authority: 'advisory',
          scope,
          snapshot: { state: 'idle', background: [] },
        });

        expect(rt.activityRef.value).toEqual({ state: 'idle', background: [] });
        expect(turnFiber.pollUnsafe()).toBeUndefined();

        yield* rt.ingestEvent({
          kind: 'activity_changed',
          authority: 'protocol',
          scope,
          snapshot: { state: 'idle', stopReason: 'end_turn', background: [] },
        });
        return yield* Fiber.join(turnFiber);
      }).pipe(Effect.scoped, Effect.provide(makeRuntimeTestLayer('lody-turn-ext-idle')))
    );

    expect(outcome).toEqual({ state: 'idle', stopReason: 'end_turn', background: [] });
  });
});
