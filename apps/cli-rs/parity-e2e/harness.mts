import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const REPO_ROOT = path.resolve(__dirname, '../../..');
export const cliReq = createRequire(path.join(REPO_ROOT, 'apps/cli/package.json'));
export const { LoroDoc, LoroMap, LoroList, LoroText, EphemeralStore } = cliReq('loro-crdt');
export const { Flock } = cliReq('@loro-dev/flock-wasm');

export function appendSessionUserTurn(
  doc: any,
  sid: string,
  turnId: string,
  prompt: string,
  opts: {
    userId?: string;
    agentType?: string;
    modelId?: string;
    modeId?: string;
    configOptionValues?: Record<string, unknown>;
    extraItems?: Array<Record<string, unknown>>;
    inputBlocks?: Array<Record<string, unknown>>;
    e2eeIntent?: string;
  } = {}
) {
  const sessionMap = doc.getMap('session');
  if (!sessionMap.get('id')) sessionMap.set('id', sid);
  const history = doc.getList('history');
  const turnMap = history.pushContainer(new LoroMap());
  turnMap.set('id', turnId);
  turnMap.set('role', 'user');
  if (opts.userId) turnMap.set('userId', opts.userId);
  turnMap.set('timestamp', new Date().toISOString());
  turnMap.set('status', 'pending');
  turnMap.set('finished', true);
  if (opts.e2eeIntent) turnMap.set('e2eeIntent', opts.e2eeIntent);

  const itemsList = turnMap.setContainer('items', new LoroList());
  const textItem = itemsList.pushContainer(new LoroMap());
  textItem.set('type', 'text');
  const textContainer = textItem.setContainer('text', new LoroText());
  textContainer.insert(0, prompt);

  if (Array.isArray(opts.extraItems)) {
    for (const extra of opts.extraItems) {
      const m = itemsList.pushContainer(new LoroMap());
      for (const [k, v] of Object.entries(extra)) {
        m.set(k, v);
      }
    }
  }

  const inputCfg = turnMap.setContainer('inputConfig', new LoroMap());
  inputCfg.set('prompt', prompt);
  inputCfg.set('cliType', 'custom');
  inputCfg.set('agentType', opts.agentType ?? 'mock-parity-v2');
  inputCfg.set('modelId', opts.modelId ?? 'v2-pro');
  inputCfg.set('modeId', opts.modeId ?? 'agent');
  if (opts.configOptionValues) {
    inputCfg.set('configOptionValues', opts.configOptionValues);
  }
  if (opts.inputBlocks) {
    inputCfg.set('inputBlocks', opts.inputBlocks);
  }
  doc.commit();
}

export const localSessionControl = await import(
  path.join(REPO_ROOT, 'packages/shared/src/node/local-session-control.ts')
);
export const localProjectControl = await import(
  path.join(REPO_ROOT, 'packages/shared/src/node/local-project-control.ts')
);
export const localIpc = await import(path.join(REPO_ROOT, 'packages/shared/src/node/local-ipc.ts'));
export const localDataPlane = await import(
  path.join(REPO_ROOT, 'packages/shared/src/local-loro-data-plane.ts')
);
export const presenceShared = await import(path.join(REPO_ROOT, 'packages/shared/src/presence.ts'));
export const machineMonitorShared = await import(
  path.join(REPO_ROOT, 'packages/shared/src/machine-monitor.ts')
);

export type ParityTarget = 'node' | 'rust';

export function getParityTarget(): ParityTarget {
  const raw = (process.env.LODY_PARITY_TARGET || 'node').trim().toLowerCase();
  if (raw === 'node' || raw === 'rust') return raw;
  throw new Error(`Invalid LODY_PARITY_TARGET=${raw}; expected 'node' or 'rust'`);
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class WaitAbortError extends Error {}

export async function waitUntil<T>(
  check: (
    signal: AbortSignal
  ) => T | null | undefined | false | Promise<T | null | undefined | false>,
  label: string,
  timeoutMs = 15_000,
  intervalMs = 30
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown = null;
  while (true) {
    const remainingBefore = deadline - Date.now();
    if (remainingBefore <= 0) break;
    const ac = new AbortController();
    let onAbort: (() => void) | undefined;
    const abortPromise = new Promise<never>((_, reject) => {
      onAbort = () =>
        reject(
          ac.signal.reason instanceof Error
            ? ac.signal.reason
            : new Error(`Timed out after ${timeoutMs}ms waiting for: ${label}`)
        );
      ac.signal.addEventListener('abort', onAbort, { once: true });
    });
    const timer = setTimeout(() => {
      ac.abort(new Error(`Timed out after ${timeoutMs}ms waiting for: ${label}`));
    }, remainingBefore);
    try {
      const value = await Promise.race([Promise.resolve(check(ac.signal)), abortPromise]);
      if (value) return value;
    } catch (err) {
      if (err instanceof WaitAbortError) throw err;
      lastError = err;
    } finally {
      clearTimeout(timer);
      if (onAbort) ac.signal.removeEventListener('abort', onAbort);
    }
    const remainingAfter = deadline - Date.now();
    if (remainingAfter <= 0) break;
    await sleep(Math.min(intervalMs, remainingAfter));
  }
  const suffix = lastError ? ` (last error: ${String(lastError)})` : '';
  throw new Error(`Timed out after ${timeoutMs}ms waiting for: ${label}${suffix}`);
}

export function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        server.close(() => reject(new Error('Failed to bind ephemeral port')));
        return;
      }
      const port = addr.port;
      server.close(() => resolve(port));
    });
    server.on('error', reject);
  });
}

export interface DaemonRunInfo {
  pid: number;
  socketPath: string;
  controlSocketPath: string;
  dataPlaneSocketPath: string;
  terminalSocketPath?: string;
  version: string;
  startedAt: string;
  token: string;
}

export interface DataPlaneMessage {
  type: string;
  protocolVersion?: number;
  workspaceId?: string;
  peerId?: string;
  requestId?: string;
  room?: { scope: string; docId?: string; flockDocId?: string };
  serverVersion?: string;
  payload?: any;
  dataBase64?: string;
  code?: string;
  message?: string;
  status?: string;
  [key: string]: unknown;
}

export class DataPlaneTestClient {
  private socket: net.Socket | null = null;
  private buf = '';
  public readonly messages: DataPlaneMessage[] = [];
  private closed = false;
  private readonly socketPath: string;
  private readonly token: string;

  constructor(socketPath: string, token: string) {
    this.socketPath = socketPath;
    this.token = token;
  }

  async connect(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const sock = net.createConnection(this.socketPath);
      this.socket = sock;
      let authed = false;
      const timer = setTimeout(() => {
        sock.destroy();
        reject(new Error('DataPlane handshake timeout'));
      }, 8_000);
      sock.on('error', (err) => {
        clearTimeout(timer);
        if (!authed) reject(err);
      });
      sock.on('close', () => {
        this.closed = true;
      });
      sock.on('connect', () => {
        sock.write(`${JSON.stringify({ type: 'authenticate', token: this.token })}\n`);
      });
      sock.setEncoding('utf8').on('data', (chunk) => {
        this.buf += chunk;
        let idx: number;
        while ((idx = this.buf.indexOf('\n')) !== -1) {
          const line = this.buf.slice(0, idx).replace(/\r$/, '');
          this.buf = this.buf.slice(idx + 1);
          if (!line) continue;
          if (!authed) {
            try {
              const msg = JSON.parse(line);
              if (msg.type === 'authenticated') {
                authed = true;
                clearTimeout(timer);
                resolve();
                continue;
              }
            } catch {}
            clearTimeout(timer);
            reject(new Error(`Unexpected data-plane auth reply: ${line}`));
            return;
          }
          try {
            const parsed = JSON.parse(line) as DataPlaneMessage;
            this.messages.push(parsed);
          } catch {}
        }
      });
    });
  }

  send(frame: Record<string, unknown>): void {
    if (!this.socket || this.closed) {
      throw new Error('DataPlane socket is closed');
    }
    this.socket.write(`${JSON.stringify(frame)}\n`);
  }

  async join(
    workspaceId: string,
    peerId: string,
    room:
      | { scope: 'meta' }
      | { scope: 'doc'; docId: string }
      | { scope: 'flock-doc'; flockDocId: string }
  ): Promise<DataPlaneMessage> {
    const requestId = `req-${crypto.randomUUID().slice(0, 8)}`;
    this.send({
      type: 'join',
      protocolVersion: localDataPlane.LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
      workspaceId,
      peerId,
      requestId,
      room,
    });
    return await waitUntil(
      () => this.messages.find((m) => m.type === 'joined' && m.requestId === requestId),
      `joined ${JSON.stringify(room)}`
    );
  }

  sendUpdate(
    workspaceId: string,
    peerId: string,
    room:
      | { scope: 'meta' }
      | { scope: 'doc'; docId: string }
      | { scope: 'flock-doc'; flockDocId: string },
    payload: { kind: 'doc-update'; dataBase64: string } | { kind: 'flock-json'; bundle: unknown }
  ): void {
    this.send({
      type: 'update',
      protocolVersion: localDataPlane.LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
      workspaceId,
      peerId,
      room,
      payload,
    });
  }

  sendMachineMonitor(workspaceId: string, peerId: string, dataBase64: string): void {
    this.send({
      type: 'machine-monitor',
      protocolVersion: localDataPlane.LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
      workspaceId,
      peerId,
      dataBase64,
    });
  }

  leave(
    workspaceId: string,
    peerId: string,
    room:
      | { scope: 'meta' }
      | { scope: 'doc'; docId: string }
      | { scope: 'flock-doc'; flockDocId: string }
  ): void {
    this.send({
      type: 'leave',
      protocolVersion: localDataPlane.LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
      workspaceId,
      peerId,
      room,
    });
  }

  close(): void {
    this.closed = true;
    this.socket?.destroy();
    this.socket = null;
  }
}

export interface RequestUdsOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface DaemonHandle {
  readonly target: ParityTarget;
  readonly tmpRoot: string;
  readonly homeDir: string;
  readonly dataDir: string;
  readonly hostPort: number;
  readonly runInfo: DaemonRunInfo;
  readonly terminalSocketPath: string;
  readonly machineId: string;
  readonly workspaceId: string;
  readonly userId: string;
  readonly child: ChildProcess;
  stdout: () => string;
  stderr: () => string;
  requestUds: (
    socketPath: string,
    method: string,
    reqPath: string,
    body?: unknown,
    headers?: Record<string, string>,
    reqOpts?: RequestUdsOptions
  ) => Promise<{ status: number; bodyText: string; json: any }>;
  getHealthz: (authenticated?: boolean) => Promise<{ status: number; json: any }>;
  getState: (
    authenticated?: boolean,
    reqOpts?: RequestUdsOptions
  ) => Promise<{ status: number; json: any }>;
  sessionControl: (
    payload: Record<string, unknown>,
    options?: { stream?: boolean; onFrame?: (frame: any) => void }
  ) => Promise<{ status: number; frames: any[]; final: any }>;
  projectControl: (payload: Record<string, unknown>) => Promise<{ status: number; json: any }>;
  machineRpc: (payload: Record<string, unknown>) => Promise<{ status: number; json: any }>;
  controlPost: (
    reqPath: string,
    payload: Record<string, unknown>
  ) => Promise<{ status: number; json: any }>;
  connectDataPlane: () => Promise<DataPlaneTestClient>;
  stop: (options?: {
    preserveTmp?: boolean;
  }) => Promise<{ exitCode: number | null; signal: string | null }>;
}

export interface StartDaemonOptions {
  target?: ParityTarget;
  platform?: 'local' | 'cloud';
  extraEnv?: Record<string, string>;
  tmpRoot?: string;
  homeDir?: string;
  dataDir?: string;
  beforeStart?: (ctx: {
    tmpRoot: string;
    homeDir: string;
    dataDir: string;
  }) => void | Promise<void>;
  waitForReady?: boolean;
  startupTimeoutMs?: number;
  /** Explicit TS CLI entry (for example an external `dist-dev/index.js`); overrides the in-tree build. */
  nodeEntry?: string;
  /** Start using the machine credential installed by the pairing protocol. */
  pairedWorkspace?: string;
  /** Explicit Rust `lody` executable; overrides `LODY_PARITY_RUST_BIN` and `target/`. */
  rustBin?: string;
}

export function resolveRustBinary(name: string): string {
  const releaseBin = path.join(REPO_ROOT, 'apps/cli-rs/target/release', name);
  const debugBin = path.join(REPO_ROOT, 'apps/cli-rs/target/debug', name);
  if (name === 'lody' && process.env.LODY_PARITY_RUST_BIN) {
    return process.env.LODY_PARITY_RUST_BIN;
  }
  return fs.existsSync(releaseBin) ? releaseBin : debugBin;
}

const ISOLATED_DAEMON_INHERITED_ENV =
  /^(?:path|pnpm_home|systemroot|windir|comspec|pathext|tmpdir|temp|tmp|lang|lc_all|term|display|xauthority|wayland_display|xdg_runtime_dir|ci|no_color|force_color|lody_acp_dist_dir|lody_cli_dist_dir)$/i;
const ISOLATED_DAEMON_PROXY_ENV =
  /^(?:http_proxy|https_proxy|all_proxy|no_proxy|node_use_env_proxy)$/i;

export function buildIsolatedDaemonEnv(options: {
  baseEnv?: NodeJS.ProcessEnv;
  homeDir: string;
  dataDir: string;
  platform: 'local' | 'cloud';
  hostPort: number;
  extraEnv?: NodeJS.ProcessEnv;
}): Record<string, string> {
  const sourceEnv = options.baseEnv ?? process.env;
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(sourceEnv)) {
    if (v === undefined) continue;
    if (!ISOLATED_DAEMON_INHERITED_ENV.test(k) || ISOLATED_DAEMON_PROXY_ENV.test(k)) continue;
    env[k] = v;
  }
  env.HOME = options.homeDir;
  env.USERPROFILE = options.homeDir;
  env.XDG_CACHE_HOME = path.join(options.homeDir, '.cache');
  env.XDG_CONFIG_HOME = path.join(options.homeDir, '.config');
  env.XDG_DATA_HOME = path.join(options.homeDir, '.local', 'share');
  env.XDG_STATE_HOME = path.join(options.homeDir, '.local', 'state');
  env.LODY_PLATFORM = options.platform;
  env.LODY_DATA_DIR = options.dataDir;
  env.LODY_E2E = '1';
  env.LODY_DISABLE_SHELL_ENV = '1';
  env.LODY_E2E_LOCAL_CLI_HOST_PORT = String(options.hostPort);
  if (options.extraEnv) {
    for (const [k, v] of Object.entries(options.extraEnv)) {
      if (v === undefined) delete env[k];
      else env[k] = v;
    }
  }
  return env;
}

export async function startDaemon(options: StartDaemonOptions = {}): Promise<DaemonHandle> {
  const target = options.target ?? getParityTarget();
  const platform = options.platform ?? 'local';
  const ownsTmpRoot = !options.tmpRoot;
  const tmpRoot = options.tmpRoot ?? fs.mkdtempSync('/tmp/lp-');
  const homeDir = options.homeDir ?? path.join(tmpRoot, 'h');
  const dataDir = options.dataDir ?? path.join(tmpRoot, 'd');

  let command: string;
  let args: string[];
  let env: Record<string, string>;
  let hostPort: number;
  try {
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });

    if (options.beforeStart) {
      await options.beforeStart({ tmpRoot, homeDir, dataDir });
    }

    hostPort = await getFreePort();
    env = buildIsolatedDaemonEnv({
      homeDir,
      dataDir,
      platform,
      hostPort,
      extraEnv: options.extraEnv,
    });

    if (target === 'node') {
      const entry =
        options.nodeEntry ??
        (platform === 'cloud'
          ? path.join(REPO_ROOT, 'apps/cli/dist/index.js')
          : path.join(REPO_ROOT, 'apps/cli/dist-dev/index.js'));
      if (!fs.existsSync(entry)) {
        throw new Error(`Node CLI build missing at ${entry}`);
      }
      command = process.execPath;
      args = [entry, 'start'];
    } else {
      const rustBin = options.rustBin ?? resolveRustBinary('lody');
      if (!fs.existsSync(rustBin)) {
        throw new Error(`Rust CLI binary missing at ${rustBin}`);
      }
      command = rustBin;
      args = ['start'];
    }
    if (options.pairedWorkspace) args.push('--paired-workspace', options.pairedWorkspace);
  } catch (preSpawnErr) {
    if (ownsTmpRoot) {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
    throw preSpawnErr;
  }

  let child: ChildProcess;
  try {
    child = spawn(command, args, {
      cwd: REPO_ROOT,
      env,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (spawnSyncErr) {
    if (ownsTmpRoot) {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
    throw spawnSyncErr;
  }
  let out = '';
  let err = '';
  child.stdout?.setEncoding('utf8').on('data', (chunk) => {
    out += chunk;
  });
  child.stderr?.setEncoding('utf8').on('data', (chunk) => {
    err += chunk;
  });

  let exitResult: { exitCode: number | null; signal: string | null } | null = null;
  let spawnErrorMessage: string | null = null;
  const exitedPromise = new Promise<{ exitCode: number | null; signal: string | null }>(
    (resolve) => {
      let settled = false;
      const settle = (res: { exitCode: number | null; signal: string | null }) => {
        if (settled) return;
        settled = true;
        exitResult = res;
        resolve(res);
      };
      child.once('exit', (code, signal) => settle({ exitCode: code, signal }));
      child.once('error', (spawnErr) => {
        spawnErrorMessage = spawnErr instanceof Error ? spawnErr.message : String(spawnErr);
        settle({ exitCode: null, signal: null });
      });
    }
  );
  const hasExited = () => exitResult !== null;

  const terminateChild = async () => {
    if (!hasExited()) {
      child.kill('SIGTERM');
    }
    return await Promise.race([
      exitedPromise,
      sleep(10_000).then(() => {
        if (!hasExited()) child.kill('SIGKILL');
        return exitedPromise;
      }),
    ]);
  };

  const startupTimeoutMs = options.startupTimeoutMs ?? 20_000;
  const startupDeadline = Date.now() + startupTimeoutMs;
  const remainingStartupMs = () => Math.max(0, startupDeadline - Date.now());
  const runJsonPath = path.join(dataDir, 'run', 'daemon.json');

  const requestUds = (
    socketPath: string,
    method: string,
    reqPath: string,
    body?: unknown,
    headers: Record<string, string> = {},
    reqOpts: RequestUdsOptions = {}
  ): Promise<{ status: number; bodyText: string; json: any }> =>
    new Promise((resolve, reject) => {
      if (reqOpts.signal?.aborted) {
        const reason = reqOpts.signal.reason;
        reject(
          reason instanceof Error
            ? reason
            : new Error(String(reason ?? `UDS request aborted (${method} ${reqPath})`))
        );
        return;
      }
      const payload = body === undefined ? undefined : JSON.stringify(body);
      const reqHeaders: Record<string, string> = {
        ...(payload !== undefined
          ? {
              'content-type': 'application/json',
              'content-length': String(Buffer.byteLength(payload)),
            }
          : {}),
        ...headers,
      };
      let settled = false;
      let timer: NodeJS.Timeout | null = null;
      let resStream: http.IncomingMessage | null = null;
      let req: http.ClientRequest | null = null;
      const cleanup = () => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        reqOpts.signal?.removeEventListener('abort', onAbort);
      };
      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        try {
          req?.destroy(err);
        } catch {}
        try {
          resStream?.destroy(err);
        } catch {}
        reject(err);
      };
      const onAbort = () => {
        const reason = reqOpts.signal?.reason;
        fail(
          reason instanceof Error
            ? reason
            : new Error(String(reason ?? `UDS request aborted (${method} ${reqPath})`))
        );
      };
      reqOpts.signal?.addEventListener('abort', onAbort, { once: true });
      if (reqOpts.timeoutMs !== undefined) {
        const boundedMs = Math.max(1, reqOpts.timeoutMs);
        timer = setTimeout(() => {
          fail(new Error(`UDS request timed out after ${boundedMs}ms (${method} ${reqPath})`));
        }, boundedMs);
      }
      req = http.request(
        { socketPath, agent: false, method, path: reqPath, headers: reqHeaders },
        (res) => {
          resStream = res;
          let bodyText = '';
          res.setEncoding('utf8').on('data', (chunk) => {
            bodyText += chunk;
          });
          res.on('error', (err) => fail(err));
          res.on('aborted', () => fail(new Error(`UDS response aborted (${method} ${reqPath})`)));
          res.on('close', () => {
            if (!settled && !res.complete) {
              fail(new Error(`UDS response closed before completion (${method} ${reqPath})`));
            }
          });
          res.on('end', () => {
            if (settled) return;
            settled = true;
            cleanup();
            let json: any = null;
            try {
              json = bodyText ? JSON.parse(bodyText) : null;
            } catch {}
            resolve({ status: res.statusCode ?? 0, bodyText, json });
          });
        }
      );
      req.on('error', (err) => fail(err));
      if (payload !== undefined) req.write(payload);
      req.end();
    });

  try {
    const runInfo = await waitUntil<DaemonRunInfo>(
      () => {
        if (hasExited()) {
          throw new WaitAbortError(
            `Daemon (${target}) exited prematurely (${JSON.stringify(exitResult)}${spawnErrorMessage ? ` spawnError=${spawnErrorMessage}` : ''}).\nSTDOUT:\n${out.slice(-2000)}\nSTDERR:\n${err.slice(-2000)}`
          );
        }
        if (!fs.existsSync(runJsonPath)) return null;
        const parsed = JSON.parse(fs.readFileSync(runJsonPath, 'utf8')) as DaemonRunInfo & {
          pid?: number;
        };
        if (child.pid && parsed.pid !== child.pid) {
          return null;
        }
        if (
          !parsed.socketPath ||
          !parsed.controlSocketPath ||
          !parsed.dataPlaneSocketPath ||
          !parsed.token
        ) {
          return null;
        }
        if (
          !fs.existsSync(parsed.controlSocketPath) ||
          !fs.existsSync(parsed.dataPlaneSocketPath)
        ) {
          return null;
        }
        return parsed;
      },
      `daemon.json (${target})`,
      remainingStartupMs()
    );

    const defaultAuthHeaders = (): Record<string, string> => ({
      'x-lody-local-token': runInfo.token,
      'x-lody-local-control': '1',
      authorization: `Bearer ${runInfo.token}`,
    });

    const getHealthz = async (authenticated = true) => {
      const res = await requestUds(
        runInfo.socketPath,
        'GET',
        '/healthz',
        undefined,
        authenticated ? defaultAuthHeaders() : {}
      );
      return { status: res.status, json: res.json };
    };

    const getState = async (authenticated = true, reqOpts: RequestUdsOptions = {}) => {
      const res = await requestUds(
        runInfo.socketPath,
        'GET',
        '/state',
        undefined,
        authenticated ? defaultAuthHeaders() : {},
        reqOpts
      );
      return { status: res.status, json: res.json };
    };

    let stateJson: any = null;
    if (options.waitForReady !== false) {
      const readyBudgetMs = remainingStartupMs();
      if (readyBudgetMs <= 0) {
        throw new Error(
          `Timed out after ${startupTimeoutMs}ms waiting for: daemon /state ready (${target}) (no startup budget remaining after daemon.json)`
        );
      }
      stateJson = await waitUntil(
        async (signal) => {
          if (hasExited()) {
            throw new WaitAbortError(
              `Daemon (${target}) exited before /state ready (${JSON.stringify(exitResult)}).\nSTDOUT:\n${out.slice(-2000)}\nSTDERR:\n${err.slice(-2000)}`
            );
          }
          const remaining = remainingStartupMs();
          if (remaining <= 0) return null;
          const st = await getState(true, { timeoutMs: remaining, signal });
          if (st.status !== 200 || !st.json) return null;
          const stage = st.json.startupStage ?? st.json.state?.startupStage;
          const mid = st.json.machineId ?? st.json.state?.machineId;
          if (!mid) return null;
          if (stage && stage !== 'ready') return null;
          return st.json;
        },
        `daemon /state ready (${target})`,
        readyBudgetMs
      );
    } else {
      const remaining = remainingStartupMs();
      if (remaining <= 0) {
        throw new Error(
          `Timed out after ${startupTimeoutMs}ms waiting for: daemon /state (${target}) (no startup budget remaining)`
        );
      }
      const st = await getState(true, { timeoutMs: remaining });
      stateJson = st.json;
    }

    const machineId: string =
      stateJson?.machineId ??
      stateJson?.state?.machineId ??
      fs.readFileSync(path.join(dataDir, 'machine-id'), 'utf8').trim();

    let userId =
      (typeof stateJson?.userId === 'string' && stateJson.userId) ||
      (typeof stateJson?.state?.userId === 'string' && stateJson.state.userId) ||
      '';
    if (!userId) {
      const localIdPath = path.join(dataDir, 'local-identity.json');
      if (fs.existsSync(localIdPath)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(localIdPath, 'utf8'));
          if (typeof parsed.userId === 'string') userId = parsed.userId;
        } catch {}
      }
    }
    if (!userId) userId = 'local:parity-user';

    let workspaceId = 'local';
    const catalogPath = path.join(dataDir, 'workspace-catalog.json');
    if (fs.existsSync(catalogPath)) {
      try {
        const cat = JSON.parse(fs.readFileSync(catalogPath, 'utf8'));
        const activeWs = (cat.workspaces ?? []).find((w: any) => w.state !== 'archived');
        if (activeWs?.workspaceId) workspaceId = activeWs.workspaceId;
      } catch {}
    }

    const sessionControl = async (
      payload: Record<string, unknown>,
      opts: { stream?: boolean; onFrame?: (frame: any) => void } = {}
    ): Promise<{ status: number; frames: any[]; final: any }> => {
      const headers: Record<string, string> = {
        ...defaultAuthHeaders(),
        ...(opts.stream ? { accept: 'application/x-ndjson' } : {}),
      };
      return await new Promise((resolve, reject) => {
        const bodyStr = JSON.stringify(payload);
        const req = http.request(
          {
            socketPath: runInfo.controlSocketPath,
            agent: false,
            method: 'POST',
            path: '/session-control',
            headers: {
              'content-type': 'application/json',
              'content-length': String(Buffer.byteLength(bodyStr)),
              ...headers,
            },
          },
          (res) => {
            const frames: any[] = [];
            let buf = '';
            let raw = '';
            res.setEncoding('utf8').on('data', (chunk) => {
              raw += chunk;
              if (opts.stream) {
                buf += chunk;
                let idx: number;
                while ((idx = buf.indexOf('\n')) !== -1) {
                  const line = buf.slice(0, idx).trim();
                  buf = buf.slice(idx + 1);
                  if (!line) continue;
                  try {
                    const envelope = JSON.parse(line);
                    if (envelope?.kind === 'response' && envelope.response !== undefined) {
                      frames.push(envelope.response);
                      opts.onFrame?.(envelope.response);
                    } else if (envelope?.kind === 'error') {
                      frames.push(envelope);
                      opts.onFrame?.(envelope);
                    } else if (envelope?.kind !== 'complete') {
                      frames.push(envelope);
                      opts.onFrame?.(envelope);
                    }
                  } catch {}
                }
              }
            });
            res.on('end', () => {
              if (opts.stream) {
                if (buf.trim()) {
                  try {
                    const envelope = JSON.parse(buf.trim());
                    if (envelope?.kind === 'response' && envelope.response !== undefined) {
                      frames.push(envelope.response);
                      opts.onFrame?.(envelope.response);
                    } else if (envelope?.kind !== 'complete') {
                      frames.push(envelope);
                      opts.onFrame?.(envelope);
                    }
                  } catch {}
                }
                resolve({
                  status: res.statusCode ?? 0,
                  frames,
                  final: frames[frames.length - 1] ?? null,
                });
                return;
              }
              let parsed: any = null;
              try {
                parsed = raw ? JSON.parse(raw) : null;
              } catch {}
              const list = Array.isArray(parsed?.responses)
                ? parsed.responses
                : parsed !== null
                  ? [parsed]
                  : [];
              resolve({
                status: res.statusCode ?? 0,
                frames: list,
                final: list[list.length - 1] ?? parsed,
              });
            });
          }
        );
        req.on('error', reject);
        req.write(bodyStr);
        req.end();
      });
    };

    const projectControl = async (payload: Record<string, unknown>) => {
      const res = await requestUds(
        runInfo.controlSocketPath,
        'POST',
        '/project-control',
        payload,
        defaultAuthHeaders()
      );
      return { status: res.status, json: res.json };
    };

    const machineRpc = async (payload: Record<string, unknown>) => {
      const res = await requestUds(
        runInfo.controlSocketPath,
        'POST',
        '/machine-rpc',
        payload,
        defaultAuthHeaders()
      );
      return { status: res.status, json: res.json };
    };

    const controlPost = async (reqPath: string, payload: Record<string, unknown>) => {
      const res = await requestUds(
        runInfo.controlSocketPath,
        'POST',
        reqPath,
        payload,
        defaultAuthHeaders()
      );
      return { status: res.status, json: res.json };
    };

    const terminalSocketPath =
      runInfo.terminalSocketPath ??
      path.join(
        path.dirname(runInfo.controlSocketPath),
        platform === 'cloud' ? 'lody-terminal.sock' : 'lody-oss-terminal.sock'
      );

    const connectDataPlane = async () => {
      const dp = new DataPlaneTestClient(runInfo.dataPlaneSocketPath, runInfo.token);
      await dp.connect();
      return dp;
    };

    const stop = async (stopOpts: { preserveTmp?: boolean } = {}) => {
      const result = await terminateChild();
      if (!stopOpts.preserveTmp) {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
      return result;
    };

    return {
      target,
      tmpRoot,
      homeDir,
      dataDir,
      hostPort,
      runInfo,
      terminalSocketPath,
      machineId,
      workspaceId,
      userId,
      child,
      stdout: () => out,
      stderr: () => err,
      requestUds,
      getHealthz,
      getState,
      sessionControl,
      projectControl,
      machineRpc,
      controlPost,
      connectDataPlane,
      stop,
    };
  } catch (startupErr) {
    const wasRunning = !hasExited();
    const finalExit = await terminateChild().catch(() => exitResult);
    if (ownsTmpRoot) {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
    const baseMsg = startupErr instanceof Error ? startupErr.message : String(startupErr);
    const hasLogs = baseMsg.includes('STDOUT:') || baseMsg.includes('STDERR:');
    const evidence = [
      `target=${target}`,
      `pid=${child.pid ?? 'none'}`,
      `wasRunningOnFailure=${wasRunning}`,
      `exit=${JSON.stringify(finalExit)}`,
      ...(spawnErrorMessage ? [`spawnError=${spawnErrorMessage}`] : []),
    ].join(' ');
    const logTail = hasLogs ? '' : `\nSTDOUT:\n${out.slice(-3000)}\nSTDERR:\n${err.slice(-3000)}`;
    throw new Error(`${baseMsg}\n[startDaemon failure: ${evidence}]${logTail}`, {
      cause: startupErr,
    });
  }
}

export function createTinyPngBuffer(): Buffer {
  return Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64'
  );
}

export function createGitFixtureRepo(rootDir: string): string {
  const repoDir = path.join(rootDir, 'sample-repo');
  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, '.agents/skills/demo-skill'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# Parity Fixture Repo\n');
  fs.writeFileSync(path.join(repoDir, 'src/hello.ts'), 'export const greeting = "hello-parity";\n');
  fs.writeFileSync(
    path.join(repoDir, '.agents/skills/demo-skill/SKILL.md'),
    '---\nname: demo-skill\ndescription: Parity E2E test skill\n---\nRun parity checks.\n'
  );
  const git = (args: string[]) =>
    execFileSync('git', args, {
      cwd: repoDir,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Parity Bot',
        GIT_AUTHOR_EMAIL: 'parity@lody.test',
        GIT_COMMITTER_NAME: 'Parity Bot',
        GIT_COMMITTER_EMAIL: 'parity@lody.test',
      },
      stdio: 'ignore',
    });
  git(['init', '-b', 'main']);
  git(['add', '.']);
  git(['commit', '-m', 'initial parity commit']);
  git(['branch', 'feature/parity']);
  return repoDir;
}

const AGENT_CONFIG_PREPARE_RETRY_TIMEOUT_MS = 15_000;
const AGENT_CONFIG_PREPARE_RETRY_INTERVAL_MS = 100;

function isTransientAgentConfigPreparingResponse(saved: { status: number; json: any }): boolean {
  if (saved.status !== 200 || saved.json?.ok !== true) return false;
  const outcome = saved.json?.result?.outcome;
  return (
    outcome?.ok === false &&
    outcome?.code === 'unavailable' &&
    typeof outcome?.error === 'string' &&
    /still preparing/i.test(outcome.error)
  );
}

export async function registerMockAcpV2(
  daemon: DaemonHandle,
  dp: DataPlaneTestClient,
  agents: readonly { id: string; name: string; args: string[] }[] = [
    { id: 'cfg-parity-v2', name: 'Mock Parity V2', args: [createMockAcpV2Script(daemon.tmpRoot)] },
  ],
  options: {
    mode?: 'auto' | 'rpc';
    rpcReadyTimeoutMs?: number;
    rpcRetryIntervalMs?: number;
  } = {}
) {
  const { machineId, workspaceId } = daemon;
  const room = { scope: 'flock-doc' as const, flockDocId: `${workspaceId}:mf:${machineId}` };
  const peer = 'parity-agent-setup';
  await dp.join(workspaceId, peer, room);
  const configs = agents.map(({ id, name, args }) => ({
    id,
    machineId,
    cliType: 'custom',
    agentType: 'mock-parity-v2',
    name,
    description: 'Mock Parity V2 Agent',
    env: {},
    customAcp: { command: process.execPath, args },
  }));

  const useRpc = options.mode === 'rpc';
  if (useRpc) {
    const rpcReadyTimeoutMs = options.rpcReadyTimeoutMs ?? AGENT_CONFIG_PREPARE_RETRY_TIMEOUT_MS;
    const rpcRetryIntervalMs = options.rpcRetryIntervalMs ?? AGENT_CONFIG_PREPARE_RETRY_INTERVAL_MS;
    for (const config of configs) {
      const operationId = crypto.randomUUID();
      const deadline = Date.now() + rpcReadyTimeoutMs;
      let attempts = 0;
      while (true) {
        attempts += 1;
        const saved = await daemon.machineRpc({
          workspaceId,
          machineId,
          method: 'machine/agent-config',
          params: {
            action: 'save',
            operationId,
            expectedRevision: null,
            config,
          },
        });
        if (
          saved.status === 200 &&
          saved.json?.ok === true &&
          saved.json?.result?.outcome?.ok === true
        ) {
          break;
        }
        if (!isTransientAgentConfigPreparingResponse(saved)) {
          throw new Error(
            `Failed to save mock Agent ${config.id} (status=${saved.status}): ${JSON.stringify(saved.json)}`
          );
        }
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) {
          throw new Error(
            `Timed out after ${rpcReadyTimeoutMs}ms (${attempts} attempts) waiting for Agent store readiness while saving mock Agent ${config.id}: ${JSON.stringify(saved.json)}`
          );
        }
        await sleep(Math.min(rpcRetryIntervalMs, remainingMs));
      }
    }
  } else {
    const flock = new Flock(peer);
    for (const config of configs) flock.set(['agentConfig', config.id], config);
    dp.sendUpdate(workspaceId, peer, room, { kind: 'flock-json', bundle: flock.exportJson() });
  }

  const reader = await daemon.connectDataPlane();
  try {
    await waitUntil(async () => {
      const snapshot = await reader.join(workspaceId, 'parity-agent-reader', room);
      const catalog = new Flock('parity-agent-reader');
      if (snapshot.payload?.bundle) catalog.importJson(snapshot.payload.bundle);
      return configs.every(
        (config) => catalog.get(['agentConfig', config.id])?.agentType === config.agentType
      );
    }, 'mock Agents visible in the machine catalog');
  } finally {
    reader.close();
  }
  return room.flockDocId;
}

export function createMockAcpV2Script(dir: string): string {
  const scriptPath = path.join(dir, 'mock-acp-v2.mjs');
  const script = `
import crypto from 'node:crypto';
import fs from 'node:fs';
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
const processInstanceId = crypto.randomUUID();
const sessionOpenContexts = new Map();
function extractLodyHeader(server, headerName) {
  if (!Array.isArray(server?.headers)) return null;
  const found = server.headers.find(
    (h) => typeof h?.name === 'string' && h.name.toLowerCase() === headerName
  );
  return typeof found?.value === 'string' && found.value.trim() ? found.value.trim() : null;
}
function extractLodyEnv(server, envName) {
  if (!Array.isArray(server?.env)) return null;
  const found = server.env.find((e) => e?.name === envName);
  return typeof found?.value === 'string' && found.value.trim() ? found.value.trim() : null;
}
function recordSessionOpenContext(acpSessionId, params, openKind) {
  const servers = Array.isArray(params?.mcpServers) ? params.mcpServers : [];
  const lodyServer = servers.find((s) => s?.name === 'lody');
  const envSessionId =
    typeof process.env.LODY_SESSION_ID === 'string' && process.env.LODY_SESSION_ID.trim()
      ? process.env.LODY_SESSION_ID.trim()
      : null;
  const lodySessionId =
    extractLodyHeader(lodyServer, 'x-lody-mcp-session-id') ??
    extractLodyEnv(lodyServer, 'LODY_SESSION_ID') ??
    envSessionId;
  const lodyMachineId =
    extractLodyHeader(lodyServer, 'x-lody-mcp-machine-id') ??
    extractLodyEnv(lodyServer, 'LODY_MACHINE_ID') ??
    null;
  sessionOpenContexts.set(acpSessionId, {
    openKind,
    cwd: typeof params?.cwd === 'string' ? params.cwd : null,
    hasLodyMcp: Boolean(lodyServer),
    lodySessionId,
    lodyMachineId,
  });
}
function appendPromptTrace(entry) {
  const tracePath = process.env.PARITY_ACP_PROMPT_LOG_PATH;
  if (!tracePath) return;
  fs.appendFileSync(tracePath, JSON.stringify(entry) + '\\n', 'utf8');
}
let currentModel = 'v2-pro';
let appliedOpts = { model: 'v2-pro', mode: 'agent', reasoning_effort: 'low', 'fast-mode': 'off', plan_mode: false };
let pendingAuthId = null;
let pendingPermTimer = null;
let activeTurn = null;
let turnCounter = 0;
let resumed = false;

function configOptionsForModel(modelId) {
  const opts = [
    {
      configId: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      currentValue: appliedOpts.mode,
      options: [
        { value: 'read-only', name: 'Read-only' },
        { value: 'agent', name: 'Agent' },
      ],
    },
    {
      configId: 'plan_mode',
      name: 'Plan',
      type: 'boolean',
      currentValue: Boolean(appliedOpts.plan_mode),
    },
    {
      configId: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: modelId,
      options: [
        { value: 'v2-pro', name: 'V2 Pro' },
        { value: 'v2-mini', name: 'V2 Mini' },
      ],
    },
  ];
  if (modelId === 'v2-pro') {
    opts.push({
      configId: 'reasoning_effort',
      name: 'Reasoning effort',
      category: 'thought_level',
      type: 'select',
      currentValue: appliedOpts.reasoning_effort,
      options: [
        { value: 'low', name: 'Low' },
        { value: 'high', name: 'High' },
      ],
    });
    opts.push({
      configId: 'fast-mode',
      name: 'Speed',
      category: 'model_config',
      type: 'select',
      currentValue: appliedOpts['fast-mode'],
      options: [
        { value: 'off', name: 'Standard' },
        { value: 'fast', name: 'Fast' },
      ],
    });
  }
  return opts;
}

rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id === 'elicit-auth' && msg.result) {
    if (pendingAuthId !== null) {
      const ok = msg.result.action === 'accept' && msg.result.content?.token === 'secret-ok';
      if (ok) send({ jsonrpc: '2.0', id: pendingAuthId, result: {} });
      else send({ jsonrpc: '2.0', id: pendingAuthId, error: { code: -32000, message: 'invalid token' } });
      pendingAuthId = null;
    }
    return;
  }
  if (msg.id === 'perm-req-2' && msg.result) {
    // The first call remains blocked. Its reply is what ends the turn.
    return;
  }
  if (msg.id === 'perm-req-1' && msg.result) {
    const outcome = msg.result?.outcome?.outcome;
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'acp-v2-sess-1',
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc-perm-1',
          title: 'Run shell command',
          status: outcome === 'selected' ? 'completed' : 'failed',
          kind: 'execute',
        },
      },
    });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'acp-v2-sess-1',
        update: {
          sessionUpdate: 'agent_message_chunk',
          messageId: 'perm-reply-' + turnCounter,
          content: { type: 'text', text: 'Permission outcome=' + String(outcome)
            + (msg.result.outcome?._meta?.claudeCode?.askUserQuestion?.answers?.Database === 'Postgres' ? ' answer=Postgres' : '') },
        },
      },
    });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'acp-v2-sess-1',
        update: { sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn' },
      },
    });
    activeTurn = null;
    return;
  }
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 2,
        info: { name: 'mock-acp-v2', title: 'Mock V2', version: '2.0.0' },
        capabilities: {
          session: {
            prompt: { image: {}, embeddedContext: {} },
            mcp: { http: {}, stdio: {} },
            fork: {},
            resume: {},
            title: {},
            options: {},
          },
        },
        authMethods: [{ methodId: 'token-v2', type: 'agent', name: 'Token Auth' }],
        _meta: { steering: { supported: true } },
      },
    });
    return;
  }
  if (msg.method === 'session/options') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: { configOptions: configOptionsForModel(currentModel), availableCommands: [] },
    });
    return;
  }
  if (msg.method === 'session/new') {
    if (process.env.PARITY_MCP_DUMP_PATH && process.env.LODY_TITLE_AGENT !== '1') {
      fs.writeFileSync(process.env.PARITY_MCP_DUMP_PATH, JSON.stringify(msg.params?.mcpServers ?? [], null, 2), 'utf8');
    }
    recordSessionOpenContext('acp-v2-sess-1', msg.params, 'session/new');
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: { sessionId: 'acp-v2-sess-1', configOptions: configOptionsForModel(currentModel), availableCommands: [] },
    });
    return;
  }
  if (msg.method === 'session/resume') {
    resumed = true;
    recordSessionOpenContext(msg.params?.sessionId ?? 'acp-v2-sess-1', msg.params, 'session/resume');
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: { configOptions: configOptionsForModel(currentModel), availableCommands: [] },
    });
    return;
  }
  if (msg.method === 'session/set_config_option') {
    const cid = msg.params?.configId ?? msg.params?.id;
    const val = msg.params?.value;
    if (cid) appliedOpts[cid] = val;
    if (cid === 'model' && typeof val === 'string') currentModel = val;
    send({ jsonrpc: '2.0', id: msg.id, result: { configOptions: configOptionsForModel(currentModel) } });
    return;
  }
  if (msg.method === 'auth/login') {
    pendingAuthId = msg.id;
    send({
      jsonrpc: '2.0',
      id: 'elicit-auth',
      method: 'elicitation/create',
      params: {
        mode: 'form',
        requestId: msg.id,
        message: 'Enter parity token',
        requestedSchema: {
          type: 'object',
          title: 'Parity Auth',
          required: ['token'],
          properties: { token: { type: 'string', title: 'Token', format: 'password' } },
        },
      },
    });
    return;
  }
  if (msg.method === 'session/cancel') {
    if (pendingPermTimer) { clearTimeout(pendingPermTimer); pendingPermTimer = null; }
    if (activeTurn) {
      activeTurn = null;
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'acp-v2-sess-1',
          update: { sessionUpdate: 'state_update', state: 'idle', stopReason: 'cancelled' },
        },
      });
    }
    return;
  }
  if (msg.method === 'session/prompt') {
    turnCounter += 1;
    const blocks = Array.isArray(msg.params?.prompt) ? msg.params.prompt : [];
    const text = blocks.filter((b) => b.type === 'text').map((b) => b.text).join('\\n');
    const imageCount = blocks.filter((b) => b.type === 'image').length;
    const msgId = 'u-msg-' + turnCounter;
    activeTurn = msgId;
    const acpSid = msg.params?.sessionId ?? 'acp-v2-sess-1';
    const openCtx = sessionOpenContexts.get(acpSid) ?? null;
    const envSessionId =
      typeof process.env.LODY_SESSION_ID === 'string' && process.env.LODY_SESSION_ID.trim()
        ? process.env.LODY_SESSION_ID.trim()
        : null;
    appendPromptTrace({
      method: msg.method,
      rpcId: msg.id ?? null,
      sessionId: msg.params?.sessionId ?? null,
      lodySessionId: openCtx?.lodySessionId ?? envSessionId,
      lodyMachineId: openCtx?.lodyMachineId ?? null,
      hasLodyMcp: openCtx?.hasLodyMcp ?? false,
      cwd: openCtx?.cwd ?? null,
      sessionOpenKind: openCtx?.openKind ?? null,
      isTitleAgent: process.env.LODY_TITLE_AGENT === '1',
      pid: process.pid,
      ppid: process.ppid,
      instanceId: processInstanceId,
      turnCounter,
      resumed,
      blocks: blocks.map((b) =>
        b && b.type === 'text'
          ? { type: 'text', text: String(b.text ?? '') }
          : b && b.type === 'image'
            ? { type: 'image', mimeType: b.mimeType, data: b.data }
            : { type: b?.type ?? 'unknown' }
      ),
      text,
      receivedAtMs: Date.now(),
    });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: 'acp-v2-sess-1', update: { sessionUpdate: 'state_update', state: 'running' } },
    });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: 'acp-v2-sess-1', update: { sessionUpdate: 'user_message_chunk', messageId: msgId, content: { type: 'text', text } } },
    });
    send({ jsonrpc: '2.0', id: msg.id, result: { messageId: msgId } });

    if (text.includes('HOLD_FOR_CANCEL')) {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'acp-v2-sess-1',
          update: {
            sessionUpdate: 'agent_thought_chunk',
            messageId: 'hold-th-' + turnCounter,
            content: { type: 'text', text: 'HOLDING_TURN' },
          },
        },
      });
      return;
    }
    if (text.includes('NEED_PERMISSION')) {
      const plan = text.includes('NEED_PERMISSION plan');
      const question = text.includes('NEED_PERMISSION question');
      const parallel = text.includes('NEED_PERMISSION parallel');
      const title = plan ? 'Approve implementation plan' : question ? 'Choose a database' : 'Run shell command';
      const kind = plan ? 'switch_mode' : question ? 'think' : 'execute';
      const meta = question ? {
        claudeCode: {
          requestType: 'askUserQuestion',
          askUserQuestion: {
            version: 1,
            allowCustomAnswer: true,
            questions: [{
              question: 'Which database?', header: 'Database',
              options: [{ label: 'Postgres', description: 'PostgreSQL' }], multiSelect: false,
            }],
          },
        },
      } : undefined;
      for (const n of parallel ? [1,2] : [1]) {
        const toolCall = {
          toolCallId: 'tc-perm-' + n, title, status: 'pending', kind,
          ...(plan ? {rawInput: {plan: 'Use Postgres'}} : {}),
        };
        send({
          jsonrpc: '2.0', method: 'session/update',
          params: {
            sessionId: 'acp-v2-sess-1',
            update: {sessionUpdate: 'tool_call_update', ...toolCall},
          },
        });
        send({
          jsonrpc: '2.0', id: 'perm-req-' + n, method: 'session/request_permission',
          params: {
            sessionId: 'acp-v2-sess-1', title, _meta: meta,
            subject: { type: 'tool_call', toolCall },
            options: [
              { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
              { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
            ],
          },
        });
      }
      return;
    }

    setTimeout(() => {
      if (activeTurn !== msgId) return;
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'acp-v2-sess-1',
          update: { sessionUpdate: 'agent_thought_chunk', messageId: 'th-msg-' + turnCounter, content: { type: 'text', text: 'thought:' + text } },
        },
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'acp-v2-sess-1',
          update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-' + turnCounter, title: 'Inspect workspace', status: 'completed', kind: 'read' },
        },
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'acp-v2-sess-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            messageId: 'a-msg-' + turnCounter,
            content: {
              type: 'text',
              text: 'reply(turn=' + turnCounter + ',resumed=' + resumed + ',model=' + appliedOpts.model + ',effort=' + appliedOpts.reasoning_effort + ',fast=' + appliedOpts['fast-mode'] + ',images=' + imageCount + '): ' + text,
            },
          },
        },
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'acp-v2-sess-1',
          update: { sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn' },
        },
      });
      activeTurn = null;
    }, 25);
  }
});
`;
  fs.writeFileSync(scriptPath, script, 'utf8');
  return scriptPath;
}
