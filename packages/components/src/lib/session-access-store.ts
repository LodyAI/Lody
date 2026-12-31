import type { SessionAccessPort, SessionAccessView } from '@lody/platform';
import { jsonValueEqual } from './json-value-equal';

type SessionAccessAudience = NonNullable<Parameters<SessionAccessPort['set']>[0]['audience']>;

export type SessionAccessSnapshot = {
  /** Authoritative grants published from port reads only. */
  readonly views: ReadonlyMap<string, SessionAccessView>;
  /** UI projection: authoritative grants overlaid with in-flight owner choices. */
  readonly displayViews: ReadonlyMap<string, SessionAccessView>;
  readonly loading: boolean;
  readonly listStatus: 'pending' | 'ready' | 'failed';
};
export const EMPTY_SESSION_ACCESS: SessionAccessSnapshot = {
  views: new Map(),
  displayViews: new Map(),
  loading: false,
  listStatus: 'ready',
};

type OptimisticTarget = {
  readonly targetKey: string;
  readonly machineId: string;
  readonly sessionId: string;
  readonly audience: SessionAccessAudience;
  readonly level: 'read' | null;
  readonly seq: number;
};

type PendingWaiter = {
  resolve: () => void;
  reject: (error: unknown) => void;
};

type QueuedTarget = OptimisticTarget & {
  waiters: PendingWaiter[];
};

type MachineWriteQueue = {
  running: boolean;
  inFlight: QueuedTarget | null;
  queued: Map<string, QueuedTarget>;
};

function normalizeAudience(audience: SessionAccessAudience = 'team'): SessionAccessAudience {
  return audience === 'team' ? 'team' : { userId: audience.userId };
}

function makeTargetKey(
  machineId: string,
  sessionId: string,
  audience: SessionAccessAudience
): string {
  return JSON.stringify([machineId, sessionId, audience]);
}

function matchesView(
  view: SessionAccessView | undefined,
  sessionId: string,
  audience: SessionAccessAudience,
  level: 'read' | null
): boolean {
  if (!view) return false;
  if (audience === 'team') {
    const has = view.readSharedSessionIds.includes(sessionId);
    return level === 'read' ? has : !has;
  }
  const has = (view.memberReadSharedSessions ?? []).some(
    (row) => row.sessionId === sessionId && row.userId === audience.userId
  );
  return level === 'read' ? has : !has;
}

function buildDisplayViews(
  views: ReadonlyMap<string, SessionAccessView>,
  optimisticByTarget: ReadonlyMap<string, OptimisticTarget>
): ReadonlyMap<string, SessionAccessView> {
  if (optimisticByTarget.size === 0) return views;
  const next = new Map(views);
  for (const intent of optimisticByTarget.values()) {
    const existing = next.get(intent.machineId);
    const base = existing ?? {
      machineId: intent.machineId,
      canManage: true,
      readSharedSessionIds: [],
    };
    if (intent.audience === 'team') {
      let readSharedSessionIds = base.readSharedSessionIds;
      const hasSession = readSharedSessionIds.includes(intent.sessionId);
      if (intent.level === 'read' && !hasSession) {
        readSharedSessionIds = [...readSharedSessionIds, intent.sessionId];
      } else if (intent.level !== 'read' && hasSession) {
        readSharedSessionIds = readSharedSessionIds.filter((id) => id !== intent.sessionId);
      } else if (existing) {
        continue;
      }
      next.set(intent.machineId, { ...base, readSharedSessionIds });
    } else {
      const userId = intent.audience.userId;
      const currentRows = base.memberReadSharedSessions;
      const hasRow = (currentRows ?? []).some(
        (row) => row.sessionId === intent.sessionId && row.userId === userId
      );
      if (intent.level === 'read') {
        if (hasRow && existing) continue;
        next.set(intent.machineId, {
          ...base,
          memberReadSharedSessions: [
            ...(currentRows ?? []),
            { sessionId: intent.sessionId, userId },
          ],
        });
      } else {
        if (!hasRow) {
          if (!existing) next.set(intent.machineId, base);
          continue;
        }
        next.set(intent.machineId, {
          ...base,
          memberReadSharedSessions: (currentRows ?? []).filter(
            (row) => row.sessionId !== intent.sessionId || row.userId !== userId
          ),
        });
      }
    }
  }
  return next;
}

/** One account/workspace lease. Version notifications are hints; only port reads publish grants.
 * Superseded requests cannot restore withdrawn grants. Failed reads remain retryable.
 */
export function createSessionAccessStore(port: SessionAccessPort, workspaceId: string) {
  const initialViews = new Map<string, SessionAccessView>();
  let snapshot: SessionAccessSnapshot = {
    views: initialViews,
    displayViews: initialViews,
    loading: true,
    listStatus: 'pending',
  };
  let sequence = 0;
  let writeSequence = 0;
  let disposed = false;
  let listTicket = 0;
  const machineTickets = new Map<string, number>();
  const completedMachineTickets = new Map<string, number>();
  const optimisticByTarget = new Map<string, OptimisticTarget>();
  const machineQueues = new Map<string, MachineWriteQueue>();
  // Retains exact requestId custody across E2EE unknown/pending results within this scope.
  const retainedRequests = new Map<string, { requestId: string; level: 'read' | null }>();
  const listeners = new Set<() => void>();
  let subscribed = false;
  let unsubscribe = () => {};
  let refreshInFlight: Promise<void> | null = null;
  let refreshPending = false;
  const ensureSubscribed = () => {
    if (disposed) throw new Error('session_access_superseded');
    if (subscribed) return;
    // Mark first: synchronous initial notifications must not recursively subscribe.
    subscribed = true;
    try {
      unsubscribe = port.subscribe(workspaceId, () => {
        refreshPending = true;
        void refresh();
      });
    } catch (error) {
      subscribed = false;
      throw error;
    }
  };
  const sameViews = (
    left: ReadonlyMap<string, SessionAccessView>,
    right: ReadonlyMap<string, SessionAccessView>
  ) => {
    if (left === right) return true;
    if (left.size !== right.size) return false;
    for (const [machineId, view] of left) {
      const next = right.get(machineId);
      if (!next || !jsonValueEqual(view, next)) return false;
    }
    return true;
  };
  const publish = (value: {
    readonly views: ReadonlyMap<string, SessionAccessView>;
    readonly loading: boolean;
    readonly listStatus: SessionAccessSnapshot['listStatus'];
  }) => {
    const displayViews = buildDisplayViews(value.views, optimisticByTarget);
    const viewsEqual = sameViews(snapshot.views, value.views);
    const displayViewsEqual = sameViews(snapshot.displayViews, displayViews);
    if (
      snapshot.loading === value.loading &&
      snapshot.listStatus === value.listStatus &&
      viewsEqual &&
      displayViewsEqual
    )
      return;
    snapshot = {
      views: viewsEqual ? snapshot.views : value.views,
      displayViews: displayViewsEqual ? snapshot.displayViews : displayViews,
      loading: value.loading,
      listStatus: value.listStatus,
    };
    for (const listener of listeners) listener();
  };
  const runRefresh = async () => {
    const ticket = ++sequence;
    listTicket = ticket;
    for (const id of machineTickets.keys()) machineTickets.set(id, ticket);
    try {
      ensureSubscribed();
      const views = await port.list(workspaceId);
      // A version hint received during this read already queued its replacement.
      if (!disposed && ticket === listTicket && !refreshPending) {
        const next = new Map(views.map((view) => [view.machineId, view]));
        for (const [id, completed] of completedMachineTickets) {
          if (completed <= ticket) continue;
          const current = snapshot.views.get(id);
          if (current) next.set(id, current);
          else next.delete(id);
        }
        publish({ views: next, loading: false, listStatus: 'ready' });
      }
    } catch {
      if (!disposed && ticket === listTicket) {
        const next = new Map(
          [...snapshot.views].filter(([id]) => (completedMachineTickets.get(id) ?? 0) > ticket)
        );
        publish({ views: next, loading: false, listStatus: 'failed' });
      }
    }
  };
  // One refresh wave owns the port read. Later invalidations wait for it and
  // trigger one follow-up, so stale reads cannot fan out into UI notifications.
  const refresh = () => {
    if (disposed) return Promise.resolve();
    refreshPending = true;
    if (refreshInFlight) return refreshInFlight;

    let resolveRefresh!: () => void;
    let rejectRefresh!: (reason: unknown) => void;
    const promise = new Promise<void>((resolve, reject) => {
      resolveRefresh = resolve;
      rejectRefresh = reject;
    });
    refreshInFlight = promise;
    void (async () => {
      try {
        while (!disposed && refreshPending) {
          refreshPending = false;
          await runRefresh();
        }
        resolveRefresh();
      } catch (error) {
        rejectRefresh(error);
      } finally {
        if (refreshInFlight !== promise) return;
        refreshInFlight = null;
        if (!disposed && refreshPending) void refresh();
      }
    })();
    return promise;
  };
  const read = async (machineId: string) => {
    const ticket = ++sequence;
    machineTickets.set(machineId, ticket);
    try {
      ensureSubscribed();
      const view = await port.read(workspaceId, machineId);
      if (disposed || ticket !== machineTickets.get(machineId))
        throw new Error('session_access_superseded');
      completedMachineTickets.set(machineId, ticket);
      {
        const views = new Map(snapshot.views);
        views.set(machineId, view);
        publish({ views, loading: false, listStatus: snapshot.listStatus });
      }
      return view;
    } catch (error) {
      if (!disposed && ticket === machineTickets.get(machineId)) {
        completedMachineTickets.set(machineId, ticket);
        const views = new Map(snapshot.views);
        views.delete(machineId);
        publish({ views, loading: false, listStatus: snapshot.listStatus });
      }
      throw error;
    }
  };
  const executeWrite = async (queue: MachineWriteQueue): Promise<void> => {
    let active = queue.inFlight!;
    const latest = await port.read(workspaceId, active.machineId);
    if (disposed) throw new Error('session_access_superseded');
    // Adopt any newer click on the same target that arrived during the pre-write read.
    const newerDuringRead = queue.queued.get(active.targetKey);
    if (newerDuringRead) {
      queue.queued.delete(active.targetKey);
      if (newerDuringRead.level === active.level) {
        active = {
          ...newerDuringRead,
          waiters: [...active.waiters, ...newerDuringRead.waiters],
        };
      } else {
        for (const waiter of active.waiters) waiter.resolve();
        active = newerDuringRead;
      }
      queue.inFlight = active;
    }
    if (!latest.canManage) throw new Error('session_access_not_owned');
    const requestKey = JSON.stringify([
      workspaceId,
      active.machineId,
      latest.generation,
      active.sessionId,
      active.audience,
    ]);
    const retained = retainedRequests.get(requestKey);
    const interrupted = latest.pendingRequest;
    if (
      (retained && retained.level !== active.level) ||
      (interrupted &&
        (interrupted.sessionId !== active.sessionId ||
          interrupted.level !== active.level ||
          JSON.stringify(interrupted.audience ?? 'team') !== JSON.stringify(active.audience)))
    )
      throw new Error('sharing_conflict');
    // If rapid toggling already returned to the server's current state, skip the redundant write.
    if (
      !retained &&
      !interrupted &&
      matchesView(latest, active.sessionId, active.audience, active.level)
    ) {
      if (
        !matchesView(
          snapshot.views.get(active.machineId),
          active.sessionId,
          active.audience,
          active.level
        )
      ) {
        await read(active.machineId).catch(() => {});
      }
      return;
    }
    const requestId =
      interrupted?.requestId ?? retained?.requestId ?? crypto.randomUUID().replaceAll('-', '');
    if (latest.generation !== undefined) {
      retainedRequests.set(requestKey, { requestId, level: active.level });
    }
    const result = await port.set({
      workspaceId,
      machineId: active.machineId,
      sessionId: active.sessionId,
      level: active.level,
      audience: active.audience,
      generation: latest.generation,
      requestId,
    });
    if (result.status === 'pending') {
      retainedRequests.set(requestKey, { requestId, level: active.level });
    } else {
      retainedRequests.delete(requestKey);
    }
    if (disposed) throw new Error('session_access_superseded');
    try {
      await read(active.machineId);
    } catch (error) {
      if (error instanceof Error && error.message === 'session_access_superseded') {
        await refreshInFlight?.catch(() => {});
      } else {
        await refresh().catch(() => {});
      }
    }
    if (result.status !== 'saved') throw new Error(`sharing_${result.status}`);
  };
  const drainMachineQueue = async (machineId: string, queue: MachineWriteQueue) => {
    queue.running = true;
    try {
      while (!disposed && queue.queued.size > 0) {
        const nextEntry = queue.queued.entries().next().value;
        if (!nextEntry) break;
        const [targetKey, initialItem] = nextEntry;
        queue.queued.delete(targetKey);
        queue.inFlight = initialItem;
        let failed = false;
        let failure: unknown = null;
        try {
          await executeWrite(queue);
          const item = queue.inFlight!;
          // A queued intent that returned to the same level we just saved needs no second round trip.
          const converged = queue.queued.get(targetKey);
          if (converged && converged.level === item.level) {
            queue.queued.delete(targetKey);
            if (optimisticByTarget.get(targetKey)?.seq === converged.seq) {
              optimisticByTarget.delete(targetKey);
              publish(snapshot);
            }
            for (const waiter of converged.waiters) waiter.resolve();
          }
        } catch (error) {
          failed = true;
          failure = error;
        }
        const item = queue.inFlight!;
        queue.inFlight = null;
        const isLatest = optimisticByTarget.get(targetKey)?.seq === item.seq;
        if (isLatest) {
          optimisticByTarget.delete(targetKey);
          publish(snapshot);
        }
        if (failed && (isLatest || disposed)) {
          for (const waiter of item.waiters) waiter.reject(failure);
        } else {
          for (const waiter of item.waiters) waiter.resolve();
        }
      }
    } finally {
      queue.running = false;
      queue.inFlight = null;
      if (queue.queued.size === 0) {
        machineQueues.delete(machineId);
      }
    }
  };
  const setReadAccess = (input: {
    machineId: string;
    sessionId: string;
    level: 'read' | null;
    audience?: SessionAccessAudience;
  }): Promise<void> => {
    if (disposed) return Promise.reject(new Error('session_access_superseded'));
    const audience = normalizeAudience(input.audience);
    const targetKey = makeTargetKey(input.machineId, input.sessionId, audience);
    const seq = ++writeSequence;
    const intent: OptimisticTarget = {
      targetKey,
      machineId: input.machineId,
      sessionId: input.sessionId,
      audience,
      level: input.level,
      seq,
    };
    optimisticByTarget.set(targetKey, intent);
    publish(snapshot);

    return new Promise<void>((resolve, reject) => {
      let queue = machineQueues.get(input.machineId);
      if (!queue) {
        queue = { running: false, inFlight: null, queued: new Map() };
        machineQueues.set(input.machineId, queue);
      }
      const waiter: PendingWaiter = { resolve, reject };
      const existing = queue.queued.get(targetKey);
      if (existing) {
        if (existing.level === intent.level) {
          queue.queued.set(targetKey, { ...intent, waiters: [...existing.waiters, waiter] });
        } else {
          // The unsent earlier choice is superseded by a different level on the same target.
          for (const prev of existing.waiters) prev.resolve();
          queue.queued.set(targetKey, { ...intent, waiters: [waiter] });
        }
      } else {
        queue.queued.set(targetKey, { ...intent, waiters: [waiter] });
      }
      if (!queue.running) void drainMachineQueue(input.machineId, queue);
    });
  };
  // Subscribe before the first read so a live version hint cannot be lost.
  void refresh();
  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    refresh,
    read,
    setReadAccess,
    dispose() {
      disposed = true;
      ++sequence;
      optimisticByTarget.clear();
      retainedRequests.clear();
      const superseded = new Error('session_access_superseded');
      for (const queue of machineQueues.values()) {
        if (queue.inFlight) {
          for (const waiter of queue.inFlight.waiters) waiter.reject(superseded);
          queue.inFlight.waiters.length = 0;
        }
        for (const item of queue.queued.values()) {
          for (const waiter of item.waiters) waiter.reject(superseded);
        }
        queue.queued.clear();
      }
      machineQueues.clear();
      unsubscribe();
      listeners.clear();
    },
  };
}
export type SessionAccessStore = ReturnType<typeof createSessionAccessStore>;

type SessionAccessEntry = {
  store: SessionAccessStore;
  refs: number;
  releaseResumeListeners: () => void;
};

function installResumeListeners(store: SessionAccessStore): () => void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return () => {};

  const refresh = () => {
    void store.refresh();
  };
  const visible = () => {
    if (document.visibilityState === 'visible') refresh();
  };

  window.addEventListener('online', refresh);
  document.addEventListener('visibilitychange', visible);
  return () => {
    window.removeEventListener('online', refresh);
    document.removeEventListener('visibilitychange', visible);
  };
}

// Session access is a workspace data room, not a per-component effect. UI
// consumers borrow the room and subscribe to its snapshot; this owner keeps
// one resume lifecycle and one refresh pipeline for the whole scope.
const stores = new WeakMap<SessionAccessPort, Map<string, SessionAccessEntry>>();
export function acquireSessionAccessStore(
  port: SessionAccessPort,
  accountId: string,
  workspaceId: string
) {
  let byScope = stores.get(port);
  if (!byScope) {
    byScope = new Map();
    stores.set(port, byScope);
  }
  const key = JSON.stringify([accountId, workspaceId]);
  let entry = byScope.get(key);
  if (!entry) {
    const store = createSessionAccessStore(port, workspaceId);
    entry = {
      store,
      refs: 0,
      releaseResumeListeners: installResumeListeners(store),
    };
    byScope.set(key, entry);
  }
  entry.refs++;
  let released = false;
  return {
    store: entry.store,
    release() {
      if (released) return;
      released = true;
      if (--entry.refs === 0) {
        entry.releaseResumeListeners();
        entry.store.dispose();
        byScope.delete(key);
      }
    },
  };
}
