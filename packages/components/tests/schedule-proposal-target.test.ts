import { describe, expect, it, beforeAll, vi } from 'vitest';
import {
  ScheduleAgentSchema,
  type AgentConfigMeta,
  type AgentRole,
  type ScheduleProposalMeta,
  type SessionMeta,
  CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
  type MachineId,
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
import { WorkspaceTargetRouter } from '../src/providers/workspace-target-router';
import { isNativeRoostLocalTarget } from '../src/providers/create-workspace-runtime';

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
    revision: 2,
    promptPrefix: 'Follow release checklist.',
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
        target: {
          agent: {
            agentConfigId: 'writer',
            modelId: 'sonnet',
            agentRole: {
              id: 'role-1',
              revision: 2,
              snapshot: { id: 'role-1', revision: 2, name: 'Release manager', emoji: '🚀' },
              promptPrefix: 'Follow release checklist.',
            },
          },
        },
      });
      // The conversation runs on the MacBook, where the Role also runs.
      expect(resolve({ agentRoleId: 'role-1' })).toMatchObject({
        ok: true,
        target: {
          agent: {
            agentConfigId: 'reviewer',
            modelId: 'haiku',
            agentRole: {
              id: 'role-1',
              revision: 2,
              promptPrefix: 'Follow release checklist.',
            },
          },
        },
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
          ready({
            machine: {
              ...machine!,
              ownerUserId: 'svc_ws_ws-1',
              protocolCapabilities: {
                ...machine!.protocolCapabilities,
                managedCloudSchedules: 1,
              },
            },
            machineIsReadyCloudMachine: true,
          }),
          t
        )
      ).toEqual([]);
      const { managedCloudSchedules: _omitted, ...legacyProtocolCapabilities } =
        machine!.protocolCapabilities ?? {};
      expect(
        collectScheduleSaveBlockers(
          ready({
            machine: {
              ...machine!,
              ownerUserId: 'svc_ws_ws-1',
              protocolCapabilities: legacyProtocolCapabilities,
            },
            machineIsReadyCloudMachine: true,
          }),
          t
        )
      ).toContain(en['cloudMachines.schedules.upgrade']);
      expect(
        collectScheduleSaveBlockers(
          ready({
            machine: {
              ...machine!,
              ownerUserId: 'owner',
              protocolCapabilities: legacyProtocolCapabilities,
            },
            machineIsCloudMachine: true,
          }),
          t
        )
      ).toContain(en['cloudMachines.schedules.upgrade']);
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
      // The reason names what saves instead, using the menu's own labels, and
      // never promises an update.
      const perScheduleMcp =
        'This machine cannot set MCP servers for a single schedule. Choosing servers or “None (disable external MCP)” both count as a per-schedule choice. To save, pick “Follow default” in the MCP menu, or run the schedule on a machine that supports per-schedule MCP selection.';
      // Inheriting defaults stays compatible with v3 machines.
      expect(
        collectScheduleSaveBlockers(ready({ machine: v3Machine, mcpServerIds: undefined }), t)
      ).toEqual([]);
      // Explicit empty [] ("None") or non-empty selections require v4.
      expect(
        collectScheduleSaveBlockers(ready({ machine: v3Machine, mcpServerIds: [] }), t)
      ).toContain(perScheduleMcp);
      expect(
        collectScheduleSaveBlockers(
          ready({ machine: v3Machine, mcpServerIds: ['mcp-github' as never] }),
          t
        )
      ).toContain(perScheduleMcp);
      // Current protocol (v4+) allows explicit selections.
      expect(
        collectScheduleSaveBlockers(ready({ mcpServerIds: ['mcp-github' as never] }), t)
      ).toEqual([]);
    });

    it('requires schedules v5 only when an Agent Role is selected on the schedule', () => {
      const v4Machine = {
        ...machine!,
        protocolCapabilities: { schedules: 4 },
      };
      // Schedules without a Role remain compatible with v4 machines.
      expect(collectScheduleSaveBlockers(ready({ machine: v4Machine }), t)).toEqual([]);
      // Role-bound schedules require v5.
      expect(
        collectScheduleSaveBlockers(
          ready({
            machine: v4Machine,
            agent: { agentConfigId: 'agent' as never, agentRole: { id: 'role-1' } },
          }),
          t
        )
      ).toContain(en['schedules.agentRole.upgrade']);
      // Current protocol (v5) allows Role-bound schedules.
      expect(
        collectScheduleSaveBlockers(
          ready({
            agent: { agentConfigId: 'agent' as never, agentRole: { id: 'role-1' } },
          }),
          t
        )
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
  it('waits for a stale cached replica to hydrate before mutating it', async () => {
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
    const write = vi.fn(() => 'paused');
    const pending = withScheduleWrite(cache, 'schedule', write);
    await cache.get('schedule');
    expect(write).not.toHaveBeenCalled();
    hydrate.resolve();
    expect(await pending).toBe('paused');
    expect(write).toHaveBeenCalledOnce();
    await cache.disposeAll();
  });
  it('fails an update instead of writing a stale replica when first sync outlives the wait', async () => {
    vi.useFakeTimers();
    const cache = createManagedStoreCache({
      releaseDelayMs: 60_000,
      create: async () => ({
        dispose() {},
        getState: () => ({ definition: { activationId: 'stale' } }),
        firstSynced: new Promise<void>(() => {}),
        waitUntilSynced: async () => {},
      }),
    });
    const write = vi.fn(() => 'paused');
    const pending = withScheduleWrite(cache, 'schedule', write);
    await cache.get('schedule');
    const rejection = expect(pending).rejects.toThrow('Try again in a moment');
    await vi.advanceTimersByTimeAsync(5_000);
    await rejection;
    expect(write).not.toHaveBeenCalled();
    vi.useRealTimers();
    await cache.disposeAll();
  });
  it('allows an explicit deletion without waiting for a stale cached replica', async () => {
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

  it('evicts the oldest idle stores immediately when idleCap is exceeded while keeping active stores', async () => {
    const disposed: string[] = [];
    const cache = createManagedStoreCache({
      releaseDelayMs: 60_000,
      idleCap: 2,
      create: async (key: string) => ({
        dispose() {
          disposed.push(key);
        },
      }),
    });
    await cache.acquire('active');
    await cache.acquire('s1');
    await cache.acquire('s2');
    await cache.acquire('s3');
    cache.releaseRef('s1');
    cache.releaseRef('s2');
    expect(disposed).toEqual([]);
    cache.releaseRef('s3');
    await Promise.resolve();
    await Promise.resolve();
    expect(disposed).toEqual(['s1']);
    expect(cache.peek('active')).toBeDefined();
    expect(cache.peek('s2')).toBeDefined();
    expect(cache.peek('s3')).toBeDefined();
    await cache.disposeAll();
  });

  it('resolves native Roost local-target routing dynamically via targetRouter plane and local machine id', () => {
    const repo = { getDocMeta: vi.fn(async () => undefined) };
    const dualRouter = new WorkspaceTargetRouter({ repo, syncMode: 'dual' });
    const machineLocal = 'machine-local' as MachineId;
    const machineRemote = 'machine-remote' as MachineId;

    expect(isNativeRoostLocalTarget(machineLocal, null, dualRouter)).toBe(false);
    dualRouter.setLocalMachineId(machineLocal);
    expect(isNativeRoostLocalTarget(machineLocal, null, dualRouter)).toBe(true);
    expect(isNativeRoostLocalTarget(machineRemote, null, dualRouter)).toBe(false);

    const localOnlyRouter = new WorkspaceTargetRouter({ repo, syncMode: 'local' });
    expect(isNativeRoostLocalTarget(machineRemote, null, localOnlyRouter)).toBe(true);

    const cloudRouter = new WorkspaceTargetRouter({ repo, syncMode: 'cloud' });
    expect(isNativeRoostLocalTarget(machineLocal, null, cloudRouter)).toBe(false);
    expect(isNativeRoostLocalTarget(machineLocal, machineLocal, cloudRouter)).toBe(true);
    expect(isNativeRoostLocalTarget(machineRemote, machineLocal, cloudRouter)).toBe(false);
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
