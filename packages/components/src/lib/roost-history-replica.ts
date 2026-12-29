import type { PayloadProtectionProvider } from '@loro-dev/streams-crdt';
import { LodyHistory, type VisibleMessageEntry } from '@loro-dev/roost/lody-history';
import { logicalWorkScope } from '@loro-dev/roost/sync';
import {
  LORO_STREAMS_BUCKET_ID,
  SESSION_HISTORY_READ_MAX_PAGE,
  RoostCloudHistoryRequestError,
  RoostCloudHistoryTransportError,
  getLoroSessionHistoryStreamId,
  type LoroStreamsWebSocketOptions,
  type PermissionOutcome,
  type RoostCloudSyncState,
  type SessionId,
  type WorkspaceId,
} from '@lody/shared';
import {
  createRoostDirectoryRow,
  readSessionHistoryMetadata,
  selectTurnOutput,
  type SessionDataChangeListener,
  type SessionEntry,
  type SessionHistoryDirectoryPage,
  type SessionHistoryReader,
  type SessionInputAcceptanceResult,
  type SessionTurn,
  type SessionTurnRead,
} from '@lody/shared/session-data';
import {
  INITIAL_WAIT_TIMEOUT_MS,
  LEADER_RPC_TIMEOUT_MS,
  createReplicaChannelClient,
  type SyncChannelMessage,
} from './roost-replica/channel-rpc';
import { createDirectWriteOperations } from './roost-replica/direct-writes';
import {
  RoostLocalReadOnlyError,
  deserializeChannelError,
  isTerminalRefusalStatus,
  normalizeReplicaFailure,
  serializeChannelError,
  toRefusalError,
  toRetryFailure,
} from './roost-replica/errors';
import {
  createLeaderOperations,
  nudgeLeaderWrites,
  teardownLeader,
  triggerLeaderRefresh,
  type LeaderRuntime,
  type ReplicaCore,
} from './roost-replica/leader-runtime';
import {
  decodeCursor,
  filterLatestVisibleEntries,
  projectVisibleEntries,
  selectAuthoritativePrimaryTurnIds,
  selectAuthoritativeVisibleEntry,
  toDirectoryPage,
} from './roost-replica/projection';
import {
  MAX_TAIL_JOIN_PAGES,
  PAGE_SIZE,
  ROOST_HISTORY_REPLICA_DB_PREFIX,
  acquireDatabase,
  clone,
  computeRemoteId,
  createPendingUploadTracker,
  getOrCreateRoostDeviceIdentity,
  hex,
  readBackwardState,
  readCurrentBackwardState,
  resetRoostDeviceIdentityCacheForTests,
  roostReplicaDbName,
  type OpenedLocalReplica,
} from './roost-replica/storage';

export { ROOST_HISTORY_REPLICA_DB_PREFIX, resetRoostDeviceIdentityCacheForTests };

export type RoostStreamsTransportAccess = {
  readonly token: string;
  readonly gatewayBaseUrl: string;
  readonly bucketId?: string;
  readonly shardHostSuffix?: string;
};

export type RoostHistoryReplicaOptions = {
  readonly accountId?: string | null;
  readonly workspaceId: WorkspaceId;
  readonly sessionId: SessionId;
  readonly resolveStreamsTransport: (options?: {
    readonly forceRefresh?: boolean;
    readonly previousToken?: string;
    readonly signal?: AbortSignal;
  }) => Promise<RoostStreamsTransportAccess>;
  readonly bucketId?: string;
  readonly resolveBucketId?: () => string | null | undefined;
  readonly e2ee?: {
    readonly provider: PayloadProtectionProvider;
    readonly canReadRetainedPrivateHistory?: (sessionId: SessionId) => Promise<boolean>;
    readonly readPolicy?: 'encrypted-only';
    readonly writePolicy?: 'encrypt';
  };
  readonly canWrite?: () => boolean;
  readonly isSyncAllowed?: () => boolean;
  readonly webSocketEnabled?: boolean;
  readonly wsAuthPoolKey?: string;
  readonly webSocketAuth?: LoroStreamsWebSocketOptions['auth'];
  readonly fetch?: typeof fetch;
  readonly dbName?: string;
  readonly deviceSeed?: Uint8Array;
  readonly disableWebLocks?: boolean;
  readonly onSyncState?: (state: { checkpoint: string }) => void;
};

export type RoostAcceptedUserTurn = {
  readonly turnId: string;
  readonly active: boolean;
  readonly waitForUploadAck: (timeoutMs?: number, signal?: AbortSignal) => Promise<boolean>;
};

export type RoostHistoryReplica = {
  readonly history: SessionHistoryReader;
  syncStatus(): RoostCloudSyncState;
  watchSyncStatus(listener: () => void): () => void;
  prepareLatestWindow(): Promise<void>;
  readPublishedSnapshot(): Promise<SessionEntry[]>;
  acceptUserTurn(entry: SessionTurn): Promise<RoostAcceptedUserTurn>;
  lookupUserTurn(entry: SessionTurn): Promise<SessionInputAcceptanceResult>;
  replaceTurn(turnId: string, turn: SessionTurn): Promise<void>;
  respondPermission(
    requestId: string,
    outcome: PermissionOutcome,
    options?: { readonly turnId?: string }
  ): Promise<boolean>;
  suspendSync(): Promise<void>;
  refresh(): void;
  close(): Promise<void>;
  dispose(): void;
};

export function createRoostHistoryReplica(
  options: RoostHistoryReplicaOptions
): RoostHistoryReplica {
  const physicalStreamId = getLoroSessionHistoryStreamId(options.workspaceId, options.sessionId);
  const plaintextDbName = roostReplicaDbName(options.accountId, options.workspaceId);
  const explicitDbName = options.dbName?.trim();
  if (options.e2ee && (!explicitDbName || explicitDbName === plaintextDbName)) {
    throw new Error('e2ee_replica_db_name_required');
  }
  const dbName = explicitDbName || plaintextDbName;
  const lockName = `lody:roost-sync:${dbName}:${options.sessionId}`;
  const usesWebLocks =
    !options.disableWebLocks && typeof globalThis.navigator?.locks?.request === 'function';

  const abort = new AbortController();
  const listeners = new Set<SessionDataChangeListener>();
  const statusListeners = new Set<() => void>();
  const channel = createReplicaChannelClient(lockName, options.disableWebLocks, abort.signal);

  let openedPromise: Promise<OpenedLocalReplica> | undefined;
  let openedLocal: OpenedLocalReplica | undefined;
  let lastAttemptWasLeader = false;
  let lastYieldedAttemptSeq = 0;
  let activeLeaderRun: Promise<void> | undefined;
  let activePurge: Promise<void> = Promise.resolve();
  let leaderReadyReject: ((error: unknown) => void) | undefined;
  let releaseLockResolve: (() => void) | undefined;
  let yieldActiveLeader: (() => void) | undefined;
  let leaderStarted = false;
  let activeRecovery: Promise<void> | undefined;

  const core: ReplicaCore = {
    options,
    physicalStreamId,
    abort,
    syncAbort: new AbortController(),
    channel,
    localWriteWakes: new Set(),
    localWrittenIds: new Set(),
    pendingUploads: createPendingUploadTracker(),
    status: { phase: 'idle' },
    refusedError: undefined,
    writeBlockedError: undefined,
    hasAuthorizedWindow: false,
    isLeader: false,
    pendingFollowerWrite: false,
    pendingFollowerWriteSeq: 0,
    peerLocalWritePending: false,
    peerLocalWriteSeq: 0,
    onReadOnlyPullSkip: () => {
      if (core.peerLocalWritePending && usesWebLocks) {
        core.peerLocalWritePending = false;
        yieldActiveLeader?.();
      }
    },
    leaderAttemptSeq: 0,
    bootingLeader: undefined,
    leaderRuntime: undefined,
    leaderReadyPromise: undefined,
    currentStreamUrl: undefined,
    isSyncAllowed: () => !abort.signal.aborted && (options.isSyncAllowed?.() ?? true),
    assertOpen() {
      if (abort.signal.aborted) throw new Error('Roost history replica is disposed');
    },
    assertNotRefused() {
      core.assertOpen();
      if (core.refusedError) throw core.refusedError;
    },
    assertWritable() {
      core.assertNotRefused();
      if (options.canWrite && !options.canWrite()) throw new RoostCloudHistoryRequestError(403);
      if (core.writeBlockedError) throw core.writeBlockedError;
      if (!core.isSyncAllowed()) throw new RoostCloudHistoryTransportError();
    },
    report(next) {
      if (abort.signal.aborted) return;
      if (core.refusedError && next.phase !== 'refused') return;
      const effective: RoostCloudSyncState =
        !core.refusedError && core.writeBlockedError
          ? {
              ...next,
              writeBlocked: true,
              ...(next.httpStatus === undefined
                ? { httpStatus: core.writeBlockedError.status }
                : {}),
            }
          : next;
      if (
        core.status.phase === effective.phase &&
        core.status.httpStatus === effective.httpStatus &&
        core.status.writeBlocked === effective.writeBlocked
      ) {
        return;
      }
      core.status = effective;
      for (const listener of statusListeners) {
        try {
          listener();
        } catch {}
      }
    },
    notifyLocalChange(change) {
      if (abort.signal.aborted) return;
      for (const listener of listeners) {
        try {
          listener(change);
        } catch (error) {
          console.error('Roost browser replica observer failed', error);
        }
      }
    },
    latchRefusal(error) {
      if (core.refusedError || !core.isSyncAllowed()) return;
      core.refusedError = error;
      core.hasAuthorizedWindow = false;
      core.localWrittenIds.clear();
      core.pendingFollowerWrite = false;
      core.peerLocalWritePending = false;
      channel.rejectPending(error);
      const refusedStatus: RoostCloudSyncState = { phase: 'refused', httpStatus: error.status };
      channel.broadcastSyncStatus(refusedStatus, false);
      releaseLockResolve?.();
      const closed = leaderOps.teardownLeaderRuntime();
      // Only verified access loss can erase the protected replica and its outbox.
      if (!options.e2ee && (error.status === 401 || error.status === 403 || error.status === 410)) {
        const purge = closed
          .then(async () => {
            const existing = openedLocal;
            if (existing && !existing.lease.storage.closed) {
              await existing.lease.store.purgeStream(existing.physicalStreamId).catch(() => {});
              return;
            }
            const lease = await acquireDatabase(dbName).catch(() => undefined);
            if (!lease) return;
            try {
              await lease.store.purgeStream(physicalStreamId).catch(() => {});
            } finally {
              await lease.release().catch(() => {});
            }
          })
          .catch(() => {})
          .finally(() => {
            core.notifyLocalChange({ kind: 'structure' });
          });
        activePurge = activePurge.then(
          () => purge,
          () => purge
        );
        core.report(refusedStatus);
      } else {
        core.report(refusedStatus);
        core.notifyLocalChange({ kind: 'structure' });
      }
    },
    onFollowerRefused(httpStatus) {
      const refusal = core.refusedError ?? new RoostCloudHistoryRequestError(httpStatus);
      core.refusedError = refusal;
      core.hasAuthorizedWindow = false;
      core.localWrittenIds.clear();
      core.pendingFollowerWrite = false;
      core.peerLocalWritePending = false;
      core.report({ phase: 'refused', httpStatus: refusal.status });
      channel.rejectPending(refusal);
      return refusal;
    },
    ensureLocal: (ensureOptions) => ensureLocal(ensureOptions),
    ensureLeadershipStarted: () => ensureLeadershipStarted(),
    prepareLatestWindow: () => prepareLatestWindow(),
    ensureBackwardSatisfied: (local, isSatisfied) => ensureBackwardSatisfied(local, isSatisfied),
    ensureBackfilledToStart: (local) => ensureBackfilledToStart(local),
    readTurnById: (turnId) => readTurnById(turnId),
  };

  const leaderOps = createLeaderOperations(core);

  const raceWithSignal = async <T>(work: Promise<T>, signal?: AbortSignal): Promise<T> => {
    if (!signal) return work;
    if (signal.aborted) throw new RoostCloudHistoryTransportError();
    return await new Promise<T>((resolve, reject) => {
      const onAbort = () => reject(new RoostCloudHistoryTransportError());
      signal.addEventListener('abort', onAbort, { once: true });
      work.then(
        (value) => {
          signal.removeEventListener('abort', onAbort);
          resolve(value);
        },
        (error) => {
          signal.removeEventListener('abort', onAbort);
          reject(error);
        }
      );
    });
  };

  const recoverClosedLocalIfNeeded = async (recoverOptions?: {
    readonly signal?: AbortSignal;
    readonly insideLeaderRun?: boolean;
  }): Promise<boolean> => {
    if (!openedLocal || !openedLocal.lease.storage.closed) return false;
    if (activeRecovery) {
      await raceWithSignal(activeRecovery, recoverOptions?.signal);
      return true;
    }
    const run = (async () => {
      const dead = openedLocal;
      if (!dead || !dead.lease.storage.closed) return;
      if (!recoverOptions?.insideLeaderRun) {
        await suspendSync();
      } else {
        core.pendingUploads.reset();
      }
      if (openedLocal === dead) {
        openedLocal = undefined;
        openedPromise = undefined;
      }
      await dead.lease.release().catch(() => {});
    })();
    let wrapped!: Promise<void>;
    wrapped = run.finally(() => {
      if (activeRecovery === wrapped) activeRecovery = undefined;
    });
    activeRecovery = wrapped;
    await raceWithSignal(activeRecovery, recoverOptions?.signal);
    return true;
  };

  const ensureLocal = async (ensureOptions?: {
    readonly signal?: AbortSignal;
    readonly insideLeaderRun?: boolean;
  }): Promise<OpenedLocalReplica> => {
    core.assertOpen();
    if (ensureOptions?.signal?.aborted) throw new RoostCloudHistoryTransportError();
    let recovered = false;
    if (openedLocal && openedLocal.lease.storage.closed) {
      recovered = await recoverClosedLocalIfNeeded(ensureOptions);
      core.assertOpen();
      if (ensureOptions?.signal?.aborted) throw new RoostCloudHistoryTransportError();
    }
    if (openedPromise) return await raceWithSignal(openedPromise, ensureOptions?.signal);
    openedPromise = (async () => {
      let resolvedBucketId: string | undefined;
      if (options.e2ee) {
        const transportSignal = ensureOptions?.signal
          ? AbortSignal.any([abort.signal, ensureOptions.signal])
          : abort.signal;
        resolvedBucketId =
          options.bucketId ??
          options.resolveBucketId?.() ??
          (await options.resolveStreamsTransport({ signal: transportSignal })).bucketId;
        if (!resolvedBucketId || resolvedBucketId === LORO_STREAMS_BUCKET_ID) {
          throw new Error('e2ee_content_bucket_unavailable');
        }
      } else {
        resolvedBucketId = options.bucketId ?? LORO_STREAMS_BUCKET_ID;
      }
      const [lease, remoteId] = await Promise.all([
        acquireDatabase(dbName),
        computeRemoteId(resolvedBucketId, physicalStreamId),
      ]);
      if (abort.signal.aborted) {
        await lease.release().catch(() => {});
        throw new Error('Roost history replica is disposed');
      }
      const stream = lease.store.stream(physicalStreamId);
      const identity = getOrCreateRoostDeviceIdentity(options.deviceSeed);
      const history = new LodyHistory(stream, identity);
      openedLocal = {
        lease,
        stream,
        history,
        explicitSync: lease.explicitSync,
        scope: logicalWorkScope(remoteId, physicalStreamId),
        bucketId: resolvedBucketId,
        encrypted: Boolean(options.e2ee),
        localOwnerHex: hex(identity.owner()),
        remoteId,
        physicalStreamId,
      };
      return openedLocal;
    })().catch((error) => {
      openedPromise = undefined;
      throw error;
    });
    const local = await raceWithSignal(openedPromise, ensureOptions?.signal);
    if (
      recovered &&
      !ensureOptions?.insideLeaderRun &&
      !core.refusedError &&
      core.isSyncAllowed()
    ) {
      ensureLeadershipStarted();
    }
    return local;
  };

  const ensureLeadershipStarted = (): void => {
    if (abort.signal.aborted) return;
    if (core.refusedError) {
      core.leaderReadyPromise = Promise.reject(core.refusedError);
      void core.leaderReadyPromise.catch(() => {});
      return;
    }
    if (!core.isSyncAllowed()) {
      core.leaderReadyPromise = Promise.reject(new RoostCloudHistoryTransportError());
      void core.leaderReadyPromise.catch(() => {});
      return;
    }
    if (leaderStarted) return;
    leaderStarted = true;
    lastAttemptWasLeader = false;
    const attemptSeq = ++core.leaderAttemptSeq;
    const runSignal = AbortSignal.any([abort.signal, core.syncAbort.signal]);
    const attemptAbort = new AbortController();
    const attemptSignal = AbortSignal.any([runSignal, attemptAbort.signal]);
    let yieldedForWriter = false;
    const yieldThisAttempt = () => {
      if (attemptSeq !== core.leaderAttemptSeq || !usesWebLocks || yieldedForWriter) return;
      yieldedForWriter = true;
      lastYieldedAttemptSeq = attemptSeq;
      core.isLeader = false;
      lastAttemptWasLeader = false;
      attemptAbort.abort();
      releaseLockResolve?.();
    };
    let resolveThisAttempt!: () => void;
    let rejectThisAttempt!: (error: unknown) => void;
    core.leaderReadyPromise = new Promise<void>((resolve, reject) => {
      resolveThisAttempt = resolve;
      rejectThisAttempt = reject;
      leaderReadyReject = reject;
    });
    void core.leaderReadyPromise.catch(() => {});

    const runAsLeader = async (): Promise<void> => {
      if (abort.signal.aborted) {
        rejectThisAttempt(new Error('Roost history replica is disposed'));
        return;
      }
      if (attemptSeq !== core.leaderAttemptSeq || runSignal.aborted || !core.isSyncAllowed()) {
        if (attemptSeq === core.leaderAttemptSeq && !abort.signal.aborted && !core.refusedError) {
          leaderStarted = false;
        }
        const transportErr = new RoostCloudHistoryTransportError();
        channel.rejectPending(transportErr);
        rejectThisAttempt(transportErr);
        return;
      }
      if (core.refusedError) {
        rejectThisAttempt(core.refusedError);
        return;
      }
      core.isLeader = true;
      core.peerLocalWritePending = false;
      yieldActiveLeader = yieldThisAttempt;
      core.pendingUploads.reset();
      lastAttemptWasLeader = true;
      channel.notifyLeaderPromoted();
      let runSucceeded = false;
      let runError: unknown;
      let myLeader: LeaderRuntime | undefined;
      let attemptReleaseResolve: (() => void) | undefined;
      try {
        myLeader = await leaderOps.startLeaderRuntime(attemptSignal, attemptSeq);
        if (attemptSeq !== core.leaderAttemptSeq || attemptSignal.aborted) {
          throw new RoostCloudHistoryTransportError();
        }
        if (!yieldedForWriter) core.pendingFollowerWrite = false;
        runSucceeded = true;
        resolveThisAttempt();
        await new Promise<void>((resolve) => {
          attemptReleaseResolve = resolve;
          if (attemptSeq === core.leaderAttemptSeq) releaseLockResolve = resolve;
          if (
            attemptSeq !== core.leaderAttemptSeq ||
            attemptSignal.aborted ||
            core.refusedError ||
            yieldedForWriter
          ) {
            return resolve();
          }
          attemptSignal.addEventListener('abort', () => resolve(), { once: true });
        });
      } catch (error) {
        runError = error;
        if (attemptSeq === core.leaderAttemptSeq && !runSignal.aborted) {
          if (!core.isSyncAllowed()) {
            runError = new RoostCloudHistoryTransportError();
          } else {
            const classified = normalizeReplicaFailure(error);
            const refusal = toRefusalError(classified);
            if (refusal) core.latchRefusal(refusal);
            else if (!yieldedForWriter) {
              if (classified instanceof RoostCloudHistoryRequestError) {
                core.report({ phase: 'retrying', httpStatus: classified.status });
              } else {
                core.report({ phase: 'retrying' });
              }
            }
            runError = core.refusedError ?? classified;
          }
        }
      } finally {
        if (yieldActiveLeader === yieldThisAttempt) yieldActiveLeader = undefined;
        if (attemptReleaseResolve && releaseLockResolve === attemptReleaseResolve) {
          releaseLockResolve = undefined;
        }
        if (attemptSeq === core.leaderAttemptSeq) {
          core.isLeader = false;
          if (yieldedForWriter) lastAttemptWasLeader = false;
        }
        if (myLeader) {
          if (core.leaderRuntime === myLeader) core.leaderRuntime = undefined;
          if (core.bootingLeader === myLeader) core.bootingLeader = undefined;
          await teardownLeader(myLeader);
        }
        if (attemptSeq === core.leaderAttemptSeq) {
          await leaderOps.teardownLeaderRuntime();
          if (!abort.signal.aborted && !core.refusedError) leaderStarted = false;
        }
        if (!runSucceeded) {
          rejectThisAttempt(
            core.refusedError ??
              runError ??
              (abort.signal.aborted
                ? new Error('Roost history replica is disposed')
                : new RoostCloudHistoryTransportError())
          );
        }
      }
    };

    const locks = !options.disableWebLocks ? globalThis.navigator?.locks : undefined;
    if (locks && typeof locks.request === 'function') {
      const run = locks
        .request(lockName, { signal: runSignal }, () => runAsLeader())
        .then(() => {
          if (
            yieldedForWriter &&
            attemptSeq === core.leaderAttemptSeq &&
            !abort.signal.aborted &&
            !runSignal.aborted &&
            !core.refusedError &&
            core.isSyncAllowed()
          ) {
            ensureLeadershipStarted();
          }
        })
        .catch((error) => {
          if (attemptSeq === core.leaderAttemptSeq && !abort.signal.aborted && !core.refusedError) {
            leaderStarted = false;
          }
          rejectThisAttempt(
            abort.signal.aborted
              ? new Error('Roost history replica is disposed')
              : runSignal.aborted
                ? new RoostCloudHistoryTransportError()
                : normalizeReplicaFailure(error)
          );
        });
      activeLeaderRun = run.then(() => undefined);
    } else {
      activeLeaderRun = runAsLeader();
    }
  };

  const applyFollowerSyncStatus = (nextStatus: RoostCloudSyncState): void => {
    if (core.refusedError) return;
    if (nextStatus.phase === 'refused' && isTerminalRefusalStatus(nextStatus.httpStatus)) {
      core.onFollowerRefused(nextStatus.httpStatus);
      core.notifyLocalChange({ kind: 'structure' });
      return;
    }
    if (nextStatus.writeBlocked) {
      if (nextStatus.httpStatus === 403 || nextStatus.httpStatus === 507) {
        core.writeBlockedError = new RoostCloudHistoryRequestError(nextStatus.httpStatus);
      } else {
        core.writeBlockedError ??= new RoostCloudHistoryRequestError(403);
      }
    } else if (nextStatus.phase === 'ready' || nextStatus.phase === 'syncing') {
      core.writeBlockedError = undefined;
    }
    if (nextStatus.phase === 'ready' || nextStatus.phase === 'syncing') {
      core.hasAuthorizedWindow = true;
    }
    if (nextStatus.phase === 'retrying') {
      const { retryStatus } = toRetryFailure(nextStatus.httpStatus);
      core.report({
        phase: 'retrying',
        ...(nextStatus.writeBlocked ? { writeBlocked: true } : {}),
        ...(retryStatus !== undefined ? { httpStatus: retryStatus } : {}),
      });
      return;
    }
    core.report(nextStatus);
  };

  const awaitReadyLeaderOnChannel = async (): Promise<LeaderRuntime | undefined> => {
    if (core.leaderRuntime) return core.leaderRuntime;
    if (core.isLeader && core.leaderReadyPromise) {
      await core.leaderReadyPromise.catch(() => undefined);
    }
    return core.leaderRuntime;
  };

  channel.onMessage((msg) => {
    if (msg.kind === 'leader-announced' && !core.isLeader) {
      channel.resendPending();
      if (
        core.pendingFollowerWrite &&
        !abort.signal.aborted &&
        !core.refusedError &&
        core.isSyncAllowed() &&
        leaderStarted &&
        (!options.canWrite || options.canWrite())
      ) {
        channel.post({ kind: 'local-write', fromTabId: channel.tabId });
      }
      return;
    }
    if (msg.kind === 'remote-applied') {
      if (!core.isSyncAllowed()) return;
      core.notifyLocalChange(
        msg.changedIds && msg.changedIds.length > 0
          ? { kind: 'changed', ids: [...msg.changedIds] }
          : { kind: 'structure' }
      );
      return;
    }
    if (msg.kind === 'sync-status' && !core.isLeader) {
      if (!core.isSyncAllowed() && msg.status.phase !== 'refused') return;
      applyFollowerSyncStatus(msg.status);
      if (msg.initialized || msg.status.phase === 'refused') {
        channel.resolvePendingKind('request-sync-status', msg);
      }
      return;
    }
    if (core.refusedError) {
      const refused = core.refusedError;
      if (msg.kind === 'request-sync-status') {
        channel.broadcastSyncStatus(
          { phase: 'refused', httpStatus: refused.status },
          false,
          msg.requestId
        );
      } else if (msg.kind === 'request-older' || msg.kind === 'request-backfill') {
        channel.post({
          kind: msg.kind === 'request-older' ? 'older-done' : 'backfill-done',
          fromTabId: channel.tabId,
          requestId: msg.requestId,
          ok: false,
          ...serializeChannelError(refused, refused),
        });
      } else if (msg.kind === 'request-upload-ack') {
        channel.post({
          kind: 'upload-acked',
          fromTabId: channel.tabId,
          requestId: msg.requestId,
          acked: false,
          error: refused.message,
          httpStatus: refused.status,
          refused: true,
        });
      }
      return;
    }
    if (msg.kind === 'local-write') {
      core.pendingUploads.markPending();
      if (!core.isSyncAllowed()) return;
      if (core.isLeader) {
        if (options.canWrite && !options.canWrite() && usesWebLocks) {
          core.peerLocalWritePending = false;
          yieldActiveLeader?.();
        } else {
          core.peerLocalWriteSeq += 1;
          core.peerLocalWritePending = true;
          nudgeLeaderWrites(core.leaderRuntime ?? core.bootingLeader, core.localWriteWakes);
        }
      }
      core.notifyLocalChange({ kind: 'structure' });
      return;
    }
    if (!core.isLeader) return;
    if (msg.kind === 'request-refresh') {
      if (msg.canWrite && options.canWrite && !options.canWrite() && usesWebLocks) {
        yieldActiveLeader?.();
        return;
      }
      const activeLeader = core.leaderRuntime ?? core.bootingLeader;
      if (activeLeader) triggerLeaderRefresh(activeLeader);
      return;
    }
    const isYieldedAttempt = (seq: number): boolean =>
      lastYieldedAttemptSeq === seq &&
      !core.isLeader &&
      usesWebLocks &&
      !abort.signal.aborted &&
      !core.refusedError &&
      core.isSyncAllowed();
    if (msg.kind === 'request-sync-status') {
      const handlerAttemptSeq = core.leaderAttemptSeq;
      void (async () => {
        const activeLeader = await awaitReadyLeaderOnChannel();
        if (core.refusedError) {
          channel.broadcastSyncStatus(
            { phase: 'refused', httpStatus: core.refusedError.status },
            false,
            msg.requestId
          );
          return;
        }
        if (!activeLeader) {
          if (isYieldedAttempt(handlerAttemptSeq)) return;
          channel.broadcastSyncStatus(core.status, false, msg.requestId);
          return;
        }
        const local = await ensureLocal();
        const back = await readBackwardState(local, activeLeader.streamUrl);
        if (!core.isLeader && isYieldedAttempt(handlerAttemptSeq)) return;
        channel.broadcastSyncStatus(core.status, back.initialized, msg.requestId);
      })().catch(() => {});
      return;
    }
    if (msg.kind === 'request-older' || msg.kind === 'request-backfill') {
      const handlerAttemptSeq = core.leaderAttemptSeq;
      const replyKind = msg.kind === 'request-older' ? 'older-done' : 'backfill-done';
      void (async () => {
        try {
          const activeLeader = await awaitReadyLeaderOnChannel();
          if (core.refusedError) throw core.refusedError;
          if (!activeLeader) {
            if (isYieldedAttempt(handlerAttemptSeq)) return;
            throw new RoostCloudHistoryTransportError();
          }
          const local = await ensureLocal();
          if (msg.kind === 'request-older') {
            await leaderOps.runBackwardOp(async () => {
              await leaderOps.fetchOneBackwardPageOnLeader(local, activeLeader, false);
              await leaderOps.drainSameTurnSequenceGapsOnLeader(local, activeLeader, false);
            });
          } else {
            await leaderOps.backfillToStartOnLeader(local, activeLeader);
          }
          channel.post({
            kind: replyKind,
            fromTabId: channel.tabId,
            requestId: msg.requestId,
            ok: true,
          });
        } catch (error) {
          if (!core.refusedError && isYieldedAttempt(handlerAttemptSeq)) return;
          channel.post({
            kind: replyKind,
            fromTabId: channel.tabId,
            requestId: msg.requestId,
            ok: false,
            ...serializeChannelError(error, core.refusedError),
          });
        }
      })();
      return;
    }
    if (msg.kind === 'request-upload-ack') {
      const replyUnacked = () =>
        channel.post({
          kind: 'upload-acked',
          fromTabId: channel.tabId,
          requestId: msg.requestId,
          acked: false,
        });
      const handleLocalReadOnly = () => {
        if (usesWebLocks) {
          yieldActiveLeader?.();
          return;
        }
        replyUnacked();
      };
      if (!core.isSyncAllowed()) {
        replyUnacked();
        return;
      }
      if (options.canWrite && !options.canWrite()) {
        handleLocalReadOnly();
        return;
      }
      void (async () => {
        try {
          const activeLeader = await awaitReadyLeaderOnChannel();
          if (core.refusedError) throw core.refusedError;
          if (!core.isSyncAllowed()) {
            replyUnacked();
            return;
          }
          if (options.canWrite && !options.canWrite()) {
            handleLocalReadOnly();
            return;
          }
          if (!msg.resumeWriteBlocked && core.writeBlockedError) throw core.writeBlockedError;
          const acked = activeLeader
            ? await leaderOps.awaitUploadedOnLeader(activeLeader, undefined, {
                resumeWriteBlocked: msg.resumeWriteBlocked,
              })
            : false;
          if (!core.isSyncAllowed()) {
            replyUnacked();
            return;
          }
          if (options.canWrite && !options.canWrite()) {
            handleLocalReadOnly();
            return;
          }
          channel.post({
            kind: 'upload-acked',
            fromTabId: channel.tabId,
            requestId: msg.requestId,
            acked,
          });
        } catch (error) {
          if (core.refusedError) {
            channel.post({
              kind: 'upload-acked',
              fromTabId: channel.tabId,
              requestId: msg.requestId,
              acked: false,
              error: core.refusedError.message,
              httpStatus: core.refusedError.status,
              refused: true,
            });
          } else if (!core.isSyncAllowed()) {
            replyUnacked();
          } else if (
            error instanceof RoostLocalReadOnlyError ||
            (options.canWrite && !options.canWrite())
          ) {
            handleLocalReadOnly();
          } else if (error instanceof RoostCloudHistoryRequestError) {
            channel.post({
              kind: 'upload-acked',
              fromTabId: channel.tabId,
              requestId: msg.requestId,
              acked: false,
              error: error.message,
              httpStatus: error.status,
              writeBlocked: true,
            });
          } else {
            replyUnacked();
          }
        }
      })();
    }
  });

  const didYieldForWritablePeer = (attemptSeq: number): boolean =>
    lastYieldedAttemptSeq === attemptSeq &&
    !core.isLeader &&
    !core.leaderRuntime &&
    usesWebLocks &&
    channel.hasChannel() &&
    !abort.signal.aborted &&
    !core.refusedError &&
    core.isSyncAllowed();

  const ensureBackwardSatisfied = async (
    local: OpenedLocalReplica,
    isSatisfied: () => Promise<boolean>
  ): Promise<void> => {
    for (let attempt = 0; attempt < MAX_TAIL_JOIN_PAGES; attempt += 1) {
      core.assertNotRefused();
      if (await isSatisfied()) return;
      if ((await readCurrentBackwardState(local, core.currentStreamUrl))?.reachedStart) return;
      if (core.isLeader) {
        const seq = core.leaderAttemptSeq;
        if (!core.leaderRuntime && core.leaderReadyPromise) {
          try {
            await core.leaderReadyPromise;
          } catch (error) {
            core.assertNotRefused();
            if (didYieldForWritablePeer(seq)) continue;
            throw error;
          }
        }
        core.assertNotRefused();
        const activeLeader = core.leaderRuntime;
        if (activeLeader && core.isLeader) {
          try {
            await leaderOps.fetchOlderUntilSatisfiedOnLeader(local, activeLeader, isSatisfied);
            return;
          } catch (error) {
            core.assertNotRefused();
            if (didYieldForWritablePeer(seq)) continue;
            throw error;
          }
        }
        if (didYieldForWritablePeer(seq)) continue;
        throw new RoostCloudHistoryTransportError();
      }
      if (!channel.hasChannel()) {
        if (core.leaderReadyPromise) await core.leaderReadyPromise;
        core.assertNotRefused();
        if (!core.isLeader || !core.leaderRuntime) throw new RoostCloudHistoryTransportError();
        await leaderOps.fetchOlderUntilSatisfiedOnLeader(local, core.leaderRuntime, isSatisfied);
        return;
      }
      let reply: Extract<SyncChannelMessage, { kind: 'older-done' }> | 'promoted';
      try {
        reply = await channel.sendFollowerRequest(
          (requestId) => ({ kind: 'request-older', fromTabId: channel.tabId, requestId }),
          (msg): msg is Extract<SyncChannelMessage, { kind: 'older-done' }> =>
            msg.kind === 'older-done',
          LEADER_RPC_TIMEOUT_MS
        );
      } catch (error) {
        core.assertNotRefused();
        if (error instanceof Error && error.name === 'AbortError') throw error;
        throw new RoostCloudHistoryTransportError();
      }
      if (reply === 'promoted') {
        const seq = core.leaderAttemptSeq;
        if (core.leaderReadyPromise) {
          try {
            await core.leaderReadyPromise;
          } catch (error) {
            core.assertNotRefused();
            if (didYieldForWritablePeer(seq)) continue;
            throw error;
          }
        }
        core.assertNotRefused();
        if (!core.isLeader && !didYieldForWritablePeer(seq)) {
          throw new RoostCloudHistoryTransportError();
        }
        continue;
      }
      if (!reply.ok) {
        throw deserializeChannelError(
          reply,
          'Failed to page older Roost history',
          core.onFollowerRefused
        );
      }
      await local.history.catchUpIndex();
    }
  };

  const ensureBackfilledToStart = async (local: OpenedLocalReplica): Promise<void> => {
    for (let attempt = 0; attempt < 6; attempt += 1) {
      core.assertNotRefused();
      if ((await readCurrentBackwardState(local, core.currentStreamUrl))?.reachedStart) return;
      if (core.isLeader) {
        const seq = core.leaderAttemptSeq;
        if (!core.leaderRuntime && core.leaderReadyPromise) {
          try {
            await core.leaderReadyPromise;
          } catch (error) {
            core.assertNotRefused();
            if (didYieldForWritablePeer(seq)) continue;
            throw error;
          }
        }
        core.assertNotRefused();
        const activeLeader = core.leaderRuntime;
        if (activeLeader && core.isLeader) {
          try {
            await leaderOps.backfillToStartOnLeader(local, activeLeader);
            return;
          } catch (error) {
            core.assertNotRefused();
            if (didYieldForWritablePeer(seq)) continue;
            throw error;
          }
        }
        if (didYieldForWritablePeer(seq)) continue;
        throw new RoostCloudHistoryTransportError();
      }
      if (channel.hasChannel()) {
        let reply: Extract<SyncChannelMessage, { kind: 'backfill-done' }> | 'promoted';
        try {
          reply = await channel.sendFollowerRequest(
            (requestId) => ({ kind: 'request-backfill', fromTabId: channel.tabId, requestId }),
            (msg): msg is Extract<SyncChannelMessage, { kind: 'backfill-done' }> =>
              msg.kind === 'backfill-done',
            LEADER_RPC_TIMEOUT_MS * 4
          );
        } catch (error) {
          core.assertNotRefused();
          if (error instanceof Error && error.name === 'AbortError') throw error;
          throw new RoostCloudHistoryTransportError();
        }
        if (reply === 'promoted') {
          const seq = core.leaderAttemptSeq;
          if (core.leaderReadyPromise) {
            try {
              await core.leaderReadyPromise;
            } catch (error) {
              core.assertNotRefused();
              if (didYieldForWritablePeer(seq)) continue;
              throw error;
            }
          }
          core.assertNotRefused();
          if (!core.isLeader && !didYieldForWritablePeer(seq)) {
            throw new RoostCloudHistoryTransportError();
          }
          continue;
        }
        if (!reply.ok) {
          throw deserializeChannelError(
            reply,
            'Failed to backfill Roost history',
            core.onFollowerRefused
          );
        }
        return;
      }
      if (core.leaderReadyPromise) await core.leaderReadyPromise;
      core.assertNotRefused();
      if (!core.isLeader || !core.leaderRuntime) throw new RoostCloudHistoryTransportError();
      await leaderOps.backfillToStartOnLeader(local, core.leaderRuntime);
      return;
    }
    throw new RoostCloudHistoryTransportError();
  };

  const prepareLatestWindow = async (): Promise<void> => {
    core.assertNotRefused();
    if (!core.isSyncAllowed()) throw new RoostCloudHistoryTransportError();
    await recoverClosedLocalIfNeeded();
    const awaitLeaderWindow = async (): Promise<void> => {
      await core.leaderReadyPromise;
      core.assertNotRefused();
      if (!core.isSyncAllowed() || !core.leaderRuntime || !core.isLeader) {
        throw new RoostCloudHistoryTransportError();
      }
      await leaderOps.probeRetryingLeader();
      core.assertNotRefused();
      if (!core.isSyncAllowed() || !core.leaderRuntime || !core.isLeader) {
        throw new RoostCloudHistoryTransportError();
      }
    };
    for (let attempt = 0; attempt < 6; attempt += 1) {
      core.assertNotRefused();
      if (!core.isSyncAllowed()) throw new RoostCloudHistoryTransportError();
      ensureLeadershipStarted();
      if (!usesWebLocks || !channel.hasChannel() || core.isLeader || lastAttemptWasLeader) {
        const seq = core.leaderAttemptSeq;
        try {
          await awaitLeaderWindow();
          return;
        } catch (error) {
          core.assertNotRefused();
          if (didYieldForWritablePeer(seq)) {
            if (core.hasAuthorizedWindow && core.status.phase !== 'retrying') return;
            continue;
          }
          throw error;
        }
      }
      let reply: Extract<SyncChannelMessage, { kind: 'sync-status' }> | 'promoted';
      try {
        reply = await channel.sendFollowerRequest(
          (requestId) => ({ kind: 'request-sync-status', fromTabId: channel.tabId, requestId }),
          (msg): msg is Extract<SyncChannelMessage, { kind: 'sync-status' }> =>
            msg.kind === 'sync-status',
          INITIAL_WAIT_TIMEOUT_MS
        );
      } catch (error) {
        core.assertNotRefused();
        if (core.isLeader) continue;
        if (error instanceof Error && error.name === 'AbortError') throw error;
        const failure = new RoostCloudHistoryTransportError();
        core.report({ phase: 'retrying' });
        throw failure;
      }
      if (reply === 'promoted') continue;
      applyFollowerSyncStatus(reply.status);
      core.assertNotRefused();
      if (reply.status.phase === 'retrying' || !reply.initialized) {
        const { retryStatus, failure } = toRetryFailure(reply.status.httpStatus);
        core.report({
          phase: 'retrying',
          ...(reply.status.writeBlocked ? { writeBlocked: true } : {}),
          ...(retryStatus !== undefined ? { httpStatus: retryStatus } : {}),
        });
        throw failure;
      }
      return;
    }
    throw new RoostCloudHistoryTransportError();
  };

  // A revoked reader can still open previously accepted history. The latest
  // encrypted batch may require a newer key. Keep its failure on the sync
  // path and never mark this stale window as current or usable for writes.
  const prepareReadWindow = async (): Promise<void> => {
    try {
      await prepareLatestWindow();
    } catch (error) {
      core.assertNotRefused();
      if (
        !(error instanceof RoostCloudHistoryTransportError) ||
        core.status.phase !== 'retrying' ||
        core.status.httpStatus !== undefined ||
        !core.isSyncAllowed() ||
        !options.sessionId.startsWith('ps1_') ||
        !(await options.e2ee?.canReadRetainedPrivateHistory?.(options.sessionId))
      )
        throw error;
      const local = await ensureLocal();
      if (!(await readCurrentBackwardState(local, core.currentStreamUrl))) throw error;
      core.assertNotRefused();
    }
  };

  const prepareLocal = async (): Promise<OpenedLocalReplica> => {
    await prepareReadWindow();
    core.assertNotRefused();
    return ensureLocal();
  };

  const preparePageRead = async (limit: number) => ({
    bounded: Math.max(1, Math.min(limit, SESSION_HISTORY_READ_MAX_PAGE)),
    local: await prepareLocal(),
  });

  const readPublishedSnapshot = async (): Promise<SessionEntry[]> => {
    const local = await prepareLocal();
    await ensureBackfilledToStart(local);
    core.assertNotRefused();
    await local.history.catchUpIndex();
    const visible = await filterLatestVisibleEntries(
      local,
      await local.history.readVisiblePrimaries()
    );
    return projectVisibleEntries(local, visible);
  };

  const sliceSnapshot = async (from: number, to: number) => {
    const all = await readPublishedSnapshot();
    const lo = Math.max(0, Math.min(from, all.length));
    const hi = Math.max(lo, Math.min(to, all.length));
    return { lo, slice: all.slice(lo, hi) };
  };

  const readLatestDirectoryPage = async (limit: number): Promise<SessionHistoryDirectoryPage> => {
    const { bounded, local } = await preparePageRead(limit);
    await ensureBackwardSatisfied(
      local,
      async () => (await local.history.countVisiblePrimaries(bounded)) >= bounded
    );
    core.assertNotRefused();
    const page = await local.history.readVisiblePrimaryPage({ latest: true, limit: bounded });
    return toDirectoryPage(local, page, core.currentStreamUrl);
  };

  const readOlderDirectoryPage = async (
    cursor: string,
    limit: number
  ): Promise<SessionHistoryDirectoryPage> => {
    const { bounded, local } = await preparePageRead(limit);
    const before = await decodeCursor(local, cursor);
    await ensureBackwardSatisfied(
      local,
      async () =>
        (await local.history.readVisiblePrimaryPage({ before, limit: bounded })).entries.length >=
        bounded
    );
    core.assertNotRefused();
    const page = await local.history.readVisiblePrimaryPage({ before, limit: bounded });
    return toDirectoryPage(local, page, core.currentStreamUrl);
  };

  const readOldestDirectoryPage = async (limit: number): Promise<SessionHistoryDirectoryPage> => {
    const { bounded, local } = await preparePageRead(limit);
    await ensureBackfilledToStart(local);
    core.assertNotRefused();
    await local.history.catchUpIndex();
    const page = await local.history.readVisiblePrimaryPage({ oldest: true, limit: bounded });
    return toDirectoryPage(local, page, core.currentStreamUrl, { hasPreviousCursor: false });
  };

  const readNewerDirectoryPage = async (
    cursor: string,
    limit: number
  ): Promise<SessionHistoryDirectoryPage> => {
    const { bounded, local } = await preparePageRead(limit);
    const after = await decodeCursor(local, cursor);
    await local.history.catchUpIndex();
    const page = await local.history.readVisiblePrimaryPage({ after, limit: bounded });
    return toDirectoryPage(local, page, core.currentStreamUrl, { hasPreviousCursor: true });
  };

  const readWithBackwardFill = async <T>(
    allLocallyWritten: boolean,
    readFromLocal: (local: OpenedLocalReplica) => Promise<T>,
    isComplete: (value: T) => boolean
  ): Promise<{ readonly local: OpenedLocalReplica; readonly value: T }> => {
    core.assertNotRefused();
    if (!core.hasAuthorizedWindow && !allLocallyWritten) {
      await prepareReadWindow();
      core.assertNotRefused();
    }
    const local = await ensureLocal();
    let value = await readFromLocal(local);
    if (!isComplete(value)) {
      await prepareLatestWindow();
      core.assertNotRefused();
      await ensureBackwardSatisfied(local, async () => isComplete(await readFromLocal(local)));
      core.assertNotRefused();
      value = await readFromLocal(local);
    }
    return { local, value };
  };

  const readTurnById = async (turnId: string): Promise<SessionTurnRead> => {
    const { local, value: entry } = await readWithBackwardFill(
      core.localWrittenIds.has(turnId),
      async (opened) =>
        selectAuthoritativeVisibleEntry(
          opened,
          await opened.history.readVisibleByBusinessId(turnId)
        ),
      (found) => found !== undefined
    );
    if (!entry) return { state: 'missing' };
    const [projected] = await projectVisibleEntries(local, [entry]);
    return projected
      ? { state: 'ready', turn: clone(projected) as SessionTurn }
      : { state: 'missing' };
  };

  const readTurnsByIds = async (
    turnIds: readonly string[]
  ): Promise<readonly SessionTurnRead[]> => {
    core.assertNotRefused();
    if (!turnIds.length) return [];
    if (!core.hasAuthorizedWindow && !turnIds.every((id) => core.localWrittenIds.has(id))) {
      await prepareReadWindow();
      core.assertNotRefused();
    }
    const local = await ensureLocal();
    const loadIdsMap = async (ids: readonly string[]) => {
      const map = new Map<string, readonly Uint8Array[]>();
      for (let offset = 0; offset < ids.length; offset += 256) {
        const found = await local.history.readVisiblePrimaryTurnIdsByBusinessIds(
          ids.slice(offset, offset + 256)
        );
        for (const [businessId, list] of found) map.set(businessId, list);
      }
      return map;
    };
    const idsMap = await loadIdsMap(turnIds);
    let selectedIds = await selectAuthoritativePrimaryTurnIds(local, idsMap);
    const missingIds = turnIds.filter((id) => !selectedIds.has(id));
    if (missingIds.length > 0) {
      await prepareLatestWindow();
      core.assertNotRefused();
      await ensureBackwardSatisfied(local, async () => {
        const found = await loadIdsMap(missingIds);
        const valid = await selectAuthoritativePrimaryTurnIds(local, found);
        return missingIds.every((id) => valid.has(id));
      });
      core.assertNotRefused();
      for (const [businessId, list] of await loadIdsMap(missingIds)) {
        idsMap.set(businessId, list);
      }
      selectedIds = await selectAuthoritativePrimaryTurnIds(local, idsMap);
    }
    const physicalIds = turnIds
      .map((id) => selectedIds.get(id))
      .filter((id): id is Uint8Array => id !== undefined);
    const primaries = physicalIds.length
      ? await local.history.readVisibleMessagesByTurnIds(physicalIds)
      : [];
    const visibleEntries: VisibleMessageEntry[] = await Promise.all(
      primaries.map(async (primary) => ({
        primary,
        states: await local.history.listStateSegments(primary.turnId),
      }))
    );
    const byId = new Map(
      (await projectVisibleEntries(local, visibleEntries)).map((entry) => [entry.id, entry])
    );
    return turnIds.map((id) => {
      const entry = byId.get(id);
      return entry ? { state: 'ready', turn: clone(entry) as SessionTurn } : { state: 'missing' };
    });
  };

  const compareTurnOrder = async (
    leftTurnId: string,
    rightTurnId: string
  ): Promise<number | null> => {
    const { value: selected } = await readWithBackwardFill(
      core.localWrittenIds.has(leftTurnId) && core.localWrittenIds.has(rightTurnId),
      async (opened) =>
        selectAuthoritativePrimaryTurnIds(
          opened,
          await opened.history.readVisiblePrimaryTurnIdsByBusinessIds([leftTurnId, rightTurnId])
        ),
      (map) => map.has(leftTurnId) && map.has(rightTurnId)
    );
    const left = selected.get(leftTurnId);
    const right = selected.get(rightTurnId);
    if (!left || !right) return null;
    const len = Math.min(left.length, right.length);
    for (let i = 0; i < len; i += 1) {
      if (left[i] !== right[i]) return left[i]! - right[i]!;
    }
    return left.length - right.length;
  };

  const history: SessionHistoryReader = {
    readMetadata: async () => {
      const all = await readPublishedSnapshot();
      return readSessionHistoryMetadata({
        readDirectory: () => all.map((entry, idx) => createRoostDirectoryRow(idx, entry)),
      });
    },
    count: async () => {
      const local = await prepareLocal();
      await ensureBackfilledToStart(local);
      core.assertNotRefused();
      await local.history.catchUpIndex();
      return (await filterLatestVisibleEntries(local, await local.history.readVisiblePrimaries()))
        .length;
    },
    readAt: async (position) => {
      const entry = (await readPublishedSnapshot())[position];
      return entry ? { state: 'ready', turn: clone(entry) as SessionTurn } : { state: 'missing' };
    },
    readTurn: readTurnById,
    readTurns: readTurnsByIds,
    readRange: async (from, to) =>
      (await sliceSnapshot(from, to)).slice.map((entry) => ({
        state: 'ready' as const,
        turn: clone(entry) as SessionTurn,
      })),
    readDirectory: async (from, to) => {
      const { lo, slice } = await sliceSnapshot(from, to);
      return slice.map((entry, offset) => createRoostDirectoryRow(lo + offset, entry));
    },
    readLatestDirectoryPage,
    readOlderDirectoryPage,
    readOldestDirectoryPage,
    readNewerDirectoryPage,
    compareTurnOrder,
    readAll: readPublishedSnapshot,
    readTurnOutput: async (userTurnId) => {
      const local = await prepareLocal();
      await ensureBackwardSatisfied(
        local,
        async () =>
          selectAuthoritativeVisibleEntry(
            local,
            await local.history.readVisibleByBusinessId(userTurnId)
          ) !== undefined
      );
      core.assertNotRefused();
      await local.history.catchUpIndex();
      const visible = await filterLatestVisibleEntries(
        local,
        await local.history.readVisiblePrimaries()
      );
      const entries = await projectVisibleEntries(local, visible);
      const rows = entries.map((entry, idx) => createRoostDirectoryRow(idx, entry));
      return selectTurnOutput(
        entries.length,
        userTurnId,
        (index) => rows[index]?.scalars,
        (index) => (entries[index] ? clone(entries[index]!) : undefined)
      );
    },
    observe(listener) {
      if (abort.signal.aborted) {
        return {
          initial: Promise.reject(new Error('Roost history replica is disposed')),
          unsubscribe: () => {},
        };
      }
      listeners.add(listener);
      ensureLeadershipStarted();
      const initialPage = readLatestDirectoryPage(PAGE_SIZE);
      let active = true;
      return {
        initial: initialPage.then((page) => page.rows.map((row) => clone(row))),
        initialPage,
        unsubscribe: () => {
          if (!active) return;
          active = false;
          listeners.delete(listener);
        },
      };
    },
  };

  const directWrites = createDirectWriteOperations(core, leaderOps.awaitUploadedOnLeader);

  const suspendSync = async (): Promise<void> => {
    if (abort.signal.aborted) return;
    const prevSyncAbort = core.syncAbort;
    core.syncAbort = new AbortController();
    prevSyncAbort.abort();
    const suspendSeq = ++core.leaderAttemptSeq;
    leaderStarted = false;
    releaseLockResolve?.();
    releaseLockResolve = undefined;
    const suspendedErr = new RoostCloudHistoryTransportError();
    leaderReadyReject?.(suspendedErr);
    leaderReadyReject = undefined;
    core.leaderReadyPromise = undefined;
    channel.rejectPending(suspendedErr);
    core.hasAuthorizedWindow = false;
    core.localWrittenIds.clear();
    core.peerLocalWritePending = false;
    core.pendingUploads.reset();
    if (!core.isSyncAllowed()) core.writeBlockedError = undefined;
    const leaderClose = leaderOps.teardownLeaderRuntime();
    await Promise.allSettled([activeLeaderRun, leaderClose, leaderOps.getActiveTeardown()]);
    if (!abort.signal.aborted && !core.refusedError && core.leaderAttemptSeq === suspendSeq) {
      core.report({ phase: 'idle' });
    }
  };

  const refresh = (): void => {
    if (abort.signal.aborted || core.refusedError || !core.isSyncAllowed()) return;
    if (openedLocal && openedLocal.lease.storage.closed) {
      void recoverClosedLocalIfNeeded().then(() => {
        if (!abort.signal.aborted && !core.refusedError && core.isSyncAllowed()) {
          ensureLeadershipStarted();
        }
      });
      return;
    }
    ensureLeadershipStarted();
    const activeLeader = core.leaderRuntime ?? core.bootingLeader;
    if (core.isLeader && activeLeader) {
      triggerLeaderRefresh(activeLeader);
      return;
    }
    const canWriteNow = leaderStarted && (!options.canWrite || options.canWrite());
    if (core.pendingFollowerWrite && canWriteNow) {
      channel.post({ kind: 'local-write', fromTabId: channel.tabId });
    }
    channel.post({
      kind: 'request-refresh',
      fromTabId: channel.tabId,
      ...(canWriteNow ? { canWrite: true } : {}),
    });
  };

  let closePromise: Promise<void> | undefined;

  const close = (): Promise<void> => {
    if (closePromise) return closePromise;
    abort.abort();
    core.syncAbort.abort();
    releaseLockResolve?.();
    const disposedErr = new Error('Roost history replica is disposed');
    leaderReadyReject?.(disposedErr);
    leaderReadyReject = undefined;
    channel.rejectPending(disposedErr);
    listeners.clear();
    statusListeners.clear();
    core.localWriteWakes.clear();
    channel.close();
    const leaderClose = leaderOps.teardownLeaderRuntime();
    closePromise = Promise.allSettled([
      activeLeaderRun,
      leaderClose,
      leaderOps.getActiveTeardown(),
      activePurge,
      leaderOps.getBackwardOpSerial(),
    ]).then(async () => {
      await openedPromise?.catch(() => undefined);
      const local = openedLocal;
      openedLocal = undefined;
      if (local) await local.lease.release().catch(() => {});
    });
    return closePromise;
  };

  const dispose = (): void => {
    void close();
  };

  return {
    history,
    syncStatus: () => core.status,
    watchSyncStatus(listener) {
      statusListeners.add(listener);
      return () => {
        statusListeners.delete(listener);
      };
    },
    prepareLatestWindow,
    readPublishedSnapshot,
    acceptUserTurn: directWrites.acceptUserTurn,
    lookupUserTurn: directWrites.lookupUserTurn,
    replaceTurn: directWrites.replaceTurn,
    respondPermission: directWrites.respondPermission,
    suspendSync,
    refresh,
    close,
    dispose,
  };
}
