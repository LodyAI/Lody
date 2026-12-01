import {
  RoostCloudHistoryRequestError,
  SESSION_HISTORY_READ_MAX_PAGE,
  type LocalSessionControlRequest,
  type LocalSessionControlResponse,
  MachineId,
  PermissionOutcome,
  RoostHistorySyncState,
  SessionHistoryChange,
  SessionHistoryInput,
  SessionHistoryReadQuery,
  SessionHistoryReadResponse,
  SessionHistoryPublication,
  SessionHistorySubscription,
  SessionHistorySubscriptionResponse,
  SessionHistoryWriteOperation,
  SessionId,
  WorkspaceId,
} from '@lody/shared';
import {
  createRoostSessionData,
  createRoostDirectoryRow,
  applySessionHistoryPatches,
  type HistoryAction,
  type HistoryImportInput,
  type ReplaceEditableTailInput,
  type RoostSessionData,
  type SessionActionResult,
  type SessionDataChangeListener,
  type SessionDirectoryRow,
  type SessionHistoryDirectoryPage,
  type SessionEditableTailResult,
  type SessionEntry,
  type SessionHistoryReader,
  type SessionImportResult,
  type SessionSnapshot,
  type SessionObservation,
  type SessionTurn,
  type SessionTurnRead,
  type SessionInputAcceptanceResult,
  readSessionHistoryMetadata,
} from '@lody/shared/session-data';
import { sendLocalSessionControl } from './electron-ipc-client';
import { RoostHistoryError, SessionHistoryRequestError } from './roost-history-error';
import type {
  SessionHistoryRpcReadResponse,
  SessionHistoryRpcWriteResponse,
} from '@lody/loro-streams-rpc';
import {
  createRoostHistoryCache,
  parseRoostCacheCursor,
  roostCachedChangesSince,
  type RoostCachedHead,
} from './roost-history-cache';
import type { ConversationSessionDataFactory } from './conversation-view/create-conversation-session';
import type { SessionSnapshotService } from '@lody/shared/session-data';
import { SessionHistoryChangesSchema } from '@lody/shared';
import {
  canReadRoostHistoryFromOwnerAfter,
  type createRoostHistoryReplica,
} from './roost-history-replica';

type HistoryReadResponse = Extract<
  LocalSessionControlResponse,
  { type: 'session/history-read_response' }
>;
type HistoryWriteResponse = Extract<
  LocalSessionControlResponse,
  { type: 'session/history-write_response' }
>;

type SubscribeHistory = (
  subscription: Extract<SessionHistorySubscription, { action: 'open' }>,
  onPublication: (publication: SessionHistoryPublication) => void,
  signal: AbortSignal
) => Promise<void>;

type RoostHistoryTransport = {
  readonly subscribeHistory?: SubscribeHistory;
  readonly readHistory: (query: SessionHistoryReadQuery) => Promise<SessionHistoryReadResponse>;
  readonly writeHistory: (
    operation: SessionHistoryWriteOperation,
    payload: Record<string, unknown>
  ) => Promise<{
    readonly result?: unknown;
    readonly historyRevision?: number;
    readonly historyCount?: number;
    readonly historyChange?: SessionHistoryChange | null;
  }>;
};

type RoostHistoryObservationOptions = {
  readonly cloudHistory?: (sessionId: SessionId) => ReturnType<typeof createRoostHistoryReplica>;
  readonly onCloudHistoryRoute?: (active: boolean) => void;
  readonly onHistorySync?: (state: RoostHistorySyncState) => void;
  readonly cacheNamespace?: string;
  readonly pollIntervalMs?: number;
  readonly coherentInspection?: boolean | (() => boolean);
  readonly cursorPaging?: boolean | (() => boolean);
  readonly incremental?: boolean | (() => boolean);
  readonly live?: boolean | (() => boolean);
  readonly patches?: boolean | (() => boolean);
  readonly active?: () => boolean;
  readonly subscribeWake?: (wake: () => void) => () => void;
};

export type LocalRoostSessionBridgeOptions = RoostHistoryObservationOptions & {
  readonly accountId?: string | null;
  readonly workspaceId: WorkspaceId;
  readonly machineId: MachineId;
  readonly sendControl?: typeof sendLocalSessionControl;
};

export type RemoteRoostSessionBridgeOptions = RoostHistoryObservationOptions & {
  readonly accountId?: string | null;
  readonly workspaceId: WorkspaceId;
  readonly machineId: MachineId;
  readonly requestHistoryRead: (
    machineId: MachineId,
    sessionId: SessionId,
    query: SessionHistoryReadQuery
  ) => Promise<SessionHistoryRpcReadResponse>;
  readonly subscribeHistory?: (
    machineId: MachineId,
    sessionId: SessionId,
    ...args: Parameters<SubscribeHistory>
  ) => ReturnType<SubscribeHistory>;
  readonly requestHistoryWrite: (args: {
    readonly machineId: MachineId;
    readonly sessionId: SessionId;
    readonly operation: SessionHistoryWriteOperation;
    readonly payload: Record<string, unknown>;
  }) => Promise<SessionHistoryRpcWriteResponse>;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const validateInputAcceptance = (value: unknown, turnId: string): SessionInputAcceptanceResult => {
  if (isRecord(value) && value.status === 'unobserved') return { status: 'unobserved' };
  if (
    isRecord(value) &&
    value.status === 'accepted' &&
    value.turnId === turnId &&
    typeof value.active === 'boolean'
  )
    return { status: 'accepted', turnId, active: value.active };
  throw new Error('Roost owner returned an invalid input acceptance receipt');
};

const validateHistory = (value: unknown, source: string): readonly SessionHistoryInput[] => {
  if (!Array.isArray(value)) {
    throw new Error(`${source} returned malformed history`);
  }
  return value.map((entry, index) => {
    if (
      !isRecord(entry) ||
      typeof entry.id !== 'string' ||
      entry.id.trim().length === 0 ||
      (entry.role !== 'user' && entry.role !== 'assistant' && entry.role !== 'system') ||
      typeof entry.timestamp !== 'string'
    ) {
      throw new Error(`${source} returned malformed history entry at index ${index}`);
    }
    return entry as SessionHistoryInput;
  });
};

const validateTurnRead = (value: unknown, source: string): SessionTurnRead => {
  if (!isRecord(value) || typeof value.state !== 'string') {
    throw new Error(`${source} returned a malformed turn read`);
  }
  if (value.state === 'ready') {
    const [turn] = validateHistory([value.turn], source);
    return { state: 'ready', turn: turn as unknown as SessionTurn };
  }
  if (value.state === 'invalid' || value.state === 'missing') return { state: value.state };
  if (
    value.state === 'unavailable' &&
    (value.reason === 'incomplete' || value.reason === 'unsupported' || value.reason === 'failed')
  ) {
    return { state: 'unavailable', reason: value.reason };
  }
  throw new Error(`${source} returned a malformed turn read state`);
};

const validateDirectory = (value: unknown, source: string): readonly SessionDirectoryRow[] => {
  if (!Array.isArray(value)) throw new Error(`${source} returned a malformed directory`);
  return value.map((row, index) => {
    if (
      !isRecord(row) ||
      (row.position !== undefined && !Number.isSafeInteger(row.position)) ||
      (row.state !== 'ready' &&
        row.state !== 'invalid' &&
        row.state !== 'missing' &&
        row.state !== 'unavailable') ||
      (row.state === 'ready' && typeof row.turnId !== 'string')
    ) {
      throw new Error(`${source} returned a malformed directory row at index ${index}`);
    }
    return row as unknown as SessionDirectoryRow;
  });
};

const validateDirectoryPage = (value: unknown, source: string): SessionHistoryDirectoryPage => {
  if (
    !isRecord(value) ||
    (value.startPosition !== undefined && !Number.isSafeInteger(value.startPosition)) ||
    (value.totalCount !== undefined && !Number.isSafeInteger(value.totalCount)) ||
    typeof value.hasMoreOlder !== 'boolean' ||
    (value.cursor !== null && typeof value.cursor !== 'string') ||
    (value.hasMoreNewer !== undefined && typeof value.hasMoreNewer !== 'boolean') ||
    (value.forwardCursor !== undefined &&
      value.forwardCursor !== null &&
      typeof value.forwardCursor !== 'string')
  ) {
    throw new Error(`${source} returned malformed page metadata`);
  }
  const rows = validateDirectory(value.rows, source);
  const hasStart = value.startPosition !== undefined;
  const hasTotal = value.totalCount !== undefined;
  if (hasStart !== hasTotal) {
    throw new Error(`${source} returned incomplete positional page metadata`);
  }
  if (hasStart && hasTotal) {
    const startPosition = value.startPosition as number;
    const totalCount = value.totalCount as number;
    if (
      startPosition < 0 ||
      totalCount < startPosition + rows.length ||
      rows.some((row, index) => row.position !== undefined && row.position !== startPosition + index)
    ) {
      throw new Error(`${source} returned inconsistent page positions`);
    }
  } else if (value.hasMoreOlder && !(typeof value.cursor === 'string' && value.cursor.length > 0)) {
    throw new Error(`${source} returned older page flag without a cursor`);
  }
  return { ...value, rows } as SessionHistoryDirectoryPage;
};

const READ_PAGE_SIZE = 500;
const INITIAL_DIRECTORY_READ_ATTEMPTS = 8;

class HistoryRefreshSupersededError extends Error {
  constructor() {
    super('Roost history observation was superseded');
    this.name = 'HistoryRefreshSupersededError';
  }
}

class HistoryIncrementalRebuildRequiredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HistoryIncrementalRebuildRequiredError';
  }
}

const isHistorySuperseded = (error: unknown): boolean =>
  error instanceof HistoryRefreshSupersededError ||
  (error instanceof RoostHistoryError && error.retryReason === 'superseded');

const isHistoryReadTimeout = (error: unknown): boolean =>
  (error instanceof Error && error.name === 'TimeoutError') ||
  (error instanceof SessionHistoryRequestError &&
    error.failure.source === 'transport' &&
    error.failure.code === 'response_timeout');

class HistoryDirectoryChangedDuringReadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HistoryDirectoryChangedDuringReadError';
  }
}

const containsFunction = (value: unknown, seen = new Set<object>()): boolean => {
  if (typeof value === 'function') return true;
  if (!isRecord(value) && !Array.isArray(value)) return false;
  const object = value as object;
  if (seen.has(object)) return false;
  seen.add(object);
  return Array.isArray(value)
    ? value.some((item) => containsFunction(item, seen))
    : Object.values(value).some((item) => containsFunction(item, seen));
};

const assertSerializableHistoryPayload = (
  operation: SessionHistoryWriteOperation,
  payload: Record<string, unknown>
): void => {
  if (containsFunction(payload)) {
    throw new Error(`Roost history operation ${operation} contains a non-serializable value`);
  }
};

// The native runtime bundles this bridge for older WebViews.
function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function routeRoostHistory(
  owner: SessionHistoryReader,
  cloud: ReturnType<typeof createRoostHistoryReplica>,
  allowCloud: () => Promise<boolean>,
  admitOwnerRead: () => Promise<unknown>,
  { active = () => true, onCloudHistoryRoute, onHistorySync }: RoostHistoryObservationOptions
) {
  type SelectedReader = {
    readonly reader: SessionHistoryReader;
    readonly cursorPrefix: string;
    readonly invalidated: AbortController;
  };
  type Observer = {
    listener: SessionDataChangeListener;
    selection?: SelectedReader;
    observation?: SessionObservation;
  };
  type OwnerAdmission = {
    readonly result: Promise<void>;
    readonly resumeStreams: () => void;
    readonly cancel: () => void;
  };

  let selection: SelectedReader | undefined;
  let selectionNumber = 0;
  let opening: Promise<SelectedReader> | undefined;
  let planeCheck: Promise<boolean> | undefined;
  let streamProbe: Promise<void> | undefined;
  let ownerAdmission: OwnerAdmission | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let failures = 0;
  let disposed = false;
  let cloudAllowed = false;
  let pendingReads = 0;
  let lastStatus: RoostHistorySyncState | undefined;
  const observers = new Set<Observer>();
  const hasReaders = () => observers.size > 0 || pendingReads > 0;
  const closeError = () => new DOMException('Roost session bridge is disposed', 'AbortError');

  const assertOpen = () => {
    if (disposed) throw closeError();
  };
  const emitStatus = () => {
    if (disposed || !selection || !onHistorySync) return;
    const source = selection.reader === owner ? 'machine' : 'streams';
    const status = cloudAllowed ? cloud.syncStatus() : { phase: 'idle' as const };
    if (
      source === lastStatus?.source &&
      status.phase === lastStatus.phase &&
      status.httpStatus === lastStatus.httpStatus &&
      status.newerVersionPending === lastStatus.newerVersionPending &&
      status.writeBlocked === lastStatus.writeBlocked
    )
      return;
    lastStatus = { ...status, source };
    onHistorySync(lastStatus);
  };
  const attach = (observer: Observer, selected: SelectedReader) => {
    if (observer.selection === selected && observer.observation) return observer.observation;
    observer.observation?.unsubscribe();
    observer.selection = selected;
    const observation = selected.reader.observe((change) => {
      if (selection === selected && observers.has(observer)) observer.listener(change);
    });
    void observation.initial.catch(() => {});
    void observation.initialPage?.catch(() => {});
    return (observer.observation = observation);
  };
  const select = (reader: SessionHistoryReader) => {
    const previous = selection;
    if (disposed || previous?.reader === reader) return;
    const selected: SelectedReader = {
      reader,
      cursorPrefix: `${reader === owner ? 'owner' : 'streams'}:${++selectionNumber}:`,
      invalidated: new AbortController(),
    };
    selection = selected;
    previous?.invalidated.abort();
    onCloudHistoryRoute?.(reader === cloud.history);
    emitStatus();
    if (previous) {
      for (const observer of observers) {
        if (!observer.observation) continue;
        attach(observer, selected);
        observer.listener({ kind: 'structure' });
      }
    }
  };
  const clearRetry = () => {
    if (retry) clearTimeout(retry);
    retry = undefined;
  };
  const scheduleRetry = () => {
    if (retry || disposed || !cloudAllowed || !hasReaders() || !active()) return;
    failures++;
    retry = setTimeout(
      () => {
        retry = undefined;
        if (hasReaders() && active()) void probeStreams();
      },
      Math.min(30_000, 500 * 2 ** Math.min(failures, 6))
    );
  };
  const settleStreams = () => {
    clearRetry();
    failures = 0;
    const pending = ownerAdmission;
    ownerAdmission = undefined;
    select(cloud.history);
    emitStatus();
    pending?.resumeStreams();
  };
  const checkPlane = () =>
    (planeCheck ??= (async () => {
      const allowed = await allowCloud();
      assertOpen();
      if (cloudAllowed !== allowed) {
        cloudAllowed = allowed;
        clearRetry();
        failures = 0;
        const pending = ownerAdmission;
        ownerAdmission = undefined;
        if (selection) select(allowed ? cloud.history : owner);
        pending?.resumeStreams();
      }
      emitStatus();
      return allowed;
    })().finally(() => {
      planeCheck = undefined;
    }));
  const probeStreams = () =>
    (streamProbe ??= (async () => {
      if (!(await checkPlane()) || cloud.syncStatus().phase === 'refused') return;
      await cloud.prepareLatestWindow();
      if (await checkPlane()) settleStreams();
    })()
      .catch(() => {
        if (cloud.syncStatus().phase !== 'refused') scheduleRetry();
      })
      .finally(() => {
        streamProbe = undefined;
      }));
  const initialReader = () => {
    assertOpen();
    if (selection) return Promise.resolve(selection);
    return (opening ??= (async () => {
      const allowed = await checkPlane();
      select(allowed ? cloud.history : owner);
      return selection!;
    })().finally(() => {
      opening = undefined;
    }));
  };
  const recoverOwner = () => {
    if (ownerAdmission) return ownerAdmission.result;
    if (disposed || selection?.reader !== cloud.history || !cloudAllowed) return Promise.resolve();
    if (cloud.syncStatus().phase === 'refused') return Promise.resolve();

    const selected = selection;
    const result = createDeferred<void>();
    const admission: OwnerAdmission = {
      result: result.promise,
      resumeStreams: () => result.resolve(),
      cancel: () => result.reject(closeError()),
    };
    ownerAdmission = admission;
    void admitOwnerRead().then(
      () => {
        if (ownerAdmission !== admission || selection !== selected) return;
        ownerAdmission = undefined;
        select(owner);
        result.resolve();
      },
      (error) => {
        if (ownerAdmission !== admission) return;
        ownerAdmission = undefined;
        result.reject(error);
        scheduleRetry();
      }
    );
    if (!retry) void probeStreams();
    return result.promise;
  };
  const refresh = () => {
    if (disposed || !selection || !active()) return;
    if (selection.reader === owner || ownerAdmission) {
      if (!retry) void probeStreams();
      return;
    }
    void checkPlane()
      .then((allowed) => {
        if (allowed) cloud.refresh();
      })
      .catch(() => {});
  };
  const unsubscribePublication = cloud.watchPublication(() => {
    if (selection?.reader === owner || ownerAdmission) {
      clearRetry();
      refresh();
    }
  });
  const unsubscribeStatus = cloud.watchSyncStatus(() => {
    if (disposed || !cloudAllowed) return;
    const { phase } = cloud.syncStatus();
    if (
      phase === 'refused' ||
      (phase === 'ready' && (selection?.reader === owner || ownerAdmission !== undefined))
    ) {
      settleStreams();
    } else {
      emitStatus();
    }
    if (
      selection?.reader === cloud.history &&
      observers.size &&
      active() &&
      cloud.ownerReadAllowed()
    )
      void recoverOwner().catch(() => {});
  });
  const sourceChanged = Symbol('Roost history source changed');
  const whileSelected = async <T>(
    selected: SelectedReader,
    work: () => T | Promise<T>
  ): Promise<T | typeof sourceChanged> => {
    const signal = selected.invalidated.signal;
    if (signal.aborted) return sourceChanged;
    const changed = createDeferred<typeof sourceChanged>();
    const invalidate = () => changed.resolve(sourceChanged);
    signal.addEventListener('abort', invalidate, { once: true });
    try {
      return await Promise.race([work(), changed.promise]);
    } catch (error) {
      if (signal.aborted) return sourceChanged;
      throw error;
    } finally {
      signal.removeEventListener('abort', invalidate);
    }
  };
  const readSelected = async <T>(
    work: (selected: SelectedReader) => T | Promise<T>
  ): Promise<T> => {
    let retriedStreams = false;
    for (;;) {
      const selected = await initialReader();
      try {
        const value = await whileSelected(selected, () => work(selected));
        assertOpen();
        if (value !== sourceChanged && selection === selected) return value;
      } catch (error) {
        assertOpen();
        if (selection !== selected) continue;
        if (selected.reader === cloud.history && canReadRoostHistoryFromOwnerAfter(error)) {
          await whileSelected(selected, recoverOwner);
          if (selection === selected && !retriedStreams) {
            retriedStreams = true;
            continue;
          }
        } else if (
          selected.reader === owner &&
          error instanceof SessionHistoryRequestError &&
          error.failure.source === 'transport'
        ) {
          if (streamProbe) await whileSelected(selected, () => streamProbe!);
          else if (cloudAllowed) await whileSelected(selected, probeStreams);
        }
        assertOpen();
        if (selection === selected) throw error;
      }
    }
  };
  const read = async <T>(work: (selected: SelectedReader) => T | Promise<T>): Promise<T> => {
    pendingReads++;
    try {
      if (selection?.reader === owner && cloudAllowed && !retry && active()) void probeStreams();
      return await readSelected(work);
    } finally {
      pendingReads--;
      if (!hasReaders()) clearRetry();
    }
  };
  const pageWithSource = (
    selected: SelectedReader,
    page: SessionHistoryDirectoryPage
  ): SessionHistoryDirectoryPage => ({
    ...page,
    cursor: page.cursor ? selected.cursorPrefix + page.cursor : page.cursor,
    ...(page.forwardCursor !== undefined
      ? {
          forwardCursor: page.forwardCursor
            ? selected.cursorPrefix + page.forwardCursor
            : page.forwardCursor,
        }
      : {}),
  });
  const history: SessionHistoryReader = {
    count: () => read(({ reader }) => reader.count()),
    readAt: (position) => read(({ reader }) => reader.readAt(position)),
    readTurn: (turnId) => read(({ reader }) => reader.readTurn(turnId)),
    readTurns: (turnIds) =>
      read(async ({ reader }) =>
        reader.readTurns
          ? await reader.readTurns(turnIds)
          : await Promise.all(turnIds.map((id) => reader.readTurn(id)))
      ),
    readRange: (from, to) => read(({ reader }) => reader.readRange(from, to)),
    readDirectory: (from, to) => read(({ reader }) => reader.readDirectory(from, to)),
    readMetadata: () => read(({ reader }) => reader.readMetadata!()),
    readAll: () => read(({ reader }) => reader.readAll()),
    readTurnOutput: (id) => read(({ reader }) => reader.readTurnOutput(id)),
    readLatestDirectoryPage: (limit) =>
      read(async (selected) =>
        pageWithSource(selected, await selected.reader.readLatestDirectoryPage!(limit))
      ),
    readOlderDirectoryPage: (cursor, limit) =>
      read(async (selected) => {
        const { reader, cursorPrefix } = selected;
        if (!cursor.startsWith(cursorPrefix)) throw new Error('Roost history source changed');
        return pageWithSource(
          selected,
          await reader.readOlderDirectoryPage!(cursor.slice(cursorPrefix.length), limit)
        );
      }),
    readOldestDirectoryPage: (limit) =>
      read(async (selected) =>
        pageWithSource(selected, await selected.reader.readOldestDirectoryPage!(limit))
      ),
    readNewerDirectoryPage: (cursor, limit) =>
      read(async (selected) => {
        const { reader, cursorPrefix } = selected;
        if (!cursor.startsWith(cursorPrefix)) throw new Error('Roost history source changed');
        return pageWithSource(
          selected,
          await reader.readNewerDirectoryPage!(cursor.slice(cursorPrefix.length), limit)
        );
      }),
    compareTurnOrder: (leftTurnId, rightTurnId) =>
      read(async ({ reader }) => {
        if (reader.compareTurnOrder) return await reader.compareTurnOrder(leftTurnId, rightTurnId);
        if (leftTurnId === rightTurnId) return 0;
        let leftPos: number | undefined;
        let rightPos: number | undefined;
        for (let end = await reader.count(); end > 0; end -= 64) {
          const start = Math.max(0, end - 64);
          const rows = await reader.readDirectory(start, end);
          for (let index = rows.length - 1; index >= 0; index -= 1) {
            const row = rows[index];
            const id = row?.turnId;
            const pos = row?.position ?? start + index;
            if (id === leftTurnId && leftPos === undefined) leftPos = pos;
            if (id === rightTurnId && rightPos === undefined) rightPos = pos;
            if (leftPos !== undefined && rightPos !== undefined) return leftPos - rightPos;
          }
        }
        return null;
      }),
    observe(listener) {
      const observer: Observer = { listener };
      observers.add(observer);
      let usedObservation: SessionObservation | undefined;
      const initialPage = read(async (selected) => {
        const { reader: source } = selected;
        if (!observers.has(observer))
          return pageWithSource(selected, await source.readLatestDirectoryPage!(40));
        const observation = attach(observer, selected);
        const pendingPage =
          usedObservation === observation
            ? source.readLatestDirectoryPage!(40)
            : observation.initialPage!;
        usedObservation = observation;
        return pageWithSource(selected, await pendingPage);
      });
      return {
        initialPage,
        initial: initialPage.then((page) => page.rows),
        unsubscribe() {
          observers.delete(observer);
          observer.observation?.unsubscribe();
          if (!hasReaders()) clearRetry();
        },
      };
    },
  };
  return {
    history,
    readSnapshot: (readOwner: () => Promise<SessionEntry[]>) =>
      read(({ reader }) =>
        reader === cloud.history ? cloud.readPublishedSnapshot() : readOwner()
      ),
    usingCloud: () => selection?.reader === cloud.history,
    resolveCloudWrite: async (writeOptions?: { readonly allowWriteBlocked?: boolean }) => {
      assertOpen();
      const allowed = await checkPlane();
      if (!allowed) return undefined;
      const syncStatus = cloud.syncStatus();
      if (syncStatus.phase === 'refused') {
        throw new RoostCloudHistoryRequestError(syncStatus.httpStatus ?? 403);
      }
      if (selection && selection.reader !== cloud.history) {
        if (!writeOptions?.allowWriteBlocked && syncStatus.writeBlocked) {
          throw new RoostCloudHistoryRequestError(syncStatus.httpStatus ?? 403);
        }
        return undefined;
      }
      if (!selection) select(cloud.history);
      return cloud;
    },
    refresh,
    dispose() {
      disposed = true;
      selection?.invalidated.abort();
      ownerAdmission?.cancel();
      ownerAdmission = undefined;
      unsubscribePublication();
      unsubscribeStatus();
      clearRetry();
      for (const observer of observers) observer.observation?.unsubscribe();
      observers.clear();
      cloud.dispose();
    },
  };
}

const createRoostSessionDataFactoryFromTransport =
  (
    createTransport: (sessionId: SessionId) => RoostHistoryTransport,
    cacheScope: (sessionId: SessionId) => string,
    targetMachineId: MachineId,
    options: RoostHistoryObservationOptions = {},
    allowCloud: () => Promise<boolean> = async () => true
  ): ConversationSessionDataFactory =>
  ({ sessionId }) => {
    const transport = createTransport(sessionId);
    const cloudHistory = options.cloudHistory?.(sessionId);
    const incrementalEnabled = () =>
      typeof options.incremental === 'function'
        ? options.incremental()
        : options.incremental === true;
    const cursorPagingEnabled = () =>
      typeof options.cursorPaging === 'function'
        ? options.cursorPaging()
        : (options.cursorPaging ?? incrementalEnabled());
    const coherentInspectionEnabled = () =>
      typeof options.coherentInspection === 'function'
        ? options.coherentInspection()
        : options.coherentInspection === true;
    const active = () => options.active?.() ?? true;
    const patchesEnabled = () =>
      incrementalEnabled() &&
      (typeof options.patches === 'function' ? options.patches() : options.patches === true);
    const subscriptionEnabled = () =>
      incrementalEnabled() &&
      (typeof options.live === 'function' ? options.live() : options.live === true);
    let disposed = false;
    const cache = createRoostHistoryCache(cacheScope(sessionId), options.cacheNamespace);
    let cacheWarningReported = false;
    const cached = async <T>(read: () => Promise<T>): Promise<T | undefined> => {
      try {
        return await read();
      } catch (error) {
        if (!disposed && !cacheWarningReported) {
          cacheWarningReported = true;
          console.warn('Roost history persistence is unavailable', error);
        }
        return undefined;
      }
    };
    const bodies = new Map<string, SessionHistoryInput>();
    const rememberBody = (turn: SessionHistoryInput) => {
      bodies.delete(turn.id);
      bodies.set(turn.id, structuredClone(turn));
      while (bodies.size > 200) bodies.delete(bodies.keys().next().value!);
    };
    let ownerRevision: number | undefined;
    let historyEpoch = 0;
    let hasIncrementalCheckpoint = false;
    let replacingSnapshot = false;
    let replacingOwnerReset = false;
    let displayedCacheRevision: number | undefined;
    let appliedCheckpoint: string | undefined;
    let seenCacheRevision: number | undefined;
    let scheduleRefresh = () => {};
    const pendingReads = new Map<string, Promise<SessionHistoryReadResponse>>();
    const listeners = new Set<SessionDataChangeListener>();
    const snapshotProvenance = new WeakSet<object>();

    let ownerPublication: SessionHistoryPublication | undefined;
    const takeInline = (query: SessionHistoryReadQuery) => {
      const head = ownerPublication;
      const delta = head?.delta;
      if (
        query.kind !== 'readChanges' ||
        !head ||
        !delta ||
        delta.baseCheckpoint !== query.checkpoint ||
        delta.includeBodies !== query.includeBodies ||
        delta.latestLimit !== query.latestLimit ||
        delta.includeBodiesFrom !== query.includeBodiesFrom ||
        delta.withPatches !== query.withPatches ||
        delta.response.sessionId !== sessionId ||
        !delta.response.success ||
        delta.response.historyRevision !== head.revision
      )
        return undefined;
      const parsed = SessionHistoryChangesSchema.safeParse(delta.response.result);
      if (
        !parsed.success ||
        parsed.data.state !== 'ready' ||
        parsed.data.checkpoint !== head.checkpoint ||
        !parsed.data.bodies
      )
        return undefined;
      ownerPublication = { checkpoint: head.checkpoint, revision: head.revision };
      return delta.response;
    };

    const readOwner = (
      query: SessionHistoryReadQuery,
      readOptions?: { readonly skipCacheCommit?: boolean }
    ): Promise<SessionHistoryReadResponse> => {
      const incremental = incrementalEnabled();
      const cursorPaging =
        typeof options.cursorPaging === 'function'
          ? options.cursorPaging()
          : (options.cursorPaging ?? incremental);
      if (query.kind === 'readLatestPage' || query.kind === 'readOlderPage') {
        query = {
          ...query,
          ...(cursorPaging ? { cursorAddressed: true as const } : {}),
          ...(incremental ? { withCheckpoint: true } : {}),
        };
      } else if (
        incremental &&
        (query.kind === 'readOldestPage' || query.kind === 'readNewerPage')
      )
        query = { ...query, withCheckpoint: true };
      const skipCacheCommit = readOptions?.skipCacheCommit === true;
      const key = skipCacheCommit ? `no-commit:${JSON.stringify(query)}` : JSON.stringify(query);
      const pending = pendingReads.get(key);
      if (pending) return pending;
      const next = (async () => {
        if (disposed) throw new Error('Roost session bridge is disposed');
        const epoch = historyEpoch;
        const response =
          takeInline(query) ??
          (await transport.readHistory(query).catch((error) => {
            if (epoch !== historyEpoch) throw new HistoryRefreshSupersededError();
            throw error;
          }));
        if (disposed) throw new Error('Roost session bridge is disposed');
        if (epoch !== historyEpoch) throw new HistoryRefreshSupersededError();
        const revision = response.historyRevision;
        const count = response.historyCount;
        const coherentProgress =
          incremental &&
          (query.kind === 'readChanges' ||
            ((query.kind === 'readLatestPage' ||
              query.kind === 'readOlderPage' ||
              query.kind === 'readOldestPage' ||
              query.kind === 'readNewerPage') &&
              query.withCheckpoint));
        if (
          revision === undefined ||
          !Number.isSafeInteger(revision) ||
          (count !== undefined && !Number.isSafeInteger(count))
        ) {
          throw new Error('Roost history read has no durable observation');
        }
        if (
          (query.kind === 'readTurn' ||
            query.kind === 'readTurns' ||
            query.kind === 'readRange') &&
          query.atCheckpoint
        )
          return response;
        if (!coherentProgress && ownerRevision !== undefined && revision < ownerRevision) {
          throw new HistoryRefreshSupersededError();
        }
        const firstOwnerObservation = ownerRevision === undefined;
        if (firstOwnerObservation) bodies.clear();
        ownerRevision = Math.max(ownerRevision ?? 0, revision);
        const checkpointCoversThisRead =
          query.kind === 'readChanges' ||
          (query.kind === 'readLatestPage' &&
            query.withCheckpoint &&
            subscriptionEnabled() &&
            transport.subscribeHistory !== undefined);
        await notifyChanged(response.historyChange, revision, !checkpointCoversThisRead);
        if (
          disposed ||
          epoch !== historyEpoch ||
          (!coherentProgress && (revision < ownerRevision || revision < observedHistoryRevision))
        ) {
          throw new HistoryRefreshSupersededError();
        }
        if (firstOwnerObservation && !(incrementalEnabled() && hasIncrementalCheckpoint)) {
          // Cached bootstrap can overlap this first authoritative reply.
          observedDirectoryEpoch += 1;
          for (const listener of listeners) listener({ kind: 'structure' });
        }
        if (
          query.kind === 'readLatestPage' ||
          query.kind === 'readOlderPage' ||
          query.kind === 'readOldestPage' ||
          query.kind === 'readNewerPage'
        ) {
          const page = validateDirectoryPage(response.result, 'Roost history page');
          if (page.checkpoint !== undefined && typeof page.checkpoint !== 'string')
            throw new Error('Roost history page checkpoint is malformed');
          if (incrementalEnabled() && page.checkpoint) hasIncrementalCheckpoint = true;
          const turns = validateHistory(response.pageTurns, 'Roost history page bodies');
          if (
            (page.totalCount !== undefined && count !== undefined && page.totalCount !== count) ||
            turns.length !== page.rows.length ||
            turns.some((turn, index) => turn.id !== page.rows[index]?.turnId)
          ) {
            throw new Error('Roost page bodies and directory disagree');
          }
          if (
            query.kind !== 'readOlderPage' ||
            revision >= Math.max(ownerRevision ?? 0, observedHistoryRevision)
          ) {
            turns.forEach((turn) => rememberBody(turn));
          }
          if (!skipCacheCommit && !replacingSnapshot && query.kind === 'readLatestPage')
            await cached(() =>
              cache.acceptPage(page, turns, revision, response.historyChange, undefined, false, true)
            );
        } else if (query.kind === 'readTurn' || query.kind === 'readAt') {
          const read = validateTurnRead(response.result, 'Roost turn read');
          if (read.state === 'ready') rememberBody(read.turn as SessionHistoryInput);
        } else if (query.kind === 'readTurns') {
          if (!Array.isArray(response.result)) {
            throw new Error('Roost history readTurns returned malformed result');
          }
          for (const item of response.result) {
            const read = validateTurnRead(item, 'Roost turn batch read');
            if (read.state === 'ready') rememberBody(read.turn as SessionHistoryInput);
          }
        }
        if (
          disposed ||
          epoch !== historyEpoch ||
          (!coherentProgress && (revision < ownerRevision || revision < observedHistoryRevision))
        ) {
          throw new HistoryRefreshSupersededError();
        }
        return response;
      })();
      pendingReads.set(key, next);
      void next.then(
        () => pendingReads.delete(key),
        () => pendingReads.delete(key)
      );
      return next;
    };
    const readHistory = async (query: SessionHistoryReadQuery): Promise<unknown> =>
      (await readOwner(query)).result;
    const canReadCache = async () => {
      const head = await cached(() => cache.getHead());
      if (replacingSnapshot) return undefined;
      if (head) {
        if (incrementalEnabled() && head.checkpoint) hasIncrementalCheckpoint = true;
        const changedOfflineSnapshot =
          ownerRevision === undefined &&
          seenCacheRevision !== undefined &&
          seenCacheRevision !== head.revision;
        seenCacheRevision = head.revision;
        if (head.revision > Math.max(ownerRevision ?? 0, observedHistoryRevision)) {
          await notifyChanged(
            undefined,
            head.revision,
            !subscriptionEnabled() || transport.subscribeHistory === undefined
          );
        } else if (changedOfflineSnapshot) {
          bodies.clear();
          observedDirectoryEpoch += 1;
          for (const listener of listeners) listener({ kind: 'structure' });
        }
      }
      return head &&
        !replacingSnapshot &&
        (ownerRevision === undefined ||
          (incrementalEnabled() && head.checkpoint !== undefined) ||
          head.revision >= Math.max(ownerRevision, observedHistoryRevision))
        ? head
        : undefined;
    };

    const readCount = async (): Promise<number> => {
      const head = await canReadCache();
      if (head && !head.hasMoreOlder) return head.turnIds.length;
      const result = await readHistory({ kind: 'count' });
      if (!Number.isSafeInteger(result) || (result as number) < 0) {
        throw new Error('Roost history count returned a malformed result');
      }
      return result as number;
    };

    const readDirectory = async (
      from: number,
      to: number
    ): Promise<readonly SessionDirectoryRow[]> => {
      const count = await readCount();
      from = Math.max(0, Math.min(from, count));
      to = Math.max(from, Math.min(to, count));
      const head = await canReadCache();
      if (head && !head.hasMoreOlder) {
        const all = await cached(() => cache.readCompleteDirectory(head));
        if (all) return all.slice(from, to);
      }
      const rows: SessionDirectoryRow[] = [];
      for (let start = from; start < to; start += READ_PAGE_SIZE) {
        const end = Math.min(to, start + READ_PAGE_SIZE);
        const page = validateDirectory(
          await readHistory({ kind: 'readDirectory', from: start, to: end }),
          'Roost history directory read'
        );
        if (page.length !== end - start) {
          throw new HistoryDirectoryChangedDuringReadError(
            `Roost history directory returned ${page.length} rows for [${start}, ${end})`
          );
        }
        if (page.some((row, index) => row.position !== undefined && row.position !== start + index)) {
          throw new HistoryDirectoryChangedDuringReadError(
            `Roost history directory positions changed while reading [${start}, ${end})`
          );
        }
        rows.push(...page);
      }
      return rows;
    };

    const readEntries = async (
      query: Extract<
        SessionHistoryReadQuery,
        { kind: 'readAll' | 'readTurnOutput' | 'readMetadata' }
      >
    ) => validateHistory(await readHistory(query), 'Roost history read');

    const readRange = async (from: number, to: number): Promise<readonly SessionTurnRead[]> => {
      const head = await canReadCache();
      if (head && !head.hasMoreOlder) {
        const all = await cached(() => cache.readAllTurns());
        if (all) {
          return all
            .slice(Math.max(0, from), Math.max(0, to))
            .map((turn) => ({ state: 'ready', turn: turn as SessionTurn }));
        }
      }
      const reads: SessionTurnRead[] = [];
      for (let start = from; start < to; start += READ_PAGE_SIZE) {
        const end = Math.min(to, start + READ_PAGE_SIZE);
        const result = await readHistory({ kind: 'readRange', from: start, to: end });
        if (!Array.isArray(result) || result.length !== end - start) {
          throw new Error(`Roost history range returned an invalid page for [${start}, ${end})`);
        }
        reads.push(...result.map((item) => validateTurnRead(item, 'Roost history range read')));
      }
      return reads;
    };

    let observedHistoryRevision = 0;
    let latestChange: SessionHistoryChange | null | undefined;
    let observedDirectoryEpoch = 0;
    let notificationQueue: Promise<void> = Promise.resolve();
    const notifyAppliedChanges = (structure: boolean, ids: readonly string[]) => {
      if (structure) observedDirectoryEpoch++;
      for (const listener of listeners) {
        try {
          if (structure) listener({ kind: 'structure' });
          if (ids.length) listener({ kind: 'changed', ids: [...ids] });
        } catch (error) {
          console.error('Roost history observer failed', error);
        }
      }
    };
    const adoptCachedHead = (head: RoostCachedHead) => {
      if (!head.checkpoint || head.checkpoint === appliedCheckpoint) return;
      const changes = appliedCheckpoint
        ? roostCachedChangesSince(head, appliedCheckpoint)
        : undefined;
      appliedCheckpoint = head.checkpoint;
      // A different reader committed this projection. Fence reads and cursors
      // from the previous local view, including a retired owner generation.
      historyEpoch++;
      ownerRevision = head.revision;
      observedHistoryRevision = head.revision;
      latestChange = undefined;
      replacingSnapshot = false;
      replacingOwnerReset = false;
      hasIncrementalCheckpoint = true;
      displayedCacheRevision = head.revision;
      seenCacheRevision = head.revision;
      if (!changes) {
        bodies.clear();
        notifyAppliedChanges(true, []);
        return;
      }
      const ids = new Set<string>();
      let structure = false;
      for (const change of changes) {
        if (change.structure || change.removedIds.length > 0) structure = true;
        for (const id of change.removedIds) bodies.delete(id);
        for (const id of change.ids) {
          ids.add(id);
          bodies.delete(id);
        }
      }
      if (structure) bodies.clear();
      notifyAppliedChanges(structure, [...ids]);
    };
    const notifyChanged = (
      change?: SessionHistoryChange | null,
      revision?: number,
      requestRefresh = true
    ): Promise<void> => {
      const epoch = historyEpoch;
      const next = notificationQueue.then(async () => {
        if (disposed || epoch !== historyEpoch) return;
        if (revision !== undefined && revision <= observedHistoryRevision) return;

        if (
          incrementalEnabled() &&
          hasIncrementalCheckpoint &&
          !replacingSnapshot &&
          revision !== undefined
        ) {
          observedHistoryRevision = revision;
          latestChange = change;
          bodies.clear();
          if (requestRefresh) scheduleRefresh();
          return;
        }
        const hasRevisionGap = revision !== undefined && revision !== observedHistoryRevision + 1;
        latestChange = change;
        if (hasRevisionGap || change === undefined || change?.kind === 'structure') bodies.clear();
        else if (change?.kind === 'changed') for (const id of change.ids) bodies.delete(id);
        if (requestRefresh) scheduleRefresh();
        if (revision === undefined || change === undefined || hasRevisionGap) {
          if (revision !== undefined) observedHistoryRevision = revision;
          observedDirectoryEpoch += 1;
          for (const listener of listeners) {
            try {
              listener({ kind: 'structure' });
            } catch (error) {
              console.error('Roost history observer failed', error);
            }
          }
          return;
        }

        observedHistoryRevision = revision;
        if (change === null) return;
        if (change.kind === 'structure') {
          observedDirectoryEpoch += 1;
          for (const listener of listeners) {
            try {
              listener(change);
            } catch (error) {
              console.error('Roost history observer failed', error);
            }
          }
        } else {
          for (const listener of listeners) {
            try {
              listener({ kind: 'changed', ids: [...change.ids] });
            } catch (error) {
              console.error('Roost history observer failed', error);
            }
          }
        }
      });
      notificationQueue = next.catch((error) => {
        console.error('Roost history change refresh failed', error);
      });
      return next;
    };

    const readDirectorySnapshot = async (
      query: Extract<SessionHistoryReadQuery, { kind: 'readLatestPage' | 'readOlderPage' }>
    ): Promise<{ page: SessionHistoryDirectoryPage; directoryEpoch: number | null }> => {
      const directoryEpoch = observedDirectoryEpoch;
      const before =
        query.kind === 'readOlderPage' ? parseRoostCacheCursor(query.cursor) : undefined;
      const localHead = await canReadCache();
      if (
        before &&
        localHead &&
        (before.revision > localHead.revision ||
          before.revision < (localHead.directoryRevision ?? localHead.revision))
      ) {
        observedDirectoryEpoch += 1;
        for (const listener of listeners) listener({ kind: 'structure' });
        throw new Error('Roost cached page cursor needs rebasing');
      }
      if ((query.kind === 'readLatestPage' || before) && localHead) {
        const stored = await cached(() => cache.readPage(query.limit, before));
        if (
          stored &&
          (ownerRevision === undefined ||
            (incrementalEnabled() && stored.head.checkpoint !== undefined) ||
            stored.head.revision >= Math.max(ownerRevision, observedHistoryRevision))
        ) {
          stored.turns.forEach((turn) => rememberBody(turn));
          if (ownerRevision === undefined) displayedCacheRevision = stored.head.revision;
          return { page: stored.page, directoryEpoch };
        }
      }
      if (before) {
        if (
          localHead &&
          !replacingSnapshot &&
          localHead.hasMoreOlder &&
          localHead.olderCursor &&
          localHead.turnIds[0] === before.beforeTurnId
        ) {
          // Reconcile an exact older page against the cache transaction that installs it.
          // A tail-only edit in another tab does not invalidate this older page.
          const cursorPaging =
            typeof options.cursorPaging === 'function'
              ? options.cursorPaging()
              : (options.cursorPaging ?? incrementalEnabled());
          const response = await transport.readHistory({
            kind: 'readOlderPage',
            cursor: localHead.olderCursor,
            limit: query.limit,
            ...(cursorPaging ? { cursorAddressed: true as const } : {}),
            ...(incrementalEnabled() ? { withCheckpoint: true as const } : {}),
          });
          if (disposed || replacingSnapshot) throw new HistoryRefreshSupersededError();
          const olderPage = validateDirectoryPage(response.result, 'Roost older page');
          const turns = validateHistory(response.pageTurns, 'Roost older page bodies');
          let retained = await cached(() => cache.retainOlderPage(localHead, olderPage, turns));
          if (
            retained === null &&
            olderPage.checkpoint &&
            olderPage.checkpoint !== localHead.checkpoint &&
            !disposed &&
            !replacingSnapshot
          ) {
            for (let attempt = 0; attempt < 2 && retained === null; attempt += 1) {
              if (activeRefreshPromise) await activeRefreshPromise;
              else await refresh(true);
              if (disposed || replacingSnapshot) break;
              const freshHead = await cached(() => cache.getHead());
              if (!freshHead || freshHead.turnIds[0] !== localHead.turnIds[0]) break;
              retained = await cached(() =>
                cache.retainOlderPage(localHead, olderPage, turns, {
                  allowMonotonicNonStructuralBridge: true,
                })
              );
              if (retained !== null) break;
              if (freshHead.checkpoint === olderPage.checkpoint) break;
            }
          }
          if (retained === null) throw new HistoryRefreshSupersededError();
          if (retained && !disposed && !replacingSnapshot) {
            turns.forEach((turn) => rememberBody(turn));
            return { page: retained, directoryEpoch };
          }
          if (disposed || replacingSnapshot) throw new HistoryRefreshSupersededError();
          turns.forEach((turn) => rememberBody(turn));
          return { page: olderPage, directoryEpoch };
        }
        observedDirectoryEpoch += 1;
        for (const listener of listeners) listener({ kind: 'structure' });
        throw new Error('Roost cached page cursor needs rebasing');
      }
      const response = await readOwner(query);
      const page = validateDirectoryPage(response.result, 'Roost history page');
      return {
        page,
        // The reply covers its own notification. A coherent checkpoint can also
        // progress behind newer hints, while ordinary replies must still be current.
        directoryEpoch:
          (incrementalEnabled() && page.checkpoint) ||
          response.historyRevision === Math.max(ownerRevision ?? 0, observedHistoryRevision)
            ? observedDirectoryEpoch
            : null,
      };
    };

    let refreshTimer: ReturnType<typeof setTimeout> | undefined;
    let refreshTimerDelay = 0;
    let refreshing = false;
    let activeRefreshPromise: Promise<void> | undefined;
    let refreshRequested = false;
    let retryDelay = 250;
    let consecutiveSupersessions = 0;
    const refresh = async (allowWithoutListeners = false): Promise<void> => {
      if (!active()) return;
      if (disposed || (!allowWithoutListeners && listeners.size === 0)) return;
      if (refreshing) {
        if (activeRefreshPromise) await activeRefreshPromise;
        return;
      }
      refreshing = true;
      refreshRequested = false;
      let epoch = historyEpoch;
      let run: Promise<void> | undefined;
      run = (async () => {
        try {
        const prior = await cached(() => cache.getHead());
        if (epoch !== historyEpoch) return;
        if (appliedCheckpoint && prior?.checkpoint && prior.checkpoint !== appliedCheckpoint) {
          adoptCachedHead(prior);
          epoch = historyEpoch;
        }
        const checkpoint = prior?.checkpoint ?? prior?.recoveryCheckpoint;
        let ownerReset = false;
        if (incrementalEnabled() && prior && !checkpoint) {
          replacingSnapshot = true;
          bodies.clear();
        }
        if (!replacingSnapshot && incrementalEnabled() && prior && checkpoint) {
          const withPatches = patchesEnabled() && prior.checkpoint !== undefined;
          const response = await readOwner({
            kind: 'readChanges',
            checkpoint,
            includeBodies: true,
            latestLimit: 40,
            ...(withPatches ? { withPatches: true as const } : {}),
          });
          const revision = response.historyRevision!;
          const change = SessionHistoryChangesSchema.parse(response.result);
          if (change.state === 'ready') {
            const hasStructure = Boolean(change.structure || change.from !== undefined);
            const removedIds = change.removedIds ?? [];
            if (
              change.checkpoint === prior.checkpoint &&
              change.ids.length === 0 &&
              !hasStructure &&
              removedIds.length === 0 &&
              response.historyRevision === prior.revision
            ) {
              adoptCachedHead(prior);
              retryDelay = 0;
              consecutiveSupersessions = 0;
              return;
            }
            const readTurnAtCheckpoint = async (turnId: string) => {
              const read = () =>
                readOwner({ kind: 'readTurn', turnId, atCheckpoint: change.checkpoint });
              try {
                return await read();
              } catch (error) {
                if (!isHistoryReadTimeout(error)) throw error;
                return read();
              }
            };
            const affected = (await cached(() => cache.readAffected(change.ids))) ?? [];
            const changedTurns: SessionHistoryInput[] = [];
            const removedSet = new Set(removedIds);
            const patches = new Map(
              withPatches && change.patches && change.patches.baseCheckpoint === prior.checkpoint
                ? change.patches.turns.map((patch) => [patch.turnId, patch.operations])
                : []
            );
            const changedBodies =
              change.bodies === undefined
                ? undefined
                : new Map(
                    validateHistory(change.bodies.changed, 'Roost incremental bodies').map(
                      (turn) => [turn.id, turn]
                    )
                  );
            for (const row of affected) {
              if (removedSet.has(row.turnId)) continue;
              const operations = patches.get(row.turnId);
              if (operations) {
                let prepared: SessionHistoryInput | undefined;
                try {
                  [prepared] = validateHistory(
                    [applySessionHistoryPatches(row.turn, operations)],
                    'Roost content patches'
                  );
                } catch {
                  // Keep the cached checkpoint; repair this body at the owner's target checkpoint.
                }
                if (prepared) {
                  changedTurns.push(prepared);
                  continue;
                }
              }
              if (changedBodies) {
                const turn = changedBodies.get(row.turnId);
                if (turn) {
                  changedTurns.push(turn);
                  continue;
                }
                if (!change.patches?.turns.some((patch) => patch.turnId === row.turnId))
                  throw new HistoryIncrementalRebuildRequiredError(
                    'Roost incremental body is incomplete'
                  );
              }
              const read = await readTurnAtCheckpoint(row.turnId);
              if (read.historyRevision !== revision) throw new HistoryRefreshSupersededError();
              const turn = validateTurnRead(read.result, 'Roost incremental body');
              if (turn.state !== 'ready' || turn.turn.id !== row.turnId)
                throw new HistoryIncrementalRebuildRequiredError(
                  'Roost incremental turn is unavailable'
                );
              changedTurns.push(turn.turn as SessionHistoryInput);
            }

            let latestPage: SessionHistoryDirectoryPage | undefined;
            let latestTurns: readonly SessionHistoryInput[] | undefined;
            if (hasStructure) {
              if (change.bodies?.latestPage && change.bodies.latestTurns) {
                latestPage = validateDirectoryPage(
                  change.bodies.latestPage,
                  'Roost incremental latest page'
                );
                latestTurns = validateHistory(
                  change.bodies.latestTurns,
                  'Roost incremental latest turns'
                );
              } else {
                const pageResp = await readOwner(
                  { kind: 'readLatestPage', limit: 40 },
                  { skipCacheCommit: true }
                );
                if (pageResp.historyRevision !== revision)
                  throw new HistoryRefreshSupersededError();
                latestPage = validateDirectoryPage(pageResp.result, 'Roost incremental page');
                latestTurns = validateHistory(pageResp.pageTurns, 'Roost incremental page turns');
              }
            }

            const latestWindowStart =
              response.historyCount !== undefined
                ? Math.max(0, response.historyCount - (latestPage?.rows.length ?? 0))
                : !prior.hasMoreOlder
                  ? Math.max(0, prior.turnIds.length - (latestPage?.rows.length ?? 0))
                  : undefined;
            const latestIdSet = new Set(latestPage?.rows.map((row) => row.turnId) ?? []);
            const hasChangedOutsideLatest = change.ids.some(
              (id) => !latestIdSet.has(id) && !removedSet.has(id)
            );
            const replacePrefix =
              hasStructure &&
              change.from !== undefined &&
              (change.from === 0 ||
                latestWindowStart === undefined ||
                change.from < latestWindowStart) &&
              (removedIds.length === 0 || hasChangedOutsideLatest);

            const applied = await cached(() =>
              epoch === historyEpoch
                ? cache.applyChanges(prior, revision, change.checkpoint, {
                    structure: hasStructure,
                    ...(replacePrefix ? { replacePrefix: true } : {}),
                    removedIds,
                    changedTurns,
                    ...(latestPage && latestTurns ? { latestPage, latestTurns } : {}),
                    completeBodies: !withPatches,
                    changedIds: change.ids,
                  })
                : Promise.resolve(false)
            );
            if (epoch !== historyEpoch) return;
            if (applied === undefined) throw new Error('Roost history cache is unavailable');
            if (!applied) throw new HistoryRefreshSupersededError();
            await notificationQueue;
            // The cache transaction committed this interval. A newer hint can
            // request catch-up, but must not suppress its view invalidations.
            if (disposed || epoch !== historyEpoch) return;
            hasIncrementalCheckpoint = true;
            replacingSnapshot = false;
            replacingOwnerReset = false;
            appliedCheckpoint = change.checkpoint;
            if (revision < (ownerRevision ?? 0) || revision < observedHistoryRevision)
              refreshRequested = true;
            displayedCacheRevision = revision;
            for (const turn of changedTurns) rememberBody(turn);
            if (latestTurns) for (const turn of latestTurns) rememberBody(turn);
            notifyAppliedChanges(hasStructure || removedIds.length > 0, change.ids);
            retryDelay = refreshRequested ? 0 : 250;
            consecutiveSupersessions = 0;
            return;
          } else {
            // Revisions belong to a Native generation. An explicit owner reset
            // can start a new generation with a lower revision.
            ownerReset = true;
            replacingOwnerReset = true;
            epoch = ++historyEpoch;
            ownerRevision = revision;
            observedHistoryRevision = revision;
            latestChange = undefined;
            replacingSnapshot = true;
            bodies.clear();
            observedDirectoryEpoch += 1;
            for (const listener of listeners) listener({ kind: 'structure' });
          }
        }
        const delta = latestChange;
        const deltaRevision = observedHistoryRevision;
        if (
          !replacingSnapshot &&
          prior &&
          prior.revision + 1 === deltaRevision &&
          delta?.kind === 'changed' &&
          delta.ids.length <= 500
        ) {
          const responses = await Promise.all(
            delta.ids.map((turnId) => readOwner({ kind: 'readTurn', turnId }))
          );
          if (responses.every((response) => response.historyRevision === deltaRevision)) {
            const turns = responses.map((response, index) => {
              const read = validateTurnRead(response.result, 'Roost changed turn');
              if (read.state !== 'ready' || read.turn.id !== delta.ids[index])
                throw new Error('Changed history turn is unavailable');
              return read.turn as SessionHistoryInput;
            });
            const applied = await cached(() => cache.updateTurns(deltaRevision, turns));
            if (applied) {
              retryDelay = 250;
              consecutiveSupersessions = 0;
              return;
            }
          }
        }
        const response = await readOwner({ kind: 'readLatestPage', limit: 40 });
        const revision = response.historyRevision;
        const page = validateDirectoryPage(response.result, 'Roost refresh page');
        if (displayedCacheRevision !== undefined && displayedCacheRevision !== revision) {
          displayedCacheRevision = undefined;
          for (const listener of listeners) listener({ kind: 'structure' });
        }
        const rebuilding = replacingSnapshot;
        if (replacingSnapshot) {
          const turns = validateHistory(response.pageTurns, 'Roost replacement window');
          const applied = await cached(() =>
            cache.acceptPage(
              page,
              turns,
              revision!,
              response.historyChange,
              prior,
              ownerReset || replacingOwnerReset,
              true
            )
          );
          if (applied === undefined) throw new Error('Roost history cache is unavailable');
          if (!applied) throw new HistoryRefreshSupersededError();
          if (disposed || epoch !== historyEpoch) return;
          replacingSnapshot = false;
          replacingOwnerReset = false;
          hasIncrementalCheckpoint = page.checkpoint !== undefined;
          if (revision! < Math.max(ownerRevision ?? 0, observedHistoryRevision))
            refreshRequested = true;
        }
        const previousCheckpoint = appliedCheckpoint;
        appliedCheckpoint = page.checkpoint;
        // Without IndexedDB, an authoritative page is itself the readable view.
        if (!disposed && (rebuilding || (!prior && page.checkpoint !== previousCheckpoint))) {
          observedDirectoryEpoch += 1;
          for (const listener of listeners) listener({ kind: 'structure' });
        }
        retryDelay = refreshRequested ? 0 : 250;
        consecutiveSupersessions = 0;
      } catch (error) {
        // Cached history remains readable. This retries connection recovery,
        // never a user command or an uncertain provider delivery.
        refreshRequested = true;
        if (error instanceof HistoryIncrementalRebuildRequiredError) {
          replacingSnapshot = true;
          consecutiveSupersessions = 0;
          retryDelay = 0;
        } else if (isHistorySuperseded(error)) {
          consecutiveSupersessions += 1;
          retryDelay =
            consecutiveSupersessions <= 2 ? 0 : Math.min(10_000, Math.max(250, retryDelay) * 2);
        } else {
          consecutiveSupersessions = 0;
          retryDelay = Math.min(10_000, Math.max(250, retryDelay) * 2);
        }
        } finally {
          refreshing = false;
          if (activeRefreshPromise === run) activeRefreshPromise = undefined;
          const delay = refreshRequested ? retryDelay : options.pollIntervalMs;
          if (delay !== undefined && !disposed && listeners.size > 0 && active()) {
            refreshTimerDelay = delay;
            refreshTimer = setTimeout(() => {
              refreshTimer = undefined;
              void refresh();
            }, delay);
          }
        }
      })();
      activeRefreshPromise = run;
      await run;
    };
    scheduleRefresh = () => {
      if (disposed || !active()) return;
      refreshRequested = true;
      if (refreshing || listeners.size === 0) return;
      if (refreshTimer) {
        // Keep repeated snapshot supersessions bounded while hints still
        // invalidate the live view. A recovery hint can shorten other retries.
        if (refreshTimerDelay === 0 || consecutiveSupersessions > 2) return;
        clearTimeout(refreshTimer);
      }
      refreshTimerDelay = 0;
      refreshTimer = setTimeout(() => {
        refreshTimer = undefined;
        void refresh();
      }, 0);
    };

    const readInitialDirectoryPage = async (): Promise<SessionHistoryDirectoryPage> => {
      let lastPage: SessionHistoryDirectoryPage | undefined;
      let attempt = 0;
      for (;;) {
        if (disposed) throw new Error('Roost session bridge is disposed');
        try {
          const snapshot = await readDirectorySnapshot({ kind: 'readLatestPage', limit: 40 });
          lastPage = snapshot.page;
          await notificationQueue;
          if (snapshot.directoryEpoch === observedDirectoryEpoch) {
            appliedCheckpoint ??= lastPage.checkpoint;
            return lastPage;
          }
        } catch (error) {
          if (!isHistorySuperseded(error)) throw error;
        }
        if (++attempt >= INITIAL_DIRECTORY_READ_ATTEMPTS) {
          if (lastPage) {
            appliedCheckpoint ??= lastPage.checkpoint;
            return lastPage;
          }
          attempt = 0;
          // Continuous writes can supersede a cold open. Retain this read owner
          // and yield before retrying; an ordinary supersession is not a UI fault.
          await new Promise<void>((resolve) => setTimeout(resolve, 0));
        }
      }
    };

    let subscription: AbortController | undefined;
    let subscriptionTimer: ReturnType<typeof setTimeout> | undefined;
    let subscriptionDelay = 250;
    const stopSubscription = () => {
      if (subscriptionTimer) clearTimeout(subscriptionTimer);
      subscriptionTimer = undefined;
      subscription?.abort();
      subscription = undefined;
      ownerPublication = undefined;
    };
    const startSubscription = () => {
      const subscribe = transport.subscribeHistory;
      if (
        !subscribe ||
        !subscriptionEnabled() ||
        subscription ||
        subscriptionTimer ||
        disposed ||
        !active() ||
        listeners.size === 0
      )
        return;

      const controller = new AbortController();
      subscription = controller;
      const run = async () => {
        const head = await cached(() => cache.getHead());
        if (controller.signal.aborted) return;
        let published = false;
        await subscribe(
          {
            action: 'open',
            id: crypto.randomUUID(),
            checkpoint: head?.checkpoint ?? head?.recoveryCheckpoint,
            includeBodies: true,
            latestLimit: 40,
            ...(patchesEnabled() && head?.checkpoint ? { withPatches: true as const } : {}),
          },
          (publication) => {
            if (controller.signal.aborted || disposed) return;
            ownerPublication = publication;
            published = true;
            subscriptionDelay = 250;
            void cached(() => cache.getHead()).then((applied) => {
              if (
                controller.signal.aborted ||
                disposed ||
                !active() ||
                ownerPublication !== publication
              )
                return;
              if (
                applied?.checkpoint === publication.checkpoint &&
                applied.revision === publication.revision
              ) {
                adoptCachedHead(applied);
              } else scheduleRefresh();
            });
          },
          controller.signal
        );
        if (!published) throw new Error('History subscription closed before its first checkpoint');
      };
      void run()
        .then(
          () => 0,
          () => {
            if (controller.signal.aborted) return 0;
            const delay = subscriptionDelay;
            subscriptionDelay = Math.min(10_000, delay * 2);
            return delay;
          }
        )
        .then((delay) => {
          if (subscription !== controller) return;
          subscription = undefined;
          if (disposed || !active() || listeners.size === 0 || !subscriptionEnabled()) return;
          subscriptionTimer = setTimeout(() => {
            subscriptionTimer = undefined;
            startSubscription();
          }, delay);
        });
    };

    const history: SessionHistoryReader = {
      readMetadata: async () => {
        const head = await canReadCache();
        if (head && !head.hasMoreOlder) {
          const rows = await cached(() => cache.readCompleteDirectory(head));
          if (rows) return readSessionHistoryMetadata({ readDirectory: () => rows });
        }
        const entries = coherentInspectionEnabled()
          ? await readEntries({ kind: 'readMetadata' })
          : await history.readAll();
        return readSessionHistoryMetadata({
          readDirectory: () =>
            entries.map((entry, position) => createRoostDirectoryRow(position, entry)),
        });
      },
      count: readCount,
      async readAt(position) {
        const head = await canReadCache();
        if (head && !head.hasMoreOlder && position >= 0 && position < head.turnIds.length) {
          const stored = await cached(() => cache.readTurn(head.turnIds[position]!));
          if (stored) return { state: 'ready', turn: stored as SessionTurn };
        }
        return validateTurnRead(
          await readHistory({ kind: 'readAt', position }),
          'Roost history readAt'
        );
      },
      async readTurn(turnId) {
        if (incrementalEnabled() && (await canReadCache())) {
          const stored = await cached(() => cache.readTurn(turnId));
          if (stored) return { state: 'ready', turn: stored as SessionTurn };
        }
        const body = bodies.get(turnId);
        if (body) return { state: 'ready', turn: structuredClone(body) as SessionTurn };
        if (await canReadCache()) {
          const stored = await cached(() => cache.readTurn(turnId));
          if (stored) return { state: 'ready', turn: stored as SessionTurn };
        }
        return validateTurnRead(
          await readHistory({ kind: 'readTurn', turnId }),
          'Roost history readTurn'
        );
      },
      async readTurns(turnIds) {
        if (turnIds.length === 0) return [];
        const resolved = new Map<string, SessionTurnRead>();
        const canCache = Boolean(await canReadCache());
        if (canCache && incrementalEnabled()) {
          const stored = await cached(() => cache.readTurns(turnIds));
          if (stored) {
            for (const [id, turn] of stored) {
              resolved.set(id, { state: 'ready', turn: turn as SessionTurn });
            }
          }
        }
        for (const id of turnIds) {
          if (resolved.has(id)) continue;
          const body = bodies.get(id);
          if (body) resolved.set(id, { state: 'ready', turn: structuredClone(body) as SessionTurn });
        }
        const missingAfterMemory = turnIds.filter((id) => !resolved.has(id));
        if (missingAfterMemory.length > 0 && canCache && !incrementalEnabled()) {
          const stored = await cached(() => cache.readTurns(missingAfterMemory));
          if (stored) {
            for (const [id, turn] of stored) {
              resolved.set(id, { state: 'ready', turn: turn as SessionTurn });
            }
          }
        }
        const missing = [...new Set(turnIds.filter((id) => !resolved.has(id)))];
        if (missing.length > 0) {
          if (cursorPagingEnabled()) {
            for (let offset = 0; offset < missing.length; offset += READ_PAGE_SIZE) {
              const chunk = missing.slice(offset, offset + READ_PAGE_SIZE);
              const raw = await readHistory({ kind: 'readTurns', turnIds: chunk });
              if (!Array.isArray(raw) || raw.length !== chunk.length) {
                throw new Error('Roost history readTurns returned mismatched batch');
              }
              chunk.forEach((id, index) => {
                resolved.set(id, validateTurnRead(raw[index], 'Roost history readTurns'));
              });
            }
          } else {
            let nextIndex = 0;
            const workerCount = Math.min(4, missing.length);
            const runWorker = async (): Promise<void> => {
              while (!disposed && nextIndex < missing.length) {
                const id = missing[nextIndex++]!;
                const item = await readHistory({ kind: 'readTurn', turnId: id });
                resolved.set(id, validateTurnRead(item, 'Roost history readTurn'));
              }
            };
            await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
          }
        }
        return turnIds.map((id) => resolved.get(id) ?? { state: 'missing' });
      },
      readRange,
      readDirectory,
      readLatestDirectoryPage: async (limit) =>
        (
          await readDirectorySnapshot({
            kind: 'readLatestPage',
            limit: limit > SESSION_HISTORY_READ_MAX_PAGE ? SESSION_HISTORY_READ_MAX_PAGE : limit,
          })
        ).page,
      readOlderDirectoryPage: async (cursor, limit) =>
        (
          await readDirectorySnapshot({
            kind: 'readOlderPage',
            cursor,
            limit: limit > SESSION_HISTORY_READ_MAX_PAGE ? SESSION_HISTORY_READ_MAX_PAGE : limit,
          })
        ).page,
      readOldestDirectoryPage: async (limit) =>
        validateDirectoryPage(
          await readHistory({
            kind: 'readOldestPage',
            limit: limit > SESSION_HISTORY_READ_MAX_PAGE ? SESSION_HISTORY_READ_MAX_PAGE : limit,
          }),
          'Roost oldest page'
        ),
      readNewerDirectoryPage: async (cursor, limit) =>
        validateDirectoryPage(
          await readHistory({
            kind: 'readNewerPage',
            cursor,
            limit: limit > SESSION_HISTORY_READ_MAX_PAGE ? SESSION_HISTORY_READ_MAX_PAGE : limit,
          }),
          'Roost newer page'
        ),
      readAll: async () => {
        const head = await canReadCache();
        if (head && !head.hasMoreOlder) {
          const stored = await cached(() => cache.readAllTurns());
          if (stored) return stored as SessionEntry[];
        }
        return [...(await readEntries({ kind: 'readAll' }))] as SessionEntry[];
      },
      readTurnOutput: async (userTurnId) =>
        [...(await readEntries({ kind: 'readTurnOutput', userTurnId }))] as SessionEntry[],
      observe(listener) {
        if (disposed) {
          return {
            initial: Promise.reject(new Error('Roost session bridge is disposed')),
            unsubscribe: () => {},
          };
        }
        listeners.add(listener);
        const initialPage = readInitialDirectoryPage();
        if (transport.subscribeHistory) {
          void initialPage.then(startSubscription, startSubscription);
        } else scheduleRefresh();
        return {
          initial: initialPage.then((page) => page.rows),
          initialPage,
          unsubscribe: () => {
            listeners.delete(listener);
            if (listeners.size === 0) stopSubscription();
            if (listeners.size === 0 && refreshTimer) {
              clearTimeout(refreshTimer);
              refreshTimer = undefined;
            }
          },
        };
      },
    };
    const routed =
      cloudHistory &&
      routeRoostHistory(
        history,
        cloudHistory,
        allowCloud,
        () => transport.readHistory({ kind: 'count' }),
        options
      );
    const unsubscribeWake = options.subscribeWake?.(() => {
      if (routed) routed.refresh();
      if (routed?.usingCloud()) return;
      if (!active() || !subscriptionEnabled()) stopSubscription();
      startSubscription();
      if (!transport.subscribeHistory || !subscriptionEnabled()) scheduleRefresh();
    });

    const write = async (
      operation: SessionHistoryWriteOperation,
      payload: Record<string, unknown>
    ): Promise<unknown> => {
      if (disposed) throw new Error('Roost session bridge is disposed');
      assertSerializableHistoryPayload(operation, payload);
      const receipt = await transport.writeHistory(operation, payload);
      if (routed?.usingCloud()) {
        routed.refresh();
        return receipt.result;
      }
      await notifyChanged(receipt.historyChange, receipt.historyRevision).catch((error) => {
        console.error('Roost history write notification failed', error);
      });
      return receipt.result;
    };

    const commands = {
      applyHistoryAction: async (action: HistoryAction): Promise<SessionActionResult> =>
        (await write('apply_action', { action })) as SessionActionResult,
      appendTurn: async (turn: SessionTurn): Promise<void> => {
        await write('append', { entry: turn });
      },
      replaceTurn: async (turnId: string, turn: SessionTurn): Promise<void> => {
        await write('replace', { turnId, entry: turn });
      },
      respondPermission: async (
        requestId: string,
        outcome: PermissionOutcome,
        commandOptions?: { readonly turnId?: string }
      ): Promise<boolean> => {
        if (routed) {
          const cloud = await routed.resolveCloudWrite();
          if (cloud && routed.usingCloud()) {
            const handled = await cloud.respondPermission(requestId, outcome, commandOptions);
            if (handled) return true;
            if (commandOptions?.turnId) {
              const present = await cloud.history.readTurn(commandOptions.turnId);
              if (present.state === 'ready') return false;
            }
          }
        }
        return Boolean(
          await write('respond_permission', {
            requestId,
            outcome,
            ...(commandOptions ? { options: commandOptions } : {}),
          })
        );
      },
      replaceEditableTail: async (
        _input: ReplaceEditableTailInput
      ): Promise<SessionEditableTailResult> =>
        // The compensation closure returned by this command is an in-process
        // capability and cannot cross IPC/RPC. The product edit-and-resend path
        // uses its dedicated session RPC; the generic command reports the same
        // explicit unsupported result promised by the SessionData contract.
        ({ status: 'rejected', reason: { code: 'unsupported' } }),
      applyHistoryImport: async (input: HistoryImportInput): Promise<SessionImportResult> =>
        (await write('apply_import', { input })) as SessionImportResult,
    };

    const snapshots: SessionSnapshotService = {
      capture: async (): Promise<SessionSnapshot> => {
        const readOwner = async () =>
          [...(await readEntries({ kind: 'readAll' }))] as SessionEntry[];
        const snapshot = Object.freeze({
          history: await (routed ? routed.readSnapshot(readOwner) : readOwner()),
        }) as unknown as SessionSnapshot;
        snapshotProvenance.add(snapshot);
        return snapshot;
      },
      copyFrom: async (snapshot, selection): Promise<void> => {
        if (!snapshotProvenance.has(snapshot)) throw new Error('Invalid Roost snapshot provenance');
        const sourceIds = new Set(
          (snapshot.history as readonly SessionHistoryInput[]).map((entry) => entry.id)
        );
        if (selection.some((entry) => !sourceIds.has(entry.id))) {
          throw new Error('Fork selection is not from the captured snapshot');
        }
        await write('copy_history', { history: selection });
      },
    };

    const acceptOnCloudOrOwner = async (
      entry: SessionTurn,
      ownerOp: 'accept_input' | 'accept_input_and_dispatch'
    ): Promise<SessionInputAcceptanceResult> => {
      const cloud = await routed?.resolveCloudWrite();
      if (cloud && routed?.usingCloud()) {
        const accepted = await cloud.acceptUserTurn(entry);
        return {
          status: 'accepted',
          turnId: accepted.turnId,
          active: accepted.active,
          localReplica: true,
          waitForUploadAck: accepted.waitForUploadAck,
        };
      }
      return validateInputAcceptance(await write(ownerOp, { entry }), entry.id);
    };

    const sessionData = createRoostSessionData({
      sessionId,
      history: routed?.history ?? history,
      commands,
      snapshots,
      inputAcceptance: {
        targetMachineId,
        accept: (entry) => acceptOnCloudOrOwner(entry, 'accept_input'),
        acceptAndDispatch: (entry) => acceptOnCloudOrOwner(entry, 'accept_input_and_dispatch'),
        lookup: async (entry) => {
          const cloud = await routed?.resolveCloudWrite({ allowWriteBlocked: true });
          if (cloud && routed?.usingCloud()) return cloud.lookupUserTurn(entry);
          return validateInputAcceptance(
            await readHistory({ kind: 'inputAcceptance', entry }),
            entry.id
          );
        },
      },
      dispose: () => {
        disposed = true;
        routed?.dispose();
        stopSubscription();
        unsubscribeWake?.();
        if (refreshTimer) clearTimeout(refreshTimer);
        bodies.clear();
        cache.dispose();
        listeners.clear();
      },
    });
    return sessionData as RoostSessionData;
  };

const historyCacheScope = (options: LocalRoostSessionBridgeOptions, sessionId: SessionId) =>
  JSON.stringify([options.accountId ?? 'local', options.workspaceId, options.machineId, sessionId]);

function localHistoryTransport(
  options: LocalRoostSessionBridgeOptions,
  sessionId: SessionId
): RoostHistoryTransport {
  const send = options.sendControl ?? sendLocalSessionControl;
  return {
    ...(options.live === undefined
      ? {}
      : ({
          subscribeHistory: async (open, onPublication, signal) => {
            const request: LocalSessionControlRequest = {
              type: 'session/history-subscription',
              machineId: options.machineId,
              workspaceId: options.workspaceId,
              sessionId,
              subscription: open,
            };
            const close = () => {
              void send({ ...request, subscription: { action: 'close', id: open.id } }).catch(
                () => {}
              );
            };
            signal.throwIfAborted();
            signal.addEventListener('abort', close, { once: true });
            try {
              const result = await send(request, (event) => {
                if (
                  !signal.aborted &&
                  event.type === 'session/history-subscription_response' &&
                  event.event === 'publication' &&
                  event.sessionId === sessionId &&
                  event.subscriptionId === open.id
                )
                  onPublication(event.publication);
              });
              if (signal.aborted) return;
              const end =
                result.ok &&
                result.responses.find(
                  (
                    event
                  ): event is Extract<SessionHistorySubscriptionResponse, { event: 'closed' }> =>
                    event.type === 'session/history-subscription_response' &&
                    event.event === 'closed' &&
                    event.sessionId === sessionId &&
                    event.subscriptionId === open.id
                );
              if (!end || end.error)
                throw new Error(end ? end.error : 'History subscription unavailable');
            } finally {
              signal.removeEventListener('abort', close);
            }
          },
        } satisfies Pick<RoostHistoryTransport, 'subscribeHistory'>)),

    readHistory: async (query) => {
      const request: LocalSessionControlRequest = {
        type: 'session/history-read',
        machineId: options.machineId,
        workspaceId: options.workspaceId,
        sessionId,
        query,
      };
      const result = await send(request);
      if (!result.ok) throw new Error(`Roost history read failed: ${result.error}`);
      const response = result.responses.find(
        (item): item is HistoryReadResponse =>
          item.type === 'session/history-read_response' && item.sessionId === sessionId
      );
      if (!response) throw new Error('Roost history read returned no response');
      if (!response.success)
        throw new RoostHistoryError('read', response.error ?? '', response.retryReason);
      return response;
    },
    writeHistory: async (operation, payload) => {
      const request: LocalSessionControlRequest = {
        type: 'session/history-write',
        machineId: options.machineId,
        workspaceId: options.workspaceId,
        sessionId,
        operation,
        payload,
      };
      const result = await send(request);
      if (!result.ok) throw new Error(`Roost history write failed: ${result.error}`);
      const response = result.responses.find(
        (item): item is HistoryWriteResponse =>
          item.type === 'session/history-write_response' &&
          item.sessionId === sessionId &&
          item.operation === operation
      );
      if (!response) throw new Error(`Roost history write returned no ${operation} response`);
      if (!response.success) throw new RoostHistoryError('write', response.error ?? '');
      return {
        result: response.result,
        historyRevision: response.historyRevision,
        historyCount: response.historyCount,
        historyChange: response.historyChange,
      };
    },
  };
}

function remoteHistoryTransport(
  options: RemoteRoostSessionBridgeOptions,
  sessionId: SessionId
): RoostHistoryTransport {
  return {
    ...(options.subscribeHistory && {
      subscribeHistory: (...args) =>
        options.subscribeHistory!(options.machineId, sessionId, ...args),
    }),
    readHistory: async (query) => {
      const response = await options.requestHistoryRead(options.machineId, sessionId, query);
      if (response.sessionId !== sessionId) {
        throw new Error('Roost history read response targeted a different session');
      }
      if (response.rpcFailure) {
        throw new SessionHistoryRequestError('read', response.rpcFailure, response.error ?? '');
      }
      if (!response.success)
        throw new RoostHistoryError('read', response.error ?? '', response.retryReason);
      return response;
    },
    writeHistory: async (operation, payload) => {
      const response = await options.requestHistoryWrite({
        machineId: options.machineId,
        sessionId,
        operation,
        payload,
      });
      if (response.sessionId !== sessionId || response.operation !== operation) {
        throw new Error('Roost history write response targeted a different operation');
      }
      if (response.rpcFailure) {
        throw new SessionHistoryRequestError('write', response.rpcFailure, response.error ?? '');
      }
      if (!response.success) throw new RoostHistoryError('write', response.error ?? '');
      return {
        result: response.result,
        historyRevision: response.historyRevision,
        historyCount: response.historyCount,
        historyChange: response.historyChange,
      };
    },
  };
}

/** Renderer bridge for an owner reached through the local Electron process. */
export function createLocalRoostSessionDataFactory(
  options: LocalRoostSessionBridgeOptions
): ConversationSessionDataFactory {
  return createRoostSessionDataFactoryFromTransport(
    (sessionId) => localHistoryTransport(options, sessionId),
    (sessionId) => historyCacheScope(options, sessionId),
    options.machineId,
    options,
    async () => false
  );
}

/** Renderer bridge for an owner reached through encrypted Machine RPC. */
export function createRemoteRoostSessionDataFactory(
  options: RemoteRoostSessionBridgeOptions
): ConversationSessionDataFactory {
  return createRoostSessionDataFactoryFromTransport(
    (sessionId) => remoteHistoryTransport(options, sessionId),
    (sessionId) => historyCacheScope(options, sessionId),
    options.machineId,
    options
  );
}

/** Keep the owner fixed while resolving its current local/cloud transport per operation. */
export function createRoostSessionDataFactoryForMachine(
  options: LocalRoostSessionBridgeOptions &
    RemoteRoostSessionBridgeOptions & {
      readonly resolvePlane: (machineId: MachineId) => Promise<'local' | 'cloud'>;
    }
): ConversationSessionDataFactory {
  return createRoostSessionDataFactoryFromTransport(
    (sessionId) => {
      const local = localHistoryTransport(options, sessionId);
      const remote = remoteHistoryTransport(options, sessionId);
      const transport = async () => {
        const plane = await options.resolvePlane(options.machineId);
        if (plane === 'local') return local;
        if (plane === 'cloud') return remote;
        throw new Error('Roost history target transport is unresolved');
      };
      return {
        subscribeHistory: async (...args) => {
          const subscribe = (await transport()).subscribeHistory;
          if (!subscribe) throw new Error('History subscription unavailable for this transport');
          await subscribe(...args);
        },
        readHistory: async (query) => (await transport()).readHistory(query),
        writeHistory: async (operation, payload) =>
          (await transport()).writeHistory(operation, payload),
      };
    },
    (sessionId) => historyCacheScope(options, sessionId),
    options.machineId,
    options,
    async () => (await options.resolvePlane(options.machineId)) === 'cloud'
  );
}
