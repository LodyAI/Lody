import fs from 'node:fs';
import http from 'node:http';

export const DEFAULT_TONBO_HOLD_SOCKET = '/run/tonbo-hold.sock';
export const DEFAULT_TONBO_HOLD_TTL_SECONDS = 600;
export const MIN_TONBO_HOLD_TTL_SECONDS = 60;
export const MAX_TONBO_HOLD_TTL_SECONDS = 3_600;
export const DEFAULT_TONBO_HOLD_IDLE_MS = 600_000;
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
  holdPath?: string;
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

type HoldState =
  | { kind: 'idle' }
  | { kind: 'holding_active' }
  | { kind: 'holding_idle_window'; expiresAtMs: number }
  | { kind: 'stopped' };

type RemoteHoldState = 'absent' | 'present' | 'unknown';

function wantsHold(state: HoldState): boolean {
  return state.kind === 'holding_active' || state.kind === 'holding_idle_window';
}

/**
 * Keeps a Tonbo guest wake-hold (`/holds/lody-active`) alive while agent turns
 * or recent user/RPC activity are ongoing, and releases it once the machine
 * becomes idle or shuts down so Tonbo can suspend compute cleanly.
 */
export class TonboHoldManager implements TonboHoldHandle {
  readonly isEnabled: boolean;
  readonly socketPath: string;
  readonly holdPath: string;
  readonly ttlSeconds: number;
  readonly idleWindowMs: number;
  readonly renewIntervalMs: number;
  private readonly requestTimeoutMs: number;
  private readonly logger?: TonboHoldLogger;
  private readonly timers: TonboHoldTimers;

  private readonly activeWorkIds = new Set<string>();
  private state: HoldState = { kind: 'idle' };
  private remoteHold: RemoteHoldState = 'absent';
  private stopPromise: Promise<void> | null = null;
  private renewTimer: ReturnType<typeof globalThis.setInterval> | null = null;
  private idleTimer: ReturnType<typeof globalThis.setTimeout> | null = null;
  private opChain: Promise<void> = Promise.resolve();
  private reconcileQueued = false;
  private hasLoggedSocketError = false;

  constructor(options: TonboHoldManagerOptions = {}) {
    const env = options.env ?? process.env;
    this.socketPath = options.socketPath ?? resolveTonboHoldSocketPath(env);
    const configuredHoldPath = options.holdPath?.trim();
    this.holdPath = configuredHoldPath
      ? configuredHoldPath.startsWith('/')
        ? configuredHoldPath
        : `/holds/${configuredHoldPath}`
      : TONBO_HOLD_PATH;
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
    if (!this.isEnabled || this.state.kind === 'stopped') return;
    if (this.activeWorkIds.size > 0) {
      this.transitionTo({ kind: 'holding_active' });
      return;
    }
    if (this.idleWindowMs === 0) return;
    this.transitionTo({
      kind: 'holding_idle_window',
      expiresAtMs: this.timers.now() + this.idleWindowMs,
    });
  }

  beginWork(id: string): void {
    if (!this.isEnabled || this.state.kind === 'stopped') return;
    this.activeWorkIds.add(id);
    this.transitionTo({ kind: 'holding_active' });
  }

  endWork(id: string): void {
    if (!this.isEnabled || this.state.kind === 'stopped') return;
    if (!this.activeWorkIds.delete(id)) return;
    if (this.activeWorkIds.size > 0) return;

    if (this.idleWindowMs === 0) {
      this.transitionTo({ kind: 'idle' });
      return;
    }
    this.transitionTo({
      kind: 'holding_idle_window',
      expiresAtMs: this.timers.now() + this.idleWindowMs,
    });
  }

  async withWork<T>(id: string, fn: () => Promise<T>): Promise<T> {
    this.beginWork(id);
    try {
      return await fn();
    } finally {
      this.endWork(id);
    }
  }

  /** Wait for any queued hold HTTP calls (including follow-up reconciles) to settle; primarily for tests. */
  async flush(): Promise<void> {
    while (true) {
      const current = this.opChain;
      await current;
      if (this.opChain === current) {
        return;
      }
    }
  }

  async stop(): Promise<void> {
    if (!this.isEnabled) return;
    if (this.stopPromise) return await this.stopPromise;

    this.activeWorkIds.clear();
    this.state = { kind: 'stopped' };
    this.clearRenewTimer();
    this.clearIdleTimer();

    this.stopPromise = this.enqueueOp(async () => {
      if (this.remoteHold !== 'absent') {
        await this.sendDelete();
      }
      this.remoteHold = 'absent';
    });
    return await this.stopPromise;
  }

  private transitionTo(next: HoldState, options?: { forceRenew?: boolean }): void {
    if (this.state.kind === 'stopped') return;
    this.state = next;

    switch (next.kind) {
      case 'idle':
        this.clearRenewTimer();
        this.clearIdleTimer();
        break;
      case 'holding_active':
        this.clearIdleTimer();
        this.ensureRenewTimer();
        break;
      case 'holding_idle_window':
        this.ensureRenewTimer();
        this.rescheduleIdleTimer(next.expiresAtMs);
        break;
      case 'stopped':
        this.clearRenewTimer();
        this.clearIdleTimer();
        return;
    }

    const forceRenew = options?.forceRenew ?? false;
    if (forceRenew || (wantsHold(next) && this.remoteHold !== 'present') || !wantsHold(next)) {
      this.scheduleReconcile(forceRenew);
    }
  }

  private isStopped(): boolean {
    return this.state.kind === 'stopped';
  }

  private isIdleWindowExpired(nowMs: number = this.timers.now()): boolean {
    return this.state.kind === 'holding_idle_window' && nowMs >= this.state.expiresAtMs;
  }

  private ensureRenewTimer(): void {
    if (this.renewTimer || this.state.kind === 'stopped') return;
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

  private rescheduleIdleTimer(expiresAtMs: number): void {
    this.clearIdleTimer();
    if (this.state.kind !== 'holding_idle_window') return;
    const remainingMs = Math.max(0, expiresAtMs - this.timers.now());
    this.idleTimer = this.timers.setTimeout(() => {
      this.idleTimer = null;
      this.onIdleTimerFired();
    }, remainingMs);
    unrefTimer(this.idleTimer);
  }

  private onRenewTick(): void {
    if (this.state.kind === 'stopped' || this.state.kind === 'idle') return;
    if (this.isIdleWindowExpired()) {
      this.transitionTo({ kind: 'idle' });
      return;
    }
    this.transitionTo(this.state, { forceRenew: true });
  }

  private onIdleTimerFired(): void {
    if (this.state.kind !== 'holding_idle_window') return;
    if (!this.isIdleWindowExpired()) {
      this.rescheduleIdleTimer(this.state.expiresAtMs);
      return;
    }
    this.transitionTo({ kind: 'idle' });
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
      if (this.isStopped()) return;
      if (this.isIdleWindowExpired()) {
        this.state = { kind: 'idle' };
        this.clearRenewTimer();
        this.clearIdleTimer();
      }
      let didTryPut = false;
      let didTryDelete = false;
      if (wantsHold(this.state)) {
        if (this.remoteHold !== 'present' || forceRenew) {
          didTryPut = true;
          await this.sendPut();
        }
      } else if (this.remoteHold !== 'absent') {
        didTryDelete = true;
        await this.sendDelete();
      }

      if (this.isStopped()) return;
      if (this.isIdleWindowExpired()) {
        this.state = { kind: 'idle' };
        this.clearRenewTimer();
        this.clearIdleTimer();
      }
      const needsFollowUpPut = wantsHold(this.state) && this.remoteHold !== 'present' && !didTryPut;
      const needsFollowUpDelete =
        !wantsHold(this.state) && this.remoteHold !== 'absent' && !didTryDelete;
      if (needsFollowUpPut || needsFollowUpDelete) {
        this.scheduleReconcile(false);
      }
    });
  }

  private enqueueOp(op: () => Promise<void>): Promise<void> {
    const next = this.opChain.then(op, op);
    this.opChain = next.catch(() => undefined);
    return next;
  }

  private async sendPut(): Promise<void> {
    if (this.remoteHold === 'absent') {
      this.remoteHold = 'unknown';
    }
    const ok = await this.requestSocket('PUT', JSON.stringify({ seconds: this.ttlSeconds }));
    if (ok) {
      this.remoteHold = 'present';
      this.hasLoggedSocketError = false;
    } else {
      this.remoteHold = 'unknown';
    }
  }

  private async sendDelete(): Promise<void> {
    if (this.remoteHold === 'present') {
      this.remoteHold = 'unknown';
    }
    const ok = await this.requestSocket('DELETE');
    if (ok) {
      this.remoteHold = 'absent';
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
            path: this.holdPath,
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
              this.logger?.debug(`[tonbo-hold] ${method} ${this.holdPath} -> ${status}`);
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
    const message = `[tonbo-hold] ${method} ${this.holdPath} failed (${this.socketPath}): ${detail}`;
    if (!this.hasLoggedSocketError) {
      this.hasLoggedSocketError = true;
      this.logger?.warn(message);
      return;
    }
    this.logger?.debug(message);
  }
}
