import { createStreamsAttribution } from '@lody/shared/streams-attribution';
import { rendererStreamsHost } from '@/lib/streams-host';
import {
  Cause,
  Duration,
  Effect,
  Exit,
  Fiber,
  ManagedRuntime,
  Scope,
  Stream as EffectStream,
} from 'effect';
import {
  DurableFailure,
  StreamsAuth,
  makeDurableStream,
  streamsAuthLegacy,
  type ExplicitDurableAdapter,
  type ExplicitDurableApplyContext,
  type ExplicitDurableHealth,
  type ExplicitDurablePersistence,
  type ExplicitDurableStream,
  type ExplicitDurableSubscription,
  type StreamsWebSocketOptions,
  type TransportError,
} from '@loro-dev/streams-crdt/effect';
import type { BatchReceiptEntry, ExplicitSync } from '@loro-dev/roost/sync';
import {
  LORO_STREAMS_BUCKET_ID,
  ROOST_STREAM_PROGRESS_VERSION,
  ROOST_STREAM_MAX_BATCH_PLAINTEXT_BYTES,
  RoostCloudHistoryRequestError,
  RoostCloudHistoryTransportError,
  createLoroStreamUrl,
  createLoroStreamsWebSocketAuth,
  decodeRoostDownloadCursor,
  encodeRoostDownloadCursor,
  getLoroStreamsShardUrls,
  loroStreamsWebSocketOptions,
  type RoostCloudSyncState,
} from '@lody/shared';
import type { SessionDataChangeListener, SessionTurnRead } from '@lody/shared/session-data';
import type { RoostHistoryReplicaOptions } from '../roost-history-replica';
import type { ReplicaChannelClient } from './channel-rpc';
import {
  RoostLocalReadOnlyError,
  getTransportErrorStatus,
  isTerminalRefusalStatus,
  isWriteBlockedTransportError,
  normalizeReplicaFailure,
  terminalHealthRefusalStatus,
  toRefusalError,
  toRetryFailure,
} from './errors';
import { classifyAppliedRemoteUpdates } from './projection';
import {
  BACKWARD_PAGE_BYTES,
  EXPLICIT_CURSOR_TABLE,
  MAX_PREFIX_BACKFILL_PAGES,
  MAX_TAIL_JOIN_PAGES,
  PAGE_SIZE,
  hasSameTurnSequenceGaps,
  readBackwardState,
  readDownloadRecovery,
  readIndexJson,
  saveBackwardState,
  writeIndexJson,
  type BackwardReplicaState,
  type OpenedLocalReplica,
  type PendingUploadTracker,
} from './storage';

export type LeaderRuntime = {
  readonly streamUrl: string;
  readonly durableStream: ExplicitDurableStream;
  readonly subscription: ExplicitDurableSubscription;
  readonly scope: Scope.Closeable;
  readonly runtime: ManagedRuntime.ManagedRuntime<StreamsAuth, never>;
  readonly healthFiber: Fiber.Fiber<void, never>;
  readonly missingStreamProbeFiber?: Fiber.Fiber<void, never>;
  readonly readOnlyPullSkipSeq: number;
  teardownPromise?: Promise<void>;
};

export type ReplicaCore = {
  readonly options: RoostHistoryReplicaOptions;
  readonly physicalStreamId: string;
  readonly abort: AbortController;
  syncAbort: AbortController;
  readonly channel: ReplicaChannelClient;
  readonly localWriteWakes: Set<() => void>;
  readonly localWrittenIds: Set<string>;
  readonly pendingUploads: PendingUploadTracker;
  status: RoostCloudSyncState;
  refusedError: RoostCloudHistoryRequestError | undefined;
  writeBlockedError: RoostCloudHistoryRequestError | undefined;
  hasAuthorizedWindow: boolean;
  isLeader: boolean;
  pendingFollowerWrite: boolean;
  pendingFollowerWriteSeq: number;
  peerLocalWritePending: boolean;
  peerLocalWriteSeq: number;
  onReadOnlyPullSkip?: () => void;
  leaderAttemptSeq: number;
  bootingLeader: LeaderRuntime | undefined;
  leaderRuntime: LeaderRuntime | undefined;
  leaderReadyPromise: Promise<void> | undefined;
  currentStreamUrl: string | undefined;
  isSyncAllowed(): boolean;
  assertOpen(): void;
  assertNotRefused(): void;
  assertWritable(): void;
  ensureLocal(options?: {
    readonly signal?: AbortSignal;
    readonly insideLeaderRun?: boolean;
  }): Promise<OpenedLocalReplica>;
  ensureLeadershipStarted(): void;
  prepareLatestWindow(): Promise<void>;
  ensureBackwardSatisfied(
    local: OpenedLocalReplica,
    isSatisfied: () => Promise<boolean>
  ): Promise<void>;
  ensureBackfilledToStart(local: OpenedLocalReplica): Promise<void>;
  readTurnById(turnId: string): Promise<SessionTurnRead>;
  report(next: RoostCloudSyncState): void;
  latchRefusal(error: RoostCloudHistoryRequestError): void;
  onFollowerRefused(httpStatus: number): RoostCloudHistoryRequestError;
  notifyLocalChange(change: Parameters<SessionDataChangeListener>[0]): void;
};

export function teardownLeader(target: LeaderRuntime | undefined): Promise<void> {
  if (!target) return Promise.resolve();
  if (!target.teardownPromise) {
    target.teardownPromise = (async () => {
      try {
        await target.runtime.runPromise(Fiber.interrupt(target.healthFiber)).catch(() => {});
        if (target.missingStreamProbeFiber) {
          await target.runtime
            .runPromise(Fiber.interrupt(target.missingStreamProbeFiber))
            .catch(() => {});
        }
        await target.runtime
          .runPromise(Scope.close(target.scope, Exit.failCause(Cause.empty)))
          .catch(() => {});
      } finally {
        await target.runtime.dispose().catch(() => {});
      }
    })();
  }
  return target.teardownPromise;
}

export function triggerLeaderRefresh(leader: LeaderRuntime): void {
  void leader.runtime.runPromise(leader.durableStream.nudgeRead).catch(() => {});
  const resume = leader.subscription.health.writeBlocked
    ? leader.runtime.runPromise(leader.durableStream.resumeWrites).catch(() => {})
    : Promise.resolve();
  void resume.then(() =>
    leader.runtime.runPromise(leader.durableStream.nudgeLocalWrite).catch(() => {})
  );
}

export function nudgeLeaderWrites(
  leader: LeaderRuntime | undefined,
  localWriteWakes: ReadonlySet<() => void>
): void {
  for (const wake of localWriteWakes) wake();
  if (leader) {
    void leader.runtime.runPromise(leader.durableStream.nudgeLocalWrite).catch(() => {});
  }
}

export function createLeaderOperations(core: ReplicaCore) {
  let syncedLastErrorRef: TransportError | undefined;
  let activeTeardown: Promise<void> = Promise.resolve();
  let backwardOpSerial: Promise<unknown> = Promise.resolve();
  let prefixBackfillInFlight = false;
  let tailJoinPages = 0;

  const teardownLeaderRuntime = (): Promise<void> => {
    const active = core.leaderRuntime;
    const booting = core.bootingLeader;
    core.leaderRuntime = undefined;
    core.bootingLeader = undefined;
    syncedLastErrorRef = undefined;
    core.isLeader = false;
    const targets = [active, booting].filter(
      (target, index, list): target is LeaderRuntime =>
        target !== undefined && list.indexOf(target) === index
    );
    if (targets.length === 0) return activeTeardown;
    const closing = Promise.all(targets.map((target) => teardownLeader(target))).then(
      () => undefined
    );
    activeTeardown = activeTeardown.then(
      () => closing,
      () => closing
    );
    return closing;
  };

  const mapHealthToSyncState = (health: ExplicitDurableHealth): void => {
    if (core.refusedError) return;
    if (syncedLastErrorRef !== undefined && health.lastError !== syncedLastErrorRef) {
      syncedLastErrorRef = undefined;
    }
    const err =
      syncedLastErrorRef !== undefined &&
      health.lastError === syncedLastErrorRef &&
      health.ready &&
      health.online
        ? undefined
        : health.lastError;
    const httpStatus = getTransportErrorStatus(err);
    const writeBlockedErr = health.writeBlocked && isWriteBlockedTransportError(err);
    if (writeBlockedErr) {
      core.writeBlockedError = new RoostCloudHistoryRequestError(httpStatus ?? 403);
      if (health.ready && health.online) {
        core.hasAuthorizedWindow = true;
        core.report({
          phase: 'ready',
          writeBlocked: true,
          ...(httpStatus !== undefined ? { httpStatus } : {}),
        });
      } else {
        core.report({
          phase: 'retrying',
          writeBlocked: true,
          ...(httpStatus !== undefined ? { httpStatus } : {}),
        });
      }
      return;
    }
    const refusalStatus = terminalHealthRefusalStatus(health, err);
    if (refusalStatus !== undefined) {
      if (core.isSyncAllowed()) {
        core.latchRefusal(new RoostCloudHistoryRequestError(refusalStatus));
      }
      return;
    }
    if (health.ready && health.online && !err) {
      if (!health.writeBlocked && health.pendingLocalCount === 0) {
        core.writeBlockedError = undefined;
      }
      core.hasAuthorizedWindow = true;
      core.report({
        phase: health.writeBlocked || health.pendingLocalCount === 0 ? 'ready' : 'syncing',
        ...(health.writeBlocked
          ? {
              writeBlocked: true,
              ...(core.writeBlockedError ? { httpStatus: core.writeBlockedError.status } : {}),
            }
          : {}),
      });
      return;
    }
    if (
      !health.online ||
      health.status === 'disconnected' ||
      health.status === 'error' ||
      (health.status === 'reconnecting' && err !== undefined) ||
      (!health.ready && err !== undefined)
    ) {
      const { retryStatus } = toRetryFailure(httpStatus);
      core.report({
        phase: 'retrying',
        ...(retryStatus !== undefined ? { httpStatus: retryStatus } : {}),
      });
      return;
    }
    if (core.status.phase !== 'retrying') core.report({ phase: 'syncing' });
  };

  const clearWriteBlockedAfterRecovery = (leader: LeaderRuntime): void => {
    if (!leader.subscription.health.writeBlocked && core.writeBlockedError) {
      core.writeBlockedError = undefined;
      const postHealth = leader.subscription.health;
      mapHealthToSyncState(postHealth);
      core.channel.broadcastSyncStatus(core.status, postHealth.ready);
    }
  };

  const latchWriteBlockedOnLeader = (
    leader: LeaderRuntime,
    httpStatus: number | undefined
  ): RoostCloudHistoryRequestError => {
    const blocked = new RoostCloudHistoryRequestError(httpStatus ?? 403);
    core.writeBlockedError = blocked;
    const health = leader.subscription.health;
    mapHealthToSyncState(health);
    if (!core.status.writeBlocked && !core.refusedError) {
      const readable = health.ready && health.online;
      core.report({
        phase: readable ? 'ready' : 'retrying',
        writeBlocked: true,
        httpStatus: blocked.status,
      });
    }
    core.channel.broadcastSyncStatus(core.status, health.ready);
    return blocked;
  };

  const runBackwardOp = <T>(operation: () => Promise<T>): Promise<T> => {
    const next = backwardOpSerial.then(operation, operation);
    backwardOpSerial = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  };

  const fetchOneBackwardPageOnLeader = async (
    local: OpenedLocalReplica,
    leader: LeaderRuntime,
    notifyObservers = true
  ): Promise<{ fetched: boolean; reachedStart: boolean }> => {
    core.assertNotRefused();
    const state = await readBackwardState(local, leader.streamUrl);
    if (state.reachedStart) return { fetched: false, reachedStart: true };
    const page = await leader.runtime
      .runPromise(
        leader.durableStream.readBackwardMessages({
          ...(state.beforeOffset ? { before: state.beforeOffset } : {}),
          pageBytes: BACKWARD_PAGE_BYTES,
        })
      )
      .catch((error) => {
        if (core.refusedError) throw core.refusedError;
        if (!core.isSyncAllowed()) throw new RoostCloudHistoryTransportError();
        const classified = normalizeReplicaFailure(error);
        const refusal = toRefusalError(classified);
        if (refusal) {
          core.latchRefusal(refusal);
          throw refusal;
        }
        throw classified;
      });
    if (page.items.length > 0) {
      const imported = await local.explicitSync.importRemoteBatch(
        local.stream,
        local.scope,
        page.items,
        true
      );
      await local.history.catchUpIndex();
      if (imported.appliedTurns.length > 0) {
        await core.pendingUploads.clearForTurnIds(local, imported.appliedTurns);
      }
    }
    const madeNoProgress =
      state.beforeOffset !== undefined && page.startOffset === state.beforeOffset;
    const reachedStart = Boolean(
      page.atStart || page.atRetainedStart || !page.startOffset || madeNoProgress
    );
    await saveBackwardState(local, {
      version: ROOST_STREAM_PROGRESS_VERSION,
      streamUrl: leader.streamUrl,
      initialized: true,
      reachedStart,
      ...(!reachedStart && page.startOffset ? { beforeOffset: page.startOffset } : {}),
    });
    if (notifyObservers && page.items.length > 0) {
      core.notifyLocalChange({ kind: 'structure' });
      core.channel.post({ kind: 'remote-applied', fromTabId: core.channel.tabId });
    }
    return { fetched: page.items.length > 0, reachedStart };
  };

  const drainSameTurnSequenceGapsOnLeader = async (
    local: OpenedLocalReplica,
    leader: LeaderRuntime,
    notifyObservers: boolean
  ): Promise<void> => {
    if (!(await hasSameTurnSequenceGaps(local))) return;
    for (let step = 0; step < MAX_PREFIX_BACKFILL_PAGES; step += 1) {
      core.assertOpen();
      const result = await fetchOneBackwardPageOnLeader(local, leader, notifyObservers);
      if (result.reachedStart || !(await hasSameTurnSequenceGaps(local))) break;
    }
  };

  const backfillPrefixGapsOnLeader = async (
    local: OpenedLocalReplica,
    leader: LeaderRuntime
  ): Promise<void> => {
    if (prefixBackfillInFlight || core.abort.signal.aborted) return;
    prefixBackfillInFlight = true;
    try {
      await runBackwardOp(() => drainSameTurnSequenceGapsOnLeader(local, leader, true));
    } catch (error) {
      if (!core.abort.signal.aborted) {
        console.warn('Roost prefix gap backfill failed', {
          workspaceId: core.options.workspaceId,
          sessionId: core.options.sessionId,
          error,
        });
      }
    } finally {
      prefixBackfillInFlight = false;
    }
  };

  const fetchOlderUntilSatisfiedOnLeader = async (
    local: OpenedLocalReplica,
    leader: LeaderRuntime,
    isSatisfied: () => Promise<boolean>
  ): Promise<void> => {
    await runBackwardOp(async () => {
      for (let step = 0; step < MAX_TAIL_JOIN_PAGES; step += 1) {
        core.assertOpen();
        if (await isSatisfied()) break;
        const result = await fetchOneBackwardPageOnLeader(local, leader, false);
        if (result.reachedStart) break;
      }
      await drainSameTurnSequenceGapsOnLeader(local, leader, false);
    });
  };

  const backfillToStartOnLeader = async (
    local: OpenedLocalReplica,
    leader: LeaderRuntime
  ): Promise<void> => {
    await runBackwardOp(async () => {
      for (;;) {
        core.assertOpen();
        const result = await fetchOneBackwardPageOnLeader(local, leader, false);
        if (result.reachedStart) break;
      }
    });
  };

  const awaitUploadedOnLeader = async (
    leader: LeaderRuntime,
    signal?: AbortSignal,
    uploadOptions?: { readonly resumeWriteBlocked?: boolean }
  ): Promise<boolean> => {
    const resumeWriteBlocked = uploadOptions?.resumeWriteBlocked === true;
    core.assertNotRefused();
    if (core.options.canWrite && !core.options.canWrite()) {
      throw new RoostLocalReadOnlyError();
    }
    if (!resumeWriteBlocked && core.writeBlockedError) {
      throw core.writeBlockedError;
    }
    if (!core.isSyncAllowed()) throw new RoostCloudHistoryTransportError();
    if (core.abort.signal.aborted || core.syncAbort.signal.aborted || signal?.aborted) return false;
    const combinedSignal = signal
      ? AbortSignal.any([core.abort.signal, core.syncAbort.signal, signal])
      : AbortSignal.any([core.abort.signal, core.syncAbort.signal]);
    const beforeSkipSeq = leader.readOnlyPullSkipSeq;
    if (resumeWriteBlocked && (core.writeBlockedError || leader.subscription.health.writeBlocked)) {
      await leader.runtime
        .runPromise(leader.durableStream.resumeWrites, { signal: combinedSignal })
        .catch(() => {});
    }
    await leader.runtime
      .runPromise(leader.durableStream.nudgeLocalWrite, { signal: combinedSignal })
      .catch(() => {});
    if (combinedSignal.aborted || !core.isSyncAllowed()) return false;
    if (core.options.canWrite && !core.options.canWrite()) {
      throw new RoostLocalReadOnlyError();
    }
    let outcome: { kind: string };
    try {
      outcome = await leader.runtime.runPromise(leader.durableStream.awaitUploaded, {
        signal: combinedSignal,
      });
    } catch (error) {
      if (core.refusedError) throw core.refusedError;
      if (error instanceof DurableFailure) {
        if (isWriteBlockedTransportError(error.transport)) {
          if (!core.isSyncAllowed()) throw new RoostCloudHistoryTransportError();
          throw latchWriteBlockedOnLeader(leader, getTransportErrorStatus(error.transport));
        }
        const st = getTransportErrorStatus(error.transport);
        if (isTerminalRefusalStatus(st)) {
          if (!core.isSyncAllowed()) throw new RoostCloudHistoryTransportError();
          const refusal = new RoostCloudHistoryRequestError(st);
          core.latchRefusal(refusal);
          throw refusal;
        }
      }
      return false;
    }
    if (core.refusedError) throw core.refusedError;
    if (outcome.kind === 'acked') {
      if (combinedSignal.aborted || !core.isSyncAllowed()) return false;
      if (core.options.canWrite && !core.options.canWrite()) {
        throw new RoostLocalReadOnlyError();
      }
      if (leader.readOnlyPullSkipSeq !== beforeSkipSeq) {
        return false;
      }
      clearWriteBlockedAfterRecovery(leader);
      return true;
    }
    const health = leader.subscription.health;
    if (health.writeBlocked && isWriteBlockedTransportError(health.lastError)) {
      throw latchWriteBlockedOnLeader(leader, getTransportErrorStatus(health.lastError));
    }
    const lastStatus = getTransportErrorStatus(health.lastError);
    if (
      health.lastError &&
      !isWriteBlockedTransportError(health.lastError) &&
      (lastStatus === 401 || lastStatus === 403 || lastStatus === 410)
    ) {
      if (!core.isSyncAllowed()) throw new RoostCloudHistoryTransportError();
      const refusal = new RoostCloudHistoryRequestError(lastStatus);
      core.latchRefusal(refusal);
      throw refusal;
    }
    return false;
  };

  const startLeaderRuntime = async (
    runSignal: AbortSignal,
    attemptSeq: number
  ): Promise<LeaderRuntime> => {
    const assertAttemptActive = () => {
      core.assertOpen();
      if (runSignal.aborted || !core.isSyncAllowed() || attemptSeq !== core.leaderAttemptSeq) {
        throw new RoostCloudHistoryTransportError();
      }
    };
    assertAttemptActive();
    if (core.status.phase === 'idle') core.report({ phase: 'checking' });
    const local = await core.ensureLocal({ signal: runSignal, insideLeaderRun: true });
    const initialAccess = await core.options.resolveStreamsTransport({ signal: runSignal });
    assertAttemptActive();

    const bucketId = core.options.e2ee
      ? initialAccess.bucketId
      : (initialAccess.bucketId ?? core.options.bucketId ?? LORO_STREAMS_BUCKET_ID);
    if (
      core.options.e2ee &&
      (!bucketId || bucketId === LORO_STREAMS_BUCKET_ID || bucketId !== local.bucketId)
    ) {
      throw new Error('e2ee_content_bucket_unavailable');
    }

    const streamUrl = createLoroStreamUrl({
      bucketId: bucketId ?? LORO_STREAMS_BUCKET_ID,
      streamId: core.physicalStreamId,
      baseUrl: initialAccess.gatewayBaseUrl,
    });
    core.currentStreamUrl = streamUrl;

    const authCallback = async (
      context?: {
        readonly reason: 'request' | 'unauthorized';
        readonly status?: 401 | 403;
        readonly previousToken?: string;
      },
      signal?: AbortSignal
    ): Promise<string> => {
      if (runSignal.aborted || !core.isSyncAllowed()) throw new RoostCloudHistoryTransportError();
      const combinedSignal = signal ? AbortSignal.any([runSignal, signal]) : runSignal;
      try {
        const access = await core.options.resolveStreamsTransport({
          forceRefresh: context?.reason === 'unauthorized',
          ...(context?.previousToken !== undefined ? { previousToken: context.previousToken } : {}),
          signal: combinedSignal,
        });
        if (runSignal.aborted || !core.isSyncAllowed()) throw new RoostCloudHistoryTransportError();
        return access.token;
      } catch (error) {
        if (runSignal.aborted || !core.isSyncAllowed()) {
          throw new RoostCloudHistoryTransportError();
        }
        const refusal = toRefusalError(error);
        if (refusal) {
          core.latchRefusal(refusal);
          throw refusal;
        }
        throw error;
      }
    };

    const wsOptions: StreamsWebSocketOptions | undefined =
      core.options.webSocketEnabled === true && core.options.wsAuthPoolKey
        ? loroStreamsWebSocketOptions(
            true,
            initialAccess.gatewayBaseUrl,
            core.options.wsAuthPoolKey,
            core.options.webSocketAuth ?? createLoroStreamsWebSocketAuth(authCallback)
          ).webSocket
        : undefined;

    const shardUrls = getLoroStreamsShardUrls(
      initialAccess.gatewayBaseUrl,
      initialAccess.shardHostSuffix
    );

    const recovery = await readDownloadRecovery(local, streamUrl);
    const persistence: ExplicitDurablePersistence = {
      load: (io) =>
        io.fromPromise(async () =>
          decodeRoostDownloadCursor(
            await readIndexJson<unknown>(local.stream, EXPLICIT_CURSOR_TABLE, local.remoteId),
            streamUrl
          )
        ),
      checkpoint: ({ cursor }, io) =>
        io.fromPromise(async () => {
          await writeIndexJson(
            local.stream,
            EXPLICIT_CURSOR_TABLE,
            local.remoteId,
            encodeRoostDownloadCursor(cursor)
          );
          core.options.onSyncState?.({ checkpoint: cursor.nextOffset });
        }),
    };

    let activeLeader: LeaderRuntime | undefined;
    let pendingDependenciesDuringBoot = false;
    let readOnlyPullSkipSeq = 0;
    tailJoinPages = 0;

    const adapter: ExplicitDurableAdapter<BatchReceiptEntry[]> = {
      pullPendingBatch: (io, { maxPlaintextBytes }) =>
        io.fromPromise(async () => {
          if (core.options.canWrite && !core.options.canWrite()) {
            readOnlyPullSkipSeq += 1;
            core.onReadOnlyPullSkip?.();
            return null;
          }
          const beforeSeq = core.peerLocalWriteSeq;
          const maxBytes = Math.min(maxPlaintextBytes, ROOST_STREAM_MAX_BATCH_PLAINTEXT_BYTES);
          const batch = await local.explicitSync.pullPendingBatch(local.stream, local.scope, {
            maxBytes,
            partial: true,
          });
          if (core.options.canWrite && !core.options.canWrite()) {
            readOnlyPullSkipSeq += 1;
            core.onReadOnlyPullSkip?.();
            return null;
          }
          if (!batch && core.peerLocalWriteSeq === beforeSeq) core.peerLocalWritePending = false;
          return batch ? { items: batch.items, receipt: batch.receipt } : null;
        }),
      ackPendingBatch: (receipt, _ack, io) =>
        io.fromPromise(async () => {
          await local.explicitSync.confirmPendingBatch(local.scope, receipt);
          core.pendingUploads.markPending();
          await core.pendingUploads.clearForTurnIds(
            local,
            receipt.map((item) => item.turnId)
          );
          if (activeLeader) clearWriteBlockedAfterRecovery(activeLeader);
        }),
      applyRemoteBatch: (items, context: ExplicitDurableApplyContext, io) =>
        io.fromPromise(async () => {
          let imported: Awaited<ReturnType<ExplicitSync['importRemoteBatch']>> | undefined;
          if (items.length > 0) {
            imported = await local.explicitSync.importRemoteBatch(
              local.stream,
              local.scope,
              items,
              true
            );
            await local.history.catchUpIndex();
            if (imported.appliedTurns.length > 0) {
              await core.pendingUploads.clearForTurnIds(local, imported.appliedTurns);
            }
          }
          const prevBackward = await readBackwardState(local, streamUrl);
          let stopBackward = false;
          let hasPendingDependencies = false;

          if (context.source === 'tail-join') {
            tailJoinPages += 1;
            const reachedStart = Boolean(
              context.atStart || context.atRetainedStart || !context.startOffset
            );
            const nextBackward: BackwardReplicaState = {
              version: ROOST_STREAM_PROGRESS_VERSION,
              streamUrl,
              initialized: true,
              reachedStart,
              ...(!reachedStart && context.startOffset
                ? { beforeOffset: context.startOffset }
                : {}),
            };
            await saveBackwardState(local, nextBackward);
            hasPendingDependencies = await hasSameTurnSequenceGaps(local);
            if (reachedStart || tailJoinPages >= MAX_TAIL_JOIN_PAGES) {
              stopBackward = true;
            } else if (
              !hasPendingDependencies &&
              (await local.history.countVisiblePrimaries(PAGE_SIZE)) >= PAGE_SIZE
            ) {
              stopBackward = true;
            }
          } else {
            if (!prevBackward.initialized && !recovery.recovering) {
              await saveBackwardState(local, {
                version: ROOST_STREAM_PROGRESS_VERSION,
                streamUrl,
                initialized: true,
                reachedStart: prevBackward.reachedStart || context.atStart === true,
                ...(prevBackward.beforeOffset ? { beforeOffset: prevBackward.beforeOffset } : {}),
              });
            }
            hasPendingDependencies = await hasSameTurnSequenceGaps(local);
          }

          if (items.length > 0) {
            if (context.source === 'tail-join') {
              core.notifyLocalChange({ kind: 'structure' });
              core.channel.post({ kind: 'remote-applied', fromTabId: core.channel.tabId });
            } else if (imported && imported.report.applied.length > 0) {
              const change = await classifyAppliedRemoteUpdates(local, imported.report.applied);
              if (change) {
                core.notifyLocalChange(change);
                core.channel.post({
                  kind: 'remote-applied',
                  fromTabId: core.channel.tabId,
                  ...(change.kind === 'changed' && change.ids.length > 0
                    ? { changedIds: change.ids }
                    : {}),
                });
              }
            }
          }

          return {
            ...(stopBackward ? { stopBackward: true } : {}),
            ...(hasPendingDependencies ? { hasPendingDependencies: true } : {}),
          };
        }),
      subscribeLocalChanges: (notify) => {
        core.localWriteWakes.add(notify);
        return () => {
          core.localWriteWakes.delete(notify);
        };
      },
      onPendingDependencies: () => {
        if (runSignal.aborted) return;
        if (activeLeader) {
          void backfillPrefixGapsOnLeader(local, activeLeader);
        } else {
          pendingDependenciesDuringBoot = true;
        }
      },
    };

    const runtime = ManagedRuntime.make(streamsAuthLegacy(authCallback));
    const scope = await runtime.runPromise(Scope.make());
    const readyAbort = new AbortController();
    const onReplicaAbortForReady = () => readyAbort.abort();
    runSignal.addEventListener('abort', onReplicaAbortForReady, { once: true });
    let initialHealthFailure: unknown;
    try {
      const durableStream = await runtime.runPromise(
        makeDurableStream<BatchReceiptEntry[]>({
          mode: 'explicit',
          initialReadStrategy: recovery.recovering ? 'full' : 'tail-join',
          allowMissingStream: !recovery.streamExisted,
          streamUrl,
          ...(shardUrls ? { shardUrls } : {}),
          ...(wsOptions ? { webSocket: wsOptions } : {}),
          fetch: createStreamsAttribution(rendererStreamsHost(), {
            target: streamUrl,
            shardUrls,
            fetch: core.options.fetch,
          }).fetch,
          ...(core.options.e2ee
            ? {
                payloadProtectionRequired: true,
                e2ee: {
                  provider: core.options.e2ee.provider,
                  readPolicy: core.options.e2ee.readPolicy ?? 'encrypted-only',
                  writePolicy: core.options.e2ee.writePolicy ?? 'encrypt',
                },
              }
            : {}),
          maxBatchPlaintextBytes: ROOST_STREAM_MAX_BATCH_PLAINTEXT_BYTES,
          backwardPageBytes: BACKWARD_PAGE_BYTES,
          adapter,
          persistence,
        }).pipe(Effect.provideService(Scope.Scope, scope))
      );
      const subscription = await runtime.runPromise(
        durableStream.join.pipe(Effect.provideService(Scope.Scope, scope))
      );
      const handleInitialHealth = (health: ExplicitDurableHealth): void => {
        if (runSignal.aborted || attemptSeq !== core.leaderAttemptSeq) return;
        if (core.refusedError) {
          initialHealthFailure ??= core.refusedError;
          readyAbort.abort();
          return;
        }
        mapHealthToSyncState(health);
        if (core.refusedError) {
          initialHealthFailure ??= core.refusedError;
          readyAbort.abort();
          return;
        }
        if (health.ready && core.status.phase !== 'retrying') {
          core.channel.broadcastSyncStatus(core.status, true);
          return;
        }
        if (
          core.leaderRuntime &&
          core.leaderRuntime === activeLeader &&
          core.status.phase === 'retrying'
        ) {
          core.channel.broadcastSyncStatus(core.status, false);
          return;
        }
        if (health.lastError && !initialHealthFailure) {
          const writeBlockedErr =
            health.writeBlocked && isWriteBlockedTransportError(health.lastError);
          if (writeBlockedErr && health.ready && health.online) return;
          const httpStatus = getTransportErrorStatus(health.lastError);
          initialHealthFailure =
            httpStatus !== undefined && !writeBlockedErr
              ? new RoostCloudHistoryRequestError(httpStatus)
              : new RoostCloudHistoryTransportError();
          readyAbort.abort();
        }
      };
      const healthFiber = await runtime.runPromise(
        EffectStream.runForEach(subscription.healthChanges, (health) =>
          Effect.sync(() => handleInitialHealth(health))
        ).pipe(
          Effect.catchCause(() => Effect.void),
          Effect.forkIn(scope)
        )
      );
      const missingStreamProbeFiber = await runtime.runPromise(
        Effect.gen(function* () {
          let delayMs = 1_000;
          while (!runSignal.aborted && !core.refusedError && !subscription.health.streamExists) {
            yield* Effect.sleep(Duration.millis(delayMs));
            if (runSignal.aborted || core.refusedError || subscription.health.streamExists) break;
            yield* durableStream.nudgeRead.pipe(Effect.catchCause(() => Effect.void));
            delayMs = Math.min(5_000, delayMs * 2);
          }
        }).pipe(
          Effect.catchCause(() => Effect.void),
          Effect.forkIn(scope)
        )
      );
      if (runSignal.aborted) {
        throw core.abort.signal.aborted
          ? new Error('Roost history replica is disposed')
          : new RoostCloudHistoryTransportError();
      }
      const nextLeader: LeaderRuntime = {
        streamUrl,
        durableStream,
        subscription,
        scope,
        runtime,
        healthFiber,
        missingStreamProbeFiber,
        get readOnlyPullSkipSeq() {
          return readOnlyPullSkipSeq;
        },
      };
      activeLeader = nextLeader;
      core.bootingLeader = nextLeader;
      if (
        (pendingDependenciesDuringBoot || subscription.health.hasPendingDependencies) &&
        !runSignal.aborted
      ) {
        pendingDependenciesDuringBoot = false;
        void backfillPrefixGapsOnLeader(local, activeLeader);
      }
      handleInitialHealth(subscription.health);

      try {
        await runtime.runPromise(subscription.awaitReady, { signal: readyAbort.signal });
      } catch (error) {
        if (core.refusedError) throw core.refusedError;
        if (initialHealthFailure) throw initialHealthFailure;
        if (error instanceof DurableFailure) throw normalizeReplicaFailure(error);
        throw error;
      }
      if (core.refusedError) throw core.refusedError;
      if (initialHealthFailure) throw initialHealthFailure;
      const backState = await readBackwardState(local, streamUrl);
      if (recovery.recovering || !backState.initialized) {
        await saveBackwardState(local, {
          version: ROOST_STREAM_PROGRESS_VERSION,
          streamUrl,
          initialized: true,
          reachedStart: recovery.recovering || !subscription.health.streamExists,
          ...(!recovery.recovering && backState.beforeOffset
            ? { beforeOffset: backState.beforeOffset }
            : {}),
        });
      }
      if (runSignal.aborted) {
        throw core.abort.signal.aborted
          ? new Error('Roost history replica is disposed')
          : new RoostCloudHistoryTransportError();
      }
      if (core.refusedError) throw core.refusedError;
      if (core.bootingLeader === nextLeader) core.bootingLeader = undefined;
      core.leaderRuntime = nextLeader;
      if (readOnlyPullSkipSeq > 0 && (!core.options.canWrite || core.options.canWrite())) {
        triggerLeaderRefresh(nextLeader);
      }
      mapHealthToSyncState(subscription.health);
      core.channel.broadcastSyncStatus(core.status, true);
      return nextLeader;
    } catch (error) {
      if (core.bootingLeader === activeLeader) core.bootingLeader = undefined;
      if (core.leaderRuntime === activeLeader) core.leaderRuntime = undefined;
      if (activeLeader) {
        await teardownLeader(activeLeader);
      } else {
        await runtime.runPromise(Scope.close(scope, Exit.void)).catch(() => {});
        await runtime.dispose().catch(() => {});
      }
      throw error;
    } finally {
      runSignal.removeEventListener('abort', onReplicaAbortForReady);
    }
  };

  const confirmHealthAfterProbe = async (
    leader: LeaderRuntime,
    writeBlockedStatus?: number
  ): Promise<boolean> => {
    await leader.runtime.runPromise(leader.durableStream.nudgeRead).catch(() => {});
    const health = leader.subscription.health;
    if (!health.ready || !health.online) return false;
    if (terminalHealthRefusalStatus(health) === undefined && health.lastError !== undefined) {
      syncedLastErrorRef = health.lastError;
    }
    mapHealthToSyncState(health);
    if (core.refusedError) throw core.refusedError;
    if (core.status.phase === 'retrying') {
      core.report(
        writeBlockedStatus !== undefined
          ? { phase: 'ready', writeBlocked: true, httpStatus: writeBlockedStatus }
          : { phase: 'ready' }
      );
    }
    if (core.status.phase !== 'retrying') {
      core.channel.broadcastSyncStatus(core.status, true);
      return true;
    }
    return false;
  };

  const probeRetryingLeader = async (): Promise<void> => {
    const leader = core.leaderRuntime;
    if (!core.isLeader || !leader || core.status.phase !== 'retrying') return;
    try {
      const outcome = await leader.runtime.runPromise(leader.durableStream.sync, {
        signal: AbortSignal.any([core.abort.signal, core.syncAbort.signal]),
      });
      if (core.refusedError) throw core.refusedError;
      if (core.leaderRuntime !== leader) throw new RoostCloudHistoryTransportError();
      if (outcome.kind === 'confirmed' && (await confirmHealthAfterProbe(leader))) return;
      throw new RoostCloudHistoryTransportError();
    } catch (error) {
      if (core.refusedError) throw core.refusedError;
      if (
        core.leaderRuntime === leader &&
        error instanceof DurableFailure &&
        isWriteBlockedTransportError(error.transport)
      ) {
        const st = getTransportErrorStatus(error.transport);
        core.writeBlockedError = new RoostCloudHistoryRequestError(st ?? 403);
        const health = leader.subscription.health;
        if (
          health.ready &&
          health.online &&
          health.streamExists &&
          (await confirmHealthAfterProbe(leader, st ?? 403))
        ) {
          return;
        }
        const retryFailure = new RoostCloudHistoryTransportError();
        const { retryStatus } = toRetryFailure(st);
        core.report({
          phase: 'retrying',
          writeBlocked: true,
          ...(retryStatus !== undefined ? { httpStatus: retryStatus } : {}),
        });
        throw retryFailure;
      }
      if (!core.isSyncAllowed()) throw new RoostCloudHistoryTransportError();
      const classified = normalizeReplicaFailure(error);
      const refusal = toRefusalError(classified);
      if (refusal) {
        core.latchRefusal(refusal);
        throw refusal;
      }
      if (classified instanceof RoostCloudHistoryRequestError) {
        core.report({ phase: 'retrying', httpStatus: classified.status });
      }
      throw classified;
    }
  };

  return {
    teardownLeaderRuntime,
    mapHealthToSyncState,
    runBackwardOp,
    fetchOneBackwardPageOnLeader,
    drainSameTurnSequenceGapsOnLeader,
    fetchOlderUntilSatisfiedOnLeader,
    backfillToStartOnLeader,
    awaitUploadedOnLeader,
    startLeaderRuntime,
    probeRetryingLeader,
    getActiveTeardown: () => activeTeardown,
    getBackwardOpSerial: () => backwardOpSerial,
  };
}
