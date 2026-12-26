import {
  isDefaultGitHubRemoteRepo,
  remoteRepoKey,
  type RemoteRepoRef,
  type SessionId,
} from '@lody/shared';
import type { PrPollLane } from './pr-poll-priority';
import type { PrPollDiscoveryTarget, PrPollStatusTarget } from './pr-poll-targets';

/**
 * Scheduling selection (spec `specs/pr-status-reconciler.md` — 调度选择).
 *
 * Dueness is a pure function of last success/attempt + the current desired
 * interval — "next poll time" is never stored, so a priority change
 * (promotion/demotion) takes effect immediately without rewriting state.
 * Lane fairness lives here and only here; quota is lane-blind.
 */

export type PrPollTargetKind = 'status' | 'discovery';

type SchedulableTargetBase = {
  /**
   * Stable key for last-success persistence:
   * `ws|owner|repo|status|<prNumber>` or `ws|owner|repo|discovery|<branch>`.
   * The qualifier identifies the ACTUAL target, so a newly associated PR or a
   * switched branch starts as never-refreshed (immediately due) instead of
   * inheriting a stale success stamp. Only the FIRST segment is ever parsed
   * back (workspace pruning), so a `|` inside a branch name is harmless.
   */
  key: string;
  workspaceId: string;
  ownerSessionId: SessionId;
  repoFullName: string;
  remoteRepo: RemoteRepoRef;
  lane: PrPollLane;
  desiredIntervalMs: number;
  /** Hard floor between attempts (spacing for failures). */
  minIntervalMs: number;
  lastSuccessAtMs: number | null;
  lastAttemptAtMs: number | null;
  /** Newest signal from the PR's event listener; null while none is attached. */
  eventAtMs: number | null;
};

export type SchedulableTarget =
  | (SchedulableTargetBase & { kind: 'status'; status: PrPollStatusTarget })
  | (SchedulableTargetBase & { kind: 'discovery'; discovery: PrPollDiscoveryTarget });

export function pollRepoIdentity(repoFullName: string, remoteRepo?: RemoteRepoRef): string {
  if (remoteRepo && !isDefaultGitHubRemoteRepo(remoteRepo)) {
    return remoteRepoKey(remoteRepo);
  }
  return repoFullName;
}

export function prPollTargetKey(
  workspaceId: string,
  ownerSessionId: SessionId,
  repoFullName: string,
  kind: PrPollTargetKind,
  qualifier: string,
  remoteRepo?: RemoteRepoRef
): string {
  return `${workspaceId}|${ownerSessionId}|${pollRepoIdentity(repoFullName, remoteRepo)}|${kind}|${qualifier}`;
}

/**
 * Never-refreshed targets are due immediately. An event makes its target due
 * until a query that STARTED after it succeeds: the attempt stamp is taken
 * before dispatch, so an event that lands mid-query is read again.
 */
export function computeTargetDueAtMs(target: SchedulableTarget): number {
  const { lastSuccessAtMs, lastAttemptAtMs, eventAtMs } = target;
  const intervalDue = lastSuccessAtMs === null ? 0 : lastSuccessAtMs + target.desiredIntervalMs;
  const eventUnread =
    eventAtMs !== null && Math.min(lastSuccessAtMs ?? 0, lastAttemptAtMs ?? 0) < eventAtMs;
  const attemptFloor = lastAttemptAtMs === null ? 0 : lastAttemptAtMs + target.minIntervalMs;
  return Math.max(eventUnread ? Math.min(intervalDue, eventAtMs) : intervalDue, attemptFloor);
}

/**
 * PRs worth a listener process: active GitHub PRs that polling would read more
 * often than the low cadence, high lane first.
 */
export function selectPullRequestsToFollow(
  targets: readonly SchedulableTarget[],
  config: { lowStatusIntervalMs: number; maxEventListeners: number }
): Set<string> {
  const urls: Record<PrPollLane, string[]> = { high: [], low: [] };
  for (const target of targets) {
    if (
      target.kind === 'status' &&
      (target.status.status === 'open' || target.status.status === 'draft') &&
      !target.status.pendingLink &&
      isDefaultGitHubRemoteRepo(target.remoteRepo) &&
      (target.lane === 'high' || target.desiredIntervalMs < config.lowStatusIntervalMs)
    ) {
      urls[target.lane].push(target.status.url);
    }
  }
  const ranked = Array.from(new Set([...urls.high, ...urls.low]));
  return new Set(ranked.slice(0, config.maxEventListeners));
}

/**
 * One provider call: all due targets of a `(workspace, repository)` pair.
 * The batch lane is the highest lane among its targets.
 */
export type PrPollBatchPlan = {
  nativeCredentials?: boolean;
  workspaceId: string;
  repoFullName: string;
  remoteRepo: RemoteRepoRef;
  lane: PrPollLane;
  oldestDueAtMs: number;
  targets: SchedulableTarget[];
};

export function planDueBatches(
  targets: readonly SchedulableTarget[],
  nowMs: number
): PrPollBatchPlan[] {
  const batches = new Map<string, PrPollBatchPlan>();
  for (const target of targets) {
    const dueAtMs = computeTargetDueAtMs(target);
    if (dueAtMs > nowMs) {
      continue;
    }
    const nativeCredentials =
      target.kind === 'status'
        ? (target.status.nativeCredentials ?? false)
        : (target.discovery.nativeCredentials ?? false);
    const repoId = pollRepoIdentity(target.repoFullName, target.remoteRepo);
    const key = `${target.workspaceId}|${repoId}|${nativeCredentials}`;
    const batch = batches.get(key);
    if (!batch) {
      batches.set(key, {
        nativeCredentials,
        workspaceId: target.workspaceId,
        repoFullName: target.repoFullName,
        remoteRepo: target.remoteRepo,
        lane: target.lane,
        oldestDueAtMs: dueAtMs,
        targets: [target],
      });
      continue;
    }
    batch.targets.push(target);
    batch.oldestDueAtMs = Math.min(batch.oldestDueAtMs, dueAtMs);
    if (target.lane === 'high') {
      batch.lane = 'high';
    }
  }
  return Array.from(batches.values());
}

/**
 * Anti-starvation pick: high before low; within a lane, batches containing
 * `status` targets (existing open/draft PRs) rank ahead of discovery-only
 * batches, then oldest-due first.
 *
 * Two bounded fairness guarantees prevent starvation under exhausted quota:
 * 1. After `lowEveryNBatches − 1` consecutive high dispatches, a due low batch
 *    MUST be picked next (low gets ≥1/N of dispatch opportunities).
 * 2. Within a lane, status batches whose credential scope has reached
 *    `discoveryEveryNBatches − 1` consecutive status dispatches yield to due
 *    discovery-only batches so busy status targets never permanently starve
 *    PR discovery (and another scope's discovery cannot reset a saturated
 *    scope's streak).
 */
export function pickNextBatch(
  batches: readonly PrPollBatchPlan[],
  consecutiveHighDispatches: number,
  lowEveryNBatches: number,
  getStatusStreak?: (batch: PrPollBatchPlan) => number,
  discoveryEveryNBatches = lowEveryNBatches
): PrPollBatchPlan | null {
  if (batches.length === 0) {
    return null;
  }
  const hasStatus = (batch: PrPollBatchPlan): boolean =>
    batch.targets.some((target) => target.kind === 'status');
  const byOldestDue = (a: PrPollBatchPlan, b: PrPollBatchPlan): number =>
    a.oldestDueAtMs - b.oldestDueAtMs ||
    (a.workspaceId + pollRepoIdentity(a.repoFullName, a.remoteRepo) <
    b.workspaceId + pollRepoIdentity(b.repoFullName, b.remoteRepo)
      ? -1
      : 1);
  const pickWithinLane = (laneBatches: readonly PrPollBatchPlan[]): PrPollBatchPlan | null => {
    if (laneBatches.length === 0) {
      return null;
    }
    const statusBatches = laneBatches.filter(hasStatus).sort(byOldestDue);
    const discoveryBatches = laneBatches.filter((batch) => !hasStatus(batch)).sort(byOldestDue);
    if (statusBatches.length === 0) {
      return discoveryBatches[0] ?? null;
    }
    if (discoveryBatches.length > 0 && getStatusStreak) {
      const unthrottledStatus = statusBatches.find(
        (batch) => getStatusStreak(batch) < discoveryEveryNBatches - 1
      );
      if (!unthrottledStatus) {
        return discoveryBatches[0] ?? null;
      }
      return unthrottledStatus;
    }
    return statusBatches[0] ?? null;
  };
  const highs = batches.filter((batch) => batch.lane === 'high');
  const lows = batches.filter((batch) => batch.lane === 'low');
  if (
    lows.length > 0 &&
    (highs.length === 0 || consecutiveHighDispatches >= lowEveryNBatches - 1)
  ) {
    return pickWithinLane(lows);
  }
  return pickWithinLane(highs) ?? pickWithinLane(lows);
}

/**
 * Next wake time: the earliest future dueness across all targets, any gate
 * hints (quota/freeze/cooldown availability), capped at `nowMs + capMs` (the
 * cap re-checks presence TTL and activity expiry).
 */
export function computeNextWakeAtMs(
  targets: readonly SchedulableTarget[],
  deferredHintsMs: readonly number[],
  nowMs: number,
  capMs: number
): number {
  let earliest = nowMs + capMs;
  for (const target of targets) {
    const dueAtMs = computeTargetDueAtMs(target);
    if (dueAtMs > nowMs) {
      earliest = Math.min(earliest, dueAtMs);
    }
  }
  for (const hint of deferredHintsMs) {
    if (hint > nowMs) {
      earliest = Math.min(earliest, hint);
    }
  }
  return earliest;
}
