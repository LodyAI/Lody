import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { test } from 'node:test';

function run(args: string[], env: NodeJS.ProcessEnv = {}) {
  const result = spawnSync(
    process.execPath,
    [
      '--no-use-env-proxy',
      '--import',
      new URL('../../electron/scripts/node-test-ts-resolve.mjs', import.meta.url).href,
      join(import.meta.dirname, 'run-desktop-e2ee.mts'),
      ...args,
    ],
    { encoding: 'utf8', env: { ...process.env, ...env } }
  );
  if (result.error) throw result.error;
  return result;
}

test('desktop selection deduplicates mixed names and files in suite order before building', () => {
  const result = run([
    '--list',
    '--json',
    '--spec',
    'security,core',
    '--spec',
    'e2ee-desktop-core.spec.ts',
  ]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), [
    { name: 'core', file: 'e2ee-desktop-core.spec.ts' },
    { name: 'security', file: 'e2ee-desktop-security.spec.ts' },
  ]);
  const invalid = run(['--list', '--spec', 'core,unknown']);
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /Unknown --spec "unknown"/);
});

test('skip-build refuses a missing Rust override before launching any desktop', () => {
  const result = run(['--skip-build', '--spec', 'core', '--json'], {
    LODY_E2E_RUST_CLI_BIN: join(import.meta.filename, 'missing-lody'),
  });
  assert.equal(result.status, 1);
  const report = JSON.parse(result.stdout);
  assert.match(report.error, /missing-lody/);
  assert.equal(report.buildMs, 0);
  assert.deepEqual(report.specs, []);
});

test('app-server-cutover is selectable and skip-build refuses a missing app-server override', () => {
  const listed = run(['--list', '--json', '--spec', 'app-server-cutover']);
  assert.equal(listed.status, 0, listed.stderr);
  assert.deepEqual(JSON.parse(listed.stdout), [
    { name: 'app-server-cutover', file: 'e2ee-app-server-cutover.spec.ts' },
  ]);
  const missing = run(['--skip-build', '--spec', 'app-server-cutover', '--json'], {
    LODY_E2E_RUST_CLI_BIN: process.execPath,
    LODY_E2E_SCRIPTED_ACP_BIN: process.execPath,
    LODY_E2E_APP_SERVER_BIN: join(import.meta.filename, 'missing-lody-app-server'),
  });
  assert.equal(missing.status, 1);
  const report = JSON.parse(missing.stdout);
  assert.match(report.error, /missing-lody-app-server/);
  assert.equal(report.buildMs, 0);
  assert.deepEqual(report.specs, []);
});
