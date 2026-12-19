import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  activeMachineTurnCount,
  drainMachineTurnsForRestart,
  reserveMachineTurn,
  resetMachineTurnAdmissionForTests,
  resumeMachineTurns,
} from '@/session/machine-turn-admission';
import {
  LoroWasmMemoryRecovery,
  EVICTION_PASS_TIMEOUT_MS,
  MEMORY_LIMIT_REPASS_INTERVAL_MS,
  type LoroMemoryRestartRequest,
  type LoroWasmReclaimer,
} from './wasm-memory-recovery';
import type { LoroWasmMemoryStats } from './wasm-runtime-health';

const MIB = 1024 * 1024;

const globalBudgetError = () =>
  Object.assign(
    new Error('Unknown Error (MemoryLimitExceeded:kind=global_budget,used=600,limit=512)'),
    { name: 'MemoryLimitExceededError', code: 'MemoryLimitExceeded', kind: 'GlobalBudget' }
  );

/** A Loro instance whose live heap is whatever the evictors leave behind. */
function fakeInstance(initial: LoroWasmMemoryStats) {
  const state = { ...initial };
  const calls: string[] = [];
  const reclaimer: LoroWasmReclaimer = {
    readStats: () => ({ ...state }),
    reclaim: (target) => void calls.push(`reclaim:${target / MIB}`),
    reclaimToBudget: () => {
      calls.push('reclaimToBudget');
      if (state.liveHeapBytes > 512 * MIB) throw globalBudgetError();
    },
  };
  return { state, calls, reclaimer };
}

afterEach(() => {
  resetMachineTurnAdmissionForTests();
  vi.useRealTimers();
});

describe('Loro WebAssembly memory recovery', () => {
  it('unloads idle docs in every workspace before reclaiming, and recovers once they fit', async () => {
    const instance = fakeInstance({
      liveHeapBytes: 600 * MIB,
      linearBytes: 900 * MIB,
      linearExceeded: false,
    });
    const recovery = new LoroWasmMemoryRecovery(instance.reclaimer);
    const restarts: LoroMemoryRestartRequest[] = [];
    recovery.onRestartRequired((request) => restarts.push(request));
    recovery.registerEvictor(async (trigger) => {
      instance.calls.push(`evict:a:${trigger}`);
      instance.state.liveHeapBytes -= 150 * MIB;
      return 2;
    });
    const unregister = recovery.registerEvictor(async () => {
      instance.calls.push('evict:b');
      throw new Error('workspace closing');
    });

    expect(recovery.reportIfMemoryLimit(new Error('network down'))).toBe(false);
    expect(recovery.reportIfMemoryLimit(new Error('commit', { cause: globalBudgetError() }))).toBe(
      true
    );
    await expect(recovery.recover('memory_limit')).resolves.toBe('recovered');

    // One workspace failing to evict does not stop the others or the reclaim.
    expect(instance.calls).toEqual([
      'evict:a:memory_limit',
      'evict:b',
      'reclaim:160',
      'reclaimToBudget',
    ]);
    expect(restarts).toEqual([]);

    unregister();
    instance.calls.length = 0;
    await expect(recovery.recover('pressure')).resolves.toBe('recovered');
    // Pressure below the hard limit reclaims to target without the aggressive pass.
    expect(instance.calls).toEqual(['evict:a:pressure', 'reclaim:160']);
  });

  it('requests one restart when the heap stays over its limit after eviction', async () => {
    const instance = fakeInstance({
      liveHeapBytes: 700 * MIB,
      linearBytes: 900 * MIB,
      linearExceeded: false,
    });
    const recovery = new LoroWasmMemoryRecovery(instance.reclaimer);
    recovery.registerEvictor(async () => 0);

    // Requested before the process boundary installed its listener.
    await expect(recovery.recover('memory_limit')).resolves.toBe('restart');
    const restarts: LoroMemoryRestartRequest[] = [];
    recovery.onRestartRequired((request) => restarts.push(request));
    await Promise.resolve();
    // Later passes still reclaim, but the restart is delivered once.
    instance.calls.length = 0;
    await expect(recovery.recover('memory_limit')).resolves.toBe('restart');
    expect(instance.calls).toEqual(['reclaim:160', 'reclaimToBudget']);

    expect(restarts).toHaveLength(1);
    expect(restarts[0]?.reason).toBe('heap_budget');
    expect(restarts[0]?.detail).toContain('live heap 700MiB of 512MiB');
  });

  it('requests a restart once linear memory has passed its ceiling, after still evicting', async () => {
    const instance = fakeInstance({
      liveHeapBytes: 100 * MIB,
      linearBytes: 2100 * MIB,
      linearExceeded: true,
    });
    const recovery = new LoroWasmMemoryRecovery(instance.reclaimer);
    const evict = vi.fn(async () => 0);
    recovery.registerEvictor(evict);
    const restarts: LoroMemoryRestartRequest[] = [];
    recovery.onRestartRequired((request) => restarts.push(request));

    recovery.observe(instance.reclaimer.readStats() as LoroWasmMemoryStats);
    await expect(recovery.recover('pressure')).resolves.toBe('restart');

    expect(evict).toHaveBeenCalledTimes(1);
    expect(restarts.map((request) => request.reason)).toEqual(['linear_ceiling']);
    expect(restarts[0]?.detail).toContain('linear 2100MiB of 2048MiB');
  });

  it('still decides on a restart when one workspace never finishes its eviction', async () => {
    vi.useFakeTimers();
    const instance = fakeInstance({
      liveHeapBytes: 700 * MIB,
      linearBytes: 900 * MIB,
      linearExceeded: false,
    });
    const recovery = new LoroWasmMemoryRecovery(instance.reclaimer);
    recovery.registerEvictor(() => new Promise<number>(() => {}));
    const pass = recovery.recover('memory_limit');

    await vi.advanceTimersByTimeAsync(EVICTION_PASS_TIMEOUT_MS);
    await expect(pass).resolves.toBe('restart');
    expect(instance.calls).toEqual(['reclaim:160', 'reclaimToBudget']);
  });

  it('does not rerun eviction for every rejected write in one burst', async () => {
    let now = 1_000;
    const instance = fakeInstance({
      liveHeapBytes: 300 * MIB,
      linearBytes: 900 * MIB,
      linearExceeded: false,
    });
    const recovery = new LoroWasmMemoryRecovery(instance.reclaimer, () => now);
    let passes = 0;
    recovery.registerEvictor(async () => {
      passes += 1;
      return 0;
    });

    recovery.reportIfMemoryLimit(globalBudgetError());
    await recovery.recover('memory_limit');
    recovery.reportIfMemoryLimit(globalBudgetError());
    recovery.reportIfMemoryLimit(globalBudgetError());
    await Promise.resolve();
    expect(passes).toBe(1);

    now += MEMORY_LIMIT_REPASS_INTERVAL_MS;
    recovery.reportIfMemoryLimit(globalBudgetError());
    await recovery.recover('memory_limit');
    expect(passes).toBe(2);
  });
});

describe('Turn drain before a memory restart', () => {
  it('stops admitting turns for good and resolves when the running ones finish', async () => {
    const running = reserveMachineTurn();
    expect(activeMachineTurnCount()).toBe(1);

    const drained = drainMachineTurnsForRestart(60_000);
    expect(reserveMachineTurn()).toBeNull();
    // A supervisor resume after an abandoned update must not reopen admission.
    resumeMachineTurns();
    expect(reserveMachineTurn()).toBeNull();

    running?.();
    await expect(drained).resolves.toBe('idle');
  });

  it('gives up after the bound so shutdown can stop a turn that never finishes', async () => {
    vi.useFakeTimers();
    const stuck = reserveMachineTurn();
    const drained = drainMachineTurnsForRestart(30_000);

    await vi.advanceTimersByTimeAsync(29_999);
    let settled = false;
    void drained.then(() => (settled = true));
    await Promise.resolve();
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    await expect(drained).resolves.toBe('timeout');
    expect(activeMachineTurnCount()).toBe(1);
    stuck?.();
  });
});
