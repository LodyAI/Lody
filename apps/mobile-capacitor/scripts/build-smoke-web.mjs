#!/usr/bin/env node
/**
 * Builds the placeholder production web bundle for `@lody/mobile-capacitor`
 * startup smoke tests so CI can compile once on Linux and reuse `dist/` across
 * iOS Simulator and Android Emulator smoke jobs with `--skip-build`.
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildPlaceholderBuildEnv } from './native-startup-smoke-lib.mjs';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const APP_DIR = resolve(SCRIPT_DIR, '..');

function main() {
  const buildEnv = buildPlaceholderBuildEnv(process.env);
  console.log('[mobile-smoke-web] Building placeholder production web bundle...');
  const result = spawnSync(
    process.execPath,
    ['--max-old-space-size=8192', './node_modules/vite/bin/vite.js', 'build', '--mode', 'prod'],
    { cwd: APP_DIR, env: buildEnv, stdio: 'inherit' }
  );
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`vite build exited with code ${result.status}`);
  }
  const distIndex = join(APP_DIR, 'dist', 'index.html');
  if (!existsSync(distIndex)) {
    throw new Error(`Expected built web bundle at ${distIndex}`);
  }
}

try {
  main();
} catch (error) {
  console.error(
    `[mobile-smoke-web] FAIL: ${error instanceof Error ? error.stack || error.message : String(error)}`
  );
  process.exit(1);
}
