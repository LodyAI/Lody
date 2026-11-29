import { ScheduleRepository } from '@lody/shared/schedule-repository';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Effect } from 'effect';
import * as localIpc from '@lody/shared/node/local-ipc';
import { LoroDoc } from 'loro-crdt';
import { withHistoryPort } from '../../../tests/history-port-fixture';
import {
  ScheduleCommandSchema,
  ScheduleControlResponseSchema,
  ScheduleDefinitionSchema,
  getAgentConfigRoomId,
  getMachineFlockDocId,
  getMachineRoomId,
  getSessionRoomId,
  getWorkspaceFlockDocId,
  nextScheduleSlot,
  scheduleProposalRuleToTrigger,
  workspaceFlockKeys,
  type AgentConfigId,
  type MachineId,
  type ScheduleCommand,
  type ScheduleRepositoryPort,
  type SessionId,
  type WorkspaceId,
} from '@lody/shared';
import {
  buildScheduleControlErrorResponse,
  parseScheduleEvery,
  scheduleEveryTrigger,
  scheduleRequesterSessionId,
  sendScheduleCommand,
  sendDaemonScheduleCommand,
} from './schedule-command-client';
import { executeScheduleCommand, type ScheduleCommandContext } from './schedule-command-service';
import { publishScheduleEditProposal } from './schedule-proposal';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function fixture() {
  vi.stubEnv('LODY_SESSION_ID', '');
  vi.stubEnv('LODY_PARENT_SESSION_ID', '');
  vi.stubEnv('LODY_AGENT_SESSION_ID', '');
  const docs = new Map<string, LoroDoc>();
  const rows = new Map<string, unknown>();
  const registrySync = vi.fn(async () => {});
  const documentSync = vi.fn(async () => {});
  const notificationSync = vi.fn(async () => false);
  const port: ScheduleRepositoryPort = {
    openPersistedDoc: async (id) => {
      if (!docs.has(id)) docs.set(id, new LoroDoc());
      return { doc: docs.get(id)!, syncOnce: documentSync };
    },
    openFlockDoc: async () => ({
      syncOnce: registrySync,
      flock: {
        get: (key) => rows.get(JSON.stringify(key)),
        set: (key, value) => rows.set(JSON.stringify(key), value),
        scan: () => [...rows].map(([key, value]) => ({ key: JSON.parse(key), value })),
      },
    }),
    flush: async () => {},
  };
  const repository = new ScheduleRepository(port, 'workspace' as never);
  const definition = ScheduleDefinitionSchema.parse({
    scheduleId: 'schedule',
    title: 'Daily',
    ownerId: 'owner',
    machineId: 'machine',
    enabled: true,
    activationId: 'initial',
    activeFrom: 0,
    trigger: { kind: 'once', at: '2026-09-10T00:00:00Z' },
    misfirePolicy: { kind: 'skip' },
    overlapPolicy: 'skip',
    agent: { agentConfigId: 'agent', modeId: 'safe' },
    project: { kind: 'github', repoFullName: 'example/project', branch: 'main' },
    retryPolicy: { dispatchMaxAttempts: 5, dispatchMaxAgeMs: 86400000 },
    createdAt: 0,
    updatedAt: 0,
    createdBy: 'owner',
  });
  await repository.save({
    scheduleId: 'schedule',
    draft: { ...definition, prompt: 'Synthetic prompt' },
    actorId: 'owner',
    now: 1,
    activationId: 'initial',
    activityId: 'create',
    create: true,
  });
  let history: any[] = [];
  let owner = 'owner';
  let targetAvailable = false;
  let metaReady = true;
  let syncMeta = async () => true;
  const context = {
    manager: {
      repo: {
        ...port,
        getDocMeta: async (id: string) =>
          id.startsWith('session-') && metaReady
            ? {
                meta: {
                  id: 'session',
                  userId: owner,
                  machineId: 'machine',
                  processingUserMsgId: 'turn',
                },
              }
            : targetAvailable && id === 'machine-machine'
              ? {
                  meta: {
                    id: 'machine',
                    ownerUserId: 'owner',
                    protocolCapabilities: { schedules: 2 },
                  },
                }
              : targetAvailable && id === 'agent-agent'
                ? {
                    meta: {
                      id: 'agent',
                      machineId: 'machine',
                      name: 'Synthetic',
                      cliType: 'custom',
                      agentType: 'synthetic',
                    },
                  }
                : undefined,
      },
      waitUntilMetaSynced: async () => {
        const synced = await syncMeta();
        if (synced) metaReady = true;
        return synced;
      },
      getOrCreateSessionDoc: async () =>
        withHistoryPort({
          roomId: 'session-session',
          waitUntilSynced: notificationSync,
          getHistory: () => [{ id: 'turn', role: 'user' }, ...history],
          updateHistory: async (update: (entries: any[]) => any[]) => {
            history = update(history);
          },
        }),
      syncDocOrThrow: vi.fn(),
    },
    workspace: { id: 'workspace' },
    auth: { userId: 'owner', machineId: 'machine' },
    localOnly: true,
  } as unknown as ScheduleCommandContext;
  return {
    context,
    repository,
    registrySync,
    documentSync,
    notificationSync,
    targetAvailable: () => {
      targetAvailable = true;
    },
    coldMeta: (sync: () => Promise<boolean>) => {
      metaReady = false;
      syncMeta = sync;
    },
    draft: {
      title: definition.title,
      machineId: definition.machineId,
      trigger: definition.trigger,
      misfirePolicy: definition.misfirePolicy,
      overlapPolicy: definition.overlapPolicy,
      retryPolicy: definition.retryPolicy,
      agent: definition.agent,
      prompt: 'Synthetic prompt',
    },
    history: () => history,
    owner: (value: string) => {
      owner = value;
    },
  };
}
describe('Schedule command authorization', () => {
  it('lets the owner pause/delete after the target machine disappears, without cloud requests', async () => {
    const h = await fixture();
    await executeScheduleCommand(h.context, {
      action: 'pause',
      scheduleId: 'schedule',
      requestId: 'pause',
    });
    expect((await h.repository.list())[0]?.enabled).toBe(false);
    await expect(
      executeScheduleCommand(h.context, {
        action: 'resume',
        scheduleId: 'schedule',
        requestId: 'resume',
      })
    ).rejects.toThrow('owned');
    await executeScheduleCommand(h.context, { action: 'delete', scheduleId: 'schedule' });
    expect(await h.repository.list()).toEqual([]);
    await executeScheduleCommand(h.context, { action: 'delete', scheduleId: 'schedule' });
    expect(h.context.manager.syncDocOrThrow).not.toHaveBeenCalled();
  });
  it('enforces the MCP action whitelist and invoking Session owner at the domain boundary', async () => {
    const h = await fixture();
    h.context.requesterSessionId = 'session' as never;
    for (const action of ['resume', 'run', 'delete'])
      await expect(
        executeScheduleCommand(h.context, {
          action,
          scheduleId: 'schedule',
          ...(action !== 'delete' ? { requestId: 'request' } : {}),
        } as ScheduleCommand)
      ).rejects.toThrow('human');
    h.owner('other');
    await expect(executeScheduleCommand(h.context, { action: 'list', limit: 30 })).rejects.toThrow(
      'owner'
    );
    h.owner('owner');
    await expect(
      executeScheduleCommand(h.context, { action: 'list', limit: 1 })
    ).resolves.toMatchObject({ matched: 1 });
  });
});

it('records attributable MCP pauses and an idempotent ordinary Session notice', async () => {
  const h = await fixture();
  h.context.requesterSessionId = 'session' as never;
  h.context.workspace.contentMode = 'e2ee';
  const command = {
    action: 'pause',
    scheduleId: 'schedule',
    requestId: 'pause-from-agent',
  } as const;
  await executeScheduleCommand(h.context, command);
  await executeScheduleCommand(h.context, command);
  expect(
    (await h.repository.read('schedule'))?.timeline.filter(
      (entry) => entry.id === 'pause-from-agent'
    )
  ).toMatchObject([{ requesterSessionId: 'session', actorId: 'owner' }]);
  expect(h.history()).toHaveLength(1);
  expect(h.history()[0]).toMatchObject({
    role: 'system',
    items: [{ type: 'text', text: expect.stringContaining('Paused scheduled task') }],
  });
});

it('publishes the pause gate before waiting for a failed notification sync', async () => {
  const h = await fixture();
  h.context.localOnly = false;
  h.context.requesterSessionId = 'session' as never;
  await expect(
    executeScheduleCommand(h.context, {
      action: 'pause',
      scheduleId: 'schedule',
      requestId: 'pause',
    })
  ).rejects.toThrow('notification sync pending');
  expect((await h.repository.list())[0]?.enabled).toBe(false);
  expect(h.documentSync).toHaveBeenCalledOnce();
  expect(h.registrySync).toHaveBeenCalled();
  expect(h.registrySync.mock.invocationCallOrder.at(-1)).toBeLessThan(
    h.notificationSync.mock.invocationCallOrder[0]!
  );
});

describe('proposing a schedule from a conversation', () => {
  const propose = (h: Awaited<ReturnType<typeof fixture>>, extra: Record<string, unknown> = {}) =>
    executeScheduleCommand(h.context, {
      action: 'propose',
      requestId: 'nightly',
      title: 'Nightly review',
      prompt: 'Review today’s commits and list anything risky.',
      rule: { kind: 'daily', hour: 21, minute: 0 },
      ...extra,
    } as ScheduleCommand);

  it('writes one card into the invoking conversation, idempotently', async () => {
    const h = await fixture();
    h.context.requesterSessionId = 'session' as never;
    await expect(propose(h)).resolves.toMatchObject({ ok: true, pending: true, enabled: false });
    await expect(propose(h)).resolves.toMatchObject({ ok: true, pending: true });
    const cards = h.history().filter((entry) => entry.id === 'schedule-proposal-nightly');
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({
      role: 'system',
      items: [
        {
          type: 'system_notice',
          name: 'schedule_proposal',
          meta: {
            proposalId: 'nightly',
            title: 'Nightly review',
            rule: { kind: 'daily', hour: 21, minute: 0 },
            proposedBy: { kind: 'agent' },
          },
        },
      ],
    });
  });

  it('refuses to reuse a request id for a different proposal', async () => {
    const h = await fixture();
    h.context.requesterSessionId = 'session' as never;
    await propose(h);
    await expect(propose(h, { title: 'Something else' })).rejects.toThrow('Idempotency');
  });

  it('reports the outcome once the person has acted on the card', async () => {
    const h = await fixture();
    h.context.requesterSessionId = 'session' as never;
    await propose(h);
    // The renderer writes the outcome back onto the same item.
    const session = await h.context.manager.getOrCreateSessionDoc('session' as never);
    await session.updateHistory((history) =>
      history.map((entry) =>
        entry.id === 'schedule-proposal-nightly'
          ? {
              ...entry,
              items: [
                {
                  ...entry.items![0]!,
                  meta: { ...entry.items![0]!.meta, outcome: 'created', scheduleId: 'nightly' },
                },
              ],
            }
          : entry
      )
    );
    await expect(propose(h)).resolves.toMatchObject({
      ok: true,
      pending: false,
      outcome: 'created',
      scheduleId: 'nightly',
    });
  });

  it('rejects a rule the editor could not show, before writing anything', async () => {
    const h = await fixture();
    h.context.requesterSessionId = 'session' as never;
    await expect(
      propose(h, { rule: { kind: 'weekly', weekdays: [], hour: 9, minute: 0 } })
    ).rejects.toThrow();
    await expect(
      propose(h, { rule: { kind: 'cron', expression: '0 9 * * *', timeZone: 'UTC' } })
    ).rejects.toThrow();
    expect(h.history()).toHaveLength(0);
  });

  it('accepts any whole minute or hour step up to the 32-bit limit, and runs it as proposed', async () => {
    const h = await fixture();
    h.context.requesterSessionId = 'session' as never;
    const parse = (rule: unknown) =>
      ScheduleCommandSchema.safeParse({
        action: 'propose',
        requestId: 'step',
        title: 'Step',
        prompt: 'Synthetic prompt',
        rule,
      }).success;
    expect(parse({ kind: 'minutes', every: 200_000 })).toBe(true);
    expect(parse({ kind: 'hours', every: 2_147_483_647 })).toBe(true);
    // Android carries `every` as a 32-bit Int.
    expect(parse({ kind: 'minutes', every: 2_147_483_648 })).toBe(false);
    expect(parse({ kind: 'hours', every: 2_147_483_648 })).toBe(false);
    expect(parse({ kind: 'minutes', every: 1.5 })).toBe(false);
    expect(parse({ kind: 'hours', every: 0 })).toBe(false);

    await expect(
      propose(h, { requestId: 'every-90', rule: { kind: 'minutes', every: 90 } })
    ).resolves.toMatchObject({ ok: true, pending: true });
    expect(
      h.history().find((entry) => entry.id === 'schedule-proposal-every-90')?.items?.[0]?.meta
    ).toMatchObject({ rule: { kind: 'minutes', every: 90 } });

    // What Create stores for that card: every 90 minutes from the click, not :00/:30.
    const created = Date.parse('2026-11-17T08:07:00Z');
    const trigger = scheduleProposalRuleToTrigger({ kind: 'minutes', every: 90 }, created, 'UTC');
    expect(trigger).toEqual({
      kind: 'interval',
      everyMs: 90 * 60_000,
      anchorAt: '2026-11-17T08:07:00.000Z',
    });
    expect(nextScheduleSlot(trigger, created, created)).toBe(created + 90 * 60_000);
  });
});

describe('lody schedule --every', () => {
  const now = Date.parse('2026-11-17T08:07:00Z');

  it('parses minute and hour steps within the shared bounds', () => {
    expect(parseScheduleEvery('90m')).toEqual({ kind: 'minutes', every: 90 });
    expect(parseScheduleEvery(' 36 hours ')).toEqual({ kind: 'hours', every: 36 });
    expect(parseScheduleEvery('200000min')).toEqual({ kind: 'minutes', every: 200_000 });
    expect(parseScheduleEvery('2147483647h')).toEqual({ kind: 'hours', every: 2_147_483_647 });
    for (const bad of ['0m', '2147483648m', '1.5h', '-5m', '90', '5d', '99999999999m'])
      expect(() => parseScheduleEvery(bad), bad).toThrow('--every');
  });

  it('stores the same trigger the editor and a proposal card would', () => {
    for (const [text, rule] of [
      ['90m', { kind: 'minutes', every: 90 }],
      ['15m', { kind: 'minutes', every: 15 }],
      ['6h', { kind: 'hours', every: 6 }],
      ['36h', { kind: 'hours', every: 36 }],
      ['2147483647h', { kind: 'hours', every: 2_147_483_647 }],
    ] as const)
      expect(
        scheduleEveryTrigger(parseScheduleEvery(text), { timeZone: 'Asia/Shanghai', now })
      ).toEqual(scheduleProposalRuleToTrigger(rule, now, 'Asia/Shanghai'));
  });

  it('aligns dividing steps to the given zone and anchors the rest at now', () => {
    const sixHours = scheduleEveryTrigger(parseScheduleEvery('6h'), {
      timeZone: 'Asia/Shanghai',
      now,
    });
    // 00/06/12/18 in Shanghai are 16/22/04/10 UTC.
    expect(nextScheduleSlot(sixHours, now, now)).toBe(Date.parse('2026-11-17T10:00:00Z'));
    const thirtySixHours = scheduleEveryTrigger(parseScheduleEvery('36h'), {
      timeZone: 'UTC',
      now,
    });
    expect(nextScheduleSlot(thirtySixHours, now, now)).toBe(now + 36 * 3_600_000);
    // The largest step still has a first run inside the Date range.
    const longest = scheduleEveryTrigger(parseScheduleEvery('2147483647h'), {
      timeZone: 'UTC',
      now,
    });
    expect(nextScheduleSlot(longest, now, now)).toBe(now + 2_147_483_647 * 3_600_000);
    expect(() =>
      scheduleEveryTrigger(parseScheduleEvery('6h'), { timeZone: 'Mars/Base', now })
    ).toThrow('Unknown time zone');
  });

  it('keeps a fixed interval anchored when an edit repeats the same duration', () => {
    const previous = scheduleEveryTrigger(parseScheduleEvery('90m'), {
      timeZone: 'UTC',
      now: now - 86_400_000,
    });
    expect(
      scheduleEveryTrigger(parseScheduleEvery('90m'), { timeZone: 'UTC', now, previous })
    ).toEqual(previous);
    const fiveHours = scheduleEveryTrigger(parseScheduleEvery('5h'), {
      timeZone: 'UTC',
      now: now - 86_400_000,
    });
    expect(
      scheduleEveryTrigger(parseScheduleEvery('300m'), {
        timeZone: 'Asia/Shanghai',
        now,
        previous: fiveHours,
      })
    ).toEqual(fiveHours);
    expect(
      scheduleEveryTrigger(parseScheduleEvery('100m'), { timeZone: 'UTC', now, previous })
    ).toMatchObject({
      kind: 'interval',
      everyMs: 100 * 60_000,
      anchorAt: new Date(now).toISOString(),
    });
  });
});

it.each(['requesterSessionId', 'LODY_AGENT_SESSION_ID'])(
  'restricts commands with inherited %s before any schedule mutation',
  async (variable) => {
    const h = await fixture();
    const requester = variable === 'requesterSessionId' ? ('session' as never) : undefined;
    if (variable === 'LODY_AGENT_SESSION_ID') vi.stubEnv(variable, 'session');
    h.context.requesterSessionId = scheduleRequesterSessionId(requester);
    const d = await h.repository.read('schedule');
    if (!d) throw new Error('missing schedule');
    const draft = {
      misfirePolicy: d.definition.misfirePolicy,
      overlapPolicy: d.definition.overlapPolicy,
      retryPolicy: d.definition.retryPolicy,
      title: d.definition.title,
      machineId: d.definition.machineId,
      trigger: d.definition.trigger,
      agent: d.definition.agent,
      prompt: d.prompt,
    };
    for (const command of [
      { action: 'create', scheduleId: 'new', draft, requestId: 'create' },
      {
        action: 'edit',
        scheduleId: 'schedule',
        draft: { ...draft, prompt: 'edited' },
        requestId: 'edit',
      },
      { action: 'resume', scheduleId: 'schedule', requestId: 'resume' },
      { action: 'run', scheduleId: 'schedule', requestId: 'run' },
      { action: 'delete', scheduleId: 'schedule' },
    ] as ScheduleCommand[]) {
      await expect(executeScheduleCommand(h.context, command)).rejects.toThrow('human');
      await expect(
        sendScheduleCommand(command, { requesterSessionId: h.context.requesterSessionId })
      ).rejects.toThrow('human');
    }
    expect(await h.repository.read('schedule')).toEqual(d);
    await executeScheduleCommand(h.context, {
      action: 'pause',
      scheduleId: 'schedule',
      requestId: 'pause-env',
    });
    expect((await h.repository.read('schedule'))?.definition.enabled).toBe(false);
    expect(h.history()).toHaveLength(1);
  }
);

it.each(['LODY_SESSION_ID', 'LODY_PARENT_SESSION_ID', 'LODY_AGENT_SESSION_ID'])(
  'ignores daemon-owned %s when the client sends no requester',
  async (variable) => {
    const h = await fixture();
    h.targetAvailable();
    vi.stubEnv(variable, 'stale-daemon-session');
    await executeScheduleCommand(h.context, {
      action: 'create',
      scheduleId: 'human',
      requestId: 'create-human',
      draft: h.draft,
    });
    await executeScheduleCommand(h.context, {
      action: 'pause',
      scheduleId: 'human',
      requestId: 'pause-human',
    });
    await executeScheduleCommand(h.context, {
      action: 'resume',
      scheduleId: 'human',
      requestId: 'resume-human',
    });
    expect((await h.repository.read('human'))?.definition.enabled).toBe(true);
    expect(h.history()).toEqual([]);
  }
);

function useDaemon(h: Awaited<ReturnType<typeof fixture>>) {
  vi.spyOn(localIpc, 'makeLocalControlClientAuto').mockReturnValue({
    scheduleControl: (request) =>
      Effect.promise(async () => ({
        ok: true as const,
        result: await executeScheduleCommand(
          {
            ...h.context,
            requesterSessionId:
              request.requesterSessionId as ScheduleCommandContext['requesterSessionId'],
          },
          request.command
        ),
      })),
  } as ReturnType<typeof localIpc.makeLocalControlClientAuto>);
  return (command: ScheduleCommand) =>
    sendDaemonScheduleCommand(command, { machineId: 'machine', workspaceId: 'workspace' });
}

it.each(['LODY_SESSION_ID', 'LODY_PARENT_SESSION_ID'])(
  'allows human CLI authoring when only %s is present',
  async (variable) => {
    const h = await fixture();
    h.targetAvailable();
    vi.stubEnv(variable, 'human-terminal-session');
    const send = useDaemon(h);
    expect(scheduleRequesterSessionId()).toBeUndefined();
    await send({ action: 'create', scheduleId: 'human', requestId: 'create', draft: h.draft });
    await send({ action: 'pause', scheduleId: 'human', requestId: 'pause' });
    await send({ action: 'resume', scheduleId: 'human', requestId: 'resume' });
    expect((await h.repository.read('human'))?.definition.enabled).toBe(true);
    expect(h.history()).toEqual([]);
  }
);

it('keeps the four Agent CLI actions scoped to their invoking Session', async () => {
  const h = await fixture();
  vi.stubEnv('LODY_AGENT_SESSION_ID', 'session');
  const send = useDaemon(h);
  await expect(send({ action: 'list', limit: 30 })).resolves.toMatchObject({ matched: 1 });
  await expect(send({ action: 'show', scheduleId: 'schedule' })).resolves.toMatchObject({
    schedule: { prompt: 'Synthetic prompt' },
  });
  await send({ action: 'pause', scheduleId: 'schedule', requestId: 'agent-pause' });
  await send({
    action: 'propose',
    requestId: 'agent-propose',
    title: 'Daily',
    prompt: 'Synthetic',
    rule: { kind: 'daily', hour: 9, minute: 0 },
  });
  expect((await h.repository.read('schedule'))?.definition.enabled).toBe(false);
  expect(h.history()).toHaveLength(2);
  h.owner('other');
  await expect(
    executeScheduleCommand(
      { ...h.context, requesterSessionId: 'session' as never },
      { action: 'list', limit: 30 }
    )
  ).rejects.toThrow('owner');
});

it.each(['list', 'pause', 'propose'] as const)(
  'waits for cold workspace metadata before authorizing %s',
  async (action) => {
    const h = await fixture();
    h.context.localOnly = false;
    h.context.requesterSessionId = 'session' as never;
    h.notificationSync.mockResolvedValue(true);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<boolean>();
    h.coldMeta(() => {
      entered.resolve();
      return release.promise;
    });
    const command: ScheduleCommand =
      action === 'list'
        ? { action, limit: 30 }
        : action === 'pause'
          ? { action, scheduleId: 'schedule', requestId: 'pause-cold' }
          : {
              action,
              requestId: 'propose-cold',
              title: 'Daily',
              prompt: 'Synthetic prompt',
              rule: { kind: 'daily', hour: 9, minute: 0 },
            };
    const result = executeScheduleCommand(h.context, command);
    await entered.promise;
    expect(h.history()).toEqual([]);
    expect((await h.repository.read('schedule'))?.definition.enabled).toBe(true);
    release.resolve(true);
    await expect(result).resolves.toMatchObject(action === 'list' ? { matched: 1 } : { ok: true });
    if (action === 'pause')
      expect((await h.repository.read('schedule'))?.definition.enabled).toBe(false);
    if (action === 'propose') expect(h.history()[0].items[0].name).toBe('schedule_proposal');
  }
);

it('keeps a cold metadata failure retryable without changing the Schedule', async () => {
  const h = await fixture();
  h.context.localOnly = false;
  h.context.requesterSessionId = 'session' as never;
  h.notificationSync.mockResolvedValue(true);
  h.coldMeta(async () => false);
  const command = { action: 'pause', scheduleId: 'schedule', requestId: 'pause-retry' } as const;
  await expect(executeScheduleCommand(h.context, command)).rejects.toThrow(
    'metadata changes were not confirmed'
  );
  expect((await h.repository.read('schedule'))?.definition.enabled).toBe(true);
  expect(h.history()).toEqual([]);
  h.coldMeta(async () => true);
  await expect(executeScheduleCommand(h.context, command)).resolves.toMatchObject({ ok: true });
  expect((await h.repository.read('schedule'))?.definition.enabled).toBe(false);
});

describe('proposing a change to an existing schedule', () => {
  const proposeEdit = (
    h: Awaited<ReturnType<typeof fixture>>,
    patch: Record<string, unknown> = { prompt: 'Revised prompt' },
    scheduleId = 'schedule'
  ) =>
    executeScheduleCommand(h.context, {
      action: 'propose_edit',
      scheduleId,
      requestId: 'revise',
      patch,
    } as ScheduleCommand);

  it('writes one card against the revision it read and leaves the schedule alone', async () => {
    const h = await fixture();
    h.context.requesterSessionId = 'session' as never;
    await expect(proposeEdit(h)).resolves.toMatchObject({ ok: true, pending: true });
    await expect(proposeEdit(h)).resolves.toMatchObject({ ok: true, pending: true });
    expect(h.history()).toHaveLength(1);
    expect(h.history()[0]).toMatchObject({
      id: 'schedule-edit-proposal-revise',
      role: 'system',
      items: [{ type: 'system_notice', name: 'schedule_edit_proposal' }],
    });
    expect(h.history()[0]?.items?.[0]?.meta).toEqual({
      proposalId: 'revise',
      scheduleId: 'schedule',
      title: 'Daily',
      patch: { prompt: 'Revised prompt' },
      baseActivityId: 'create',
      proposedBy: { kind: 'agent' },
    });
    expect((await h.repository.read('schedule'))?.prompt).toBe('Synthetic prompt');
  });

  it('reports the outcome after the person applied it, though the schedule has changed', async () => {
    const h = await fixture();
    h.context.requesterSessionId = 'session' as never;
    await proposeEdit(h);
    await h.repository.save({
      scheduleId: 'schedule',
      draft: { ...h.draft, prompt: 'Revised prompt' },
      actorId: 'owner',
      now: 2,
      activationId: 'applied',
      activityId: 'proposal-revise',
    });
    const session = await h.context.manager.getOrCreateSessionDoc('session' as never);
    await session.updateHistory((history) =>
      history.map((entry) => ({
        ...entry,
        items: [{ ...entry.items![0]!, meta: { ...entry.items![0]!.meta, outcome: 'applied' } }],
      }))
    );
    await expect(proposeEdit(h)).resolves.toMatchObject({ pending: false, outcome: 'applied' });
    await expect(proposeEdit(h, { title: 'Other' })).rejects.toThrow('Idempotency');
  });

  it('refuses what the owner could not apply, before writing anything', async () => {
    const h = await fixture();
    await expect(proposeEdit(h)).rejects.toThrow('invoking Session');
    h.context.requesterSessionId = 'session' as never;
    await expect(proposeEdit(h, {})).rejects.toThrow('Empty patch');
    await expect(proposeEdit(h, { prompt: 'Synthetic prompt', title: 'Daily' })).rejects.toThrow(
      'changes nothing'
    );
    await expect(
      proposeEdit(h, { rule: { kind: 'once', at: '2026-09-10T00:00:00Z' } })
    ).rejects.toThrow('changes nothing');
    await expect(
      proposeEdit(h, { rule: { kind: 'weekly', weekdays: [], hour: 9, minute: 0 } })
    ).rejects.toThrow();
    await expect(proposeEdit(h, undefined, 'missing')).rejects.toThrow('Schedule not found');
    await h.repository.save({
      scheduleId: 'theirs',
      draft: h.draft,
      actorId: 'teammate',
      now: 1,
      activationId: 'theirs',
      activityId: 'create-theirs',
      create: true,
    });
    await expect(proposeEdit(h, undefined, 'theirs')).rejects.toThrow('Only the Schedule owner');
    await expect(proposeEdit(h, { prompt: '  ' })).rejects.toThrow('must contain text');
    await expect(proposeEdit(h, { prompt: 'é'.repeat(20_000) })).rejects.toThrow('32 KiB');
    await h.repository.save({
      scheduleId: 'message',
      draft: {
        ...h.draft,
        message: { inputBlocks: [{ type: 'text', text: 'Synthetic prompt' }] },
        trigger: { kind: 'once', at: '2026-10-27T09:00:00Z' },
        destination: { kind: 'existing_session', sessionId: 'chat' },
      },
      actorId: 'owner',
      now: 1,
      activationId: 'message',
      activityId: 'create-message',
      create: true,
    });
    await expect(proposeEdit(h, undefined, 'message')).rejects.toThrow('has its own editor');
    await h.repository.delete('schedule', 'owner', 2);
    await expect(proposeEdit(h)).rejects.toThrow('Schedule not found');
    expect(h.history()).toEqual([]);
  });

  it('fails closed when proposal history cannot be read as missing or ready', async () => {
    const appendHistoryTurn = vi.fn();
    const describe = vi.fn();
    await expect(
      publishScheduleEditProposal(
        {
          readTurn: async () => ({ state: 'unavailable', reason: 'incomplete' }),
          appendHistoryTurn,
        },
        { proposalId: 'revise', scheduleId: 'schedule', patch: { title: 'New' } },
        describe,
        {}
      )
    ).rejects.toThrow('unavailable');
    expect(describe).not.toHaveBeenCalled();
    expect(appendHistoryTurn).not.toHaveBeenCalled();
  });

  it('returns prompts longer than 8000 characters in full when reading one schedule via MCP', async () => {
    const h = await fixture();
    const longPrompt = 'a'.repeat(12_000);
    await h.repository.save({
      scheduleId: 'schedule',
      draft: { ...h.draft, prompt: longPrompt },
      actorId: 'owner',
      now: 2,
      activationId: 'long',
      activityId: 'edit-long',
    });
    h.context.requesterSessionId = 'session' as never;
    const shown = (await executeScheduleCommand(h.context, {
      action: 'show',
      scheduleId: 'schedule',
    })) as { schedule: { prompt: string }; truncated: { promptCharsOmitted: number } };
    expect(shown.schedule.prompt).toBe(longPrompt);
    expect(shown.truncated.promptCharsOmitted).toBe(0);
  });

  it('canonicalizes Role @slugs, machine/agent names and Session mentions on schedule proposals', async () => {
    const h = await fixture();
    const sessionUuid = '480dd67d-92d3-441a-a5c1-95350c593042' as SessionId;
    const roleUuid = '88776655-4433-4221-8111-aabbccddeeff';
    const metaRows = new Map<string, { meta: Record<string, unknown> }>([
      [
        getSessionRoomId('session' as SessionId),
        {
          meta: {
            id: 'session',
            userId: 'owner',
            machineId: 'machine',
            processingUserMsgId: 'turn',
          },
        },
      ],
      [
        getSessionRoomId(sessionUuid),
        {
          meta: {
            id: sessionUuid,
            userId: 'owner',
            machineId: 'machine',
            agentConfigId: 'agent',
            title: 'Release Sync',
            createdAt: 1,
          },
        },
      ],
      [
        getMachineRoomId('machine' as MachineId),
        {
          meta: {
            id: 'machine',
            name: 'Studio Box',
            ownerUserId: 'owner',
            protocolCapabilities: { schedules: 2 },
          },
        },
      ],
    ]);
    (h.context.manager.repo as unknown as Record<string, unknown>).getDocMeta = async (
      id: string
    ) => metaRows.get(id);
    (h.context.manager.repo as unknown as Record<string, unknown>).getMeta = () => ({
      scan: async () => [...metaRows.keys()].map((id) => ({ key: ['e', id], value: true })),
    });
    const workspaceFlock = await h.context.manager.repo.openFlockDoc(
      getWorkspaceFlockDocId('workspace' as WorkspaceId)
    );
    workspaceFlock.flock.set(workspaceFlockKeys.agentRole(roleUuid as never), {
      v: 1,
      id: roleUuid,
      ownerUserId: 'owner',
      visibility: 'private',
      name: 'Nightly Auditor',
      machineId: 'machine',
      agentConfigId: 'agent',
      runConfig: { modeId: 'safe' },
      revision: 1,
      createdAt: 1,
      updatedAt: 1,
    });

    h.context.requesterSessionId = 'session' as never;
    const req = {
      action: 'propose' as const,
      requestId: 'human-selectors',
      title: 'Audit nightly',
      prompt: 'Audit recent commits.',
      rule: { kind: 'daily' as const, hour: 8, minute: 30 },
      destination: { kind: 'existing_session' as const, sessionId: '480dd67d' },
      target: {
        agentRoleId: '@Nightly-Auditor',
        machineId: 'Studio Box',
      },
    };
    await expect(executeScheduleCommand(h.context, req)).resolves.toMatchObject({
      ok: true,
      pending: true,
    });
    await expect(executeScheduleCommand(h.context, req)).resolves.toMatchObject({
      ok: true,
      pending: true,
    });
    const card = h.history().find((entry) => entry.id === 'schedule-proposal-human-selectors');
    expect(card?.items?.[0]).toMatchObject({
      type: 'system_notice',
      name: 'schedule_proposal',
      meta: {
        destination: { kind: 'existing_session', sessionId: sessionUuid },
        target: { agentRoleId: roleUuid, machineId: 'machine' },
      },
    });

    for (const [otherId, otherTitle] of [
      ['99887766-aaaa-4111-8111-111111111111', 'Teammate Private A'],
      ['99887766-bbbb-4111-8111-111111111111', 'Teammate Private B'],
    ] as const) {
      metaRows.set(getSessionRoomId(otherId as SessionId), {
        meta: {
          id: otherId,
          userId: 'teammate',
          machineId: 'machine',
          agentConfigId: 'agent',
          title: otherTitle,
          createdAt: 2,
        },
      });
    }
    let prefixErr = '';
    try {
      await executeScheduleCommand(h.context, {
        action: 'propose',
        requestId: 'teammate-prefix',
        title: 'Should fail',
        prompt: 'Check',
        rule: { kind: 'manual' },
        destination: { kind: 'existing_session', sessionId: '99887766' },
      });
    } catch (error) {
      prefixErr = error instanceof Error ? error.message : String(error);
    }
    expect(prefixErr).toContain('Destination Session not found');
    expect(prefixErr).not.toContain('Teammate Private A');
    expect(prefixErr).not.toContain('99887766-aaaa');

    const emptyH = await fixture();
    emptyH.context.requesterSessionId = 'session' as never;
    (emptyH.context.manager.repo as unknown as Record<string, unknown>).getMeta = () => ({
      scan: async () => [],
    });
    for (const badTarget of [
      { agentRoleId: '@unseeded-role' },
      { agentConfigId: 'Unseeded Config' },
      { project: { kind: 'local' as const, localProjectId: 'Unseeded Project' } },
    ]) {
      await expect(
        executeScheduleCommand(emptyH.context, {
          action: 'propose',
          requestId: 'empty-catalog-reject',
          title: 'Daily',
          prompt: 'Check',
          rule: { kind: 'manual' },
          target: badTarget,
        })
      ).rejects.toThrow(/does not exist|not found/i);
    }
    expect(emptyH.history()).toEqual([]);

    const teammateMachineId = 'teammate-machine-9999' as MachineId;
    const sharedRoleOnTeammateMachine = '77665544-3322-4111-8111-ffeeddccbbaa';
    metaRows.set(getMachineRoomId(teammateMachineId), {
      meta: {
        id: teammateMachineId,
        name: 'Teammate Box',
        ownerUserId: 'teammate',
        protocolCapabilities: { schedules: 2 },
      },
    });
    workspaceFlock.flock.set(workspaceFlockKeys.agentRole(sharedRoleOnTeammateMachine as never), {
      v: 1,
      id: sharedRoleOnTeammateMachine,
      ownerUserId: 'teammate',
      visibility: 'workspace',
      name: 'Teammate Shared Role',
      machineId: teammateMachineId,
      agentConfigId: 'teammate-cfg',
      runConfig: {},
      revision: 1,
      createdAt: 1,
      updatedAt: 1,
    });
    workspaceFlock.flock.set(['localProject', 'secret-teammate-proj'], {
      id: 'secret-teammate-proj',
      name: 'Secret Teammate Repo',
      rootPath: '/Users/teammate/secret-repo',
      createdAtMs: 1,
    });
    let roleMachineErr = '';
    try {
      await executeScheduleCommand(h.context, {
        action: 'propose',
        requestId: 'role-implied-unowned-machine',
        title: 'Blocked',
        prompt: 'Check',
        rule: { kind: 'manual' },
        target: {
          agentRoleId: '@Teammate-Shared-Role',
          project: { kind: 'local', localProjectId: 'Secret' },
        },
      });
    } catch (error) {
      roleMachineErr = error instanceof Error ? error.message : String(error);
    }
    expect(roleMachineErr).toContain('not owned by the current user');
    expect(roleMachineErr).toContain('@Teammate-Shared-Role');
    expect(roleMachineErr).not.toContain(teammateMachineId);
    expect(roleMachineErr).not.toContain('Secret Teammate Repo');
    expect(roleMachineErr).not.toContain('/Users/teammate/secret-repo');

    let roleTypoErr = '';
    try {
      await executeScheduleCommand(h.context, {
        action: 'propose',
        requestId: 'role-typo-unowned-target',
        title: 'Typo',
        prompt: 'Check',
        rule: { kind: 'manual' },
        target: { agentRoleId: '@Teammate-Shared-Rolx' },
      });
    } catch (error) {
      roleTypoErr = error instanceof Error ? error.message : String(error);
    }
    expect(roleTypoErr).not.toContain(teammateMachineId);
    expect(roleTypoErr).not.toContain('Teammate Box');

    metaRows.set(getAgentConfigRoomId('teammate-legacy-cfg' as AgentConfigId), {
      meta: {
        id: 'teammate-legacy-cfg',
        machineId: teammateMachineId,
        name: 'Teammate Legacy Claude',
        cliType: 'custom',
        agentType: 'claude',
      },
    });
    metaRows.set(getAgentConfigRoomId('own-legacy-cfg' as AgentConfigId), {
      meta: {
        id: 'own-legacy-cfg',
        machineId: 'machine',
        name: 'Own Legacy Codex',
        cliType: 'builtin',
        agentType: 'codex',
      },
    });
    let legacyCfgErr = '';
    try {
      await executeScheduleCommand(h.context, {
        action: 'propose',
        requestId: 'legacy-unowned-cfg',
        title: 'Check cfg',
        prompt: 'Check',
        rule: { kind: 'manual' },
        target: { machineId: 'machine', agentConfigId: 'Teammate Legacy Claudx' },
      });
    } catch (error) {
      legacyCfgErr = error instanceof Error ? error.message : String(error);
    }
    expect(legacyCfgErr).not.toContain('teammate-legacy-cfg');
    expect(legacyCfgErr).not.toContain('Teammate Legacy Claude');

    const perDocFlock = new Map<string, Map<string, unknown>>();
    const getDocFlock = (docId: string) => {
      let map = perDocFlock.get(docId);
      if (!map) {
        map = new Map();
        perDocFlock.set(docId, map);
      }
      return {
        syncOnce: async () => {},
        flock: {
          get: (key: unknown) => map!.get(JSON.stringify(key)),
          set: (key: unknown, value: unknown) => map!.set(JSON.stringify(key), value),
          scan: () => [...map!].map(([key, value]) => ({ key: JSON.parse(key), value })),
        },
      };
    };
    const crossH = await fixture();
    crossH.context.requesterSessionId = 'session' as never;
    const secondMachineId = 'machine-b' as MachineId;
    const remoteRoleUuid = '66554433-2211-4111-8111-112233445566';
    const crossMeta = new Map<string, { meta: Record<string, unknown> }>([
      [
        getSessionRoomId('session' as SessionId),
        {
          meta: {
            id: 'session',
            userId: 'owner',
            machineId: 'machine',
            processingUserMsgId: 'turn',
          },
        },
      ],
      [
        getMachineRoomId('machine' as MachineId),
        {
          meta: {
            id: 'machine',
            name: 'Caller Box',
            ownerUserId: 'owner',
            protocolCapabilities: { schedules: 2 },
          },
        },
      ],
      [
        getMachineRoomId(secondMachineId),
        {
          meta: {
            id: secondMachineId,
            name: 'Builder Box',
            ownerUserId: 'owner',
            protocolCapabilities: { schedules: 2 },
          },
        },
      ],
    ]);
    (crossH.context.manager.repo as unknown as Record<string, unknown>).getDocMeta = async (
      id: string
    ) => crossMeta.get(id);
    (crossH.context.manager.repo as unknown as Record<string, unknown>).getMeta = () => ({
      scan: async () => [...crossMeta.keys()].map((id) => ({ key: ['m', id], value: true })),
    });
    (crossH.context.manager.repo as unknown as Record<string, unknown>).openFlockDoc = async (
      docId: string
    ) => getDocFlock(docId);
    getDocFlock(getWorkspaceFlockDocId('workspace' as WorkspaceId)).flock.set(
      workspaceFlockKeys.agentRole(remoteRoleUuid as never),
      {
        v: 1,
        id: remoteRoleUuid,
        ownerUserId: 'owner',
        visibility: 'private',
        name: 'Remote Builder',
        machineId: secondMachineId,
        agentConfigId: 'agent-b',
        runConfig: {},
        revision: 1,
        createdAt: 1,
        updatedAt: 1,
      }
    );
    getDocFlock(getMachineFlockDocId('workspace' as WorkspaceId, 'machine' as MachineId)).flock.set(
      ['localProject', 'proj-caller-a'],
      {
        id: 'proj-caller-a',
        name: 'Shared App Name',
        rootPath: '/srv/caller-a',
        createdAtMs: 1,
      }
    );
    getDocFlock(getMachineFlockDocId('workspace' as WorkspaceId, secondMachineId)).flock.set(
      ['localProject', 'proj-builder-b'],
      {
        id: 'proj-builder-b',
        name: 'Shared App Name',
        rootPath: '/srv/builder-b',
        createdAtMs: 1,
      }
    );
    await expect(
      executeScheduleCommand(crossH.context, {
        action: 'propose',
        requestId: 'cross-machine-role-proj',
        title: 'Build on B',
        prompt: 'Run build',
        rule: { kind: 'manual' },
        target: {
          agentRoleId: '@Remote-Builder',
          project: { kind: 'local', localProjectId: 'Shared App Name' },
        },
      })
    ).resolves.toMatchObject({ ok: true, pending: true });
    const crossCard = crossH
      .history()
      .find((entry) => entry.id === 'schedule-proposal-cross-machine-role-proj');
    expect(crossCard?.items?.[0]).toMatchObject({
      type: 'system_notice',
      name: 'schedule_proposal',
      meta: {
        target: {
          agentRoleId: remoteRoleUuid,
          project: { kind: 'local', localProjectId: 'proj-builder-b' },
        },
      },
    });

    let collabScheduleErr = '';
    try {
      await executeScheduleCommand(
        {
          ...crossH.context,
          invokingUserId: 'collaborator',
          invokingSourceTurnId: 'collab-turn-1',
        },
        {
          action: 'propose',
          requestId: 'collab-schedule-blocked',
          title: 'Collaborator probe',
          prompt: 'Probe',
          rule: { kind: 'manual' },
          target: {
            project: { kind: 'local', localProjectId: 'Shared App Namx' },
          },
        }
      );
    } catch (error) {
      collabScheduleErr = error instanceof Error ? error.message : String(error);
    }
    expect(collabScheduleErr).toContain('Schedule tools require the invoking Session owner');
    expect(collabScheduleErr).not.toContain('Shared App Name');
    expect(collabScheduleErr).not.toContain('proj-caller-a');
    expect(collabScheduleErr).not.toContain('/srv/caller-a');

    const { createToolHelpServer } = await import('@/mcp/tool-help');
    const { registerScheduleTool } = await import('@/mcp/schedule-tools');
    const { McpServer } = await import('@modelcontextprotocol/server');
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
    const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
    const coldH = await fixture();
    coldH.context.localOnly = false;
    coldH.context.requesterSessionId = 'session' as never;
    (coldH.context.manager as unknown as Record<string, unknown>).syncFlockDocOrThrow =
      async () => {
        throw new Error('Flock stream unreachable');
      };
    vi.spyOn(localIpc, 'makeLocalControlClientAuto').mockReturnValue({
      scheduleControl: (request) =>
        Effect.promise(async () => {
          try {
            return {
              ok: true as const,
              result: await executeScheduleCommand(
                {
                  ...coldH.context,
                  requesterSessionId:
                    request.requesterSessionId as ScheduleCommandContext['requesterSessionId'],
                },
                request.command
              ),
            };
          } catch (error) {
            return ScheduleControlResponseSchema.parse(buildScheduleControlErrorResponse(error));
          }
        }),
    } as ReturnType<typeof localIpc.makeLocalControlClientAuto>);
    const mcpServer = new McpServer({ name: 'test', version: '1.0.0' });
    const helpServer = createToolHelpServer(mcpServer);
    registerScheduleTool(helpServer, {
      execute: (cmd) =>
        sendDaemonScheduleCommand(cmd, {
          machineId: 'machine',
          workspaceId: 'workspace',
          requesterSessionId: 'session' as SessionId,
        }),
    });
    const client = new Client({ name: 'test-client', version: '1.0.0' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([mcpServer.connect(st), client.connect(ct)]);
    try {
      const mcpRes = await client.callTool({
        name: 'lody_schedule',
        arguments: {
          action: 'propose',
          arguments: {
            requestId: 'cold-ipc-propose',
            title: 'Cold schedule',
            prompt: 'Run check',
            rule: { kind: 'manual' },
            target: { agentRoleId: '@Nightly-Auditor' },
          },
        },
      });
      expect(mcpRes.isError).toBe(true);
      const parsed = JSON.parse((mcpRes.content as Array<{ text?: string }>)[0]?.text ?? '{}');
      expect(parsed).toMatchObject({
        ok: false,
        error: { code: 'SYNC_UNAVAILABLE', retryable: true },
      });
    } finally {
      await Promise.all([client.close(), mcpServer.close()]);
    }
  });
});
