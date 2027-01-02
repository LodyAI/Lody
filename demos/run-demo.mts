import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DemoAcpControlServer } from './acp-control-server.ts';
import { resolveDemoScenario } from './scenarios/index.ts';
import type { DemoRepoSpec, DemoScenario } from './schema.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');
const ELECTRON_DIR = join(REPO_ROOT, 'apps', 'electron');
const MAIN_ENTRY = join(ELECTRON_DIR, 'out', 'main', 'index.js');
const BUNDLED_CLI_ENTRY = join(ELECTRON_DIR, 'resources', 'cli', 'index.js');
const MOCK_ACP_SCRIPT = join(__dirname, 'mock-acp-agent.mjs');
const CACHE_ROOT = join(__dirname, '.cache');

type CliArgs = {
  scenario: string;
  route?: string;
  onboarding: boolean;
  rebuildPreset: boolean;
  skipBuild: boolean;
  seedOnly: boolean;
  keepTemp: boolean;
  dev: boolean;
  cdpPort?: number;
  help: boolean;
};

type PresetMeta = {
  version: 1;
  scenarioId: string;
  hash: string;
  workspaceId: string;
  workspaceSlug: string;
  machineId: string;
  primaryBotId?: string;
  sessionsByKey: Record<string, string>;
  botsByKey?: Record<string, string>;
  reposById: Record<string, { name: string; rootPath: string; localProjectId?: string }>;
};

type DaemonRunFile = {
  pid?: number;
  token?: string;
  socketPath?: string;
  controlSocketPath?: string;
  dataPlaneSocketPath?: string;
};

function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = {
    scenario: 'standard',
    onboarding: false,
    rebuildPreset: false,
    skipBuild: false,
    seedOnly: false,
    keepTemp: false,
    dev: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--help' || token === '-h') {
      args.help = true;
    } else if (token === '--scenario' || token === '-s') {
      args.scenario = argv[++i] ?? 'standard';
    } else if (token.startsWith('--scenario=')) {
      args.scenario = token.slice('--scenario='.length);
    } else if (token === '--route' || token === '-r') {
      args.route = argv[++i];
    } else if (token.startsWith('--route=')) {
      args.route = token.slice('--route='.length);
    } else if (token === '--onboarding') {
      args.onboarding = true;
    } else if (token === '--rebuild-preset' || token === '--no-cache') {
      args.rebuildPreset = true;
    } else if (token === '--skip-build') {
      args.skipBuild = true;
    } else if (token === '--seed-only') {
      args.seedOnly = true;
    } else if (token === '--keep-temp') {
      args.keepTemp = true;
    } else if (token === '--dev') {
      args.dev = true;
    } else if (token === '--cdp-port') {
      const parsed = Number(argv[++i]);
      if (Number.isInteger(parsed) && parsed > 0) args.cdpPort = parsed;
    } else if (token.startsWith('--cdp-port=')) {
      const parsed = Number(token.slice('--cdp-port='.length));
      if (Number.isInteger(parsed) && parsed > 0) args.cdpPort = parsed;
    }
  }
  return args;
}

function printHelp(): void {
  console.log(`Usage: pnpm demo [options]

Options:
  -s, --scenario <name>   Demo scenario preset to launch (default: standard)
  -r, --route <path>      Initial route (e.g. /local/today, /local/schedules, session:<key>, bot:<key>)
  --dev                   Run Vite HMR renderer dev server for live edits inside the demo window
  --cdp-port <port>       Enable Chromium remote debugging on the given port
  --onboarding            Show onboarding instead of skipping directly into the workspace
  --rebuild-preset        Force rebuild of the cached preset data directory
  --skip-build            Skip incremental Electron/CLI build check
  --seed-only             Build and warm the preset cache, then exit without opening UI
  --keep-temp             Keep the ephemeral /tmp runtime directory after exit
  -h, --help              Show this help message
`);
}

function reserveTcpPort(): Promise<number> {
  return new Promise((resolvePort, rejectPort) => {
    const server = net.createServer();
    server.once('error', rejectPort);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close(() => rejectPort(new Error('Failed to reserve ephemeral TCP port')));
        return;
      }
      const { port } = address;
      server.close((err) => (err ? rejectPort(err) : resolvePort(port)));
    });
  });
}

function resolveElectronExecutable(): string {
  const requireFromElectron = createRequire(join(ELECTRON_DIR, 'package.json'));
  const electronPackageDir = dirname(requireFromElectron.resolve('electron/package.json'));
  const relativePath = readFileSync(join(electronPackageDir, 'path.txt'), 'utf8').trim();
  return join(electronPackageDir, 'dist', relativePath);
}

function runCommandAsync(
  command: string,
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; capture?: boolean } = {}
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(command, args, {
      cwd: options.cwd ?? REPO_ROOT,
      env: options.env ?? process.env,
      stdio: options.capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    });
    let stdout = '';
    let stderr = '';
    if (options.capture) {
      child.stdout?.on('data', (chunk) => {
        stdout += chunk.toString('utf8');
      });
      child.stderr?.on('data', (chunk) => {
        stderr += chunk.toString('utf8');
      });
    }
    child.on('error', rejectRun);
    child.on('exit', (code, signal) => {
      if (signal) {
        rejectRun(
          new Error(`${command} ${args.join(' ')} killed by ${signal}\n${stderr || stdout}`)
        );
        return;
      }
      if (code !== 0) {
        rejectRun(
          new Error(
            `${command} ${args.join(' ')} exited with code ${code ?? 1}\nstdout: ${stdout}\nstderr: ${stderr}`
          )
        );
        return;
      }
      resolveRun({ stdout, stderr });
    });
  });
}

function formatLocalDate(offsetDays = 0): string {
  const target = new Date(Date.now() + offsetDays * 86_400_000);
  const yyyy = target.getFullYear();
  const mm = String(target.getMonth() + 1).padStart(2, '0');
  const dd = String(target.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

async function allocateIsolatedLocalCliHost(): Promise<{
  env: Record<string, string>;
  label: string;
}> {
  if (process.platform === 'win32') {
    const pipe = `\\\\.\\pipe\\lody-e2e-${randomUUID()}`;
    return {
      env: { LODY_E2E_LOCAL_CLI_HOST_PIPE: pipe },
      label: `pipe=${pipe}`,
    };
  }
  const port = await reserveTcpPort();
  return {
    env: { LODY_E2E_LOCAL_CLI_HOST_PORT: String(port) },
    label: `port=${port}`,
  };
}

function assertSessionHistoryWriteOk(
  res: { status: number; data: unknown },
  context: string
): void {
  const body = res.data as {
    ok?: boolean;
    responses?: Array<{ success?: boolean; error?: string; result?: unknown }>;
  };
  const inner = body?.responses?.[0];
  if (res.status !== 200 || body?.ok === false || inner?.success === false) {
    throw new Error(`${context}: ${JSON.stringify(res.data)}`);
  }
}

function computePresetHash(scenario: DemoScenario): string {
  const hash = createHash('sha256');
  hash.update('lody-demo-preset-v5\0');
  hash.update(formatLocalDate(0));
  hash.update('\0');
  if (scenario.bots?.length) hash.update('bot-bubbles-v1\0');
  hash.update(JSON.stringify(scenario));
  hash.update('\0');
  hash.update(readFileSync(MOCK_ACP_SCRIPT));
  hash.update(readFileSync(join(__dirname, 'agent-options.mjs')));
  return hash.digest('hex').slice(0, 12);
}

function createIsolatedEnv(overrides: Record<string, string>): Record<string, string> {
  const allowlist = [
    'APPDATA',
    'DBUS_SESSION_BUS_ADDRESS',
    'DISPLAY',
    'HOME',
    'LOCALAPPDATA',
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
  ];
  const env: Record<string, string> = {};
  for (const key of allowlist) {
    const val = process.env[key];
    if (val !== undefined) env[key] = val;
  }
  return { ...env, ...overrides };
}

function writeRepoFiles(rootDir: string, files: Record<string, string>): void {
  for (const [relPath, content] of Object.entries(files)) {
    const abs = join(rootDir, relPath);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
}

function git(cwd: string, args: string[]): void {
  execFileSync('git', args, {
    cwd,
    stdio: 'pipe',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Lody Demo',
      GIT_AUTHOR_EMAIL: 'demo@lody.local',
      GIT_COMMITTER_NAME: 'Lody Demo',
      GIT_COMMITTER_EMAIL: 'demo@lody.local',
    },
  });
}

function materializeFakeRepo(baseDir: string, spec: DemoRepoSpec): string {
  const repoDir = join(baseDir, spec.name);
  rmSync(repoDir, { recursive: true, force: true });
  mkdirSync(repoDir, { recursive: true });
  const branch = spec.defaultBranch ?? 'main';
  git(repoDir, ['init', '-b', branch]);
  git(repoDir, ['config', 'user.name', 'Lody Demo']);
  git(repoDir, ['config', 'user.email', 'demo@lody.local']);

  writeRepoFiles(repoDir, spec.files);
  git(repoDir, ['add', '-A']);
  git(repoDir, ['commit', '-m', `chore: initialize ${spec.name}`]);

  for (const commit of spec.commits ?? []) {
    writeRepoFiles(repoDir, commit.files);
    git(repoDir, ['add', '-A']);
    git(repoDir, ['commit', '-m', commit.message]);
  }

  if (spec.uncommittedFiles) {
    writeRepoFiles(repoDir, spec.uncommittedFiles);
  }
  return repoDir;
}

function resetGitRepoClean(repoDir: string): void {
  if (!existsSync(join(repoDir, '.git'))) return;
  try {
    git(repoDir, ['checkout', '--', '.']);
    git(repoDir, ['clean', '-fd']);
  } catch {
    // Best-effort clean for demo repeatability
  }
}

function udsJsonRequest(
  socketPath: string,
  token: string,
  method: 'GET' | 'POST',
  pathname: string,
  body?: unknown
): Promise<{ status: number; data: unknown }> {
  return new Promise((resolveReq, rejectReq) => {
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    const req = http.request(
      {
        socketPath,
        path: pathname,
        method,
        headers: {
          'x-lody-local-token': token,
          'x-lody-local-control': '1',
          ...(payload !== undefined
            ? {
                'content-type': 'application/json',
                'content-length': Buffer.byteLength(payload),
              }
            : {}),
        },
        timeout: 30_000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let data: unknown = text;
          try {
            data = text ? JSON.parse(text) : {};
          } catch {
            // Keep raw text
          }
          resolveReq({ status: res.statusCode ?? 0, data });
        });
      }
    );
    req.on('error', rejectReq);
    req.on('timeout', () => req.destroy(new Error(`UDS request ${pathname} timed out`)));
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitForDaemonReady(
  dataDir: string,
  timeoutMs = 30_000
): Promise<{
  runFile: DaemonRunFile;
  machineId: string;
  workspaceId: string;
  workspaceSlug: string;
}> {
  const runFilePath = join(dataDir, 'run', 'daemon.json');
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    if (existsSync(runFilePath)) {
      try {
        const runFile = JSON.parse(readFileSync(runFilePath, 'utf8')) as DaemonRunFile;
        const probeSocket = runFile.socketPath;
        if (probeSocket && runFile.controlSocketPath && runFile.token) {
          const healthRes = await udsJsonRequest(probeSocket, runFile.token, 'GET', '/healthz');
          if (healthRes.status === 200 && healthRes.data && typeof healthRes.data === 'object') {
            const health = healthRes.data as Record<string, unknown>;
            const machineId = typeof health.machineId === 'string' ? health.machineId : undefined;
            const catalogRaw = readFileSyncIfExists(join(dataDir, 'workspace-catalog.json'));
            if (machineId && catalogRaw) {
              const catalog = JSON.parse(catalogRaw) as {
                workspaces?: Array<{ workspaceId?: string; slug?: string; state?: string }>;
              };
              const activeWorkspace =
                catalog.workspaces?.find((w) => w.state === 'active') ?? catalog.workspaces?.[0];
              if (activeWorkspace?.workspaceId) {
                const probeAgents = await udsJsonRequest(
                  runFile.controlSocketPath,
                  runFile.token,
                  'POST',
                  '/machine-rpc',
                  {
                    workspaceId: activeWorkspace.workspaceId,
                    machineId,
                    method: 'machine/agent-config',
                    params: { action: 'list' },
                    timeoutMs: 5_000,
                  }
                );
                if (probeAgents.status === 200 && (probeAgents.data as { ok?: boolean })?.ok) {
                  return {
                    runFile,
                    machineId,
                    workspaceId: activeWorkspace.workspaceId,
                    workspaceSlug: activeWorkspace.slug ?? 'local',
                  };
                }
              }
            }
          }
        }
      } catch {
        // Retry until daemon finishes bootstrapping
      }
    }
    await sleep(200);
  }
  throw new Error(`Timed out waiting for seeding daemon in ${dataDir} to become ready`);
}

function readFileSyncIfExists(filePath: string): string | null {
  try {
    return readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}

async function stopChildGracefully(child: ChildProcess, timeoutMs = 10_000): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((resolveStop) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolveStop();
    }, timeoutMs);
    timer.unref();
    child.once('exit', () => {
      clearTimeout(timer);
      resolveStop();
    });
    child.kill('SIGTERM');
  });
}

function makeShortTempDir(prefix: string): string {
  const base = process.platform === 'win32' ? tmpdir() : '/tmp';
  return mkdtempSync(join(base, prefix));
}

async function loadFlockClass(): Promise<{
  new (): { set(key: unknown[], value: unknown): void; exportJson(): unknown };
}> {
  const pkgAnchors = [
    join(REPO_ROOT, 'packages/shared/package.json'),
    join(REPO_ROOT, 'apps/cli/package.json'),
    join(REPO_ROOT, 'apps/electron/package.json'),
  ];
  for (const anchor of pkgAnchors) {
    try {
      const req = createRequire(anchor);
      try {
        const mod = req('@loro-dev/flock') as {
          Flock: new () => { set(key: unknown[], value: unknown): void; exportJson(): unknown };
        };
        if (mod?.Flock) return mod.Flock;
      } catch {
        // Resolve transitively through loro-repo
        const loroRepoEntry = req.resolve('loro-repo');
        const flockReq = createRequire(loroRepoEntry);
        const mod = flockReq('@loro-dev/flock') as {
          Flock: new () => { set(key: unknown[], value: unknown): void; exportJson(): unknown };
        };
        if (mod?.Flock) return mod.Flock;
      }
    } catch {
      // Try next anchor
    }
  }
  const mod = (await import('@loro-dev/flock')) as {
    Flock: new () => { set(key: unknown[], value: unknown): void; exportJson(): unknown };
  };
  return mod.Flock;
}

type LoroMapLike = {
  set(key: string, value: unknown): void;
};

type LoroDocLike = {
  commit(): void;
  export(options: { mode: 'update' }): Uint8Array;
  getMap(name: string): LoroMapLike;
};

async function loadLoroDocClass(): Promise<new () => LoroDocLike> {
  const pkgAnchors = [
    join(REPO_ROOT, 'packages/shared/package.json'),
    join(REPO_ROOT, 'apps/cli/package.json'),
    join(REPO_ROOT, 'apps/electron/package.json'),
  ];
  for (const anchor of pkgAnchors) {
    try {
      const req = createRequire(anchor);
      const mod = req('loro-crdt') as { LoroDoc: new () => LoroDocLike };
      if (mod?.LoroDoc) return mod.LoroDoc;
    } catch {
      // Try next anchor
    }
  }
  const mod = (await import('loro-crdt')) as { LoroDoc: new () => LoroDocLike };
  return mod.LoroDoc;
}

type TodayHelpers = {
  getTodayDocId: (userId: string, date: string) => string;
  openTodayOutline: (doc: LoroDocLike, options?: { origin?: string }) => { dispose: () => void };
  addTodayOutlineNodes: (
    outline: { dispose: () => void },
    input: { text: string; workspaceId: string; markdown?: boolean; todo?: boolean }
  ) => unknown;
};

async function loadTodayHelpers(): Promise<TodayHelpers> {
  const sharedTodayTypes = await import(
    pathToFileURL(join(REPO_ROOT, 'packages/shared/src/today-types.ts')).href
  );
  const sharedTodayOutline = await import(
    pathToFileURL(join(REPO_ROOT, 'packages/shared/src/today-outline.ts')).href
  );
  const sharedTodayOps = await import(
    pathToFileURL(join(REPO_ROOT, 'packages/shared/src/today-outline-ops.ts')).href
  );
  return {
    getTodayDocId: sharedTodayTypes.getTodayDocId,
    openTodayOutline: sharedTodayOutline.openTodayOutline,
    addTodayOutlineNodes: sharedTodayOps.addTodayOutlineNodes,
  };
}

class LocalMetaDataPlaneWriter {
  private readonly socket: net.Socket;
  private readonly workspaceId: string;
  private readonly peerId: string;
  private buffer = '';
  private onLine: ((msg: Record<string, unknown>) => void) | null = null;

  private constructor(socket: net.Socket, workspaceId: string, peerId: string) {
    this.socket = socket;
    this.workspaceId = workspaceId;
    this.peerId = peerId;
    socket.on('data', (chunk) => {
      this.buffer += chunk.toString('utf8');
      while (true) {
        const idx = this.buffer.indexOf('\n');
        if (idx < 0) break;
        const line = this.buffer.slice(0, idx).trim();
        this.buffer = this.buffer.slice(idx + 1);
        if (!line) continue;
        try {
          const parsed = JSON.parse(line) as Record<string, unknown>;
          this.onLine?.(parsed);
        } catch {
          // Ignore malformed lines
        }
      }
    });
  }

  static async connect(
    socketPath: string,
    token: string,
    workspaceId: string
  ): Promise<LocalMetaDataPlaneWriter> {
    const socket = net.createConnection(socketPath);
    await new Promise<void>((resolveConn, rejectConn) => {
      socket.once('connect', () => resolveConn());
      socket.once('error', rejectConn);
    });
    const peerId = `demo-seeder-${randomUUID()}`;
    const writer = new LocalMetaDataPlaneWriter(socket, workspaceId, peerId);

    await writer.sendAndWait(
      { type: 'authenticate', token },
      (msg) => msg.type === 'authenticated'
    );
    await writer.sendAndWait(
      {
        type: 'join',
        protocolVersion: 7,
        requestId: randomUUID(),
        workspaceId,
        peerId,
        room: { scope: 'meta' },
      },
      (msg) => msg.type === 'joined'
    );
    return writer;
  }

  private sendAndWait(
    frame: Record<string, unknown>,
    predicate: (msg: Record<string, unknown>) => boolean,
    timeoutMs = 10_000
  ): Promise<Record<string, unknown>> {
    return new Promise((resolveWait, rejectWait) => {
      const timer = setTimeout(() => {
        this.onLine = null;
        rejectWait(new Error(`Timed out waiting for data-plane response to ${String(frame.type)}`));
      }, timeoutMs);
      this.onLine = (msg) => {
        if (predicate(msg)) {
          clearTimeout(timer);
          this.onLine = null;
          resolveWait(msg);
        } else if (msg.type === 'error') {
          clearTimeout(timer);
          this.onLine = null;
          rejectWait(new Error(`Data-plane error: ${JSON.stringify(msg)}`));
        }
      };
      this.socket.write(`${JSON.stringify(frame)}\n`);
    });
  }

  async publishSessionMeta(sessionId: string, meta: Record<string, unknown>): Promise<void> {
    await this.publishMetaBatch([{ docId: `session-${sessionId}`, meta }]);
  }

  async publishMetaBatch(
    entries: Array<{ docId: string; meta: Record<string, unknown> }>
  ): Promise<void> {
    if (entries.length === 0) return;
    const Flock = await loadFlockClass();
    const flock = new Flock();
    for (const { docId, meta } of entries) {
      flock.set(['e', docId], true);
      for (const [key, value] of Object.entries(meta)) {
        if (value !== undefined) {
          flock.set(['m', docId, key], value);
        }
      }
    }
    const bundle = flock.exportJson();
    this.socket.write(
      `${JSON.stringify({
        type: 'update',
        protocolVersion: 7,
        workspaceId: this.workspaceId,
        peerId: this.peerId,
        room: { scope: 'meta' },
        payload: { kind: 'flock-json', bundle },
      })}\n`
    );
    await sleep(150);
  }

  async publishFlockDoc(
    docId: string,
    entries: Array<{ key: unknown[]; value: unknown }>
  ): Promise<void> {
    if (entries.length === 0) return;
    await this.sendAndWait(
      {
        type: 'join',
        protocolVersion: 7,
        requestId: randomUUID(),
        workspaceId: this.workspaceId,
        peerId: this.peerId,
        room: { scope: 'flock-doc', flockDocId: docId },
      },
      (msg) => msg.type === 'joined'
    );
    const Flock = await loadFlockClass();
    const flock = new Flock();
    for (const entry of entries) {
      flock.set(entry.key, entry.value);
    }
    const bundle = flock.exportJson();
    this.socket.write(
      `${JSON.stringify({
        type: 'update',
        protocolVersion: 7,
        workspaceId: this.workspaceId,
        peerId: this.peerId,
        room: { scope: 'flock-doc', flockDocId: docId },
        payload: { kind: 'flock-json', bundle },
      })}\n`
    );
    await sleep(150);
  }

  async publishDocUpdate(docId: string, updateBytes: Uint8Array): Promise<void> {
    await this.sendAndWait(
      {
        type: 'join',
        protocolVersion: 7,
        requestId: randomUUID(),
        workspaceId: this.workspaceId,
        peerId: this.peerId,
        room: { scope: 'doc', docId },
      },
      (msg) => msg.type === 'joined'
    );
    this.socket.write(
      `${JSON.stringify({
        type: 'update',
        protocolVersion: 7,
        workspaceId: this.workspaceId,
        peerId: this.peerId,
        room: { scope: 'doc', docId },
        payload: {
          kind: 'doc-update',
          dataBase64: Buffer.from(updateBytes).toString('base64'),
        },
      })}\n`
    );
    await sleep(60);
  }

  close(): void {
    this.socket.destroy();
  }
}

async function seedPresetIntoCache(
  scenario: DemoScenario,
  hash: string,
  cacheDir: string
): Promise<PresetMeta> {
  console.log(`[demo] Seeding preset "${scenario.id}" (${hash}) into cache...`);
  rmSync(cacheDir, { recursive: true, force: true });
  const reposDir = join(cacheDir, 'repos');
  mkdirSync(reposDir, { recursive: true });

  // Seed inside a short temp path so Unix domain sockets (<dataDir>/run/*.sock)
  // always stay well under the 103-byte sun_path limit regardless of repo depth.
  const seedRoot = makeShortTempDir('ld-seed-');
  const dataDir = join(seedRoot, 'd');
  mkdirSync(dataDir, { recursive: true });

  const reposById: PresetMeta['reposById'] = {};
  for (const repo of scenario.repos) {
    const rootPath = materializeFakeRepo(reposDir, repo);
    reposById[repo.id] = { name: repo.name, rootPath };
  }

  const acpServer = await DemoAcpControlServer.start(scenario, { seedingMode: true });
  const seedAllowedRoots = [dataDir, reposDir];
  writeFileSync(join(dataDir, 'demo-acp-url.txt'), `${acpServer.url}\n`, 'utf8');
  writeFileSync(
    join(dataDir, 'demo-allowed-roots.txt'),
    `${seedAllowedRoots.join('\n')}\n`,
    'utf8'
  );

  const isolatedHost = await allocateIsolatedLocalCliHost();
  const isolatedPath =
    process.platform === 'win32'
      ? (process.env.PATH ?? '')
      : `${dirname(process.execPath)}:/usr/bin:/bin`;
  const cliEnv = createIsolatedEnv({
    PATH: isolatedPath,
    LODY_PLATFORM: 'local',
    LODY_DATA_DIR: dataDir,
    LODY_E2E: '1',
    ...isolatedHost.env,
    LODY_DISABLE_SHELL_ENV: '1',
    LODY_SCHEDULES_DISABLED: '1',
    LODY_MCP_HTTP_DISABLED: '1',
    LODY_DEMO_ACP_URL: acpServer.url,
    LODY_DEMO_ALLOWED_ROOTS: seedAllowedRoots.join(delimiter),
  });

  const daemon = spawn(
    process.execPath,
    [BUNDLED_CLI_ENTRY, 'start', '--machine-name', scenario.primaryMachineName ?? 'hannah-mbp'],
    {
      cwd: REPO_ROOT,
      env: cliEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );
  let daemonLogs = '';
  daemon.stdout?.on('data', (chunk) => {
    daemonLogs += chunk.toString('utf8');
  });
  daemon.stderr?.on('data', (chunk) => {
    daemonLogs += chunk.toString('utf8');
  });

  try {
    const { runFile, machineId, workspaceId, workspaceSlug } = await waitForDaemonReady(dataDir);
    const controlSocket = runFile.controlSocketPath!;
    const token = runFile.token!;

    // 1. Register fake repos as local projects via the daemon's local control socket
    for (const repo of scenario.repos) {
      const info = reposById[repo.id];
      const projectRes = await udsJsonRequest(controlSocket, token, 'POST', '/project-control', {
        type: 'local-project/add',
        machineId,
        // An explicit target waits for this workspace's in-flight runtime start.
        workspace: workspaceId,
        rootPath: info.rootPath,
      });
      if (projectRes.status !== 200) {
        throw new Error(
          `Failed to register repo "${repo.name}": ${JSON.stringify(projectRes.data)}`
        );
      }
      const parsed = projectRes.data as {
        ok?: boolean;
        result?: {
          localProjectId?: string;
          project?: { localProjectId?: string };
          workspaces?: Array<{ localProjectId?: string; project?: { localProjectId?: string } }>;
        };
      };
      if (parsed.ok === false) {
        throw new Error(
          `Failed to register repo "${repo.name}": ${JSON.stringify(projectRes.data)}`
        );
      }
      info.localProjectId =
        parsed.result?.localProjectId ??
        parsed.result?.project?.localProjectId ??
        parsed.result?.workspaces?.[0]?.localProjectId ??
        parsed.result?.workspaces?.[0]?.project?.localProjectId;
      console.log(`[demo:seed] Registered repo "${repo.name}"`);
    }

    // 2. Register connectable custom demo ACP agents
    for (const agent of scenario.agents) {
      const rpcRes = await udsJsonRequest(controlSocket, token, 'POST', '/machine-rpc', {
        workspaceId,
        machineId,
        method: 'machine/agent-config',
        params: {
          action: 'save',
          operationId: randomUUID(),
          expectedRevision: null,
          config: {
            id: agent.id,
            machineId,
            name: agent.name,
            description: agent.description,
            cliType: 'custom',
            agentType: `custom-${agent.id}`,
            customAcp: {
              command: process.execPath,
              args: [MOCK_ACP_SCRIPT, '--agent', agent.id],
            },
            env: {},
            prompt: '',
          },
        },
        timeoutMs: 30_000,
      });
      if (rpcRes.status !== 200 || !(rpcRes.data as { ok?: boolean })?.ok) {
        throw new Error(
          `Failed to register demo agent "${agent.id}": ${JSON.stringify(rpcRes.data)}`
        );
      }
      // The composer reads the machine catalog before the first turn. Seed
      // every agent, including those without a live session in this preset.
      const refreshed = await udsJsonRequest(controlSocket, token, 'POST', '/session-control', {
        type: 'machine/acp-capabilities-refresh',
        machineId,
        workspaceId,
        configId: agent.id,
      });
      const body = refreshed.data as {
        responses?: Array<{ type: string; success?: boolean; error?: string }>;
      };
      const refresh = body?.responses?.find(
        (r) => r.type === 'machine/acp-capabilities-refresh_response'
      );
      if (refreshed.status !== 200 || !refresh?.success) {
        throw new Error(
          `Failed to probe demo agent "${agent.name}": ${refresh?.error ?? refreshed.status}`
        );
      }
      console.log(`[demo:seed] Registered agent "${agent.name}"`);
    }

    const localIdentity = JSON.parse(
      readFileSync(join(dataDir, 'local-identity.json'), 'utf8')
    ) as { userId: string };
    const localUserId = localIdentity.userId;

    // 3. Seed historical sessions via Local Loro Data Plane + /session-control
    //    (exact same real production path Electron uses: Meta Flock + Roost accept_input_and_dispatch)
    const dataPlaneSocket = runFile.dataPlaneSocketPath;
    if (!dataPlaneSocket) {
      throw new Error('Daemon run file is missing dataPlaneSocketPath');
    }
    const metaWriter = await LocalMetaDataPlaneWriter.connect(dataPlaneSocket, token, workspaceId);
    const sessionsByKey: Record<string, string> = {};
    const botsByKey: Record<string, string> = {};
    let primaryBotId: string | undefined;

    const waitForTurnHandled = async (
      sessionId: string,
      userTurnId: string,
      timeoutMs = 30_000
    ): Promise<void> => {
      const deadline = Date.now() + timeoutMs;
      let lastEntries: Array<{ id?: string; role?: string; status?: string; userTurnId?: string }> =
        [];
      while (Date.now() < deadline) {
        const readRes = await udsJsonRequest(controlSocket, token, 'POST', '/session-control', {
          type: 'session/history-read',
          machineId,
          workspaceId,
          sessionId,
          query: { kind: 'readRange', from: 0, to: 50 },
        });
        const data = readRes.data as {
          responses?: Array<{
            type?: string;
            success?: boolean;
            result?: Array<{ id?: string; role?: string; status?: string; userTurnId?: string }>;
          }>;
        };
        const resp = data.responses?.find((r) => r.type === 'session/history-read_response');
        const rawEntries = Array.isArray(resp?.result) ? resp.result : [];
        const entries = rawEntries.map((item) => {
          const rec = item as Record<string, unknown>;
          const inner = (rec.turn ?? rec.entry ?? rec) as {
            id?: string;
            role?: string;
            status?: string;
            userTurnId?: string;
          };
          return inner;
        });
        lastEntries = entries;
        const userEntry = entries.find((e) => e.id === userTurnId);
        const assistantEntry = entries.find(
          (e) => e.role === 'assistant' && e.userTurnId === userTurnId
        );
        if (userEntry?.status === 'failed') {
          throw new Error(`Seeded turn ${userTurnId} in session ${sessionId} failed`);
        }
        if (
          userEntry?.status === 'handled' &&
          assistantEntry &&
          (assistantEntry.status === 'handled' || assistantEntry.status === undefined)
        ) {
          return;
        }
        await sleep(150);
      }
      throw new Error(
        `Timed out waiting for seeded turn ${userTurnId} in session ${sessionId} (entries=${JSON.stringify(
          lastEntries.map((e) => ({ id: e.id, role: e.role, status: e.status }))
        )})`
      );
    };

    try {
      // 3a. Seed extra built-in machines into Workspace Meta Flock
      if (scenario.extraMachines?.length) {
        await metaWriter.publishMetaBatch(
          scenario.extraMachines.map((m) => ({
            docId: `machine-${m.id}`,
            meta: {
              id: m.id,
              name: m.name,
              ownerUserId: localUserId,
              hostType: m.hostType ?? 'user',
              cliVersion: m.cliVersion ?? '0.113.1',
              os: m.os,
              sessions: [],
              raceLimits: {},
            },
          }))
        );
        console.log(
          `[demo:seed] Registered ${scenario.extraMachines.length} extra machines (${scenario.extraMachines.map((m) => m.name).join(', ')})`
        );
      }

      // 3b. Seed live interactive sessions (real ACP + git worktree + Code Collab diffs)
      const liveSessions = scenario.sessions.filter((s) => s.mode === 'live');
      const fastSessions = scenario.sessions.filter((s) => s.mode !== 'live');

      const buildSessionMetaRecord = (
        session: (typeof scenario.sessions)[number],
        sessionId: string
      ) => {
        const repoInfo = session.repoId ? reposById[session.repoId] : undefined;
        if (session.repoId && !repoInfo?.localProjectId) {
          throw new Error(
            `Session "${session.key}" references repoId "${session.repoId}" with no localProjectId`
          );
        }
        const offsetMs = (session.createdAtOffsetHours ?? 0) * 3_600_000;
        const createdMs = Date.now() - offsetMs;
        const projectRef = repoInfo?.localProjectId
          ? {
              kind: 'local' as const,
              localProjectId: repoInfo.localProjectId,
              useWorktree: true,
            }
          : undefined;
        return {
          id: sessionId,
          machineId,
          userId: localUserId,
          createdAt: new Date(createdMs).toISOString(),
          lastMessageAt: createdMs + 60_000,
          lastReadAt: createdMs + 60_000,
          title: session.title,
          titleSource: 'user',
          cliType: 'custom',
          agentType: `custom-${session.agentId}`,
          agentConfigId: session.agentId,
          historyBackend: 'roost',
          ...(session.isPinned ? { isPinned: true } : {}),
          ...(session.isArchived ? { isArchived: true } : {}),
          ...(projectRef ? { project: projectRef } : {}),
        };
      };

      for (const session of liveSessions) {
        if (session.turns.length === 0) continue;
        const sessionId = randomUUID();
        await metaWriter.publishSessionMeta(sessionId, buildSessionMetaRecord(session, sessionId));
        sessionsByKey[session.key] = sessionId;

        for (const turn of session.turns) {
          acpServer.enqueueSeedAction(
            turn.writeFiles?.length
              ? {
                  type: 'write-diff',
                  files: turn.writeFiles,
                  reply: turn.reply,
                  streamDelayMs: 0,
                }
              : { type: 'reply', text: turn.reply, streamDelayMs: 0 }
          );

          const userTurnId = randomUUID();
          const writeRes = await udsJsonRequest(controlSocket, token, 'POST', '/session-control', {
            type: 'session/history-write',
            machineId,
            workspaceId,
            sessionId,
            operation: 'accept_input_and_dispatch',
            payload: {
              entry: {
                id: userTurnId,
                role: 'user',
                timestamp: new Date().toISOString(),
                status: 'pending',
                items: [{ type: 'text', text: turn.user }],
                userId: localUserId,
                author: {
                  v: 1,
                  kind: 'human',
                  userId: localUserId,
                  name: turn.authorName ?? 'Hannah Cho',
                },
                inputOrigin: 'human',
                inputConfig: {
                  agentConfigId: session.agentId,
                  cliType: 'custom',
                  agentType: `custom-${session.agentId}`,
                },
              },
            },
          });
          assertSessionHistoryWriteOk(
            writeRes,
            `Failed to dispatch turn in session "${session.title}"`
          );
          await waitForTurnHandled(sessionId, userTurnId);
        }

        console.log(
          `[demo:seed] Seeded live session "${session.title}" (${sessionId}, ${session.turns.length} turns)`
        );
      }

      // 3c. Batch-seed fast historical sessions (Meta Flock batch + concurrent Roost appends)
      if (fastSessions.length > 0) {
        const fastMetaBatch: Array<{ docId: string; meta: Record<string, unknown> }> = [];
        const fastTargets: Array<{
          session: (typeof scenario.sessions)[number];
          sessionId: string;
          baseMs: number;
        }> = [];
        for (const session of fastSessions) {
          const sessionId = randomUUID();
          const meta = buildSessionMetaRecord(session, sessionId);
          sessionsByKey[session.key] = sessionId;
          fastMetaBatch.push({ docId: `session-${sessionId}`, meta });
          fastTargets.push({
            session,
            sessionId,
            baseMs: (meta.lastMessageAt as number) - 60_000,
          });
        }
        await metaWriter.publishMetaBatch(fastMetaBatch);

        const concurrency = 8;
        let cursor = 0;
        const worker = async () => {
          while (cursor < fastTargets.length) {
            const target = fastTargets[cursor++];
            if (!target) break;
            const { session, sessionId, baseMs } = target;
            for (let t = 0; t < session.turns.length; t += 1) {
              const turn = session.turns[t]!;
              const userTurnId = randomUUID();
              const assistantTurnId = randomUUID();
              const turnMs = baseMs + t * 20_000;

              const userAppendRes = await udsJsonRequest(
                controlSocket,
                token,
                'POST',
                '/session-control',
                {
                  type: 'session/history-write',
                  machineId,
                  workspaceId,
                  sessionId,
                  operation: 'append',
                  payload: {
                    entry: {
                      id: userTurnId,
                      role: 'user',
                      timestamp: new Date(turnMs).toISOString(),
                      status: 'handled',
                      items: [{ type: 'text', text: turn.user }],
                      userId: turn.authorId ?? localUserId,
                      author: {
                        v: 1,
                        kind: 'human',
                        userId: turn.authorId ?? localUserId,
                        name: turn.authorName ?? 'Hannah Cho',
                      },
                      inputOrigin: 'human',
                      inputConfig: {
                        agentConfigId: session.agentId,
                        cliType: 'custom',
                        agentType: `custom-${session.agentId}`,
                      },
                    },
                  },
                }
              );
              assertSessionHistoryWriteOk(
                userAppendRes,
                `Failed to append user turn ${t} in session "${session.title}"`
              );

              const assistantAppendRes = await udsJsonRequest(
                controlSocket,
                token,
                'POST',
                '/session-control',
                {
                  type: 'session/history-write',
                  machineId,
                  workspaceId,
                  sessionId,
                  operation: 'append',
                  payload: {
                    entry: {
                      id: assistantTurnId,
                      role: 'assistant',
                      userTurnId,
                      timestamp: new Date(turnMs + 4_000).toISOString(),
                      startedAt: turnMs + 500,
                      endedAt: turnMs + 4_000,
                      status: 'handled',
                      items: [{ type: 'text', text: turn.reply }],
                    },
                  },
                }
              );
              assertSessionHistoryWriteOk(
                assistantAppendRes,
                `Failed to append assistant turn ${t} in session "${session.title}"`
              );
            }
          }
        };
        await Promise.all(Array.from({ length: concurrency }, () => worker()));
        console.log(`[demo:seed] Seeded ${fastSessions.length} historical sessions into Roost`);
      }

      // 3e. Seed Bot Inbox demo data (primary Bot, unread channel, replaced bubble, inline question, Inbox cards)
      if (scenario.seedBotInbox) {
        const botInboxFlockMod = await import(
          pathToFileURL(join(REPO_ROOT, 'packages/shared/src/bot-inbox-flock.ts')).href
        );
        const workspaceFlockMod = await import(
          pathToFileURL(join(REPO_ROOT, 'packages/shared/src/workspace-flock.ts')).href
        );
        const now = Date.now();
        primaryBotId = `bot:primary:${workspaceId}:${localUserId}`;
        const botSessionId = randomUUID();
        const channelSessionId = randomUUID();
        const childSessionId = randomUUID();
        const primaryRepo = scenario.repos[0] ? reposById[scenario.repos[0].id] : undefined;
        const primaryAgentId = scenario.agents[0]?.id ?? 'e2e-bot';

        sessionsByKey['bot-main'] = botSessionId;
        sessionsByKey['bot-channel'] = channelSessionId;
        sessionsByKey['bot-child'] = childSessionId;

        await metaWriter.publishFlockDoc(workspaceFlockMod.getWorkspaceFlockDocId(workspaceId), [
          {
            key: ['bot', primaryBotId],
            value: {
              v: 1,
              id: primaryBotId,
              kind: 'primary',
              ownerUserId: localUserId,
              visibility: 'private',
              name: 'Lody',
              description: 'Release coordinator for checkout-service',
              activeSessionId: botSessionId,
              machineId,
              agentConfigId: primaryAgentId,
              createdAt: now - 7 * 86_400_000,
              updatedAt: now - 60_000,
              revision: 1,
            },
          },
        ]);

        await metaWriter.publishMetaBatch([
          {
            docId: `session-${botSessionId}`,
            meta: {
              id: botSessionId,
              machineId,
              userId: localUserId,
              createdAt: new Date(now - 2 * 3_600_000).toISOString(),
              lastMessageAt: now - 60_000,
              lastReadAt: now - 60_000,
              title: 'Lody',
              titleSource: 'user',
              cliType: 'custom',
              agentType: `custom-${primaryAgentId}`,
              agentConfigId: primaryAgentId,
              historyBackend: 'roost',
              bot: {
                version: 1,
                botId: primaryBotId,
                turnState: 'blocked',
                userActionRequired: 'Pick rollout target',
              },
            },
          },
          {
            docId: `session-${channelSessionId}`,
            meta: {
              id: channelSessionId,
              machineId,
              userId: localUserId,
              createdAt: new Date(now - 4 * 3_600_000).toISOString(),
              lastMessageAt: now - 3 * 60_000,
              lastReadAt: now - 45 * 60_000,
              title: 'Feishu · #payments-release',
              titleSource: 'user',
              cliType: 'custom',
              agentType: `custom-${primaryAgentId}`,
              agentConfigId: primaryAgentId,
              historyBackend: 'roost',
              bot: {
                version: 1,
                botId: primaryBotId,
                contextKind: 'channel',
                contextKey: 'feishu:payments',
              },
            },
          },
          {
            docId: `session-${childSessionId}`,
            meta: {
              id: childSessionId,
              machineId,
              userId: localUserId,
              parentSessionId: botSessionId,
              openedByBotId: primaryBotId,
              createdAt: new Date(now - 45 * 60_000).toISOString(),
              lastMessageAt: now - 12 * 60_000,
              lastReadAt: now - 12 * 60_000,
              title: 'Canary rollout guardrails',
              titleSource: 'user',
              cliType: 'custom',
              agentType: `custom-${primaryAgentId}`,
              agentConfigId: primaryAgentId,
              historyBackend: 'roost',
              ...(primaryRepo?.localProjectId
                ? {
                    project: {
                      kind: 'local',
                      localProjectId: primaryRepo.localProjectId,
                      useWorktree: true,
                    },
                  }
                : {}),
            },
          },
        ]);

        const botUserTurnId = randomUUID();
        const botAssistantTurnId = randomUUID();
        const demoQuestionId = 'q-demo-1';
        const demoQuestionBody = 'Two quick defaults before I schedule the deploy:';
        const demoQuestionItems = [
          {
            id: 'rollback-mode',
            header: 'Rollback',
            question: 'If error rate exceeds 0.5%, should I auto-rollback immediately?',
            multiSelect: false,
            options: [
              { label: 'Auto-rollback', description: 'Revert traffic within 60s and page on-call' },
              { label: 'Pause and ping', description: 'Freeze ramp at 10% and wait for you' },
            ],
          },
          {
            id: 'notify-channels',
            header: 'Notify',
            question: 'Where should I post the rollout summary?',
            multiSelect: true,
            optional: true,
            options: [
              { label: '#payments-release', description: 'Feishu release channel' },
              { label: 'PR #482 comment', description: 'Attach p99 delta snapshot' },
            ],
          },
        ];
        const demoQuestionAttachments = [
          {
            label: 'Staging metrics',
            ref: 'https://github.com/acme/checkout-service/pull/482',
            kind: 'link',
          },
          { label: 'latency-p99.png', ref: 'image:latency-p99.png', kind: 'image' },
        ];
        const appendHistory = async (sessionId: string, entry: Record<string, unknown>) => {
          const res = await udsJsonRequest(controlSocket, token, 'POST', '/session-control', {
            type: 'session/history-write',
            machineId,
            workspaceId,
            sessionId,
            operation: 'append',
            payload: { entry },
          });
          assertSessionHistoryWriteOk(res, `Failed to append bot demo entry in ${sessionId}`);
        };

        await appendHistory(botSessionId, {
          id: botUserTurnId,
          role: 'user',
          timestamp: new Date(now - 10 * 60_000).toISOString(),
          status: 'handled',
          items: [
            {
              type: 'text',
              text: 'Ship the checkout retry guardrails to production once the smoke suite is green.',
            },
          ],
          userId: localUserId,
          author: { v: 1, kind: 'human', userId: localUserId, name: 'Hannah Cho' },
          inputOrigin: 'human',
          inputConfig: {
            agentConfigId: primaryAgentId,
            cliType: 'custom',
            agentType: `custom-${primaryAgentId}`,
          },
        });

        await appendHistory(botSessionId, {
          id: botAssistantTurnId,
          role: 'assistant',
          userTurnId: botUserTurnId,
          timestamp: new Date(now - 9 * 60_000).toISOString(),
          startedAt: now - 9 * 60_000 - 2_000,
          endedAt: now - 9 * 60_000,
          status: 'handled',
          items: [
            {
              type: 'bot_message',
              id: 'msg-progress-old',
              body: 'Running smoke tests on staging… (1/3 passed) — THIS SHOULD BE HIDDEN BY REPLACES.',
              createdAt: now - 9 * 60_000 - 1_500,
            },
            {
              type: 'bot_message',
              id: 'msg-progress-new',
              body: 'Smoke suite is green (24/24 passed). Before I touch production, I need your call on the rollout strategy.',
              replaces: ['msg-progress-old'],
              inboxCardId: 'card-decision-rollout',
              createdAt: now - 9 * 60_000,
            },
            {
              type: 'bot_question',
              id: demoQuestionId,
              body: demoQuestionBody,
              questions: demoQuestionItems,
              attachments: demoQuestionAttachments,
              createdAt: now - 8 * 60_000,
            },
          ],
        });

        const LoroDoc = await loadLoroDocClass();
        const questionDoc = new LoroDoc();
        const questionMap = questionDoc.getMap('botQuestion');
        for (const [key, value] of Object.entries({
          v: 1,
          id: demoQuestionId,
          sessionId: botSessionId,
          status: 'open',
          questions: demoQuestionItems,
          attachments: demoQuestionAttachments,
          createdAt: now - 8 * 60_000,
          updatedAt: now - 8 * 60_000,
        })) {
          questionMap.set(key, value);
        }
        questionDoc.commit();
        await metaWriter.publishDocUpdate(
          `session-${botSessionId}`,
          questionDoc.export({ mode: 'update' })
        );

        await appendHistory(channelSessionId, {
          id: randomUUID(),
          role: 'assistant',
          timestamp: new Date(now - 3 * 60_000).toISOString(),
          status: 'handled',
          items: [
            {
              type: 'bot_message',
              id: 'msg-channel-1',
              body: 'Release freeze lifts at 14:00 UTC. PR #482 is queued once you approve.',
              createdAt: now - 3 * 60_000,
            },
          ],
        });

        const inboxDocId = botInboxFlockMod.getBotInboxFlockDocId(workspaceId, localUserId);
        const makeCard = (card: Record<string, unknown>) => ({
          key: ['card', String(card.id)],
          value: {
            v: 1,
            forUserId: localUserId,
            botId: primaryBotId,
            sourceSessionId: botSessionId,
            engagementSource: 'auto',
            engagedAt: now - 5 * 60_000,
            createdAt: now - 8 * 60_000,
            updatedAt: now - 2 * 60_000,
            ...card,
          },
        });

        await metaWriter.publishFlockDoc(inboxDocId, [
          makeCard({
            id: 'card-decision-rollout',
            kind: 'decision',
            status: 'active',
            priority: 30,
            isBlocking: true,
            urgency: 'blocking',
            effort: 'short',
            title: 'Rollout target for checkout retries',
            summary: 'Smoke suite passed (24/24). Pick canary percentage before promoting to prod.',
            details:
              'Staging held steady at 0.02% error rate across 30 minutes of replay traffic. PR #482 caps exponential backoff at 8s.',
            options: [
              {
                id: 'canary-10',
                label: 'Canary 10%',
                description: 'Monitor p99 latency for 15 minutes before ramping.',
                recommended: true,
              },
              {
                id: 'full-rollout',
                label: 'Roll out 100%',
                description: 'Promote everywhere immediately.',
              },
              {
                id: 'hold',
                label: 'Hold for tomorrow',
                description: 'Wait until morning standup.',
              },
            ],
            subject: {
              kind: 'pr',
              url: 'https://github.com/acme/checkout-service/pull/482',
              approvalLabel: 'PR #482 · Retry backoff',
              headSha: 'a1b2c3d4e5f6',
              base: 'main',
            },
            tickets: ['PAY-412'],
            connections: ['GitHub', 'Feishu'],
            attachments: [
              {
                label: 'PR #482 diff',
                ref: 'https://github.com/acme/checkout-service/pull/482',
                kind: 'link',
              },
              { label: 'staging-p99.png', ref: 'image:staging-p99.png', kind: 'image' },
            ],
          }),
          makeCard({
            id: 'card-permission',
            kind: 'permission',
            status: 'active',
            priority: 40,
            isBlocking: true,
            urgency: 'blocking',
            sourceSessionId: childSessionId,
            subjectRef: `interaction:${childSessionId}:perm-1`,
            title: 'Approve command: pnpm test:smoke',
            summary: 'Canary rollout guardrails wants to run staging smoke checks.',
          }),
          makeCard({
            id: 'card-pr-gate',
            kind: 'pr_gate',
            status: 'active',
            priority: 20,
            isBlocking: false,
            urgency: 'important',
            effort: 'deep',
            sourceSessionId: childSessionId,
            subjectRef: `pr:${childSessionId}:https://github.com/acme/checkout-service/pull/482`,
            title: 'Review & approve PR #482',
            summary: 'CI green on head a1b2c3d4. Waiting on reviewer sign-off.',
            details:
              'Folded follow-up: default rollout plan is **Canary 10%** for 15 minutes before ramping to 100%.',
            subject: {
              kind: 'pr',
              url: 'https://github.com/acme/checkout-service/pull/482',
              approvalLabel: 'Approve PR #482',
              headSha: 'a1b2c3d4e5f6',
              base: 'main',
              actions: ['approve_pr', 'merge'],
              lineCount: 412,
            },
          }),
          makeCard({
            id: 'card-secret',
            kind: 'secret',
            status: 'active',
            priority: 15,
            isBlocking: false,
            urgency: 'important',
            subjectRef: 'secret:github-token',
            title: 'Reconnect GitHub token',
            summary: 'Required for posting canary latency snapshots back to PR #482.',
          }),
          makeCard({
            id: 'card-snoozed-docs',
            kind: 'fyi',
            status: 'snoozed',
            priority: 5,
            isBlocking: false,
            urgency: 'important',
            snoozeUntil: now + 3 * 3_600_000,
            title: 'Update retry runbook after deploy',
            summary: 'Snoozed until post-rollout metrics settle.',
          }),
          makeCard({
            id: 'card-on-hold',
            kind: 'fyi',
            status: 'snoozed',
            priority: 0,
            isBlocking: false,
            urgency: 'low',
            automaticallyHeld: true,
            title: 'Weekly error-budget digest',
            summary: 'Automatically held while rollout decision is active.',
          }),
        ]);
        console.log(`[demo:seed] Seeded Bot Inbox scenario (botId=${primaryBotId})`);
      }

      // 3d. Seed Today daily notes (last 7 days) via LoroDoc + Data Plane
      if (scenario.today?.length) {
        const LoroDoc = await loadLoroDocClass();
        const { getTodayDocId, openTodayOutline, addTodayOutlineNodes } = await loadTodayHelpers();
        const todayMetaBatch: Array<{ docId: string; meta: Record<string, unknown> }> = [];
        for (const entry of scenario.today) {
          const date = formatLocalDate(entry.dateOffsetDays ?? 0);
          const docId = getTodayDocId(localUserId, date);
          const doc = new LoroDoc();
          const outline = openTodayOutline(doc, { origin: 'demo:seed' });
          try {
            if (entry.markdown?.trim()) {
              addTodayOutlineNodes(outline, {
                text: entry.markdown.trim(),
                workspaceId,
                markdown: true,
              });
            }
            for (const item of entry.items ?? []) {
              addTodayOutlineNodes(outline, {
                text: item,
                workspaceId,
                todo: true,
              });
            }
          } finally {
            outline.dispose();
          }
          doc.commit();
          const updateBytes = doc.export({ mode: 'update' });
          await metaWriter.publishDocUpdate(docId, updateBytes);
          todayMetaBatch.push({
            docId,
            meta: { userId: localUserId, date },
          });
        }
        await metaWriter.publishMetaBatch(todayMetaBatch);
        console.log(`[demo:seed] Seeded ${scenario.today.length} days of Today daily notes`);
      }

      // 3e. Seed Bots (Workspace Flock + Bot State Flock + Bot active & hosted child sessions)
      if (scenario.bots?.length) {
        const botFlockMod = (await import(
          pathToFileURL(join(REPO_ROOT, 'packages/shared/src/bot-flock.ts')).href
        )) as { getBotStateFlockDocId: (workspaceId: string, botId: string) => string };
        const workspaceBotRows: Array<{ key: unknown[]; value: unknown }> = [];
        const botMetaBatch: Array<{ docId: string; meta: Record<string, unknown> }> = [];
        const botTurnJobs: Array<{
          isBotChat: boolean;
          sessionId: string;
          title: string;
          agentId: string;
          baseMs: number;
          turns: NonNullable<(typeof scenario.bots)[number]['turns']>;
        }> = [];
        const nowMs = Date.now();

        for (let bIdx = 0; bIdx < scenario.bots.length; bIdx += 1) {
          const botSpec = scenario.bots[bIdx]!;
          const ownerUserId = botSpec.ownerUserId?.trim() || localUserId;
          const visibility =
            botSpec.visibility ?? (botSpec.kind === 'specialist' ? 'private' : 'workspace');
          const botId =
            botSpec.kind === 'primary'
              ? `bot:primary:${workspaceId}:${ownerUserId}`
              : `bot:specialist:${ownerUserId}:${botSpec.key}`;
          const activeSessionId = randomUUID();
          const createdMs = nowMs - (bIdx + 1) * 3_600_000;
          botsByKey[botSpec.key] = botId;
          sessionsByKey[`bot:${botSpec.key}`] = activeSessionId;

          workspaceBotRows.push({
            key: ['bot', botId],
            value: {
              v: 1,
              id: botId,
              kind: botSpec.kind,
              ownerUserId,
              visibility,
              name: botSpec.name,
              ...(botSpec.description ? { description: botSpec.description } : {}),
              activeSessionId,
              machineId,
              agentConfigId: botSpec.agentId,
              createdAt: createdMs,
              updatedAt: createdMs,
              revision: 1,
            },
          });

          botMetaBatch.push({
            docId: `session-${activeSessionId}`,
            meta: {
              id: activeSessionId,
              machineId,
              userId: ownerUserId,
              createdAt: new Date(createdMs).toISOString(),
              lastMessageAt: createdMs + 60_000,
              lastReadAt: createdMs + 60_000,
              title: botSpec.name,
              titleSource: 'user',
              cliType: 'custom',
              agentType: `custom-${botSpec.agentId}`,
              agentConfigId: botSpec.agentId,
              historyBackend: 'roost',
              bot: { version: 1, botId },
            },
          });

          if (botSpec.turns?.length) {
            botTurnJobs.push({
              isBotChat: true,
              sessionId: activeSessionId,
              title: botSpec.name,
              agentId: botSpec.agentId,
              baseMs: createdMs,
              turns: botSpec.turns,
            });
          }

          const workItemRows: Array<{ key: unknown[]; value: unknown }> = [];
          for (let wiIdx = 0; wiIdx < (botSpec.workItems?.length ?? 0); wiIdx += 1) {
            const wi = botSpec.workItems![wiIdx]!;
            const wiUpdatedMs = nowMs - (wi.updatedMinutesAgo ?? (wiIdx + 1) * 30) * 60_000;
            workItemRows.push({
              key: ['workItem', wi.id],
              value: {
                id: wi.id,
                title: wi.title,
                stage: wi.stage,
                origin: 'chat',
                ...(wi.summary ? { summary: wi.summary } : {}),
                ...(wi.progressNote ? { progressNote: wi.progressNote } : {}),
                ...(wi.pendingAction ? { pendingAction: wi.pendingAction } : {}),
                createdAt: wiUpdatedMs - 30_000,
                updatedAt: wiUpdatedMs,
              },
            });

            for (const child of wi.childSessions ?? []) {
              const childSessionId = randomUUID();
              const childAgentId = child.agentId ?? botSpec.agentId;
              const childRepo = child.repoId ? reposById[child.repoId] : undefined;
              const childCreatedMs = nowMs - (child.createdAtOffsetHours ?? 0.5) * 3_600_000;
              sessionsByKey[child.key] = childSessionId;
              botMetaBatch.push({
                docId: `session-${childSessionId}`,
                meta: {
                  id: childSessionId,
                  machineId,
                  userId: ownerUserId,
                  createdAt: new Date(childCreatedMs).toISOString(),
                  lastMessageAt: childCreatedMs + 60_000,
                  lastReadAt: childCreatedMs + 60_000,
                  title: child.title,
                  titleSource: 'user',
                  cliType: 'custom',
                  agentType: `custom-${childAgentId}`,
                  agentConfigId: childAgentId,
                  historyBackend: 'roost',
                  openedBySessionId: activeSessionId,
                  openedByBotId: botId,
                  workItemId: wi.id,
                  ...(childRepo?.localProjectId
                    ? {
                        project: {
                          kind: 'local' as const,
                          localProjectId: childRepo.localProjectId,
                          useWorktree: true,
                        },
                      }
                    : {}),
                },
              });
              if (child.turns.length > 0) {
                botTurnJobs.push({
                  isBotChat: false,
                  sessionId: childSessionId,
                  title: child.title,
                  agentId: childAgentId,
                  baseMs: childCreatedMs,
                  turns: child.turns,
                });
              }
            }
          }

          if (workItemRows.length > 0) {
            await metaWriter.publishFlockDoc(
              botFlockMod.getBotStateFlockDocId(workspaceId, botId),
              workItemRows
            );
          }
        }

        await metaWriter.publishMetaBatch(botMetaBatch);
        await metaWriter.publishFlockDoc(`${workspaceId}:wf:workspace`, workspaceBotRows);

        for (const job of botTurnJobs) {
          for (let t = 0; t < job.turns.length; t += 1) {
            const turn = job.turns[t]!;
            const userTurnId = randomUUID();
            const assistantTurnId = randomUUID();
            const turnMs = job.baseMs + t * 20_000;
            const userAppendRes = await udsJsonRequest(
              controlSocket,
              token,
              'POST',
              '/session-control',
              {
                type: 'session/history-write',
                machineId,
                workspaceId,
                sessionId: job.sessionId,
                operation: 'append',
                payload: {
                  entry: {
                    id: userTurnId,
                    role: 'user',
                    timestamp: new Date(turnMs).toISOString(),
                    status: 'handled',
                    items: [{ type: 'text', text: turn.user }],
                    userId: turn.authorId ?? localUserId,
                    author: {
                      v: 1,
                      kind: 'human',
                      userId: turn.authorId ?? localUserId,
                      name: turn.authorName ?? 'Hannah Cho',
                    },
                    inputOrigin: 'human',
                    inputConfig: {
                      agentConfigId: job.agentId,
                      cliType: 'custom',
                      agentType: `custom-${job.agentId}`,
                    },
                  },
                },
              }
            );
            assertSessionHistoryWriteOk(
              userAppendRes,
              `Failed to append Bot user turn ${t} in "${job.title}"`
            );
            const assistantAppendRes = await udsJsonRequest(
              controlSocket,
              token,
              'POST',
              '/session-control',
              {
                type: 'session/history-write',
                machineId,
                workspaceId,
                sessionId: job.sessionId,
                operation: 'append',
                payload: {
                  entry: {
                    id: assistantTurnId,
                    role: 'assistant',
                    userTurnId,
                    timestamp: new Date(turnMs + 4_000).toISOString(),
                    startedAt: turnMs + 500,
                    endedAt: turnMs + 4_000,
                    status: 'handled',
                    items: job.isBotChat
                      ? [{ type: 'bot_message', id: randomUUID(), body: turn.reply }]
                      : [{ type: 'text', text: turn.reply }],
                  },
                },
              }
            );
            assertSessionHistoryWriteOk(
              assistantAppendRes,
              `Failed to append Bot assistant turn ${t} in "${job.title}"`
            );
          }
        }
        console.log(`[demo:seed] Seeded ${scenario.bots.length} Bots into Workspace Flock`);
      }
    } finally {
      metaWriter.close();
    }

    // 4. Seed Schedules via /schedule-control (best-effort with explicit warning on failure)
    const scheduleTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    for (const schedule of scenario.schedules ?? []) {
      const repoInfo = schedule.repoId ? reposById[schedule.repoId] : undefined;
      try {
        const res = await udsJsonRequest(controlSocket, token, 'POST', '/schedule-control', {
          machineId,
          workspaceId,
          command: {
            action: 'create',
            scheduleId: randomUUID(),
            requestId: randomUUID(),
            draft: {
              title: schedule.name,
              machineId,
              trigger: {
                kind: 'cron',
                expression: schedule.cron,
                timeZone: scheduleTimeZone,
              },
              misfirePolicy: { kind: 'skip' },
              overlapPolicy: 'skip',
              agent: {
                agentConfigId: schedule.agentId ?? scenario.agents[0]?.id,
              },
              ...(repoInfo?.localProjectId
                ? {
                    project: {
                      kind: 'local',
                      localProjectId: repoInfo.localProjectId,
                      useWorktree: true,
                    },
                  }
                : {}),
              destination: { kind: 'new_session' },
              retryPolicy: {
                dispatchMaxAttempts: 3,
                dispatchMaxAgeMs: 60 * 60 * 1000,
              },
              prompt: schedule.prompt,
            },
          },
        });
        if (res.status === 200 && (res.data as { ok?: boolean })?.ok !== false) {
          console.log(`[demo:seed] Seeded schedule "${schedule.name}"`);
        } else {
          console.warn(
            `[demo:seed] Failed to seed schedule "${schedule.name}" (status=${res.status}): ${JSON.stringify(res.data)}`
          );
        }
      } catch (error) {
        console.warn(
          `[demo:seed] Failed to seed schedule "${schedule.name}": ${error instanceof Error ? error.message : String(error)}`
        );
      }
    }

    const meta: PresetMeta = {
      version: 1,
      scenarioId: scenario.id,
      hash,
      workspaceId,
      workspaceSlug,
      machineId,
      ...(primaryBotId ? { primaryBotId } : {}),
      sessionsByKey,
      ...(Object.keys(botsByKey).length > 0 ? { botsByKey } : {}),
      reposById,
    };

    // Cleanly stop the seeding daemon before copying into the cache dir
    await stopChildGracefully(daemon);
    rmSync(join(dataDir, 'run'), { recursive: true, force: true });
    rmSync(join(dataDir, 'locks'), { recursive: true, force: true });
    cpSync(dataDir, join(cacheDir, 'lody-data'), { recursive: true });
    writeFileSync(join(cacheDir, 'preset-meta.json'), `${JSON.stringify(meta, null, 2)}\n`, 'utf8');
    console.log(`[demo] Preset "${scenario.id}" cached at ${cacheDir}`);
    return meta;
  } catch (error) {
    await stopChildGracefully(daemon);
    rmSync(cacheDir, { recursive: true, force: true });
    if (daemonLogs.trim()) {
      console.error('[demo:seed] Daemon logs:\n', daemonLogs.slice(-3000));
    }
    throw error;
  } finally {
    rmSync(seedRoot, { recursive: true, force: true });
    await acpServer.close();
  }
}

function resolveTargetRoute(
  requestedRoute: string | undefined,
  scenario: DemoScenario,
  meta: PresetMeta
): string {
  const raw = requestedRoute ?? scenario.initialPath ?? '/';
  if (raw.startsWith('bot:')) {
    const key = raw.slice('bot:'.length);
    const botId = meta.botsByKey?.[key] ?? (key === 'primary' ? meta.primaryBotId : undefined);
    if (botId) {
      return `/${meta.workspaceSlug}/bots/${encodeURIComponent(botId)}`;
    }
    return `/${meta.workspaceSlug}/chat`;
  }
  if (raw.startsWith('session:')) {
    const key = raw.slice('session:'.length);
    const sessionId = meta.sessionsByKey[key];
    if (sessionId) {
      return `/${meta.workspaceSlug}/sessions/${sessionId}`;
    }
    return `/${meta.workspaceSlug}/sessions`;
  }
  return raw.startsWith('/') ? raw : `/${raw}`;
}

async function startRendererDevServer(): Promise<{
  url: string;
  stop: () => Promise<void>;
}> {
  const electronViteEntry = join(
    ELECTRON_DIR,
    'node_modules',
    'electron-vite',
    'bin',
    'electron-vite.js'
  );
  const child = spawn(
    process.execPath,
    [electronViteEntry, 'dev', '--rendererOnly', '--mode', 'oss'],
    {
      cwd: ELECTRON_DIR,
      env: { ...process.env, VITE_LODY_PLATFORM: 'local' },
      // Keep stdin open: Vite / electron-vite exits when stdin hits immediate EOF.
      stdio: ['pipe', 'pipe', 'pipe'],
    }
  );

  const url = await new Promise<string>((resolveUrl, rejectUrl) => {
    const timeout = setTimeout(() => {
      rejectUrl(new Error('Timed out waiting for Vite renderer dev server to start'));
    }, 60_000);
    timeout.unref();
    let combined = '';
    const onData = (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      combined += text;
      const clean = text.replace(/\x1B\[[0-9;]*m/g, '');
      const match = clean.match(/Local:\s+(https?:\/\/[^\s]+)/);
      if (match?.[1]) {
        clearTimeout(timeout);
        resolveUrl(match[1].replace(/\/$/, ''));
      }
    };
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);
    child.once('error', (err) => {
      clearTimeout(timeout);
      rejectUrl(err);
    });
    child.once('exit', (code) => {
      clearTimeout(timeout);
      rejectUrl(
        new Error(
          `Vite renderer dev server exited early (code=${code ?? 'null'}):\n${combined.slice(-2000)}`
        )
      );
    });
  });

  console.log(`[demo] Vite HMR renderer dev server ready at ${url}`);
  return {
    url,
    stop: () => stopChildGracefully(child),
  };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
    return;
  }

  const scenario = resolveDemoScenario(args.scenario);
  const startedAt = Date.now();
  let rendererDevServer: { url: string; stop: () => Promise<void> } | undefined;

  if (args.dev && !args.seedOnly) {
    rendererDevServer = await startRendererDevServer();
  }

  // 1. Incremental cached build of Electron + bundled CLI
  if (!args.skipBuild) {
    await runCommandAsync(process.execPath, [join(ELECTRON_DIR, 'scripts', 'build-e2e-fast.mjs')], {
      cwd: ELECTRON_DIR,
      env: {
        ...process.env,
        VITE_LODY_PLATFORM: 'local',
        ...(rendererDevServer ? { LODY_E2E_RENDERER_URL: rendererDevServer.url } : {}),
      },
    });
  }
  if (!existsSync(MAIN_ENTRY) || !existsSync(BUNDLED_CLI_ENTRY)) {
    throw new Error(
      `Missing Electron/CLI build outputs (${MAIN_ENTRY}). Run without --skip-build first.`
    );
  }

  // 2. Warm or reuse content-hashed preset cache
  const hash = computePresetHash(scenario);
  const cacheDir = join(CACHE_ROOT, `${scenario.id}-${hash}`);
  const metaPath = join(cacheDir, 'preset-meta.json');
  let meta: PresetMeta;
  if (!args.rebuildPreset && existsSync(metaPath)) {
    meta = JSON.parse(readFileSync(metaPath, 'utf8')) as PresetMeta;
    console.log(`[demo] Reusing cached preset "${scenario.id}" (${hash})`);
  } else {
    meta = await seedPresetIntoCache(scenario, hash, cacheDir);
  }

  if (args.seedOnly) {
    console.log(
      `[demo] Preset ready in ${((Date.now() - startedAt) / 1000).toFixed(2)}s (--seed-only).`
    );
    return;
  }

  // 3. Reset cached fake repos to clean HEAD & clone preset data into ephemeral runtime dir
  for (const repoInfo of Object.values(meta.reposById)) {
    resetGitRepoClean(repoInfo.rootPath);
  }

  const shortId = randomBytes(3).toString('hex');
  const runtimeRoot = makeShortTempDir(`ld-${shortId}-`);
  const runtimeDataDir = join(runtimeRoot, 'd');
  const runtimeUserDataDir = join(runtimeRoot, 'u');
  let acpServer: DemoAcpControlServer | undefined;
  let cleanedUp = false;

  const cleanup = async () => {
    if (cleanedUp) return;
    cleanedUp = true;
    await acpServer?.close().catch(() => undefined);
    await rendererDevServer?.stop().catch(() => undefined);
    if (!args.keepTemp) {
      rmSync(runtimeRoot, { recursive: true, force: true });
    } else {
      console.log(`[demo] Kept temp directory: ${runtimeRoot}`);
    }
  };

  try {
    mkdirSync(runtimeUserDataDir, { recursive: true });
    cpSync(join(cacheDir, 'lody-data'), runtimeDataDir, { recursive: true });

    // 4. Start live deterministic ACP control server
    acpServer = await DemoAcpControlServer.start(scenario, { seedingMode: false });
    const runtimeAllowedRoots = [runtimeDataDir, join(cacheDir, 'repos')];
    writeFileSync(join(runtimeDataDir, 'demo-acp-url.txt'), `${acpServer.url}\n`, 'utf8');
    writeFileSync(
      join(runtimeDataDir, 'demo-allowed-roots.txt'),
      `${runtimeAllowedRoots.join('\n')}\n`,
      'utf8'
    );

    const isolatedHost = await allocateIsolatedLocalCliHost();
    const initialPath = resolveTargetRoute(args.route, scenario, meta);
    const electronExe = resolveElectronExecutable();

    const electronEnv = createIsolatedEnv({
      LODY_PLATFORM: 'local',
      LODY_DATA_DIR: runtimeDataDir,
      LODY_ELECTRON_USER_DATA_DIR: runtimeUserDataDir,
      LODY_E2E: '1',
      LODY_E2E_SHOW_WINDOW: process.env.LODY_E2E_SHOW_WINDOW ?? '1',
      ...isolatedHost.env,
      LODY_ELECTRON_PLAINTEXT_AUTH_STORAGE: '1',
      LODY_ELECTRON_DISABLE_SHELL_ENV: '1',
      LODY_DISABLE_SHELL_ENV: '1',
      LODY_SCHEDULES_DISABLED: '1',
      LODY_DEMO_ACP_URL: acpServer.url,
      LODY_DEMO_ALLOWED_ROOTS: runtimeAllowedRoots.join(delimiter),
      LODY_ELECTRON_INITIAL_PATH: initialPath,
      ...(scenario.enableBotMode ? { LODY_DEMO_ENABLE_BOT_MODE: '1' } : {}),
      ...(rendererDevServer ? { ELECTRON_RENDERER_URL: rendererDevServer.url } : {}),
      ...(args.onboarding || scenario.skipOnboarding === false
        ? { LODY_ELECTRON_FORCE_ONBOARDING: '1' }
        : {}),
    });

    const electronArgs = [
      MAIN_ENTRY,
      `--user-data-dir=${runtimeUserDataDir}`,
      ...(args.cdpPort ? [`--remote-debugging-port=${args.cdpPort}`] : []),
      ...(process.platform === 'darwin' ? ['--use-mock-keychain'] : []),
    ];

    const quitHint =
      process.platform === 'darwin'
        ? 'Press Cmd+Q in the app or Ctrl+C here to exit.'
        : 'Press Ctrl+C here or quit the app from the tray/menu to exit.';

    console.log(
      `[demo] Launching "${scenario.name}" -> ${initialPath} (${isolatedHost.label}, ready in ${((Date.now() - startedAt) / 1000).toFixed(2)}s)`
    );
    console.log(
      `[demo] Connectable agents: ${scenario.agents.map((a) => a.name).join(', ')} | ${quitHint}`
    );

    const electronChild = spawn(electronExe, electronArgs, {
      cwd: ELECTRON_DIR,
      env: electronEnv,
      stdio: 'inherit',
    });

    const onSignal = () => {
      electronChild.kill('SIGTERM');
    };
    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);

    try {
      await new Promise<void>((resolveExit, rejectExit) => {
        electronChild.once('error', rejectExit);
        electronChild.once('exit', () => resolveExit());
      });
    } finally {
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
    }
  } finally {
    await cleanup();
  }
}

await main().catch((error) => {
  console.error('[demo] Failed:', error instanceof Error ? error.message : String(error));
  process.exit(1);
});
