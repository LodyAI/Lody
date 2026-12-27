import assert from 'node:assert/strict';
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { access, readFile, readdir, rm } from 'node:fs/promises';
import { request } from 'node:http';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const artifactRoot = join(repoRoot, '.artifacts/e2ee-e2e');
const proxyKeys = /^(?:http_proxy|https_proxy|all_proxy|no_proxy|node_use_env_proxy)$/i;

export function isolatedEnvironment(
  homeDir: string,
  dataDir: string,
  extra: NodeJS.ProcessEnv = {}
): Record<string, string> {
  const inherited =
    /^(?:path|pnpm_home|systemroot|windir|comspec|pathext|tmpdir|temp|tmp|lang|lc_all|term|display|xauthority|wayland_display|xdg_runtime_dir|ci|no_color|force_color|lody_acp_dist_dir|lody_cli_dist_dir)$/i;
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => inherited.test(key))
  );
  Object.assign(env, extra);
  const entries = Object.entries(env).filter(
    (entry): entry is [string, string] => entry[1] !== undefined && !proxyKeys.test(entry[0])
  );
  return {
    ...Object.fromEntries(entries),
    HOME: homeDir,
    USERPROFILE: homeDir,
    XDG_CACHE_HOME: join(homeDir, '.cache'),
    XDG_CONFIG_HOME: join(homeDir, '.config'),
    XDG_DATA_HOME: join(homeDir, '.local/share'),
    XDG_STATE_HOME: join(homeDir, '.local/state'),
    LODY_DATA_DIR: dataDir,
    LODY_PLATFORM: 'cloud',
    LODY_E2E: '1',
  };
}

export async function allocateE2eeHostEndpoint() {
  if (process.platform === 'win32') {
    const pipe = String.raw`\\.\pipe\lody-e2e-${randomUUID()}`;
    return { LODY_E2E_LOCAL_CLI_HOST_PIPE: pipe };
  }
  const listener = createServer();
  await new Promise<void>((done, fail) => {
    listener.once('error', fail);
    listener.listen(0, '127.0.0.1', done);
  });
  const { port } = listener.address() as AddressInfo;
  await new Promise<void>((done, fail) =>
    listener.close((error) => (error ? fail(error) : done()))
  );
  return { LODY_E2E_LOCAL_CLI_HOST_PORT: String(port) };
}

export function assertLoopback(url: string) {
  const parsed = new URL(url);
  assert.equal(parsed.protocol, 'http:');
  assert.equal(parsed.hostname, '127.0.0.1');
  assert.ok(!parsed.username && !parsed.password);
  return parsed;
}

export function createIsolatedE2eeSandbox() {
  const runId = randomUUID();
  const root = mkdtempSync(join(process.platform === 'win32' ? tmpdir() : '/tmp', 'le2-'));
  const homeDir = join(root, 'h');
  const dataDir = join(root, 'd');
  const artifactDir = join(artifactRoot, runId);
  const riverrunSqlitePath = join(root, 'riverrun.sqlite');
  const cleanups: Array<() => Promise<unknown>> = [];
  let closing: Promise<void> | undefined;

  mkdirSync(homeDir);
  mkdirSync(dataDir);
  return {
    runId,
    root,
    homeDir,
    dataDir,
    artifactDir,
    riverrunSqlitePath,
    env: (extra?: NodeJS.ProcessEnv) => isolatedEnvironment(homeDir, dataDir, extra),
    own(cleanup: () => Promise<unknown>) {
      assert.ok(!closing, 'E2EE sandbox is closing');
      cleanups.push(cleanup);
    },
    close() {
      return (closing ??= (async () => {
        const failures: unknown[] = [];
        for (const cleanup of cleanups.reverse()) {
          try {
            await cleanup();
          } catch (error) {
            failures.push(error);
          }
        }
        await rm(root, { recursive: true, force: true });
        if (failures.length) throw new AggregateError(failures, 'E2EE sandbox cleanup failed');
      })());
    },
  };
}

export type E2eeSandbox = ReturnType<typeof createIsolatedE2eeSandbox>;
export type CanaryMap = Readonly<Record<string, string | Uint8Array>>;

export function createCanaries() {
  return Object.fromEntries(
    ['PROMPT', 'REPLY', 'ATT', 'ENV'].map((kind) => [
      kind,
      `CANARY_${kind}_${randomBytes(24).toString('hex')}:"é\\`,
    ]) as Array<[string, string]>
  );
}

export type CanaryHit = { path: string; label: string; encoding: string; offset: number };

async function* directoryFiles(dir: string): AsyncGenerator<string> {
  const entries = (await readdir(dir, { withFileTypes: true })).sort((a, b) =>
    a.name.localeCompare(b.name)
  );
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* directoryFiles(path);
    else if (entry.isFile()) yield path;
  }
}

/** Snapshot a plain project before and after an encrypted workspace is wiped. */
export async function snapshotDirectory(dir: string) {
  const digest: Record<string, string> = Object.create(null);
  for await (const path of directoryFiles(dir)) {
    digest[relative(dir, path)] = createHash('sha256')
      .update(await readFile(path))
      .digest('hex');
  }
  return digest;
}

export async function scanDirectoryForCanaries(dir: string, canaries: CanaryMap) {
  const hits: CanaryHit[] = [];
  const needles = Object.entries(canaries).flatMap(([label, value]) => {
    const raw = Buffer.from(value);
    assert.ok(raw.length, 'empty canary');
    const escaped = typeof value === 'string' ? JSON.stringify(value).slice(1, -1) : '';
    const encodings = new Map<string, Buffer>([
      ['utf8', raw],
      ['hex', Buffer.from(raw.toString('hex'))],
      ['hex-uppercase', Buffer.from(raw.toString('hex').toUpperCase())],
      ['base64', Buffer.from(raw.toString('base64').replace(/=+$/, ''))],
      ['base64url', Buffer.from(raw.toString('base64url'))],
    ]);
    if (escaped && escaped !== value) encodings.set('json-escaped', Buffer.from(escaped));
    return [...encodings].map(([encoding, needle]) => ({ label, encoding, needle }));
  });
  for await (const path of directoryFiles(dir)) {
    const data = await readFile(path);
    const seen = new Set<string>();
    for (const { label, encoding, needle } of needles) {
      for (
        let offset = data.indexOf(needle);
        offset >= 0;
        offset = data.indexOf(needle, offset + 1)
      ) {
        const key = `${label}:${offset}`;
        if (seen.has(key)) continue;
        seen.add(key);
        hits.push({ path: relative(dir, path), label, encoding, offset });
      }
    }
  }
  return hits;
}

export class E2eeArtifactBundle {
  private readonly timeline: unknown[] = [];
  private readonly reports: Record<string, readonly CanaryHit[]> = {};
  private readonly snapshots = new Map<string, unknown>();

  readonly directory: string;
  readonly only: string;
  readonly seed: string;
  readonly launch: readonly string[];

  constructor(
    directory: string,
    only: string,
    seed: string,
    launch: readonly string[] = ['e2e:e2ee-rust-headless']
  ) {
    this.directory = directory;
    this.only = only;
    this.seed = seed;
    this.launch = launch;
  }

  record(event: string, details: unknown = null) {
    this.timeline.push({ time: new Date().toISOString(), event, details });
  }

  canaryReport(surface: string, hits: readonly CanaryHit[]) {
    this.reports[surface] = hits;
  }

  doctorSnapshot(label: string, snapshot: unknown) {
    assert.match(label, /^[a-z0-9_-]+$/i);
    this.snapshots.set(label, snapshot);
  }

  write() {
    mkdirSync(join(this.directory, 'doctor-snapshots'), { recursive: true });
    writeFileSync(
      join(this.directory, 'timeline.jsonl'),
      this.timeline.map((event) => JSON.stringify(event) + '\n').join('')
    );
    const json = (path: string, value: unknown) =>
      writeFileSync(join(this.directory, path), JSON.stringify(value, null, 2) + '\n');
    json('canary-report.json', this.reports);
    const shell = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
    json('repro.json', {
      only: this.only,
      seed: this.seed,
      command: `pnpm ${this.launch.map(shell).join(' ')} --only ${shell(this.only)} --seed ${shell(this.seed)}`,
    });
    for (const [label, snapshot] of this.snapshots)
      json(`doctor-snapshots/${label}.json`, snapshot);
  }

  async onFailure<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      this.record('failed', String(error));
      this.write();
      throw error;
    }
  }
}

export function assertProcessGone(pid: number) {
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }, `process ${pid} still exists`);
}

function signalProcess(pid: number, signal: NodeJS.Signals) {
  try {
    process.kill(pid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
  }
}

export function superviseChild(child: ChildProcess, ownsGroup = false) {
  const pid = child.pid;
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (done, fail) => {
      child.once('error', fail);
      child.once('exit', (code, signal) => done({ code, signal }));
    }
  );
  void exited.catch(() => {});
  let stopping: Promise<void> | undefined;
  return {
    child,
    pid,
    exited,
    async sigkill() {
      assert.ok(pid);
      if (child.exitCode === null && child.signalCode === null) process.kill(pid, 'SIGKILL');
      assert.equal((await exited).signal, 'SIGKILL');
      assertProcessGone(pid);
    },
    stop() {
      return (stopping ??= (async () => {
        if (pid === undefined) return void (await exited);
        const group = ownsGroup && process.platform !== 'win32';
        const target = group ? -pid : pid;
        if (group || (child.exitCode === null && child.signalCode === null)) {
          signalProcess(target, 'SIGTERM');
        }
        const timer = setTimeout(() => signalProcess(target, 'SIGKILL'), 3000);
        try {
          await exited;
          if (group) {
            signalProcess(target, 'SIGKILL');
            await waitFor(() => {
              try {
                assertProcessGone(target);
                return true;
              } catch {
                return undefined;
              }
            });
          }
        } finally {
          clearTimeout(timer);
        }
        assertProcessGone(pid);
      })());
    },
  };
}

export function spawnOwned(command: string, args: string[], options: SpawnOptions) {
  return superviseChild(
    spawn(command, args, { ...options, detached: process.platform !== 'win32' }),
    true
  );
}

export async function waitFor<T>(
  probe: () => T | undefined | Promise<T | undefined>,
  timeoutMs = 15_000,
  signal?: AbortSignal
): Promise<T> {
  const deadline = performance.now() + timeoutMs;
  do {
    const value = await probe();
    if (value !== undefined) return value;
    await delay(30, undefined, { signal });
  } while (performance.now() < deadline);
  throw new Error(`Readiness deadline exceeded (${timeoutMs} ms)`);
}

type DaemonRunInfo = { pid: number; socketPath: string; controlSocketPath: string; token: string };

export async function readDaemonInfo(dataDir: string): Promise<DaemonRunInfo> {
  return JSON.parse(await readFile(join(dataDir, 'run/daemon.json'), 'utf8'));
}

export async function readDaemonHealth(run: DaemonRunInfo) {
  return new Promise<number>((done, fail) => {
    const req = request(
      {
        socketPath: run.socketPath,
        path: '/healthz',
        headers: { authorization: `Bearer ${run.token}`, 'x-lody-local-token': run.token },
        agent: false,
        signal: AbortSignal.timeout(1000),
      },
      (response) => {
        response.resume();
        response.once('end', () => done(response.statusCode ?? 0));
        response.once('error', fail);
      }
    );
    req.once('error', fail);
    req.end();
  });
}

const cliEnv = (cloudUrl: string) => {
  assertLoopback(cloudUrl);
  return {
    LODY_AUTH_URL: cloudUrl,
    LODY_AUTH_SITE_URL: cloudUrl,
    LODY_SERVER_URL: cloudUrl,
    LODY_LORO_STREAMS_BASE_URL: cloudUrl,
  };
};

export type TestAccount = { userId: string; cliToken: string; email: string; machineId: string };

export function seedCliAccount(dataDir: string, credentials: TestAccount) {
  const { machineId, userId, email, cliToken } = credentials;
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(dataDir, 'machine-id'), machineId + '\n', { mode: 0o600, flag: 'wx' });
  writeFileSync(
    join(dataDir, 'credentials.json'),
    JSON.stringify({
      version: 3,
      token: cliToken,
      user: { id: userId, email, name: 'Local E2EE' },
      machine: { machineId, machineName: 'Local E2EE' },
      createdAt: new Date().toISOString(),
    }),
    { mode: 0o600, flag: 'wx' }
  );
}

type DaemonOptions = {
  sandbox: E2eeSandbox;
  cloudUrl: string;
  dataDir?: string;
  extraEnv?: NodeJS.ProcessEnv;
  credentials?: TestAccount;
  startupTimeoutMs?: number;
  signal?: AbortSignal;
};

async function spawnDaemon(command: string, prefix: string[], options: DaemonOptions) {
  const { sandbox, cloudUrl, dataDir = sandbox.dataDir, credentials, extraEnv } = options;
  const sandboxPath = relative(sandbox.root, dataDir);
  assert.ok(
    sandboxPath && !isAbsolute(sandboxPath) && sandboxPath.split(sep)[0] !== '..',
    'daemon dataDir must be inside its sandbox'
  );
  mkdirSync(dataDir, { recursive: true });
  if (credentials) seedCliAccount(dataDir, credentials);
  const env = {
    ...isolatedEnvironment(sandbox.homeDir, dataDir, extraEnv),
    ...cliEnv(cloudUrl),
    ...(await allocateE2eeHostEndpoint()),
    LODY_LORO_STREAMS_WS_ENABLED: extraEnv?.LODY_LORO_STREAMS_WS_ENABLED ?? 'false',
  };
  const processes = new Set<ReturnType<typeof spawnOwned>>();
  const stopAll = async () => {
    const results = await Promise.allSettled([...processes].map((entry) => entry.stop()));
    const errors = results.flatMap((result) =>
      result.status === 'rejected' ? [result.reason] : []
    );
    if (errors.length) throw new AggregateError(errors, 'daemon process cleanup failed');
  };
  sandbox.own(stopAll);
  let current: ReturnType<typeof spawnOwned>;
  let info: DaemonRunInfo;
  async function start() {
    options.signal?.throwIfAborted();
    const owner = spawnOwned(command, [...prefix, 'start'], {
      cwd: repoRoot,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    processes.add(owner);
    current = owner;
    let stderr = '';
    owner.child.stdout?.resume();
    owner.child.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
      stderr = (stderr + chunk).slice(-8192);
    });
    const readiness = new AbortController();
    const ready = waitFor(
      async () => {
        try {
          const run = await readDaemonInfo(dataDir);
          return run.pid === owner.pid && (await readDaemonHealth(run)) === 200 ? run : undefined;
        } catch {
          return undefined;
        }
      },
      options.startupTimeoutMs,
      options.signal ? AbortSignal.any([readiness.signal, options.signal]) : readiness.signal
    );
    try {
      info = await Promise.race([
        ready,
        owner.exited.then(({ code, signal }) => {
          throw new Error(`Daemon exited during startup (${code ?? signal})\n${stderr}`);
        }),
      ]);
    } catch (error) {
      await owner.stop();
      throw error;
    } finally {
      readiness.abort();
    }
  }
  await start();
  return {
    dataDir,
    get pid() {
      return info.pid;
    },
    get runInfo() {
      return info;
    },
    getHealthz: () => readDaemonHealth(info),
    exited: () => current.exited,
    sigkill: () => current.sigkill(),
    stop: () => current.stop(),
    async restart(beforeStart?: () => void | Promise<void>) {
      await current.stop();
      await beforeStart?.();
      await start();
    },
    async doctorSnapshot(): Promise<unknown> {
      return JSON.parse(
        await runCommand(
          command,
          [...prefix, 'doctor', '--daemon', '--json'],
          env,
          repoRoot,
          AbortSignal.timeout(3000)
        )
      );
    },
  };
}

export function spawnRustDaemon(options: DaemonOptions & { binaryPath: string; devCustody: true }) {
  return spawnDaemon(resolve(options.binaryPath), [], {
    ...options,
    extraEnv: { ...options.extraEnv, LODY_E2EE_DEV_CUSTODY: '1' },
  });
}

export async function runCommand(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  cwd = repoRoot,
  signal?: AbortSignal
) {
  signal?.throwIfAborted();
  const owner = spawnOwned(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const abort = () => void owner.stop().catch(() => {});
  signal?.addEventListener('abort', abort, { once: true });
  const output = (stream: NodeJS.ReadableStream) =>
    new Promise<string>((done, fail) => {
      let contents = '';
      stream.setEncoding('utf8').on('data', (chunk: string) => {
        contents += chunk;
      });
      stream.once('end', () => done(contents));
      stream.once('error', fail);
    });
  try {
    const [result, stdout, stderr] = await Promise.all([
      owner.exited,
      output(owner.child.stdout!),
      output(owner.child.stderr!),
    ]);
    signal?.throwIfAborted();
    if (result.code !== 0)
      throw new Error(
        `${command} ${args.join(' ')}: ${result.code ?? result.signal}\n${stderr}\n${stdout}`
      );
    return stdout;
  } finally {
    signal?.removeEventListener('abort', abort);
    await owner.stop();
  }
}

export async function resolveRustDevBinary(
  name: 'lody' | 'lody-scripted-acp',
  override?: string,
  signal?: AbortSignal
) {
  if (override) {
    const path = resolve(override);
    await access(path);
    return path;
  }
  const targetDir = join(repoRoot, 'apps/cli-rs/target/e2ee-local');
  const cargoEnv: NodeJS.ProcessEnv = { ...process.env, CARGO_TARGET_DIR: targetDir };
  for (const key of Object.keys(cargoEnv)) if (proxyKeys.test(key)) delete cargoEnv[key];
  await runCommand(
    'cargo',
    [
      'build',
      '--offline',
      '--locked',
      '--manifest-path',
      'apps/cli-rs/Cargo.toml',
      '-p',
      name,
      ...(name === 'lody' ? ['--features', 'connected,dev-custody'] : []),
    ],
    cargoEnv,
    repoRoot,
    signal
  );
  return join(targetDir, 'debug', name + (process.platform === 'win32' ? '.exe' : ''));
}

export function resolveScriptedAcpBinary(binaryPath = process.env.LODY_SCRIPTED_ACP_BIN) {
  return resolveRustDevBinary('lody-scripted-acp', binaryPath);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  test('owned child receives SIGKILL and is reaped before cleanup returns', async () => {
    const sandbox = createIsolatedE2eeSandbox();
    try {
      const owner = spawnOwned(
        process.execPath,
        ['-e', 'process.stdin.resume(); console.log("ready")'],
        {
          env: sandbox.env(),
          stdio: ['pipe', 'pipe', 'ignore'],
        }
      );
      sandbox.own(owner.stop);
      await once(owner.child.stdout!, 'data', { signal: AbortSignal.timeout(3000) });
      await owner.sigkill();
      assertProcessGone(owner.pid!);
    } finally {
      await sandbox.close();
    }
  });

  test('sandbox scans SQLite WAL bytes and deletes owned state', async () => {
    const sandbox = createIsolatedE2eeSandbox();
    try {
      const value = 'CANARY_PROMPT_test:"é\\';
      const wal = sandbox.riverrunSqlitePath + '-wal';
      for (const data of [
        value,
        Buffer.from(value).toString('base64'),
        Buffer.from(value).toString('hex'),
        JSON.stringify(value),
      ])
        appendFileSync(wal, data + '\n');
      const project = join(sandbox.root, 'ordinary-project');
      mkdirSync(project);
      writeFileSync(join(project, 'README.md'), 'ordinary project fixture');
      const before = await snapshotDirectory(project);
      const hits = await scanDirectoryForCanaries(sandbox.root, { prompt: value });
      assert.deepEqual(await snapshotDirectory(project), before);
      assert.deepEqual(hits.map(({ encoding }) => encoding).sort(), [
        'base64',
        'hex',
        'json-escaped',
        'utf8',
      ]);
      for (const key of [
        'HTTP_PROXY',
        'HTTPS_PROXY',
        'ALL_PROXY',
        'http_proxy',
        'https_proxy',
        'all_proxy',
      ]) {
        assert.ok(!(key in sandbox.env({ [key]: 'ignored' })));
      }
      const prevAcpDist = process.env.LODY_ACP_DIST_DIR;
      const prevCliDist = process.env.LODY_CLI_DIST_DIR;
      try {
        process.env.LODY_ACP_DIST_DIR = '/tmp/acp-dist-inherited';
        process.env.LODY_CLI_DIST_DIR = '/tmp/cli-dist-inherited';
        const inheritedEnv = sandbox.env();
        assert.equal(inheritedEnv.LODY_ACP_DIST_DIR, '/tmp/acp-dist-inherited');
        assert.equal(inheritedEnv.LODY_CLI_DIST_DIR, '/tmp/cli-dist-inherited');
        const overriddenEnv = sandbox.env({
          LODY_ACP_DIST_DIR: '/tmp/acp-dist-override',
          LODY_CLI_DIST_DIR: '/tmp/cli-dist-override',
        });
        assert.equal(overriddenEnv.LODY_ACP_DIST_DIR, '/tmp/acp-dist-override');
        assert.equal(overriddenEnv.LODY_CLI_DIST_DIR, '/tmp/cli-dist-override');
      } finally {
        if (prevAcpDist === undefined) delete process.env.LODY_ACP_DIST_DIR;
        else process.env.LODY_ACP_DIST_DIR = prevAcpDist;
        if (prevCliDist === undefined) delete process.env.LODY_CLI_DIST_DIR;
        else process.env.LODY_CLI_DIST_DIR = prevCliDist;
      }
    } finally {
      await sandbox.close();
    }
    await assert.rejects(access(sandbox.root), { code: 'ENOENT' });
  });
}
