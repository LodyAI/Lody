import { withTimeout } from '@/lib/loro/timeout-utils';
import { isSessionCollaborationStopped } from '@lody/shared';
import { Effect, Exit, Layer, ManagedRuntime } from 'effect';
import { randomUUID } from 'node:crypto';
import { watch, type FSWatcher } from 'node:fs';
import path from 'node:path';
import { CoordinatorScope, type CoordinatorWorkflow } from './coordinator-workflow';
import { operationInboxLegacy, type OperationInboxLegacy } from './inbox/legacy';
import type { InboxBatch } from './inbox/model';
import { coordinatorSessionsLayer } from './platform/coordinator-sessions';
import { operationRepositoryLayer, ownedDatabaseLayer } from './platform/operations';

import type { RepoWatchHandle } from 'loro-repo';

import {
  buildMissingEmail,
  getServerNow,
  getSessionRoomId,
  isLoroRepoDocDeleted,
  type LodyOperationItemResult,
  type MachineId,
  type SessionId,
  type SessionMeta,
  type StoredLodyOperation,
  type WorkspaceId,
} from '@lody/shared';

import type { LoroDocumentManager } from '@/lib/loro/doc';
import type { SessionDispatchWatcher } from '@/session/session-dispatch-watcher';
import type { SessionExecutionService } from '@/session/session-execution-service';
import type { SessionUserResolver } from '@/session/session-user-resolver';
import type { Logger } from '@/utils/logger';
import { TURN_BUDGETS } from '@/session/turn-budgets';

import {
  type BotCursorStorePort,
  getLodyOperationStorePath,
  LodyOperationStore,
  LodyOperationStoreError,
} from './operation-store';

const WORKER_BOOT_ID = randomUUID();
const STORE_WATCH_RETRY_INITIAL_MS = 30_000;
const STORE_WATCH_RETRY_MAX_MS = 600_000;

type OperationStoreWatchHandle = Pick<FSWatcher, 'close'> & {
  on?: (event: 'error', listener: (error: Error) => void) => unknown;
};

export type LodyOperationCoordinatorOptions = {
  workspaceId: WorkspaceId;
  machineId: MachineId;
  userId: string;
  workspaceDocument: LoroDocumentManager;
  executionService: SessionExecutionService;
  dispatchWatcher: SessionDispatchWatcher;
  // Inbox turns run inside the requester's own Session, so they must carry
  // the requester's commit identity. Without it the continuation turn would
  // overwrite the session's git identity with a placeholder, and any commit it
  // makes would be authored by the daemon host instead of the requesting user.
  userResolver?: Pick<SessionUserResolver, 'resolve'>;
  logger: Logger;
  storeFactory?: () => LodyOperationStore;
  onAvailabilityChange?: (message: string | undefined) => void;
  storePath?: string;
  now?: () => number;
  operationStoreWatchFactory?: (
    directory: string,
    onChange: (filename: string | Buffer | null) => void
  ) => OperationStoreWatchHandle;
  workerBootId?: string;
  /** Confirm authoritative input absence before replay; cloud requires remote catch-up. */
  confirmTargetReadable?: (
    docId: string,
    reason: string,
    targetMachineId?: MachineId
  ) => Promise<void>;
  materializeTarget: (
    operation: StoredLodyOperation,
    item: Extract<LodyOperationItemResult, { status: 'active' }>,
    index: number,
    signal: AbortSignal
  ) => Promise<void>;
  listSessionMetas?: () => Promise<readonly SessionMeta[]>;
  readBotWorkItems?: (sessionId: SessionId) => Promise<unknown>;
};

export class LodyOperationCoordinator {
  private readonly storeFactory: () => LodyOperationStore;
  private readonly now: () => number;
  private metaWatch: RepoWatchHandle | null = null;
  private store: LodyOperationStore | null = null;
  private storeWatch: OperationStoreWatchHandle | null = null;
  private storeWatchRetry?: ReturnType<typeof setTimeout>;
  private storeWatchRetryDelay = STORE_WATCH_RETRY_INITIAL_MS;
  private started = false;
  private startupComplete = false;
  private startupFailure: unknown;
  private startupRetry?: ReturnType<typeof setTimeout>;
  private startupRetryDelay = 30_000;
  private nativeEpoch: object | undefined;
  private nativeRuntime?: ManagedRuntime.ManagedRuntime<CoordinatorScope, unknown>;
  private nativeReady?: Promise<CoordinatorScope['Service']>;
  private nativeCore?: CoordinatorWorkflow;
  private nativeClose?: Promise<void>;
  private nativeCloseFailed = false;
  private readonly nativeRawWork = new Set<Promise<unknown>>();
  private inbox: OperationInboxLegacy | undefined;
  private shutdown: Promise<void> | undefined;
  private quiesceReceipt: Promise<void> | undefined;
  private quiesceFailure: unknown;
  private stoppedComplete = true;
  private shutdownFailure: unknown;
  private shutdownRecovery: Promise<void> | undefined;
  private readonly inboxExecutions = new Set<Promise<void>>();
  private readonly materializationClaimToken = randomUUID();
  private readonly workerBootId: string;

  constructor(private readonly options: LodyOperationCoordinatorOptions) {
    const storePath = options.storePath ?? getLodyOperationStorePath(options.machineId);
    this.storeFactory = options.storeFactory ?? (() => new LodyOperationStore(storePath));
    this.now = options.now ?? getServerNow;
    this.workerBootId = options.workerBootId ?? WORKER_BOOT_ID;
  }

  start(): void {
    if (this.started) return;
    if (!this.stoppedComplete) throw new Error('Coordinator shutdown is not complete');
    try {
      this.startAttempt();
    } catch (cause) {
      this.degradeStartup(cause);
    }
  }

  private startAttempt(): void {
    this.startupComplete = false;
    this.shutdown = undefined;
    this.shutdownFailure = undefined;
    this.shutdownRecovery = undefined;
    this.quiesceReceipt = undefined;
    this.quiesceFailure = undefined;

    if (this.startupRetry) clearTimeout(this.startupRetry);
    this.startupRetry = undefined;
    this.clearStoreWatchRetry();
    this.storeWatchRetryDelay = STORE_WATCH_RETRY_INITIAL_MS;
    this.stoppedComplete = false;
    this.store = this.storeFactory();
    this.store.inbox.activate(this.options.workspaceId, this.workerBootId);
    this.started = true;
    this.metaWatch = this.options.workspaceDocument.repo.watch(
      (event) => {
        if (event.kind !== 'doc-metadata') return;
        void this.wake('session-meta');
      },
      { kinds: ['doc-metadata'] }
    );
    // SQLite does the serialization; this watcher is only a cross-process wake
    // hint. Every wake re-reads durable state, so coalesced or duplicate file
    // events cannot affect correctness.
    //
    // The store connection MUST stay open for the coordinator's lifetime:
    // closing the last SQLite connection checkpoints and deletes the WAL/SHM
    // sidecar files, so per-reconcile open/close makes this directory watcher
    // observe its own file churn and wake itself in a loop that starves the
    // event loop (multiple workspace coordinators watching the shared
    // machine-level store amplify it).
    this.inbox = operationInboxLegacy({
      workspaceId: this.options.workspaceId,
      owner: this.workerBootId,
      sql: this.store.inbox,
      ownsConnection: false,
      openRecoveryRepository: () => {
        const store = this.storeFactory();
        return { sql: store.inbox, close: () => store.close() };
      },
      quiesce: () => {
        if (this.startupComplete) this.options.executionService.quiesceInboxExecutions?.();
      },
      ready: (batch) => {
        if (!this.started) return false;
        const sessionId = batch.sessionId as SessionId;
        const execution = this.options.executionService.getExecutionSnapshot(sessionId);
        // A delivery waiting on an unconfirmed release asks for its recovery; a
        // successful recovery wakes the Inbox, which runs this check again.
        if (execution.releaseBlocked)
          void this.options.executionService.requestReleaseRecovery?.(sessionId);
        return (
          !execution.hasActiveTurn && !this.options.dispatchWatcher.hasPendingDispatch(sessionId)
        );
      },
      admit: (batch) =>
        this.started &&
        (batch.kind !== 'automatic' ||
          !this.options.dispatchWatcher.hasPendingDispatch(batch.sessionId as SessionId)),
      launch: (batch) => {
        const pending = this.launchInboxBatch(batch);
        this.inboxExecutions.add(pending);
        void pending.finally(() => this.inboxExecutions.delete(pending)).catch(() => undefined);
        return pending;
      },
      report: (cause) => this.options.logger.warn(`[inbox] ${String(cause)}`),
      onDepthLimited: () => {
        void this.wake('depth-limited');
      },
    });
    this.options.executionService.setOperationInbox?.(
      this.inbox,
      (sessionId) => {
        void this.options.dispatchWatcher.enqueueSessionCheck?.(sessionId);
      },
      {
        originsForBatch: (batch) => this.store!.notificationOriginsForBatch(batch),
        pendingOrigins: (scope, origins) => this.store!.pendingNotificationOrigins(scope, origins),
      }
    );

    const epoch = {};
    this.nativeEpoch = epoch;
    const program = CoordinatorScope.layer({
      workspaceId: this.options.workspaceId,
      machineId: this.options.machineId,
    }).pipe(
      Layer.provide(
        Layer.mergeAll(
          ownedDatabaseLayer(this.store),
          operationRepositoryLayer(this.store),
          coordinatorSessionsLayer(
            this.options,
            this.store,
            this.inbox,
            () => this.started && this.nativeEpoch === epoch,
            (effect) => {
              if (this.started && this.nativeEpoch === epoch) Effect.runSync(effect);
            },
            this.nativeRawWork,
            this.materializationClaimToken
          )
        )
      )
    );
    this.nativeRuntime = ManagedRuntime.make(program);
    this.nativeReady = this.nativeRuntime.runPromise(CoordinatorScope);
    void this.nativeReady
      .then((value) => {
        this.nativeCore = value.core;
      })
      .catch((cause) => this.options.logger.warn(String(cause)));
    this.nativeClose = undefined;
    this.nativeCloseFailed = false;
    this.installStoreWatch(epoch, this.nativeRuntime, this.nativeReady);
    this.startupComplete = true;
    this.startupFailure = undefined;
    this.startupRetryDelay = 30_000;
    this.reportAvailability(undefined);
    void this.wake('startup');
  }

  private formatStoreWatchError(error: unknown): string {
    const detail = error instanceof Error ? error.message : String(error);
    const code =
      error instanceof Error && 'code' in error && typeof error.code === 'string'
        ? error.code
        : undefined;
    return code && !detail.includes(code) ? `${code}: ${detail}` : detail;
  }

  private clearStoreWatchRetry(): void {
    if (this.storeWatchRetry) clearTimeout(this.storeWatchRetry);
    this.storeWatchRetry = undefined;
  }

  private installStoreWatch(
    epoch: object,
    runtime: ManagedRuntime.ManagedRuntime<CoordinatorScope, unknown>,
    ready: Promise<CoordinatorScope['Service']>
  ): void {
    const storePath = this.options.storePath ?? getLodyOperationStorePath(this.options.machineId);
    const storeBasename = path.basename(storePath);
    const watchOperationStore =
      this.options.operationStoreWatchFactory ??
      ((directory: string, onChange: (filename: string | Buffer | null) => void) =>
        watch(directory, (_event, filename) => onChange(filename)));
    let watcherClosed = false;
    const storeWatch = watchOperationStore(path.dirname(storePath), (filename) => {
      if (watcherClosed || !this.started || this.nativeEpoch !== epoch) return;
      // Creating a watch handle alone does not prove it will stay healthy (EMFILE can
      // arrive asynchronously right after creation); reset backoff on a real event.
      this.storeWatchRetryDelay = STORE_WATCH_RETRY_INITIAL_MS;
      if (!filename || !filename.toString().startsWith(storeBasename)) return;
      this.abortTerminalCoordinators();
      void ready
        .then(({ activity }) => {
          if (!this.started || this.nativeEpoch !== epoch) return Promise.resolve();
          return runtime.runPromise(activity.arm('store', 10, 'operation-store'));
        })
        .catch((cause) => this.options.logger.warn(String(cause)));
    });
    this.storeWatch = storeWatch;
    try {
      storeWatch.on?.('error', (error) => {
        if (this.storeWatch !== storeWatch || this.nativeEpoch !== epoch) return;
        watcherClosed = true;
        this.storeWatch = null;
        try {
          storeWatch.close();
        } catch {
          // Ignore close failures on an already-errored watcher.
        }
        this.options.logger.warn(
          `[orchestration] Operation store watcher failed (${this.formatStoreWatchError(error)}); scheduling watch retry`
        );
        this.scheduleStoreWatchRetry(epoch, runtime, ready);
      });
    } catch (cause) {
      if (this.storeWatch === storeWatch) this.storeWatch = null;
      watcherClosed = true;
      try {
        storeWatch.close();
      } catch {
        // Ignore close failures while unwinding a failed watcher setup.
      }
      throw cause;
    }
  }

  private scheduleStoreWatchRetry(
    epoch: object,
    runtime: ManagedRuntime.ManagedRuntime<CoordinatorScope, unknown>,
    ready: Promise<CoordinatorScope['Service']>
  ): void {
    if (!this.started || this.nativeEpoch !== epoch || this.storeWatchRetry) return;
    const delay = this.storeWatchRetryDelay;
    this.storeWatchRetryDelay = Math.min(this.storeWatchRetryDelay * 2, STORE_WATCH_RETRY_MAX_MS);
    const timer = setTimeout(() => {
      if (this.storeWatchRetry === timer) this.storeWatchRetry = undefined;
      if (!this.started || this.nativeEpoch !== epoch) return;
      let reestablished = false;
      try {
        this.installStoreWatch(epoch, runtime, ready);
        reestablished = true;
      } catch (cause) {
        this.options.logger.warn(
          `[orchestration] Operation store watcher retry failed (${this.formatStoreWatchError(cause)}); scheduling watch retry`
        );
      }
      this.abortTerminalCoordinators();
      void this.wake('operation-store-watch-retry');
      if (!reestablished) {
        this.scheduleStoreWatchRetry(epoch, runtime, ready);
      }
    }, delay);
    timer.unref?.();
    this.storeWatchRetry = timer;
  }

  private degradeStartup(cause: unknown): void {
    this.options.executionService.setOperationInbox?.(undefined);
    const retryDelay = this.startupRetryDelay;
    try {
      void this.stop().catch((failure) =>
        this.options.logger.error(`[inbox] Startup cleanup failed: ${String(failure)}`)
      );
    } catch (failure) {
      this.options.logger.error(`[inbox] Startup cleanup failed: ${String(failure)}`);
    }
    this.startupRetryDelay = retryDelay;
    this.startupFailure = cause;
    this.options.logger.error(`[inbox] Startup degraded: ${String(cause)}`);
    const reason =
      cause instanceof Error && /^INBOX_[A-Z_]+$/.test(cause.message)
        ? cause.message
        : cause instanceof Error &&
            'code' in cause &&
            typeof cause.code === 'string' &&
            /^[A-Z_]+$/.test(cause.code)
          ? cause.code
          : 'storage unavailable';
    this.reportAvailability(
      `Task orchestration database cannot open (${reason}). Agent tasks and automatic continuation are temporarily unavailable; ordinary chat is unaffected.`
    );
    if (reason !== 'INBOX_SCHEMA_UNSUPPORTED' && reason !== 'INBOX_PROTOCOL_REQUIRED') {
      this.startupRetry = setTimeout(() => {
        this.startupRetry = undefined;
        const failure = this.startupFailure;
        void Promise.resolve()
          .then(() => (this.shutdownFailure ? this.recoverStopResources() : this.shutdown))
          .then(() => {
            if (this.startupFailure !== failure) return;
            try {
              this.start();
            } catch (retryCause) {
              this.degradeStartup(retryCause);
            }
          })
          .catch((retryCause) => {
            if (this.startupFailure === failure) this.degradeStartup(retryCause);
          });
      }, this.startupRetryDelay);
      this.startupRetry.unref();
      this.startupRetryDelay = Math.min(this.startupRetryDelay * 2, 600_000);
    }
  }

  private reportAvailability(message: string | undefined): void {
    try {
      this.options.onAvailabilityChange?.(message);
    } catch (cause) {
      this.options.logger.warn(`[inbox] Could not report availability: ${String(cause)}`);
    }
  }

  assertInboxAvailable(): void {
    if (!this.started)
      throw new LodyOperationStoreError(
        'INBOX_UNAVAILABLE',
        'INBOX_UNAVAILABLE: Agent tasks and automatic continuation are temporarily unavailable; ordinary chat is unaffected.',
        true
      );
  }

  hasPendingWorkForRequester(sessionId: SessionId): boolean {
    return (
      this.started &&
      (this.store?.hasPendingWorkForRequester(this.options.workspaceId, sessionId) ?? false)
    );
  }

  hasTurnWorkForRequester(sessionId: SessionId): boolean {
    // A degraded Inbox runs no turn work; reporting it busy would hold every scheduled
    // message until the database recovers, or forever for an incompatible schema.
    // Before startup settles, absence stays conservative.
    if (this.startupFailure !== undefined) return false;
    return this.store?.hasTurnWorkForRequester(this.options.workspaceId, sessionId) ?? true;
  }

  stop(): Promise<void> {
    if (this.startupRetry) clearTimeout(this.startupRetry);
    this.startupRetry = undefined;
    this.startupRetryDelay = 30_000;
    this.clearStoreWatchRetry();
    this.storeWatchRetryDelay = STORE_WATCH_RETRY_INITIAL_MS;
    this.startupFailure = undefined;
    this.reportAvailability(undefined);
    if (this.shutdown) return this.shutdown;
    if (this.stoppedComplete) return Promise.resolve();
    this.started = false;
    this.metaWatch?.unsubscribe();
    this.metaWatch = null;
    const storeWatch = this.storeWatch;
    this.storeWatch = null;
    if (storeWatch) {
      try {
        storeWatch.close();
      } catch (cause) {
        this.options.logger.warn(
          `[orchestration] Operation store watcher close failed: ${
            cause instanceof Error ? cause.message : String(cause)
          }`
        );
      }
    }
    this.quiesceReceipt = this.inbox?.quiesce() ?? Promise.resolve();
    void this.quiesceReceipt.catch((cause) => {
      this.quiesceFailure = cause;
    });
    this.shutdown = this.finishStop().catch((cause) => {
      this.shutdownFailure = cause;
      throw cause;
    });
    return this.shutdown;
  }

  private async finishStop(): Promise<void> {
    await this.quiesceReceipt;
    // Keep the native runtime/connection alive for the final release and settlement receipts.
    await withTimeout(
      (async () => {
        await this.runCoreDrain((core) => core.stopDrain);
        if (this.startupComplete) await this.options.executionService.drainInboxExecutions?.();
        await Promise.allSettled([...this.inboxExecutions, ...this.nativeRawWork]);
      })(),
      TURN_BUDGETS.cliShutdownMs,
      'Coordinator resources did not drain'
    );
    await this.inbox?.close();
    if (this.nativeCloseFailed) {
      if (this.nativeCore) await Effect.runPromise(this.nativeCore.recoverSubscriptions());
    } else if (this.nativeRuntime) {
      this.nativeClose ??= Effect.runPromiseExit(this.nativeRuntime.disposeEffect)
        .then((exit) => {
          if (Exit.isFailure(exit))
            throw new Error('Coordinator Scope release failed', { cause: exit.cause });
        })
        .catch((cause) => {
          this.nativeCloseFailed = true;
          throw cause;
        });
      await this.nativeClose;
    }
    this.options.executionService.setOperationInbox?.(undefined);
    this.store?.close();
    this.store = null;
    this.inbox = undefined;
    this.nativeRuntime = undefined;
    this.nativeReady = undefined;
    this.nativeCore = undefined;
    this.nativeClose = undefined;
    this.nativeCloseFailed = false;
    this.stoppedComplete = true;
  }
  recoverStop(): Promise<void> {
    if (this.startupRetry) clearTimeout(this.startupRetry);
    this.startupRetry = undefined;
    this.clearStoreWatchRetry();
    this.storeWatchRetryDelay = STORE_WATCH_RETRY_INITIAL_MS;
    this.startupFailure = undefined;
    return this.recoverStopResources();
  }
  private recoverStopResources(): Promise<void> {
    if (this.stoppedComplete) return this.stop();
    if (!this.shutdownFailure) return this.stop();
    if (this.shutdownRecovery) return this.shutdownRecovery;
    const recovery = (async () => {
      if (this.quiesceFailure) {
        this.quiesceFailure = undefined;
        this.quiesceReceipt = this.inbox?.quiesce();
        await this.quiesceReceipt;
      }
      await this.options.executionService.recoverUnreleasedInboxExecutions?.();
      // close() deliberately preserves its original failure receipt. Retry only
      // retained durable receipts through the independent recovery owner.
      await this.inbox?.recoverClose();
      await this.finishStop();
    })();
    this.shutdownRecovery = recovery;
    void recovery
      .finally(() => {
        if (this.shutdownRecovery === recovery) this.shutdownRecovery = undefined;
      })
      .catch(() => undefined);
    return recovery;
  }

  getBotCursorStore(): BotCursorStorePort | undefined {
    return this.started && this.store ? this.store : undefined;
  }

  readBotStoreDiagnostics(coordinatorSessionId: SessionId) {
    if (!this.started || !this.store) {
      return { cursors: [], operations: [] };
    }
    return this.store.readBotStoreDiagnostics(coordinatorSessionId);
  }

  wake(reason: string): Promise<void> {
    if (!this.started)
      return this.startupFailure
        ? Promise.reject(
            new LodyOperationStoreError(
              'INBOX_UNAVAILABLE',
              'INBOX_UNAVAILABLE: Task orchestration is temporarily unavailable.',
              true
            )
          )
        : Promise.resolve();
    const epoch = this.nativeEpoch;
    const runtime = this.nativeRuntime!;
    return this.nativeReady!.then(({ activity }) => {
      if (!this.started || this.nativeEpoch !== epoch) return Promise.resolve();
      return runtime.runPromise(activity.wake(reason));
    }).catch((cause) => this.options.logger.warn(String(cause)));
  }
  async idle(): Promise<void> {
    if (!this.started && this.shutdown) return this.shutdown;
    await this.runCoreDrain((core) => core.drain);
  }
  private async runCoreDrain(
    select: (core: CoordinatorWorkflow) => Effect.Effect<void, unknown>
  ): Promise<void> {
    if (!this.nativeReady || this.nativeClose || !this.nativeRuntime) return;
    const { core } = await this.nativeReady;
    await this.nativeRuntime.runPromise(select(core));
  }
  private operationKey(operation: StoredLodyOperation): string {
    return `${operation.requesterSessionId}\0${operation.operationId}`;
  }

  private abortTerminalCoordinators(): void {
    if (!this.started || !this.nativeRuntime || !this.nativeReady) return;
    try {
      const active = this.store!.listActive(this.options.workspaceId, this.options.machineId);
      const keys = new Set(active.map((operation) => this.operationKey(operation)));
      const epoch = this.nativeEpoch;
      const runtime = this.nativeRuntime;
      void this.nativeReady
        .then(({ core }) => {
          if (!this.started || this.nativeEpoch !== epoch) return Promise.resolve();
          return runtime.runPromise(core.cancelInactiveOperations(keys));
        })
        .catch((error) => {
          this.options.logger.debug(
            `[orchestration] Could not refresh coordinator cancellation state: ${
              error instanceof Error ? error.message : String(error)
            }`
          );
        });
    } catch (error) {
      this.options.logger.debug(
        `[orchestration] Could not refresh coordinator cancellation state: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    }
  }

  private async launchInboxBatch(batch: InboxBatch): Promise<void> {
    if (!this.started || !this.store) return;
    const sessionId = batch.sessionId as SessionId;
    const record = await this.options.workspaceDocument.repo.getDocMeta(
      getSessionRoomId(sessionId)
    );
    if (!this.started || !record?.meta || isLoroRepoDocDeleted(record)) return;
    const meta = record.meta as SessionMeta;
    if (
      meta.isArchived ||
      meta.machineId !== this.options.machineId ||
      (await isSessionCollaborationStopped(this.options.workspaceDocument.repo, sessionId))
    )
      return;
    // Result continuations are system input, not the delegating Automation or initial standalone turn.
    const {
      _lodyAutomation: _origin,
      _lodyStandaloneCreate: _standalone,
      ...config
    } = batch.config;
    const cliType = config.cliType ?? meta.cliType;
    if (!cliType) return;
    const requester = await this.resolveRequesterIdentity(batch.userId);
    if (!this.started) return;
    await this.options.executionService.continueSession(
      {
        type: 'session/chat',
        sessionId,
        machineId: this.options.machineId,
        workspaceId: this.options.workspaceId,
        userTurnId: batch.inputId,
        userId: batch.userId,
        userName: requester.name,
        userEmail: requester.email,
        acpSessionConfig: {
          ...config,
          cliType,
          agentType: config.agentType ?? meta.agentType,
          // State only that results follow. Any instruction here, including telling the
          // agent to review or not to review, steers every batch (orchestration/AGENTS.md).
          prompt: 'The results returned by delegated work follow.',
          inputBlocks: undefined,
          resume: meta.acpSessionId ?? undefined,
          chainDepth: batch.chainDepth,
        },
      },
      {
        dispatchSource: 'inbox',
        inboxBatch: batch,
        // Synthetic input is not human-authored. Execution inherits result
        // ownership from the full, scoped Operation membership instead.
        notificationAudience: { kind: 'unknown' },
      }
    );
  }

  private async resolveRequesterIdentity(
    requesterUserId: string
  ): Promise<{ name: string; email: string }> {
    const fallback = {
      name: requesterUserId,
      email: buildMissingEmail('lody', requesterUserId),
    };
    const resolver = this.options.userResolver;
    if (!resolver) {
      return fallback;
    }
    try {
      const profile = await resolver.resolve(requesterUserId);
      return { name: profile.name, email: profile.email };
    } catch (error) {
      this.options.logger.debug(
        `[operation-coordinator] Failed to resolve requester identity ${requesterUserId}: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
      return fallback;
    }
  }
}
