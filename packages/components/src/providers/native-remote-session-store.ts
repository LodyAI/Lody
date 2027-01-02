import {
  RoostCloudHistoryRequestError,
  type MachineId,
  type RoostHistorySyncState,
  type SessionHistoryBackendKind,
  type SessionId,
} from '@lody/shared';
import {
  createRemoteControlState,
  createRemoteHistoryCommands,
  createRemoteLoroHistoryReader,
  shareObservation,
  type RemoteSessionDocPort,
  type SessionData,
  type SessionDataChangeListener,
  type SessionHistoryReader,
  type SessionSnapshot,
  type SessionTurn,
} from '@lody/shared/session-data';
import { sessionDocSchema } from '@lody/shared/session-doc-schemas';
import type { SessionDocState, SessionDocStore } from '@/atoms/runtime';
import { createConversationViewFromReader } from '@/lib/conversation-view/create-conversation-view-from-reader';
import type { CreateConversationViewFromReaderOptions } from '@/lib/conversation-view/create-conversation-view-from-reader';
import { getCanonicalWorkspaceTransportProvider } from './canonical-app-server-registry';
import {
  createCanonicalNextHistoryReader,
  type CanonicalHistoryTransport,
} from './canonical-next-history-reader';
import {
  createRendererNativeRoostPort,
  createRendererRemoteSessionPort,
  type RendererNativeRoostPort,
} from './native-workspace-meta';

/** 32 MiB soft hydration cap within the 128 MB renderer budget. */
const CANONICAL_MAX_HYDRATED_BYTES = 32 * 1024 * 1024;

/** Every root but `history`: small, read whole, refreshed when a path below changes. */
let controlRoots: readonly string[] | undefined;
const getControlRoots = (): readonly string[] => {
  controlRoots ??= Object.keys(sessionDocSchema.definition).filter((root) => root !== 'history');
  return controlRoots;
};

const ROOST_INITIAL_PAGE_SIZE = 40;
const ROOST_SYNC_REFRESH_FIRST_MS = 1_000;
const ROOST_SYNC_REFRESH_MAX_MS = 5_000;
const ROOST_SYNC_CHANGE_THROTTLE_MS = 1_000;
const ROOST_OBSERVE_RETRY_FIRST_MS = 200;
const ROOST_OBSERVE_SCOPE_RETRY_MAX_MS = 5_000;
const ROOST_OBSERVE_SCOPE_RETRY_MAX_ATTEMPTS = 12;
const ROOST_OBSERVE_TRANSPORT_FAST_ATTEMPTS = 5;
const ROOST_OBSERVE_TRANSPORT_SLOW_MS = 15_000;

const TERMINAL_REFUSED_ROOST_OBSERVE_ERROR_CODES = [
  'e2ee_upgrade_required',
  'native_doc_read_denied',
  'e2ee_member_removed',
  'e2ee_device_revoked',
] as const;

const TERMINAL_STOP_ROOST_OBSERVE_ERROR_CODES = [
  ...TERMINAL_REFUSED_ROOST_OBSERVE_ERROR_CODES,
  'native_roost_session_mismatch',
  'native_roost_unsupported',
  'native_meta_disabled',
  'native_meta_ipc_unavailable',
] as const;

const TRANSIENT_SCOPE_ROOST_OBSERVE_ERROR_CODES = [
  'native_meta_scope_denied',
  'native_access_lost',
  'native_meta_view_denied',
] as const;

type RoostObserveErrorClass = 'terminal' | 'transient-scope' | 'transient-transport';

function classifyRoostObserveError(error: unknown): {
  readonly kind: RoostObserveErrorClass;
  readonly upgradeRequired: boolean;
  readonly refused: boolean;
} {
  const message = String((error as Error | undefined)?.message ?? error);
  const upgradeRequired = message.includes('e2ee_upgrade_required');
  const isConfirmed403 = error instanceof RoostCloudHistoryRequestError && error.status === 403;
  const refused =
    isConfirmed403 ||
    TERMINAL_REFUSED_ROOST_OBSERVE_ERROR_CODES.some((code) => message.includes(code));
  if (refused || TERMINAL_STOP_ROOST_OBSERVE_ERROR_CODES.some((code) => message.includes(code))) {
    return { kind: 'terminal', upgradeRequired, refused };
  }
  if (TRANSIENT_SCOPE_ROOST_OBSERVE_ERROR_CODES.some((code) => message.includes(code))) {
    return { kind: 'transient-scope', upgradeRequired: false, refused: false };
  }
  return { kind: 'transient-transport', upgradeRequired: false, refused: false };
}

const unsupported = (command: string) => async (): Promise<never> => {
  throw new Error(`remote_session_command_unsupported:${command}`);
};

function syncStateEqual(
  left: RoostHistorySyncState | undefined,
  right: RoostHistorySyncState | undefined
): boolean {
  return (
    left?.source === right?.source &&
    left?.phase === right?.phase &&
    left?.httpStatus === right?.httpStatus &&
    left?.newerVersionPending === right?.newerVersionPending &&
    left?.writeBlocked === right?.writeBlocked
  );
}

async function awaitOrAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T | undefined> {
  if (!signal) return await promise;
  if (signal.aborted) {
    void promise.catch(() => undefined);
    return undefined;
  }
  return await new Promise<T | undefined>((resolve, reject) => {
    const onAbort = () => {
      void promise.catch(() => undefined);
      resolve(undefined);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(signal.aborted ? undefined : value);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        if (signal.aborted) resolve(undefined);
        else reject(error);
      }
    );
  });
}

/**
 * A Session store whose document stays in the engine: no replica in this
 * renderer. Control roots are read as small JSON and patched through main;
 * history comes from either the native Loro doc port (`loro`) or Electron
 * Main's native Roost IPC (`roost`) without any browser IndexedDB replica.
 */
export async function createNativeRemoteSessionStore(options: {
  readonly sessionId: SessionId;
  readonly roomId: string;
  readonly workspaceId: string;
  readonly historyBackend?: SessionHistoryBackendKind;
  readonly targetMachineId?: MachineId;
  readonly isLocalTarget?: () => boolean;
  readonly controlPort?: RemoteSessionDocPort;
  readonly roostPort?: RendererNativeRoostPort;
  readonly canonicalHistoryTransport?: CanonicalHistoryTransport;
  readonly disableCanonicalHistory?: boolean;
  readonly view?: Omit<CreateConversationViewFromReaderOptions, 'sessionId'>;
}): Promise<SessionDocStore> {
  const { sessionId, roomId, workspaceId } = options;
  const historyBackend: SessionHistoryBackendKind = options.historyBackend ?? 'loro';
  const canonicalHistoryTransport =
    options.disableCanonicalHistory === true
      ? undefined
      : (options.canonicalHistoryTransport ??
        (historyBackend === 'roost'
          ? (getCanonicalWorkspaceTransportProvider()?.createHistoryTransport(
              workspaceId,
              sessionId
            ) ?? undefined)
          : undefined));
  const port = shareObservation(
    options.controlPort ?? createRendererRemoteSessionPort(workspaceId, roomId)
  );
  const control = createRemoteControlState<SessionDocState & Record<string, unknown>>(
    port,
    getControlRoots(),
    { session: { id: sessionId } } as SessionDocState & Record<string, unknown>
  );
  try {
    await control.ready;
  } catch (error) {
    control.close();
    throw error;
  }
  const getState = (): SessionDocState => {
    const state = control.getState();
    const session = (state.session ?? {}) as Record<string, unknown>;
    return {
      ...state,
      session: { ...session, id: typeof session.id === 'string' ? session.id : sessionId },
    } as SessionDocState;
  };

  let reader: SessionHistoryReader;
  let sessionData: SessionData;
  let disposeHistoryTransport = () => {};
  let waitUntilHistorySynced: (signal?: AbortSignal) => Promise<void> = () => Promise.resolve();
  let getHistorySync: (() => RoostHistorySyncState | undefined) | undefined;
  let subscribeHistorySync: ((listener: () => void) => () => void) | undefined;

  if (canonicalHistoryTransport) {
    const canonicalReader = createCanonicalNextHistoryReader({
      workspaceId,
      sessionId,
      transport: canonicalHistoryTransport,
    });
    reader = canonicalReader;
    getHistorySync = () => canonicalReader.getHistorySync();
    subscribeHistorySync = (listener) => canonicalReader.subscribeHistorySync(listener);
    disposeHistoryTransport = () => {
      canonicalReader.dispose();
    };
    const isCloudWorkspace = workspaceId !== 'local' && !workspaceId.startsWith('lw_');
    let fallbackRoostPort: RendererNativeRoostPort | undefined;
    const getFallbackRoostPort = (): RendererNativeRoostPort => {
      fallbackRoostPort ??=
        options.roostPort ?? createRendererNativeRoostPort(workspaceId, sessionId);
      return fallbackRoostPort;
    };
    const cloudFallbackWaitForUploadAck = async (
      timeoutMs?: number,
      signal?: AbortSignal
    ): Promise<boolean> => {
      if (signal?.aborted) return false;
      if (options.isLocalTarget?.()) return true;
      const boundedMs =
        timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0
          ? Math.min(Math.trunc(timeoutMs), 60_000)
          : undefined;
      const acked =
        (await awaitOrAbort(
          getFallbackRoostPort()
            .sync({ pullOnly: false, ...(boundedMs ? { timeoutMs: boundedMs } : {}) })
            .catch(() => false),
          signal
        )) === true;
      return !signal?.aborted && acked;
    };
    const cloudFallbackAcceptTurn = async (entry: SessionTurn) => {
      const accepted = await getFallbackRoostPort().acceptUserTurn(entry);
      return {
        status: 'accepted' as const,
        turnId: accepted.turnId,
        active: accepted.active,
        localReplica: true,
        waitForUploadAck: cloudFallbackWaitForUploadAck,
      };
    };
    sessionData = {
      sessionId,
      history: canonicalReader,
      commands: {
        applyHistoryAction: async (action) => {
          if (
            action.kind === 'upsert-turn' &&
            action.beforeTurnId === undefined &&
            !action.beforeLastUser &&
            canonicalHistoryTransport.upsertTurn
          ) {
            const result = await canonicalHistoryTransport.upsertTurn({
              workspaceId,
              sessionId,
              turn: action.turn as unknown as Record<string, unknown>,
            });
            return { matched: result.matched };
          }
          if (isCloudWorkspace) {
            const port = getFallbackRoostPort();
            if (port.applyHistoryAction) {
              return await port.applyHistoryAction(action);
            }
          }
          return unsupported('applyHistoryAction')();
        },
        appendTurn: unsupported('appendTurn'),
        replaceTurn: isCloudWorkspace
          ? (turnId, turn) => getFallbackRoostPort().replaceTurn(turnId, turn)
          : unsupported('replaceTurn'),
        respondPermission: isCloudWorkspace
          ? (requestId, outcome, commandOptions) =>
              getFallbackRoostPort().respondPermission(requestId, outcome, commandOptions)
          : unsupported('respondPermission'),
        replaceEditableTail: async () => ({
          status: 'rejected',
          reason: { code: 'unsupported' },
        }),
        applyHistoryImport: unsupported('applyHistoryImport'),
      },
      snapshots: {
        capture: isCloudWorkspace
          ? async () =>
              Object.freeze({
                history: await getFallbackRoostPort().readSnapshot(),
              }) as unknown as SessionSnapshot
          : unsupported('capture'),
        copyFrom: unsupported('copyFrom'),
      },
      ...(isCloudWorkspace
        ? {
            inputAcceptance: {
              ...(options.targetMachineId ? { targetMachineId: options.targetMachineId } : {}),
              accept: cloudFallbackAcceptTurn,
              acceptAndDispatch: cloudFallbackAcceptTurn,
              lookup: async (entry) => {
                const found = await getFallbackRoostPort().lookupUserTurn(entry);
                if (found.status === 'unobserved') return found;
                return {
                  status: 'accepted',
                  turnId: found.turnId,
                  active: found.active,
                  localReplica: true,
                  waitForUploadAck: cloudFallbackWaitForUploadAck,
                };
              },
            },
          }
        : {}),
    };
  } else if (historyBackend === 'roost') {
    const roost = options.roostPort ?? createRendererNativeRoostPort(workspaceId, sessionId);
    const changeListeners = new Set<SessionDataChangeListener>();
    const activeObserveCleanups = new Set<() => void>();
    let sharedObservation: { readonly ready: Promise<void>; close(): void } | undefined;
    let disposed = false;
    let upgradeHalted = false;
    let terminalHalted = false;
    let needsStructureResync = false;
    let historySync: RoostHistorySyncState | undefined = { source: 'streams', phase: 'ready' };
    const historySyncListeners = new Set<() => void>();
    let syncRefreshGeneration = 0;
    let syncRefreshTimer: ReturnType<typeof setTimeout> | undefined;
    let syncRefreshThrottleTimer: ReturnType<typeof setTimeout> | undefined;
    let inFlightSyncRefreshes = 0;
    let syncRefreshPending = false;
    let syncStateFailed = false;
    let lastSyncRefreshAt = 0;
    let syncRefreshDelayMs = ROOST_SYNC_REFRESH_FIRST_MS;

    let observeRetryTimer: ReturnType<typeof setTimeout> | undefined;
    let observeRetryMode: 'scope' | 'transport' | null = null;
    let scopeRetryAttempts = 0;
    let transportRetryAttempts = 0;

    const clearSyncRefreshPoll = () => {
      if (syncRefreshTimer !== undefined) {
        clearTimeout(syncRefreshTimer);
        syncRefreshTimer = undefined;
      }
    };

    const clearSyncRefresh = () => {
      clearSyncRefreshPoll();
      if (syncRefreshThrottleTimer !== undefined) {
        clearTimeout(syncRefreshThrottleTimer);
        syncRefreshThrottleTimer = undefined;
      }
      syncRefreshPending = false;
    };

    const clearObserveRetry = () => {
      if (observeRetryTimer !== undefined) {
        clearTimeout(observeRetryTimer);
        observeRetryTimer = undefined;
      }
    };

    const hasActiveObservers = () => changeListeners.size > 0 || historySyncListeners.size > 0;

    const updateHistorySync = (next: RoostHistorySyncState) => {
      if (disposed || syncStateEqual(historySync, next)) return;
      historySync = next;
      for (const listener of [...historySyncListeners]) listener();
    };

    const latchRefusedSyncState = () => {
      syncRefreshGeneration += 1;
      clearSyncRefresh();
      updateHistorySync({
        source: 'streams',
        phase: 'refused',
        httpStatus: 403,
        writeBlocked: true,
      });
    };

    const haltTerminal = (halt: {
      readonly upgradeRequired: boolean;
      readonly refused: boolean;
    }) => {
      terminalHalted = true;
      if (halt.upgradeRequired) upgradeHalted = true;
      syncRefreshGeneration += 1;
      clearSyncRefresh();
      observeRetryMode = null;
      clearObserveRetry();
      if (sharedObservation) {
        const obs = sharedObservation;
        sharedObservation = undefined;
        obs.close();
      }
      if (halt.refused) {
        updateHistorySync({
          source: 'streams',
          phase: 'refused',
          httpStatus: 403,
          writeBlocked: true,
        });
      }
    };

    const scheduleSyncRefresh = () => {
      if (
        disposed ||
        terminalHalted ||
        upgradeHalted ||
        !hasActiveObservers() ||
        syncRefreshTimer !== undefined
      )
        return;
      const delay = syncRefreshDelayMs;
      syncRefreshDelayMs = Math.min(syncRefreshDelayMs * 2, ROOST_SYNC_REFRESH_MAX_MS);
      syncRefreshTimer = setTimeout(() => {
        syncRefreshTimer = undefined;
        if (disposed || terminalHalted || upgradeHalted || !hasActiveObservers()) return;
        refreshHistorySync();
      }, delay);
    };

    const requestThrottledSyncRefresh = () => {
      if (disposed || terminalHalted || upgradeHalted) return;
      const elapsed = Date.now() - lastSyncRefreshAt;
      if (inFlightSyncRefreshes > 0 || elapsed < ROOST_SYNC_CHANGE_THROTTLE_MS) {
        syncRefreshPending = true;
        if (inFlightSyncRefreshes === 0 && syncRefreshThrottleTimer === undefined) {
          const waitMs = Math.max(1, ROOST_SYNC_CHANGE_THROTTLE_MS - elapsed);
          syncRefreshThrottleTimer = setTimeout(() => {
            syncRefreshThrottleTimer = undefined;
            if (disposed || terminalHalted || upgradeHalted || !syncRefreshPending) return;
            refreshHistorySync();
          }, waitMs);
        }
        return;
      }
      refreshHistorySync();
    };

    const wakeTransportObserveRetry = () => {
      if (
        disposed ||
        terminalHalted ||
        upgradeHalted ||
        sharedObservation ||
        changeListeners.size === 0 ||
        observeRetryMode !== 'transport'
      ) {
        return;
      }
      clearObserveRetry();
      transportRetryAttempts = 0;
      ensureSharedObservation();
    };

    const refreshHistorySync = () => {
      if (disposed || terminalHalted || upgradeHalted) return;
      if (syncRefreshThrottleTimer !== undefined) {
        clearTimeout(syncRefreshThrottleTimer);
        syncRefreshThrottleTimer = undefined;
      }
      syncRefreshPending = false;
      inFlightSyncRefreshes += 1;
      lastSyncRefreshAt = Date.now();
      const gen = (syncRefreshGeneration += 1);
      void roost
        .syncState()
        .then((state) => {
          if (disposed || terminalHalted || upgradeHalted || gen !== syncRefreshGeneration) return;
          const prevPhase = historySync?.phase;
          const recovered = state.phase === 'ready' && (prevPhase !== 'ready' || syncStateFailed);
          syncStateFailed = false;
          updateHistorySync(state);
          if (state.phase === 'syncing' || state.phase === 'retrying') {
            scheduleSyncRefresh();
          } else {
            syncRefreshDelayMs = ROOST_SYNC_REFRESH_FIRST_MS;
            clearSyncRefreshPoll();
          }
          if (recovered) {
            wakeTransportObserveRetry();
          }
        })
        .catch((error: unknown) => {
          if (disposed || terminalHalted || upgradeHalted || gen !== syncRefreshGeneration) return;
          const classification = classifyRoostObserveError(error);
          if (classification.kind === 'terminal') {
            haltTerminal(classification);
            return;
          }
          syncStateFailed = true;
          if (historySync?.phase === 'syncing' || historySync?.phase === 'retrying') {
            scheduleSyncRefresh();
          }
        })
        .finally(() => {
          inFlightSyncRefreshes = Math.max(0, inFlightSyncRefreshes - 1);
          if (disposed || terminalHalted || upgradeHalted) return;
          if (inFlightSyncRefreshes === 0 && syncRefreshPending) {
            requestThrottledSyncRefresh();
          }
        });
    };

    const scheduleObserveRetry = (mode: 'scope' | 'transport') => {
      if (
        disposed ||
        terminalHalted ||
        upgradeHalted ||
        changeListeners.size === 0 ||
        observeRetryTimer !== undefined
      ) {
        return;
      }
      if (mode === 'scope') {
        if (scopeRetryAttempts >= ROOST_OBSERVE_SCOPE_RETRY_MAX_ATTEMPTS) {
          observeRetryMode = null;
          latchRefusedSyncState();
          return;
        }
        const delay = Math.min(
          ROOST_OBSERVE_RETRY_FIRST_MS * 2 ** scopeRetryAttempts,
          ROOST_OBSERVE_SCOPE_RETRY_MAX_MS
        );
        scopeRetryAttempts += 1;
        observeRetryMode = 'scope';
        observeRetryTimer = setTimeout(() => {
          observeRetryTimer = undefined;
          if (
            disposed ||
            terminalHalted ||
            upgradeHalted ||
            changeListeners.size === 0 ||
            sharedObservation
          )
            return;
          ensureSharedObservation();
        }, delay);
        return;
      }

      const delay =
        transportRetryAttempts < ROOST_OBSERVE_TRANSPORT_FAST_ATTEMPTS
          ? ROOST_OBSERVE_RETRY_FIRST_MS * 2 ** transportRetryAttempts
          : ROOST_OBSERVE_TRANSPORT_SLOW_MS;
      transportRetryAttempts = Math.min(
        transportRetryAttempts + 1,
        ROOST_OBSERVE_TRANSPORT_FAST_ATTEMPTS
      );
      observeRetryMode = 'transport';
      observeRetryTimer = setTimeout(() => {
        observeRetryTimer = undefined;
        if (
          disposed ||
          terminalHalted ||
          upgradeHalted ||
          changeListeners.size === 0 ||
          sharedObservation
        )
          return;
        ensureSharedObservation();
      }, delay);
    };

    const ensureSharedObservation = () => {
      if (!sharedObservation) {
        clearObserveRetry();
        const created = roost.observe(
          (change) => {
            if (disposed) return;
            for (const listener of [...changeListeners]) listener(change);
            requestThrottledSyncRefresh();
          },
          () => {
            if (disposed || sharedObservation !== created) return;
            sharedObservation = undefined;
            needsStructureResync = true;
            scopeRetryAttempts = 0;
            transportRetryAttempts = 0;
            scheduleObserveRetry('transport');
          }
        );
        sharedObservation = created;
        void created.ready.then(
          () => {
            if (disposed || sharedObservation !== created) return;
            scopeRetryAttempts = 0;
            transportRetryAttempts = 0;
            observeRetryMode = null;
            if (needsStructureResync) {
              needsStructureResync = false;
              for (const listener of [...changeListeners]) listener({ kind: 'structure' });
            }
            refreshHistorySync();
          },
          (error: unknown) => {
            if (disposed || sharedObservation !== created) return;
            sharedObservation = undefined;
            const classification = classifyRoostObserveError(error);
            if (classification.kind === 'terminal') {
              haltTerminal(classification);
              return;
            }
            needsStructureResync = true;
            if (classification.kind === 'transient-scope') {
              syncRefreshGeneration += 1;
              updateHistorySync({ source: 'streams', phase: 'retrying' });
              scheduleObserveRetry('scope');
              return;
            }
            refreshHistorySync();
            scheduleObserveRetry('transport');
          }
        );
      }
      return sharedObservation;
    };

    const releaseSharedObservationIfIdle = () => {
      if (changeListeners.size === 0) {
        clearObserveRetry();
        observeRetryMode = null;
        needsStructureResync = false;
        if (historySyncListeners.size === 0) clearSyncRefresh();
        if (sharedObservation) {
          const obs = sharedObservation;
          sharedObservation = undefined;
          obs.close();
        }
      }
    };

    const onOnline = () => {
      wakeTransportObserveRetry();
    };
    const onVisibilityChange = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        wakeTransportObserveRetry();
      }
    };
    const onlineTarget =
      typeof window !== 'undefined' && typeof window.addEventListener === 'function'
        ? window
        : undefined;
    const visibilityTarget =
      typeof document !== 'undefined' && typeof document.addEventListener === 'function'
        ? document
        : undefined;
    onlineTarget?.addEventListener('online', onOnline);
    visibilityTarget?.addEventListener('visibilitychange', onVisibilityChange);

    reader = {
      count: () => roost.count(),
      readAt: unsupported('readAt'),
      readTurn: async (turnId) => (await roost.readTurns([turnId]))[0] ?? { state: 'missing' },
      readTurns: (turnIds) => roost.readTurns(turnIds),
      readRange: unsupported('readRange'),
      readDirectory: unsupported('readDirectory'),
      readMetadata: () => roost.readMetadata(),
      readLatestDirectoryPage: (limit) => roost.readPage({ direction: 'latest', limit }),
      readAppend: async (appendTurnId) => {
        const { appendTurn, ...page } = await roost.readPage({
          direction: 'latest',
          limit: 2,
          appendTurnId,
        });
        return { page, turn: appendTurn };
      },
      readOlderDirectoryPage: (cursor, limit) =>
        roost.readPage({ direction: 'older', cursor, limit }),
      readOldestDirectoryPage: (limit) => roost.readPage({ direction: 'oldest', limit }),
      readNewerDirectoryPage: (cursor, limit) =>
        roost.readPage({ direction: 'newer', cursor, limit }),
      compareTurnOrder: (left, right) => roost.compareTurnOrder(left, right),
      readAll: () => roost.readSnapshot(),
      readTurnOutput: (userTurnId) => roost.readTurnOutput(userTurnId),
      observe(listener) {
        if (disposed) {
          const initial = Promise.reject(new Error('Native Roost session store is disposed'));
          void initial.catch(() => {});
          return { initial, initialPage: initial as Promise<never>, unsubscribe: () => {} };
        }
        if (upgradeHalted || terminalHalted) {
          const initial = Promise.reject(
            new Error(upgradeHalted ? 'e2ee_upgrade_required' : 'native_roost_terminal_halted')
          );
          void initial.catch(() => {});
          return { initial, initialPage: initial as Promise<never>, unsubscribe: () => {} };
        }
        changeListeners.add(listener);
        if (changeListeners.size === 1) {
          scopeRetryAttempts = 0;
        }
        transportRetryAttempts = 0;
        let active = true;
        const obs = ensureSharedObservation();
        const initialPage = obs.ready.then(() => {
          if (disposed || !active) throw new Error('Observation closed');
          return roost.readPage({ direction: 'latest', limit: ROOST_INITIAL_PAGE_SIZE });
        });
        const initial = initialPage.then((page) => page.rows);
        const onDisposeCleanup = () => {
          active = false;
          void initialPage.catch(() => {});
          void initial.catch(() => {});
        };
        activeObserveCleanups.add(onDisposeCleanup);
        return {
          initial,
          initialPage,
          unsubscribe: () => {
            if (!active) return;
            active = false;
            activeObserveCleanups.delete(onDisposeCleanup);
            void initialPage.catch(() => {});
            void initial.catch(() => {});
            changeListeners.delete(listener);
            releaseSharedObservationIfIdle();
          },
        };
      },
    };

    const waitForUploadAck = async (timeoutMs?: number, signal?: AbortSignal): Promise<boolean> => {
      if (signal?.aborted) return false;
      if (options.isLocalTarget?.()) return true;
      const boundedMs =
        timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0
          ? Math.min(Math.trunc(timeoutMs), 60_000)
          : undefined;
      const syncPromise = roost
        .sync({ pullOnly: false, ...(boundedMs ? { timeoutMs: boundedMs } : {}) })
        .catch(() => false);
      const acked = (await awaitOrAbort(syncPromise, signal)) === true;
      if (signal?.aborted) return false;
      if (acked) {
        refreshHistorySync();
        wakeTransportObserveRetry();
        return true;
      }
      let state: RoostHistorySyncState | undefined;
      try {
        state = await awaitOrAbort(roost.syncState(), signal);
      } catch (error) {
        if (signal?.aborted) return false;
        const classification = classifyRoostObserveError(error);
        if (classification.kind === 'terminal') {
          haltTerminal(classification);
          if (classification.refused) {
            throw new RoostCloudHistoryRequestError(403);
          }
          return false;
        }
        if (classification.kind === 'transient-scope') {
          latchRefusedSyncState();
          throw new RoostCloudHistoryRequestError(403);
        }
        return false;
      }
      if (signal?.aborted) return false;
      if (state) {
        syncRefreshGeneration += 1;
        updateHistorySync(state);
        if (state.phase === 'refused' || state.writeBlocked) {
          clearSyncRefresh();
          throw new RoostCloudHistoryRequestError(state.httpStatus ?? 403);
        }
        if (state.phase === 'syncing' || state.phase === 'retrying') {
          scheduleSyncRefresh();
        }
      }
      return false;
    };

    const acceptTurn = async (entry: SessionTurn) => {
      const accepted = await roost.acceptUserTurn(entry);
      scopeRetryAttempts = 0;
      transportRetryAttempts = 0;
      if (changeListeners.size > 0 && !sharedObservation && !terminalHalted && !upgradeHalted) {
        needsStructureResync = true;
        ensureSharedObservation();
      }
      refreshHistorySync();
      return {
        status: 'accepted' as const,
        turnId: accepted.turnId,
        active: accepted.active,
        localReplica: true,
        waitForUploadAck,
      };
    };

    sessionData = {
      sessionId,
      history: reader,
      commands: {
        applyHistoryAction: (action) =>
          roost.applyHistoryAction
            ? roost.applyHistoryAction(action)
            : unsupported('applyHistoryAction')(),
        appendTurn: unsupported('appendTurn'),
        replaceTurn: (turnId, turn) => roost.replaceTurn(turnId, turn),
        respondPermission: (requestId, outcome, commandOptions) =>
          roost.respondPermission(requestId, outcome, commandOptions),
        replaceEditableTail: async () => ({
          status: 'rejected',
          reason: { code: 'unsupported' },
        }),
        applyHistoryImport: unsupported('applyHistoryImport'),
      },
      snapshots: {
        capture: async () =>
          Object.freeze({ history: await roost.readSnapshot() }) as unknown as SessionSnapshot,
        copyFrom: unsupported('copyFrom'),
      },
      inputAcceptance: {
        ...(options.targetMachineId ? { targetMachineId: options.targetMachineId } : {}),
        accept: acceptTurn,
        acceptAndDispatch: acceptTurn,
        lookup: async (entry) => {
          const found = await roost.lookupUserTurn(entry);
          if (found.status === 'unobserved') return found;
          return {
            status: 'accepted',
            turnId: found.turnId,
            active: found.active,
            localReplica: true,
            waitForUploadAck,
          };
        },
      },
    };

    refreshHistorySync();
    getHistorySync = () => historySync;
    subscribeHistorySync = (listener) => {
      historySyncListeners.add(listener);
      if (!terminalHalted && !upgradeHalted && historySync?.phase !== 'ready') {
        refreshHistorySync();
      }
      return () => {
        historySyncListeners.delete(listener);
        if (!hasActiveObservers()) clearSyncRefresh();
      };
    };
    waitUntilHistorySynced = async (signal?: AbortSignal) => {
      if (signal?.aborted) return;
      if (options.isLocalTarget?.()) return;
      await awaitOrAbort(roost.sync({ pullOnly: false }), signal);
      if (!signal?.aborted) refreshHistorySync();
    };
    disposeHistoryTransport = () => {
      disposed = true;
      syncRefreshGeneration += 1;
      observeRetryMode = null;
      needsStructureResync = false;
      clearObserveRetry();
      clearSyncRefresh();
      onlineTarget?.removeEventListener('online', onOnline);
      visibilityTarget?.removeEventListener('visibilitychange', onVisibilityChange);
      for (const cleanup of [...activeObserveCleanups]) cleanup();
      activeObserveCleanups.clear();
      changeListeners.clear();
      historySyncListeners.clear();
      if (sharedObservation) {
        const obs = sharedObservation;
        sharedObservation = undefined;
        obs.close();
      }
    };
  } else {
    reader = createRemoteLoroHistoryReader(port);
    const commands = createRemoteHistoryCommands(port);
    sessionData = {
      sessionId,
      history: reader,
      commands: {
        ...commands,
        replaceEditableTail: unsupported('replaceEditableTail'),
        applyHistoryImport: unsupported('applyHistoryImport'),
      },
      snapshots: { capture: unsupported('capture'), copyFrom: unsupported('copyFrom') },
    };
  }

  const history = createConversationViewFromReader(reader, {
    sessionId,
    ...(canonicalHistoryTransport ? { maxHydratedBytes: CANONICAL_MAX_HYDRATED_BYTES } : {}),
    ...options.view,
  });
  const openedAt = Date.now();
  let leaseCount = 0;
  let observing = true;
  return {
    sessionId,
    roomId,
    historyBackend,
    firstSynced: Promise.resolve(),
    acquireSync: () => {
      leaseCount += 1;
      let held = true;
      return () => {
        if (!held) return;
        held = false;
        leaseCount -= 1;
      };
    },
    getSyncState: () => 'synced',
    subscribeSyncState: (listener) => {
      listener('synced');
      return () => {};
    },
    ...(getHistorySync ? { getHistorySync } : {}),
    ...(subscribeHistorySync ? { subscribeHistorySync } : {}),
    getState,
    setState: (updater) => {
      void control.update(updater as never).catch((error: unknown) => {
        console.warn(`[${sessionId}] Remote Session write failed`, error);
      });
    },
    commitState: (updater, options) => control.update(updater as never, options),
    subscribe: (listener) => control.subscribe(() => listener(getState())),
    history,
    sessionData,
    dispose: () => {
      observing = false;
      history.dispose();
      disposeHistoryTransport();
      control.close();
    },
    waitUntilSynced: async (signal?: AbortSignal) => {
      if (signal?.aborted) return;
      await awaitOrAbort(control.settled(), signal);
      if (signal?.aborted) return;
      await waitUntilHistorySynced(signal);
    },
    inspectSync: async () => ({
      transportId: 'native',
      bindingStatus: null,
      syncState: 'synced',
      openedAt,
      lastRemoteImportAt: null,
      pendingUploadProbe: null,
      leaseCount,
      joinInFlight: false,
      roomSubPresent: observing,
    }),
  };
}
