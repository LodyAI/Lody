// @vitest-environment jsdom
import { createElement, Fragment, useEffect } from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Provider, createStore } from 'jotai';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ACP_CAPABILITY_CACHE_VERSION,
  ACP_CAPABILITY_ROW_FAMILIES,
  getMachineFlockAcpCapabilities,
  getMachineFlockProviderSetups,
  getMachineFlockRateLimits,
  getMachineRoomId,
  getRateLimitEntryKey,
  getBuiltinRuntimeOverrideSourceVersionSuffix,
  type AcpCapabilityCacheEntry,
  machineFlockKeys,
  serializeMachineFlockKey,
  type AgentConfigId,
  type AgentConfigMeta,
  type MachineId,
  type MachineFlockEvent,
  type MachineFlockRowFamily,
  type MachineFlockRowMap,
  type MachineMeta,
  type MachineViewMeta,
  type SessionMeta,
  type WorkspaceId,
} from '@lody/shared';

import { machineMetaCacheAtom } from '../src/atoms/doc-meta';
import { setMachineFlockRowsForMachineAtom } from '../src/atoms/machine-flock';
import { runtimeAtom, type WorkspaceRuntime } from '../src/atoms/runtime';
import { currentWorkspaceIdAtom, currentWorkspaceSlugAtom } from '../src/atoms/workspace-context';
import {
  applyRefreshedCapability,
  releaseMachineFlockRuntimeCaches,
  resyncMachineFlockRows,
  useMachineFlockRows,
  useMachineFlockRowsByMachineIdsState,
  waitForActiveMachineFlockRoomSync,
} from '../src/hooks/use-machine-flock-rows';
import { useSessionForkCapabilities } from '../src/hooks/use-session-fork-capabilities';
import { useSessionAcpSelectorContext } from '../src/hooks/use-session-acp-selector-context';
import { useResolvedMachineMeta } from '../src/hooks/use-resolved-machine-meta';
import { setCanonicalWorkspaceTransportProvider } from '../src/providers/canonical-app-server-registry';

const postHogEvents = vi.hoisted(() => [] as { name: string; properties: unknown }[]);
vi.mock('../src/lib/deferred-posthog', () => ({
  deferredPostHog: {
    capture: (name: string, properties: unknown) => postHogEvents.push({ name, properties }),
  },
}));

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  unmountCurrentRoot();
});

function flushMicrotasks(): Promise<void> {
  return act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/**
 * Subscription for a Flock double. A real remote catch-up imports into the
 * Flock, which emits a change batch; tests that make remote rows visible call
 * `imported()` to do the same.
 */
function flockChanges() {
  const listeners = new Set<(batch: { events: MachineFlockEvent[] }) => void>();
  return {
    subscribe: vi.fn((listener: (batch: { events: MachineFlockEvent[] }) => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    }),
    imported: () => {
      for (const listener of [...listeners]) listener({ events: [] });
    },
  };
}

function liveRoom(firstSyncedWithRemote = Promise.resolve(), onJoin?: () => void) {
  const unsubscribe = vi.fn();
  const binding = {
    transportId: 'cloud',
    status: 'joined' as const,
    onStatusChange: vi.fn(() => vi.fn()),
    firstSyncedWithRemote,
    waitUntilSynced: async () => undefined,
    rejoin: async () => undefined,
  };
  return {
    unsubscribe,
    joinRoom: vi.fn(async () => {
      onJoin?.();
      return {
        unsubscribe,
        firstSyncedWithRemote,
        waitUntilSynced: async () => undefined,
        transportIds: () => ['cloud'],
        subscription: () => binding,
        subscriptions: () => [binding],
      };
    }),
  };
}

function unmountCurrentRoot(): void {
  if (root && container) {
    act(() => {
      root?.unmount();
    });
  }
  root = null;
  container?.remove();
  container = null;
}

function RowsProbe({
  machineId,
  onRows,
  syncRemote,
  remoteMachineIds,
  families,
}: {
  machineId: string;
  onRows: (rows: MachineFlockRowMap) => void;
  syncRemote?: boolean;
  remoteMachineIds?: readonly (MachineId | string)[];
  families?: readonly MachineFlockRowFamily[];
}) {
  const rows = useMachineFlockRows(machineId, { families, remoteMachineIds, syncRemote });
  useEffect(() => {
    onRows(rows);
  }, [onRows, rows]);
  return null;
}

function RowsStateProbe({
  machineId,
  onRemoteSynced,
  remoteMachineIds,
}: {
  machineId: string;
  onRemoteSynced: (remoteSynced: boolean) => void;
  remoteMachineIds?: readonly (MachineId | string)[];
}) {
  const state = useMachineFlockRowsByMachineIdsState([machineId], {
    families: ['localProject'],
    remoteMachineIds,
  });
  const remoteSynced = state.remoteSyncedMachineIds.has(machineId as MachineId);
  useEffect(() => {
    onRemoteSynced(remoteSynced);
  }, [onRemoteSynced, remoteSynced]);
  return null;
}

function RowsMultiStateProbe({
  machineIds,
  onRemoteSynced,
  remoteMachineIds,
}: {
  machineIds: readonly MachineId[];
  onRemoteSynced: (remoteSynced: ReadonlySet<MachineId>) => void;
  remoteMachineIds: readonly MachineId[];
}) {
  const state = useMachineFlockRowsByMachineIdsState(machineIds, {
    families: ['localProject'],
    remoteMachineIds,
  });
  useEffect(() => {
    onRemoteSynced(state.remoteSyncedMachineIds);
  }, [onRemoteSynced, state.remoteSyncedMachineIds]);
  return null;
}

function ResolvedMachineProbe({
  machineId,
  onMachine,
}: {
  machineId: MachineId;
  onMachine: (machine: MachineViewMeta | null) => void;
}) {
  const { machine } = useResolvedMachineMeta(machineId);
  useEffect(() => {
    onMachine(machine);
  }, [machine, onMachine]);
  return null;
}

function render(node: ReturnType<typeof createElement>): void {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root?.render(node);
  });
}

describe('useMachineFlockRows', () => {
  it('does not count a zero-transport (offline) sync report as remote sync', async () => {
    // syncOnce resolving with no transports means nothing reached a remote:
    // requireRemoteSync must fail instead of claiming confirmation.
    const machineId = 'machine-flock-offline-report-test' as MachineId;
    const runtime = {
      workspaceId: 'workspace-flock-offline-report-test' as WorkspaceId,
      repo: {
        openFlockDoc: vi.fn(async () => ({
          flock: {
            scan: vi.fn(() => []),
          },
          syncOnce: vi.fn(async () => ({ ok: true, transports: [] })),
        })),
      },
    } as unknown as WorkspaceRuntime;

    await expect(
      resyncMachineFlockRows(runtime, machineId, { requireRemoteSync: true })
    ).rejects.toThrow(`Failed to sync Machine Flock rows for ${machineId}`);
  });

  it('confirms an engine-owned Machine Flock once the write reaches the native engine', async () => {
    const machineId = 'machine-flock-engine-owned-test' as MachineId;
    const runtimeFor = (engineOwnsMachineFlocks: boolean) =>
      ({
        workspaceId: `workspace-flock-engine-owned-${engineOwnsMachineFlocks}` as WorkspaceId,
        engineOwnsMachineFlocks,
        repo: {
          openFlockDoc: vi.fn(async () => ({
            flock: { scan: vi.fn(() => []) },
            syncOnce: vi.fn(async () => ({ ok: true, outcome: 'no-route', transports: [] })),
          })),
        },
      }) as unknown as WorkspaceRuntime;

    await expect(
      resyncMachineFlockRows(runtimeFor(true), machineId, { requireRemoteSync: true })
    ).resolves.toBeUndefined();
    await expect(
      resyncMachineFlockRows(runtimeFor(false), machineId, { requireRemoteSync: true })
    ).rejects.toThrow(`Failed to sync Machine Flock rows for ${machineId}`);
  });

  it('keeps a freshly returned ACP capability when remote resync reads the previous snapshot', async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

    const store = createStore();
    const workspaceId = 'workspace-machine-flock-refresh-overlay-test' as WorkspaceId;
    const workspaceSlug = 'workspace-machine-flock-refresh-overlay-test';
    const machineId = 'machine-machine-flock-refresh-overlay-test' as MachineId;
    const configId = 'config-machine-flock-refresh-overlay-test' as AgentConfigId;
    const capability = {
      cliType: 'registry' as const,
      agentType: 'deepseek',
      cacheVersion: ACP_CAPABILITY_CACHE_VERSION,
      provenance: 'runtime' as const,
      sourceVersion: 'registry:deepseek:test',
      modes: [],
      models: [{ modelId: 'kimi-k3', name: 'Kimi K3' }],
      configOptions: [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select' as const,
          currentValue: 'kimi-k3',
          options: [{ value: 'kimi-k3', name: 'Kimi K3' }],
        },
        {
          id: 'reasoning_effort',
          name: 'Thinking',
          category: 'thought_level',
          type: 'select' as const,
          currentValue: 'max',
          options: ['low', 'high', 'max'].map((value) => ({ value, name: value })),
        },
      ],
      modelReasoningEfforts: { 'kimi-k3': ['low', 'high', 'max'] },
      sessionFork: false,
      fetchedAt: 1,
    };
    const handle = {
      flock: {
        // The just-written daemon row has not reached this replica yet.
        scan: vi.fn(() => []),
        subscribe: vi.fn(() => vi.fn()),
      },
      syncOnce: vi.fn(async () => ({
        ok: true,
        transports: [{ transportId: 'cloud', ok: true, failures: [] }],
      })),
      joinRoom: vi.fn(),
    };
    const runtime = {
      workspaceId,
      workspaceSlug,
      repo: { openFlockDoc: vi.fn(async () => handle) },
    } as unknown as WorkspaceRuntime;
    store.set(runtimeAtom, runtime);
    store.set(currentWorkspaceIdAtom, workspaceId);
    store.set(currentWorkspaceSlugAtom, workspaceSlug);

    const updates: MachineFlockRowMap[] = [];
    render(
      createElement(
        Provider,
        { store },
        createElement(RowsProbe, {
          machineId,
          remoteMachineIds: [],
          families: ['acpCapability'],
          onRows: (rows) => updates.push(rows),
        })
      )
    );
    await flushMicrotasks();

    await act(async () => {
      await resyncMachineFlockRows(runtime, machineId, {
        requireRemoteSync: true,
        refreshedCapability: { configId, value: capability },
      });
    });

    const capabilityRowId = serializeMachineFlockKey(machineFlockKeys.acpCapability(configId));
    expect(updates.at(-1)?.[capabilityRowId]?.value).toEqual(capability);
  });

  it('surfaces refreshedCapability immediately before a slow remote syncOnce settles', async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

    const store = createStore();
    const workspaceId = 'workspace-flock-immediate-overlay-test' as WorkspaceId;
    const workspaceSlug = 'workspace-flock-immediate-overlay-test';
    const machineId = 'machine-flock-immediate-overlay-test' as MachineId;
    const configId = 'config-flock-immediate-overlay-test' as AgentConfigId;
    const capability = {
      cliType: 'builtin' as const,
      agentType: 'sorbet',
      cacheVersion: ACP_CAPABILITY_CACHE_VERSION,
      provenance: 'runtime' as const,
      sourceVersion: 'builtin-sorbet:test',
      modes: [],
      models: [{ modelId: 'deepseek/deepseek-chat', name: 'DeepSeek Chat' }],
      sessionFork: false,
      fetchedAt: 10,
    };
    const syncGate = deferred();
    const handle = {
      flock: {
        scan: vi.fn(() => []),
        subscribe: vi.fn(() => vi.fn()),
      },
      syncOnce: vi.fn(async () => {
        await syncGate.promise;
        return {
          ok: true,
          transports: [{ transportId: 'cloud', ok: true, failures: [] }],
        };
      }),
      joinRoom: vi.fn(),
    };
    const runtime = {
      workspaceId,
      workspaceSlug,
      repo: { openFlockDoc: vi.fn(async () => handle) },
    } as unknown as WorkspaceRuntime;
    store.set(runtimeAtom, runtime);
    store.set(currentWorkspaceIdAtom, workspaceId);
    store.set(currentWorkspaceSlugAtom, workspaceSlug);

    const updates: MachineFlockRowMap[] = [];
    render(
      createElement(
        Provider,
        { store },
        createElement(RowsProbe, {
          machineId,
          remoteMachineIds: [],
          families: ['acpCapability'],
          onRows: (rows) => updates.push(rows),
        })
      )
    );
    await flushMicrotasks();

    let resyncPromise!: Promise<void>;
    await act(async () => {
      resyncPromise = resyncMachineFlockRows(runtime, machineId, {
        refreshedCapability: { configId, value: capability },
      });
      await Promise.resolve();
    });

    const capabilityRowId = serializeMachineFlockKey(machineFlockKeys.acpCapability(configId));
    expect(updates.at(-1)?.[capabilityRowId]?.value).toEqual(capability);

    await act(async () => {
      syncGate.resolve();
      await resyncPromise;
    });
  });

  it('resolves ACP capabilities from Machine Flock over legacy machine meta', async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

    const store = createStore();
    const workspaceId = 'workspace-resolved-machine-test' as WorkspaceId;
    const workspaceSlug = 'workspace-resolved-machine-test';
    const machineId = 'machine-resolved-machine-test' as MachineId;
    const configId = 'config-resolved-machine-test' as AgentConfigId;
    const capabilityRow = {
      key: machineFlockKeys.acpCapability(configId),
      value: {
        cliType: 'builtin',
        agentType: 'codex',
        cacheVersion: ACP_CAPABILITY_CACHE_VERSION,
        provenance: 'runtime',
        sourceVersion: 'builtin-codex-acp:1.3.0+codex:test',
        modes: [],
        models: [],
        sessionFork: true,
        fetchedAt: 2,
      },
    } as const;
    const scan = vi.fn(({ prefix }: { prefix?: readonly unknown[] } = {}) =>
      !prefix || prefix.every((part, index) => capabilityRow.key[index] === part)
        ? [capabilityRow]
        : []
    );
    const openFlockDoc = vi.fn(async () => ({
      flock: {
        scan,
        subscribe: vi.fn(() => vi.fn()),
      },
      syncOnce: vi.fn(async () => ({
        ok: true,
        transports: [{ transportId: 'cloud', ok: true, failures: [] }],
      })),
      joinRoom: vi.fn(async () => {
        const binding = {
          transportId: 'cloud',
          status: 'joined' as const,
          onStatusChange: vi.fn(() => vi.fn()),
          firstSyncedWithRemote: Promise.resolve(),
          waitUntilSynced: async () => undefined,
          rejoin: async () => undefined,
        };
        return {
          unsubscribe: vi.fn(),
          firstSyncedWithRemote: Promise.resolve(),
          transportIds: () => ['cloud'],
          subscription: () => binding,
          subscriptions: () => [binding],
        };
      }),
    }));

    store.set(runtimeAtom, {
      workspaceId,
      workspaceSlug,
      repo: { openFlockDoc },
    } as unknown as WorkspaceRuntime);
    store.set(currentWorkspaceIdAtom, workspaceId);
    store.set(currentWorkspaceSlugAtom, workspaceSlug);
    store.set(machineMetaCacheAtom, {
      [getMachineRoomId(machineId)]: {
        id: machineId,
        name: 'Machine',
        cliVersion: '',
        os: '',
        sessions: [],
        acpCapabilities: {
          [configId]: {
            cliType: 'builtin',
            agentType: 'codex',
            cacheVersion: 3,
            modes: [],
            models: [],
            fetchedAt: 1,
          },
        },
      },
    } as unknown as Record<string, MachineMeta>);

    const updates: Array<MachineViewMeta | null> = [];
    render(
      createElement(
        Provider,
        { store },
        createElement(ResolvedMachineProbe, {
          machineId,
          onMachine: (machine) => updates.push(machine),
        })
      )
    );

    await flushMicrotasks();

    expect(updates.at(-1)?.acpCapabilities?.[configId]).toEqual(capabilityRow.value);
  });

  it('reads cached rows without joining rooms for machines outside the remote allowlist', async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

    const store = createStore();
    const workspaceId = 'workspace-machine-flock-offline-test' as WorkspaceId;
    const workspaceSlug = 'workspace-machine-flock-offline-test';
    const machineId = 'machine-machine-flock-offline-test';
    const dotlodyPath = '/Users/offline/.lody';
    const dotlodyPathRowId = serializeMachineFlockKey(machineFlockKeys.dotlodyPath());
    const joinRoom = vi.fn();
    const openFlockDoc = vi.fn(async () => ({
      flock: {
        scan: vi.fn(() => [{ key: machineFlockKeys.dotlodyPath(), value: dotlodyPath }]),
        subscribe: vi.fn(() => vi.fn()),
      },
      syncOnce: vi.fn(),
      joinRoom,
    }));

    store.set(runtimeAtom, {
      workspaceId,
      workspaceSlug,
      repo: { openFlockDoc },
    } as unknown as WorkspaceRuntime);
    store.set(currentWorkspaceIdAtom, workspaceId);
    store.set(currentWorkspaceSlugAtom, workspaceSlug);

    const updates: MachineFlockRowMap[] = [];
    render(
      createElement(
        Provider,
        { store },
        createElement(RowsProbe, {
          machineId,
          remoteMachineIds: [],
          onRows: (rows) => updates.push(rows),
        })
      )
    );

    await flushMicrotasks();

    expect(joinRoom).not.toHaveBeenCalled();
    expect(updates.at(-1)?.[dotlodyPathRowId]?.value).toBe(dotlodyPath);
  });

  it('does not let resync mark a task ready after its initial setup failed', async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

    const store = createStore();
    const workspaceId = 'workspace-machine-flock-failed-task-test' as WorkspaceId;
    const workspaceSlug = 'workspace-machine-flock-failed-task-test';
    const machineId = 'machine-machine-flock-failed-task-test' as MachineId;
    const { joinRoom } = liveRoom(Promise.resolve());
    const handle = {
      flock: {
        scan: vi.fn(() => []),
        subscribe: vi.fn(() => vi.fn()),
      },
      syncOnce: vi.fn(async () => ({
        ok: true,
        transports: [{ transportId: 'cloud', ok: true, failures: [] }],
      })),
      joinRoom,
    };
    const openFlockDoc = vi
      .fn()
      .mockRejectedValueOnce(new Error('initial open failed'))
      .mockResolvedValue(handle);
    const runtime = {
      workspaceId,
      workspaceSlug,
      repo: { openFlockDoc },
    } as unknown as WorkspaceRuntime;

    store.set(runtimeAtom, runtime);
    store.set(currentWorkspaceIdAtom, workspaceId);
    store.set(currentWorkspaceSlugAtom, workspaceSlug);

    const readinessUpdates: boolean[] = [];
    render(
      createElement(
        Provider,
        { store },
        createElement(RowsStateProbe, {
          machineId,
          onRemoteSynced: (remoteSynced) => readinessUpdates.push(remoteSynced),
        })
      )
    );
    await flushMicrotasks();
    expect(readinessUpdates.at(-1)).toBe(false);

    await resyncMachineFlockRows(runtime, machineId, { requireRemoteSync: true });
    await flushMicrotasks();

    expect(handle.syncOnce).toHaveBeenCalledTimes(1);
    expect(readinessUpdates.at(-1)).toBe(false);
    expect(joinRoom).not.toHaveBeenCalled();
  });

  it('requires a new catchup when an online scope returns after going offline', async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

    const store = createStore();
    const workspaceId = 'workspace-machine-flock-scope-generation-test' as WorkspaceId;
    const workspaceSlug = 'workspace-machine-flock-scope-generation-test';
    const machineId = 'machine-machine-flock-scope-generation-test' as MachineId;
    const firstSync = deferred();
    const secondSync = deferred();
    const firstRoom = liveRoom(firstSync.promise);
    const secondRoom = liveRoom(secondSync.promise);
    const joinRoom = vi
      .fn()
      .mockImplementationOnce(() => firstRoom.joinRoom())
      .mockImplementationOnce(() => secondRoom.joinRoom());
    const openFlockDoc = vi.fn(async () => ({
      flock: {
        scan: vi.fn(() => []),
        subscribe: vi.fn(() => vi.fn()),
      },
      syncOnce: vi.fn(async () => undefined),
      joinRoom,
    }));

    store.set(runtimeAtom, {
      workspaceId,
      workspaceSlug,
      repo: { openFlockDoc },
    } as unknown as WorkspaceRuntime);
    store.set(currentWorkspaceIdAtom, workspaceId);
    store.set(currentWorkspaceSlugAtom, workspaceSlug);

    const readinessUpdates: boolean[] = [];
    const probe = (remoteMachineIds: readonly MachineId[]) =>
      createElement(
        Provider,
        { store },
        createElement(RowsStateProbe, {
          machineId,
          remoteMachineIds,
          onRemoteSynced: (remoteSynced) => readinessUpdates.push(remoteSynced),
        })
      );

    render(probe([machineId]));
    await flushMicrotasks();
    expect(joinRoom).toHaveBeenCalledTimes(1);

    firstSync.resolve();
    await flushMicrotasks();
    expect(readinessUpdates.at(-1)).toBe(true);

    act(() => root?.render(probe([])));
    await flushMicrotasks();
    expect(readinessUpdates.at(-1)).toBe(false);

    act(() => root?.render(probe([machineId])));
    await flushMicrotasks();
    expect(joinRoom).toHaveBeenCalledTimes(2);
    expect(readinessUpdates.at(-1)).toBe(false);

    secondSync.resolve();
    await flushMicrotasks();
    expect(readinessUpdates.at(-1)).toBe(true);
  });

  it('requires a fresh catchup after re-entry while another consumer holds the room', async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

    const store = createStore();
    const workspaceId = 'workspace-machine-flock-shared-scope-test' as WorkspaceId;
    const workspaceSlug = 'workspace-machine-flock-shared-scope-test';
    const machineId = 'machine-machine-flock-shared-scope-test' as MachineId;
    const refreshSync = deferred();
    const { joinRoom } = liveRoom(Promise.resolve());
    const syncOnce = vi.fn(async () => {
      await refreshSync.promise;
      return { ok: true, transports: [{ transportId: 'cloud', ok: true, failures: [] }] };
    });
    const openFlockDoc = vi.fn(async () => ({
      flock: {
        scan: vi.fn(() => []),
        subscribe: vi.fn(() => vi.fn()),
      },
      syncOnce,
      joinRoom,
    }));

    store.set(runtimeAtom, {
      workspaceId,
      workspaceSlug,
      repo: { openFlockDoc },
    } as unknown as WorkspaceRuntime);
    store.set(currentWorkspaceIdAtom, workspaceId);
    store.set(currentWorkspaceSlugAtom, workspaceSlug);

    const readinessUpdates: boolean[] = [];
    const probe = (remoteMachineIds: readonly MachineId[]) =>
      createElement(
        Provider,
        { store },
        createElement(
          Fragment,
          null,
          createElement(RowsProbe, {
            key: 'room-holder',
            machineId,
            onRows: () => undefined,
          }),
          createElement(RowsStateProbe, {
            key: 'presence-aware',
            machineId,
            remoteMachineIds,
            onRemoteSynced: (remoteSynced) => readinessUpdates.push(remoteSynced),
          })
        )
      );

    render(probe([machineId]));
    await flushMicrotasks();
    expect(joinRoom).toHaveBeenCalledTimes(1);
    expect(readinessUpdates.at(-1)).toBe(true);

    act(() => root?.render(probe([])));
    await flushMicrotasks();
    expect(readinessUpdates.at(-1)).toBe(false);

    act(() => root?.render(probe([machineId])));
    await flushMicrotasks();
    expect(joinRoom).toHaveBeenCalledTimes(1);
    expect(syncOnce).toHaveBeenCalledTimes(1);
    expect(readinessUpdates.at(-1)).toBe(false);

    refreshSync.resolve();
    await flushMicrotasks();
    expect(readinessUpdates.at(-1)).toBe(true);
  });

  it('does not carry remote readiness across a Jotai store switch', async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

    const firstStore = createStore();
    const secondStore = createStore();
    const workspaceId = 'workspace-machine-flock-store-switch-test' as WorkspaceId;
    const workspaceSlug = 'workspace-machine-flock-store-switch-test';
    const machineId = 'machine-machine-flock-store-switch-test' as MachineId;
    const secondSync = deferred();
    const firstRoom = liveRoom(Promise.resolve());
    const secondRoom = liveRoom(secondSync.promise);
    const joinRoom = vi
      .fn()
      .mockImplementationOnce(() => firstRoom.joinRoom())
      .mockImplementationOnce(() => secondRoom.joinRoom());
    const runtime = {
      workspaceId,
      workspaceSlug,
      repo: {
        openFlockDoc: vi.fn(async () => ({
          flock: {
            scan: vi.fn(() => []),
            subscribe: vi.fn(() => vi.fn()),
          },
          syncOnce: vi.fn(async () => ({
            ok: true,
            transports: [{ transportId: 'cloud', ok: true, failures: [] }],
          })),
          joinRoom,
        })),
      },
    } as unknown as WorkspaceRuntime;
    for (const store of [firstStore, secondStore]) {
      store.set(runtimeAtom, runtime);
      store.set(currentWorkspaceIdAtom, workspaceId);
      store.set(currentWorkspaceSlugAtom, workspaceSlug);
    }

    const firstUpdates: boolean[] = [];
    const secondUpdates: boolean[] = [];
    const probe = (store: ReturnType<typeof createStore>, updates: boolean[]) =>
      createElement(
        Provider,
        { store },
        createElement(RowsStateProbe, {
          machineId,
          onRemoteSynced: (remoteSynced) => updates.push(remoteSynced),
        })
      );

    render(probe(firstStore, firstUpdates));
    await flushMicrotasks();
    expect(firstUpdates.at(-1)).toBe(true);

    act(() => root?.render(probe(secondStore, secondUpdates)));
    await flushMicrotasks();

    expect(secondUpdates[0]).toBe(false);
    expect(secondUpdates).not.toContain(true);
  });

  it('syncs again when a fresh runtime opens the same machine flock doc', async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

    const workspaceId = 'workspace-machine-flock-fresh-runtime-test' as WorkspaceId;
    const workspaceSlug = 'workspace-machine-flock-fresh-runtime-test';
    const machineId = 'machine-machine-flock-fresh-runtime-test';
    const dotlodyPathRowId = serializeMachineFlockKey(machineFlockKeys.dotlodyPath());

    const firstStore = createStore();
    let firstRemoteVisible = false;
    const firstChanges = flockChanges();
    const firstSyncOnce = vi.fn(async () => {
      firstRemoteVisible = true;
      firstChanges.imported();
    });
    const { joinRoom: firstJoinRoom } = liveRoom(Promise.resolve(), () => {
      firstRemoteVisible = true;
      firstChanges.imported();
    });
    const firstOpenFlockDoc = vi.fn(async () => ({
      flock: {
        scan: vi.fn(() =>
          firstRemoteVisible
            ? [{ key: machineFlockKeys.dotlodyPath(), value: '/Users/first/.lody' }]
            : []
        ),
        subscribe: firstChanges.subscribe,
      },
      syncOnce: firstSyncOnce,
      joinRoom: firstJoinRoom,
    }));

    firstStore.set(runtimeAtom, {
      workspaceId,
      workspaceSlug,
      repo: { openFlockDoc: firstOpenFlockDoc },
    } as unknown as WorkspaceRuntime);
    firstStore.set(currentWorkspaceIdAtom, workspaceId);
    firstStore.set(currentWorkspaceSlugAtom, workspaceSlug);

    const firstUpdates: MachineFlockRowMap[] = [];
    render(
      createElement(
        Provider,
        { store: firstStore },
        createElement(RowsProbe, {
          machineId,
          onRows: (rows) => firstUpdates.push(rows),
        })
      )
    );

    await flushMicrotasks();

    expect(firstSyncOnce).not.toHaveBeenCalled();
    expect(firstJoinRoom).toHaveBeenCalledTimes(1);
    expect(firstUpdates.at(-1)?.[dotlodyPathRowId]?.value).toBe('/Users/first/.lody');

    unmountCurrentRoot();

    const secondStore = createStore();
    let secondRemoteVisible = false;
    const secondChanges = flockChanges();
    const secondSyncOnce = vi.fn(async () => {
      secondRemoteVisible = true;
      secondChanges.imported();
    });
    const { joinRoom: secondJoinRoom } = liveRoom(Promise.resolve(), () => {
      secondRemoteVisible = true;
      secondChanges.imported();
    });
    const secondOpenFlockDoc = vi.fn(async () => ({
      flock: {
        scan: vi.fn(() =>
          secondRemoteVisible
            ? [{ key: machineFlockKeys.dotlodyPath(), value: '/Users/second/.lody' }]
            : []
        ),
        subscribe: secondChanges.subscribe,
      },
      syncOnce: secondSyncOnce,
      joinRoom: secondJoinRoom,
    }));

    secondStore.set(runtimeAtom, {
      workspaceId,
      workspaceSlug,
      repo: { openFlockDoc: secondOpenFlockDoc },
    } as unknown as WorkspaceRuntime);
    secondStore.set(currentWorkspaceIdAtom, workspaceId);
    secondStore.set(currentWorkspaceSlugAtom, workspaceSlug);

    const secondUpdates: MachineFlockRowMap[] = [];
    render(
      createElement(
        Provider,
        { store: secondStore },
        createElement(RowsProbe, {
          machineId,
          onRows: (rows) => secondUpdates.push(rows),
        })
      )
    );

    await flushMicrotasks();

    expect(secondSyncOnce).not.toHaveBeenCalled();
    expect(secondJoinRoom).toHaveBeenCalledTimes(1);
    expect(secondUpdates.at(-1)?.[dotlodyPathRowId]?.value).toBe('/Users/second/.lody');
  });

  it('keeps last shared rows when reopening the machine flock doc fails', async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

    const store = createStore();
    const workspaceId = 'workspace-machine-flock-open-failure-test' as WorkspaceId;
    const workspaceSlug = 'workspace-machine-flock-open-failure-test';
    const machineId = 'machine-machine-flock-open-failure-test';
    const dotlodyPath = '/Users/open-failure/.lody';
    const dotlodyPathRowId = serializeMachineFlockKey(machineFlockKeys.dotlodyPath());
    let remoteVisible = false;
    const changes = flockChanges();
    const syncOnce = vi.fn(async () => {
      remoteVisible = true;
      changes.imported();
      return { ok: true, transports: [{ transportId: 'cloud', ok: true, failures: [] }] };
    });
    const { joinRoom } = liveRoom(Promise.resolve(), () => {
      remoteVisible = true;
      changes.imported();
    });
    const openFlockDoc = vi.fn(async () => ({
      flock: {
        scan: vi.fn(() =>
          remoteVisible ? [{ key: machineFlockKeys.dotlodyPath(), value: dotlodyPath }] : []
        ),
        subscribe: changes.subscribe,
      },
      syncOnce,
      joinRoom,
    }));

    store.set(runtimeAtom, {
      workspaceId,
      workspaceSlug,
      repo: { openFlockDoc },
    } as unknown as WorkspaceRuntime);
    store.set(currentWorkspaceIdAtom, workspaceId);
    store.set(currentWorkspaceSlugAtom, workspaceSlug);

    const updates: MachineFlockRowMap[] = [];
    render(
      createElement(
        Provider,
        { store },
        createElement(RowsProbe, {
          machineId,
          onRows: (rows) => updates.push(rows),
        })
      )
    );

    await flushMicrotasks();

    expect(updates.at(-1)?.[dotlodyPathRowId]?.value).toBe(dotlodyPath);

    const failingOpenFlockDoc = vi.fn(async () => {
      throw new Error('open failed');
    });
    act(() => {
      store.set(runtimeAtom, {
        workspaceId,
        workspaceSlug,
        repo: { openFlockDoc: failingOpenFlockDoc },
      } as unknown as WorkspaceRuntime);
    });
    await flushMicrotasks();

    expect(failingOpenFlockDoc).toHaveBeenCalledWith(`${workspaceId}:mf:${machineId}`);
    expect(updates.at(-1)?.[dotlodyPathRowId]?.value).toBe(dotlodyPath);
  });

  it('merges remote catchup rows without removing local agent configs', async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

    const store = createStore();
    const workspaceId = 'workspace-machine-flock-merge-sync-test' as WorkspaceId;
    const workspaceSlug = 'workspace-machine-flock-merge-sync-test';
    const machineId = 'machine-machine-flock-merge-sync-test' as MachineId;
    const agentId = 'agent-machine-flock-merge-sync-test' as AgentConfigId;
    const agentRowId = serializeMachineFlockKey(machineFlockKeys.agentConfig(agentId));
    const dotlodyPath = '/Users/merge-sync/.lody';
    const dotlodyPathRowId = serializeMachineFlockKey(machineFlockKeys.dotlodyPath());
    const syncDeferred = deferred();
    let remoteVisible = false;
    const localAgentConfig: AgentConfigMeta = {
      id: agentId,
      machineId,
      name: 'Local ACP Provider',
      description: undefined,
      cliType: 'custom',
      agentType: 'custom-local-acp',
      customAcp: { command: 'node', args: ['server.js'] },
      env: {},
      prompt: '',
    };
    const scan = vi.fn(() =>
      remoteVisible ? [{ key: machineFlockKeys.dotlodyPath(), value: dotlodyPath }] : []
    );
    const syncOnce = vi.fn(async () => undefined);
    const changes = flockChanges();
    const { joinRoom } = liveRoom(
      syncDeferred.promise.then(() => {
        remoteVisible = true;
        changes.imported();
      })
    );
    const openFlockDoc = vi.fn(async () => ({
      flock: {
        scan,
        subscribe: changes.subscribe,
      },
      syncOnce,
      joinRoom,
    }));

    store.set(runtimeAtom, {
      workspaceId,
      workspaceSlug,
      repo: { openFlockDoc },
    } as unknown as WorkspaceRuntime);
    store.set(currentWorkspaceIdAtom, workspaceId);
    store.set(currentWorkspaceSlugAtom, workspaceSlug);

    const updates: MachineFlockRowMap[] = [];
    render(
      createElement(
        Provider,
        { store },
        createElement(RowsProbe, {
          machineId,
          onRows: (rows) => updates.push(rows),
        })
      )
    );

    await flushMicrotasks();

    expect(syncOnce).not.toHaveBeenCalled();
    expect(joinRoom).toHaveBeenCalledTimes(1);

    act(() => {
      store.set(setMachineFlockRowsForMachineAtom, {
        workspaceId,
        machineId,
        rows: {
          [agentRowId]: {
            key: machineFlockKeys.agentConfig(agentId),
            value: localAgentConfig,
          },
        },
        mode: 'merge',
      });
    });

    expect(updates.at(-1)?.[agentRowId]?.value).toEqual(localAgentConfig);

    await act(async () => {
      syncDeferred.resolve();
      await syncDeferred.promise;
    });
    await flushMicrotasks();

    expect(updates.at(-1)?.[agentRowId]?.value).toEqual(localAgentConfig);
    expect(updates.at(-1)?.[dotlodyPathRowId]?.value).toBe(dotlodyPath);
  });
});

describe('session ACP catalogs from Machine Flock', () => {
  it('tracks the exact Provider extension selection for models and commands', async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const store = createStore();
    const workspaceId = 'workspace-pi-selectors' as WorkspaceId;
    const machineId = 'machine-pi-selectors' as MachineId;
    const configId = 'pi-selectors' as AgentConfigId;
    let config: AgentConfigMeta = {
      id: configId,
      machineId,
      name: 'Pi',
      cliType: 'builtin',
      agentType: 'pi',
      env: {},
      runtimeOverrides: { piExtensions: ['/fixture/plugin.ts'] },
    };
    let capability: AcpCapabilityCacheEntry = {
      cliType: 'builtin',
      agentType: 'pi',
      cacheVersion: ACP_CAPABILITY_CACHE_VERSION,
      provenance: 'runtime',
      modes: [],
      models: [{ modelId: 'fixture/model', name: 'Fixture' }],
      sourceVersion: `builtin-pi:test${getBuiltinRuntimeOverrideSourceVersionSuffix(config.runtimeOverrides)}`,
      availableCommands: [{ name: 'fixture', description: 'Fixture command' }],
      sessionFork: true,
      sessionForkWorktree: true,
      fetchedAt: 1,
    };
    const rows = (): MachineFlockRowMap =>
      Object.fromEntries(
        [
          { key: machineFlockKeys.agentConfig(configId), value: config },
          { key: machineFlockKeys.acpCapability(configId), value: capability },
        ].map((row) => [serializeMachineFlockKey(row.key), row])
      );
    const runtime = {
      workspaceId,
      workspaceSlug: workspaceId,
      repo: {
        openFlockDoc: async () => ({
          flock: {
            scan: ({ prefix }: { prefix?: readonly unknown[] } = {}) =>
              Object.values(rows()).filter(
                (row) => !prefix || prefix.every((part, i) => row.key[i] === part)
              ),
            subscribe: () => () => {},
          },
          joinRoom: liveRoom().joinRoom,
        }),
      },
    } as unknown as WorkspaceRuntime;
    store.set(runtimeAtom, runtime);
    store.set(currentWorkspaceIdAtom, workspaceId);
    store.set(currentWorkspaceSlugAtom, workspaceId);
    store.set(machineMetaCacheAtom, {
      [getMachineRoomId(machineId)]: {
        id: machineId,
        name: 'Pi machine',
        cliVersion: '',
        os: '',
        sessions: [],
        protocolCapabilities: { sessionForkNewSession: 1 },
      },
    } as unknown as Record<string, MachineMeta>);
    function Composer() {
      const { modelOptions, availableCommands, sessionMachine } = useSessionAcpSelectorContext({
        machineId,
        configId,
        cliType: 'builtin',
        agentType: 'pi',
      });
      const { canForkSession, canForkSessionToWorktree, canForkSessionToNewSession } =
        useSessionForkCapabilities(machineId, sessionMachine?.acpCapabilities, sessionMachine);
      const target = {
        machineId,
        agentConfigId: configId,
        cliType: 'builtin',
        agentType: 'pi',
        acpSessionId: '/fixture/session.jsonl',
        project: { kind: 'github' },
      } as SessionMeta;
      const chatTarget = {
        machineId,
        agentConfigId: configId,
        cliType: 'builtin',
        agentType: 'pi',
        acpSessionId: '/fixture/session.jsonl',
      } as SessionMeta;
      const localNonWorktreeTarget = {
        machineId,
        agentConfigId: configId,
        cliType: 'builtin',
        agentType: 'pi',
        acpSessionId: '/fixture/session.jsonl',
        isWorktree: false,
        project: { kind: 'local', localProjectId: 'proj-1', name: 'Demo', useWorktree: false },
      } as SessionMeta;
      const localWorktreeRoot = {
        machineId,
        agentConfigId: configId,
        cliType: 'builtin',
        agentType: 'pi',
        acpSessionId: '/fixture/session.jsonl',
        isWorktree: true,
        project: { kind: 'local', localProjectId: 'proj-1', name: 'Demo', useWorktree: true },
      } as SessionMeta;
      const childOfWorktree = {
        ...localNonWorktreeTarget,
        parentSessionId: 'root-wt',
      } as SessionMeta;
      return createElement(
        'output',
        null,
        JSON.stringify({
          models: modelOptions.map((option) => option.value),
          commands: availableCommands.map((command) => command.name),
          fork: canForkSession(target),
          worktreeFork: canForkSessionToWorktree(target),
          newSessionForkGitHub: canForkSessionToNewSession(target),
          newSessionForkChat: canForkSessionToNewSession(chatTarget),
          newSessionForkLocalDir: canForkSessionToNewSession(localNonWorktreeTarget),
          worktreeForkLocalDir: canForkSessionToWorktree(localNonWorktreeTarget),
          newSessionForkLocalWorktree: canForkSessionToNewSession(localWorktreeRoot),
          newSessionForkChildOfWorktree: canForkSessionToNewSession(
            childOfWorktree,
            localWorktreeRoot
          ),
          newSessionForkChildWithoutRoot: canForkSessionToNewSession(childOfWorktree, null),
        })
      );
    }
    render(createElement(Provider, { store }, createElement(Composer)));
    await flushMicrotasks();
    const expectCatalog = (visible: boolean, legacyDaemon = false) =>
      expect(JSON.parse(container?.textContent ?? '{}')).toEqual({
        models: visible ? ['fixture/model'] : [],
        commands: visible ? ['fixture'] : [],
        fork: visible,
        worktreeFork: visible,
        newSessionForkGitHub: false,
        newSessionForkChat: visible && !legacyDaemon,
        newSessionForkLocalDir: visible && !legacyDaemon,
        worktreeForkLocalDir: visible,
        newSessionForkLocalWorktree: false,
        newSessionForkChildOfWorktree: false,
        newSessionForkChildWithoutRoot: false,
      });
    const publish = async () => {
      await act(async () => {
        store.set(setMachineFlockRowsForMachineAtom, { workspaceId, machineId, rows: rows() });
      });
    };
    expectCatalog(true);
    // Provider changes reach the mounted composer before a replacement probe.
    config = { ...config, runtimeOverrides: { piExtensions: ['/fixture/other.ts'] } };
    await publish();
    expectCatalog(false);
    capability = {
      ...capability,
      sourceVersion: `builtin-pi:test${getBuiltinRuntimeOverrideSourceVersionSuffix(config.runtimeOverrides)}`,
    };
    await publish();
    expectCatalog(true);
    config = { ...config, runtimeOverrides: undefined };
    await publish();
    expectCatalog(false);
    capability = { ...capability, sourceVersion: 'builtin-pi:test' };
    act(() => {
      applyRefreshedCapability(runtime, machineId, {
        configId,
        value: capability,
      });
    });
    await flushMicrotasks();
    expectCatalog(true);
    await publish();
    expectCatalog(true);
    // Legacy daemons without `sessionForkNewSession` hide standalone new-session forks.
    await act(async () => {
      store.set(machineMetaCacheAtom, {
        [getMachineRoomId(machineId)]: {
          id: machineId,
          name: 'Pi machine',
          cliVersion: '',
          os: '',
          sessions: [],
        },
      } as unknown as Record<string, MachineMeta>);
    });
    expectCatalog(true, true);
    await act(async () => {
      store.set(machineMetaCacheAtom, {
        [getMachineRoomId(machineId)]: {
          id: machineId,
          name: 'Pi machine',
          cliVersion: '',
          os: '',
          sessions: [],
          protocolCapabilities: { sessionForkNewSession: 1 },
        },
      } as unknown as Record<string, MachineMeta>);
    });
    expectCatalog(true);
    for (const mismatch of [
      { machineId: 'another-machine' as MachineId },
      { agentType: 'codex' },
      { cliType: 'registry' as const },
    ]) {
      const matching = config;
      config = { ...matching, ...mismatch };
      await publish();
      expectCatalog(false);
      config = matching;
    }
    // A missing bound Provider cannot borrow another Pi Provider's catalog.
    await act(async () => {
      const remaining = rows();
      delete remaining[serializeMachineFlockKey(machineFlockKeys.agentConfig(configId))];
      store.set(setMachineFlockRowsForMachineAtom, { workspaceId, machineId, rows: remaining });
    });
    expectCatalog(false);
  });
});

describe('Machine Flock Phase 0 optimizations', () => {
  it('does not trigger syncOnce when a presenceAware consumer joins an already-settled unscoped room', async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

    const store = createStore();
    const workspaceId = 'workspace-no-initial-lease-catchup' as WorkspaceId;
    const workspaceSlug = 'workspace-no-initial-lease-catchup';
    const machineId = 'machine-no-initial-lease-catchup' as MachineId;
    const { joinRoom } = liveRoom(Promise.resolve());
    const syncOnce = vi.fn(async () => ({
      ok: true,
      transports: [{ transportId: 'cloud', ok: true, failures: [] }],
    }));
    const openFlockDoc = vi.fn(async () => ({
      flock: {
        scan: vi.fn(() => []),
        subscribe: vi.fn(() => vi.fn()),
      },
      syncOnce,
      joinRoom,
    }));

    store.set(runtimeAtom, {
      workspaceId,
      workspaceSlug,
      repo: { openFlockDoc },
    } as unknown as WorkspaceRuntime);
    store.set(currentWorkspaceIdAtom, workspaceId);
    store.set(currentWorkspaceSlugAtom, workspaceSlug);

    const probe = (remoteMachineIds: readonly MachineId[]) =>
      createElement(
        Provider,
        { store },
        createElement(
          Fragment,
          null,
          createElement(RowsProbe, {
            key: 'unscoped',
            machineId,
            onRows: () => undefined,
          }),
          createElement(RowsStateProbe, {
            key: 'presence-aware',
            machineId,
            remoteMachineIds,
            onRemoteSynced: () => undefined,
          })
        )
      );

    render(probe([]));
    await flushMicrotasks();
    expect(joinRoom).toHaveBeenCalledTimes(1);
    expect(syncOnce).not.toHaveBeenCalled();

    act(() => root?.render(probe([machineId])));
    await flushMicrotasks();
    expect(joinRoom).toHaveBeenCalledTimes(1);
    expect(syncOnce).not.toHaveBeenCalled();
  });

  it('applies refreshed ACP capability into overlay with zero flock open or sync I/O', async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

    const store = createStore();
    const workspaceId = 'workspace-apply-capability-zero-io' as WorkspaceId;
    const workspaceSlug = 'workspace-apply-capability-zero-io';
    const machineId = 'machine-apply-capability-zero-io' as MachineId;
    const configId = 'config-apply-capability-zero-io' as AgentConfigId;
    const openFlockDoc = vi.fn(async () => ({
      flock: {
        scan: vi.fn(() => []),
        subscribe: vi.fn(() => vi.fn()),
      },
      syncOnce: vi.fn(async () => ({ ok: true, transports: [] })),
      joinRoom: liveRoom(Promise.resolve()).joinRoom,
    }));
    const runtime = {
      workspaceId,
      workspaceSlug,
      repo: { openFlockDoc },
    } as unknown as WorkspaceRuntime;

    store.set(runtimeAtom, runtime);
    store.set(currentWorkspaceIdAtom, workspaceId);
    store.set(currentWorkspaceSlugAtom, workspaceSlug);

    const updates: MachineFlockRowMap[] = [];
    render(
      createElement(
        Provider,
        { store },
        createElement(RowsProbe, {
          machineId,
          syncRemote: false,
          onRows: (rows) => updates.push(rows),
        })
      )
    );
    await flushMicrotasks();
    const callsBefore = openFlockDoc.mock.calls.length;

    const capability: AcpCapabilityCacheEntry = {
      cliType: 'builtin',
      agentType: 'claude',
      cacheVersion: ACP_CAPABILITY_CACHE_VERSION,
      provenance: 'runtime',
      sourceVersion: 'builtin:claude:1',
      modes: [{ id: 'default', name: 'Default' }],
      models: [{ modelId: 'claude-sonnet', name: 'Claude Sonnet' }],
      configOptions: [],
      fetchedAt: 100,
    };

    act(() => {
      applyRefreshedCapability(runtime, machineId, {
        configId,
        value: capability,
      });
    });
    await flushMicrotasks();

    expect(openFlockDoc.mock.calls.length).toBe(callsBefore);
    const keyId = serializeMachineFlockKey(machineFlockKeys.acpCapability(configId));
    expect(updates.at(-1)?.[keyId]?.value).toEqual(capability);
  });

  it('waitForActiveMachineFlockRoomSync awaits active live room sync and returns false when absent or timed out', async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

    const store = createStore();
    const workspaceId = 'workspace-wait-active-room' as WorkspaceId;
    const workspaceSlug = 'workspace-wait-active-room';
    const machineId = 'machine-wait-active-room' as MachineId;
    const missingMachineId = 'machine-not-joined' as MachineId;
    const firstSync = deferred();
    const { joinRoom } = liveRoom(firstSync.promise);
    const runtime = {
      workspaceId,
      workspaceSlug,
      repo: {
        openFlockDoc: vi.fn(async () => ({
          flock: { scan: vi.fn(() => []), subscribe: vi.fn(() => vi.fn()) },
          syncOnce: vi.fn(),
          joinRoom,
        })),
      },
    } as unknown as WorkspaceRuntime;

    expect(
      await waitForActiveMachineFlockRoomSync(runtime, missingMachineId, { timeoutMs: 50 })
    ).toBe(false);

    store.set(runtimeAtom, runtime);
    store.set(currentWorkspaceIdAtom, workspaceId);
    store.set(currentWorkspaceSlugAtom, workspaceSlug);

    render(
      createElement(
        Provider,
        { store },
        createElement(RowsProbe, {
          machineId,
          onRows: () => undefined,
        })
      )
    );
    await flushMicrotasks();

    expect(await waitForActiveMachineFlockRoomSync(runtime, machineId, { timeoutMs: 10 })).toBe(
      false
    );

    const waiting = waitForActiveMachineFlockRoomSync(runtime, machineId, { timeoutMs: 5000 });
    firstSync.resolve();
    await expect(waiting).resolves.toBe(true);
  });

  it('preserves fresher applyRefreshedCapability override across unmounted startup and subsequent handle.flock local reads', async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

    const store = createStore();
    const workspaceId = 'workspace-override-fresher' as WorkspaceId;
    const workspaceSlug = 'workspace-override-fresher';
    const machineId = 'machine-override-fresher' as MachineId;
    const configId = 'config-override-fresher' as AgentConfigId;
    const staleCap: AcpCapabilityCacheEntry = {
      cliType: 'builtin',
      agentType: 'claude',
      cacheVersion: ACP_CAPABILITY_CACHE_VERSION,
      provenance: 'runtime',
      sourceVersion: 'builtin:claude:old',
      modes: [{ id: 'old', name: 'Old' }],
      models: [{ modelId: 'claude-old', name: 'Claude Old' }],
      configOptions: [],
      fetchedAt: 10,
    };
    const freshCap: AcpCapabilityCacheEntry = {
      cliType: 'builtin',
      agentType: 'claude',
      cacheVersion: ACP_CAPABILITY_CACHE_VERSION,
      provenance: 'runtime',
      sourceVersion: 'builtin:claude:new',
      modes: [{ id: 'new', name: 'New' }],
      models: [{ modelId: 'claude-new', name: 'Claude New' }],
      configOptions: [],
      fetchedAt: 200,
    };
    const keyId = serializeMachineFlockKey(machineFlockKeys.acpCapability(configId));

    const openFlockDoc = vi.fn(async () => ({
      flock: {
        scan: vi.fn(() => [
          {
            key: machineFlockKeys.acpCapability(configId),
            value: staleCap,
          },
        ]),
        subscribe: vi.fn(() => vi.fn()),
      },
      syncOnce: vi.fn(async () => ({ ok: true, transports: [] })),
      joinRoom: liveRoom(Promise.resolve()).joinRoom,
    }));
    const runtime = {
      workspaceId,
      workspaceSlug,
      repo: { openFlockDoc },
    } as unknown as WorkspaceRuntime;

    store.set(runtimeAtom, runtime);
    store.set(currentWorkspaceIdAtom, workspaceId);
    store.set(currentWorkspaceSlugAtom, workspaceSlug);

    applyRefreshedCapability(runtime, machineId, {
      configId,
      value: freshCap,
    });
    applyRefreshedCapability(runtime, machineId, {
      configId,
      value: staleCap,
    });

    const updates: MachineFlockRowMap[] = [];
    render(
      createElement(
        Provider,
        { store },
        createElement(RowsProbe, {
          machineId,
          families: ['agentConfig', 'acpCapability'],
          syncRemote: false,
          onRows: (rows) => updates.push(rows),
        })
      )
    );
    await flushMicrotasks();

    expect(updates.at(-1)?.[keyId]?.value).toEqual(freshCap);
  });

  it('triggers fresh catchup when presenceAware transitions 0 -> 1 onto a settled but non-joined live room', async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

    const store = createStore();
    const workspaceId = 'workspace-reconnecting-room-catchup' as WorkspaceId;
    const workspaceSlug = 'workspace-reconnecting-room-catchup';
    const machineId = 'machine-reconnecting-room-catchup' as MachineId;
    const catchupDeferred = deferred();
    let bindingStatus: 'joined' | 'reconnecting' = 'joined';
    const unsubscribe = vi.fn();
    const binding = {
      transportId: 'cloud',
      get status() {
        return bindingStatus;
      },
      onStatusChange: vi.fn(() => vi.fn()),
      firstSyncedWithRemote: Promise.resolve(),
      waitUntilSynced: async () => undefined,
      rejoin: async () => undefined,
    };
    const joinRoom = vi.fn(async () => ({
      unsubscribe,
      firstSyncedWithRemote: Promise.resolve(),
      waitUntilSynced: async () => undefined,
      transportIds: () => ['cloud'],
      subscription: () => binding,
      subscriptions: () => [binding],
    }));
    const syncOnce = vi.fn(async () => {
      await catchupDeferred.promise;
      return { ok: true, transports: [{ transportId: 'cloud', ok: true, failures: [] }] };
    });

    store.set(runtimeAtom, {
      workspaceId,
      workspaceSlug,
      repo: {
        openFlockDoc: vi.fn(async () => ({
          flock: {
            scan: vi.fn(() => []),
            subscribe: vi.fn(() => vi.fn()),
          },
          syncOnce,
          joinRoom,
        })),
      },
    } as unknown as WorkspaceRuntime);
    store.set(currentWorkspaceIdAtom, workspaceId);
    store.set(currentWorkspaceSlugAtom, workspaceSlug);

    const readinessUpdates: boolean[] = [];
    render(
      createElement(
        Provider,
        { store },
        createElement(RowsProbe, {
          key: 'unscoped',
          machineId,
          onRows: () => undefined,
        })
      )
    );
    await flushMicrotasks();
    expect(joinRoom).toHaveBeenCalledTimes(1);
    expect(syncOnce).not.toHaveBeenCalled();

    bindingStatus = 'reconnecting';
    act(() => {
      root?.render(
        createElement(
          Provider,
          { store },
          createElement(
            Fragment,
            null,
            createElement(RowsProbe, {
              key: 'unscoped',
              machineId,
              onRows: () => undefined,
            }),
            createElement(RowsStateProbe, {
              key: 'presence-aware',
              machineId,
              remoteMachineIds: [machineId],
              onRemoteSynced: (remoteSynced) => readinessUpdates.push(remoteSynced),
            })
          )
        )
      );
    });
    await flushMicrotasks();

    expect(syncOnce).toHaveBeenCalledTimes(1);
    expect(readinessUpdates.at(-1)).toBe(false);

    catchupDeferred.resolve();
    await flushMicrotasks();
    expect(readinessUpdates.at(-1)).toBe(true);
  });

  it('uses canonical watchMachineFlock without openFlockDoc and falls back only on unsupported', async () => {
    const workspaceId = 'ws-canonical-mf' as WorkspaceId;
    const machineId = 'machine-canon-1' as MachineId;
    const openFlockDoc = vi.fn(async () => {
      throw new Error('should not open flock');
    });
    const close = vi.fn();
    let capturedFamilies: readonly string[] | undefined;

    setCanonicalWorkspaceTransportProvider({
      createHistoryTransport: () => null,
      createWorkspaceDataTransport: () => ({
        readRuntimeState: async () => null,
        watchWorkspaceCatalog: async () => ({ close: vi.fn() }),
        watchMachineFlock: async (_mid, families, onEvent) => {
          capturedFamilies = families;
          onEvent({
            kind: 'snapshot',
            revision: 1,
            consistency: 'live',
            items: [
              {
                kind: 'agentConfig',
                id: 'cfg-canon-1',
                machineId,
                name: 'Claude Canon',
                agentType: 'claude',
                cliType: 'claude',
                enabled: true,
                hasAuth: true,
                updatedAtMs: 100,
                revision: 1,
              },
            ],
          });
          return { close };
        },
        watchSchedules: async () => ({ close: vi.fn() }),
        watchBots: async () => ({ close: vi.fn() }),
        watchInteractions: async () => ({ close: vi.fn() }),
        readSessionMeta: async () => null,
      }),
    });

    try {
      const store = createStore();
      store.set(runtimeAtom, {
        workspaceId,
        workspaceSlug: 'canonical-mf',
        repo: { openFlockDoc },
      } as unknown as WorkspaceRuntime);

      const snapshots: MachineFlockRowMap[] = [];
      const remoteFlags: boolean[] = [];
      const Probe = () => {
        const state = useMachineFlockRowsByMachineIdsState([machineId], {
          families: ['agentConfig'],
        });
        useEffect(() => {
          snapshots.push(state.rowsByMachineId.get(machineId) ?? {});
          remoteFlags.push(state.remoteSyncedMachineIds.has(machineId));
        });
        return null;
      };
      render(createElement(Provider, { store }, createElement(Probe)));
      await flushMicrotasks();

      expect(openFlockDoc).not.toHaveBeenCalled();
      expect(capturedFamilies).toEqual(['agentConfig']);
      const rowKey = serializeMachineFlockKey(
        machineFlockKeys.agentConfig('cfg-canon-1' as AgentConfigId)
      );
      expect((snapshots.at(-1)?.[rowKey]?.value as { name?: string } | undefined)?.name).toBe(
        'Claude Canon'
      );
      expect(remoteFlags.at(-1)).toBe(true);
      unmountCurrentRoot();
      expect(close).toHaveBeenCalledTimes(1);

      // Auth failure must NOT fall back to openFlockDoc.
      setCanonicalWorkspaceTransportProvider({
        createHistoryTransport: () => null,
        createWorkspaceDataTransport: () => ({
          readRuntimeState: async () => null,
          watchWorkspaceCatalog: async () => ({ close: vi.fn() }),
          watchMachineFlock: async () => {
            throw Object.assign(new Error('unauthorized'), { code: 'unauthorized' });
          },
          watchSchedules: async () => ({ close: vi.fn() }),
          watchBots: async () => ({ close: vi.fn() }),
          watchInteractions: async () => ({ close: vi.fn() }),
          readSessionMeta: async () => null,
        }),
      });
      const failedFlags: boolean[] = [];
      const FailProbe = () => {
        const state = useMachineFlockRowsByMachineIdsState([machineId], {
          families: ['agentConfig'],
        });
        useEffect(() => {
          failedFlags.push(state.localFailedMachineIds.has(machineId));
        });
        return null;
      };
      render(createElement(Provider, { store }, createElement(FailProbe)));
      await flushMicrotasks();
      expect(openFlockDoc).not.toHaveBeenCalled();
      expect(failedFlags.at(-1)).toBe(true);
      unmountCurrentRoot();
    } finally {
      setCanonicalWorkspaceTransportProvider(null);
    }
  });

  it('projects all 7 canonical MachineFlock families (default undefined, explicit, and mixed ACP families) with zero openFlockDoc calls', async () => {
    const workspaceId = 'ws-canonical-mf-all7' as WorkspaceId;
    const machineId = 'machine-canon-all7' as MachineId;
    const openFlockDoc = vi.fn(async () => {
      throw new Error('should not open flock');
    });
    const recordedFamilies: Array<readonly string[] | undefined> = [];

    setCanonicalWorkspaceTransportProvider({
      createHistoryTransport: () => null,
      createWorkspaceDataTransport: () => ({
        readRuntimeState: async () => null,
        watchWorkspaceCatalog: async () => ({ close: vi.fn() }),
        watchMachineFlock: async (_mid, families, onEvent) => {
          recordedFamilies.push(families);
          onEvent({
            kind: 'snapshot',
            revision: 5,
            consistency: 'live',
            items: [
              {
                kind: 'agentConfig',
                id: 'cfg-1',
                machineId,
                name: 'Claude',
                agentType: 'claude',
                cliType: 'builtin',
                enabled: true,
                hasAuth: true,
                updatedAtMs: 100,
                revision: 1,
              },
              {
                kind: 'localProject',
                id: 'proj-1',
                machineId,
                name: 'Lody',
                enabled: true,
                archived: false,
                hasGit: true,
                updatedAtMs: 101,
                revision: 1,
              },
              {
                kind: 'dotlodyPath',
                id: 'dotlodyPath',
                machineId,
                label: 'dotlody',
                relativePath: '.lody',
                pathKind: 'dataDir',
                exists: true,
                revision: 1,
              },
              {
                kind: 'capability',
                id: 'cap-1',
                machineId,
                name: 'pty',
                enabled: true,
                status: 'ready',
                revision: 1,
              },
              {
                kind: 'acpCapability',
                id: 'cfg-1',
                machineId,
                cliType: 'builtin',
                agentType: 'claude',
                cacheVersion: ACP_CAPABILITY_CACHE_VERSION,
                provenance: 'runtime',
                sourceVersion: 'builtin-claude-acp:1.0.0',
                acknowledgedSteer: true,
                sessionFork: true,
                sessionTitle: true,
                systemPrompt: true,
                sessionForkWorktree: true,
                goalActions: ['pause', 'resume'],
                modes: [{ id: 'default', name: 'Default', description: 'Default mode' }],
                models: [{ modelId: 'claude-sonnet-4', name: 'Sonnet 4' }],
                configOptions: [
                  {
                    id: 'reasoning_effort',
                    name: 'Thinking',
                    category: 'thought_level',
                    currentValue: 'high',
                    options: [
                      { value: 'low', name: 'Low' },
                      { value: 'high', name: 'High', description: 'Thorough' },
                    ],
                  },
                  {
                    id: 'fast_mode',
                    name: 'Fast Mode',
                    currentValue: 'true',
                  },
                  {
                    id: 'model',
                    name: 'Model',
                    category: 'model',
                    currentValue: 'true',
                    options: [],
                  },
                ],
                availableCommands: [{ name: 'help', description: 'Show help' }],
                fetchedAt: 999,
                revision: 5,
              },
              {
                kind: 'providerSetup',
                id: 'setup-1',
                machineId,
                provider: 'sorbet',
                status: 'awaiting-auth',
                updatedAtMs: 500,
                revision: 2,
              },
              {
                kind: 'rateLimit',
                id: 'codex::codex',
                machineId,
                cliType: 'codex',
                limitId: 'codex',
                status: 'limited',
                resetAtMs: 1700000000000,
                updatedAtMs: 600,
                revision: 3,
              },
              {
                kind: 'rateLimit',
                id: 'provider::cfg-1::claude::claude',
                machineId,
                agentConfigId: 'cfg-1',
                cliType: 'claude',
                limitId: 'claude',
                status: 'ok',
                updatedAtMs: 601,
                revision: 4,
              },
            ],
          });
          return { close: vi.fn() };
        },
        watchSchedules: async () => ({ close: vi.fn() }),
        watchBots: async () => ({ close: vi.fn() }),
        watchInteractions: async () => ({ close: vi.fn() }),
        readSessionMeta: async () => null,
      }),
    });

    try {
      const store = createStore();
      const runtime = {
        workspaceId,
        workspaceSlug: 'canonical-mf-all7',
        repo: { openFlockDoc },
      } as unknown as WorkspaceRuntime;
      store.set(runtimeAtom, runtime);

      const snapshots: MachineFlockRowMap[] = [];
      // 1. Default families: undefined -> canonical watch with undefined (all 7).
      render(
        createElement(
          Provider,
          { store },
          createElement(RowsProbe, {
            machineId,
            onRows: (rows) => snapshots.push(rows),
          })
        )
      );
      await flushMicrotasks();

      expect(openFlockDoc).not.toHaveBeenCalled();
      expect(recordedFamilies[0]).toBeUndefined();

      const rows = snapshots.at(-1) ?? {};
      const acpCaps = getMachineFlockAcpCapabilities(rows);
      expect(acpCaps['cfg-1']).toEqual({
        cliType: 'builtin',
        agentType: 'claude',
        cacheVersion: ACP_CAPABILITY_CACHE_VERSION,
        provenance: 'runtime',
        sourceVersion: 'builtin-claude-acp:1.0.0',
        acknowledgedSteer: true,
        sessionFork: true,
        sessionTitle: true,
        systemPrompt: true,
        sessionForkWorktree: true,
        goalActions: ['pause', 'resume'],
        modes: [{ id: 'default', name: 'Default', description: 'Default mode' }],
        models: [{ modelId: 'claude-sonnet-4', name: 'Sonnet 4' }],
        configOptions: [
          {
            id: 'reasoning_effort',
            name: 'Thinking',
            category: 'thought_level',
            type: 'select',
            currentValue: 'high',
            options: [
              { value: 'low', name: 'Low' },
              { value: 'high', name: 'High', description: 'Thorough' },
            ],
          },
          {
            id: 'fast_mode',
            name: 'Fast Mode',
            type: 'boolean',
            currentValue: true,
            options: [],
          },
          {
            id: 'model',
            name: 'Model',
            category: 'model',
            type: 'select',
            currentValue: 'true',
            options: [],
          },
        ],
        availableCommands: [{ name: 'help', description: 'Show help' }],
        fetchedAt: 999,
      });

      const setups = getMachineFlockProviderSetups(rows);
      expect(setups['setup-1' as AgentConfigId]).toMatchObject({
        v: 1,
        id: 'setup-1',
        machineId,
        status: 'awaiting-auth',
        updatedAt: 500,
        config: {
          id: 'setup-1',
          machineId,
          agentType: 'sorbet',
          cliType: 'builtin',
        },
      });

      const limits = getMachineFlockRateLimits(rows);
      expect(limits[getRateLimitEntryKey('codex', 'codex')]).toMatchObject({
        limitId: 'codex',
        status: 'limited',
        resetAtMs: 1700000000000,
        resetsAtEpochSeconds: 1700000000,
      });
      expect(
        limits[getRateLimitEntryKey('claude', 'claude', 'cfg-1' as AgentConfigId)]
      ).toMatchObject({
        limitId: 'claude',
        status: 'ok',
      });
      unmountCurrentRoot();

      // 2. Explicit ['acpCapability', 'providerSetup', 'rateLimit'] -> zero openFlockDoc calls.
      render(
        createElement(
          Provider,
          { store },
          createElement(RowsProbe, {
            machineId,
            families: ['acpCapability', 'providerSetup', 'rateLimit'],
            onRows: () => undefined,
          })
        )
      );
      await flushMicrotasks();
      expect(recordedFamilies[1]).toEqual(['acpCapability', 'providerSetup', 'rateLimit']);
      expect(openFlockDoc).not.toHaveBeenCalled();
      unmountCurrentRoot();

      // 3. Mixed families (e.g. useResolvedMachineMeta / ACP_CAPABILITY_ROW_FAMILIES) -> filtered canonical families, zero openFlockDoc calls.
      render(
        createElement(
          Provider,
          { store },
          createElement(RowsProbe, {
            machineId,
            families: [
              'dotlodyPath',
              'localProject',
              'deleteLocalProjectCommand',
              ...ACP_CAPABILITY_ROW_FAMILIES,
              'rateLimit',
            ],
            onRows: () => undefined,
          })
        )
      );
      await flushMicrotasks();
      expect(recordedFamilies[2]).toEqual([
        'acpCapability',
        'dotlodyPath',
        'localProject',
        'rateLimit',
      ]);
      expect(openFlockDoc).not.toHaveBeenCalled();
      unmountCurrentRoot();

      // 4. resyncMachineFlockRows uses canonical watchMachineFlock without openFlockDoc.
      await resyncMachineFlockRows(runtime, machineId, { requireRemoteSync: true });
      expect(openFlockDoc).not.toHaveBeenCalled();
      expect(recordedFamilies[3]).toBeUndefined();
    } finally {
      setCanonicalWorkspaceTransportProvider(null);
    }
  });

  it('falls back to openFlockDoc on canonical unsupported error', async () => {
    const workspaceId = 'ws-canonical-mf-unsupported' as WorkspaceId;
    const machineId = 'machine-canon-unsupported' as MachineId;
    const openFlockDoc = vi.fn(async () => ({
      flock: {
        scan: vi.fn(() => [
          {
            key: machineFlockKeys.dotlodyPath(),
            value: '/fallback/.lody',
          },
        ]),
        subscribe: vi.fn(() => vi.fn()),
      },
      syncOnce: vi.fn(async () => ({
        ok: true,
        transports: [{ transportId: 'cloud', ok: true, failures: [] }],
      })),
      joinRoom: liveRoom(Promise.resolve()).joinRoom,
    }));

    setCanonicalWorkspaceTransportProvider({
      createHistoryTransport: () => null,
      createWorkspaceDataTransport: () => ({
        readRuntimeState: async () => null,
        watchWorkspaceCatalog: async () => ({ close: vi.fn() }),
        watchMachineFlock: async () => {
          throw Object.assign(new Error('not found'), { code: -32601 });
        },
        watchSchedules: async () => ({ close: vi.fn() }),
        watchBots: async () => ({ close: vi.fn() }),
        watchInteractions: async () => ({ close: vi.fn() }),
        readSessionMeta: async () => null,
      }),
    });

    try {
      const store = createStore();
      store.set(runtimeAtom, {
        workspaceId,
        workspaceSlug: 'canonical-mf-unsupported',
        repo: { openFlockDoc },
      } as unknown as WorkspaceRuntime);

      const snapshots: MachineFlockRowMap[] = [];
      render(
        createElement(
          Provider,
          { store },
          createElement(RowsProbe, {
            machineId,
            families: ['dotlodyPath'],
            syncRemote: false,
            onRows: (rows) => snapshots.push(rows),
          })
        )
      );
      await flushMicrotasks();

      expect(openFlockDoc).toHaveBeenCalledTimes(1);
      expect(
        snapshots.at(-1)?.[serializeMachineFlockKey(machineFlockKeys.dotlodyPath())]?.value
      ).toBe('/fallback/.lody');
      unmountCurrentRoot();
    } finally {
      setCanonicalWorkspaceTransportProvider(null);
    }
  });

  it('evicts cached flock doc handles on release so closed-over repos are not retained or re-cached', async () => {
    const workspaceId = 'ws-release-cache' as WorkspaceId;
    const machineId = 'machine-release-cache' as MachineId;
    const repo = {
      openFlockDoc: vi.fn(),
    };
    const openFlockDoc = repo.openFlockDoc.mockImplementation(async () => ({
      flock: {
        getByPath: () => ({
          data: {
            v: 1,
            value: '/released/.lody',
            updatedAt: 1,
          },
        }),
        keys: () => [serializeMachineFlockKey(machineFlockKeys.dotlodyPath())],
        subscribe: () => () => {},
        onChange: () => () => {},
      },
      // Mirrors LoroRepo's handle closing over `repo` (the WeakMap key).
      syncOnce: async () => ({
        ok: true,
        repo,
        outcome: 'no-route' as const,
        transports: [],
      }),
    }));
    const runtime = {
      workspaceId,
      workspaceSlug: 'release-cache',
      repo,
    } as unknown as WorkspaceRuntime;

    const store = createStore();
    store.set(runtimeAtom, runtime);

    const mountProbe = async () => {
      render(
        createElement(
          Provider,
          { store },
          createElement(RowsProbe, {
            machineId,
            families: ['dotlodyPath'],
            syncRemote: false,
            onRows: () => {},
          })
        )
      );
      await flushMicrotasks();
      unmountCurrentRoot();
    };

    await mountProbe();
    await mountProbe();
    expect(openFlockDoc).toHaveBeenCalledTimes(1);

    releaseMachineFlockRuntimeCaches(runtime);
    await mountProbe();
    expect(openFlockDoc).toHaveBeenCalledTimes(2);

    // Released repos must not re-populate the shared WeakMap cache.
    await mountProbe();
    expect(openFlockDoc).toHaveBeenCalledTimes(3);
  });

  it('reopens canonical watchMachineFlock on recoverable closed(scope_rebound) and stops on invalidated', async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.useFakeTimers();
    const workspaceId = 'ws-canonical-mf-rebind' as WorkspaceId;
    const machineId = 'machine-canon-rebind' as MachineId;
    const callbacks: Array<(event: any) => void> = [];
    let failNextOpen = false;
    const watchMachineFlock = vi.fn(
      async (_machineId: string, _families: unknown, onEvent: (event: any) => void) => {
        if (failNextOpen) {
          failNextOpen = false;
          throw new Error('busy');
        }
        callbacks.push(onEvent);
        const idx = callbacks.length;
        onEvent({
          kind: 'snapshot',
          revision: idx,
          consistency: 'live',
          items: [
            {
              kind: 'dotlodyPath',
              id: 'dotlodyPath',
              machineId,
              label: `rebound-${idx}`,
              relativePath: `/rebound-${idx}/.lody`,
              pathKind: 'dir',
              exists: true,
              revision: idx,
            },
          ],
        });
        return { close: vi.fn() };
      }
    );

    setCanonicalWorkspaceTransportProvider({
      createHistoryTransport: () => null,
      createWorkspaceDataTransport: () => ({
        readRuntimeState: async () => null,
        watchWorkspaceCatalog: async () => ({ close: vi.fn() }),
        watchMachineFlock,
        watchSchedules: async () => ({ close: vi.fn() }),
        watchBots: async () => ({ close: vi.fn() }),
        watchInteractions: async () => ({ close: vi.fn() }),
        readSessionMeta: async () => null,
      }),
    });

    try {
      const store = createStore();
      store.set(runtimeAtom, {
        workspaceId,
        workspaceSlug: 'canonical-mf-rebind',
        repo: { openFlockDoc: vi.fn() },
      } as unknown as WorkspaceRuntime);

      const snapshots: MachineFlockRowMap[] = [];
      render(
        createElement(
          Provider,
          { store },
          createElement(RowsProbe, {
            machineId,
            families: ['dotlodyPath'],
            syncRemote: false,
            onRows: (rows) => snapshots.push(rows),
          })
        )
      );
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      const dotlodyKey = serializeMachineFlockKey(machineFlockKeys.dotlodyPath());
      expect(watchMachineFlock).toHaveBeenCalledTimes(1);
      expect(snapshots.at(-1)?.[dotlodyKey]?.value).toBe('/rebound-1/.lody');

      // Recoverable close(scope_rebound) reopens watch and receives fresh rows.
      await act(async () => {
        callbacks[0]!({ kind: 'closed', reason: 'scope_rebound' });
        await vi.advanceTimersByTimeAsync(1_000);
      });
      expect(watchMachineFlock).toHaveBeenCalledTimes(2);
      expect(snapshots.at(-1)?.[dotlodyKey]?.value).toBe('/rebound-2/.lody');

      // A reopen that fails while the backend is busy keeps retrying until it recovers.
      failNextOpen = true;
      await act(async () => {
        callbacks[1]!({ kind: 'closed', reason: 'scope_rebound' });
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(snapshots.at(-1)?.[dotlodyKey]?.value).toBe('/rebound-3/.lody');
      const opens = watchMachineFlock.mock.calls.length;

      // Confirmed invalidated stops permanently without reopening.
      await act(async () => {
        callbacks[2]!({ kind: 'invalidated', scopeId: 11, reason: 'unauthorized' });
        await vi.advanceTimersByTimeAsync(20_000);
      });
      expect(watchMachineFlock).toHaveBeenCalledTimes(opens);
      unmountCurrentRoot();
    } finally {
      setCanonicalWorkspaceTransportProvider(null);
      vi.useRealTimers();
    }
  });
});
