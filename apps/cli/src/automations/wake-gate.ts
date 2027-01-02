export interface AutomationWakeGateOptions {
  /** Wall-clock timestamp source in ms (default `Date.now`). */
  readonly wallNow?: () => number;
  /** Monotonic elapsed-time source in ms (default `performance.now`). */
  readonly monotonicNow?: () => number;
  /**
   * Minimum wall-clock jump beyond monotonic progress that indicates host sleep
   * / macOS Power Nap dark wake (default 60s).
   */
  readonly sleepJumpThresholdMs?: number;
  /**
   * Cooldown after resume or detected sleep jump before background automations
   * fire so Wi-Fi/network and user state settle (default 15s).
   */
  readonly resumeSettleMs?: number;
  /** Retry delay reported while explicitly suspended (default 30s). */
  readonly suspendedRetryMs?: number;
  /** Subscribe to process-level supervisor powerMonitor suspend/resume notifications. */
  readonly followProcessPowerState?: boolean;
}

export type ProcessPowerState = 'suspend' | 'resume';
type ProcessPowerStateListener = (state: ProcessPowerState) => void;
const processPowerStateListeners = new Set<ProcessPowerStateListener>();

export function subscribeProcessPowerState(listener: ProcessPowerStateListener): () => void {
  processPowerStateListeners.add(listener);
  return () => {
    processPowerStateListeners.delete(listener);
  };
}

/** Broadcasts a verified host power transition (from Electron `powerMonitor`) to active wake gates. */
export function notifyProcessPowerState(state: ProcessPowerState): void {
  for (const listener of [...processPowerStateListeners]) {
    try {
      listener(state);
    } catch {
      // One listener failure must not block other gates.
    }
  }
}

export type AutomationWakeGateDecision =
  | { readonly allowed: true }
  | {
      readonly allowed: false;
      readonly reason: 'suspended' | 'resume_settling';
      readonly retryAfterMs: number;
    };

const DEFAULT_SLEEP_JUMP_THRESHOLD_MS = 60_000;
const DEFAULT_RESUME_SETTLE_MS = 15_000;
const DEFAULT_SUSPENDED_RETRY_MS = 30_000;

/**
 * Guards background Bot schedules, triggers, and Inbox sweeps from misfiring
 * during host suspend, macOS Power Nap dark wakes, or the first seconds after
 * lid-open wake before networking stabilizes.
 *
 * Detects sleep both from explicit `markSuspended()`/`markResumed()` hooks
 * (e.g. Electron `powerMonitor`) and implicitly by comparing wall-clock delta
 * against monotonic-clock delta.
 */
export class AutomationWakeGate {
  private readonly wallNow: () => number;
  private readonly monotonicNow: () => number;
  private readonly sleepJumpThresholdMs: number;
  private readonly resumeSettleMs: number;
  private readonly suspendedRetryMs: number;

  private suspended = false;
  private settleUntilWallMs = 0;
  private lastWallMs: number;
  private lastMonotonicMs: number;
  private unsubscribeProcessPower?: () => void;

  constructor(options: AutomationWakeGateOptions = {}) {
    this.wallNow = options.wallNow ?? Date.now;
    this.monotonicNow = options.monotonicNow ?? (() => performance.now());
    this.sleepJumpThresholdMs = Math.max(
      1_000,
      Math.floor(options.sleepJumpThresholdMs ?? DEFAULT_SLEEP_JUMP_THRESHOLD_MS)
    );
    this.resumeSettleMs = Math.max(
      0,
      Math.floor(options.resumeSettleMs ?? DEFAULT_RESUME_SETTLE_MS)
    );
    this.suspendedRetryMs = Math.max(
      1_000,
      Math.floor(options.suspendedRetryMs ?? DEFAULT_SUSPENDED_RETRY_MS)
    );
    this.lastWallMs = this.wallNow();
    this.lastMonotonicMs = this.monotonicNow();
    if (options.followProcessPowerState) {
      this.unsubscribeProcessPower = subscribeProcessPowerState((state) => {
        if (state === 'suspend') this.markSuspended();
        else this.markResumed();
      });
    }
  }

  dispose(): void {
    this.unsubscribeProcessPower?.();
    this.unsubscribeProcessPower = undefined;
  }

  markSuspended(): void {
    this.suspended = true;
    this.lastWallMs = this.wallNow();
    this.lastMonotonicMs = this.monotonicNow();
  }

  markResumed(nowWallMs: number = this.wallNow()): void {
    this.suspended = false;
    this.lastWallMs = nowWallMs;
    this.lastMonotonicMs = this.monotonicNow();
    if (this.resumeSettleMs > 0) {
      this.settleUntilWallMs = Math.max(this.settleUntilWallMs, nowWallMs + this.resumeSettleMs);
    }
  }

  evaluate(nowWallMs: number = this.wallNow()): AutomationWakeGateDecision {
    const monoNow = this.monotonicNow();
    const wallDelta = nowWallMs - this.lastWallMs;
    const monoDelta = Math.max(0, monoNow - this.lastMonotonicMs);
    this.lastWallMs = nowWallMs;
    this.lastMonotonicMs = monoNow;

    if (this.suspended) {
      return {
        allowed: false,
        reason: 'suspended',
        retryAfterMs: this.suspendedRetryMs,
      };
    }

    const sleepJumpMs = wallDelta - monoDelta;
    if (sleepJumpMs >= this.sleepJumpThresholdMs && this.resumeSettleMs > 0) {
      this.settleUntilWallMs = Math.max(this.settleUntilWallMs, nowWallMs + this.resumeSettleMs);
    }

    if (this.settleUntilWallMs > nowWallMs) {
      return {
        allowed: false,
        reason: 'resume_settling',
        retryAfterMs: Math.max(250, this.settleUntilWallMs - nowWallMs),
      };
    }

    return { allowed: true };
  }
}
