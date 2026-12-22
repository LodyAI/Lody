import { SessionId } from '@lody/shared';
import { getActiveLoroWasmBudget } from '@lody/shared/loro-wasm-budget';
import { Logger } from '@/utils/logger';
import { formatErrorMessage } from '@/utils/format-error';
import {
  DARWIN_PRESSURE_CRITICAL,
  DARWIN_PRESSURE_WARNING,
  getEffectiveMemoryLimitBytes,
  type CgroupMemoryState,
  type DarwinMemoryPressureLevel,
  type MemoryPressureSnapshot,
} from '@/utils/memory';
import type { MemoryPressureSnapshotSource } from '@/monitor/memory-pressure-sampler';
import type { LoroWasmMemoryStats } from '@/lib/loro/wasm-runtime-health';
import type {
  LoroMemoryRecoveryOutcome,
  LoroMemoryRecoveryTrigger,
} from '@/lib/loro/wasm-memory-recovery';
import type {
  ChildProcessActivityState,
  ChildProcessProbeTarget,
} from './session-child-process-activity';

/**
 * Session Garbage Collection Manager
 *
 * Unified session lifecycle manager that handles both idle cleanup and memory pressure eviction.
 *
 * ## Idle Cleanup
 *
 * Sessions idle for longer than `idleTimeoutMs` (default: 20 minutes) are fully cleaned up:
 * ACP process killed, Loro documents cleaned, session object deleted.
 * Periodic sweep runs every `sweepIntervalMs` (default: 1 minute) to find and clean idle sessions.
 *
 * Idle means idle for the native agent too, not only for Lody's turns. A session whose agent is
 * `running` outside a turn (a model turn it started itself) is never cleaned. One whose agent is
 * only waiting on live background tasks (a `run_in_background` shell, a Monitor) is spared by the
 * idle sweep for up to `nativeBackgroundMaxIdleMs`, because cleaning it kills those tasks before
 * they can wake the model; memory pressure may still evict it.
 *
 * ## Memory Pressure Eviction
 *
 * Before starting a new session, call `evictForMemoryPressure()`. It produces two independent
 * verdicts (see `evaluateMemoryPressure`): whether to reclaim idle sessions, and whether the
 * machine is too constrained to start a turn at all. Reclaiming is cheap and invisible to the
 * user (a reclaimed session is restored on its next turn); refusing a turn is not, so the two
 * are deliberately not the same threshold.
 *
 * The signal is platform specific:
 *
 * - **macOS** uses `kern.memorystatus_vm_pressure_level`, the kernel's own verdict and the one
 *   jetsam acts on. WARNING reclaims (the kernel is already killing idle processes at that
 *   point, so ordered reclamation beats waiting to be picked at random); only CRITICAL refuses
 *   a turn. Byte-based estimates are NOT used here and must not be reintroduced as a fallback:
 *   they cannot see compressor headroom, which is where most of a Mac's reclaimable memory is,
 *   and they consequently report pressure on perfectly healthy machines.
 * - **Linux** keeps the byte thresholds. There the limits are real and hard — a cgroup
 *   `memory.max` overrun is an OOM kill — so refusing early is correct.
 * - **Windows** refuses only on COMMIT, only once the commit limit can no longer move, and only
 *   below a fixed 200 MB floor. Low available physical memory is not fatal on Windows (the
 *   Memory Manager trims working sets and pages out), and the commit limit itself grows with a
 *   system-managed page file, so neither raw number is grounds for failing a user's turn on its
 *   own. The percentage threshold above the floor only reclaims idle sessions.
 */

export interface SessionGCConfig {
  /** Idle timeout before a session is fully cleaned up (default: 20 minutes) */
  idleTimeoutMs: number;
  /** Interval to run GC sweep (default: 1 min) */
  sweepIntervalMs: number;
  /**
   * How long the idle sweep spares a session whose agent still has live background tasks
   * (default: 24 hours). Bounded so a forgotten background dev server cannot pin a session forever.
   */
  nativeBackgroundMaxIdleMs: number;
  /**
   * How long the idle sweep (and Loro WASM pressure recovery) spares a session whose descendant
   * OS processes are actively consuming CPU (default: 2 hours). Covers agents that do not report
   * Core `sessionActivity` while bounding forgotten background processes.
   */
  activeChildProcessMaxIdleMs: number;
  /** Enable GC (default: true) */
  enabled: boolean;
  /** Memory threshold in bytes; below this, memory pressure eviction kicks in (default: 1 GB) */
  memoryThresholdBytes: number;
  /**
   * Upper bound on sessions evicted per `evictForMemoryPressure()` call (default: 3).
   *
   * This runs on the prompt hot path — the caller awaits it before `agent.prompt` — and each
   * eviction terminates an ACP process and unloads a Loro document. Without a bound, one turn
   * start could synchronously tear down every idle session. The periodic sweep picks up the rest.
   */
  maxEvictionsPerCall: number;
  /**
   * Extra forced re-samples before a turn is refused (default: 2).
   *
   * Reclaimable page cache is returned in milliseconds, so a snapshot taken mid-scan can show
   * no headroom that is gone again a moment later. Only the about-to-fail path pays this.
   */
  pressureRecheckAttempts: number;
  /** Delay between those re-samples (default: 500ms). */
  pressureRecheckDelayMs: number;
  /**
   * Loro live WebAssembly heap at which a sweep becomes a recovery pass
   * (default: 75% of `LORO_WASM_MAX_HEAP_BYTES`). Host memory says nothing about
   * this heap: it fills on a 128 GiB machine while host pressure never fires.
   */
  wasmPressureHeapBytes: number;
  /**
   * Loro WebAssembly linear memory at which a sweep becomes a recovery pass
   * (default: 75% of `LORO_WASM_MAX_LINEAR_BYTES`). Linear memory never shrinks,
   * so past this the pass repeats every sweep until restart.
   */
  wasmPressureLinearBytes: number;
  /** Idle timeout of a recovery pass (default: 2 minutes). */
  wasmPressureIdleTimeoutMs: number;
}

export type MemoryPressureReason =
  | 'physical'
  | 'commit'
  | 'physical_and_commit'
  | 'darwin_pressure_warning'
  | 'darwin_pressure_critical'
  | 'cgroup_low_headroom'
  | 'cgroup_stalled';

export interface MemoryPressureVerdict {
  /** Reclaim idle sessions. Invisible to users; they are restored on their next turn. */
  evict: boolean;
  /** Refuse to start a turn. User-visible failure — reserved for genuinely constrained machines. */
  block: boolean;
  reason: MemoryPressureReason | null;
}

/** Native agent work outside Lody's turns; see `AgentClient.getNativeWork`. */
export type SessionNativeWork = 'running' | 'background' | null;

type CleanupPurpose = 'idle' | 'memory_pressure';

export interface SessionGCDeps {
  getSessionLastActivity: (sessionId: SessionId) => number | undefined;
  getNativeWork: (sessionId: SessionId) => SessionNativeWork;
  /**
   * Optional on-demand probe for active descendant OS processes (used for idle/WASM sweep
   * protection up to `activeChildProcessMaxIdleMs` and memory-pressure eviction ordering).
   */
  probeActiveChildProcesses?: (
    targets: readonly ChildProcessProbeTarget[]
  ) => Promise<ReadonlyMap<SessionId, ChildProcessActivityState>>;
  /** Whether the session has an active turn (prompting or finalizing) */
  hasActiveTurn: (sessionId: SessionId) => boolean;
  /** Whether the session has an active background goal that still needs its ACP runtime */
  hasActiveGoal: (sessionId: SessionId) => boolean | Promise<boolean>;
  hasPendingUpdates: (sessionId: SessionId) => boolean;
  hasPendingUserWork: (sessionId: SessionId) => boolean | Promise<boolean>;
  isArchiveInFlight: (sessionId: SessionId) => boolean;
  cleanSession: (sessionId: SessionId) => Promise<void>;
  getSessionIds: () => SessionId[];
  memoryPressure: MemoryPressureSnapshotSource;
  /** Loro's live heap and linear memory, or `null` when unknown. */
  readWasmMemory?: () => LoroWasmMemoryStats | null;
  /**
   * Process-wide recovery (`lib/loro/wasm-memory-recovery.ts`). Under WebAssembly
   * pressure a sweep hands over to it; it runs `evictIdleForWasmPressure` on every
   * hosted workspace, then reclaims and decides whether a restart is required.
   */
  requestWasmRecovery?: (trigger: LoroMemoryRecoveryTrigger) => Promise<LoroMemoryRecoveryOutcome>;
  logger: Logger;
  /** Injectable so the pressure re-check backoff never needs a real sleep in tests. */
  sleep?: (ms: number) => Promise<void>;
}

export interface MemoryPressureEvictionResult {
  availableMemoryBytes: number;
  thresholdBytes: number;
  /** Something was worth reclaiming. Not a statement about whether the turn may proceed. */
  hadMemoryPressure: boolean;
  /** The turn must be refused. */
  stillUnderPressure: boolean;
  evictedSessionIds: SessionId[];
  pressureReason: MemoryPressureReason | null;
  /** macOS only; lets the failure message describe the kernel verdict instead of byte counts. */
  memoryPressureLevel?: DarwinMemoryPressureLevel;
  /** Linux only; lets the failure message break the number down instead of quoting one total. */
  cgroup?: CgroupMemoryState;
  hostAvailableBytes?: number;
  availableCommitBytes?: number;
  /** Windows only; commit headroom below which idle sessions are reclaimed. */
  commitThresholdBytes?: number;
  /** Windows only; commit headroom below which the turn is refused. */
  commitRefusalFloorBytes?: number;
  commitLimitBytes?: number;
  committedBytes?: number;
  /** Windows only; what the page file can still add to the commit limit. */
  commitGrowthBytes?: number;
  /** Windows only; the number the refusal was actually made on. */
  effectiveAvailableCommitBytes?: number;
}

function readEnvNumber(key: string, fallback: number): number {
  const raw = process.env[key];
  if (!raw) return fallback;
  const parsed = parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

const GIB = 1024 * 1024 * 1024;
const WINDOWS_COMMIT_THRESHOLD_FLOOR_BYTES = 512 * 1024 * 1024;
const WINDOWS_COMMIT_THRESHOLD_CEILING_BYTES = 2 * GIB;
/**
 * Effective commit headroom below which a Windows turn is refused. Firefox's
 * `browser.low_commit_space_threshold_mb` default (bug 1711610): its crash telemetry put most
 * commit-exhaustion OOMs below 100-300 MB free. A percentage of RAM refused healthy 16 GB
 * machines that had a fixed page file and most of a gigabyte of commit left.
 */
const WINDOWS_COMMIT_REFUSAL_FLOOR_BYTES = 200 * 1024 * 1024;
const DEFAULT_MAX_EVICTIONS_PER_CALL = 3;
const DEFAULT_PRESSURE_RECHECK_ATTEMPTS = 2;
const DEFAULT_PRESSURE_RECHECK_DELAY_MS = 500;
/** ~10% of the last ten seconds spent stalled on reclaim. */
const DEFAULT_PSI_STALL_AVG10 = 10;
const DEFAULT_CGROUP_HARD_FLOOR_BYTES = 128 * 1024 * 1024;

/**
 * Default memory pressure threshold: 10% of effective memory (cgroup-aware),
 * clamped to [1 GB, 4 GB]. On a 26 GB cgroup this yields ~2.6 GB, giving the
 * system enough breathing room for kernel page cache and I/O buffers.
 */
function defaultMemoryThresholdBytes(): number {
  const tenPercent = Math.floor(getEffectiveMemoryLimitBytes() * 0.1);
  return Math.max(GIB, Math.min(4 * GIB, tenPercent));
}

export function loadGCConfig(): SessionGCConfig {
  const wasmBudget = getActiveLoroWasmBudget();
  return {
    idleTimeoutMs: readEnvNumber('LODY_SESSION_GC_IDLE_TIMEOUT_MS', 20 * 60 * 1000), // 20 minutes
    sweepIntervalMs: readEnvNumber('LODY_SESSION_GC_SWEEP_INTERVAL_MS', 60 * 1000),
    nativeBackgroundMaxIdleMs: readEnvNumber(
      'LODY_SESSION_GC_NATIVE_BACKGROUND_MAX_IDLE_MS',
      24 * 60 * 60 * 1000
    ),
    activeChildProcessMaxIdleMs: readEnvNumber(
      'LODY_SESSION_GC_ACTIVE_CHILD_MAX_IDLE_MS',
      2 * 60 * 60 * 1000
    ),
    enabled: process.env.LODY_SESSION_GC_ENABLED !== 'false',
    memoryThresholdBytes: readEnvNumber(
      'LODY_SESSION_GC_MEMORY_THRESHOLD_BYTES',
      defaultMemoryThresholdBytes()
    ),
    maxEvictionsPerCall: readEnvNumber(
      'LODY_SESSION_GC_MAX_EVICTIONS_PER_CALL',
      DEFAULT_MAX_EVICTIONS_PER_CALL
    ),
    pressureRecheckAttempts: readEnvNumber(
      'LODY_SESSION_GC_PRESSURE_RECHECK_ATTEMPTS',
      DEFAULT_PRESSURE_RECHECK_ATTEMPTS
    ),
    pressureRecheckDelayMs: readEnvNumber(
      'LODY_SESSION_GC_PRESSURE_RECHECK_DELAY_MS',
      DEFAULT_PRESSURE_RECHECK_DELAY_MS
    ),
    wasmPressureHeapBytes: readEnvNumber(
      'LODY_SESSION_GC_WASM_HEAP_BYTES',
      Math.floor(wasmBudget.maxHeapBytes * 0.75)
    ),
    wasmPressureLinearBytes: readEnvNumber(
      'LODY_SESSION_GC_WASM_LINEAR_BYTES',
      Math.floor(wasmBudget.maxWasmLinearBytes * 0.75)
    ),
    wasmPressureIdleTimeoutMs: readEnvNumber(
      'LODY_SESSION_GC_WASM_PRESSURE_IDLE_TIMEOUT_MS',
      2 * 60 * 1000
    ),
  };
}

function getWindowsCommitThresholdBytes(memoryThresholdBytes: number): number {
  return Math.max(
    WINDOWS_COMMIT_THRESHOLD_FLOOR_BYTES,
    Math.min(WINDOWS_COMMIT_THRESHOLD_CEILING_BYTES, memoryThresholdBytes)
  );
}

export interface MemoryPressureThresholds {
  platform: NodeJS.Platform;
  thresholdBytes: number;
  /** Windows: commit headroom below which idle sessions are reclaimed. */
  commitThresholdBytes: number;
  /** Windows: effective commit headroom below which a turn is refused. */
  commitRefusalFloorBytes: number;
  /**
   * `memory.pressure` "some avg10" at or above which the cgroup counts as genuinely stalled.
   * 10 means ~10% of the last ten seconds was spent waiting on reclaim.
   */
  psiStallAvg10: number;
  /**
   * Fallback for kernels built without PSI: hard headroom (`memory.max - memory.current`,
   * no reclaim credited) below this means every allocation forces synchronous reclaim.
   */
  cgroupHardFloorBytes: number;
}

/**
 * Windows: reclaim on either byte term, but refuse ONLY when commit is exhausted and the commit
 * limit itself has nowhere left to go. "Exhausted" is the fixed `commitRefusalFloorBytes`, not the
 * reclaim threshold: like Firefox and Chromium, pressure above the floor sheds idle work and never
 * blocks the user's action.
 *
 * `CommitLimit - CommitCharge` is not headroom on this platform. With the default system-managed
 * page file the limit grows on demand, so a healthy machine sits permanently a few hundred MB
 * under its CURRENT limit; `effectiveAvailableCommitBytes` adds back what the page file can still
 * grow (see `utils/memory.ts`). Low `AvailableBytes` is not a refusal signal either: Windows trims
 * working sets and pages out rather than failing an allocation. A failed probe leaves both commit
 * terms absent and therefore fails open, as on macOS.
 */
function evaluateWindowsMemoryPressure(
  snapshot: MemoryPressureSnapshot,
  thresholds: MemoryPressureThresholds
): MemoryPressureVerdict {
  const physicalLow = snapshot.availableMemoryBytes < thresholds.thresholdBytes;
  const commitLow =
    snapshot.availableCommitBytes !== undefined &&
    snapshot.availableCommitBytes < thresholds.commitThresholdBytes;
  const commitExhausted =
    snapshot.effectiveAvailableCommitBytes !== undefined &&
    snapshot.effectiveAvailableCommitBytes < thresholds.commitRefusalFloorBytes;

  if (commitExhausted) {
    return { evict: true, block: true, reason: physicalLow ? 'physical_and_commit' : 'commit' };
  }

  const reason: MemoryPressureReason | null =
    physicalLow && commitLow
      ? 'physical_and_commit'
      : physicalLow
        ? 'physical'
        : commitLow
          ? 'commit'
          : null;
  return { evict: reason !== null, block: false, reason };
}

/**
 * Decide, from one memory sample, whether to reclaim idle sessions and whether to refuse a turn.
 *
 * Pure — the platform is an explicit input so every branch is testable everywhere.
 */
export function evaluateMemoryPressure(
  snapshot: MemoryPressureSnapshot,
  thresholds: MemoryPressureThresholds
): MemoryPressureVerdict {
  if (thresholds.platform === 'darwin') {
    // Fail open. An unreadable level must not silently reactivate the byte thresholds:
    // they misreport pressure on healthy Macs, which is the bug this branch exists to fix.
    if (snapshot.memoryPressureLevel === DARWIN_PRESSURE_CRITICAL) {
      return { evict: true, block: true, reason: 'darwin_pressure_critical' };
    }
    if (snapshot.memoryPressureLevel === DARWIN_PRESSURE_WARNING) {
      return { evict: true, block: false, reason: 'darwin_pressure_warning' };
    }
    return { evict: false, block: false, reason: null };
  }

  if (thresholds.platform === 'win32') {
    return evaluateWindowsMemoryPressure(snapshot, thresholds);
  }

  const cgroup = snapshot.cgroup;
  if (cgroup) {
    // `MemAvailable` is already reclaim-aware, so when the HOST is the binding constraint the
    // number is trustworthy on its own and may refuse a turn directly.
    const hostLow =
      snapshot.hostAvailableBytes !== undefined &&
      snapshot.hostAvailableBytes < thresholds.thresholdBytes;
    const cgroupLow =
      cgroup.hardHeadroomBytes + cgroup.reclaimableBytes < thresholds.thresholdBytes;

    // The cgroup estimate deliberately under-counts (active_file is excluded), so low headroom
    // alone is NOT enough to fail a user's turn — a tree scan parks tens of GB of clean cache in
    // `memory.current` and the kernel gives it straight back. Require evidence that reclaim is
    // actually hurting: PSI stall, or, on kernels without PSI, hard headroom so low that every
    // allocation forces synchronous reclaim.
    const stalled =
      cgroup.psiSomeAvg10 !== null
        ? cgroup.psiSomeAvg10 >= thresholds.psiStallAvg10
        : cgroup.hardHeadroomBytes < thresholds.cgroupHardFloorBytes;

    if (hostLow || (cgroupLow && stalled)) {
      return { evict: true, block: true, reason: stalled ? 'cgroup_stalled' : 'physical' };
    }
    if (cgroupLow) {
      // Worth reclaiming idle sessions — invisible to the user — but not worth refusing a turn.
      return { evict: true, block: false, reason: 'cgroup_low_headroom' };
    }
    return { evict: false, block: false, reason: null };
  }

  const physicalPressure = snapshot.availableMemoryBytes < thresholds.thresholdBytes;
  const reason: MemoryPressureReason | null = physicalPressure ? 'physical' : null;

  // No cgroup limit: this is Linux `MemAvailable`, which already credits reclaimable cache and
  // is therefore trustworthy enough to refuse on. (Windows returned above; it does not share
  // this branch, because its equivalent number is not a refusal signal.)
  return { evict: reason !== null, block: reason !== null, reason };
}

/** One population of sessions GC may collect, with its own idle clock. */
export interface GCSessionSource {
  sessionIds(): SessionId[];
  has(sessionId: SessionId): boolean;
  lastActivityMs(sessionId: SessionId): number | undefined;
}

/**
 * GC candidates are tracked sessions plus every cached Session doc. MCP reads,
 * parent-owner lookups, previews and automations adopt docs into the document
 * manager's cache without creating tracking state, and nothing else unloads them.
 * A tracked session keeps its turn-activity clock, so a reader of its doc cannot
 * keep its agent process alive; a doc that is only cached is idle from its last
 * hand-out to any caller.
 */
export function combineGCSessionSources(
  tracked: GCSessionSource,
  cachedDocs: Omit<GCSessionSource, 'has'>
): Pick<SessionGCDeps, 'getSessionIds' | 'getSessionLastActivity'> {
  return {
    getSessionIds: () => Array.from(new Set([...tracked.sessionIds(), ...cachedDocs.sessionIds()])),
    getSessionLastActivity: (sessionId) =>
      tracked.has(sessionId)
        ? tracked.lastActivityMs(sessionId)
        : cachedDocs.lastActivityMs(sessionId),
  };
}

export class SessionGCManager {
  private sweepInterval: NodeJS.Timeout | null = null;
  private wasmPressureLogged = false;
  private memoryReclamation: Promise<MemoryPressureEvictionResult | null> | null = null;

  constructor(
    private config: SessionGCConfig,
    private deps: SessionGCDeps,
    /** Injectable so both the kernel-signal and byte-threshold branches are testable anywhere. */
    private platform: NodeJS.Platform = process.platform
  ) {}

  start(): void {
    if (!this.config.enabled) {
      this.deps.logger.debug('[GC] Session GC is disabled');
      return;
    }
    const pressureSignal =
      this.platform === 'darwin'
        ? 'kern.memorystatus_vm_pressure_level'
        : this.platform === 'win32'
          ? `commit+pagefile-growth<${Math.round(
              getWindowsCommitThresholdBytes(this.config.memoryThresholdBytes) / 1024 / 1024
            )}MB`
          : `available<${Math.round(this.config.memoryThresholdBytes / 1024 / 1024)}MB`;
    this.deps.logger.debug(
      `[GC] Starting session GC (interval=${this.config.sweepIntervalMs}ms, ` +
        `idleTimeout=${this.config.idleTimeoutMs}ms, ` +
        `pressureSignal=${pressureSignal}, ` +
        `maxEvictionsPerCall=${this.config.maxEvictionsPerCall})`
    );
    this.sweepInterval = setInterval(() => void this.sweep(), this.config.sweepIntervalMs);
  }

  stop(): void {
    if (this.sweepInterval) {
      clearInterval(this.sweepInterval);
      this.sweepInterval = null;
      this.deps.logger.debug('[GC] Session GC stopped');
    }
  }

  /**
   * Periodic sweep: clean all sessions that have been idle longer than `idleTimeoutMs`.
   * Under Loro WebAssembly pressure the sweep becomes a process-wide recovery pass instead.
   */
  async sweep(): Promise<void> {
    if (this.isUnderWasmPressure()) {
      if (this.deps.requestWasmRecovery) await this.deps.requestWasmRecovery('pressure');
      else await this.evictIdleForWasmPressure();
      return;
    }
    await this.cleanIdleSessions(this.config.idleTimeoutMs);
  }

  /**
   * Clean eligible idle sessions under Loro WebAssembly pressure, now. Routine pressure
   * sweeps use `wasmPressureIdleTimeoutMs` with idle eligibility; an actual `memory_limit`
   * rejection drops the idle delay to 0s and uses `memory_pressure` eligibility so
   * recently-read cached docs and background-spared sessions do not force a daemon restart.
   */
  async evictIdleForWasmPressure(trigger: LoroMemoryRecoveryTrigger = 'pressure'): Promise<number> {
    if (!this.config.enabled) return 0;
    if (trigger === 'memory_limit') {
      return await this.cleanIdleSessions(0, 'memory_pressure');
    }
    return await this.cleanIdleSessions(
      Math.min(this.config.idleTimeoutMs, this.config.wasmPressureIdleTimeoutMs),
      'idle'
    );
  }

  private async cleanIdleSessions(
    idleTimeoutMs: number,
    purpose: CleanupPurpose = 'idle'
  ): Promise<number> {
    const sweepStart = Date.now();
    const candidates = await this.getIdleCandidates(idleTimeoutMs, purpose);

    if (candidates.length === 0) {
      return 0;
    }

    // Clean longest-idle first
    candidates.sort((a, b) => b.idleMs - a.idleMs);

    let cleaned = 0;
    let skipped = 0;
    for (const { sessionId } of candidates) {
      if (!(await this.isStillEligibleForGC(sessionId, idleTimeoutMs, purpose))) {
        skipped++;
        continue;
      }

      try {
        await this.deps.cleanSession(sessionId);
        cleaned++;
      } catch (error) {
        this.deps.logger.error(
          `[GC] Failed to clean session ${sessionId}: ${formatErrorMessage(error)}`
        );
      }
    }

    if (skipped > 0) {
      this.deps.logger.debug(`[GC] Skipped ${skipped} sessions that became active during sweep`);
    }

    const sweepDuration = Date.now() - sweepStart;
    this.deps.logger.debug(
      `[GC] Sweep completed: cleaned ${cleaned}/${candidates.length} sessions in ${sweepDuration}ms`
    );
    return cleaned;
  }

  /**
   * Reclaim idle sessions under memory pressure, and report whether a turn may start.
   *
   * Call this before starting a turn. Evicts the longest-idle sessions one at a time (bounded by
   * `maxEvictionsPerCall`) while the platform signal still asks for reclamation, then reports
   * `stillUnderPressure` — which is the REFUSE verdict, not the reclaim one. On macOS those two
   * differ: WARNING reclaims silently, only CRITICAL refuses.
   *
   * @param excludeSessionId - Session to exclude from eviction (e.g. the session being started)
   */
  /**
   * The memory pressure reason from the latest cached sample, or null. Read-only: it
   * never evicts and never refreshes, so deferrable housekeeping can poll it cheaply.
   */
  async readMemoryPressureReason(): Promise<MemoryPressureReason | null> {
    const thresholdBytes = this.config.memoryThresholdBytes;
    const snapshot = await this.deps.memoryPressure.getLatest();
    return evaluateMemoryPressure(snapshot, {
      platform: this.platform,
      thresholdBytes,
      commitThresholdBytes: getWindowsCommitThresholdBytes(thresholdBytes),
      commitRefusalFloorBytes: WINDOWS_COMMIT_REFUSAL_FLOOR_BYTES,
      psiStallAvg10: DEFAULT_PSI_STALL_AVG10,
      cgroupHardFloorBytes: DEFAULT_CGROUP_HARD_FLOOR_BYTES,
    }).reason;
  }

  async evictForMemoryPressure(
    excludeSessionId?: SessionId
  ): Promise<MemoryPressureEvictionResult> {
    const ongoing = this.memoryReclamation;
    if (!ongoing) {
      const reclamation = this.collectForMemoryPressure(excludeSessionId).catch(() => {
        this.deps.logger.warn('[GC] Reclamation failed; continuing with current memory pressure');
        return null;
      });
      this.memoryReclamation = reclamation;
      void reclamation
        .finally(() => {
          if (this.memoryReclamation === reclamation) this.memoryReclamation = null;
        })
        .catch(() => {});
    }
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const result = ongoing
      ? null
      : await Promise.race([
          this.memoryReclamation,
          new Promise<null>((resolve) => {
            timeout = setTimeout(() => {
              this.deps.logger.warn('[GC] Reclamation exceeded 10s; continuing in background');
              resolve(null);
            }, 10_000);
          }),
        ]).finally(() => clearTimeout(timeout));
    if (result) return result;

    // Cleanup completion never decides refusal; retain the existing live-probe and recheck rules.
    const thresholdBytes = this.config.memoryThresholdBytes;
    const commitThresholdBytes = getWindowsCommitThresholdBytes(thresholdBytes);
    const thresholds: MemoryPressureThresholds = {
      platform: this.platform,
      thresholdBytes,
      commitThresholdBytes,
      commitRefusalFloorBytes: WINDOWS_COMMIT_REFUSAL_FLOOR_BYTES,
      psiStallAvg10: DEFAULT_PSI_STALL_AVG10,
      cgroupHardFloorBytes: DEFAULT_CGROUP_HARD_FLOOR_BYTES,
    };
    let snapshot = await this.deps.memoryPressure.refresh();
    let verdict = evaluateMemoryPressure(snapshot, thresholds);
    for (
      let attempt = 0;
      verdict.block && attempt < this.config.pressureRecheckAttempts;
      attempt++
    ) {
      await this.sleep(this.config.pressureRecheckDelayMs);
      snapshot = await this.deps.memoryPressure.refresh();
      verdict = evaluateMemoryPressure(snapshot, thresholds);
    }
    return this.buildEvictionResult({
      snapshot,
      thresholdBytes,
      commitThresholdBytes,
      hadMemoryPressure: verdict.evict,
      verdict: this.config.enabled ? verdict : { evict: false, block: false, reason: null },
      evictedSessionIds: [],
    });
  }

  private async collectForMemoryPressure(
    excludeSessionId?: SessionId
  ): Promise<MemoryPressureEvictionResult> {
    const thresholdBytes = this.config.memoryThresholdBytes;
    const commitThresholdBytes = getWindowsCommitThresholdBytes(thresholdBytes);
    const thresholds: MemoryPressureThresholds = {
      platform: this.platform,
      thresholdBytes,
      commitThresholdBytes,
      commitRefusalFloorBytes: WINDOWS_COMMIT_REFUSAL_FLOOR_BYTES,
      psiStallAvg10: DEFAULT_PSI_STALL_AVG10,
      cgroupHardFloorBytes: DEFAULT_CGROUP_HARD_FLOOR_BYTES,
    };
    let memorySnapshot = await this.deps.memoryPressure.getLatest();
    let verdict = evaluateMemoryPressure(memorySnapshot, thresholds);

    // The cached sample may be seconds old. That is fine for deciding "nothing to do", but never
    // for acting: memory moves fast enough that a stale sample can both invent pressure that is
    // already over and miss pressure that just started.
    if (this.config.enabled && verdict.evict) {
      memorySnapshot = await this.deps.memoryPressure.refresh();
      verdict = evaluateMemoryPressure(memorySnapshot, thresholds);
    }

    if (!this.config.enabled || !verdict.evict) {
      return this.buildEvictionResult({
        snapshot: memorySnapshot,
        thresholdBytes,
        commitThresholdBytes,
        hadMemoryPressure: false,
        // A disabled GC never blocks: it is the operator opting out of the whole mechanism.
        verdict: this.config.enabled ? verdict : { evict: false, block: false, reason: null },
        evictedSessionIds: [],
      });
    }

    this.deps.logger.debug(
      `[GC] Memory pressure detected (${verdict.reason}): ${this.describeMemoryState(
        memorySnapshot,
        thresholdBytes,
        commitThresholdBytes
      )}`
    );

    // Evict purely idle sessions before sessions with background work or active child processes,
    // longest idle first within each tier.
    const sessions = this.getSessionsWithIdleTime();
    const deprioritized = await this.collectMemoryPressureDeprioritizedSessions(
      sessions,
      excludeSessionId
    );
    sessions.sort((a, b) => {
      const tierDiff =
        (deprioritized.has(a.sessionId) ? 1 : 0) - (deprioritized.has(b.sessionId) ? 1 : 0);
      if (tierDiff !== 0) return tierDiff;
      return b.idleMs - a.idleMs;
    });

    const evictedSessionIds: SessionId[] = [];
    for (const { sessionId, idleMs } of sessions) {
      if (!verdict.evict || evictedSessionIds.length >= this.config.maxEvictionsPerCall) {
        break;
      }

      if (excludeSessionId && sessionId === excludeSessionId) {
        continue;
      }

      if (idleMs === 0) {
        continue;
      }

      if (!(await this.isEligibleForCleanup(sessionId, 'memory_pressure', idleMs))) {
        continue;
      }

      try {
        this.deps.logger.debug(
          `[GC] Evicting session ${sessionId} (idle ${Math.round(idleMs / 1000)}s) due to memory pressure`
        );
        await this.deps.cleanSession(sessionId);
        evictedSessionIds.push(sessionId);
        // Re-check memory after eviction
        memorySnapshot = await this.deps.memoryPressure.refresh();
        verdict = evaluateMemoryPressure(memorySnapshot, thresholds);
      } catch (error) {
        this.deps.logger.error(
          `[GC] Failed to evict session ${sessionId}: ${formatErrorMessage(error)}`
        );
      }
    }

    // Last chance before failing a user's turn. Reclaimable cache comes back in milliseconds, so
    // a sample taken during a burst of file I/O can report no headroom that is already gone by
    // the time we would surface the error. Only this path pays the delay.
    for (
      let attempt = 0;
      verdict.block && attempt < this.config.pressureRecheckAttempts;
      attempt++
    ) {
      await this.sleep(this.config.pressureRecheckDelayMs);
      memorySnapshot = await this.deps.memoryPressure.refresh();
      verdict = evaluateMemoryPressure(memorySnapshot, thresholds);
      if (!verdict.block) {
        this.deps.logger.debug(
          `[GC] Memory pressure cleared on recheck ${attempt + 1}: ${this.describeMemoryState(
            memorySnapshot,
            thresholdBytes,
            commitThresholdBytes
          )}`
        );
      }
    }

    const availableMemory = memorySnapshot.availableMemoryBytes;
    const stillUnderPressure = verdict.block;

    if (evictedSessionIds.length > 0) {
      this.deps.logger.debug(
        `[GC] Memory pressure eviction complete: evicted ${evictedSessionIds.length} sessions, ` +
          `available memory now ${Math.round(availableMemory / 1024 / 1024)}MB`
      );
    } else if (stillUnderPressure) {
      this.deps.logger.debug(
        '[GC] Memory pressure persists but no idle sessions were eligible for eviction'
      );
    }

    return this.buildEvictionResult({
      snapshot: memorySnapshot,
      thresholdBytes,
      commitThresholdBytes,
      hadMemoryPressure: true,
      verdict,
      evictedSessionIds,
    });
  }

  private buildEvictionResult(options: {
    snapshot: MemoryPressureSnapshot;
    thresholdBytes: number;
    commitThresholdBytes: number;
    hadMemoryPressure: boolean;
    verdict: MemoryPressureVerdict;
    evictedSessionIds: SessionId[];
  }): MemoryPressureEvictionResult {
    const { snapshot, thresholdBytes, commitThresholdBytes, verdict } = options;
    return {
      availableMemoryBytes: snapshot.availableMemoryBytes,
      thresholdBytes,
      hadMemoryPressure: options.hadMemoryPressure,
      stillUnderPressure: verdict.block,
      evictedSessionIds: options.evictedSessionIds,
      pressureReason: verdict.reason,
      ...(snapshot.memoryPressureLevel !== undefined
        ? { memoryPressureLevel: snapshot.memoryPressureLevel }
        : {}),
      ...(snapshot.cgroup !== undefined ? { cgroup: snapshot.cgroup } : {}),
      ...(snapshot.hostAvailableBytes !== undefined
        ? { hostAvailableBytes: snapshot.hostAvailableBytes }
        : {}),
      ...(snapshot.availableCommitBytes !== undefined
        ? {
            availableCommitBytes: snapshot.availableCommitBytes,
            commitThresholdBytes,
            commitRefusalFloorBytes: WINDOWS_COMMIT_REFUSAL_FLOOR_BYTES,
            commitLimitBytes: snapshot.commitLimitBytes,
            committedBytes: snapshot.committedBytes,
            // Both stay absent when page file growth could not be determined.
            ...(snapshot.commitGrowthBytes !== undefined
              ? { commitGrowthBytes: snapshot.commitGrowthBytes }
              : {}),
            ...(snapshot.effectiveAvailableCommitBytes !== undefined
              ? { effectiveAvailableCommitBytes: snapshot.effectiveAvailableCommitBytes }
              : {}),
          }
        : {}),
    };
  }

  private sleep(ms: number): Promise<void> {
    if (this.deps.sleep) return this.deps.sleep(ms);
    return new Promise((resolve) => {
      setTimeout(resolve, ms).unref?.();
    });
  }

  private describeMemoryState(
    snapshot: MemoryPressureSnapshot,
    thresholdBytes: number,
    commitThresholdBytes: number
  ): string {
    if (snapshot.memoryPressureLevel !== undefined) {
      return `kernel pressure level ${snapshot.memoryPressureLevel}`;
    }

    const mb = (bytes: number) => Math.round(bytes / 1024 / 1024);
    const cgroup = snapshot.cgroup;
    if (cgroup) {
      return (
        `cgroup ${cgroup.path}: hard headroom ${mb(cgroup.hardHeadroomBytes)}MB + ` +
        `reclaimable ${mb(cgroup.reclaimableBytes)}MB (of ${mb(cgroup.stat.activeFileBytes)}MB ` +
        `active file cache not counted), host available ` +
        `${snapshot.hostAvailableBytes !== undefined ? mb(snapshot.hostAvailableBytes) : '?'}MB, ` +
        `PSI some avg10 ${cgroup.psiSomeAvg10 ?? '?'}, threshold ${mb(thresholdBytes)}MB`
      );
    }

    // The growth term is the whole reason this platform stopped refusing healthy machines, so
    // it is logged next to the raw headroom rather than folded silently into one total.
    // "unknown" is a distinct state from 0 and must read that way: it means the probe could not
    // rule growth out, which is why no turn was refused.
    const growthText =
      snapshot.commitGrowthBytes !== undefined
        ? `${mb(snapshot.commitGrowthBytes)}MB page file growth`
        : 'page file growth unknown';
    const commitText =
      snapshot.availableCommitBytes !== undefined
        ? `, commit headroom ${mb(snapshot.availableCommitBytes)}MB + ${growthText} ` +
          `(reclaim threshold: ${mb(commitThresholdBytes)}MB, refusal floor: ` +
          `${mb(WINDOWS_COMMIT_REFUSAL_FLOOR_BYTES)}MB)`
        : '';
    return (
      `${Math.round(snapshot.availableMemoryBytes / 1024 / 1024)}MB available ` +
      `(threshold: ${Math.round(thresholdBytes / 1024 / 1024)}MB)${commitText}`
    );
  }

  /** Live heap or linear memory past its pressure threshold. Each is compared with its own ceiling. */
  private isUnderWasmPressure(): boolean {
    const stats = this.deps.readWasmMemory?.() ?? null;
    if (stats === null) return false;
    const heapHigh = stats.liveHeapBytes >= this.config.wasmPressureHeapBytes;
    const linearHigh =
      stats.linearExceeded || stats.linearBytes >= this.config.wasmPressureLinearBytes;
    if (!heapHigh && !linearHigh) return false;
    if (!this.wasmPressureLogged) {
      this.wasmPressureLogged = true;
      const mib = (bytes: number) => Math.round(bytes / 1024 / 1024);
      this.deps.logger.warn(
        `[GC] Loro WebAssembly live heap ${mib(stats.liveHeapBytes)}MiB ` +
          `(pressure at ${mib(this.config.wasmPressureHeapBytes)}MiB), linear ` +
          `${mib(stats.linearBytes)}MiB (pressure at ${mib(this.config.wasmPressureLinearBytes)}MiB); ` +
          `collecting sessions idle for ${Math.round(this.config.wasmPressureIdleTimeoutMs / 1000)}s ` +
          'and reclaiming Loro memory'
      );
    }
    return true;
  }

  /**
   * Get idle sessions eligible for cleanup, sorted by idle time (longest idle first).
   */
  private async getIdleCandidates(
    idleTimeoutMs: number,
    purpose: CleanupPurpose = 'idle'
  ): Promise<Array<{ sessionId: SessionId; idleMs: number }>> {
    const sessions = this.getSessionsWithIdleTime();
    const candidates: Array<{ sessionId: SessionId; idleMs: number }> = [];

    for (const session of sessions) {
      if (this.deps.getSessionLastActivity(session.sessionId) === undefined) {
        continue;
      }
      if (session.idleMs < idleTimeoutMs) {
        continue;
      }

      if (
        !(await this.isEligibleForCleanup(
          session.sessionId,
          purpose,
          session.idleMs,
          idleTimeoutMs
        ))
      ) {
        continue;
      }

      candidates.push(session);
    }

    if (purpose !== 'idle' || candidates.length === 0 || !this.deps.probeActiveChildProcesses) {
      return candidates;
    }

    const probeTargets: ChildProcessProbeTarget[] = candidates
      .filter((candidate) => candidate.idleMs < this.config.activeChildProcessMaxIdleMs)
      .map((candidate) => ({
        sessionId: candidate.sessionId,
        lastActivityMs: this.deps.getSessionLastActivity(candidate.sessionId),
      }));
    if (probeTargets.length === 0) {
      return candidates;
    }

    const childStates = await this.safeProbeActiveChildProcesses(probeTargets);
    return candidates.filter((candidate) => {
      const state = childStates.get(candidate.sessionId);
      if (state === 'active' || state === 'pending' || state === 'unknown') {
        this.deps.logger.debug(
          `[GC] Sparing idle session ${candidate.sessionId} (idle ${Math.round(candidate.idleMs / 1000)}s): descendant processes ${state}`
        );
        return false;
      }
      return true;
    });
  }

  private async collectMemoryPressureDeprioritizedSessions(
    sessions: ReadonlyArray<{ sessionId: SessionId; idleMs: number }>,
    excludeSessionId?: SessionId
  ): Promise<Set<SessionId>> {
    const deprioritized = new Set<SessionId>();
    const probeTargets: ChildProcessProbeTarget[] = [];
    for (const { sessionId, idleMs } of sessions) {
      if (
        idleMs === 0 ||
        (excludeSessionId && sessionId === excludeSessionId) ||
        this.deps.hasActiveTurn(sessionId) ||
        this.deps.hasPendingUpdates(sessionId) ||
        this.deps.isArchiveInFlight(sessionId)
      ) {
        continue;
      }
      const nativeWork = this.deps.getNativeWork(sessionId);
      if (nativeWork === 'background') {
        deprioritized.add(sessionId);
      } else if (nativeWork === null && this.deps.probeActiveChildProcesses) {
        probeTargets.push({
          sessionId,
          lastActivityMs: this.deps.getSessionLastActivity(sessionId),
        });
      }
    }

    if (probeTargets.length > 0 && this.deps.probeActiveChildProcesses) {
      const childStates = await this.safeProbeActiveChildProcesses(probeTargets);
      for (const { sessionId } of probeTargets) {
        const state = childStates.get(sessionId);
        if (state === 'active' || state === 'pending') {
          deprioritized.add(sessionId);
        }
      }
    }
    return deprioritized;
  }

  private async safeProbeActiveChildProcesses(
    targets: readonly ChildProcessProbeTarget[]
  ): Promise<ReadonlyMap<SessionId, ChildProcessActivityState>> {
    if (!this.deps.probeActiveChildProcesses) return new Map();
    try {
      return await this.deps.probeActiveChildProcesses(targets);
    } catch (error) {
      this.deps.logger.warn(`[GC] Active child process probe failed: ${formatErrorMessage(error)}`);
      return new Map(targets.map(({ sessionId }) => [sessionId, 'unknown' as const]));
    }
  }

  private getSessionsWithIdleTime(): Array<{ sessionId: SessionId; idleMs: number }> {
    const now = Date.now();
    const result: Array<{ sessionId: SessionId; idleMs: number }> = [];
    const sessionIds = this.deps.getSessionIds();

    for (const sessionId of sessionIds) {
      const lastActivity = this.deps.getSessionLastActivity(sessionId);
      if (lastActivity === undefined) {
        // No activity record, probably just created, treat as most recent (protected)
        result.push({ sessionId, idleMs: 0 });
        continue;
      }

      const idleMs = now - lastActivity;
      result.push({ sessionId, idleMs });
    }

    return result;
  }

  /**
   * Check if a session is eligible for cleanup.
   * A session is NOT eligible if it has an active turn, native agent work (see the class doc),
   * an active goal, pending updates, pending user work, or archive in flight.
   */
  private async isEligibleForCleanup(
    sessionId: SessionId,
    purpose: CleanupPurpose,
    idleMs: number,
    idleTimeoutMs = this.config.idleTimeoutMs
  ): Promise<boolean> {
    try {
      return await this.checkCleanupEligibility(sessionId, purpose, idleMs, idleTimeoutMs);
    } catch {
      this.deps.logger.warn(`[GC] Eligibility check failed for ${sessionId}; retaining session`);
      return false;
    }
  }

  private async checkCleanupEligibility(
    sessionId: SessionId,
    purpose: CleanupPurpose,
    idleMs: number,
    idleTimeoutMs: number
  ): Promise<boolean> {
    if (this.deps.hasActiveTurn(sessionId)) {
      return false;
    }

    const nativeWork = this.deps.getNativeWork(sessionId);
    if (nativeWork === 'running') {
      return false;
    }
    if (
      nativeWork === 'background' &&
      purpose === 'idle' &&
      idleMs < this.config.nativeBackgroundMaxIdleMs
    ) {
      return false;
    }

    if (await this.deps.hasActiveGoal(sessionId)) {
      return false;
    }

    if (this.deps.hasPendingUpdates(sessionId)) {
      return false;
    }

    if (await this.deps.hasPendingUserWork(sessionId)) {
      return false;
    }

    if (this.deps.isArchiveInFlight(sessionId)) {
      return false;
    }

    if (this.deps.hasActiveTurn(sessionId)) return false;
    const currentWork = this.deps.getNativeWork(sessionId);
    if (currentWork === 'running') return false;
    if (purpose === 'idle') {
      const lastActivity = this.deps.getSessionLastActivity(sessionId);
      if (lastActivity === undefined) return false;
      const currentIdleMs = Date.now() - lastActivity;
      if (currentIdleMs < idleTimeoutMs) return false;
      if (currentWork === 'background' && currentIdleMs < this.config.nativeBackgroundMaxIdleMs) {
        return false;
      }
    }
    return true;
  }

  /**
   * Re-check eligibility right before cleanup to guard against races.
   * Also verifies the session hasn't become active since candidate selection.
   */
  private async isStillEligibleForGC(
    sessionId: SessionId,
    idleTimeoutMs: number,
    purpose: CleanupPurpose = 'idle'
  ): Promise<boolean> {
    const lastActivity = this.deps.getSessionLastActivity(sessionId);
    if (lastActivity === undefined) {
      return false;
    }
    const idleMs = Date.now() - lastActivity;
    if (idleMs < idleTimeoutMs) {
      return false;
    }

    return await this.isEligibleForCleanup(sessionId, purpose, idleMs, idleTimeoutMs);
  }
}
