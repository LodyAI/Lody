import { describe, expect, it } from '@effect/vitest';
import { Cause, Deferred, Effect, Exit, Fiber, Option, Stream } from 'effect';
import { TestClock } from 'effect/testing';

import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';

import { runCommand, spawnIpcChild } from '../src/node/process';
import { signalChildTreeNowLegacy } from '../src/node/process';
import { spawnProcess as acquireProcess, type SpawnSpec } from '../src/node/process';
import {
  processLayer,
  isPidAliveSyncLegacy,
  terminatePidLegacy,
  parseLinuxProcStatStarttime,
  readProcessStartIdentity,
  readProcessStartIdentityLegacy,
  TerminationFailed,
  createWindowsJobOwner,
  terminateChildTreeLegacy,
} from '../src/node/process';
import {
  posixGroupTree,
  terminateTree,
  windowsTree,
  type NodeProcessApi,
} from '../src/node/process';
import { resolveCommandFromPath, resolveWindowsCommand } from '../src/node/process';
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

describe('resolveCommandFromPath', () => {
  it('resolves bare commands across absolute PATH entries, skips non-executables, and rejects paths with separators', async () => {
    expect(
      resolveCommandFromPath('./bin/nmem', { platform: 'linux', env: { PATH: '/usr/bin' } })
    ).toBeNull();
    expect(
      resolveCommandFromPath('nmem\0', { platform: 'linux', env: { PATH: '/usr/bin' } })
    ).toBeNull();
    expect(
      resolveCommandFromPath('nmem', {
        platform: 'win32',
        env: { Path: 'relative;C:\\Tools', PATHEXT: '.EXE;.CMD' },
        isExecutable: (candidate) => candidate === 'C:\\Tools\\nmem.EXE',
      })
    ).toBe('C:\\Tools\\nmem.EXE');

    if (process.platform === 'win32') return;
    const root = await mkdtemp(path.join(os.tmpdir(), 'lody-resolve-cmd-'));
    try {
      const nonExecDir = path.join(root, 'non-exec');
      const execDir = path.join(root, 'exec');
      await mkdir(nonExecDir, { recursive: true });
      await mkdir(execDir, { recursive: true });
      await writeFile(path.join(nonExecDir, 'nmem'), '#!/bin/sh\n', 'utf8');
      await chmod(path.join(nonExecDir, 'nmem'), 0o644);
      const realBin = path.join(execDir, 'nmem');
      await writeFile(realBin, '#!/bin/sh\n', 'utf8');
      await chmod(realBin, 0o755);

      expect(
        resolveCommandFromPath('nmem', {
          platform: 'linux',
          env: { PATH: `relative:${nonExecDir}:${execDir}` },
        })
      ).toBe(realBin);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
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

describe('readProcessStartIdentity', () => {
  const makeLinuxStat = (pid: number, comm: string, starttime: string) =>
    `${pid} (${comm}) S 1 ${pid} ${pid} 0 -1 4194304 100 0 0 0 10 5 0 0 20 0 1 0 ${starttime} 12345 42`;

  it('parses /proc/<pid>/stat starttime past the last ) even when comm contains ") ("', () => {
    expect(parseLinuxProcStatStarttime(makeLinuxStat(42, 'worker ) (main', '987654321'))).toBe(
      '987654321'
    );
    expect(parseLinuxProcStatStarttime('42 (no-rparen')).toBeNull();
    expect(parseLinuxProcStatStarttime('42 (short) S 1 2')).toBeNull();
    expect(parseLinuxProcStatStarttime(makeLinuxStat(42, 'bad', 'not-a-number'))).toBeNull();
  });

  it('returns the same identity across repeated Linux reads and null when /proc entries are missing', async () => {
    const table = new FakeProcessTable('linux');
    const files = new Map<string, string>([
      ['/proc/42/stat', makeLinuxStat(42, 'node ) (worker', '987654321')],
      ['/proc/sys/kernel/random/boot_id', '11111111-2222-3333-4444-555555555555\n'],
    ]);
    const nodeProcess: NodeProcessApi = {
      ...table.api,
      readProcFile: (filePath) => files.get(filePath) ?? null,
    };

    const first = await readProcessStartIdentityLegacy(42, { nodeProcess });
    const second = await readProcessStartIdentityLegacy(42, { nodeProcess });

    expect(first).toBe('11111111-2222-3333-4444-555555555555:987654321');
    expect(second).toBe(first);
    expect(await readProcessStartIdentityLegacy(999_999, { nodeProcess })).toBeNull();

    files.delete('/proc/sys/kernel/random/boot_id');
    expect(await readProcessStartIdentityLegacy(42, { nodeProcess })).toBeNull();
  });

  it('reads trimmed ps lstart output on macOS and returns null on non-zero exit', async () => {
    const table = new FakeProcessTable('darwin');
    const nodeProcess: NodeProcessApi = {
      ...table.api,
      spawn: (command, args, options) => {
        const child = table.api.spawn(command, args, options);
        if (command === 'ps' && child.pid !== undefined) {
          const targetPid = args[args.indexOf('-p') + 1];
          if (targetPid === '42') {
            child.stdout?.write('Sat Dec  5 04:58:30 2026    \n');
            table.exitOnItsOwn(child.pid, 0);
          } else {
            table.exitOnItsOwn(child.pid, 1);
          }
        }
        return child;
      },
    };

    expect(await readProcessStartIdentityLegacy(42, { nodeProcess })).toBe(
      'Sat Dec  5 04:58:30 2026'
    );
    expect(await readProcessStartIdentityLegacy(999_999, { nodeProcess })).toBeNull();
    expect(await readProcessStartIdentityLegacy(0, { nodeProcess })).toBeNull();
    expect(await readProcessStartIdentityLegacy(-1, { nodeProcess })).toBeNull();
  });

  it.effect('bounds hanging ps probes on macOS with a timeout and cleans up the child', () =>
    Effect.gen(function* () {
      const table = new FakeProcessTable('darwin');
      let psPid = -1;
      const nodeProcess: NodeProcessApi = {
        ...table.api,
        spawn: (command, args, options) => {
          const child = table.api.spawn(command, args, options);
          if (command === 'ps' && child.pid !== undefined) {
            psPid = child.pid;
          }
          return child;
        },
      };

      const fiber = yield* Effect.forkChild(
        readProcessStartIdentity(42).pipe(Effect.provide(processLayer({ nodeProcess })))
      );
      yield* TestClock.adjust('2 seconds');
      const identity = yield* Fiber.join(fiber);

      expect(identity).toBeNull();
      expect(psPid).toBeGreaterThan(0);
      expect(table.isAlive(psPid)).toBe(false);
    })
  );

  it('returns null on unsupported platforms', async () => {
    const table = new FakeProcessTable('win32');
    expect(await readProcessStartIdentityLegacy(42, { nodeProcess: table.api })).toBeNull();
  });

  it.live.skipIf(process.platform === 'win32')(
    'reads a stable identity for the current OS process and null after a child exits',
    () =>
      Effect.gen(function* () {
        const first = yield* readProcessStartIdentity(process.pid);
        const second = yield* readProcessStartIdentity(process.pid);
        expect(typeof first).toBe('string');
        expect(first!.length).toBeGreaterThan(0);
        expect(second).toBe(first);

        const managed = yield* spawnProcess({
          command: process.execPath,
          args: ['-e', ''],
          options: { stdio: 'ignore' },
          processGroup: false,
        });
        const exitedPid = yield* managed.started;
        yield* managed.exited;

        expect(yield* readProcessStartIdentity(exitedPid)).toBeNull();
      }).pipe(Effect.scoped, Effect.provide(processLayer({})))
  );

  it.effect('supports async listProcessGroup results and treats null as still alive', () =>
    Effect.gen(function* () {
      const table = new FakeProcessTable('darwin');
      const zombieOnlyTree = posixGroupTree(
        {
          ...table.api,
          listProcessGroup: async () => [{ pid: 4242, zombie: true }],
        },
        4242
      );
      expect(yield* zombieOnlyTree.hasRunningMembers!).toBe(false);

      const unknownTree = posixGroupTree(
        {
          ...table.api,
          listProcessGroup: async () => null,
        },
        4242
      );
      expect(yield* unknownTree.hasRunningMembers!).toBe(true);
    })
  );

  it.effect(
    'completes runCommand immediately when completeWhenStdout matches and terminates lingering descendants',
    () =>
      Effect.gen(function* () {
        const table = new FakeProcessTable();
        table.queueSpawn({ ignores: ['SIGTERM'] });
        let rootPid = -1;
        let descendantPid = -1;
        const layer = processLayer({
          nodeProcess: {
            ...table.api,
            spawn: (command, args, options) => {
              const child = table.api.spawn(command, args, options);
              rootPid = child.pid!;
              descendantPid = table.addDescendant(rootPid, { ignores: ['SIGTERM'] });
              table.childOf(rootPid)!.stdout.write('prefix__DONE__');
              return child;
            },
          },
        });

        const output = yield* runCommand({
          command: '/bin/sh',
          args: ['-c', 'noop'],
          timeout: 5_000,
          abandonPolicy: { graceMs: 0, killWaitMs: 1_000 },
          completeWhenStdout: (stdout) => stdout.includes('__DONE__'),
        }).pipe(Effect.provide(layer));

        expect(output.code).toBe(0);
        expect(output.stdout.toString('utf8')).toBe('prefix__DONE__');
        expect(table.isAlive(rootPid)).toBe(false);
        expect(table.isAlive(descendantPid)).toBe(false);
      })
  );
});

describe('Windows Job Object ownership', () => {
  const waitForMicrotasks = Effect.promise(
    () => new Promise<void>((resolve) => setImmediate(resolve))
  );
  const jobSpec = (overrides: Partial<SpawnSpec> = {}): SpawnSpec => ({
    command: 'agent',
    args: [],
    options: { stdio: 'ignore' },
    processGroup: true,
    ...overrides,
  });

  it.effect(
    'kills job descendants when the root exits and closes the job after termination',
    () => {
      const table = new FakeProcessTable('win32', { windowsJob: true });
      return Effect.gen(function* () {
        const managed = yield* spawnProcess(jobSpec());
        const root = yield* managed.started;
        const descendant = table.addDescendant(root);
        expect(table.windowsJobs).toHaveLength(1);

        table.exitOnItsOwn(root);
        yield* waitForMicrotasks;

        expect(table.isAlive(root)).toBe(false);
        expect(table.isAlive(descendant)).toBe(false);
        expect(table.windowsJobs[0]?.terminated).toBe(true);

        yield* managed.terminate(FORCED);
        expect(table.windowsJobs[0]?.closed).toBe(true);
      }).pipe(Effect.scoped, Effect.provide(processLayer({ nodeProcess: table.api })));
    }
  );

  it.effect('surfaces a job termination failure for descendants of an exited root', () => {
    const table = new FakeProcessTable('win32', { windowsJob: true });
    return Effect.gen(function* () {
      const managed = yield* spawnProcess(jobSpec());
      const root = yield* managed.started;
      const descendant = table.addDescendant(root);
      table.windowsJobTerminateError = new Error('Access is denied');
      table.exitOnItsOwn(root);
      yield* waitForMicrotasks;
      expect(table.isAlive(descendant)).toBe(true);

      const exit = yield* Effect.exit(managed.terminate({ graceMs: 0, killWaitMs: 0 }));

      expect(failureOf(exit)).toBeInstanceOf(TerminationFailed);
      expect(table.isAlive(descendant)).toBe(true);
      table.windowsJobTerminateError = undefined;
      table.exitOnItsOwn(descendant);
      yield* waitForMicrotasks;
    }).pipe(Effect.scoped, Effect.provide(processLayer({ nodeProcess: table.api })));
  });

  it.effect('falls back to the bounded taskkill tree when Job ownership is refused', () => {
    const table = new FakeProcessTable('win32', { windowsJob: true });
    return Effect.gen(function* () {
      table.windowsJobAttachError = new Error('Access is denied');
      const managed = yield* spawnProcess(jobSpec());
      const root = yield* managed.started;
      const descendant = table.addDescendant(root);

      yield* managed.terminate(FORCED);

      expect(table.windowsJobs).toHaveLength(0);
      expect(table.isAlive(root)).toBe(false);
      expect(table.isAlive(descendant)).toBe(false);
      expect(
        table.spawned.filter((call) => call.command === 'taskkill').map((call) => call.args)
      ).toEqual([['/PID', String(root), '/T', '/F']]);
    }).pipe(Effect.scoped, Effect.provide(processLayer({ nodeProcess: table.api })));
  });

  it.effect('reuses the attached job when a legacy caller terminates the raw child', () => {
    const table = new FakeProcessTable('win32', { windowsJob: true });
    return Effect.gen(function* () {
      const managed = yield* spawnProcess(jobSpec());
      const root = yield* managed.started;
      const descendant = table.addDescendant(root);
      table.windowsJobTerminateError = new Error('Access is denied');
      table.exitOnItsOwn(root);
      yield* waitForMicrotasks;
      expect(table.isAlive(descendant)).toBe(true);
      table.windowsJobTerminateError = undefined;

      yield* Effect.promise(() =>
        terminateChildTreeLegacy(managed.child, FORCED, { nodeProcess: table.api })
      );

      expect(table.isAlive(descendant)).toBe(false);
      expect(table.windowsJobs[0]?.closed).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(processLayer({ nodeProcess: table.api })));
  });

  it.effect('keeps deliberate exclusions outside Job ownership', () =>
    Effect.gen(function* () {
      const table = new FakeProcessTable('win32', { windowsJob: true });
      const layer = processLayer({ nodeProcess: table.api });
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* spawnProcess(jobSpec({ preserveDescendantsOnSuccess: true })).pipe(
            Effect.provide(layer)
          );
          yield* spawnProcess(jobSpec({ windowsDetached: true })).pipe(Effect.provide(layer));
          yield* spawnProcess(jobSpec({ singleProcessOnly: true })).pipe(Effect.provide(layer));
        })
      );
      expect(table.windowsJobs).toHaveLength(0);
    })
  );

  it.effect('keeps runCommand preserve-on-success trees outside a kill-on-close job', () =>
    Effect.gen(function* () {
      const table = new FakeProcessTable('win32', { windowsJob: true });
      const layer = processLayer({
        nodeProcess: {
          ...table.api,
          spawn: (command, args, options) => {
            const child = table.api.spawn(command, args, options);
            if (child.pid !== undefined) table.exitOnItsOwn(child.pid);
            return child;
          },
        },
      });
      const output = yield* runCommand({
        command: 'git',
        args: ['status'],
        timeout: 1_000,
      }).pipe(Effect.provide(layer));
      expect(output.code).toBe(0);
      expect(table.windowsJobs).toHaveLength(0);
    })
  );
});

type FakeKernel32Call = { readonly name: string; readonly args: readonly unknown[] };
type FakeKernel32Handler = (...args: readonly unknown[]) => unknown;
type FakeKernel32Responses = Record<string, FakeKernel32Handler>;

const fakeKoffiModule = (responses: FakeKernel32Responses) => {
  const calls: FakeKernel32Call[] = [];
  let loads = 0;
  const module = {
    pointer: () => ({}),
    opaque: () => ({}),
    struct: (name: string) => ({ size: name.includes('ACCOUNTING') ? 48 : 144 }),
    load: () => {
      loads += 1;
      return {
        func: (definition: string) => {
          const name = /__stdcall\s+([A-Za-z0-9_]+)\s*\(/u.exec(definition)?.[1];
          if (!name) throw new Error(`missing __stdcall function name in ${definition}`);
          return (...args: readonly unknown[]) => {
            calls.push({ name, args });
            const handler = responses[name];
            return handler ? handler(...args) : 0;
          };
        },
      };
    },
  };
  return { module, calls, loads: () => loads };
};

const successfulKernel32 = (overrides: FakeKernel32Responses = {}) =>
  fakeKoffiModule({
    CreateJobObjectW: () => 10n,
    SetInformationJobObject: () => 1,
    OpenProcess: () => 20n,
    WaitForSingleObject: () => 0x102,
    AssignProcessToJobObject: () => 1,
    TerminateJobObject: () => 1,
    QueryInformationJobObject: (...args: readonly unknown[]) => {
      const info = args[2];
      if (info && typeof info === 'object') {
        (info as { ActiveProcesses?: number }).ActiveProcesses = 2;
      }
      return 1;
    },
    CloseHandle: () => 1,
    ...overrides,
  });

describe('Windows Job Object FFI owner', () => {
  it('creates a kill-on-close job, assigns the root, and exposes liveness/termination/close', () => {
    const fake = successfulKernel32();
    const owner = createWindowsJobOwner(() => fake.module);
    const handle = owner.attach(1234);
    expect(handle).toBeDefined();
    if (!handle) return;

    const create = fake.calls.find((call) => call.name === 'CreateJobObjectW');
    expect(create?.args).toEqual([null, null]);
    const setInfo = fake.calls.find((call) => call.name === 'SetInformationJobObject');
    expect(setInfo?.args[1]).toBe(9);
    expect(
      (setInfo?.args[2] as { BasicLimitInformation?: { LimitFlags?: number } })
        .BasicLimitInformation?.LimitFlags
    ).toBe(0x2000);
    expect(setInfo?.args[3]).toBe(144);
    const open = fake.calls.find((call) => call.name === 'OpenProcess');
    expect(open?.args).toEqual([0x100101, 0, 1234]);
    expect(fake.calls.find((call) => call.name === 'WaitForSingleObject')?.args).toEqual([20n, 0]);
    expect(fake.calls.find((call) => call.name === 'AssignProcessToJobObject')?.args).toEqual([
      10n,
      20n,
    ]);
    expect(
      fake.calls.filter((call) => call.name === 'CloseHandle').map((call) => call.args)
    ).toEqual([[20n]]);

    expect(handle.activeProcesses()).toBe(2);
    handle.terminate();
    expect(fake.calls.find((call) => call.name === 'TerminateJobObject')?.args).toEqual([10n, 1]);
    handle.close();
    handle.close();
    expect(
      fake.calls.filter((call) => call.name === 'CloseHandle').map((call) => call.args)
    ).toEqual([[20n], [10n]]);
    expect(() => handle.activeProcesses()).toThrow(/closed/);
    expect(() => handle.terminate()).toThrow(/closed/);
  });

  it('returns undefined and closes both handles when the root already exited', () => {
    const fake = successfulKernel32({ WaitForSingleObject: () => 0 });
    const owner = createWindowsJobOwner(() => fake.module);
    expect(owner.attach(1234)).toBeUndefined();
    expect(fake.calls.some((call) => call.name === 'AssignProcessToJobObject')).toBe(false);
    expect(
      fake.calls.filter((call) => call.name === 'CloseHandle').map((call) => call.args)
    ).toEqual([[20n], [10n]]);
  });

  it('closes the job and process handles when assignment fails', () => {
    const fake = successfulKernel32({ AssignProcessToJobObject: () => 0 });
    const owner = createWindowsJobOwner(() => fake.module);
    expect(() => owner.attach(1234)).toThrow(/AssignProcessToJobObject/);
    expect(
      fake.calls.filter((call) => call.name === 'CloseHandle').map((call) => call.args)
    ).toEqual([[20n], [10n]]);
  });

  it('closes the job handle when job creation setup or process opening fails', () => {
    const createFailed = successfulKernel32({ CreateJobObjectW: () => null });
    expect(() => createWindowsJobOwner(() => createFailed.module).attach(1)).toThrow(
      /CreateJobObjectW/
    );
    expect(createFailed.calls.some((call) => call.name === 'CloseHandle')).toBe(false);

    const setInfoFailed = successfulKernel32({ SetInformationJobObject: () => 0 });
    expect(() => createWindowsJobOwner(() => setInfoFailed.module).attach(1)).toThrow(
      /SetInformationJobObject/
    );
    expect(
      setInfoFailed.calls.filter((call) => call.name === 'CloseHandle').map((call) => call.args)
    ).toEqual([[10n]]);

    const openFailed = successfulKernel32({ OpenProcess: () => null });
    expect(() => createWindowsJobOwner(() => openFailed.module).attach(1)).toThrow(/OpenProcess/);
    expect(
      openFailed.calls.filter((call) => call.name === 'CloseHandle').map((call) => call.args)
    ).toEqual([[10n]]);
  });

  it('rejects invalid active counts and reports a missing koffi module without caching the failure', () => {
    const fake = successfulKernel32({
      QueryInformationJobObject: () => 1,
    });
    const handle = createWindowsJobOwner(() => fake.module).attach(1234);
    expect(() => handle?.activeProcesses()).toThrow(/invalid active count/);

    let attempts = 0;
    const owner = createWindowsJobOwner(() => {
      attempts += 1;
      throw new Error('Cannot find module koffi');
    });
    expect(() => owner.attach(1234)).toThrow(/Cannot find module koffi/);
    expect(() => owner.attach(1234)).toThrow(/Cannot find module koffi/);
    expect(attempts).toBe(2);
  });
});
