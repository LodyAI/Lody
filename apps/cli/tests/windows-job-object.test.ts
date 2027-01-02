import { describe, expect, it } from 'vitest';
import { Effect } from 'effect';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import {
  createWindowsJobOwner,
  isPidAliveSyncLegacy,
  nodeProcessLive,
  processLayer,
  spawnProcess,
} from '@lody/shared/node/process';

// Resolve the CLI's pinned koffi binding from its package root, like the built
// bundle does from `dist/`; source tests in packages/shared have no koffi link.
const requireFromCli = createRequire(fileURLToPath(new URL('../package.json', import.meta.url)));
const windowsJobOwner = createWindowsJobOwner(() =>
  (requireFromCli as (id: string) => unknown)('koffi')
);

const rootScript = (exitAfterSpawn: boolean) => `
const { spawn } = require('node:child_process');
process.stdout.write('ready\\n');
process.stdin.once('data', () => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    stdio: 'ignore',
    windowsHide: true
  });
  process.stdout.write('child:' + child.pid + '\\n');
  ${exitAfterSpawn ? 'setTimeout(() => process.exit(0), 100);' : 'setInterval(() => {}, 1000);'}
});
`;

const readLine = (stream: NodeJS.ReadableStream | null): Promise<string> =>
  new Promise((resolve, reject) => {
    if (!stream) {
      reject(new Error('child stdout is not piped'));
      return;
    }
    let buffered = '';
    const onData = (chunk: Buffer) => {
      buffered += chunk.toString('utf8');
      const newline = buffered.indexOf('\n');
      if (newline < 0) return;
      stream.off('data', onData);
      resolve(buffered.slice(0, newline).trim());
    };
    stream.on('data', onData);
  });

const waitPidGone = (pid: number) =>
  Effect.gen(function* () {
    for (let attempt = 0; attempt < 250; attempt += 1) {
      if (!isPidAliveSyncLegacy(pid)) return true;
      yield* Effect.sleep('20 millis');
    }
    return !isPidAliveSyncLegacy(pid);
  }).pipe(Effect.timeout('6 seconds'));

const spawnRoot = (exitAfterSpawn: boolean) =>
  spawnProcess(
    {
      command: process.execPath,
      args: ['-e', rootScript(exitAfterSpawn)],
      options: { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true },
      processGroup: true,
    },
    { graceMs: 0, killWaitMs: 5_000 }
  ).pipe(
    Effect.provide(
      processLayer({
        nodeProcess: { ...nodeProcessLive, windowsJob: windowsJobOwner },
      })
    )
  );

const startGrandchild = (exitAfterSpawn: boolean) =>
  Effect.gen(function* () {
    const managed = yield* spawnRoot(exitAfterSpawn);
    expect(yield* Effect.promise(() => readLine(managed.child.stdout))).toBe('ready');
    managed.child.stdin?.write('go\n');
    const childLine = yield* Effect.promise(() => readLine(managed.child.stdout));
    const grandchild = Number(childLine.slice('child:'.length));
    expect(grandchild).toBeGreaterThan(0);
    return { managed, grandchild };
  });

describe.skipIf(process.platform !== 'win32')('Windows Job Object (real kernel32)', () => {
  it(
    'terminates a live root tree through the job and taskkill fallback',
    { timeout: 20_000 },
    async () => {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const { managed, grandchild } = yield* startGrandchild(false);
            expect(isPidAliveSyncLegacy(grandchild)).toBe(true);

            yield* managed.terminate({ graceMs: 0, killWaitMs: 5_000 });

            expect(isPidAliveSyncLegacy(grandchild)).toBe(false);
          })
        )
      );
    }
  );

  it(
    'ends descendants when the root exits without an explicit terminate',
    { timeout: 20_000 },
    async () => {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const { managed, grandchild } = yield* startGrandchild(true);
            yield* managed.exited;

            expect(yield* waitPidGone(grandchild)).toBe(true);
          })
        )
      );
    }
  );
});
