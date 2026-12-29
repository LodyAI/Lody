import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../../..');
const ELECTRON_DIR = path.join(REPO_ROOT, 'apps/electron');

const args = process.argv.slice(2);
const filter = args.filter((a) => !a.startsWith('--'));
const targetArg = args.find((a) => a.startsWith('--target='))?.split('=')[1];
const target = targetArg || process.env.LODY_PARITY_TARGET || 'node';

const testFiles = fs
  .readdirSync(__dirname)
  .filter((f) => f.endsWith('.test.mts'))
  .sort()
  .filter((f) => filter.length === 0 || filter.some((tok) => f.includes(tok)))
  .map((f) => path.join(__dirname, f));

if (testFiles.length === 0) {
  console.error('No parity E2E test files matched.');
  process.exit(1);
}

console.log(`\n=== Running Lody Daemon Parity E2E Suite [target=${target}] (${testFiles.length} suites) ===\n`);

const result = spawnSync(
  process.execPath,
  [
    '--disable-warning=MODULE_TYPELESS_PACKAGE_JSON',
    '--experimental-strip-types',
    '--import',
    './scripts/node-test-ts-resolve.mjs',
    '--test',
    '--test-force-exit',
    '--test-reporter=spec',
    '--test-concurrency=1',
    ...testFiles,
  ],
  {
    cwd: ELECTRON_DIR,
    env: {
      ...process.env,
      LODY_PARITY_TARGET: target,
    },
    stdio: 'inherit',
  }
);

process.exit(result.status ?? 1);
