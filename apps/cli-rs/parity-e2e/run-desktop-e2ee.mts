import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { access, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import {
  createIsolatedE2eeSandbox,
  type E2eeSandbox,
  repoRoot,
  scanDirectoryForCanaries,
  spawnOwned,
} from './e2ee-e2e-lib.mts';

const manifest = [
  { name: 'rust-headless', file: 'e2ee-rust-headless.spec.ts' },
  { name: 'core', file: 'e2ee-desktop-core.spec.ts' },
  { name: 'security', file: 'e2ee-desktop-security.spec.ts' },
  { name: 'multiuser-vault', file: 'e2ee-desktop-multiuser-vault.spec.ts' },
  { name: 'ios-interop', file: 'e2ee-desktop-ios-interop.spec.ts' },
  { name: 'app-server-cutover', file: 'e2ee-app-server-cutover.spec.ts' },
  { name: 'local-workspaces', file: 'desktop-local-workspaces.spec.ts' },
];

const { values } = parseArgs({
  options: {
    spec: { type: 'string', multiple: true },
    list: { type: 'boolean' },
    json: { type: 'boolean' },
    'skip-build': { type: 'boolean' },
  },
});

function selectedSpecs() {
  const names = new Set<string>();
  for (const arg of values.spec ?? []) {
    for (const part of arg.split(',')) {
      const key = part.trim();
      const entry = manifest.find(({ name, file }) => key === name || key === file);
      if (!entry) throw new Error(`Unknown --spec "${key}". Use --list for available specs.`);
      names.add(entry.name);
    }
  }
  return manifest.filter(({ name }) => !names.size || names.has(name));
}

const electron = join(repoRoot, 'apps/electron');
const playwright = join(repoRoot, 'e2e/node_modules/@playwright/test/cli.js');
const target = resolve(
  process.env.CARGO_TARGET_DIR || join(repoRoot, 'apps/cli-rs/target/e2ee-local')
);
const binary = (name: string) =>
  join(target, 'debug', name + (process.platform === 'win32' ? '.exe' : ''));
const rust = resolve(
  process.env.LODY_E2E_RUST_CLI_BIN || process.env.LODY_RUST_CLI_BIN || binary('lody')
);
const acp = resolve(
  process.env.LODY_E2E_SCRIPTED_ACP_BIN ||
    process.env.LODY_SCRIPTED_ACP_BIN ||
    binary('lody-scripted-acp')
);
const appServer = resolve(
  process.env.LODY_E2E_APP_SERVER_BIN ||
    process.env.LODY_APP_SERVER_BIN ||
    binary('lody-app-server')
);
const shutdown = new AbortController();
const interrupt = () => shutdown.abort();
const elapsed = (start: number) => Math.round(performance.now() - start);

async function run(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) {
  const { signal } = shutdown;
  signal.throwIfAborted();
  const owner = spawnOwned(command, args, { cwd, env, stdio: ['ignore', 2, 2] });
  const abort = () => void owner.stop().catch(() => {});
  signal.addEventListener('abort', abort, { once: true });
  try {
    return await owner.exited;
  } finally {
    signal.removeEventListener('abort', abort);
    await owner.stop();
  }
}

async function prepare(env: NodeJS.ProcessEnv, interop: boolean, cutover: boolean) {
  if (!values['skip-build']) {
    const packages = [
      ...(rust === binary('lody') ? ['-p', 'lody', '--features', 'connected,dev-custody'] : []),
      ...(acp === binary('lody-scripted-acp') ? ['-p', 'lody-scripted-acp'] : []),
      ...(cutover && appServer === binary('lody-app-server')
        ? ['-p', 'lody-app-server', '--features', 'connected,dev-custody']
        : []),
    ];
    if (packages.length) {
      const result = await run(
        'cargo',
        ['build', '--locked', '--manifest-path', 'apps/cli-rs/Cargo.toml', ...packages],
        repoRoot,
        env
      );
      assert.equal(result.code, 0, 'Rust build failed');
    }
    const result = await run('pnpm', ['--dir', 'apps/electron', 'run', 'build:e2e'], repoRoot, env);
    assert.equal(result.code, 0, 'Cloud Electron build failed');
    if (interop) {
      const { compileMobile } = await import('../../electron/e2e/e2ee-ios-interop-helper.mts');
      const build = createIsolatedE2eeSandbox();
      try {
        shutdown.signal.throwIfAborted();
        compileMobile(build.root);
      } finally {
        await build.close();
      }
    }
  }
  await access(rust, constants.X_OK);
  await access(acp, constants.X_OK);
  if (cutover) await access(appServer, constants.X_OK);
  if (interop) await access(binary('lody-interop-driver'), constants.X_OK);
  const stamp = JSON.parse(await readFile(join(electron, '.cache/e2e-build-stamp.json'), 'utf8'));
  assert.equal(stamp.platform, 'cloud', 'Run without --skip-build to prepare cloud Electron');
  assert.ok(stamp.mainPreload && stamp.renderer && stamp.cli, 'Incomplete Electron build');
  for (const file of ['main/index.js', 'preload/index.js', 'renderer/index.html']) {
    await access(join(electron, 'out', file));
  }
}

async function shellEnvironment(box: E2eeSandbox) {
  const { startDevServer } =
    await import('../../cli/node_modules/@loro-dev/sqlite-riverrun/dist/index.mjs');
  const { startFakeE2eeCloud } = await import('./fake-e2ee-cloud.mts');
  const streams = await startDevServer({
    host: '127.0.0.1',
    port: 0,
    protocol: 'http1',
    dbPath: box.riverrunSqlitePath,
    dataDir: join(box.root, 'riverrun'),
  });
  box.own(streams.close);
  const bucket = await fetch(streams.baseUrl + '/ds/lody-ec', {
    method: 'PUT',
    signal: AbortSignal.timeout(3000),
  });
  await bucket.arrayBuffer();
  assert.ok(bucket.ok, `Riverrun bucket setup returned ${bucket.status}`);
  const account = {
    userId: 'j63w8m5s0vf2p4hk91rzaytd7c6nq3gx',
    email: 'local-e2ee@lody.test',
    machineId: randomUUID(),
    cliToken: 'lody_cli_' + randomBytes(24).toString('hex'),
  };
  const workspaceId = 'ws-local-' + box.runId;
  const cloud = await startFakeE2eeCloud({
    directory: box.root,
    workspaceId,
    ...account,
    durableStreamsUpstreamUrl: streams.baseUrl,
    enableStreamsWebSocket: true,
  });
  box.own(cloud.close);
  const markers = { legacyDevice: 'ts-legacy-v1-blob' };
  cloud.registerCanary('legacyDevice', markers.legacyDevice);
  box.own(async () => {
    assert.deepEqual(cloud.getViolations(), []);
    assert.deepEqual(await scanDirectoryForCanaries(box.root, markers), []);
  });
  return box.env({
    LODY_E2EE_TEST_ACCOUNT: JSON.stringify(account),
    LODY_E2EE_TEST_WORKSPACE_ID: workspaceId,
    LODY_E2E_SELFHOST_URL: cloud.baseUrl,
    LODY_RUST_CLI_BIN: rust,
    LODY_E2EE_DEV_CUSTODY: '1',
  });
}

async function runSpec(file: string, env: NodeJS.ProcessEnv) {
  const box = createIsolatedE2eeSandbox();
  const counts = { passed: 0, failed: 0, skipped: 0 };
  try {
    try {
      const report = join(box.root, 'report.json');
      const args = [
        playwright,
        'test',
        file.replaceAll('.', '\\.') + '$',
        '--workers=1',
        '--retries=0',
        '--forbid-only',
        '--reporter=list,json',
        '--output',
        join(electron, '.cache/e2ee-desktop', box.runId),
      ];
      const xvfb = process.platform === 'linux' && !process.env.DISPLAY;
      const result = await run(
        xvfb ? 'xvfb-run' : process.execPath,
        xvfb ? ['-a', process.execPath, ...args] : args,
        join(electron, 'e2e'),
        {
          ...(file === 'e2ee-rust-headless.spec.ts' ? await shellEnvironment(box) : env),
          PLAYWRIGHT_JSON_OUTPUT_FILE: report,
        }
      );
      if (result.signal) throw new Error(`Playwright terminated by ${result.signal}`);
      const { stats } = JSON.parse(await readFile(report, 'utf8'));
      counts.passed = stats.expected;
      counts.failed = stats.unexpected + stats.flaky;
      counts.skipped = stats.skipped;
      if (result.code !== 0 || counts.failed || counts.skipped || !counts.passed) {
        throw new Error(
          `Playwright exited ${result.signal ?? result.code}, ${JSON.stringify(counts)}`
        );
      }
    } finally {
      await box.close();
    }
    return { ...counts, status: 'passed' };
  } catch (error) {
    console.error(file, error);
    return { ...counts, status: 'failed', error: String(error) };
  }
}

async function main() {
  const selected = selectedSpecs();
  if (values.list) {
    console.log(
      values.json
        ? JSON.stringify(selected)
        : selected.map(({ name, file }) => `${name}\t${file}`).join('\n')
    );
    return;
  }
  const start = performance.now();
  process.env.CARGO_TARGET_DIR = target;
  const env = {
    ...process.env,
    VITE_LODY_PLATFORM: 'cloud',
    LODY_E2E_SELFHOST_URL: 'http://127.0.0.1:18443',
    LODY_E2E_RENDERER_URL: '',
    LODY_RUST_CLI_BIN: rust,
    LODY_SCRIPTED_ACP_BIN: acp,
    LODY_APP_SERVER_BIN: appServer,
  };
  const specs = [];
  let buildMs = 0;
  let failure: string | undefined;
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', interrupt);
  try {
    try {
      await prepare(
        env,
        selected.some(({ name }) => name === 'ios-interop'),
        selected.some(({ name }) => name === 'app-server-cutover' || name === 'local-workspaces')
      );
    } finally {
      buildMs = values['skip-build'] ? 0 : elapsed(start);
    }
    for (const entry of selected) {
      shutdown.signal.throwIfAborted();
      console.error(`\nRunning ${entry.file}`);
      const before = performance.now();
      const result = await runSpec(entry.file, {
        ...env,
        LODY_E2E_DESKTOP_PREBUILT: '1',
        LODY_E2E_INTEROP_DRIVER_BIN: binary('lody-interop-driver'),
      });
      specs.push({ ...entry, ...result, wallMs: elapsed(before) });
    }
    shutdown.signal.throwIfAborted();
  } catch (error) {
    console.error(error);
    failure = String(error);
  } finally {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
  }
  const totalMs = elapsed(start);
  if (values.json) {
    console.log(JSON.stringify({ buildMs, totalMs, specs, error: failure }));
  } else {
    console.table(specs, ['name', 'status', 'passed', 'failed', 'skipped', 'wallMs']);
    console.log(`Build ${buildMs} ms, total ${totalMs} ms`);
  }
  if (failure || specs.some((spec) => spec.status !== 'passed')) process.exitCode = 1;
}

await main();
