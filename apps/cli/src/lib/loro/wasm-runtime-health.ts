import * as loro from 'loro-crdt';
import {
  configureLoroWasmBudget,
  getActiveLoroWasmBudget,
  LORO_WASM_HIGH_WATERMARK_BYTES,
  LORO_WASM_MAX_HEAP_BYTES,
  LORO_WASM_MAX_LINEAR_BYTES,
  LORO_WASM_TARGET_WATERMARK_BYTES,
  type LoroWasmBudget,
} from '@lody/shared/loro-wasm-budget';
import type { Logger } from '@/utils/logger';
import { formatErrorMessage } from '@/utils/format-error';
import { getEffectiveMemoryLimitBytes } from '@/utils/memory';

/**
 * Process-wide health of the WebAssembly runtimes the daemon depends on, chiefly
 * Loro's single 32-bit instance.
 *
 * A trap (`WebAssembly.RuntimeError`) aborts Rust code mid-operation: locks stay
 * held and invariants stay broken, so every later call on the affected documents
 * traps again (`cannot recursively acquire mutex`, `unreachable`). Loro reports an
 * allocation failure through `console.error` just before it traps. Most callers
 * catch and log these errors, so the daemon used to keep running on a poisoned
 * instance until an unguarded timer finally threw.
 *
 * This module only records the first fault and notifies the process boundary
 * (`commands/start.ts`), which owns the orderly shutdown and exit.
 */

/** Printed by loro-crdt's allocation-failure handler immediately before the trap. */
const LORO_OUT_OF_MEMORY_MARKER = 'loro-crdt: out of WASM memory';
/** Rust panic text when a lock left held by an earlier trap is acquired again. */
const POISONED_LOCK_MARKER = 'cannot recursively acquire mutex';
const MAX_CAUSE_DEPTH = 4;

export type WasmFaultSource = 'console' | 'unhandledRejection' | 'reported';

export interface WasmFault {
  source: WasmFaultSource;
  detail: string;
}

const mentionsWasmFault = (text: string): boolean =>
  text.includes(LORO_OUT_OF_MEMORY_MARKER) || text.includes(POISONED_LOCK_MARKER);

/** Whether `error` (or its cause chain) is a WebAssembly trap or Loro's out-of-memory report. */
export function isWasmFault(error: unknown, depth = 0): boolean {
  if (error instanceof WebAssembly.RuntimeError) return true;
  if (typeof error === 'string') return mentionsWasmFault(error);
  if (!(error instanceof Error) || depth >= MAX_CAUSE_DEPTH) return false;
  if (mentionsWasmFault(error.message)) return true;
  if (error instanceof AggregateError && error.errors.some((e) => isWasmFault(e, depth + 1))) {
    return true;
  }
  return isWasmFault(error.cause, depth + 1);
}

type FaultListener = (fault: WasmFault) => void;

let firstFault: WasmFault | null = null;
let listener: FaultListener | null = null;

const latch = (fault: WasmFault): void => {
  if (firstFault) return;
  firstFault = fault;
  listener?.(fault);
};

/**
 * Record `error` if it is a WebAssembly fault. Safe to call from any catch site;
 * it never throws and never exits. Returns whether the error was a fault.
 */
export function reportIfWasmFault(error: unknown): boolean {
  if (!isWasmFault(error)) return false;
  latch({ source: 'reported', detail: formatErrorMessage(error) });
  return true;
}

export interface WasmFaultMonitorDeps {
  console: Pick<Console, 'error'>;
  process: Pick<NodeJS.Process, 'on' | 'off'>;
}

/**
 * Observe WebAssembly faults process-wide and call `onFault` once, for the first
 * one. A fault recorded before installation is delivered on installation.
 * Returns an uninstaller.
 */
export function installWasmFaultMonitor(
  onFault: FaultListener,
  deps: WasmFaultMonitorDeps = { console, process }
): () => void {
  const originalError = deps.console.error;
  const wrappedError = (...args: unknown[]) => {
    originalError.apply(deps.console, args);
    if (args.some((arg) => isWasmFault(arg))) {
      latch({ source: 'console', detail: args.map(String).join(' ').slice(0, 500) });
    }
  };
  deps.console.error = wrappedError;
  // Observe only. The telemetry handler keeps owning the exit code for rejections.
  const onRejection = (reason: unknown) => {
    if (isWasmFault(reason)) {
      latch({ source: 'unhandledRejection', detail: formatErrorMessage(reason) });
    }
  };
  deps.process.on('unhandledRejection', onRejection);
  listener = onFault;
  const pending = firstFault;
  if (pending) queueMicrotask(() => onFault(pending));

  return () => {
    if (listener === onFault) listener = null;
    if (deps.console.error === wrappedError) deps.console.error = originalError;
    deps.process.off('unhandledRejection', onRejection);
  };
}

const LORO_MEMORY_LIMIT_ERROR_NAME = 'MemoryLimitExceededError';
/** Rendered by loro-crdt when a wrapper only keeps the message of a global-budget rejection. */
const LORO_GLOBAL_BUDGET_MARKER = 'MemoryLimitExceeded:kind=global_budget';

/**
 * Whether `error` (or its cause chain) is loro-crdt's rejection against the
 * WASM-instance-wide budget. Unlike a trap it leaves every document intact: the
 * operation was refused before it allocated, so reclaiming memory can recover.
 * Per-document kinds (`DocBudget`, `ImportBlob`, `PendingPool`) are not global
 * pressure and do not match.
 */
export function isLoroGlobalMemoryLimitError(error: unknown, depth = 0): boolean {
  if (typeof error === 'string') return error.includes(LORO_GLOBAL_BUDGET_MARKER);
  if (!(error instanceof Error) || depth >= MAX_CAUSE_DEPTH) return false;
  const kind = (error as { kind?: unknown }).kind;
  if (error.name === LORO_MEMORY_LIMIT_ERROR_NAME && kind === 'GlobalBudget') return true;
  if (error.message.includes(LORO_GLOBAL_BUDGET_MARKER)) return true;
  if (
    error instanceof AggregateError &&
    error.errors.some((e) => isLoroGlobalMemoryLimitError(e, depth + 1))
  ) {
    return true;
  }
  return isLoroGlobalMemoryLimitError(error.cause, depth + 1);
}

export interface LoroWasmMemoryStats {
  /** Live allocations; compared with `LORO_WASM_MAX_HEAP_BYTES`. Shrinks when documents unload. */
  liveHeapBytes: number;
  /** Committed linear memory; compared with `LORO_WASM_MAX_LINEAR_BYTES`. Never shrinks. */
  linearBytes: number;
  /** Linear memory has grown past its ceiling; only a new process gets the pages back. */
  linearExceeded: boolean;
}

/**
 * Loro's WebAssembly memory as reported by the instance itself. Returns `null`
 * when the read fails; a trapped instance is also recorded as a fault.
 */
export function readLoroWasmMemoryStats(): LoroWasmMemoryStats | null {
  try {
    const stats = loro.globalMemoryStats();
    return {
      liveHeapBytes: stats.allocatedHeapBytes,
      linearBytes: stats.wasmLinearMemoryBytes,
      linearExceeded: stats.wasmLinearMemoryExceeded,
    };
  } catch (error) {
    reportIfWasmFault(error);
    return null;
  }
}

/** Fractions of each configured Loro limit that leave one warning per process. */
const HEAP_WARNING_THRESHOLDS = [0.75, 0.9] as const;
export const WASM_HEAP_LOG_INTERVAL_MS = 10 * 60 * 1000;

export interface WasmHeapMonitorDeps {
  setInterval: (callback: () => void, ms: number) => { unref?: () => unknown };
  clearInterval: (timer: { unref?: () => unknown }) => void;
}

const defaultHeapMonitorDeps: WasmHeapMonitorDeps = {
  setInterval: (callback, ms) => setInterval(callback, ms),
  clearInterval: (timer) => clearInterval(timer as ReturnType<typeof setInterval>),
};

const MIB = 1024 * 1024;
const CLI_HEAP_FRACTION = 0.25;
const CLI_MAX_HEAP_BYTES = 2560 * MIB;
const CLI_LINEAR_HEADROOM_BYTES = 512 * MIB;
const MIN_HEAP_OVERRIDE_MIB = 256;
const MAX_HEAP_OVERRIDE_MIB = 3072;
const MIN_LINEAR_OVERRIDE_MIB = 512;
const MAX_LINEAR_OVERRIDE_MIB = 3584;

/** Operator override for the CLI daemon's Loro WASM live-heap limit, in MiB. */
export const LORO_WASM_MAX_HEAP_ENV = 'LODY_LORO_WASM_MAX_HEAP_MB';
/** Operator override for the CLI daemon's Loro WASM linear-memory ceiling, in MiB. */
export const LORO_WASM_MAX_LINEAR_ENV = 'LODY_LORO_WASM_MAX_LINEAR_MB';

function parseBoundedMiBOverride(
  value: string | undefined,
  minMiB: number,
  maxMiB: number
): number | undefined {
  if (value === undefined || !/^\d+$/.test(value.trim())) return undefined;
  const mib = Number(value.trim());
  return mib >= minMiB && mib <= maxMiB ? mib * MIB : undefined;
}

/**
 * Resolve the CLI daemon's Loro WASM memory budget from effective host/cgroup memory
 * and optional operator overrides. Large hosts scale up to 2.5 GiB live heap / 3.0 GiB
 * linear memory (leaving 1 GiB below WASM32's 4 GiB trap ceiling for the 5-minute drain),
 * while small containers stay near the 512 MiB / 2 GiB floor.
 */
export function resolveCliLoroWasmBudget(
  env: Record<string, string | undefined> = process.env,
  effectiveMemoryBytes: number = getEffectiveMemoryLimitBytes()
): LoroWasmBudget {
  const defaultMaxHeapBytes =
    Number.isFinite(effectiveMemoryBytes) && effectiveMemoryBytes > 0
      ? Math.max(
          LORO_WASM_MAX_HEAP_BYTES,
          Math.min(
            CLI_MAX_HEAP_BYTES,
            Math.floor((effectiveMemoryBytes * CLI_HEAP_FRACTION) / MIB) * MIB
          )
        )
      : LORO_WASM_MAX_HEAP_BYTES;
  const maxHeapBytes =
    parseBoundedMiBOverride(
      env[LORO_WASM_MAX_HEAP_ENV],
      MIN_HEAP_OVERRIDE_MIB,
      MAX_HEAP_OVERRIDE_MIB
    ) ?? defaultMaxHeapBytes;

  const defaultLinearBytes = Math.min(
    MAX_LINEAR_OVERRIDE_MIB * MIB,
    Math.max(LORO_WASM_MAX_LINEAR_BYTES, maxHeapBytes + CLI_LINEAR_HEADROOM_BYTES)
  );
  const linearOverride = parseBoundedMiBOverride(
    env[LORO_WASM_MAX_LINEAR_ENV],
    MIN_LINEAR_OVERRIDE_MIB,
    MAX_LINEAR_OVERRIDE_MIB
  );
  const maxWasmLinearBytes = Math.max(maxHeapBytes, linearOverride ?? defaultLinearBytes);

  const highWatermarkBytes = Math.min(
    Math.floor(maxHeapBytes * 0.75),
    Math.max(LORO_WASM_HIGH_WATERMARK_BYTES, Math.floor((maxHeapBytes * 0.5) / MIB) * MIB)
  );
  const targetWatermarkBytes = Math.min(
    Math.max(1, highWatermarkBytes - MIB),
    Math.max(LORO_WASM_TARGET_WATERMARK_BYTES, Math.floor((maxHeapBytes * 0.4) / MIB) * MIB)
  );

  return {
    maxHeapBytes,
    maxWasmLinearBytes,
    highWatermarkBytes,
    targetWatermarkBytes,
  };
}

export function configureCliLoroWasmBudget(
  env: Record<string, string | undefined> = process.env,
  effectiveMemoryBytes: number = getEffectiveMemoryLimitBytes()
): LoroWasmBudget {
  return configureLoroWasmBudget(resolveCliLoroWasmBudget(env, effectiveMemoryBytes));
}

const toMiB = (bytes: number): number => Math.round(bytes / 1024 / 1024);
const percentOf = (bytes: number, limit: number): number => Math.round((bytes / limit) * 100);

export function describeLoroWasmMemory(
  stats: LoroWasmMemoryStats,
  budget: Pick<LoroWasmBudget, 'maxHeapBytes' | 'maxWasmLinearBytes'> = getActiveLoroWasmBudget()
): string {
  return (
    `live heap ${toMiB(stats.liveHeapBytes)}MiB of ${toMiB(budget.maxHeapBytes)}MiB ` +
    `(${percentOf(stats.liveHeapBytes, budget.maxHeapBytes)}%), ` +
    `linear ${toMiB(stats.linearBytes)}MiB of ${toMiB(budget.maxWasmLinearBytes)}MiB ` +
    `(${percentOf(stats.linearBytes, budget.maxWasmLinearBytes)}%)`
  );
}

function thresholdWarner(
  logger: Logger,
  metric: string,
  limitBytes: number,
  detail: string
): (bytes: number) => void {
  let warned = 0;
  return (bytes) => {
    const fraction = bytes / limitBytes;
    const crossed = HEAP_WARNING_THRESHOLDS.filter((threshold) => fraction >= threshold).length;
    if (crossed > warned) {
      warned = crossed;
      logger.warn(
        `[wasm-heap] Loro WebAssembly ${metric} reached ${toMiB(bytes)}MiB, ` +
          `${Math.round(fraction * 100)}% of its ${toMiB(limitBytes)}MiB limit (${detail})`
      );
    }
  };
}

/**
 * Log Loro's live heap and linear memory periodically, and warn once per
 * threshold as each nears its own limit. `onSample` receives every successful
 * read so the caller can react to a crossed ceiling between GC sweeps.
 */
export function startWasmHeapMonitor(
  logger: Logger,
  readStats: () => LoroWasmMemoryStats | null = readLoroWasmMemoryStats,
  deps: WasmHeapMonitorDeps = defaultHeapMonitorDeps,
  intervalMs = WASM_HEAP_LOG_INTERVAL_MS,
  onSample?: (stats: LoroWasmMemoryStats) => void
): { sample: () => void; stop: () => void } {
  const budget = getActiveLoroWasmBudget();
  const warnHeap = thresholdWarner(
    logger,
    'live heap',
    budget.maxHeapBytes,
    'operations are rejected past it'
  );
  const warnLinear = thresholdWarner(
    logger,
    'linear memory',
    budget.maxWasmLinearBytes,
    'never shrinks; the daemon restarts past it'
  );
  const sample = () => {
    const stats = readStats();
    if (stats === null) return;
    logger.debug(`[wasm-heap] loro ${describeLoroWasmMemory(stats, budget)}`);
    warnHeap(stats.liveHeapBytes);
    warnLinear(stats.linearBytes);
    onSample?.(stats);
  };
  const timer = deps.setInterval(sample, intervalMs);
  timer.unref?.();
  sample();
  return { sample, stop: () => deps.clearInterval(timer) };
}

/** Test-only: forget a latched fault so each case starts healthy. */
export function resetWasmRuntimeHealthForTests(): void {
  firstFault = null;
  listener = null;
}
