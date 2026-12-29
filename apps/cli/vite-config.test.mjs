import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import { build, loadConfigFromFile } from 'vite';

const directory = fileURLToPath(new URL('.', import.meta.url));
async function config(mode = 'cli-runtime') {
  return (
    await loadConfigFromFile(
      { command: 'build', mode },
      path.join(directory, 'vite.config.ts'),
      directory
    )
  ).config;
}
test('local ignores cloud deployment inputs and keeps release instrumentation disabled', async (t) => {
  const old = { ...process.env };
  t.after(() => {
    process.env = old;
  });
  delete process.env.LODY_PLATFORM;
  process.env.LODY_ENV = 'production';
  process.env.LODY_AUTH_URL = 'https://auth.example.test';
  process.env.LODY_POSTHOG_KEY = 'phc_local_ignored';
  process.env.POSTHOG_HOST = 'https://us.i.posthog.com';
  process.env.LODY_LORO_STREAMS_WS_ENABLED = '1';
  const built = await config();
  assert.equal(built.define['process.env.LODY_PLATFORM'], '"local"');
  assert.equal(built.define['process.env.LODY_ENV'], '""');
  assert.equal(built.define['process.env.LODY_AUTH_URL'], undefined);
  assert.equal(built.define['process.env.LODY_POSTHOG_KEY'], undefined);
  assert.equal(built.define['process.env.POSTHOG_HOST'], undefined);
  assert.equal(built.define.__LODY_LORO_STREAMS_WS_DEFAULT__, 'false');
  assert.equal(built.define.__LODY_E2E_CLOCK_BUILD__, 'false');
});
test('cloud preserves flat workers, externals, WASM alias and separate adapter pass', async (t) => {
  const old = { ...process.env };
  t.after(() => {
    process.env = old;
  });
  process.env.LODY_PLATFORM = 'cloud';
  process.env.LODY_ENV = 'staging';
  process.env.LODY_AUTH_URL = 'https://auth.example.test';
  process.env.VITE_PUBLIC_POSTHOG_KEY = 'phc_cloud_test';
  process.env.VITE_PUBLIC_POSTHOG_HOST = 'https://us.i.posthog.com';
  delete process.env.LODY_POSTHOG_KEY;
  delete process.env.POSTHOG_HOST;
  delete process.env.LODY_LORO_STREAMS_WS_ENABLED;
  const built = await config();
  assert.equal(built.define['process.env.LODY_PLATFORM'], '"cloud"');
  assert.equal(built.define['process.env.LODY_AUTH_URL'], '"https://auth.example.test"');
  assert.equal(built.define['process.env.LODY_POSTHOG_KEY'], '"phc_cloud_test"');
  assert.equal(built.define['process.env.POSTHOG_HOST'], '"https://us.i.posthog.com"');
  assert.equal(built.define.__LODY_LORO_STREAMS_WS_DEFAULT__, 'false');
  process.env.LODY_LORO_STREAMS_WS_ENABLED = '1';
  const wsBuilt = await config();
  assert.equal(wsBuilt.define.__LODY_LORO_STREAMS_WS_DEFAULT__, 'true');
  for (const id of [
    '@loro-dev/roost-node',
    'better-sqlite3',
    'loro-crdt',
    '@lydell/node-pty',
    '@sqlite.org/sqlite-wasm',
    'broadcast-channel',
    'typescript',
    'tinypool',
  ])
    assert.equal(built.build.rollupOptions.external(id), true, id);
  const loroAlias = built.resolve.alias.find(
    (a) => a.find instanceof RegExp && a.find.test('loro-crdt')
  );
  assert.equal(loroAlias, undefined);
  const output = built.build.rollupOptions.output;
  assert.equal(output.entryFileNames, '[name].js');
  assert.equal(output.chunkFileNames({ name: 'worker-owner' }), '[name]-[hash].js');
  assert.ok(built.build.rollupOptions.input['turn-diff-store-worker']);
  const adapters = await config('acp-adapters');
  assert.equal(adapters.build.emptyOutDir, false);
  assert.equal(adapters.build.rollupOptions.input.index, undefined);
  assert.ok(adapters.build.rollupOptions.input['codex-acp']);
});

test('embedded Nightly CLI carries the same frozen identity as Electron packaging', async (t) => {
  const old = { ...process.env };
  t.after(() => {
    process.env = old;
  });
  const { resolveElectronReleaseProfile } = await import('../electron/release-profile.mjs');
  const pkg = JSON.parse(
    await readFile(new URL('../electron/package.json', import.meta.url), 'utf8')
  );
  const [major, minor] = pkg.version.split('.').map(Number);
  const nightlyVersion = `${major}.${minor + 1}.0-nightly.1`;
  Object.assign(process.env, {
    LODY_PLATFORM: 'cloud',
    LODY_ENV: 'production',
    LODY_CLI_INLINE_DEPLOY_ENV: '0',
    LODY_RELEASE_CHANNEL: 'nightly',
    LODY_SOURCE_SHA: 'a'.repeat(40),
    LODY_NIGHTLY_BUILD_NUMBER: '10000',
    LODY_BUILD_RUN_ID: '100',
    LODY_BUILD_TIMESTAMP: '2026-11-21T00:00:00.000Z',
    LODY_NIGHTLY_VERSION: nightlyVersion,
  });
  const built = await config();
  const expectedProfile = resolveElectronReleaseProfile({
    environment: 'production',
    baseVersion: pkg.version,
  });
  assert.deepEqual(JSON.parse(JSON.parse(built.define.__LODY_DESKTOP_BUILD_JSON__)), expectedProfile);
  assert.equal(built.define['process.env.LODY_AUTH_URL'], undefined);

  const workDir = await mkdtemp(path.join(tmpdir(), 'lody-cli-vite-nightly-'));
  t.after(async () => {
    await rm(workDir, { recursive: true, force: true });
  });
  const entryPath = path.join(workDir, 'entry.ts');
  const outDir = path.join(workDir, 'dist');
  await writeFile(
    entryPath,
    [
      "import pkg, { name, version } from '@/pkg';",
      'export const result = { name, version, defaultName: pkg.name, defaultVersion: pkg.version };',
    ].join('\n'),
    'utf8'
  );
  await build({
    configFile: false,
    root: directory,
    logLevel: 'silent',
    plugins: built.plugins,
    define: built.define,
    resolve: built.resolve,
    ssr: built.ssr,
    build: {
      ...built.build,
      outDir,
      sourcemap: false,
      rollupOptions: {
        ...built.build.rollupOptions,
        input: { entry: entryPath },
      },
    },
  });
  const mod = await import(pathToFileURL(path.join(outDir, 'entry.js')).href);
  assert.deepEqual(mod.result, {
    name: 'lody',
    version: nightlyVersion,
    defaultName: 'lody',
    defaultVersion: nightlyVersion,
  });
  const provenance = JSON.parse(
    await readFile(path.join(outDir, 'lody-desktop-build.json'), 'utf8')
  );
  assert.deepEqual(provenance, expectedProfile);
});
