import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { LoroRepo } from 'loro-repo';
import type {
  MachineFlockEvent,
  MachineFlockWritableFlock,
  MachineId,
  WorkspaceId,
} from '@lody/shared';
import {
  getMachineFlockAgentConfigs,
  getMachineFlockDocId,
  machineFlockKeys,
  readMachineFlockRowsFromFlock,
  writeMachineFlockRowToFlock,
} from '@lody/shared';
import { Flock } from '@loro-dev/flock-wasm';
import {
  isMachineOwnedSharedFamily,
  MACHINE_AGENT_HALF_OPEN_SETTLE_MS,
  MACHINE_AGENT_OPEN_BACKOFF_INITIAL_MS,
  MACHINE_AGENT_PUBLISH_COALESCE_MS,
  MachineAgentPublishBreaker,
  MachineAgentStore,
} from '../machine-agent-store';
import { MachineFlockCommandWatcher } from './machine-flock-command-watcher';
import { MachineFlockSyncCoordinator } from './machine-flock-sync-coordinator';

const noopLogger = {
  debug: vi.fn(),
  trace: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
};

const makeCoordinator = (syncOnce: (opts?: unknown) => Promise<unknown>) => {
  const binding = {
    transportId: 'streams',
    status: 'joined' as const,
    onStatusChange: vi.fn(() => vi.fn()),
    firstSyncedWithRemote: Promise.resolve(),
    waitUntilSynced: vi.fn(async () => {}),
    rejoin: vi.fn(async () => {}),
  };
  const joinRoom = vi.fn(async () => ({
    unsubscribe: vi.fn(),
    firstSyncedWithRemote: Promise.resolve(),
    waitUntilSynced: vi.fn(async () => {}),
    transportIds: () => ['streams'],
    subscription: () => binding,
    subscriptions: () => [binding],
    status: 'joined' as const,
    onStatusChange: vi.fn(() => vi.fn()),
    rejoin: vi.fn(async () => {}),
  }));
  const openFlockDoc = vi.fn(async () => ({
    flock: { scan: vi.fn(() => []), subscribe: vi.fn(() => vi.fn()) },
    syncOnce: vi.fn(syncOnce),
    joinRoom,
  }));
  const coordinator = new MachineFlockSyncCoordinator({
    repo: { openFlockDoc } as unknown as LoroRepo,
    workspaceId: 'workspace-1' as WorkspaceId,
    logger: noopLogger as never,
    retryBaseDelayMs: 1,
    retryMaxDelayMs: 2,
    random: () => 0.5,
  });
  return coordinator;
};

describe('MachineFlockSyncCoordinator sync confirmation', () => {
  it('observes loaded project registrations without acquiring, syncing or rewriting a catalog', async () => {
    const machineId = 'machine-1' as MachineId;
    const projectId = 'synthetic-project' as import('@lody/shared').LocalProjectId;
    const flock = new Flock();
    let allowIo = false;
    const handle = {
      flock,
      joinRoom: async () => {
        if (!allowIo) throw new Error('query tried to join');
        return {
          unsubscribe() {},
          firstSyncedWithRemote: Promise.resolve(),
          status: 'detached',
          onStatusChange: () => () => {},
          subscription: () => ({
            status: 'detached',
            firstSyncedWithRemote: Promise.resolve(),
            onStatusChange: () => () => {},
          }),
        };
      },
    };
    const coordinator = new MachineFlockSyncCoordinator({
      repo: {
        openFlockDoc: async () => {
          if (!allowIo) throw new Error('query tried to open storage');
          return handle;
        },
      } as unknown as LoroRepo,
      workspaceId: 'workspace-1' as WorkspaceId,
      logger: noopLogger as never,
    });
    expect(coordinator.peekLocalProjectRootPath(machineId, projectId)).toBeNull();
    writeMachineFlockRowToFlock(
      flock,
      {
        key: machineFlockKeys.localProject(projectId),
        value: {
          id: projectId,
          name: 'Synthetic',
          rootPath: '/synthetic/first',
          createdAtMs: 1,
        },
      },
      1
    );
    try {
      allowIo = true;
      await coordinator.ensureJoined(machineId);
      allowIo = false;
      expect(coordinator.peekLocalProjectRootPath(machineId, projectId)).toBe('/synthetic/first');
      writeMachineFlockRowToFlock(
        flock,
        {
          key: machineFlockKeys.localProject(projectId),
          value: {
            id: projectId,
            name: 'Synthetic',
            rootPath: '/synthetic/current',
            createdAtMs: 1,
          },
        },
        2
      );
      const before = await flock.exportFile();
      expect(coordinator.peekLocalProjectRootPath(machineId, projectId)).toBe('/synthetic/current');
      expect(await flock.exportFile()).toEqual(before);
    } finally {
      await coordinator.cleanUp();
    }
    expect(coordinator.peekLocalProjectRootPath(machineId, projectId)).toBeNull();
  });

  it('treats a zero-transport (offline) resolve as unconfirmed and keeps the doc dirty', async () => {
    // A vacuous resolve with no attached transports must never count as cloud
    // confirmation — that lie was exactly the "offline claimed as synced"
    // failure class this migration removes.
    const calls: unknown[] = [];
    const coordinator = makeCoordinator(async (opts?: unknown) => {
      calls.push(opts);
      return { ok: true, transports: [] };
    });
    const machineId = 'machine-1' as MachineId;
    coordinator.markDirty(machineId, { scheduleRetry: false });
    await expect(coordinator.syncNow(machineId, { scheduleRetry: false })).resolves.toBe(false);
    const beforeRetry = calls.length;
    // Still dirty: a later retryDirtyNow (fired on meta-room-synced after the
    // transport attaches) re-attempts this doc with skipHealthyLive: true.
    coordinator.retryDirtyNow('meta-room-synced');
    await Promise.resolve();
    await Promise.resolve();
    expect(calls.length).toBeGreaterThan(beforeRetry);
    expect(calls.at(-1)).toEqual({ skipHealthyLive: true });
    await coordinator.cleanUp();
  });

  it('bounds markDirtyAndWait to its timeout even when an earlier longer sync is in flight', async () => {
    vi.useFakeTimers();
    let releaseSync!: (value: { ok: boolean; transports: Array<{ ok: boolean }> }) => void;
    const coordinator = makeCoordinator(
      () =>
        new Promise((resolve) => {
          releaseSync = resolve;
        })
    );
    const machineId = 'machine-1' as MachineId;
    try {
      // Simulate an unrelated background write holding a 30s default activeSync.
      coordinator.markDirty(machineId, { reason: 'earlier-write', scheduleRetry: false });
      let settled = false;
      const waited = coordinator
        .markDirtyAndWait(machineId, { reason: 'rate-limit-refresh', timeoutMs: 5_000 })
        .then((ok) => {
          settled = true;
          return ok;
        });
      await vi.advanceTimersByTimeAsync(4_999);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await expect(waited).resolves.toBe(false);
      releaseSync({ ok: true, transports: [{ ok: true }] });
    } finally {
      await coordinator.cleanUp();
      vi.useRealTimers();
    }
  });

  it('uses skipHealthyLive for background pushes, keeps explicit syncNow full, awaits in-flight push before full sync, and does not bypass backoff on new markDirty', async () => {
    vi.useFakeTimers();
    const syncCalls: Array<{ options: unknown }> = [];
    let nextResult: () => Promise<unknown> = async () => ({ ok: true, transports: [{ ok: true }] });
    const binding = {
      transportId: 'streams',
      status: 'joined' as const,
      onStatusChange: vi.fn(() => vi.fn()),
      firstSyncedWithRemote: Promise.resolve(),
      waitUntilSynced: vi.fn(async () => {}),
      rejoin: vi.fn(async () => {}),
    };
    const syncOnceMock = vi.fn(async (opts?: unknown) => {
      syncCalls.push({ options: opts });
      return await nextResult();
    });
    const openFlockDoc = vi.fn(async () => ({
      flock: { scan: vi.fn(() => []), subscribe: vi.fn(() => vi.fn()) },
      syncOnce: syncOnceMock,
      joinRoom: vi.fn(async () => ({
        unsubscribe: vi.fn(),
        firstSyncedWithRemote: Promise.resolve(),
        waitUntilSynced: vi.fn(async () => {}),
        transportIds: () => ['streams'],
        subscription: () => binding,
        subscriptions: () => [binding],
        status: 'joined' as const,
        onStatusChange: vi.fn(() => vi.fn()),
        rejoin: vi.fn(async () => {}),
      })),
    }));
    const coordinator = new MachineFlockSyncCoordinator({
      repo: { openFlockDoc } as unknown as LoroRepo,
      workspaceId: 'workspace-1' as WorkspaceId,
      logger: noopLogger as never,
      retryBaseDelayMs: 1_000,
      retryMaxDelayMs: 60_000,
      random: () => 0.5,
    });
    const machineId = 'machine-1' as MachineId;

    try {
      // 1) Background push uses skipHealthyLive: true.
      let resolvePush!: (value: { ok: boolean; transports: Array<{ ok: boolean }> }) => void;
      nextResult = () =>
        new Promise((resolve) => {
          resolvePush = resolve;
        });
      coordinator.markDirty(machineId, { reason: 'agent-publish' });
      await vi.advanceTimersByTimeAsync(0);
      expect(syncCalls).toEqual([{ options: { skipHealthyLive: true } }]);

      // 2) Explicit syncNow while a lightweight push is in flight must wait for the push
      //    and then execute its own full sync (without skipHealthyLive).
      let fullSyncResolved = false;
      const fullSyncPromise = coordinator
        .syncNow(machineId, { reason: 'explicit-pull' })
        .then((ok) => {
          fullSyncResolved = true;
          return ok;
        });
      await vi.advanceTimersByTimeAsync(0);
      expect(fullSyncResolved).toBe(false);
      expect(syncCalls).toHaveLength(1);

      nextResult = async () => ({ ok: true, transports: [{ ok: true }] });
      resolvePush({ ok: true, transports: [{ ok: true }] });
      await expect(fullSyncPromise).resolves.toBe(true);
      expect(syncCalls).toEqual([{ options: { skipHealthyLive: true } }, { options: undefined }]);

      // 3) On 429/failure backoff, new markDirty must NOT clear retryTimer or bypass backoff.
      syncCalls.length = 0;
      nextResult = async () => {
        throw new Error('HTTP 429 Too Many Requests');
      };
      coordinator.markDirty(machineId, { reason: 'first-429' });
      await vi.advanceTimersByTimeAsync(0);
      expect(syncCalls).toHaveLength(1);

      // New dirty writes during active backoff timer must NOT trigger immediate syncOnce.
      coordinator.markDirty(machineId, { reason: 'during-backoff-1' });
      coordinator.markDirty(machineId, { reason: 'during-backoff-2' });
      await vi.advanceTimersByTimeAsync(500);
      expect(syncCalls).toHaveLength(1);

      // Only once the retry timer fires does the retry run (still with skipHealthyLive: true).
      nextResult = async () => ({ ok: true, transports: [{ ok: true }] });
      await vi.advanceTimersByTimeAsync(2_000);
      expect(syncCalls).toEqual([
        { options: { skipHealthyLive: true } },
        { options: { skipHealthyLive: true } },
      ]);

      // 4) Explicit resetBackoff: true DOES bypass an active backoff timer.
      syncCalls.length = 0;
      nextResult = async () => {
        throw new Error('HTTP 429 Too Many Requests');
      };
      coordinator.markDirty(machineId, { reason: 'second-429' });
      await vi.advanceTimersByTimeAsync(0);
      expect(syncCalls).toHaveLength(1);
      nextResult = async () => ({ ok: true, transports: [{ ok: true }] });
      coordinator.markDirty(machineId, { reason: 'manual-reset', resetBackoff: true });
      await vi.advanceTimersByTimeAsync(0);
      expect(syncCalls).toHaveLength(2);
    } finally {
      await coordinator.cleanUp();
      vi.useRealTimers();
    }
  });

  it('bounds :mf: ping-pong recoveries via circuit breaker, allows local edits while OPEN, recovers automatically when peer stops, and never blocks non-agent commands', async () => {
    vi.useFakeTimers();
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lody-mf-breaker-'));
    const workspaceId = 'ws-shared' as WorkspaceId;
    const sharedMachineId = 'd6c4c5be-ad92-5422-a207-b0229d1e4e54' as MachineId;
    const mfDocId = getMachineFlockDocId(workspaceId, sharedMachineId);

    const storeA = new MachineAgentStore({
      file: path.join(tempDir, 'host-a-agent-configs.json'),
      machineId: sharedMachineId,
      now: () => Date.now(),
    });
    const storeB = new MachineAgentStore({
      file: path.join(tempDir, 'host-b-agent-configs.json'),
      machineId: sharedMachineId,
      now: () => Date.now(),
    });

    const flockA = new Flock();
    const flockB = new Flock();
    storeA.completeMigration(flockA as unknown as MachineFlockWritableFlock, {
      localAgentTypes: [],
      legacyConfigs: [],
    });
    storeB.completeMigration(flockB as unknown as MachineFlockWritableFlock, {
      localAgentTypes: [],
      legacyConfigs: [],
    });
    expect(
      storeA.control({
        action: 'save',
        operationId: '00000000-0000-4000-8000-000000000001',
        expectedRevision: null,
        config: {
          id: 'agent-a',
          machineId: sharedMachineId,
          name: 'Host A Claude',
          cliType: 'builtin',
          agentType: 'claude',
          env: {},
        },
      })
    ).toMatchObject({ ok: true });
    expect(
      storeB.control({
        action: 'save',
        operationId: '00000000-0000-4000-8000-000000000002',
        expectedRevision: null,
        config: {
          id: 'agent-b',
          machineId: sharedMachineId,
          name: 'Host B Claude',
          cliType: 'builtin',
          agentType: 'claude',
          env: {},
        },
      })
    ).toMatchObject({ ok: true });

    const writes: Array<{ producer: 'A' | 'B'; visibleAgentIds: string[] }> = [];
    let peerBOnline = true;
    const peerACommandsSeen: string[] = [];

    const makePeer = (
      label: 'A' | 'B',
      localFlock: Flock,
      remoteFlock: Flock,
      store: MachineAgentStore,
      options: { legacyUnthrottled?: boolean } = {}
    ) => {
      const logger = {
        debug: vi.fn(),
        trace: vi.fn(),
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
      };
      const binding = {
        transportId: 'streams',
        status: 'joined' as const,
        onStatusChange: () => () => {},
        firstSyncedWithRemote: Promise.resolve(),
        waitUntilSynced: async () => {},
        rejoin: async () => {},
      };
      const handle = {
        flock: localFlock,
        joinRoom: async () => ({
          unsubscribe: () => {},
          firstSyncedWithRemote: Promise.resolve(),
          waitUntilSynced: async () => {},
          transportIds: () => ['streams'],
          subscription: () => binding,
          subscriptions: () => [binding],
          status: 'joined' as const,
          onStatusChange: () => () => {},
          rejoin: async () => {},
        }),
        syncOnce: async () => {
          const payload = localFlock.exportFile();
          const visibleAgentIds = Object.keys(
            getMachineFlockAgentConfigs(
              readMachineFlockRowsFromFlock(localFlock as unknown as MachineFlockWritableFlock)
            )
          ).sort();
          writes.push({ producer: label, visibleAgentIds });
          setTimeout(() => {
            if (label === 'A' && !peerBOnline) return;
            remoteFlock.importFile(payload);
          }, 50);
          return { ok: true, transports: [{ ok: true }] };
        },
      };
      const repo = { openFlockDoc: async () => handle } as unknown as LoroRepo;
      const coordinator = new MachineFlockSyncCoordinator({
        repo,
        workspaceId,
        logger: logger as never,
      });
      const breaker = options.legacyUnthrottled
        ? null
        : new MachineAgentPublishBreaker({
            workspaceId,
            machineId: sharedMachineId,
            logger,
            onScheduledCheck: () => {
              void publishMachineAgents({ fromTimer: true });
            },
            now: () => Date.now(),
          });
      const publishMachineAgents = async (publishOptions: { fromTimer?: boolean } = {}) => {
        if (label === 'B' && !peerBOnline) return;
        const opened = await repo.openFlockDoc(mfDocId);
        const flock = opened.flock as unknown as MachineFlockWritableFlock;
        const changed = breaker
          ? breaker.runPlan(store, flock, store.planPublish(flock), publishOptions)
          : store.publish(flock);
        if (!changed) return;
        coordinator.markDirty(sharedMachineId, { reason: 'machine-agents-publish' });
      };
      const watcher = new MachineFlockCommandWatcher({
        repo,
        docId: mfDocId,
        logContext: `peer=${label}`,
        waitForRemoteAuthority: false,
        logger: logger as never,
        onEvents: (events: readonly MachineFlockEvent[]) => {
          for (const event of events) {
            if (label === 'A' && event.key[0] === 'cmd' && event.key[1] === 'deleteLocalProject') {
              peerACommandsSeen.push(String(event.key[2]));
            }
          }
          if (events.some((event) => isMachineOwnedSharedFamily(event.key[0]))) {
            void publishMachineAgents();
          }
        },
        onReady: () => {},
      });
      return { coordinator, watcher, breaker, logger, publishMachineAgents };
    };

    const peerA = makePeer('A', flockA, flockB, storeA);
    const peerB = makePeer('B', flockB, flockA, storeB);

    try {
      await Promise.all([peerA.watcher.start(), peerB.watcher.start()]);
      void peerA.publishMachineAgents();
      // Advance 30s — plenty of time for 1s coalesce rounds to trip both breakers.
      await vi.advanceTimersByTimeAsync(30_000);

      // Both daemons combined must perform at most 6 recoveries (3 each) before the loop stops:
      // once Peer A hits its 4th attempt and enters OPEN without writing, Peer B receives no
      // further updates and the ping-pong halts completely.
      expect(writes.length).toBeLessThanOrEqual(6);
      expect(peerA.breaker?.currentState).toBe('OPEN');
      expect(peerA.logger.warn).toHaveBeenCalledTimes(1);

      // Advance up to 1ms before the first 5m probe: ZERO additional writes!
      const writesAtOpen = writes.length;
      await vi.advanceTimersByTimeAsync(MACHINE_AGENT_OPEN_BACKOFF_INITIAL_MS - 30_001);
      expect(writes.length).toBe(writesAtOpen);

      // Non-agent commands (e.g. deleteLocalProjectCommand) are NOT blocked while OPEN.
      writeMachineFlockRowToFlock(
        flockA as unknown as MachineFlockWritableFlock,
        {
          key: machineFlockKeys.deleteLocalProjectCommand(
            'proj-1' as import('@lody/shared').LocalProjectId
          ),
          value: { v: 1, requestedAt: Date.now() },
        },
        Date.now()
      );
      expect(peerACommandsSeen).toEqual(['proj-1']);

      // Non-display local mutation (approval) does NOT bypass OPEN circuit.
      storeA.control({
        action: 'approve',
        kind: 'command',
        id: 'sha256:cmd-1',
      });
      await peerA.publishMachineAgents();
      expect(writes.length).toBe(writesAtOpen);

      // Real local display edit while OPEN publishes once immediately without resetting backoff.
      expect(
        storeA.control({
          action: 'save',
          operationId: '00000000-0000-4000-8000-000000000003',
          expectedRevision: 1,
          config: {
            id: 'agent-a',
            machineId: sharedMachineId,
            name: 'Host A Claude Renamed',
            cliType: 'builtin',
            agentType: 'claude',
            env: {},
          },
        })
      ).toMatchObject({ ok: true });
      await peerA.publishMachineAgents();
      await vi.advanceTimersByTimeAsync(100);
      expect(writes.length).toBe(writesAtOpen + 1);
      expect(peerA.breaker?.currentState).toBe('OPEN');

      // Peer B stops; Peer A's 5m probe runs automatically via timer:
      // since Peer A's local edit is already reflected in flockA (no diff), HALF_OPEN
      // immediately transitions back to CLOSED and logs info.
      peerBOnline = false;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(peerA.breaker?.currentState).toBe('CLOSED');
      expect(peerA.logger.info).toHaveBeenCalledTimes(1);

      // Single-machine tamper recovers normally after 1s coalesce.
      const beforeSingleTamper = writes.length;
      writeMachineFlockRowToFlock(
        flockA as unknown as MachineFlockWritableFlock,
        {
          key: machineFlockKeys.agentConfig('agent-a' as import('@lody/shared').AgentConfigId),
          value: {
            id: 'agent-a' as import('@lody/shared').AgentConfigId,
            machineId: sharedMachineId,
            name: 'Tampered',
            cliType: 'builtin',
            agentType: 'claude',
            env: {},
          },
        },
        Date.now()
      );
      await vi.advanceTimersByTimeAsync(MACHINE_AGENT_PUBLISH_COALESCE_MS + 100);
      expect(writes.length).toBe(beforeSingleTamper + 1);
      expect(
        getMachineFlockAgentConfigs(
          readMachineFlockRowsFromFlock(flockA as unknown as MachineFlockWritableFlock)
        )['agent-a' as import('@lody/shared').AgentConfigId]?.name
      ).toBe('Host A Claude Renamed');

      // Single-sided legacy peer (no breaker) still stops because fixed Peer A opens after 3 recoveries.
      peerB.watcher.stop();
      peerB.breaker?.cleanUp();
      const legacyPeerB = makePeer('B', flockB, flockA, storeB, { legacyUnthrottled: true });
      peerBOnline = true;
      await legacyPeerB.watcher.start();
      const beforeLegacy = writes.length;
      void legacyPeerB.publishMachineAgents();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(peerA.breaker?.currentState).toBe('OPEN');
      const afterLegacyOpen = writes.length;
      expect(afterLegacyOpen - beforeLegacy).toBeLessThanOrEqual(8);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(writes.length).toBe(afterLegacyOpen);
      // When the legacy peer stops, Peer A probes at 5m (HALF_OPEN, 1 recovery) and settles after 10m -> CLOSED.
      peerBOnline = false;
      legacyPeerB.watcher.stop();
      await vi.advanceTimersByTimeAsync(MACHINE_AGENT_OPEN_BACKOFF_INITIAL_MS);
      expect(peerA.breaker?.currentState).toBe('HALF_OPEN');
      expect(writes.length).toBe(afterLegacyOpen + 1);
      await vi.advanceTimersByTimeAsync(MACHINE_AGENT_HALF_OPEN_SETTLE_MS);
      expect(peerA.breaker?.currentState).toBe('CLOSED');
      await legacyPeerB.coordinator.cleanUp();
    } finally {
      peerA.breaker?.cleanUp();
      peerB.breaker?.cleanUp();
      peerA.watcher.stop();
      peerB.watcher.stop();
      await Promise.all([peerA.coordinator.cleanUp(), peerB.coordinator.cleanUp()]);
      await fs.rm(tempDir, { recursive: true, force: true });
      vi.useRealTimers();
    }
  });
});
