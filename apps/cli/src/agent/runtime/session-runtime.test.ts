/**
 * Deterministic `TestClock` behavioral suite for `AgentSessionRuntime`,
 * `CapabilityPortAssembler`, `upliftV1SessionNotification`, and `lody-meta-codec`.
 */

import {
  childSessionScope,
  rootSessionScope,
  type DomainConfigOption,
  type NegotiatedAgentCapabilities,
  type SessionActivitySnapshot,
} from '@lody/shared/agent-domain';
import { Deferred, Effect, Exit, Fiber, Layer, Ref, Scope, Stream } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'vitest';
import {
  decodeGoalFromSessionInfoMeta,
  encodeSessionSetupExtensionMeta,
  resolveAuthoritativeSessionTitle,
} from '../drivers/extensions/lody-meta-codec';
import { upliftV1SessionNotification } from '../drivers/v1/v1-uplift-mapper';
import {
  ProtocolVersionCache,
  createProtocolVersionCacheStore,
  negotiateAgentProtocol,
} from './negotiator';
import { assembleSessionPorts } from './port-assembler';
import {
  AgentOperationTimeoutError,
  AgentPromptRejectedBeforeInsertError,
  AgentPromptTransportAmbiguousError,
  AgentRuntimeClosedError,
  AgentSessionRuntime,
  withAgentTransportRetry,
  withBoundedAgentOperation,
} from './session-runtime';

const makeRuntimeTestLayer = (lodySessionId = 'lody-sess-1') =>
  AgentSessionRuntime.layer({ lodySessionId }).pipe(Layer.provideMerge(TestClock.layer()));

const makeBaseCapabilities = (
  overrides?: Partial<NegotiatedAgentCapabilities>
): NegotiatedAgentCapabilities => ({
  protocolVersion: 2,
  authMethods: [],
  promptContent: {
    image: true,
    audio: false,
    embeddedContext: true,
    skillBlock: true,
    inlineSkillBlock: true,
  },
  mcpTransports: {
    stdio: true,
    http: true,
    sse: false,
    acpChannel: true,
  },
  session: {
    resume: true,
    loadLegacy: false,
    list: true,
    fork: false,
    close: true,
    delete: true,
    optionsProbe: true,
    archive: false,
    setTitle: false,
    statusQuery: true,
    skillCommands: true,
    systemPromptReplace: false,
  },
  authStatus: true,
  llmProviders: false,
  lodyExtensions: {
    sessionConfigSeed: false,
    sessionTitleAuto: false,
    forkAtTurn: false,
    acknowledgedSteerLegacy: false,
    sessionActivityLegacy: false,
    subagentsLegacy: { events: false, cancel: false },
    goalActions: [],
    mcpApps: false,
    worktreeProject: false,
    answerNotes: false,
    usageLedger: false,
  },
  ...overrides,
});

describe('withBoundedAgentOperation and withAgentTransportRetry (TestClock)', () => {
  it('emits periodic slow-operation warnings and fails with AgentOperationTimeoutError in 0ms real time', async () => {
    const logs: string[] = [];
    const exit = await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(
          withBoundedAgentOperation(Effect.never, {
            sessionId: 'sess-timeout',
            operationName: 'connection.initialize',
            timeoutMs: 25_000,
            warningIntervalMs: 10_000,
            diagnostics: {
              debug: (msg) => logs.push(msg),
              warn: (msg) => logs.push(msg),
            },
          })
        );

        yield* TestClock.adjust(10_000);
        expect(logs).toEqual([
          '[sess-timeout] Operation "connection.initialize" is still pending after 10s (timeout in 15s)',
        ]);

        yield* TestClock.adjust(10_000);
        expect(logs).toHaveLength(2);
        expect(logs[1]).toContain('still pending after 20s (timeout in 5s)');

        yield* TestClock.adjust(5_000);
        return yield* Fiber.await(fiber);
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer()))
    );

    expect(Exit.isFailure(exit)).toBe(true);
    const err = Exit.isFailure(exit) ? Exit.findErrorOption(exit) : { _tag: 'None' as const };
    expect(err._tag).toBe('Some');
    if (err._tag === 'Some') {
      expect(err.value).toBeInstanceOf(AgentOperationTimeoutError);
      expect(err.value).toMatchObject({
        operationName: 'connection.initialize',
        timeoutMs: 25_000,
        sessionId: 'sess-timeout',
      });
    }
  });

  it('cancels the warning loop cleanly when the operation finishes before the deadline', async () => {
    const logs: string[] = [];
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const gate = yield* Deferred.make<string>();
        const fiber = yield* Effect.forkChild(
          withBoundedAgentOperation(Deferred.await(gate), {
            sessionId: 'sess-fast',
            operationName: 'connection.newSession',
            timeoutMs: 30_000,
            warningIntervalMs: 10_000,
            diagnostics: {
              debug: (msg) => logs.push(msg),
              warn: (msg) => logs.push(msg),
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

    expect(result).toBe('session-ready');
    expect(logs).toEqual([]);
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
          scope: rootSessionScope('wire-1'),
          commands: [{ kind: 'command', name: 'compact', description: 'Compact context' }],
        });
        yield* rt.setActiveWireSession('wire-1', '/workspace');

        const resolvedCommands = yield* Fiber.join(cmdWaiter);
        expect(resolvedCommands).toEqual([
          { kind: 'command', name: 'compact', description: 'Compact context' },
        ]);

        const runningSnap: SessionActivitySnapshot = { state: 'running', background: [] };
        yield* rt.ingestEvent({
          kind: 'activity_changed',
          scope: rootSessionScope('wire-1'),
          snapshot: runningSnap,
        });
        /** Duplicate snapshot must be suppressed. */
        yield* rt.ingestEvent({
          kind: 'activity_changed',
          scope: rootSessionScope('wire-1'),
          snapshot: { state: 'running', background: [] },
        });
        /** Child-session activity must not overwrite root activityRef. */
        yield* rt.ingestEvent({
          kind: 'activity_changed',
          scope: childSessionScope(rootSessionScope('wire-1'), 'child-1'),
          snapshot: { state: 'idle', background: [] },
        });
        /** Detached wire session must be ignored. */
        yield* rt.ingestEvent({
          kind: 'activity_changed',
          scope: rootSessionScope('detached-wire'),
          snapshot: { state: 'idle', background: [] },
        });
        yield* rt.ingestEvent({
          kind: 'activity_changed',
          scope: rootSessionScope('wire-1'),
          snapshot: {
            state: 'idle',
            background: [{ kind: 'subagent', id: 'sub-1', title: 'Researcher' }],
          },
        });
        yield* rt.ingestEvent({
          kind: 'activity_changed',
          scope: rootSessionScope('wire-1'),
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

  it('executes unblock-before-join shutdown in bounded order and memoizes concurrent calls', async () => {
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

describe('CapabilityPortAssembler P1 > P2 > P3 routing and V1 uplift parity', () => {
  it('prefers V2 Stable (P1) > V2 Unstable capability-gated (P2) > Lody Extension (P3)', async () => {
    const v2Options: DomainConfigOption[] = [
      {
        configId: 'model',
        name: 'Model',
        type: 'select',
        currentValue: 'gemini-4',
        options: [{ value: 'gemini-4', name: 'Gemini 4' }],
      },
    ];
    const calls: string[] = [];

    const assembled = assembleSessionPorts({
      capabilities: makeBaseCapabilities({
        session: {
          ...makeBaseCapabilities().session,
          optionsProbe: true,
          archive: true,
          fork: true,
        },
        lodyExtensions: {
          ...makeBaseCapabilities().lodyExtensions,
          sessionArchiveMode: 'native',
          forkAtTurn: true,
          goalActions: ['set', 'pause'],
        },
      }),
      lifecycle: {
        createSession: async () => ({ sessionId: 's1', configOptions: [] }),
      },
      prompt: {
        supportsMidTurnSteer: true,
        submit: async () => ({ status: 'inserted' }),
      },
      config: {
        setConfigOption: async () => [],
      },
      cancel: {
        cancelSession: async () => {},
      },
      v2Native: {
        discovery: {
          queryOptions: async () => {
            calls.push('p1:options');
            return { configOptions: v2Options };
          },
        },
        archive: {
          mode: 'native',
          setArchived: async () => {
            calls.push('p2:archive');
          },
        },
        fork: {
          forkSession: async () => {
            calls.push('p2:fork');
            return { sessionId: 'fork-v2', configOptions: [] };
          },
        },
      },
      lodyExtensions: {
        archive: {
          mode: 'title-marker',
          setArchived: async () => {
            calls.push('p3:archive');
          },
        },
        fork: {
          forkSession: async () => {
            calls.push('p3:fork');
            return { sessionId: 'fork-ext', configOptions: [] };
          },
        },
        goal: {
          supportedActions: ['set', 'pause'],
          controlGoal: async () => {
            calls.push('p3:goal');
          },
        },
      },
    });

    await assembled.discovery?.queryOptions({ cwd: '/ws' });
    await assembled.archive?.setArchived('s1', true);
    await assembled.fork?.forkSession({ sourceSessionId: 's1', cwd: '/ws', mcpServers: [] });
    await assembled.goal?.controlGoal('s1', 'pause');

    expect(calls).toEqual(['p1:options', 'p2:archive', 'p2:fork', 'p3:goal']);

    /** When V2 unstable capabilities are NOT advertised, falls back cleanly to P3 extension ports. */
    const fallbackCalls: string[] = [];
    const fallbackAssembled = assembleSessionPorts({
      capabilities: makeBaseCapabilities({
        session: {
          ...makeBaseCapabilities().session,
          optionsProbe: false,
          archive: false,
          fork: false,
        },
        lodyExtensions: {
          ...makeBaseCapabilities().lodyExtensions,
          sessionArchiveMode: 'native',
        },
      }),
      lifecycle: { createSession: async () => ({ sessionId: 's1', configOptions: [] }) },
      prompt: { supportsMidTurnSteer: true, submit: async () => ({ status: 'inserted' }) },
      config: { setConfigOption: async () => [] },
      cancel: { cancelSession: async () => {} },
      v2Native: {
        archive: {
          mode: 'native',
          setArchived: async () => {
            fallbackCalls.push('p2:archive');
          },
        },
      },
      lodyExtensions: {
        archive: {
          mode: 'native',
          setArchived: async () => {
            fallbackCalls.push('p3:archive');
          },
        },
      },
    });

    expect(fallbackAssembled.discovery).toBeUndefined();
    await fallbackAssembled.archive?.setArchived('s1', true);
    expect(fallbackCalls).toEqual(['p3:archive']);
  });

  it('uplifts V1 notifications and dual-stack ai.lody/* + _meta.lody.* metadata cleanly', async () => {
    const store = await Effect.runPromise(
      Effect.gen(function* () {
        const rt = yield* AgentSessionRuntime;
        yield* rt.setActiveWireSession('v1-sess', '/repo');

        const events = [
          ...upliftV1SessionNotification({
            sessionId: 'v1-sess',
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'tc-1',
              title: 'Edit file',
              kind: 'edit',
              status: 'in_progress',
              content: [{ type: 'diff', path: 'src/a.ts', oldText: 'old', newText: 'new' }],
            },
          }),
          ...upliftV1SessionNotification({
            sessionId: 'v1-sess',
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: 'tc-1',
              status: 'completed',
            },
          }),
        ];
        for (const ev of events) {
          yield* rt.ingestEvent(ev);
        }
        return yield* rt.getStore;
      }).pipe(Effect.scoped, Effect.provide(makeRuntimeTestLayer()))
    );

    const partition = store.partitions.get('v1-sess');
    expect(partition?.toolCalls.get('tc-1')).toMatchObject({
      effectiveTitle: 'Edit file',
      toolKind: 'edit',
      status: 'completed',
      accumulatedDiffs: [
        {
          kind: 'changes',
          changes: [{ type: 'modify', path: 'src/a.ts', oldText: 'old', newText: 'new' }],
        },
      ],
    });

    const v2Setup = encodeSessionSetupExtensionMeta({
      protocolVersion: 2,
      worktreeProject: { id: 'proj-1', rootPath: '/repo' } as never,
      includeSessionConfigInMeta: false,
    });
    expect(v2Setup._meta).toHaveProperty(['ai.lody/worktree_project']);

    expect(
      decodeGoalFromSessionInfoMeta('v2-sess', {
        'ai.lody/goal': { objective: 'Ship ACP v2', status: 'limited', tokenBudget: 5000 },
      })
    ).toEqual({
      kind: 'updated',
      goal: {
        type: 'goal',
        threadId: 'v2-sess',
        objective: 'Ship ACP v2',
        status: 'blocked',
        tokenBudget: 5000,
      },
    });

    expect(
      resolveAuthoritativeSessionTitle({
        rawTitle: '  V2 Explicit Title  ',
        meta: { 'ai.lody/title_source': 'explicit' },
        ownsSessionTitleCapability: false,
        cliType: 'custom',
        agentType: 'any',
      })
    ).toBe('V2 Explicit Title');
  });
});

describe('ProtocolNegotiator child Scope lifecycle and ProtocolVersionCache', () => {
  it('closes V2 probe Scope before opening V1 fallback, caches V1 per versionKey, and re-probes on upgrade', async () => {
    const events: string[] = [];
    const backingStore = createProtocolVersionCacheStore();

    await Effect.runPromise(
      Effect.gen(function* () {
        const first = yield* negotiateAgentProtocol({
          cacheKey: { agentIdentityKey: 'builtin:legacy-agent', versionKey: '0.4.0' },
          probeV2: Effect.gen(function* () {
            events.push('v2-probe:acquire');
            yield* Effect.addFinalizer(() =>
              Effect.sync(() => {
                events.push('v2-probe:release');
              })
            );
            return { kind: 'unsupported_v2' as const };
          }),
          connectV1Fresh: Effect.gen(function* () {
            events.push('v1-fresh:acquire');
            yield* Effect.addFinalizer(() =>
              Effect.sync(() => {
                events.push('v1-fresh:release');
              })
            );
            return 'v1-session-1';
          }),
        });

        expect(first).toEqual({
          protocolVersion: 1,
          session: 'v1-session-1',
          usedCachedVersion: false,
        });
        /** V2 probe resource MUST already be released before V1 session is acquired. */
        expect(events).toEqual(['v2-probe:acquire', 'v2-probe:release', 'v1-fresh:acquire']);

        /** Second connection on same versionKey skips V2 probe via ProtocolVersionCache. */
        const second = yield* negotiateAgentProtocol({
          cacheKey: { agentIdentityKey: 'builtin:legacy-agent', versionKey: '0.4.0' },
          probeV2: Effect.gen(function* () {
            events.push('unexpected-v2-probe');
            return { kind: 'v2' as const, session: 'v2' };
          }),
          connectV1Fresh: Effect.succeed('v1-session-2'),
        });
        expect(second).toEqual({
          protocolVersion: 1,
          session: 'v1-session-2',
          usedCachedVersion: true,
        });

        /** Upgrading versionKey to 0.5.0 re-probes V2 and retains V2 Scope until caller Scope closes. */
        const upgraded = yield* negotiateAgentProtocol({
          cacheKey: { agentIdentityKey: 'builtin:legacy-agent', versionKey: '0.5.0' },
          probeV2: Effect.gen(function* () {
            const scope = yield* Scope.Scope;
            events.push('v2-upgraded:acquire');
            yield* Scope.addFinalizer(
              scope,
              Effect.sync(() => {
                events.push('v2-upgraded:release');
              })
            );
            return { kind: 'v2' as const, session: 'v2-session-live' };
          }),
          connectV1Fresh: Effect.succeed('unused-v1'),
        });
        expect(upgraded).toEqual({
          protocolVersion: 2,
          session: 'v2-session-live',
          usedCachedVersion: false,
        });
        /** While caller Scope is open, v2-upgraded resource stays alive. */
        expect(events).toEqual([
          'v2-probe:acquire',
          'v2-probe:release',
          'v1-fresh:acquire',
          'v2-upgraded:acquire',
        ]);
      }).pipe(Effect.scoped, Effect.provide(ProtocolVersionCache.layer(backingStore)))
    );

    /** Once caller Scope exits, both active sessions release cleanly. */
    expect(events).toEqual([
      'v2-probe:acquire',
      'v2-probe:release',
      'v1-fresh:acquire',
      'v2-upgraded:acquire',
      'v2-upgraded:release',
      'v1-fresh:release',
    ]);
    expect(backingStore.exportSnapshot()).toEqual({
      'builtin:legacy-agent@0.4.0': 1,
      'builtin:legacy-agent@0.5.0': 2,
    });
  });
});

describe('AgentSessionRuntime submitForegroundTurn state machine', () => {
  it('pre-registers idle waiter before submitEffect resolves, suppresses prompt echo, and ignores subagent idle', async () => {
    const scope = rootSessionScope('v2-turn-1');
    const subScope = childSessionScope('v2-sub-1', 'v2-turn-1');
    const observedOutcomes: string[] = [];

    const snapshot = await Effect.runPromise(
      Effect.gen(function* () {
        const rt = yield* AgentSessionRuntime;
        yield* rt.setActiveWireSession('v2-turn-1', '/workspace');

        /** Case 1: `state_update(idle)` arrives INSIDE `submitEffect` (0-chunk fast turn race). */
        const fastIdle = yield* rt.submitForegroundTurn({
          scope,
          submitEffect: Effect.gen(function* () {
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
          onOutcome: (outcome) =>
            Effect.sync(() => {
              observedOutcomes.push(outcome.status);
            }),
        });
        expect(fastIdle).toEqual({ state: 'idle', stopReason: 'max_tokens', background: [] });

        /** Prompt echo matching `msg-fast-1` is marked `isAcknowledgedLocalEcho: true` via `acknowledgePromptEcho`. */
        const echoStep = yield* rt.ingestEvent({
          kind: 'message_chunk',
          scope,
          role: 'user',
          messageId: 'msg-fast-1',
          block: { kind: 'text', text: 'echoed user prompt' },
        });
        expect(echoStep.transitions).toHaveLength(1);
        expect(echoStep.transitions[0]).toMatchObject({
          kind: 'message_changed',
          entity: { messageId: 'msg-fast-1', isAcknowledgedLocalEcho: true },
        });

        return fastIdle;
      }).pipe(Effect.provide(makeRuntimeTestLayer('lody-turn-1')))
    );

    expect(snapshot.stopReason).toBe('max_tokens');
    expect(observedOutcomes).toEqual(['inserted']);
  });

  it('classifies rejected_before_insert vs transport_ambiguous outcomes into typed Effect errors', async () => {
    const scope = rootSessionScope('v2-turn-err');

    const [rejectedExit, ambiguousExit] = await Effect.runPromise(
      Effect.gen(function* () {
        const rt = yield* AgentSessionRuntime;
        yield* rt.setActiveWireSession('v2-turn-err', '/workspace');

        const rej = yield* Effect.exit(
          rt.submitForegroundTurn({
            scope,
            submitEffect: Effect.succeed({
              status: 'rejected_before_insert' as const,
              code: -32000,
              reason: 'Authentication required',
              isAuthRequired: true,
            }),
          })
        );

        const amb = yield* Effect.exit(
          rt.submitForegroundTurn({
            scope,
            submitEffect: Effect.succeed({
              status: 'transport_ambiguous' as const,
              message: 'Connection reset before RPC response',
            }),
          })
        );

        return [rej, amb] as const;
      }).pipe(Effect.provide(makeRuntimeTestLayer('lody-turn-err')))
    );

    expect(Exit.isFailure(rejectedExit)).toBe(true);
    if (Exit.isFailure(rejectedExit)) {
      const err = Exit.findErrorOption(rejectedExit);
      expect(err._tag).toBe('Some');
      if (err._tag === 'Some') {
        expect(err.value).toBeInstanceOf(AgentPromptRejectedBeforeInsertError);
        expect(err.value).toMatchObject({
          sessionId: 'v2-turn-err',
          code: -32000,
          isAuthRequired: true,
        });
      }
    }

    expect(Exit.isFailure(ambiguousExit)).toBe(true);
    if (Exit.isFailure(ambiguousExit)) {
      const err = Exit.findErrorOption(ambiguousExit);
      expect(err._tag).toBe('Some');
      if (err._tag === 'Some') {
        expect(err.value).toBeInstanceOf(AgentPromptTransportAmbiguousError);
        expect(err.value).toMatchObject({
          sessionId: 'v2-turn-err',
          message: 'Connection reset before RPC response',
        });
      }
    }
  });

  it('unblocks active submitForegroundTurn waiters immediately on abortActiveTurns', async () => {
    const scope = rootSessionScope('v2-turn-abort');

    const exit = await Effect.runPromise(
      Effect.gen(function* () {
        const rt = yield* AgentSessionRuntime;
        yield* rt.setActiveWireSession('v2-turn-abort', '/workspace');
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
  });
});
