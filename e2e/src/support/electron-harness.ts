import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeSync,
  writeFileSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  _electron,
  expect,
  type CDPSession,
  type ElectronApplication,
  type Page,
} from '@playwright/test';
import {
  assertNamedPipeReleased,
  assertTcpPortReleased,
  reserveTcpPort,
  type ScenarioArtifacts,
} from './world-utils.js';
import {
  collectPostGcRuntimeSnapshot,
  collectRuntimeSnapshot,
  type RuntimeSnapshot,
} from './resource-probe.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const OSS_ELECTRON_DIR = join(ROOT, 'apps', 'electron');
// A composition built elsewhere (same Electron version) may be launched instead of the
// OSS build: the directory must hold `package.json`, `out/` and `resources/cli/`.
const ELECTRON_DIR = process.env.LODY_E2E_APP_DIR
  ? resolve(process.env.LODY_E2E_APP_DIR)
  : OSS_ELECTRON_DIR;
const MAIN_ENTRY = join(ELECTRON_DIR, 'out', 'main', 'index.js');
const BUNDLED_CLI_ENTRY = join(ELECTRON_DIR, 'resources', 'cli', 'index.js');
const requireFromElectron = createRequire(join(OSS_ELECTRON_DIR, 'package.json'));
const TEARDOWN_OPERATION_TIMEOUT_MS = 20_000;

async function boundedTeardown<T>(label: string, operation: Promise<T>): Promise<T> {
  let timeout: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timeout = setTimeout(
      () => reject(new Error(`${label} exceeded ${TEARDOWN_OPERATION_TIMEOUT_MS}ms`)),
      TEARDOWN_OPERATION_TIMEOUT_MS
    );
    timeout.unref();
  });
  try {
    return await Promise.race([operation, deadline]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

function resolveElectronExecutable(): string {
  const electronPackageDir = dirname(requireFromElectron.resolve('electron/package.json'));
  const relativePath = readFileSync(join(electronPackageDir, 'path.txt'), 'utf8').trim();
  return join(electronPackageDir, 'dist', relativePath);
}

type LogRecord = {
  at: string;
  source: 'electron-main' | 'renderer' | 'page' | 'request';
  level: string;
  message: string;
};

export type BootProfilePoint = {
  name: string;
  atMs: number;
};

export type BootProfileSnapshot = {
  timeOrigin: number;
  points: BootProfilePoint[];
  frames: Array<{
    atMs: number;
    bodyChildCount: number;
    visibleTextLength: number;
    backgroundColor: string;
    blank: boolean;
  }>;
};

export type ElectronLaunchOptions = {
  reuseRoot?: string;
  forceOnboarding?: boolean;
  remoteDebuggingPort?: number;
};

const INHERITED_ENV_ALLOWLIST = [
  'APPDATA',
  'DBUS_SESSION_BUS_ADDRESS',
  'DISPLAY',
  'HOME',
  'LOCALAPPDATA',
  'LODY_E2E_SHOW_WINDOW',
  'LODY_NATIVE_WORKSPACE_META',
  'PATH',
  'PATHEXT',
  'SHELL',
  'SystemRoot',
  'TEMP',
  'TMP',
  'TMPDIR',
  'USER',
  'USERPROFILE',
  'WAYLAND_DISPLAY',
  'WINDIR',
  'XAUTHORITY',
  'XDG_RUNTIME_DIR',
] as const;

export function createIsolatedEnvironment(
  overrides: Record<string, string>,
  inherited: NodeJS.ProcessEnv = process.env
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of INHERITED_ENV_ALLOWLIST) {
    const value = inherited[name];
    if (value !== undefined) env[name] = value;
  }
  return { ...env, ...overrides };
}

type AppConfig = { env: Record<string, string>; args: string[] };

/**
 * `LODY_E2E_APP_CONFIG` names a JSON file `{ "env": {..}, "args": [..] }` from an
 * embedding repository: extra environment (backend URLs, CA trust) and Chromium
 * switches for its composition. The isolation keys always override `env`.
 */
function readAppConfig(): AppConfig {
  const path = process.env.LODY_E2E_APP_CONFIG;
  if (!path) return { env: {}, args: [] };
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<AppConfig> | null;
  const env = parsed?.env ?? {};
  const args = parsed?.args ?? [];
  if (
    typeof env !== 'object' ||
    Array.isArray(env) ||
    !Object.values(env).every((value) => typeof value === 'string') ||
    !Array.isArray(args) ||
    !args.every((value) => typeof value === 'string')
  ) {
    throw new Error(`${path} must hold { env: Record<string, string>, args: string[] }`);
  }
  return { env, args };
}

/**
 * The native repo host outlives the app by design and idles out on its own
 * (`packages/shared/src/node/native-repo.ts`). A scenario that deletes its
 * profile stops the host serving it first: Windows cannot delete a database
 * another process still has open.
 */
export async function stopNativeRepoHost(lodyDataDir: string): Promise<void> {
  let pid: unknown;
  try {
    ({ pid } = JSON.parse(
      readFileSync(join(lodyDataDir, 'native-repo', 'v1', 'engine.json'), 'utf8')
    ) as { pid?: unknown });
  } catch {
    return;
  }
  if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0) return;
  const hostPid = pid;
  const alive = () => {
    try {
      process.kill(hostPid, 0);
      return true;
    } catch {
      return false;
    }
  };
  try {
    process.kill(hostPid, 'SIGKILL');
  } catch {
    return;
  }
  await expect.poll(alive, { timeout: 30_000 }).toBe(false);
}

/**
 * A variable as the app under test is launched with it: `LODY_E2E_APP_CONFIG`'s
 * `env` wins over the inherited allowlist, as in `launch`. Steps that depend on
 * the app's mode read it here, never from this test process's own environment,
 * which a run may set differently.
 */
export function appLaunchEnv(name: string): string | undefined {
  const configured = readAppConfig().env[name];
  if (configured !== undefined) return configured;
  return (INHERITED_ENV_ALLOWLIST as readonly string[]).includes(name)
    ? process.env[name]
    : undefined;
}

/** Whether the app under test runs native Workspace Meta. */
export const appUsesNativeWorkspaceMeta = () => appLaunchEnv('LODY_NATIVE_WORKSPACE_META') === '1';

export class ElectronHarness {
  app: ElectronApplication | null = null;
  page: Page | null = null;
  readonly logs: LogRecord[] = [];
  readonly snapshots: RuntimeSnapshot[] = [];
  private tempRoot: string | null = null;
  private electronUserDataDir: string | null = null;
  private lodyDataDir: string | null = null;
  private hostPort: number | null = null;
  private hostPipe: string | null = null;
  private traceStarted = false;
  private performanceSession: CDPSession | null = null;
  private rendererPaintCount = 0;
  private bootProfile: BootProfileSnapshot | null = null;

  constructor(readonly artifacts: ScenarioArtifacts) {}

  async launch(options: ElectronLaunchOptions = {}): Promise<void> {
    if (!existsSync(MAIN_ENTRY) || !existsSync(BUNDLED_CLI_ENTRY)) {
      throw new Error(
        'Desktop E2E artifacts are missing. Run `pnpm e2e:build` before launching scenarios.'
      );
    }

    const tempBase = process.platform === 'win32' ? tmpdir() : '/tmp';
    this.tempRoot = options.reuseRoot
      ? resolve(options.reuseRoot)
      : mkdtempSync(join(tempBase, 'lody-e2e-'));
    this.electronUserDataDir = join(this.tempRoot, 'electron-user-data');
    this.lodyDataDir = join(this.tempRoot, 'lody-data');
    mkdirSync(this.electronUserDataDir, { recursive: true });
    mkdirSync(this.lodyDataDir, { recursive: true });
    if (process.platform === 'win32') {
      this.hostPipe = `\\\\.\\pipe\\lody-e2e-${randomUUID()}`;
    } else {
      this.hostPort = await reserveTcpPort();
    }

    const appConfig = readAppConfig();
    const env = createIsolatedEnvironment({
      ...appConfig.env,
      LANG: 'en_US.UTF-8',
      LC_ALL: 'en_US.UTF-8',
      LODY_DATA_DIR: this.lodyDataDir,
      LODY_E2E: '1',
      LODY_E2E_BOOT_PROFILE: '1',
      ...(this.hostPort !== null ? { LODY_E2E_LOCAL_CLI_HOST_PORT: String(this.hostPort) } : {}),
      ...(this.hostPipe ? { LODY_E2E_LOCAL_CLI_HOST_PIPE: this.hostPipe } : {}),
      LODY_ELECTRON_DISABLE_SHELL_ENV: '1',
      LODY_ELECTRON_DISABLE_SYSTEM_PROXY_ENV: '1',
      // Each run owns a disposable profile. A newly downloaded Electron binary
      // must not wait on a shared macOS Keychain approval dialog during smoke.
      LODY_ELECTRON_PLAINTEXT_AUTH_STORAGE: '1',
      ...(options.forceOnboarding === false || options.reuseRoot
        ? {}
        : { LODY_ELECTRON_FORCE_ONBOARDING: '1' }),
      LODY_ELECTRON_USER_DATA_DIR: this.electronUserDataDir,
      NODE_ENV: 'test',
    });
    const instanceArgs = [
      ...appConfig.args,
      // An external app directory is launched as an app (its package.json `main`), so
      // app.getAppPath() is that directory and its own resources/cli is the bundled CLI.
      process.env.LODY_E2E_APP_DIR ? ELECTRON_DIR : MAIN_ENTRY,
      `--user-data-dir=${this.electronUserDataDir}`,
    ];
    this.app = await _electron.launch({
      args: [
        '--js-flags=--expose-gc',
        // GitHub-hosted Linux runners restrict unprivileged user namespaces,
        // which breaks Electron's SUID sandbox from an unpacked dev tree.
        ...(process.platform === 'linux' && process.env.CI ? ['--no-sandbox'] : []),
        ...(options.remoteDebuggingPort
          ? [`--remote-debugging-port=${options.remoteDebuggingPort}`]
          : []),
        ...instanceArgs,
        '--lang=en-US',
        // macOS system-language detection is independent of Chromium's --lang.
        ...(process.platform === 'darwin' ? ['-AppleLanguages', '(en-US)'] : []),
      ],
      cwd: ELECTRON_DIR,
      env,
      executablePath: resolveElectronExecutable(),
      timeout: 60_000,
    });
    const childProcess = this.app.process();
    childProcess.stdout?.on('data', (chunk) =>
      this.record('electron-main', 'stdout', String(chunk))
    );
    childProcess.stderr?.on('data', (chunk) =>
      this.record('electron-main', 'stderr', String(chunk))
    );

    const bootState = await this.app.evaluate(({ app, BrowserWindow }) => ({
      appReady: app.isReady(),
      diagnostic: (
        globalThis as typeof globalThis & {
          __LODY_E2E_BOOT_DIAGNOSTIC__?: { stage: string; error?: string };
        }
      ).__LODY_E2E_BOOT_DIAGNOSTIC__,
      rendererCount: BrowserWindow.getAllWindows().length,
      userDataPath: app.getPath('userData'),
    }));
    this.record('electron-main', 'boot-state', JSON.stringify(bootState));
    if (bootState.diagnostic?.stage === 'failed') {
      throw new Error(
        `Electron main boot failed:\n${bootState.diagnostic.error ?? 'unknown error'}`
      );
    }

    this.page = await this.app.firstWindow({ timeout: 60_000 });
    this.page.on('console', (message) => this.record('renderer', message.type(), message.text()));
    this.page.on('pageerror', (error) =>
      this.record('page', 'error', error.stack ?? error.message)
    );
    this.page.on('requestfailed', (request) =>
      this.record(
        'request',
        'error',
        `${request.method()} ${request.url()} ${request.failure()?.errorText ?? 'failed'}`
      )
    );
    await this.app.context().tracing.start({ screenshots: true, snapshots: true, sources: true });
    this.traceStarted = true;
    // firstWindow can still expose about:blank before Electron's loadFile commits.
    // Wait for the application document, not the placeholder's readyState.
    const rendererUrl = pathToFileURL(join(ELECTRON_DIR, 'out', 'renderer', 'index.html'));
    await this.page.waitForURL((url) => url.href.split('#')[0] === rendererUrl.href, {
      waitUntil: 'domcontentloaded',
      timeout: 60_000,
    });
    this.bootProfile = await this.readBootProfile();
    await this.markBootPoint('document-ready-observed');
    await this.page.evaluate(
      () => new Promise<void>((resolveFrame) => requestAnimationFrame(() => resolveFrame()))
    );
    await this.markBootPoint('harness-first-frame');
    const expectedWindowVisibility = env.LODY_E2E_SHOW_WINDOW === '1';
    if (expectedWindowVisibility) {
      await this.app.evaluate(async ({ BrowserWindow }) => {
        const window = BrowserWindow.getAllWindows()[0];
        if (!window || window.isVisible()) return;
        await new Promise<void>((resolveShow) => window.once('show', () => resolveShow()));
      });
    }
    const windowState = await this.app.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0];
      return {
        backgroundThrottling: window?.webContents.getBackgroundThrottling() ?? null,
        visible: window?.isVisible() ?? null,
      };
    });
    this.record('electron-main', 'window-state', JSON.stringify(windowState));
    if (
      windowState.visible !== expectedWindowVisibility ||
      windowState.backgroundThrottling !== false
    ) {
      throw new Error(
        `Electron E2E window policy mismatch: expected visible=${expectedWindowVisibility} and backgroundThrottling=false, received ${JSON.stringify(windowState)}`
      );
    }
    this.performanceSession = await this.page.context().newCDPSession(this.page);
    this.performanceSession.on('LayerTree.layerPainted', () => {
      this.rendererPaintCount += 1;
    });
    await this.performanceSession.send('Performance.enable');
    await this.performanceSession.send('LayerTree.enable');
    await this.page.evaluate(() => {
      if (window.__LODY_E2E_PERFORMANCE__) return;
      window.__LODY_E2E_PERFORMANCE__ = { longTaskCount: 0, longTaskDurationMs: 0 };
      const observer = new PerformanceObserver((list) => {
        const summary = window.__LODY_E2E_PERFORMANCE__;
        if (!summary) return;
        for (const entry of list.getEntries()) {
          summary.longTaskCount += 1;
          summary.longTaskDurationMs += entry.duration;
        }
      });
      try {
        observer.observe({ type: 'longtask', buffered: true });
      } catch {
        observer.disconnect();
      }
    });
  }

  async captureSnapshot(): Promise<RuntimeSnapshot> {
    if (!this.app || !this.page) throw new Error('Electron harness is not running');
    const snapshot = await collectRuntimeSnapshot(
      this.app,
      this.page,
      'ambient',
      this.performanceSession ?? undefined,
      this.rendererPaintCount
    );
    this.snapshots.push(snapshot);
    return snapshot;
  }

  async markBootPoint(name: string): Promise<BootProfileSnapshot | null> {
    if (!this.page) return this.bootProfile;
    await this.page.evaluate((point) => window.__LODY_E2E_BOOT__?.mark(point), name);
    this.bootProfile = await this.readBootProfile();
    return this.bootProfile;
  }

  async captureBootProfile(): Promise<BootProfileSnapshot | null> {
    this.bootProfile = await this.readBootProfile();
    return this.bootProfile;
  }

  getIsolatedRoot(): string {
    if (!this.tempRoot) throw new Error('Electron harness has no isolated root');
    return this.tempRoot;
  }

  async capturePostGcSnapshot(): Promise<RuntimeSnapshot> {
    if (!this.app || !this.page) throw new Error('Electron harness is not running');
    const snapshot = await collectPostGcRuntimeSnapshot(
      this.app,
      this.page,
      this.performanceSession ?? undefined,
      this.rendererPaintCount
    );
    this.snapshots.push(snapshot);
    return snapshot;
  }

  /**
   * Replaces the main process's `shell.openExternal` with a recorder so a scenario can
   * drive the opened page (for example a browser sign-in) itself instead of the OS.
   */
  async captureExternalOpens(): Promise<void> {
    if (!this.app) throw new Error('Electron application is not running');
    await this.app.evaluate(({ shell }) => {
      const opened: string[] = [];
      (globalThis as { __lodyE2eExternalOpens?: string[] }).__lodyE2eExternalOpens = opened;
      shell.openExternal = async (url: string) => {
        opened.push(url);
      };
    });
  }

  async readExternalOpens(): Promise<string[]> {
    if (!this.app) throw new Error('Electron application is not running');
    return await this.app.evaluate(
      () => (globalThis as { __lodyE2eExternalOpens?: string[] }).__lodyE2eExternalOpens ?? []
    );
  }

  /**
   * Opens a product link (for example a sign-in callback) through the event the OS
   * raises for it: `open-url` on macOS, `second-instance` with the link in argv
   * elsewhere. Isolated E2E runs hold no single-instance lock, so only that lock's
   * process handoff is skipped; the product's own deep-link handling runs.
   */
  async deliverProductLink(url: string): Promise<void> {
    if (!this.app) throw new Error('Electron application is not running');
    await this.app.evaluate(({ app }, link) => {
      if (process.platform === 'darwin') {
        app.emit('open-url', { preventDefault() {} }, link);
      } else {
        app.emit(
          'second-instance',
          { preventDefault() {} },
          [process.execPath, link],
          process.cwd(),
          {}
        );
      }
    }, url);
  }

  async captureCliBacklog(): Promise<unknown> {
    if (!this.page) return [];
    return await this.page.evaluate(async () => await window.ipc?.invoke('cli.getOutputBacklog'));
  }

  async stopTrace(path?: string): Promise<void> {
    if (!this.app || !this.traceStarted) return;
    this.traceStarted = false;
    await this.app.context().tracing.stop(path ? { path } : undefined);
  }

  async captureHeapSnapshots(outputDir: string): Promise<{ main: string; renderer: string }> {
    if (!this.app || !this.page) throw new Error('Electron harness is not running');
    mkdirSync(outputDir, { recursive: true });
    const mainPath = join(outputDir, 'electron-main.heapsnapshot');
    const rendererPath = join(outputDir, 'renderer.heapsnapshot');
    await this.app.evaluate(async (_runtime, targetPath) => {
      const writer = (
        globalThis as typeof globalThis & {
          __LODY_E2E_WRITE_HEAP_SNAPSHOT__?: (path: string) => string;
        }
      ).__LODY_E2E_WRITE_HEAP_SNAPSHOT__;
      if (!writer) throw new Error('Electron main E2E heap writer is unavailable');
      writer(targetPath);
    }, mainPath);

    const cdp = await this.page.context().newCDPSession(this.page);
    const rendererFd = openSync(rendererPath, 'w');
    let complete = false;
    let writeError: unknown;
    cdp.on('HeapProfiler.addHeapSnapshotChunk', ({ chunk }: { chunk: string }) => {
      if (writeError) return;
      try {
        writeSync(rendererFd, chunk, undefined, 'utf8');
      } catch (error) {
        writeError = error;
      }
    });
    try {
      await cdp.send('HeapProfiler.enable');
      await cdp.send('HeapProfiler.takeHeapSnapshot', { reportProgress: false });
      if (writeError) throw writeError;
      fsyncSync(rendererFd);
      complete = true;
    } finally {
      try {
        await cdp.detach();
      } finally {
        closeSync(rendererFd);
        if (!complete) rmSync(rendererPath, { force: true });
      }
    }
    return { main: mainPath, renderer: rendererPath };
  }

  /**
   * Simulates a crash or power loss: SIGKILL the Electron process and every process
   * it started (bundled CLI, agents), keep the profile, and wait until all are gone.
   */
  async killProcessTree(): Promise<void> {
    const rootPid = this.app?.process().pid;
    if (!rootPid) throw new Error('Electron application is not running');
    const alive = (pid: number) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/PID', String(rootPid), '/T', '/F'], { stdio: 'ignore' });
      await expect.poll(() => alive(rootPid), { timeout: 30_000 }).toBe(false);
    } else {
      const children = new Map<number, number[]>();
      const table = spawnSync('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8' }).stdout;
      for (const line of table.split('\n')) {
        const [pid, ppid] = line.trim().split(/\s+/u).map(Number);
        if (!pid || !ppid) continue;
        children.set(ppid, [...(children.get(ppid) ?? []), pid]);
      }
      const tree: number[] = [];
      for (const queue = [rootPid]; queue.length > 0;) {
        const pid = queue.shift()!;
        tree.push(pid);
        queue.push(...(children.get(pid) ?? []));
      }
      for (const pid of tree) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // Already gone.
        }
      }
      await expect.poll(() => tree.filter(alive), { timeout: 30_000 }).toEqual([]);
    }
    this.app = null;
    this.page = null;
    this.performanceSession = null;
    this.traceStarted = false;
    if (this.hostPort !== null) await assertTcpPortReleased(this.hostPort);
    this.hostPort = null;
    this.rendererPaintCount = 0;
    this.bootProfile = null;
  }

  async close(options: { preserveRoot?: boolean } = {}): Promise<void> {
    let closeError: unknown;
    const appProcess = this.app?.process();
    try {
      await this.stopTrace();
    } catch (error) {
      closeError = error;
    }
    try {
      await this.performanceSession?.detach();
    } catch (error) {
      closeError ??= error;
    }
    try {
      if (this.app) await boundedTeardown('Electron application close', this.app.close());
    } catch (error) {
      closeError ??= error;
      try {
        appProcess?.kill('SIGKILL');
      } catch (killError) {
        closeError ??= killError;
      }
    } finally {
      this.app = null;
      this.page = null;
      this.performanceSession = null;
    }

    try {
      if (this.hostPort !== null) await assertTcpPortReleased(this.hostPort);
      if (this.hostPipe !== null) await assertNamedPipeReleased(this.hostPipe);
    } catch (error) {
      closeError ??= error;
    }
    try {
      if (this.tempRoot && !options.preserveRoot) {
        if (this.lodyDataDir) await stopNativeRepoHost(this.lodyDataDir);
        rmSync(this.tempRoot, { recursive: true, force: true });
      }
    } catch (error) {
      closeError ??= error;
    }
    this.tempRoot = null;
    this.electronUserDataDir = null;
    this.lodyDataDir = null;
    this.hostPort = null;
    this.hostPipe = null;
    this.rendererPaintCount = 0;
    this.bootProfile = null;
    if (closeError) throw closeError;
  }

  writeDiagnostics(): void {
    writeFileSync(
      join(this.artifacts.scenarioDir, 'console.log'),
      this.logs.map((record) => JSON.stringify(record)).join('\n') + '\n',
      'utf8'
    );
    writeFileSync(
      join(this.artifacts.scenarioDir, 'runtime.json'),
      `${JSON.stringify({ snapshots: this.snapshots }, null, 2)}\n`,
      'utf8'
    );
    writeFileSync(
      join(this.artifacts.scenarioDir, 'boot.json'),
      `${JSON.stringify(this.bootProfile ?? { points: [], frames: [] }, null, 2)}\n`,
      'utf8'
    );
  }

  private async readBootProfile(): Promise<BootProfileSnapshot | null> {
    if (!this.page) return null;
    return await this.page.evaluate(() => window.__LODY_E2E_BOOT__?.snapshot() ?? null);
  }

  private record(source: LogRecord['source'], level: string, message: string): void {
    this.logs.push({ at: new Date().toISOString(), source, level, message });
  }
}

declare global {
  interface Window {
    ipc?: {
      invoke(channel: string, ...args: unknown[]): Promise<unknown>;
    };
    __LODY_ELECTRON__?: true;
    __LODY_E2E_PERFORMANCE__?: {
      longTaskCount: number;
      longTaskDurationMs: number;
    };
    __LODY_E2E_BOOT__?: {
      mark(name: string): void;
      snapshot(): {
        timeOrigin: number;
        points: Array<{ name: string; atMs: number }>;
        frames: Array<{
          atMs: number;
          bodyChildCount: number;
          visibleTextLength: number;
          backgroundColor: string;
          blank: boolean;
        }>;
      };
    };
  }
}
