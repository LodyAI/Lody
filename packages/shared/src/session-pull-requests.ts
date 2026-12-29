import {
  deriveGitHostInstanceId,
  normalizeGitHostBaseUrl,
  type GitHostInstanceDescriptor,
  type RemoteRepoRef,
} from './git-host';
import { resolveProjectGitHubRepo, resolveProjectRemoteRepo } from './project';
import { isPullRequestUnlinked, readSessionPullRequestLinks } from './session-pull-request-links';
import { parsePullRequestUrl, type PullRequestProvider } from './pull-request-url';
// The PR field types/helpers live in a loro-free module so boot-path consumers
// of this file (session list atoms, notifications) do not pull the
// loro-mirror/loro-crdt graph through `./schema`.
import {
  deriveSessionPullRequestReadiness,
  getSessionPullRequestLegacyFields,
  resolveSessionPullRequestDisplayStatus,
  type PrDisplayStatus,
  type PrStatus,
  type SessionPullRequestCiState,
  type SessionPullRequestLifecycle,
  type SessionPullRequestLifecycleFields,
  type SessionPullRequestLinkFields,
  type SessionPullRequestMergeState,
  type SessionPullRequestMeta,
  type SessionPullRequestReadiness,
  type SessionPullRequestStateMeta,
} from './session-pull-request-meta';
import type { SessionMeta } from './schema';

// GitHub revisions have second precision. Conflicting observations of the same
// revision converge deterministically. Live machine reads win equal-revision
// webhook ties; ambiguous webhook-only ties prefer terminal states. A later
// provider revision can reopen a closed PR. Arrival time is never a revision.
const STATUS_ORDER: Record<PrStatus, number> = { draft: 0, open: 1, closed: 2, merged: 3 };

export type PullRequestLifecycleObservation = { url: string; status: PrStatus; updatedAt: string };
export type SessionPullRequestSource = Pick<SessionMeta, 'pullRequests'> &
  SessionPullRequestLifecycleFields &
  Partial<SessionPullRequestLinkFields>;

export function pullRequestLifecycleField(
  url: string,
  source: 'machine' | 'webhook' = 'machine'
): `prLifecycle:${string}` | null {
  const pr = parsePullRequestUrl(url);
  return pr ? `prLifecycle:${source}:${pr.key}` : null;
}

function parseLifecycle(value: unknown): SessionPullRequestLifecycle | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const candidate = value as Partial<SessionPullRequestLifecycle>;
  return typeof candidate.s === 'string' &&
    Object.hasOwn(STATUS_ORDER, candidate.s) &&
    typeof candidate.u === 'number' &&
    Number.isSafeInteger(candidate.u) &&
    candidate.u > 0
    ? { s: candidate.s, u: candidate.u }
    : undefined;
}

export function readPullRequestLifecycle(
  meta: SessionPullRequestLifecycleFields | undefined,
  url: string
): SessionPullRequestLifecycle | undefined {
  const values = (['machine', 'webhook'] as const).flatMap((source) => {
    const field = pullRequestLifecycleField(url, source);
    const value = parseLifecycle(field ? meta?.[field] : undefined);
    return value ? [value] : [];
  });
  // Stable sort retains the live-read source first when provider revisions tie.
  return values.sort((a, b) => b.u - a.u)[0];
}

/** Machine and webhook registers never overwrite each other. Compare provider revisions on read. */
export function planPullRequestLifecycle(
  observation: PullRequestLifecycleObservation,
  meta?: SessionPullRequestLifecycleFields,
  source: 'machine' | 'webhook' = 'machine'
) {
  const field = pullRequestLifecycleField(observation.url, source);
  const u = Date.parse(observation.updatedAt);
  if (
    !field ||
    !Number.isSafeInteger(u) ||
    u <= 0 ||
    !Object.hasOwn(STATUS_ORDER, observation.status)
  ) {
    return null;
  }
  const value: SessionPullRequestLifecycle = { s: observation.status, u };
  const newest = readPullRequestLifecycle(meta, observation.url);
  const existing = parseLifecycle(meta?.[field]);
  if (
    (newest && newest.u > u) ||
    (existing &&
      (existing.u > u ||
        (existing.u === u &&
          (existing.s === value.s ||
            (source === 'webhook' && STATUS_ORDER[existing.s] >= STATUS_ORDER[value.s])))))
  ) {
    return null;
  }
  return { field, value, peerId: `github-pr-lifecycle-v1-${STATUS_ORDER[value.s]}` };
}

/**
 * Membership/order come ONLY from the association list. Orphan observations
 * cannot resurrect it, and an unlinked URL is hidden here (for every reader)
 * before the reconciler removes it from the list.
 */
export function resolveSessionPullRequests(
  meta: SessionPullRequestSource | null | undefined
): SessionPullRequestMeta[] {
  return (meta?.pullRequests ?? [])
    .flatMap((pr) => (isPullRequestUnlinked(meta, pr.url) ? [] : [pr]))
    .map((pr) => {
      const lifecycle = readPullRequestLifecycle(meta ?? undefined, pr.url);
      return lifecycle && lifecycle.s !== pr.status ? { ...pr, status: lifecycle.s } : pr;
    });
}

/** Summary of one associated PR. Identity comes from its URL; deprecated legacy
 *  `repository`/`number` fields apply only when the URL does not parse. */
export type SessionPullRequestView = {
  url: string;
  provider: PullRequestProvider | null;
  baseUrl: string | null;
  repoFullName: string | null;
  number: number | null;
  status: PrStatus;
  displayStatus: PrDisplayStatus;
  queued: boolean;
  ci: SessionPullRequestCiState | null;
  merge: SessionPullRequestMergeState | null;
  readiness: SessionPullRequestReadiness | null;
  /** The last associated PR of its repository: the reconciler's current PR. */
  current: boolean;
  /** Resolved association entry, legacy detail fields included. */
  pr: SessionPullRequestMeta;
  state: SessionPullRequestStateMeta | null;
};

export type SessionPullRequestViewSource = SessionPullRequestSource &
  Partial<Pick<SessionMeta, 'pullRequestState' | 'project' | 'projectRun' | 'repoFullName'>>;

/**
 * Extract GitLab host descriptors already recorded on a Session's `project` or
 * `projectRun` so renderer and daemon URL parsing preserve subpath self-hosted
 * base URLs (e.g. `https://git.corp.internal/gitlab`) without extra host plumbing.
 */
export function knownGitHostInstancesFromSession(
  meta: Pick<SessionPullRequestViewSource, 'project' | 'projectRun'> | null | undefined
): GitHostInstanceDescriptor[] {
  if (!meta) return [];
  const byBaseUrl = new Map<string, GitHostInstanceDescriptor>();
  const addRemote = (remote: RemoteRepoRef | undefined) => {
    if (!remote || remote.provider !== 'gitlab') return;
    const baseUrl = normalizeGitHostBaseUrl(remote.baseUrl);
    if (!baseUrl) return;
    const key = baseUrl.toLowerCase();
    if (byBaseUrl.has(key)) return;
    byBaseUrl.set(key, {
      id: deriveGitHostInstanceId('gitlab', baseUrl),
      kind: 'gitlab',
      baseUrl,
    });
  };
  addRemote(resolveProjectRemoteRepo(meta.project));
  if (meta.projectRun?.members) {
    for (const member of Object.values(meta.projectRun.members)) {
      addRemote(member.remoteRepo);
    }
  }
  return [...byBaseUrl.values()];
}

export function resolveSessionPullRequestViews(
  meta: SessionPullRequestViewSource | null | undefined
): SessionPullRequestView[] {
  const prs = resolveSessionPullRequests(meta);
  const knownInstances = knownGitHostInstancesFromSession(meta);
  const identities = prs.map((pr) => {
    const parts = parsePullRequestUrl(pr.url, knownInstances);
    const legacy = getSessionPullRequestLegacyFields(pr);
    return {
      provider: parts?.provider ?? null,
      baseUrl: parts?.baseUrl ?? null,
      repoFullName: parts?.repoFullName ?? (legacy.repository?.trim() || null),
      number:
        parts?.number ??
        (typeof legacy.number === 'number' && Number.isFinite(legacy.number)
          ? legacy.number
          : null),
    };
  });
  const lastIndexByRepo = new Map<string, number>();
  identities.forEach(({ baseUrl, repoFullName }, index) => {
    if (repoFullName) {
      const repoKey = `${(baseUrl ?? '').toLowerCase()}|${repoFullName.toLowerCase()}`;
      lastIndexByRepo.set(repoKey, index);
    }
  });
  return prs.map((pr, index) => {
    const { provider, baseUrl, repoFullName, number } = identities[index]!;
    const state = meta?.pullRequestState?.[pr.url] ?? null;
    const merge = state?.m ?? null;
    const displayStatus = resolveSessionPullRequestDisplayStatus(pr.status, merge);
    const queued = displayStatus === 'queued';
    const repoKey = `${(baseUrl ?? '').toLowerCase()}|${(repoFullName ?? '').toLowerCase()}`;
    return {
      url: pr.url,
      provider,
      baseUrl,
      repoFullName,
      number,
      status: pr.status,
      displayStatus,
      queued,
      ci: state?.s ?? null,
      merge,
      readiness: deriveSessionPullRequestReadiness(state),
      current: !!repoFullName && lastIndexByRepo.get(repoKey) === index,
      pr,
      state,
    };
  });
}

export type DescribedRepositoryScope = {
  repoPath: string;
  baseUrl?: string;
};

const normalizeBaseUrlKey = (raw: string): string => raw.trim().replace(/\/+$/, '').toLowerCase();

function matchesDescribedRepository(
  view: SessionPullRequestView,
  scope: DescribedRepositoryScope
): boolean {
  if (view.repoFullName?.toLowerCase() !== scope.repoPath.toLowerCase()) return false;
  if (
    scope.baseUrl &&
    (!view.baseUrl || normalizeBaseUrlKey(view.baseUrl) !== normalizeBaseUrlKey(scope.baseUrl))
  ) {
    return false;
  }
  return true;
}

/**
 * The PR a single-PR surface shows. `repository` undefined keeps the legacy
 * whole-session rule (newest legacy `reportedAt`, else the last association);
 * a name restricts it to that repository; `null` means a Member without a
 * GitHub repository, which has no PR.
 */
export function selectPrimarySessionPullRequest(
  views: readonly SessionPullRequestView[],
  repository?: string | DescribedRepositoryScope | null
): SessionPullRequestView | null {
  if (repository === null) return null;
  const scope: DescribedRepositoryScope | undefined =
    typeof repository === 'string'
      ? repository.trim()
        ? { repoPath: repository.trim() }
        : undefined
      : repository;
  const candidates = scope
    ? views.filter((view) => matchesDescribedRepository(view, scope))
    : views;
  if (!candidates.some((view) => getSessionPullRequestLegacyFields(view.pr).reportedAt)) {
    return candidates[candidates.length - 1] ?? null;
  }
  return (
    [...candidates].sort((a, b) =>
      (getSessionPullRequestLegacyFields(b.pr).reportedAt ?? '').localeCompare(
        getSessionPullRequestLegacyFields(a.pr).reportedAt ?? ''
      )
    )[0] ?? null
  );
}

/**
 * The session's primary PR as the Info Bar describes it by default. A Project
 * group, or a caller naming the active repository, describes one repository;
 * otherwise the whole session's latest PR.
 */
export function resolveSessionPrimaryPullRequest(
  meta: SessionPullRequestViewSource | null | undefined,
  activeRepository?: string | DescribedRepositoryScope | null
): SessionPullRequestView | null {
  const views = resolveSessionPullRequestViews(meta);
  return selectPrimarySessionPullRequest(
    views,
    resolveDescribedRepository(meta, activeRepository, views)
  );
}

/**
 * The repository a single-PR surface describes; see `selectPrimarySessionPullRequest`.
 * A single-project Session describes its project repository whenever it holds a
 * PR there, so a PR linked in another repository never takes the primary slot.
 */
function resolveDescribedRepository(
  meta: SessionPullRequestViewSource | null | undefined,
  activeRepository: string | DescribedRepositoryScope | null | undefined,
  views: readonly SessionPullRequestView[]
): DescribedRepositoryScope | null | undefined {
  if (activeRepository !== undefined) {
    if (activeRepository === null) return null;
    if (typeof activeRepository === 'string') {
      const trimmed = activeRepository.trim();
      return trimmed ? { repoPath: trimmed } : null;
    }
    const trimmed = activeRepository.repoPath.trim();
    const baseUrl = activeRepository.baseUrl?.trim();
    return trimmed ? { repoPath: trimmed, ...(baseUrl ? { baseUrl } : {}) } : null;
  }
  const remote = resolveProjectRemoteRepo(meta?.project);
  const scope: DescribedRepositoryScope | null = remote
    ? { repoPath: remote.repoPath, baseUrl: remote.baseUrl }
    : (resolveProjectGitHubRepo(meta?.project) ?? meta?.repoFullName)?.trim()
      ? { repoPath: (resolveProjectGitHubRepo(meta?.project) ?? meta?.repoFullName)!.trim() }
      : null;
  return scope && views.some((view) => matchesDescribedRepository(view, scope)) ? scope : undefined;
}

/**
 * Every PR a single-PR surface can list as its history, in the scope
 * `resolveSessionPrimaryPullRequest` describes. Associations are append-only,
 * so an older PR stays listed after a newer one becomes primary. The primary
 * PR comes first; the rest follow newest association first.
 */
export function resolveSessionPullRequestHistory(
  meta: SessionPullRequestViewSource | null | undefined,
  activeRepository?: string | DescribedRepositoryScope | null
): SessionPullRequestView[] {
  const all = resolveSessionPullRequestViews(meta);
  const repository = resolveDescribedRepository(meta, activeRepository, all);
  if (repository === null) return [];
  const views = repository
    ? all.filter((view) => matchesDescribedRepository(view, repository))
    : all;
  const primary = selectPrimarySessionPullRequest(views);
  return primary ? [primary, ...views.filter((view) => view !== primary).reverse()] : [];
}

export type SessionPullRequestLinkListItem =
  | {
      kind: 'associated';
      url: string;
      view: SessionPullRequestView;
      /** The PR single-PR surfaces show (`resolveSessionPrimaryPullRequest`). */
      primary: boolean;
    }
  | {
      kind: 'pending';
      url: string;
      repoFullName: string | null;
      number: number | null;
      /**
       * `checking`: linked, not yet confirmed by the provider; `unreadable`: the
       * machine's provider account could not read it; `unsupported`: no provider
       * Lody supports accepts this URL yet.
       */
      reason: 'checking' | 'unreadable' | 'unsupported';
    };

/**
 * Every pull request a Session holds, across repositories, for the linked-PR
 * list: the primary PR first, other associations newest first, then linked
 * records the reconciler has not associated (oldest first) with a reason.
 */
export function resolveSessionPullRequestLinkList(
  meta: (SessionPullRequestViewSource & Partial<SessionPullRequestLinkFields>) | null | undefined,
  activeRepository?: string | null
): SessionPullRequestLinkListItem[] {
  const views = resolveSessionPullRequestViews(meta);
  const primary = resolveSessionPrimaryPullRequest(meta, activeRepository);
  const ordered = [
    ...(primary ? [primary] : []),
    ...views.filter((view) => view.url !== primary?.url).reverse(),
  ];
  const associatedKeys = new Set(
    views.map((view) => parsePullRequestUrl(view.url)?.key ?? view.url.toLowerCase())
  );
  const items: SessionPullRequestLinkListItem[] = ordered.map((view) => ({
    kind: 'associated',
    url: view.url,
    view,
    primary: view.url === primary?.url,
  }));
  const knownInstances = knownGitHostInstancesFromSession(meta);
  for (const record of readSessionPullRequestLinks(meta)) {
    if (record.state !== 'linked' || associatedKeys.has(record.key)) continue;
    const parts = parsePullRequestUrl(record.url, knownInstances);
    items.push({
      kind: 'pending',
      url: record.url,
      repoFullName: parts?.repoFullName ?? null,
      number: parts?.number ?? null,
      reason: !record.supported ? 'unsupported' : record.unreadableAt ? 'unreadable' : 'checking',
    });
  }
  return items;
}
