import { describe, expect, it, beforeAll, vi } from 'vitest';
import { LoroDoc } from 'loro-crdt';
import {
  scheduleRegistryKeys,
  type ScheduleRepositoryPort,
} from '@lody/shared';
import { ScheduleRepository } from '@lody/shared/schedule-repository';
import { withPendingScheduleWrite } from '../src/lib/pending-schedule-write';
import {
  ScheduleAgentSchema,
  type AgentConfigMeta,
  type AgentRole,
  type ScheduleProposalMeta,
  type SessionMeta,
  CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
} from '@lody/shared';
import { resolveScheduleProposalTarget } from '../src/components/schedules/schedule-proposal-target';
import { diffPromptLines } from '../src/components/schedules/schedule-prompt-diff';
import i18next, { type TFunction } from 'i18next';
import en from '../../../locales/en.json';
import {
  collectScheduleSaveBlockers,
  type ScheduleSaveContext,
} from '../src/components/schedules/schedule-save-blockers';
import { createManagedStoreCache } from '../src/providers/store-ref-tracker';
import { waitForScheduleWriteSync, withScheduleWrite } from '../src/providers/schedule-write-sync';

describe('schedule-proposal-target', () => {
  const reviewer = {
    id: 'reviewer',
    machineId: 'macbook',
    name: 'Code reviewer',
    cliType: 'builtin',
    agentType: 'claude',
  } as unknown as AgentConfigMeta;
  const writer = {
    id: 'writer',
    machineId: 'studio',
    name: 'Writer',
    cliType: 'builtin',
    agentType: 'claude',
  } as unknown as AgentConfigMeta;
  const agents = [reviewer, writer];

  const role = {
    id: 'role-1',
    name: 'Release manager',
    emoji: '🚀',
    machineId: 'studio',
    agentConfigId: 'writer',
    runConfig: { modeId: 'plan', modelId: 'sonnet', configOptionValues: { verbose: true } },
  } as unknown as AgentRole;

  const session = {
    id: 's1',
    agentConfigId: 'reviewer',
    machineId: 'macbook',
    project: { kind: 'github', repoFullName: 'loro-dev/lody', branch: 'main' },
  } as unknown as SessionMeta;
  const conversation = { session, runConfig: { modeId: 'acceptEdits', modelId: 'opus' } };

  const meta = (
    target?: ScheduleProposalMeta['target'],
    destination?: ScheduleProposalMeta['destination']
  ): ScheduleProposalMeta => ({
    proposalId: 'p1',
    title: 'Nightly review',
    prompt: 'Review today’s commits.',
    rule: { kind: 'daily', hour: 21, minute: 0 },
    ...(target ? { target } : {}),
    ...(destination ? { destination } : {}),
  });

  describe('where a proposed schedule runs', () => {
    it('defaults everything to the conversation it was proposed in', () => {
      const result = resolveScheduleProposalTarget({
        meta: meta(),
        conversation,
        agents,
        roles: [],
      });
      expect(result).toMatchObject({
        ok: true,
        target: {
          agent: { agentConfigId: 'reviewer', modeId: 'acceptEdits', modelId: 'opus' },
          agentConfig: reviewer,
          project: { kind: 'github', repoFullName: 'loro-dev/lody' },
          destination: { kind: 'new_session' },
          source: { agent: 'conversation', project: 'conversation' },
        },
      });
    });

    it('carries the conversation’s options in the shape a schedule can store', () => {
      // Conversation options are ACP values (booleans too) and may include a
      // credential; the shared value types survive while credentials are removed.
      const result = resolveScheduleProposalTarget({
        meta: meta(),
        conversation: {
          session,
          runConfig: {
            modeId: 'acceptEdits',
            configOptionValues: {
              fast: true,
              plan_mode: false,
              select_flag: 'false',
              effort: 'high',
              api_key: 'secret',
            },
          },
        },
        agents,
        roles: [],
      });
      if (!result.ok) throw new Error(result.problem);
      expect(result.target.agent.configOptionValues).toEqual({
        fast: true,
        plan_mode: false,
        select_flag: 'false',
        effort: 'high',
      });
      expect(ScheduleAgentSchema.safeParse(result.target.agent).success).toBe(true);
    });

    it('lets a named Role replace the Agent, machine and run config together', () => {
      const result = resolveScheduleProposalTarget({
        meta: meta({ agentRoleId: 'role-1' }),
        conversation,
        agents,
        roles: [role],
      });
      expect(result).toMatchObject({
        ok: true,
        target: {
          agent: {
            agentConfigId: 'writer',
            modeId: 'plan',
            modelId: 'sonnet',
            configOptionValues: { verbose: true },
          },
          agentConfig: writer,
          source: { agent: 'role' },
        },
      });
    });

    it('runs a multi-machine Role on the named machine, else the conversation’s, never a guess', () => {
      const everywhere = {
        ...role,
        additionalTargets: [
          { machineId: 'macbook', agentConfigId: 'reviewer', runConfig: { modelId: 'haiku' } },
        ],
      } as unknown as AgentRole;
      const resolve = (target: ScheduleProposalMeta['target'], from = conversation) =>
        resolveScheduleProposalTarget({
          meta: meta(target),
          conversation: from,
          agents,
          roles: [everywhere],
        });

      expect(resolve({ agentRoleId: 'role-1', machineId: 'studio' })).toMatchObject({
        ok: true,
        target: { agent: { agentConfigId: 'writer', modelId: 'sonnet' } },
      });
      // The conversation runs on the MacBook, where the Role also runs.
      expect(resolve({ agentRoleId: 'role-1' })).toMatchObject({
        ok: true,
        target: { agent: { agentConfigId: 'reviewer', modelId: 'haiku' } },
      });
      const elsewhere = {
        ...conversation,
        session: { ...session, machineId: 'ci' } as SessionMeta,
      };
      expect(resolve({ agentRoleId: 'role-1' }, elsewhere)).toEqual({
        ok: false,
        problem: 'role_machine_required',
      });
      expect(resolve({ agentRoleId: 'role-1', machineId: 'ci' })).toEqual({
        ok: false,
        problem: 'machine_mismatch',
      });
    });

    it('gives a named Agent the builtin default mode, never the conversation’s', () => {
      // The conversation's mode belongs to the conversation's Agent; carrying it
      // onto a different Agent could hand that Agent an elevated mode nobody chose.
      const result = resolveScheduleProposalTarget({
        meta: meta({ agentConfigId: 'writer' }),
        conversation,
        agents,
        roles: [],
      });
      expect(result.ok && result.target.agent.agentConfigId).toBe('writer');
      expect(result.ok && result.target.agent.modeId).not.toBe('acceptEdits');
      expect(result.ok && result.target.source.agent).toBe('named');
    });

    it('treats a named machine as a constraint the Agent must satisfy', () => {
      expect(
        resolveScheduleProposalTarget({
          meta: meta({ agentConfigId: 'writer', machineId: 'macbook' }),
          conversation,
          agents,
          roles: [],
        })
      ).toEqual({ ok: false, problem: 'machine_mismatch' });
      expect(
        resolveScheduleProposalTarget({
          meta: meta({ machineId: 'macbook' }),
          conversation,
          agents,
          roles: [],
        }).ok
      ).toBe(true);
    });

    it('drops the project when runs go into a chat, and takes a named one for a fresh chat', () => {
      expect(
        resolveScheduleProposalTarget({
          meta: meta(undefined, { kind: 'own_session' }),
          conversation,
          agents,
          roles: [],
        })
      ).toMatchObject({
        ok: true,
        target: { project: null, destination: { kind: 'own_session', epoch: 0 } },
      });
      expect(
        resolveScheduleProposalTarget({
          meta: meta({ project: { kind: 'local', localProjectId: 'p9' as never } }),
          conversation,
          agents,
          roles: [],
        })
      ).toMatchObject({
        ok: true,
        target: { project: { kind: 'local', localProjectId: 'p9' }, source: { project: 'named' } },
      });
    });

    it('names what is missing instead of guessing', () => {
      expect(
        resolveScheduleProposalTarget({
          meta: meta({ agentRoleId: 'gone' }),
          conversation,
          agents,
          roles: [],
        })
      ).toEqual({ ok: false, problem: 'role_not_found' });
      expect(
        resolveScheduleProposalTarget({
          meta: meta({ agentConfigId: 'ghost' }),
          conversation,
          agents,
          roles: [],
        })
      ).toEqual({ ok: false, problem: 'agent_not_found' });
      expect(
        resolveScheduleProposalTarget({ meta: meta(), conversation: null, agents, roles: [] })
      ).toEqual({ ok: false, problem: 'no_agent' });
    });
  });
});

describe('schedule-save-blockers', () => {
  let t: TFunction;
  beforeAll(async () => {
    t = await i18next.createInstance({ lng: 'en', resources: { en: { translation: en } } }).init();
  });

  const agentConfig = {
    id: 'agent',
    machineId: 'machine',
    name: 'Code reviewer',
    cliType: 'claude',
    agentType: 'claude',
  } as unknown as ScheduleSaveContext['agentConfig'];

  const machine = {
    id: 'machine',
    ownerUserId: 'owner',
    protocolCapabilities: CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
    acpCapabilities: {
      agent: {
        modes: [{ id: 'safe', name: 'Ask each time' }],
        configOptions: [],
      },
    },
  } as unknown as ScheduleSaveContext['machine'];

  const ready = (overrides: Partial<ScheduleSaveContext> = {}): ScheduleSaveContext => ({
    workspaceReady: true,
    userId: 'owner',
    agent: { agentConfigId: 'agent' as never, modeId: 'safe' },
    agentConfig,
    machine,
    project: null,
    machineLocalProjectIds: new Set(),
    destination: { kind: 'new_session' },
    ...overrides,
  });

  describe('what stops a schedule from being saved', () => {
    it('requires a typed-config daemon before authoring schedules', () => {
      const context = ready({ machine: { ...machine, protocolCapabilities: { schedules: 1 } } });
      expect(collectScheduleSaveBlockers(context, t)).toContain(en['schedules.upgrade']);
      expect(collectScheduleSaveBlockers(ready(), t)).toEqual([]);
    });

    it('requires an Agent but not an explicit permission pin or capability cache', () => {
      expect(collectScheduleSaveBlockers(ready({ agent: null, agentConfig: null }), t)).toContain(
        en['schedules.requireAgent']
      );
      const agent = { agentConfigId: 'agent' as never };
      expect(collectScheduleSaveBlockers(ready({ agent }), t)).toEqual([]);
      expect(
        collectScheduleSaveBlockers(
          ready({ agent, machine: { ...machine!, acpCapabilities: {} } }),
          t
        )
      ).toEqual([]);
    });

    it('still requires an owned machine that supports schedules', () => {
      expect(collectScheduleSaveBlockers(ready({ machine: undefined }), t)).toContain(
        en['schedules.machineMissing']
      );
      expect(
        collectScheduleSaveBlockers(
          ready({ machine: { ...machine!, ownerUserId: 'somebody-else' } }),
          t
        )
      ).toContain(en['schedules.requireOwnedMachine']);
      expect(
        collectScheduleSaveBlockers(
          ready({ machine: { ...machine!, protocolCapabilities: {} } }),
          t
        )
      ).toContain(en['schedules.upgrade']);
    });

    it('requires a chosen local project to exist on the target machine', () => {
      const project = { kind: 'local', localProjectId: 'p1' } as ScheduleSaveContext['project'];
      expect(collectScheduleSaveBlockers(ready({ project }), t)).toContain(
        en['schedules.projectMachine']
      );
      expect(
        collectScheduleSaveBlockers(ready({ project, machineLocalProjectIds: new Set(['p1']) }), t)
      ).toEqual([]);
    });

    it('accepts a GitHub project without a machine-local check', () => {
      expect(
        collectScheduleSaveBlockers(
          ready({ project: { kind: 'github', repoFullName: 'loro-dev/lody', branch: 'main' } }),
          t
        )
      ).toEqual([]);
    });

    it('leads with the read-only reason and waits for the workspace', () => {
      expect(collectScheduleSaveBlockers(ready({ disabledReason: 'read only' }), t)[0]).toBe(
        'read only'
      );
      expect(collectScheduleSaveBlockers(ready({ workspaceReady: false }), t)).toContain(
        en['schedules.workspaceNotReady']
      );
    });
  });

  describe('sending runs into a chat', () => {
    it('locks the Agent and machine to the chat once one exists', () => {
      const own = ready({
        destination: { kind: 'own_session', epoch: 0 },
        destinationSession: { agentConfigId: 'writer', machineId: 'machine' },
      });
      expect(collectScheduleSaveBlockers(own, t)).toContain(
        en['schedules.destination.agentMismatch']
      );
      expect(
        collectScheduleSaveBlockers(
          ready({
            destination: { kind: 'own_session', epoch: 0 },
            destinationSession: { agentConfigId: 'agent', machineId: 'laptop' },
          }),
          t
        )
      ).toContain(en['schedules.destination.machineMismatch']);
      // Before the first run there is no chat yet, so nothing is locked.
      expect(
        collectScheduleSaveBlockers(ready({ destination: { kind: 'own_session', epoch: 0 } }), t)
      ).toEqual([]);
    });

    it('requires schedules v4 only when explicit mcpServerIds are configured', () => {
      const v3Machine = {
        ...machine!,
        protocolCapabilities: { schedules: 3 },
      };
      // Inheriting defaults stays compatible with v3 machines.
      expect(
        collectScheduleSaveBlockers(ready({ machine: v3Machine, mcpServerIds: undefined }), t)
      ).toEqual([]);
      // Explicit empty [] or non-empty selections require v4.
      expect(
        collectScheduleSaveBlockers(ready({ machine: v3Machine, mcpServerIds: [] }), t)
      ).toContain(en['schedules.mcp.upgrade']);
      expect(
        collectScheduleSaveBlockers(
          ready({ machine: v3Machine, mcpServerIds: ['mcp-github' as never] }),
          t
        )
      ).toContain(en['schedules.mcp.upgrade']);
      // Current protocol (v4) allows explicit selections.
      expect(
        collectScheduleSaveBlockers(ready({ mcpServerIds: ['mcp-github' as never] }), t)
      ).toEqual([]);
    });
  });
});

describe('schedule-write-sync', () => {
  const deferred = () => {
    let resolve!: () => void;
    const promise = new Promise<void>((done) => {
      resolve = done;
    });
    return { promise, resolve };
  };

  describe('Schedule authored write synchronization', () => {
    it('opens an unopened document before writing and retains it through offline idle cleanup until acknowledgement', async () => {
      const ack = deferred();
      const dispose = vi.fn();
      const create = vi.fn(async () => ({
        dispose,
        waitUntilSynced: () => ack.promise,
        getState: () => ({}),
        firstSynced: Promise.resolve(),
      }));
      const cache = createManagedStoreCache({ create, releaseDelayMs: 60_000 });
      const write = vi.fn(() => {
        expect(create).toHaveBeenCalledWith('schedule');
        return 'saved locally';
      });
      expect(await withScheduleWrite(cache, 'schedule', write)).toBe('saved locally');
      await cache.releaseIdle();
      expect(dispose).not.toHaveBeenCalled();
      ack.resolve();
      await ack.promise;
      await cache.releaseIdle();
      expect(dispose).toHaveBeenCalledOnce();
      await cache.disposeAll();
    });

    it('does not accept an acknowledgement from an old connection generation', async () => {
      let status = 'joined';
      let notify = () => {};
      const old = deferred();
      const current = deferred();
      const waitUntilSynced = vi
        .fn()
        .mockReturnValueOnce(old.promise)
        .mockReturnValueOnce(current.promise);
      const off = vi.fn();
      const binding = {
        get status() {
          return status;
        },
        waitUntilSynced,
        onStatusChange: (listener: () => void) => {
          notify = listener;
          return off;
        },
      };
      const abort = new AbortController();
      const done = vi.fn();
      const result = waitForScheduleWriteSync(binding as never, abort.signal).then(done);
      status = 'detached';
      notify();
      status = 'joined';
      notify();
      old.resolve();
      await old.promise;
      expect(done).not.toHaveBeenCalled();
      expect(waitUntilSynced).toHaveBeenCalledTimes(2);
      current.resolve();
      await result;
      expect(done).toHaveBeenCalledOnce();
      expect(off).toHaveBeenCalledOnce();
    });
  });

  it('waits for a missing definition to hydrate before mutating a Registry-only schedule', async () => {
    const hydrate = deferred();
    const cache = createManagedStoreCache({
      releaseDelayMs: 60_000,
      create: async () => ({
        dispose() {},
        getState: () => null,
        firstSynced: hydrate.promise,
        waitUntilSynced: async () => {},
      }),
    });
    const write = vi.fn(() => 'paused');
    const pending = withScheduleWrite(cache, 'unopened', write);
    await cache.get('unopened');
    expect(write).not.toHaveBeenCalled();
    hydrate.resolve();
    expect(await pending).toBe('paused');
    await cache.disposeAll();
  });
  it('waits for hydration before mutating when a stale cached replica exists', async () => {
    const hydrate = deferred();
    const stale = { definition: { activationId: 'stale' } };
    const cache = createManagedStoreCache({
      releaseDelayMs: 60_000,
      create: async () => ({
        dispose() {},
        getState: () => stale,
        firstSynced: hydrate.promise,
        waitUntilSynced: async () => {},
      }),
    });
    const write = vi.fn(() => 'saved');
    const pending = withScheduleWrite(cache, 'schedule', write);
    await cache.get('schedule');
    expect(write).not.toHaveBeenCalled();
    hydrate.resolve();
    expect(await pending).toBe('saved');
    await cache.disposeAll();
  });

  it('writes a deletion tombstone without waiting for remote hydration', async () => {
    const cache = createManagedStoreCache({
      releaseDelayMs: 60_000,
      create: async () => ({
        dispose() {},
        getState: () => ({ definition: { activationId: 'stale' } }),
        firstSynced: new Promise<void>(() => {}),
        waitUntilSynced: async () => {},
      }),
    });
    const write = vi.fn(() => 'deleted');
    expect(await withScheduleWrite(cache, 'schedule', write, { deletion: true })).toBe('deleted');
    expect(write).toHaveBeenCalledOnce();
    await cache.disposeAll();
  });

  it('fails an update write with a retry prompt when first sync outlives the wait', async () => {
    vi.useFakeTimers();
    const cache = createManagedStoreCache({
      releaseDelayMs: 60_000,
      create: async () => ({
        dispose() {},
        getState: () => null,
        firstSynced: new Promise<void>(() => {}),
        waitUntilSynced: async () => {},
      }),
    });
    const write = vi.fn(() => 'saved');
    const pending = withScheduleWrite(cache, 'schedule', write);
    await cache.get('schedule');
    const rejection = expect(pending).rejects.toThrow('Try again');
    await vi.advanceTimersByTimeAsync(5_000);
    await rejection;
    expect(write).not.toHaveBeenCalled();
    vi.useRealTimers();
    await cache.disposeAll();
  });

  it('creates a new definition offline without waiting for remote hydration', async () => {
    const cache = createManagedStoreCache({
      releaseDelayMs: 60_000,
      create: async () => ({
        dispose() {},
        getState: () => null,
        firstSynced: new Promise<void>(() => {}),
        waitUntilSynced: async () => {},
      }),
    });
    expect(await withScheduleWrite(cache, 'new', () => 'created', { create: true })).toBe(
      'created'
    );
    await cache.disposeAll();
  });
});

describe('pending schedule write retry', () => {
  const draft = {
    title: 'Test',
    machineId: 'machine',
    trigger: { kind: 'interval', everyMs: 60_000, anchorAt: '2026-01-01T00:00:00Z' },
    misfirePolicy: { kind: 'skip' },
    overlapPolicy: 'queue_one',
    agent: { agentConfigId: 'agent', modeId: 'safe' },
    retryPolicy: { dispatchMaxAttempts: 5, dispatchMaxAgeMs: 86_400_000 },
    prompt: 'hello',
  } as const;

  it('the next write attempt replays a failed write so an interrupted publish completes', async () => {
    const docs = new Map<string, LoroDoc>();
    const rows = new Map<string, unknown>();
    let interruptPublication = false;
    const port: ScheduleRepositoryPort = {
      openPersistedDoc: async (id) => {
        if (!docs.has(id)) docs.set(id, new LoroDoc());
        return { doc: docs.get(id)! };
      },
      openFlockDoc: async () => ({
        flock: {
          scan: () => [...rows].map(([key, value]) => ({ key: JSON.parse(key), value })),
          get: (key) => rows.get(JSON.stringify(key)),
          set: (key, value) => {
            if (interruptPublication) throw new Error('interrupted publication');
            rows.set(JSON.stringify(key), value);
          },
        },
      }),
      flush: async () => {},
    };
    const open = () => new ScheduleRepository(port, 'workspace' as never);
    const rowFor = () =>
      rows.get(JSON.stringify(scheduleRegistryKeys.schedule('guarded'))) as
        | { activationId: string }
        | undefined;
    await open().save({
      scheduleId: 'guarded',
      draft,
      actorId: 'owner',
      now: 1,
      activationId: 'activation-1',
      activityId: 'created',
      create: true,
    });
    const edit = {
      scheduleId: 'guarded',
      draft: { ...draft, title: 'Retitled' },
      actorId: 'owner',
      now: 2,
      activationId: 'activation-2',
      activityId: 'edit',
      expectedActivationId: 'activation-1',
    };
    interruptPublication = true;
    await expect(
      withPendingScheduleWrite('workspace:guarded:editor', () => open().save(edit))
    ).rejects.toThrow('interrupted publication');
    expect(rowFor()?.activationId).toBe('activation-1');
    interruptPublication = false;
    await withPendingScheduleWrite('workspace:guarded:editor', () =>
      open().save({
        ...edit,
        draft: { ...draft, title: 'Retitled again' },
        now: 3,
        activationId: 'activation-3',
        activityId: 'edit-2',
        expectedActivationId: 'activation-2',
      })
    );
    expect(rowFor()?.activationId).toBe('activation-3');
    const current = await open().read('guarded');
    expect(current?.definition.title).toBe('Retitled again');
  });

  it('keeps a failed write until its replay succeeds and surfaces the replay failure', async () => {
    const docs = new Map<string, LoroDoc>();
    const rows = new Map<string, unknown>();
    let interruptPublication = false;
    const port: ScheduleRepositoryPort = {
      openPersistedDoc: async (id) => {
        if (!docs.has(id)) docs.set(id, new LoroDoc());
        return { doc: docs.get(id)! };
      },
      openFlockDoc: async () => ({
        flock: {
          scan: () => [...rows].map(([key, value]) => ({ key: JSON.parse(key), value })),
          get: (key) => rows.get(JSON.stringify(key)),
          set: (key, value) => {
            if (interruptPublication) throw new Error('interrupted publication');
            rows.set(JSON.stringify(key), value);
          },
        },
      }),
      flush: async () => {},
    };
    const open = () => new ScheduleRepository(port, 'workspace' as never);
    const rowFor = () =>
      rows.get(JSON.stringify(scheduleRegistryKeys.schedule('held'))) as
        | { activationId: string }
        | undefined;
    await open().save({
      scheduleId: 'held',
      draft,
      actorId: 'owner',
      now: 1,
      activationId: 'activation-1',
      activityId: 'created',
      create: true,
    });
    interruptPublication = true;
    await expect(
      withPendingScheduleWrite('workspace:held:editor', () =>
        open().save({
          scheduleId: 'held',
          draft: { ...draft, title: 'Retitled' },
          actorId: 'owner',
          now: 2,
          activationId: 'activation-2',
          activityId: 'edit',
          expectedActivationId: 'activation-1',
        })
      )
    ).rejects.toThrow('interrupted publication');
    const fresh = vi.fn(() =>
      open().save({
        scheduleId: 'held',
        draft: { ...draft, title: 'Fresh edit' },
        actorId: 'owner',
        now: 3,
        activationId: 'activation-3',
        activityId: 'edit-2',
        expectedActivationId: 'activation-2',
      })
    );
    // The replay still fails: the failure surfaces and the stored write stays.
    await expect(withPendingScheduleWrite('workspace:held:editor', fresh)).rejects.toThrow(
      'interrupted publication'
    );
    expect(fresh).not.toHaveBeenCalled();
    expect(rowFor()?.activationId).toBe('activation-1');
    interruptPublication = false;
    await withPendingScheduleWrite('workspace:held:editor', fresh);
    expect(fresh).toHaveBeenCalledTimes(1);
    expect(rowFor()?.activationId).toBe('activation-3');
  });

  it('does not retain a write that failed before the document committed', async () => {
    await expect(
      withPendingScheduleWrite('workspace:timeout:editor', async () => {
        throw new Error('Schedule sync is still in progress. Try again in a moment.');
      })
    ).rejects.toThrow('sync is still in progress');
    const runs: string[] = [];
    await withPendingScheduleWrite('workspace:timeout:editor', async () => {
      runs.push('second');
      return 'saved';
    });
    expect(runs).toEqual(['second']);
  });

  it('keeps the stored write when its replay hits a transient error', async () => {
    const docs = new Map<string, LoroDoc>();
    const rows = new Map<string, unknown>();
    let interruptPublication = false;
    const port: ScheduleRepositoryPort = {
      openPersistedDoc: async (id) => {
        if (!docs.has(id)) docs.set(id, new LoroDoc());
        return { doc: docs.get(id)! };
      },
      openFlockDoc: async () => ({
        flock: {
          scan: () => [...rows].map(([key, value]) => ({ key: JSON.parse(key), value })),
          get: (key) => rows.get(JSON.stringify(key)),
          set: (key, value) => {
            if (interruptPublication) throw new Error('interrupted publication');
            rows.set(JSON.stringify(key), value);
          },
        },
      }),
      flush: async () => {},
    };
    const open = () => new ScheduleRepository(port, 'workspace' as never);
    const rowFor = () =>
      rows.get(JSON.stringify(scheduleRegistryKeys.schedule('transient'))) as
        | { activationId: string }
        | undefined;
    await open().save({
      scheduleId: 'transient',
      draft,
      actorId: 'owner',
      now: 1,
      activationId: 'activation-1',
      activityId: 'created',
      create: true,
    });
    interruptPublication = true;
    let transientDuringReplay = false;
    const storedRun = async () => {
      if (transientDuringReplay) {
        transientDuringReplay = false;
        throw new Error('Schedule sync is still in progress. Try again in a moment.');
      }
      return open().save({
        scheduleId: 'transient',
        draft: { ...draft, title: 'Retitled' },
        actorId: 'owner',
        now: 2,
        activationId: 'activation-2',
        activityId: 'edit',
        expectedActivationId: 'activation-1',
      });
    };
    await expect(
      withPendingScheduleWrite('workspace:transient:editor', storedRun)
    ).rejects.toThrow('interrupted publication');
    interruptPublication = false;
    transientDuringReplay = true;
    await expect(
      withPendingScheduleWrite('workspace:transient:editor', async () => 'fresh')
    ).rejects.toThrow('sync is still in progress');
    expect(rowFor()?.activationId).toBe('activation-1');
    await withPendingScheduleWrite('workspace:transient:editor', async () => 'fresh');
    expect(rowFor()?.activationId).toBe('activation-2');
  });

  it('shares one replay between concurrent attempts', async () => {
    const docs = new Map<string, LoroDoc>();
    const rows = new Map<string, unknown>();
    let interruptPublication = false;
    const port: ScheduleRepositoryPort = {
      openPersistedDoc: async (id) => {
        if (!docs.has(id)) docs.set(id, new LoroDoc());
        return { doc: docs.get(id)! };
      },
      openFlockDoc: async () => ({
        flock: {
          scan: () => [...rows].map(([key, value]) => ({ key: JSON.parse(key), value })),
          get: (key) => rows.get(JSON.stringify(key)),
          set: (key, value) => {
            if (interruptPublication) throw new Error('interrupted publication');
            rows.set(JSON.stringify(key), value);
          },
        },
      }),
      flush: async () => {},
    };
    const open = () => new ScheduleRepository(port, 'workspace' as never);
    await open().save({
      scheduleId: 'shared',
      draft,
      actorId: 'owner',
      now: 1,
      activationId: 'activation-1',
      activityId: 'created',
      create: true,
    });
    interruptPublication = true;
    let replayCount = 0;
    const storedRun = async () => {
      replayCount += 1;
      return open().save({
        scheduleId: 'shared',
        draft: { ...draft, title: 'Retitled' },
        actorId: 'owner',
        now: 2,
        activationId: 'activation-2',
        activityId: 'edit',
        expectedActivationId: 'activation-1',
      });
    };
    await expect(withPendingScheduleWrite('workspace:shared:editor', storedRun)).rejects.toThrow(
      'interrupted publication'
    );
    const replaysBefore = replayCount;
    interruptPublication = false;
    await Promise.all([
      withPendingScheduleWrite('workspace:shared:editor', async () => 'first'),
      withPendingScheduleWrite('workspace:shared:editor', async () => 'second'),
    ]);
    expect(replayCount - replaysBefore).toBe(1);
  });

  it('lets a fresh write supersede an expired pending operation', async () => {
    const docs = new Map<string, LoroDoc>();
    const rows = new Map<string, unknown>();
    let interruptPublication = false;
    const port: ScheduleRepositoryPort = {
      openPersistedDoc: async (id) => {
        if (!docs.has(id)) docs.set(id, new LoroDoc());
        return { doc: docs.get(id)! };
      },
      openFlockDoc: async () => ({
        flock: {
          scan: () => [...rows].map(([key, value]) => ({ key: JSON.parse(key), value })),
          get: (key) => rows.get(JSON.stringify(key)),
          set: (key, value) => {
            if (interruptPublication) throw new Error('interrupted publication');
            rows.set(JSON.stringify(key), value);
          },
        },
      }),
      flush: async () => {},
    };
    const open = () => new ScheduleRepository(port, 'workspace' as never);
    const rowFor = () =>
      rows.get(JSON.stringify(scheduleRegistryKeys.schedule('expired'))) as
        | { activationId: string }
        | undefined;
    await open().save({
      scheduleId: 'expired',
      draft,
      actorId: 'owner',
      now: 1,
      activationId: 'activation-1',
      activityId: 'created',
      create: true,
    });
    interruptPublication = true;
    let expireOnReplay = false;
    const storedRun = async () => {
      if (expireOnReplay) throw new Error('SCHEDULE_TIME_PASSED');
      return open().save({
        scheduleId: 'expired',
        draft: { ...draft, title: 'Retitled' },
        actorId: 'owner',
        now: 2,
        activationId: 'activation-2',
        activityId: 'edit',
        expectedActivationId: 'activation-1',
      });
    };
    await expect(
      withPendingScheduleWrite('workspace:expired:message', storedRun)
    ).rejects.toThrow('interrupted publication');
    interruptPublication = false;
    expireOnReplay = true;
    await withPendingScheduleWrite('workspace:expired:message', () =>
      open().save({
        scheduleId: 'expired',
        draft: { ...draft, title: 'New time' },
        actorId: 'owner',
        now: 3,
        activationId: 'activation-3',
        activityId: 'edit-2',
        expectedActivationId: 'activation-2',
      })
    );
    expect(rowFor()?.activationId).toBe('activation-3');
    expect((await open().read('expired'))?.definition.title).toBe('New time');
  });

  it('drops a pending write from a previous instance so a fresh instance saves directly', async () => {
    const docs = new Map<string, LoroDoc>();
    const rows = new Map<string, unknown>();
    let interruptPublication = false;
    const port: ScheduleRepositoryPort = {
      openPersistedDoc: async (id) => {
        if (!docs.has(id)) docs.set(id, new LoroDoc());
        return { doc: docs.get(id)! };
      },
      openFlockDoc: async () => ({
        flock: {
          scan: () => [...rows].map(([key, value]) => ({ key: JSON.parse(key), value })),
          get: (key) => rows.get(JSON.stringify(key)),
          set: (key, value) => {
            if (interruptPublication) throw new Error('interrupted publication');
            rows.set(JSON.stringify(key), value);
          },
        },
      }),
      flush: async () => {},
    };
    const open = () => new ScheduleRepository(port, 'workspace' as never);
    await open().save({
      scheduleId: 'switched',
      draft,
      actorId: 'owner',
      now: 1,
      activationId: 'activation-1',
      activityId: 'created',
      create: true,
    });
    interruptPublication = true;
    let disposed = false;
    const disposedRun = async () => {
      if (disposed) throw new Error('runtime disposed');
      disposed = true;
      return open().save({
        scheduleId: 'switched',
        draft: { ...draft, title: 'Retitled' },
        actorId: 'owner',
        now: 2,
        activationId: 'activation-2',
        activityId: 'edit',
        expectedActivationId: 'activation-1',
      });
    };
    const key = 'workspace:switched:editor';
    await expect(
      withPendingScheduleWrite(key, disposedRun, {})
    ).rejects.toThrow('interrupted publication');
    interruptPublication = false;
    await withPendingScheduleWrite(
      key,
      () =>
        open().save({
          scheduleId: 'switched',
          draft: { ...draft, title: 'Fresh save' },
          actorId: 'owner',
          now: 3,
          activationId: 'activation-3',
          activityId: 'edit-2',
          expectedActivationId: 'activation-2',
        }),
      {}
    );
    expect(
      (rows.get(JSON.stringify(scheduleRegistryKeys.schedule('switched'))) as { activationId: string })
        .activationId
    ).toBe('activation-3');
    expect((await open().read('switched'))?.definition.title).toBe('Fresh save');
  });
});

describe('the prompt diff on an edit proposal card', () => {
  const kinds = (before: string, after: string) =>
    diffPromptLines(before, after)?.map((line) => `${line.kind}:${line.text}`);

  it('marks changed lines and folds unchanged text away from them', () => {
    const before = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight'].join('\n');
    expect(kinds(before, before.replace('seven', 'SEVEN'))).toEqual([
      'gap:',
      'same:five',
      'same:six',
      'del:seven',
      'add:SEVEN',
      'same:eight',
    ]);
  });

  it('shows a prompt that only grew or shrank, and gives no diff when equal or too long', () => {
    expect(kinds('keep', 'keep\nnew rule')).toEqual(['same:keep', 'add:new rule']);
    expect(kinds('keep\nold rule', 'keep')).toEqual(['same:keep', 'del:old rule']);
    const long = 'line\n'.repeat(2500);
    expect(diffPromptLines(long, `${long}more`)).toBe(null);
    expect(diffPromptLines('same\ntext', 'same\ntext')).toBe(null);
  });
});
