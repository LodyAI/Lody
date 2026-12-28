import { setGlobalMemoryBudget } from 'loro-crdt';

const MIB = 1024 * 1024;

/**
 * Hard limit on live WASM heap allocations (`globalMemoryStats().allocatedHeapBytes`).
 * Loro reclaims idle documents before it rejects an operation past this limit.
 */
export const LORO_WASM_MAX_HEAP_BYTES = 512 * MIB;

/**
 * Hard limit on committed WebAssembly linear memory
 * (`globalMemoryStats().wasmLinearMemoryBytes`). Linear memory never shrinks, so
 * it sits well above the live-heap limit: fragmentation and transient spikes must
 * not lock the instance while live data still fits. Past it the instance can only
 * be recovered by restarting the process.
 */
export const LORO_WASM_MAX_LINEAR_BYTES = 2048 * MIB;

export const LORO_WASM_HIGH_WATERMARK_BYTES = 200 * MIB;
export const LORO_WASM_TARGET_WATERMARK_BYTES = 160 * MIB;

export interface LoroWasmBudget {
  readonly maxHeapBytes: number;
  readonly maxWasmLinearBytes: number;
  readonly highWatermarkBytes: number;
  readonly targetWatermarkBytes: number;
}

export const DEFAULT_LORO_WASM_BUDGET: LoroWasmBudget = {
  maxHeapBytes: LORO_WASM_MAX_HEAP_BYTES,
  maxWasmLinearBytes: LORO_WASM_MAX_LINEAR_BYTES,
  highWatermarkBytes: LORO_WASM_HIGH_WATERMARK_BYTES,
  targetWatermarkBytes: LORO_WASM_TARGET_WATERMARK_BYTES,
};

let activeLoroWasmBudget: LoroWasmBudget = DEFAULT_LORO_WASM_BUDGET;

export function getActiveLoroWasmBudget(): LoroWasmBudget {
  return activeLoroWasmBudget;
}

export function configureLoroWasmBudget(overrides?: Partial<LoroWasmBudget>): LoroWasmBudget {
  const budget: LoroWasmBudget = {
    maxHeapBytes: overrides?.maxHeapBytes ?? LORO_WASM_MAX_HEAP_BYTES,
    maxWasmLinearBytes: overrides?.maxWasmLinearBytes ?? LORO_WASM_MAX_LINEAR_BYTES,
    highWatermarkBytes: overrides?.highWatermarkBytes ?? LORO_WASM_HIGH_WATERMARK_BYTES,
    targetWatermarkBytes: overrides?.targetWatermarkBytes ?? LORO_WASM_TARGET_WATERMARK_BYTES,
  };
  activeLoroWasmBudget = budget;
  setGlobalMemoryBudget(budget);
  return budget;
}
