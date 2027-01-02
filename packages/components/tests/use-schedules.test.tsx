// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createStore, Provider } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkspaceRuntime } from '../src/atoms/runtime';
import { activeWorkspaceRuntimeAtom } from '../src/atoms/runtime';
import { scheduleRegistryAtom } from '../src/atoms/schedules';
import { useScheduleRegistrySync, useSchedules } from '../src/hooks/use-schedules';
import { setCanonicalWorkspaceTransportProvider } from '../src/providers/canonical-app-server-registry';

const scope = vi.hoisted(() => ({ workspaceId: 'workspace-a', enabled: true }));
vi.mock('../src/atoms/runtime', async () => {
  const { atom } = await import('jotai');
  return { activeWorkspaceRuntimeAtom: atom(null) };
});
vi.mock('../src/hooks/use-resolved-workspace-scope', () => ({
  useResolvedWorkspaceScope: () => scope,
}));
vi.mock('../src/lib/client-log', () => ({ recordClientError: vi.fn() }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

const row = {
  scheduleId: 'schedule-a',
  title: 'Saved task',
  ownerId: 'owner',
  machineId: 'machine',
  enabled: true,
  activationId: 'activation',
  activeFrom: 0,
  createdAt: 0,
  updatedAt: 0,
  trigger: { kind: 'manual' },
  destination: { kind: 'new_session' },
  elevatedPermissions: false,
  agentConfigId: 'agent',
  definitionFingerprint: '0'.repeat(64),
};

function harness(workspaceId = 'workspace-a', initialRows = [row]) {
  let rows = initialRows;
  let openFailure = false;
  let scanFailure = false;
  let pendingOpen: ReturnType<typeof deferred> | undefined;
  let pendingJoin: ReturnType<typeof deferred> | undefined;
  const listeners = new Set<(batch: { events: { key: unknown[]; value?: unknown }[] }) => void>();
  const rooms = new Set<object>();
  const syncs: ReturnType<typeof deferred>[] = [];
  let opens = 0;
  let scans = 0;
  const runtime = {
    workspaceId,
    contentMode: 'plaintext',
    repo: {
      openFlockDoc: async () => {
        opens++;
        if (pendingOpen) await pendingOpen.promise;
        if (openFailure) throw new Error('open failed');
        return {
          flock: {
            scan: () => {
              scans++;
              if (scanFailure) throw new Error('scan failed');
              return rows.map((value) => ({ key: ['schedule', value.scheduleId], value }));
            },
            subscribe: (
              listener: (batch: { events: { key: unknown[]; value?: unknown }[] }) => void
            ) => {
              listeners.add(listener);
              return () => {
                listeners.delete(listener);
              };
            },
          },
          joinRoom: async () => {
            if (pendingJoin) await pendingJoin.promise;
            const sync = deferred();
            syncs.push(sync);
            const room = {
              transportIds: () => ['local', 'cloud'],
              subscription: (id: string) => {
                if (id !== 'local') throw new Error('wrong readiness transport');
                return { firstSyncedWithRemote: sync.promise };
              },
              get firstSyncedWithRemote(): never {
                throw new Error('ambiguous readiness');
              },
              unsubscribe: () => {
                rooms.delete(room);
              },
            };
            rooms.add(room);
            return room;
          },
        };
      },
    },
  } as unknown as WorkspaceRuntime;
  return {
    runtime,
    syncs,
    rooms,
    listeners,
    get opens() {
      return opens;
    },
    get scans() {
      return scans;
    },
    emitEvents: (events: { key: unknown[]; value?: unknown }[]) => {
      listeners.forEach((listener) => listener({ events }));
    },
    failOpen: (value: boolean) => {
      openFailure = value;
    },
    failScan: (value: boolean) => {
      scanFailure = value;
    },
    holdOpen: () => {
      pendingOpen = deferred();
      return pendingOpen;
    },
    holdJoin: () => {
      pendingJoin = deferred();
      return pendingJoin;
    },
    replaceRows: (value: typeof rows) => {
      const events: { key: unknown[]; value?: unknown }[] = [];
      const nextIds = new Set(value.map((entry) => entry.scheduleId));
      for (const previous of rows)
        if (!nextIds.has(previous.scheduleId))
          events.push({ key: ['schedule', previous.scheduleId], value: undefined });
      for (const entry of value) {
        const previous = rows.find((candidate) => candidate.scheduleId === entry.scheduleId);
        if (!previous || JSON.stringify(previous) !== JSON.stringify(entry))
          events.push({ key: ['schedule', entry.scheduleId], value: entry });
      }
      rows = value;
      listeners.forEach((listener) => listener({ events }));
    },
  };
}

function Host() {
  useScheduleRegistrySync();
  const schedules = useSchedules();
  return <button onClick={schedules.onRetry}>Retry</button>;
}

describe('Schedule Registry recovery', () => {
  let root: Root;
  let container: HTMLDivElement;
  let store: ReturnType<typeof createStore>;
  const snapshot = () => store.get(scheduleRegistryAtom);
  const mount = async (h: ReturnType<typeof harness>) => {
    await act(async () => {
      store.set(activeWorkspaceRuntimeAtom, h.runtime);
      root.render(
        <Provider store={store}>
          <Host />
        </Provider>
      );
    });
  };
  beforeEach(() => {
    vi.useFakeTimers();
    scope.workspaceId = 'workspace-a';
    store = createStore();
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.useRealTimers();
  });

  it('retains readable rows on sync failure and recovers without remounting', async () => {
    const h = harness();
    await mount(h);
    expect(snapshot().rows.map((item) => item.title)).toEqual(['Saved task']);
    await act(async () => h.syncs[0]!.reject(new Error('network_error')));
    expect(snapshot()).toMatchObject({ ready: true, error: 'REGISTRY_UNAVAILABLE', rows: [row] });
    expect(h.listeners.size).toBe(1);
    expect(h.rooms.size).toBe(0);
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    await act(async () => {
      h.replaceRows([{ ...row, title: 'Synced task' }]);
      h.syncs[1]!.resolve();
    });
    expect(snapshot().rows[0]!.title).toBe('Synced task');
    expect(snapshot().error).toBeUndefined();
    expect(snapshot().retrying).toBe(false);
    expect(h.listeners.size).toBe(1);
    expect(h.rooms.size).toBe(1);
  });

  it('does not claim an empty registry before first sync, including after a cold open failure', async () => {
    const h = harness('workspace-a', []);
    h.failOpen(true);
    await mount(h);
    expect(snapshot().error).toBe('REGISTRY_UNAVAILABLE');
    h.failOpen(false);
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    expect(snapshot().error).toBe('REGISTRY_UNAVAILABLE');
    await act(async () => h.syncs[0]!.resolve());
    expect(snapshot()).toMatchObject({ rows: [], ready: true, retrying: false });
    expect(snapshot().error).toBeUndefined();
  });

  it('releases an unreadable local subscription and retries after the scan recovers', async () => {
    const h = harness();
    h.failScan(true);
    await mount(h);
    expect(snapshot().error).toBe('REGISTRY_UNAVAILABLE');
    expect(h.listeners.size).toBe(0);
    expect(h.rooms.size).toBe(0);
    h.failScan(false);
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    await act(async () => h.syncs[0]!.resolve());
    expect(snapshot().rows[0]!.title).toBe('Saved task');
    expect(snapshot().error).toBeUndefined();
    expect(h.listeners.size).toBe(1);
    expect(h.rooms.size).toBe(1);
  });

  it('bounds automatic retries, then allows explicit retry to restore the list', async () => {
    const h = harness();
    h.failOpen(true);
    await mount(h);
    for (const delay of [1000, 3000, 10000, 60000]) {
      await act(async () => vi.advanceTimersByTimeAsync(delay));
    }
    expect(h.opens).toBe(4);
    expect(snapshot()).toMatchObject({ error: 'REGISTRY_UNAVAILABLE', retrying: false });
    h.failOpen(false);
    await act(async () => container.querySelector('button')!.click());
    await act(async () => h.syncs[0]!.resolve());
    expect(snapshot().rows[0]!.title).toBe('Saved task');
    expect(snapshot().error).toBeUndefined();
    await act(async () => vi.advanceTimersByTimeAsync(60000));
    expect(h.opens).toBe(5);
  });

  it('keeps local pause, deletion and creation visible after remote retries are exhausted', async () => {
    const h = harness();
    await mount(h);
    for (let attempt = 0; attempt < 4; attempt++) {
      await act(async () => h.syncs[attempt]!.reject(new Error('network_error')));
      if (attempt < 3) {
        await act(async () => vi.advanceTimersByTimeAsync([1000, 3000, 10000][attempt]!));
      }
    }
    expect(h.rooms.size).toBe(0);
    expect(h.listeners.size).toBe(1);
    await act(async () => h.replaceRows([{ ...row, enabled: false }]));
    expect(snapshot().rows[0]!.enabled).toBe(false);
    expect(snapshot()).toMatchObject({ error: 'REGISTRY_UNAVAILABLE', retrying: false });
    await act(async () => h.replaceRows([]));
    expect(snapshot().rows).toEqual([]);
    expect(snapshot().error).toBe('REGISTRY_UNAVAILABLE');
    await act(async () => h.replaceRows([{ ...row, scheduleId: 'new-task', title: 'New task' }]));
    await act(async () => vi.advanceTimersByTimeAsync(60000));
    expect(snapshot().rows[0]!.title).toBe('New task');
    expect(snapshot()).toMatchObject({ error: 'REGISTRY_UNAVAILABLE', retrying: false });
    expect(h.syncs.length).toBe(4);
    await act(async () => container.querySelector('button')!.click());
    expect(snapshot().error).toBe('REGISTRY_UNAVAILABLE');
    expect(snapshot().retrying).toBe(true);
    await act(async () => h.syncs[4]!.resolve());
    expect(snapshot().error).toBeUndefined();
    expect(snapshot().retrying).toBe(false);
    expect(h.listeners.size).toBe(1);
    expect(h.rooms.size).toBe(1);
  });

  it('retries on network restoration instead of waiting for the scheduled delay', async () => {
    const h = harness();
    await mount(h);
    await act(async () => h.syncs[0]!.reject(new Error('network_error')));
    await act(async () => window.dispatchEvent(new Event('online')));
    await act(async () => h.syncs[1]!.resolve());
    expect(snapshot().error).toBeUndefined();
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    expect(h.rooms.size).toBe(1);
    expect(h.opens).toBe(1);
  });

  it('applies steady-state event batches incrementally without rescanning the registry', async () => {
    const h = harness();
    await mount(h);
    await act(async () => h.syncs[0]!.resolve());
    const scansAfterSync = h.scans;
    for (let batch = 0; batch < 10; batch++) {
      await act(async () =>
        h.emitEvents([
          {
            key: ['schedule', `drain-${batch}`],
            value: { ...row, scheduleId: `drain-${batch}`, title: `Drain ${batch}` },
          },
        ])
      );
    }
    expect(h.scans).toBe(scansAfterSync);
    expect(snapshot().rows).toHaveLength(11);
    expect(snapshot().rows.some((entry) => entry.title === 'Drain 5')).toBe(true);
  });

  it('applies runtime and tombstone events incrementally', async () => {
    const h = harness();
    await mount(h);
    await act(async () => h.syncs[0]!.resolve());
    const runtimeRow = {
      scheduleId: row.scheduleId,
      machineId: 'machine',
      activationId: 'activation',
      observedDefinitionFingerprint: row.definitionFingerprint,
      updatedAt: 1,
    };
    await act(async () =>
      h.emitEvents([{ key: ['runtime', row.scheduleId, 'machine'], value: runtimeRow }])
    );
    expect(snapshot().runtimes).toHaveLength(1);
    expect(snapshot().runtimes[0]).toMatchObject({
      scheduleId: row.scheduleId,
      machineId: 'machine',
    });
    await act(async () =>
      h.emitEvents([
        { key: ['tombstone', row.scheduleId], value: { deletedAt: 1, actorId: 'owner' } },
      ])
    );
    expect(snapshot().rows).toEqual([]);
    expect(snapshot().runtimes).toHaveLength(1);
    await act(async () => h.emitEvents([{ key: ['tombstone', row.scheduleId], value: undefined }]));
    expect(snapshot().rows).toHaveLength(1);
    await act(async () =>
      h.emitEvents([{ key: ['runtime', row.scheduleId, 'machine'], value: undefined }])
    );
    expect(snapshot().runtimes).toEqual([]);
  });

  it('drops rows whose event payload fails validation instead of keeping stale state', async () => {
    const h = harness();
    await mount(h);
    await act(async () => h.syncs[0]!.resolve());
    await act(async () =>
      h.emitEvents([{ key: ['schedule', row.scheduleId], value: { broken: true } }])
    );
    expect(snapshot().rows).toEqual([]);
    await act(async () =>
      h.emitEvents([{ key: ['runtime', row.scheduleId, 'machine'], value: { broken: true } }])
    );
    expect(snapshot().runtimes).toEqual([]);
  });

  it.each(['open', 'join', 'sync'] as const)(
    'fences a late %s result after workspace change',
    async (stage) => {
      const old = harness();
      const pending = stage === 'open' ? old.holdOpen() : stage === 'join' ? old.holdJoin() : null;
      await mount(old);
      const next = harness('workspace-b', [{ ...row, title: 'Workspace B task' }]);
      scope.workspaceId = 'workspace-b';
      await mount(next);
      await act(async () => {
        if (pending) pending.resolve();
        else old.syncs[0]!.resolve();
        next.syncs[0]!.resolve();
      });
      expect(snapshot().workspaceId).toBe('workspace-b');
      expect(snapshot().rows[0]!.title).toBe('Workspace B task');
      expect(old.listeners.size).toBe(0);
      expect(old.rooms.size).toBe(0);
      act(() => root.unmount());
      expect(next.listeners.size).toBe(0);
      expect(next.rooms.size).toBe(0);
    }
  );

  it('uses canonical watchSchedules without opening Flock doc', async () => {
    const close = vi.fn();
    setCanonicalWorkspaceTransportProvider({
      createHistoryTransport: () => null,
      createWorkspaceDataTransport: () => ({
        readRuntimeState: async () => null,
        watchWorkspaceCatalog: async () => ({ close: vi.fn() }),
        watchMachineFlock: async () => ({ close: vi.fn() }),
        watchSchedules: async (onEvent) => {
          onEvent({
            kind: 'snapshot',
            revision: 1,
            consistency: 'live',
            items: [
              {
                scheduleId: 'sched-canon-1',
                title: 'Canonical schedule',
                machineId: 'machine-1',
                ownerId: 'u-1',
                enabled: true,
                status: 'scheduled',
                triggerKind: 'cron',
                nextRunAtMs: 12345,
                contentRevision: 1,
                activationId: 'act-1',
                definitionFingerprint: '0'.repeat(64),
                updatedAtMs: 999,
              },
            ],
          });
          return { close };
        },
        watchBots: async () => ({ close: vi.fn() }),
        watchInteractions: async () => ({ close: vi.fn() }),
        readSessionMeta: async () => null,
      }),
    });
    try {
      const h = harness('workspace-a');
      await mount(h);
      expect(h.opens).toBe(0);
      expect(snapshot().ready).toBe(true);
      expect(snapshot().rows).toHaveLength(1);
      expect(snapshot().rows[0]!.scheduleId).toBe('sched-canon-1');
      expect(snapshot().runtimes).toHaveLength(1);
      act(() => root.unmount());
      expect(close).toHaveBeenCalledTimes(1);
    } finally {
      setCanonicalWorkspaceTransportProvider(null);
    }
  });

  it('does not fall back to openFlockDoc on non-unsupported canonical errors', async () => {
    setCanonicalWorkspaceTransportProvider({
      createHistoryTransport: () => null,
      createWorkspaceDataTransport: () => ({
        readRuntimeState: async () => null,
        watchWorkspaceCatalog: async () => ({ close: vi.fn() }),
        watchMachineFlock: async () => ({ close: vi.fn() }),
        watchSchedules: async () => {
          throw Object.assign(new Error('unauthorized'), { code: 'unauthorized' });
        },
        watchBots: async () => ({ close: vi.fn() }),
        watchInteractions: async () => ({ close: vi.fn() }),
        readSessionMeta: async () => null,
      }),
    });
    try {
      const hFail = harness('workspace-a');
      await mount(hFail);
      expect(hFail.opens).toBe(0);
      expect(snapshot().error).toBe('REGISTRY_UNAVAILABLE');
    } finally {
      setCanonicalWorkspaceTransportProvider(null);
    }
  });

  it('falls back to openFlockDoc when canonical watchSchedules reports unsupported', async () => {
    setCanonicalWorkspaceTransportProvider({
      createHistoryTransport: () => null,
      createWorkspaceDataTransport: () => ({
        readRuntimeState: async () => null,
        watchWorkspaceCatalog: async () => ({ close: vi.fn() }),
        watchMachineFlock: async () => ({ close: vi.fn() }),
        watchSchedules: async () => {
          throw Object.assign(new Error('unsupported'), { code: -32601 });
        },
        watchBots: async () => ({ close: vi.fn() }),
        watchInteractions: async () => ({ close: vi.fn() }),
        readSessionMeta: async () => null,
      }),
    });
    try {
      const hFallback = harness('workspace-a');
      await mount(hFallback);
      expect(hFallback.opens).toBe(1);
    } finally {
      setCanonicalWorkspaceTransportProvider(null);
    }
  });

  it('reopens canonical watchSchedules on recoverable closed(scope_rebound) and stops permanently on invalidated', async () => {
    vi.useFakeTimers();
    const callbacks: Array<(event: any) => void> = [];
    const watchSchedules = vi.fn(async (onEvent: (event: any) => void) => {
      callbacks.push(onEvent);
      const idx = callbacks.length;
      onEvent({
        kind: 'snapshot',
        revision: idx,
        consistency: 'live',
        items: [
          {
            scheduleId: `sched-rebind-${idx}`,
            title: `Schedule ${idx}`,
            machineId: 'machine-1',
            ownerId: 'u-1',
            enabled: true,
            status: 'scheduled',
            triggerKind: 'cron',
            nextRunAtMs: 12345,
            contentRevision: idx,
            activationId: `act-${idx}`,
            definitionFingerprint: '0'.repeat(64),
            updatedAtMs: 999 + idx,
          },
        ],
      });
      return { close: vi.fn() };
    });
    setCanonicalWorkspaceTransportProvider({
      createHistoryTransport: () => null,
      createWorkspaceDataTransport: () => ({
        readRuntimeState: async () => null,
        watchWorkspaceCatalog: async () => ({ close: vi.fn() }),
        watchMachineFlock: async () => ({ close: vi.fn() }),
        watchSchedules,
        watchBots: async () => ({ close: vi.fn() }),
        watchInteractions: async () => ({ close: vi.fn() }),
        readSessionMeta: async () => null,
      }),
    });
    try {
      const h = harness('workspace-a');
      await mount(h);
      expect(watchSchedules).toHaveBeenCalledTimes(1);
      expect(snapshot().rows[0]!.scheduleId).toBe('sched-rebind-1');

      await act(async () => {
        callbacks[0]!({ kind: 'closed', reason: 'scope_rebound' });
        await vi.advanceTimersByTimeAsync(1_000);
      });
      expect(watchSchedules).toHaveBeenCalledTimes(2);
      expect(snapshot().rows[0]!.scheduleId).toBe('sched-rebind-2');
      expect(snapshot().error).toBeUndefined();

      await act(async () => {
        callbacks[1]!({ kind: 'invalidated', scopeId: 11, reason: 'unauthorized' });
        await vi.advanceTimersByTimeAsync(20_000);
      });
      expect(watchSchedules).toHaveBeenCalledTimes(2);
      expect(snapshot().error).toBe('REGISTRY_UNAVAILABLE');
    } finally {
      setCanonicalWorkspaceTransportProvider(null);
      vi.useRealTimers();
    }
  });
});
