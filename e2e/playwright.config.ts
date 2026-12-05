import { cpus } from 'node:os';
import { join } from 'node:path';
import { defineConfig } from '@playwright/test';

const acceptanceRound = process.env.LODY_ACCEPTANCE_ROUND_ID?.trim();
const artifactsRoot = acceptanceRound
  ? join('artifacts', 'acceptance', acceptanceRound)
  : 'artifacts';

function resolveWorkers(): number {
  const explicit = Number(process.env.LODY_E2E_WORKERS);
  if (Number.isInteger(explicit) && explicit >= 1) return explicit;
  if (process.env.LODY_E2E_WARM === '1') return 1;
  if (process.env.CI === 'true') {
    return process.platform === 'win32' ? 2 : Math.min(3, Math.max(2, cpus().length));
  }
  return Math.min(6, Math.max(2, Math.floor(cpus().length / 2)));
}

function resolveTestMatch(): string | string[] {
  const raw = process.env.LODY_E2E_PATHS?.trim();
  if (!raw) return '**/*.spec.ts';
  const paths = raw
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => entry.replace(/^src\/specs\//u, ''));
  return paths.length > 0 ? paths : '**/*.spec.ts';
}

function resolveRetries(): number {
  const explicit = process.env.LODY_E2E_RETRY?.trim();
  if (explicit) {
    const parsed = Number(explicit);
    if (Number.isInteger(parsed) && parsed >= 0) return parsed;
  }
  return process.env.CI === 'true' ? 1 : 0;
}

export default defineConfig({
  testDir: './src/specs',
  testMatch: resolveTestMatch(),
  outputDir: join(artifactsRoot, 'pw-results'),
  fullyParallel: true,
  forbidOnly: process.env.CI === 'true',
  retries: resolveRetries(),
  workers: resolveWorkers(),
  timeout: process.env.CI === 'true' ? 150_000 : 90_000,
  expect: {
    timeout: 15_000,
  },
  reporter: [
    ['list'],
    ['junit', { outputFile: join(artifactsRoot, 'playwright-junit.xml') }],
    [
      'json',
      {
        outputFile:
          process.env.LODY_PLAYWRIGHT_JSON_OUT?.trim() ||
          join(artifactsRoot, 'playwright-report.json'),
      },
    ],
    ['./src/harness/failure-index-reporter.ts'],
  ],
});
