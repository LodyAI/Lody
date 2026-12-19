import {
  getProjectRefBranch,
  githubRemoteRepoRef,
  hasWorkspaceChanges,
  isDefaultGitHubRemoteRepo,
  isWorktreeSessionMeta,
  parsePullRequestUrl,
  readSessionPullRequestLinks,
  remoteRepoKey,
  remoteReposEqual,
  resolveProjectRemoteRepo,
  resolveSessionPullRequests,
  type GitHostInstanceDescriptor,
  type RemoteRepoRef,
  type SessionPullRequestSource,
  resolveProjectGitHubRepo,
  type SessionId,
  type PrStatus,
  type SessionMeta,
} from '@lody/shared';

/**
 * Target projection (spec `specs/pr-status-reconciler.md` — Target 投影).
 *
 * Pure function from the local metadata replica to the reconciler's target
 * set. Knows nothing about priority, quota, or GitHub — those are separate
 * concepts consuming this output.
 */

/**
 * An active PR, or one whose compatibility status needs projection: refresh lifecycle,
 * CI rollup, and merge/conflict state. Keyed by the canonical PR URL exactly
 * as stored in session meta (also the write-back upsert key).
 */
export type PrPollStatusTarget = {
  nativeCredentials?: boolean;
  url: string;
  repoFullName: string;
  remoteRepo: RemoteRepoRef;
  prNumber: number;
  status: PrStatus;
  /**
   * An explicitly linked PR not yet in `pullRequests`: queried by number so a
   * valid provider result can be associated. `unreadable` once a check failed
   * for this link generation (retried at the slower discovery cadence).
   */
  pendingLink?: 'checking' | 'unreadable';
};

/**
 * A `(repository, runtime head branch)` query for the newest PR on that
 * branch. Exists whenever the repository context is resolvable, the branch is
 * Session-owned, and the owner is not idle-terminal — including when an
 * open/draft PR is already associated (a newer PR on the same branch must
 * still be discovered).
 */
export type PrPollDiscoveryTarget = {
  nativeCredentials?: boolean;
  repoFullName: string;
  remoteRepo: RemoteRepoRef;
  branch: string;
  memberId?: string;
  /** Activity observed before dispatch; never advance this from fresh writeback metadata. */
  activityAtMs?: number;
};

/** Polling view of one owner session (child tabs folded into their owner). */
export type PrPollSessionEntry = {
  ownerSessionId: SessionId;
  /** Owner + all child tab session ids; any of them being viewed counts. */
  memberSessionIds: SessionId[];
  /** Newest `lastMessageAt` across members — the conversation-activity signal. */
  lastMessageAtMs: number | null;
  /** Runtime head branch (never `baseBranch`); null when unresolvable. */
  runtimeBranch: string | null;
  statusTargets: PrPollStatusTarget[];
  discoveryTarget: PrPollDiscoveryTarget | null;
  discoveryTargets?: PrPollDiscoveryTarget[];
  projectMemberIds?: string[];
  /**
   * Discovery owner keys (`ownerSessionId` or `ownerSessionId:memberId`) pruned
   * because the managed worktree has confirmed zero local work. Used to clear
   * stale no-PR fingerprints so future local edits wake discovery even on
   * long-idle sessions without new chat messages.
   */
  prunedZeroWorkDiscoveryKeys?: string[];
};

export type AliveSessionMeta = {
  sessionId: SessionId;
  meta: SessionMeta;
};

/** Repo resolution is injectable so callers can cache per session. */
export type ResolveSessionGitHubRepo = (meta: SessionMeta) => string | undefined;

const defaultResolveGitHubRepo: ResolveSessionGitHubRepo = (meta) =>
  resolveProjectGitHubRepo(meta.project);

function resolveEffectiveRemoteRepo(
  meta: SessionMeta,
  resolveGitHubRepo: ResolveSessionGitHubRepo = defaultResolveGitHubRepo
): RemoteRepoRef | undefined {
  const fromProject = resolveProjectRemoteRepo(meta.project);
  if (fromProject) return fromProject;
  const fallback = resolveGitHubRepo(meta);
  return fallback ? githubRemoteRepoRef(fallback) : undefined;
}

/**
 * Working branch for discovery: the runtime branch ONLY. Never fall back to
 * `baseBranch` — that is the session's starting ref (often `main`), and
 * querying PRs headed by it can permanently associate an unrelated PR through
 * the backend.
 */
export function resolveDiscoveryBranch(meta: SessionMeta): string | undefined {
  const branch = meta.branchName?.trim();
  return branch ? branch : undefined;
}

/** Durable discovery checkpoint; v2 invalidates legacy context-only fingerprints once. */
export function computeDiscoveryFingerprint(
  repoFullName: string,
  branch: string,
  activityAtMs: number | null = null,
  remoteRepo?: RemoteRepoRef
): string {
  if (remoteRepo && !isDefaultGitHubRemoteRepo(remoteRepo)) {
    return JSON.stringify(['v2', remoteRepoKey(remoteRepo), branch, activityAtMs]);
  }
  return JSON.stringify(['v2', repoFullName, branch, activityAtMs]);
}

/**
 * Repository context of an owner meta (used both by target projection and by
 * the pre-write revalidation: a branch/repo switch while a GitHub request was
 * in flight must invalidate that request's discovery results).
 */
export function resolveOwnerRepositoryContext(
  meta: SessionMeta,
  resolveGitHubRepo: ResolveSessionGitHubRepo = defaultResolveGitHubRepo
): { repoFullName: string | null; remoteRepo: RemoteRepoRef | null; branch: string | null } {
  const remoteRepo = resolveEffectiveRemoteRepo(meta, resolveGitHubRepo) ?? null;
  return {
    repoFullName: remoteRepo?.repoPath ?? null,
    remoteRepo,
    branch: resolveDiscoveryBranch(meta) ?? null,
  };
}

type ProjectRunMember = NonNullable<SessionMeta['projectRun']>['members'][keyof NonNullable<
  SessionMeta['projectRun']
>['members']];

function resolveMemberRemoteRepo(member: ProjectRunMember): RemoteRepoRef | null {
  if (member.src.kind === 'github') return githubRemoteRepoRef(member.src.repoFullName);
  if (member.remoteRepo) return member.remoteRepo;
  if (member.repoFullName) return githubRemoteRepoRef(member.repoFullName);
  return null;
}

export function projectMemberRepositoryContext(
  meta: SessionMeta,
  memberId?: string,
  repository?: string,
  remoteRepoFilter?: RemoteRepoRef
): { repoFullName: string | null; remoteRepo: RemoteRepoRef | null; branch: string | null } {
  if (!meta.projectRun) return resolveOwnerRepositoryContext(meta);
  const entries = Object.entries(meta.projectRun.members);
  const member = memberId
    ? entries.find(([id]) => id === memberId)?.[1]
    : entries.find(([, value]) => {
        const remote = resolveMemberRemoteRepo(value);
        if (!remote) return false;
        if (remoteRepoFilter) return remoteReposEqual(remote, remoteRepoFilter);
        if (!repository) return false;
        return (
          remote.repoPath.toLowerCase() === repository.toLowerCase() ||
          remoteRepoKey(remote) === repository.toLowerCase()
        );
      })?.[1];
  const remoteRepo = member ? resolveMemberRemoteRepo(member) : null;
  return {
    repoFullName: remoteRepo?.repoPath ?? null,
    remoteRepo,
    branch: member?.branch?.trim() || null,
  };
}

export function discoveryOwnerKey(ownerSessionId: string, memberId?: string): string {
  return memberId ? `${ownerSessionId}:${memberId}` : ownerSessionId;
}

/** The current PR is the LAST item of `pullRequests` (shared metadata contract). */
export function getCurrentPullRequest(
  meta: SessionPullRequestSource | undefined
): NonNullable<SessionMeta['pullRequests']>[number] | null {
  return resolveSessionPullRequests(meta).at(-1) ?? null;
}

/**
 * Everything `enumeratePrPollTargets` + the lane rule read out of ONE session
 * meta: ownership/liveness, the activity signal, the repository context, and
 * the associated PR list (order included — the current PR is the LAST item).
 *
 * Session metadata changes for reasons the reconciler does not care about
 * (title, status, token usage, cost, awaiting-user marker...). Those writes
 * leave this signature untouched, cannot move a single target or lane, and
 * must therefore not re-project or wake the poller — otherwise every unrelated
 * write pays a full wake, and with an exhausted quota that is thousands of
 * pointless credential resolutions a day.
 */
const LOCAL_BRANCH_SELECTOR_PREFIX = 'lody:branch:local:';
const REMOTE_BRANCH_SELECTOR_PREFIX = 'lody:branch:remote:';

function normalizeBaseBranchName(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  try {
    if (trimmed.startsWith(LOCAL_BRANCH_SELECTOR_PREFIX)) {
      const branch = decodeURIComponent(trimmed.slice(LOCAL_BRANCH_SELECTOR_PREFIX.length)).trim();
      return branch || null;
    }
    if (trimmed.startsWith(REMOTE_BRANCH_SELECTOR_PREFIX)) {
      const encoded = trimmed.slice(REMOTE_BRANCH_SELECTOR_PREFIX.length);
      const separator = encoded.indexOf(':');
      if (separator >= 0) {
        const branch = decodeURIComponent(encoded.slice(separator + 1)).trim();
        return branch || null;
      }
    }
  } catch {
    return null;
  }
  return trimmed;
}

function resolveOwnerBaseBranch(meta: SessionMeta): string | null {
  return (
    normalizeBaseBranchName(meta.baseBranch) ??
    normalizeBaseBranchName(getProjectRefBranch(meta.project))
  );
}

/**
 * True only when the owner is a Lody-managed worktree whose diff against base
 * has been measured and is empty, with no uncommitted or unpushed work.
 * Absent `diffStats` returns false (unknown, keep discovery eligible).
 */
function hasConfirmedZeroOwnerWork(meta: SessionMeta): boolean {
  if (!isWorktreeSessionMeta(meta)) return false;
  const allChange = meta.diffStats?.allChange;
  if (!allChange) return false;
  return !hasWorkspaceChanges(allChange) && !meta.workspaceDirty && !meta.workspaceUnpushed;
}

function isMemberManagedWorktree(member: ProjectRunMember): boolean {
  return member.access !== 'additional' && member.access !== 'link';
}

function hasConfirmedZeroMemberWork(member: ProjectRunMember): boolean {
  if (!isMemberManagedWorktree(member)) return false;
  if (!member.diff) return false;
  return !hasWorkspaceChanges(member.diff) && !member.dirty && !member.unpushed;
}

function isActivePullRequestState(meta: SessionMeta, url: string, status: PrStatus): boolean {
  if (status !== 'open' && status !== 'draft') return false;
  const state = meta.pullRequestState?.[url];
  return state?.m === 'q' || state?.s === 'p' || state?.s === 'x';
}

export function computePrPollMetaSignature(
  meta: SessionMeta,
  resolveGitHubRepo: ResolveSessionGitHubRepo = defaultResolveGitHubRepo
): string {
  const resolvedPullRequests = resolveSessionPullRequests(meta);
  const pullRequests = resolvedPullRequests
    .map(
      (pr, index) =>
        `${pr.url}\u0000${pr.status}\u0000${meta.pullRequests?.[index]?.status ?? ''}\u0000${
          isActivePullRequestState(meta, pr.url, pr.status) ? '1' : '0'
        }`
    )
    .join('\u0001');
  return [
    meta.machineId ?? '',
    meta.parentSessionId ?? '',
    // Raw membership: an unlinked URL still in the list needs a local removal.
    (meta.pullRequests ?? []).map((pr) => pr.url).join('\u0001'),
    JSON.stringify(
      readSessionPullRequestLinks(meta).map((link) => [
        link.key,
        link.state,
        link.at,
        link.unreadableAt,
      ])
    ),
    meta.isArchived ? '1' : '0',
    meta.autoDelivery ? '1' : '0',
    meta.lastMessageAt ?? '',
    resolveDiscoveryBranch(meta) ?? '',
    resolveOwnerBaseBranch(meta) ?? '',
    isWorktreeSessionMeta(meta) ? '1' : '0',
    // Only the zero ↔ non-zero local work transition affects discovery eligibility;
    // raw line counts must not re-project or wake on every edit.
    hasConfirmedZeroOwnerWork(meta) ? '0' : '1',
    (() => {
      const remote = resolveEffectiveRemoteRepo(meta, resolveGitHubRepo);
      return remote ? remoteRepoKey(remote) : '';
    })(),
    pullRequests,
    meta.projectRun
      ? JSON.stringify(
          Object.entries(meta.projectRun.members).map(([id, member]) => [
            id,
            member.src.kind === 'github'
              ? member.src.repoFullName
              : member.remoteRepo
                ? remoteRepoKey(member.remoteRepo)
                : member.repoFullName,
            member.branch,
            normalizeBaseBranchName(member.base),
            member.access,
            hasConfirmedZeroMemberWork(member) ? '0' : '1',
            member.repositoryCheckout,
            member.src.kind,
          ])
        )
      : '',
  ].join('\u0002');
}

/**
 * Enumerate per-owner targets from the workspace's alive session metas.
 *
 * Owner normalization follows `turn-post-processing-service.ts`:
 * `parentSessionId ?? sessionId`. A child whose owner meta is not in the
 * alive set is skipped — there is no owner doc to poll or write back to.
 *
 * `discoveryFingerprints` is the persisted per-owner fingerprint map (see
 * `computeDiscoveryFingerprint`); it drives the idle-terminal rule.
 */
export function enumeratePrPollTargets(
  sessions: readonly AliveSessionMeta[],
  discoveryFingerprints: Readonly<Record<string, string>> = {},
  resolveGitHubRepo: ResolveSessionGitHubRepo = defaultResolveGitHubRepo,
  knownInstances: readonly GitHostInstanceDescriptor[] = []
): PrPollSessionEntry[] {
  const metaBySessionId = new Map<SessionId, SessionMeta>();
  for (const { sessionId, meta } of sessions) {
    metaBySessionId.set(sessionId, meta);
  }

  const entries = new Map<SessionId, PrPollSessionEntry>();
  for (const { sessionId, meta } of sessions) {
    const ownerSessionId = meta.parentSessionId ?? sessionId;
    const existing = entries.get(ownerSessionId);
    if (existing) {
      existing.memberSessionIds.push(sessionId);
      existing.lastMessageAtMs = maxNullable(existing.lastMessageAtMs, meta.lastMessageAt ?? null);
      continue;
    }

    const ownerMeta = metaBySessionId.get(ownerSessionId);
    if (!ownerMeta || ownerMeta.isArchived) {
      // No owner doc to write back to, or the owner is archived (excluded
      // from tracking entirely — no targets, no quota).
      continue;
    }

    const runtimeBranch = resolveDiscoveryBranch(ownerMeta) ?? null;
    entries.set(ownerSessionId, {
      ownerSessionId,
      memberSessionIds: [sessionId],
      lastMessageAtMs: maxNullable(
        ownerMeta.lastMessageAt ?? null,
        sessionId === ownerSessionId ? null : (meta.lastMessageAt ?? null)
      ),
      runtimeBranch,
      statusTargets: collectStatusTargets(ownerMeta, false, knownInstances),
      discoveryTarget: null,
    });
  }

  return Array.from(entries.values()).map((entry) => {
    const ownerMeta = metaBySessionId.get(entry.ownerSessionId)!;
    // Fold every child tab's activity before deciding whether discovery is idle.
    if (!ownerMeta.projectRun) {
      const outcome = collectDiscoveryTarget(
        ownerMeta,
        entry.runtimeBranch,
        discoveryFingerprints[entry.ownerSessionId],
        resolveGitHubRepo,
        entry.lastMessageAtMs,
        knownInstances
      );
      return {
        ...entry,
        discoveryTarget: outcome.target,
        ...(outcome.prunedByZeroWork
          ? { prunedZeroWorkDiscoveryKeys: [entry.ownerSessionId] }
          : {}),
      };
    }
    const discoveryTargets: PrPollDiscoveryTarget[] = [];
    const prunedZeroWorkDiscoveryKeys: string[] = [];
    for (const [memberId, member] of Object.entries(ownerMeta.projectRun.members)) {
      const context = projectMemberRepositoryContext(ownerMeta, memberId);
      if (!context.repoFullName || !context.remoteRepo) continue;
      const nativeCredentials =
        context.remoteRepo.provider === 'github' &&
        (member.src.kind === 'local' || member.repositoryCheckout?.kind === 'local');
      for (const status of entry.statusTargets) {
        if (remoteReposEqual(status.remoteRepo, context.remoteRepo)) {
          status.nativeCredentials = nativeCredentials;
        }
      }
      if (!context.branch) continue;
      const memberPrs = resolveSessionPullRequests(ownerMeta).filter((pr) => {
        const parsed = parsePullRequestUrl(pr.url, knownInstances);
        return parsed !== null && remoteReposEqual(parsed.remoteRepo, context.remoteRepo!);
      });
      const memberDiscoveryKey = discoveryOwnerKey(entry.ownerSessionId, memberId);
      const outcome = collectDiscoveryTargetForRepo(
        context.remoteRepo,
        memberPrs,
        context.branch,
        discoveryFingerprints[memberDiscoveryKey],
        entry.lastMessageAtMs,
        {
          isManagedWorktree: isMemberManagedWorktree(member),
          baseBranch: normalizeBaseBranchName(member.base),
          confirmedZeroLocalWork: hasConfirmedZeroMemberWork(member),
        }
      );
      if (outcome.prunedByZeroWork) {
        prunedZeroWorkDiscoveryKeys.push(memberDiscoveryKey);
      }
      if (outcome.target) discoveryTargets.push({ ...outcome.target, memberId, nativeCredentials });
    }
    return {
      ...entry,
      discoveryTarget: null,
      discoveryTargets,
      projectMemberIds: Object.keys(ownerMeta.projectRun.members),
      ...(prunedZeroWorkDiscoveryKeys.length > 0 ? { prunedZeroWorkDiscoveryKeys } : {}),
    };
  });
}

function maxNullable(a: number | null, b: number | null): number | null {
  if (a === null) return b;
  if (b === null) return a;
  return Math.max(a, b);
}

export function collectStatusTargets(
  ownerMeta: SessionMeta,
  includeTerminal = false,
  knownInstances: readonly GitHostInstanceDescriptor[] = []
): PrPollStatusTarget[] {
  const targets: PrPollStatusTarget[] = [];
  const seen = new Set<string>();
  const resolved = resolveSessionPullRequests(ownerMeta);
  for (const [index, pr] of resolved.entries()) {
    // Refresh once until legacy readers receive the same lifecycle projection.
    const needsProjection = ownerMeta.pullRequests?.[index]?.status !== pr.status;
    if (!includeTerminal && pr.status !== 'open' && pr.status !== 'draft' && !needsProjection) {
      continue;
    }
    const parsed = parsePullRequestUrl(pr.url, knownInstances);
    if (!parsed || seen.has(pr.url)) {
      // Malformed/duplicate association: target-local skip, never fatal.
      continue;
    }
    seen.add(pr.url);
    const remoteRepo = parsed.remoteRepo;
    targets.push({
      url: pr.url,
      repoFullName: parsed.repoFullName,
      remoteRepo,
      prNumber: parsed.number,
      status: pr.status,
      ...(includeTerminal && ownerMeta.projectRun && parsed.provider === 'github'
        ? {
            nativeCredentials: Object.values(ownerMeta.projectRun.members).some((member) => {
              const memberRemote = resolveMemberRemoteRepo(member);
              return (
                memberRemote !== null &&
                remoteReposEqual(memberRemote, remoteRepo) &&
                (member.src.kind === 'local' || member.repositoryCheckout?.kind === 'local')
              );
            }),
          }
        : {}),
    });
  }
  const associatedKeys = new Set(
    resolved.map((pr) => parsePullRequestUrl(pr.url, knownInstances)?.key ?? pr.url.toLowerCase())
  );
  for (const link of readSessionPullRequestLinks(ownerMeta)) {
    const parts = link.supported ? parsePullRequestUrl(link.url, knownInstances) : null;
    if (link.state !== 'linked' || !parts || associatedKeys.has(parts.key)) continue;
    associatedKeys.add(parts.key);
    targets.push({
      url: parts.canonicalUrl,
      repoFullName: parts.repoFullName,
      remoteRepo: parts.remoteRepo,
      prNumber: parts.number,
      status: 'open',
      pendingLink: link.unreadableAt === null ? 'checking' : 'unreadable',
    });
  }
  return targets;
}

function collectDiscoveryTargetForRepo(
  remoteRepo: RemoteRepoRef | null | undefined,
  repoPullRequests: readonly { status?: string }[],
  runtimeBranch: string | null,
  ownerFingerprint: string | undefined,
  activityAtMs: number | null,
  localFacts?: {
    isManagedWorktree?: boolean;
    baseBranch?: string | null;
    confirmedZeroLocalWork?: boolean;
  }
): { target: PrPollDiscoveryTarget | null; prunedByZeroWork: boolean } {
  if (!remoteRepo || !runtimeBranch) {
    return { target: null, prunedByZeroWork: false };
  }
  const hasOpenOrDraftPr = repoPullRequests.some(
    (pr) => pr.status === 'open' || pr.status === 'draft'
  );
  if (!hasOpenOrDraftPr) {
    // Only Lody-managed worktrees know their base ref is a starting point rather
    // than an existing user feature branch (Direct Local may open directly on `feat/x`).
    if (
      localFacts?.isManagedWorktree &&
      localFacts.baseBranch &&
      runtimeBranch === localFacts.baseBranch
    ) {
      return { target: null, prunedByZeroWork: false };
    }
    // A managed worktree with confirmed zero diff, clean working tree, and no
    // unpushed commits has no local work to back a PR.
    if (localFacts?.confirmedZeroLocalWork) {
      return { target: null, prunedByZeroWork: true };
    }
  }
  const currentPr = repoPullRequests.at(-1);
  const repoFullName = remoteRepo.repoPath;
  if (
    currentPr &&
    (currentPr.status === 'merged' || currentPr.status === 'closed') &&
    ownerFingerprint ===
      computeDiscoveryFingerprint(repoFullName, runtimeBranch, activityAtMs, remoteRepo)
  ) {
    return { target: null, prunedByZeroWork: false };
  }
  return {
    target: {
      repoFullName,
      remoteRepo,
      branch: runtimeBranch,
      ...(activityAtMs === null ? {} : { activityAtMs }),
    },
    prunedByZeroWork: false,
  };
}

function collectDiscoveryTarget(
  ownerMeta: SessionMeta,
  runtimeBranch: string | null,
  ownerFingerprint: string | undefined,
  resolveGitHubRepo: ResolveSessionGitHubRepo,
  activityAtMs: number | null,
  knownInstances: readonly GitHostInstanceDescriptor[]
): { target: PrPollDiscoveryTarget | null; prunedByZeroWork: boolean } {
  const remoteRepo = resolveEffectiveRemoteRepo(ownerMeta, resolveGitHubRepo);
  const repoPullRequests = remoteRepo
    ? resolveSessionPullRequests(ownerMeta).filter((pr) => {
        const parsed = parsePullRequestUrl(pr.url, knownInstances);
        return parsed !== null && remoteReposEqual(parsed.remoteRepo, remoteRepo);
      })
    : [];
  return collectDiscoveryTargetForRepo(
    remoteRepo,
    repoPullRequests,
    runtimeBranch,
    ownerFingerprint,
    activityAtMs,
    {
      isManagedWorktree: isWorktreeSessionMeta(ownerMeta),
      baseBranch: resolveOwnerBaseBranch(ownerMeta),
      confirmedZeroLocalWork: hasConfirmedZeroOwnerWork(ownerMeta),
    }
  );
}
