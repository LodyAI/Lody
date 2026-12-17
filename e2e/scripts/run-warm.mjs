#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

const require = createRequire(import.meta.url);
const cliPath = join(dirname(require.resolve('@playwright/test/package.json')), 'cli.js');
const forwarded = process.argv[2] === '--' ? process.argv.slice(3) : process.argv.slice(2);
const result = spawnSync(process.execPath, [cliPath, 'test', ...forwarded], {
  stdio: 'inherit',
  env: { ...process.env, LODY_E2E_WARM: '1' },
});
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
