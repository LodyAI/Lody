import { toShared } from '@/platform/process-options';
import fs from 'fs';
import os from 'os';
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
import { getWorktreeManager, type WorktreeManager } from './worktree-manager';
import { cleanReclaimLeftovers } from './worktree-reclaim';

const GIT_PROBE_TIMEOUT_MS = 30_000;

export const SETTLED_ARTIFACT_CLEANUP_GRACE_MS = 24 * 60 * 60 * 1000;
/** A settled root's worktree is reclaimed after this if nothing in it would be lost. */
export const SETTLED_WORKTREE_RECLAIM_GRACE_MS = 3 * 24 * 60 * 60 * 1000;
/** A worktree that has to stay is inspected again after this. */
const RECLAIM_RECHECK_DELAY_MS = 6 * 60 * 60 * 1000;
/** Per-sweep limits, so a backlog drains gradually instead of in one burst. */
const RECLAIM_MAX_INSPECTIONS_PER_SWEEP = 10;
export const RECLAIM_MAX_PER_SWEEP = 3;
const RECLAIM_MAX_LOAD_PER_CPU = 0.7;

/** Why the machine is too busy for reclaim, which can always wait; null when idle enough. */
export function resolveReclaimBusyReason(input: {
  activeTurns: number;
  memoryPressure: string | null;
}): string | null {
  if (input.activeTurns > 0) return `${input.activeTurns} active turn(s)`;
  const load = os.loadavg()[0] ?? 0;
  if (load > os.cpus().length * RECLAIM_MAX_LOAD_PER_CPU) return `load average ${load.toFixed(2)}`;
  return input.memoryPressure && `memory pressure (${input.memoryPressure})`;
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
 * directory eligible for removal. `settled` makes its gitignored code artifacts
 * eligible for cleanup, and later the worktree for a reclaim the next turn undoes.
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
   * Called when the branch git reports for a removed worktree differs from
   * `meta.branchName` (renamed in a terminal, never written back). Recreation
   * reads `branchName`, so the real name must be kept.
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
  /** Why reclaim should wait this sweep (`resolveReclaimBusyReason`); limits nothing else. */
  reclaimBusyReason?: () => Promise<string | null>;
  now?: () => number;
  retryBaseDelayMs?: number;
  retryMaxDelayMs?: number;
};

export type WorktreeGcSweepResult = {
  scanned: number;
  /** Archived or deleted owners' directories, and reclaimed ones. */
  removed: SessionId[];
  artifactsCleaned: SessionId[];
  failed: SessionId[];
};

const DEFAULT_RETRY_BASE_DELAY_MS = 30_000;
const DEFAULT_RETRY_MAX_DELAY_MS = 60 * 60_000;
const SAFE_SESSION_DIR_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

type SettledWorktree = {
  repoId: RepoId;
  sessionId: SessionId;
  worktreePath: string;
  settledSinceMs: number;
};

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

    const settledWorktrees: SettledWorktree[] = [];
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
          const { settledSinceMs } = state;
          await this.sweepSettledArtifacts(sessionId, worktreePath, settledSinceMs, result);
          settledWorktrees.push({ repoId, sessionId, worktreePath, settledSinceMs });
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
          if (state.kind === 'archived' && branchName) {
            await this.recordBranch(sessionId, state.meta, branchName);
          }
          await clearWorktreeArtifactsCleaned(worktreePath);
          this.recordRemoved(sessionId, result);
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
      await this.sweepReclaimLeftovers(repoId);
    }
    await this.sweepReclaims(settledWorktrees, result);
    // Keep the existing worktree sweep ahead of chat filesystem I/O.
    await this.sweepChatWorkdirs(result);
    return result;
  }

  /** Reclaims long-settled worktrees, the longest first, while the machine is idle. */
  private async sweepReclaims(
    worktrees: SettledWorktree[],
    result: WorktreeGcSweepResult
  ): Promise<void> {
    let inspections = 0;
    let reclaims = 0;
    for (const worktree of worktrees.sort((a, b) => a.settledSinceMs - b.settledSinceMs)) {
      const { repoId, sessionId, worktreePath, settledSinceMs } = worktree;
      // Project groups have their own archive procedure and are not reclaimed.
      if (repoId.startsWith('project-')) continue;
      const since = Math.max(settledSinceMs, this.lastActiveObservedAt.get(sessionId) ?? 0);
      if (this.now() - since < SETTLED_WORKTREE_RECLAIM_GRACE_MS) continue;
      if (!this.isRetryDue(`reclaim:${sessionId}`) || this.inFlight.has(sessionId)) continue;
      if (this.deps.isRuntimeActive(sessionId, worktreePath)) continue;

      const busyReason = await this.deps.reclaimBusyReason?.();
      if (busyReason) {
        this.deps.logger.debug(`[worktree-gc] Deferring worktree reclaim: ${busyReason}`);
        return;
      }
      inspections += 1;
      if (await this.reclaim(worktree, result)) reclaims += 1;
      if (inspections >= RECLAIM_MAX_INSPECTIONS_PER_SWEEP || reclaims >= RECLAIM_MAX_PER_SWEEP) {
        return;
      }
    }
  }

  private async reclaim(
    { repoId, sessionId, worktreePath, settledSinceMs }: SettledWorktree,
    result: WorktreeGcSweepResult
  ): Promise<boolean> {
    const retryKey = `reclaim:${sessionId}`;
    this.inFlight.add(sessionId);
    try {
      const manager = await this.resolveManager(repoId);
      const state = await this.deps.readOwnerState(sessionId);
      if (!manager || state.kind !== 'settled') return false;
      const { meta } = state;
      const outcome = await manager.reclaimDormantWorktree(sessionId, {
        prepareRemoval: () => this.runCleanupScript({ sessionId, meta, worktreePath }),
        recordBranch: (branchName) => this.recordBranch(sessionId, meta, branchName),
        isStillDormant: () => this.isStillSettled(sessionId, worktreePath, settledSinceMs),
        isInUse: () => this.deps.isRuntimeActive(sessionId, worktreePath),
      });
      if (outcome.kind === 'retained') {
        const notBeforeMs = this.now() + RECLAIM_RECHECK_DELAY_MS;
        this.retryState.set(retryKey, { attempt: 0, notBeforeMs });
        this.deps.logger.debug(
          `[worktree-gc] Keeping settled worktree ${worktreePath}: ${outcome.reason}`
        );
        return false;
      }
      this.recordRemoved(sessionId, result);
      this.deps.logger.info(
        `[worktree-gc] Reclaimed settled worktree ${worktreePath} (branch ${outcome.branchName} preserved)`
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

  private async sweepReclaimLeftovers(repoId: RepoId): Promise<void> {
    const repoDir = path.join(this.deps.reposDir, repoId);
    const names = await fs.promises.readdir(path.join(repoDir, 'reclaimed')).catch(() => []);
    // Every entry is `<sessionId>` or `<sessionId>.<suffix>`.
    for (const sessionId of new Set(names.map((name) => name.split('.')[0] as SessionId))) {
      if (!SAFE_SESSION_DIR_RE.test(sessionId) || this.inFlight.has(sessionId)) continue;
      const state = await this.deps.readOwnerState(sessionId);
      if (state.kind === 'unknown') continue;
      const discardFiles = state.kind === 'archived' || state.kind === 'deleted';
      try {
        await cleanReclaimLeftovers(path.join(repoDir, 'worktrees', sessionId), { discardFiles });
      } catch (error) {
        this.deps.logger.warn(
          `[worktree-gc] Failed to clean up after reclaiming ${sessionId}; will retry: ${formatErrorMessage(error)}`
        );
      }
    }
  }

  private async isStillSettled(
    sessionId: SessionId,
    worktreePath: string,
    settledSinceMs: number
  ): Promise<boolean> {
    if (this.deps.isRuntimeActive(sessionId, worktreePath)) return false;
    const state = await this.deps.readOwnerState(sessionId);
    return state.kind === 'settled' && state.settledSinceMs === settledSinceMs;
  }

  private async recordBranch(
    sessionId: SessionId,
    meta: SessionMeta,
    branchName: string
  ): Promise<void> {
    if (branchName === meta.branchName?.trim()) return;
    await this.deps.recordWorktreeBranch(sessionId, branchName);
  }

  private recordRemoved(sessionId: SessionId, result: WorktreeGcSweepResult): void {
    this.retryState.delete(sessionId);
    this.retryState.delete(`settled:${sessionId}`);
    this.retryState.delete(`reclaim:${sessionId}`);
    this.settledCleanedState.delete(sessionId);
    this.lastActiveObservedAt.delete(sessionId);
    result.removed.push(sessionId);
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
        shouldAbort: async () =>
          !(await this.isStillSettled(sessionId, worktreePath, settledSinceMs)),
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
    const manager = await this.resolveManager(repoId);
    if (manager === null) {
      throw new Error(`Repository for ${repoId} could not be resolved; preserving ${worktreePath}`);
    }
    await this.runCleanupScript({ sessionId, meta, worktreePath });
    const archived = await manager.archiveWorktree(sessionId);
    return archived.branchName;
  }

  private async runCleanupScript(
    input: Parameters<WorktreeGcDeps['runCleanupScript']>[0]
  ): Promise<void> {
    try {
      await this.deps.runCleanupScript(input);
    } catch (error) {
      this.deps.logger.warn(
        `[worktree-gc] Cleanup script for ${input.sessionId} failed; removing worktree anyway: ${formatErrorMessage(error)}`
      );
    }
  }

  private async resolveManager(repoId: RepoId): Promise<WorktreeManager | null> {
    const source = await this.resolveRepoSource(repoId);
    if (source === null) return null;
    return getWorktreeManager({
      repoId,
      ...(source.kind === 'local-shared' ? { source } : {}),
      logger: this.deps.logger,
    });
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
