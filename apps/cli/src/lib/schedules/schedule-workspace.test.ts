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
  type WorkspaceId,
} from '@lody/shared';
import { ScheduleRepository } from '@lody/shared/schedule-repository';
import type { LoroDocumentManager } from '../loro/doc';
import type { TonboHoldHandle } from '../tonbo-hold';
import type { Logger } from '@/utils/logger';
import { createScheduleWorkspace, type ScheduleWorkspaceHandle } from './schedule-workspace';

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

describe('schedule-workspace cloud machine pre-warm and ownership', () => {
  it('marks schedule-due-soon activity when next slot is within 90 seconds, even if runtime projection is unchanged', async () => {
    const h = createWorkspaceHarness({
      initialNow: 240_000,
    });
    const doc = makeDocument({ scheduleId: 'sched-soon', ownerId: 'user-human' });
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
    expect(h.markActivity).not.toHaveBeenCalledWith('schedule-due-soon');
  });

  it('claims human member schedules and manual runs on managed cloud machines and enforces member authorization', async () => {
    let memberAllowed = true;
    const authorizeMember = vi.fn(async () => memberAllowed);
    const h = createWorkspaceHarness({
      initialNow: 300_000,
      userId: 'svc_ws_ws-1',
      authorizeMember,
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

    expect(
      h.registryFlock.get(scheduleRegistryKeys.runtime('sched-member', 'machine-1'))
    ).toBeDefined();
    expect(
      h.registryFlock.get(scheduleRegistryKeys.runtime('sched-timed', 'machine-1'))
    ).toBeDefined();

    memberAllowed = false;
    h.registryFlock.set(['manual', 'sched-member', 'run-removed'], {
      scheduleId: 'sched-member',
      actorId: 'user-alice',
      manualRunId: 'run-removed',
      activationId: 'act-sched-member',
      requestedAt: 300_000,
    });
    await ws.evaluate();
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

  it('preserves strict owner isolation on private machines', async () => {
    const h = createWorkspaceHarness({
      initialNow: 100_000,
      userId: 'user-owner',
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

    expect(
      h.registryFlock.get(scheduleRegistryKeys.runtime('sched-mine', 'machine-1'))
    ).toBeDefined();
    expect(
      h.registryFlock.get(scheduleRegistryKeys.runtime('sched-other', 'machine-1'))
    ).toBeUndefined();
  });

  it('keeps local 90s due-soon pre-warm active in E2EE while disallowing managed cloud claiming', async () => {
    const h = createWorkspaceHarness({
      initialNow: 240_000,
      userId: 'svc_ws_ws-1',
      contentMode: 'e2ee',
      isEncryptedWorkspace: true,
    });
    await seedSchedule(
      h.repo,
      h.workspaceId,
      makeDocument({ scheduleId: 'sched-e2ee', ownerId: 'user-alice' })
    );

    const ws = await h.start();
    await ws.evaluate();

    expect(h.markActivity).not.toHaveBeenCalled();
    expect(
      h.registryFlock.get(scheduleRegistryKeys.runtime('sched-e2ee', 'machine-1'))
    ).toBeUndefined();

    await seedSchedule(
      h.repo,
      h.workspaceId,
      makeDocument({ scheduleId: 'sched-e2ee-own', ownerId: 'svc_ws_ws-1' })
    );
    await ws.evaluate();
    expect(h.markActivity).toHaveBeenCalledWith('schedule-due-soon');
  });
});
