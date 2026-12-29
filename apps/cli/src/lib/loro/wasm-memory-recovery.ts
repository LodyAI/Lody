import * as loro from 'loro-crdt';
import { getActiveLoroWasmBudget } from '@lody/shared/loro-wasm-budget';
import type { Logger } from '@/utils/logger';
import { formatErrorMessage } from '@/utils/format-error';
import {
  describeLoroWasmMemory,
  isLoroGlobalMemoryLimitError,
  readLoroWasmMemoryStats,
  reportIfWasmFault,
  type LoroWasmMemoryStats,
} from './wasm-runtime-health';

/**
 * Process-wide reaction to pressure on Loro's single WebAssembly instance.
 *
 * Live heap shrinks when documents unload; linear memory never does. So pressure
 * and a global-budget rejection are answered by unloading idle Session docs from
 * every hosted workspace and asking Loro to reclaim, immediately rather than at
 * the next idle sweep. Only two states are unrecoverable inside this process:
 * linear memory past its ceiling, and a live heap still over its limit after that
 * pass. Both request a restart. This module never shuts down itself: the process
 * boundary (`commands/start.ts`) drains turns and runs the ordinary shutdown when a
 * supervisor will relaunch it, and otherwise keeps running degraded.
 */

export type LoroMemoryRecoveryTrigger = 'pressure' | 'memory_limit';
export type LoroMemoryRestartReason = 'linear_ceiling' | 'heap_budget';

export interface LoroMemoryRestartRequest {
  reason: LoroMemoryRestartReason;
  detail: string;
}

export type LoroMemoryRecoveryOutcome = 'recovered' | 'restart' | 'unavailable';

/** Unloads idle Session docs now; resolves to how many it unloaded. */
export type LoroMemoryEvictor = (trigger: LoroMemoryRecoveryTrigger) => Promise<number>;

export interface LoroWasmReclaimer {
  readStats: () => LoroWasmMemoryStats | null;
  /** Demote caches and cold state across idle documents down to `targetBytes`. */
  reclaim: (targetBytes: number) => void;
  /** Aggressive reclaim; throws a global-budget error if the heap stays over its limit. */
  reclaimToBudget: () => void;
}

const loroReclaimer: LoroWasmReclaimer = {
  readStats: readLoroWasmMemoryStats,
  reclaim: (targetBytes) => void loro.reclaimGlobalMemory(targetBytes),
  reclaimToBudget: () => void loro.tryReclaimGlobalToBudget(),
};

/** How long one pass waits for every workspace's eviction before reclaiming anyway. */
export const EVICTION_PASS_TIMEOUT_MS = 60_000;

/** Minimum spacing between passes started by global-budget rejections. */
export const MEMORY_LIMIT_REPASS_INTERVAL_MS = 5_000;

type RestartListener = (request: LoroMemoryRestartRequest) => void;

export class LoroWasmMemoryRecovery {
  private readonly evictors = new Set<LoroMemoryEvictor>();
  private inFlight: Promise<LoroMemoryRecoveryOutcome> | null = null;
  private restartRequest: LoroMemoryRestartRequest | null = null;
  private restartListener: RestartListener | null = null;
  private logger: Pick<Logger, 'debug' | 'warn' | 'error'> | null = null;

  private lastPassEndedAtMs: number | null = null;

  constructor(
    private readonly reclaimer: LoroWasmReclaimer = loroReclaimer,
    private readonly now: () => number = Date.now
  ) {}

  setLogger(logger: Pick<Logger, 'debug' | 'warn' | 'error'> | null): void {
    this.logger = logger;
  }

  /** Each hosted workspace registers its GC pass; returns an unregister function. */
  registerEvictor(evictor: LoroMemoryEvictor): () => void {
    this.evictors.add(evictor);
    return () => void this.evictors.delete(evictor);
  }

  /**
   * Receive the restart request once. A request made before installation is
   * delivered on installation. Returns an uninstaller.
   */
  onRestartRequired(listener: RestartListener): () => void {
    this.restartListener = listener;
    const pending = this.restartRequest;
    if (pending) queueMicrotask(() => listener(pending));
    return () => {
      if (this.restartListener === listener) this.restartListener = null;
    };
  }

  isRestartRequested(): boolean {
    return this.restartRequest !== null;
  }

  /**
   * Start recovery if `error` is a global-budget rejection. Safe from any catch
   * site: it never throws and does not wait for the pass. Returns whether it matched.
   */
  reportIfMemoryLimit(error: unknown): boolean {
    if (!isLoroGlobalMemoryLimitError(error)) return false;
    // A burst of rejected writes reports once per write. A pass that just
    // finished already reclaimed to budget, so later rejections in the same
    // burst wait for the next report instead of re-running eviction.
    const sincePass =
      this.lastPassEndedAtMs === null ? Infinity : this.now() - this.lastPassEndedAtMs;
    if (this.inFlight || sincePass >= MEMORY_LIMIT_REPASS_INTERVAL_MS) {
      this.recover('memory_limit').catch((cause: unknown) =>
        this.logger?.warn(`[wasm-heap] Loro memory recovery failed: ${formatErrorMessage(cause)}`)
      );
    }
    return true;
  }

  /**
   * Check linear memory against its ceiling without reclaiming. Used by periodic
   * samplers, so a crossed ceiling restarts between GC sweeps too.
   */
  observe(stats: LoroWasmMemoryStats): void {
    if (stats.linearExceeded) this.requestRestart('linear_ceiling', stats);
  }

  /** One pass at a time; passes continue after a restart request (unsupervised processes stay up). */
  recover(trigger: LoroMemoryRecoveryTrigger): Promise<LoroMemoryRecoveryOutcome> {
    this.inFlight ??= this.runRecovery(trigger).finally(() => {
      this.inFlight = null;
      this.lastPassEndedAtMs = this.now();
    });
    return this.inFlight;
  }

  private async runRecovery(
    trigger: LoroMemoryRecoveryTrigger
  ): Promise<LoroMemoryRecoveryOutcome> {
    let evicted = 0;
    const evictions = Promise.allSettled([...this.evictors].map((evict) => evict(trigger)));
    let timer: ReturnType<typeof setTimeout> | undefined;
    // A hung cleanup must not hold the pass, and with it the restart decision, forever.
    const settled = await Promise.race([
      evictions,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), EVICTION_PASS_TIMEOUT_MS);
        timer.unref?.();
      }),
    ]).finally(() => clearTimeout(timer));
    if (settled === null) {
      this.logger?.warn(
        `[wasm-heap] Idle Session eviction exceeded ${EVICTION_PASS_TIMEOUT_MS / 1000}s; reclaiming what was freed`
      );
    }
    for (const result of settled ?? []) {
      if (result.status === 'fulfilled') evicted += result.value;
      else
        this.logger?.warn(
          `[wasm-heap] Idle Session eviction failed: ${formatErrorMessage(result.reason)}`
        );
    }

    let heapOverBudget = false;
    const budget = getActiveLoroWasmBudget();
    try {
      this.reclaimer.reclaim(budget.targetWatermarkBytes);
      const reclaimed = this.reclaimer.readStats();
      if (
        trigger === 'memory_limit' ||
        (reclaimed !== null && reclaimed.liveHeapBytes > budget.maxHeapBytes)
      ) {
        this.reclaimer.reclaimToBudget();
      }
    } catch (error) {
      if (reportIfWasmFault(error)) return 'unavailable';
      if (!isLoroGlobalMemoryLimitError(error)) {
        this.logger?.warn(`[wasm-heap] Loro reclamation failed: ${formatErrorMessage(error)}`);
        return 'unavailable';
      }
      heapOverBudget = true;
    }

    const after = this.reclaimer.readStats();
    if (after?.linearExceeded) return this.requestRestart('linear_ceiling', after);
    if (heapOverBudget) return this.requestRestart('heap_budget', after);
    this.logger?.debug(
      `[wasm-heap] Recovered from ${trigger}: unloaded ${evicted} idle Session docs` +
        (after ? `; ${describeLoroWasmMemory(after)}` : '')
    );
    return 'recovered';
  }

  private requestRestart(
    reason: LoroMemoryRestartReason,
    stats: LoroWasmMemoryStats | null
  ): 'restart' {
    if (this.restartRequest) return 'restart';
    const memory = stats ? describeLoroWasmMemory(stats) : 'memory statistics unavailable';
    const detail =
      reason === 'linear_ceiling'
        ? `Loro WebAssembly linear memory passed its ceiling and cannot shrink (${memory})`
        : `Loro WebAssembly live heap stays over its limit after reclaiming idle documents (${memory})`;
    const request = { reason, detail };
    this.restartRequest = request;
    this.restartListener?.(request);
    return 'restart';
  }
}

/** The daemon's one instance, matching Loro's one WebAssembly instance per process. */
export const loroWasmMemoryRecovery = new LoroWasmMemoryRecovery();

/** Record a global-budget rejection from any catch site; see {@link LoroWasmMemoryRecovery.reportIfMemoryLimit}. */
export function reportIfLoroMemoryLimit(error: unknown): boolean {
  return loroWasmMemoryRecovery.reportIfMemoryLimit(error);
}

/** Turn drain budget before a restart, per reason. */
export function loroMemoryRestartDrainMs(reason: LoroMemoryRestartReason): number {
  // Past the linear ceiling, operations that fit in reserved pages still succeed,
  // so running turns can usually finish. Over the heap limit every write is
  // rejected, so waiting longer only delays the restart.
  return reason === 'linear_ceiling' ? 5 * 60_000 : 30_000;
}

/**
 * Observe global-budget rejections that no caller caught. Returns an uninstaller.
 */
export function observeUnhandledLoroMemoryLimits(
  target: Pick<NodeJS.Process, 'on' | 'off'> = process
): () => void {
  const onRejection = (reason: unknown) => void reportIfLoroMemoryLimit(reason);
  target.on('unhandledRejection', onRejection);
  return () => void target.off('unhandledRejection', onRejection);
}
