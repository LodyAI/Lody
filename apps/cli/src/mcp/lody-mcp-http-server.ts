import path from 'node:path';
import { getCliNodeExecutable, getSeaContext } from '@/lib/managed-daemon-release';
import { toShared } from '@/platform/process-options';
import type { ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import type { Readable } from 'node:stream';
import { Logger } from '@/utils/logger';
import { formatErrorMessage } from '@/utils/format-error';
import { withDaemonMallocArenaLimit } from '@/utils/malloc-arena';
import { startProcessLegacy, type ProcessHandleLegacy } from '@lody/shared/node/process';

import {
  MCP_HTTP_PREFERRED_PORT_ENV,
  MCP_HTTP_TOKEN_ENV,
  McpHttpHostHandshakeSchema,
  type LodyMcpHttpEndpoint,
} from './lody-mcp-http-protocol';

/**
 * Daemon-side supervisor for the shared MCP HTTP host subprocess
 * (`lody __internal lody-mcp-http-host`, see `lody-mcp-http-host.ts`).
 *
 * The host is one subprocess per daemon — NOT in-daemon (MCP tools do
 * synchronous SQLite and one-shot workspace-manager work that must never
 * share the daemon event loop; `operation-store.ts` makes that contract
 * explicit) and NOT per-session (that is the 250–410MB-per-session shape this
 * replaces).
 *
 * The supervisor owns the bearer token and preferred port so a crashed host
 * restarts with the SAME endpoint identity: agent sessions bake the URL and
 * token into their MCP config at ACP session creation and cannot be updated
 * afterwards. While the host is down (or cooling down after repeated failures),
 * `getLodyMcpHttpEndpoint()` returns null and new sessions fall back to the
 * per-session stdio MCP entry.
 *
 * Startup is deliberately not awaited into the daemon's local-ready path:
 * sessions racing the first ~1s of host boot simply get stdio.
 */

const HANDSHAKE_TIMEOUT_MS = 15_000;
const MAX_RESTART_ATTEMPTS = 10;
/** An exit after this much uptime resets the restart budget. */
const STABLE_UPTIME_MS = 30_000;
/** Cooldown after exhausting consecutive restart attempts before retrying again. */
const RESTART_COOLDOWN_MS = 5 * 60_000;
const BACKOFF_BASE_MS = 1_000;
const BACKOFF_MAX_MS = 30_000;
const SIGTERM_GRACE_MS = 5_000;
/** Bound on waiting for a SIGKILLed host to be reaped. */
const SIGKILL_WAIT_MS = 5_000;
/**
 * Host exit codes that mean "this environment can never serve HTTP MCP"
 * (missing token wiring, unreadable /proc/net/tcp). Restarting cannot help.
 */
const PERMANENT_EXIT_CODES = new Set([2, 3]);

export interface McpHttpHostSupervisorOptions {
  readonly logger: Logger;
  readonly cliEntrypoint?: string | null;
  readonly spawnHost?: (
    cliEntrypoint: string,
    env: { token: string; preferredPort: number }
  ) => ProcessHandleLegacy;
  readonly handshakeTimeoutMs?: number;
  readonly stableUptimeMs?: number;
  readonly maxRestartAttempts?: number;
  readonly restartCooldownMs?: number;
  readonly backoffBaseMs?: number;
  readonly backoffMaxMs?: number;
  readonly now?: () => number;
}

function resolveDefaultCliEntrypoint(): string | undefined {
  const sea = getSeaContext();
  if (sea) {
    return path.join(sea.releaseDir, 'index.js');
  }
  return process.argv[1];
}

export class McpHttpHostSupervisor {
  private readonly logger: Logger;
  private readonly token = randomBytes(32).toString('base64url');
  private readonly cliEntrypointOverride: string | null | undefined;
  private readonly spawnHostOverride?: McpHttpHostSupervisorOptions['spawnHost'];
  private readonly handshakeTimeoutMs: number;
  private readonly stableUptimeMs: number;
  private readonly maxRestartAttempts: number;
  private readonly restartCooldownMs: number;
  private readonly backoffBaseMs: number;
  private readonly backoffMaxMs: number;
  private readonly now: () => number;
  private host: ProcessHandleLegacy | null = null;
  private endpoint: LodyMcpHttpEndpoint | null = null;
  private lastPort = 0;
  private attempts = 0;
  private stopping = false;
  private wakeBackoffSleep: (() => void) | null = null;

  constructor(options: McpHttpHostSupervisorOptions) {
    this.logger = options.logger;
    this.cliEntrypointOverride = options.cliEntrypoint;
    this.spawnHostOverride = options.spawnHost;
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? HANDSHAKE_TIMEOUT_MS;
    this.stableUptimeMs = options.stableUptimeMs ?? STABLE_UPTIME_MS;
    this.maxRestartAttempts = options.maxRestartAttempts ?? MAX_RESTART_ATTEMPTS;
    this.restartCooldownMs = options.restartCooldownMs ?? RESTART_COOLDOWN_MS;
    this.backoffBaseMs = options.backoffBaseMs ?? BACKOFF_BASE_MS;
    this.backoffMaxMs = options.backoffMaxMs ?? BACKOFF_MAX_MS;
    this.now = options.now ?? Date.now;
  }

  getEndpoint(): LodyMcpHttpEndpoint | null {
    return this.endpoint;
  }

  async run(): Promise<void> {
    const cliEntrypoint =
      this.cliEntrypointOverride !== undefined
        ? this.cliEntrypointOverride
        : resolveDefaultCliEntrypoint();
    if (!cliEntrypoint) {
      this.logger.warn('[mcp-http] no CLI entrypoint to spawn the host; stdio MCP only');
      return;
    }
    while (!this.stopping) {
      const startedAtMs = this.now();
      let handshaked = false;
      let exitCode: number | null = null;
      let exitSignal: NodeJS.Signals | null = null;
      let hostPid: number | undefined;
      try {
        const host = this.spawnHost(cliEntrypoint);
        this.host = host;
        if (this.stopping) {
          await this.forceStop(host);
          this.host = null;
          return;
        }
        const { child } = host;
        hostPid = child.pid;
        const port = await this.readHandshake(child);
        if (this.stopping) {
          await this.forceStop(host);
          this.host = null;
          return;
        }
        handshaked = true;
        this.lastPort = port;
        this.endpoint = { url: `http://127.0.0.1:${port}/mcp`, token: this.token };
        this.logger.info(`[mcp-http] host serving on ${this.endpoint.url} (pid=${hostPid})`);
        // Await `host.exited` (wired synchronously at spawn time) instead of
        // `once(child, 'exit')`: if the host exited in the microtask gap after
        // writing its handshake line, `once` would hang forever and never restart.
        const exited = await host.exited;
        exitCode = exited.code;
        exitSignal = exited.signal;
      } catch (error) {
        if (!this.stopping) {
          this.logger.warn(`[mcp-http] host start failed: ${formatErrorMessage(error)}`);
        }
        const failed = this.host;
        // A handshake timeout or invalid handshake rejects at once: SIGKILL the
        // host and wait for it to be gone, so the trace below reports how it
        // ended and the next host never overlaps a dying one. A host that
        // already exited (or never spawned) has nothing left to end.
        if (failed) {
          await this.forceStop(failed);
        }
        exitCode = failed?.child.exitCode ?? null;
        exitSignal = failed?.child.signalCode ?? null;
      }
      const uptimeMs = Math.max(0, this.now() - startedAtMs);
      if (!this.stopping) {
        this.logger.warn(
          `[mcp-http] host pid=${hostPid ?? '?'} ended (code=${exitCode} signal=${
            exitSignal ?? 'none'
          } handshaked=${handshaked} uptimeMs=${uptimeMs})`
        );
      }
      this.endpoint = null;
      this.host = null;
      if (this.stopping) {
        return;
      }
      if (!handshaked && exitCode !== null && PERMANENT_EXIT_CODES.has(exitCode)) {
        this.logger.warn(
          `[mcp-http] host reported a permanent environment failure (exit ${exitCode}); stdio MCP only`
        );
        return;
      }
      this.attempts = uptimeMs >= this.stableUptimeMs ? 1 : this.attempts + 1;
      if (this.attempts > this.maxRestartAttempts) {
        this.logger.error(
          `[mcp-http] host failed ${this.maxRestartAttempts} consecutive times; falling back to stdio MCP and retrying in ${this.restartCooldownMs}ms`
        );
        this.attempts = 0;
        await this.interruptibleSleep(this.restartCooldownMs);
        continue;
      }
      const backoffMs = Math.min(this.backoffBaseMs * 2 ** (this.attempts - 1), this.backoffMaxMs);
      this.logger.info(
        `[mcp-http] host exited (code=${exitCode}); restarting in ${backoffMs}ms (attempt ${this.attempts})`
      );
      await this.interruptibleSleep(backoffMs);
    }
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.endpoint = null;
    this.wakeBackoffSleep?.();
    const host = this.host;
    if (!host) {
      return;
    }
    await this.endHost(host, { graceMs: SIGTERM_GRACE_MS, killWaitMs: SIGKILL_WAIT_MS });
  }

  private async forceStop(host: ProcessHandleLegacy): Promise<void> {
    await this.endHost(host, { graceMs: 0, killWaitMs: SIGKILL_WAIT_MS });
  }

  private async endHost(
    host: ProcessHandleLegacy,
    policy: Parameters<ProcessHandleLegacy['terminate']>[0]
  ): Promise<void> {
    try {
      await host.terminate(policy);
    } catch (error) {
      this.logger.warn(
        `[mcp-http] host pid=${host.child.pid ?? '?'} did not stop: ${formatErrorMessage(error)}`
      );
    }
  }

  private spawnHost(cliEntrypoint: string): ProcessHandleLegacy {
    if (this.spawnHostOverride) {
      return this.spawnHostOverride(cliEntrypoint, {
        token: this.token,
        preferredPort: this.lastPort,
      });
    }
    return startProcessLegacy(
      {
        command: getCliNodeExecutable(),
        args: [cliEntrypoint, '__internal', 'lody-mcp-http-host'],
        options: {
          // stdin held open as the daemon-death signal; fd 3 is the handshake
          // pipe. The token goes through the environment (owner-readable only),
          // never through argv.
          stdio: ['pipe', 'ignore', 'pipe', 'pipe'],
          env: {
            ...withDaemonMallocArenaLimit(process.env),
            [MCP_HTTP_TOKEN_ENV]: this.token,
            [MCP_HTTP_PREFERRED_PORT_ENV]: String(this.lastPort),
          },
          windowsHide: true,
        },
        processGroup: false,
        onSpawned: (child) => {
          child.stderr?.setEncoding('utf8');
          child.stderr?.on('data', (chunk: string) => {
            const text = chunk.trim();
            if (text) {
              this.logger.debug(`[mcp-http] host stderr: ${text.slice(0, 2_000)}`);
            }
          });
        },
      },
      toShared()
    );
  }

  private async readHandshake(child: ChildProcess): Promise<number> {
    const handshakePipe = child.stdio[3] as Readable | null | undefined;
    if (!handshakePipe) {
      throw new Error('host handshake pipe missing');
    }
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(
        `host exited before handshake (code=${child.exitCode} signal=${child.signalCode ?? 'none'})`
      );
    }
    return await new Promise<number>((resolve, rejectPromise) => {
      let buffer = '';
      let settled = false;
      const settle = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        handshakePipe.removeListener('data', onData);
        handshakePipe.removeListener('end', onPipeClosed);
        handshakePipe.removeListener('close', onPipeClosed);
        handshakePipe.removeListener('error', onPipeError);
        child.removeListener('exit', onExit);
        fn();
      };
      const armedAtMs = this.now();
      const timer = setTimeout(() => {
        // A timer that fires far past its deadline means THIS event loop was
        // blocked: timers run before pending pipe I/O, so the host may already
        // have answered. Record the lateness so a stalled parent is not misread
        // as a broken host.
        const elapsedMs = this.now() - armedAtMs;
        settle(() =>
          rejectPromise(
            new Error(
              `host handshake timed out (pid=${child.pid ?? '?'} elapsedMs=${elapsedMs} timeoutMs=${this.handshakeTimeoutMs} timerLateMs=${
                elapsedMs - this.handshakeTimeoutMs
              } partialHandshakeBytes=${buffer.length}); killing with SIGKILL`
            )
          )
        );
      }, this.handshakeTimeoutMs);
      const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
        settle(() =>
          rejectPromise(
            new Error(`host exited before handshake (code=${code} signal=${signal ?? 'none'})`)
          )
        );
      };
      const onPipeClosed = () => {
        settle(() =>
          rejectPromise(
            new Error(
              `host closed handshake pipe before listening (partialHandshakeBytes=${buffer.length})`
            )
          )
        );
      };
      const onPipeError = (error: Error) => {
        settle(() =>
          rejectPromise(new Error(`host handshake pipe error: ${formatErrorMessage(error)}`))
        );
      };
      const onData = (chunk: Buffer | string) => {
        buffer += chunk.toString();
        const newline = buffer.indexOf('\n');
        if (newline < 0) return;
        try {
          const parsed = McpHttpHostHandshakeSchema.parse(JSON.parse(buffer.slice(0, newline)));
          settle(() => resolve(parsed.port));
        } catch (error) {
          settle(() =>
            rejectPromise(new Error(`invalid host handshake: ${formatErrorMessage(error)}`))
          );
        }
      };
      handshakePipe.setEncoding('utf8');
      handshakePipe.on('data', onData);
      handshakePipe.once('end', onPipeClosed);
      handshakePipe.once('close', onPipeClosed);
      handshakePipe.once('error', onPipeError);
      child.once('exit', onExit);
      if (handshakePipe.readableEnded || handshakePipe.destroyed) {
        onPipeClosed();
      }
    });
  }

  private interruptibleSleep(ms: number): Promise<void> {
    if (this.stopping) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.wakeBackoffSleep = null;
        resolve();
      }, ms);
      timer.unref?.();
      this.wakeBackoffSleep = () => {
        clearTimeout(timer);
        this.wakeBackoffSleep = null;
        resolve();
      };
    });
  }
}

let supervisorInstance: McpHttpHostSupervisor | null = null;
let supervisorLoop: Promise<void> | null = null;

export const getLodyMcpHttpEndpoint = (): LodyMcpHttpEndpoint | null =>
  supervisorInstance?.getEndpoint() ?? null;

export async function startLodyMcpHttpServer(options: McpHttpHostSupervisorOptions): Promise<void> {
  if (supervisorInstance) {
    return;
  }
  if (process.env.LODY_MCP_HTTP_DISABLED === '1') {
    options.logger.info('[mcp-http] disabled via LODY_MCP_HTTP_DISABLED; using stdio MCP only');
    return;
  }
  const supervisor = new McpHttpHostSupervisor(options);
  supervisorInstance = supervisor;
  // Deliberately not awaited: the daemon's local-ready path must not wait for
  // a child CLI bundle to boot. Sessions racing the handshake get stdio.
  const loop = supervisor
    .run()
    .catch((error: unknown) => {
      options.logger.error(`[mcp-http] supervisor crashed: ${formatErrorMessage(error)}`);
    })
    .finally(() => {
      if (supervisorInstance === supervisor) {
        supervisorInstance = null;
      }
      if (supervisorLoop === loop) {
        supervisorLoop = null;
      }
    });
  supervisorLoop = loop;
}

export async function stopLodyMcpHttpServer(): Promise<void> {
  const supervisor = supervisorInstance;
  const loop = supervisorLoop;
  if (!supervisor) {
    return;
  }
  supervisorInstance = null;
  supervisorLoop = null;
  // Awaiting the loop after stop() covers the in-flight-start race: a child
  // mid-handshake is killed by stop(), and the loop observes `stopping`
  // before it could install a fresh listener.
  await supervisor.stop();
  if (loop) {
    await loop;
  }
}
