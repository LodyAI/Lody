import {
  isPullRequestExplicitlyLinked,
  isPullRequestUnlinked,
  parsePullRequestUrl,
  planPullRequestLifecycle,
  readPullRequestLifecycle,
  remoteReposEqual,
  resolveSessionPullRequests,
  type GitHostInstanceDescriptor,
  type PrStatus,
  type RemoteRepoRef,
  type SessionMeta,
  type SessionPullRequestMeta,
  type SessionPullRequestSource,
  type SessionPullRequestStateMeta,
} from '@lody/shared';
import type { PrObservation } from './pr-poll-provider';

/**
 * Current-PR selection + write-back planning (spec
 * `specs/pr-status-reconciler.md` — 当前 PR 选择与写回规划).
 *
 * Pure planning against the FRESH owner session meta (re-read after each
 * poll — never a cache). Returns null when nothing changed, which is the
 * "no meta writes when nothing changed" predicate.
 *
 * Shared metadata contract enforced here:
 * - `pullRequests` last item is the current PR; entries are `{url, status}`
 *   only (legacy detail fields are stripped on rewrite — ordering bootstrap);
 * - `pullRequestState` entries stay ≤50B: `{s?, m?, t}`; legacy `r` is never
 *   written and is deleted on first touch; terminal/no-signal PRs get their
 *   record deleted; entries for non-associated URLs are pruned.
 */

const isTerminal = (status: PrStatus): boolean => status === 'merged' || status === 'closed';

/**
 * True when a discovery candidate looks like another repository's branch-sync
 * or historical PR instead of this session's work. Branch discovery queries a
 * bare `headRefName`, so a default-branch checkout matches every fork sharing
 * that branch name (issue #2957): a cross-repository fork head that is
 * already terminal is historical noise, and a head branch equal to the PR's
 * own base branch is a sync/propagation PR, open or merged, never feature
 * work. Absent provider evidence (GitLab observations carry neither field)
 * never rejects.
 */
function isForkSyncNoise(
  pr: PrObservation,
  knownInstances: readonly GitHostInstanceDescriptor[] = []
): boolean {
  const isSyncBranch = pr.baseRefName !== undefined && pr.baseRefName === pr.headRefName;
  if (isSyncBranch) {
    return true;
  }
  if (!isTerminal(pr.status) || pr.headRepository === undefined) {
    return false;
  }
  const parsed = parsePullRequestUrl(pr.url, knownInstances);
  if (parsed === null) {
    return false;
  }
  // `headRepository` is lowercased by the provider mapping.
  return parsed.repoFullName.toLowerCase() !== pr.headRepository;
}

function matchesRepoScope(
  url: string,
  remoteRepo?: RemoteRepoRef,
  repoFullName?: string,
  knownInstances: readonly GitHostInstanceDescriptor[] = []
): boolean {
  if (!remoteRepo && !repoFullName) return true;
  const parsed = parsePullRequestUrl(url, knownInstances);
  if (!parsed) return false;
  if (remoteRepo) {
    return remoteReposEqual(
      {
        provider: parsed.provider,
        baseUrl: parsed.baseUrl,
        repoPath: parsed.repoFullName,
      },
      remoteRepo
    );
  }
  return parsed.repoFullName.toLowerCase() === repoFullName!.toLowerCase();
}

/**
 * Deterministic current-PR selection over associated entries (fresh meta
 * order) and this round's observations. Stable ranking:
 * 1. observed `headRefName` equals the runtime branch;
 * 2. open/draft over merged/closed (stored status when unobserved);
 * 3. newer observed `updatedAt` (unobserved ranks below any observed);
 * 4. larger PR number;
 * 5. later original array position (preserves the existing current as the
 *    fallback when everything else ties — observations never lose to it).
 */
export function selectCurrentPullRequestUrl(args: {
  associated: readonly SessionPullRequestMeta[];
  observations: ReadonlyMap<string, PrObservation>;
  runtimeBranch: string | null;
  knownInstances?: readonly GitHostInstanceDescriptor[];
}): string | null {
  const { associated, observations, runtimeBranch, knownInstances = [] } = args;
  let best: { url: string; rank: [number, number, number, number, number] } | null = null;
  for (let index = 0; index < associated.length; index += 1) {
    const pr = associated[index];
    if (!pr) {
      continue;
    }
    const observation = observations.get(pr.url);
    const status = observation?.status ?? pr.status;
    const branchMatch =
      observation && runtimeBranch && observation.headRefName === runtimeBranch ? 1 : 0;
    const open = isTerminal(status) ? 0 : 1;
    const updatedAtMs = observation ? Date.parse(observation.updatedAt) || 0 : -1;
    const prNumber =
      observation?.number ?? parsePullRequestUrl(pr.url, knownInstances)?.number ?? -1;
    const rank: [number, number, number, number, number] = [
      branchMatch,
      open,
      updatedAtMs,
      prNumber,
      index,
    ];
    if (!best || compareRank(rank, best.rank) > 0) {
      best = { url: pr.url, rank };
    }
  }
  return best ? best.url : null;
}

function compareRank(
  a: readonly [number, number, number, number, number],
  b: readonly [number, number, number, number, number]
): number {
  for (let i = 0; i < a.length; i += 1) {
    const delta = (a[i] ?? 0) - (b[i] ?? 0);
    if (delta !== 0) {
      return delta;
    }
  }
  return 0;
}

export type PrAssociationPlan = {
  url: string;
  prNumber: number;
  status: PrStatus;
};

/**
 * Decide whether a discovered PR should become a canonical association: run
 * current-PR selection over associated ∪ discovered; when the winner is not
 * yet published, it is eligible for metadata publication. Hosted callers also
 * supply confirmed webhook associations so a published PR with a failed
 * association remains eligible for retry.
 *
 * `observations` must include EVERY observation of this round (status and
 * discovery alike): an already-associated PR needs its own branch/updatedAt
 * evidence in the ranking, or an older terminal candidate on the same branch
 * could outrank it and trigger a pointless association.
 *
 * Branch discovery queries a bare `headRefName` and therefore matches every
 * fork sharing the branch name (issue #2957). Discovered candidates that are
 * fork-sync noise — cross-repository fork heads already terminal, or heads
 * whose branch equals the PR's own base branch — never become a NEW
 * association; already-associated URLs are exempt and keep refreshing.
 */
export function planAssociation(args: {
  meta: SessionPullRequestSource | undefined;
  repoFullName?: string;
  remoteRepo?: RemoteRepoRef;
  knownInstances?: readonly GitHostInstanceDescriptor[];
  /** All of this round's observations (associated and discovered). */
  observations: readonly PrObservation[];
  /** Exact-branch discovery candidates — the only PRs eligible for a NEW association. */
  discovered: readonly PrObservation[];
  runtimeBranch: string | null;
  /** Omit locally; hosted confirmation is independent of session metadata. */
  confirmedAssociationUrls?: ReadonlySet<string>;
}): PrAssociationPlan | null {
  const associatedUrls = new Set(resolveSessionPullRequests(args.meta).map((pr) => pr.url));
  const candidates: SessionPullRequestMeta[] = resolveSessionPullRequests(args.meta)
    .filter((pr) =>
      matchesRepoScope(pr.url, args.remoteRepo, args.repoFullName, args.knownInstances)
    )
    .map((pr) => ({
      url: pr.url,
      status: pr.status,
    }));
  const observations = new Map<string, PrObservation>();
  for (const pr of [...args.observations, ...args.discovered]) {
    if (!observations.has(pr.url)) {
      observations.set(pr.url, pr);
    }
  }
  const eligible = new Map<string, PrObservation>();
  for (const pr of args.discovered) {
    // An unlinked PR stays unlinked: branch discovery never adds it back.
    if (isPullRequestUnlinked(args.meta, pr.url)) continue;
    // The fork-sync guard applies to NEW associations only: an already
    // associated PR keeps refreshing (and retrying webhook linkage) exactly
    // as before, whatever its repository or state.
    if (!associatedUrls.has(pr.url) && isForkSyncNoise(pr, args.knownInstances)) continue;
    if (
      (associatedUrls.has(pr.url) &&
        (args.confirmedAssociationUrls ?? associatedUrls).has(pr.url)) ||
      eligible.has(pr.url)
    ) {
      continue;
    }
    eligible.set(pr.url, pr);
    if (!associatedUrls.has(pr.url)) candidates.push({ url: pr.url, status: pr.status });
  }
  if (eligible.size === 0) {
    return null;
  }
  const currentUrl = selectCurrentPullRequestUrl({
    associated: candidates,
    observations,
    runtimeBranch: args.runtimeBranch,
    knownInstances: args.knownInstances,
  });
  const winner = currentUrl === null ? undefined : eligible.get(currentUrl);
  if (!winner) {
    return null;
  }
  return { url: winner.url, prNumber: winner.number, status: winner.status };
}

export type PrMetaWritePlan = {
  lifecycle: NonNullable<ReturnType<typeof planPullRequestLifecycle>>[];
  /** New pullRequests array, or null when unchanged. */
  pullRequests: SessionPullRequestMeta[] | null;
  /** New pullRequestState record, or null when unchanged. */
  pullRequestState: Record<string, SessionPullRequestStateMeta> | null;
  /** URLs whose stored status differed from the observation (webhook-gap corrections). */
  changedStatusUrls: string[];
  /** URLs whose state record was written (new or s/m changed, or legacy r dropped). */
  changedStateUrls: string[];
  /** URLs whose state record was deleted (terminal PR, or no signals left). */
  removedStateUrls: string[];
  /** State entries pruned because the URL is no longer an associated PR. */
  prunedStateUrls: string[];
};

export function planPullRequestMetaWrite(args: {
  meta: (SessionPullRequestSource & Pick<SessionMeta, 'pullRequestState'>) | undefined;
  repoFullName?: string;
  remoteRepo?: RemoteRepoRef;
  knownInstances?: readonly GitHostInstanceDescriptor[];
  /** This round's observations; applied only to already-associated URLs. */
  observations: readonly PrObservation[];
  /**
   * Authenticated observations eligible for publication: exact-branch
   * discoveries and provider-confirmed explicit links.
   */
  newlyAssociated?: readonly PrObservation[];
  runtimeBranch: string | null;
  /** Epoch seconds — stamped as `t` only when a state signal actually changed. */
  nowSec: number;
}): PrMetaWritePlan | null {
  const { meta, nowSec } = args;
  const originalPrs = meta?.pullRequests ?? [];
  const currentState = meta?.pullRequestState ?? {};

  // 1. Normalize (strip legacy fields, dedupe by URL) and apply observed
  //    lifecycle to associated entries.
  const changedStatusUrls: string[] = [];
  const observationByUrl = new Map<string, PrObservation>();
  for (const observation of [...args.observations, ...(args.newlyAssociated ?? [])]) {
    const stored = readPullRequestLifecycle(meta, observation.url);
    // An older provider result cannot undo a webhook received while the query ran.
    if (
      stored &&
      !planPullRequestLifecycle(observation, meta) &&
      (stored.u !== Date.parse(observation.updatedAt) || stored.s !== observation.status)
    )
      continue;
    const earlier = observationByUrl.get(observation.url);
    if (earlier && Date.parse(earlier.updatedAt) > Date.parse(observation.updatedAt)) continue;
    observationByUrl.set(observation.url, observation);
  }
  const seenUrls = new Set<string>();
  const nextPrs: SessionPullRequestMeta[] = [];
  for (const pr of resolveSessionPullRequests(meta)) {
    if (seenUrls.has(pr.url)) {
      continue;
    }
    seenUrls.add(pr.url);
    const observation = observationByUrl.get(pr.url);
    const status = observation?.status ?? pr.status;
    if (observation && observation.status !== pr.status) {
      changedStatusUrls.push(pr.url);
    }
    nextPrs.push({ url: pr.url, status });
  }

  // 2. Append authenticated discoveries; webhook association may still be pending.
  const appendedUrls: string[] = [];
  for (const pr of args.newlyAssociated ?? []) {
    if (seenUrls.has(pr.url)) {
      continue;
    }
    seenUrls.add(pr.url);
    appendedUrls.push(pr.url);
    nextPrs.push({
      url: pr.url,
      status:
        observationByUrl.get(pr.url)?.status ??
        readPullRequestLifecycle(meta, pr.url)?.s ??
        pr.status,
    });
    changedStatusUrls.push(pr.url);
  }

  // 3. Move the selected current PR to the last position (stable otherwise).
  const hasScope = Boolean(args.remoteRepo || args.repoFullName);
  const inScope = (url: string) =>
    matchesRepoScope(url, args.remoteRepo, args.repoFullName, args.knownInstances);
  const scopedPrs = nextPrs.filter((pr) => inScope(pr.url));
  const appendedInScope = appendedUrls.filter(inScope);
  const previousCurrent = scopedPrs.at(-1);
  const newlyLinked = appendedInScope.filter((url) => isPullRequestExplicitlyLinked(meta, url));
  const currentUrl =
    newlyLinked.at(-1) ??
    (appendedInScope.length === 0 &&
    previousCurrent &&
    !isTerminal(previousCurrent.status) &&
    isPullRequestExplicitlyLinked(meta, previousCurrent.url)
      ? previousCurrent.url
      : selectCurrentPullRequestUrl({
          associated: scopedPrs,
          observations: observationByUrl,
          runtimeBranch: args.runtimeBranch,
          knownInstances: args.knownInstances,
        }));
  if (currentUrl !== null) {
    const index = nextPrs.findIndex((pr) => pr.url === currentUrl);
    const lastIndex = hasScope
      ? nextPrs.reduce((last, pr, position) => (inScope(pr.url) ? position : last), -1)
      : nextPrs.length - 1;
    if (index >= 0 && index !== lastIndex) {
      const [current] = nextPrs.splice(index, 1);
      if (current) nextPrs.splice(lastIndex, 0, current);
    }
  }

  const pullRequests = pullRequestsChanged(originalPrs, nextPrs) ? nextPrs : null;

  // 4. Live state per associated URL: `s`/`m` on change, delete on
  //    terminal/no-signal, prune non-associated, drop legacy `r`.
  let pullRequestState: Record<string, SessionPullRequestStateMeta> | null = null;
  const changedStateUrls: string[] = [];
  const removedStateUrls: string[] = [];
  const nextState: Record<string, SessionPullRequestStateMeta> = { ...currentState };
  const associatedUrls = new Set(nextPrs.map((pr) => pr.url));
  for (const [url, observation] of observationByUrl) {
    if (!associatedUrls.has(url)) {
      continue;
    }
    const existing = nextState[url];
    const desired = isTerminal(observation.status)
      ? null
      : buildStateEntry(observation, existing, nowSec);
    if (desired === null) {
      if (existing) {
        delete nextState[url];
        pullRequestState = nextState;
        removedStateUrls.push(url);
      }
      continue;
    }
    if (
      existing?.s !== desired.s ||
      existing?.m !== desired.m ||
      existing?.r !== undefined // legacy readiness: always dropped on touch
    ) {
      nextState[url] = desired;
      pullRequestState = nextState;
      changedStateUrls.push(url);
    }
  }

  const prunedStateUrls: string[] = [];
  for (const url of Object.keys(nextState)) {
    if (!associatedUrls.has(url)) {
      delete nextState[url];
      pullRequestState = nextState;
      prunedStateUrls.push(url);
    }
  }

  const lifecycle = [...observationByUrl.values()].flatMap((observation) => {
    if (!associatedUrls.has(observation.url)) return [];
    const write = planPullRequestLifecycle(observation, meta);
    return write ? [write] : [];
  });
  if (!pullRequests && !pullRequestState && lifecycle.length === 0) {
    return null;
  }
  return {
    lifecycle,
    pullRequests,
    pullRequestState,
    changedStatusUrls,
    changedStateUrls,
    removedStateUrls,
    prunedStateUrls,
  };
}

/**
 * Local effect of an unlink: drop unlinked URLs from the association list and
 * their live state, without any provider query. Null when nothing is unlinked.
 */
export function planUnlinkedRemoval(
  meta: (SessionPullRequestSource & Pick<SessionMeta, 'pullRequestState'>) | undefined
): Pick<PrMetaWritePlan, 'pullRequests' | 'pullRequestState'> | null {
  const original = meta?.pullRequests ?? [];
  const removed = original.filter((pr) => isPullRequestUnlinked(meta, pr.url));
  if (removed.length === 0) return null;
  const pullRequests = resolveSessionPullRequests(meta).map((pr) => ({
    url: pr.url,
    status: pr.status,
  }));
  const state = meta?.pullRequestState ?? {};
  const removedUrls = new Set(removed.map((pr) => pr.url));
  const pullRequestState = Object.keys(state).some((url) => removedUrls.has(url))
    ? Object.fromEntries(Object.entries(state).filter(([url]) => !removedUrls.has(url)))
    : null;
  return { pullRequests, pullRequestState };
}

/**
 * Array change predicate. Stripping legacy detail fields counts as a change
 * exactly once (the ordering bootstrap write); afterwards identical polls
 * compare equal and produce no write.
 */
function pullRequestsChanged(
  original: readonly SessionPullRequestMeta[],
  next: readonly SessionPullRequestMeta[]
): boolean {
  if (original.length !== next.length) {
    return true;
  }
  for (let i = 0; i < original.length; i += 1) {
    const before = original[i];
    const after = next[i];
    if (!before || !after || before.url !== after.url || before.status !== after.status) {
      return true;
    }
    // Legacy fields (number/repository/branch/headCommitSha/reportedAt) are
    // stripped on rewrite; their presence means the normalized array differs.
    if (Object.keys(before).length !== 2) {
      return true;
    }
  }
  return false;
}

/**
 * Desired state record for a non-terminal PR, preserving `t` when no signal
 * changed (so `t` always marks the last real state change, not the last
 * poll). Returns null when all signals are absent. Never emits legacy `r`.
 */
function buildStateEntry(
  observation: Pick<PrObservation, 'ciState' | 'mergeState' | 'queuedForMerge'>,
  existing: SessionPullRequestStateMeta | undefined,
  nowSec: number
): SessionPullRequestStateMeta | null {
  const { ciState } = observation;
  const mergeState = observation.queuedForMerge ? 'q' : observation.mergeState;
  if (ciState === null && mergeState === null) {
    return null;
  }
  const changed =
    existing?.s !== (ciState ?? undefined) || existing?.m !== (mergeState ?? undefined);
  const entry: SessionPullRequestStateMeta = {
    t: changed ? nowSec : (existing?.t ?? nowSec),
  };
  if (ciState !== null) {
    entry.s = ciState;
  }
  if (mergeState !== null) {
    entry.m = mergeState;
  }
  return entry;
}
