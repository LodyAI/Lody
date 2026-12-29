#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { resolvePnpmInvocation } from './pnpm-runner.mjs';

export async function runTsrsConfigs(configs, { cwd = process.cwd(), run = runConfig } = {}) {
  const results = await Promise.all(configs.map((config) => run(config, cwd)));
  return results.every(Boolean);
}

function runConfig(config, cwd) {
  const pnpm = resolvePnpmInvocation();
  return new Promise((resolve) => {
    const child = spawn(
      pnpm.command,
      [...pnpm.args, 'exec', 'tsrs', '--noEmit', '--fast', '-p', config],
      {
        cwd,
        stdio: 'inherit',
        shell: pnpm.shell,
      }
    );
    child.on('error', (error) => {
      console.error(error);
      resolve(false);
    });
    child.on('close', (code, signal) => resolve(code === 0 && signal === null));
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const configs = process.argv.slice(2);
  if (configs.length === 0) {
    console.error('Usage: node scripts/run-tsrs-parallel.mjs <tsconfig>...');
    process.exit(1);
  }
  process.exitCode = (await runTsrsConfigs(configs)) ? 0 : 1;
}
