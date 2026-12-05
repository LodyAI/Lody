import { LoroDoc } from 'loro-crdt';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildScheduleRegistryRow,
  getMachineFlockDocId,
  getMachineRoomId,
  getScheduleRegistryFlockDocId,
  getScheduleRoomId,
  ScheduleDefinitionSchema,
  scheduleRegistryKeys,
  type ScheduleDocument,
  type ScheduleRegistryRow,
  type WorkspaceId,
} from '@lody/shared';
import { ScheduleRepository } from '@lody/shared/schedule-repository';
import type { LoroDocumentManager } from '../loro/doc';
import type { TonboHoldHandle } from '../tonbo-hold';
import type { ReconcileMachineScheduleAlarmsInput } from '../workspace';
import type { Logger } from '@/utils/logger';
import {
  collectEnabledTimedScheduleAlarms,
  createScheduleWorkspace,
  hashScheduleAlarmSnapshot,
  type ScheduleWorkspaceHandle,
} from './schedule-workspace';

const silentLogger: Logger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  success: vi.fn(),
  debug: vi.fn(),
  trace: vi.fn(),
  setLevel: vi.fn(),
  child: () => silentLogger,
  close: async () => {},
};

function makeFlock() {
  const map = new Map<string, { key: string[]; value: unknown }>();
  const listeners = new Set<() => void>();
  return {
    get: (key: string[]) => map.get(JSON.stringify(key))?.value,
    set: (key: string[], value: unknown) => {
      map.set(JSON.stringify(key), { key: [...key], value });
      for (const listener of [...listeners]) listener();
    },
    delete: (key: string[]) => {
      map.delete(JSON.stringify(key));
    },
    scan: (options?: { prefix?: string[] }) => {
      const prefix = options?.prefix ?? [];
      return [...map.values()].filter((entry) =>
        prefix.every((part, idx) => entry.key[idx] === part)
      );
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

function makeDocument(overrides: {
  scheduleId: string;
  enabled?: boolean;
  trigger?: ScheduleDocument['definition']['trigger'];
  activeFrom?: number;
  ownerId?: string;
  machineId?: string;
}): ScheduleDocument {
  return {
    definition: ScheduleDefinitionSchema.parse({
      scheduleId: overrides.scheduleId,
      title: `Task ${overrides.scheduleId}`,
      ownerId: overrides.ownerId ?? 'user-1',
      machineId: overrides.machineId ?? 'machine-1',
      enabled: overrides.enabled ?? true,
      activationId: `act-${overrides.scheduleId}`,
      activeFrom: overrides.activeFrom ?? 0,
      trigger: overrides.trigger ?? {
        kind: 'interval',
        everyMs: 300_000,
        anchorAt: '1970-01-01T00:00:00Z',
      },
      misfirePolicy: { kind: 'run_once' },
      overlapPolicy: 'queue_one',
      agent: { agentConfigId: 'agent-1' },
      retryPolicy: { dispatchMaxAttempts: 5, dispatchMaxAgeMs: 86_400_000 },
      createdAt: 0,
      updatedAt: 0,
      createdBy: overrides.ownerId ?? 'user-1',
    }),
    prompt: `Sensitive prompt for ${overrides.scheduleId}`,
    timeline: [],
  };
}

async function seedSchedule(
  repo: {
    openFlockDoc: (id: string) => Promise<{ flock: ReturnType<typeof makeFlock> }>;
    openPersistedDoc: (id: string) => Promise<{ doc: LoroDoc }>;
    flush: () => Promise<void>;
  },
  workspaceId: string,
  doc: ScheduleDocument
): Promise<ScheduleRegistryRow> {
  const repository = new ScheduleRepository(repo as never, workspaceId as WorkspaceId);
  const persisted = await repo.openPersistedDoc(getScheduleRoomId(doc.definition.scheduleId));
  const root = persisted.doc.getMap('definition');
  for (const [k, v] of Object.entries(doc.definition)) {
    root.set(k, v as never);
  }
  persisted.doc.getText('prompt').insert(0, doc.prompt);
  const row = buildScheduleRegistryRow(doc);
  const registry = await repo.openFlockDoc(getScheduleRegistryFlockDocId(workspaceId));
  registry.flock.set(scheduleRegistryKeys.schedule(row.scheduleId), row);
  void repository;
  return row;
}

const handles: ScheduleWorkspaceHandle[] = [];
afterEach(async () => {
  while (handles.length > 0) {
    const h = handles.pop();
    if (h) await h.dispose();
  }
});

function createWorkspaceHarness(options: {
  initialNow: number;
  userId?: string;
  contentMode?: 'plaintext' | 'e2ee';
  genesisHash?: string;
  isEncryptedWorkspace?: boolean;
  localOnly?: boolean;
  holdEnabled?: boolean;
  authorizeMember?: (request: { ownerId: string; localProjectId?: string }) => Promise<boolean>;
  reconcileCloudAlarms?: (
    input: ReconcileMachineScheduleAlarmsInput,
    opts?: { signal?: AbortSignal }
  ) => Promise<void>;
  reconcileRetryCooldownMs?: number;
  reconcileMissingFunctionCooldownMs?: number;
  reconcileTimeoutMs?: number;
}) {
  let now = options.initialNow;
  const workspaceId = 'ws-1' as WorkspaceId;
  const userId = options.userId ?? 'svc_ws_ws-1';
  const registryFlock = makeFlock();
  const machineFlock = makeFlock();
  machineFlock.set(['agentConfig', 'agent-1'], {
    id: 'agent-1',
    name: 'Claude',
    machineId: 'machine-1',
    cliType: 'builtin',
    agentType: 'claude',
  });
  const docs = new Map<string, LoroDoc>();
  const statusListeners = new Set<(status: 'joined' | 'disconnected') => void>();
  let status: 'joined' | 'disconnected' = 'joined';

  const streamsBinding = {
    get status() {
      return status;
    },
    onStatusChange: (listener: (next: 'joined' | 'disconnected') => void) => {
      statusListeners.add(listener);
      return () => statusListeners.delete(listener);
    },
    firstSyncedWithRemote: Promise.resolve(),
    waitUntilSynced: async () => {},
  };

  const repo = {
    openFlockDoc: async (id: string) => {
      if (id === getScheduleRegistryFlockDocId(workspaceId)) {
        return {
          flock: registryFlock,
          joinRoom: async () => ({
            subscription: () => streamsBinding,
            unsubscribe: () => {},
          }),
        };
      }
      if (id === getMachineFlockDocId(workspaceId, 'machine-1')) {
        return { flock: machineFlock };
      }
      return { flock: makeFlock() };
    },
    openPersistedDoc: async (id: string) => {
      let doc = docs.get(id);
      if (!doc) {
        doc = new LoroDoc();
        docs.set(id, doc);
      }
      return { doc };
    },
    getDocMeta: async (id: string) => {
      if (id === getMachineRoomId('machine-1')) {
        return {
          meta: {
            id: 'machine-1',
            name: 'cloud-1',
            ownerUserId: userId,
          },
        };
      }
      return undefined;
    },
    flush: async () => {},
  };

  const manager = {
    repo,
    syncDocOrThrow: async () => {},
    getOrCreateSessionDoc: async () => {
      throw new Error('unexpected session read');
    },
  } as unknown as LoroDocumentManager;

  const markActivity = vi.fn();
  const tonboHold: TonboHoldHandle = {
    isEnabled: options.holdEnabled ?? true,
    markActivity,
    beginWork: vi.fn(),
    endWork: vi.fn(),
    withWork: async (_id, fn) => await fn(),
  };

  return {
    workspaceId,
    repo,
    registryFlock,
    tonboHold,
    markActivity,
    setNow: (nextNow: number) => {
      now = nextNow;
    },
    start: async () => {
      const handle = await createScheduleWorkspace({
        manager,
        workspace: {
          id: workspaceId,
          name: 'Workspace',
          slug: 'ws',
          role: 'owner',
          ...(options.contentMode ? { contentMode: options.contentMode } : {}),
          ...(options.genesisHash ? { genesisHash: options.genesisHash } : {}),
        },
        auth: {
          token: 'cli-token-1',
          userId,
          userName: 'Owner',
          userEmail: 'owner@example.com',
          machineId: 'machine-1',
          machineName: 'cloud-1',
        },
        localOnly: options.localOnly ?? false,
        isEncryptedWorkspace: options.isEncryptedWorkspace,
        tonboHold,
        now: () => now,
        authorizeMember: options.authorizeMember,
        reconcileCloudAlarms: options.reconcileCloudAlarms,
        reconcileRetryCooldownMs: options.reconcileRetryCooldownMs,
        reconcileMissingFunctionCooldownMs: options.reconcileMissingFunctionCooldownMs,
        reconcileTimeoutMs: options.reconcileTimeoutMs,
        storeFilename: ':memory:',
        logger: silentLogger,
        hasSessionWork: () => false,
        dispatchQuotaSchedule: async () => 'dispatched',
        hasSessionTurnWork: () => false,
      });
      handles.push(handle);
      return handle;
    },
  };
}

describe('schedule-workspace cloud machine pre-warm and alarm reconciliation', () => {
  it('marks schedule-due-soon activity when next slot is within 90 seconds, even if runtime projection is unchanged', async () => {
    const h = createWorkspaceHarness({
      initialNow: 240_000,
      reconcileCloudAlarms: vi.fn(async () => {}),
    });
    const doc = makeDocument({ scheduleId: 'sched-soon', ownerId: 'user-human' });
    await seedSchedule(h.repo, h.workspaceId, doc);

    const ws = await h.start();
    await ws.evaluate();
    await ws.flushReconcile?.();
    expect(h.markActivity).toHaveBeenCalledWith('schedule-due-soon');

    h.markActivity.mockClear();
    h.setNow(255_000);
    await ws.evaluate();
    await ws.flushReconcile?.();
    expect(h.markActivity).toHaveBeenCalledWith('schedule-due-soon');
  });

  it('does not mark schedule-due-soon when next slot is more than 90 seconds away or manual', async () => {
    const h = createWorkspaceHarness({
      initialNow: 180_000,
      reconcileCloudAlarms: vi.fn(async () => {}),
    });
    await seedSchedule(
      h.repo,
      h.workspaceId,
      makeDocument({ scheduleId: 'sched-later', ownerId: 'user-human' })
    );
    await seedSchedule(
      h.repo,
      h.workspaceId,
      makeDocument({
        scheduleId: 'sched-manual',
        ownerId: 'user-human',
        trigger: { kind: 'manual' },
      })
    );

    const ws = await h.start();
    await ws.evaluate();
    await ws.flushReconcile?.();
    expect(h.markActivity).not.toHaveBeenCalledWith('schedule-due-soon');
  });

  it('claims human member schedules and manual runs on managed cloud machines and enforces member authorization', async () => {
    const reconcileCloudAlarms = vi.fn(async () => {});
    let memberAllowed = true;
    const authorizeMember = vi.fn(async () => memberAllowed);
    const h = createWorkspaceHarness({
      initialNow: 300_000,
      userId: 'svc_ws_ws-1',
      authorizeMember,
      reconcileCloudAlarms,
    });

    const doc = makeDocument({
      scheduleId: 'sched-member',
      ownerId: 'user-alice',
      trigger: { kind: 'manual' },
    });
    await seedSchedule(h.repo, h.workspaceId, doc);

    const timedDoc = makeDocument({
      scheduleId: 'sched-timed',
      ownerId: 'user-bob',
      trigger: { kind: 'interval', everyMs: 600_000, anchorAt: '1970-01-01T00:00:00Z' },
    });
    await seedSchedule(h.repo, h.workspaceId, timedDoc);

    const ws = await h.start();
    await ws.evaluate();
    await ws.flushReconcile?.();

    expect(reconcileCloudAlarms).toHaveBeenCalledTimes(1);
    expect(reconcileCloudAlarms.mock.calls[0]?.[0]).toEqual({
      cliToken: 'cli-token-1',
      workspaceId: 'ws-1',
      lodyMachineId: 'machine-1',
      alarms: [
        {
          scheduleId: 'sched-timed',
          ownerUserId: 'user-bob',
          enabled: true,
          trigger: { kind: 'interval', everyMs: 600_000, anchorAt: '1970-01-01T00:00:00.000Z' },
          activeFrom: 0,
        },
      ],
      batch: {
        generation: expect.any(String),
        chunkIndex: 0,
        totalChunks: 1,
        startedAt: 300_000,
      },
    });

    memberAllowed = false;
    h.registryFlock.set(['manual', 'sched-member', 'run-removed'], {
      scheduleId: 'sched-member',
      actorId: 'user-alice',
      manualRunId: 'run-removed',
      activationId: 'act-sched-member',
      requestedAt: 300_000,
    });
    await ws.evaluate();
    await ws.flushReconcile?.();
    expect(authorizeMember).toHaveBeenCalledWith({
      ownerId: 'user-alice',
      localProjectId: undefined,
    });
    const runtimeRow = h.registryFlock.get(
      scheduleRegistryKeys.runtime('sched-member', 'machine-1')
    ) as { queueState?: string; blockedCode?: string } | undefined;
    expect(runtimeRow?.queueState).toBe('blocked');
    expect(runtimeRow?.blockedCode).toBe('OWNER_OR_AGENT_UNAVAILABLE');
  });

  it('preserves strict owner isolation on private machines and skips Convex reconciliation', async () => {
    const reconcileCloudAlarms = vi.fn(async () => {});
    const h = createWorkspaceHarness({
      initialNow: 100_000,
      userId: 'user-owner',
      reconcileCloudAlarms,
    });
    await seedSchedule(
      h.repo,
      h.workspaceId,
      makeDocument({ scheduleId: 'sched-mine', ownerId: 'user-owner' })
    );
    await seedSchedule(
      h.repo,
      h.workspaceId,
      makeDocument({ scheduleId: 'sched-other', ownerId: 'user-other' })
    );

    const ws = await h.start();
    await ws.evaluate();
    await ws.flushReconcile?.();

    expect(reconcileCloudAlarms).not.toHaveBeenCalled();
    expect(
      h.registryFlock.get(scheduleRegistryKeys.runtime('sched-mine', 'machine-1'))
    ).toBeDefined();
    expect(
      h.registryFlock.get(scheduleRegistryKeys.runtime('sched-other', 'machine-1'))
    ).toBeUndefined();
  });

  it('never leaks E2EE schedule metadata to Convex while keeping local 90s due-soon pre-warm active', async () => {
    const reconcileE2ee = vi.fn(async () => {});
    const h = createWorkspaceHarness({
      initialNow: 240_000,
      userId: 'svc_ws_ws-1',
      contentMode: 'e2ee',
      isEncryptedWorkspace: true,
      reconcileCloudAlarms: reconcileE2ee,
    });
    await seedSchedule(
      h.repo,
      h.workspaceId,
      makeDocument({ scheduleId: 'sched-e2ee', ownerId: 'svc_ws_ws-1' })
    );

    const ws = await h.start();
    await ws.evaluate();
    await ws.flushReconcile?.();

    expect(reconcileE2ee).not.toHaveBeenCalled();
    expect(h.markActivity).toHaveBeenCalledWith('schedule-due-soon');
  });

  it('coalesces concurrent reconcile updates in a single-flight background task without blocking evaluate() and cancels on dispose()', async () => {
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let callCount = 0;
    const receivedSnapshots: ReconcileMachineScheduleAlarmsInput[] = [];
    const signals: AbortSignal[] = [];

    const reconcileCloudAlarms = vi.fn(
      async (input: ReconcileMachineScheduleAlarmsInput, opts?: { signal?: AbortSignal }) => {
        callCount += 1;
        receivedSnapshots.push(input);
        if (opts?.signal) signals.push(opts.signal);
        if (callCount === 1) {
          await firstGate;
        }
      }
    );

    const h = createWorkspaceHarness({
      initialNow: 100_000,
      userId: 'svc_ws_ws-1',
      reconcileCloudAlarms,
    });
    await seedSchedule(
      h.repo,
      h.workspaceId,
      makeDocument({
        scheduleId: 'sched-1',
        ownerId: 'user-alice',
        trigger: { kind: 'cron', expression: '0 * * * *', timeZone: 'UTC' },
      })
    );

    const ws = await h.start();
    await expect(ws.evaluate()).resolves.toBeUndefined();
    expect(callCount).toBe(1);

    h.registryFlock.set(
      scheduleRegistryKeys.schedule('sched-1'),
      buildScheduleRegistryRow(
        makeDocument({
          scheduleId: 'sched-1',
          ownerId: 'user-alice',
          trigger: { kind: 'cron', expression: '15 * * * *', timeZone: 'UTC' },
        })
      )
    );
    await ws.evaluate();
    h.registryFlock.set(
      scheduleRegistryKeys.schedule('sched-1'),
      buildScheduleRegistryRow(
        makeDocument({
          scheduleId: 'sched-1',
          ownerId: 'user-alice',
          trigger: { kind: 'cron', expression: '30 * * * *', timeZone: 'UTC' },
        })
      )
    );
    await ws.evaluate();
    expect(callCount).toBe(1);

    releaseFirst();
    await ws.flushReconcile?.();
    expect(callCount).toBe(2);
    expect(receivedSnapshots[1]?.alarms[0]?.trigger).toEqual({
      kind: 'cron',
      expression: '30 * * * *',
      timeZone: 'UTC',
    });

    await ws.dispose();
    expect(signals.every((s) => !s.aborted)).toBe(true);
  });

  it('aborts in-flight reconcile request on dispose()', async () => {
    let observedSignal: AbortSignal | undefined;
    const reconcileCloudAlarms = vi.fn(
      (_input: ReconcileMachineScheduleAlarmsInput, opts?: { signal?: AbortSignal }) => {
        observedSignal = opts?.signal;
        return new Promise<void>(() => {});
      }
    );
    const h = createWorkspaceHarness({
      initialNow: 100_000,
      userId: 'svc_ws_ws-1',
      reconcileCloudAlarms,
    });
    await seedSchedule(
      h.repo,
      h.workspaceId,
      makeDocument({ scheduleId: 'sched-hang', ownerId: 'user-alice' })
    );

    const ws = await h.start();
    await ws.evaluate();
    expect(observedSignal?.aborted).toBe(false);
    await ws.dispose();
    expect(observedSignal?.aborted).toBe(true);
  });

  it('batches more than 200 alarms in 200-item chunks with matching generation metadata', async () => {
    const reconcileCloudAlarms = vi.fn(async () => {});
    const h = createWorkspaceHarness({
      initialNow: 100_000,
      userId: 'svc_ws_ws-1',
      reconcileCloudAlarms,
    });
    for (let i = 0; i < 205; i += 1) {
      const id = `sched-${String(i).padStart(3, '0')}`;
      await seedSchedule(
        h.repo,
        h.workspaceId,
        makeDocument({ scheduleId: id, ownerId: 'user-alice', activeFrom: 200_000 })
      );
    }

    const ws = await h.start();
    await ws.evaluate();
    await ws.flushReconcile?.();

    expect(reconcileCloudAlarms).toHaveBeenCalledTimes(2);
    const firstBatch = reconcileCloudAlarms.mock
      .calls[0]?.[0] as ReconcileMachineScheduleAlarmsInput;
    const secondBatch = reconcileCloudAlarms.mock
      .calls[1]?.[0] as ReconcileMachineScheduleAlarmsInput;
    expect(firstBatch.alarms).toHaveLength(200);
    expect(secondBatch.alarms).toHaveLength(5);
    expect(firstBatch.batch).toEqual({
      generation: expect.any(String),
      chunkIndex: 0,
      totalChunks: 2,
      startedAt: 100_000,
    });
    expect(secondBatch.batch).toEqual({
      generation: firstBatch.batch?.generation,
      chunkIndex: 1,
      totalChunks: 2,
      startedAt: 100_000,
    });
    expect(JSON.stringify([firstBatch, secondBatch])).not.toContain('Sensitive prompt');
  });

  it('invalidates lastReconciledAlarmHash after a mid-batch chunk failure so reverting to A re-reconciles', async () => {
    let failSecondChunk = true;
    const reconcileCloudAlarms = vi.fn(async (input: ReconcileMachineScheduleAlarmsInput) => {
      if (failSecondChunk && input.batch?.chunkIndex === 1) {
        throw new Error('chunk 1 network drop');
      }
    });
    const h = createWorkspaceHarness({
      initialNow: 100_000,
      userId: 'svc_ws_ws-1',
      reconcileCloudAlarms,
    });
    await seedSchedule(
      h.repo,
      h.workspaceId,
      makeDocument({ scheduleId: 'sched-000', ownerId: 'user-alice', activeFrom: 200_000 })
    );

    const ws = await h.start();
    await ws.evaluate();
    await ws.flushReconcile?.();
    expect(reconcileCloudAlarms).toHaveBeenCalledTimes(1);
    expect(reconcileCloudAlarms.mock.calls[0]?.[0].alarms).toHaveLength(1);

    const addedIds: string[] = [];
    for (let i = 1; i < 205; i += 1) {
      const id = `sched-${String(i).padStart(3, '0')}`;
      addedIds.push(id);
      h.registryFlock.set(
        scheduleRegistryKeys.schedule(id),
        buildScheduleRegistryRow(
          makeDocument({ scheduleId: id, ownerId: 'user-alice', activeFrom: 200_000 })
        )
      );
    }

    h.setNow(101_000);
    await ws.evaluate();
    await ws.flushReconcile?.();
    expect(reconcileCloudAlarms).toHaveBeenCalledTimes(3);
    expect(reconcileCloudAlarms.mock.calls[1]?.[0].batch?.chunkIndex).toBe(0);
    expect(reconcileCloudAlarms.mock.calls[2]?.[0].batch?.chunkIndex).toBe(1);

    for (const id of addedIds) {
      h.registryFlock.delete(scheduleRegistryKeys.schedule(id));
    }
    failSecondChunk = false;
    h.setNow(165_000);
    await ws.evaluate();
    await ws.flushReconcile?.();
    expect(reconcileCloudAlarms).toHaveBeenCalledTimes(4);
    expect(reconcileCloudAlarms.mock.calls[3]?.[0].alarms).toHaveLength(1);
    expect(reconcileCloudAlarms.mock.calls[3]?.[0].alarms[0]?.scheduleId).toBe('sched-000');
  });

  it('includes batch.startedAt on single-batch reconciles and invalidates lastReconciledAlarmHash when a single-batch request times out before reverting to A', async () => {
    let callIndex = 0;
    const reconcileCloudAlarms = vi.fn(
      async (_input: ReconcileMachineScheduleAlarmsInput, opts?: { signal?: AbortSignal }) => {
        callIndex += 1;
        if (callIndex === 2) {
          return await new Promise<void>((_resolve, reject) => {
            opts?.signal?.addEventListener('abort', () => reject(new Error('timeout abort')), {
              once: true,
            });
          });
        }
      }
    );
    const h = createWorkspaceHarness({
      initialNow: 100_000,
      userId: 'svc_ws_ws-1',
      reconcileCloudAlarms,
      reconcileTimeoutMs: 25,
    });
    await seedSchedule(
      h.repo,
      h.workspaceId,
      makeDocument({ scheduleId: 'sched-a', ownerId: 'user-alice', activeFrom: 200_000 })
    );

    const ws = await h.start();
    await ws.evaluate();
    await ws.flushReconcile?.();
    expect(reconcileCloudAlarms).toHaveBeenCalledTimes(1);
    expect(reconcileCloudAlarms.mock.calls[0]?.[0].batch).toEqual({
      generation: expect.any(String),
      chunkIndex: 0,
      totalChunks: 1,
      startedAt: 100_000,
    });

    h.registryFlock.set(
      scheduleRegistryKeys.schedule('sched-b'),
      buildScheduleRegistryRow(
        makeDocument({ scheduleId: 'sched-b', ownerId: 'user-alice', activeFrom: 200_000 })
      )
    );
    h.setNow(105_000);
    await ws.evaluate();
    await ws.flushReconcile?.();
    expect(reconcileCloudAlarms).toHaveBeenCalledTimes(2);
    expect(reconcileCloudAlarms.mock.calls[1]?.[0].batch).toEqual({
      generation: expect.any(String),
      chunkIndex: 0,
      totalChunks: 1,
      startedAt: 105_000,
    });

    h.registryFlock.delete(scheduleRegistryKeys.schedule('sched-b'));
    h.setNow(170_000);
    await ws.evaluate();
    await ws.flushReconcile?.();
    expect(reconcileCloudAlarms).toHaveBeenCalledTimes(3);
    expect(reconcileCloudAlarms.mock.calls[2]?.[0].alarms.map((a) => a.scheduleId)).toEqual([
      'sched-a',
    ]);
    expect(reconcileCloudAlarms.mock.calls[2]?.[0].batch).toEqual({
      generation: expect.any(String),
      chunkIndex: 0,
      totalChunks: 1,
      startedAt: 170_000,
    });
  });

  it('uses a long cooldown instead of permanently disabling on missing backend mutation and recovers after cooldown', async () => {
    let missingFn = true;
    const reconcileFn = vi.fn(async () => {
      if (missingFn) {
        throw new Error(
          "[CONVEX M(cloudMachines:reconcileMachineScheduleAlarmsForCli)] Could not find public function for 'cloudMachines:reconcileMachineScheduleAlarmsForCli'"
        );
      }
    });
    const h = createWorkspaceHarness({
      initialNow: 250_000,
      userId: 'svc_ws_ws-1',
      reconcileCloudAlarms: reconcileFn,
      reconcileMissingFunctionCooldownMs: 600_000,
    });
    await seedSchedule(
      h.repo,
      h.workspaceId,
      makeDocument({ scheduleId: 'sched-1', ownerId: 'user-alice' })
    );

    const ws = await h.start();
    await ws.evaluate();
    await ws.flushReconcile?.();
    expect(reconcileFn).toHaveBeenCalledTimes(1);
    expect(h.markActivity).toHaveBeenCalledWith('schedule-due-soon');

    h.setNow(500_000);
    await ws.evaluate();
    await ws.flushReconcile?.();
    expect(reconcileFn).toHaveBeenCalledTimes(1);

    missingFn = false;
    h.setNow(860_000);
    await ws.evaluate();
    await ws.flushReconcile?.();
    expect(reconcileFn).toHaveBeenCalledTimes(2);

    await ws.evaluate();
    await ws.flushReconcile?.();
    expect(reconcileFn).toHaveBeenCalledTimes(2);
  });

  it('collectEnabledTimedScheduleAlarms distinguishes managed cloud machine vs private machine ownership', () => {
    const rows = [
      buildScheduleRegistryRow(makeDocument({ scheduleId: 's1', ownerId: 'user-alice' })),
      buildScheduleRegistryRow(makeDocument({ scheduleId: 's2', ownerId: 'svc_ws_ws-1' })),
    ];
    expect(
      collectEnabledTimedScheduleAlarms(rows, {
        userId: 'svc_ws_ws-1',
        machineId: 'machine-1',
        managedCloudMachine: true,
      }).map((a) => ({ id: a.scheduleId, owner: a.ownerUserId }))
    ).toEqual([
      { id: 's1', owner: 'user-alice' },
      { id: 's2', owner: 'svc_ws_ws-1' },
    ]);
    expect(
      collectEnabledTimedScheduleAlarms(rows, {
        userId: 'user-alice',
        machineId: 'machine-1',
        managedCloudMachine: false,
      }).map((a) => ({ id: a.scheduleId, owner: a.ownerUserId }))
    ).toEqual([{ id: 's1', owner: 'user-alice' }]);
    expect(hashScheduleAlarmSnapshot([])).toMatch(/^[a-f0-9]{64}$/);
  });
});
