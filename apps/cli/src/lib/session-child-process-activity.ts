import type { SessionId } from '@lody/shared';
import type { SessionResourceAccounting } from '@/platform/sandbox/types';
import { readProcessTable, type ProcessTableEntry } from '@/monitor/process-table';
import { collectDescendantProcessCpu, type ProcessTreeRootSet } from '@/monitor/process-tree';
import { formatErrorMessage } from '@/utils/format-error';
import type { Logger } from '@/utils/logger';

/**
 * Result of checking whether an idle Session still has active background child processes:
 * - `active`: descendant processes consumed at least `minDeltaCpuMicros` since the previous sample.
 * - `pending`: descendant processes exist, and this is the first sample (or the previous sample
 *   expired / was invalidated by new session activity), so GC defers one sweep to measure ΔCPU.
 * - `inactive`: no descendant processes exist, or they consumed negligible CPU over at least
 *   `minSampleWindowMs` (e.g. dormant MCP servers or idle shells).
 * - `unknown`: the OS probe failed transiently; callers decide policy (idle GC retains up to
 *   `activeChildProcessMaxIdleMs`, memory-pressure eviction does not deprioritize).
 */
export type ChildProcessActivityState = 'active' | 'pending' | 'inactive' | 'unknown';

export interface ChildProcessProbeTarget {
  readonly sessionId: SessionId;
  readonly lastActivityMs: number | undefined;
}

/** Minimum descendant CPU time delta between two sweeps to count as active work (50ms). */
export const DEFAULT_MIN_CHILD_DELTA_CPU_MICROS = 50_000;
/**
 * Minimum wall-clock gap before a low CPU delta may demote a session to `inactive` (15s).
 * Prevents back-to-back probes (e.g. `evictForMemoryPressure` followed milliseconds later by
 * `sweep` or `evictIdleForWasmPressure`) from collapsing a fresh baseline into `inactive`.
 */
export const DEFAULT_MIN_SAMPLE_WINDOW_MS = 15_000;
/** Discard a previous sample older than this so stale baselines never misclassify a session. */
export const DEFAULT_MAX_SAMPLE_AGE_MS = 5 * 60 * 1000;

/**
 * Note on `cgroup-v2`: `cpuTimeMicros` covers the whole cgroup (root ACP + descendants) whenever
 * `processCount >= 2`, whereas `process-tree` excludes root ACP PIDs.
 */
type SamplePayload =
  | { readonly kind: 'cgroup-v2'; readonly cpuTimeMicros: number }
  | { readonly kind: 'process-tree'; readonly descendantCpuByPid: ReadonlyMap<number, number> };

interface StoredSample {
  readonly payload: SamplePayload;
  readonly sampledAtMs: number;
  readonly lastActivityMs: number | undefined;
  readonly lastState: Exclude<ChildProcessActivityState, 'unknown'>;
}

export interface SessionChildProcessActivityDeps {
  readAccounting: (sessionId: SessionId) => Promise<SessionResourceAccounting | null>;
  readProcessTable?: () => Promise<ProcessTableEntry[]>;
  now?: () => number;
  minDeltaCpuMicros?: number;
  minSampleWindowMs?: number;
  maxSampleAgeMs?: number;
  logger?: Pick<Logger, 'debug'>;
}

function computeDeltaCpuMicros(prev: SamplePayload, next: SamplePayload): number | null {
  if (prev.kind !== next.kind) return null;
  if (prev.kind === 'cgroup-v2' && next.kind === 'cgroup-v2') {
    return Math.max(0, next.cpuTimeMicros - prev.cpuTimeMicros);
  }
  if (prev.kind === 'process-tree' && next.kind === 'process-tree') {
    let delta = 0;
    for (const [pid, cpuTimeMicros] of next.descendantCpuByPid) {
      const prevCpu = prev.descendantCpuByPid.get(pid);
      delta += prevCpu === undefined ? cpuTimeMicros : Math.max(0, cpuTimeMicros - prevCpu);
    }
    return delta;
  }
  return null;
}

/**
 * On-demand child-process activity detector for idle GC.
 *
 * Invariants:
 * - Only probes the Sessions passed in, batching at most one lightweight `ps` scan per pass.
 * - Sub-window back-to-back probes (`elapsedMs < minSampleWindowMs`) may promote a session to
 *   `active` if ΔCPU already crossed the threshold, but never overwrite the baseline or demote
 *   it to `inactive`.
 * - A change in `lastActivityMs` invalidates any prior baseline automatically.
 * - Transient probe failures return `unknown` without clobbering prior baselines.
 */
export class SessionChildProcessActivityTracker {
  private readonly samples = new Map<SessionId, StoredSample>();
  private readonly readProcessTable: () => Promise<ProcessTableEntry[]>;
  private readonly now: () => number;
  private readonly minDeltaCpuMicros: number;
  private readonly minSampleWindowMs: number;
  private readonly maxSampleAgeMs: number;

  constructor(private readonly deps: SessionChildProcessActivityDeps) {
    this.readProcessTable =
      deps.readProcessTable ??
      (async () => (await readProcessTable(undefined, { includeMemoryFootprint: false })).entries);
    this.now = deps.now ?? (() => Date.now());
    this.minDeltaCpuMicros = deps.minDeltaCpuMicros ?? DEFAULT_MIN_CHILD_DELTA_CPU_MICROS;
    this.minSampleWindowMs = deps.minSampleWindowMs ?? DEFAULT_MIN_SAMPLE_WINDOW_MS;
    this.maxSampleAgeMs = deps.maxSampleAgeMs ?? DEFAULT_MAX_SAMPLE_AGE_MS;
    if (this.minSampleWindowMs < 0 || this.maxSampleAgeMs <= this.minSampleWindowMs) {
      throw new RangeError(
        `Invalid child-process sample window: minSampleWindowMs (${this.minSampleWindowMs}) must be >= 0 and < maxSampleAgeMs (${this.maxSampleAgeMs})`
      );
    }
  }

  forgetSession(sessionId: SessionId): void {
    this.samples.delete(sessionId);
  }

  async probeSessions(
    targets: readonly ChildProcessProbeTarget[]
  ): Promise<Map<SessionId, ChildProcessActivityState>> {
    const results = new Map<SessionId, ChildProcessActivityState>();
    if (targets.length === 0) return results;

    const sampledAtMs = this.now();
    const accountings = await Promise.all(
      targets.map(async (target) => {
        try {
          return {
            target,
            ok: true as const,
            accounting: await this.deps.readAccounting(target.sessionId),
          };
        } catch (error) {
          this.deps.logger?.debug(
            `[GC] Failed to read resource accounting for ${target.sessionId}: ${formatErrorMessage(error)}`
          );
          return { target, ok: false as const, accounting: null };
        }
      })
    );

    const processTreeTargets: Array<{ target: ChildProcessProbeTarget; rootPids: number[] }> = [];
    for (const item of accountings) {
      const { sessionId, lastActivityMs } = item.target;
      if (!item.ok) {
        results.set(sessionId, 'unknown');
        continue;
      }
      const { accounting } = item;
      if (!accounting || accounting.kind === 'unavailable') {
        this.samples.delete(sessionId);
        results.set(sessionId, 'inactive');
        continue;
      }
      if (accounting.kind === 'cgroup-v2') {
        if (accounting.processCount <= 1) {
          this.samples.delete(sessionId);
          results.set(sessionId, 'inactive');
        } else {
          results.set(
            sessionId,
            this.evaluateSample(
              sessionId,
              { kind: 'cgroup-v2', cpuTimeMicros: accounting.cpuTimeMicros },
              sampledAtMs,
              lastActivityMs
            )
          );
        }
        continue;
      }
      if (accounting.rootPids.length === 0) {
        this.samples.delete(sessionId);
        results.set(sessionId, 'inactive');
        continue;
      }
      processTreeTargets.push({ target: item.target, rootPids: accounting.rootPids });
    }

    if (processTreeTargets.length === 0) return results;

    let entries: ProcessTableEntry[];
    try {
      entries = await this.readProcessTable();
    } catch (error) {
      this.deps.logger?.debug(
        `[GC] Child process table probe failed: ${formatErrorMessage(error)}`
      );
      for (const { target } of processTreeTargets) {
        results.set(target.sessionId, 'unknown');
      }
      return results;
    }

    const roots: ProcessTreeRootSet[] = processTreeTargets.map(({ target, rootPids }) => ({
      sessionId: target.sessionId,
      rootPids,
    }));
    const descendantsBySession = collectDescendantProcessCpu(entries, roots);
    for (const { target } of processTreeTargets) {
      const descendantCpuByPid = descendantsBySession.get(target.sessionId);
      if (!descendantCpuByPid || descendantCpuByPid.size === 0) {
        this.samples.delete(target.sessionId);
        results.set(target.sessionId, 'inactive');
        continue;
      }
      results.set(
        target.sessionId,
        this.evaluateSample(
          target.sessionId,
          { kind: 'process-tree', descendantCpuByPid },
          sampledAtMs,
          target.lastActivityMs
        )
      );
    }

    return results;
  }

  private evaluateSample(
    sessionId: SessionId,
    payload: SamplePayload,
    sampledAtMs: number,
    lastActivityMs: number | undefined
  ): Exclude<ChildProcessActivityState, 'unknown'> {
    const previous = this.samples.get(sessionId);
    const elapsedMs = previous ? sampledAtMs - previous.sampledAtMs : Infinity;
    const deltaCpuMicros =
      previous !== undefined &&
      previous.lastActivityMs === lastActivityMs &&
      elapsedMs >= 0 &&
      elapsedMs <= this.maxSampleAgeMs
        ? computeDeltaCpuMicros(previous.payload, payload)
        : null;

    if (!previous || deltaCpuMicros === null) {
      this.samples.set(sessionId, { payload, sampledAtMs, lastActivityMs, lastState: 'pending' });
      return 'pending';
    }

    if (deltaCpuMicros >= this.minDeltaCpuMicros) {
      this.samples.set(sessionId, { payload, sampledAtMs, lastActivityMs, lastState: 'active' });
      return 'active';
    }

    // Sub-window probe with low ΔCPU: keep the existing baseline intact so a fast follow-up
    // probe cannot prematurely demote an active or pending session to `inactive`.
    if (elapsedMs < this.minSampleWindowMs) {
      return previous.lastState;
    }

    this.samples.set(sessionId, { payload, sampledAtMs, lastActivityMs, lastState: 'inactive' });
    return 'inactive';
  }
}
