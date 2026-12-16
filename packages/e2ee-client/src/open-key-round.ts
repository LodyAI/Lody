import { Clock, Effect } from 'effect';
import type { E2eeRuntimeStatus } from '@lody/platform';

/** One workspace's schedule, owned by its host for as long as the limit must hold. */
export interface OpenKeyRoundSlot {
  running: boolean;
  /** Earliest time, in the schedule's clock, at which another round may start. */
  due: number;
}

export interface OpenKeyRoundOptions {
  readonly delay?: number;
  readonly interval?: number;
  /** Tests inject `sleep` and `now` instead of waiting. */
  readonly sleep?: (ms: number) => Effect.Effect<void>;
  readonly now?: Effect.Effect<number>;
}

/**
 * The background key round after an open, shared by the portable and desktop hosts. It
 * starts after a delay, so the open and its first reads go first. At most one per slot
 * waits or runs, and rounds that reached the workspace are spaced by the interval.
 *
 * `round` borrows the open workspace, runs `begin` once it has it, then does its work; it
 * must never open a workspace. A round that found none spends no interval. Returns
 * undefined when no round may start; otherwise the caller runs the returned program in
 * the background and only reports its failure.
 */
export const startOpenKeyRound = <E>(
  slot: OpenKeyRoundSlot,
  opened: Pick<E2eeRuntimeStatus, 'memberRole' | 'deviceKind'>,
  round: (begin: Effect.Effect<void>) => Effect.Effect<unknown, E>,
  options: OpenKeyRoundOptions = {}
): Effect.Effect<void, E> | undefined => {
  if (
    slot.running ||
    opened.memberRole === null ||
    opened.deviceKind === null ||
    opened.deviceKind === 'recovery'
  )
    return undefined;
  const {
    delay = 30_000,
    interval = 10 * 60_000,
    sleep = (ms: number) => Effect.sleep(ms),
    now = Clock.currentTimeMillis,
  } = options;
  slot.running = true;
  return Effect.gen(function* () {
    if ((yield* now) < slot.due) return;
    yield* sleep(delay);
    yield* round(
      Effect.map(now, (time) => {
        slot.due = time + interval;
      })
    );
  }).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        slot.running = false;
      })
    )
  );
};
