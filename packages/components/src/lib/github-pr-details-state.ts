import type { GitHubPullRequestDetails, PrDisplayStatus, PrStatus } from '@lody/shared';

/**
 * A PR counts as draft when GitHub reports it via the explicit `draft` flag or
 * the `mergeableState === 'draft'` signal (the REST details payload sometimes
 * carries only the latter). Single source of truth for that predicate, shared
 * by `derivePrStatusFromDetails`, `resolvePrAnalyticsStatus`, and
 * `resolveMergeKind` so the three derivations can't drift apart.
 */
export function isDraftPr(pullRequest: GitHubPullRequestDetails): boolean {
  return pullRequest.draft || pullRequest.mergeableState === 'draft';
}

/**
 * Collapse live GitHub PR details into the coarse {@link PrStatus} used by the
 * persisted session meta and every PR badge (sidebar, session header, task
 * list, archive, mobile).
 */
export function derivePrStatusFromDetails(pullRequest: GitHubPullRequestDetails): PrStatus {
  if (pullRequest.merged) return 'merged';
  if (pullRequest.state === 'closed') return 'closed';
  if (isDraftPr(pullRequest)) return 'draft';
  return 'open';
}

/**
 * Derive the UI display status from live GitHub PR details, surfacing active
 * merge-queue membership as `'queued'` while keeping `derivePrStatusFromDetails`
 * restricted to the 4 persisted `PrStatus` values.
 */
export function derivePrDisplayStatusFromDetails(
  pullRequest: GitHubPullRequestDetails
): PrDisplayStatus {
  const status = derivePrStatusFromDetails(pullRequest);
  return status === 'open' && pullRequest.mergeQueue?.inQueue ? 'queued' : status;
}

export function isPullRequestMergeabilityPending(
  pullRequest: GitHubPullRequestDetails | null | undefined
): boolean {
  if (!pullRequest) return false;
  if (pullRequest.merged || pullRequest.state === 'closed' || pullRequest.draft) return false;
  return pullRequest.mergeable === null || pullRequest.mergeableState === 'unknown';
}

export type MergeKind =
  | 'ready'
  | 'queued'
  | 'auto-merge'
  | 'conflict'
  | 'checking'
  | 'blocked'
  | 'draft'
  | 'merged'
  | 'closed';

export function resolveMergeKind(pr: GitHubPullRequestDetails): MergeKind {
  if (pr.merged) return 'merged';
  if (pr.state === 'closed') return 'closed';
  if (isDraftPr(pr)) return 'draft';
  if (pr.mergeQueue?.inQueue) return 'queued';
  if (pr.autoMerge?.enabled) return 'auto-merge';
  if (isPullRequestMergeabilityPending(pr)) return 'checking';
  if (pr.mergeable === false || pr.mergeableState === 'dirty') return 'conflict';
  if (pr.mergeableState === 'blocked') return 'blocked';
  if (pr.mergeableState === 'behind') return pr.mergeQueue?.enabled ? 'ready' : 'blocked';
  return 'ready';
}

export function isPullRequestReadyForReviewTransitionPending(
  pullRequest: GitHubPullRequestDetails | null | undefined
): boolean {
  if (!pullRequest) return false;
  if (pullRequest.merged || pullRequest.state === 'closed') return false;
  if (isDraftPr(pullRequest)) return true;
  return isPullRequestMergeabilityPending(pullRequest);
}

function parseUpdatedAt(value: string): number | null {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function isIncomingNewer(
  previous: GitHubPullRequestDetails,
  incoming: GitHubPullRequestDetails
): boolean {
  const previousUpdatedAt = parseUpdatedAt(previous.updatedAt);
  const incomingUpdatedAt = parseUpdatedAt(incoming.updatedAt);
  if (previousUpdatedAt === null || incomingUpdatedAt === null) return true;
  return incomingUpdatedAt > previousUpdatedAt;
}

function isStaleDraftRollback(
  previous: GitHubPullRequestDetails,
  incoming: GitHubPullRequestDetails
): boolean {
  if (isDraftPr(previous)) return false;
  if (!isDraftPr(incoming)) return false;
  return !isIncomingNewer(previous, incoming);
}

export function mergePullRequestDetailsState(
  previous: GitHubPullRequestDetails | null | undefined,
  incoming: GitHubPullRequestDetails
): GitHubPullRequestDetails {
  if (!previous || previous.number !== incoming.number) {
    return incoming;
  }

  if (previous.merged && !incoming.merged) {
    const mergedAt = previous.mergedAt ?? incoming.mergedAt;

    return {
      ...incoming,
      merged: true,
      state: 'closed',
      mergedAt,
      closedAt: previous.closedAt ?? incoming.closedAt ?? mergedAt,
    };
  }

  if (isStaleDraftRollback(previous, incoming)) {
    return {
      ...incoming,
      draft: false,
      mergeable: previous.mergeable,
      mergeableState: previous.mergeableState,
      updatedAt: previous.updatedAt,
    };
  }

  return incoming;
}
