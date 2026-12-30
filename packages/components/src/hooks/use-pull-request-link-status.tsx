import { useEffect, useMemo, useSyncExternalStore } from 'react';
import {
  buildSessionPullRequestIndex,
  mergeRemotePullRequests,
  parsePullRequestUrl,
  remoteRepoKey,
  resolveSessionPullRequestViews,
  type PrDisplayStatus,
  type PrOverviewItem,
  type PrOverviewKnownRepo,
  type RemotePullRequestSummary,
  type SessionMeta,
} from '@lody/shared';
import { pullRequestLinkStatusStore as store } from '@/lib/pull-request-link-status';
import { useRepoPullRequests } from './use-repo-pull-requests';
import {
  useVisibleArchivedSessionMetas,
  useVisibleSessionMetas,
} from './use-visible-session-metas';

/** Status of the pull request a chip links to, or null while it is not known. */
export function usePullRequestLinkStatus(key: string | null): PrDisplayStatus | null {
  useEffect(() => (key ? store.request(key) : undefined), [key]);
  return useSyncExternalStore(store.subscribeStatus, () => (key ? store.getStatus(key) : null));
}

const pullRequestKeysBySession = new WeakMap<SessionMeta, ReadonlySet<string>>();

function sessionPullRequestKeys(session: SessionMeta): ReadonlySet<string> {
  let keys = pullRequestKeysBySession.get(session);
  if (!keys) {
    keys = new Set(
      resolveSessionPullRequestViews(session).flatMap(
        (view) => parsePullRequestUrl(view.url)?.key ?? []
      )
    );
    pullRequestKeysBySession.set(session, keys);
  }
  return keys;
}

/** The requested PRs that visible Sessions track, by key. */
export function indexRequestedSessionPullRequests(
  requested: readonly string[],
  sessions: readonly SessionMeta[]
): ReadonlyMap<string, PrOverviewItem> {
  const wanted = new Set(requested);
  const relevant = sessions.filter((session) => {
    for (const key of sessionPullRequestKeys(session)) if (wanted.has(key)) return true;
    return false;
  });
  // Only PR facts are read below; the clock decides conversation tiers alone.
  const items = buildSessionPullRequestIndex({ sessions: relevant, nowMs: 0 });
  return new Map(items.filter((item) => wanted.has(item.key)).map((item) => [item.key, item]));
}

/**
 * Session metadata is the source of PR summaries, so a chip agrees with the
 * sidebar. Archived Sessions are no longer polled: theirs is final only once merged.
 */
function isTrackedBySession(item: PrOverviewItem | undefined): item is PrOverviewItem {
  return item !== undefined && (!item.allLinkedArchived || item.status === 'merged');
}

export function resolvePullRequestLinkStatuses(
  requested: readonly string[],
  sessionItems: ReadonlyMap<string, PrOverviewItem>,
  remotePrs: readonly RemotePullRequestSummary[]
): ReadonlyMap<string, PrDisplayStatus> {
  const untracked = [...sessionItems.values()].filter((item) => !isTrackedBySession(item));
  const merged = new Map(
    mergeRemotePullRequests(untracked, remotePrs).map((item) => [item.key, item.displayStatus])
  );
  const statuses = new Map<string, PrDisplayStatus>();
  for (const key of requested) {
    const item = sessionItems.get(key);
    const status = isTrackedBySession(item) ? item.displayStatus : merged.get(key);
    if (status) statuses.set(key, status);
  }
  return statuses;
}

/** The repositories and numbers GitHub has to answer for. */
export function planPullRequestLinkReads(
  requested: readonly string[],
  sessionItems: ReadonlyMap<string, PrOverviewItem>
): { repos: PrOverviewKnownRepo[]; numbersByRepoKey: ReadonlyMap<string, readonly number[]> } {
  const repos: PrOverviewKnownRepo[] = [];
  const numbersByRepoKey = new Map<string, number[]>();
  for (const key of requested) {
    if (isTrackedBySession(sessionItems.get(key))) continue;
    const parsed = parsePullRequestUrl(key);
    if (!parsed) continue;
    const repoKey = remoteRepoKey(parsed.remoteRepo);
    const numbers = numbersByRepoKey.get(repoKey);
    if (numbers) {
      numbers.push(parsed.number);
      continue;
    }
    numbersByRepoKey.set(repoKey, [parsed.number]);
    repos.push({
      provider: parsed.provider,
      baseUrl: parsed.baseUrl,
      repoFullName: parsed.repoFullName,
    });
  }
  return { repos, numbersByRepoKey };
}

function PullRequestLinkStatusResolver({
  workspaceId,
  requested,
}: {
  workspaceId: string;
  requested: readonly string[];
}) {
  const { allActiveSessions } = useVisibleSessionMetas();
  const { archivedSessions } = useVisibleArchivedSessionMetas();
  const sessionItems = useMemo(
    () => indexRequestedSessionPullRequests(requested, [...allActiveSessions, ...archivedSessions]),
    [allActiveSessions, archivedSessions, requested]
  );
  const { repos, numbersByRepoKey } = useMemo(
    () => planPullRequestLinkReads(requested, sessionItems),
    [requested, sessionItems]
  );
  const { remotePrs } = useRepoPullRequests({
    workspaceId,
    candidateRepos: repos,
    pullRequestNumbers: numbersByRepoKey,
    stateFilter: 'all',
    enabled: repos.length > 0,
  });
  const statuses = useMemo(
    () => resolvePullRequestLinkStatuses(requested, sessionItems, remotePrs),
    [remotePrs, requested, sessionItems]
  );
  useEffect(() => store.publish(statuses), [statuses]);
  return null;
}

/**
 * Resolves every pull request chip in the workspace. Mounted once as a leaf that
 * renders nothing, it subscribes to Sessions and GitHub only while chips exist.
 */
export function PullRequestLinkStatusHost({ workspaceId }: { workspaceId: string | null }) {
  const requested = useSyncExternalStore(store.subscribeRequested, store.getRequested);
  useEffect(() => () => store.clear(), [workspaceId]);
  if (!workspaceId || requested.length === 0) return null;
  return (
    <PullRequestLinkStatusResolver
      key={workspaceId}
      workspaceId={workspaceId}
      requested={requested}
    />
  );
}
