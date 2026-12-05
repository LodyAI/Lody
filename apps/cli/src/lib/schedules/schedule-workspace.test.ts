import { LoroDoc } from 'loro-crdt';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildScheduleRegistryRow,
  getScheduleRegistryFlockDocId,
  getScheduleRoomId,
  ScheduleDefinitionSchema,
  scheduleDefinitionFingerprint,
  scheduleRegistryKeys,
  type ScheduleDocument,
  type ScheduleRegistryRow,
  type WorkspaceId,
} from '@lody/shared';
import { ScheduleRepository } from '@lody/shared/schedule-repository';
import type { LoroDocumentManager } from '../loro/doc';
import type { TonboHoldHandle } from '../tonbo-hold';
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
  localOnly?: boolean;
  holdEnabled?: boolean;
  reconcileCloudAlarms?: (input: {
    cliToken: string;
    workspaceId: string;
    lodyMachineId: string;
    alarms: ReturnType<typeof collectEnabledTimedScheduleAlarms>;
  }) => Promise<void>;
  reconcileRetryCooldownMs?: number;
}) {
  let now = options.initialNow;
  const workspaceId = 'ws-1' as WorkspaceId;
  const registryFlock = makeFlock();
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
    getDocMeta: async () => undefined,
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
        workspace: { id: workspaceId, name: 'Workspace', slug: 'ws', role: 'owner' },
        auth: {
          token: 'cli-token-1',
          userId: 'user-1',
          userName: 'Owner',
          userEmail: 'owner@example.com',
          machineId: 'machine-1',
          machineName: 'cloud-1',
        },
        localOnly: options.localOnly ?? false,
        tonboHold,
        now: () => now,
        reconcileCloudAlarms: options.reconcileCloudAlarms,
        reconcileRetryCooldownMs: options.reconcileRetryCooldownMs,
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
    const doc = makeDocument({ scheduleId: 'sched-soon' });
    await seedSchedule(h.repo, h.workspaceId, doc);

    const ws = await h.start();
    await ws.evaluate();
    expect(h.markActivity).toHaveBeenCalledWith('schedule-due-soon');

    h.markActivity.mockClear();
    h.setNow(255_000);
    await ws.evaluate();
    expect(h.markActivity).toHaveBeenCalledWith('schedule-due-soon');
  });

  it('does not mark schedule-due-soon when next slot is more than 90 seconds away or manual', async () => {
    const h = createWorkspaceHarness({
      initialNow: 180_000,
      reconcileCloudAlarms: vi.fn(async () => {}),
    });
    await seedSchedule(h.repo, h.workspaceId, makeDocument({ scheduleId: 'sched-later' }));
    await seedSchedule(
      h.repo,
      h.workspaceId,
      makeDocument({ scheduleId: 'sched-manual', trigger: { kind: 'manual' } })
    );

    const ws = await h.start();
    await ws.evaluate();
    expect(h.markActivity).not.toHaveBeenCalledWith('schedule-due-soon');
  });

  it('reconciles minimal alarm metadata once per snapshot hash and re-reports on trigger changes', async () => {
    const reconcileCloudAlarms = vi.fn(async () => {});
    const h = createWorkspaceHarness({
      initialNow: 100_000,
      reconcileCloudAlarms,
    });

    const docA = makeDocument({
      scheduleId: 'sched-b',
      trigger: { kind: 'cron', expression: '0 * * * *', timeZone: 'UTC' },
      activeFrom: 10_000,
    });
    const docB = makeDocument({
      scheduleId: 'sched-a',
      trigger: { kind: 'once', at: '2027-01-01T00:00:00Z' },
      activeFrom: 5_000,
    });
    const docDisabled = makeDocument({ scheduleId: 'sched-disabled', enabled: false });
    const docManual = makeDocument({ scheduleId: 'sched-manual', trigger: { kind: 'manual' } });
    const docOtherMachine = makeDocument({ scheduleId: 'sched-other', machineId: 'machine-2' });

    await seedSchedule(h.repo, h.workspaceId, docA);
    await seedSchedule(h.repo, h.workspaceId, docB);
    await seedSchedule(h.repo, h.workspaceId, docDisabled);
    await seedSchedule(h.repo, h.workspaceId, docManual);
    await seedSchedule(h.repo, h.workspaceId, docOtherMachine);

    const ws = await h.start();
    await ws.evaluate();

    expect(reconcileCloudAlarms).toHaveBeenCalledTimes(1);
    const firstPayload = reconcileCloudAlarms.mock.calls[0]?.[0];
    expect(firstPayload).toEqual({
      cliToken: 'cli-token-1',
      workspaceId: 'ws-1',
      lodyMachineId: 'machine-1',
      alarms: [
        {
          scheduleId: 'sched-a',
          enabled: true,
          trigger: { kind: 'once', at: '2027-01-01T00:00:00.000Z' },
          activeFrom: 5_000,
        },
        {
          scheduleId: 'sched-b',
          enabled: true,
          trigger: { kind: 'cron', expression: '0 * * * *', timeZone: 'UTC' },
          activeFrom: 10_000,
        },
      ],
    });
    expect(JSON.stringify(firstPayload)).not.toContain('Sensitive prompt');

    await ws.evaluate();
    expect(reconcileCloudAlarms).toHaveBeenCalledTimes(1);

    const updatedRow = buildScheduleRegistryRow(
      makeDocument({
        scheduleId: 'sched-b',
        trigger: { kind: 'cron', expression: '30 * * * *', timeZone: 'UTC' },
        activeFrom: 10_000,
      })
    );
    h.registryFlock.set(scheduleRegistryKeys.schedule('sched-b'), updatedRow);
    await ws.evaluate();
    expect(reconcileCloudAlarms).toHaveBeenCalledTimes(2);
    expect(hashScheduleAlarmSnapshot(reconcileCloudAlarms.mock.calls[1]![0].alarms)).not.toBe(
      hashScheduleAlarmSnapshot(firstPayload!.alarms)
    );
  });

  it('degrades silently when backend reconcile mutation is not deployed and respects cooldown on transient errors', async () => {
    const missingFn = vi.fn(async () => {
      throw new Error(
        "[CONVEX M(cloudMachines:reconcileMachineScheduleAlarmsForCli)] Could not find public function for 'cloudMachines:reconcileMachineScheduleAlarmsForCli'"
      );
    });
    const hMissing = createWorkspaceHarness({
      initialNow: 250_000,
      reconcileCloudAlarms: missingFn,
    });
    await seedSchedule(
      hMissing.repo,
      hMissing.workspaceId,
      makeDocument({ scheduleId: 'sched-1' })
    );

    const wsMissing = await hMissing.start();
    await expect(wsMissing.evaluate()).resolves.toBeUndefined();
    expect(missingFn).toHaveBeenCalledTimes(1);
    expect(hMissing.markActivity).toHaveBeenCalledWith('schedule-due-soon');

    await wsMissing.evaluate();
    expect(missingFn).toHaveBeenCalledTimes(1);

    let failNext = true;
    const transientFn = vi.fn(async () => {
      if (failNext) throw new Error('network timeout');
    });
    const hTransient = createWorkspaceHarness({
      initialNow: 100_000,
      reconcileCloudAlarms: transientFn,
      reconcileRetryCooldownMs: 60_000,
    });
    await seedSchedule(
      hTransient.repo,
      hTransient.workspaceId,
      makeDocument({ scheduleId: 'sched-2' })
    );

    const wsTransient = await hTransient.start();
    await expect(wsTransient.evaluate()).resolves.toBeUndefined();
    expect(transientFn).toHaveBeenCalledTimes(1);

    hTransient.setNow(130_000);
    await wsTransient.evaluate();
    expect(transientFn).toHaveBeenCalledTimes(1);

    failNext = false;
    hTransient.setNow(160_000);
    await wsTransient.evaluate();
    expect(transientFn).toHaveBeenCalledTimes(2);
    await wsTransient.evaluate();
    expect(transientFn).toHaveBeenCalledTimes(2);
  });

  it('skips alarm reconciliation in local-only mode or when hold manager is disabled', async () => {
    const reconcileLocal = vi.fn(async () => {});
    const hLocal = createWorkspaceHarness({
      initialNow: 100_000,
      localOnly: true,
      holdEnabled: true,
      reconcileCloudAlarms: reconcileLocal,
    });
    await seedSchedule(
      hLocal.repo,
      hLocal.workspaceId,
      makeDocument({ scheduleId: 'sched-local' })
    );
    const wsLocal = await hLocal.start();
    await wsLocal.evaluate();
    expect(reconcileLocal).not.toHaveBeenCalled();

    const reconcileDesktop = vi.fn(async () => {});
    const hDesktop = createWorkspaceHarness({
      initialNow: 100_000,
      localOnly: false,
      holdEnabled: false,
      reconcileCloudAlarms: reconcileDesktop,
    });
    await seedSchedule(
      hDesktop.repo,
      hDesktop.workspaceId,
      makeDocument({ scheduleId: 'sched-desktop' })
    );
    const wsDesktop = await hDesktop.start();
    await wsDesktop.evaluate();
    expect(reconcileDesktop).not.toHaveBeenCalled();
  });
});
