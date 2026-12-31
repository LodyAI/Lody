import { describe, expect, it } from '@effect/vitest';
import type { SessionId } from '@lody/shared';
import { Deferred, Effect, Fiber } from 'effect';
import {
  cancelTurnWorkflow,
  makeTurnRegistry,
  type CancelTurnPorts,
  type TurnHandle,
  type UserStopReason,
} from './turn-control';

const sessionA = 'session-a' as SessionId;

const defaultUserStop: UserStopReason = {
  _tag: 'UserStop',
  pendingInput: 'preserve',
  prePromptSession: 'discard',
};

const makeRecordingPorts = <T>(
  overrides: Partial<CancelTurnPorts<T>> = {}
): {
  ports: CancelTurnPorts<T>;
  events: string[];
} => {
  const events: string[] = [];
  const ports: CancelTurnPorts<T> = {
    cancelSubagent: (handle, subagentTaskId) =>
      Effect.sync(() => {
        events.push(`subagent:${handle.turnId}:${subagentTaskId}`);
        return { success: true } as const;
      }),
    onStopRequested: (_sessionId, turnId) =>
      Effect.sync(() => {
        events.push(`requested:${turnId}`);
      }),
    prepareActiveStop: () => Effect.succeed({ _tag: 'Proceed' } as const),
    applyActiveStop: (handle, phase, firstStop) =>
      Effect.sync(() => {
        events.push(`apply:${handle.turnId}:${phase}:first=${firstStop}`);
      }),
    applyFailSafeStop: (handle, phase) =>
      Effect.sync(() => {
        events.push(`failsafe:${handle.turnId}:${phase}`);
      }),
    handleInactiveStop: (_sessionId, turnId) =>
      Effect.sync(() => {
        events.push(`inactive:${turnId}`);
        return { _tag: 'NotLive' } as const;
      }),
    ...overrides,
  };
  return { ports, events };
};

describe('TurnControl', () => {
  it.effect('registers one handle per session and releases only by exact identity', () =>
    Effect.gen(function* () {
      const registry = yield* makeTurnRegistry<{ label: string }>();
      const first = yield* registry.tryRegister(sessionA, 'turn-1', () => ({ label: 'first' }));
      expect(first).toBeDefined();
      expect(registry.size()).toBe(1);
      expect(registry.getExact(sessionA, 'turn-1')).toBe(first);

      // Duplicate registration for the same session is rejected while live.
      const duplicate = yield* registry.tryRegister(sessionA, 'turn-2', () => ({ label: 'dup' }));
      expect(duplicate).toBeUndefined();

      const releasedFirst = yield* first!.release();
      expect(releasedFirst).toBe(true);
      expect(first!.isReleased).toBe(true);
      expect(registry.size()).toBe(0);

      // Releasing an already-released handle is idempotent and cannot evict a successor.
      const second = yield* registry.tryRegister(sessionA, 'turn-2', () => ({ label: 'second' }));
      expect(second).toBeDefined();
      expect(yield* first!.release()).toBe(false);
      expect(registry.get(sessionA)).toBe(second);
    })
  );

  it.effect('wakes awaitRelease waiters when the registered handle releases even after steer', () =>
    Effect.gen(function* () {
      const registry = yield* makeTurnRegistry<null>();
      const handle = (yield* registry.tryRegister(sessionA, 'turn-1', () => null))!;
      const waiter = yield* Effect.forkChild(registry.awaitRelease(sessionA, 'turn-1'));
      yield* Effect.yieldNow;

      // Advancing turnId during steer keeps the same handle owning the slot until release.
      expect(yield* handle.advanceTurn('turn-2')).toBe(true);
      expect(registry.getExact(sessionA, 'turn-1')).toBeUndefined();
      expect(registry.getExact(sessionA, 'turn-2')).toBe(handle);

      yield* handle.release();
      yield* Fiber.join(waiter);

      // Awaiting an already-released turn returns immediately.
      yield* registry.awaitRelease(sessionA, 'turn-2');
    })
  );

  it.effect('preserves first stop reason and distinguishes InitStalled from UserStop', () =>
    Effect.gen(function* () {
      const registry = yield* makeTurnRegistry<null>();

      // First stop reason wins; duplicate Stop keeps the original policy.
      const h1 = (yield* registry.tryRegister(sessionA, 'turn-1', () => null))!;
      yield* h1.setPhase('prompting');
      const v1 = yield* h1.stop('turn-1', {
        _tag: 'UserStop',
        pendingInput: 'promote',
        prePromptSession: 'keep',
      });
      expect(v1).toMatchObject({ _tag: 'Signaled', phase: 'prompting', firstStop: true });
      expect(h1.isCancelled).toBe(true);
      expect(h1.pendingInputOnCancel).toBe('promote');

      const v2 = yield* h1.stop('turn-1', defaultUserStop);
      expect(v2).toMatchObject({
        _tag: 'Signaled',
        firstStop: false,
        reason: { _tag: 'UserStop', pendingInput: 'promote', prePromptSession: 'keep' },
      });
      expect(h1.pendingInputOnCancel).toBe('promote');

      // Shutdown escalates pendingInput to preserve without claiming process-end interruption.
      const v3 = yield* h1.escalateShutdown(true);
      expect(v3).toMatchObject({ _tag: 'Signaled', firstStop: false });
      expect(h1.pendingInputOnCancel).toBe('preserve');
      expect(h1.interruptedByProcessEnd).toBe(false);
      yield* h1.release();

      // InitStalled is a failure, not a cancellation, even if Stop arrives afterward.
      const h2 = (yield* registry.tryRegister(sessionA, 'turn-2', () => null))!;
      expect(yield* h2.recordInitStall()).toBe(true);
      expect(h2.isInitStalled).toBe(true);
      expect(h2.isCancelled).toBe(false);
      const afterStall = yield* h2.stop('turn-2', defaultUserStop);
      expect(afterStall).toMatchObject({
        _tag: 'Signaled',
        firstStop: false,
        reason: { _tag: 'InitStalled' },
      });
      expect(h2.isInitStalled).toBe(true);
      expect(h2.isCancelled).toBe(false);
      yield* h2.release();
    })
  );

  it.effect(
    'ignores active stop when the target turn finishes and a successor starts during pre-cancel waits',
    () =>
      Effect.gen(function* () {
        const registry = yield* makeTurnRegistry<{ id: string }>();
        const handleA = (yield* registry.tryRegister(sessionA, 'turn-a', () => ({ id: 'A' })))!;
        yield* handleA.setPhase('prompting');

        const prepEntered = yield* Deferred.make<void>();
        const allowPrepResume = yield* Deferred.make<void>();
        const { ports, events } = makeRecordingPorts<{ id: string }>({
          prepareActiveStop: () =>
            Effect.gen(function* () {
              yield* Deferred.succeed(prepEntered, undefined);
              yield* Deferred.await(allowPrepResume);
              return { _tag: 'Proceed' } as const;
            }),
        });

        const stopFiber = yield* Effect.forkChild(
          cancelTurnWorkflow(
            registry,
            { sessionId: sessionA, turnId: 'turn-a', reason: defaultUserStop },
            ports
          )
        );
        yield* Deferred.await(prepEntered);

        // Turn A finishes and Turn B takes ownership while cancelSession(A) is suspended.
        yield* handleA.release();
        const handleB = (yield* registry.tryRegister(sessionA, 'turn-b', () => ({ id: 'B' })))!;
        yield* handleB.setPhase('prompting');

        yield* Deferred.succeed(allowPrepResume, undefined);
        const result = yield* Fiber.join(stopFiber);

        expect(result).toEqual({ success: true });
        expect(handleB.isCancelled).toBe(false);
        expect(handleB.phase).toBe('prompting');
        expect(events).toEqual(['requested:turn-a']);
      })
  );

  it.effect(
    'does not cancel a steered successor turn when turnId advances during pre-cancel waits',
    () =>
      Effect.gen(function* () {
        const registry = yield* makeTurnRegistry<null>();
        const handle = (yield* registry.tryRegister(sessionA, 'turn-a', () => null))!;
        yield* handle.setPhase('prompting');

        const prepEntered = yield* Deferred.make<void>();
        const allowPrepResume = yield* Deferred.make<void>();
        const { ports, events } = makeRecordingPorts<null>({
          prepareActiveStop: () =>
            Effect.gen(function* () {
              yield* Deferred.succeed(prepEntered, undefined);
              yield* Deferred.await(allowPrepResume);
              return { _tag: 'Proceed' } as const;
            }),
        });

        const stopFiber = yield* Effect.forkChild(
          cancelTurnWorkflow(
            registry,
            { sessionId: sessionA, turnId: 'turn-a', reason: defaultUserStop },
            ports
          )
        );
        yield* Deferred.await(prepEntered);

        // Steer advances the same handle to turn-b before cancelSession(turn-a) resumes.
        yield* handle.advanceTurn('turn-b');

        yield* Deferred.succeed(allowPrepResume, undefined);
        const result = yield* Fiber.join(stopFiber);

        expect(result).toEqual({ success: true });
        expect(handle.turnId).toBe('turn-b');
        expect(handle.isCancelled).toBe(false);
        expect(events).toEqual(['requested:turn-a']);
      })
  );

  it.effect(
    'delivers a committed Stop across reply publication but never to another execution',
    () =>
      Effect.gen(function* () {
        const registry = yield* makeTurnRegistry<null>();
        for (const replace of [false, true]) {
          const handle = (yield* registry.tryRegister(sessionA, 'turn-b', () => null))!;
          yield* handle.setPhase('prompting');
          const { ports, events } = makeRecordingPorts<null>({
            prepareActiveStop: () =>
              Effect.gen(function* () {
                yield* handle.advanceTurn('turn-c');
                if (replace) {
                  yield* handle.release();
                  yield* registry.tryRegister(sessionA, 'turn-d', () => null);
                }
                return { _tag: 'ExecutionStopCommitted' } as const;
              }),
          });
          const result = yield* cancelTurnWorkflow(
            registry,
            { sessionId: sessionA, turnId: 'turn-b', reason: defaultUserStop },
            ports
          );
          expect(result.success).toBe(true);
          const current = registry.get(sessionA)!;
          expect(current.turnId).toBe(replace ? 'turn-d' : 'turn-c');
          expect(current.isCancelled).toBe(!replace);
          expect(events).toEqual(
            replace
              ? ['requested:turn-b']
              : ['requested:turn-b', 'apply:turn-c:prompting:first=true']
          );
          yield* current.release();
        }
      })
  );

  it.effect('skips fail-safe abort if the handle already released during a failing pause', () =>
    Effect.gen(function* () {
      const registry = yield* makeTurnRegistry<null>();
      const handleA = (yield* registry.tryRegister(sessionA, 'turn-a', () => null))!;
      yield* handleA.setPhase('prompting');

      const { ports, events } = makeRecordingPorts<null>({
        prepareActiveStop: (handle) =>
          Effect.gen(function* () {
            yield* handle.release();
            return {
              _tag: 'FailSafeAbort',
              error: 'Stop could not be saved: SQLITE_BUSY',
            } as const;
          }),
      });

      const result = yield* cancelTurnWorkflow(
        registry,
        { sessionId: sessionA, turnId: 'turn-a', reason: defaultUserStop },
        ports
      );

      expect(result).toEqual({
        success: false,
        error: 'Stop could not be saved: SQLITE_BUSY',
      });
      expect(events).toEqual(['requested:turn-a']);
    })
  );

  it.effect('redirects stop to a spawned continuation successor handle', () =>
    Effect.gen(function* () {
      const registry = yield* makeTurnRegistry<null>();
      const handleA = (yield* registry.tryRegister(sessionA, 'turn-a', () => null))!;
      let handleB!: TurnHandle<null>;

      const { ports, events } = makeRecordingPorts<null>({
        prepareActiveStop: (handle, turnId) =>
          Effect.gen(function* () {
            if (turnId === 'turn-a') {
              yield* handle.release();
              handleB = (yield* registry.tryRegister(sessionA, 'turn-b', () => null))!;
              yield* handleB.setPhase('prompting');
              return {
                _tag: 'RedirectToSuccessor',
                successor: handleB,
                turnId: 'turn-b',
              } as const;
            }
            return { _tag: 'Reject', error: 'Conflicting execution for this Stop' } as const;
          }),
      });

      const result = yield* cancelTurnWorkflow(
        registry,
        { sessionId: sessionA, turnId: 'turn-a', reason: defaultUserStop },
        ports
      );

      expect(result).toEqual({ success: true });
      expect(handleB.isCancelled).toBe(true);
      expect(events).toEqual([
        'requested:turn-a',
        'requested:turn-b',
        'apply:turn-b:prompting:first=true',
      ]);
    })
  );

  it.effect('subagent cancel checks exact parent turn and skips parent stop markers', () =>
    Effect.gen(function* () {
      const registry = yield* makeTurnRegistry<null>();
      const handle = (yield* registry.tryRegister(sessionA, 'parent-1', () => null))!;
      const { ports, events } = makeRecordingPorts<null>();

      const stale = yield* cancelTurnWorkflow(
        registry,
        {
          sessionId: sessionA,
          turnId: 'old-parent',
          subagentTaskId: 'child-1',
          reason: defaultUserStop,
        },
        ports
      );
      expect(stale).toEqual({ success: false, error: 'The parent turn is no longer active.' });

      const active = yield* cancelTurnWorkflow(
        registry,
        {
          sessionId: sessionA,
          turnId: 'parent-1',
          subagentTaskId: 'child-1',
          reason: defaultUserStop,
        },
        ports
      );
      expect(active).toEqual({ success: true });
      expect(handle.isCancelled).toBe(false);
      expect(events).toEqual(['subagent:parent-1:child-1']);
    })
  );
});
