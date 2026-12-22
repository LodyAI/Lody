import { toShared } from '@/platform/process-options';
import fs from 'fs';
import path from 'path';

import {
  STATUS_VIEW_IDLE_AFTER_MS,
  statusViewActivityAt,
  statusViewIdle,
  statusViewTier,
  type RepoId,
  type SessionId,
  type SessionMeta,
} from '@lody/shared';

import { runCommandTextLegacy } from '@lody/shared/node/process';

import { formatErrorMessage } from '@/utils/format-error';
import type { Logger } from '@/utils/logger';

import {
  cleanWorktreeArtifacts,
  clearWorktreeArtifactsCleaned,
  markWorktreeArtifactsCleaned,
  type WorktreeArtifactCleanResult,
} from './worktree-artifact-cleaner';
import { getWorktreeManager } from './worktree-manager';
import { reclaimedEntryOwner } from './worktree-reclaim';

const GIT_PROBE_TIMEOUT_MS = 30_000;

export const SETTLED_ARTIFACT_CLEANUP_GRACE_MS = 24 * 60 * 60 * 1000;
/** A settled root's clean worktree is removed (branch and kept files preserved) after this. */
export const SETTLED_WORKTREE_RECLAIM_GRACE_MS = 3 * 24 * 60 * 60 * 1000;
/** A worktree found ineligible for reclaim is inspected again after this. */
const RECLAIM_RECHECK_DELAY_MS = 6 * 60 * 60 * 1000;
const RECLAIM_STAGING_STALE_MS = 60 * 60 * 1000;
/** Clean-state inspections per sweep; each one runs several git commands. */
export const RECLAIM_MAX_INSPECTIONS_PER_SWEEP = 10;
/** Directories reclaimed per sweep, so a backlog drains gradually instead of in one burst. */
export const RECLAIM_MAX_PER_SWEEP = 3;
/** Reclaim waits while the one-minute load average exceeds this share of the CPU count. */
export const RECLAIM_MAX_LOAD_PER_CPU = 0.7;

/**
 * Why the machine is too busy for settled reclaim, or null when it is idle enough.
 * Reclaim is deferrable housekeeping: any running turn on this machine, a high load
 * average, or memory pressure postpones it to a later sweep.
 */
export function resolveReclaimBusyReason(input: {
  activeTurns: number;
  loadAverage: number;
  cpuCount: number;
  memoryPressure: string | null;
}): string | null {
  if (input.activeTurns > 0) return `${input.activeTurns} active turn(s)`;
  if (input.cpuCount > 0 && input.loadAverage > input.cpuCount * RECLAIM_MAX_LOAD_PER_CPU) {
    return `load average ${input.loadAverage.toFixed(2)} on ${input.cpuCount} CPU(s)`;
  }
  if (input.memoryPressure) return `memory pressure (${input.memoryPressure})`;
  return null;
}

const finiteTimestamp = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;

export function resolveSettledSinceMs(meta: SessionMeta, nowMs: number): number | null {
  if (meta.parentSessionId || meta.isArchived === true || meta.isPinned === true) {
    return null;
  }

  const isWorking = meta.status?.type === 'running' || meta.status?.type === 'initializing';
  const isWaitingPermission = meta.status?.type === 'requestPermission';
  const lastMessageAt = finiteTimestamp(meta.lastMessageAt);
  const createdAtMs = Date.parse(meta.createdAt ?? '') || 0;
  const activityAt = lastMessageAt ?? createdAtMs;

  const tierInput = {
    activityAt,
    isWorking,
    isWaitingPermission,
    snoozedUntil: finiteTimestamp(meta.snoozedUntil),
    settledAt: finiteTimestamp(meta.settledAt),
    focusRestoredAt: finiteTimestamp(meta.focusRestoredAt),
  };
  const tier = statusViewTier(tierInput, nowMs);
  const effectiveMessageMs = statusViewActivityAt(activityAt, tierInput.snoozedUntil, nowMs);
  if (tier === 'settled') {
    return tierInput.settledAt;
  }

  if (!statusViewIdle(tierInput, nowMs)) {
    return null;
  }
  const effectiveActivityMs = Math.max(effectiveMessageMs, tierInput.focusRestoredAt ?? 0);
  return effectiveActivityMs + STATUS_VIEW_IDLE_AFTER_MS;
}

/**
 * What the workspace knows about the root Session that owns a managed workdir.
 *
 * `unknown` is not evidence of anything: the same data directory serves every
 * workspace this machine joins, so a directory this workspace has never heard
 * of may belong to a live Session elsewhere. `archived` and `deleted` make a
 * directory eligible for removal. `settled` first makes its gitignored code
 * artifacts eligible for cleanup, then a clean worktree eligible for reclaim:
 * removal that the next turn reverses from the preserved branch and kept files.
 */
export type WorktreeOwnerState =
  | { kind: 'unknown' }
  | { kind: 'active' }
  | { kind: 'settled'; meta: SessionMeta; settledSinceMs: number }
  | { kind: 'archived'; meta: SessionMeta }
  | { kind: 'deleted'; meta: SessionMeta | undefined };

export type WorktreeGcDeps = {
  /** `<data>/repos`; every Lody-created worktree lives at `<reposDir>/<repoId>/worktrees/<sessionId>`. */
  reposDir: string;
  /** `<data>/chats`; no-project workdirs are named after their root Session. */
  chatsDir: string;
  logger: Logger;
  /**
   * Whether workspace metadata is complete enough to trust an `archived` or
   * `deleted` answer. Before the first full sync a not-yet-seen Session and a
   * deleted one look alike, so the sweep does nothing.
   */
  hasCompleteMetadata: () => boolean;
  readOwnerState: (sessionId: SessionId) => Promise<WorktreeOwnerState>;
  /** The Session's process or a shared worktree terminal is active; leave its directory for the next sweep. */
  isRuntimeActive: (sessionId: SessionId, worktreePath?: string) => boolean;
  /**
   * User-configured cleanup hook, run once before the directory goes away.
   * Failures are the callee's to report; a rejection here is logged and does
   * not keep the directory.
   */
  runCleanupScript: (input: {
    sessionId: SessionId;
    meta: SessionMeta | undefined;
    worktreePath: string;
  }) => Promise<void>;
  /**
   * Called when a removed or reclaimed worktree's branch, as git reports it,
   * differs from `meta.branchName` (renamed in a terminal, never written back).
   * Recreation reads `branchName`, so the real name must be kept.
   */
  recordWorktreeBranch: (sessionId: SessionId, branchName: string) => Promise<void>;
  archiveProjectGroup?: (input: { sessionId: SessionId; worktreePath: string }) => Promise<void>;
  cleanArtifacts?: (
    worktreePath: string,
    options: {
      shouldAbort: () => boolean | Promise<boolean>;
      onBeforeDelete?: (targetPath: string) => Promise<void>;
    }
  ) => Promise<WorktreeArtifactCleanResult>;
  settledArtifactGraceMs?: number;
  settledReclaimGraceMs?: number;
  reclaimKeptBytesLimit?: number;
  /**
   * Why settled reclaim should wait this sweep (see `resolveReclaimBusyReason`), or null.
   * Archive removal and artifact cleanup do not consult it. Absent means never busy.
   */
  reclaimBusyReason?: () => Promise<string | null>;
  reclaimMaxInspectionsPerSweep?: number;
  reclaimMaxPerSweep?: number;
  now?: () => number;
  retryBaseDelayMs?: number;
  retryMaxDelayMs?: number;
};

export type WorktreeGcSweepResult = {
  scanned: number;
  /** Directories removed this sweep: archived/deleted owners and reclaimed settled ones. */
  removed: SessionId[];
  artifactsCleaned: SessionId[];
  failed: SessionId[];
};

const DEFAULT_RETRY_BASE_DELAY_MS = 30_000;
const DEFAULT_RETRY_MAX_DELAY_MS = 60 * 60_000;
const SAFE_SESSION_DIR_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

type SettledReclaimCandidate = {
  repoId: RepoId;
  sessionId: SessionId;
  worktreePath: string;
  settledSinceMs: number;
};

type ReclaimBudget = { inspections: number; reclaims: number };

type RepoSource =
  | { kind: 'github' }
  | { kind: 'local-shared'; originalRootPath: string; sourceGitDir?: string };

/**
 * Reconciles the Lody-managed worktree tree against Session state: a directory
 * whose root Session is archived or deleted is removed, after a backup commit,
 * with its branch preserved. There is no request and no acknowledgement; the
 * directory's existence is the only evidence that work remains, so every sweep
 * is safe to repeat. Chat workdirs are also reconciled, but archive removes only
 * empty directories because they have no Git backup.
 */
export class WorktreeGarbageCollector {
  private readonly deps: WorktreeGcDeps;
  private readonly inFlight = new Set<string>();
  private readonly retryState = new Map<string, { attempt: number; notBeforeMs: number }>();
  private readonly settledCleanedState = new Map<string, number>();
  private readonly lastActiveObservedAt = new Map<string, number>();
  private sweepPromise: Promise<WorktreeGcSweepResult> | null = null;
  private rerunRequested = false;

  constructor(deps: WorktreeGcDeps) {
    this.deps = deps;
  }

  /**
   * Runs a sweep, coalescing concurrent requests: a request that arrives while a
   * sweep is running schedules exactly one follow-up sweep after it finishes.
   */
  schedule(): Promise<WorktreeGcSweepResult> {
    if (this.sweepPromise) {
      this.rerunRequested = true;
      return this.sweepPromise;
    }
    this.sweepPromise = this.sweep()
      .catch((error: unknown) => {
        this.deps.logger.debug(`[worktree-gc] Sweep failed: ${formatErrorMessage(error)}`);
        return {
          scanned: 0,
          removed: [],
          artifactsCleaned: [],
          failed: [],
        } satisfies WorktreeGcSweepResult;
      })
      .finally(() => {
        this.sweepPromise = null;
        if (this.rerunRequested) {
          this.rerunRequested = false;
          void this.schedule();
        }
      });
    return this.sweepPromise;
  }

  async waitForIdle(): Promise<void> {
    while (this.sweepPromise) {
      await this.sweepPromise;
    }
  }

  async sweep(): Promise<WorktreeGcSweepResult> {
    const result: WorktreeGcSweepResult = {
      scanned: 0,
      removed: [],
      artifactsCleaned: [],
      failed: [],
    };
    if (!this.deps.hasCompleteMetadata()) {
      this.deps.logger.debug('[worktree-gc] Workspace metadata incomplete; skipping sweep');
      return result;
    }

    const reclaimCandidates: SettledReclaimCandidate[] = [];
    for (const { repoId, worktreesDir } of this.listRepoWorktreeDirs()) {
      for (const sessionId of this.listSessionDirs(worktreesDir)) {
        result.scanned += 1;
        const worktreePath = path.join(worktreesDir, sessionId);
        if (this.inFlight.has(sessionId)) continue;

        const state = await this.deps.readOwnerState(sessionId);
        if (state.kind === 'active') {
          this.lastActiveObservedAt.set(sessionId, this.now());
          this.settledCleanedState.delete(sessionId);
          this.retryState.delete(`settled:${sessionId}`);
          this.retryState.delete(`reclaim:${sessionId}`);
          continue;
        }
        if (state.kind === 'settled') {
          const settledSinceMs = this.reclaimDueSince(repoId, sessionId, state);
          if (settledSinceMs === null) {
            await this.sweepSettledArtifacts(sessionId, worktreePath, state.settledSinceMs, result);
          } else {
            reclaimCandidates.push({ repoId, sessionId, worktreePath, settledSinceMs });
          }
          continue;
        }
        if (state.kind !== 'archived' && state.kind !== 'deleted') continue;
        if (!this.isRetryDue(sessionId)) continue;
        if (this.deps.isRuntimeActive(sessionId)) {
          this.deps.logger.debug(
            `[worktree-gc] ${sessionId} runtime still releasing; deferring worktree removal`
          );
          continue;
        }

        this.inFlight.add(sessionId);
        try {
          const branchName = await this.remove({
            repoId,
            sessionId,
            worktreePath,
            meta: state.meta,
          });
          if (
            state.kind === 'archived' &&
            branchName &&
            branchName !== state.meta.branchName?.trim()
          ) {
            await this.deps.recordWorktreeBranch(sessionId, branchName);
          }
          await clearWorktreeArtifactsCleaned(worktreePath);
          this.retryState.delete(sessionId);
          this.retryState.delete(`settled:${sessionId}`);
          this.settledCleanedState.delete(sessionId);
          this.lastActiveObservedAt.delete(sessionId);
          result.removed.push(sessionId);
          this.deps.logger.info(
            `[worktree-gc] Removed ${state.kind} session worktree ${worktreePath} (branch preserved)`
          );
        } catch (error) {
          this.scheduleRetry(sessionId);
          result.failed.push(sessionId);
          this.deps.logger.warn(
            `[worktree-gc] Failed to remove worktree ${worktreePath}; will retry: ${formatErrorMessage(error)}`
          );
        } finally {
          this.inFlight.delete(sessionId);
        }
      }
      await this.sweepReclaimedFiles(repoId);
    }
    await this.sweepSettledReclaims(reclaimCandidates, result);
    // Keep the existing worktree sweep ahead of chat filesystem I/O.
    await this.sweepChatWorkdirs(result);
    return result;
  }

  /**
   * The effective settled time when this owner's worktree is due for a reclaim
   * attempt, or null when it is not (artifact cleanup still applies then).
   */
  private reclaimDueSince(
    repoId: RepoId,
    sessionId: SessionId,
    state: Extract<WorktreeOwnerState, { kind: 'settled' }>
  ): number | null {
    // Project groups have their own archive procedure and are not reclaimed.
    if (repoId.startsWith('project-')) return null;
    const graceMs = this.deps.settledReclaimGraceMs ?? SETTLED_WORKTREE_RECLAIM_GRACE_MS;
    const settledSinceMs = Math.max(
      state.settledSinceMs,
      this.lastActiveObservedAt.get(sessionId) ?? 0
    );
    if (this.now() - settledSinceMs < graceMs) return null;
    if (!this.isRetryDue(`reclaim:${sessionId}`)) return null;
    return settledSinceMs;
  }

  /**
   * Reclaims due worktrees oldest-settled first, within the per-sweep budget and
   * only while the machine is idle. A candidate not reclaimed this sweep (busy,
   * over budget, or ineligible) still gets settled artifact cleanup.
   */
  private async sweepSettledReclaims(
    candidates: SettledReclaimCandidate[],
    result: WorktreeGcSweepResult
  ): Promise<void> {
    if (candidates.length === 0) return;
    candidates.sort((a, b) => a.settledSinceMs - b.settledSinceMs);
    const budget: ReclaimBudget = {
      inspections: this.deps.reclaimMaxInspectionsPerSweep ?? RECLAIM_MAX_INSPECTIONS_PER_SWEEP,
      reclaims: this.deps.reclaimMaxPerSweep ?? RECLAIM_MAX_PER_SWEEP,
    };
    let busyReason: string | null = null;
    for (const candidate of candidates) {
      const { repoId, sessionId, worktreePath } = candidate;
      if (this.inFlight.has(sessionId)) continue;
      // Earlier candidates and other repositories may have taken a while; act on fresh state.
      const state = await this.deps.readOwnerState(sessionId);
      if (state.kind !== 'settled') continue;
      let reclaimed = false;
      if (
        busyReason === null &&
        budget.inspections > 0 &&
        budget.reclaims > 0 &&
        this.reclaimDueSince(repoId, sessionId, state) !== null
      ) {
        busyReason = (await this.deps.reclaimBusyReason?.()) ?? null;
        if (busyReason !== null) {
          this.deps.logger.debug(
            `[worktree-gc] Deferring settled worktree reclaim: machine busy (${busyReason})`
          );
        } else {
          reclaimed = await this.sweepSettledReclaim(
            repoId,
            sessionId,
            worktreePath,
            state,
            budget,
            result
          );
        }
      }
      if (!reclaimed) {
        await this.sweepSettledArtifacts(sessionId, worktreePath, state.settledSinceMs, result);
      }
    }
  }

  /**
   * Reclaims a long-settled root's clean worktree. Returns true only when the
   * directory is gone; otherwise artifact cleanup still applies to it.
   */
  private async sweepSettledReclaim(
    repoId: RepoId,
    sessionId: SessionId,
    worktreePath: string,
    state: Extract<WorktreeOwnerState, { kind: 'settled' }>,
    budget: ReclaimBudget,
    result: WorktreeGcSweepResult
  ): Promise<boolean> {
    const retryKey = `reclaim:${sessionId}`;
    if (this.deps.isRuntimeActive(sessionId, worktreePath)) return false;
    const source = await this.resolveRepoSource(repoId);
    if (source === null) return false;

    const manager = getWorktreeManager({
      repoId,
      ...(source.kind === 'local-shared' ? { source } : {}),
      logger: this.deps.logger,
    });
    const limit = this.deps.reclaimKeptBytesLimit;
    const limitOption = limit === undefined ? {} : { keptBytesLimit: limit };
    this.inFlight.add(sessionId);
    try {
      budget.inspections -= 1;
      const inspection = await manager.inspectDormantWorktree(sessionId, limitOption);
      if (!inspection) return false;
      if (!inspection.eligible) {
        this.deferRetry(retryKey, RECLAIM_RECHECK_DELAY_MS);
        this.deps.logger.debug(
          `[worktree-gc] Keeping settled worktree ${worktreePath}: ${inspection.reason}`
        );
        return false;
      }
      try {
        await this.deps.runCleanupScript({ sessionId, meta: state.meta, worktreePath });
      } catch (error) {
        this.deps.logger.warn(
          `[worktree-gc] Cleanup script for ${sessionId} failed; reclaiming anyway: ${formatErrorMessage(error)}`
        );
      }
      // The marker outlives the directory: whichever path recreates it next (the owner's
      // turn or a child Tab's), or a survivor whose cleanup script already ran, reruns setup.
      await markWorktreeArtifactsCleaned(worktreePath);
      const outcome = await manager.reclaimDormantWorktree(sessionId, {
        ...limitOption,
        nowMs: this.now(),
        isInUse: () => this.deps.isRuntimeActive(sessionId, worktreePath),
        shouldAbort: async () => {
          if (this.deps.isRuntimeActive(sessionId, worktreePath)) return true;
          const fresh = await this.deps.readOwnerState(sessionId);
          return fresh.kind !== 'settled' || fresh.settledSinceMs !== state.settledSinceMs;
        },
        recordBranch: async (branchName) => {
          if (branchName !== state.meta.branchName?.trim()) {
            await this.deps.recordWorktreeBranch(sessionId, branchName);
          }
        },
      });
      if (outcome.kind === 'retained') {
        this.deferRetry(retryKey, RECLAIM_RECHECK_DELAY_MS);
        this.deps.logger.debug(
          `[worktree-gc] Keeping settled worktree ${worktreePath}: ${outcome.reason}`
        );
        return false;
      }
      budget.reclaims -= 1;
      this.retryState.delete(retryKey);
      this.retryState.delete(`settled:${sessionId}`);
      this.settledCleanedState.delete(sessionId);
      this.lastActiveObservedAt.delete(sessionId);
      result.removed.push(sessionId);
      this.deps.logger.info(
        `[worktree-gc] Reclaimed settled worktree ${worktreePath} (branch ${outcome.branchName} preserved, ${outcome.keptFiles} ignored file(s) kept)`
      );
      return true;
    } catch (error) {
      this.scheduleRetry(retryKey);
      result.failed.push(sessionId);
      this.deps.logger.warn(
        `[worktree-gc] Failed to reclaim settled worktree ${worktreePath}; will retry: ${formatErrorMessage(error)}`
      );
      return false;
    } finally {
      this.inFlight.delete(sessionId);
    }
  }

  /**
   * Files kept by a reclaim follow the archive rule for ignored files: an archived or
   * deleted owner discards them. Abandoned staging copies are removed once stale.
   */
  private async sweepReclaimedFiles(repoId: RepoId): Promise<void> {
    const dir = path.join(this.deps.reposDir, repoId, 'reclaimed');
    let names: string[];
    try {
      names = await fs.promises.readdir(dir);
    } catch {
      return;
    }
    for (const name of names) {
      const owner = reclaimedEntryOwner(name) as SessionId | null;
      if (!owner || this.inFlight.has(owner)) continue;
      const entryPath = path.join(dir, name);
      try {
        if (name.includes('.staging-')) {
          const stat = await fs.promises.lstat(entryPath);
          if (this.now() - stat.mtimeMs < RECLAIM_STAGING_STALE_MS) continue;
        } else {
          const state = await this.deps.readOwnerState(owner);
          if (state.kind !== 'archived' && state.kind !== 'deleted') continue;
          await clearWorktreeArtifactsCleaned(
            path.join(this.deps.reposDir, repoId, 'worktrees', owner)
          );
        }
        await fs.promises.rm(entryPath, { recursive: true, force: true });
        this.deps.logger.info(`[worktree-gc] Removed reclaimed files ${entryPath}`);
      } catch (error) {
        this.deps.logger.warn(
          `[worktree-gc] Failed to remove reclaimed files ${entryPath}; will retry: ${formatErrorMessage(error)}`
        );
      }
    }
  }

  private async sweepSettledArtifacts(
    sessionId: SessionId,
    worktreePath: string,
    settledSinceMs: number,
    result: WorktreeGcSweepResult
  ): Promise<void> {
    const graceMs = this.deps.settledArtifactGraceMs ?? SETTLED_ARTIFACT_CLEANUP_GRACE_MS;
    const effectiveSettledSinceMs = Math.max(
      settledSinceMs,
      this.lastActiveObservedAt.get(sessionId) ?? 0
    );
    if (this.now() - effectiveSettledSinceMs < graceMs) {
      return;
    }
    if (this.settledCleanedState.get(sessionId) === effectiveSettledSinceMs) {
      return;
    }
    const retryKey = `settled:${sessionId}`;
    if (!this.isRetryDue(retryKey)) {
      return;
    }
    if (this.deps.isRuntimeActive(sessionId, worktreePath)) {
      this.deps.logger.debug(
        `[worktree-gc] ${sessionId} runtime active; deferring settled artifact cleanup`
      );
      return;
    }

    this.inFlight.add(sessionId);
    try {
      const clean = this.deps.cleanArtifacts ?? cleanWorktreeArtifacts;
      let markedCleaned = false;
      const cleanResult = await clean(worktreePath, {
        shouldAbort: async () => {
          if (this.deps.isRuntimeActive(sessionId, worktreePath)) return true;
          const freshState = await this.deps.readOwnerState(sessionId);
          return freshState.kind !== 'settled' || freshState.settledSinceMs !== settledSinceMs;
        },
        onBeforeDelete: async () => {
          if (markedCleaned) return;
          await markWorktreeArtifactsCleaned(worktreePath);
          markedCleaned = true;
        },
      });
      if (cleanResult.aborted) {
        this.deps.logger.debug(
          `[worktree-gc] Aborted settled artifact cleanup for ${sessionId}; session or runtime became active`
        );
        return;
      }
      if (cleanResult.errors.length > 0) {
        this.scheduleRetry(retryKey);
        result.failed.push(sessionId);
        const summary = cleanResult.errors
          .slice(0, 3)
          .map((err) => `${err.path}: ${err.message}`)
          .join('; ');
        this.deps.logger.warn(
          `[worktree-gc] Settled artifact cleanup for ${worktreePath} had ${cleanResult.errors.length} error(s); will retry: ${summary}`
        );
        return;
      }
      this.retryState.delete(retryKey);
      this.settledCleanedState.set(sessionId, effectiveSettledSinceMs);
      if (cleanResult.deletedPaths.length > 0) {
        result.artifactsCleaned.push(sessionId);
        this.deps.logger.info(
          `[worktree-gc] Cleaned ${cleanResult.deletedPaths.length} gitignored artifact dir(s) from settled worktree ${worktreePath}`
        );
      }
    } catch (error) {
      this.scheduleRetry(retryKey);
      result.failed.push(sessionId);
      this.deps.logger.warn(
        `[worktree-gc] Failed to clean settled worktree artifacts ${worktreePath}; will retry: ${formatErrorMessage(error)}`
      );
    } finally {
      this.inFlight.delete(sessionId);
    }
  }

  private async sweepChatWorkdirs(result: WorktreeGcSweepResult): Promise<void> {
    const { chatsDir } = this.deps;
    if (!this.isRetryDue(chatsDir)) return;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(chatsDir, { withFileTypes: true });
      this.retryState.delete(chatsDir);
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return;
      this.scheduleRetry(chatsDir);
      this.deps.logger.warn(
        `[worktree-gc] Failed to read chat workdirs ${chatsDir}; will retry: ${formatErrorMessage(error)}`
      );
      return;
    }

    for (const entry of entries) {
      if (!entry.isDirectory() || !SAFE_SESSION_DIR_RE.test(entry.name)) continue;
      const sessionId = entry.name as SessionId;
      result.scanned += 1;
      const workdir = path.join(chatsDir, sessionId);
      if (this.inFlight.has(workdir) || !this.isRetryDue(workdir)) continue;
      this.inFlight.add(workdir);
      try {
        const state = await this.deps.readOwnerState(sessionId);
        if (state.kind !== 'archived' && state.kind !== 'deleted') continue;
        if (this.deps.isRuntimeActive(sessionId)) {
          this.deps.logger.debug(
            `[worktree-gc] ${sessionId} runtime still releasing; deferring chat workdir removal`
          );
          continue;
        }
        if (state.kind === 'archived') {
          // rmdir checks emptiness at removal; never discard an archived chat's files.
          try {
            await fs.promises.rmdir(workdir);
          } catch (error) {
            const code = error instanceof Error && 'code' in error ? error.code : undefined;
            if (code !== 'ENOTEMPTY' && code !== 'EEXIST') throw error;
            this.retryState.delete(workdir);
            continue;
          }
        } else {
          await fs.promises.rm(workdir, { recursive: true, force: true });
        }
        this.retryState.delete(workdir);
        result.removed.push(sessionId);
        this.deps.logger.info(`[worktree-gc] Removed ${state.kind} chat workdir ${workdir}`);
      } catch (error) {
        this.scheduleRetry(workdir);
        result.failed.push(sessionId);
        this.deps.logger.warn(
          `[worktree-gc] Failed to clean chat workdir ${workdir}; will retry: ${formatErrorMessage(error)}`
        );
      } finally {
        this.inFlight.delete(workdir);
      }
    }
  }

  /** Returns the branch the removed worktree was on, when git could tell. */
  private async remove(input: {
    repoId: RepoId;
    sessionId: SessionId;
    worktreePath: string;
    meta: SessionMeta | undefined;
  }): Promise<string | null> {
    const { repoId, sessionId, worktreePath, meta } = input;
    if (repoId.startsWith('project-')) {
      if (!meta?.projectRun || meta.projectRun.root !== repoId || !this.deps.archiveProjectGroup)
        throw new Error('Project group snapshot is unavailable; preserving its directory');
      await this.deps.archiveProjectGroup({ sessionId, worktreePath });
      return null;
    }
    // Resolve the owning repository BEFORE anything destructive. A worktree
    // whose repository cannot be found is preserved: the backup commit has
    // nowhere to go, and the directory may hold the only copy of the work.
    const source = await this.resolveRepoSource(repoId);
    if (source === null) {
      throw new Error(`Repository for ${repoId} could not be resolved; preserving ${worktreePath}`);
    }

    try {
      await this.deps.runCleanupScript({ sessionId, meta, worktreePath });
    } catch (error) {
      this.deps.logger.warn(
        `[worktree-gc] Cleanup script for ${sessionId} failed; removing worktree anyway: ${formatErrorMessage(error)}`
      );
    }

    const manager = getWorktreeManager({
      repoId,
      ...(source.kind === 'local-shared' ? { source } : {}),
      logger: this.deps.logger,
    });
    const archived = await manager.archiveWorktree(sessionId);
    return archived.branchName;
  }

  /**
   * Ownership comes from git, not from the presence of `<root>/.git`: a
   * registered local project may be a subdirectory of a repository, and its
   * `.git` lives at the repository root.
   */
  private async resolveRepoSource(repoId: RepoId): Promise<RepoSource | null> {
    const repoDir = path.join(this.deps.reposDir, repoId);
    const metaPath = path.join(repoDir, 'meta.json');
    if (fs.existsSync(metaPath)) {
      let parsed: { kind?: unknown; originalRootPath?: unknown; sourceGitDir?: unknown };
      try {
        parsed = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as typeof parsed;
      } catch (error) {
        this.deps.logger.debug(
          `[worktree-gc] Unreadable ${metaPath}: ${formatErrorMessage(error)}`
        );
        return null;
      }
      if (parsed.kind !== 'local' || typeof parsed.originalRootPath !== 'string') {
        return null;
      }
      if (!(await this.isInsideGitWorkTree(parsed.originalRootPath))) {
        return null;
      }
      return {
        kind: 'local-shared',
        originalRootPath: parsed.originalRootPath,
        ...(typeof parsed.sourceGitDir === 'string' ? { sourceGitDir: parsed.sourceGitDir } : {}),
      };
    }
    if (fs.existsSync(path.join(repoDir, 'bare.git'))) {
      return { kind: 'github' };
    }
    return null;
  }

  private async isInsideGitWorkTree(dir: string): Promise<boolean> {
    if (!fs.existsSync(dir)) return false;
    try {
      const { stdout } = await runCommandTextLegacy(
        {
          command: 'git',
          args: ['rev-parse', '--is-inside-work-tree'],
          cwd: dir,
          timeout: GIT_PROBE_TIMEOUT_MS,
          check: 'exit-0',
        },
        toShared()
      );
      return stdout.trim() === 'true';
    } catch {
      return false;
    }
  }

  private listRepoWorktreeDirs(): Array<{ repoId: RepoId; worktreesDir: string }> {
    let repoEntries: fs.Dirent[];
    try {
      repoEntries = fs.readdirSync(this.deps.reposDir, { withFileTypes: true });
    } catch {
      return [];
    }
    const dirs: Array<{ repoId: RepoId; worktreesDir: string }> = [];
    for (const entry of repoEntries) {
      if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
      const worktreesDir = path.join(this.deps.reposDir, entry.name, 'worktrees');
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(worktreesDir);
      } catch {
        continue;
      }
      if (stat.isSymbolicLink() || !stat.isDirectory()) continue;
      dirs.push({ repoId: entry.name as RepoId, worktreesDir });
    }
    return dirs;
  }

  private listSessionDirs(worktreesDir: string): SessionId[] {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(worktreesDir, { withFileTypes: true });
    } catch {
      return [];
    }
    return entries
      .filter(
        (entry) =>
          !entry.isSymbolicLink() && entry.isDirectory() && SAFE_SESSION_DIR_RE.test(entry.name)
      )
      .map((entry) => entry.name as SessionId);
  }

  private isRetryDue(key: string): boolean {
    const retry = this.retryState.get(key);
    return !retry || retry.notBeforeMs <= this.now();
  }

  private deferRetry(key: string, delayMs: number): void {
    this.retryState.set(key, { attempt: 0, notBeforeMs: this.now() + delayMs });
  }

  private scheduleRetry(key: string): void {
    const attempt = (this.retryState.get(key)?.attempt ?? 0) + 1;
    const base = this.deps.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS;
    const max = this.deps.retryMaxDelayMs ?? DEFAULT_RETRY_MAX_DELAY_MS;
    const delayMs = Math.min(base * 2 ** (attempt - 1), max);
    this.retryState.set(key, { attempt, notBeforeMs: this.now() + delayMs });
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }
}
