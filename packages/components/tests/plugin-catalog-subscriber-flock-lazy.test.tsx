// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createStore, Provider } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getWorkspaceFlockDocId, type WorkspaceFlockScanRow, type WorkspaceId } from '@lody/shared';
import { pluginManifestSchema } from '@lody/shared/plugins/manifest-schema';
import { runtimeAtom, type WorkspaceRuntime } from '../src/atoms/runtime';
import { setWorkspaceContextAtom } from '../src/atoms/workspace-context';
import { docMetaCacheReadyAtom } from '../src/atoms/doc-meta';
import { developerModeEnabledAtom, internalExtensionsBetaEnabledAtom } from '../src/atoms/settings';
import { PluginCatalogSubscriber } from '../src/plugins/catalog-subscriber';
import {
  WorkspaceClientPlugins,
  WorkspaceClientPluginsContext,
  type ClientCatalogInstallation,
} from '../src/plugins/client-host-provider';
import { TestCloudPlatformProvider } from './test-platform';

let builtinEntries: ClientCatalogInstallation[] = [];
vi.mock('../src/plugins/builtins/catalog', () => ({
  builtinClientCatalog: () => builtinEntries,
  isBuiltinClientPluginEnabled: () => true,
  subscribeBuiltinClientPluginEnabled: () => () => {},
}));
vi.mock('../src/plugins/workspace-catalog', () => ({
  readPluginCatalog: vi.fn(async () => []),
}));
vi.mock('../src/hooks/use-online-machines', () => ({
  useOnlineMachines: () => [],
}));
const EMPTY_SESSIONS = {
  allActiveSessions: [],
  isLoading: false,
};
const EMPTY_ARCHIVED = { archivedSessions: [] };
const EMPTY_MEMBERS = { members: [] };
const EMPTY_MAP = new Map();
const EMPTY_ROLES = { roles: [], synced: true };
const EMPTY_AVAILABILITY = { resolve: () => ({ kind: 'available' as const }) };
const EMPTY_SCHEDULES = { rows: [], runtimes: [] };
vi.mock('../src/hooks/use-visible-session-metas', () => ({
  useVisibleSessionMetas: () => EMPTY_SESSIONS,
  useVisibleArchivedSessionMetas: () => EMPTY_ARCHIVED,
}));
vi.mock('../src/hooks/use-workspace-members', () => ({
  useWorkspaceMembers: () => EMPTY_MEMBERS,
}));
vi.mock('../src/hooks/use-visible-machine-metas', () => ({
  useVisibleMachineMetas: () => ({ machines: EMPTY_MAP }),
}));
vi.mock('../src/hooks/use-visible-local-projects', () => ({
  useVisibleLocalProjects: () => ({ projects: EMPTY_MAP }),
}));
vi.mock('../src/hooks/use-workspace-agent-roles', () => ({
  useWorkspaceAgentRoles: () => EMPTY_ROLES,
  useAgentRoleAvailability: () => EMPTY_AVAILABILITY,
}));
vi.mock('../src/hooks/use-schedules', () => ({
  useSchedules: () => EMPTY_SCHEDULES,
}));
vi.mock('../src/lib/e2ee-account', () => ({
  useWorkspaceLocalAccountId: () => 'account-1',
}));
vi.mock('../src/plugins/use-session-events', () => ({
  usePluginSessionMetaEvents: () => {},
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type FlockBatch = { events: Array<{ key: readonly unknown[] }> };
type FlockListener = (batch: FlockBatch) => void;

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function makeInstallation(
  workspaceId: string,
  pluginId: string,
  config?: Record<string, unknown>
): ClientCatalogInstallation {
  const manifest = pluginManifestSchema.parse({
    id: pluginId,
    sdk: '^1.0.0',
    title: pluginId,
    version: '1.0.0',
    client: 'client.js',
    ...(config ? { config } : {}),
  });
  return {
    workspaceId,
    sourceKey: 'machine-1',
    pluginId,
    digest: '0'.repeat(64),
    enabled: true,
    dev: {
      workspaceId,
      machineId: 'machine-1',
      manifest,
      owner: true,
    },
    registry: () => ({}) as never,
  };
}

function createFakeFlock(initialRows: WorkspaceFlockScanRow[] = []) {
  let rows = [...initialRows];
  const listeners = new Set<FlockListener>();
  let scanCount = 0;
  return {
    get listenerCount() {
      return listeners.size;
    },
    get scanCount() {
      return scanCount;
    },
    setRows(nextRows: WorkspaceFlockScanRow[]) {
      rows = [...nextRows];
    },
    emit(keys: ReadonlyArray<readonly unknown[]>) {
      const batch: FlockBatch = { events: keys.map((key) => ({ key })) };
      for (const listener of [...listeners]) listener(batch);
    },
    flock: {
      scan: ({ prefix }: { prefix: readonly string[] }) => {
        scanCount++;
        return rows.filter((row) => prefix.every((part, index) => row.key[index] === part));
      },
      subscribe: (listener: FlockListener) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    },
  };
}

async function flushMicrotasks() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('PluginCatalogSubscriber lazy workspace flock subscription', () => {
  const workspaceId = 'ws-lazy-flock' as WorkspaceId;
  let container: HTMLDivElement;
  let root: Root;
  let owner: WorkspaceClientPlugins;

  beforeEach(() => {
    builtinEntries = [];
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    owner = new WorkspaceClientPlugins(workspaceId, 'test-lazy-flock');
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    await owner.close();
  });

  function mount(openFlockDoc: (docId: string) => Promise<unknown>) {
    const store = createStore();
    store.set(developerModeEnabledAtom, true);
    store.set(internalExtensionsBetaEnabledAtom, true);
    store.set(docMetaCacheReadyAtom, false);
    store.set(setWorkspaceContextAtom, { workspaceId, slug: workspaceId });
    store.set(runtimeAtom, {
      workspaceId,
      workspaceSlug: workspaceId,
      contentMode: 'plaintext',
      repo: { openFlockDoc },
    } as unknown as WorkspaceRuntime);
    return act(async () => {
      root.render(
        <TestCloudPlatformProvider>
          <Provider store={store}>
            <WorkspaceClientPluginsContext.Provider value={owner}>
              <PluginCatalogSubscriber />
            </WorkspaceClientPluginsContext.Provider>
          </Provider>
        </TestCloudPlatformProvider>
      );
    });
  }

  it('skips openFlockDoc with zero or non-project installations, subscribes dynamically on project scope, updates live, and cleans up on removal', async () => {
    const initialRow: WorkspaceFlockScanRow = {
      key: ['projectPluginConfig', 'machine-1', 'proj-plugin', 'project-a'],
      value: { mode: 'fast' },
    };
    const fakeFlock = createFakeFlock([initialRow]);
    const openFlockDoc = vi.fn(async () => ({ flock: fakeFlock.flock }));
    const setProjectRowsSpy = vi.spyOn(owner, 'setProjectRows');

    await mount(openFlockDoc);
    await flushMicrotasks();

    // 0 installations: no flock open, no setProjectRows churn, writer still installed.
    expect(openFlockDoc).not.toHaveBeenCalled();
    expect(setProjectRowsSpy).not.toHaveBeenCalled();
    expect(owner.projectWriter).toBeTypeOf('function');

    // Installations without scope: 'project' (including 'both') still do not open the flock doc.
    const nonProjectEntry = makeInstallation(workspaceId, 'non-proj-plugin', {
      clientFlag: { type: 'boolean', label: 'Client', scope: 'client' },
      machineFlag: { type: 'string', label: 'Machine', scope: 'machine' },
      bothFlag: { type: 'string', label: 'Both', scope: 'both' },
    });
    await act(async () => {
      await owner.update([nonProjectEntry]);
    });
    await flushMicrotasks();

    expect(openFlockDoc).not.toHaveBeenCalled();
    expect(setProjectRowsSpy).not.toHaveBeenCalled();
    expect(owner.projectWriter).toBeTypeOf('function');

    // Dynamically adding a plugin with a scope: 'project' config field opens and populates rows.
    const projectEntry = makeInstallation(workspaceId, 'proj-plugin', {
      mode: { type: 'string', label: 'Mode', scope: 'project' },
    });
    await act(async () => {
      await owner.update([nonProjectEntry, projectEntry]);
    });
    await flushMicrotasks();

    expect(openFlockDoc).toHaveBeenCalledTimes(1);
    expect(openFlockDoc).toHaveBeenCalledWith(getWorkspaceFlockDocId(workspaceId));
    expect(fakeFlock.listenerCount).toBe(1);
    expect(projectEntry.readProject?.('machine-1', 'project-a')).toEqual({ mode: 'fast' });

    // Non-projectPluginConfig flock events do not trigger refreshes.
    const scansAfterInit = fakeFlock.scanCount;
    const callsAfterInit = setProjectRowsSpy.mock.calls.length;
    await act(async () => {
      fakeFlock.emit([['otherKey', 'machine-1']]);
    });
    expect(fakeFlock.scanCount).toBe(scansAfterInit);
    expect(setProjectRowsSpy).toHaveBeenCalledTimes(callsAfterInit);

    // Live projectPluginConfig update refreshes readProject.
    fakeFlock.setRows([
      {
        key: ['projectPluginConfig', 'machine-1', 'proj-plugin', 'project-a'],
        value: { mode: 'strict' },
      },
    ]);
    await act(async () => {
      fakeFlock.emit([['projectPluginConfig', 'machine-1', 'proj-plugin', 'project-a']]);
    });
    await flushMicrotasks();

    expect(projectEntry.readProject?.('machine-1', 'project-a')).toEqual({ mode: 'strict' });

    // Removing the last project-scoped plugin unsubscribes and clears stale rows once.
    const callsBeforeRemove = setProjectRowsSpy.mock.calls.length;
    await act(async () => {
      await owner.update([nonProjectEntry]);
    });
    await flushMicrotasks();

    expect(fakeFlock.listenerCount).toBe(0);
    expect(setProjectRowsSpy).toHaveBeenCalledTimes(callsBeforeRemove + 1);
    expect(setProjectRowsSpy).toHaveBeenLastCalledWith([]);
    expect(() => projectEntry.readProject?.('machine-1', 'project-a')).toThrow(
      'Invalid project configuration'
    );

    // Further updates without project-scoped plugins neither reopen nor clear redundantly.
    const callsAfterRemove = setProjectRowsSpy.mock.calls.length;
    await act(async () => {
      await owner.update([]);
    });
    await flushMicrotasks();

    expect(openFlockDoc).toHaveBeenCalledTimes(1);
    expect(setProjectRowsSpy).toHaveBeenCalledTimes(callsAfterRemove);
    expect(owner.projectWriter).toBeTypeOf('function');
  });

  it('subscribes immediately when already installed with project scope and unsubscribes on unmount without extra clear churn', async () => {
    const fakeFlock = createFakeFlock([
      {
        key: ['projectPluginConfig', 'machine-1', 'proj-plugin', 'project-b'],
        value: { enabled: true },
      },
    ]);
    const projectEntry = makeInstallation(workspaceId, 'proj-plugin', {
      enabled: { type: 'boolean', label: 'Enabled', scope: 'project' },
    });
    builtinEntries = [projectEntry];
    await owner.update([projectEntry]);

    const openFlockDoc = vi.fn(async () => ({ flock: fakeFlock.flock }));
    const setProjectRowsSpy = vi.spyOn(owner, 'setProjectRows');

    await mount(openFlockDoc);
    await flushMicrotasks();

    expect(openFlockDoc).toHaveBeenCalledTimes(1);
    expect(fakeFlock.listenerCount).toBe(1);
    expect(projectEntry.readProject?.('machine-1', 'project-b')).toEqual({ enabled: true });

    const callsBeforeUnmount = setProjectRowsSpy.mock.calls.length;
    await act(async () => {
      root.unmount();
    });
    root = createRoot(container);

    expect(fakeFlock.listenerCount).toBe(0);
    expect(setProjectRowsSpy).toHaveBeenCalledTimes(callsBeforeUnmount);
  });

  it('fences a late openFlockDoc resolution after the last project-scoped plugin is removed', async () => {
    const openDeferred = deferred<{ flock: ReturnType<typeof createFakeFlock>['flock'] }>();
    const fakeFlock = createFakeFlock([
      {
        key: ['projectPluginConfig', 'machine-1', 'proj-plugin', 'project-c'],
        value: { mode: 'late' },
      },
    ]);
    const openFlockDoc = vi.fn(() => openDeferred.promise);
    const setProjectRowsSpy = vi.spyOn(owner, 'setProjectRows');
    const projectEntry = makeInstallation(workspaceId, 'proj-plugin', {
      mode: { type: 'string', label: 'Mode', scope: 'project' },
    });
    builtinEntries = [projectEntry];
    await owner.update([projectEntry]);
    await mount(openFlockDoc);
    await flushMicrotasks();
    expect(openFlockDoc).toHaveBeenCalledTimes(1);

    builtinEntries = [];
    await act(async () => {
      await owner.update([]);
    });
    await flushMicrotasks();

    expect(setProjectRowsSpy).toHaveBeenCalledTimes(1);
    expect(setProjectRowsSpy).toHaveBeenLastCalledWith([]);
    const callsBeforeResolve = setProjectRowsSpy.mock.calls.length;
    openDeferred.resolve({ flock: fakeFlock.flock });
    await flushMicrotasks();

    expect(fakeFlock.listenerCount).toBe(0);
    expect(setProjectRowsSpy).toHaveBeenCalledTimes(callsBeforeResolve);
    expect(() => projectEntry.readProject?.('machine-1', 'project-c')).toThrow(
      'Invalid project configuration'
    );
  });
});
