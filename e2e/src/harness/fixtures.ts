import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test as base, expect, type TestInfo } from '@playwright/test';
import { ElectronHarness, type ElectronLaunchOptions } from '../support/electron-harness.js';
import type { ScenarioArtifacts } from '../support/world-utils.js';
import { DesktopApp } from './desktop-app.js';
import { resolvePlaywrightDesktopTarget } from './desktop-target.js';
import { ScriptedAcpServer, type ScriptedAcpServerOptions } from './scripted-acp-server.js';

const STABLE_ID_TAG = /^@LODY-[A-Z0-9-]+-\d{3}$/u;

function extractStableId(testInfo: TestInfo): string {
  for (const tag of testInfo.tags) {
    if (STABLE_ID_TAG.test(tag)) return tag.slice(1);
  }
  const match = /@(LODY-[A-Z0-9-]+-\d{3})\b/u.exec(testInfo.title);
  return match ? match[1]! : `TEST-${testInfo.workerIndex}-${testInfo.retry}`;
}

function createArtifacts(stableId: string): ScenarioArtifacts {
  const acceptanceRound = process.env.LODY_ACCEPTANCE_ROUND_ID?.trim();
  const rootDir = acceptanceRound
    ? join(process.cwd(), 'artifacts', 'acceptance', acceptanceRound)
    : join(process.cwd(), 'artifacts');
  const scenarioDir = join(rootDir, 'scenarios', stableId.toLowerCase());
  rmSync(scenarioDir, { recursive: true, force: true });
  mkdirSync(scenarioDir, { recursive: true });
  return { rootDir, scenarioDir, stableId };
}

type WorkerWarmPool = {
  harness: ElectronHarness | null;
  desktop: DesktopApp | null;
};

type DesktopLaunchOverride = {
  /** Opt into launching on `/onboarding` (default: false). */
  forceOnboarding?: boolean;
  /** Skip automatic workspace entry (for tests that launch & drive onboarding themselves). */
  skipWorkspaceEntry?: boolean;
  /** Always isolate this test in a fresh Electron process even when LODY_E2E_WARM=1. */
  isolated?: boolean;
  /** Additional ElectronHarness launch options. */
  launchOptions?: ElectronLaunchOptions;
};

type E2eFixtures = {
  desktopOptions: DesktopLaunchOverride;
  desktop: DesktopApp;
  harness: ElectronHarness;
  artifacts: ScenarioArtifacts;
  startAcp: (options?: ScriptedAcpServerOptions) => Promise<ScriptedAcpServer>;
};

type E2eWorkerFixtures = {
  warmPool: WorkerWarmPool;
};

export const test = base.extend<E2eFixtures, E2eWorkerFixtures>({
  desktopOptions: [{}, { option: true }],

  warmPool: [
    async ({}, use) => {
      const pool: WorkerWarmPool = { harness: null, desktop: null };
      await use(pool);
      if (pool.harness) {
        await pool.harness.close().catch(() => undefined);
        pool.harness = null;
        pool.desktop = null;
      }
    },
    { scope: 'worker' },
  ],

  artifacts: async ({}, use, testInfo) => {
    const stableId = extractStableId(testInfo);
    const artifacts = createArtifacts(stableId);
    await use(artifacts);
  },

  startAcp: async ({ artifacts }, use, testInfo) => {
    const servers: ScriptedAcpServer[] = [];
    await use(async (options?: ScriptedAcpServerOptions) => {
      const server = await ScriptedAcpServer.start(options);
      servers.push(server);
      return server;
    });
    const failed = testInfo.status !== testInfo.expectedStatus;
    for (let i = 0; i < servers.length; i += 1) {
      const server = servers[i]!;
      if (failed) {
        try {
          server.writeEventLog(
            join(
              artifacts.scenarioDir,
              i === 0 ? 'acp-events.ndjson' : `acp-events-${i + 1}.ndjson`
            )
          );
        } catch {
          // Best-effort failure artifact.
        }
      }
      await server.close().catch(() => undefined);
    }
  },

  harness: async ({ artifacts, desktopOptions, warmPool }, use, testInfo) => {
    const target = await resolvePlaywrightDesktopTarget();
    const warmRequested = process.env.LODY_E2E_WARM === '1';
    const isIsolatedTag =
      testInfo.tags.includes('@isolated') ||
      desktopOptions.isolated === true ||
      desktopOptions.forceOnboarding === true ||
      desktopOptions.skipWorkspaceEntry === true ||
      Boolean(process.env.LODY_ACCEPTANCE_ROUND_ID) ||
      Boolean(desktopOptions.launchOptions?.safeMode);
    const useWarm = warmRequested && !isIsolatedTag && target.forceOnboarding !== true;

    const cleanups: Array<() => Promise<void> | void> = [];
    let harness: ElectronHarness;
    let desktop: DesktopApp;

    if (useWarm && warmPool.harness?.app && warmPool.harness.page && warmPool.desktop) {
      harness = warmPool.harness;
      desktop = warmPool.desktop;
      harness.clearFatalErrors();
      await desktop.resetForWarmReuse();
    } else {
      harness = new ElectronHarness(artifacts);
      desktop = new DesktopApp(harness);
      const trace =
        testInfo.retry > 0 && !desktopOptions.launchOptions?.trace
          ? 'full'
          : desktopOptions.launchOptions?.trace;
      await harness.launch({
        forceOnboarding: desktopOptions.forceOnboarding ?? target.forceOnboarding ?? false,
        trace,
        ...desktopOptions.launchOptions,
      });
      if (!desktopOptions.skipWorkspaceEntry) {
        await target.enterWorkspace({
          harness,
          desktop,
          registerCleanup: (fn) => cleanups.push(fn),
        });
      }
      if (useWarm) {
        warmPool.harness = harness;
        warmPool.desktop = desktop;
      }
    }

    await use(harness);

    const failed = testInfo.status !== testInfo.expectedStatus;
    const isAcceptance = Boolean(process.env.LODY_ACCEPTANCE_ROUND_ID);

    if (failed) {
      mkdirSync(artifacts.scenarioDir, { recursive: true });
      if (harness.app && harness.page && !harness.page.isClosed()) {
        const screenshotPath = join(artifacts.scenarioDir, 'failure.png');
        await harness.page
          .screenshot({ path: screenshotPath, fullPage: true })
          .then(() =>
            testInfo.attach('failure-screenshot', {
              path: screenshotPath,
              contentType: 'image/png',
            })
          )
          .catch(() => undefined);
        await harness.captureSnapshot().catch(() => undefined);
        const backlog = await harness.captureCliBacklog().catch(() => []);
        writeFileSync(
          join(artifacts.scenarioDir, 'cli-backlog.json'),
          `${JSON.stringify(backlog, null, 2)}\n`,
          'utf8'
        );
        await harness.stopTrace(join(artifacts.scenarioDir, 'trace.zip')).catch(() => undefined);
      }
      harness.writeDiagnostics(artifacts.scenarioDir);
    } else if (isAcceptance && harness.app && harness.page && !harness.page.isClosed()) {
      mkdirSync(artifacts.scenarioDir, { recursive: true });
      await harness.capturePostGcSnapshot().catch(() => undefined);
      await harness.page
        .screenshot({ path: join(artifacts.scenarioDir, 'checkpoint.png'), fullPage: true })
        .catch(() => undefined);
      const backlog = await harness.captureCliBacklog().catch(() => []);
      writeFileSync(
        join(artifacts.scenarioDir, 'cli-backlog.json'),
        `${JSON.stringify(backlog, null, 2)}\n`,
        'utf8'
      );
      await harness.stopTrace(join(artifacts.scenarioDir, 'trace.zip')).catch(() => undefined);
      harness.writeDiagnostics(artifacts.scenarioDir);
    }

    for (const cleanup of cleanups.reverse()) {
      await cleanup();
    }

    if (useWarm && !failed && harness.app && harness.page && !harness.page.isClosed()) {
      // Keep warm worker alive for next test.
      return;
    }

    if (warmPool.harness === harness) {
      warmPool.harness = null;
      warmPool.desktop = null;
    }
    await harness.close().catch(() => undefined);
  },

  desktop: async ({ harness, warmPool }, use) => {
    const desktop =
      warmPool.harness === harness && warmPool.desktop ? warmPool.desktop : new DesktopApp(harness);
    await use(desktop);
    if (desktop.harness.app && desktop.harness.page && !desktop.harness.page.isClosed()) {
      desktop.harness.assertHealthy();
      const boundary = await desktop.harness.checkErrorBoundary();
      if (boundary) {
        throw new Error(`ErrorBoundary rendered during test: ${boundary}`);
      }
    }
  },
});

export { expect };
