import { describe, expect, it } from 'vitest';
import { LoroRepo } from 'loro-repo';
import {
  WORKSPACE_BOT_VERSION,
  derivePrimaryBotId,
  getSessionRoomId,
  getWorkspaceFlockDocId,
  normalizeCoordinatorTriggersMap,
  parseCoordinatorTriggerWakePrompt,
  readWorkspaceBotTriggersFromFlock,
  schedulePolicyTriggerId,
  SessionStatusFactory,
  writeWorkspaceBotToFlock,
  type BotId,
  type MachineId,
  type SessionId,
  type SessionMeta,
  type WorkspaceId,
} from '@lody/shared';
import { SessionDocument, type LoroDocumentManager } from '@/lib/loro/doc';
import type { Logger } from '@/utils/logger';
import { composeTestSessionDoc } from '../../../tests/session-doc-fixture';
import { CoordinatorTriggerService } from './service';

function createTriggerHarness() {
  const coordinatorId = 'coord-1' as SessionId;
  const machineId = 'machine-1' as MachineId;
  const workspaceId = 'workspace-1' as WorkspaceId;
  let now = Date.parse('2026-11-26T02:00:00.000Z');

  const noop = () => {};
  const logger: Logger = {
    debug: noop,
    trace: noop,
    info: noop,
    warn: noop,
    error: noop,
    success: noop,
    setLevel: noop,
    setDebug: noop,
    child: () => logger,
    close: async () => {},
  };

  const metaMap = new Map<SessionId, SessionMeta>([
    [
      coordinatorId,
      {
        id: coordinatorId,
        machineId,
        userId: 'user-owner',
        coordinator: { version: 1 },
        cliType: 'builtin',
        agentType: 'claude',
        project: {
          kind: 'github',
          repoFullName: 'LodyAI/Lody',
          branch: 'main',
        },
        status: SessionStatusFactory.idle(),
        isArchived: false,
      } as SessionMeta,
    ],
  ]);

  const docs = new Map<SessionId, SessionDocument>();
  const repo = {
    listDoc: async () =>
      [...metaMap.values()].map((meta) => ({
        docId: getSessionRoomId(meta.id),
        meta,
      })),
    getDocMeta: async (room: string) => {
      const found = [...metaMap.values()].find((meta) => getSessionRoomId(meta.id) === room);
      return found ? { meta: found } : undefined;
    },
    upsertDocMeta: async (room: string, patch: Partial<SessionMeta>) => {
      const found = [...metaMap.values()].find((meta) => getSessionRoomId(meta.id) === room);
      if (found) metaMap.set(found.id, { ...found, ...patch });
    },
    flush: async () => {},
  };

  const manager = {
    repo,
    isEncryptedWorkspace: () => false,
    signMachineInput: async () => undefined,
    getOrCreateSessionDoc: async (id: SessionId) => {
      let doc = docs.get(id);
      if (!doc) {
        doc = new SessionDocument(repo as never, id, async () => {}, logger);
        composeTestSessionDoc(doc);
        docs.set(id, doc);
      }
      return doc;
    },
  } as unknown as LoroDocumentManager;

  const responses = new Map<string, (req: Request) => Response>();
  const fetchImpl: typeof fetch = async (input, init) => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    const url = new URL(req.url);
    const handler = responses.get(url.pathname);
    if (!handler) {
      return new Response(JSON.stringify([]), { status: 200 });
    }
    return handler(req);
  };

  const service = new CoordinatorTriggerService({
    workspaceId,
    machineId,
    userId: 'user-owner',
    manager,
    logger,
    location: { kind: 'memory' },
    nowMs: () => now,
    fetchImpl,
    resolveGitHubCredential: async () => ({
      source: 'managed',
      token: 'ghs_test_token',
      expiresAt: now + 3_600_000,
    }),
    invalidateGitHubCredential: () => {},
  });

  return {
    coordinatorId,
    machineId,
    workspaceId,
    manager,
    service,
    responses,
    advanceBy(ms: number) {
      now += ms;
    },
    now: () => now,
  };
}

describe('CoordinatorTriggerService & GitHub connector', () => {
  it('seeds initial watermark without backlog flood, filters bots/labels, handles 304 ETag, and wakes coordinator', async () => {
    const h = createTriggerHarness();
    let etagCalls = 0;

    h.responses.set('/repos/LodyAI/Lody/issues', (req) => {
      if (req.headers.get('If-None-Match') === '"etag-v2"') {
        etagCalls += 1;
        return new Response(null, { status: 304 });
      }
      return new Response(
        JSON.stringify([
          {
            number: 10,
            title: 'Historical issue before trigger enabled',
            created_at: '2026-11-26T01:00:00.000Z',
            updated_at: '2026-11-26T01:00:00.000Z',
            html_url: 'https://github.com/LodyAI/Lody/issues/10',
            user: { login: 'older-user', type: 'User' },
            labels: [{ name: 'bug' }],
          },
          {
            number: 42,
            title: 'Crash when opening coordinator observability on Windows',
            body: 'Steps to reproduce: click header button.',
            created_at: '2026-11-26T02:01:10.000Z',
            updated_at: '2026-11-26T02:01:10.000Z',
            html_url: 'https://github.com/LodyAI/Lody/issues/42',
            user: { login: 'alice', type: 'User' },
            labels: [{ name: 'bug' }],
          },
          {
            number: 43,
            title: 'Automated dependency bump issue',
            created_at: '2026-11-26T02:01:12.000Z',
            updated_at: '2026-11-26T02:01:12.000Z',
            html_url: 'https://github.com/LodyAI/Lody/issues/43',
            user: { login: 'dependabot[bot]', type: 'Bot' },
            labels: [{ name: 'bug' }],
          },
          {
            number: 44,
            title: 'Feature idea without bug label',
            created_at: '2026-11-26T02:01:15.000Z',
            updated_at: '2026-11-26T02:01:15.000Z',
            html_url: 'https://github.com/LodyAI/Lody/issues/44',
            user: { login: 'bob', type: 'User' },
            labels: [{ name: 'enhancement' }],
          },
        ]),
        { status: 200, headers: { ETag: '"etag-v2"' } }
      );
    });

    const upsertRes = await h.service.handleAction(h.coordinatorId, {
      kind: 'upsert',
      payload: {
        triggerId: 'trg_gh_bugs',
        title: 'GitHub Bug Monitor',
        enabled: true,
        config: {
          pluginId: 'github',
          repoFullName: 'LodyAI/Lody',
          events: ['issue.opened'],
          labels: ['bug'],
          excludeBots: true,
          pollIntervalSec: 60,
        },
        instruction: 'Summarize new bug issues for me.',
        policy: { mode: 'summarize_and_notify', maxChildrenPerRun: 2 },
      },
    });
    expect(upsertRes.ok).toBe(true);

    const coordDoc = await h.manager.getOrCreateSessionDoc(h.coordinatorId);
    const syncedTriggers = normalizeCoordinatorTriggersMap((await coordDoc.getDocState()).triggers);
    expect(syncedTriggers.trg_gh_bugs).toMatchObject({
      id: 'trg_gh_bugs',
      pluginId: 'github',
      title: 'GitHub Bug Monitor',
      enabled: true,
      policyMode: 'summarize_and_notify',
    });

    h.advanceBy(61_000);
    await h.service.runPass();
    expect((await coordDoc.getDocState()).mq).toHaveLength(0);

    h.advanceBy(11_000);
    await h.service.runPass();

    const mq = (await coordDoc.getDocState()).mq;
    expect(mq).toHaveLength(1);
    const wakeItem = mq[0]!;
    const header = parseCoordinatorTriggerWakePrompt(wakeItem.acpSessionConfig.prompt);
    expect(header).toMatchObject({
      triggerId: 'trg_gh_bugs',
      pluginId: 'github',
      title: 'GitHub Bug Monitor',
      policyMode: 'summarize_and_notify',
      eventCount: 1,
      events: [
        {
          eventKind: 'issue.opened',
          title: '[Issue #42] Crash when opening coordinator observability on Windows',
          label: 'LodyAI/Lody#42',
        },
      ],
    });

    await expect(
      h.service.assertDelegationAllowed({
        sessionId: h.coordinatorId,
        sourceTurnId: wakeItem.userTurnId,
        requestedCount: 1,
      })
    ).rejects.toThrow(/Notify-Only/i);

    h.advanceBy(65_000);
    await h.service.runPass();
    h.advanceBy(15_000);
    await h.service.runPass();
    expect(etagCalls).toBeGreaterThan(0);
    expect((await coordDoc.getDocState()).mq).toHaveLength(1);

    h.service.dispose();
  });

  it('enforces auto_delegate role allowlist & maxChildrenPerRun budget and defaults coordinator schedules to Notify Only', async () => {
    const h = createTriggerHarness();
    h.responses.set('/repos/LodyAI/Lody/issues', () => {
      return new Response(
        JSON.stringify([
          {
            number: 99,
            title: 'Auto-triaged production regression',
            created_at: '2026-11-26T02:02:00.000Z',
            updated_at: '2026-11-26T02:02:00.000Z',
            html_url: 'https://github.com/LodyAI/Lody/issues/99',
            user: { login: 'carol', type: 'User' },
            labels: [],
          },
        ]),
        { status: 200 }
      );
    });

    await h.service.handleAction(h.coordinatorId, {
      kind: 'upsert',
      payload: {
        triggerId: 'trg_auto',
        title: 'Auto Triage Trigger',
        enabled: true,
        config: {
          pluginId: 'github',
          repoFullName: 'LodyAI/Lody',
          events: ['issue.opened'],
          excludeBots: true,
          pollIntervalSec: 60,
        },
        instruction: 'Investigate new regressions.',
        policy: {
          mode: 'auto_delegate',
          allowedRoleIds: ['role-triage'],
          maxChildrenPerRun: 2,
        },
      },
    });

    h.advanceBy(61_000);
    await h.service.runPass();
    h.advanceBy(11_000);
    await h.service.runPass();

    const coordDoc = await h.manager.getOrCreateSessionDoc(h.coordinatorId);
    const wakeTurnId = (await coordDoc.getDocState()).mq[0]!.userTurnId;

    await expect(
      h.service.assertDelegationAllowed({
        sessionId: h.coordinatorId,
        sourceTurnId: wakeTurnId,
        requestedCount: 1,
      })
    ).rejects.toThrow(/Role/i);

    await expect(
      h.service.assertDelegationAllowed({
        sessionId: h.coordinatorId,
        sourceTurnId: wakeTurnId,
        requestedCount: 1,
        requestedRoleIds: ['role-unauthorized'],
      })
    ).rejects.toThrow(/Role/i);

    await expect(
      h.service.assertDelegationAllowed({
        sessionId: h.coordinatorId,
        sourceTurnId: wakeTurnId,
        requestedCount: 2,
        requestedRoleIds: ['role-triage', 'role-triage'],
      })
    ).resolves.toBeUndefined();

    await expect(
      h.service.assertDelegationAllowed({
        sessionId: h.coordinatorId,
        sourceTurnId: wakeTurnId,
        requestedCount: 1,
        requestedRoleIds: ['role-triage'],
      })
    ).rejects.toThrow(/TRIGGER_BUDGET_EXCEEDED/i);

    await coordDoc.sessionData.commands.appendTurn({
      id: 'sched-turn-1',
      role: 'user',
      userId: 'user-owner',
      timestamp: new Date(h.now()).toISOString(),
      status: 'handled',
      finished: true,
      items: [{ type: 'text', text: 'Daily check-in' }],
      inputConfig: {
        prompt: 'Daily check-in',
      },
      scheduleRun: {
        scheduleId: 'sched-daily',
        turnId: 'sched-turn-1',
        title: 'Daily Check-in',
      },
    } as never);

    await expect(
      h.service.assertDelegationAllowed({
        sessionId: h.coordinatorId,
        sourceTurnId: 'sched-turn-1',
        requestedCount: 1,
      })
    ).rejects.toThrow(/Notify-Only/i);

    await h.service.handleAction(h.coordinatorId, {
      kind: 'set_policy',
      triggerId: schedulePolicyTriggerId('sched-daily'),
      scheduleId: 'sched-daily',
      title: 'Daily Check-in',
      policy: { mode: 'auto_delegate', maxChildrenPerRun: 2 },
    });

    await coordDoc.sessionData.commands.appendTurn({
      id: 'sched-turn-2',
      role: 'user',
      userId: 'user-owner',
      timestamp: new Date(h.now()).toISOString(),
      status: 'handled',
      finished: true,
      items: [{ type: 'text', text: 'Daily check-in 2' }],
      inputConfig: {
        prompt: 'Daily check-in 2',
      },
      scheduleRun: {
        scheduleId: 'sched-daily',
        turnId: 'sched-turn-2',
        title: 'Daily Check-in',
      },
    } as never);

    await expect(
      h.service.assertDelegationAllowed({
        sessionId: h.coordinatorId,
        sourceTurnId: 'sched-turn-2',
        requestedCount: 1,
      })
    ).resolves.toBeUndefined();

    h.service.dispose();
  });

  it('binds triggers to botId in Workspace Flock and routes wakes to the Bot activeSessionId after conversation reset', async () => {
    const workspaceId = 'workspace-bot-reset' as WorkspaceId;
    const machineId = 'machine-1' as MachineId;
    const botId: BotId = derivePrimaryBotId(workspaceId, 'user-owner');
    const oldSessionId = 'bot-sess-old' as SessionId;
    const newSessionId = 'bot-sess-new' as SessionId;
    let now = Date.parse('2026-12-10T02:00:00.000Z');

    const noop = () => {};
    const logger: Logger = {
      debug: noop,
      trace: noop,
      info: noop,
      warn: noop,
      error: noop,
      success: noop,
      setLevel: noop,
      setDebug: noop,
      child: () => logger,
      close: async () => {},
    };

    const loroRepo = await LoroRepo.create({});
    const flockHandle = await loroRepo.openFlockDoc(getWorkspaceFlockDocId(workspaceId));
    writeWorkspaceBotToFlock(flockHandle.flock, {
      v: WORKSPACE_BOT_VERSION,
      id: botId,
      kind: 'primary',
      ownerUserId: 'user-owner',
      visibility: 'workspace',
      name: 'Chief',
      machineId,
      activeSessionId: oldSessionId,
      createdAt: now,
      updatedAt: now,
      revision: 1,
    });

    const metaMap = new Map<SessionId, SessionMeta>([
      [
        oldSessionId,
        {
          id: oldSessionId,
          machineId,
          userId: 'user-owner',
          coordinator: { version: 1, botId },
          cliType: 'builtin',
          agentType: 'claude',
          status: SessionStatusFactory.idle(),
          isArchived: false,
        } as SessionMeta,
      ],
    ]);

    const docs = new Map<SessionId, SessionDocument>();
    const repo = {
      openFlockDoc: (docId: string) => loroRepo.openFlockDoc(docId),
      listDoc: async () =>
        [...metaMap.values()].map((meta) => ({ docId: getSessionRoomId(meta.id), meta })),
      getDocMeta: async (room: string) => {
        const found = [...metaMap.values()].find((meta) => getSessionRoomId(meta.id) === room);
        return found ? { meta: found } : undefined;
      },
      upsertDocMeta: async (room: string, patch: Partial<SessionMeta>) => {
        const found = [...metaMap.values()].find((meta) => getSessionRoomId(meta.id) === room);
        if (found) metaMap.set(found.id, { ...found, ...patch });
      },
      flush: async () => {},
    };

    const manager = {
      repo,
      isEncryptedWorkspace: () => false,
      signMachineInput: async () => undefined,
      getOrCreateSessionDoc: async (id: SessionId) => {
        let doc = docs.get(id);
        if (!doc) {
          doc = new SessionDocument(repo as never, id, async () => {}, logger);
          composeTestSessionDoc(doc);
          docs.set(id, doc);
        }
        return doc;
      },
    } as unknown as LoroDocumentManager;

    const fetchImpl: typeof fetch = async () =>
      new Response(
        JSON.stringify([
          {
            number: 77,
            title: 'Post-reset issue should wake the new Bot session',
            created_at: '2026-12-10T02:01:00.000Z',
            updated_at: '2026-12-10T02:01:00.000Z',
            html_url: 'https://github.com/LodyAI/Lody/issues/77',
            user: { login: 'alice', type: 'User' },
            labels: [],
          },
        ]),
        { status: 200 }
      );

    const service = new CoordinatorTriggerService({
      workspaceId,
      machineId,
      userId: 'user-owner',
      manager,
      logger,
      location: { kind: 'memory' },
      nowMs: () => now,
      fetchImpl,
      resolveGitHubCredential: async () => ({
        source: 'managed',
        token: 'ghs_test_token',
        expiresAt: now + 3_600_000,
      }),
      invalidateGitHubCredential: async () => {},
    });

    const upsertRes = await service.handleAction(oldSessionId, {
      kind: 'upsert',
      payload: {
        triggerId: 'trg_bot_survives_reset',
        title: 'Bot Issue Watch',
        enabled: true,
        config: {
          pluginId: 'github',
          repoFullName: 'LodyAI/Lody',
          events: ['issue.opened'],
          excludeBots: true,
          pollIntervalSec: 60,
        },
        instruction: 'Triage new issues.',
        policy: { mode: 'summarize_and_notify', maxChildrenPerRun: 2 },
      },
    });
    expect(upsertRes.ok).toBe(true);

    // Projected under `['botTrigger', botId, triggerId]` in Workspace Flock.
    expect(readWorkspaceBotTriggersFromFlock(flockHandle.flock, botId)).toMatchObject({
      trg_bot_survives_reset: { id: 'trg_bot_survives_reset', title: 'Bot Issue Watch' },
    });

    // Simulate Bot "New chat" reset: archive old session, register new activeSessionId.
    metaMap.set(oldSessionId, { ...metaMap.get(oldSessionId)!, isArchived: true });
    metaMap.set(newSessionId, {
      id: newSessionId,
      machineId,
      userId: 'user-owner',
      coordinator: { version: 1, botId },
      cliType: 'builtin',
      agentType: 'claude',
      status: SessionStatusFactory.idle(),
      isArchived: false,
    } as SessionMeta);
    writeWorkspaceBotToFlock(flockHandle.flock, {
      v: WORKSPACE_BOT_VERSION,
      id: botId,
      kind: 'primary',
      ownerUserId: 'user-owner',
      visibility: 'workspace',
      name: 'Chief',
      machineId,
      activeSessionId: newSessionId,
      createdAt: now,
      updatedAt: now + 1000,
      revision: 2,
    });

    // Listing & mutating from the new session still finds the Bot's trigger.
    expect(service.listForSession(newSessionId, botId).map((t) => t.id)).toEqual([
      'trg_bot_survives_reset',
    ]);

    now += 61_000;
    await service.runPass();
    now += 11_000;
    await service.runPass();

    const oldDoc = await manager.getOrCreateSessionDoc(oldSessionId);
    const newDoc = await manager.getOrCreateSessionDoc(newSessionId);
    expect((await oldDoc.getDocState()).mq).toHaveLength(0);
    expect((await newDoc.getDocState()).mq).toHaveLength(1);
    const wakeHeader = parseCoordinatorTriggerWakePrompt(
      (await newDoc.getDocState()).mq[0]!.acpSessionConfig.prompt
    );
    expect(wakeHeader?.triggerId).toBe('trg_bot_survives_reset');

    // Deleting from the new session removes the Flock projection cleanly.
    const deleteRes = await service.handleAction(newSessionId, {
      kind: 'delete',
      triggerId: 'trg_bot_survives_reset',
    });
    expect(deleteRes.ok).toBe(true);
    expect(readWorkspaceBotTriggersFromFlock(flockHandle.flock, botId)).toEqual({});

    service.dispose();
  });
});
