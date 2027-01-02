import { afterEach, describe, expect, it, vi } from 'vitest';
import { StoreError } from '@loro-dev/roost';
import {
  RoostCloudHistoryRequestError,
  RoostCloudHistoryTransportError,
  type MachineId,
  type RoostHistorySyncState,
  type SessionId,
} from '@lody/shared';
import {
  createRoostDirectoryRow,
  type RemoteSessionDocPort,
  type SessionDataChange,
  type SessionEntry,
  type SessionHistoryDirectoryPage,
  type SessionTurn,
} from '@lody/shared/session-data';
import { createNativeRemoteSessionStore } from './native-remote-session-store';
import { setCanonicalWorkspaceTransportProvider } from './canonical-app-server-registry';
import type {
  CanonicalHistoryTransport,
  NextHistoryPage,
  NextHistoryWatchEvent,
  NextMessageRow,
} from './canonical-next-history-reader';
import {
  createRendererNativeFlockDocs,
  createRendererNativeReplicaDocs,
  createRendererNativeRoostPort,
  isRendererNativeRoostSupported,
  type RendererNativeRoostPort,
} from './native-workspace-meta';
import { createManagedStoreCache } from './store-ref-tracker';
import { awaitNativeSessionReaderMetadata } from './create-workspace-runtime';

function createFakeControlPort(): RemoteSessionDocPort {
  const roots: Record<string, unknown> = {
    session: { id: 'sess-1' },
    mq: [],
    humanInputReceipts: {},
  };
  return {
    readListFields: async () => ({ len: 0, start: 0, rows: [], roomTxId: 1 }),
    readPathAt: async (path) => ({
      value: path.length === 1 ? roots[String(path[0])] : undefined,
      roomTxId: 1,
    }),
    readPath: async (path) => (path.length === 1 ? roots[String(path[0])] : undefined),
    applyPatch: async () => ({ frontiers: [] }),
    observePaths: (listener) => {
      queueMicrotask(() => listener({ kind: 'reset' }));
      return { ready: Promise.resolve(), close: () => {} };
    },
  };
}

function createFakeRoostPort(initialTurns: SessionEntry[]) {
  const turns = [...initialTurns];
  const listeners = new Set<(change: SessionDataChange) => void>();
  let openObservations = 0;
  const syncCalls: Array<{ pullOnly?: boolean; timeoutMs?: number }> = [];
  const acceptedEntries: SessionTurn[] = [];

  const port: RendererNativeRoostPort = {
    readPage: async ({ limit }): Promise<SessionHistoryDirectoryPage> => {
      const slice = turns.slice(-limit);
      return {
        rows: slice.map((entry) => createRoostDirectoryRow(undefined, entry)),
        hasMoreOlder: turns.length > slice.length,
        cursor: turns.length > slice.length ? `id:${slice[0]!.id}` : null,
      };
    },
    readTurns: async (turnIds) =>
      turnIds.map((id) => {
        const found = turns.find((entry) => entry.id === id);
        return found
          ? { state: 'ready' as const, turn: structuredClone(found) as SessionTurn }
          : { state: 'missing' as const };
      }),
    readSnapshot: async () => structuredClone(turns),
    readMetadata: async () => [],
    count: async () => turns.length,
    compareTurnOrder: async (left, right) => {
      const a = turns.findIndex((entry) => entry.id === left);
      const b = turns.findIndex((entry) => entry.id === right);
      if (a < 0 || b < 0) return null;
      return a < b ? -1 : a > b ? 1 : 0;
    },
    readTurnOutput: async (userTurnId) =>
      turns.filter((entry) => entry.id === userTurnId || entry.userTurnId === userTurnId),
    acceptUserTurn: async (entry) => {
      acceptedEntries.push(entry);
      turns.push(entry as SessionEntry);
      for (const listener of listeners) listener({ kind: 'structure', ids: [entry.id] });
      return { turnId: entry.id, active: true };
    },
    lookupUserTurn: async (entry) => {
      const exists = turns.some((item) => item.id === entry.id);
      return exists
        ? { status: 'accepted', turnId: entry.id, active: true }
        : { status: 'unobserved' };
    },
    replaceTurn: async (turnId, turn) => {
      const idx = turns.findIndex((item) => item.id === turnId);
      if (idx >= 0) turns[idx] = turn as SessionEntry;
      for (const listener of listeners) listener({ kind: 'changed', ids: [turnId] });
    },
    respondPermission: async () => true,
    sync: async (options) => {
      syncCalls.push(options ?? {});
      return true;
    },
    syncState: async () => ({ source: 'streams', phase: 'ready' }),
    observe: (listener) => {
      openObservations += 1;
      listeners.add(listener);
      return {
        ready: Promise.resolve(),
        close: () => {
          if (listeners.delete(listener)) openObservations -= 1;
        },
      };
    },
  };

  return {
    port,
    syncCalls,
    acceptedEntries,
    getOpenObservations: () => openObservations,
    pushRemoteTurn: (entry: SessionEntry) => {
      turns.push(entry);
      for (const listener of listeners) listener({ kind: 'structure', ids: [entry.id] });
    },
  };
}

function createFakeIpcBridge() {
  const eventHandlers = new Map<string, Set<(payload: unknown) => void>>();
  const invokeCalls: Array<{ channel: string; args: unknown[] }> = [];
  let invokeImpl: (channel: string, ...args: unknown[]) => Promise<unknown> = async () => undefined;

  const ipc = {
    nativeWorkspaceMeta: true,
    invoke: (channel: string, ...args: unknown[]) => {
      invokeCalls.push({ channel, args });
      return invokeImpl(channel, ...args);
    },
    on: (channel: string, handler: (payload: unknown) => void) => {
      let set = eventHandlers.get(channel);
      if (!set) {
        set = new Set();
        eventHandlers.set(channel, set);
      }
      set.add(handler);
      return () => {
        set?.delete(handler);
      };
    },
    send: () => {},
  };

  return {
    ipc,
    invokeCalls,
    setInvoke: (fn: (channel: string, ...args: unknown[]) => Promise<unknown>) => {
      invokeImpl = fn;
    },
    emit: (channel: string, payload: unknown) => {
      for (const handler of [...(eventHandlers.get(channel) ?? [])]) {
        handler(payload);
      }
    },
    listenerCount: (channel: string) => eventHandlers.get(channel)?.size ?? 0,
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('createRendererNativeRoostPort', () => {
  const originalWindow = globalThis.window;

  afterEach(() => {
    Object.defineProperty(globalThis, 'window', {
      value: originalWindow,
      configurable: true,
      writable: true,
    });
  });

  it('rejects ready immediately on close() while roostObserve is in flight and releases cleanly when IPC settles', async () => {
    const bridge = createFakeIpcBridge();
    let resolveObserve!: () => void;
    let capturedObservationId = '';
    bridge.setInvoke((channel, arg) => {
      if (channel === 'nativeWorkspaceMeta.roostObserve') {
        capturedObservationId = (arg as { observationId: string }).observationId;
        return new Promise<void>((resolve) => {
          resolveObserve = resolve;
        });
      }
      return Promise.resolve(undefined);
    });
    Object.defineProperty(globalThis, 'window', {
      value: { ipc: bridge.ipc },
      configurable: true,
      writable: true,
    });

    const port = createRendererNativeRoostPort('ws-1', 'sess-inflight-close' as SessionId);
    const changes: SessionDataChange[] = [];
    const onInvalidated = vi.fn();
    const obs = port.observe((change) => changes.push(change), onInvalidated);
    const readPageSpy = vi.fn();
    const chained = obs.ready.then(() => readPageSpy());

    obs.close();

    await expect(obs.ready).rejects.toThrow('native_roost_observation_closed');
    await expect(chained).rejects.toThrow('native_roost_observation_closed');
    expect(readPageSpy).not.toHaveBeenCalled();
    expect(bridge.listenerCount('nativeWorkspaceMeta.roost')).toBe(0);
    expect(
      bridge.invokeCalls.filter((call) => call.channel === 'nativeWorkspaceMeta.release').length
    ).toBe(1);

    resolveObserve();
    await Promise.resolve();
    await Promise.resolve();
    expect(
      bridge.invokeCalls.filter((call) => call.channel === 'nativeWorkspaceMeta.release').length
    ).toBe(2);
    expect(onInvalidated).not.toHaveBeenCalled();

    bridge.emit('nativeWorkspaceMeta.roost', {
      observationId: capturedObservationId,
      change: { kind: 'structure' },
    });
    expect(changes).toEqual([]);
  });

  it('handles invalidated IPC arriving before roostObserve resolves without issuing downstream readPage', async () => {
    const bridge = createFakeIpcBridge();
    let resolveObserve!: () => void;
    let capturedObservationId = '';
    bridge.setInvoke((channel, arg) => {
      if (channel === 'nativeWorkspaceMeta.roostObserve') {
        capturedObservationId = (arg as { observationId: string }).observationId;
        return new Promise<void>((resolve) => {
          resolveObserve = resolve;
        });
      }
      return Promise.resolve(undefined);
    });
    Object.defineProperty(globalThis, 'window', {
      value: { ipc: bridge.ipc },
      configurable: true,
      writable: true,
    });

    const port = createRendererNativeRoostPort('ws-1', 'sess-invalid-before-ready' as SessionId);
    const onInvalidated = vi.fn();
    const obs = port.observe(() => {}, onInvalidated);
    const readPageSpy = vi.fn();
    const chained = obs.ready.then(() => readPageSpy());

    bridge.emit('nativeWorkspaceMeta.roost', {
      observationId: capturedObservationId,
      invalidated: true,
    });
    expect(onInvalidated).not.toHaveBeenCalled();

    resolveObserve();
    await expect(obs.ready).rejects.toThrow('native_roost_observation_invalidated');
    await expect(chained).rejects.toThrow('native_roost_observation_invalidated');
    expect(onInvalidated).toHaveBeenCalledOnce();
    expect(readPageSpy).not.toHaveBeenCalled();
  });

  it('handles invalidated IPC before and after first snapshot in openFlockDoc', async () => {
    const bridge = createFakeIpcBridge();
    const openIds: string[] = [];
    const releasedIds: string[] = [];
    let resolveFirstOpen!: () => void;
    bridge.setInvoke((channel, arg) => {
      if (channel === 'nativeWorkspaceMeta.openFlockDoc') {
        const id = (arg as { observationId: string }).observationId;
        openIds.push(id);
        if (openIds.length === 1) {
          return new Promise<void>((resolve) => {
            resolveFirstOpen = resolve;
          });
        }
        return Promise.resolve(undefined);
      }
      if (channel === 'nativeWorkspaceMeta.release') {
        releasedIds.push((arg as { observationId: string }).observationId);
        return Promise.resolve(undefined);
      }
      return Promise.resolve(undefined);
    });
    Object.defineProperty(globalThis, 'window', {
      value: { ipc: bridge.ipc },
      configurable: true,
      writable: true,
    });

    const adapter = createRendererNativeFlockDocs('ws-1');
    const preOpen = adapter.open('flock-1', () => {});
    bridge.emit('nativeWorkspaceMeta.flock', {
      observationId: openIds[0],
      event: { kind: 'invalidated' },
    });
    resolveFirstOpen();
    await expect(preOpen).rejects.toThrow('native_flock_observation_invalidated');
    expect(bridge.listenerCount('nativeWorkspaceMeta.flock')).toBe(0);

    const changes: unknown[] = [];
    const liveOpen = adapter.open('flock-2', (bundle) => changes.push(bundle));
    const { Flock } = await import('@loro-dev/flock-wasm');
    const flock = new Flock();
    flock.set(['k'], 'v1');
    const snap1 = flock.exportFile();
    bridge.emit('nativeWorkspaceMeta.flock', {
      observationId: openIds[1],
      event: { kind: 'snapshot', file: snap1 },
    });
    const handle = await liveOpen;
    expect(handle.snapshot).toEqual(snap1);

    bridge.emit('nativeWorkspaceMeta.flock', {
      observationId: openIds[1],
      event: { kind: 'invalidated' },
    });
    await vi.waitFor(() => {
      expect(openIds.length).toBe(3);
    });
    expect(releasedIds).toContain(openIds[1]);
    expect(openIds[2]).not.toBe(openIds[1]);

    flock.set(['k'], 'v2');
    bridge.emit('nativeWorkspaceMeta.flock', {
      observationId: openIds[2],
      event: { kind: 'snapshot', file: flock.exportFile() },
    });
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ entries: { '["k"]': { d: 'v2' } } });

    await handle.close();
    expect(releasedIds).toContain(openIds[2]);
    expect(bridge.listenerCount('nativeWorkspaceMeta.flock')).toBe(0);
  });

  it('handles invalidated IPC before and after first snapshot in openDoc', async () => {
    const bridge = createFakeIpcBridge();
    const openIds: string[] = [];
    const releasedIds: string[] = [];
    let resolveFirstOpen!: () => void;
    bridge.setInvoke((channel, arg) => {
      if (channel === 'nativeWorkspaceMeta.openDoc') {
        const id = (arg as { observationId: string }).observationId;
        openIds.push(id);
        if (openIds.length === 1) {
          return new Promise<void>((resolve) => {
            resolveFirstOpen = resolve;
          });
        }
        return Promise.resolve(undefined);
      }
      if (channel === 'nativeWorkspaceMeta.release') {
        releasedIds.push((arg as { observationId: string }).observationId);
        return Promise.resolve(undefined);
      }
      return Promise.resolve(undefined);
    });
    Object.defineProperty(globalThis, 'window', {
      value: { ipc: bridge.ipc },
      configurable: true,
      writable: true,
    });

    const adapter = createRendererNativeReplicaDocs('ws-1', () => true);
    const preOpen = adapter.open('schedule-1', () => {});
    await vi.waitFor(() => {
      expect(openIds).toHaveLength(1);
    });
    bridge.emit('nativeWorkspaceMeta.doc', {
      observationId: openIds[0],
      event: { kind: 'invalidated' },
    });
    resolveFirstOpen();
    await expect(preOpen).rejects.toThrow('native_doc_observation_invalidated');
    expect(bridge.listenerCount('nativeWorkspaceMeta.doc')).toBe(0);

    const updates: Uint8Array[] = [];
    const liveOpen = adapter.open('schedule-2', (update) => updates.push(update));
    await vi.waitFor(() => {
      expect(openIds).toHaveLength(2);
    });
    const snap1 = new Uint8Array([1, 2, 3]);
    bridge.emit('nativeWorkspaceMeta.doc', {
      observationId: openIds[1],
      event: { kind: 'snapshot', file: snap1, delta: false },
    });
    const handle = await liveOpen;
    expect(handle.snapshot).toEqual(snap1);

    bridge.emit('nativeWorkspaceMeta.doc', {
      observationId: openIds[1],
      event: { kind: 'invalidated' },
    });
    await vi.waitFor(() => {
      expect(openIds.length).toBe(3);
    });
    expect(releasedIds).toContain(openIds[1]);
    expect(openIds[2]).not.toBe(openIds[1]);

    const snap2 = new Uint8Array([4, 5, 6]);
    bridge.emit('nativeWorkspaceMeta.doc', {
      observationId: openIds[2],
      event: { kind: 'snapshot', file: snap2, delta: false },
    });
    expect(updates).toEqual([snap2]);

    await handle.close();
    expect(releasedIds).toContain(openIds[2]);
    expect(bridge.listenerCount('nativeWorkspaceMeta.doc')).toBe(0);
  });

  it.each([
    {
      name: 'openFlockDoc',
      channel: 'nativeWorkspaceMeta.flock' as const,
      openChannel: 'nativeWorkspaceMeta.openFlockDoc' as const,
      setup: async () => {
        const { Flock } = await import('@loro-dev/flock-wasm');
        const flock = new Flock();
        flock.set(['k'], 'v1');
        const snap1 = flock.exportFile();
        flock.set(['k'], 'v2');
        const snap2 = flock.exportFile();
        return {
          adapter: createRendererNativeFlockDocs('ws-1'),
          docId: 'flock-retry-1',
          snap1Event: { kind: 'snapshot' as const, file: snap1 },
          snap2Event: { kind: 'snapshot' as const, file: snap2 },
        };
      },
    },
    {
      name: 'openDoc',
      channel: 'nativeWorkspaceMeta.doc' as const,
      openChannel: 'nativeWorkspaceMeta.openDoc' as const,
      setup: async () => ({
        adapter: createRendererNativeReplicaDocs('ws-1', () => true),
        docId: 'schedule-retry-1',
        snap1Event: { kind: 'snapshot' as const, file: new Uint8Array([1, 2, 3]), delta: false },
        snap2Event: { kind: 'snapshot' as const, file: new Uint8Array([4, 5, 6]), delta: false },
      }),
    },
  ])(
    'resyncs on nested invalidated, retries transient reopen failures with backoff, stops on permanent errors, and cancels timer on close ($name)',
    async ({ channel, openChannel, setup }) => {
      vi.useFakeTimers();
      const flushMicrotasks = async (turns = 16) => {
        for (let i = 0; i < turns; i += 1) {
          await Promise.resolve();
        }
      };
      try {
        const bridge = createFakeIpcBridge();
        const openIds: string[] = [];
        const releasedIds: string[] = [];
        let openImpl: (id: string, callIndex: number) => Promise<void> = () =>
          Promise.resolve(undefined);
        bridge.setInvoke((ipcChannel, arg) => {
          if (ipcChannel === openChannel) {
            const id = (arg as { observationId: string }).observationId;
            openIds.push(id);
            return openImpl(id, openIds.length);
          }
          if (ipcChannel === 'nativeWorkspaceMeta.release') {
            releasedIds.push((arg as { observationId: string }).observationId);
            return Promise.resolve(undefined);
          }
          return Promise.resolve(undefined);
        });
        Object.defineProperty(globalThis, 'window', {
          value: { ipc: bridge.ipc },
          configurable: true,
          writable: true,
        });

        const { adapter, docId, snap1Event, snap2Event } = await setup();
        const received: unknown[] = [];
        const openPromise = adapter.open(docId, (value: unknown) => received.push(value));
        await flushMicrotasks();
        expect(openIds).toHaveLength(1);
        bridge.emit(channel, { observationId: openIds[0], event: snap1Event });
        const handle = await openPromise;

        // (a) Receiving a second `invalidated` while a reopen is in flight keeps resyncing.
        let resolveReopen1!: () => void;
        openImpl = (_id, idx) => {
          if (idx === 2) {
            return new Promise<void>((resolve) => {
              resolveReopen1 = resolve;
            });
          }
          return Promise.resolve(undefined);
        };
        bridge.emit(channel, { observationId: openIds[0], event: { kind: 'invalidated' } });
        await flushMicrotasks();
        expect(openIds).toHaveLength(2);
        bridge.emit(channel, { observationId: openIds[1], event: { kind: 'invalidated' } });
        resolveReopen1();
        await flushMicrotasks();
        expect(openIds).toHaveLength(3);
        expect(releasedIds).toContain(openIds[0]);
        expect(releasedIds).toContain(openIds[1]);
        expect(bridge.listenerCount(channel)).toBe(1);
        bridge.emit(channel, { observationId: openIds[2], event: snap2Event });
        expect(received).toHaveLength(1);

        // (b) Transient reopen failures back off (250ms, 500ms) and recover on the next attempt.
        let failCount = 0;
        openImpl = () => {
          failCount += 1;
          if (failCount <= 2) return Promise.reject(new Error('ipc_temporarily_unavailable'));
          return Promise.resolve(undefined);
        };
        bridge.emit(channel, { observationId: openIds[2], event: { kind: 'invalidated' } });
        await flushMicrotasks();
        expect(openIds).toHaveLength(4);
        await vi.advanceTimersByTimeAsync(249);
        expect(openIds).toHaveLength(4);
        await vi.advanceTimersByTimeAsync(1);
        await flushMicrotasks();
        expect(openIds).toHaveLength(5);
        await vi.advanceTimersByTimeAsync(499);
        expect(openIds).toHaveLength(5);
        await vi.advanceTimersByTimeAsync(1);
        await flushMicrotasks();
        expect(openIds).toHaveLength(6);
        expect(bridge.listenerCount(channel)).toBe(1);

        // (c) close() immediately cancels a pending reopen retry timer.
        openImpl = () => Promise.reject(new Error('transient_disconnect'));
        bridge.emit(channel, { observationId: openIds[5], event: { kind: 'invalidated' } });
        await flushMicrotasks();
        expect(openIds).toHaveLength(7);
        await handle.close();
        expect(bridge.listenerCount(channel)).toBe(0);
        await vi.advanceTimersByTimeAsync(10_000);
        expect(openIds).toHaveLength(7);

        // Permanent auth/permission errors stop cleanly without retrying.
        openImpl = () => Promise.resolve(undefined);
        const permanentOpen = adapter.open(`${docId}-perm`, () => {});
        await flushMicrotasks();
        expect(openIds).toHaveLength(8);
        openImpl = () => Promise.reject(new Error('e2ee_forbidden'));
        bridge.emit(channel, { observationId: openIds[7], event: snap1Event });
        await permanentOpen;
        bridge.emit(channel, { observationId: openIds[7], event: { kind: 'invalidated' } });
        await flushMicrotasks();
        expect(openIds).toHaveLength(9);
        await vi.advanceTimersByTimeAsync(10_000);
        expect(openIds).toHaveLength(9);
        expect(bridge.listenerCount(channel)).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    }
  );

  it('chunks readTurns by 256, checks roostSupported, and translates conflict/transport errors', async () => {
    const bridge = createFakeIpcBridge();
    const chunkSizes: number[] = [];
    bridge.setInvoke(async (channel, arg) => {
      if (channel === 'nativeWorkspaceMeta.roostSupported') return true;
      if (channel === 'nativeWorkspaceMeta.roostReadTurns') {
        const ids = (arg as { turnIds: string[] }).turnIds;
        chunkSizes.push(ids.length);
        return ids.map(() => ({ state: 'missing' as const }));
      }
      if (channel === 'nativeWorkspaceMeta.roostReplaceTurn') {
        throw new Error('native_roost_conflict: concurrent write');
      }
      if (channel === 'nativeWorkspaceMeta.roostLookupUserTurn') {
        throw new Error('native_roost_transport_unavailable');
      }
      return undefined;
    });
    Object.defineProperty(globalThis, 'window', {
      value: { ipc: bridge.ipc },
      configurable: true,
      writable: true,
    });

    expect(await isRendererNativeRoostSupported('ws-1')).toBe(true);
    const port = createRendererNativeRoostPort('ws-1', 'sess-chunk' as SessionId);
    const ids = Array.from({ length: 600 }, (_, i) => `t-${i}`);
    const results = await port.readTurns(ids);
    expect(results).toHaveLength(600);
    expect(chunkSizes).toEqual([256, 256, 88]);

    await expect(port.replaceTurn('t-1', {} as SessionTurn)).rejects.toBeInstanceOf(StoreError);
    await expect(port.lookupUserTurn({} as SessionTurn)).rejects.toBeInstanceOf(
      RoostCloudHistoryTransportError
    );
  });
});

describe('createNativeRemoteSessionStore (roost)', () => {
  it('routes history, inputAcceptance, snapshots, and live changes through native Roost port without IndexedDB', async () => {
    const u1 = {
      id: 'u-1',
      role: 'user',
      timestamp: '2026-12-09T00:00:00.000Z',
      items: [{ type: 'text', text: 'first' }],
    } as SessionEntry;
    const fake = createFakeRoostPort([u1]);
    let isLocal = true;

    const store = await createNativeRemoteSessionStore({
      sessionId: 'sess-1' as SessionId,
      roomId: 'session-sess-1',
      workspaceId: 'ws-1',
      historyBackend: 'roost',
      targetMachineId: 'machine-1' as MachineId,
      isLocalTarget: () => isLocal,
      controlPort: createFakeControlPort(),
      roostPort: fake.port,
    });

    expect(store.historyBackend).toBe('roost');
    expect(store.sessionData.inputAcceptance?.targetMachineId).toBe('machine-1');
    expect(store.getHistorySync?.()).toEqual({ source: 'streams', phase: 'ready' });

    const u2 = {
      id: 'u-2',
      role: 'user',
      timestamp: '2026-12-09T00:00:02.000Z',
      items: [{ type: 'text', text: 'second local' }],
    } as SessionTurn;
    const localReceipt = await store.sessionData.inputAcceptance!.acceptAndDispatch!(u2);
    expect(localReceipt.status).toBe('accepted');
    if (localReceipt.status === 'accepted') {
      expect(localReceipt.localReplica).toBe(true);
      expect(await localReceipt.waitForUploadAck?.(2_000)).toBe(true);
    }
    expect(fake.syncCalls).toEqual([]);

    isLocal = false;
    const u3 = {
      id: 'u-3',
      role: 'user',
      timestamp: '2026-12-09T00:00:03.000Z',
      items: [{ type: 'text', text: 'third remote' }],
    } as SessionTurn;
    const remoteReceipt = await store.sessionData.inputAcceptance!.acceptAndDispatch!(u3);
    expect(remoteReceipt.status).toBe('accepted');
    if (remoteReceipt.status === 'accepted') {
      expect(await remoteReceipt.waitForUploadAck?.(3_000)).toBe(true);
    }
    expect(fake.syncCalls).toEqual([{ pullOnly: false, timeoutMs: 3_000 }]);

    const captured = await store.sessionData.snapshots.capture();
    expect(captured.history.map((item) => item.id)).toEqual(['u-1', 'u-2', 'u-3']);
    expect(await store.sessionData.history.count()).toBe(3);

    await store.history.ready;
    let resolvePush!: () => void;
    const readyAfterPush = new Promise<void>((resolve) => {
      resolvePush = resolve;
    });
    const unsub = store.history.subscribe(() => {
      if (store.history.turnCount === 4) resolvePush();
    });
    fake.pushRemoteTurn({
      id: 'a-3',
      role: 'assistant',
      userTurnId: 'u-3',
      timestamp: '2026-12-09T00:00:04.000Z',
      items: [{ type: 'text', text: 'reply' }],
    } as SessionEntry);
    if (store.history.turnCount === 4) resolvePush();
    await readyAfterPush;
    expect(store.history.turnCount).toBe(4);
    expect(store.history.index(3)?.id).toBe('a-3');
    expect(fake.getOpenObservations()).toBe(1);

    unsub();
    store.dispose();
    expect(fake.getOpenObservations()).toBe(0);
  });

  it('continues retrying non-scope transient transport errors past 12 attempts at 15s cadence and recovers on host return', async () => {
    vi.useFakeTimers();
    const u1 = {
      id: 'u-1',
      role: 'user',
      timestamp: '2026-12-09T00:00:00.000Z',
      items: [{ type: 'text', text: 'initial' }],
    } as SessionEntry;
    const fake = createFakeRoostPort([u1]);
    let observeAttempts = 0;
    const attemptTimes: number[] = [];
    const baseObserve = fake.port.observe;
    const transportErrors = [
      'ENGINE_STARTING',
      'native_roost_closed',
      'native_roost_meta_unpulled',
    ];
    const flakyPort: RendererNativeRoostPort = {
      ...fake.port,
      observe: (listener) => {
        observeAttempts += 1;
        attemptTimes.push(Date.now());
        if (observeAttempts <= 15) {
          const code = transportErrors[(observeAttempts - 1) % transportErrors.length]!;
          return {
            ready: Promise.reject(new Error(code)),
            close: () => {},
          };
        }
        return baseObserve(listener);
      },
    };

    const store = await createNativeRemoteSessionStore({
      sessionId: 'sess-long-outage' as SessionId,
      roomId: 'session-sess-long-outage',
      workspaceId: 'ws-1',
      historyBackend: 'roost',
      targetMachineId: 'machine-1' as MachineId,
      controlPort: createFakeControlPort(),
      roostPort: flakyPort,
    });

    await store.history.ready;
    expect(observeAttempts).toBe(1);

    const expectedDelays = [
      200, 400, 800, 1_600, 3_200, 15_000, 15_000, 15_000, 15_000, 15_000, 15_000, 15_000, 15_000,
      15_000, 15_000,
    ];
    for (let i = 0; i < expectedDelays.length; i += 1) {
      await vi.advanceTimersByTimeAsync(expectedDelays[i]!);
      expect(observeAttempts).toBe(i + 2);
    }

    expect(fake.getOpenObservations()).toBe(1);
    const deltas = attemptTimes.slice(1).map((t, idx) => t - attemptTimes[idx]!);
    expect(deltas.slice(0, 6)).toEqual([200, 400, 800, 1_600, 3_200, 15_000]);
    expect(deltas.slice(5)).toEqual(Array(10).fill(15_000));

    let resolveLive!: () => void;
    const liveArrived = new Promise<void>((resolve) => {
      resolveLive = resolve;
    });
    const unsub = store.history.subscribe(() => {
      if (store.history.turnCount === 2) resolveLive();
    });
    fake.pushRemoteTurn({
      id: 'a-1',
      role: 'assistant',
      userTurnId: 'u-1',
      timestamp: '2026-12-09T00:00:05.000Z',
      items: [{ type: 'text', text: 'recovered after long outage' }],
    } as SessionEntry);
    if (store.history.turnCount === 2) resolveLive();
    await liveArrived;
    expect(store.history.turnCount).toBe(2);

    unsub();
    store.dispose();
    expect(fake.getOpenObservations()).toBe(0);
  });

  it('wakes slow transport retry immediately on online, visibilitychange, and historySync recovery and removes listeners on dispose', async () => {
    vi.useFakeTimers();
    const originalWindow = globalThis.window;
    const originalDocument = globalThis.document;
    const windowListeners = new Map<string, Set<() => void>>();
    const docListeners = new Map<string, Set<() => void>>();
    let visibilityState: 'visible' | 'hidden' = 'hidden';

    Object.defineProperty(globalThis, 'window', {
      value: {
        addEventListener: (event: string, fn: () => void) => {
          let set = windowListeners.get(event);
          if (!set) {
            set = new Set();
            windowListeners.set(event, set);
          }
          set.add(fn);
        },
        removeEventListener: (event: string, fn: () => void) => {
          windowListeners.get(event)?.delete(fn);
        },
      },
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, 'document', {
      value: {
        get visibilityState() {
          return visibilityState;
        },
        addEventListener: (event: string, fn: () => void) => {
          let set = docListeners.get(event);
          if (!set) {
            set = new Set();
            docListeners.set(event, set);
          }
          set.add(fn);
        },
        removeEventListener: (event: string, fn: () => void) => {
          docListeners.get(event)?.delete(fn);
        },
      },
      configurable: true,
      writable: true,
    });

    try {
      const fake = createFakeRoostPort([]);
      let observeAttempts = 0;
      let shouldFail = true;
      let currentSyncState: RoostHistorySyncState = { source: 'streams', phase: 'retrying' };
      let triggerInvalidated: (() => void) | undefined;
      const baseObserve = fake.port.observe;
      const port: RendererNativeRoostPort = {
        ...fake.port,
        syncState: async () => currentSyncState,
        observe: (listener, onInvalidated) => {
          observeAttempts += 1;
          if (shouldFail) {
            return {
              ready: Promise.reject(new Error('ENGINE_STARTING')),
              close: () => {},
            };
          }
          const inner = baseObserve(listener);
          triggerInvalidated = () => {
            inner.close();
            onInvalidated?.();
          };
          return inner;
        },
      };

      const store = await createNativeRemoteSessionStore({
        sessionId: 'sess-wake' as SessionId,
        roomId: 'session-sess-wake',
        workspaceId: 'ws-1',
        historyBackend: 'roost',
        targetMachineId: 'machine-1' as MachineId,
        controlPort: createFakeControlPort(),
        roostPort: port,
      });

      await store.history.ready;
      expect(windowListeners.get('online')?.size).toBe(1);
      expect(docListeners.get('visibilitychange')?.size).toBe(1);

      await vi.advanceTimersByTimeAsync(200 + 400 + 800 + 1_600 + 3_200);
      expect(observeAttempts).toBe(6);

      visibilityState = 'hidden';
      for (const fn of [...(docListeners.get('visibilitychange') ?? [])]) fn();
      expect(observeAttempts).toBe(6);

      shouldFail = false;
      for (const fn of [...(windowListeners.get('online') ?? [])]) fn();
      await Promise.resolve();
      await Promise.resolve();
      expect(observeAttempts).toBe(7);
      expect(fake.getOpenObservations()).toBe(1);

      shouldFail = true;
      triggerInvalidated?.();
      await vi.advanceTimersByTimeAsync(200);
      expect(observeAttempts).toBe(8);

      shouldFail = false;
      visibilityState = 'visible';
      for (const fn of [...(docListeners.get('visibilitychange') ?? [])]) fn();
      await Promise.resolve();
      await Promise.resolve();
      expect(observeAttempts).toBe(9);
      expect(fake.getOpenObservations()).toBe(1);

      shouldFail = true;
      currentSyncState = { source: 'streams', phase: 'retrying' };
      triggerInvalidated?.();
      await vi.advanceTimersByTimeAsync(200);
      expect(observeAttempts).toBe(10);

      shouldFail = false;
      currentSyncState = { source: 'streams', phase: 'ready' };
      const unsubSync = store.subscribeHistorySync!(() => {});
      await Promise.resolve();
      await Promise.resolve();
      expect(observeAttempts).toBe(11);
      expect(fake.getOpenObservations()).toBe(1);

      unsubSync();
      store.dispose();
      expect(windowListeners.get('online')?.size).toBe(0);
      expect(docListeners.get('visibilitychange')?.size).toBe(0);
    } finally {
      Object.defineProperty(globalThis, 'window', {
        value: originalWindow,
        configurable: true,
        writable: true,
      });
      Object.defineProperty(globalThis, 'document', {
        value: originalDocument,
        configurable: true,
        writable: true,
      });
    }
  });

  it('retries transient scope loss up to 12 times then latches refused and stops', async () => {
    vi.useFakeTimers();
    const fake = createFakeRoostPort([]);
    let observeAttempts = 0;
    const scopeErrors = [
      'native_meta_scope_denied',
      'native_access_lost',
      'native_meta_view_denied',
    ];
    const scopePort: RendererNativeRoostPort = {
      ...fake.port,
      observe: () => {
        observeAttempts += 1;
        const code = scopeErrors[(observeAttempts - 1) % scopeErrors.length]!;
        return {
          ready: Promise.reject(new Error(code)),
          close: () => {},
        };
      },
    };

    const store = await createNativeRemoteSessionStore({
      sessionId: 'sess-scope-exhaust' as SessionId,
      roomId: 'session-sess-scope-exhaust',
      workspaceId: 'ws-1',
      historyBackend: 'roost',
      targetMachineId: 'machine-remote' as MachineId,
      controlPort: createFakeControlPort(),
      roostPort: scopePort,
    });

    await store.history.ready;
    expect(observeAttempts).toBe(1);
    expect(store.getHistorySync?.()).toEqual({ source: 'streams', phase: 'retrying' });

    await vi.advanceTimersByTimeAsync(41_200);
    expect(observeAttempts).toBe(13);
    expect(store.getHistorySync?.()).toEqual({
      source: 'streams',
      phase: 'refused',
      httpStatus: 403,
      writeBlocked: true,
    });

    await vi.advanceTimersByTimeAsync(120_000);
    expect(observeAttempts).toBe(13);
    store.dispose();
  });

  it('halts polling and retries on terminal e2ee_upgrade_required and native_roost_session_mismatch', async () => {
    vi.useFakeTimers();
    const fake = createFakeRoostPort([]);
    let upgradeObserveAttempts = 0;
    let upgradeSyncReads = 0;
    const upgradePort: RendererNativeRoostPort = {
      ...fake.port,
      syncState: async () => {
        upgradeSyncReads += 1;
        return { source: 'streams', phase: 'retrying' };
      },
      observe: () => {
        upgradeObserveAttempts += 1;
        return {
          ready: Promise.reject(new Error('e2ee_upgrade_required')),
          close: () => {},
        };
      },
    };

    const haltedStore = await createNativeRemoteSessionStore({
      sessionId: 'sess-halted' as SessionId,
      roomId: 'session-sess-halted',
      workspaceId: 'ws-1',
      historyBackend: 'roost',
      targetMachineId: 'machine-remote' as MachineId,
      controlPort: createFakeControlPort(),
      roostPort: upgradePort,
    });

    await haltedStore.history.ready;
    const readsAfterHalt = upgradeSyncReads;
    const unsubSync = haltedStore.subscribeHistorySync!(() => {});
    await vi.advanceTimersByTimeAsync(60_000);
    expect(upgradeObserveAttempts).toBe(1);
    expect(upgradeSyncReads).toBe(readsAfterHalt);
    expect(haltedStore.getHistorySync?.()).toEqual({
      source: 'streams',
      phase: 'refused',
      httpStatus: 403,
      writeBlocked: true,
    });
    unsubSync();
    haltedStore.dispose();

    let mismatchAttempts = 0;
    const mismatchPort: RendererNativeRoostPort = {
      ...fake.port,
      observe: () => {
        mismatchAttempts += 1;
        return {
          ready: Promise.reject(new Error('native_roost_session_mismatch')),
          close: () => {},
        };
      },
    };
    const mismatchStore = await createNativeRemoteSessionStore({
      sessionId: 'sess-mismatch' as SessionId,
      roomId: 'session-sess-mismatch',
      workspaceId: 'ws-1',
      historyBackend: 'roost',
      targetMachineId: 'machine-remote' as MachineId,
      controlPort: createFakeControlPort(),
      roostPort: mismatchPort,
    });
    await mismatchStore.history.ready;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(mismatchAttempts).toBe(1);
    mismatchStore.dispose();
  });

  it('sets upgradeHalted on e2ee_upgrade_required during waitForUploadAck and honors AbortSignal while syncState is pending', async () => {
    vi.useFakeTimers();
    const fake = createFakeRoostPort([]);
    let syncStateCalls = 0;
    let rejectPendingSyncState!: (error: unknown) => void;
    let pendingSyncStateMode = false;
    let throwUpgradeOnSyncState = false;
    const port: RendererNativeRoostPort = {
      ...fake.port,
      sync: async () => false,
      syncState: () => {
        syncStateCalls += 1;
        if (pendingSyncStateMode) {
          return new Promise<RoostHistorySyncState>((_, reject) => {
            rejectPendingSyncState = reject;
          });
        }
        if (throwUpgradeOnSyncState) {
          return Promise.reject(new Error('e2ee_upgrade_required'));
        }
        return Promise.resolve({ source: 'streams', phase: 'ready' });
      },
    };

    const store = await createNativeRemoteSessionStore({
      sessionId: 'sess-ack-abort' as SessionId,
      roomId: 'session-sess-ack-abort',
      workspaceId: 'ws-1',
      historyBackend: 'roost',
      targetMachineId: 'machine-remote' as MachineId,
      isLocalTarget: () => false,
      controlPort: createFakeControlPort(),
      roostPort: port,
    });
    await vi.advanceTimersByTimeAsync(50);
    await store.history.ready;

    const receipt = await store.sessionData.inputAcceptance!.acceptAndDispatch!({
      id: 'u-1',
      role: 'user',
      timestamp: '2026-12-09T00:00:00.000Z',
      items: [{ type: 'text', text: 'abort during syncState' }],
    } as SessionTurn);
    expect(receipt.status).toBe('accepted');

    let markSyncStateEntered!: () => void;
    const syncStateEntered = new Promise<void>((resolve) => {
      markSyncStateEntered = resolve;
    });
    port.syncState = () => {
      syncStateCalls += 1;
      if (pendingSyncStateMode) {
        markSyncStateEntered();
        return new Promise<RoostHistorySyncState>((_, reject) => {
          rejectPendingSyncState = reject;
        });
      }
      if (throwUpgradeOnSyncState) {
        return Promise.reject(new Error('e2ee_upgrade_required'));
      }
      return Promise.resolve({ source: 'streams', phase: 'ready' });
    };

    pendingSyncStateMode = true;
    const abortController = new AbortController();
    const waitPromise =
      receipt.status === 'accepted'
        ? receipt.waitForUploadAck?.(5_000, abortController.signal)
        : Promise.resolve(false);
    await syncStateEntered;
    abortController.abort();
    await expect(waitPromise).resolves.toBe(false);
    rejectPendingSyncState(new Error('late failure after abort'));
    await vi.advanceTimersByTimeAsync(0);

    pendingSyncStateMode = false;
    throwUpgradeOnSyncState = true;
    if (receipt.status === 'accepted') {
      await expect(receipt.waitForUploadAck?.(1_000)).rejects.toMatchObject({
        name: 'RoostCloudHistoryRequestError',
        status: 403,
        retryable: false,
      });
    }
    expect(store.getHistorySync?.()).toEqual({
      source: 'streams',
      phase: 'refused',
      httpStatus: 403,
      writeBlocked: true,
    });

    const readsAfterUpgradeHalt = syncStateCalls;
    const unsubSync = store.subscribeHistorySync!(() => {});
    await vi.advanceTimersByTimeAsync(60_000);
    expect(syncStateCalls).toBe(readsAfterUpgradeHalt);
    unsubSync();
    store.dispose();
  });

  it('emits structure resync to existing observers when a second observer joins during invalidation backoff', async () => {
    vi.useFakeTimers();
    const fake = createFakeRoostPort([]);
    let triggerInvalidated: (() => void) | undefined;
    let resolveSecondObserve!: () => void;
    let attempts = 0;
    const baseObserve = fake.port.observe;
    const port: RendererNativeRoostPort = {
      ...fake.port,
      observe: (listener, onInvalidated) => {
        attempts += 1;
        if (attempts === 1) {
          const inner = baseObserve(listener);
          triggerInvalidated = () => {
            inner.close();
            onInvalidated?.();
          };
          return inner;
        }
        const inner = baseObserve(listener);
        return {
          ready: new Promise<void>((resolve) => {
            resolveSecondObserve = resolve;
          }),
          close: inner.close,
        };
      },
    };

    const store = await createNativeRemoteSessionStore({
      sessionId: 'sess-second-observer' as SessionId,
      roomId: 'session-sess-second-observer',
      workspaceId: 'ws-1',
      historyBackend: 'roost',
      targetMachineId: 'machine-remote' as MachineId,
      controlPort: createFakeControlPort(),
      roostPort: port,
    });
    await vi.advanceTimersByTimeAsync(50);
    await store.history.ready;

    const firstChanges: SessionDataChange[] = [];
    const sub1 = store.sessionData.history.observe((change) => firstChanges.push(change));
    await sub1.initial;
    firstChanges.length = 0;

    triggerInvalidated?.();
    await vi.advanceTimersByTimeAsync(50);
    expect(attempts).toBe(1);

    const secondChanges: SessionDataChange[] = [];
    const sub2 = store.sessionData.history.observe((change) => secondChanges.push(change));
    expect(attempts).toBe(2);

    resolveSecondObserve();
    await sub2.initial;
    expect(firstChanges).toContainEqual({ kind: 'structure' });
    expect(secondChanges).toContainEqual({ kind: 'structure' });

    sub1.unsubscribe();
    sub2.unsubscribe();
    store.dispose();
  });

  it('issues zero readPage calls when dispose() or unsubscribe() runs while roostObserve is in flight', async () => {
    const fake = createFakeRoostPort([]);
    let readPageCalls = 0;
    let rejectReady!: (error: unknown) => void;
    const port: RendererNativeRoostPort = {
      ...fake.port,
      readPage: async (input) => {
        readPageCalls += 1;
        return fake.port.readPage(input);
      },
      observe: () => {
        let settled = false;
        const ready = new Promise<void>((_, reject) => {
          rejectReady = (error) => {
            if (settled) return;
            settled = true;
            reject(error);
          };
        });
        return {
          ready,
          close: () => {
            void ready.catch(() => {});
            rejectReady(new Error('native_roost_observation_closed'));
          },
        };
      },
    };

    const store = await createNativeRemoteSessionStore({
      sessionId: 'sess-dispose-inflight' as SessionId,
      roomId: 'session-sess-dispose-inflight',
      workspaceId: 'ws-1',
      historyBackend: 'roost',
      targetMachineId: 'machine-remote' as MachineId,
      controlPort: createFakeControlPort(),
      roostPort: port,
    });

    const sub = store.sessionData.history.observe(() => {});
    sub.unsubscribe();
    store.dispose();
    await expect(sub.initialPage).rejects.toThrow();
    await Promise.resolve();
    await Promise.resolve();
    expect(readPageCalls).toBe(0);
  });

  it('issues zero readPage IPCs through createRendererNativeRoostPort when store disposes while roostObserve is in flight', async () => {
    const originalWindow = globalThis.window;
    const bridge = createFakeIpcBridge();
    let resolveObserve!: () => void;
    bridge.setInvoke((channel) => {
      if (channel === 'nativeWorkspaceMeta.roostObserve') {
        return new Promise<void>((resolve) => {
          resolveObserve = resolve;
        });
      }
      if (channel === 'nativeWorkspaceMeta.roostSyncState') {
        return Promise.resolve({ source: 'streams', phase: 'ready' });
      }
      return Promise.resolve(undefined);
    });
    Object.defineProperty(globalThis, 'window', {
      value: { ipc: bridge.ipc },
      configurable: true,
      writable: true,
    });
    try {
      const port = createRendererNativeRoostPort('ws-1', 'sess-e2e-dispose' as SessionId);
      const store = await createNativeRemoteSessionStore({
        sessionId: 'sess-e2e-dispose' as SessionId,
        roomId: 'session-sess-e2e-dispose',
        workspaceId: 'ws-1',
        historyBackend: 'roost',
        targetMachineId: 'machine-remote' as MachineId,
        controlPort: createFakeControlPort(),
        roostPort: port,
      });

      store.dispose();
      resolveObserve();
      await Promise.resolve();
      await Promise.resolve();

      expect(
        bridge.invokeCalls.filter((call) => call.channel === 'nativeWorkspaceMeta.roostReadPage')
      ).toEqual([]);
      expect(
        bridge.invokeCalls.filter((call) => call.channel === 'nativeWorkspaceMeta.release').length
      ).toBeGreaterThanOrEqual(1);
    } finally {
      Object.defineProperty(globalThis, 'window', {
        value: originalWindow,
        configurable: true,
        writable: true,
      });
    }
  });

  it('skips readPage for an unsubscribed observer while still delivering initialPage to an active sibling observer', async () => {
    const fake = createFakeRoostPort([
      {
        id: 'u-1',
        role: 'user',
        timestamp: '2026-12-09T00:00:00.000Z',
        items: [{ type: 'text', text: 'hello' }],
      } as SessionEntry,
    ]);
    let resolveObserve!: () => void;
    let readPageCalls = 0;
    const port: RendererNativeRoostPort = {
      ...fake.port,
      readPage: async (input) => {
        readPageCalls += 1;
        return fake.port.readPage(input);
      },
      observe: () => ({
        ready: new Promise<void>((resolve) => {
          resolveObserve = resolve;
        }),
        close: () => {},
      }),
    };

    const store = await createNativeRemoteSessionStore({
      sessionId: 'sess-sibling-unsub' as SessionId,
      roomId: 'session-sess-sibling-unsub',
      workspaceId: 'ws-1',
      historyBackend: 'roost',
      targetMachineId: 'machine-remote' as MachineId,
      controlPort: createFakeControlPort(),
      roostPort: port,
    });

    const sub1 = store.sessionData.history.observe(() => {});
    const sub2 = store.sessionData.history.observe(() => {});
    sub2.unsubscribe();
    resolveObserve();

    const page1 = await sub1.initialPage;
    expect(page1?.rows).toHaveLength(1);
    await expect(sub2.initialPage).rejects.toThrow('Observation closed');
    expect(readPageCalls).toBe(2);

    sub1.unsubscribe();
    store.dispose();
  });

  it('reopens invalidated observation on acceptAndDispatch and emits structure resync to active observers', async () => {
    vi.useFakeTimers();
    const fake = createFakeRoostPort([]);
    let triggerInvalidated: (() => void) | undefined;
    let attempts = 0;
    const baseObserve = fake.port.observe;
    const port: RendererNativeRoostPort = {
      ...fake.port,
      observe: (listener, onInvalidated) => {
        attempts += 1;
        const inner = baseObserve(listener);
        triggerInvalidated = () => {
          inner.close();
          onInvalidated?.();
        };
        return inner;
      },
    };

    const store = await createNativeRemoteSessionStore({
      sessionId: 'sess-accept-reopen' as SessionId,
      roomId: 'session-sess-accept-reopen',
      workspaceId: 'ws-1',
      historyBackend: 'roost',
      targetMachineId: 'machine-remote' as MachineId,
      controlPort: createFakeControlPort(),
      roostPort: port,
    });
    await vi.advanceTimersByTimeAsync(50);
    await store.history.ready;

    const seen: SessionDataChange[] = [];
    const sub = store.sessionData.history.observe((change) => seen.push(change));
    await sub.initial;
    seen.length = 0;

    triggerInvalidated?.();
    await store.sessionData.inputAcceptance!.acceptAndDispatch!({
      id: 'u-reopen',
      role: 'user',
      timestamp: '2026-12-09T00:00:01.000Z',
      items: [{ type: 'text', text: 'reopen via send' }],
    } as SessionTurn);
    await vi.advanceTimersByTimeAsync(0);
    expect(attempts).toBe(2);
    expect(seen).toContainEqual({ kind: 'structure' });

    sub.unsubscribe();
    store.dispose();
  });

  it('throws RoostCloudHistoryRequestError on cloud upload refusal while returning false on benign timeout', async () => {
    const fake = createFakeRoostPort([]);
    let currentSyncState: RoostHistorySyncState = {
      source: 'streams',
      phase: 'refused',
      httpStatus: 403,
      writeBlocked: true,
    };
    const refusingPort: RendererNativeRoostPort = {
      ...fake.port,
      sync: async () => false,
      syncState: async () => currentSyncState,
    };

    const store = await createNativeRemoteSessionStore({
      sessionId: 'sess-refusal' as SessionId,
      roomId: 'session-sess-refusal',
      workspaceId: 'ws-1',
      historyBackend: 'roost',
      targetMachineId: 'machine-remote' as MachineId,
      isLocalTarget: () => false,
      controlPort: createFakeControlPort(),
      roostPort: refusingPort,
    });

    const receipt = await store.sessionData.inputAcceptance!.acceptAndDispatch!({
      id: 'u-refused',
      role: 'user',
      timestamp: '2026-12-09T00:00:00.000Z',
      items: [{ type: 'text', text: 'will be refused' }],
    } as SessionTurn);
    expect(receipt.status).toBe('accepted');
    if (receipt.status === 'accepted') {
      await expect(receipt.waitForUploadAck?.(1_000)).rejects.toBeInstanceOf(
        RoostCloudHistoryRequestError
      );
    }

    currentSyncState = { source: 'streams', phase: 'retrying' };
    if (receipt.status === 'accepted') {
      await expect(receipt.waitForUploadAck?.(1_000)).resolves.toBe(false);
    }
    expect(store.getHistorySync?.()).toEqual({ source: 'streams', phase: 'retrying' });
    store.dispose();
  });

  it('refreshes idle historySync from syncing to ready and stops polling once ready', async () => {
    vi.useFakeTimers();
    const fake = createFakeRoostPort([]);
    let syncStateReads = 0;
    let currentSyncState: RoostHistorySyncState = { source: 'streams', phase: 'syncing' };
    const warmingPort: RendererNativeRoostPort = {
      ...fake.port,
      syncState: async () => {
        syncStateReads += 1;
        return currentSyncState;
      },
    };

    const store = await createNativeRemoteSessionStore({
      sessionId: 'sess-sync-refresh' as SessionId,
      roomId: 'session-sess-sync-refresh',
      workspaceId: 'ws-1',
      historyBackend: 'roost',
      targetMachineId: 'machine-remote' as MachineId,
      controlPort: createFakeControlPort(),
      roostPort: warmingPort,
    });

    await vi.advanceTimersByTimeAsync(50);
    await store.history.ready;
    const syncNotifications = vi.fn();
    const unsubSync = store.subscribeHistorySync!(syncNotifications);
    expect(store.getHistorySync?.()).toEqual({ source: 'streams', phase: 'syncing' });

    currentSyncState = { source: 'streams', phase: 'ready' };
    await vi.advanceTimersByTimeAsync(1_000);
    expect(store.getHistorySync?.()).toEqual({ source: 'streams', phase: 'ready' });
    expect(syncNotifications).toHaveBeenCalled();

    const readsAtReady = syncStateReads;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(syncStateReads).toBe(readsAtReady);

    unsubSync();
    store.dispose();
  });

  it('honors AbortSignal in waitUntilSynced while roost.sync is pending', async () => {
    const fake = createFakeRoostPort([]);
    let resolveSync!: (acked: boolean) => void;
    let markSyncStarted!: () => void;
    const syncStarted = new Promise<void>((resolve) => {
      markSyncStarted = resolve;
    });
    const stalledPort: RendererNativeRoostPort = {
      ...fake.port,
      sync: () => {
        markSyncStarted();
        return new Promise<boolean>((resolve) => {
          resolveSync = resolve;
        });
      },
    };

    const store = await createNativeRemoteSessionStore({
      sessionId: 'sess-abort-sync' as SessionId,
      roomId: 'session-sess-abort-sync',
      workspaceId: 'ws-1',
      historyBackend: 'roost',
      targetMachineId: 'machine-remote' as MachineId,
      controlPort: createFakeControlPort(),
      roostPort: stalledPort,
    });

    const controller = new AbortController();
    const waiting = store.waitUntilSynced(controller.signal);
    await syncStarted;
    controller.abort();
    await expect(waiting).resolves.toBeUndefined();

    resolveSync(true);
    store.dispose();
  });

  it('does not leak inFlightSyncRefreshes and preserves trailing refresh on streaming bursts', async () => {
    vi.useFakeTimers();
    const fake = createFakeRoostPort([]);
    const resolvers: Array<(state: RoostHistorySyncState) => void> = [];
    let syncStateCalls = 0;
    const streamingListeners = new Set<(change: SessionDataChange) => void>();
    const port: RendererNativeRoostPort = {
      ...fake.port,
      sync: async () => false,
      syncState: () => {
        syncStateCalls += 1;
        return new Promise<RoostHistorySyncState>((resolve) => {
          resolvers.push(resolve);
        });
      },
      observe: (listener) => {
        streamingListeners.add(listener);
        return {
          ready: Promise.resolve(),
          close: () => {
            streamingListeners.delete(listener);
          },
        };
      },
    };

    const store = await createNativeRemoteSessionStore({
      sessionId: 'sess-inflight' as SessionId,
      roomId: 'session-sess-inflight',
      workspaceId: 'ws-1',
      historyBackend: 'roost',
      targetMachineId: 'machine-remote' as MachineId,
      isLocalTarget: () => false,
      controlPort: createFakeControlPort(),
      roostPort: port,
    });

    await vi.advanceTimersByTimeAsync(50);
    while (resolvers.length > 0) resolvers.shift()!({ source: 'streams', phase: 'ready' });
    await store.history.ready;

    const receipt = await store.sessionData.inputAcceptance!.acceptAndDispatch!({
      id: 'u-1',
      role: 'user',
      timestamp: '2026-12-09T00:00:00.000Z',
      items: [{ type: 'text', text: 'hello' }],
    } as SessionTurn);
    expect(receipt.status).toBe('accepted');
    const acceptRefreshResolve = resolvers.shift()!;
    const waitPromise = receipt.status === 'accepted' ? receipt.waitForUploadAck?.(500) : null;
    await vi.advanceTimersByTimeAsync(0);
    const waitRefreshResolve = resolvers.shift()!;
    waitRefreshResolve({ source: 'streams', phase: 'ready' });
    await waitPromise;
    acceptRefreshResolve({ source: 'streams', phase: 'ready' });
    await vi.advanceTimersByTimeAsync(0);

    const callsBeforeBurst = syncStateCalls;
    await vi.advanceTimersByTimeAsync(1_100);
    for (let i = 0; i < 5; i += 1) {
      for (const listener of streamingListeners) {
        listener({ kind: 'changed', ids: ['a-1'] });
      }
      await vi.advanceTimersByTimeAsync(10);
    }
    expect(syncStateCalls).toBe(callsBeforeBurst + 1);
    resolvers.shift()!({ source: 'streams', phase: 'ready' });
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(syncStateCalls).toBe(callsBeforeBurst + 2);
    while (resolvers.length > 0) resolvers.shift()!({ source: 'streams', phase: 'ready' });
    store.dispose();
  });

  it('skips cloud roost.sync during waitUntilSynced when target is local', async () => {
    const fake = createFakeRoostPort([]);
    const store = await createNativeRemoteSessionStore({
      sessionId: 'sess-local-sync' as SessionId,
      roomId: 'session-sess-local-sync',
      workspaceId: 'ws-1',
      historyBackend: 'roost',
      targetMachineId: 'machine-local' as MachineId,
      isLocalTarget: () => true,
      controlPort: createFakeControlPort(),
      roostPort: fake.port,
    });

    await store.history.ready;
    await store.waitUntilSynced();
    expect(fake.syncCalls).toEqual([]);
    store.dispose();
  });

  it('halts refreshHistorySync and subscribeHistorySync permanently on terminal session mismatch, read denial, and E2EE revocation', async () => {
    vi.useFakeTimers();
    const cases: Array<{
      readonly id: string;
      readonly initialPhase: 'retrying' | 'syncing';
      readonly terminalError: string;
      readonly expectRefused: boolean;
    }> = [
      {
        id: 'sess-term-mismatch',
        initialPhase: 'retrying',
        terminalError: 'native_roost_session_mismatch',
        expectRefused: false,
      },
      {
        id: 'sess-term-removed',
        initialPhase: 'retrying',
        terminalError: 'e2ee_member_removed',
        expectRefused: true,
      },
      {
        id: 'sess-term-denied',
        initialPhase: 'syncing',
        terminalError: 'native_doc_read_denied',
        expectRefused: true,
      },
    ];

    for (const testCase of cases) {
      const fake = createFakeRoostPort([]);
      let syncStateCalls = 0;
      let failTerminal = false;
      const port: RendererNativeRoostPort = {
        ...fake.port,
        syncState: async () => {
          syncStateCalls += 1;
          if (failTerminal) throw new Error(testCase.terminalError);
          return { source: 'streams', phase: testCase.initialPhase };
        },
      };

      const store = await createNativeRemoteSessionStore({
        sessionId: testCase.id as SessionId,
        roomId: `session-${testCase.id}`,
        workspaceId: 'ws-1',
        historyBackend: 'roost',
        targetMachineId: 'machine-remote' as MachineId,
        controlPort: createFakeControlPort(),
        roostPort: port,
      });

      await vi.advanceTimersByTimeAsync(50);
      await store.history.ready;
      expect(store.getHistorySync?.()?.phase).toBe(testCase.initialPhase);

      failTerminal = true;
      await vi.advanceTimersByTimeAsync(1_000);
      const callsAfterTerminal = syncStateCalls;

      if (testCase.expectRefused) {
        expect(store.getHistorySync?.()).toEqual({
          source: 'streams',
          phase: 'refused',
          httpStatus: 403,
          writeBlocked: true,
        });
      } else {
        expect(store.getHistorySync?.()?.phase).toBe(testCase.initialPhase);
      }

      const unsubSync = store.subscribeHistorySync!(() => {});
      await vi.advanceTimersByTimeAsync(60_000);
      expect(syncStateCalls).toBe(callsAfterTerminal);
      expect(fake.getOpenObservations()).toBe(0);

      unsubSync();
      store.dispose();
    }

    // Transient cloud_visibility_unavailable must keep retrying and recover once visibility returns.
    {
      const visFake = createFakeRoostPort([]);
      let observeCalls = 0;
      let visUnavailable = true;
      const visPort: RendererNativeRoostPort = {
        ...visFake.port,
        observe: (onChange, onInvalidated) => {
          observeCalls += 1;
          if (visUnavailable) {
            return {
              ready: Promise.reject(new Error('cloud_visibility_unavailable')),
              close: () => {},
            };
          }
          return visFake.port.observe(onChange, onInvalidated);
        },
      };
      const visStore = await createNativeRemoteSessionStore({
        sessionId: 'sess-vis-unavailable-retries' as SessionId,
        roomId: 'session-sess-vis-unavailable-retries',
        workspaceId: 'ws-1',
        historyBackend: 'roost',
        targetMachineId: 'machine-remote' as MachineId,
        controlPort: createFakeControlPort(),
        roostPort: visPort,
      });
      const unsubVis = visStore.history.subscribe(() => {});
      await vi.advanceTimersByTimeAsync(50);
      expect(observeCalls).toBe(1);
      expect(visStore.getHistorySync?.()?.phase).not.toBe('refused');

      visUnavailable = false;
      await vi.advanceTimersByTimeAsync(500);
      expect(observeCalls).toBeGreaterThanOrEqual(2);
      expect(visFake.getOpenObservations()).toBe(1);
      expect(visStore.getHistorySync?.()?.phase).toBe('ready');

      unsubVis();
      visStore.dispose();
    }

    const fake = createFakeRoostPort([]);
    let observeMismatchSyncCalls = 0;
    const mismatchAfterRetryingPort: RendererNativeRoostPort = {
      ...fake.port,
      syncState: async () => {
        observeMismatchSyncCalls += 1;
        return { source: 'streams', phase: 'retrying' };
      },
      observe: () => ({
        ready: Promise.reject(new Error('native_roost_session_mismatch')),
        close: () => {},
      }),
    };
    const observeMismatchStore = await createNativeRemoteSessionStore({
      sessionId: 'sess-observe-mismatch-no-poll' as SessionId,
      roomId: 'session-sess-observe-mismatch-no-poll',
      workspaceId: 'ws-1',
      historyBackend: 'roost',
      targetMachineId: 'machine-remote' as MachineId,
      controlPort: createFakeControlPort(),
      roostPort: mismatchAfterRetryingPort,
    });
    await vi.advanceTimersByTimeAsync(50);
    await observeMismatchStore.history.ready;
    const callsAfterObserveMismatch = observeMismatchSyncCalls;
    const unsubObserveMismatch = observeMismatchStore.subscribeHistorySync!(() => {});
    await vi.advanceTimersByTimeAsync(60_000);
    expect(observeMismatchSyncCalls).toBe(callsAfterObserveMismatch);
    unsubObserveMismatch();
    observeMismatchStore.dispose();
  });

  it('latches refused and throws 403 in waitForUploadAck on e2ee_member_removed and e2ee_device_revoked', async () => {
    vi.useFakeTimers();
    for (const code of ['e2ee_member_removed', 'e2ee_device_revoked'] as const) {
      const fake = createFakeRoostPort([]);
      let syncStateCalls = 0;
      let revoked = false;
      const port: RendererNativeRoostPort = {
        ...fake.port,
        sync: async () => {
          if (revoked) throw new Error(code);
          return false;
        },
        syncState: async () => {
          syncStateCalls += 1;
          if (revoked) throw new Error(code);
          return { source: 'streams', phase: 'ready' };
        },
      };

      const store = await createNativeRemoteSessionStore({
        sessionId: `sess-${code}` as SessionId,
        roomId: `session-sess-${code}`,
        workspaceId: 'ws-1',
        historyBackend: 'roost',
        targetMachineId: 'machine-remote' as MachineId,
        isLocalTarget: () => false,
        controlPort: createFakeControlPort(),
        roostPort: port,
      });
      await vi.advanceTimersByTimeAsync(50);
      await store.history.ready;

      const receipt = await store.sessionData.inputAcceptance!.acceptAndDispatch!({
        id: `u-${code}`,
        role: 'user',
        timestamp: '2026-12-09T00:00:00.000Z',
        items: [{ type: 'text', text: code }],
      } as SessionTurn);
      expect(receipt.status).toBe('accepted');

      revoked = true;
      if (receipt.status === 'accepted') {
        await expect(receipt.waitForUploadAck?.(1_000)).rejects.toMatchObject({
          name: 'RoostCloudHistoryRequestError',
          status: 403,
          retryable: false,
        });
      }
      expect(store.getHistorySync?.()).toEqual({
        source: 'streams',
        phase: 'refused',
        httpStatus: 403,
        writeBlocked: true,
      });

      const callsAfterRevoke = syncStateCalls;
      const unsubSync = store.subscribeHistorySync!(() => {});
      await vi.advanceTimersByTimeAsync(60_000);
      expect(syncStateCalls).toBe(callsAfterRevoke);

      unsubSync();
      store.dispose();
    }
  });

  it('returns consistent rejected initial and initialPage when reader.observe is called after dispose', async () => {
    const fake = createFakeRoostPort([]);
    const store = await createNativeRemoteSessionStore({
      sessionId: 'sess-disposed-observe' as SessionId,
      roomId: 'session-sess-disposed-observe',
      workspaceId: 'ws-1',
      historyBackend: 'roost',
      targetMachineId: 'machine-remote' as MachineId,
      controlPort: createFakeControlPort(),
      roostPort: fake.port,
    });
    await store.history.ready;
    store.dispose();

    const sub = store.sessionData.history.observe(() => {});
    expect(sub.initialPage).toBeDefined();
    await expect(sub.initial).rejects.toThrow('Native Roost session store is disposed');
    await expect(sub.initialPage).rejects.toThrow('Native Roost session store is disposed');
    sub.unsubscribe();
  });
});

describe('createManagedStoreCache idleCap', () => {
  it('evicts oldest idle entries above idleCap 24 while never evicting active entries', async () => {
    const disposed: string[] = [];
    const cache = createManagedStoreCache({
      releaseDelayMs: 60_000,
      idleCap: 24,
      create: async (key: string) => ({
        dispose() {
          disposed.push(key);
        },
      }),
    });

    await cache.acquire('active-1');
    await cache.acquire('active-2');
    for (let i = 1; i <= 25; i += 1) {
      await cache.acquire(`s-${i}`);
    }
    for (let i = 1; i <= 24; i += 1) {
      cache.releaseRef(`s-${i}`);
    }
    expect(disposed).toEqual([]);

    await cache.acquire('s-1');
    cache.releaseRef('s-1');
    cache.releaseRef('s-25');
    await Promise.resolve();
    await Promise.resolve();

    expect(disposed).toEqual(['s-2']);
    expect(cache.peek('active-1')).toBeDefined();
    expect(cache.peek('active-2')).toBeDefined();
    expect(cache.peek('s-1')).toBeDefined();
    expect(cache.peek('s-25')).toBeDefined();
    expect(cache.peek('s-2')).toBeUndefined();
    await cache.disposeAll();
  });
});

describe('awaitNativeSessionReaderMetadata', () => {
  it('resolves immediately as legacy Loro for existing initial-snapshot rows without machineId', async () => {
    const unsub = vi.fn();
    const repo = {
      observeDocs: vi.fn(() => ({
        snapshot: [{ docId: 'session-legacy-1', deleted: false, meta: {} }],
        unsubscribe: unsub,
      })),
    };
    const abort = new AbortController();
    const meta = await awaitNativeSessionReaderMetadata(
      repo as never,
      'session-legacy-1',
      abort.signal
    );
    expect(meta).toEqual({});
    expect(unsub).toHaveBeenCalledOnce();
  });

  it('waits for machineId on Roost rows and does not misclassify cold Roost sessions on bare existence', async () => {
    let listener:
      | ((event: {
          kind: 'doc-metadata' | 'doc-existence-changed';
          docId: string;
          patch?: Record<string, unknown>;
          to?: 'active' | 'deleted' | 'missing';
        }) => void)
      | undefined;
    const unsub = vi.fn();
    const repo = {
      observeDocs: vi.fn((cb) => {
        listener = cb;
        return { snapshot: [], unsubscribe: unsub };
      }),
    };
    const abort = new AbortController();
    let resolved: unknown;
    const pending = awaitNativeSessionReaderMetadata(
      repo as never,
      'session-cold-roost',
      abort.signal
    ).then((value) => {
      resolved = value;
      return value;
    });

    listener?.({ kind: 'doc-existence-changed', docId: 'session-cold-roost', to: 'active' });
    await Promise.resolve();
    expect(resolved).toBeUndefined();

    listener?.({
      kind: 'doc-metadata',
      docId: 'session-cold-roost',
      patch: { historyBackend: 'roost' },
    });
    await Promise.resolve();
    expect(resolved).toBeUndefined();

    listener?.({
      kind: 'doc-metadata',
      docId: 'session-cold-roost',
      patch: { machineId: 'machine-1' },
    });
    expect(await pending).toEqual({ historyBackend: 'roost', machineId: 'machine-1' });
    expect(unsub).toHaveBeenCalledOnce();
  });

  it('rejects when session is deleted or signal is aborted', async () => {
    const deletedRepo = {
      observeDocs: vi.fn(() => ({
        snapshot: [{ docId: 'session-del', deleted: true, meta: {} }],
        unsubscribe: vi.fn(),
      })),
    };
    await expect(
      awaitNativeSessionReaderMetadata(
        deletedRepo as never,
        'session-del',
        new AbortController().signal
      )
    ).rejects.toThrow('Session was deleted');

    const abort = new AbortController();
    const hangingRepo = {
      observeDocs: vi.fn(() => ({ snapshot: [], unsubscribe: vi.fn() })),
    };
    const waiting = awaitNativeSessionReaderMetadata(
      hangingRepo as never,
      'session-wait',
      abort.signal
    );
    abort.abort();
    await expect(waiting).rejects.toThrow('Runtime disposed');
  });
});

describe('createNativeRemoteSessionStore (roost cursor-addressed bounds)', () => {
  it('rejects positional readAt, readRange, and readDirectory without calling readSnapshot', async () => {
    const u1 = {
      id: 'u-1',
      role: 'user',
      timestamp: '2026-12-09T00:00:00.000Z',
      items: [{ type: 'text', text: 'first' }],
    } as SessionEntry;
    const fake = createFakeRoostPort([u1]);
    const readSnapshotSpy = vi.spyOn(fake.port, 'readSnapshot');

    const store = await createNativeRemoteSessionStore({
      sessionId: 'sess-roost-bounded' as SessionId,
      roomId: 'session-sess-roost-bounded',
      workspaceId: 'ws-1',
      historyBackend: 'roost',
      targetMachineId: 'machine-1' as MachineId,
      controlPort: createFakeControlPort(),
      roostPort: fake.port,
    });
    try {
      await store.history.ready;
      await expect(store.sessionData.history.readAt(0)).rejects.toThrow(
        'remote_session_command_unsupported:readAt'
      );
      await expect(store.sessionData.history.readRange(0, 1)).rejects.toThrow(
        'remote_session_command_unsupported:readRange'
      );
      await expect(store.sessionData.history.readDirectory(0, 1)).rejects.toThrow(
        'remote_session_command_unsupported:readDirectory'
      );
      expect(readSnapshotSpy).not.toHaveBeenCalled();
    } finally {
      store.dispose();
    }
  });
});

function createFakeCanonicalHistoryTransport(options?: {
  readonly rows?: NextMessageRow[];
  readonly anchorRows?: Record<string, NextMessageRow[]>;
  readonly blocksById?: Record<string, unknown[]>;
}) {
  const rows = [...(options?.rows ?? [])];
  const blocksById = options?.blocksById ?? {};
  const anchorRows = options?.anchorRows ?? {};
  const watchCalls: Array<{ workspaceId: string; sessionId: string }> = [];
  const readPageCalls: Array<{ at: unknown; rows: number }> = [];
  const readRangeCalls: Array<{ id: string; field: unknown }> = [];
  const readFactsCalls: Array<{ workspaceId: string; sessionId: string }> = [];
  let closeCalls = 0;
  let activeListener: ((event: NextHistoryWatchEvent) => void) | null = null;

  const makePage = (items: NextMessageRow[], revision = 1): NextHistoryPage => ({
    revision,
    items,
    info: {
      before: null,
      after: null,
      consistency: 'live',
      coverage: 'complete',
      sync: 'local',
    },
  });

  const transport: CanonicalHistoryTransport = {
    watchHistory: async (params, onEvent) => {
      watchCalls.push({ workspaceId: params.workspaceId, sessionId: params.sessionId });
      activeListener = onEvent;
      queueMicrotask(() => {
        if (activeListener === onEvent) {
          onEvent({ kind: 'snapshot', page: makePage(rows) });
        }
      });
      return {
        close: () => {
          closeCalls += 1;
          if (activeListener === onEvent) activeListener = null;
        },
      };
    },
    readHistoryPage: async (params) => {
      readPageCalls.push({ at: params.at, rows: params.rows });
      if (typeof params.at === 'object' && params.at !== null && 'anchor' in params.at) {
        const id = params.at.anchor;
        const custom = anchorRows[id];
        if (custom) return makePage(custom);
        const found = rows.filter((row) => row.id === id);
        return makePage(found);
      }
      if (typeof params.at === 'object' && params.at !== null && 'before' in params.at) {
        return makePage([]);
      }
      if (typeof params.at === 'object' && params.at !== null && 'after' in params.at) {
        return makePage([]);
      }
      return makePage(rows.slice(-params.rows));
    },
    readRange: async (params) => {
      readRangeCalls.push({ id: params.id, field: params.field });
      const blocks = blocksById[params.id] ?? [];
      return {
        scopeId: 1,
        id: params.id,
        version: params.version,
        start: params.start,
        data: JSON.stringify(blocks),
        next: null,
      };
    },
    readTurnOrder: async ({ left, right }) => {
      const a = rows.findIndex((row) => row.id === left);
      const b = rows.findIndex((row) => row.id === right);
      if (a < 0 || b < 0) return 'unknown';
      return a < b ? 'before' : a > b ? 'after' : 'equal';
    },
    readSessionFacts: async (params) => {
      readFactsCalls.push({ workspaceId: params.workspaceId, sessionId: params.sessionId });
      return {
        sessionId: params.sessionId,
        turnCount: rows.length,
        lastTurnId: rows.at(-1)?.id ?? null,
        lastUserTurnId: 'u-1',
        activeTurnId: null,
        latestGoal: {
          type: 'goal',
          threadId: 'g-1',
          objective: 'Ship phase 3B wire',
          status: 'active',
        },
        latestProposedPlan: null,
        pendingPermissionIds: ['perm-1'],
        scheduledTaskRefs: [],
        editedFileCount: 2,
        sync: 'local',
        coverage: 'complete',
      };
    },
  };

  return {
    transport,
    watchCalls,
    readPageCalls,
    readRangeCalls,
    readFactsCalls,
    getCloseCalls: () => closeCalls,
    emitInvalidated: (reason = 'session_revoked') => {
      activeListener?.({ kind: 'invalidated', scopeId: 1, reason });
    },
  };
}

describe('createNativeRemoteSessionStore (canonical history transport)', () => {
  afterEach(() => {
    setCanonicalWorkspaceTransportProvider(null);
  });

  it('drives ConversationView strictly through CanonicalHistoryTransport with 0 roost calls, preserves tool-only turns, supports jumpToAnchor and readSessionFacts, and enforces scope/invalidated cleanup', async () => {
    const userRow: NextMessageRow = {
      id: 'u-1',
      version: 1,
      body: 'Run checks',
      detail: {
        kind: 'turn',
        role: 'user',
        timestampMs: Date.parse('2026-12-09T00:00:00.000Z'),
        itemCount: 1,
        planCount: 0,
        toolCallCount: 0,
        thoughtCount: 0,
        fileDiffCount: 0,
        fileDiffAdd: 0,
        fileDiffDel: 0,
      },
    };
    const toolOnlyRow: NextMessageRow = {
      id: 'a-tool-1',
      version: 1,
      body: '',
      detail: {
        kind: 'turn',
        role: 'assistant',
        userTurnId: 'u-1',
        timestampMs: Date.parse('2026-12-09T00:00:01.000Z'),
        itemCount: 0,
        planCount: 0,
        toolCallCount: 1,
        thoughtCount: 0,
        fileDiffCount: 0,
        fileDiffAdd: 0,
        fileDiffDel: 0,
      },
    };
    const anchoredRow: NextMessageRow = {
      id: 'u-anchor-9',
      version: 1,
      body: 'Older anchor turn',
      detail: {
        kind: 'turn',
        role: 'user',
        timestampMs: Date.parse('2026-12-08T12:00:00.000Z'),
        itemCount: 1,
        planCount: 0,
        toolCallCount: 0,
        thoughtCount: 0,
        fileDiffCount: 0,
        fileDiffAdd: 0,
        fileDiffDel: 0,
      },
    };

    const canonical = createFakeCanonicalHistoryTransport({
      rows: [userRow, toolOnlyRow],
      anchorRows: { 'u-anchor-9': [anchoredRow] },
      blocksById: {
        'u-1': [{ type: 'text', text: 'Run checks' }],
        'a-tool-1': [{ type: 'tool_call', id: 'tc-1', title: 'bash', status: 'completed' }],
        'u-anchor-9': [{ type: 'text', text: 'Older anchor turn' }],
      },
    });

    const roost = createFakeRoostPort([]);
    const roostSpies = {
      observe: vi.spyOn(roost.port, 'observe'),
      readPage: vi.spyOn(roost.port, 'readPage'),
      readSnapshot: vi.spyOn(roost.port, 'readSnapshot'),
      readTurns: vi.spyOn(roost.port, 'readTurns'),
      readMetadata: vi.spyOn(roost.port, 'readMetadata'),
      count: vi.spyOn(roost.port, 'count'),
      syncState: vi.spyOn(roost.port, 'syncState'),
    };

    const store = await createNativeRemoteSessionStore({
      sessionId: 'sess-canon-1' as SessionId,
      roomId: 'session-sess-canon-1',
      workspaceId: 'ws-canon',
      historyBackend: 'roost',
      controlPort: createFakeControlPort(),
      roostPort: roost.port,
      canonicalHistoryTransport: canonical.transport,
    });
    try {
      await store.history.ready;
      expect(canonical.watchCalls).toEqual([
        { workspaceId: 'ws-canon', sessionId: 'sess-canon-1' },
      ]);
      expect(store.getHistorySync?.()).toEqual({ source: 'machine', phase: 'ready' });
      expect(store.history.turnCount).toBe(2);
      expect(store.history.index(1)?.id).toBe('a-tool-1');
      expect(store.history.index(1)?.itemCount).toBe(1);

      // Hydrate tool-only turn through canonical readRange.
      const toolRead = await store.sessionData.history.readTurn('a-tool-1');
      expect(toolRead.state).toBe('ready');
      if (toolRead.state === 'ready') {
        expect(toolRead.turn.items).toEqual([
          { type: 'tool_call', id: 'tc-1', title: 'bash', status: 'completed' },
        ]);
      }

      // jumpToAnchor routes through canonical readHistoryPage({ at: { anchor } }).
      expect(store.history.jumpToAnchor).toBeDefined();
      const jumped = await store.history.jumpToAnchor!('u-anchor-9');
      expect(jumped).toBe(true);
      expect(
        canonical.readPageCalls.some(
          (call) =>
            typeof call.at === 'object' &&
            call.at !== null &&
            (call.at as { anchor?: string }).anchor === 'u-anchor-9'
        )
      ).toBe(true);

      // readSessionFacts routes through canonical transport.
      expect(store.history.readSessionFacts).toBeDefined();
      const facts = await store.history.readSessionFacts!();
      expect(facts).toMatchObject({
        latestGoal: {
          type: 'goal',
          threadId: 'g-1',
          objective: 'Ship phase 3B wire',
          status: 'active',
        },
        pendingPermissionIds: ['perm-1'],
        editedFileCount: 2,
      });
      expect(canonical.readFactsCalls).toEqual([
        { workspaceId: 'ws-canon', sessionId: 'sess-canon-1' },
      ]);

      // Zero legacy roost.* calls anywhere on the canonical path.
      for (const spy of Object.values(roostSpies)) {
        expect(spy).not.toHaveBeenCalled();
      }

      // scope/invalidated closes the watch handle and blocks subsequent reads.
      canonical.emitInvalidated('revoked_test');
      expect(canonical.getCloseCalls()).toBe(1);
      await expect(store.sessionData.history.readTurn('u-1')).rejects.toThrow(
        'next_scope_invalidated:revoked_test'
      );
      await expect(store.history.readSessionFacts!()).rejects.toThrow(
        'next_scope_invalidated:revoked_test'
      );
    } finally {
      store.dispose();
    }
  });

  it('activates canonical reader automatically when registered via setCanonicalWorkspaceTransportProvider and reverts when cleared', async () => {
    const row: NextMessageRow = {
      id: 'u-reg-1',
      version: 1,
      body: 'via registry',
      detail: {
        kind: 'turn',
        role: 'user',
        timestampMs: Date.parse('2026-12-09T01:00:00.000Z'),
        itemCount: 1,
        planCount: 0,
        toolCallCount: 0,
        thoughtCount: 0,
        fileDiffCount: 0,
        fileDiffAdd: 0,
        fileDiffDel: 0,
      },
    };
    const canonical = createFakeCanonicalHistoryTransport({ rows: [row] });
    const createCalls: Array<{ workspaceId: string; sessionId: string }> = [];
    setCanonicalWorkspaceTransportProvider({
      createHistoryTransport(workspaceId, sessionId) {
        createCalls.push({ workspaceId, sessionId });
        return canonical.transport;
      },
    });

    const roost = createFakeRoostPort([
      {
        id: 'legacy-u-1',
        role: 'user',
        timestamp: '2026-12-09T00:00:00.000Z',
        items: [{ type: 'text', text: 'legacy' }],
      } as SessionEntry,
    ]);
    const roostObserveSpy = vi.spyOn(roost.port, 'observe');
    const roostReadPageSpy = vi.spyOn(roost.port, 'readPage');
    const roostReadSnapshotSpy = vi.spyOn(roost.port, 'readSnapshot');

    const canonicalStore = await createNativeRemoteSessionStore({
      sessionId: 'sess-reg-1' as SessionId,
      roomId: 'session-sess-reg-1',
      workspaceId: 'ws-reg',
      historyBackend: 'roost',
      controlPort: createFakeControlPort(),
      roostPort: roost.port,
    });
    try {
      await canonicalStore.history.ready;
      expect(createCalls).toEqual([{ workspaceId: 'ws-reg', sessionId: 'sess-reg-1' }]);
      expect(canonicalStore.history.index(0)?.id).toBe('u-reg-1');
      expect(roostObserveSpy).not.toHaveBeenCalled();
      expect(roostReadPageSpy).not.toHaveBeenCalled();
      expect(roostReadSnapshotSpy).not.toHaveBeenCalled();
    } finally {
      canonicalStore.dispose();
    }

    setCanonicalWorkspaceTransportProvider(null);
    const legacyStore = await createNativeRemoteSessionStore({
      sessionId: 'sess-legacy-1' as SessionId,
      roomId: 'session-sess-legacy-1',
      workspaceId: 'ws-reg',
      historyBackend: 'roost',
      controlPort: createFakeControlPort(),
      roostPort: roost.port,
    });
    try {
      await legacyStore.history.ready;
      expect(legacyStore.history.index(0)?.id).toBe('legacy-u-1');
      expect(roostObserveSpy).toHaveBeenCalledOnce();
      expect(roostReadPageSpy).toHaveBeenCalledOnce();
    } finally {
      legacyStore.dispose();
    }
  });

  it('skips canonical history when disableCanonicalHistory is true (encrypted cloud) and exposes lazy fallback inputAcceptance only on cloud canonical stores', async () => {
    const row = {
      id: 'u-cloud-1',
      version: 1,
      body: 'hello from cloud canonical',
      detail: {
        kind: 'turn' as const,
        role: 'user' as const,
        turnId: 'u-cloud-1',
        status: 'completed',
        timestamp: '2026-12-09T00:00:01.000Z',
        truncated: false,
        itemCount: 1,
        planCount: 0,
        toolCallCount: 0,
        thoughtCount: 0,
        fileDiffCount: 0,
        fileDiffAdd: 0,
        fileDiffDel: 0,
      },
    };
    const canonical = createFakeCanonicalHistoryTransport({ rows: [row] });
    const createCalls: Array<{ workspaceId: string; sessionId: string }> = [];
    setCanonicalWorkspaceTransportProvider({
      createHistoryTransport(workspaceId, sessionId) {
        createCalls.push({ workspaceId, sessionId });
        return canonical.transport;
      },
    });
    const roost = createFakeRoostPort([
      {
        id: 'enc-u-1',
        role: 'user',
        timestamp: '2026-12-09T00:00:00.000Z',
        items: [{ type: 'text', text: 'encrypted' }],
      } as SessionEntry,
    ]);
    const roostReadPageSpy = vi.spyOn(roost.port, 'readPage');
    const roostAcceptSpy = vi.spyOn(roost.port, 'acceptUserTurn');

    // Encrypted cloud workspace disables canonical history even when provider is active.
    const encryptedStore = await createNativeRemoteSessionStore({
      sessionId: 'sess-enc-1' as SessionId,
      roomId: 'session-sess-enc-1',
      workspaceId: 'jx7encrypted',
      historyBackend: 'roost',
      disableCanonicalHistory: true,
      controlPort: createFakeControlPort(),
      roostPort: roost.port,
    });
    try {
      await encryptedStore.history.ready;
      expect(createCalls).toEqual([]);
      expect(encryptedStore.history.index(0)?.id).toBe('enc-u-1');
      expect(roostReadPageSpy).toHaveBeenCalledOnce();
    } finally {
      encryptedStore.dispose();
    }

    // Plaintext cloud canonical store uses canonical history (zero roost reads) and exposes lazy fallback inputAcceptance.
    const cloudCanonicalStore = await createNativeRemoteSessionStore({
      sessionId: 'sess-cloud-1' as SessionId,
      roomId: 'session-sess-cloud-1',
      workspaceId: 'jx7plaincloud',
      historyBackend: 'roost',
      targetMachineId: 'machine-1' as MachineId,
      controlPort: createFakeControlPort(),
      roostPort: roost.port,
    });
    try {
      await cloudCanonicalStore.history.ready;
      expect(createCalls).toEqual([{ workspaceId: 'jx7plaincloud', sessionId: 'sess-cloud-1' }]);
      expect(cloudCanonicalStore.history.index(0)?.id).toBe('u-cloud-1');
      expect(roostReadPageSpy).toHaveBeenCalledOnce();
      expect(roostAcceptSpy).not.toHaveBeenCalled();
      expect(cloudCanonicalStore.sessionData.inputAcceptance).toBeDefined();
    } finally {
      cloudCanonicalStore.dispose();
    }

    // Local canonical store keeps inputAcceptance undefined (zero fallback bypass).
    const localCanonicalStore = await createNativeRemoteSessionStore({
      sessionId: 'sess-local-1' as SessionId,
      roomId: 'session-sess-local-1',
      workspaceId: 'lw_local_1',
      historyBackend: 'roost',
      targetMachineId: 'machine-1' as MachineId,
      controlPort: createFakeControlPort(),
      roostPort: roost.port,
    });
    try {
      await localCanonicalStore.history.ready;
      expect(localCanonicalStore.sessionData.inputAcceptance).toBeUndefined();
    } finally {
      localCanonicalStore.dispose();
    }
  });

  it('delegates snapshots.capture to fallback Roost port on plaintext cloud canonical stores while keeping local canonical unsupported', async () => {
    const row = {
      id: 'u-share-1',
      version: 1,
      body: 'shareable turn',
      detail: {
        kind: 'turn' as const,
        role: 'user' as const,
        turnId: 'u-share-1',
        status: 'completed',
        timestamp: '2026-12-09T00:00:01.000Z',
        truncated: false,
        itemCount: 1,
        planCount: 0,
        toolCallCount: 0,
        thoughtCount: 0,
        fileDiffCount: 0,
        fileDiffAdd: 0,
        fileDiffDel: 0,
      },
    };
    const canonical = createFakeCanonicalHistoryTransport({ rows: [row] });
    setCanonicalWorkspaceTransportProvider({
      createHistoryTransport: () => canonical.transport,
    });
    const expectedEntry = {
      id: 'u-share-1',
      role: 'user',
      timestamp: '2026-12-09T00:00:01.000Z',
      items: [{ type: 'text', text: 'shareable turn' }],
    } as SessionEntry;
    const roost = createFakeRoostPort([expectedEntry]);
    const readSnapshotSpy = vi.spyOn(roost.port, 'readSnapshot');

    const cloudStore = await createNativeRemoteSessionStore({
      sessionId: 'sess-cloud-share' as SessionId,
      roomId: 'session-sess-cloud-share',
      workspaceId: 'jx7plaincloud',
      historyBackend: 'roost',
      controlPort: createFakeControlPort(),
      roostPort: roost.port,
    });
    try {
      await cloudStore.history.ready;
      expect(readSnapshotSpy).not.toHaveBeenCalled();
      const snapshot = await cloudStore.sessionData.snapshots.capture();
      expect(readSnapshotSpy).toHaveBeenCalledOnce();
      expect(snapshot.history).toEqual([expectedEntry]);
    } finally {
      cloudStore.dispose();
    }

    const localStore = await createNativeRemoteSessionStore({
      sessionId: 'sess-local-share' as SessionId,
      roomId: 'session-sess-local-share',
      workspaceId: 'lw_local_share',
      historyBackend: 'roost',
      controlPort: createFakeControlPort(),
      roostPort: roost.port,
    });
    try {
      await localStore.history.ready;
      await expect(localStore.sessionData.snapshots.capture()).rejects.toThrow(
        'remote_session_command_unsupported:capture'
      );
    } finally {
      localStore.dispose();
    }
  });

  it('routes bot-action-resolved applyHistoryAction through Roost port on plaintext cloud canonical and non-canonical stores while keeping plain upsert-turn canonical', async () => {
    const botAction = {
      kind: 'bot-action-resolved' as const,
      turnId: 'a-bot-1',
      bubbleId: 'bubble-1',
      actionId: 'approve-pr',
      resolution: {
        status: 'executed' as const,
        summary: 'Merged PR #42',
        resolvedAt: 1_700_000_000_000,
      },
    };

    // 1. createRendererNativeRoostPort forwards applyHistoryAction over nativeWorkspaceMeta.roostApplyHistoryAction.
    const seenIpc: Array<{ channel: string; payload: unknown }> = [];
    const prevWindow = (globalThis as { window?: unknown }).window;
    (globalThis as { window?: unknown }).window = {
      ipc: {
        nativeWorkspaceMeta: true,
        invoke: async (channel: string, payload: unknown) => {
          seenIpc.push({ channel, payload });
          if (channel === 'nativeWorkspaceMeta.roostApplyHistoryAction') {
            return { matched: true };
          }
          return null;
        },
        on: () => () => {},
        send: () => {},
      },
    };
    try {
      const ipcPort = createRendererNativeRoostPort('jx7plaincloud', 'sess-bot-ipc' as SessionId);
      expect(typeof ipcPort.applyHistoryAction).toBe('function');
      const ipcRes = await ipcPort.applyHistoryAction!(botAction);
      expect(ipcRes).toEqual({ matched: true });
      expect(seenIpc).toEqual([
        {
          channel: 'nativeWorkspaceMeta.roostApplyHistoryAction',
          payload: {
            workspaceId: 'jx7plaincloud',
            sessionId: 'sess-bot-ipc',
            action: botAction,
          },
        },
      ]);
    } finally {
      if (prevWindow === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        (globalThis as { window?: unknown }).window = prevWindow;
      }
    }

    // 2. Cloud canonical store: plain upsert-turn uses canonicalHistoryTransport.upsertTurn;
    //    bot-action-resolved delegates to fallback Roost port.
    const canonical = createFakeCanonicalHistoryTransport({ rows: [] });
    const upsertTurnSpy = vi.fn(async () => ({
      sessionId: 'sess-cloud-bot',
      turnId: 'sys-card-1',
      matched: true,
      created: true,
    }));
    canonical.transport.upsertTurn = upsertTurnSpy;
    setCanonicalWorkspaceTransportProvider({
      createHistoryTransport: () => canonical.transport,
    });

    const roost = createFakeRoostPort([]);
    const applyHistoryActionSpy = vi.fn(async () => ({ matched: true }));
    roost.port.applyHistoryAction = applyHistoryActionSpy;

    const cloudStore = await createNativeRemoteSessionStore({
      sessionId: 'sess-cloud-bot' as SessionId,
      roomId: 'session-sess-cloud-bot',
      workspaceId: 'jx7plaincloud',
      historyBackend: 'roost',
      controlPort: createFakeControlPort(),
      roostPort: roost.port,
    });
    try {
      await cloudStore.history.ready;
      const upsertRes = await cloudStore.sessionData.commands.applyHistoryAction({
        kind: 'upsert-turn',
        turn: {
          id: 'sys-card-1',
          role: 'system',
          timestamp: '2026-12-09T00:00:01.000Z',
          items: [],
          fileDiff: [],
        } as SessionEntry,
      });
      expect(upsertRes).toEqual({ matched: true });
      expect(upsertTurnSpy).toHaveBeenCalledTimes(1);
      expect(applyHistoryActionSpy).not.toHaveBeenCalled();

      const resolvedRes = await cloudStore.sessionData.commands.applyHistoryAction(botAction);
      expect(resolvedRes).toEqual({ matched: true });
      expect(applyHistoryActionSpy).toHaveBeenCalledTimes(1);
      expect(applyHistoryActionSpy).toHaveBeenCalledWith(botAction);
    } finally {
      cloudStore.dispose();
    }

    // 3. Non-canonical native Roost store also delegates applyHistoryAction to roost.applyHistoryAction.
    const nonCanonicalStore = await createNativeRemoteSessionStore({
      sessionId: 'sess-native-bot' as SessionId,
      roomId: 'session-sess-native-bot',
      workspaceId: 'jx7plaincloud',
      historyBackend: 'roost',
      disableCanonicalHistory: true,
      controlPort: createFakeControlPort(),
      roostPort: roost.port,
    });
    try {
      await nonCanonicalStore.history.ready;
      const nativeRes = await nonCanonicalStore.sessionData.commands.applyHistoryAction(botAction);
      expect(nativeRes).toEqual({ matched: true });
      expect(applyHistoryActionSpy).toHaveBeenCalledTimes(2);
    } finally {
      nonCanonicalStore.dispose();
    }

    // 4. Local canonical store keeps zero roost fallback for non-upsert-turn actions.
    const localStore = await createNativeRemoteSessionStore({
      sessionId: 'sess-local-bot' as SessionId,
      roomId: 'session-sess-local-bot',
      workspaceId: 'lw_local_bot',
      historyBackend: 'roost',
      controlPort: createFakeControlPort(),
      roostPort: roost.port,
    });
    try {
      await localStore.history.ready;
      await expect(localStore.sessionData.commands.applyHistoryAction(botAction)).rejects.toThrow(
        'remote_session_command_unsupported:applyHistoryAction'
      );
      expect(applyHistoryActionSpy).toHaveBeenCalledTimes(2);
    } finally {
      localStore.dispose();
    }
  });
});
