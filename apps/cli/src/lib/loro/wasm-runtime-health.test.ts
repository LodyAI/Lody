import { EventEmitter } from 'node:events';
import { getGlobalMemoryBudget, LoroDoc, setGlobalMemoryBudget } from 'loro-crdt';
import {
  configureLoroWasmBudget,
  LORO_WASM_MAX_HEAP_BYTES,
  LORO_WASM_MAX_LINEAR_BYTES,
} from '@lody/shared/loro-wasm-budget';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Logger } from '@/utils/logger';
import {
  configureCliLoroWasmBudget,
  installWasmFaultMonitor,
  isLoroGlobalMemoryLimitError,
  isWasmFault,
  LORO_WASM_MAX_HEAP_ENV,
  LORO_WASM_MAX_LINEAR_ENV,
  readLoroWasmMemoryStats,
  reportIfWasmFault,
  resetWasmRuntimeHealthForTests,
  resolveCliLoroWasmBudget,
  startWasmHeapMonitor,
  type LoroWasmMemoryStats,
  type WasmFault,
} from './wasm-runtime-health';

const LORO_OOM_REPORT =
  'loro-crdt: out of WASM memory: allocation of 46059818 bytes failed\n\nStack:\n\nError: ...';

function createTestLogger(): Logger {
  const logger: Logger = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    success: vi.fn(),
    debug: vi.fn(),
    trace: vi.fn(),
    setLevel: vi.fn(),
    setDebug: vi.fn(),
    child: vi.fn(() => logger),
    close: vi.fn(async () => {}),
  };
  return logger;
}

function monitorHarness() {
  const printed: unknown[][] = [];
  const fakeConsole = { error: (...args: unknown[]) => void printed.push(args) };
  const fakeProcess = new EventEmitter();
  const faults: WasmFault[] = [];
  const uninstall = installWasmFaultMonitor((fault) => faults.push(fault), {
    console: fakeConsole,
    process: fakeProcess as unknown as NodeJS.Process,
  });
  return { fakeConsole, fakeProcess, faults, printed, uninstall };
}

afterEach(() => {
  resetWasmRuntimeHealthForTests();
});

describe('WebAssembly fault monitor', () => {
  it("latches Loro's out-of-memory report once and keeps printing it", () => {
    const { fakeConsole, faults, printed } = monitorHarness();

    fakeConsole.error('[loro-repo] unrelated diagnostic');
    expect(faults).toEqual([]);

    fakeConsole.error(LORO_OOM_REPORT);
    fakeConsole.error(new WebAssembly.RuntimeError('unreachable'));

    expect(faults).toHaveLength(1);
    expect(faults[0]?.source).toBe('console');
    expect(faults[0]?.detail).toContain('out of WASM memory');
    expect(printed).toHaveLength(3);
  });

  it('latches a trap that is only rejected, or only reported from a catch site', () => {
    const rejected = monitorHarness();
    rejected.fakeProcess.emit('unhandledRejection', new Error('plain failure'));
    expect(rejected.faults).toEqual([]);
    rejected.fakeProcess.emit(
      'unhandledRejection',
      new Error('export failed', { cause: new WebAssembly.RuntimeError('unreachable') })
    );
    expect(rejected.faults.map((fault) => fault.source)).toEqual(['unhandledRejection']);
    rejected.uninstall();
    resetWasmRuntimeHealthForTests();

    const reported = monitorHarness();
    expect(reportIfWasmFault(new Error('cannot recursively acquire mutex'))).toBe(true);
    expect(reportIfWasmFault(new Error('network down'))).toBe(false);
    expect(reported.faults.map((fault) => fault.source)).toEqual(['reported']);
  });

  it('delivers a fault recorded before installation', async () => {
    reportIfWasmFault(new WebAssembly.RuntimeError('memory access out of bounds'));
    const { faults } = monitorHarness();
    await Promise.resolve();
    expect(faults.map((fault) => fault.detail)).toEqual(['memory access out of bounds']);
  });

  it('restores console.error and stops listening after uninstall', () => {
    const { fakeConsole, fakeProcess, faults, uninstall } = monitorHarness();
    const wrapped = fakeConsole.error;
    uninstall();
    expect(fakeConsole.error).not.toBe(wrapped);
    fakeConsole.error(LORO_OOM_REPORT);
    fakeProcess.emit('unhandledRejection', new WebAssembly.RuntimeError('unreachable'));
    expect(faults).toEqual([]);
  });
});

const MIB = 1024 * 1024;

describe('Loro WebAssembly heap', () => {
  it('reports live heap, which shrinks when a document is freed, apart from linear memory', () => {
    const before = readLoroWasmMemoryStats();
    expect(before?.linearBytes).toBeGreaterThan(0);

    const doc = new LoroDoc();
    doc.getText('t').insert(0, 'x'.repeat(8 * MIB));
    doc.commit();
    const loaded = readLoroWasmMemoryStats();
    expect(loaded?.liveHeapBytes).toBeGreaterThan((before?.liveHeapBytes ?? 0) + 4 * MIB);
    expect(loaded?.linearBytes).toBeGreaterThanOrEqual(before?.linearBytes ?? 0);

    doc.free();
    const freed = readLoroWasmMemoryStats();
    expect(freed?.liveHeapBytes).toBeLessThan(loaded?.liveHeapBytes ?? 0);
    // Linear memory never shrinks.
    expect(freed?.linearBytes).toBe(loaded?.linearBytes);
    expect(freed?.linearExceeded).toBe(false);
  });

  it('budgets live heap at 512MiB and linear memory at 2GiB, rejecting a global overrun recoverably', () => {
    const previousBudget = getGlobalMemoryBudget();
    configureLoroWasmBudget();
    const doc = new LoroDoc();

    try {
      expect(getGlobalMemoryBudget()).toMatchObject({
        maxHeapBytes: 512 * MIB,
        maxWasmLinearBytes: 2048 * MIB,
        highWatermarkBytes: 200 * MIB,
        targetWatermarkBytes: 160 * MIB,
      });
      const before = readLoroWasmMemoryStats()?.linearBytes;
      const oversized = new Uint8Array(LORO_WASM_MAX_HEAP_BYTES + 1);
      let rejection: unknown;
      try {
        doc.import(oversized);
      } catch (error) {
        rejection = error;
      }
      expect(rejection).toMatchObject({ code: 'MemoryLimitExceeded', kind: 'GlobalBudget' });
      expect(isLoroGlobalMemoryLimitError(rejection)).toBe(true);
      expect(isLoroGlobalMemoryLimitError(new Error('import failed', { cause: rejection }))).toBe(
        true
      );
      // Not a trap: documents stay usable, so this is never a fault restart.
      expect(isWasmFault(rejection)).toBe(false);
      expect(readLoroWasmMemoryStats()?.linearBytes).toBe(before);
      doc.getMap('test').set('afterRejection', true);
      doc.tryCommit();
      expect(doc.toJSON()).toEqual({ test: { afterRejection: true } });
    } finally {
      doc.free();
      setGlobalMemoryBudget(previousBudget);
    }
  });

  it('does not treat per-document budgets as global pressure', () => {
    const docBudget = Object.assign(new Error('MemoryLimitExceeded:kind=doc_budget'), {
      name: 'MemoryLimitExceededError',
      kind: 'DocBudget',
    });
    expect(isLoroGlobalMemoryLimitError(docBudget)).toBe(false);
    expect(isLoroGlobalMemoryLimitError(new Error('network down'))).toBe(false);
  });

  it('warns once per threshold, comparing each metric with its own limit', () => {
    const logger = createTestLogger();
    let stats: LoroWasmMemoryStats | null = {
      liveHeapBytes: 128 * MIB,
      linearBytes: 600 * MIB,
      linearExceeded: false,
    };
    const samples: LoroWasmMemoryStats[] = [];
    const monitor = startWasmHeapMonitor(
      logger,
      () => stats,
      { setInterval: () => ({}), clearInterval: () => {} },
      undefined,
      (sample) => samples.push(sample)
    );
    // 600MiB of linear memory was over the old 512MiB limit; against 2GiB it is 29%.
    expect(logger.warn).not.toHaveBeenCalled();

    stats = {
      liveHeapBytes: LORO_WASM_MAX_HEAP_BYTES * 0.8,
      linearBytes: 600 * MIB,
      linearExceeded: false,
    };
    monitor.sample();
    monitor.sample();
    stats = {
      liveHeapBytes: LORO_WASM_MAX_HEAP_BYTES * 0.5,
      linearBytes: LORO_WASM_MAX_LINEAR_BYTES * 0.95,
      linearExceeded: false,
    };
    monitor.sample();
    stats = null;
    monitor.sample();

    const warnings = vi.mocked(logger.warn).mock.calls.map(([message]) => String(message));
    // Crossing both thresholds in one sample warns once.
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain('live heap reached 410MiB, 80% of its 512MiB limit');
    expect(warnings[1]).toContain('linear memory reached 1946MiB, 95% of its 2048MiB limit');
    expect(String(vi.mocked(logger.debug).mock.calls[0]?.[0])).toBe(
      '[wasm-heap] loro live heap 128MiB of 512MiB (25%), linear 600MiB of 2048MiB (29%)'
    );
    expect(samples).toHaveLength(4);
  });

  it('scales the CLI daemon budget with effective memory up to 2.5GiB heap / 3GiB linear and honors env overrides', () => {
    const GIB = 1024 * MIB;
    expect(resolveCliLoroWasmBudget({}, 2 * GIB)).toMatchObject({
      maxHeapBytes: 512 * MIB,
      maxWasmLinearBytes: 2048 * MIB,
    });
    expect(resolveCliLoroWasmBudget({}, 4 * GIB)).toMatchObject({
      maxHeapBytes: 1024 * MIB,
      maxWasmLinearBytes: 2048 * MIB,
    });
    expect(resolveCliLoroWasmBudget({}, 16 * GIB)).toEqual({
      maxHeapBytes: 2560 * MIB,
      maxWasmLinearBytes: 3072 * MIB,
      highWatermarkBytes: 1280 * MIB,
      targetWatermarkBytes: 1024 * MIB,
    });

    expect(
      resolveCliLoroWasmBudget(
        { [LORO_WASM_MAX_HEAP_ENV]: '1536', [LORO_WASM_MAX_LINEAR_ENV]: '3584' },
        2 * GIB
      )
    ).toMatchObject({
      maxHeapBytes: 1536 * MIB,
      maxWasmLinearBytes: 3584 * MIB,
    });

    // Out-of-range overrides fall back to the host-scaled budget.
    expect(
      resolveCliLoroWasmBudget(
        { [LORO_WASM_MAX_HEAP_ENV]: '99999', [LORO_WASM_MAX_LINEAR_ENV]: '100' },
        16 * GIB
      )
    ).toMatchObject({
      maxHeapBytes: 2560 * MIB,
      maxWasmLinearBytes: 3072 * MIB,
    });

    const previousBudget = getGlobalMemoryBudget();
    try {
      const applied = configureCliLoroWasmBudget({}, 16 * GIB);
      expect(getGlobalMemoryBudget()).toMatchObject(applied);

      const logger = createTestLogger();
      const monitor = startWasmHeapMonitor(
        logger,
        () => ({ liveHeapBytes: 1024 * MIB, linearBytes: 1536 * MIB, linearExceeded: false }),
        { setInterval: () => ({}), clearInterval: () => {} }
      );
      monitor.stop();
      expect(logger.warn).not.toHaveBeenCalled();
      expect(String(vi.mocked(logger.debug).mock.calls[0]?.[0])).toBe(
        '[wasm-heap] loro live heap 1024MiB of 2560MiB (40%), linear 1536MiB of 3072MiB (50%)'
      );
    } finally {
      configureLoroWasmBudget();
      setGlobalMemoryBudget(previousBudget);
    }
  });
});
