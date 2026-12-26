import { Context, Effect, Exit, Layer, Scope } from 'effect';
import { platformLayer, type PlatformFacadeOptions } from '@/platform/process-options';
import type { Logger } from '@/utils/logger';
import { getDefaultGitHostService, type GitHostService } from '@/lib/git-hosts';
import type { PrPollerConfig } from './pr-poller-config';
import type { PrPollerStateStore } from './pr-poller-state';
import { GitHubGraphQlClient } from './github-graphql-client';
import { makePrEventListeners } from './pr-event-listeners';
import { PrPollScheduler, type PrPollSchedulerCounters } from './pr-poll-scheduler';
import type { PrPollerWorkspaceHandle } from './pr-poller-workspace';

/**
 * `PrStatusPoller` — fleet-level daemon service that reconciles PR
 * lifecycle + CI rollup + merge/conflict state for this machine's sessions
 * via batched GitHub GraphQL (spec `specs/pr-status-reconciler.md`).
 *
 * Constructed in `LodyFleet.start()`, stopped in `shutdown()`; workspace
 * runtimes register/unregister as they come and go (they are fact sources
 * and write-back destinations — nothing more). Priority comes from viewing
 * presence and `lastMessageAt` activity; there is no turn-end hook. The
 * Effect Tag/Layer is the service definition; `start`/`stop`/`isStarted`
 * are Effects, while the fleet-facing wiring methods are plain boundary
 * calls (the fleet is not Effect-based — interop per
 * `context/cli-effect-ts.md`).
 */
export interface PrStatusPollerShape {
  readonly config: PrPollerConfig;
  readonly stateStore: PrPollerStateStore;
  /** Idempotent. A disabled poller (`LODY_PR_POLL_DISABLED=1`) stays stopped. */
  readonly start: Effect.Effect<void>;
  /** Polling stops at once; completes when the event listener processes are gone. */
  readonly stop: Effect.Effect<void>;
  readonly isStarted: Effect.Effect<boolean>;
  /** Register a running workspace runtime; no-op when disabled/stopped. */
  registerWorkspace(handle: PrPollerWorkspaceHandle): void;
  unregisterWorkspace(workspaceId: string): void;
  /** Observability counters. */
  counters(): PrPollSchedulerCounters;
}

export class PrStatusPoller extends Context.Service<PrStatusPoller, PrStatusPollerShape>()(
  'lody/PrStatusPoller'
) {}

export type PrStatusPollerDeps = {
  config: PrPollerConfig;
  stateStore: PrPollerStateStore;
  logger: Logger;
  /** Injectable for tests; defaults to a real client tuned by config. */
  client?: Pick<GitHubGraphQlClient, 'executeBatch'>;
  gitHostService?: GitHostService;
  /** Injectable for tests; runs the `gh` event listeners. */
  nodeProcess?: PlatformFacadeOptions['nodeProcess'];
  nowMs?: () => number;
};

export const makePrStatusPoller = (deps: PrStatusPollerDeps): PrStatusPollerShape => {
  const gitHostService = deps.gitHostService ?? getDefaultGitHostService();
  let followPullRequests: (prUrls: ReadonlySet<string>) => void = () => {};
  const scheduler = new PrPollScheduler({
    config: deps.config,
    stateStore: deps.stateStore,
    logger: deps.logger,
    client:
      deps.client ??
      new GitHubGraphQlClient({
        logger: deps.logger,
        timeoutMs: deps.config.fetchTimeoutMs,
        concurrency: deps.config.fetchConcurrency,
      }),
    gitHostService,
    followPullRequests: (prUrls) => followPullRequests(prUrls),
    ...(deps.nowMs ? { nowMs: deps.nowMs } : {}),
  });

  // Single-fiber lifecycle (fleet start/shutdown) — a plain flag suffices.
  let started = false;
  let unsubscribeGitHosts: (() => void) | null = null;
  let listenerScope: Scope.Closeable | null = null;

  const start = Effect.gen(function* () {
    if (started) {
      return;
    }
    if (!deps.config.enabled) {
      deps.logger.debug('[pr-poller] PR status poller is disabled (LODY_PR_POLL_DISABLED)');
      return;
    }
    started = true;
    deps.logger.debug(
      `[pr-poller] Starting PR reconciler (high=${deps.config.highIntervalMs}ms, ` +
        `lowStatus=${deps.config.lowStatusIntervalMs}ms, lowDiscovery=${deps.config.lowDiscoveryIntervalMs}ms, ` +
        `bucket=${deps.config.bucketCapacityPoints}pts+${deps.config.bucketRefillPointsPerMinute}/min, ` +
        `eventListeners=${deps.config.maxEventListeners})`
    );
    listenerScope = yield* Scope.make();
    const listeners = yield* makePrEventListeners({
      logger: deps.logger,
      onSignal: (prUrl, signal) => scheduler.onPullRequestSignal(prUrl, signal),
    }).pipe(
      Effect.provide(platformLayer({ logger: deps.logger, nodeProcess: deps.nodeProcess })),
      Scope.provide(listenerScope)
    );
    followPullRequests = listeners.follow;
    scheduler.start();
    unsubscribeGitHosts = gitHostService.onChange(() => scheduler.wakeNow());
  });

  const stop = Effect.gen(function* () {
    if (!started) {
      return;
    }
    started = false;
    unsubscribeGitHosts?.();
    unsubscribeGitHosts = null;
    scheduler.stop();
    if (listenerScope) yield* Scope.close(listenerScope, Exit.void);
    deps.logger.debug('[pr-poller] PR status poller stopped');
  });

  return {
    config: deps.config,
    stateStore: deps.stateStore,
    start,
    stop,
    isStarted: Effect.sync(() => started),
    registerWorkspace: (handle) => {
      if (started) {
        scheduler.registerWorkspace(handle);
      } else if (deps.config.enabled) {
        // Ordering bug guard: an enabled poller must be started before
        // workspace runtimes connect (see LodyFleet.start). A dropped
        // registration silently disables all polling for that workspace.
        deps.logger.warn(
          `[pr-poller] registerWorkspace(${handle.workspaceId}) before start — registration dropped`
        );
      }
    },
    unregisterWorkspace: (workspaceId) => scheduler.unregisterWorkspace(workspaceId),
    counters: () => scheduler.counters,
  };
};

export const layerPrStatusPoller = (deps: PrStatusPollerDeps): Layer.Layer<PrStatusPoller> =>
  Layer.succeed(PrStatusPoller, makePrStatusPoller(deps));
