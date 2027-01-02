import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test as base, expect, type TestInfo } from '@playwright/test';
import { ElectronHarness, type ElectronLaunchOptions } from '../support/electron-harness.js';
import type { ScenarioArtifacts } from '../support/world-utils.js';
import { DesktopApp } from './desktop-app.js';
import { resolvePlaywrightDesktopTarget, type DesktopTargetCleanup } from './desktop-target.js';
import { InteractionPerfRecorder } from './interaction-perf.js';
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
  cleanups: DesktopTargetCleanup[];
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
  acpPool: { servers: ScriptedAcpServer[]; eventsWritten: boolean };
  desktop: DesktopApp;
  harness: ElectronHarness;
  artifacts: ScenarioArtifacts;
  perf: InteractionPerfRecorder;
  startAcp: (options?: ScriptedAcpServerOptions) => Promise<ScriptedAcpServer>;
};

type E2eWorkerFixtures = {
  warmPool: WorkerWarmPool;
};

function writeAcpEventLogs(servers: ScriptedAcpServer[], scenarioDir: string): void {
  mkdirSync(scenarioDir, { recursive: true });
  for (let i = 0; i < servers.length; i += 1) {
    try {
      servers[i]!.writeEventLog(
        join(scenarioDir, i === 0 ? 'acp-events.ndjson' : `acp-events-${i + 1}.ndjson`)
      );
    } catch {
      // Best-effort failure artifact.
    }
  }
}

export const test = base.extend<E2eFixtures, E2eWorkerFixtures>({
  desktopOptions: [{}, { option: true }],

  warmPool: [
    async ({}, use) => {
      const pool: WorkerWarmPool = { harness: null, desktop: null, cleanups: [] };
      await use(pool);
      const pendingCleanups = pool.cleanups.splice(0);
      for (const cleanup of pendingCleanups.reverse()) {
        await Promise.resolve(cleanup({ failed: false })).catch(() => undefined);
      }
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

  // Set up before `harness` so Playwright tears it down AFTER `harness` closes Electron,
  // ensuring live ACP child processes never hit a prematurely closed control server.
  acpPool: async ({ artifacts }, use, testInfo) => {
    const pool = { servers: [] as ScriptedAcpServer[], eventsWritten: false };
    await use(pool);
    const failed = testInfo.status !== testInfo.expectedStatus;
    if (failed && !pool.eventsWritten && pool.servers.length > 0) {
      writeAcpEventLogs(pool.servers, artifacts.scenarioDir);
      pool.eventsWritten = true;
    }
    for (const server of pool.servers) {
      await server.close().catch(() => undefined);
    }
  },

  startAcp: async ({ acpPool }, use) => {
    await use(async (options?: ScriptedAcpServerOptions) => {
      const server = await ScriptedAcpServer.start(options);
      acpPool.servers.push(server);
      return server;
    });
  },

  harness: async ({ artifacts, desktopOptions, warmPool, acpPool }, use, testInfo) => {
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
    const trace =
      testInfo.retry > 0 && !desktopOptions.launchOptions?.trace
        ? 'full'
        : desktopOptions.launchOptions?.trace;

    const perTestCleanups: DesktopTargetCleanup[] = [];
    let harness: ElectronHarness | null = null;
    let desktop: DesktopApp | null = null;
    let setupError: unknown;
    let healthError: unknown;

    try {
      if (useWarm && warmPool.harness?.app && warmPool.harness.page && warmPool.desktop) {
        harness = warmPool.harness;
        desktop = warmPool.desktop;
        await harness.resetForWarmReuse(trace);
        await desktop.resetForWarmReuse();
      } else {
        harness = new ElectronHarness(artifacts);
        desktop = new DesktopApp(harness);
        await harness.launch({
          forceOnboarding: desktopOptions.forceOnboarding ?? target.forceOnboarding ?? false,
          trace,
          ...desktopOptions.launchOptions,
        });
        if (!desktopOptions.skipWorkspaceEntry) {
          await target.enterWorkspace({
            harness,
            desktop,
            registerCleanup: (fn) => {
              if (useWarm) warmPool.cleanups.push(fn);
              else perTestCleanups.push(fn);
            },
          });
        }
        if (useWarm) {
          warmPool.harness = harness;
          warmPool.desktop = desktop;
        }
      }
    } catch (error) {
      setupError = error;
    }

    try {
      if (setupError) throw setupError;
      await use(harness!);
      if (
        testInfo.status === testInfo.expectedStatus &&
        harness?.app &&
        harness.page &&
        !harness.page.isClosed()
      ) {
        harness.assertHealthy();
        const boundary = await harness.checkErrorBoundary();
        if (boundary) {
          throw new Error(`ErrorBoundary rendered during test: ${boundary}`);
        }
      }
    } catch (error) {
      healthError = error;
      throw error;
    } finally {
      const failed =
        Boolean(setupError) || Boolean(healthError) || testInfo.status !== testInfo.expectedStatus;
      const isAcceptance = Boolean(process.env.LODY_ACCEPTANCE_ROUND_ID);

      if (harness) {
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
            await harness
              .stopTrace(join(artifacts.scenarioDir, 'trace.zip'))
              .catch(() => undefined);
          }
          harness.writeDiagnostics(artifacts.scenarioDir);
          if (acpPool.servers.length > 0 && !acpPool.eventsWritten) {
            writeAcpEventLogs(acpPool.servers, artifacts.scenarioDir);
            acpPool.eventsWritten = true;
          }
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
      }

      const keepWarmAlive =
        useWarm && !failed && Boolean(harness?.app && harness.page && !harness.page.isClosed());

      let teardownError: unknown;
      const cleanupsToRun = keepWarmAlive
        ? perTestCleanups.splice(0)
        : [
            ...perTestCleanups.splice(0),
            ...(warmPool.harness === harness ? warmPool.cleanups.splice(0) : []),
          ];

      try {
        for (const cleanup of cleanupsToRun.reverse()) {
          try {
            await cleanup({ failed });
          } catch (error) {
            teardownError ??= error;
          }
        }
      } finally {
        if (keepWarmAlive) {
          await harness?.stopTrace().catch(() => undefined);
        } else {
          if (warmPool.harness === harness) {
            warmPool.harness = null;
            warmPool.desktop = null;
          }
          if (harness) {
            try {
              await harness.close();
            } catch (error) {
              teardownError ??= error;
            }
          }
        }
      }

      if (!failed && teardownError) {
        throw teardownError;
      }
    }
  },

  desktop: async ({ harness, warmPool }, use) => {
    const desktop =
      warmPool.harness === harness && warmPool.desktop ? warmPool.desktop : new DesktopApp(harness);
    await use(desktop);
  },

  perf: async ({ artifacts, desktop }, use) => {
    const recorder = new InteractionPerfRecorder(artifacts.stableId, () => desktop.page);
    await use(recorder);
    recorder.writeReport(artifacts.scenarioDir);
  },
});

export { expect };
