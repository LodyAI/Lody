import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { startDevServer } from '../../cli/node_modules/@loro-dev/sqlite-riverrun/dist/index.mjs';
import { createRequire } from 'node:module';
import type Ws from '../../cli/node_modules/@types/ws/index.d.ts';
import { startFakeE2eeCloud } from './fake-e2ee-cloud.mts';
import {
  allocateE2eeHostEndpoint,
  createCanaries,
  createIsolatedE2eeSandbox,
  E2eeArtifactBundle,
  repoRoot,
  resolveRustDevBinary,
  runCommand,
  scanDirectoryForCanaries,
  seedCliAccount,
  spawnOwned,
  spawnRustDaemon,
} from './e2ee-e2e-lib.mts';

const { WebSocket } = createRequire(import.meta.url)('../../cli/node_modules/ws') as typeof Ws;
const electronDir = join(repoRoot, 'apps/electron');
const { values } = parseArgs({
  options: {
    mode: { type: 'string', default: 'daemon-only' },
    electron: { type: 'boolean' },
    smoke: { type: 'boolean' },
    'self-test': { type: 'boolean' },
    headless: { type: 'boolean' },
    'rust-bin': { type: 'string' },
    only: { type: 'string' },
    seed: { type: 'string' },
    list: { type: 'boolean' },
  },
});
assert.ok(
  ['daemon-only', 'full'].includes(values.mode!),
  'expected --mode daemon-only or --mode full'
);

const playwright = join(repoRoot, 'e2e/node_modules/@playwright/test/cli.js');
const specDir = join(electronDir, 'e2e');
if (values.list) {
  const result = spawnOwned(process.execPath, [playwright, 'test', '--list'], {
    cwd: specDir,
    stdio: 'inherit',
  });
  process.exitCode = (await result.exited).code ?? 1;
} else {
  await main();
}

async function main() {
  const sandbox = createIsolatedE2eeSandbox();
  const seed = values.seed ?? randomBytes(8).toString('hex');
  const launch = values.headless
    ? ['e2e:e2ee-rust-headless']
    : [
        'dev:e2ee-local',
        '--mode',
        values.electron ? 'full' : values.mode!,
        ...(values.smoke ? ['--smoke'] : []),
        ...(values['self-test'] ? ['--self-test'] : []),
      ];
  if (values['rust-bin']) launch.push('--rust-bin', resolve(values['rust-bin']));
  const artifacts = new E2eeArtifactBundle(
    sandbox.artifactDir,
    values.only ?? 'Shell-',
    seed,
    launch
  );
  const workspaceId = `ws-local-${sandbox.runId}`;
  const credentials = {
    userId: 'j63w8m5s0vf2p4hk91rzaytd7c6nq3gx',
    email: 'local-e2ee@lody.test',
    machineId: randomUUID(),
    cliToken: `lody_cli_${randomBytes(24).toString('hex')}`,
  };
  const shutdown = new AbortController();
  const interrupt = () => shutdown.abort();
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', interrupt);
  const full = values.electron || values.mode === 'full' || values.headless;

  try {
    await artifacts.onFailure(async () => {
      try {
        const riverrun = await startDevServer({
          host: '127.0.0.1',
          port: 0,
          dbPath: sandbox.riverrunSqlitePath,
          dataDir: join(sandbox.root, 'riverrun'),
          protocol: 'http1',
        });
        sandbox.own(riverrun.close);
        const bucket = await fetch(`${riverrun.baseUrl}/ds/lody-ec`, {
          method: 'PUT',
          signal: AbortSignal.timeout(3000),
        });
        assert.ok(bucket.ok, `Riverrun bucket setup returned ${bucket.status}`);
        await bucket.arrayBuffer();

        const cloud = await startFakeE2eeCloud({
          directory: sandbox.root,
          workspaceId,
          ...credentials,
          durableStreamsUpstreamUrl: riverrun.baseUrl,
          enableStreamsWebSocket: true,
          ...(values['self-test'] ? { now: () => 1000 } : {}),
        });
        sandbox.own(cloud.close);
        const health = await fetch(`${cloud.baseUrl}/healthz`, {
          signal: AbortSignal.timeout(3000),
        });
        assert.equal(health.status, 200);
        assert.deepEqual(await health.json(), { ok: true });
        const probe = await fetch(`${cloud.baseUrl}/ds/ws`, { signal: AbortSignal.timeout(3000) });
        assert.equal(probe.status, 426);
        await probe.arrayBuffer();

        artifacts.record('cloud-ready', { cloud: cloud.baseUrl, riverrun: riverrun.baseUrl });
        console.log(
          JSON.stringify(
            {
              cloudUrl: cloud.baseUrl,
              streamsUrl: cloud.baseUrl,
              riverrunUrl: riverrun.baseUrl,
              account: credentials,
              workspaceId,
              LODY_DATA_DIR: sandbox.dataDir,
              HOME: sandbox.homeDir,
              artifactDir: sandbox.artifactDir,
            },
            null,
            2
          )
        );

        if (values['self-test']) {
          await exerciseCloudHooks(cloud);
          return;
        }
        if (values.smoke || shutdown.signal.aborted) return;

        const rustPath = await resolveRustDevBinary(
          'lody',
          values['rust-bin'] ?? process.env.LODY_PARITY_RUST_BIN,
          shutdown.signal
        );
        const canaries = createCanaries();
        for (const [label, value] of Object.entries(canaries)) cloud.registerCanary(label, value);
        try {
          if (!full) {
            const daemon = await spawnRustDaemon({
              sandbox,
              binaryPath: rustPath,
              cloudUrl: cloud.baseUrl,
              devCustody: true,
              credentials,
              signal: shutdown.signal,
              extraEnv: { LODY_LORO_STREAMS_WS_ENABLED: 'true' },
            });
            console.log(`Rust daemon ready (PID ${daemon.pid}). Press Ctrl-C to stop.`);
            artifacts.record('rust-ready', { pid: daemon.pid });
            try {
              await waitForShutdown(daemon.exited(), shutdown.signal);
            } catch (error) {
              artifacts.doctorSnapshot(
                'rust',
                await daemon.doctorSnapshot().catch((failure: unknown) => ({
                  error: String(failure),
                }))
              );
              throw error;
            }
            return;
          }

          const profile = join(sandbox.root, 'electron-user-data');
          const env = sandbox.env({
            ...(await allocateE2eeHostEndpoint()),
            VITE_LODY_PLATFORM: 'cloud',
            VITE_CONVEX_DEPLOY_URL: cloud.baseUrl,
            VITE_CONVEX_SITE_URL: cloud.baseUrl,
            VITE_SERVER_URL: cloud.baseUrl,
            VITE_SITE_URL: cloud.baseUrl,
            VITE_LORO_STREAMS_BASE_URL: cloud.baseUrl,
            VITE_LORO_STREAMS_WS_ENABLED: '1',
            VITE_ELECTRON_UPDATE_URL: cloud.baseUrl + '/staging',
            VITE_ELECTRON_UPDATE_CHANNEL: 'next',
            VITE_SESSION_SHARE_ORIGIN: cloud.baseUrl,
            LODY_LORO_STREAMS_WS_ENABLED: '1',
            LODY_E2EE_DEV_CUSTODY: '1',
            LODY_CLI_RUNTIME: 'rust',
            LODY_RUST_CLI_BIN: rustPath,
            LODY_ELECTRON_DISABLE_SHELL_ENV: '1',
            LODY_ELECTRON_DISABLE_SYSTEM_PROXY_ENV: '1',
            LODY_ELECTRON_PLAINTEXT_AUTH_STORAGE: '1',
            LODY_ELECTRON_USER_DATA_DIR: profile,
            LODY_E2EE_TEST_ACCOUNT: JSON.stringify(credentials),
            LODY_E2EE_TEST_WORKSPACE_ID: workspaceId,
            LODY_E2EE_SEED: seed,
            npm_config_offline: 'true',
          });
          if (!values.headless) {
            seedCliAccount(sandbox.dataDir, credentials);
            env.LODY_E2E_SHOW_WINDOW = '1';
          }
          const pnpm = (args: string[]) =>
            runCommand('pnpm', args, env, electronDir, shutdown.signal);
          await pnpm(['run', 'build:cli']);
          await pnpm(['run', 'sync:cli']);

          if (values.headless) {
            await runCommand(
              process.execPath,
              ['scripts/build-app.mjs'],
              {
                ...env,
                LODY_ENV: 'staging',
              },
              electronDir,
              shutdown.signal
            );
            const args = [
              playwright,
              'test',
              '--workers=1',
              '--retries=0',
              '--output',
              join(sandbox.artifactDir, 'playwright'),
              ...(values.only ? ['--grep', escapeRegex(values.only)] : []),
            ];
            const linux = process.platform === 'linux' && !process.env.DISPLAY;
            const result = spawnOwned(
              linux ? 'xvfb-run' : process.execPath,
              linux ? ['-a', process.execPath, ...args] : args,
              { cwd: specDir, env, stdio: 'inherit' }
            );
            sandbox.own(result.stop);
            await waitForShutdown(result.exited, shutdown.signal, true);
          } else {
            const result = spawnOwned(
              'pnpm',
              [
                'exec',
                'electron-vite',
                'dev',
                '--mode',
                'staging',
                '--',
                `--user-data-dir=${profile}`,
                '--disable-background-networking',
                '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost',
              ],
              {
                cwd: electronDir,
                env: { ...env, NODE_OPTIONS: '--max-old-space-size=8192' },
                stdio: 'inherit',
              }
            );
            sandbox.own(result.stop);
            await waitForShutdown(result.exited, shutdown.signal, true);
          }
        } catch (error) {
          if (shutdown.signal.aborted) return;
          artifacts.canaryReport(
            'local-disk',
            await scanDirectoryForCanaries(sandbox.root, canaries)
          );
          artifacts.record('cloud-canary-report', cloud.getViolations());
          throw error;
        }
      } finally {
        await sandbox.close();
      }
    });
  } catch (error) {
    console.error(`E2EE diagnostics: ${resolve(sandbox.artifactDir)}`, error);
    process.exitCode = 1;
  } finally {
    process.removeListener('SIGINT', interrupt);
    process.removeListener('SIGTERM', interrupt);
  }
}

async function waitForShutdown(
  exited: Promise<{ code: number | null; signal: string | null }>,
  signal: AbortSignal,
  allowCleanExit = false
) {
  if (signal.aborted) return;
  const stop = Promise.withResolvers<null>();
  const abort = () => stop.resolve(null);
  signal.addEventListener('abort', abort, { once: true });
  try {
    const outcome = await Promise.race([exited, stop.promise]);
    if (outcome && (!allowCleanExit || outcome.code !== 0)) {
      throw new Error(`E2EE process exited (${outcome.code ?? outcome.signal})`);
    }
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

function escapeRegex(input: string) {
  return input.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function exerciseCloudHooks(cloud: Awaited<ReturnType<typeof startFakeE2eeCloud>>) {
  const get = (path: string) => fetch(cloud.baseUrl + path, { signal: AbortSignal.timeout(3000) });
  assert.equal(cloud.advanceClockMs(600_000), 601_000);
  assert.equal(cloud.advanceClockMs(360_000), 961_000);
  assert.equal((await (await get('/api/time')).json()).serverTimeMs, 961_000);
  assert.throws(() => cloud.advanceClockMs(-1), /invalid_clock_delta/);

  cloud.injectNextStreamsFault({ status: 503, count: 2 });
  for (const expected of [503, 503, 401]) {
    const result = await get('/ds/lody-ec/self-test');
    assert.equal(result.status, expected);
    await result.arrayBuffer();
  }

  const wsUrl = cloud.baseUrl.replace('http:', 'ws:') + '/ds/ws';
  const open = () => new WebSocket(wsUrl, 'loro-ds-v1', { handshakeTimeout: 3000 });
  const ws = open();
  try {
    await once(ws, 'open', { signal: AbortSignal.timeout(3000) });
    const disconnected = once(ws, 'close', { signal: AbortSignal.timeout(3000) });
    cloud.injectNextStreamsFault({ status: 'drop_ws', count: 2 });
    assert.equal((await disconnected)[0], 1006);
    const rejected = open();
    await assert.rejects(
      once(rejected, 'open', { signal: AbortSignal.timeout(3000) }),
      /socket hang up/
    );
    const recovered = open();
    try {
      await once(recovered, 'open', { signal: AbortSignal.timeout(3000) });
    } finally {
      recovered.terminate();
    }
  } finally {
    ws.terminate();
  }
  console.log('E2EE fake cloud clock, Streams 503 and WebSocket drop self-test passed.');
}
