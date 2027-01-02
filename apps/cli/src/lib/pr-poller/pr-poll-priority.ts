import type { SessionId, SessionPullRequestStateMeta } from '@lody/shared';

/**
 * Priority projection (spec `specs/pr-status-reconciler.md` — 优先级投影).
 *
 * Priority only shortens desired refresh intervals — it is never a
 * precondition for refreshing. With no signals at all, an owner stays in the
 * low lane and keeps its low-cadence refresh.
 */

export type PrPollLane = 'high' | 'low';

export type OwnerActivityInput = {
  ownerSessionId: SessionId;
  /** Owner + child tabs; a viewer on any member counts for the owner. */
  memberSessionIds: readonly SessionId[];
  /** Newest `lastMessageAt` across members (epoch ms); null when absent. */
  lastMessageAtMs: number | null;
};

export type PrPollPriorityOptions = {
  /** High-candidacy window after conversation activity (default 10 min). */
  activityWindowMs: number;
  /** Max owners in the high lane; overflow spills to low (default 100). */
  highOwnerCap: number;
};

/**
 * Owners in the high lane: viewed (fresh `session-viewing` presence, TTL
 * enforced upstream) or with conversation activity within the window, capped
 * at `highOwnerCap` by a stable ranking (viewed first, then most-recent
 * activity, then owner id).
 */
export function selectHighOwners(
  owners: readonly OwnerActivityInput[],
  viewedSessionIds: ReadonlySet<SessionId>,
  nowMs: number,
  options: PrPollPriorityOptions
): Set<SessionId> {
  const candidates: Array<{ ownerSessionId: SessionId; viewed: boolean; activityMs: number }> = [];
  for (const owner of owners) {
    const viewed = owner.memberSessionIds.some((sessionId) => viewedSessionIds.has(sessionId));
    const activityMs = owner.lastMessageAtMs ?? 0;
    const active = nowMs - activityMs <= options.activityWindowMs;
    if (viewed || (owner.lastMessageAtMs !== null && active)) {
      candidates.push({ ownerSessionId: owner.ownerSessionId, viewed, activityMs });
    }
  }
  candidates.sort((a, b) => {
    if (a.viewed !== b.viewed) return a.viewed ? -1 : 1;
    if (a.activityMs !== b.activityMs) return b.activityMs - a.activityMs;
    return a.ownerSessionId < b.ownerSessionId ? -1 : a.ownerSessionId > b.ownerSessionId ? 1 : 0;
  });
  return new Set(candidates.slice(0, options.highOwnerCap).map((c) => c.ownerSessionId));
}

/**
 * Desired refresh interval for a status target. Entrusted CI needs observations
 * within its admission freshness window regardless of UI presence; open PRs in
 * a merge queue or with pending CI refresh faster than idle open PRs.
 */
export function statusRefreshInterval(
  lane: PrPollLane,
  workflowDemand: boolean,
  config: {
    highIntervalMs: number;
    activeStatusIntervalMs?: number;
    lowStatusIntervalMs: number;
  },
  activePrSignal = false
): number {
  if (workflowDemand) {
    return Math.min(config.highIntervalMs, config.lowStatusIntervalMs);
  }
  if (lane === 'high') {
    return config.highIntervalMs;
  }
  if (activePrSignal && config.activeStatusIntervalMs !== undefined) {
    return Math.min(config.activeStatusIntervalMs, config.lowStatusIntervalMs);
  }
  return config.lowStatusIntervalMs;
}

/**
 * Desired refresh interval while an event listener is attached to the PR. The
 * remaining reads cover what GitHub sends no event for: commit statuses, CI
 * starts and merge-queue moves. Those matter while checks or the merge state
 * are open, or while an automation waits on the PR.
 */
export function attachedStatusInterval(
  polledIntervalMs: number,
  automationDemand: boolean,
  state: SessionPullRequestStateMeta | undefined,
  config: { activeStatusIntervalMs: number; lowStatusIntervalMs: number }
): number {
  const checksFinished = state?.s === 's' || state?.s === 'f' || state?.s === 'e';
  const mergeStateKnown = state?.m !== undefined && state.m !== 'q';
  const settled = checksFinished && mergeStateKnown && !automationDemand;
  return Math.max(
    polledIntervalMs,
    settled ? config.lowStatusIntervalMs : config.activeStatusIntervalMs
  );
}

export type DiscoveryRefreshOptions = {
  lane: PrPollLane;
  /** True when the same repository already has a status target (rides the same batch). */
  hasRepoStatusTarget: boolean;
  /** True when the persisted discovery checkpoint already matches repo, branch, and activity. */
  fingerprintConfirmed: boolean;
  /** Elapsed ms since `lastMessageAtMs`, or null when activity timestamp is absent. */
  idleAgeMs: number | null;
  config: {
    highIntervalMs: number;
    lowStatusIntervalMs: number;
    lowDiscoveryIntervalMs: number;
    idleDiscoveryBackoffAfterMs: number;
    idleDiscoveryIntervalMs: number;
    idleDiscoveryStopAfterMs: number;
  };
};

/**
 * Desired refresh interval for a discovery target, or `null` when a long-idle
 * session without an open PR has already confirmed no PR for its latest
 * activity and should pause until viewed, active again, or its context changes.
 */
export function discoveryRefreshInterval(options: DiscoveryRefreshOptions): number | null {
  const { lane, hasRepoStatusTarget, fingerprintConfirmed, idleAgeMs, config } = options;
  if (lane === 'high') {
    return config.highIntervalMs;
  }
  if (hasRepoStatusTarget) {
    return config.lowStatusIntervalMs;
  }
  if (fingerprintConfirmed && idleAgeMs !== null) {
    if (idleAgeMs >= config.idleDiscoveryStopAfterMs) {
      return null;
    }
    if (idleAgeMs >= config.idleDiscoveryBackoffAfterMs) {
      return Math.max(config.lowDiscoveryIntervalMs, config.idleDiscoveryIntervalMs);
    }
  }
  return config.lowDiscoveryIntervalMs;
}
