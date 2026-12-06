import { Clock, Deferred, Effect, Fiber } from 'effect';
import { LocalCryptoWork } from '@lody/e2ee-core/services';
import { fail } from './errors';

/** Default upper bound of one remote round while a serial owner holds its permit. */
export const REMOTE_ROUND_DEADLINE_MS = 30_000;

/** Optional deadline configuration of a personal host. `sleep` replaces the timer, so
 * tests decide when a deadline elapses instead of waiting on wall-clock time. */
export interface PersonalHostDeadlines {
  readonly remoteMs?: number;
  readonly sleep?: (ms: number) => Effect.Effect<void>;
}

/**
 * Bounds remote work by interrupting it at the deadline, which releases every permit
 * it holds. The retryable result is `network`; the outcome of an interrupted write is
 * unknown, so callers keep its retained original or journal for the exact retry and
 * never sign or generate anything new for it.
 *
 * Local cryptographic work that core marks through {@link LocalCryptoWork} (sealing,
 * signing and authenticating a rotation's envelope group) stops the clock: only
 * remote waiting counts, so a large workspace's rotation is not cut off mid-way.
 */
export const boundedBy =
  (deadlines: PersonalHostDeadlines | undefined) =>
  <A, E, R>(work: Effect.Effect<A, E, R>) =>
    Effect.scoped(
      Effect.gen(function* () {
        const ms = deadlines?.remoteMs ?? REMOTE_ROUND_DEADLINE_MS;
        const sleep = deadlines?.sleep ?? ((wait: number) => Effect.sleep(wait));
        const expired = yield* Deferred.make<void>();
        const scope = yield* Effect.scope;
        let remaining = ms,
          paused = 0,
          startedAt = 0,
          timer: Fiber.Fiber<unknown> | undefined;
        const arm = Effect.gen(function* () {
          startedAt = yield* Clock.currentTimeMillis;
          timer = yield* Effect.forkIn(
            sleep(remaining).pipe(Effect.andThen(Deferred.succeed(expired, undefined))),
            scope
          );
        });
        const pause = Effect.uninterruptible(
          Effect.gen(function* () {
            if (paused++ > 0 || !timer) return;
            const running = timer;
            timer = undefined;
            yield* Fiber.interrupt(running);
            remaining = Math.max(0, remaining - ((yield* Clock.currentTimeMillis) - startedAt));
          })
        );
        const resume = Effect.uninterruptible(
          Effect.suspend(() => (--paused > 0 || timer ? Effect.void : arm))
        );
        const local = LocalCryptoWork.of({
          run: (crypto) =>
            Effect.acquireUseRelease(
              pause,
              () => crypto,
              () => resume
            ),
        });
        yield* arm;
        return yield* Effect.raceFirst(
          Effect.provideService(work, LocalCryptoWork, local),
          Deferred.await(expired).pipe(Effect.andThen(Effect.fail(fail('network', 'deadline'))))
        );
      })
    );
