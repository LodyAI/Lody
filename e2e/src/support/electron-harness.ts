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

export type TraceMode = 'off' | 'light' | 'full';

export type ElectronLaunchOptions = {
  safeMode?: boolean;
  reuseRoot?: string;
  /** Defaults to false so non-onboarding tests boot straight to the workspace. */
  forceOnboarding?: boolean;
  remoteDebuggingPort?: number;
  /** Enable CDP Performance + LayerTree telemetry (used by Scout/Load). */
  telemetry?: boolean;
  /** Override Playwright trace mode (default: full on acceptance/LODY_E2E_TRACE=1, light on CI, off locally). */
  trace?: TraceMode;
  /** Disable fail-fast pageerror tracking for tests that intentionally trigger renderer crashes. */
  allowPageErrors?: boolean;
  /** Extra environment overrides for this launch. */
  extraEnv?: Record<string, string>;
  /** Host port of a daemon started by `runDaemonCommand`, which outlives this launch. */
  daemonPort?: number;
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

function resolveTraceMode(explicit?: TraceMode): TraceMode {
  if (explicit) return explicit;
  if (process.env.LODY_E2E_TRACE === '1' || process.env.LODY_ACCEPTANCE_ROUND_ID) return 'full';
  if (process.env.LODY_E2E_TRACE === '0') return 'off';
  if (process.env.CI === 'true') return 'light';
  return 'off';
}

export class ElectronHarness {
  app: ElectronApplication | null = null;
  page: Page | null = null;
  readonly logs: LogRecord[] = [];
  readonly snapshots: RuntimeSnapshot[] = [];
  readonly fatalErrors: string[] = [];
  private tempRoot: string | null = null;
  private electronUserDataDir: string | null = null;
  private lodyDataDir: string | null = null;
  private hostPort: number | null = null;
  private hostPipe: string | null = null;
  private traceStarted = false;
  private performanceSession: CDPSession | null = null;
  private rendererPaintCount = 0;
  private bootProfile: BootProfileSnapshot | null = null;
  private closing = false;
  private allowPageErrors = false;
  private readonly fatalListeners = new Set<(error: Error) => void>();

  constructor(readonly artifacts: ScenarioArtifacts) {}

  get dataDir(): string | null {
    return this.lodyDataDir;
  }

  onFatalError(listener: (error: Error) => void): () => void {
    this.fatalListeners.add(listener);
    return () => this.fatalListeners.delete(listener);
  }

  assertHealthy(): void {
    if (this.fatalErrors.length > 0 && !this.allowPageErrors) {
      throw new Error(`Fail-fast renderer/runtime crash detected:\n${this.fatalErrors.join('\n')}`);
    }
  }

  clearFatalErrors(): void {
    this.fatalErrors.length = 0;
  }

  async resetForWarmReuse(trace?: ElectronLaunchOptions['trace']): Promise<void> {
    this.fatalErrors.length = 0;
    this.logs.length = 0;
    this.snapshots.length = 0;
    if (this.traceStarted) {
      await this.stopTrace().catch(() => undefined);
    }
    if (this.app) {
      const traceMode = resolveTraceMode(trace);
      if (traceMode === 'full') {
        await this.app
          .context()
          .tracing.start({ screenshots: true, snapshots: true, sources: true });
        this.traceStarted = true;
      } else if (traceMode === 'light') {
        await this.app
          .context()
          .tracing.start({ screenshots: true, snapshots: false, sources: false });
        this.traceStarted = true;
      }
    }
  }

  private reportFatal(message: string): void {
    this.fatalErrors.push(message);
    if (this.allowPageErrors) return;
    const error = new Error(`Fail-fast E2E crash: ${message}`);
    for (const listener of this.fatalListeners) listener(error);
  }

  async launch(options: ElectronLaunchOptions = {}): Promise<void> {
    if (!existsSync(MAIN_ENTRY) || !existsSync(BUNDLED_CLI_ENTRY)) {
      throw new Error(
        'Desktop E2E artifacts are missing. Run `pnpm e2e:build` before launching scenarios.'
      );
    }

    this.closing = false;
    this.allowPageErrors = options.allowPageErrors ?? false;
    this.fatalErrors.length = 0;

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
      // Only a port this launch owns must be free again after it closes.
      this.hostPort = options.daemonPort ? null : await reserveTcpPort();
    }
    const hostPort = options.daemonPort ?? this.hostPort;

    const liveRendererUrl = process.env.LODY_E2E_RENDERER_URL?.trim();
    const forceOnboarding = options.forceOnboarding === true && !options.reuseRoot;
    const appConfig = readAppConfig();
    const env = createIsolatedEnvironment({
      ...appConfig.env,
      ...(options.extraEnv ?? {}),
      LANG: 'en_US.UTF-8',
      LC_ALL: 'en_US.UTF-8',
      LODY_DATA_DIR: this.lodyDataDir,
      LODY_E2E: '1',
      ...(options.telemetry || process.env.LODY_ACCEPTANCE_ROUND_ID
        ? { LODY_E2E_BOOT_PROFILE: '1' }
        : {}),
      ...(liveRendererUrl ? { ELECTRON_RENDERER_URL: liveRendererUrl } : {}),
      ...(this.artifacts.stableId === 'LODY-FORK-001' ? { LODY_SESSION_GC_ENABLED: 'false' } : {}),
      ...(hostPort !== null ? { LODY_E2E_LOCAL_CLI_HOST_PORT: String(hostPort) } : {}),
      ...(this.hostPipe ? { LODY_E2E_LOCAL_CLI_HOST_PIPE: this.hostPipe } : {}),
      LODY_ELECTRON_DISABLE_SHELL_ENV: '1',
      LODY_ELECTRON_DISABLE_SYSTEM_PROXY_ENV: '1',
      LODY_ELECTRON_PLAINTEXT_AUTH_STORAGE: '1',
      ...(forceOnboarding ? { LODY_ELECTRON_FORCE_ONBOARDING: '1' } : {}),
      LODY_ELECTRON_USER_DATA_DIR: this.electronUserDataDir,
      NODE_ENV: 'test',
    });

    const instanceArgs = [
      ...appConfig.args,
      ...(options.safeMode ? ['--safe-mode'] : []),
      process.env.LODY_E2E_APP_DIR ? ELECTRON_DIR : MAIN_ENTRY,
      `--user-data-dir=${this.electronUserDataDir}`,
    ];
    this.app = await _electron.launch({
      args: [
        ...(options.telemetry || process.env.LODY_ACCEPTANCE_ROUND_ID
          ? ['--js-flags=--expose-gc']
          : []),
        ...(process.platform === 'darwin' ? ['--use-mock-keychain'] : []),
        ...(process.platform === 'linux' && process.env.CI ? ['--no-sandbox'] : []),
        ...(options.remoteDebuggingPort
          ? [`--remote-debugging-port=${options.remoteDebuggingPort}`]
          : []),
        ...instanceArgs,
        '--lang=en-US',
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
    childProcess.once('exit', (code, signal) => {
      if (!this.closing && (code !== 0 || signal)) {
        this.reportFatal(`Electron process exited unexpectedly (code=${code}, signal=${signal})`);
      }
    });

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
    this.page.on('console', (message) => {
      const text = message.text();
      this.record('renderer', message.type(), text);
      if (message.type() === 'error' && text.includes('Minified React error #')) {
        this.reportFatal(`React runtime error: ${text}`);
      }
    });
    this.page.on('pageerror', (error) => {
      const text = error.stack ?? error.message;
      this.record('page', 'error', text);
      this.reportFatal(`Uncaught pageerror: ${text}`);
    });
    this.page.on('requestfailed', (request) =>
      this.record(
        'request',
        'error',
        `${request.method()} ${request.url()} ${request.failure()?.errorText ?? 'failed'}`
      )
    );
    // Playwright's default unhandled-dialog path calls `dialog.close().then(() => {})`
    // without catching; on Electron window teardown (`beforeunload`), Electron may
    // close the dialog first and surface an unhandled CDP `No dialog is showing` error.
    this.page.on('dialog', (dialog) => {
      const action = dialog.type() === 'beforeunload' ? dialog.accept() : dialog.dismiss();
      void action.catch(() => undefined);
    });

    const traceMode = resolveTraceMode(options.trace);
    if (traceMode === 'full') {
      await this.app.context().tracing.start({ screenshots: true, snapshots: true, sources: true });
      this.traceStarted = true;
    } else if (traceMode === 'light') {
      await this.app
        .context()
        .tracing.start({ screenshots: true, snapshots: false, sources: false });
      this.traceStarted = true;
    }

    if (liveRendererUrl) {
      const expectedOrigin = new URL(liveRendererUrl).origin;
      await this.page.waitForURL((url) => url.origin === expectedOrigin, {
        waitUntil: 'domcontentloaded',
        timeout: 60_000,
      });
    } else {
      const rendererUrl = pathToFileURL(join(ELECTRON_DIR, 'out', 'renderer', 'index.html'));
      await this.page.waitForURL(
        (url) => url.origin === rendererUrl.origin && url.pathname === rendererUrl.pathname,
        { waitUntil: 'domcontentloaded', timeout: 60_000 }
      );
    }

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

    if (options.telemetry || process.env.LODY_ACCEPTANCE_ROUND_ID) {
      this.bootProfile = await this.readBootProfile();
      await this.markBootPoint('document-ready-observed');
      await this.page.evaluate(
        () => new Promise<void>((resolveFrame) => requestAnimationFrame(() => resolveFrame()))
      );
      await this.markBootPoint('harness-first-frame');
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
  }

  async checkErrorBoundary(): Promise<string | null> {
    if (!this.page || this.page.isClosed()) return null;
    try {
      const boundary = this.page.locator('[data-testid="error-boundary"]').first();
      if (await boundary.isVisible()) {
        const summary =
          (await boundary.getAttribute('data-error-summary')) ??
          (await boundary.textContent()) ??
          'React ErrorBoundary rendered';
        return summary.trim();
      }
    } catch {
      // Ignore while navigating/closing.
    }
    return null;
  }

  async captureSnapshot(): Promise<RuntimeSnapshot> {
    if (!this.app || !this.page) throw new Error('Electron harness is not running');
    const snapshot = await collectRuntimeSnapshot(
      this.app,
      this.page,
      'ambient',
      this.performanceSession ?? undefined,
      this.rendererPaintCount,
      this.lodyDataDir ?? undefined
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
      this.rendererPaintCount,
      this.lodyDataDir ?? undefined
    );
    this.snapshots.push(snapshot);
    return snapshot;
  }

  /** Answers the next operating-system folder dialog, which automation cannot drive. */
  async chooseFolderInNextSystemDialog(folderPath: string): Promise<void> {
    if (!this.app) throw new Error('Electron application is not running');
    await this.app.evaluate(({ dialog }, chosen) => {
      const original = dialog.showOpenDialog;
      dialog.showOpenDialog = (async () => {
        dialog.showOpenDialog = original;
        return { canceled: false, filePaths: [chosen] };
      }) as typeof dialog.showOpenDialog;
    }, folderPath);
  }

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

  /** Runs `lody daemon <args>` on a preserved root, outside the desktop's process tree. */
  static runDaemonCommand(root: string, port: number, ...args: string[]): void {
    const { status, stdout, stderr } = spawnSync(
      process.execPath,
      [BUNDLED_CLI_ENTRY, 'daemon', ...args],
      {
        encoding: 'utf8',
        timeout: 90_000,
        env: createIsolatedEnvironment({
          LODY_DATA_DIR: join(root, 'lody-data'),
          LODY_E2E: '1',
          LODY_E2E_LOCAL_CLI_HOST_PORT: String(port),
          LODY_PLATFORM: 'local',
          NODE_ENV: 'test',
        }),
      }
    );
    if (status !== 0) throw new Error(`lody daemon ${args[0]} failed: ${stdout}${stderr}`);
  }

  async killProcessTree(): Promise<void> {
    const rootPid = this.app?.process().pid;
    if (!rootPid) throw new Error('Electron application is not running');
    this.closing = true;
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
    if (this.hostPipe !== null) {
      const hostPipe = this.hostPipe;
      await expect(() => assertNamedPipeReleased(hostPipe)).toPass({ timeout: 30_000 });
    }
    this.hostPort = null;
    this.hostPipe = null;
    this.rendererPaintCount = 0;
    this.bootProfile = null;
  }

  async close(options: { preserveRoot?: boolean } = {}): Promise<void> {
    this.closing = true;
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
        rmSync(this.tempRoot, { recursive: true, force: true });
      }
    } catch (error) {
      closeError ??= error;
    }
    if (!options.preserveRoot) {
      this.tempRoot = null;
      this.electronUserDataDir = null;
      this.lodyDataDir = null;
    }
    this.hostPort = null;
    this.hostPipe = null;
    this.rendererPaintCount = 0;
    this.bootProfile = null;
    if (closeError) throw closeError;
  }

  writeDiagnostics(targetDir = this.artifacts.scenarioDir): void {
    mkdirSync(targetDir, { recursive: true });
    writeFileSync(
      join(targetDir, 'console.log'),
      this.logs.map((record) => JSON.stringify(record)).join('\n') + '\n',
      'utf8'
    );
    writeFileSync(
      join(targetDir, 'runtime.json'),
      `${JSON.stringify({ snapshots: this.snapshots }, null, 2)}\n`,
      'utf8'
    );
    writeFileSync(
      join(targetDir, 'boot.json'),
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

export type E2eBridgeBotVisibility = 'private' | 'workspace';

export type E2eBridgeBotSummary = {
  id: string;
  kind: 'primary' | 'specialist';
  name: string;
  ownerUserId: string;
  activeSessionId: string;
  visibility: E2eBridgeBotVisibility;
  machineId: string;
  memory: { providerId: string; memoryId: string } | null;
};

export type E2eBridgeState = {
  workspaceId: string | null;
  machineId: string | null;
  userId: string | null;
  runtimeReady: boolean;
  pathname: string;
  agentConfigs: Array<{ id: string; name: string; machineId: string; cliType: string }>;
  localProjects: Array<{ id: string; name: string; rootPath: string; machineId: string }>;
  bots: E2eBridgeBotSummary[];
};

export type SeedBotInput = {
  id?: string;
  kind?: 'primary' | 'specialist';
  name: string;
  agentConfigId?: string;
  machineId?: string;
  ownerUserId?: string;
  soul?: string;
  memory?: { providerId: string; memoryId: string } | null;
  skipMemory?: boolean;
  description?: string;
  visibility?: E2eBridgeBotVisibility;
  createSession?: boolean;
  activeSessionId?: string;
};

export type SeedBotResult = {
  id: string;
  kind: 'primary' | 'specialist';
  name: string;
  ownerUserId: string;
  activeSessionId: string;
  machineId: string;
  agentConfigId: string | null;
  visibility: E2eBridgeBotVisibility;
};

export type SeedBotWorkItemInput = {
  id?: string;
  title?: string;
  stage?: 'proposed' | 'working' | 'blocked' | 'review' | 'done';
  origin?: 'chat' | 'trigger' | 'channel';
  summary?: string;
  progressNote?: string;
  pendingAction?: string;
  mode?: 'delegated' | 'direct';
  acceptedAt?: number;
  archivedAt?: number;
  createdAt?: number;
  updatedAt?: number;
};

type SeedBotCollabRequestBase = {
  v?: 1;
  id: string;
  kind?: 'request' | 'notify';
  toBotId: string;
  toOwnerUserId: string;
  toBotName: string;
  toOwnerName?: string;
  fromUserId: string;
  fromUserName?: string;
  fromSessionId: string;
  fromBotId?: string;
  prompt: string;
  reviewBeforeSend?: boolean;
  wakeOnSettle?: boolean;
  createdAt?: number;
  updatedAt?: number;
};

export type SeedBotCollabRequestInput = SeedBotCollabRequestBase &
  (
    | { status: 'pending' }
    | { status: 'running'; executionSessionId: string; decidedAt: number }
    | { status: 'draft_ready'; executionSessionId: string; decidedAt: number }
    | {
        status: 'completed';
        replyText: string;
        completedAt: number;
        decidedAt?: number;
        executionSessionId?: string;
      }
    | { status: 'rejected'; rejectionReason?: string; decidedAt?: number; completedAt?: number }
    | { status: 'failed'; error: string; completedAt: number }
    | { status: 'cancelled' }
  );

declare global {
  interface Window {
    ipc?: {
      invoke(channel: string, ...args: unknown[]): Promise<unknown>;
    };
    __LODY_ELECTRON__?: true;
    __LODY_E2E__?: true;
    __LODY_E2E_BRIDGE__?: {
      getState(): E2eBridgeState;
      isAgentStoreReady?: () => Promise<boolean>;
      seedCustomAgent(input: {
        id?: string;
        name: string;
        command: string;
        args?: string[];
        env?: Record<string, string>;
        prompt?: string;
        description?: string;
        machineId?: string;
      }): Promise<{ id: string; machineId: string; name: string }>;
      deleteAgentConfig(id: string): Promise<void>;
      seedBot(input: SeedBotInput): Promise<SeedBotResult>;
      seedBotWorkItem(
        botId: string,
        workItem: SeedBotWorkItemInput
      ): Promise<{ id: string; botId: string }>;
      seedBotCollabRequest(
        request: SeedBotCollabRequestInput
      ): Promise<{ id: string; toBotId: string }>;
      addLocalProject(
        rootPath: string
      ): Promise<{ localProjectId: string; name: string; rootPath: string; machineId: string }>;
      navigate(to: string, params?: Record<string, string>): Promise<void>;
      closeOverlays(): void;
      resetForWarmReuse(options?: { deleteAgentIds?: string[] }): Promise<void>;
    };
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
