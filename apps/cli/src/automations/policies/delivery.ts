import { Clock, Effect, Semaphore } from 'effect';
import {
  buildAutoDeliveryOriginPrompt,
  buildCreatePrBasePrompt,
  buildFixCiRequest,
  buildMarkReadyPrRequest,
  buildMergePrRequest,
  buildPrBranchUpkeepPrompt,
  buildResolveConflictsRequest,
  getSessionRoomId,
  isLoroRepoDocDeleted,
  resolveProjectRemoteRepo,
  resolveSessionPullRequests,
  withPrBranchUpkeep,
  withProjectGroupPrScope,
  withProjectGroupTargetPrScope,
  withQuickActionOrigin,
  type MachineId,
  type PrPromptProvider,
  type PrStatus,
  type SessionAutoDelivery,
  type SessionAutoDeliveryStallReason,
  type SessionAutoDeliveryStatus,
  type SessionId,
  type SessionMeta,
  type SessionPullRequestCiState,
  type SessionPullRequestMergeState,
} from '@lody/shared';
import {
  autoDeliverMergeMethodSchema,
  autoDeliverOptionsSchema,
  type AutoDeliverMergeMethod,
  type AutoDeliverOptions,
  type AutomationEvent,
  type AutomationReceipt,
  type ConditionObservation,
} from '@lody/shared/automations';
import { z } from 'zod';
import type { LoroDocumentManager } from '@/lib/loro/doc';
import type { Logger } from '@/utils/logger';
import { automationIdentity, type AutomationLedger } from '../storage/ledger';
import { CANCELLABLE_DELIVERY_STATES, SESSION_BUSY_BLOCK_REASONS } from '../storage/schema';
import {
  inferPullRequestProvider,
  mapGitHubCiState,
  mapGitHubMergeState,
  pullRequestCheckpointId,
  type PrMergeQueueFailure,
  type PullRequestCheckOutcome,
  type PullRequestCheckStatus,
  type PullRequestMergeability,
} from '../sources/pull-requests';
import { configureSessionPolicies, sessionPolicySettings } from './session';

/**
 * Auto delivery: after the user turns it on, the Host requests the next step for
 * the Session's pull/merge requests (create, fix CI, resolve conflicts, merge)
 * from provider-neutral observations. Each request is delivered through the
 * ordinary automation receipt and Session admission.
 */
export const DELIVERY_EVENT_TYPE = 'session.delivery.step';
export const DELIVERY_EVENT_SOURCE = 'lody/auto-delivery';
/** Each repair kind is requested at most this many times per PR per enablement. */
export const DELIVERY_ATTEMPT_LIMIT = 3;
/** How long after a settled Create PR request a missing PR stops delivery. */
export const DELIVERY_PR_CREATION_GRACE_MS = 10 * 60_000;
export const DELIVERY_CI_REPORT_GRACE_MS = 60_000;
/** How long a transient or unconfirmed receipt block stays quiet before surfacing as stalled. */
export const DELIVERY_TRANSIENT_BLOCK_GRACE_MS = 60_000;

export type DeliveryPrAttempts = {
  fixHeads: string[];
  conflictHeads: string[];
  mergeHeads: string[];
  /** Stored only inside `prAttempts[url]`; never mirrored onto legacy top-level fields. */
  readyRequested?: boolean;
  unreportedCi?: { head: string; since: number };
};

export type PullRequestSnapshot = {
  provider: PrPromptProvider;
  url: string;
  repoFullName?: string;
  number?: number;
  status: PrStatus;
  headSha?: string;
  headChecks?: PullRequestCheckStatus;
  mergeability: PullRequestMergeability;
  observedAt: number;
} & PullRequestCheckOutcome;

export type PullRequestWithHead = PullRequestSnapshot & { headSha: string };

export type DeliveryStepDecision =
  | { step: 'create_pr' }
  | { step: 'mark_ready'; pr: PullRequestSnapshot }
  | {
      step: 'fix_ci';
      attempt: number;
      attemptKey?: string;
      pr: PullRequestWithHead & { checks: 'failed' };
    }
  | { step: 'resolve_conflicts'; attempt: number; pr: PullRequestWithHead }
  | { step: 'merge'; pr: PullRequestWithHead };

export type DeliveryStep = DeliveryStepDecision['step'];

const LEGACY_WORKSPACE_UNPUSHED_GUARD_REASON = 'guard:delivery_workspace_unpushed';

type DeliveryLastStepBase = {
  eventId: string;
  blockedSince?: number;
  /** Latest legacy workspace-pending block timestamp, retained across guard retries. */
  workspacePendingAt?: number;
};

export type DeliveryLastStep = DeliveryLastStepBase &
  (
    | { step: 'create_pr' }
    | { step: 'mark_ready'; prUrl: string }
    | {
        step: 'fix_ci' | 'resolve_conflicts';
        prUrl: string;
        headSha: string;
        attempt: number;
        attemptKey?: string;
      }
    | { step: 'merge'; prUrl: string; headSha: string; mergeMethod?: AutoDeliverMergeMethod }
  );

/** Durable progress of one enablement. A new enablement starts a new epoch. */
export type DeliveryProgress = {
  epoch: number;
  /** Incremented only when a user retune withdraws a disallowed step so a later reissue gets a fresh event id. */
  retuneSeq?: number;
  prUrl?: string;
  prUrls?: string[];
  prAttempts?: Record<string, DeliveryPrAttempts>;
  createRequested?: boolean;
  fixHeads: string[];
  conflictHeads: string[];
  mergeHeads: string[];
  unreportedCi?: { head: string; since: number };
  lastStep?: DeliveryLastStep;
};

/** What happened to the last request, from its receipt. */
export type StepOutcome =
  | { state: 'outstanding' }
  | { state: 'stopped' }
  | { state: 'blocked'; reason?: string; transient?: boolean }
  | { state: 'failed' }
  | { state: 'superseded' }
  | { state: 'settled'; at: number };

const TRANSIENT_BLOCK_REASONS: ReadonlySet<string> = new Set([
  'execution_release_unconfirmed',
  'guard:delivery_pr_unobserved',
  'adapter_unavailable',
  'permission_unconfirmed',
  'target_permission_unconfirmed',
  'target_unavailable',
  'owner_unavailable',
  'target_owner_unavailable',
]);

export type DeliveryStatus = SessionAutoDeliveryStatus;

export type DeliveryDecision = {
  status: DeliveryStatus;
  progress: DeliveryProgress;
  step?: DeliveryStepDecision;
  /** All tracked pull requests were merged: delivery has ended and the setting turns off. */
  finished?: boolean;
  observed?: PullRequestSnapshot;
};

const emptyAttempts = (): DeliveryPrAttempts => ({
  fixHeads: [],
  conflictHeads: [],
  mergeHeads: [],
});

const cloneAttempts = (
  source: Pick<DeliveryPrAttempts, 'fixHeads' | 'conflictHeads' | 'mergeHeads' | 'unreportedCi'> & {
    readyRequested?: boolean;
  }
): DeliveryPrAttempts => ({
  fixHeads: [...source.fixHeads],
  conflictHeads: [...source.conflictHeads],
  mergeHeads: [...source.mergeHeads],
  ...(source.readyRequested ? { readyRequested: true } : {}),
  ...(source.unreportedCi ? { unreportedCi: { ...source.unreportedCi } } : {}),
});

function readPrAttempts(progress: DeliveryProgress, url: string): DeliveryPrAttempts {
  const existing = progress.prAttempts?.[url];
  if (existing) return cloneAttempts(existing);
  if (progress.prUrl === url) return cloneAttempts(progress);
  return emptyAttempts();
}

/** Mirrors legacy pre-multi-PR attempt fields onto top-level progress; new per-PR fields stay in `prAttempts[url]`. */
function writePrAttempts(
  progress: DeliveryProgress,
  url: string,
  attempts: DeliveryPrAttempts
): void {
  progress.prAttempts = { ...(progress.prAttempts ?? {}), [url]: attempts };
  progress.fixHeads = [...attempts.fixHeads];
  progress.conflictHeads = [...attempts.conflictHeads];
  progress.mergeHeads = [...attempts.mergeHeads];
  progress.unreportedCi = attempts.unreportedCi;
}

function stepStatusPayload(
  step: DeliveryLastStep | DeliveryStepDecision
): { state: 'pr' | 'merge' } | { state: 'fix' | 'conflict'; attempt?: number } {
  switch (step.step) {
    case 'create_pr':
    case 'mark_ready':
      return { state: 'pr' };
    case 'merge':
      return { state: 'merge' };
    case 'fix_ci':
      return { state: 'fix', ...(step.attempt ? { attempt: step.attempt } : {}) };
    case 'resolve_conflicts':
      return { state: 'conflict', ...(step.attempt ? { attempt: step.attempt } : {}) };
  }
}

const lastStepPrUrl = (step: DeliveryLastStep | undefined): string | undefined =>
  step && step.step !== 'create_pr' ? step.prUrl : undefined;

const normalizePrUrlKey = (url: string): string => url.trim().toLowerCase();

function fixAttemptKey(head: string, mergeQueueFailure?: PrMergeQueueFailure): string {
  if (!mergeQueueFailure) return head;
  if (mergeQueueFailure.commitSha) return `mq:${head}:${mergeQueueFailure.commitSha}`;
  if (mergeQueueFailure.reason) return `mq:${head}:${mergeQueueFailure.reason}`;
  return `mq:${head}`;
}

/** Reconcile a tracked PR queue against an explicit user-selected subset (`options.prUrls`). */
function reconcileSelectedPrUrls(
  tracked: readonly string[],
  candidates: readonly string[],
  selectedUrls: readonly string[]
): string[] {
  const known = new Map<string, string>();
  for (const url of tracked) {
    const key = normalizePrUrlKey(url);
    if (key && !known.has(key)) known.set(key, url);
  }
  for (const url of candidates) {
    const key = normalizePrUrlKey(url);
    if (key && !known.has(key)) known.set(key, url);
  }
  const next: string[] = [];
  const seen = new Set<string>();
  for (const selected of selectedUrls) {
    const key = normalizePrUrlKey(selected);
    const match = known.get(key);
    if (match && !seen.has(key)) {
      seen.add(key);
      next.push(match);
    }
  }
  return next;
}

/** Whether a pending or last delivery step is still permitted by the current Auto delivery options. */
export function isDeliveryStepAllowedByOptions(
  step: DeliveryLastStep,
  options: AutoDeliverOptions
):
  | { allowed: true }
  | { allowed: false; reason: 'delivery_option_disabled' | 'delivery_pr_changed' } {
  if (step.step !== 'create_pr' && options.prUrls?.length) {
    const wanted = new Set(options.prUrls.map(normalizePrUrlKey));
    if (!wanted.has(normalizePrUrlKey(step.prUrl))) {
      return { allowed: false, reason: 'delivery_pr_changed' };
    }
  }
  switch (step.step) {
    case 'create_pr':
    case 'mark_ready':
      return { allowed: true };
    case 'fix_ci':
      return options.fixCi
        ? { allowed: true }
        : { allowed: false, reason: 'delivery_option_disabled' };
    case 'resolve_conflicts':
      return options.resolveConflicts
        ? { allowed: true }
        : { allowed: false, reason: 'delivery_option_disabled' };
    case 'merge':
      if (!options.merge) return { allowed: false, reason: 'delivery_option_disabled' };
      if (step.mergeMethod !== undefined && (options.mergeMethod ?? 'auto') !== step.mergeMethod) {
        return { allowed: false, reason: 'delivery_option_disabled' };
      }
      return { allowed: true };
  }
}

/** Pure decision from durable progress and the latest provider-neutral observations. */
export function decideDelivery(input: {
  options: AutoDeliverOptions;
  progress: DeliveryProgress;
  candidates: readonly string[];
  pr?: PullRequestSnapshot;
  prs?: Readonly<Record<string, PullRequestSnapshot>>;
  lastStep?: StepOutcome;
  now: number;
}): DeliveryDecision {
  const { options, now } = input;
  const progress: DeliveryProgress = {
    ...input.progress,
    ...(input.progress.prUrls ? { prUrls: [...input.progress.prUrls] } : {}),
    ...(input.progress.prAttempts ? { prAttempts: { ...input.progress.prAttempts } } : {}),
  };
  const lookupPr = (url: string | undefined): PullRequestSnapshot | undefined => {
    if (!url) return undefined;
    if (input.prs?.[url]) return input.prs[url];
    if (input.pr && input.pr.url === url) return input.pr;
    return undefined;
  };
  const prRef = (url: string | undefined) => {
    if (!url) return {};
    const total = progress.prUrls?.length ?? 0;
    if (total <= 1) return { prUrl: url };
    const index = progress.prUrls!.indexOf(url);
    return index >= 0
      ? { prUrl: url, prIndex: index + 1, prTotal: total }
      : { prUrl: url, prTotal: total };
  };
  const emit = (
    url: string | undefined,
    status:
      | { state: 'pr' | 'ci' | 'merge' | 'ready' | 'merged' }
      | { state: 'fix' | 'conflict'; attempt?: number }
      | { state: 'stalled'; reason: Exclude<SessionAutoDeliveryStallReason, 'request_blocked'> }
      | { state: 'stalled'; reason: 'request_blocked'; blockReason?: string }
  ): DeliveryDecision => ({
    status: { ...prRef(url), ...status },
    progress,
  });
  const emitStep = (url: string | undefined, step: DeliveryStepDecision): DeliveryDecision => ({
    ...emit(url, stepStatusPayload(step)),
    step,
  });

  const last = progress.lastStep;
  const lastUrl = lastStepPrUrl(last) ?? progress.prUrl;
  const lastPr = lookupPr(lastUrl);
  if (last && input.lastStep?.state === 'outstanding') {
    const nextLast: DeliveryLastStep = { ...last };
    if (nextLast.blockedSince !== undefined) delete nextLast.blockedSince;
    progress.lastStep = nextLast;
    return emit(lastUrl, stepStatusPayload(nextLast));
  }
  if (input.lastStep?.state === 'stopped')
    return emit(lastUrl, { state: 'stalled', reason: 'stopped' });
  if (input.lastStep?.state === 'blocked') {
    if (last && input.lastStep.reason === LEGACY_WORKSPACE_UNPUSHED_GUARD_REASON) {
      if (
        last.step === 'merge' &&
        last.workspacePendingAt !== undefined &&
        (!lastPr || lastPr.observedAt <= last.workspacePendingAt)
      ) {
        return emit(lastUrl, { state: 'ci' });
      }
      return emit(lastUrl, stepStatusPayload(last));
    }
    if (last && input.lastStep.reason === 'guard:delivery_ci_pending') {
      return emit(lastUrl, { state: 'ci' });
    }
    if (input.lastStep.transient && last) {
      const since = last.blockedSince ?? now;
      if (last.blockedSince === undefined) progress.lastStep = { ...last, blockedSince: since };
      if (now - since < DELIVERY_TRANSIENT_BLOCK_GRACE_MS)
        return emit(lastUrl, stepStatusPayload(last));
    }
    return emit(lastUrl, {
      state: 'stalled',
      reason: 'request_blocked',
      ...(input.lastStep.reason ? { blockReason: input.lastStep.reason } : {}),
    });
  }
  if (input.lastStep?.state === 'failed')
    return emit(lastUrl, { state: 'stalled', reason: 'request_failed' });
  if (last && last.step === 'merge' && input.lastStep?.state === 'superseded') {
    const attempts = readPrAttempts(progress, last.prUrl);
    attempts.mergeHeads = attempts.mergeHeads.filter((sha) => sha !== last.headSha);
    writePrAttempts(progress, last.prUrl, attempts);
    delete progress.lastStep;
    progress.retuneSeq = (progress.retuneSeq ?? 0) + 1;
  }
  const settledAt = input.lastStep?.state === 'settled' ? input.lastStep.at : undefined;

  if (!progress.prUrls?.length) {
    if (progress.prUrl) {
      progress.prUrls = [progress.prUrl];
    } else if (input.candidates.length > 0) {
      progress.prUrls = [...input.candidates];
      progress.prUrl = input.candidates[0];
    } else if (!progress.createRequested) {
      progress.createRequested = true;
      return emitStep(undefined, { step: 'create_pr' });
    } else if (settledAt !== undefined && now - settledAt > DELIVERY_PR_CREATION_GRACE_MS) {
      return emit(undefined, { state: 'stalled', reason: 'pr_not_created' });
    } else {
      return emit(undefined, { state: 'pr' });
    }
  }

  if (progress.prUrls?.length && options.prUrls?.length) {
    const reconciled = reconcileSelectedPrUrls(progress.prUrls, input.candidates, options.prUrls);
    if (reconciled.length > 0) {
      progress.prUrls = reconciled;
      if (!progress.prUrl || !reconciled.includes(progress.prUrl)) {
        progress.prUrl = reconciled[0];
      }
    }
  }

  const queue = progress.prUrls ?? (progress.prUrl ? [progress.prUrl] : []);
  let activeUrl = progress.prUrl && queue.includes(progress.prUrl) ? progress.prUrl : queue[0];
  let pr = lookupPr(activeUrl);

  if (pr?.status === 'merged') {
    const nextUrl = queue.find((url) => lookupPr(url)?.status !== 'merged');
    if (!nextUrl) {
      return { ...emit(activeUrl, { state: 'merged' }), finished: true };
    }
    activeUrl = nextUrl;
    progress.prUrl = nextUrl;
    pr = lookupPr(activeUrl);
  } else if (activeUrl) {
    progress.prUrl = activeUrl;
  }

  const stalled = (reason: Exclude<SessionAutoDeliveryStallReason, 'request_blocked'>) =>
    emit(activeUrl, { state: 'stalled', reason });

  if (!activeUrl || !pr || pr.url !== activeUrl) return emit(activeUrl, { state: 'ci' });
  if (pr.status === 'merged') return { ...emit(activeUrl, { state: 'merged' }), finished: true };
  if (pr.status === 'closed') return stalled('pr_closed');
  if (pr.mergeability === 'queued' && pr.checks !== 'failed') {
    return emit(activeUrl, { state: 'merge' });
  }
  const lastStepForActive = !lastStepPrUrl(last) || lastStepPrUrl(last) === activeUrl;
  if (lastStepForActive && settledAt !== undefined && pr.observedAt <= settledAt)
    return emit(activeUrl, { state: pr.status === 'draft' ? 'pr' : 'ci' });
  const attempts = readPrAttempts(progress, activeUrl);
  if (pr.status === 'draft') {
    if (attempts.readyRequested) return stalled('pr_draft');
    attempts.readyRequested = true;
    writePrAttempts(progress, activeUrl, attempts);
    return emitStep(activeUrl, { step: 'mark_ready', pr });
  }
  if (!pr.headSha) return emit(activeUrl, { state: 'ci' });
  const prWithHead: PullRequestWithHead = { ...pr, headSha: pr.headSha };
  const head = prWithHead.headSha;
  const effectivePr = resolveEffectivePullRequest(prWithHead, attempts) as PullRequestWithHead;

  const requestRepair = (
    repair:
      | {
          step: 'fix_ci';
          headsKey: 'fixHeads';
          enabled: boolean;
          disabledReason: 'ci_failed';
          limitReason: 'ci_limit';
          pr: PullRequestWithHead & { checks: 'failed' };
        }
      | {
          step: 'resolve_conflicts';
          headsKey: 'conflictHeads';
          enabled: boolean;
          disabledReason: 'conflicts';
          limitReason: 'conflict_limit';
          pr: PullRequestWithHead;
        }
  ): DeliveryDecision => {
    if (!repair.enabled) return stalled(repair.disabledReason);
    const attemptKey =
      repair.step === 'fix_ci' ? fixAttemptKey(head, repair.pr.mergeQueueFailure) : head;
    if (attempts[repair.headsKey].includes(attemptKey)) return stalled('no_new_commit');
    if (attempts[repair.headsKey].length >= DELIVERY_ATTEMPT_LIMIT)
      return stalled(repair.limitReason);
    attempts[repair.headsKey] = [...attempts[repair.headsKey], attemptKey];
    writePrAttempts(progress, activeUrl, attempts);
    const attempt = attempts[repair.headsKey].length;
    return emitStep(
      activeUrl,
      repair.step === 'fix_ci'
        ? {
            step: 'fix_ci',
            attempt,
            ...(attemptKey !== head ? { attemptKey } : {}),
            pr: repair.pr,
          }
        : { step: 'resolve_conflicts', attempt, pr: repair.pr }
    );
  };

  if (effectivePr.mergeability === 'conflicts') {
    return requestRepair({
      step: 'resolve_conflicts',
      headsKey: 'conflictHeads',
      enabled: options.resolveConflicts,
      disabledReason: 'conflicts',
      limitReason: 'conflict_limit',
      pr: effectivePr,
    });
  }
  if (effectivePr.checks === 'failed') {
    return requestRepair({
      step: 'fix_ci',
      headsKey: 'fixHeads',
      enabled: options.fixCi,
      disabledReason: 'ci_failed',
      limitReason: 'ci_limit',
      pr: effectivePr,
    });
  }
  if (effectivePr.mergeability === 'queued') {
    return emit(activeUrl, { state: 'merge' });
  }
  if (effectivePr.checks === 'none') {
    if (attempts.unreportedCi?.head !== head)
      attempts.unreportedCi = { head, since: effectivePr.observedAt };
    writePrAttempts(progress, activeUrl, attempts);
    if (effectivePr.observedAt - attempts.unreportedCi.since < DELIVERY_CI_REPORT_GRACE_MS)
      return emit(activeUrl, { state: 'ci' });
  }
  if (effectivePr.checks === 'pending' || effectivePr.mergeability === 'unknown')
    return emit(activeUrl, { state: 'ci' });
  if (effectivePr.mergeability === 'blocked') return stalled('merge_blocked');
  if (effectivePr.mergeability === 'behind') return stalled('merge_behind');
  if (!options.merge) return emit(activeUrl, { state: 'ready' });
  if (attempts.mergeHeads.includes(head)) return stalled('merge_failed');
  attempts.mergeHeads = [...attempts.mergeHeads, head];
  writePrAttempts(progress, activeUrl, attempts);
  return emitStep(activeUrl, { step: 'merge', pr: effectivePr });
}

export const deliveryCheckpointId = (sessionId: string) =>
  automationIdentity('auto-delivery', sessionId);

export const emptyDeliveryProgress = (epoch: number): DeliveryProgress => ({
  epoch,
  fixHeads: [],
  conflictHeads: [],
  mergeHeads: [],
});

export function readDeliveryProgress(
  ledger: AutomationLedger,
  sessionId: string
): DeliveryProgress | undefined {
  return ledger.checkpoint(deliveryCheckpointId(sessionId))?.data as DeliveryProgress | undefined;
}

function writeDeliveryProgress(
  ledger: AutomationLedger,
  sessionId: string,
  progress: DeliveryProgress,
  now: number
): void {
  ledger.observe(
    deliveryCheckpointId(sessionId),
    { revision: automationIdentity(JSON.stringify(progress)), observedAt: now, data: progress },
    []
  );
}

function latestLegacyWorkspaceBlockedAt(
  ledger: AutomationLedger,
  eventId: string,
  persisted?: number
): number | undefined {
  let latest = persisted;
  for (const receipt of ledger.eventReceipts(DELIVERY_EVENT_SOURCE, eventId)) {
    if (
      (receipt.state === 'blocked' || receipt.state === 'waiting') &&
      receipt.reason === LEGACY_WORKSPACE_UNPUSHED_GUARD_REASON &&
      (latest === undefined || receipt.updatedAt > latest)
    ) {
      latest = receipt.updatedAt;
    }
  }
  return latest;
}

function persistLegacyWorkspaceBlockedAt(
  ledger: AutomationLedger,
  sessionId: string,
  progress: DeliveryProgress,
  step: Extract<DeliveryLastStep, { step: 'merge' }>
): number | undefined {
  const workspaceBlockedAt = latestLegacyWorkspaceBlockedAt(
    ledger,
    step.eventId,
    step.workspacePendingAt
  );
  if (workspaceBlockedAt === undefined || step.workspacePendingAt === workspaceBlockedAt) {
    return workspaceBlockedAt;
  }
  const checkpoint = ledger.checkpoint(deliveryCheckpointId(sessionId));
  writeDeliveryProgress(
    ledger,
    sessionId,
    { ...progress, lastStep: { ...step, workspacePendingAt: workspaceBlockedAt } },
    Math.max(workspaceBlockedAt, checkpoint?.observedAt ?? 0)
  );
  return workspaceBlockedAt;
}

/** Ledger-only timestamp capture, safe before any metadata-dependent delivery skip. */
export function rememberLegacyWorkspaceBlockedAt(
  ledger: AutomationLedger,
  sessionId: string
): void {
  const progress = readDeliveryProgress(ledger, sessionId);
  const step = progress?.lastStep;
  if (!progress || !step || step.step !== 'merge') return;
  persistLegacyWorkspaceBlockedAt(ledger, sessionId, progress, step);
}

/** A new enablement forgets the previous one's attempts and pull request. */
export function startDeliveryEpoch(ledger: AutomationLedger, sessionId: string, now: number) {
  writeDeliveryProgress(ledger, sessionId, emptyDeliveryProgress(now), now);
}

/**
 * Reconcile in-flight Auto delivery progress after the user retunes options while
 * enabled: updates `prUrls`/`prUrl` to the newly selected PRs and clears a
 * disallowed `lastStep` (returning its event id so the caller can cancel any
 * unsent receipt outside `statusLock`).
 */
export function reconcileDeliveryProgressOnConfigure(
  ledger: AutomationLedger,
  meta: SessionMeta,
  options: AutoDeliverOptions,
  now: number
): string | undefined {
  const existing = readDeliveryProgress(ledger, meta.id);
  if (!existing) return undefined;

  const progress: DeliveryProgress = {
    ...existing,
    ...(existing.prUrls ? { prUrls: [...existing.prUrls] } : {}),
    ...(existing.prAttempts ? { prAttempts: { ...existing.prAttempts } } : {}),
  };
  const candidates = deliveryCandidates(ledger, meta, options.prUrls);
  const tracked = progress.prUrls?.length
    ? progress.prUrls
    : progress.prUrl
      ? [progress.prUrl]
      : [];

  if (tracked.length > 0) {
    if (options.prUrls?.length) {
      const reconciled = reconcileSelectedPrUrls(tracked, candidates, options.prUrls);
      if (reconciled.length > 0) {
        progress.prUrls = reconciled;
        if (!progress.prUrl || !reconciled.includes(progress.prUrl)) {
          progress.prUrl = reconciled[0];
        }
      }
    } else {
      // User re-selected all open PRs: retain tracked PRs and adopt any re-checked candidate.
      const seen = new Set(tracked.map(normalizePrUrlKey));
      const merged = [...tracked];
      for (const candidate of candidates) {
        const key = normalizePrUrlKey(candidate);
        if (!seen.has(key)) {
          seen.add(key);
          merged.push(candidate);
        }
      }
      progress.prUrls = merged;
      if (!progress.prUrl || !merged.includes(progress.prUrl)) {
        progress.prUrl = merged[0];
      }
    }
  }

  let cancelledEventId: string | undefined;
  const last = progress.lastStep;
  if (
    last &&
    !isDeliveryStepAllowedByOptions(last, options).allowed &&
    isUnsentStep(ledger, last.eventId)
  ) {
    cancelledEventId = last.eventId;
    if (last.step !== 'create_pr') {
      const attempts = readPrAttempts(progress, last.prUrl);
      if (last.step === 'mark_ready') {
        delete attempts.readyRequested;
      } else if (last.step === 'merge') {
        attempts.mergeHeads = attempts.mergeHeads.filter((sha) => sha !== last.headSha);
      } else if (last.step === 'fix_ci') {
        const key = last.attemptKey ?? last.headSha;
        attempts.fixHeads = attempts.fixHeads.filter((sha) => sha !== key);
      } else if (last.step === 'resolve_conflicts') {
        attempts.conflictHeads = attempts.conflictHeads.filter((sha) => sha !== last.headSha);
      }
      writePrAttempts(progress, last.prUrl, attempts);
    }
    delete progress.lastStep;
    progress.retuneSeq = (progress.retuneSeq ?? 0) + 1;
  }

  if (JSON.stringify(progress) !== JSON.stringify(existing)) {
    writeDeliveryProgress(ledger, meta.id, progress, now);
  }
  return cancelledEventId;
}

function resolveEffectivePullRequest(
  pr: PullRequestSnapshot,
  attempts: DeliveryPrAttempts
): PullRequestSnapshot {
  const head = pr.headSha;
  const mqSha = pr.mergeQueueFailure?.commitSha;
  if (!head || !mqSha) return pr;
  const currentKey = fixAttemptKey(head, pr.mergeQueueFailure);
  const stale = attempts.fixHeads.some(
    (entry) => entry.startsWith('mq:') && entry !== currentKey && entry.endsWith(`:${mqSha}`)
  );
  if (!stale) return pr;
  return {
    ...pr,
    checks: pr.headChecks ?? 'pending',
    mergeQueueFailure: undefined,
  };
}

function resolveSessionProjectProvider(meta: SessionMeta): PrPromptProvider | undefined {
  if (meta.projectRun?.members) {
    const providers = new Set<PrPromptProvider>();
    for (const member of Object.values(meta.projectRun.members)) {
      if (member.access === 'additional' || member.access === 'link') continue;
      if (member.remoteRepo?.provider === 'github' || member.remoteRepo?.provider === 'gitlab') {
        providers.add(member.remoteRepo.provider);
      } else if (member.src.kind === 'github' || Boolean(member.repoFullName)) {
        providers.add('github');
      }
    }
    if (providers.size === 1) return [...providers][0];
    if (providers.size > 1) return 'other';
  }
  return resolveProjectRemoteRepo(meta.project)?.provider;
}

const isCheckStatus = (value: unknown): value is PullRequestCheckStatus =>
  value === 'passed' || value === 'failed' || value === 'pending' || value === 'none';

const isMergeability = (value: unknown): value is PullRequestMergeability =>
  value === 'clean' ||
  value === 'conflicts' ||
  value === 'behind' ||
  value === 'blocked' ||
  value === 'queued' ||
  value === 'unknown';

const isPrStatus = (value: unknown): value is PrStatus =>
  value === 'open' || value === 'draft' || value === 'merged' || value === 'closed';

const isProvider = (value: unknown): value is PrPromptProvider =>
  value === 'github' || value === 'gitlab' || value === 'other';

const mergeQueueFailureSchema = z.object({
  commitSha: z.string().min(1).optional(),
  reason: z.string().min(1).optional(),
});

export function readPullRequestSnapshot(
  ledger: AutomationLedger,
  sessionId: string,
  url: string
): PullRequestSnapshot | undefined {
  const checkpoint = ledger.checkpoint(pullRequestCheckpointId(sessionId, url));
  if (!checkpoint) return undefined;
  const data = checkpoint.data;
  if (!isPrStatus(data.status)) return undefined;
  const provider = isProvider(data.provider) ? data.provider : inferPullRequestProvider(url);
  const rawChecks = isCheckStatus(data.checks)
    ? data.checks
    : mapGitHubCiState((data.ciState ?? null) as SessionPullRequestCiState | null);
  const mergeability = isMergeability(data.mergeability)
    ? data.mergeability
    : mapGitHubMergeState((data.mergeState ?? null) as SessionPullRequestMergeState | null);
  const parsedMq = mergeQueueFailureSchema.safeParse(data.mergeQueueFailure);
  const mergeQueueFailure: PrMergeQueueFailure | undefined = parsedMq.success
    ? {
        ...(parsedMq.data.commitSha ? { commitSha: parsedMq.data.commitSha } : {}),
        ...(parsedMq.data.reason ? { reason: parsedMq.data.reason } : {}),
      }
    : undefined;
  const headChecks =
    mergeQueueFailure && isCheckStatus(data.headChecks) ? data.headChecks : undefined;
  const checkOutcome: PullRequestCheckOutcome = mergeQueueFailure
    ? { checks: 'failed', mergeQueueFailure }
    : { checks: rawChecks };
  return {
    provider,
    url,
    ...(typeof data.repoFullName === 'string' ? { repoFullName: data.repoFullName } : {}),
    ...(typeof data.prNumber === 'number' ? { number: data.prNumber } : {}),
    status: data.status,
    ...(typeof data.headSha === 'string' ? { headSha: data.headSha } : {}),
    ...(headChecks ? { headChecks } : {}),
    ...checkOutcome,
    mergeability,
    observedAt: checkpoint.observedAt,
  };
}

function stepOutcome(ledger: AutomationLedger, eventId: string): StepOutcome {
  const receipts = ledger.eventReceipts(DELIVERY_EVENT_SOURCE, eventId);
  if (!receipts.length)
    return ledger.hasEventDelivery(DELIVERY_EVENT_SOURCE, eventId)
      ? { state: 'outstanding' }
      : { state: 'failed' };
  const receipt = receipts.reduce((latest, item) =>
    item.updatedAt > latest.updatedAt ? item : latest
  );
  return receiptOutcome(receipt);
}

/**
 * True only when a step has not yet started executing and has not already reached a
 * terminal or permanent-block state. Failed/cancelled steps stay stopped until the
 * user turns Auto delivery on again.
 */
function isUnsentStep(ledger: AutomationLedger, eventId: string): boolean {
  const receipts = ledger.eventReceipts(DELIVERY_EVENT_SOURCE, eventId);
  if (receipts.length === 0) {
    return ledger.hasEventDelivery(DELIVERY_EVENT_SOURCE, eventId);
  }
  const outcome = stepOutcome(ledger, eventId);
  const resumableBlock =
    outcome.state === 'blocked' &&
    (outcome.transient === true ||
      outcome.reason === LEGACY_WORKSPACE_UNPUSHED_GUARD_REASON ||
      outcome.reason === 'guard:delivery_ci_pending');
  if (outcome.state !== 'outstanding' && !resumableBlock) {
    return false;
  }
  return receipts.every((receipt) => CANCELLABLE_DELIVERY_STATES.has(receipt.state));
}

const receiptOutcome = (receipt: AutomationReceipt): StepOutcome => {
  switch (receipt.state) {
    case 'settled':
      return { state: 'settled', at: receipt.updatedAt };
    case 'superseded':
      return { state: 'superseded' };
    case 'failed':
      return { state: 'failed' };
    case 'cancelled':
      return { state: 'stopped' };
    case 'blocked':
      if (receipt.reason === 'target_stopped') return { state: 'stopped' };
      if (receipt.reason && SESSION_BUSY_BLOCK_REASONS.has(receipt.reason))
        return { state: 'outstanding' };
      return {
        state: 'blocked',
        ...(receipt.reason ? { reason: receipt.reason } : {}),
        ...(receipt.reason && TRANSIENT_BLOCK_REASONS.has(receipt.reason)
          ? { transient: true }
          : {}),
      };
    default:
      return { state: 'outstanding' };
  }
};

const unfinished = (status: string | undefined) =>
  status === undefined || status === 'open' || status === 'draft';

function deliveryCandidates(
  ledger: AutomationLedger,
  meta: SessionMeta,
  selectedUrls?: readonly string[]
): string[] {
  const seen = new Set<string>();
  const allUnfinished: string[] = [];
  for (const pr of resolveSessionPullRequests(meta)) {
    const key = pr.url.trim().toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    if (
      unfinished(pr.status) &&
      unfinished(readPullRequestSnapshot(ledger, meta.id, pr.url)?.status)
    ) {
      allUnfinished.push(pr.url);
    }
  }
  if (!selectedUrls?.length) return allUnfinished;
  const available = new Map(allUnfinished.map((url) => [url.trim().toLowerCase(), url]));
  const filtered: string[] = [];
  for (const selected of selectedUrls) {
    const match = available.get(selected.trim().toLowerCase());
    if (match && !filtered.includes(match)) filtered.push(match);
  }
  return filtered;
}

/**
 * One pass for an enabled Session: decide, publish the next request's event, then
 * record progress. Publication comes first; its deterministic event id makes a
 * repeat after a crash a no-op instead of a second request.
 */
export function advanceDelivery(input: {
  ledger: AutomationLedger;
  meta: SessionMeta;
  options: AutoDeliverOptions;
  now: number;
}): DeliveryDecision {
  const { ledger, meta, options, now } = input;
  const progress = readDeliveryProgress(ledger, meta.id) ?? emptyDeliveryProgress(now);
  const candidates = deliveryCandidates(ledger, meta, options.prUrls);
  const urlsToRead = new Set<string>([
    ...(progress.prUrls ?? []),
    ...(progress.prUrl ? [progress.prUrl] : []),
    ...candidates,
  ]);
  const prs: Record<string, PullRequestSnapshot> = {};
  for (const url of urlsToRead) {
    const snapshot = readPullRequestSnapshot(ledger, meta.id, url);
    if (snapshot) prs[url] = snapshot;
  }
  const decision = decideDelivery({
    options,
    progress,
    candidates,
    prs,
    ...(progress.lastStep ? { lastStep: stepOutcome(ledger, progress.lastStep.eventId) } : {}),
    now,
  });
  const activeUrl = decision.progress.prUrl;
  const observed = activeUrl ? prs[activeUrl] : undefined;
  if (decision.step) {
    const { lastStep, event } = buildDeliveryStepEvent({
      workspaceId: ledger.workspaceId,
      meta,
      epoch: decision.progress.epoch,
      retuneSeq: decision.progress.retuneSeq,
      stepDecision: decision.step,
      options,
      now,
    });
    decision.progress.lastStep = lastStep;
    ledger.publish(event);
  }
  if (
    JSON.stringify(decision.progress) !== JSON.stringify(progress) ||
    !readDeliveryProgress(ledger, meta.id)
  )
    writeDeliveryProgress(ledger, meta.id, decision.progress, now);
  if (decision.progress.lastStep) {
    const stepEventId = decision.progress.lastStep.eventId;
    for (const receipt of ledger.eventReceipts(DELIVERY_EVENT_SOURCE, stepEventId)) {
      const legacyWorkspaceBlock =
        (receipt.state === 'blocked' || receipt.state === 'waiting') &&
        receipt.reason === LEGACY_WORKSPACE_UNPUSHED_GUARD_REASON;
      const resumableGuard =
        receipt.state === 'blocked' &&
        (receipt.reason === LEGACY_WORKSPACE_UNPUSHED_GUARD_REASON ||
          receipt.reason === 'guard:delivery_ci_pending');
      if (!legacyWorkspaceBlock && !resumableGuard) continue;
      // Persist the legacy block timestamp even when the receipt is already due, before
      // authorization can replace its reason without evaluating the delivery guard.
      const current = deliveryStepCurrent(ledger, meta.id, stepEventId);
      if (resumableGuard && (receipt.retryAt ?? 0) > now && current.value !== 'unknown') {
        ledger.update(receipt.id, 'blocked', { retryAt: now }, now);
      }
    }
  }
  return observed ? { ...decision, observed } : decision;
}

function buildDeliveryStepEvent({
  workspaceId,
  meta,
  epoch,
  retuneSeq,
  stepDecision,
  options,
  now,
}: {
  workspaceId: string;
  meta: SessionMeta;
  epoch: number;
  retuneSeq?: number;
  stepDecision: DeliveryStepDecision;
  options: AutoDeliverOptions;
  now: number;
}): { lastStep: DeliveryLastStep; event: AutomationEvent } {
  const sessionId = meta.id;
  const pr = stepDecision.step === 'create_pr' ? undefined : stepDecision.pr;
  const attempt =
    stepDecision.step === 'fix_ci' || stepDecision.step === 'resolve_conflicts'
      ? stepDecision.attempt
      : undefined;
  const prKey = pr ? automationIdentity(pr.url).slice(0, 8) : 'none';
  const eventId = [
    sessionId,
    epoch,
    ...(retuneSeq ? [`r${retuneSeq}`] : []),
    prKey,
    stepDecision.step,
    pr?.headSha ?? 'none',
    attempt ?? 0,
  ].join(':');

  let lastStep: DeliveryLastStep;
  switch (stepDecision.step) {
    case 'create_pr':
      lastStep = { eventId, step: 'create_pr' };
      break;
    case 'mark_ready':
      lastStep = { eventId, step: 'mark_ready', prUrl: stepDecision.pr.url };
      break;
    case 'fix_ci':
      lastStep = {
        eventId,
        step: stepDecision.step,
        prUrl: stepDecision.pr.url,
        headSha: stepDecision.pr.headSha,
        attempt: stepDecision.attempt,
        ...(stepDecision.attemptKey && stepDecision.attemptKey !== stepDecision.pr.headSha
          ? { attemptKey: stepDecision.attemptKey }
          : {}),
      };
      break;
    case 'resolve_conflicts':
      lastStep = {
        eventId,
        step: stepDecision.step,
        prUrl: stepDecision.pr.url,
        headSha: stepDecision.pr.headSha,
        attempt: stepDecision.attempt,
      };
      break;
    case 'merge':
      lastStep = {
        eventId,
        step: 'merge',
        prUrl: stepDecision.pr.url,
        headSha: stepDecision.pr.headSha,
        mergeMethod: options.mergeMethod ?? 'auto',
      };
      break;
  }

  const provider = pr?.provider ?? resolveSessionProjectProvider(meta);
  const event: AutomationEvent = {
    id: eventId,
    source: DELIVERY_EVENT_SOURCE,
    type: DELIVERY_EVENT_TYPE,
    version: 1,
    subject: `session/${sessionId}`,
    observedAt: now,
    scope: { workspaceId, sessionId },
    data: {
      step: stepDecision.step,
      ...(attempt ? { attempt } : {}),
      ...(provider ? { provider } : {}),
      ...(pr
        ? {
            prUrl: pr.url,
            ...(pr.repoFullName ? { repoFullName: pr.repoFullName } : {}),
            ...(pr.number !== undefined ? { prNumber: pr.number } : {}),
            ...(pr.headSha ? { headSha: pr.headSha } : {}),
          }
        : {}),
      ...(stepDecision.step === 'fix_ci' && stepDecision.pr.mergeQueueFailure
        ? { mergeQueueFailure: stepDecision.pr.mergeQueueFailure }
        : {}),
      ...(stepDecision.step === 'merge'
        ? { checks: stepDecision.pr.checks === 'none' ? 'none' : 'passed' }
        : {}),
      ...(stepDecision.step === 'merge' && options.mergeMethod
        ? { mergeMethod: options.mergeMethod }
        : {}),
      ...(meta.projectRun ? { projectGroup: true } : {}),
    },
    provenance: 'command',
    completeness: 'observed',
    correlationId: `auto-delivery/${sessionId}/${epoch}`,
    depth: 0,
  };

  return { lastStep, event };
}

/**
 * Admission guard: the request is still the latest one, its options still permit it,
 * and its pull request has not moved on (a new head, a merge or a close makes it obsolete).
 */
export function deliveryStepCurrent(
  ledger: AutomationLedger,
  sessionId: string,
  eventId: string
): ConditionObservation {
  const progress = readDeliveryProgress(ledger, sessionId);
  const step = progress?.lastStep;
  if (!progress || step?.eventId !== eventId)
    return { value: 'no', reason: 'delivery_step_replaced' };
  const autoDeliver = sessionPolicySettings(ledger, sessionId).autoDeliver;
  if (typeof autoDeliver !== 'object') return { value: 'no', reason: 'delivery_option_disabled' };
  const allowed = isDeliveryStepAllowedByOptions(step, autoDeliver);
  if (!allowed.allowed) return { value: 'no', reason: allowed.reason };
  if (step.step === 'create_pr') return { value: 'yes', reason: 'delivery_current' };
  if (!step.prUrl) return { value: 'no', reason: 'delivery_pr_changed' };
  const pr = readPullRequestSnapshot(ledger, sessionId, step.prUrl);
  if (!pr) return { value: 'unknown', reason: 'delivery_pr_unobserved' };
  switch (step.step) {
    case 'mark_ready':
      if (pr.status !== 'draft') return { value: 'no', reason: 'delivery_pr_changed' };
      return { value: 'yes', reason: 'delivery_current' };
    case 'fix_ci':
    case 'resolve_conflicts':
      if (pr.status !== 'open' || pr.headSha !== step.headSha) {
        return { value: 'no', reason: 'delivery_pr_changed' };
      }
      return { value: 'yes', reason: 'delivery_current' };
    case 'merge': {
      const attempts = readPrAttempts(progress, step.prUrl);
      const effectivePr = resolveEffectivePullRequest(pr, attempts);
      if (
        effectivePr.status !== 'open' ||
        effectivePr.headSha !== step.headSha ||
        effectivePr.mergeability === 'queued' ||
        effectivePr.mergeability === 'conflicts' ||
        effectivePr.mergeability === 'blocked' ||
        effectivePr.mergeability === 'behind' ||
        effectivePr.checks === 'failed'
      ) {
        return { value: 'no', reason: 'delivery_pr_changed' };
      }
      const workspaceBlockedAt = persistLegacyWorkspaceBlockedAt(ledger, sessionId, progress, step);
      if (workspaceBlockedAt !== undefined && effectivePr.observedAt <= workspaceBlockedAt) {
        return { value: 'unknown', reason: 'delivery_ci_pending' };
      }
      if (effectivePr.mergeability !== 'clean' || effectivePr.checks === 'pending') {
        return { value: 'unknown', reason: 'delivery_ci_pending' };
      }
      if (effectivePr.checks === 'none') {
        const graced =
          attempts.unreportedCi?.head === step.headSha &&
          effectivePr.observedAt - attempts.unreportedCi.since >= DELIVERY_CI_REPORT_GRACE_MS;
        if (!graced) return { value: 'unknown', reason: 'delivery_ci_pending' };
      }
      return { value: 'yes', reason: 'delivery_current' };
    }
  }
}

const prTargetFields = {
  provider: z.enum(['github', 'gitlab', 'other']).optional(),
  repoFullName: z.string().min(1).optional(),
  prNumber: z.number().int().positive().optional(),
  prUrl: z.string().url(),
  projectGroup: z.boolean().optional(),
};

const deliveryStepPayloadSchema = z.discriminatedUnion('step', [
  z.object({
    step: z.literal('create_pr'),
    provider: z.enum(['github', 'gitlab', 'other']).optional(),
    projectGroup: z.boolean().optional(),
  }),
  z.object({ step: z.literal('mark_ready'), ...prTargetFields }),
  z.object({
    step: z.literal('fix_ci'),
    ...prTargetFields,
    mergeQueueFailure: mergeQueueFailureSchema.optional(),
  }),
  z.object({ step: z.literal('resolve_conflicts'), ...prTargetFields }),
  z.object({
    step: z.literal('merge'),
    ...prTargetFields,
    headSha: z.string().min(1),
    mergeMethod: autoDeliverMergeMethodSchema.optional(),
    checks: z.enum(['passed', 'none']).optional(),
  }),
]);

/**
 * Auto delivery sends the same request the matching Info Bar button sends, after
 * an origin line; it adds only facts the agent cannot discover (the merged head).
 */
export function deliveryRequest(step: string, values: unknown): string | undefined {
  const input =
    values && typeof values === 'object' && !Array.isArray(values)
      ? { ...(values as Record<string, unknown>), step }
      : { step };
  const parsed = deliveryStepPayloadSchema.safeParse(input);
  if (!parsed.success) return undefined;
  const payload = parsed.data;

  let request: string;
  switch (payload.step) {
    case 'create_pr':
      request = withPrBranchUpkeep(
        buildCreatePrBasePrompt(payload.provider),
        buildPrBranchUpkeepPrompt(payload.provider)
      );
      break;
    case 'mark_ready':
      request = buildMarkReadyPrRequest({
        ...(payload.provider ? { provider: payload.provider } : {}),
        repoFullName: payload.repoFullName ?? null,
        prNumber: payload.prNumber ?? null,
        prUrl: payload.prUrl,
      });
      break;
    case 'fix_ci':
      request = buildFixCiRequest({
        ...(payload.provider ? { provider: payload.provider } : {}),
        repoFullName: payload.repoFullName ?? null,
        prNumber: payload.prNumber ?? null,
        prUrl: payload.prUrl,
        ...(payload.mergeQueueFailure ? { mergeQueueFailure: payload.mergeQueueFailure } : {}),
      });
      break;
    case 'resolve_conflicts':
      request = buildResolveConflictsRequest({
        ...(payload.provider ? { provider: payload.provider } : {}),
        repoFullName: payload.repoFullName ?? null,
        prNumber: payload.prNumber ?? null,
        prUrl: payload.prUrl,
      });
      break;
    case 'merge':
      request = buildMergePrRequest({
        ...(payload.provider ? { provider: payload.provider } : {}),
        repoFullName: payload.repoFullName ?? null,
        prNumber: payload.prNumber ?? null,
        prUrl: payload.prUrl,
        headSha: payload.headSha,
        ...(payload.checks ? { checks: payload.checks } : {}),
        ...(payload.mergeMethod ? { mergeMethod: payload.mergeMethod } : {}),
      });
      break;
  }

  return withQuickActionOrigin(
    buildAutoDeliveryOriginPrompt(payload.provider),
    payload.projectGroup
      ? payload.step === 'create_pr'
        ? withProjectGroupPrScope(request)
        : withProjectGroupTargetPrScope(request)
      : request
  );
}

const deliveryStatusKey = (
  status: DeliveryStatus | SessionAutoDelivery | null | undefined
): string => {
  if (!status) return '';
  const attempt =
    status.state === 'fix' || status.state === 'conflict' ? status.attempt : undefined;
  const reason = status.state === 'stalled' ? status.reason : undefined;
  const blockReason =
    status.state === 'stalled' && status.reason === 'request_blocked'
      ? status.blockReason
      : undefined;
  return JSON.stringify([
    status.state,
    attempt,
    reason,
    blockReason,
    status.prUrl,
    status.prIndex,
    status.prTotal,
  ]);
};

/** Owner PR linkage for a child Tab; writes stay Session-scoped. */
export async function resolveDeliveryMeta(
  manager: LoroDocumentManager,
  meta: SessionMeta
): Promise<SessionMeta> {
  if (!meta.parentSessionId) return meta;
  if (resolveSessionPullRequests(meta).length > 0) return meta;
  const ownerRecord = await manager.repo.getDocMeta(getSessionRoomId(meta.parentSessionId));
  const owner = ownerRecord?.meta as SessionMeta | undefined;
  if (!ownerRecord || !owner || isLoroRepoDocDeleted(ownerRecord)) return meta;
  return {
    ...meta,
    pullRequests: owner.pullRequests,
    pullRequestState: owner.pullRequestState,
  };
}

/**
 * Serializes `SessionMeta.autoDelivery` publication separately from engine `gate`.
 * Invariant: release `statusLock` before calling `Automations.cancel` (AB-BA order).
 */
export class DeliveryCoordinator {
  private readonly statusLock = Semaphore.makeUnsafe(1);

  constructor(
    private readonly deps: {
      ledger: AutomationLedger;
      manager: LoroDocumentManager;
      machineId: MachineId;
      logger: Logger;
    }
  ) {}

  private enabledRules() {
    const out: Array<{ sessionId: SessionId; ownerUserId: string; options: unknown }> = [];
    for (const rule of this.deps.ledger.rules()) {
      if (
        rule.enabled &&
        rule.scope.sessionId &&
        rule.handler.kind === 'policy' &&
        rule.handler.policy === 'auto-deliver' &&
        rule.ownerMachineId === this.deps.machineId
      ) {
        out.push({
          sessionId: rule.scope.sessionId as SessionId,
          ownerUserId: rule.ownerUserId,
          options: rule.handler.options,
        });
      }
    }
    return out;
  }

  /** Serializes `SessionMeta.autoDelivery` writers against `advanceAll`. */
  withStatusLock<A>(body: (now: number) => Promise<A>): Effect.Effect<A, unknown> {
    return this.statusLock.withPermit(
      Clock.currentTimeMillis.pipe(
        Effect.flatMap((now) =>
          Effect.tryPromise({ try: () => body(now), catch: (cause) => cause })
        ),
        Effect.uninterruptible
      )
    );
  }

  /** Advance all enabled Auto delivery rules on this machine and sync status transitions. */
  advanceAll(): Effect.Effect<void, unknown> {
    return this.withStatusLock(async (now) => {
      const { ledger, manager, logger } = this.deps;
      for (const rule of this.enabledRules()) {
        const { sessionId } = rule;
        try {
          rememberLegacyWorkspaceBlockedAt(ledger, sessionId);
          const options = autoDeliverOptionsSchema.parse(rule.options);
          const roomId = getSessionRoomId(sessionId);
          const record = await manager.repo.getDocMeta(roomId);
          const meta = record?.meta as SessionMeta | undefined;
          if (!record || !meta || isLoroRepoDocDeleted(record) || meta.isArchived) continue;
          const effectiveMeta = await resolveDeliveryMeta(manager, meta);
          const decision = advanceDelivery({
            ledger,
            meta: effectiveMeta,
            options,
            now,
          });
          if (decision.finished) {
            configureSessionPolicies(
              ledger,
              sessionId,
              rule.ownerUserId,
              { autoDeliver: false },
              now
            );
          }
          if (deliveryStatusKey(meta.autoDelivery) !== deliveryStatusKey(decision.status)) {
            const pr = decision.observed;
            logger.debug(`Auto delivery ${sessionId}: ${deliveryStatusKey(decision.status)}`, {
              step: decision.step?.step,
              ...(pr
                ? {
                    provider: pr.provider,
                    head: pr.headSha,
                    status: pr.status,
                    checks: pr.checks,
                    mergeability: pr.mergeability,
                    observedAt: pr.observedAt,
                  }
                : {}),
            });
            await manager.repo.upsertDocMeta(roomId, {
              autoDelivery: { ...decision.status, updatedAt: now },
            });
          }
        } catch (cause) {
          // One Session's failure leaves the others' delivery running.
          logger.warn(`Auto delivery pass failed for ${sessionId}`, cause);
        }
      }
    });
  }

  /** Sessions with active Auto delivery demand for PR poller high-lane scheduling. */
  observationOwners(): Set<SessionId> {
    return new Set(this.enabledRules().map((rule) => rule.sessionId));
  }

  /** Must run outside `withStatusLock` to preserve the lock hierarchy. */
  cancelOutstandingStep(
    sessionId: string,
    cancelReceipt: (id: string) => Effect.Effect<void, unknown>
  ): Effect.Effect<void, unknown> {
    const lastStep = readDeliveryProgress(this.deps.ledger, sessionId)?.lastStep;
    if (!lastStep) return Effect.void;
    return this.cancelStepByEventId(lastStep.eventId, cancelReceipt);
  }

  /** Cancel unsent receipts for a specific withdrawn delivery event id; runs outside `withStatusLock`. */
  cancelStepByEventId(
    eventId: string,
    cancelReceipt: (id: string) => Effect.Effect<void, unknown>
  ): Effect.Effect<void, unknown> {
    const { ledger } = this.deps;
    return Effect.gen(function* () {
      for (const receipt of ledger.eventReceipts(DELIVERY_EVENT_SOURCE, eventId)) {
        if (CANCELLABLE_DELIVERY_STATES.has(receipt.state)) {
          yield* cancelReceipt(receipt.id);
        }
      }
    });
  }
}
