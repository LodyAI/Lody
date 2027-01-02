import { describe, expect, it } from '@effect/vitest';
import { FakeProcessTable, type FakeChildProcess } from '@lody/shared/node/process-testing';
import { Effect, Queue } from 'effect';
import { TestClock } from 'effect/testing';
import { platformLayer } from '@/platform/process-options';
import type { Logger } from '@/utils/logger';
import { makePrEventListeners, type PullRequestSignal } from './pr-event-listeners';

const PR = 'https://github.com/owner/repo/pull/7';

const logger: Logger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  success: () => {},
  debug: () => {},
  trace: () => {},
  setLevel: () => {},
  setDebug: () => {},
  child: () => logger,
  close: async () => {},
};

const setup = Effect.gen(function* () {
  const table = new FakeProcessTable();
  const starts = yield* Queue.unbounded<FakeChildProcess>();
  const signals = yield* Queue.unbounded<PullRequestSignal>();
  const listeners = yield* makePrEventListeners({
    logger,
    onSignal: (_prUrl, signal) => Queue.offerUnsafe(signals, signal),
  }).pipe(
    Effect.provide(
      platformLayer({
        logger,
        nodeProcess: {
          ...table.api,
          spawn: (command, args, options) => {
            const child = table.api.spawn(command, args, options);
            const fake = child.pid === undefined ? undefined : table.childOf(child.pid);
            if (fake) Queue.offerUnsafe(starts, fake);
            return child;
          },
        },
      })
    )
  );
  const exit = (child: FakeChildProcess, code: number) => {
    if (child.pid !== undefined) table.exitOnItsOwn(child.pid, code);
  };
  return { table, starts, signals, follow: listeners.follow, exit };
});

describe('PR event listeners', () => {
  it.effect('signals attachment, events and disconnection, and ends with the PR', () =>
    Effect.gen(function* () {
      const { table, starts, signals, follow } = yield* setup;
      follow(new Set([PR]));
      yield* TestClock.adjust('10 seconds');
      const child = yield* Queue.take(starts);
      follow(new Set([PR]));
      expect(table.spawned).toHaveLength(1);
      expect(table.spawned[0]?.command).toBe('gh');
      expect(table.spawned[0]?.args).toEqual(
        expect.arrayContaining(['event', 'listen', '--follow', '--resource', PR])
      );

      child.stderr.write('Listening for events.\n');
      expect(yield* Queue.take(signals)).toBe('attached');
      child.stderr.write('Changes made before this point are not reported; read them.\n');
      child.stdout.write('{"type":"com.github.pull_request.head.changed.v1"}\n');
      expect(yield* Queue.take(signals)).toBe('changed');
      child.stderr.write('Event stream ended; reconnecting in 2s\n');
      expect(yield* Queue.take(signals)).toBe('detached');
      child.stderr.write('Listening for events on a new subscription.\n');
      expect(yield* Queue.take(signals)).toBe('attached');

      follow(new Set());
      expect(yield* Queue.take(signals)).toBe('detached');
      expect(table.isAlive(child.pid ?? 0)).toBe(false);
    })
  );

  it.effect('starts nothing for a PR that is dropped within seconds', () =>
    Effect.gen(function* () {
      const { table, follow } = yield* setup;
      follow(new Set([PR]));
      yield* TestClock.adjust('9 seconds');
      follow(new Set());
      yield* TestClock.adjust('1 hour');
      expect(table.spawned).toHaveLength(0);
    })
  );

  it.effect('backs off while gh cannot listen, and starts over after it could', () =>
    Effect.gen(function* () {
      const { table, starts, signals, follow, exit } = yield* setup;
      const startsAfter = Effect.fnUntraced(function* (seconds: number) {
        const before = table.spawned.length;
        yield* TestClock.adjust(`${seconds - 1} seconds`);
        expect(table.spawned).toHaveLength(before);
        yield* TestClock.adjust('1 second');
        expect(table.spawned).toHaveLength(before + 1);
      });

      table.queueSpawn({ failWith: Object.assign(new Error('spawn gh'), { code: 'ENOENT' }) });
      follow(new Set([PR]));
      yield* startsAfter(10);
      expect(yield* Queue.take(signals)).toBe('detached');

      yield* startsAfter(2 * 60);
      const refused = yield* Queue.take(starts);
      refused.stderr.write('HTTP 403: Event subscriptions are not enabled for this account\n');
      expect(yield* Queue.take(signals)).toBe('detached');
      exit(refused, 1);
      expect(yield* Queue.take(signals)).toBe('detached');

      yield* startsAfter(4 * 60);
      const listening = yield* Queue.take(starts);
      listening.stderr.write('Listening for events.\n');
      expect(yield* Queue.take(signals)).toBe('attached');
      exit(listening, 8);
      expect(yield* Queue.take(signals)).toBe('detached');

      yield* startsAfter(60);
    })
  );
});
