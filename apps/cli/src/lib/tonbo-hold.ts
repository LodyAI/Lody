import fs from 'node:fs';
import http from 'node:http';

export const DEFAULT_TONBO_HOLD_SOCKET = '/run/tonbo-hold.sock';
export const DEFAULT_TONBO_HOLD_TTL_SECONDS = 300;
export const MIN_TONBO_HOLD_TTL_SECONDS = 60;
export const MAX_TONBO_HOLD_TTL_SECONDS = 3_600;
export const DEFAULT_TONBO_HOLD_IDLE_MS = 300_000;
export const DEFAULT_TONBO_HOLD_RENEW_INTERVAL_MS = 60_000;
export const MIN_TONBO_HOLD_RENEW_INTERVAL_MS = 15_000;
export const DEFAULT_TONBO_HOLD_REQUEST_TIMEOUT_MS = 5_000;
const TONBO_HOLD_PATH = '/holds/lody-active';

export type TonboHoldLogger = {
  debug: (message: string, ...args: unknown[]) => void;
  warn: (message: string, ...args: unknown[]) => void;
};

export type TonboHoldTimers = {
  now: () => number;
  setTimeout: (fn: () => void, ms: number) => ReturnType<typeof globalThis.setTimeout>;
  clearTimeout: (handle: ReturnType<typeof globalThis.setTimeout>) => void;
  setInterval: (fn: () => void, ms: number) => ReturnType<typeof globalThis.setInterval>;
  clearInterval: (handle: ReturnType<typeof globalThis.setInterval>) => void;
};

export interface TonboHoldHandle {
  readonly isEnabled: boolean;
  markActivity(reason?: string): void;
  beginWork(id: string): void;
  endWork(id: string): void;
  withWork<T>(id: string, fn: () => Promise<T>): Promise<T>;
}

export const noopTonboHoldHandle: TonboHoldHandle = {
  isEnabled: false,
  markActivity: () => {},
  beginWork: () => {},
  endWork: () => {},
  withWork: async (_id, fn) => await fn(),
};

export interface TonboHoldManagerOptions {
  socketPath?: string;
  ttlSeconds?: number;
  idleWindowMs?: number;
  renewIntervalMs?: number;
  requestTimeoutMs?: number;
  enabled?: boolean;
  logger?: TonboHoldLogger;
  timers?: TonboHoldTimers;
  env?: NodeJS.ProcessEnv;
}

export function resolveTonboHoldSocketPath(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.LODY_TONBO_HOLD_SOCKET?.trim();
  return configured || DEFAULT_TONBO_HOLD_SOCKET;
}

export function resolveTonboHoldTtlSeconds(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.LODY_TONBO_HOLD_TTL_SECONDS?.trim();
  if (!raw) return DEFAULT_TONBO_HOLD_TTL_SECONDS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return DEFAULT_TONBO_HOLD_TTL_SECONDS;
  return Math.min(
    MAX_TONBO_HOLD_TTL_SECONDS,
    Math.max(MIN_TONBO_HOLD_TTL_SECONDS, Math.round(parsed))
  );
}

export function resolveTonboHoldIdleWindowMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.LODY_TONBO_HOLD_IDLE_MS?.trim();
  if (!raw) return DEFAULT_TONBO_HOLD_IDLE_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_TONBO_HOLD_IDLE_MS;
  return Math.round(parsed);
}

export function resolveTonboHoldRenewIntervalMs(ttlSeconds: number): number {
  const normalizedTtl = clampTtlSeconds(ttlSeconds);
  return Math.min(
    DEFAULT_TONBO_HOLD_RENEW_INTERVAL_MS,
    Math.max(MIN_TONBO_HOLD_RENEW_INTERVAL_MS, Math.floor((normalizedTtl * 1000) / 3))
  );
}

function clampTtlSeconds(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_TONBO_HOLD_TTL_SECONDS;
  return Math.min(
    MAX_TONBO_HOLD_TTL_SECONDS,
    Math.max(MIN_TONBO_HOLD_TTL_SECONDS, Math.round(value))
  );
}

function isUnixSocketPresent(socketPath: string): boolean {
  try {
    return fs.statSync(socketPath).isSocket();
  } catch {
    return false;
  }
}

const defaultTimers: TonboHoldTimers = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle),
  setInterval: (fn, ms) => globalThis.setInterval(fn, ms),
  clearInterval: (handle) => globalThis.clearInterval(handle),
};

function unrefTimer(handle: { unref?: () => unknown }): void {
  handle.unref?.();
}

/**
 * Keeps a Tonbo guest wake-hold (`/holds/lody-active`) alive while agent turns
 * or recent user/RPC activity are ongoing, and releases it once the machine
 * becomes idle or shuts down so Tonbo can suspend compute cleanly.
 */
export class TonboHoldManager implements TonboHoldHandle {
  readonly isEnabled: boolean;
  readonly socketPath: string;
  readonly ttlSeconds: number;
  readonly idleWindowMs: number;
  readonly renewIntervalMs: number;
  private readonly requestTimeoutMs: number;
  private readonly logger?: TonboHoldLogger;
  private readonly timers: TonboHoldTimers;

  private readonly activeWorkIds = new Set<string>();
  private lastActivityAtMs: number | null = null;
  private desiredHold = false;
  private held = false;
  private putAttempted = false;
  private stopped = false;
  private stopPromise: Promise<void> | null = null;
  private renewTimer: ReturnType<typeof globalThis.setInterval> | null = null;
  private idleTimer: ReturnType<typeof globalThis.setTimeout> | null = null;
  private opChain: Promise<void> = Promise.resolve();
  private reconcileQueued = false;
  private hasLoggedSocketError = false;

  constructor(options: TonboHoldManagerOptions = {}) {
    const env = options.env ?? process.env;
    this.socketPath = options.socketPath ?? resolveTonboHoldSocketPath(env);
    this.ttlSeconds =
      options.ttlSeconds !== undefined
        ? clampTtlSeconds(options.ttlSeconds)
        : resolveTonboHoldTtlSeconds(env);
    this.idleWindowMs =
      options.idleWindowMs !== undefined &&
      Number.isFinite(options.idleWindowMs) &&
      options.idleWindowMs >= 0
        ? Math.round(options.idleWindowMs)
        : resolveTonboHoldIdleWindowMs(env);
    this.renewIntervalMs = Math.max(
      1,
      Math.round(options.renewIntervalMs ?? resolveTonboHoldRenewIntervalMs(this.ttlSeconds))
    );
    this.requestTimeoutMs = Math.max(
      100,
      Math.round(options.requestTimeoutMs ?? DEFAULT_TONBO_HOLD_REQUEST_TIMEOUT_MS)
    );
    this.logger = options.logger;
    this.timers = options.timers ?? defaultTimers;
    this.isEnabled = options.enabled ?? isUnixSocketPresent(this.socketPath);
  }

  markActivity(_reason?: string): void {
    if (!this.isEnabled || this.stopped) return;
    this.lastActivityAtMs = this.timers.now();
    if (this.activeWorkIds.size === 0 && this.idleWindowMs === 0) {
      return;
    }
    this.desiredHold = true;
    this.ensureRenewTimer();
    if (!this.held) {
      this.scheduleReconcile(false);
    }
    if (this.activeWorkIds.size === 0) {
      this.rescheduleIdleTimer();
    }
  }

  beginWork(id: string): void {
    if (!this.isEnabled || this.stopped) return;
    this.activeWorkIds.add(id);
    this.lastActivityAtMs = this.timers.now();
    this.clearIdleTimer();
    this.desiredHold = true;
    this.ensureRenewTimer();
    if (!this.held) {
      this.scheduleReconcile(false);
    }
  }

  endWork(id: string): void {
    if (!this.isEnabled || this.stopped) return;
    if (!this.activeWorkIds.delete(id)) return;
    this.lastActivityAtMs = this.timers.now();
    if (this.activeWorkIds.size > 0) return;

    if (this.idleWindowMs === 0) {
      this.handleIdleExpired();
      return;
    }
    this.rescheduleIdleTimer();
  }

  async withWork<T>(id: string, fn: () => Promise<T>): Promise<T> {
    this.beginWork(id);
    try {
      return await fn();
    } finally {
      this.endWork(id);
    }
  }

  /** Wait for any queued hold HTTP calls to settle; primarily for tests. */
  async flush(): Promise<void> {
    await this.opChain;
  }

  async stop(): Promise<void> {
    if (!this.isEnabled) return;
    if (this.stopPromise) return await this.stopPromise;

    this.stopped = true;
    this.activeWorkIds.clear();
    this.desiredHold = false;
    this.clearRenewTimer();
    this.clearIdleTimer();

    this.stopPromise = this.enqueueOp(async () => {
      if (this.held || this.putAttempted) {
        await this.sendDelete();
      }
      this.held = false;
      this.putAttempted = false;
    });
    return await this.stopPromise;
  }

  private shouldHold(nowMs: number = this.timers.now()): boolean {
    if (this.stopped) return false;
    if (this.activeWorkIds.size > 0) return true;
    if (this.lastActivityAtMs === null) return false;
    return nowMs - this.lastActivityAtMs < this.idleWindowMs;
  }

  private ensureRenewTimer(): void {
    if (this.renewTimer || this.stopped) return;
    this.renewTimer = this.timers.setInterval(() => {
      this.onRenewTick();
    }, this.renewIntervalMs);
    unrefTimer(this.renewTimer);
  }

  private clearRenewTimer(): void {
    if (!this.renewTimer) return;
    this.timers.clearInterval(this.renewTimer);
    this.renewTimer = null;
  }

  private clearIdleTimer(): void {
    if (!this.idleTimer) return;
    this.timers.clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  private rescheduleIdleTimer(): void {
    this.clearIdleTimer();
    if (this.stopped || this.activeWorkIds.size > 0 || this.lastActivityAtMs === null) {
      return;
    }
    const remainingMs = Math.max(0, this.lastActivityAtMs + this.idleWindowMs - this.timers.now());
    this.idleTimer = this.timers.setTimeout(() => {
      this.idleTimer = null;
      this.handleIdleExpired();
    }, remainingMs);
    unrefTimer(this.idleTimer);
  }

  private onRenewTick(): void {
    if (this.stopped) return;
    if (!this.shouldHold()) {
      this.handleIdleExpired();
      return;
    }
    this.desiredHold = true;
    this.scheduleReconcile(true);
  }

  private handleIdleExpired(): void {
    if (this.stopped || this.activeWorkIds.size > 0) return;
    if (
      this.lastActivityAtMs !== null &&
      this.timers.now() - this.lastActivityAtMs < this.idleWindowMs
    ) {
      this.rescheduleIdleTimer();
      return;
    }
    this.clearRenewTimer();
    this.desiredHold = false;
    this.scheduleReconcile(false);
  }

  private scheduleReconcile(forceRenew: boolean): void {
    if (!forceRenew && this.reconcileQueued) return;
    if (!forceRenew) {
      this.reconcileQueued = true;
    }
    void this.enqueueOp(async () => {
      if (!forceRenew) {
        this.reconcileQueued = false;
      }
      if (this.stopped) return;
      if (this.desiredHold) {
        if (!this.shouldHold()) {
          this.desiredHold = false;
          this.clearRenewTimer();
          if (this.held) {
            await this.sendDelete();
          }
          return;
        }
        if (!this.held || forceRenew) {
          await this.sendPut();
        }
        return;
      }
      if (this.held) {
        await this.sendDelete();
      }
    });
  }

  private enqueueOp(op: () => Promise<void>): Promise<void> {
    const next = this.opChain.then(op, op);
    this.opChain = next.catch(() => undefined);
    return next;
  }

  private async sendPut(): Promise<void> {
    this.putAttempted = true;
    const ok = await this.requestSocket('PUT', JSON.stringify({ seconds: this.ttlSeconds }));
    if (ok) {
      this.held = true;
      this.hasLoggedSocketError = false;
    }
  }

  private async sendDelete(): Promise<void> {
    const ok = await this.requestSocket('DELETE');
    if (ok) {
      this.held = false;
      this.putAttempted = false;
      this.hasLoggedSocketError = false;
    }
  }

  private requestSocket(method: 'PUT' | 'DELETE', body?: string): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (ok: boolean, detail?: string) => {
        if (settled) return;
        settled = true;
        if (!ok && detail) {
          this.logSocketError(method, detail);
        }
        resolve(ok);
      };

      try {
        const req = http.request(
          {
            socketPath: this.socketPath,
            host: 'tonbo',
            path: TONBO_HOLD_PATH,
            method,
            agent: false,
            headers: body
              ? {
                  Host: 'tonbo',
                  'Content-Type': 'application/json',
                  'Content-Length': Buffer.byteLength(body),
                }
              : {
                  Host: 'tonbo',
                },
          },
          (res) => {
            res.resume();
            const status = res.statusCode ?? 0;
            if (status >= 200 && status < 300) {
              this.logger?.debug(`[tonbo-hold] ${method} ${TONBO_HOLD_PATH} -> ${status}`);
              finish(true);
            } else {
              finish(false, `HTTP ${status}`);
            }
          }
        );

        req.setTimeout(this.requestTimeoutMs, () => {
          req.destroy(new Error(`Timed out after ${this.requestTimeoutMs}ms`));
        });

        req.on('error', (error) => {
          finish(false, error.message);
        });

        if (body) {
          req.write(body);
        }
        req.end();
      } catch (error) {
        finish(false, error instanceof Error ? error.message : String(error));
      }
    });
  }

  private logSocketError(method: 'PUT' | 'DELETE', detail: string): void {
    const message = `[tonbo-hold] ${method} ${TONBO_HOLD_PATH} failed (${this.socketPath}): ${detail}`;
    if (!this.hasLoggedSocketError) {
      this.hasLoggedSocketError = true;
      this.logger?.warn(message);
      return;
    }
    this.logger?.debug(message);
  }
}
