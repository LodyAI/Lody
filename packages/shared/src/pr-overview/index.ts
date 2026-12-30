import {
  DEFAULT_GITHUB_BASE_URL,
  DEFAULT_GITLAB_BASE_URL,
  formatPullRequestNumber,
  remoteRepoKey,
  type GitHostInstanceDescriptor,
  type RemoteRepoRef,
} from '../git-host';
import {
  formatPullRequestUrl,
  parsePullRequestUrl,
  type PullRequestProvider,
} from '../pull-request-url';
import type { SessionMeta, SessionStatus } from '../schema';
import {
  deriveSessionPullRequestReadiness,
  resolveSessionPullRequestDisplayStatus,
  type PrDisplayStatus,
  type PrStatus,
  type SessionPullRequestCiState,
  type SessionPullRequestMergeState,
} from '../session-pull-request-meta';
import {
  knownGitHostInstancesFromSession,
  readPullRequestLifecycle,
  resolveSessionPullRequestViews,
} from '../session-pull-requests';
import { HEARTBEAT_TTL_MS, isActiveSessionStatus } from '../session-status-machine';
import { statusViewActivityAt, statusViewTier, statusViewUnread } from '../status-view/tiers';
import type {
  PrOverviewFilter,
  PrOverviewGroup,
  PrOverviewGroupMode,
  PrOverviewItem,
  PrOverviewLinkedSession,
  PrOverviewRecencyGroup,
  PrOverviewRecencyGroupId,
  PrOverviewRepoOption,
  PrOverviewReviewDecision,
  PrOverviewSessionState,
  PrOverviewSortMode,
  RemotePullRequestSummary,
} from './types';

export * from './types';

const STATUS_PRIORITY: Record<PrStatus, number> = {
  draft: 0,
  open: 1,
  closed: 2,
  merged: 3,
};

const SESSION_STATE_RANK: Record<PrOverviewSessionState, number> = {
  waiting: 0,
  working: 1,
  failed: 2,
  unread: 3,
  focus: 4,
  later: 5,
  settled: 6,
  archived: 7,
};

export function isPrOverviewOpenDisplayStatus(status: PrDisplayStatus): boolean {
  return status === 'open' || status === 'draft' || status === 'queued';
}

function parseSessionTimestampMs(value: string | number | null | undefined): number {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : 0;
  }
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

function resolveSessionState(
  session: SessionMeta,
  nowMs: number,
  liveSessionStatuses?: ReadonlyMap<string, SessionStatus>
): PrOverviewSessionState {
  if (session.isArchived === true) return 'archived';

  const liveStatus = liveSessionStatuses?.get(session.id);
  const effectiveStatus = liveStatus ?? session.status;
  const isWaitingPermission =
    effectiveStatus?.type === 'requestPermission' ||
    (typeof session.awaitingUserSince === 'number' && Number.isFinite(session.awaitingUserSince));
  if (isWaitingPermission) return 'waiting';

  const isWorking =
    liveStatus !== undefined
      ? liveStatus.type === 'running' || liveStatus.type === 'initializing'
      : isActiveSessionStatus(session.status) &&
        typeof session.lastRunningSeen === 'number' &&
        Number.isFinite(session.lastRunningSeen) &&
        nowMs - session.lastRunningSeen <= HEARTBEAT_TTL_MS;
  if (isWorking) return 'working';

  const hasUnreadFailure =
    Boolean(session.lastFailedUserMsgId) &&
    session.lastFailedUserMsgId !== session.lastSeenFailedUserMsgId;
  if (hasUnreadFailure) return 'failed';

  const activityAt = session.lastMessageAt ?? parseSessionTimestampMs(session.createdAt);
  const tier = statusViewTier(
    {
      activityAt,
      isWorking: false,
      isWaitingPermission: false,
      snoozedUntil: session.snoozedUntil,
      settledAt: session.settledAt,
      focusRestoredAt: session.focusRestoredAt,
    },
    nowMs
  );
  if (tier === 'settled') return 'settled';
  if (tier === 'later') return 'later';

  const isUnread = statusViewUnread(
    {
      lastMessageAt: session.lastMessageAt,
      unreadMessageAt: session.unreadMessageAt,
      lastReadAt: session.lastReadAt,
      snoozedUntil: session.snoozedUntil,
    },
    nowMs
  );
  return isUnread ? 'unread' : 'focus';
}

function compareLinkedSessions(a: PrOverviewLinkedSession, b: PrOverviewLinkedSession): number {
  if (a.isCurrentWorkPr !== b.isCurrentWorkPr) return a.isCurrentWorkPr ? -1 : 1;
  if (a.isArchived !== b.isArchived) return a.isArchived ? 1 : -1;
  const rankDiff = SESSION_STATE_RANK[a.state] - SESSION_STATE_RANK[b.state];
  if (rankDiff !== 0) return rankDiff;
  if (a.lastActivityAtMs !== b.lastActivityAtMs) return b.lastActivityAtMs - a.lastActivityAtMs;
  return a.sessionId.localeCompare(b.sessionId);
}

function computeAttentionMetrics(args: {
  displayStatus: PrDisplayStatus;
  ci: SessionPullRequestCiState | null;
  merge: SessionPullRequestMergeState | null;
  reviewDecision: PrOverviewReviewDecision | null;
  linkedSessions: readonly PrOverviewLinkedSession[];
}): {
  settledButUnmerged: boolean;
  allLinkedArchived: boolean;
  mergedWithActiveSessions: boolean;
  needsAttention: boolean;
  attentionRank: number;
} {
  const isOpen = isPrOverviewOpenDisplayStatus(args.displayStatus);
  const hasLinked = args.linkedSessions.length > 0;
  const allLinkedArchived = hasLinked && args.linkedSessions.every((s) => s.isArchived);
  const settledButUnmerged =
    (args.displayStatus === 'open' || args.displayStatus === 'draft') &&
    hasLinked &&
    args.linkedSessions.every((s) => s.state === 'settled' || s.state === 'archived');
  const mergedWithActiveSessions =
    (args.displayStatus === 'merged' || args.displayStatus === 'closed') &&
    args.linkedSessions.some((s) => !s.isArchived);

  const hasCiFailure = args.ci === 'f' || args.ci === 'e';
  const hasConflict = args.merge === 'd';
  const hasChangesRequested = args.reviewDecision === 'CHANGES_REQUESTED';
  const isBlockedOutsidePendingCi = args.merge === 'b' && args.ci !== 'p' && args.ci !== 'x';
  const isReadyToMerge =
    args.displayStatus === 'open' && args.merge === 'c' && (args.ci === null || args.ci === 's');

  const needsAttention =
    isOpen &&
    (hasCiFailure ||
      hasConflict ||
      hasChangesRequested ||
      settledButUnmerged ||
      isBlockedOutsidePendingCi);

  // Lower rank = more urgent:
  // 0: Open/draft PR failing CI, conflicting, or changes requested
  // 1: Open/draft PR where all linked conversations settled/archived (likely forgotten)
  // 2: Open/draft PR blocked by protection rules (outside still-pending CI)
  // 3: Open PR ready to merge (clean + green/no CI)
  // 4: Open PR in merge queue
  // 5: Open/draft PR in progress (pending CI, active conversation, or draft)
  // 6: Merged/closed PR with non-archived sessions left to clean up
  // 7: Merged/closed PR fully done
  let attentionRank = 7;
  if (isOpen) {
    if (hasCiFailure || hasConflict || hasChangesRequested) {
      attentionRank = 0;
    } else if (settledButUnmerged) {
      attentionRank = 1;
    } else if (isBlockedOutsidePendingCi) {
      attentionRank = 2;
    } else if (isReadyToMerge) {
      attentionRank = 3;
    } else if (args.displayStatus === 'queued') {
      attentionRank = 4;
    } else {
      attentionRank = 5;
    }
  } else if (mergedWithActiveSessions) {
    attentionRank = 6;
  }

  return {
    settledButUnmerged,
    allLinkedArchived,
    mergedWithActiveSessions,
    needsAttention,
    attentionRank,
  };
}

function isTerminalPrStatus(status: PrStatus): boolean {
  return status === 'merged' || status === 'closed';
}

function mergeKnownGitHostInstances(
  primary: readonly GitHostInstanceDescriptor[],
  fallback: readonly GitHostInstanceDescriptor[]
): GitHostInstanceDescriptor[] {
  if (fallback.length === 0) return [...primary];
  if (primary.length === 0) return [...fallback];
  const byBaseUrl = new Map<string, GitHostInstanceDescriptor>();
  for (const instance of primary) {
    byBaseUrl.set(instance.baseUrl.toLowerCase(), instance);
  }
  for (const instance of fallback) {
    const key = instance.baseUrl.toLowerCase();
    if (!byBaseUrl.has(key)) byBaseUrl.set(key, instance);
  }
  return [...byBaseUrl.values()];
}

function buildFallbackPrTitle(
  provider: PullRequestProvider,
  repoFullName: string,
  number: number
): string {
  return `${repoFullName}${formatPullRequestNumber(provider, number)}`;
}

function finalizeItem(
  item: Omit<
    PrOverviewItem,
    | 'title'
    | 'primarySession'
    | 'settledButUnmerged'
    | 'allLinkedArchived'
    | 'mergedWithActiveSessions'
    | 'needsAttention'
    | 'attentionRank'
  >
): PrOverviewItem {
  const sortedSessions = [...item.linkedSessions].sort(compareLinkedSessions);
  const primarySession = sortedSessions[0] ?? null;
  const metrics = computeAttentionMetrics({
    displayStatus: item.displayStatus,
    ci: item.ci,
    merge: item.merge,
    reviewDecision: item.reviewDecision,
    linkedSessions: sortedSessions,
  });
  const title =
    item.remoteTitle?.trim() ||
    primarySession?.title.trim() ||
    buildFallbackPrTitle(item.provider, item.repoFullName, item.number);

  return {
    ...item,
    title,
    linkedSessions: sortedSessions,
    primarySession,
    ...metrics,
  };
}

export type BuildSessionPullRequestIndexOptions = {
  /** All visible sessions (active and archived). Child tabs normalize to their owner session. */
  sessions: readonly SessionMeta[];
  nowMs: number;
  liveSessionStatuses?: ReadonlyMap<string, SessionStatus>;
  defaultSessionTitle?: string;
};

/**
 * Layer 1 (zero-auth base): invert visible Session metadata into a deduplicated
 * list of pull requests, each carrying its linked owner sessions and derived
 * attention flags (`settledButUnmerged`, `mergedWithActiveSessions`, etc.).
 */
export function buildSessionPullRequestIndex(
  options: BuildSessionPullRequestIndexOptions
): PrOverviewItem[] {
  const { sessions, nowMs, liveSessionStatuses, defaultSessionTitle = 'Untitled' } = options;
  const sessionsById = new Map<string, SessionMeta>();
  for (const session of sessions) {
    sessionsById.set(session.id, session);
  }

  type MutableRecord = {
    key: string;
    provider: PullRequestProvider;
    baseUrl: string;
    repoFullName: string;
    repoKey: string;
    remoteRepo: RemoteRepoRef;
    number: number;
    url: string;
    status: PrStatus;
    displayStatus: PrDisplayStatus;
    queued: boolean;
    ci: SessionPullRequestCiState | null;
    merge: SessionPullRequestMergeState | null;
    readiness: PrOverviewItem['readiness'];
    providerUpdatedAtMs: number;
    updatedAtMs: number;
    headRefName?: string;
    sessionsByOwnerId: Map<string, PrOverviewLinkedSession>;
  };

  const byKey = new Map<string, MutableRecord>();

  for (const session of sessions) {
    const ownerSession =
      session.parentSessionId && sessionsById.has(session.parentSessionId)
        ? sessionsById.get(session.parentSessionId)!
        : session;
    const views = resolveSessionPullRequestViews(session);
    if (views.length === 0) continue;

    const knownInstances = mergeKnownGitHostInstances(
      knownGitHostInstancesFromSession(session),
      ownerSession !== session ? knownGitHostInstancesFromSession(ownerSession) : []
    );
    const ownerState = resolveSessionState(ownerSession, nowMs, liveSessionStatuses);
    const ownerBaseActivityMs =
      ownerSession.lastMessageAt ?? parseSessionTimestampMs(ownerSession.createdAt);
    const sessionBaseActivityMs =
      session.lastMessageAt ?? parseSessionTimestampMs(session.createdAt);
    const ownerActivityMs = Math.max(
      statusViewActivityAt(ownerBaseActivityMs, ownerSession.snoozedUntil, nowMs),
      sessionBaseActivityMs
    );

    for (const view of views) {
      const parsed = parsePullRequestUrl(view.url, knownInstances);
      const provider: PullRequestProvider = parsed?.provider ?? view.provider ?? 'github';
      const repoFullName = parsed?.repoFullName ?? view.repoFullName;
      const number = parsed?.number ?? view.number;
      if (!repoFullName || number == null || !Number.isSafeInteger(number) || number <= 0) {
        continue;
      }

      const baseUrl =
        parsed?.baseUrl ??
        view.baseUrl ??
        (provider === 'gitlab' ? DEFAULT_GITLAB_BASE_URL : DEFAULT_GITHUB_BASE_URL);
      const remoteRepo: RemoteRepoRef = parsed?.remoteRepo ?? {
        provider,
        baseUrl,
        repoPath: repoFullName,
      };
      const canonicalUrl =
        parsed?.canonicalUrl ??
        (provider === 'gitlab'
          ? formatPullRequestUrl({ provider: 'gitlab', baseUrl, repoFullName, number })
          : formatPullRequestUrl({ provider: 'github', repoFullName, number }));
      const key = parsed?.key ?? canonicalUrl.toLowerCase();
      const repoKey = remoteRepoKey(remoteRepo);

      const lifecycle = readPullRequestLifecycle(session, view.url);
      const stateAtMs = typeof view.state?.t === 'number' ? view.state.t * 1_000 : 0;
      const providerUpdatedAtMs = Math.max(lifecycle?.u ?? 0, stateAtMs);
      const rowUpdatedAtMs = Math.max(providerUpdatedAtMs, ownerActivityMs);
      const branchName = session.branchName?.trim() || ownerSession.branchName?.trim() || undefined;

      const linkedEntry: PrOverviewLinkedSession = {
        sessionId: ownerSession.id,
        title: ownerSession.title?.trim() || defaultSessionTitle,
        userId: ownerSession.userId,
        ...(ownerSession.machineId ? { machineId: ownerSession.machineId } : {}),
        ...(branchName ? { branchName } : {}),
        state: ownerState,
        isArchived: ownerSession.isArchived === true,
        isCurrentWorkPr: view.current,
        lastActivityAtMs: ownerActivityMs,
        ...(typeof ownerSession.settledAt === 'number'
          ? { settledAtMs: ownerSession.settledAt }
          : {}),
        ...(typeof ownerSession.snoozedUntil === 'number'
          ? { snoozedUntilMs: ownerSession.snoozedUntil }
          : {}),
      };

      const existing = byKey.get(key);
      if (!existing) {
        const sessionsByOwnerId = new Map<string, PrOverviewLinkedSession>();
        sessionsByOwnerId.set(ownerSession.id, linkedEntry);
        const terminal = isTerminalPrStatus(view.status);
        const merge = terminal ? null : view.merge;
        const readiness = terminal ? null : view.readiness;
        byKey.set(key, {
          key,
          provider,
          baseUrl,
          repoFullName,
          repoKey,
          remoteRepo,
          number,
          url: canonicalUrl,
          status: view.status,
          displayStatus: resolveSessionPullRequestDisplayStatus(view.status, merge),
          queued: !terminal && view.queued,
          ci: view.ci,
          merge,
          readiness,
          providerUpdatedAtMs,
          updatedAtMs: rowUpdatedAtMs,
          ...(branchName ? { headRefName: branchName } : {}),
          sessionsByOwnerId,
        });
        continue;
      }

      // Merge linked owner entry (preferring current work PR flag & freshest activity).
      const prevLinked = existing.sessionsByOwnerId.get(ownerSession.id);
      if (!prevLinked) {
        existing.sessionsByOwnerId.set(ownerSession.id, linkedEntry);
      } else {
        existing.sessionsByOwnerId.set(ownerSession.id, {
          ...prevLinked,
          isCurrentWorkPr: prevLinked.isCurrentWorkPr || linkedEntry.isCurrentWorkPr,
          lastActivityAtMs: Math.max(prevLinked.lastActivityAtMs, linkedEntry.lastActivityAtMs),
          branchName: prevLinked.branchName ?? linkedEntry.branchName,
        });
      }

      // Prefer fresher provider observation when multiple sessions reference the same PR.
      const incomingFresher =
        providerUpdatedAtMs > existing.providerUpdatedAtMs ||
        (providerUpdatedAtMs === existing.providerUpdatedAtMs &&
          STATUS_PRIORITY[view.status] > STATUS_PRIORITY[existing.status]);
      if (incomingFresher) {
        existing.status = view.status;
        existing.providerUpdatedAtMs = providerUpdatedAtMs;
        if (view.ci !== null) existing.ci = view.ci;
        if (isTerminalPrStatus(existing.status)) {
          existing.merge = null;
          existing.readiness = null;
        } else {
          if (view.merge !== null) existing.merge = view.merge;
          existing.readiness = deriveSessionPullRequestReadiness({
            s: existing.ci ?? undefined,
            m: existing.merge ?? undefined,
            t: Math.floor(existing.providerUpdatedAtMs / 1_000),
          });
        }
        existing.displayStatus = resolveSessionPullRequestDisplayStatus(
          existing.status,
          existing.merge
        );
        existing.queued = existing.displayStatus === 'queued';
      } else {
        if (existing.ci === null && view.ci !== null) existing.ci = view.ci;
        if (
          !isTerminalPrStatus(existing.status) &&
          existing.merge === null &&
          view.merge !== null
        ) {
          existing.merge = view.merge;
          existing.displayStatus = resolveSessionPullRequestDisplayStatus(
            existing.status,
            existing.merge
          );
          existing.queued = existing.displayStatus === 'queued';
        }
      }
      if (!existing.headRefName && branchName) {
        existing.headRefName = branchName;
      }
      existing.updatedAtMs = Math.max(existing.updatedAtMs, rowUpdatedAtMs);
    }
  }

  return [...byKey.values()].map((record) =>
    finalizeItem({
      key: record.key,
      provider: record.provider,
      baseUrl: record.baseUrl,
      repoFullName: record.repoFullName,
      repoKey: record.repoKey,
      remoteRepo: record.remoteRepo,
      number: record.number,
      url: record.url,
      remoteTitle: null,
      status: record.status,
      displayStatus: record.displayStatus,
      queued: record.queued,
      ci: record.ci,
      merge: record.merge,
      readiness: record.readiness,
      reviewDecision: null,
      headRefName: record.headRefName,
      providerUpdatedAtMs: record.providerUpdatedAtMs,
      updatedAtMs: record.updatedAtMs,
      source: 'session_only',
      linkedSessions: [...record.sessionsByOwnerId.values()],
    })
  );
}

/**
 * Full Outer Join between Layer 1 (session-derived PRs) and Layer 2 (remote PRs).
 * Session-only PRs are always retained even when outside remote pagination bounds.
 */
export function mergeRemotePullRequests(
  sessionItems: readonly PrOverviewItem[],
  remotePrs: readonly RemotePullRequestSummary[]
): PrOverviewItem[] {
  const byKey = new Map<string, PrOverviewItem>();
  for (const item of sessionItems) {
    byKey.set(item.key, item);
  }

  for (const remote of remotePrs) {
    const existing = byKey.get(remote.key);
    const remoteRepo: RemoteRepoRef = {
      provider: remote.provider,
      baseUrl: remote.baseUrl,
      repoPath: remote.repoFullName,
    };
    const repoKey = remoteRepoKey(remoteRepo);

    if (!existing) {
      const terminal = isTerminalPrStatus(remote.status);
      const merge = terminal ? null : remote.merge;
      const displayStatus = resolveSessionPullRequestDisplayStatus(remote.status, merge);
      const readiness = terminal
        ? null
        : deriveSessionPullRequestReadiness({
            s: remote.ci ?? undefined,
            m: merge ?? undefined,
            t: Math.floor(remote.updatedAtMs / 1_000),
          });
      byKey.set(
        remote.key,
        finalizeItem({
          key: remote.key,
          provider: remote.provider,
          baseUrl: remote.baseUrl,
          repoFullName: remote.repoFullName,
          repoKey,
          remoteRepo,
          number: remote.number,
          url: remote.url,
          remoteTitle: remote.title,
          status: remote.status,
          displayStatus,
          queued: displayStatus === 'queued',
          ci: remote.ci,
          merge,
          readiness,
          reviewDecision: remote.reviewDecision ?? null,
          authorLogin: remote.authorLogin,
          authorAvatarUrl: remote.authorAvatarUrl,
          headRefName: remote.headRefName,
          baseRefName: remote.baseRefName,
          providerUpdatedAtMs: remote.updatedAtMs,
          updatedAtMs: remote.updatedAtMs,
          createdAtMs: remote.createdAtMs,
          commentCount: remote.commentCount,
          additions: remote.additions,
          deletions: remote.deletions,
          source: 'remote_only',
          linkedSessions: [],
        })
      );
      continue;
    }

    // Prefer the fresher lifecycle revision; always enrich title/author/review/diff metadata.
    const remoteFresher = remote.updatedAtMs >= existing.providerUpdatedAtMs;
    const status = remoteFresher ? remote.status : existing.status;
    const terminal = isTerminalPrStatus(status);
    const ci = remoteFresher ? (remote.ci ?? existing.ci) : (existing.ci ?? remote.ci);
    const merge = terminal
      ? null
      : remoteFresher
        ? (remote.merge ?? existing.merge)
        : (existing.merge ?? remote.merge);
    const displayStatus = resolveSessionPullRequestDisplayStatus(status, merge);
    const providerUpdatedAtMs = Math.max(existing.providerUpdatedAtMs, remote.updatedAtMs);
    const readiness = terminal
      ? null
      : deriveSessionPullRequestReadiness({
          s: ci ?? undefined,
          m: merge ?? undefined,
          t: Math.floor(providerUpdatedAtMs / 1_000),
        });

    byKey.set(
      remote.key,
      finalizeItem({
        key: existing.key,
        provider: existing.provider,
        baseUrl: existing.baseUrl,
        repoFullName: remote.repoFullName || existing.repoFullName,
        repoKey: existing.repoKey,
        remoteRepo: existing.remoteRepo,
        number: existing.number,
        url: remote.url || existing.url,
        remoteTitle: remote.title || existing.remoteTitle,
        status,
        displayStatus,
        queued: displayStatus === 'queued',
        ci,
        merge,
        readiness,
        reviewDecision: remote.reviewDecision ?? existing.reviewDecision,
        authorLogin: remote.authorLogin ?? existing.authorLogin,
        authorAvatarUrl: remote.authorAvatarUrl ?? existing.authorAvatarUrl,
        headRefName: remote.headRefName ?? existing.headRefName,
        baseRefName: remote.baseRefName ?? existing.baseRefName,
        providerUpdatedAtMs,
        updatedAtMs: Math.max(existing.updatedAtMs, remote.updatedAtMs),
        createdAtMs: remote.createdAtMs ?? existing.createdAtMs,
        commentCount: remote.commentCount ?? existing.commentCount,
        additions: remote.additions ?? existing.additions,
        deletions: remote.deletions ?? existing.deletions,
        source: 'both',
        linkedSessions: existing.linkedSessions,
      })
    );
  }

  return [...byKey.values()];
}

export type PrOverviewKnownRepo = {
  provider: PullRequestProvider;
  baseUrl: string;
  repoFullName: string;
};

/**
 * Collect repository filter options from merged PR items plus known workspace
 * repositories (registered GitHub repos, local Git repos, GitLab repos).
 */
export function buildPrOverviewRepoOptions(
  items: readonly PrOverviewItem[],
  knownRepos: readonly PrOverviewKnownRepo[] = []
): PrOverviewRepoOption[] {
  const byRepoKey = new Map<string, PrOverviewRepoOption>();

  const ensure = (repo: RemoteRepoRef): PrOverviewRepoOption => {
    const key = remoteRepoKey(repo);
    const existing = byRepoKey.get(key);
    if (existing) return existing;
    const created: PrOverviewRepoOption = {
      repoKey: key,
      provider: repo.provider,
      baseUrl: repo.baseUrl,
      repoFullName: repo.repoPath,
      remoteRepo: repo,
      openCount: 0,
      attentionCount: 0,
      settledUnmergedCount: 0,
      totalCount: 0,
      latestUpdatedAtMs: 0,
    };
    byRepoKey.set(key, created);
    return created;
  };

  for (const known of knownRepos) {
    const repoPath = known.repoFullName.trim();
    if (!repoPath) continue;
    ensure({
      provider: known.provider,
      baseUrl: known.baseUrl,
      repoPath,
    });
  }

  for (const item of items) {
    const option = ensure(item.remoteRepo);
    option.totalCount += 1;
    if (isPrOverviewOpenDisplayStatus(item.displayStatus)) {
      option.openCount += 1;
    }
    if (item.needsAttention) {
      option.attentionCount += 1;
    }
    if (item.settledButUnmerged) {
      option.settledUnmergedCount += 1;
    }
    if (item.updatedAtMs > option.latestUpdatedAtMs) {
      option.latestUpdatedAtMs = item.updatedAtMs;
    }
  }

  return [...byRepoKey.values()].sort((a, b) => {
    if (a.attentionCount !== b.attentionCount) return b.attentionCount - a.attentionCount;
    if (a.openCount !== b.openCount) return b.openCount - a.openCount;
    if (a.latestUpdatedAtMs !== b.latestUpdatedAtMs)
      return b.latestUpdatedAtMs - a.latestUpdatedAtMs;
    return a.repoFullName.localeCompare(b.repoFullName);
  });
}

function matchesPrSearchQuery(item: PrOverviewItem, normalizedQuery: string): boolean {
  if (!normalizedQuery) return true;
  if (item.title.toLowerCase().includes(normalizedQuery)) return true;
  if (item.remoteTitle?.toLowerCase().includes(normalizedQuery)) return true;
  if (item.repoFullName.toLowerCase().includes(normalizedQuery)) return true;
  if (`#${item.number}`.includes(normalizedQuery) || String(item.number) === normalizedQuery) {
    return true;
  }
  if (item.headRefName?.toLowerCase().includes(normalizedQuery)) return true;
  if (item.authorLogin?.toLowerCase().includes(normalizedQuery)) return true;
  return item.linkedSessions.some(
    (session) =>
      session.title.toLowerCase().includes(normalizedQuery) ||
      session.branchName?.toLowerCase().includes(normalizedQuery)
  );
}

export function filterPrOverviewItems(
  items: readonly PrOverviewItem[],
  filter: PrOverviewFilter
): PrOverviewItem[] {
  const normalizedQuery = filter.query.trim().toLowerCase();
  return items.filter((item) => {
    if (filter.repoKey && filter.repoKey !== 'all' && item.repoKey !== filter.repoKey) {
      return false;
    }
    if (filter.state === 'open' && !isPrOverviewOpenDisplayStatus(item.displayStatus)) {
      return false;
    }
    if (filter.state === 'merged' && item.displayStatus !== 'merged') {
      return false;
    }
    if (filter.state === 'closed' && item.displayStatus !== 'closed') {
      return false;
    }
    if (filter.linkedOnly && item.linkedSessions.length === 0) {
      return false;
    }
    if (filter.attention === 'settled_unmerged' && !item.settledButUnmerged) {
      return false;
    }
    if (filter.attention === 'needs_action' && !item.needsAttention) {
      return false;
    }
    if (!matchesPrSearchQuery(item, normalizedQuery)) {
      return false;
    }
    return true;
  });
}

export function comparePrOverviewItems(
  a: PrOverviewItem,
  b: PrOverviewItem,
  sortMode: PrOverviewSortMode
): number {
  if (sortMode === 'attention' && a.attentionRank !== b.attentionRank) {
    return a.attentionRank - b.attentionRank;
  }
  if (a.updatedAtMs !== b.updatedAtMs) {
    return b.updatedAtMs - a.updatedAtMs;
  }
  return b.number - a.number;
}

export function groupAndSortPrOverviewItems(
  items: readonly PrOverviewItem[],
  groupMode: PrOverviewGroupMode,
  sortMode: PrOverviewSortMode
): PrOverviewGroup[] {
  const sorted = [...items].sort((a, b) => comparePrOverviewItems(a, b, sortMode));
  if (groupMode !== 'repo') {
    if (sorted.length === 0) return [];
    const first = sorted[0]!;
    return [
      {
        repoKey: '__all__',
        provider: first.provider,
        baseUrl: first.baseUrl,
        repoFullName: '',
        remoteRepo: first.remoteRepo,
        openCount: sorted.filter((i) => isPrOverviewOpenDisplayStatus(i.displayStatus)).length,
        attentionCount: sorted.filter((i) => i.needsAttention).length,
        items: sorted,
      },
    ];
  }

  const byRepo = new Map<string, PrOverviewGroup>();
  for (const item of sorted) {
    let group = byRepo.get(item.repoKey);
    if (!group) {
      group = {
        repoKey: item.repoKey,
        provider: item.provider,
        baseUrl: item.baseUrl,
        repoFullName: item.repoFullName,
        remoteRepo: item.remoteRepo,
        openCount: 0,
        attentionCount: 0,
        items: [],
      };
      byRepo.set(item.repoKey, group);
    }
    group.items.push(item);
    if (isPrOverviewOpenDisplayStatus(item.displayStatus)) group.openCount += 1;
    if (item.needsAttention) group.attentionCount += 1;
  }

  return [...byRepo.values()].sort((a, b) => {
    if (sortMode === 'attention') {
      const aRank = a.items[0]?.attentionRank ?? 99;
      const bRank = b.items[0]?.attentionRank ?? 99;
      if (aRank !== bRank) return aRank - bRank;
    }
    const aLatest = a.items.reduce((max, item) => Math.max(max, item.updatedAtMs), 0);
    const bLatest = b.items.reduce((max, item) => Math.max(max, item.updatedAtMs), 0);
    if (aLatest !== bLatest) return bLatest - aLatest;
    return a.repoFullName.localeCompare(b.repoFullName);
  });
}

export const PR_OVERVIEW_RECENCY_GROUP_ORDER: readonly PrOverviewRecencyGroupId[] = [
  'today',
  'yesterday',
  'this_week',
  'earlier',
];

function localCalendarDayNumber(epochMs: number): number {
  const date = new Date(epochMs);
  return Math.floor(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86_400_000);
}

export function resolvePrOverviewRecencyBucket(
  updatedAtMs: number,
  nowMs: number
): PrOverviewRecencyGroupId {
  if (!Number.isFinite(updatedAtMs) || updatedAtMs <= 0) return 'earlier';
  const diffDays = localCalendarDayNumber(nowMs) - localCalendarDayNumber(updatedAtMs);
  if (diffDays <= 0) return 'today';
  if (diffDays === 1) return 'yesterday';
  if (diffDays <= 7) return 'this_week';
  return 'earlier';
}

export function groupPrOverviewItemsByRecency(
  items: readonly PrOverviewItem[],
  nowMs: number,
  sortMode: PrOverviewSortMode = 'updated'
): PrOverviewRecencyGroup[] {
  const sorted = [...items].sort((a, b) => comparePrOverviewItems(a, b, sortMode));
  const buckets = new Map<PrOverviewRecencyGroupId, PrOverviewItem[]>();
  for (const item of sorted) {
    const id = resolvePrOverviewRecencyBucket(item.updatedAtMs, nowMs);
    let bucket = buckets.get(id);
    if (!bucket) {
      bucket = [];
      buckets.set(id, bucket);
    }
    bucket.push(item);
  }
  const result: PrOverviewRecencyGroup[] = [];
  for (const id of PR_OVERVIEW_RECENCY_GROUP_ORDER) {
    const bucket = buckets.get(id);
    if (bucket && bucket.length > 0) {
      result.push({ id, items: bucket });
    }
  }
  return result;
}
