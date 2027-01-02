import { Duration, Effect, FiberMap, Stream } from 'effect';
import { ChildProcess, type ChildProcessSpawner } from 'effect/process';
import type { Logger } from '@/utils/logger';

/**
 * Learns that a pull request changed from GitHub's event stream, through one
 * `gh event listen` process per PR (gh 2.105 or newer). GitHub decides per
 * client whether an account may subscribe, so the released `gh` can listen
 * where a request made by Lody is refused.
 *
 * A signal only says when to read a PR. Listening never carries PR state, and
 * the reconciler polls exactly as before for a PR whose listener is missing,
 * refused or disconnected.
 */
export type PullRequestSignal = 'attached' | 'changed' | 'detached';

const EVENT_TYPES = [
  'head.changed',
  'state.changed',
  'merge_conflict',
  'review.submitted',
  'check_suite.status.changed',
]
  .map((name) => `com.github.pull_request.${name}.v1`)
  .join(',');

/** A PR that is only glanced at never starts a process. */
const START_DELAY = Duration.seconds(10);
/** Bounds how long a listener can outlive a daemon that was killed. */
const PROCESS_LIFETIME = '1h';
const MAX_RETRY_MINUTES = 60;

/** Any other status line means detached, so a reworded message costs polling, not freshness. */
const ATTACHED_LINES: ReadonlySet<string> = new Set([
  'Listening for events.',
  'Listening for events on a new subscription.',
]);
const ATTACHED_NOTE_PREFIX = 'Changes made ';

export const makePrEventListeners = Effect.fnUntraced(function* (options: {
  readonly logger: Logger;
  readonly onSignal: (prUrl: string, signal: PullRequestSignal) => void;
}) {
  const { logger, onSignal } = options;
  const fibers = yield* FiberMap.make<string>();
  const run = yield* FiberMap.runtime(fibers)<ChildProcessSpawner.ChildProcessSpawner>();

  const listenOnce = Effect.fnUntraced(
    function* (prUrl: string) {
      const child = yield* ChildProcess.make(
        'gh',
        [
          ...['event', 'listen', '--follow', '--timeout', PROCESS_LIFETIME],
          ...['--resource', prUrl, '--event', EVENT_TYPES],
        ],
        { extendEnv: true, stdin: 'ignore', windowsHide: true }
      );
      let attached = false;
      const eachLine = (output: typeof child.stdout, onLine: (line: string) => void) =>
        output.pipe(
          Stream.decodeText(),
          Stream.splitLines,
          Stream.filter((line) => line !== ''),
          Stream.runForEach((line) => Effect.sync(() => onLine(line)))
        );
      yield* Effect.all(
        [
          eachLine(child.stdout, () => onSignal(prUrl, 'changed')),
          eachLine(child.stderr, (line) => {
            if (ATTACHED_LINES.has(line)) {
              attached = true;
              onSignal(prUrl, 'attached');
            } else if (!line.startsWith(ATTACHED_NOTE_PREFIX)) {
              onSignal(prUrl, 'detached');
            }
          }),
        ],
        { concurrency: 'unbounded', discard: true }
      );
      return attached;
    },
    Effect.scoped,
    Effect.catch(() => Effect.succeed(false))
  );

  const keepListening = Effect.fnUntraced(function* (prUrl: string) {
    yield* Effect.sleep(START_DELAY);
    let failures = 0;
    while (true) {
      const attached = yield* listenOnce(prUrl).pipe(
        Effect.ensuring(Effect.sync(() => onSignal(prUrl, 'detached')))
      );
      failures = attached ? 0 : failures + 1;
      const retryMinutes = Math.min(MAX_RETRY_MINUTES, 2 ** failures);
      logger.debug(
        `[pr-poller] Event listener ended (attached=${attached}); next start in ${retryMinutes} min`
      );
      yield* Effect.sleep(Duration.minutes(retryMinutes));
    }
  });

  return {
    /** Listen to exactly these PRs. Call it again with the same set at any time. */
    follow: (prUrls: ReadonlySet<string>): void => {
      for (const [prUrl, fiber] of Array.from(fibers)) {
        if (!prUrls.has(prUrl)) fiber.interruptUnsafe();
      }
      for (const prUrl of prUrls) run(prUrl, keepListening(prUrl), { onlyIfMissing: true });
    },
  };
});
