import {
  attachedStatusInterval,
  discoveryRefreshInterval,
  statusRefreshInterval,
} from './pr-poll-priority';
import { collectStatusTargets } from './pr-poll-targets';
import { selectWorkflowHead } from './workflow-runs';
import {
  isPullRequestExplicitlyLinked,
  planPullRequestLinkCheck,
  collectViewedSessionIdsFromPresence,
  getServerNow,
  remoteReposEqual,
  type LodyPresenceStateMap,
  type RemoteRepoRef,
  type SessionId,
} from '@lody/shared';
import type { Logger } from '@/utils/logger';
import { formatErrorMessage } from '@/utils/format-error';
import { reportIfWasmFault } from '@/lib/loro/wasm-runtime-health';
import type { GitHostService } from '@/lib/git-hosts';
import type { GitHubGraphQlClient } from './github-graphql-client';
import {
  createGitHubPollProvider,
  createGitLabPollProvider,
  type ParsedPrPollBatch,
  type PrObservation,
  type PrPollProvider,
  type PrPollQueryOutcome,
  type ResolvedPollCredential,
} from './pr-poll-provider';
import type { PrPollerConfig } from './pr-poller-config';
import {
  applyProviderSafetyFloor,
  evaluateScopeGate,
  fullScopeQuota,
  nextRepoCooldown,
  refillScopeQuota,
  spendScopeQuota,
  type PrPollScopeGate,
} from './pr-poll-quota';
import { emptyPrPollerState, type PrPollerState, type PrPollerStateStore } from './pr-poller-state';
import { selectHighOwners, type PrPollLane } from './pr-poll-priority';
import type { PullRequestSignal } from './pr-event-listeners';
import {
  computeNextWakeAtMs,
  pickNextBatch,
  planDueBatches,
  pollRepoIdentity,
  prPollTargetKey,
  selectPullRequestsToFollow,
  type PrPollBatchPlan,
  type SchedulableTarget,
} from './pr-poll-select';
import {
  computeDiscoveryFingerprint,
  computePrPollMetaSignature,
  enumeratePrPollTargets,
  projectMemberRepositoryContext,
  discoveryOwnerKey,
  type AliveSessionMeta,
  type PrPollDiscoveryTarget,
  type PrPollSessionEntry,
  type PrPollStatusTarget,
} from './pr-poll-targets';
import {
  planAssociation,
  planPullRequestMetaWrite,
  planUnlinkedRemoval,
} from './pr-poll-writeback';
import {
  AMBIENT_CREDENTIAL_REFRESH_MS,
  type ResolvedGitHubCredential,
} from './github-credential-resolver';
import type { PrPollMetaPatch, PrPollerWorkspaceHandle } from './pr-poller-workspace';

/**
 * Thin orchestrator for the PR reconciler (spec
 * `specs/pr-status-reconciler.md`). All decisions live in the pure modules:
 * targets (`pr-poll-targets`), priority (`pr-poll-priority`), quota
 * (`pr-poll-quota`), scheduling (`pr-poll-select`), provider projection
 * (`github-graphql-client` pure exports), and write-back planning
 * (`pr-poll-writeback`). This class only wires facts → decisions → effects:
 * it subscribes to workspace facts, keeps the persisted scheduling state,
 * executes planned GitHub/association/metadata effects, and feeds results
 * back into the next pure pass.
 *
 * Dueness is recomputed from facts on every wake — nothing here stores a
 * "next poll time", so priority changes (viewing, activity) take effect on
 * the next wake without invalidation bookkeeping. A target's success stamp
 * (and a discovery fingerprint) is committed only after every effect the
 * round required (association, metadata write-back) actually succeeded;
 * failed rounds keep the target due and retry — GitHub query included — at
 * the attempt floor.
 */

/** One dynamic wake recomputes; the cap re-checks presence TTL / activity expiry. */
const MAX_WAKE_INTERVAL_MS = 30_000;
const NEW_VIEWER_DEBOUNCE_MS = 1_000;
const META_UPDATE_DEBOUNCE_MS = 2_000;
const CREDENTIAL_RETRY_MS = 60_000;
const CREDENTIAL_LOG_THROTTLE_MS = 10 * 60_000;
/**
 * How long a `(workspace, repo) → credential scope` observation may be used as
 * a fast negative before the credential must be resolved for real again. Scope
 * gating skips whole scopes without resolving credentials; this bound is what
 * stops a long freeze from locking out a NEWLY available credential that would
 * resolve to a different, ungated scope. It equals the resolver's own ambient
 * refresh cadence: a remembered scope must never be staler than the credential
 * it was learned from, or gating would delay login/account changes past it.
 */
const SCOPE_MAPPING_TTL_MS = AMBIENT_CREDENTIAL_REFRESH_MS;
/** Freeze when GitHub signals a limit without a usable resetAt. */
const DEFAULT_RATE_LIMIT_FREEZE_MS = 10 * 60_000;
/**
 * Bounded wait for a workspace repo's initial meta sync. Each workspace waits
 * independently; only the post-sync enumeration enters the shared poll chain.
 * On timeout the workspace is NOT enumerated (pre-sync metas would read as
 * "no PR"); initialization is retried instead.
 */
export const INITIAL_SYNC_WAIT_MS = 60_000;
export const INITIAL_SYNC_RETRY_MS = 60_000;

export type PrPollSchedulerCounters = {
  calls: number;
  pointsSpent: number;
  corrections: number;
  discoveries: number;
  skips: number;
};

type WorkspaceRuntime = {
  handle: PrPollerWorkspaceHandle;
  sessionMetas: Map<SessionId, AliveSessionMeta>;
  entries: PrPollSessionEntry[];
  pendingSessionIds: Set<SessionId>;
  ready: boolean;
  unsubscribers: Array<() => void>;
  oneShotTimers: Set<NodeJS.Timeout>;
  metadataUpdateTimer: NodeJS.Timeout | null;
  presenceWakeTimer: NodeJS.Timeout | null;
  lastCredentialLogAtMs: number;
  confirmedAssociations: Map<SessionId, Set<string>>;
};

/** Per-owner effect outcome of one applied batch (gates the success stamps). */
type OwnerEffectResult = {
  statusOk: boolean;
  discoveryOk: boolean;
};

type MetadataUpdateResult = {
  changed: boolean;
  failed: boolean;
};

export type PrPollSchedulerDeps = {
  config: PrPollerConfig;
  stateStore: PrPollerStateStore;
  logger: Logger;
  client: Pick<GitHubGraphQlClient, 'executeBatch'> &
    Partial<Pick<GitHubGraphQlClient, 'executeWorkflows'>>;
  /** Optional machine-local Git host service for GitLab (self-hosted and gitlab.com) polling. */
  gitHostService?: GitHostService;
  /** Receives, after every wake, the PRs that deserve an event listener. */
  followPullRequests?: (prUrls: ReadonlySet<string>) => void;
  nowMs?: () => number;
};

type IncludedBatchQuery = {
  includedPrNumbers: ReadonlySet<number>;
  includedBranches: ReadonlySet<string>;
};

export class PrPollScheduler {
  readonly counters: PrPollSchedulerCounters = {
    calls: 0,
    pointsSpent: 0,
    corrections: 0,
    discoveries: 0,
    skips: 0,
  };

  private readonly nowMs: () => number;
  private readonly workspaces = new Map<string, WorkspaceRuntime>();
  private state: PrPollerState = emptyPrPollerState();
  /** In-memory attempt stamps (spacing between attempts, incl. failures). */
  private readonly lastAttemptAtMs = new Map<string, number>();
  /** By PR URL, exactly while its event listener is attached. The first read fills `headBranch`. */
  private readonly attachedPrs = new Map<
    string,
    { eventAtMs: number; headBranch: string | null }
  >();
  /** Anti-starvation streaks across wakes (see `pickNextBatch`). */
  private consecutiveHighDispatches = 0;
  /** Consecutive status-batch dispatches keyed by `${credentialScope}|${lane}`. */
  private readonly consecutiveStatusDispatches = new Map<string, number>();
  /**
   * Last observed `(workspace, repo) → credential scope` retained across wake
   * intervals (pruned against live targets rather than `SCOPE_MAPPING_TTL_MS`),
   * used solely for intra-lane status-vs-discovery fairness so low-lane status
   * targets (>= 60s cadence) cannot evade throttling by outliving the 60s gate TTL.
   */
  private readonly lastObservedRepoScopes = new Map<string, string>();
  /**
   * Last observed `(workspace, repo) → credential scope`, with the observation
   * time. Credentials decide scopes, so this is the only way to know which
   * scope a repo belongs to WITHOUT resolving its credential; it is used as a
   * fast negative only (skip an already-gated scope) and expires after
   * `SCOPE_MAPPING_TTL_MS` so a new credential always gets a real resolve.
   */
  private readonly knownRepoScopes = new Map<string, { scope: string; observedAtMs: number }>();
  /** Per `scope|reason` suppression window for the scope-gate skip logs. */
  private readonly scopeGateLogUntilMs = new Map<string, number>();
  private chain: Promise<void> = Promise.resolve();
  private wakeTimer: NodeJS.Timeout | null = null;
  private wakeAtMs: number | null = null;
  private started = false;
  private readonly githubProvider: PrPollProvider;
  private readonly gitlabProvider: PrPollProvider | null;

  constructor(private readonly deps: PrPollSchedulerDeps) {
    this.nowMs = deps.nowMs ?? getServerNow;
    this.githubProvider = createGitHubPollProvider(deps.client);
    this.gitlabProvider = deps.gitHostService
      ? createGitLabPollProvider(deps.gitHostService)
      : null;
  }

  start(): void {
    if (this.started) {
      return;
    }
    this.started = true;
    try {
      this.state = this.deps.stateStore.load();
    } catch (error) {
      this.deps.logger.debug(
        `[pr-poller] Failed to load state; starting fresh: ${formatErrorMessage(error)}`
      );
      this.state = emptyPrPollerState();
    }
    this.scheduleWake();
  }

  stop(): void {
    if (!this.started) {
      return;
    }
    this.started = false;
    this.clearWake();
    this.lastObservedRepoScopes.clear();
    this.consecutiveStatusDispatches.clear();
    for (const workspaceId of Array.from(this.workspaces.keys())) {
      this.unregisterWorkspace(workspaceId);
    }
    this.enqueue(async () => {
      this.deps.stateStore.close();
    });
  }

  registerWorkspace(handle: PrPollerWorkspaceHandle): void {
    if (!this.started || this.workspaces.has(handle.workspaceId)) {
      return;
    }
    const runtime: WorkspaceRuntime = {
      handle,
      sessionMetas: new Map(),
      entries: [],
      pendingSessionIds: new Set(),
      ready: false,
      unsubscribers: [],
      oneShotTimers: new Set(),
      metadataUpdateTimer: null,
      presenceWakeTimer: null,
      lastCredentialLogAtMs: 0,
      confirmedAssociations: new Map(),
    };
    this.workspaces.set(handle.workspaceId, runtime);

    const unsubscribePresence = handle.subscribePresence(() => {
      this.onPresenceChanged(runtime);
    });
    if (unsubscribePresence) {
      runtime.unsubscribers.push(unsubscribePresence);
    } else {
      this.deps.logger.debug(
        `[pr-poller] No presence room for workspace ${handle.workspaceId}; view-triggered polls disabled`
      );
    }
    const unsubscribeMeta = handle.watchSessionMetadata((sessionId) => {
      this.onSessionMetadataChanged(runtime, sessionId);
    });
    if (unsubscribeMeta) {
      runtime.unsubscribers.push(unsubscribeMeta);
    }

    this.deps.logger.debug(`[pr-poller] Registered workspace ${handle.workspaceId}`);
    // Wait for the repo's initial sync before first enumeration so a
    // not-yet-synced `pullRequests` is not misread as "no PR". The wait stays
    // outside the shared poll chain: a disconnected workspace must not delay
    // healthy workspaces while its timeout elapses.
    const initialize = (): void => {
      void (async () => {
        let synced = false;
        try {
          synced = await handle.waitForInitialSync(INITIAL_SYNC_WAIT_MS);
        } catch (error) {
          this.deps.logger.debug(
            `[pr-poller] Initial meta sync wait failed for ${handle.workspaceId}: ${formatErrorMessage(error)}`
          );
        }
        if (!this.started || this.workspaces.get(handle.workspaceId) !== runtime) {
          return;
        }
        if (!synced) {
          this.deps.logger.debug(
            `[pr-poller] Initial meta sync not confirmed for ${handle.workspaceId} within ${INITIAL_SYNC_WAIT_MS / 1000}s; retrying in ${INITIAL_SYNC_RETRY_MS / 1000}s`
          );
          const timer = setTimeout(() => {
            runtime.oneShotTimers.delete(timer);
            if (!this.started || this.workspaces.get(handle.workspaceId) !== runtime) {
              return;
            }
            initialize();
          }, INITIAL_SYNC_RETRY_MS);
          timer.unref?.();
          runtime.oneShotTimers.add(timer);
          return;
        }
        this.enqueue(async () => {
          if (!this.started || this.workspaces.get(handle.workspaceId) !== runtime) {
            return;
          }
          const projected = await this.initializeWorkspaceProjection(runtime);
          if (!projected) {
            const timer = setTimeout(() => {
              runtime.oneShotTimers.delete(timer);
              if (!this.started || this.workspaces.get(handle.workspaceId) !== runtime) {
                return;
              }
              initialize();
            }, INITIAL_SYNC_RETRY_MS);
            timer.unref?.();
            runtime.oneShotTimers.add(timer);
            return;
          }
          runtime.ready = true;
          if (runtime.pendingSessionIds.size > 0) {
            this.scheduleMetadataUpdate(runtime);
          }
          this.scheduleWake();
        });
      })();
    };
    initialize();
  }

  unregisterWorkspace(workspaceId: string): void {
    const runtime = this.workspaces.get(workspaceId);
    if (!runtime) {
      return;
    }
    this.workspaces.delete(workspaceId);
    for (const unsubscribe of runtime.unsubscribers) {
      unsubscribe();
    }
    for (const timer of runtime.oneShotTimers) {
      clearTimeout(timer);
    }
    if (runtime.metadataUpdateTimer) {
      clearTimeout(runtime.metadataUpdateTimer);
    }
    if (runtime.presenceWakeTimer) {
      clearTimeout(runtime.presenceWakeTimer);
    }
    this.deps.logger.debug(`[pr-poller] Unregistered workspace ${workspaceId}`);
  }

  /**
   * GitHub replays nothing, so attaching counts as a change: the read it causes
   * covers everything missed before it.
   */
  onPullRequestSignal(prUrl: string, signal: PullRequestSignal): void {
    const known = this.attachedPrs.get(prUrl);
    if (signal === 'detached') {
      this.attachedPrs.delete(prUrl);
    } else if (signal === 'attached' || known) {
      this.attachedPrs.set(prUrl, {
        eventAtMs: this.nowMs(),
        headBranch: known?.headBranch ?? null,
      });
    }
    this.scheduleWake();
  }

  /** Test/debug introspection: in-memory scheduling state. */
  peekState(): PrPollerState {
    return this.state;
  }

  /** Flush pending async work, including work appended while draining; used by tests. */
  async settle(): Promise<void> {
    let previous: Promise<void>;
    do {
      previous = this.chain;
      await previous;
    } while (this.chain !== previous);
  }

  /**
   * Viewing/activity only shift dueness (computed fresh on every wake), so a
   * presence change just needs a debounced wake — no state invalidation.
   * It goes through `scheduleWake`, never straight to `runWake`: presence
   * heartbeats fire on their own cadence and must not be able to pull a wake
   * in front of a gate (see `scheduleWake`).
   */
  private onPresenceChanged(runtime: WorkspaceRuntime): void {
    if (!this.started || !runtime.ready || runtime.presenceWakeTimer) {
      return;
    }
    runtime.presenceWakeTimer = setTimeout(() => {
      runtime.presenceWakeTimer = null;
      this.scheduleWake();
    }, NEW_VIEWER_DEBOUNCE_MS);
    runtime.presenceWakeTimer.unref?.();
  }

  private onSessionMetadataChanged(runtime: WorkspaceRuntime, sessionId: SessionId): void {
    if (!this.started) {
      return;
    }
    runtime.pendingSessionIds.add(sessionId);
    if (runtime.ready) {
      this.scheduleMetadataUpdate(runtime);
    }
  }

  private scheduleMetadataUpdate(runtime: WorkspaceRuntime): void {
    if (!this.started || !runtime.ready || runtime.metadataUpdateTimer) {
      return;
    }
    runtime.metadataUpdateTimer = setTimeout(() => {
      runtime.metadataUpdateTimer = null;
      this.enqueue(async () => {
        if (!this.started || this.workspaces.get(runtime.handle.workspaceId) !== runtime) {
          return;
        }
        const result = await this.applyPendingSessionMetadata(runtime);
        if (result.changed) {
          this.scheduleWake();
        }
      });
    }, META_UPDATE_DEBOUNCE_MS);
    runtime.metadataUpdateTimer.unref?.();
  }

  private async initializeWorkspaceProjection(runtime: WorkspaceRuntime): Promise<boolean> {
    let sessions;
    try {
      sessions = await runtime.handle.listAliveSessionMetas();
    } catch (error) {
      this.deps.logger.debug(
        `[pr-poller] Failed to enumerate sessions for ${runtime.handle.workspaceId}: ${formatErrorMessage(error)}`
      );
      return false;
    }
    runtime.sessionMetas = new Map(sessions.map((session) => [session.sessionId, session]));

    // The watcher is attached before initial sync. Re-read ids changed while
    // the full snapshot was materialized so the first ready projection cannot
    // lose an update (or deletion) that raced the initial scan.
    const pendingResult = await this.applyPendingSessionMetadata(runtime);
    if (pendingResult.failed) {
      return false;
    }
    this.projectRuntimeEntries(runtime);
    return true;
  }

  private async applyPendingSessionMetadata(
    runtime: WorkspaceRuntime
  ): Promise<MetadataUpdateResult> {
    if (runtime.pendingSessionIds.size === 0) {
      return { changed: false, failed: false };
    }
    const sessionIds = Array.from(runtime.pendingSessionIds);
    runtime.pendingSessionIds.clear();
    const results = await Promise.allSettled(
      sessionIds.map((sessionId) => runtime.handle.readOwnerMeta(sessionId))
    );
    let changed = false;
    let failed = false;
    for (let index = 0; index < results.length; index += 1) {
      const result = results[index];
      const sessionId = sessionIds[index];
      if (!result || !sessionId) {
        continue;
      }
      if (result.status === 'rejected') {
        failed = true;
        runtime.pendingSessionIds.add(sessionId);
        this.deps.logger.debug(
          `[pr-poller] Failed to refresh session ${sessionId} for ${runtime.handle.workspaceId}: ${formatErrorMessage(result.reason)}`
        );
        continue;
      }
      const meta = result.value;
      if (!meta || meta.machineId !== runtime.handle.machineId) {
        changed = runtime.sessionMetas.delete(sessionId) || changed;
        continue;
      }
      // The replica always takes the fresh meta, but only a change the poll
      // projection can actually see (targets, repository context, lane input)
      // counts as `changed` — an unrelated write (title, status, usage) must
      // not re-project or wake.
      const previous = runtime.sessionMetas.get(sessionId);
      runtime.sessionMetas.set(sessionId, { sessionId, meta });
      if (
        !previous ||
        computePrPollMetaSignature(previous.meta) !== computePrPollMetaSignature(meta)
      ) {
        changed = true;
      }
    }
    if (changed) {
      this.projectRuntimeEntries(runtime);
    }
    if (runtime.ready && runtime.pendingSessionIds.size > 0) {
      this.scheduleMetadataUpdate(runtime);
    }
    return { changed, failed };
  }

  private projectRuntimeEntries(runtime: WorkspaceRuntime): void {
    runtime.entries = enumeratePrPollTargets(
      Array.from(runtime.sessionMetas.values()),
      this.ownerFingerprints(runtime.handle.workspaceId),
      undefined,
      this.deps.gitHostService?.listDescriptors() ?? []
    );
    for (const entry of runtime.entries) {
      for (const zeroKey of entry.prunedZeroWorkDiscoveryKeys ?? []) {
        const stateKey = `${runtime.handle.workspaceId}:${zeroKey}`;
        if (stateKey in this.state.discoveryFingerprints) {
          delete this.state.discoveryFingerprints[stateKey];
          this.deps.stateStore.deleteDiscoveryFingerprint(stateKey);
        }
      }
    }
  }

  /** Re-project targets and schedule a wake (e.g. after Git host instance or PAT updates). */
  wakeNow(): void {
    if (!this.started) return;
    this.enqueue(async () => {
      if (!this.started) return;
      this.knownRepoScopes.clear();
      for (const key of Array.from(this.lastAttemptAtMs.keys())) {
        if (key.includes('gitlab|')) {
          this.lastAttemptAtMs.delete(key);
        }
      }
      for (const runtime of this.workspaces.values()) {
        if (runtime.ready) {
          this.projectRuntimeEntries(runtime);
        }
      }
      this.scheduleWake();
    });
  }

  private refreshRuntimeFingerprintProjection(runtime: WorkspaceRuntime): void {
    if (runtime.ready) {
      this.projectRuntimeEntries(runtime);
    }
  }

  private ownerFingerprints(workspaceId: string): Record<string, string> {
    const prefix = `${workspaceId}:`;
    const fingerprints: Record<string, string> = {};
    for (const [key, value] of Object.entries(this.state.discoveryFingerprints)) {
      if (key.startsWith(prefix)) {
        fingerprints[key.slice(prefix.length)] = value;
      }
    }
    return fingerprints;
  }

  /**
   * Presence only raises viewed Sessions to the high lane. This runs from timers
   * with no caller to catch for it, so a failed read (a faulted Loro instance
   * throws here) degrades to "nobody viewing" instead of an uncaught exception.
   */
  private readPresenceStates(runtime: WorkspaceRuntime): LodyPresenceStateMap {
    try {
      return runtime.handle.getPresenceStates() ?? {};
    } catch (error) {
      reportIfWasmFault(error);
      this.deps.logger.debug(
        `[pr-poller] Presence read failed for ${runtime.handle.workspaceId}: ${formatErrorMessage(error)}`
      );
      return {};
    }
  }

  /** Facts → schedulable targets: one pure pass over all ready workspaces. */
  private buildTargets(nowMs: number): SchedulableTarget[] {
    const { config } = this.deps;
    const knownInstances = this.deps.gitHostService?.listDescriptors() ?? [];
    const targets: SchedulableTarget[] = [];
    for (const runtime of this.workspaces.values()) {
      if (!runtime.ready) {
        continue;
      }
      const viewed = collectViewedSessionIdsFromPresence(this.readPresenceStates(runtime), nowMs);
      const highOwners = selectHighOwners(runtime.entries, viewed, nowMs, {
        activityWindowMs: config.activityWindowMs,
        highOwnerCap: config.highOwnerCap,
      });
      const workflowOwners = runtime.handle.workflowObservationOwners?.();
      const deliveryOwners = runtime.handle.deliveryObservationOwners?.();
      for (const entry of runtime.entries) {
        // Policies bind one Session, possibly a Tab; member demand folds into its owner entry.
        const memberIds = new Set(
          entry.memberSessionIds.length > 0 ? entry.memberSessionIds : [entry.ownerSessionId]
        );
        const deliveryDemand =
          deliveryOwners !== undefined && [...memberIds].some((id) => deliveryOwners.has(id));
        const lane = deliveryDemand || highOwners.has(entry.ownerSessionId) ? 'high' : 'low';
        const workflowDemand = workflowOwners?.has(entry.ownerSessionId) ?? false;
        const ownerMeta = runtime.sessionMetas.get(entry.ownerSessionId)?.meta;
        const statusTargets =
          ownerMeta && workflowDemand
            ? collectStatusTargets(ownerMeta, true, knownInstances)
            : entry.statusTargets;
        const attachedTargets: Array<{ target: SchedulableTarget; headBranch: string | null }> = [];
        for (const statusTarget of statusTargets) {
          const prState = ownerMeta?.pullRequestState?.[statusTarget.url];
          const activePrSignal =
            statusTarget.pendingLink === 'checking' ||
            ((statusTarget.status === 'open' || statusTarget.status === 'draft') &&
              (prState?.m === 'q' || prState?.s === 'p' || prState?.s === 'x'));
          const attachedPr = this.attachedPrs.get(statusTarget.url);
          // A link the provider could not read retries at the slow discovery cadence.
          const polledIntervalMs =
            statusTarget.pendingLink === 'unreadable'
              ? config.lowDiscoveryIntervalMs
              : statusRefreshInterval(lane, workflowDemand, config, activePrSignal);
          const target = this.makeTarget(runtime, entry, {
            kind: 'status',
            repoFullName: statusTarget.repoFullName,
            remoteRepo: statusTarget.remoteRepo,
            lane,
            desiredIntervalMs: attachedPr
              ? attachedStatusInterval(
                  polledIntervalMs,
                  workflowDemand || deliveryDemand,
                  prState,
                  config
                )
              : polledIntervalMs,
            eventAtMs: attachedPr?.eventAtMs ?? null,
            qualifier: String(statusTarget.prNumber),
            status: statusTarget,
          });
          targets.push(target);
          if (attachedPr) attachedTargets.push({ target, headBranch: attachedPr.headBranch });
        }
        for (const discoveryTarget of entry.discoveryTargets ??
          (entry.discoveryTarget ? [entry.discoveryTarget] : [])) {
          // A discovery target in a repository that already has an open/draft PR
          // rides that repository's status cadence (same batch, zero extra calls);
          // bare discovery targets back off and pause once long-idle & confirmed.
          const hasRepoStatusTarget = statusTargets.some(
            (statusTarget) =>
              (statusTarget.status === 'open' || statusTarget.status === 'draft') &&
              statusTarget.pendingLink !== 'unreadable' &&
              remoteReposEqual(statusTarget.remoteRepo, discoveryTarget.remoteRepo)
          );
          const fingerprintKey = `${runtime.handle.workspaceId}:${discoveryOwnerKey(entry.ownerSessionId, discoveryTarget.memberId)}`;
          const expectedFingerprint = computeDiscoveryFingerprint(
            discoveryTarget.repoFullName,
            discoveryTarget.branch,
            discoveryTarget.activityAtMs ?? null,
            discoveryTarget.remoteRepo
          );
          const fingerprintConfirmed =
            this.state.discoveryFingerprints[fingerprintKey] === expectedFingerprint;
          const idleAgeMs =
            entry.lastMessageAtMs !== null ? Math.max(0, nowMs - entry.lastMessageAtMs) : null;
          const desiredIntervalMs = discoveryRefreshInterval({
            lane,
            hasRepoStatusTarget,
            fingerprintConfirmed,
            idleAgeMs,
            config,
          });
          if (desiredIntervalMs === null) {
            continue;
          }
          // A branch whose open PR has a listener shares that PR's reads. Any
          // other branch may get its first PR, which no listener would report.
          const branchPr = attachedTargets.find(
            ({ target, headBranch }) =>
              headBranch === discoveryTarget.branch &&
              remoteReposEqual(target.remoteRepo, discoveryTarget.remoteRepo)
          )?.target;
          targets.push(
            this.makeTarget(runtime, entry, {
              kind: 'discovery',
              repoFullName: discoveryTarget.repoFullName,
              remoteRepo: discoveryTarget.remoteRepo,
              lane,
              desiredIntervalMs: Math.max(desiredIntervalMs, branchPr?.desiredIntervalMs ?? 0),
              eventAtMs: branchPr?.eventAtMs ?? null,
              qualifier: discoveryTarget.memberId
                ? JSON.stringify([discoveryTarget.memberId, discoveryTarget.branch])
                : discoveryTarget.branch,
              discovery: discoveryTarget,
            })
          );
        }
      }
    }
    return targets;
  }

  private makeTarget(
    runtime: WorkspaceRuntime,
    entry: PrPollSessionEntry,
    args: (
      | { kind: 'status'; status: PrPollStatusTarget }
      | { kind: 'discovery'; discovery: PrPollDiscoveryTarget }
    ) & {
      repoFullName: string;
      remoteRepo: RemoteRepoRef;
      lane: SchedulableTarget['lane'];
      desiredIntervalMs: number;
      eventAtMs: number | null;
      qualifier: string;
    }
  ): SchedulableTarget {
    const { qualifier, ...target } = args;
    const key = prPollTargetKey(
      runtime.handle.workspaceId,
      entry.ownerSessionId,
      args.repoFullName,
      args.kind,
      qualifier,
      args.remoteRepo
    );
    return {
      ...target,
      key,
      workspaceId: runtime.handle.workspaceId,
      ownerSessionId: entry.ownerSessionId,
      minIntervalMs:
        args.lane === 'high' || args.eventAtMs !== null
          ? this.deps.config.highIntervalMs
          : this.deps.config.lowMinIntervalMs,
      lastSuccessAtMs: this.state.targets[key]?.lastSuccessAtMs ?? null,
      lastAttemptAtMs: this.lastAttemptAtMs.get(key) ?? null,
    };
  }

  private enqueue(fn: () => Promise<void>): void {
    this.chain = this.chain.then(fn).catch((error: unknown) => {
      this.deps.logger.debug(`[pr-poller] Poll chain error: ${formatErrorMessage(error)}`);
    });
  }

  private clearWake(): void {
    if (this.wakeTimer) {
      clearTimeout(this.wakeTimer);
      this.wakeTimer = null;
    }
    this.wakeAtMs = null;
  }

  /**
   * Recompute the wake time from current facts. Every externally triggered
   * wake (start, workspace ready, presence, metadata) goes through here, and
   * `scheduleWakeAt` only ever moves a wake EARLIER — so an external trigger
   * can advance a wake but never jump a gate: a due batch whose scope is
   * frozen / out of tokens / cooling down contributes its availability time,
   * not `nowMs`. Without this, presence heartbeats and unrelated metadata
   * writes each buy a full wake that can only skip.
   */
  private scheduleWake(): void {
    if (!this.started) {
      return;
    }
    const nowMs = this.nowMs();
    const targets = this.buildTargets(nowMs);
    const gateHints: number[] = [];
    let dispatchableNow = false;
    for (const batch of planDueBatches(targets, nowMs)) {
      const known = this.knownScopeGate(batch, nowMs);
      if (known?.gate.gated) {
        gateHints.push(known.gate.availableAtMs);
        continue;
      }
      dispatchableNow = true;
    }
    // Already-due targets (fresh registration, restart catch-up) run now;
    // otherwise wake at the earliest future dueness or gate opening, capped.
    this.scheduleWakeAt(
      dispatchableNow ? nowMs : computeNextWakeAtMs(targets, gateHints, nowMs, MAX_WAKE_INTERVAL_MS)
    );
  }

  private scheduleWakeAt(atMs: number): void {
    if (!this.started) {
      return;
    }
    const delayMs = Math.max(0, atMs - this.nowMs());
    if (this.wakeAtMs !== null && this.wakeAtMs <= this.nowMs() + delayMs) {
      return;
    }
    this.clearWake();
    if (delayMs === 0) {
      // Due now: run on the poll chain directly instead of a 0-delay timer.
      // Cannot livelock — every dispatched batch stamps lastAttempt, so the
      // next wake computation moves into the future.
      this.enqueue(() => this.runWake());
      return;
    }
    this.wakeAtMs = this.nowMs() + delayMs;
    this.wakeTimer = setTimeout(() => {
      this.wakeTimer = null;
      this.wakeAtMs = null;
      this.enqueue(() => this.runWake());
    }, delayMs);
    this.wakeTimer.unref?.();
  }

  private async runWake(): Promise<void> {
    await this.applyLocalUnlinks();
    const nowMs = this.nowMs();
    const targets = this.buildTargets(nowMs);
    this.pruneState(targets);
    const deferredHints: number[] = [];
    // Gate whole scopes BEFORE the batch loop: a frozen/empty/cooling scope
    // blocks every repo it owns, so resolving each repo's credential only to
    // skip it is pure waste (and one log line per repo per wake).
    const remaining: PrPollBatchPlan[] = planDueBatches(targets, nowMs).filter(
      (batch) => !this.deferGatedBatch(batch, nowMs, deferredHints)
    );
    while (remaining.length > 0) {
      const batch = pickNextBatch(
        remaining,
        this.consecutiveHighDispatches,
        this.deps.config.lowLaneEveryNBatches,
        (candidate) => this.batchStatusStreak(candidate)
      );
      if (!batch) {
        break;
      }
      remaining.splice(remaining.indexOf(batch), 1);
      const result = await this.pollBatch(batch, deferredHints);
      if (result.dispatched) {
        this.consecutiveHighDispatches =
          batch.lane === 'high' ? this.consecutiveHighDispatches + 1 : 0;
        if (result.scope) {
          const streakKey = this.statusStreakKey(result.scope, batch.lane);
          const batchHasStatus = batch.targets.some((target) => target.kind === 'status');
          if (batchHasStatus) {
            this.consecutiveStatusDispatches.set(
              streakKey,
              (this.consecutiveStatusDispatches.get(streakKey) ?? 0) + 1
            );
          } else {
            this.consecutiveStatusDispatches.delete(streakKey);
          }
        }
      }
    }
    const afterMs = this.nowMs();
    const nextTargets = this.buildTargets(afterMs);
    this.deps.followPullRequests?.(selectPullRequestsToFollow(nextTargets, this.deps.config));
    this.scheduleWakeAt(
      computeNextWakeAtMs(nextTargets, deferredHints, afterMs, MAX_WAKE_INTERVAL_MS)
    );
  }

  /**
   * An unlink needs no provider query: drop unlinked URLs from the association
   * list of every owned Session that still holds one (fresh meta, ownership
   * revalidated). A failure leaves the URL in the list for the next wake;
   * readers already hide it.
   */
  private async applyLocalUnlinks(): Promise<void> {
    for (const runtime of this.workspaces.values()) {
      if (!runtime.ready) continue;
      for (const { sessionId, meta } of runtime.sessionMetas.values()) {
        if (meta.parentSessionId || meta.isArchived || !planUnlinkedRemoval(meta)) continue;
        try {
          const fresh = await runtime.handle.readOwnerMeta(sessionId);
          if (!fresh || fresh.isArchived || fresh.machineId !== runtime.handle.machineId) continue;
          const plan = planUnlinkedRemoval(fresh);
          if (!plan) continue;
          const patch: PrPollMetaPatch = {};
          if (plan.pullRequests) patch.pullRequests = plan.pullRequests;
          if (plan.pullRequestState) patch.pullRequestState = plan.pullRequestState;
          await runtime.handle.writeOwnerMeta(sessionId, patch);
          runtime.sessionMetas.set(sessionId, { sessionId, meta: { ...fresh, ...patch } });
          this.projectRuntimeEntries(runtime);
        } catch (error) {
          this.deps.logger.debug(
            `[pr-poller] Failed to remove unlinked PRs for session ${sessionId}: ${formatErrorMessage(error)}`
          );
        }
      }
    }
  }

  /**
   * Record that explicitly linked PRs could not be read (missing, no access, or
   * no credential). Only `prLinkCheck:*` keys are written, once per link generation.
   */
  private async recordUnreadableLinks(
    runtime: WorkspaceRuntime,
    targets: readonly SchedulableTarget[],
    urls?: ReadonlySet<string>
  ): Promise<void> {
    const byOwner = new Map<SessionId, string[]>();
    for (const target of targets) {
      const url = target.kind === 'status' && target.status.pendingLink ? target.status.url : null;
      if (!url || (urls && !urls.has(url))) continue;
      byOwner.set(target.ownerSessionId, [...(byOwner.get(target.ownerSessionId) ?? []), url]);
    }
    for (const [ownerSessionId, ownerUrls] of byOwner) {
      try {
        const fresh = await runtime.handle.readOwnerMeta(ownerSessionId);
        if (!fresh || fresh.isArchived || fresh.machineId !== runtime.handle.machineId) continue;
        const nowMs = this.nowMs();
        const linkChecks = ownerUrls.flatMap((url) => {
          const check = planPullRequestLinkCheck(fresh, url, nowMs);
          return check ? [check] : [];
        });
        if (linkChecks.length > 0)
          await runtime.handle.writeOwnerMeta(ownerSessionId, { linkChecks });
      } catch (error) {
        this.deps.logger.debug(
          `[pr-poller] Failed to record unreadable PR links for session ${ownerSessionId}: ${formatErrorMessage(error)}`
        );
      }
    }
  }

  /** Bound the persisted state to currently-enumerated targets of ready workspaces. */
  private pruneState(targets: readonly SchedulableTarget[]): void {
    this.pruneGateMemory(this.nowMs());
    const readyWorkspaceIds = new Set(
      Array.from(this.workspaces.values())
        .filter((runtime) => runtime.ready)
        .map((runtime) => runtime.handle.workspaceId)
    );
    const validKeys = new Set(targets.map((target) => target.key));
    for (const key of Object.keys(this.state.targets)) {
      const workspaceId = key.split('|')[0] ?? '';
      if (readyWorkspaceIds.has(workspaceId) && !validKeys.has(key)) {
        delete this.state.targets[key];
        this.deps.stateStore.deleteTarget(key);
      }
    }
    const validOwners = new Set<string>();
    for (const runtime of this.workspaces.values()) {
      if (!runtime.ready) {
        continue;
      }
      for (const entry of runtime.entries) {
        validOwners.add(`${runtime.handle.workspaceId}:${entry.ownerSessionId}`);
        for (const memberId of entry.projectMemberIds ?? [])
          validOwners.add(
            `${runtime.handle.workspaceId}:${discoveryOwnerKey(entry.ownerSessionId, memberId)}`
          );
      }
      for (const owner of runtime.confirmedAssociations.keys()) {
        if (!validOwners.has(`${runtime.handle.workspaceId}:${owner}`)) {
          runtime.confirmedAssociations.delete(owner);
        }
      }
    }
    for (const key of Object.keys(this.state.discoveryFingerprints)) {
      const workspaceId = key.split(':')[0] ?? '';
      if (readyWorkspaceIds.has(workspaceId) && !validOwners.has(key)) {
        delete this.state.discoveryFingerprints[key];
        this.deps.stateStore.deleteDiscoveryFingerprint(key);
      }
    }
    const liveRepoScopeKeys = new Set(
      targets.map((target) =>
        this.repoScopeKey(
          target.workspaceId,
          target.repoFullName,
          target.kind === 'status'
            ? target.status.nativeCredentials
            : target.discovery.nativeCredentials,
          target.remoteRepo
        )
      )
    );
    for (const key of this.lastObservedRepoScopes.keys()) {
      const workspaceId = key.split('|')[0] ?? '';
      if (readyWorkspaceIds.has(workspaceId) && !liveRepoScopeKeys.has(key)) {
        this.lastObservedRepoScopes.delete(key);
      }
    }
    if (this.consecutiveStatusDispatches.size > 0) {
      const activeScopes = new Set<string>(this.lastObservedRepoScopes.values());
      for (const known of this.knownRepoScopes.values()) {
        activeScopes.add(known.scope);
      }
      for (const key of this.consecutiveStatusDispatches.keys()) {
        const scope = key.slice(0, key.lastIndexOf('|'));
        if (!activeScopes.has(scope)) {
          this.consecutiveStatusDispatches.delete(key);
        }
      }
    }
  }

  /**
   * Both gate caches are keyed by repo/scope and are only ever valid for a
   * bounded window, so expired entries are dead weight: drop them on every
   * wake instead of letting a long-lived daemon accumulate one per repository
   * it has ever polled.
   */
  private pruneGateMemory(nowMs: number): void {
    for (const [key, known] of this.knownRepoScopes) {
      if (nowMs - known.observedAtMs >= SCOPE_MAPPING_TTL_MS) {
        this.knownRepoScopes.delete(key);
      }
    }
    for (const [key, untilMs] of this.scopeGateLogUntilMs) {
      if (nowMs >= untilMs) {
        this.scopeGateLogUntilMs.delete(key);
      }
    }
  }

  private statusStreakKey(scope: string, lane: PrPollLane): string {
    return `${scope}|${lane}`;
  }

  private batchStatusStreak(batch: PrPollBatchPlan): number {
    const scope = this.lastObservedRepoScopes.get(
      this.repoScopeKey(
        batch.workspaceId,
        batch.repoFullName,
        batch.nativeCredentials,
        batch.remoteRepo
      )
    );
    if (!scope) {
      return 0;
    }
    return this.consecutiveStatusDispatches.get(this.statusStreakKey(scope, batch.lane)) ?? 0;
  }

  /** Returns whether a provider request was actually dispatched and on which credential scope. */
  private async pollBatch(
    batch: PrPollBatchPlan,
    deferredHints: number[]
  ): Promise<{ dispatched: boolean; scope?: string }> {
    const { config, logger } = this.deps;
    const runtime = this.workspaces.get(batch.workspaceId);
    if (!runtime) {
      return { dispatched: false };
    }
    const provider =
      batch.remoteRepo.provider === 'gitlab' ? this.gitlabProvider : this.githubProvider;
    const nowMs = this.nowMs();
    const repoId = pollRepoIdentity(batch.repoFullName, batch.remoteRepo);

    if (!provider) {
      this.markAttempt(batch.targets, nowMs);
      deferredHints.push(nowMs + CREDENTIAL_RETRY_MS);
      await this.recordUnreadableLinks(runtime, batch.targets);
      return { dispatched: false };
    }

    const credential = await provider.resolveCredential(batch, runtime.handle);
    if (!credential) {
      if (nowMs - runtime.lastCredentialLogAtMs >= CREDENTIAL_LOG_THROTTLE_MS) {
        runtime.lastCredentialLogAtMs = nowMs;
        logger.debug(
          `[pr-poller] No ${provider.label} credential for ${repoId} (workspace ${batch.workspaceId}); retrying in ${CREDENTIAL_RETRY_MS / 1000}s`
        );
      }
      this.markAttempt(batch.targets, nowMs);
      deferredHints.push(nowMs + CREDENTIAL_RETRY_MS);
      await this.recordUnreadableLinks(runtime, batch.targets);
      return { dispatched: false };
    }
    this.rememberRepoScope(batch, credential.credentialScope, nowMs);

    const gate = this.preflightScope(credential, repoId, deferredHints);
    if (!gate) {
      this.counters.skips += 1;
      return { dispatched: false };
    }

    const prepared = provider.prepareBatch(batch, config.maxAliasesPerQuery);
    if (!prepared) {
      logger.debug(`[pr-poller] Malformed or empty batch for "${repoId}"; skipping batch`);
      this.markAttempt(batch.targets, nowMs);
      return { dispatched: false };
    }
    if (prepared.truncatedCount > 0) {
      logger.debug(
        `[pr-poller] Alias budget reached for ${repoId}; truncated targets stay due for the next batch`
      );
    }

    const includedQuery: IncludedBatchQuery = {
      includedPrNumbers: prepared.includedPrNumbers,
      includedBranches: prepared.includedBranches,
    };

    // Only targets whose aliases actually entered the query are "attempted";
    // truncated ones keep their dueness and form the next batch (no silent
    // starvation of the tail).
    this.markAttempt(this.includedTargets(batch, includedQuery), nowMs);
    let activeCredential = credential;
    let outcome = await prepared.execute(credential.token);
    this.counters.calls += 1;
    let outcomeScope = gate.scope;
    let outcomeCooldownKey = gate.cooldownKey;
    if (outcome.kind === 'token-invalid') {
      // Invalidate, re-fetch, retry once before entering cooldown. The
      // replacement credential may belong to a DIFFERENT scope: it must pass
      // that scope's own freeze/bucket/cooldown gates, and quota must be
      // charged to the scope that actually made the call.
      provider.invalidateCredential(batch, runtime.handle, credential);
      const retried = await provider.resolveCredential(batch, runtime.handle);
      if (retried && retried.token !== credential.token) {
        this.rememberRepoScope(batch, retried.credentialScope, this.nowMs());
        const retryGate = this.preflightScope(retried, repoId, deferredHints);
        if (!retryGate) {
          this.counters.skips += 1;
          return { dispatched: true, scope: gate.scope };
        }
        activeCredential = retried;
        outcome = await prepared.execute(retried.token);
        this.counters.calls += 1;
        outcomeScope = retryGate.scope;
        outcomeCooldownKey = retryGate.cooldownKey;
      }
    }
    await this.handleOutcome(
      runtime,
      batch,
      includedQuery,
      outcomeScope,
      outcomeCooldownKey,
      outcome,
      deferredHints
    );
    if (
      batch.remoteRepo.provider === 'github' &&
      outcome.kind === 'success' &&
      this.deps.client.executeWorkflows &&
      runtime.handle.recordWorkflowObservations
    ) {
      const observations = [
        ...outcome.batch.pullRequests.flatMap((item) => (item.ok && item.pr ? [item.pr] : [])),
        ...outcome.batch.discoveries.flatMap((item) => (item.ok ? item.prs : [])),
      ];
      const heads = new Map<string, SessionId[]>();
      const workflowOwners = runtime.handle.workflowObservationOwners?.();
      for (const ownerId of new Set(batch.targets.map((target) => target.ownerSessionId))) {
        if (!workflowOwners?.has(ownerId)) continue;
        const meta = await runtime.handle.readOwnerMeta(ownerId);
        if (!meta || meta.machineId !== runtime.handle.machineId || meta.isArchived) continue;
        const head = selectWorkflowHead(meta, batch.repoFullName, observations);
        if (head) heads.set(head, [...(heads.get(head) ?? []), ownerId]);
      }
      for (const [head, owners] of heads) {
        // Actions denial must not disable ordinary PR observation; credentials still share quota.
        const workflowsGate = this.preflightScope(
          activeCredential,
          `${batch.repoFullName}#actions`,
          deferredHints
        );
        if (!workflowsGate) break;
        const workflows = await this.deps.client.executeWorkflows(
          batch.repoFullName,
          head,
          activeCredential.token
        );
        this.counters.calls += 1;
        if (workflows.kind === 'token-invalid') {
          provider.invalidateCredential(batch, runtime.handle, activeCredential);
        }
        await this.handleOutcome(
          runtime,
          { ...batch, targets: [] },
          includedQuery,
          workflowsGate.scope,
          workflowsGate.cooldownKey,
          workflows,
          deferredHints
        );
        if (workflows.kind !== 'success') continue;
        for (const ownerId of owners) {
          try {
            const meta = await runtime.handle.readOwnerMeta(ownerId);
            if (
              !meta ||
              meta.machineId !== runtime.handle.machineId ||
              meta.isArchived ||
              selectWorkflowHead(meta, batch.repoFullName, observations) !== head
            )
              continue;
            await runtime.handle.recordWorkflowObservations(
              meta,
              batch.repoFullName,
              head,
              workflows.batch.workflowRuns ?? [],
              workflows.batch.workflowGap ?? true,
              this.nowMs()
            );
          } catch (cause) {
            logger.warn('[pr-poller] Workflow observation publication failed', cause);
          }
        }
      }
    }
    return { dispatched: true, scope: outcomeScope };
  }

  private includedTargets(batch: PrPollBatchPlan, query: IncludedBatchQuery): SchedulableTarget[] {
    return batch.targets.filter((target) =>
      target.kind === 'status'
        ? query.includedPrNumbers.has(target.status.prNumber)
        : query.includedBranches.has(target.discovery.branch)
    );
  }

  private markAttempt(targets: readonly SchedulableTarget[], nowMs: number): void {
    for (const target of targets) {
      this.lastAttemptAtMs.set(target.key, nowMs);
    }
  }

  /**
   * Check the persisted repo cooldown and shared credential quota immediately
   * before a GitHub call. Pure quota decisions on the in-memory state; pure
   * refill is a time function and is not written through (spend/freeze are).
   */
  private preflightScope(
    credential: Pick<ResolvedGitHubCredential | ResolvedPollCredential, 'credentialScope'>,
    repoIdentity: string,
    deferredHints: number[]
  ): { scope: string; cooldownKey: string } | null {
    const nowMs = this.nowMs();
    const scope = credential.credentialScope;
    const gate = this.scopeGate(scope, repoIdentity, nowMs);
    this.state.scopes[scope] = gate.quota;
    if (gate.gated) {
      this.logScopeGate(scope, repoIdentity, gate, nowMs);
      deferredHints.push(gate.availableAtMs);
      return null;
    }
    return { scope, cooldownKey: `${scope}:${repoIdentity}` };
  }

  private scopeGate(scope: string, repoIdentity: string, nowMs: number): PrPollScopeGate {
    return evaluateScopeGate({
      quota: this.state.scopes[scope],
      repoCooldown: this.state.repoCooldowns[`${scope}:${repoIdentity}`],
      nowMs,
      config: this.deps.config,
    });
  }

  private repoScopeKey(
    workspaceId: string,
    repoFullName: string,
    nativeCredentials = false,
    remoteRepo?: RemoteRepoRef
  ): string {
    return `${workspaceId}|${pollRepoIdentity(repoFullName, remoteRepo)}|${nativeCredentials}`;
  }

  /**
   * Gate a batch by the scope its credential resolved to LAST time, without
   * resolving anything. Returns null when that mapping is unknown or older
   * than `SCOPE_MAPPING_TTL_MS` — then the batch must take the real path, so a
   * newly available credential (possibly on a different, ungated scope) can
   * never be locked out by a stale mapping.
   */
  private knownScopeGate(
    batch: PrPollBatchPlan,
    nowMs: number
  ): { scope: string; gate: PrPollScopeGate } | null {
    const repoId = pollRepoIdentity(batch.repoFullName, batch.remoteRepo);
    const known = this.knownRepoScopes.get(
      this.repoScopeKey(
        batch.workspaceId,
        batch.repoFullName,
        batch.nativeCredentials,
        batch.remoteRepo
      )
    );
    if (!known || nowMs - known.observedAtMs >= SCOPE_MAPPING_TTL_MS) {
      return null;
    }
    return { scope: known.scope, gate: this.scopeGate(known.scope, repoId, nowMs) };
  }

  private rememberRepoScope(batch: PrPollBatchPlan, scope: string, nowMs: number): void {
    const key = this.repoScopeKey(
      batch.workspaceId,
      batch.repoFullName,
      batch.nativeCredentials,
      batch.remoteRepo
    );
    this.knownRepoScopes.set(key, {
      scope,
      observedAtMs: nowMs,
    });
    this.lastObservedRepoScopes.set(key, scope);
  }

  private deferGatedBatch(batch: PrPollBatchPlan, nowMs: number, deferredHints: number[]): boolean {
    const known = this.knownScopeGate(batch, nowMs);
    if (!known?.gate.gated) {
      return false;
    }
    this.logScopeGate(known.scope, batch.repoFullName, known.gate, nowMs);
    deferredHints.push(known.gate.availableAtMs);
    this.counters.skips += 1;
    return true;
  }

  /**
   * One skip log per `(scope, reason)` per gate window. An exhausted bucket is
   * the STEADY state for a handful of repos on one credential, so logging per
   * repo per wake produced thousands of identical lines a day and hid
   * everything else; the window ends exactly when the gate can next open.
   */
  private logScopeGate(
    scope: string,
    repoFullName: string,
    gate: Extract<PrPollScopeGate, { gated: true }>,
    nowMs: number
  ): void {
    if (gate.reason === 'repo-cooldown') {
      // Already logged with its backoff when the cooldown was entered.
      return;
    }
    const key = `${scope}|${gate.reason}`;
    if (nowMs < (this.scopeGateLogUntilMs.get(key) ?? 0)) {
      return;
    }
    this.scopeGateLogUntilMs.set(key, gate.availableAtMs);
    const until = new Date(gate.availableAtMs).toISOString();
    this.deps.logger.debug(
      gate.reason === 'frozen'
        ? `[pr-poller] Scope ${scope} is frozen; skipping ${repoFullName} and every other repo on this scope until ${until}`
        : `[pr-poller] Bucket empty for scope ${scope}; skipping ${repoFullName} and every other repo on this scope until refill at ${until}`
    );
  }

  private async handleOutcome(
    runtime: WorkspaceRuntime,
    batch: PrPollBatchPlan,
    query: IncludedBatchQuery,
    scope: string,
    cooldownKey: string,
    outcome: PrPollQueryOutcome,
    deferredHints: number[]
  ): Promise<void> {
    const { config, logger } = this.deps;
    const nowMs = this.nowMs();
    const quota =
      this.state.scopes[scope] ?? refillScopeQuota(fullScopeQuota(nowMs, config), nowMs, config);

    switch (outcome.kind) {
      case 'success': {
        const cost = outcome.batch.rateLimit?.cost ?? 1;
        this.counters.pointsSpent += cost;
        let nextQuota = spendScopeQuota(refillScopeQuota(quota, nowMs, config), cost, config);
        if (outcome.batch.rateLimit) {
          nextQuota = applyProviderSafetyFloor(
            nextQuota,
            outcome.batch.rateLimit,
            nowMs,
            config,
            DEFAULT_RATE_LIMIT_FREEZE_MS
          );
          if (nextQuota.frozenUntilMs !== quota.frozenUntilMs) {
            logger.debug(
              `[pr-poller] Scope ${scope} remaining ${outcome.batch.rateLimit.remaining}/${outcome.batch.rateLimit.limit}; freezing until ${new Date(nextQuota.frozenUntilMs ?? 0).toISOString()}`
            );
          }
        }
        this.state.scopes[scope] = nextQuota;
        this.deps.stateStore.upsertScope(scope, nextQuota);
        if (this.state.repoCooldowns[cooldownKey]) {
          delete this.state.repoCooldowns[cooldownKey];
          this.deps.stateStore.deleteRepoCooldown(cooldownKey);
        }
        for (const { pr } of outcome.batch.pullRequests) {
          const attachedPr = pr ? this.attachedPrs.get(pr.url) : undefined;
          if (pr && attachedPr) attachedPr.headBranch = pr.headRefName;
        }
        const ownerResults = await this.applyResults(runtime, batch, outcome.batch);
        const fingerprintChanged = this.markRefreshedTargets(
          batch,
          query,
          outcome.batch,
          ownerResults,
          nowMs
        );
        if (fingerprintChanged) {
          // A discovery-only success updates no metadata, so no meta event
          // re-derives the entries — refresh them here so a terminal owner
          // whose context is now fingerprinted goes idle immediately.
          this.refreshRuntimeFingerprintProjection(runtime);
        }
        break;
      }
      case 'rate-limited': {
        const frozenUntilMs = outcome.resetAtMs ?? nowMs + DEFAULT_RATE_LIMIT_FREEZE_MS;
        const frozen = { ...quota, frozenUntilMs };
        this.state.scopes[scope] = frozen;
        this.deps.stateStore.upsertScope(scope, frozen);
        logger.debug(
          `[pr-poller] Rate limited on ${batch.repoFullName}; freezing scope ${scope} until ${new Date(frozenUntilMs).toISOString()}`
        );
        deferredHints.push(frozenUntilMs);
        break;
      }
      case 'repo-not-found-or-forbidden':
      case 'token-invalid': {
        if (outcome.kind === 'repo-not-found-or-forbidden')
          await this.recordUnreadableLinks(runtime, batch.targets);
        const next = nextRepoCooldown(
          this.state.repoCooldowns[cooldownKey],
          outcome.kind,
          nowMs,
          config
        );
        this.state.repoCooldowns[cooldownKey] = next;
        this.deps.stateStore.upsertRepoCooldown(cooldownKey, next);
        logger.debug(
          `[pr-poller] ${outcome.kind} on ${batch.repoFullName} (failure ${next.consecutiveFailures}); ` +
            `next probe at ${new Date(next.nextRetryAtMs).toISOString()}: ${outcome.message}`
        );
        deferredHints.push(next.nextRetryAtMs);
        break;
      }
      case 'network-error': {
        logger.debug(
          `[pr-poller] Network error polling ${batch.repoFullName}; retrying after the attempt floor: ${outcome.message}`
        );
        break;
      }
    }
  }

  /**
   * Commit success stamps AFTER effects: a target counts as refreshed only
   * when (a) its aliases were actually included in the query, (b) the
   * provider result for them was valid (`ok` — a malformed alias is a
   * target-local failure, never a confirmed empty), and (c) every effect the
   * owner's round required (association, metadata write-back) succeeded.
   * A discovery success also records the owner's context fingerprint
   * (idle-terminal). Returns whether any fingerprint changed.
   */
  private markRefreshedTargets(
    batch: PrPollBatchPlan,
    query: IncludedBatchQuery,
    parsed: ParsedPrPollBatch,
    ownerResults: ReadonlyMap<SessionId, OwnerEffectResult>,
    nowMs: number
  ): boolean {
    let fingerprintChanged = false;
    for (const target of this.includedTargets(batch, query)) {
      const effects = ownerResults.get(target.ownerSessionId);
      if (target.kind === 'status') {
        const prNumber = target.status.prNumber;
        const entry = parsed.pullRequests.find((candidate) => candidate.prNumber === prNumber);
        if (!entry?.ok || !effects?.statusOk) {
          continue;
        }
      } else {
        const branch = target.discovery.branch;
        const entry = parsed.discoveries.find((candidate) => candidate.branch === branch);
        if (!entry?.ok || !effects?.discoveryOk) {
          continue;
        }
        const fingerprintKey = `${target.workspaceId}:${discoveryOwnerKey(target.ownerSessionId, target.discovery.memberId)}`;
        const fingerprint = computeDiscoveryFingerprint(
          target.repoFullName,
          branch,
          target.discovery.activityAtMs ?? null,
          target.remoteRepo
        );
        if (this.state.discoveryFingerprints[fingerprintKey] !== fingerprint) {
          this.state.discoveryFingerprints[fingerprintKey] = fingerprint;
          this.deps.stateStore.upsertDiscoveryFingerprint(fingerprintKey, fingerprint);
          fingerprintChanged = true;
        }
      }
      this.state.targets[target.key] = { lastSuccessAtMs: nowMs };
      this.deps.stateStore.upsertTarget(target.key, { lastSuccessAtMs: nowMs });
    }
    return fingerprintChanged;
  }

  private async applyResults(
    runtime: WorkspaceRuntime,
    batch: PrPollBatchPlan,
    results: ParsedPrPollBatch
  ): Promise<Map<SessionId, OwnerEffectResult>> {
    const owners = new Map<SessionId, SchedulableTarget[]>();
    for (const target of batch.targets) {
      const list = owners.get(target.ownerSessionId);
      if (list) {
        list.push(target);
      } else {
        owners.set(target.ownerSessionId, [target]);
      }
    }
    const ownerResults = new Map<SessionId, OwnerEffectResult>();
    for (const [ownerSessionId, targets] of owners) {
      const observations: PrObservation[] = [];
      const discovered: PrObservation[] = [];
      const linked: PrObservation[] = [];
      const unreadableLinks: string[] = [];
      let queriedBranch: string | null = null;
      let memberId: string | undefined;
      for (const target of targets) {
        if (target.kind === 'status') {
          if (target.status.pendingLink) {
            const result = results.pullRequests.find(
              (candidate) => candidate.prNumber === target.status.prNumber
            );
            // The provider's own URL becomes the association entry; a confirmed
            // null is unreadable and never becomes an association.
            if (result?.pr) linked.push(result.pr);
            else if (result?.ok) unreadableLinks.push(target.status.url);
          } else {
            const result = results.pullRequests.find(
              (candidate) => candidate.prNumber === target.status.prNumber && candidate.pr
            );
            if (result?.pr) {
              // Key the observation by the meta-side URL (upsert identity).
              observations.push({ ...result.pr, url: target.status.url });
            }
          }
        } else {
          const branch = target.discovery.branch;
          queriedBranch = branch;
          memberId = target.discovery.memberId;
          const discovery = results.discoveries.find((candidate) => candidate.branch === branch);
          for (const pr of discovery?.prs ?? []) {
            discovered.push(pr);
          }
        }
      }
      ownerResults.set(
        ownerSessionId,
        await this.applyOwner(runtime, ownerSessionId, batch.repoFullName, {
          observations,
          discovered,
          linked,
          queriedBranch,
          memberId,
          remoteRepo: batch.remoteRepo,
        })
      );
      if (unreadableLinks.length > 0)
        await this.recordUnreadableLinks(runtime, targets, new Set(unreadableLinks));
    }
    return ownerResults;
  }

  private async applyOwner(
    runtime: WorkspaceRuntime,
    ownerSessionId: SessionId,
    repoFullName: string,
    args: {
      observations: PrObservation[];
      discovered: PrObservation[];
      /** Provider-confirmed explicitly linked PRs not yet associated. */
      linked?: PrObservation[];
      queriedBranch: string | null;
      memberId?: string;
      remoteRepo: RemoteRepoRef;
    }
  ): Promise<OwnerEffectResult> {
    const { logger } = this.deps;
    const failed: OwnerEffectResult = { statusOk: false, discoveryOk: false };
    const knownInstances = this.deps.gitHostService?.listDescriptors() ?? [];
    // Hosted GitHub webhook linkage applies strictly to GitHub, never GitLab.
    const githubRepo = args.remoteRepo.provider === 'github' ? args.remoteRepo : null;
    const associatePullRequest = githubRepo ? runtime.handle.associatePullRequest : null;
    const matchesContext = (context: {
      repoFullName: string | null;
      remoteRepo: RemoteRepoRef | null;
      branch: string | null;
    }) =>
      (context.remoteRepo
        ? remoteReposEqual(context.remoteRepo, args.remoteRepo)
        : context.repoFullName === repoFullName) && context.branch === args.queriedBranch;
    try {
      // Fresh meta is the write predicate — never a cache. Missing/tombstoned
      // meta means the session was deleted mid-poll, and an archived or
      // machine-migrated owner is no longer this daemon's to write: never
      // write meta or associate for it (the endpoint does not validate
      // session existence).
      let freshMeta = await runtime.handle.readOwnerMeta(ownerSessionId);
      if (!freshMeta || freshMeta.isArchived || freshMeta.machineId !== runtime.handle.machineId) {
        return failed;
      }
      // Context revalidation: results were fetched for `(remoteRepo,
      // queriedBranch)`. A repo/branch switch while the request was in flight
      // invalidates the DISCOVERY results (they belong to the old context);
      // status observations stay valid (URL-keyed, branch-independent).
      const freshContext = projectMemberRepositoryContext(
        freshMeta,
        args.memberId,
        repoFullName,
        args.remoteRepo
      );
      const contextUnchanged = args.queriedBranch === null || matchesContext(freshContext);
      const discovered = contextUnchanged ? args.discovered : [];
      let discoveryOk = contextUnchanged;

      const newlyAssociated: PrObservation[] = [];
      const associationPlan = planAssociation({
        meta: freshMeta,
        ...(freshMeta.projectRun ? { repoFullName, remoteRepo: args.remoteRepo } : {}),
        knownInstances,
        observations: args.observations,
        discovered,
        runtimeBranch: freshContext.branch,
        confirmedAssociationUrls: associatePullRequest
          ? (runtime.confirmedAssociations.get(ownerSessionId) ?? new Set())
          : undefined,
      });
      if (associationPlan) {
        const observation = discovered.find((pr) => pr.url === associationPlan.url);
        let associated =
          !associatePullRequest ||
          (runtime.confirmedAssociations.get(ownerSessionId)?.has(associationPlan.url) ?? false);
        try {
          if (!associated && associatePullRequest && githubRepo)
            associated = await associatePullRequest({
              repo: githubRepo,
              repoFullName,
              prNumber: associationPlan.prNumber,
              prUrl: associationPlan.url,
              branch: freshContext.branch ?? '',
              status: associationPlan.status,
              ownerSessionId,
            });
        } catch (error) {
          logger.debug(
            `[pr-poller] Webhook association failed for ${associationPlan.url}: ${formatErrorMessage(error)}`
          );
        }
        if (associated) {
          runtime.confirmedAssociations.set(
            ownerSessionId,
            new Set([
              ...(runtime.confirmedAssociations.get(ownerSessionId) ?? []),
              associationPlan.url,
            ])
          );
        } else {
          discoveryOk = false;
          // An earlier empty discovery must not make a newly published terminal
          // PR idle while its webhook association still needs retrying.
          const key = `${runtime.handle.workspaceId}:${discoveryOwnerKey(ownerSessionId, args.memberId)}`;
          delete this.state.discoveryFingerprints[key];
          this.deps.stateStore.deleteDiscoveryFingerprint(key);
        }
        if (observation) {
          if (!(freshMeta.pullRequests ?? []).some((pr) => pr.url === observation.url))
            this.counters.discoveries += 1;
          logger.debug(
            `[pr-poller] Discovered PR #${associationPlan.prNumber} (${associationPlan.status}) for session ${ownerSessionId}; observation accepted`
          );
          // Repository read access proves the summary. Hosted webhook linkage
          // is a separate effect and must not hide an observed PR from the UI.
          freshMeta = await runtime.handle.readOwnerMeta(ownerSessionId);
          if (
            !freshMeta ||
            freshMeta.isArchived ||
            freshMeta.machineId !== runtime.handle.machineId
          ) {
            return failed;
          }
          const publicationContext = projectMemberRepositoryContext(
            freshMeta,
            args.memberId,
            repoFullName,
            args.remoteRepo
          );
          if (!matchesContext(publicationContext)) return failed;
          newlyAssociated.push(observation);
        }
      }

      // Explicit links: the provider confirmed the PR by number. Revalidate the
      // link on fresh meta (an unlink while the query ran wins), then publish
      // it and run the same hosted webhook linkage as a discovered PR. Linkage
      // failure is retried on later rounds while the PR is open.
      for (const observation of args.linked ?? []) {
        if (
          !isPullRequestExplicitlyLinked(freshMeta, observation.url) ||
          newlyAssociated.some((pr) => pr.url === observation.url)
        )
          continue;
        newlyAssociated.push(observation);
        this.counters.discoveries += 1;
        logger.debug(
          `[pr-poller] Linked PR #${observation.number} (${observation.status}) for session ${ownerSessionId}`
        );
      }
      if (associatePullRequest && githubRepo) {
        const linkedOpen = [...(args.linked ?? []), ...args.observations].filter(
          (pr) =>
            (pr.status === 'open' || pr.status === 'draft') &&
            isPullRequestExplicitlyLinked(freshMeta, pr.url) &&
            !runtime.confirmedAssociations.get(ownerSessionId)?.has(pr.url)
        );
        for (const pr of linkedOpen) {
          let associated = false;
          try {
            associated = await associatePullRequest({
              repo: githubRepo,
              repoFullName,
              prNumber: pr.number,
              prUrl: pr.url,
              branch: pr.headRefName,
              status: pr.status,
              ownerSessionId,
            });
          } catch (error) {
            logger.debug(
              `[pr-poller] Webhook association failed for ${pr.url}: ${formatErrorMessage(error)}`
            );
          }
          if (associated)
            runtime.confirmedAssociations.set(
              ownerSessionId,
              new Set([...(runtime.confirmedAssociations.get(ownerSessionId) ?? []), pr.url])
            );
        }
      }

      // Owner facts scope per member Session, owner first.
      const memberMetas = [
        freshMeta,
        ...Array.from(runtime.sessionMetas.values())
          .filter(
            (alive) =>
              alive.sessionId !== ownerSessionId && alive.meta.parentSessionId === ownerSessionId
          )
          .map((alive) => alive.meta),
      ];
      const recordedByUrl = new Map<string, PrObservation>();
      for (const observation of [...args.observations, ...discovered, ...newlyAssociated]) {
        recordedByUrl.set(observation.url, observation);
      }
      await runtime.handle.recordObservations?.(
        freshMeta,
        repoFullName,
        [...recordedByUrl.values()],
        this.nowMs(),
        memberMetas
      );
      const plan = planPullRequestMetaWrite({
        meta: freshMeta,
        ...(freshMeta.projectRun ? { repoFullName, remoteRepo: args.remoteRepo } : {}),
        knownInstances,
        observations: [...args.observations, ...discovered],
        newlyAssociated,
        runtimeBranch: freshContext.branch,
        nowSec: Math.floor(this.nowMs() / 1000),
      });
      if (plan) {
        const patch: PrPollMetaPatch = { lifecycle: plan.lifecycle };
        if (plan.pullRequests) {
          patch.pullRequests = plan.pullRequests;
        }
        if (plan.pullRequestState) {
          patch.pullRequestState = plan.pullRequestState;
        }
        await runtime.handle.writeOwnerMeta(ownerSessionId, patch);
        await runtime.handle.onPullRequestMetaWritten?.();
        this.counters.corrections += plan.changedStatusUrls.length;
        for (const url of plan.changedStatusUrls) {
          logger.debug(
            `[pr-poller] poll corrected stale PR status (workspace=${runtime.handle.workspaceId} session=${ownerSessionId} url=${url})`
          );
        }
        if (plan.changedStateUrls.length > 0 || plan.removedStateUrls.length > 0) {
          logger.debug(
            `[pr-poller] PR state updated for session ${ownerSessionId}: ` +
              `${plan.changedStateUrls.length} written, ${plan.removedStateUrls.length} removed, ` +
              `${plan.prunedStateUrls.length} pruned`
          );
        }
      }
      return { statusOk: true, discoveryOk };
    } catch (error) {
      logger.debug(
        `[pr-poller] Failed to apply poll results for session ${ownerSessionId}: ${formatErrorMessage(error)}`
      );
      return failed;
    }
  }
}
