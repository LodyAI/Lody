/**
 * Deterministic Effect v4 behavioral suite for L4 `SessionTerminationCoordinator`:
 * - Coalescing concurrent graceful calls onto one run (`onFinalized` fires once)
 * - Mid-flight forced escalation unblocking graceful terminal/session waits
 * - Failure containment: survivor retention with `AggregateError`, never caching
 *   failures so a subsequent call retries physical cleanup, and sandbox recovery
 * - Independent post-cleanup execution (`shutdownAgentRuntime`, `releaseCredentials`,
 *   `cleanupExternalMcp`) even when one sibling fails
 */

import { Cause, Deferred, Effect, Exit, Fiber } from 'effect';
import { describe, expect, it } from 'vitest';
import {
  makeSessionTerminationCoordinator,
  type SessionTerminationHooks,
} from './session-termination';

const makeHooks = (
  overrides: Partial<SessionTerminationHooks> = {}
): {
  readonly hooks: SessionTerminationHooks;
  readonly events: string[];
} => {
  const events: string[] = [];
  const hooks: SessionTerminationHooks = {
    sessionId: 'sess-term-1',
    onStartStopping: (force) => Effect.sync(() => void events.push(`start:${force}`)),
    onEscalateForce: () => Effect.sync(() => void events.push('escalate')),
    disposeTerminals: () => Effect.sync(() => void events.push('disposeTerminals')),
    closeAcpSession: () => Effect.sync(() => void events.push('closeAcpSession')),
    terminateActiveProcess: (force) => Effect.sync(() => void events.push(`termActive:${force}`)),
    terminateAgentProcess: (force) => Effect.sync(() => void events.push(`termAgent:${force}`)),
    terminateSandbox: (force) => Effect.sync(() => void events.push(`termSandbox:${force}`)),
    onPhysicalTerminationFailed: (failures) =>
      Effect.sync(() => void events.push(`physicalFailed:${failures.length}`)),
    cleanupSandbox: () => Effect.sync(() => void events.push('cleanupSandbox')),
    onSandboxCleanupFailed: () => Effect.sync(() => void events.push('sandboxCleanupFailed')),
    shutdownAgentRuntime: () => Effect.sync(() => void events.push('shutdownRuntime')),
    releaseCredentials: () => Effect.sync(() => void events.push('releaseCredentials')),
    cleanupExternalMcp: () => Effect.sync(() => void events.push('cleanupMcp')),
    onFinalized: (hasFailures) => Effect.sync(() => void events.push(`finalized:${hasFailures}`)),
    ...overrides,
  };
  return { hooks, events };
};

describe('SessionTerminationCoordinator (Effect v4 L4)', () => {
  it('coalesces concurrent graceful calls into one ordered teardown and emits finalized once', async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const closeEntered = yield* Deferred.make<void>();
        const closeRelease = yield* Deferred.make<void>();
        const { hooks, events } = makeHooks({
          closeAcpSession: () =>
            Effect.gen(function* () {
              events.push('closeAcpSession:start');
              yield* Deferred.succeed(closeEntered, undefined);
              yield* Deferred.await(closeRelease);
              events.push('closeAcpSession:end');
            }),
        });

        const coordinator = yield* makeSessionTerminationCoordinator(hooks);
        const first = yield* Effect.forkChild(coordinator.terminate(false));
        yield* Deferred.await(closeEntered);

        expect(yield* coordinator.isTerminating).toBe(true);
        const second = yield* Effect.forkChild(coordinator.terminate(false));
        yield* Effect.yieldNow;
        yield* Deferred.succeed(closeRelease, undefined);

        yield* Fiber.join(first);
        yield* Fiber.join(second);
        expect(yield* coordinator.isTerminating).toBe(false);
        return events;
      })
    );

    expect(result.filter((e) => e.startsWith('start:'))).toEqual(['start:false']);
    expect(result.filter((e) => e.startsWith('finalized:'))).toEqual(['finalized:false']);
    expect(result.indexOf('closeAcpSession:end')).toBeLessThan(result.indexOf('termAgent:false'));
    expect(result.indexOf('termSandbox:false')).toBeLessThan(result.indexOf('cleanupSandbox'));
    expect(result.indexOf('cleanupSandbox')).toBeLessThan(result.indexOf('shutdownRuntime'));
  });

  it('escalates an in-flight graceful stop immediately when terminate(true) joins', async () => {
    const events = await Effect.runPromise(
      Effect.gen(function* () {
        const closeBlocked = yield* Deferred.make<void>();
        const closeNeverReturns = yield* Deferred.make<void>();
        const escalateRan = yield* Deferred.make<void>();
        const { hooks, events: log } = makeHooks({
          onEscalateForce: () =>
            Effect.gen(function* () {
              log.push('escalate');
              yield* Deferred.succeed(escalateRan, undefined);
            }),
          closeAcpSession: () =>
            Effect.gen(function* () {
              log.push('closeAcpSession:blocked');
              yield* Deferred.succeed(closeBlocked, undefined);
              yield* Deferred.await(closeNeverReturns);
            }),
        });

        const coordinator = yield* makeSessionTerminationCoordinator(hooks);
        const graceful = yield* Effect.forkChild(coordinator.terminate(false));
        yield* Deferred.await(closeBlocked);

        const forced = yield* Effect.forkChild(coordinator.terminate(true));
        yield* Deferred.await(escalateRan);
        yield* Fiber.join(graceful);
        yield* Fiber.join(forced);
        return log;
      })
    );

    expect(events).toContain('escalate');
    expect(events).toContain('termActive:true');
    expect(events).toContain('termAgent:true');
    expect(events).toContain('termSandbox:true');
    expect(events.filter((e) => e.startsWith('finalized:'))).toEqual(['finalized:false']);
  });

  it('retains resources on physical termination failure without caching the rejection so a retry succeeds', async () => {
    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        let attempt = 0;
        const { hooks, events } = makeHooks({
          terminateAgentProcess: () =>
            Effect.suspend(() => {
              attempt += 1;
              if (attempt === 1) {
                return Effect.fail(new Error('agent survived SIGKILL'));
              }
              events.push('termAgent:retry-ok');
              return Effect.void;
            }),
          terminateSandbox: () =>
            Effect.suspend(() =>
              attempt === 1 ? Effect.fail(new Error('sandbox busy')) : Effect.void
            ),
        });

        const coordinator = yield* makeSessionTerminationCoordinator(hooks);
        const firstExit = yield* Effect.exit(coordinator.terminate(true));
        expect(yield* coordinator.isTerminating).toBe(false);

        const secondExit = yield* Effect.exit(coordinator.terminate(true));
        return { firstExit, secondExit, events };
      })
    );

    expect(Exit.isFailure(outcome.firstExit)).toBe(true);
    if (Exit.isFailure(outcome.firstExit)) {
      const err = Cause.squash(outcome.firstExit.cause);
      expect(err).toBeInstanceOf(AggregateError);
      expect((err as AggregateError).errors).toHaveLength(2);
    }
    expect(outcome.events).toContain('physicalFailed:2');
    expect(Exit.isSuccess(outcome.secondExit)).toBe(true);
    expect(outcome.events).toContain('termAgent:retry-ok');
    expect(outcome.events).toContain('finalized:false');
  });

  it('continues sibling post-cleanup steps and still finalizes when one post-cleanup step fails', async () => {
    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const { hooks, events } = makeHooks({
          releaseCredentials: () => Effect.fail(new Error('credential lease revoke failed')),
        });
        const coordinator = yield* makeSessionTerminationCoordinator(hooks);
        const exit = yield* Effect.exit(coordinator.terminate(false));
        return { exit, events };
      })
    );

    expect(Exit.isFailure(outcome.exit)).toBe(true);
    if (Exit.isFailure(outcome.exit)) {
      expect(String(Cause.squash(outcome.exit.cause))).toContain('credential lease revoke failed');
    }
    expect(outcome.events).toContain('shutdownRuntime');
    expect(outcome.events).toContain('cleanupMcp');
    expect(outcome.events).toContain('finalized:true');
  });
});
