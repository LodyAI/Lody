import { ScheduleRepository } from '@lody/shared/schedule-repository';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Effect } from 'effect';
import * as localIpc from '@lody/shared/node/local-ipc';
import { LoroDoc } from 'loro-crdt';
import { withHistoryPort } from '../../../tests/history-port-fixture';
import {
  ScheduleCommandSchema,
  ScheduleDefinitionSchema,
  nextScheduleSlot,
  scheduleProposalRuleToTrigger,
  type ScheduleCommand,
  type ScheduleRepositoryPort,
} from '@lody/shared';
import {
  parseScheduleEvery,
  scheduleEveryTrigger,
  scheduleRequesterSessionId,
  sendScheduleCommand,
  sendDaemonScheduleCommand,
} from './schedule-command-client';
import { executeScheduleCommand, type ScheduleCommandContext } from './schedule-command-service';
import { publishScheduleEditProposal } from './schedule-proposal';
import * as workspaceClient from '../workspace';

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

  it('gates explicit schedule mcpServerIds on schedules protocol v4 while allowing omitted defaults on v2/v3', async () => {
    const h = await fixture();
    h.targetAvailable();
    // Fixture machine advertises `schedules: 2`: omitted mcpServerIds remains allowed.
    await expect(
      executeScheduleCommand(h.context, {
        action: 'create',
        scheduleId: 'legacy-compat',
        requestId: 'req-legacy',
        draft: h.draft,
      })
    ).resolves.toEqual({ ok: true, scheduleId: 'legacy-compat' });

    // Explicit `[]` or non-empty ids must be rejected on schedules < 4.
    for (const mcpServerIds of [[], ['mcp-github']]) {
      await expect(
        executeScheduleCommand(h.context, {
          action: 'create',
          scheduleId: 'needs-v4',
          requestId: 'req-v4',
          draft: { ...h.draft, mcpServerIds },
        })
      ).rejects.toThrow('Update the target machine CLI to configure MCP servers for schedules');
    }

    // Upgrade the target machine capability to v4 and verify create + show round-trip.
    const originalGetDocMeta = h.context.manager.repo.getDocMeta.bind(h.context.manager.repo);
    h.context.manager.repo.getDocMeta = async (id: string) => {
      if (id === 'machine-machine') {
        return {
          meta: {
            id: 'machine',
            ownerUserId: 'owner',
            protocolCapabilities: { schedules: 4 },
          },
        } as never;
      }
      return originalGetDocMeta(id);
    };

    await expect(
      executeScheduleCommand(h.context, {
        action: 'create',
        scheduleId: 'with-mcp',
        requestId: 'req-with-mcp',
        draft: { ...h.draft, mcpServerIds: ['mcp-github'] },
      })
    ).resolves.toEqual({ ok: true, scheduleId: 'with-mcp' });

    const shown = (await executeScheduleCommand(h.context, {
      action: 'show',
      scheduleId: 'with-mcp',
    })) as { schedule: { definition: { mcpServerIds?: string[] } } };
    expect(shown.schedule.definition.mcpServerIds).toEqual(['mcp-github']);

    await expect(
      executeScheduleCommand(h.context, {
        action: 'edit',
        scheduleId: 'with-mcp',
        requestId: 'req-clear-mcp',
        draft: { ...h.draft, mcpServerIds: [] },
      })
    ).resolves.toEqual({ ok: true, scheduleId: 'with-mcp' });
    const shownEmpty = (await executeScheduleCommand(h.context, {
      action: 'show',
      scheduleId: 'with-mcp',
    })) as { schedule: { definition: { mcpServerIds?: string[] } } };
    expect(shownEmpty.schedule.definition.mcpServerIds).toEqual([]);
  });

  it('gates Agent Role bindings on schedules protocol v5 and persists Role fields on v5 machines', async () => {
    const h = await fixture();
    h.targetAvailable();
    const roleAgent = {
      agentConfigId: 'agent',
      modeId: 'plan',
      agentRoleId: 'role-reviewer',
      agentRoleRevision: 2,
      agentRoleSnapshot: { id: 'role-reviewer', revision: 2, name: 'Reviewer', emoji: '🔍' },
      rolePromptPrefix: 'Review carefully.',
    };

    const originalGetDocMeta = h.context.manager.repo.getDocMeta.bind(h.context.manager.repo);
    let advertisedSchedulesVersion = 4;
    h.context.manager.repo.getDocMeta = async (id: string) => {
      if (id === 'machine-machine') {
        return {
          meta: {
            id: 'machine',
            ownerUserId: 'owner',
            protocolCapabilities: { schedules: advertisedSchedulesVersion },
          },
        } as never;
      }
      return originalGetDocMeta(id);
    };

    await expect(
      executeScheduleCommand(h.context, {
        action: 'create',
        scheduleId: 'role-needs-v5',
        requestId: 'req-role-v4',
        draft: { ...h.draft, agent: roleAgent },
      })
    ).rejects.toThrow('Update the target machine CLI to use Agent Roles for schedules');

    advertisedSchedulesVersion = 5;
    await expect(
      executeScheduleCommand(h.context, {
        action: 'create',
        scheduleId: 'role-v5',
        requestId: 'req-role-v5',
        draft: { ...h.draft, agent: roleAgent },
      })
    ).resolves.toEqual({ ok: true, scheduleId: 'role-v5' });

    const shown = (await executeScheduleCommand(h.context, {
      action: 'show',
      scheduleId: 'role-v5',
    })) as { schedule: { definition: { agent: typeof roleAgent } } };
    expect(shown.schedule.definition.agent).toEqual(roleAgent);
  });

  it('allows a human session on a managed cloud daemon to list/propose/propose_edit/pause their own schedules while rejecting non-members, other owners, and E2EE workspaces', async () => {
    const h = await fixture();
    h.context.localOnly = false;
    h.context.auth = { ...h.context.auth, userId: 'svc_ws_workspace' };
    h.context.requesterSessionId = 'session' as never;
    h.notificationSync.mockResolvedValue(true);
    h.owner('member-alice');

    let allowedMembers = new Set(['member-alice']);
    const authorizeMember = vi.fn(async ({ ownerId }: { ownerId: string }) =>
      allowedMembers.has(ownerId)
    );
    h.context.authorizeMember = authorizeMember;

    await h.repository.save({
      scheduleId: 'alice-sched',
      draft: h.draft,
      actorId: 'member-alice',
      now: 1,
      activationId: 'alice-init',
      activityId: 'create-alice',
      create: true,
    });
    await h.repository.save({
      scheduleId: 'bob-sched',
      draft: h.draft,
      actorId: 'member-bob',
      now: 1,
      activationId: 'bob-init',
      activityId: 'create-bob',
      create: true,
    });

    await expect(
      executeScheduleCommand(h.context, { action: 'list', limit: 30 })
    ).resolves.toMatchObject({ matched: 3 });

    vi.stubEnv('LODY_AGENT_SESSION_ID', 'session');
    const send = useDaemon(h);
    await expect(
      send({
        action: 'propose',
        requestId: 'cloud-propose',
        title: 'Cloud nightly',
        prompt: 'Summarize cloud logs.',
        rule: { kind: 'daily', hour: 20, minute: 0 },
      })
    ).resolves.toMatchObject({ ok: true, pending: true, enabled: false });

    await expect(
      executeScheduleCommand(h.context, {
        action: 'propose_edit',
        scheduleId: 'alice-sched',
        requestId: 'cloud-edit',
        patch: { prompt: 'Updated Alice prompt' },
      })
    ).resolves.toMatchObject({ ok: true, pending: true });

    await expect(
      executeScheduleCommand(h.context, {
        action: 'pause',
        scheduleId: 'alice-sched',
        requestId: 'cloud-pause',
      })
    ).rejects.toThrow('human confirmation');
    expect((await h.repository.read('alice-sched'))?.definition.enabled).toBe(true);

    await expect(
      executeScheduleCommand(h.context, {
        action: 'propose_edit',
        scheduleId: 'bob-sched',
        requestId: 'cloud-edit-bob',
        patch: { prompt: 'Hijack' },
      })
    ).rejects.toThrow('Only the Schedule owner');
    await expect(
      executeScheduleCommand(h.context, {
        action: 'pause',
        scheduleId: 'bob-sched',
        requestId: 'cloud-pause-bob',
      })
    ).rejects.toThrow('Only the Schedule owner');

    allowedMembers = new Set();
    await expect(
      executeScheduleCommand(h.context, {
        action: 'propose',
        requestId: 'cloud-propose-removed',
        title: 'Removed',
        prompt: 'Should fail.',
        rule: { kind: 'daily', hour: 20, minute: 0 },
      })
    ).rejects.toThrow('current workspace member');

    allowedMembers = new Set(['member-alice']);
    h.context.workspace.contentMode = 'e2ee';
    await expect(
      executeScheduleCommand(h.context, {
        action: 'propose',
        requestId: 'cloud-propose-e2ee',
        title: 'E2EE block',
        prompt: 'Should fail.',
        rule: { kind: 'daily', hour: 20, minute: 0 },
      })
    ).rejects.toThrow('invoking Session owner');
  });

  it('gates target-machine CLI actions on managed cloud machines with member auth and managedCloudSchedules capability while keeping private machines strict', async () => {
    const h = await fixture();
    h.context.localOnly = false;
    let capabilities: Record<string, number> = { schedules: 4 };
    let machineOwnerUserId = 'svc_ws_workspace';
    const originalGetDocMeta = h.context.manager.repo.getDocMeta.bind(h.context.manager.repo);
    h.context.manager.repo.getDocMeta = async (id: string) => {
      if (id === 'machine-machine') {
        return {
          meta: {
            id: 'machine',
            ownerUserId: machineOwnerUserId,
            protocolCapabilities: capabilities,
          },
        } as never;
      }
      return originalGetDocMeta(id);
    };

    h.context.auth = { ...h.context.auth, userId: 'member-alice' };
    h.context.authorizeMember = vi.fn(async ({ ownerId }) => ownerId === 'member-alice');
    await h.repository.save({
      scheduleId: 'alice-cloud',
      draft: h.draft,
      actorId: 'member-alice',
      now: 1,
      activationId: 'alice-init',
      activityId: 'create-alice',
      create: true,
    });

    await expect(
      executeScheduleCommand(h.context, {
        action: 'resume',
        scheduleId: 'alice-cloud',
        requestId: 'resume-pre-upgrade',
      })
    ).rejects.toThrow('Update the target machine CLI to manage cloud schedules');

    capabilities = { schedules: 4, managedCloudSchedules: 1 };
    const upsertSpy = vi
      .spyOn(workspaceClient, 'upsertScheduleAlarmForCliToken')
      .mockResolvedValue({ synced: true });
    await expect(
      executeScheduleCommand(h.context, {
        action: 'resume',
        scheduleId: 'alice-cloud',
        requestId: 'resume-upgraded',
      })
    ).resolves.toEqual({ ok: true, scheduleId: 'alice-cloud' });
    expect(upsertSpy).toHaveBeenCalledTimes(1);
    await expect(
      executeScheduleCommand(h.context, {
        action: 'run',
        scheduleId: 'alice-cloud',
        requestId: 'run-upgraded',
      })
    ).resolves.toEqual({ ok: true, scheduleId: 'alice-cloud' });
    expect(upsertSpy).toHaveBeenCalledTimes(1);

    h.context.auth = { ...h.context.auth, userId: 'outsider' };
    await expect(
      executeScheduleCommand(h.context, {
        action: 'run',
        scheduleId: 'alice-cloud',
        requestId: 'run-outsider',
      })
    ).rejects.toThrow('authorized workspace member');

    machineOwnerUserId = 'owner';
    h.context.auth = { ...h.context.auth, userId: 'member-alice' };
    await expect(
      executeScheduleCommand(h.context, {
        action: 'resume',
        scheduleId: 'alice-cloud',
        requestId: 'resume-private-mismatch',
      })
    ).rejects.toThrow('machine owned by the creator');
  });

  it('uses canRequestMachineForCliToken for direct human CLI access to managed cloud machines while using canUseMachineForCliToken on the cloud daemon', async () => {
    const h = await fixture();
    h.context.localOnly = false;
    h.notificationSync.mockResolvedValue(true);

    let machineOwnerUserId = 'svc_ws_workspace';
    const originalGetDocMeta = h.context.manager.repo.getDocMeta.bind(h.context.manager.repo);
    h.context.manager.repo.getDocMeta = async (id: string) => {
      if (id === 'machine-machine') {
        return {
          meta: {
            id: 'machine',
            ownerUserId: machineOwnerUserId,
            protocolCapabilities: { schedules: 4, managedCloudSchedules: 1 },
          },
        } as never;
      }
      return originalGetDocMeta(id);
    };

    const canRequestSpy = vi
      .spyOn(workspaceClient, 'canRequestMachineForCliToken')
      .mockResolvedValue({ allowed: true });
    const canUseSpy = vi
      .spyOn(workspaceClient, 'canUseMachineForCliToken')
      .mockResolvedValue({ allowed: true });
    const upsertSpy = vi
      .spyOn(workspaceClient, 'upsertScheduleAlarmForCliToken')
      .mockResolvedValue({ synced: true });

    await h.repository.save({
      scheduleId: 'alice-direct',
      draft: h.draft,
      actorId: 'member-alice',
      now: 1,
      activationId: 'alice-direct-init',
      activityId: 'create-alice-direct',
      create: true,
    });

    h.context.auth = {
      ...h.context.auth,
      userId: 'member-alice',
      token: 'human-cli-token',
      machineId: 'laptop-1',
    };
    await expect(
      executeScheduleCommand(h.context, {
        action: 'resume',
        scheduleId: 'alice-direct',
        requestId: 'resume-direct',
      })
    ).resolves.toEqual({ ok: true, scheduleId: 'alice-direct' });
    expect(upsertSpy).toHaveBeenCalledTimes(1);
    expect(canRequestSpy).toHaveBeenCalledTimes(1);
    expect(canRequestSpy).toHaveBeenCalledWith({
      token: 'human-cli-token',
      workspaceId: 'workspace',
      machineId: 'machine',
      requesterUserId: 'member-alice',
    });
    expect(canUseSpy).not.toHaveBeenCalled();

    machineOwnerUserId = 'owner';
    await expect(
      executeScheduleCommand(h.context, {
        action: 'resume',
        scheduleId: 'alice-direct',
        requestId: 'resume-private-other',
      })
    ).rejects.toThrow('machine owned by the creator');

    canRequestSpy.mockClear();
    machineOwnerUserId = 'svc_ws_workspace';
    h.owner('member-alice');
    h.context.auth = {
      ...h.context.auth,
      userId: 'svc_ws_workspace',
      token: 'daemon-svc-token',
      machineId: 'machine',
    };
    h.context.requesterSessionId = 'session' as never;
    await expect(
      executeScheduleCommand(h.context, {
        action: 'propose',
        requestId: 'daemon-propose-default',
        title: 'Cloud cron',
        prompt: 'Check health.',
        rule: { kind: 'daily', hour: 9, minute: 0 },
      })
    ).resolves.toMatchObject({ ok: true, pending: true });
    expect(canUseSpy).toHaveBeenCalledTimes(1);
    expect(canUseSpy).toHaveBeenCalledWith({
      token: 'daemon-svc-token',
      workspaceId: 'workspace',
      machineId: 'machine',
      requesterUserId: 'member-alice',
    });
    expect(canRequestSpy).not.toHaveBeenCalled();
  });

  it('synchronously upserts/deletes single Convex schedule alarms for human CLI mutations on managed cloud machines, aborts local writes on backend failure, and skips private/E2EE/localOnly', async () => {
    const h = await fixture();
    h.targetAvailable();
    h.context.localOnly = false;
    let machineOwnerUserId = 'svc_ws_workspace';
    const originalGetDocMeta = h.context.manager.repo.getDocMeta.bind(h.context.manager.repo);
    h.context.manager.repo.getDocMeta = async (id: string) => {
      if (id === 'machine-machine') {
        return {
          meta: {
            id: 'machine',
            ownerUserId: machineOwnerUserId,
            protocolCapabilities: { schedules: 4, managedCloudSchedules: 1 },
          },
        } as never;
      }
      return originalGetDocMeta(id);
    };

    const sessionModule = await import('@/commands/session');
    vi.spyOn(sessionModule, 'validateSessionCreateOptions').mockResolvedValue({} as never);
    vi.spyOn(workspaceClient, 'canRequestMachineForCliToken').mockResolvedValue({ allowed: true });
    const upsertSpy = vi
      .spyOn(workspaceClient, 'upsertScheduleAlarmForCliToken')
      .mockResolvedValue({ synced: true });
    const deleteSpy = vi
      .spyOn(workspaceClient, 'deleteScheduleAlarmForCliToken')
      .mockResolvedValue({ deleted: true });

    h.context.auth = {
      ...h.context.auth,
      userId: 'member-alice',
      token: 'human-cli-token',
      machineId: 'laptop-1',
    };

    upsertSpy.mockRejectedValueOnce(new Error('backend upsert down'));
    await expect(
      executeScheduleCommand(h.context, {
        action: 'create',
        scheduleId: 'cloud-one',
        requestId: 'req-create-fail',
        draft: h.draft,
      })
    ).rejects.toThrow('backend upsert down');
    expect(await h.repository.read('cloud-one')).toBeNull();

    await executeScheduleCommand(h.context, {
      action: 'create',
      scheduleId: 'cloud-one',
      requestId: 'req-create-ok',
      draft: h.draft,
    });
    expect(upsertSpy).toHaveBeenLastCalledWith({
      cliToken: 'human-cli-token',
      workspaceId: 'workspace',
      lodyMachineId: 'machine',
      scheduleId: 'cloud-one',
      enabled: true,
      trigger: { kind: 'once', at: '2026-09-10T00:00:00.000Z' },
      activeFrom: expect.any(Number),
    });
    expect(await h.repository.read('cloud-one')).not.toBeNull();

    await executeScheduleCommand(h.context, {
      action: 'edit',
      scheduleId: 'cloud-one',
      requestId: 'req-edit-ok',
      draft: {
        ...h.draft,
        trigger: { kind: 'interval', everyMs: 600_000, anchorAt: '2026-09-10T00:00:00Z' },
      },
    });
    expect(upsertSpy).toHaveBeenLastCalledWith({
      cliToken: 'human-cli-token',
      workspaceId: 'workspace',
      lodyMachineId: 'machine',
      scheduleId: 'cloud-one',
      enabled: true,
      trigger: { kind: 'interval', everyMs: 600_000, anchorAt: '2026-09-10T00:00:00.000Z' },
      activeFrom: expect.any(Number),
    });

    await executeScheduleCommand(h.context, {
      action: 'pause',
      scheduleId: 'cloud-one',
      requestId: 'req-pause-ok',
    });
    expect(upsertSpy).toHaveBeenLastCalledWith({
      cliToken: 'human-cli-token',
      workspaceId: 'workspace',
      lodyMachineId: 'machine',
      scheduleId: 'cloud-one',
      enabled: false,
      trigger: { kind: 'interval', everyMs: 600_000, anchorAt: '2026-09-10T00:00:00.000Z' },
      activeFrom: expect.any(Number),
    });

    await executeScheduleCommand(h.context, {
      action: 'resume',
      scheduleId: 'cloud-one',
      requestId: 'req-resume-ok',
    });
    expect(upsertSpy).toHaveBeenLastCalledWith({
      cliToken: 'human-cli-token',
      workspaceId: 'workspace',
      lodyMachineId: 'machine',
      scheduleId: 'cloud-one',
      enabled: true,
      trigger: { kind: 'interval', everyMs: 600_000, anchorAt: '2026-09-10T00:00:00.000Z' },
      activeFrom: expect.any(Number),
    });

    deleteSpy.mockRejectedValueOnce(new Error('backend delete down'));
    await expect(
      executeScheduleCommand(h.context, {
        action: 'delete',
        scheduleId: 'cloud-one',
      })
    ).rejects.toThrow('backend delete down');
    expect((await h.repository.list()).some((row) => row.scheduleId === 'cloud-one')).toBe(true);

    await executeScheduleCommand(h.context, {
      action: 'delete',
      scheduleId: 'cloud-one',
    });
    expect(deleteSpy).toHaveBeenLastCalledWith({
      cliToken: 'human-cli-token',
      workspaceId: 'workspace',
      lodyMachineId: 'machine',
      scheduleId: 'cloud-one',
    });
    expect((await h.repository.list()).some((row) => row.scheduleId === 'cloud-one')).toBe(false);

    upsertSpy.mockClear();
    deleteSpy.mockClear();

    h.context.workspace.contentMode = 'e2ee';
    await h.repository.save({
      scheduleId: 'e2ee-one',
      draft: h.draft,
      actorId: 'member-alice',
      now: 1,
      activationId: 'e2ee-init',
      activityId: 'create-e2ee',
      create: true,
    });
    await executeScheduleCommand(h.context, {
      action: 'pause',
      scheduleId: 'e2ee-one',
      requestId: 'req-pause-e2ee',
    });
    await executeScheduleCommand(h.context, {
      action: 'delete',
      scheduleId: 'e2ee-one',
    });

    h.context.workspace.contentMode = 'plaintext';
    h.context.localOnly = true;
    h.context.auth = { ...h.context.auth, userId: 'owner', machineId: 'machine' };
    await executeScheduleCommand(h.context, {
      action: 'pause',
      scheduleId: 'schedule',
      requestId: 'req-pause-local-only',
    });

    h.context.localOnly = false;
    machineOwnerUserId = 'owner';
    await executeScheduleCommand(h.context, {
      action: 'resume',
      scheduleId: 'schedule',
      requestId: 'req-resume-private',
    });
    await executeScheduleCommand(h.context, {
      action: 'delete',
      scheduleId: 'schedule',
    });

    expect(upsertSpy).not.toHaveBeenCalled();
    expect(deleteSpy).not.toHaveBeenCalled();
  });

  it('rejects { synced: false } before :sr write, keeps { deleted: false } idempotent, cleans up old alarm on machine change, skips replay, and rolls back on :sr write failure', async () => {
    const h = await fixture();
    h.targetAvailable();
    h.context.localOnly = false;
    const machines: Record<string, { ownerUserId: string }> = {
      machine: { ownerUserId: 'svc_ws_workspace' },
      'machine-b': { ownerUserId: 'svc_ws_workspace' },
      'machine-private': { ownerUserId: 'member-alice' },
    };
    const originalGetDocMeta = h.context.manager.repo.getDocMeta.bind(h.context.manager.repo);
    h.context.manager.repo.getDocMeta = async (id: string) => {
      if (id.startsWith('machine-') && machines[id.slice('machine-'.length)]) {
        const key = id.slice('machine-'.length);
        return {
          meta: {
            id: key,
            ownerUserId: machines[key]!.ownerUserId,
            protocolCapabilities: { schedules: 4, managedCloudSchedules: 1 },
          },
        } as never;
      }
      if (id === 'agent-agent') {
        return {
          meta: {
            id: 'agent',
            machineId: 'machine',
            name: 'Synthetic',
            cliType: 'custom',
            agentType: 'synthetic',
          },
        } as never;
      }
      return originalGetDocMeta(id);
    };
    const agentConfigModule = await import('../agent-config-machine-flock');
    vi.spyOn(agentConfigModule, 'readMergedAgentConfigById').mockImplementation(
      async (_repo, _workspaceId, targetMachineId, configId) => ({
        config: {
          id: configId,
          machineId: targetMachineId,
          name: 'Synthetic',
          cliType: 'custom',
          agentType: 'synthetic',
        } as never,
        source: 'machine-flock',
      })
    );

    const sessionModule = await import('@/commands/session');
    vi.spyOn(sessionModule, 'validateSessionCreateOptions').mockResolvedValue({} as never);
    vi.spyOn(workspaceClient, 'canRequestMachineForCliToken').mockResolvedValue({ allowed: true });
    const upsertSpy = vi
      .spyOn(workspaceClient, 'upsertScheduleAlarmForCliToken')
      .mockResolvedValue({ synced: true });
    const deleteSpy = vi
      .spyOn(workspaceClient, 'deleteScheduleAlarmForCliToken')
      .mockResolvedValue({ deleted: true });

    h.context.auth = {
      ...h.context.auth,
      userId: 'member-alice',
      token: 'human-cli-token',
      machineId: 'laptop-1',
    };

    upsertSpy.mockResolvedValueOnce({ synced: false, reason: 'machine_asleep_reject' });
    await expect(
      executeScheduleCommand(h.context, {
        action: 'create',
        scheduleId: 'sync-false',
        requestId: 'req-sync-false',
        draft: h.draft,
      })
    ).rejects.toThrow('Failed to sync cloud schedule alarm');
    expect(await h.repository.read('sync-false')).toBeNull();

    await executeScheduleCommand(h.context, {
      action: 'create',
      scheduleId: 'move-sched',
      requestId: 'req-move-create',
      draft: h.draft,
    });
    upsertSpy.mockClear();
    deleteSpy.mockClear();

    await executeScheduleCommand(h.context, {
      action: 'edit',
      scheduleId: 'move-sched',
      requestId: 'req-move-a-to-b',
      draft: { ...h.draft, machineId: 'machine-b' },
    });
    expect(upsertSpy).toHaveBeenCalledTimes(1);
    expect(upsertSpy).toHaveBeenCalledWith(
      expect.objectContaining({ lodyMachineId: 'machine-b', scheduleId: 'move-sched' })
    );
    expect(deleteSpy).toHaveBeenCalledTimes(1);
    expect(deleteSpy).toHaveBeenCalledWith(
      expect.objectContaining({ lodyMachineId: 'machine', scheduleId: 'move-sched' })
    );

    upsertSpy.mockClear();
    deleteSpy.mockClear();
    await executeScheduleCommand(h.context, {
      action: 'edit',
      scheduleId: 'move-sched',
      requestId: 'req-move-a-to-b',
      draft: { ...h.draft, machineId: 'machine-b' },
    });
    expect(upsertSpy).not.toHaveBeenCalled();
    expect(deleteSpy).not.toHaveBeenCalled();

    upsertSpy.mockClear();
    deleteSpy.mockClear();
    await executeScheduleCommand(h.context, {
      action: 'pause',
      scheduleId: 'move-sched',
      requestId: 'req-pause-once',
    });
    expect(upsertSpy).toHaveBeenCalledTimes(1);
    await executeScheduleCommand(h.context, {
      action: 'pause',
      scheduleId: 'move-sched',
      requestId: 'req-pause-once',
    });
    expect(upsertSpy).toHaveBeenCalledTimes(1);

    upsertSpy.mockClear();
    deleteSpy.mockClear();
    await executeScheduleCommand(h.context, {
      action: 'edit',
      scheduleId: 'move-sched',
      requestId: 'req-move-b-to-private',
      draft: { ...h.draft, machineId: 'machine-private' },
    });
    expect(upsertSpy).not.toHaveBeenCalled();
    expect(deleteSpy).toHaveBeenCalledTimes(1);
    expect(deleteSpy).toHaveBeenCalledWith(
      expect.objectContaining({ lodyMachineId: 'machine-b', scheduleId: 'move-sched' })
    );

    await executeScheduleCommand(h.context, {
      action: 'create',
      scheduleId: 'rollback-sched',
      requestId: 'req-rb-create',
      draft: h.draft,
    });
    upsertSpy.mockClear();
    deleteSpy.mockClear();

    const originalOpenPersistedDoc = h.context.manager.repo.openPersistedDoc.bind(
      h.context.manager.repo
    );
    let openCount = 0;
    h.context.manager.repo.openPersistedDoc = async (docId: string) => {
      openCount += 1;
      if (docId === 'schedule-rollback-sched' && openCount >= 3) {
        throw new Error('loro write failure');
      }
      return originalOpenPersistedDoc(docId);
    };

    await expect(
      executeScheduleCommand(h.context, {
        action: 'edit',
        scheduleId: 'rollback-sched',
        requestId: 'req-rb-move',
        draft: { ...h.draft, machineId: 'machine-b' },
      })
    ).rejects.toThrow('loro write failure');
    expect(deleteSpy).toHaveBeenCalledWith(
      expect.objectContaining({ lodyMachineId: 'machine', scheduleId: 'rollback-sched' })
    );
    expect(deleteSpy).toHaveBeenCalledWith(
      expect.objectContaining({ lodyMachineId: 'machine-b', scheduleId: 'rollback-sched' })
    );
    expect(upsertSpy).toHaveBeenCalledWith(
      expect.objectContaining({ lodyMachineId: 'machine-b', scheduleId: 'rollback-sched' })
    );
    expect(upsertSpy).toHaveBeenCalledWith(
      expect.objectContaining({ lodyMachineId: 'machine', scheduleId: 'rollback-sched' })
    );

    openCount = 0;
    upsertSpy.mockClear();
    deleteSpy.mockClear();
    await expect(
      executeScheduleCommand(h.context, {
        action: 'pause',
        scheduleId: 'rollback-sched',
        requestId: 'req-rb-pause',
      })
    ).rejects.toThrow('loro write failure');
    expect(upsertSpy).toHaveBeenNthCalledWith(1, expect.objectContaining({ enabled: false }));
    expect(upsertSpy).toHaveBeenNthCalledWith(2, expect.objectContaining({ enabled: true }));

    h.context.manager.repo.openPersistedDoc = originalOpenPersistedDoc;
    upsertSpy.mockClear();
    deleteSpy.mockClear();
    deleteSpy.mockResolvedValueOnce({ deleted: false });
    await executeScheduleCommand(h.context, {
      action: 'delete',
      scheduleId: 'rollback-sched',
    });
    expect(deleteSpy).toHaveBeenCalledTimes(1);
    expect((await h.repository.list()).some((r) => r.scheduleId === 'rollback-sched')).toBe(false);
  });
});
