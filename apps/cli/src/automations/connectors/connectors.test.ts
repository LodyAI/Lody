import { describe, expect, it } from 'vitest';
import { LoroRepo } from 'loro-repo';
import {
  WORKSPACE_BOT_VERSION,
  derivePrimaryBotId,
  getSessionRoomId,
  getWorkspaceFlockDocId,
  isBotBackgroundContextSession,
  normalizeBotTriggersMap,
  normalizeBotWorkItemsMap,
  parseBotTriggerWakePrompt,
  readSessionPendingDecision,
  readWorkspaceBotTriggersFromFlock,
  readWorkspaceBotWorkItemsFromFlock,
  schedulePolicyTriggerId,
  SessionStatusFactory,
  writeWorkspaceBotToFlock,
  type BotId,
  type BotTriggerReceiptMeta,
  type MachineId,
  type NormalizedTriggerEvent,
  type SessionId,
  type SessionMeta,
  type WorkspaceId,
} from '@lody/shared';
import { SessionDocument, type LoroDocumentManager } from '@/lib/loro/doc';
import type { Logger } from '@/utils/logger';
import { composeTestSessionDoc } from '../../../tests/session-doc-fixture';
import { createDefaultConnectorRegistry, type ConnectorPluginRegistry } from './registry';
import { BotTriggerService } from './service';

function createTriggerHarness(options?: { registry?: ConnectorPluginRegistry }) {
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
        bot: { version: 1 },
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
    getMeta: () => ({
      scan: async () =>
        [...metaMap.values()].map((meta) => ({ key: ['e', getSessionRoomId(meta.id)] })),
    }),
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
      if (found) {
        metaMap.set(found.id, { ...found, ...patch });
      } else if (patch.id) {
        metaMap.set(patch.id, patch as SessionMeta);
      }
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

  const service = new BotTriggerService({
    workspaceId,
    machineId,
    userId: 'user-owner',
    manager,
    logger,
    location: { kind: 'memory' },
    nowMs: () => now,
    fetchImpl,
    registry: options?.registry,
    credentialProviders: [
      {
        authKind: 'github',
        resolve: async () => ({
          source: 'managed',
          token: 'ghs_test_token',
        }),
        invalidate: () => {},
      },
    ],
  });

  return {
    coordinatorId,
    machineId,
    workspaceId,
    metaMap,
    manager,
    service,
    responses,
    findTriggerContextSession(triggerId: string): SessionMeta | undefined {
      return [...metaMap.values()].find(
        (m) => isBotBackgroundContextSession(m) && m.bot?.contextKey === `trigger:${triggerId}`
      );
    },
    advanceBy(ms: number) {
      now += ms;
    },
    now: () => now,
  };
}

describe('BotTriggerService & pluggable connectors', () => {
  it('seeds initial watermark, routes GitHub trigger wakes to an isolated background context, records WorkItem, and posts a quiet 1-line receipt on settle', async () => {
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
            title: 'Crash when opening observability on Windows',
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

    const statusRes = await h.service.handleAction(h.coordinatorId, { kind: 'status' });
    expect(statusRes.ok).toBe(true);
    expect(statusRes.connectors?.plugins.github?.status).toBe('connected');
    expect(statusRes.connectors?.plugins.webhook?.status).toBe('builtin');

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
    const syncedTriggers = normalizeBotTriggersMap((await coordDoc.getDocState()).triggers);
    expect(syncedTriggers.trg_gh_bugs).toMatchObject({
      id: 'trg_gh_bugs',
      pluginId: 'github',
      title: 'GitHub Bug Monitor',
      enabled: true,
      policyMode: 'summarize_and_notify',
    });

    h.advanceBy(61_000);
    await h.service.runPass();
    expect(h.findTriggerContextSession('trg_gh_bugs')).toBeUndefined();

    h.advanceBy(11_000);
    await h.service.runPass();

    // Primary Bot chat queue remains completely clean; wake is routed to isolated trigger context.
    expect((await coordDoc.getDocState()).mq).toHaveLength(0);
    const contextMeta = h.findTriggerContextSession('trg_gh_bugs');
    expect(contextMeta).toBeDefined();
    expect(contextMeta?.bot?.contextKind).toBe('trigger');

    const contextDoc = await h.manager.getOrCreateSessionDoc(contextMeta!.id);
    const mq = (await contextDoc.getDocState()).mq;
    expect(mq).toHaveLength(1);
    const wakeItem = mq[0]!;
    const header = parseBotTriggerWakePrompt(wakeItem.acpSessionConfig.prompt);
    expect(header).toMatchObject({
      triggerId: 'trg_gh_bugs',
      pluginId: 'github',
      title: 'GitHub Bug Monitor',
      policyMode: 'summarize_and_notify',
      eventCount: 1,
      events: [
        {
          eventKind: 'issue.opened',
          title: '[Issue #42] Crash when opening observability on Windows',
          label: 'LodyAI/Lody#42',
        },
      ],
    });

    // Trigger WorkItem is created in `working` stage linked to the background context session.
    const workingItems = Object.values(
      normalizeBotWorkItemsMap((await coordDoc.getDocState()).workItems)
    );
    expect(workingItems).toHaveLength(1);
    expect(workingItems[0]).toMatchObject({
      origin: 'trigger',
      triggerId: 'trg_gh_bugs',
      pluginId: 'github',
      contextSessionId: contextMeta!.id,
      stage: 'working',
    });

    await expect(
      h.service.assertDelegationAllowed({
        sessionId: contextMeta!.id,
        sourceTurnId: wakeItem.userTurnId,
        requestedCount: 1,
      })
    ).rejects.toThrow(/Notify-Only/i);

    // Simulate background assistant finishing with a routine summary (no decision card).
    const assistantTurnId = `assistant:${wakeItem.userTurnId}`;
    await contextDoc.sessionData.commands.appendTurn({
      id: assistantTurnId,
      role: 'assistant',
      userTurnId: wakeItem.userTurnId,
      timestamp: new Date(h.now()).toISOString(),
      finished: true,
      items: [
        {
          type: 'bot_message',
          id: 'bubble-bg-1',
          body: 'Issue #42 已归档分析：Windows 观测面板空指针，建议下周排期修复。',
          createdAt: h.now(),
        },
      ],
    } as never);

    const settled = await h.service.handleTurnOutcome({
      sessionId: contextMeta!.id,
      turnId: wakeItem.userTurnId,
      assistantTurnId,
      originTurnIds: [wakeItem.userTurnId],
      outcomeKind: 'succeeded',
    });
    expect(settled).toBe(true);

    // WorkItem transitions to done; primary chat receives a quiet 1-line receipt without pendingDecisionAt.
    const settledItems = Object.values(
      normalizeBotWorkItemsMap((await coordDoc.getDocState()).workItems)
    );
    expect(settledItems[0]?.stage).toBe('done');
    expect(readSessionPendingDecision(h.metaMap.get(h.coordinatorId))).toBeNull();

    const primaryHistory = await coordDoc.sessionData.history.readAll();
    const receiptTurn = primaryHistory.find((e) =>
      e.items?.some((item) => item.type === 'system_notice' && item.name === 'bot_trigger_receipt')
    );
    expect(receiptTurn).toBeDefined();
    const receiptMeta = (receiptTurn?.items?.[0] as { meta?: BotTriggerReceiptMeta })?.meta;
    expect(receiptMeta).toMatchObject({
      triggerId: 'trg_gh_bugs',
      pluginId: 'github',
      outcome: 'completed',
      contextSessionId: contextMeta!.id,
      eventCount: 1,
    });
    expect(receiptMeta?.summary).toContain('Issue #42');

    // ETag 304 avoids re-enqueueing.
    h.advanceBy(65_000);
    await h.service.runPass();
    h.advanceBy(15_000);
    await h.service.runPass();
    expect(etagCalls).toBeGreaterThan(0);
    expect((await contextDoc.getDocState()).mq).toHaveLength(1);

    h.service.dispose();
  });

  it('supports Webhook push ingestion with eventFilter/dedup and escalates Needs You decision cards to the primary Bot chat', async () => {
    let pushEmit:
      | ((
          events: readonly NormalizedTriggerEvent[],
          opts?: { immediateFlush?: boolean }
        ) => Promise<number>)
      | undefined;
    let pushDisposed = false;

    const registry = createDefaultConnectorRegistry();
    // Prove custom live push plugin extensibility by wrapping webhook with a startPush hook.
    const baseWebhook = registry.get('webhook')!;
    registry.register({
      ...baseWebhook,
      startPush: ({ emit }) => {
        pushEmit = emit;
        return {
          dispose() {
            pushDisposed = true;
          },
        };
      },
    });

    const h = createTriggerHarness({ registry });
    h.service.start();

    const upsertRes = await h.service.handleAction(h.coordinatorId, {
      kind: 'upsert',
      payload: {
        triggerId: 'trg_sentry_wh',
        title: 'Sentry Alerts',
        enabled: true,
        config: {
          pluginId: 'webhook',
          sourceLabel: 'Sentry',
          eventFilter: ['alert.*'],
        },
        instruction: 'Escalate P0 production alerts with a decision card.',
        policy: { mode: 'summarize_and_notify', maxChildrenPerRun: 2 },
      },
    });
    expect(upsertRes.ok).toBe(true);
    expect(pushEmit).toBeDefined();

    // Push 3 events: 1 ignored by filter, 1 accepted, 1 duplicate of accepted.
    const accepted = await pushEmit!(
      [
        {
          dedupKey: 'sentry:ignored-1',
          eventKind: 'deploy.started',
          occurredAt: h.now(),
          title: 'Deploy started',
        },
        {
          dedupKey: 'sentry:p0-1',
          eventKind: 'alert.p0',
          occurredAt: h.now() + 100,
          actor: 'sentry',
          title: 'Payment API 500 spike (12%)',
          url: 'https://sentry.io/issues/901',
        },
        {
          dedupKey: 'sentry:p0-1',
          eventKind: 'alert.p0',
          occurredAt: h.now() + 200,
          title: 'Duplicate delivery',
        },
      ],
      { immediateFlush: true }
    );
    expect(accepted).toBe(1);

    const contextMeta = h.findTriggerContextSession('trg_sentry_wh');
    expect(contextMeta).toBeDefined();
    const contextDoc = await h.manager.getOrCreateSessionDoc(contextMeta!.id);
    const wakeItem = (await contextDoc.getDocState()).mq[0]!;
    const assistantTurnId = `assistant:${wakeItem.userTurnId}`;

    // Background context emits a decision card requiring human confirmation.
    await contextDoc.sessionData.commands.appendTurn({
      id: assistantTurnId,
      role: 'assistant',
      userTurnId: wakeItem.userTurnId,
      timestamp: new Date(h.now()).toISOString(),
      finished: true,
      items: [
        {
          type: 'bot_message',
          id: 'bubble-decision-1',
          body: 'Payment API 500 错误率升至 12%，建议立即回滚上一个版本。',
          card: {
            kind: 'decision',
            title: '是否派发回滚任务？',
            summary: 'Sentry P0: Payment API 500 spike (12%)',
            actions: [
              {
                id: 'rollback_now',
                label: '立即回滚',
                tone: 'primary',
                intent: {
                  kind: 'bot_prompt',
                  prompt: '请派发工程师立即回滚 Payment API',
                  mode: 'send',
                },
              },
            ],
          },
          createdAt: h.now(),
        },
      ],
    } as never);

    await h.service.handleTurnOutcome({
      sessionId: contextMeta!.id,
      turnId: wakeItem.userTurnId,
      assistantTurnId,
      outcomeKind: 'succeeded',
    });

    // Primary chat gets pendingDecisionAt stamped + receipt with inline decision card + WorkItem blocked.
    expect(readSessionPendingDecision(h.metaMap.get(h.coordinatorId))).toMatchObject({
      title: '是否派发回滚任务？',
    });
    const coordDoc = await h.manager.getOrCreateSessionDoc(h.coordinatorId);
    const items = Object.values(normalizeBotWorkItemsMap((await coordDoc.getDocState()).workItems));
    expect(items[0]).toMatchObject({
      origin: 'trigger',
      pluginId: 'webhook',
      stage: 'blocked',
      pendingAction: '是否派发回滚任务？',
    });

    const primaryHistory = await coordDoc.sessionData.history.readAll();
    const receiptMeta = (primaryHistory.at(-1)?.items?.[0] as { meta?: BotTriggerReceiptMeta })
      ?.meta;
    expect(receiptMeta).toMatchObject({
      outcome: 'needs_decision',
      pluginId: 'webhook',
      card: { title: '是否派发回滚任务？' },
    });

    h.service.dispose();
    expect(pushDisposed).toBe(true);
  });

  it('enforces auto_delegate role allowlist & maxChildrenPerRun budget and defaults Bot schedules to Notify Only', async () => {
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

    const contextMeta = h.findTriggerContextSession('trg_auto')!;
    const contextDoc = await h.manager.getOrCreateSessionDoc(contextMeta.id);
    const wakeTurnId = (await contextDoc.getDocState()).mq[0]!.userTurnId;

    await expect(
      h.service.assertDelegationAllowed({
        sessionId: contextMeta.id,
        sourceTurnId: wakeTurnId,
        requestedCount: 1,
      })
    ).rejects.toThrow(/Role/i);

    await expect(
      h.service.assertDelegationAllowed({
        sessionId: contextMeta.id,
        sourceTurnId: wakeTurnId,
        requestedCount: 1,
        requestedRoleIds: ['role-unauthorized'],
      })
    ).rejects.toThrow(/Role/i);

    await expect(
      h.service.assertDelegationAllowed({
        sessionId: contextMeta.id,
        sourceTurnId: wakeTurnId,
        requestedCount: 2,
        requestedRoleIds: ['role-triage', 'role-triage'],
      })
    ).resolves.toBeUndefined();

    await expect(
      h.service.assertDelegationAllowed({
        sessionId: contextMeta.id,
        sourceTurnId: wakeTurnId,
        requestedCount: 1,
        requestedRoleIds: ['role-triage'],
      })
    ).rejects.toThrow(/TRIGGER_BUDGET_EXCEEDED/i);

    const coordDoc = await h.manager.getOrCreateSessionDoc(h.coordinatorId);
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

  it('binds triggers & WorkItems to botId in Workspace Flock and routes receipts to the new activeSessionId after conversation reset', async () => {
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
          bot: { version: 1, botId },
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
        if (found) {
          metaMap.set(found.id, { ...found, ...patch });
        } else if (patch.id) {
          metaMap.set(patch.id, patch as SessionMeta);
        }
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
            title: 'Post-reset issue should route receipt to the new Bot session',
            created_at: '2026-12-10T02:01:00.000Z',
            updated_at: '2026-12-10T02:01:00.000Z',
            html_url: 'https://github.com/LodyAI/Lody/issues/77',
            user: { login: 'alice', type: 'User' },
            labels: [],
          },
        ]),
        { status: 200 }
      );

    const service = new BotTriggerService({
      workspaceId,
      machineId,
      userId: 'user-owner',
      manager,
      logger,
      location: { kind: 'memory' },
      nowMs: () => now,
      fetchImpl,
      credentialProviders: [
        {
          authKind: 'github',
          resolve: async () => ({ source: 'managed', token: 'ghs_test_token' }),
          invalidate: () => {},
        },
      ],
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

    expect(readWorkspaceBotTriggersFromFlock(flockHandle.flock, botId)).toMatchObject({
      trg_bot_survives_reset: { id: 'trg_bot_survives_reset', title: 'Bot Issue Watch' },
    });

    // Simulate Bot "New chat" reset: archive old session, register new activeSessionId.
    metaMap.set(oldSessionId, { ...metaMap.get(oldSessionId)!, isArchived: true });
    metaMap.set(newSessionId, {
      id: newSessionId,
      machineId,
      userId: 'user-owner',
      bot: { version: 1, botId },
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

    expect(service.listForSession(newSessionId, botId).map((t) => t.id)).toEqual([
      'trg_bot_survives_reset',
    ]);

    now += 61_000;
    await service.runPass();
    now += 11_000;
    await service.runPass();

    // Wake runs in background trigger context, Flock WorkItem is stored under botId, old/new main queues stay clean.
    const contextMeta = [...metaMap.values()].find(
      (m) =>
        isBotBackgroundContextSession(m) && m.bot?.contextKey === 'trigger:trg_bot_survives_reset'
    )!;
    expect(contextMeta).toBeDefined();
    expect(contextMeta.bot?.botId).toBe(botId);

    const oldDoc = await manager.getOrCreateSessionDoc(oldSessionId);
    const newDoc = await manager.getOrCreateSessionDoc(newSessionId);
    const contextDoc = await manager.getOrCreateSessionDoc(contextMeta.id);
    expect((await oldDoc.getDocState()).mq).toHaveLength(0);
    expect((await newDoc.getDocState()).mq).toHaveLength(0);
    expect((await contextDoc.getDocState()).mq).toHaveLength(1);

    const flockItems = Object.values(readWorkspaceBotWorkItemsFromFlock(flockHandle.flock, botId));
    expect(flockItems).toHaveLength(1);
    expect(flockItems[0]).toMatchObject({
      origin: 'trigger',
      triggerId: 'trg_bot_survives_reset',
      stage: 'working',
      contextSessionId: contextMeta.id,
    });

    // Settle the background turn -> receipt lands in the NEW activeSessionId!
    const wakeTurnId = (await contextDoc.getDocState()).mq[0]!.userTurnId;
    await contextDoc.sessionData.commands.appendTurn({
      id: `assistant:${wakeTurnId}`,
      role: 'assistant',
      userTurnId: wakeTurnId,
      timestamp: new Date(now).toISOString(),
      finished: true,
      items: [
        { type: 'bot_message', id: 'b-reset', body: 'Issue #77 已记录并总结。', createdAt: now },
      ],
    } as never);
    await service.handleTurnOutcome({
      sessionId: contextMeta.id,
      turnId: wakeTurnId,
      assistantTurnId: `assistant:${wakeTurnId}`,
      outcomeKind: 'succeeded',
    });

    const newHistory = await newDoc.sessionData.history.readAll();
    expect(
      newHistory.some((entry) =>
        entry.items?.some(
          (item) => item.type === 'system_notice' && item.name === 'bot_trigger_receipt'
        )
      )
    ).toBe(true);
    expect(
      Object.values(readWorkspaceBotWorkItemsFromFlock(flockHandle.flock, botId))[0]?.stage
    ).toBe('done');

    const deleteRes = await service.handleAction(newSessionId, {
      kind: 'delete',
      triggerId: 'trg_bot_survives_reset',
    });
    expect(deleteRes.ok).toBe(true);
    expect(readWorkspaceBotTriggersFromFlock(flockHandle.flock, botId)).toEqual({});

    service.dispose();
  });
});
