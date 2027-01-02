import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Effect } from 'effect';
import {
  createWindowsJobOwner,
  isPidAliveSyncLegacy,
  nodeProcessLive,
  processLayer,
  spawnProcess,
} from '../../../packages/shared/src/node/process.ts';

if (process.platform !== 'win32') {
  console.log('Windows Job Object acceptance skipped on non-Windows host');
  process.exit(0);
}

// Resolve the CLI's pinned koffi binding from its package root, like the built
// bundle does from `dist/`; source tests in packages/shared have no koffi link.
const requireFromCli = createRequire(
  path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'package.json')
);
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
    assert.equal(yield* Effect.promise(() => readLine(managed.child.stdout)), 'ready');
    managed.child.stdin?.write('go\n');
    const childLine = yield* Effect.promise(() => readLine(managed.child.stdout));
    const grandchild = Number(childLine.slice('child:'.length));
    assert.ok(grandchild > 0, `expected a grandchild pid, got ${childLine}`);
    return { managed, grandchild };
  });

async function main() {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const { managed, grandchild } = yield* startGrandchild(false);
        assert.equal(isPidAliveSyncLegacy(grandchild), true);

        yield* managed.terminate({ graceMs: 0, killWaitMs: 5_000 });

        assert.equal(isPidAliveSyncLegacy(grandchild), false);
      })
    )
  );
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const { managed, grandchild } = yield* startGrandchild(true);
        yield* managed.exited;

        assert.equal(yield* waitPidGone(grandchild), true);
      })
    )
  );
  console.log('Windows Job Object acceptance passed');
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
