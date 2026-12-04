import { describe, expect, it } from '@effect/vitest';
import { Cause, Deferred, Effect, Exit, Fiber, Option, Stream } from 'effect';
import { TestClock } from 'effect/testing';

import type { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';

import { runCommand, spawnIpcChild } from '../src/node/process';
import { signalChildTreeNowLegacy } from '../src/node/process';
import { spawnProcess as acquireProcess, type SpawnSpec } from '../src/node/process';
import { processLayer, isPidAliveSyncLegacy, terminatePidLegacy } from '../src/node/process';
import { terminateTree, windowsTree, type NodeProcessApi } from '../src/node/process';
import { resolveWindowsCommand } from '../src/node/process';
import { FakeProcessTable } from '../src/node/process-testing';

const spawnProcess = (spec: SpawnSpec) => acquireProcess(spec, { graceMs: 0, killWaitMs: 0 });

const GRACEFUL = { graceMs: 5_000, killWaitMs: 5_000 };
const FORCED = { graceMs: 0, killWaitMs: 5_000 };
const agentSpec: SpawnSpec = {
  command: 'agent',
  args: [],
  options: { stdio: 'pipe' },
  processGroup: true,
};

const failureOf = <A, E>(exit: Exit.Exit<A, E>): E | undefined =>
  Exit.isFailure(exit) ? Option.getOrUndefined(Cause.findErrorOption(exit.cause)) : undefined;

describe('owner-confirmed pid termination', () => {
  // The installer ends a Host the owner agreed to stop; it must reach exactly that
  // process and never init, its own process group or every process (pid <= 1).
  it('signals only the named process and refuses pids that address groups or init', async () => {
    const table = new FakeProcessTable();
    const host = table.api.spawn('host', [], {}).pid ?? -1;
    const sibling = table.api.spawn('sibling', [], {}).pid ?? -1;
    await terminatePidLegacy(host, GRACEFUL, { nodeProcess: table.api });
    expect(table.isAlive(host)).toBe(false);
    expect(table.isAlive(sibling)).toBe(true);
    expect(table.delivered).toEqual([{ target: host, signal: 'SIGTERM' }]);
    for (const pid of [1, 0, -1, -sibling]) {
      await expect(terminatePidLegacy(pid, FORCED, { nodeProcess: table.api })).rejects.toThrow(
        /Refusing/
      );
    }
    expect(table.delivered).toHaveLength(1);
    expect(table.isAlive(sibling)).toBe(true);
  });
});

describe('process tree termination (Windows)', () => {
  // Windows reuses pids quickly; an exit handler must not taskkill whatever
  // process now holds the exited child's pid.
  it('never runs taskkill for a root that has already exited', () => {
    const table = new FakeProcessTable('win32');
    const child = table.api.spawn('cli', [], {});
    table.exitOnItsOwn(child.pid ?? -1);

    signalChildTreeNowLegacy(child, 'SIGKILL', { processGroup: false }, { nodeProcess: table.api });

    expect(table.spawned.filter((call) => call.command === 'taskkill')).toEqual([]);
  });

  it('never force-kills a bare pid after taskkill exits 128', async () => {
    const table = new FakeProcessTable('win32');
    table.queueSpawn({ ignores: ['SIGTERM'] });
    const host = table.api.spawn('host', [], {}).pid ?? -1;
    table.addDescendant(host, { ignores: ['SIGTERM'] });

    await terminatePidLegacy(host, GRACEFUL, { nodeProcess: table.api });

    expect(table.delivered).toEqual([{ target: host, signal: 'SIGTERM' }]);
  });

  it.effect('waits for the exit record instead of forcing a root that taskkill did not find', () =>
    Effect.gen(function* () {
      const table = new FakeProcessTable('win32');
      const answered = Deferred.makeUnsafe<void>();
      const nodeProcess: NodeProcessApi = {
        ...table.api,
        spawn: (command, args, options) => {
          const spawned = table.api.spawn(command, args, options);
          spawned.once('close', () => Deferred.doneUnsafe(answered, Effect.void));
          return spawned;
        },
      };
      const child = table.api.spawn('agent', [], {});
      const root = child.pid ?? -1;
      table.exitUnreaped(root);

      const terminating = yield* Effect.forkChild(
        terminateTree(windowsTree(nodeProcess, Object.assign(child, { pid: root })), GRACEFUL)
      );
      yield* Deferred.await(answered);
      yield* TestClock.adjust('20 millis');
      table.reap(root);
      yield* TestClock.adjust('20 millis');
      yield* Fiber.join(terminating);

      expect(
        table.spawned.filter((call) => call.command === 'taskkill').map((call) => call.args)
      ).toEqual([['/PID', String(root), '/T']]);
    })
  );
});

const readPidLine = (stream: Readable | null) =>
  Effect.callback<number, Error>((resume) => {
    if (!stream) {
      resume(Effect.fail(new Error('stdout is not piped')));
      return Effect.void;
    }
    let buffered = '';
    const onData = (chunk: Buffer) => {
      buffered += chunk.toString('utf8');
      const line = buffered.split('\n')[0];
      if (buffered.includes('\n') && line) resume(Effect.succeed(Number(line.trim())));
    };
    stream.on('data', onData);
    return Effect.sync(() => {
      stream.off('data', onData);
    });
  });

describe('process tree termination (real processes)', () => {
  it.live.skipIf(process.platform === 'win32')(
    'kills a real grandchild left running by an exited leader',
    () =>
      Effect.gen(function* () {
        const managed = yield* spawnProcess({
          command: '/bin/sh',
          args: ['-c', 'sleep 30 & echo $!'],
          options: { stdio: ['ignore', 'pipe', 'ignore'] },
          processGroup: true,
        });
        const grandchild = yield* readPidLine(managed.child.stdout);
        yield* managed.exited;
        expect(isPidAliveSyncLegacy(grandchild)).toBe(true);

        yield* managed.terminate(FORCED);

        expect(isPidAliveSyncLegacy(grandchild)).toBe(false);
      }).pipe(Effect.scoped, Effect.provide(processLayer({})))
  );

  it.live.skipIf(process.platform === 'win32')(
    'lets a launcher exit while an unrefed child remains alive',
    () =>
      Effect.gen(function* () {
        const managed = yield* acquireProcess(
          {
            command: process.execPath,
            args: [
              '--experimental-strip-types',
              '--no-warnings',
              fileURLToPath(new URL('./fixtures/unref-process.mjs', import.meta.url)),
              fileURLToPath(new URL('../src/node/process.ts', import.meta.url)),
            ],
            options: { stdio: ['ignore', 'pipe', 'ignore'] },
            processGroup: true,
          },
          FORCED
        );
        const childPid = yield* readPidLine(managed.child.stdout);
        const exit = yield* managed.exited.pipe(Effect.timeout('5 seconds'));
        expect(exit.code).toBe(0);
        expect(isPidAliveSyncLegacy(childPid)).toBe(true);
        yield* managed.terminate(FORCED);
        expect(isPidAliveSyncLegacy(childPid)).toBe(false);
      }).pipe(Effect.scoped, Effect.provide(processLayer({})))
  );

  // Until Node reports a failed spawn, `child.kill()` reaches pid 0: the
  // caller's own process group (the daemon, or Electron main with it).
  it.live.skipIf(process.platform === 'win32')(
    'never signals its own process group when terminating a child that failed to spawn',
    () =>
      Effect.gen(function* () {
        const output = yield* runCommand({
          command: process.execPath,
          args: [
            '--experimental-strip-types',
            '--no-warnings',
            fileURLToPath(new URL('./fixtures/terminate-failed-spawn.mjs', import.meta.url)),
            fileURLToPath(new URL('../src/node/process.ts', import.meta.url)),
          ],
          timeout: '20 seconds',
        });
        expect(output.stdout.toString('utf8').trim()).toBe('survived');
        expect(output.code).toBe(0);
      }).pipe(Effect.scoped, Effect.provide(processLayer({})))
  );
});

describe('resolveWindowsCommand', () => {
  const files = new Set([
    'C:\\repo\\git.cmd',
    'C:\\repo\\tools\\build.cmd',
    'C:\\Program Files\\Git\\cmd\\git.exe',
    'C:\\Users\\me\\AppData\\Roaming\\npm\\claude.cmd',
  ]);
  // Windows file names are case-insensitive; PATHEXT entries are upper case.
  const isFile = (filePath: string) =>
    Array.from(files).some((file) => file.toLowerCase() === filePath.toLowerCase());
  const env = {
    Path: 'C:\\Program Files\\Git\\cmd;.;"C:\\Users\\me\\AppData\\Roaming\\npm"',
    PATHEXT: '.COM;.EXE;.BAT;.CMD',
  };

  // A repository cannot make Lody run its own `git.cmd`.
  it('resolves a bare name from absolute PATH entries only, never the working directory', () => {
    expect(resolveWindowsCommand('git', { cwd: 'C:\\repo', env }, isFile)).toBe(
      'C:\\Program Files\\Git\\cmd\\git.EXE'
    );
    expect(resolveWindowsCommand('claude', { cwd: 'C:\\repo', env }, isFile)).toBe(
      'C:\\Users\\me\\AppData\\Roaming\\npm\\claude.CMD'
    );
  });
});

it('exchanges IPC frames, drains final log fragments and reports real child exit', async () => {
  const result = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const child = yield* spawnIpcChild({
          command: process.execPath,
          args: [
            '-e',
            `process.once('message', m => { console.error('received'); process.stdout.write('done'); process.send(m, () => process.disconnect()); });`,
          ],
        });
        yield* child.send({ value: 42 });
        const messages = yield* Stream.runCollect(child.messages);
        return { messages, exit: yield* child.exit, logs: yield* child.ringBuffer };
      })
    ).pipe(Effect.provide(processLayer({})))
  );
  expect(result.messages).toEqual([{ value: 42 }]);
  expect(result.exit.code).toBe(0);
  expect([...result.logs].sort()).toEqual(['done', 'received']);
});

it('retains bounded output and releases the IPC tree when the consumer scope closes', async () => {
  const table = new FakeProcessTable();
  const pid = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* table.api.spawnIpcChild({ command: 'worker', args: [] });
        const child = table.childOf(handle.pid)!;
        child.stdout.write('discard\n');
        child.stderr.write(('x'.repeat(17000) + '\n').repeat(18));
        const logs = yield* handle.ringBuffer;
        expect(logs.length).toBe(16);
        expect(logs.every((line) => line.length === 16384)).toBe(true);
        yield* handle.send({ request: 1 });
        expect(child.sent).toEqual([{ request: 1 }]);
        child.disconnect();
        expect(failureOf(yield* Effect.exit(handle.send({ request: 2 })))?._tag).toBe(
          'ProcessIpcError'
        );
        return handle.pid;
      })
    ).pipe(Effect.provide(processLayer({ nodeProcess: table.api })))
  );
  expect(table.isAlive(pid)).toBe(false);
});
