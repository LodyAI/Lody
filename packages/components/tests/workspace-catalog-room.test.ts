import { describe, expect, it, vi, afterEach } from 'vitest';
import {
  AGENT_ROLE_VERSION,
  getProjectMcpKey,
  workspaceFlockKeys,
  type AgentConfigId,
  type AgentRole,
  type AgentRoleId,
  type LocalProjectId,
  type MachineId,
  type WorkspaceMcpServerMeta,
  getWorkspaceFlockDocId,
  type McpServerId,
} from '@lody/shared';
import { type WorkspaceRuntime, runtimeAtom } from '../src/atoms/runtime';
import {
  acquireWorkspaceCatalog,
  type WorkspaceCatalogSnapshot,
} from '../src/lib/workspace-catalog-room';
import { setCanonicalWorkspaceTransportProvider } from '../src/providers/canonical-app-server-registry';
import {
  createTourStore,
  DEFAULT_TOUR_IDENTITY,
  TOUR_WORKSPACE_ID,
} from '../src/components/onboarding/tour/tour-fixtures';

describe('workspace-catalog-room', () => {
  const entry = (id: string, name: string): WorkspaceMcpServerMeta => ({
    id: id as WorkspaceMcpServerMeta['id'],
    name,
    transport: 'stdio',
    connection: { transport: 'stdio', command: 'mcp-files' },
    createdAt: 1,
    updatedAt: 1,
  });

  const roleRow = (id: string, name: string): AgentRole => ({
    v: AGENT_ROLE_VERSION,
    id: id as AgentRoleId,
    ownerUserId: 'user-1',
    visibility: 'private',
    name,
    mentionSlug: name.toLowerCase(),
    machineId: 'machine-1' as MachineId,
    agentConfigId: 'config-1' as AgentConfigId,
    runConfig: {},
    revision: 1,
    createdAt: 1,
    updatedAt: 1,
  });

  // The room's startup is a chain of awaits on already-resolved promises, so
  // draining microtasks settles it deterministically — no timers, no wall clock.
  const settle = async (): Promise<void> => {
    for (let tick = 0; tick < 20; tick += 1) {
      await Promise.resolve();
    }
  };

  /**
   * Minimal stand-in for the workspace runtime: one Flock document whose rows,
   * events, and first remote sync are driven by the test rather than a transport.
   */
  function createRuntime(
    workspaceId: string,
    rows: WorkspaceMcpServerMeta[],
    roles: AgentRole[] = [],
    projectDefaults: Record<string, { ids: string[] }> = {}
  ) {
    const listeners: Array<(batch: unknown) => void> = [];
    let completeFirstSync!: () => void;
    const firstSyncedWithRemote = new Promise<void>((resolve) => {
      completeFirstSync = resolve;
    });
    const unsubscribeRoom = vi.fn();
    const current = [...rows];

    const flock = {
      scan: (options?: { prefix?: readonly unknown[] }) =>
        options?.prefix?.[0] === 'agentRole'
          ? roles.map((value) => ({ key: workspaceFlockKeys.agentRole(value.id), value }))
          : options?.prefix?.[0] === 'projectMcpDefault'
            ? Object.entries(projectDefaults).map(([projectKey, value]) => ({
                key: workspaceFlockKeys.projectMcpDefault(projectKey),
                value,
              }))
            : current.map((value) => ({ key: workspaceFlockKeys.mcpServer(value.id), value })),
      subscribe: (listener: (batch: unknown) => void) => {
        listeners.push(listener);
        return () => {
          listeners.splice(listeners.indexOf(listener), 1);
        };
      },
    };
    const joinRoom = vi.fn(async () => ({ unsubscribe: unsubscribeRoom, firstSyncedWithRemote }));
    const openFlockDoc = vi.fn(async () => ({ flock, joinRoom }));

    return {
      runtime: { workspaceId, repo: { openFlockDoc } } as unknown as WorkspaceRuntime,
      openFlockDoc,
      joinRoom,
      unsubscribeRoom,
      subscriberCount: () => listeners.length,
      emit: (value: WorkspaceMcpServerMeta) => {
        current.push(value);
        for (const listener of listeners) {
          listener({ events: [{ key: workspaceFlockKeys.mcpServer(value.id), value }] });
        }
      },
      completeFirstSync: () => completeFirstSync(),
    };
  }

  describe('workspace MCP catalog room', () => {
    it('publishes project defaults once the local document is read', async () => {
      const projectKey = getProjectMcpKey(
        { kind: 'local', localProjectId: 'project-1' as LocalProjectId },
        'machine-1'
      )!;
      const harness = createRuntime(
        'workspace-project-defaults',
        [entry('server-1', 'Files')],
        [],
        {
          [projectKey]: { ids: [] },
        }
      );
      const seen: WorkspaceCatalogSnapshot[] = [];
      const lease = acquireWorkspaceCatalog(harness.runtime, (snapshot) => seen.push(snapshot));
      // Nothing read yet: defaults are unknown, not empty.
      expect(lease.snapshot.loaded).toBe(false);
      await settle();

      expect(seen.at(-1)).toMatchObject({ loaded: true, failed: false, synced: false });
      expect(seen.at(-1)?.projectMcpDefaults).toEqual({ [projectKey]: { ids: [] } });

      lease.release();
    });
  });

  it('shares capped retries, recovers every consumer and keeps another workspace usable', async () => {
    vi.useFakeTimers();
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const failed = createRuntime('failed', [entry('files', 'Files')]);
    const healthy = createRuntime('healthy', [entry('other', 'Other')]);
    const open = failed.openFlockDoc.getMockImplementation()!;
    failed.openFlockDoc.mockRejectedValue(new Error('storage unavailable'));
    const seen: WorkspaceCatalogSnapshot[] = [];
    const other: WorkspaceCatalogSnapshot[] = [];
    const a = acquireWorkspaceCatalog(failed.runtime, (snapshot) => seen.push(snapshot));
    const b = acquireWorkspaceCatalog(failed.runtime, (snapshot) => other.push(snapshot));
    const independent = acquireWorkspaceCatalog(healthy.runtime, (snapshot) => {
      expect(snapshot.loaded).toBe(true);
    });
    try {
      await settle();
      expect(seen.at(-1)).toMatchObject({ loaded: false, failed: true });
      expect(healthy.subscriberCount()).toBe(1);
      for (const delay of [1000, 2000, 4000, 8000, 16000, 30000, 30000]) {
        const before = failed.openFlockDoc.mock.calls.length;
        await vi.advanceTimersByTimeAsync(delay - 1);
        expect(failed.openFlockDoc.mock.calls.length).toBe(before);
        await vi.advanceTimersByTimeAsync(1);
        expect(failed.openFlockDoc.mock.calls.length).toBe(before + 1);
      }
      failed.openFlockDoc.mockImplementation(open);
      await vi.advanceTimersByTimeAsync(30000);
      expect(seen.at(-1)).toMatchObject({ loaded: true, failed: false });
      expect(seen.at(-1)?.servers.map(({ id }) => id)).toEqual(['files']);
      expect(other.at(-1)).toBe(seen.at(-1));
      expect(failed.subscriberCount()).toBe(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      a.release();
      b.release();
      independent.release();
      log.mockRestore();
      vi.useRealTimers();
    }
  });
});

describe('tour-repo', () => {
  // The tour repo answers with already-resolved promises, so draining microtasks
  // settles every read deterministically — no timers, no wall clock.
  const settle = async (): Promise<void> => {
    for (let tick = 0; tick < 20; tick += 1) {
      await Promise.resolve();
    }
  };

  const tourRuntime = (): WorkspaceRuntime => {
    const runtime = createTourStore(DEFAULT_TOUR_IDENTITY).get(runtimeAtom);
    if (!runtime) throw new Error('The tour store must publish a runtime');
    return runtime;
  };

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('the tour repo', () => {
    it('lets the reused product components read the workspace catalog instead of failing', async () => {
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      const snapshots: WorkspaceCatalogSnapshot[] = [];
      const lease = acquireWorkspaceCatalog(tourRuntime(), (snapshot) => snapshots.push(snapshot));

      await settle();

      // Authoritative empty, not "still loading": the composer's Role and MCP
      // surfaces must be able to tell the difference.
      const latest = snapshots.at(-1) ?? lease.snapshot;
      expect(latest.synced).toBe(true);
      expect(latest.servers).toEqual([]);
      expect(latest.roles).toEqual([]);
      expect(errors).not.toHaveBeenCalled();

      lease.release();
    });

    it('refuses a write rather than letting a scripted surface believe it persisted one', async () => {
      const handle = await tourRuntime().repo.openFlockDoc(
        getWorkspaceFlockDocId(TOUR_WORKSPACE_ID)
      );

      expect(() =>
        handle.flock.set(workspaceFlockKeys.mcpServer('mcp-1' as McpServerId), { id: 'mcp-1' })
      ).toThrow(/does not persist/);
    });
  });

  describe('canonical workspace catalog transport', () => {
    afterEach(() => {
      setCanonicalWorkspaceTransportProvider(null);
    });

    it('subscribes to watchWorkspaceCatalog without opening Flock doc', async () => {
      const openFlockDoc = vi.fn(async () => {
        throw new Error('should not open flock');
      });
      const close = vi.fn();
      setCanonicalWorkspaceTransportProvider({
        createHistoryTransport: () => null,
        createWorkspaceDataTransport: () => ({
          readRuntimeState: async () => null,
          watchWorkspaceCatalog: async (onEvent) => {
            onEvent({
              kind: 'snapshot',
              revision: 1,
              consistency: 'live',
              items: [
                {
                  kind: 'pinSection',
                  id: 'ps-1',
                  label: 'Pinned',
                  orderKey: '0A',
                  collapsedByDefault: false,
                  revision: 1,
                },
                {
                  kind: 'bot',
                  id: 'bot:primary:ws-canonical-cat:u-1',
                  name: 'Lody',
                  botKind: 'primary',
                  visibility: 'workspace',
                  ownerUserId: 'u-1',
                  machineId: 'm-1',
                  isArchived: false,
                  createdAtMs: 10,
                  updatedAtMs: 20,
                  revision: 2,
                  memory: { providerId: 'lody', memoryId: 'mem-1' },
                },
                {
                  kind: 'memoryRepo',
                  id: 'mem-1',
                  name: 'Shared Memory',
                  ownerUserId: 'u-1',
                  visibility: 'workspace',
                  storage: { kind: 'cloud' },
                  createdAtMs: 5,
                  updatedAtMs: 15,
                  revision: 1,
                },
                {
                  kind: 'projectMcpDefault',
                  id: '["v1","local","m-1","p-1"]',
                  ids: ['mcp-1'],
                  revision: 1,
                },
              ],
            });
            return { close };
          },
          watchMachineFlock: async () => ({ close: vi.fn() }),
          watchSchedules: async () => ({ close: vi.fn() }),
          watchBots: async () => ({ close: vi.fn() }),
          watchInteractions: async () => ({ close: vi.fn() }),
          readSessionMeta: async () => null,
        }),
      });

      const runtime = {
        workspaceId: 'ws-canonical-cat',
        repo: { openFlockDoc },
      } as unknown as WorkspaceRuntime;
      const snapshots: WorkspaceCatalogSnapshot[] = [];
      const lease = acquireWorkspaceCatalog(runtime, (snap) => snapshots.push(snap));
      await settle();

      expect(openFlockDoc).not.toHaveBeenCalled();
      const latest = snapshots.at(-1) ?? lease.snapshot;
      expect(latest.loaded).toBe(true);
      expect(latest.synced).toBe(true);
      expect(latest.pinSections).toEqual([{ id: 'ps-1', name: 'Pinned', orderKey: '0A' }]);
      expect(latest.bots[0]?.memory).toEqual({ providerId: 'lody', memoryId: 'mem-1' });
      expect(latest.memoryRepos).toEqual([
        {
          v: 1,
          id: 'mem-1',
          name: 'Shared Memory',
          ownerUserId: 'u-1',
          visibility: 'workspace',
          storage: { kind: 'cloud' },
          createdAt: 5,
          updatedAt: 15,
          revision: 1,
        },
      ]);
      expect(latest.projectMcpDefaults).toEqual({
        '["v1","local","m-1","p-1"]': { ids: ['mcp-1'] },
      });
      lease.release();
      expect(close).toHaveBeenCalledTimes(1);
    });

    it('does not fall back to openFlockDoc on non-unsupported errors', async () => {
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      const openFlockDoc = vi.fn();
      setCanonicalWorkspaceTransportProvider({
        createHistoryTransport: () => null,
        createWorkspaceDataTransport: () => ({
          readRuntimeState: async () => null,
          watchWorkspaceCatalog: async () => {
            throw Object.assign(new Error('unauthorized'), { code: 'unauthorized' });
          },
          watchMachineFlock: async () => ({ close: vi.fn() }),
          watchSchedules: async () => ({ close: vi.fn() }),
          watchBots: async () => ({ close: vi.fn() }),
          watchInteractions: async () => ({ close: vi.fn() }),
          readSessionMeta: async () => null,
        }),
      });

      const runtime = {
        workspaceId: 'ws-canonical-auth-fail',
        repo: { openFlockDoc },
      } as unknown as WorkspaceRuntime;
      const snapshots: WorkspaceCatalogSnapshot[] = [];
      const lease = acquireWorkspaceCatalog(runtime, (snap) => snapshots.push(snap));
      await settle();

      expect(openFlockDoc).not.toHaveBeenCalled();
      expect((snapshots.at(-1) ?? lease.snapshot).failed).toBe(true);
      expect(errors).toHaveBeenCalled();
      lease.release();
    });

    it('falls back to openFlockDoc only when canonical transport reports unsupported', async () => {
      const openFlockDoc = vi.fn(async () => ({
        flock: {
          scan: () => [],
          subscribe: () => () => {},
        },
        joinRoom: async () => ({
          unsubscribe: vi.fn(),
          firstSyncedWithRemote: Promise.resolve(),
        }),
      }));
      setCanonicalWorkspaceTransportProvider({
        createHistoryTransport: () => null,
        createWorkspaceDataTransport: () => ({
          readRuntimeState: async () => null,
          watchWorkspaceCatalog: async () => {
            throw Object.assign(new Error('unsupported'), { code: 'unsupported' });
          },
          watchMachineFlock: async () => ({ close: vi.fn() }),
          watchSchedules: async () => ({ close: vi.fn() }),
          watchBots: async () => ({ close: vi.fn() }),
          watchInteractions: async () => ({ close: vi.fn() }),
          readSessionMeta: async () => null,
        }),
      });

      const runtime = {
        workspaceId: 'ws-canonical-fallback',
        repo: { openFlockDoc },
      } as unknown as WorkspaceRuntime;
      const lease = acquireWorkspaceCatalog(runtime, () => {});
      await settle();

      expect(openFlockDoc).toHaveBeenCalledTimes(1);
      lease.release();
    });

    it('reopens canonical watchWorkspaceCatalog on recoverable closed(scope_rebound) and stops on invalidated', async () => {
      vi.useFakeTimers();
      try {
        const callbacks: Array<(event: any) => void> = [];
        const watchWorkspaceCatalog = vi.fn(async (onEvent: (event: any) => void) => {
          callbacks.push(onEvent);
          const idx = callbacks.length;
          onEvent({
            kind: 'snapshot',
            revision: idx,
            consistency: 'live',
            items: [
              {
                kind: 'pinSection',
                id: `ps-${idx}`,
                label: `Pinned ${idx}`,
                orderKey: '0A',
                collapsedByDefault: false,
                revision: idx,
              },
            ],
          });
          return { close: vi.fn() };
        });

        setCanonicalWorkspaceTransportProvider({
          createHistoryTransport: () => null,
          createWorkspaceDataTransport: () => ({
            readRuntimeState: async () => null,
            watchWorkspaceCatalog,
            watchMachineFlock: async () => ({ close: vi.fn() }),
            watchSchedules: async () => ({ close: vi.fn() }),
            watchBots: async () => ({ close: vi.fn() }),
            watchInteractions: async () => ({ close: vi.fn() }),
            readSessionMeta: async () => null,
          }),
        });

        const runtime = {
          workspaceId: 'ws-canonical-cat-rebind',
          repo: { openFlockDoc: vi.fn() },
        } as unknown as WorkspaceRuntime;
        const snapshots: WorkspaceCatalogSnapshot[] = [];
        const lease = acquireWorkspaceCatalog(runtime, (snap) => snapshots.push(snap));
        await Promise.resolve();
        await Promise.resolve();
        expect(watchWorkspaceCatalog).toHaveBeenCalledTimes(1);
        expect((snapshots.at(-1) ?? lease.snapshot).pinSections[0]?.id).toBe('ps-1');

        // Recoverable close(scope_rebound) reopens watch and publishes updated catalog rows.
        callbacks[0]!({ kind: 'closed', reason: 'scope_rebound' });
        await vi.advanceTimersByTimeAsync(1_000);
        expect(watchWorkspaceCatalog).toHaveBeenCalledTimes(2);
        expect(snapshots.at(-1)?.pinSections[0]?.id).toBe('ps-2');

        // Confirmed invalidated stops retrying permanently.
        callbacks[1]!({ kind: 'invalidated', scopeId: 11, reason: 'unauthorized' });
        await vi.advanceTimersByTimeAsync(35_000);
        expect(watchWorkspaceCatalog).toHaveBeenCalledTimes(2);
        lease.release();
      } finally {
        vi.useRealTimers();
      }
    });

    it('preserves loaded rows and retries canonical watchWorkspaceCatalog with bounded backoff when reopen fails', async () => {
      vi.useFakeTimers();
      const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      try {
        const callbacks: Array<(event: any) => void> = [];
        let failRemaining = 0;
        const watchWorkspaceCatalog = vi.fn(async (onEvent: (event: any) => void) => {
          if (failRemaining > 0) {
            failRemaining -= 1;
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
                kind: 'pinSection',
                id: `ps-${idx}`,
                label: `Pinned ${idx}`,
                orderKey: '0A',
                collapsedByDefault: false,
                revision: idx,
              },
            ],
          });
          return { close: vi.fn() };
        });

        setCanonicalWorkspaceTransportProvider({
          createHistoryTransport: () => null,
          createWorkspaceDataTransport: () => ({
            readRuntimeState: async () => null,
            watchWorkspaceCatalog,
            watchMachineFlock: async () => ({ close: vi.fn() }),
            watchSchedules: async () => ({ close: vi.fn() }),
            watchBots: async () => ({ close: vi.fn() }),
            watchInteractions: async () => ({ close: vi.fn() }),
            readSessionMeta: async () => null,
          }),
        });

        const runtime = {
          workspaceId: 'ws-canonical-cat-reopen-fail',
          repo: { openFlockDoc: vi.fn() },
        } as unknown as WorkspaceRuntime;
        const snapshots: WorkspaceCatalogSnapshot[] = [];
        const lease = acquireWorkspaceCatalog(runtime, (snap) => snapshots.push(snap));
        await Promise.resolve();
        await Promise.resolve();
        expect(watchWorkspaceCatalog).toHaveBeenCalledTimes(1);
        expect((snapshots.at(-1) ?? lease.snapshot).pinSections[0]?.id).toBe('ps-1');
        expect((snapshots.at(-1) ?? lease.snapshot).synced).toBe(true);

        // Close transiently, then fail 6 consecutive reopens (exceeds backoff ramp).
        failRemaining = 6;
        callbacks[0]!({ kind: 'closed', reason: 'bridge_disconnected' });

        // First reopen after close happens at 1000ms and fails.
        await vi.advanceTimersByTimeAsync(1_000);
        expect(watchWorkspaceCatalog).toHaveBeenCalledTimes(2);
        expect(snapshots.at(-1)?.pinSections[0]?.id).toBe('ps-1');
        expect(snapshots.at(-1)?.loaded).toBe(true);
        expect(snapshots.at(-1)?.synced).toBe(false);

        for (const delay of [2_000, 4_000, 8_000, 16_000, 30_000]) {
          const before = watchWorkspaceCatalog.mock.calls.length;
          await vi.advanceTimersByTimeAsync(delay - 1);
          expect(watchWorkspaceCatalog).toHaveBeenCalledTimes(before);
          await vi.advanceTimersByTimeAsync(1);
          expect(watchWorkspaceCatalog).toHaveBeenCalledTimes(before + 1);
          expect(snapshots.at(-1)?.pinSections[0]?.id).toBe('ps-1');
          expect(snapshots.at(-1)?.loaded).toBe(true);
        }

        // Next attempt (capped at 30_000ms) succeeds and refreshes rows.
        await vi.advanceTimersByTimeAsync(30_000);
        expect(watchWorkspaceCatalog).toHaveBeenCalledTimes(8);
        expect(snapshots.at(-1)?.pinSections[0]?.id).toBe('ps-2');
        expect(snapshots.at(-1)?.synced).toBe(true);
        lease.release();
      } finally {
        log.mockRestore();
        vi.useRealTimers();
      }
    });

    it('stops retrying canonical watchWorkspaceCatalog on unauthorized, unsupported close, or release', async () => {
      vi.useFakeTimers();
      const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      try {
        // 1. Rejected with unauthorized.
        const unauthWatch = vi.fn(async () => {
          throw Object.assign(new Error('forbidden'), { code: 'forbidden' });
        });
        setCanonicalWorkspaceTransportProvider({
          createHistoryTransport: () => null,
          createWorkspaceDataTransport: () => ({
            readRuntimeState: async () => null,
            watchWorkspaceCatalog: unauthWatch,
            watchMachineFlock: async () => ({ close: vi.fn() }),
            watchSchedules: async () => ({ close: vi.fn() }),
            watchBots: async () => ({ close: vi.fn() }),
            watchInteractions: async () => ({ close: vi.fn() }),
            readSessionMeta: async () => null,
          }),
        });
        const unauthLease = acquireWorkspaceCatalog(
          {
            workspaceId: 'ws-cat-unauth',
            repo: { openFlockDoc: vi.fn() },
          } as unknown as WorkspaceRuntime,
          () => {}
        );
        await Promise.resolve();
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(60_000);
        expect(unauthWatch).toHaveBeenCalledTimes(1);
        unauthLease.release();

        // 2. Closed with unsupported reason stops retrying permanently.
        let onUnsup!: (event: any) => void;
        const unsupCloseWatch = vi.fn(async (cb: (event: any) => void) => {
          onUnsup = cb;
          return { close: vi.fn() };
        });
        setCanonicalWorkspaceTransportProvider({
          createHistoryTransport: () => null,
          createWorkspaceDataTransport: () => ({
            readRuntimeState: async () => null,
            watchWorkspaceCatalog: unsupCloseWatch,
            watchMachineFlock: async () => ({ close: vi.fn() }),
            watchSchedules: async () => ({ close: vi.fn() }),
            watchBots: async () => ({ close: vi.fn() }),
            watchInteractions: async () => ({ close: vi.fn() }),
            readSessionMeta: async () => null,
          }),
        });
        const unsupLease = acquireWorkspaceCatalog(
          {
            workspaceId: 'ws-cat-unsup-close',
            repo: { openFlockDoc: vi.fn() },
          } as unknown as WorkspaceRuntime,
          () => {}
        );
        await Promise.resolve();
        await Promise.resolve();
        expect(unsupCloseWatch).toHaveBeenCalledTimes(1);
        onUnsup({ kind: 'closed', reason: 'unsupported' });
        await vi.advanceTimersByTimeAsync(60_000);
        expect(unsupCloseWatch).toHaveBeenCalledTimes(1);
        unsupLease.release();

        // 3. Transient failure followed by release() stops retries cleanly.
        const releaseWatch = vi.fn(async () => {
          throw new Error('busy');
        });
        setCanonicalWorkspaceTransportProvider({
          createHistoryTransport: () => null,
          createWorkspaceDataTransport: () => ({
            readRuntimeState: async () => null,
            watchWorkspaceCatalog: releaseWatch,
            watchMachineFlock: async () => ({ close: vi.fn() }),
            watchSchedules: async () => ({ close: vi.fn() }),
            watchBots: async () => ({ close: vi.fn() }),
            watchInteractions: async () => ({ close: vi.fn() }),
            readSessionMeta: async () => null,
          }),
        });
        const relLease = acquireWorkspaceCatalog(
          {
            workspaceId: 'ws-cat-release',
            repo: { openFlockDoc: vi.fn() },
          } as unknown as WorkspaceRuntime,
          () => {}
        );
        await Promise.resolve();
        await Promise.resolve();
        expect(releaseWatch).toHaveBeenCalledTimes(1);
        relLease.release();
        await vi.advanceTimersByTimeAsync(60_000);
        expect(releaseWatch).toHaveBeenCalledTimes(1);
      } finally {
        log.mockRestore();
        vi.useRealTimers();
      }
    });
  });
});
