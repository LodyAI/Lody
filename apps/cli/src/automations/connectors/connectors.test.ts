import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createBotTriggersOwnerProofSigner,
  createRpcSecretRecipient,
  encryptRpcSecret,
  LoroStreamsMachineRpcClient,
  LoroStreamsMachineRpcServer,
  verifyBotTriggersOwnerProof,
  type BotTriggersOwnerProofSigner,
  type LoroJsonLiveBatchHandler,
  type LoroJsonStreamBatch,
  type LoroStreamsJsonStreamClient,
} from '@lody/loro-streams-rpc';
import {
  formatConnectorTriggerSummary,
  getWorkspaceFlockDocId,
  isBotBackgroundContextSession,
  parseBotTriggerWakePrompt,
  readBotWorkItemsFromBotFlock,
  readSessionPendingDecision,
  readWorkspaceBotFromFlock,
  resolveGitHubTriggerRepos,
  schedulePolicyTriggerId,
  writeBotWorkItemToBotFlock,
  writeWorkspaceBotToFlock,
  type BotTriggerReceiptMeta,
  type MachineId,
  type SessionId,
  type WorkspaceId,
} from '@lody/shared';
import {
  SAMPLE_GITHUB_TRIGGER_CONFIG,
  appendTurn,
  createTriggerHarness,
  disposeTrackedServices,
  makeFeishuConnectionPayload,
} from './connector-test-harness.test-support';
import { dispatchBotTriggersAction } from './service';
import { githubConnectorPlugin, type GitHubConnectorCursor } from './github';
import { createDefaultConnectorRegistry } from './registry';
import {
  buildConnectorSetupRenderContext,
  defineConnectorSetupKit,
  getConnectorSetupStep,
  renderConnectorSetupStepGenui,
} from './setup-kit';

const json = (body: unknown, init?: ResponseInit) =>
  new Response(JSON.stringify(body), { status: 200, ...init });

function ghIssue(
  number: number,
  title: string,
  createdAt: string,
  opts: {
    repo?: string;
    body?: string;
    user?: string;
    userType?: 'User' | 'Bot';
    labels?: string[];
  } = {}
) {
  const repo = opts.repo ?? 'LodyAI/Lody';
  return {
    number,
    title,
    ...(opts.body !== undefined ? { body: opts.body } : {}),
    created_at: createdAt,
    updated_at: createdAt,
    html_url: `https://github.com/${repo}/issues/${number}`,
    user: { login: opts.user ?? 'alice', type: opts.userType ?? 'User' },
    labels: (opts.labels ?? []).map((name) => ({ name })),
  };
}

function ghPr(number: number, title: string, createdAt: string, user: string) {
  return {
    number,
    title,
    created_at: createdAt,
    updated_at: createdAt,
    html_url: `https://github.com/LodyAI/Lody/pull/${number}`,
    user: { login: user, type: 'User' },
    labels: [],
    requested_reviewers: [],
  };
}

afterEach(disposeTrackedServices);

describe('BotTriggerService & pluggable connectors', () => {
  it('seeds initial watermark, routes GitHub trigger wakes to an isolated background context, records WorkItem, and posts a quiet 1-line receipt on settle', async () => {
    const h = await createTriggerHarness({
      project: { kind: 'github', repoFullName: 'LodyAI/Lody', branch: 'main' },
    });
    let etagCalls = 0;

    h.responses.set('/repos/LodyAI/Lody/issues', (req) => {
      if (req.headers.get('If-None-Match') === '"etag-v2"') {
        etagCalls += 1;
        return new Response(null, { status: 304 });
      }
      return json(
        [
          ghIssue(10, 'Historical issue before trigger enabled', '2026-11-26T01:00:00.000Z', {
            user: 'older-user',
            labels: ['bug'],
          }),
          ghIssue(42, 'Crash when opening observability on Windows', '2026-11-26T02:01:10.000Z', {
            body: 'Steps to reproduce: click header button.',
            user: 'alice',
            labels: ['bug'],
          }),
          ghIssue(43, 'Automated dependency bump issue', '2026-11-26T02:01:12.000Z', {
            user: 'dependabot[bot]',
            userType: 'Bot',
            labels: ['bug'],
          }),
          ghIssue(44, 'Feature idea without bug label', '2026-11-26T02:01:15.000Z', {
            user: 'bob',
            labels: ['enhancement'],
          }),
        ],
        { headers: { ETag: '"etag-v2"' } }
      );
    });

    const statusRes = await h.service.handleAction(h.coordinatorId, { kind: 'status' });
    expect(statusRes.ok).toBe(true);
    expect(statusRes.connectors?.plugins.github?.status).toBe('connected');

    const upsertRes = await h.service.handleAction(h.coordinatorId, {
      kind: 'upsert',
      payload: {
        triggerId: 'trg_gh_bugs',
        title: 'GitHub Bug Monitor',
        enabled: true,
        config: {
          pluginId: 'github',
          repoFullNames: ['LodyAI/Lody'],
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

    expect(upsertRes.triggers?.find((item) => item.id === 'trg_gh_bugs')).toMatchObject({
      id: 'trg_gh_bugs',
      pluginId: 'github',
      title: 'GitHub Bug Monitor',
      enabled: true,
      config: {
        pluginId: 'github',
        repoFullNames: ['LodyAI/Lody'],
        events: ['issue.opened'],
        labels: ['bug'],
      },
      policyMode: 'summarize_and_notify',
    });

    h.advanceBy(61_000);
    await h.service.runPass();
    expect(h.findTriggerContextSession('trg_gh_bugs')).toBeUndefined();

    h.advanceBy(11_000);
    await h.service.runPass();

    expect(await h.getQueue(h.coordinatorId)).toHaveLength(0);
    const contextMeta = h.findTriggerContextSession('trg_gh_bugs');
    expect(contextMeta).toBeDefined();
    expect(contextMeta?.bot?.contextKind).toBe('trigger');

    const mq = await h.getQueue(contextMeta!.id);
    expect(mq).toHaveLength(1);
    const wakeItem = mq[0]!;
    expect(parseBotTriggerWakePrompt(wakeItem.acpSessionConfig.prompt)).toMatchObject({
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

    const workingItems = Object.values(readBotWorkItemsFromBotFlock(await h.getBotStateFlock()));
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

    const settled = await h.settleTurn({
      sessionId: contextMeta!.id,
      turnId: wakeItem.userTurnId!,
      messageId: 'bubble-bg-1',
      body: 'Issue #42 已归档分析：Windows 观测面板空指针，建议下周排期修复。',
      originTurnIds: [wakeItem.userTurnId!],
    });
    expect(settled).toBe(true);

    expect(Object.values(readBotWorkItemsFromBotFlock(await h.getBotStateFlock()))[0]?.stage).toBe(
      'done'
    );
    expect(readSessionPendingDecision(h.metaMap.get(h.coordinatorId))).toBeNull();

    const receiptTurn = (await h.getHistory(h.coordinatorId)).find((e) =>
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

    h.advanceBy(65_000);
    await h.service.runPass();
    h.advanceBy(15_000);
    await h.service.runPass();
    expect(etagCalls).toBeGreaterThan(0);
    expect(await h.getQueue(contextMeta!.id)).toHaveLength(1);
  });

  it('deduplicates polled trigger events and escalates Needs You decision cards to the primary Bot chat', async () => {
    const h = await createTriggerHarness({ withGitHubFeed: true });
    const upsertRes = await h.service.handleAction(h.coordinatorId, {
      kind: 'upsert',
      payload: {
        triggerId: 'trg_alerts',
        title: 'Production Alerts',
        enabled: true,
        config: SAMPLE_GITHUB_TRIGGER_CONFIG,
        instruction: 'Escalate P0 production alerts with a decision card.',
        policy: { mode: 'summarize_and_notify', maxChildrenPerRun: 2 },
      },
    });
    expect(upsertRes.ok).toBe(true);

    h.githubFeed!.enqueue(
      {
        dedupKey: 'alert:p0-1',
        eventKind: 'issue.opened',
        occurredAt: h.now() + 100,
        actor: 'oncall',
        title: 'Payment API 500 spike (12%)',
        url: 'https://github.com/acme/app/issues/901',
      },
      {
        dedupKey: 'alert:p0-1',
        eventKind: 'issue.opened',
        occurredAt: h.now() + 200,
        title: 'Duplicate delivery',
      }
    );
    expect(
      (await h.service.handleAction(h.coordinatorId, { kind: 'run_now', triggerId: 'trg_alerts' }))
        .ok
    ).toBe(true);

    const contextMeta = h.findTriggerContextSession('trg_alerts')!;
    expect(contextMeta).toBeDefined();
    const wakeItem = (await h.getQueue(contextMeta.id))[0]!;
    expect(parseBotTriggerWakePrompt(wakeItem.acpSessionConfig.prompt)?.events).toHaveLength(1);

    await h.settleTurn({
      sessionId: contextMeta.id,
      turnId: wakeItem.userTurnId!,
      messageId: 'bubble-decision-1',
      body: 'Payment API 500 错误率升至 12%，建议立即回滚上一个版本。',
      card: {
        kind: 'decision',
        title: '是否派发回滚任务？',
        summary: 'P0: Payment API 500 spike (12%)',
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
    });

    expect(readSessionPendingDecision(h.metaMap.get(h.coordinatorId))).toMatchObject({
      title: '是否派发回滚任务？',
    });
    expect(
      Object.values(readBotWorkItemsFromBotFlock(await h.getBotStateFlock()))[0]
    ).toMatchObject({
      origin: 'trigger',
      pluginId: 'github',
      stage: 'blocked',
      pendingAction: '是否派发回滚任务？',
    });
    const receiptMeta = (
      (await h.getHistory(h.coordinatorId)).at(-1)?.items?.[0] as { meta?: BotTriggerReceiptMeta }
    )?.meta;
    expect(receiptMeta).toMatchObject({
      outcome: 'needs_decision',
      pluginId: 'github',
      card: { title: '是否派发回滚任务？' },
    });
  });

  it('enforces auto_delegate role allowlist & maxChildrenPerRun budget and defaults Bot schedules to Notify Only', async () => {
    const h = await createTriggerHarness();
    h.responses.set('/repos/LodyAI/Lody/issues', () =>
      json([
        ghIssue(99, 'Auto-triaged production regression', '2026-11-26T02:02:00.000Z', {
          user: 'carol',
        }),
      ])
    );

    await h.service.handleAction(h.coordinatorId, {
      kind: 'upsert',
      payload: {
        triggerId: 'trg_auto',
        title: 'Auto Triage Trigger',
        enabled: true,
        config: { ...SAMPLE_GITHUB_TRIGGER_CONFIG, repoFullNames: ['LodyAI/Lody'] },
        instruction: 'Investigate new regressions.',
        policy: { mode: 'auto_delegate', allowedRoleIds: ['role-triage'], maxChildrenPerRun: 2 },
      },
    });

    h.advanceBy(61_000);
    await h.service.runPass();
    h.advanceBy(11_000);
    await h.service.runPass();

    const contextMeta = h.findTriggerContextSession('trg_auto')!;
    const wake = (await h.getQueue(contextMeta.id))[0]!;
    const wakeTurnId = wake.userTurnId;
    expect(parseBotTriggerWakePrompt(wake.acpSessionConfig.prompt)).toMatchObject({
      policyMode: 'auto_delegate',
      allowedRoleIds: ['role-triage'],
      maxChildrenPerRun: 2,
    });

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

    const coordDoc = await h.getDoc(h.coordinatorId);
    const appendScheduleTurn = (turnId: string, prompt: string) =>
      appendTurn(coordDoc, {
        id: turnId,
        role: 'user',
        userId: 'user-owner',
        timestamp: new Date(h.now()).toISOString(),
        status: 'handled',
        finished: true,
        items: [{ type: 'text', text: prompt }],
        inputConfig: { prompt },
        scheduleRun: { scheduleId: 'sched-daily', turnId, title: 'Daily Check-in' },
      });

    await appendScheduleTurn('sched-turn-1', 'Daily check-in');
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

    await appendScheduleTurn('sched-turn-2', 'Daily check-in 2');
    await expect(
      h.service.assertDelegationAllowed({
        sessionId: h.coordinatorId,
        sourceTurnId: 'sched-turn-2',
        requestedCount: 1,
      })
    ).resolves.toBeUndefined();
  });

  it('binds triggers & WorkItems to botId in Workspace Flock and routes receipts to the new activeSessionId after conversation reset', async () => {
    const oldSessionId = 'bot-sess-old' as SessionId;
    const newSessionId = 'bot-sess-new' as SessionId;
    const h = await createTriggerHarness({
      workspaceId: 'workspace-bot-reset' as WorkspaceId,
      coordinatorId: oldSessionId,
      initialNowMs: Date.parse('2026-12-10T02:00:00.000Z'),
      fetchImpl: async () =>
        json([
          ghIssue(
            77,
            'Post-reset issue should route receipt to the new Bot session',
            '2026-12-10T02:01:00.000Z'
          ),
        ]),
    });

    const upsertRes = await h.service.handleAction(oldSessionId, {
      kind: 'upsert',
      payload: {
        triggerId: 'trg_bot_survives_reset',
        title: 'Bot Issue Watch',
        enabled: true,
        config: { ...SAMPLE_GITHUB_TRIGGER_CONFIG, repoFullNames: ['LodyAI/Lody'] },
        instruction: 'Triage new issues.',
        policy: { mode: 'summarize_and_notify', maxChildrenPerRun: 2 },
      },
    });
    expect(upsertRes.ok).toBe(true);
    expect(upsertRes.triggers?.find((item) => item.id === 'trg_bot_survives_reset')).toMatchObject({
      id: 'trg_bot_survives_reset',
      title: 'Bot Issue Watch',
    });

    h.resetPrimarySession(newSessionId, h.now() + 1_000);
    expect(h.service.listForSession(newSessionId, h.botId).map((t) => t.id)).toEqual([
      'trg_bot_survives_reset',
    ]);

    h.advanceBy(61_000);
    await h.service.runPass();
    h.advanceBy(11_000);
    await h.service.runPass();

    const contextMeta = h.findTriggerContextSession('trg_bot_survives_reset', 'gh:LodyAI/Lody#77')!;
    expect(contextMeta).toBeDefined();
    expect(contextMeta.bot?.botId).toBe(h.botId);

    expect(await h.getQueue(oldSessionId)).toHaveLength(0);
    expect(await h.getQueue(newSessionId)).toHaveLength(0);
    const contextQueue = await h.getQueue(contextMeta.id);
    expect(contextQueue).toHaveLength(1);

    const flockItems = Object.values(readBotWorkItemsFromBotFlock(await h.getBotStateFlock()));
    expect(flockItems).toHaveLength(1);
    expect(flockItems[0]).toMatchObject({
      origin: 'trigger',
      triggerId: 'trg_bot_survives_reset',
      stage: 'working',
      contextSessionId: contextMeta.id,
    });

    await h.settleTurn({
      sessionId: contextMeta.id,
      turnId: contextQueue[0]!.userTurnId!,
      messageId: 'b-reset',
      body: 'Issue #77 已记录并总结。',
    });

    const newHistory = await h.getHistory(newSessionId);
    expect(
      newHistory.some((entry) =>
        entry.items?.some(
          (item) => item.type === 'system_notice' && item.name === 'bot_trigger_receipt'
        )
      )
    ).toBe(true);
    expect(Object.values(readBotWorkItemsFromBotFlock(await h.getBotStateFlock()))[0]?.stage).toBe(
      'done'
    );

    const deleteRes = await h.service.handleAction(newSessionId, {
      kind: 'delete',
      triggerId: 'trg_bot_survives_reset',
    });
    expect(deleteRes.ok).toBe(true);
    expect(deleteRes.triggers).toEqual([]);
    expect(h.metaMap.get(contextMeta.id)?.isArchived).toBe(true);
  });

  it('keeps triggers completely out of Workspace Flock across upserts, polls, errors, and recovery while serving live snapshots via status', async () => {
    let failMode: string | null = null;
    const h = await createTriggerHarness({
      workspaceId: 'workspace-flock-quiet' as WorkspaceId,
      coordinatorId: 'bot-quiet-1' as SessionId,
      botName: 'QuietBot',
      initialNowMs: Date.parse('2026-12-11T00:00:00.000Z'),
      trackFlockWrites: true,
      fetchImpl: async () => (failMode ? new Response(failMode, { status: 500 }) : json([])),
    });

    await h.service.handleAction(h.coordinatorId, {
      kind: 'upsert',
      payload: {
        triggerId: 'trg_quiet',
        title: 'Quiet Monitor',
        enabled: true,
        config: { ...SAMPLE_GITHUB_TRIGGER_CONFIG, repoFullNames: ['LodyAI/Lody'] },
        instruction: 'Summarize issues.',
        policy: { mode: 'summarize_and_notify', maxChildrenPerRun: 2 },
      },
    });
    expect(h.getFlockWriteCount()).toBe(0);

    for (let i = 0; i < 3; i += 1) {
      h.advanceBy(61_000);
      await h.service.runPass();
    }
    expect(h.getFlockWriteCount()).toBe(0);

    const statusRes = await h.service.handleAction(h.coordinatorId, { kind: 'status' });
    expect(statusRes.ok).toBe(true);
    expect(statusRes.lastCheckAtByTriggerId?.trg_quiet).toBe(h.now());
    expect(statusRes.triggers?.find((item) => item.id === 'trg_quiet')?.lastCheckAt).toBe(h.now());

    failMode = 'upstream unavailable';
    h.advanceBy(61_000);
    await h.service.runPass();
    expect(h.getFlockWriteCount()).toBe(0);
    const errStatus = await h.service.handleAction(h.coordinatorId, { kind: 'status' });
    expect(errStatus.triggers?.find((item) => item.id === 'trg_quiet')?.lastError).toBeTruthy();

    h.advanceBy(61_000);
    await h.service.runPass();
    expect(h.getFlockWriteCount()).toBe(0);

    failMode = null;
    h.advanceBy(61_000);
    await h.service.runPass();
    expect(h.getFlockWriteCount()).toBe(0);
    const recoveredStatus = await h.service.handleAction(h.coordinatorId, { kind: 'status' });
    expect(
      recoveredStatus.triggers?.find((item) => item.id === 'trg_quiet')?.lastError
    ).toBeUndefined();
  });

  it('rotates the trigger background context session when turn count or age cap is reached and archives the old context', async () => {
    const h = await createTriggerHarness({
      initialNowMs: Date.parse('2026-12-11T04:00:00.000Z'),
      withGitHubFeed: true,
      triggerContextMaxTurns: 2,
      triggerContextMaxAgeMs: 10 * 60_000,
    });

    await h.service.handleAction(h.coordinatorId, {
      kind: 'upsert',
      payload: {
        triggerId: 'trg_rotate',
        title: 'Trigger Rotation Test',
        enabled: true,
        config: SAMPLE_GITHUB_TRIGGER_CONFIG,
        instruction: 'Summarize incoming event.',
        policy: { mode: 'summarize_and_notify', maxChildrenPerRun: 2 },
      },
    });

    const pushOne = async (idx: number) => {
      h.githubFeed!.enqueue({
        dedupKey: `ci:${idx}`,
        eventKind: 'issue.opened',
        occurredAt: h.now(),
        title: `Build #${idx} failed`,
      });
      await h.service.handleAction(h.coordinatorId, { kind: 'run_now', triggerId: 'trg_rotate' });
    };

    const contexts = () => h.findTriggerContextSessions('trg_rotate');

    await pushOne(1);
    const firstCtx = contexts()[0]!;
    expect(firstCtx.isArchived).toBe(false);

    h.advanceBy(60_000);
    await pushOne(2);
    expect(contexts()).toHaveLength(1);
    expect(h.metaMap.get(firstCtx.id)?.isArchived).toBe(false);

    h.advanceBy(60_000);
    await pushOne(3);
    expect(h.metaMap.get(firstCtx.id)?.isArchived).toBe(true);
    const secondCtx = contexts().find((m) => !m.isArchived)!;
    expect(secondCtx.id).not.toBe(firstCtx.id);

    h.advanceBy(11 * 60_000);
    await pushOne(4);
    expect(h.metaMap.get(secondCtx.id)?.isArchived).toBe(true);
    const thirdCtx = contexts().find((m) => !m.isArchived)!;
    expect(thirdCtx.id).not.toBe(secondCtx.id);
  });

  it('prunes oldest settled trigger WorkItems in Workspace Flock beyond retention cap while keeping active and chat WorkItems', async () => {
    const h = await createTriggerHarness({
      workspaceId: 'workspace-prune' as WorkspaceId,
      coordinatorId: 'bot-prune-1' as SessionId,
      botName: 'PruneBot',
      initialNowMs: Date.parse('2026-12-11T08:00:00.000Z'),
      withGitHubFeed: true,
      triggerWorkItemRetentionLimit: 2,
    });
    const now = h.now();

    for (const item of [
      {
        id: 'chat-done-keep',
        title: 'Chat work item stays forever',
        stage: 'done' as const,
        origin: 'chat' as const,
        offset: 10_000,
      },
      {
        id: 'trg-blocked-keep',
        title: 'Blocked trigger needs decision',
        stage: 'blocked' as const,
        origin: 'trigger' as const,
        offset: 9_000,
      },
      {
        id: 'trg-done-old-1',
        title: 'Oldest settled trigger',
        stage: 'done' as const,
        origin: 'trigger' as const,
        offset: 8_000,
      },
      {
        id: 'trg-done-old-2',
        title: 'Second oldest settled trigger',
        stage: 'done' as const,
        origin: 'trigger' as const,
        offset: 7_000,
      },
    ]) {
      writeBotWorkItemToBotFlock(await h.getBotStateFlock(), {
        id: item.id,
        title: item.title,
        stage: item.stage,
        origin: item.origin,
        ...(item.origin === 'trigger'
          ? { triggerId: 'trg_prune', pluginId: 'github' as const }
          : {}),
        createdAt: now - item.offset,
        updatedAt: now - item.offset,
      });
    }

    await h.service.handleAction(h.coordinatorId, {
      kind: 'upsert',
      payload: {
        triggerId: 'trg_prune',
        title: 'Trigger Prune Test',
        enabled: true,
        config: SAMPLE_GITHUB_TRIGGER_CONFIG,
        instruction: 'Summarize incoming event.',
        policy: { mode: 'summarize_and_notify', maxChildrenPerRun: 2 },
      },
    });

    h.githubFeed!.enqueue({
      dedupKey: 'ci:newest',
      eventKind: 'issue.opened',
      occurredAt: now,
      title: 'Deploy #99 succeeded',
    });
    await h.service.handleAction(h.coordinatorId, { kind: 'run_now', triggerId: 'trg_prune' });
    const contextMeta = h.findTriggerContextSession('trg_prune')!;
    const wakeTurnId = (await h.getQueue(contextMeta.id))[0]!.userTurnId;
    await h.settleTurn({
      sessionId: contextMeta.id,
      turnId: wakeTurnId!,
      messageId: 'b-newest',
      body: 'Deploy #99 ok',
      advanceBeforeOutcomeMs: 5_000,
    });

    const remaining = readBotWorkItemsFromBotFlock(await h.getBotStateFlock());
    expect(remaining['chat-done-keep']).toBeDefined();
    expect(remaining['trg-blocked-keep']).toBeDefined();
    expect(remaining['trg-done-old-1']).toBeUndefined();
    expect(remaining['trg-done-old-2']).toBeDefined();
    expect(
      Object.values(remaining).filter((item) => item.origin === 'trigger' && item.stage === 'done')
    ).toHaveLength(2);
  });

  it('runs Bot-native schedule connectors in ephemeral one-shot contexts across conversation resets and archives each run on settle', async () => {
    const oldSessionId = 'bot-sched-old' as SessionId;
    const newSessionId = 'bot-sched-new' as SessionId;
    const h = await createTriggerHarness({
      workspaceId: 'workspace-bot-schedule' as WorkspaceId,
      coordinatorId: oldSessionId,
      botName: 'ScheduleChief',
      initialNowMs: Date.parse('2026-12-12T08:30:00.000Z'),
    });

    const invalidRes = await h.service.handleAction(oldSessionId, {
      kind: 'upsert',
      payload: {
        triggerId: 'trg_sched_bad',
        title: 'Bad Cron',
        enabled: true,
        config: {
          pluginId: 'schedule',
          trigger: { kind: 'cron', expression: 'not-a-cron', timeZone: 'UTC' },
        },
        instruction: 'Check status.',
        policy: { mode: 'summarize_and_notify', maxChildrenPerRun: 2 },
      },
    });
    expect(invalidRes.ok).toBe(false);

    const upsertRes = await h.service.handleAction(oldSessionId, {
      kind: 'upsert',
      payload: {
        triggerId: 'trg_sched_daily',
        title: 'Morning Standup Check',
        enabled: true,
        config: {
          pluginId: 'schedule',
          trigger: { kind: 'cron', expression: '0 9 * * *', timeZone: 'UTC' },
        },
        instruction: 'Summarize open PRs and blockers.',
        policy: { mode: 'summarize_and_notify', maxChildrenPerRun: 2 },
      },
    });
    expect(upsertRes.ok).toBe(true);
    expect(
      (await h.service.handleAction(oldSessionId, { kind: 'status' })).connectors?.plugins.schedule
        ?.status
    ).toBe('builtin');

    const scheduleContexts = () => h.findTriggerContextSessions('trg_sched_daily', true);

    h.setNow(Date.parse('2026-12-12T08:59:00.000Z'));
    await h.service.runPass();
    expect(scheduleContexts()).toHaveLength(0);

    h.resetPrimarySession(newSessionId);

    h.setNow(Date.parse('2026-12-12T09:00:00.000Z'));
    await h.service.runPass();
    expect(scheduleContexts()).toHaveLength(1);
    const firstRunCtx = scheduleContexts()[0]!;
    expect(firstRunCtx.isArchived).toBe(false);
    expect(firstRunCtx.bot?.botId).toBe(h.botId);
    expect(await h.getQueue(newSessionId)).toHaveLength(0);

    const firstTurnId = (await h.getQueue(firstRunCtx.id))[0]!.userTurnId;
    await h.settleTurn({
      sessionId: firstRunCtx.id,
      turnId: firstTurnId!,
      messageId: 'b-sched-1',
      body: '早报：2 个 PR 待合并，CI 全部绿色。',
    });
    expect(h.metaMap.get(firstRunCtx.id)?.isArchived).toBe(true);
    expect(
      (await h.getHistory(newSessionId)).filter((entry) =>
        entry.items?.some(
          (item) => item.type === 'system_notice' && item.name === 'bot_trigger_receipt'
        )
      )
    ).toHaveLength(1);
    expect(
      Object.values(readBotWorkItemsFromBotFlock(await h.getBotStateFlock()))[0]
    ).toMatchObject({
      origin: 'trigger',
      pluginId: 'schedule',
      stage: 'done',
    });

    h.setNow(Date.parse('2026-12-12T09:10:00.000Z'));
    const runNowRes = await h.service.handleAction(newSessionId, {
      kind: 'run_now',
      triggerId: 'trg_sched_daily',
    });
    expect(runNowRes.ok).toBe(true);
    expect(runNowRes.matchedCount).toBe(1);
    expect(scheduleContexts()).toHaveLength(2);
    const secondRunCtx = scheduleContexts().find((m) => m.id !== firstRunCtx.id)!;
    expect(secondRunCtx.isArchived).toBe(false);

    // A missing assistant entry is a failed read, not an intentional silent result.
    await h.service.handleTurnOutcome({
      sessionId: secondRunCtx.id,
      turnId: (await h.getQueue(secondRunCtx.id))[0]!.userTurnId!,
      outcomeKind: 'succeeded',
    });
    expect(
      Object.values(readBotWorkItemsFromBotFlock(await h.getBotStateFlock())).find(
        (wi) => wi.contextSessionId === secondRunCtx.id
      )
    ).toMatchObject({ stage: 'blocked' });
    expect((await h.getHistory(newSessionId)).at(-1)?.items?.[0]).toMatchObject({
      name: 'bot_trigger_receipt',
      meta: { outcome: 'failed' },
    });

    h.setNow(Date.parse('2026-12-13T12:00:00.000Z'));
    await h.service.runPass();
    expect(scheduleContexts()).toHaveLength(2);

    h.setNow(Date.parse('2026-12-14T09:00:00.000Z'));
    await h.service.runPass();
    expect(scheduleContexts()).toHaveLength(3);

    const onceRes = await h.service.handleAction(newSessionId, {
      kind: 'upsert',
      payload: {
        triggerId: 'trg_sched_once',
        title: 'Release Cut Reminder',
        enabled: true,
        config: {
          pluginId: 'schedule',
          trigger: { kind: 'once', at: '2026-12-14T10:00:00.000Z' },
        },
        instruction: 'Remind me to cut v1.2.',
        policy: { mode: 'summarize_and_notify', maxChildrenPerRun: 2 },
      },
    });
    expect(onceRes.ok).toBe(true);
    h.setNow(Date.parse('2026-12-14T10:00:00.000Z'));
    await h.service.runPass();
    expect(h.findTriggerContextSessions('trg_sched_once', true)).toHaveLength(1);
    h.setNow(Date.parse('2026-12-14T11:00:00.000Z'));
    await h.service.runPass();
    expect(h.findTriggerContextSessions('trg_sched_once', true)).toHaveLength(1);
  });

  it('partitions GitHub events by subjectKey into parallel isolated contexts, reuses PR contexts across comments/CI, and enforces concurrency caps', async () => {
    const h = await createTriggerHarness({ maxConcurrentContextsPerTrigger: 2 });
    let phase: 'three_prs' | 'pr101_followups' = 'three_prs';

    h.responses.set('/repos/LodyAI/Lody/pulls', () =>
      phase === 'three_prs'
        ? json([
            ghPr(101, 'Add parallel trigger contexts', '2026-11-26T02:01:05.000Z', 'alice'),
            ghPr(102, 'Refactor workspace sync', '2026-11-26T02:01:06.000Z', 'bob'),
            ghPr(103, 'Fix mobile keyboard inset', '2026-11-26T02:01:07.000Z', 'carol'),
          ])
        : json([])
    );
    h.responses.set('/repos/LodyAI/Lody/issues/comments', () =>
      phase === 'pr101_followups'
        ? json([
            {
              id: 5001,
              body: 'Please also check edge cases on concurrency caps.',
              created_at: '2026-11-26T02:02:15.000Z',
              updated_at: '2026-11-26T02:02:15.000Z',
              html_url: 'https://github.com/LodyAI/Lody/pull/101#issuecomment-5001',
              issue_url: 'https://api.github.com/repos/LodyAI/Lody/issues/101',
              user: { login: 'reviewer', type: 'User' },
            },
          ])
        : json([])
    );
    h.responses.set('/repos/LodyAI/Lody/actions/runs', () =>
      phase === 'pr101_followups'
        ? json({
            workflow_runs: [
              {
                id: 9001,
                name: 'CI / Unit Tests',
                head_branch: 'feat/parallel-contexts',
                conclusion: 'failure',
                html_url: 'https://github.com/LodyAI/Lody/actions/runs/9001',
                created_at: '2026-11-26T02:02:20.000Z',
                updated_at: '2026-11-26T02:02:20.000Z',
                actor: { login: 'alice', type: 'User' },
                pull_requests: [{ number: 101 }],
              },
            ],
          })
        : json({ workflow_runs: [] })
    );

    await h.service.handleAction(h.coordinatorId, {
      kind: 'upsert',
      payload: {
        triggerId: 'trg_pr_parallel',
        title: 'PR Review & CI Watch',
        enabled: true,
        config: {
          pluginId: 'github',
          repoFullNames: ['LodyAI/Lody'],
          events: ['pr.opened', 'issue.commented', 'workflow_run.failed'],
          excludeBots: true,
          pollIntervalSec: 60,
        },
        instruction: 'Review PRs and track follow-up comments or CI failures.',
        policy: { mode: 'summarize_and_notify', maxChildrenPerRun: 2 },
      },
    });

    h.advanceBy(61_000);
    await h.service.runPass();
    h.advanceBy(11_000);
    await h.service.runPass();

    const ctx101 = h.findTriggerContextSession('trg_pr_parallel', 'gh:LodyAI/Lody#101');
    const ctx102 = h.findTriggerContextSession('trg_pr_parallel', 'gh:LodyAI/Lody#102');
    expect(ctx101).toBeDefined();
    expect(ctx102).toBeDefined();
    expect(ctx101!.id).not.toBe(ctx102!.id);
    expect(h.findTriggerContextSession('trg_pr_parallel', 'gh:LodyAI/Lody#103')).toBeUndefined();

    phase = 'pr101_followups';
    h.advanceBy(61_000);
    await h.service.runPass();
    h.advanceBy(11_000);
    await h.service.runPass();

    const ctx101Queue = await h.getQueue(ctx101!.id);
    expect(ctx101Queue).toHaveLength(2);
    const followupHeader = parseBotTriggerWakePrompt(ctx101Queue[1]!.acpSessionConfig.prompt);
    expect(followupHeader?.eventCount).toBe(2);
    expect(followupHeader?.events.map((e) => e.eventKind).sort()).toEqual([
      'issue.commented',
      'workflow_run.failed',
    ]);
    expect(h.findTriggerContextSession('trg_pr_parallel', 'gh:LodyAI/Lody#103')).toBeUndefined();

    await h.settleTurn({
      sessionId: ctx102!.id,
      turnId: (await h.getQueue(ctx102!.id))[0]!.userTurnId!,
      messageId: 'b-pr102',
      body: 'PR #102 reviewed.',
    });

    await h.service.runPass();
    const ctx103 = h.findTriggerContextSession('trg_pr_parallel', 'gh:LodyAI/Lody#103');
    expect(ctx103).toBeDefined();
    expect(ctx103!.id).not.toBe(ctx101!.id);
    expect(ctx103!.id).not.toBe(ctx102!.id);

    await h.service.handleAction(h.coordinatorId, { kind: 'delete', triggerId: 'trg_pr_parallel' });
    expect(h.metaMap.get(ctx101!.id)?.isArchived).toBe(true);
    expect(h.metaMap.get(ctx102!.id)?.isArchived).toBe(true);
    expect(h.metaMap.get(ctx103!.id)?.isArchived).toBe(true);
  });

  it('monitors multiple GitHub repositories in a single trigger with isolated contexts, ETags, error containment, and clean new-repo watermarks', async () => {
    const h = await createTriggerHarness();
    const seededAt = h.now();
    const seenIfNoneMatch = new Map<string, string | null>();

    const registerRepo = (repo: string, etag: string, issue: ReturnType<typeof ghIssue>) => {
      h.responses.set(`/repos/${repo}/issues`, (req) => {
        const inm = req.headers.get('if-none-match');
        seenIfNoneMatch.set(repo, inm);
        return inm === etag
          ? new Response(null, { status: 304 })
          : json([issue], { headers: { etag } });
      });
    };
    registerRepo(
      'acme/frontend',
      '"etag-fe-1"',
      ghIssue(42, 'Safari crash', new Date(seededAt + 2_000).toISOString(), {
        repo: 'acme/frontend',
        body: 'Frontend login fails',
        user: 'alice',
      })
    );
    registerRepo(
      'acme/backend',
      '"etag-be-1"',
      ghIssue(42, 'DB pool exhausted', new Date(seededAt + 3_000).toISOString(), {
        repo: 'acme/backend',
        body: 'Timeout under peak traffic',
        user: 'bob',
      })
    );

    const multiConfig = {
      ...SAMPLE_GITHUB_TRIGGER_CONFIG,
      repoFullNames: ['acme/frontend', 'acme/backend'],
    };
    expect(
      resolveGitHubTriggerRepos({
        repoFullNames: ['acme/frontend', 'ACME/Frontend', 'acme/backend'],
      })
    ).toEqual(['acme/frontend', 'acme/backend']);
    expect(formatConnectorTriggerSummary(multiConfig)).toBe(
      'acme/frontend, acme/backend · issue.opened'
    );
    expect(
      formatConnectorTriggerSummary({
        ...multiConfig,
        repoFullNames: ['acme/frontend', 'acme/backend', 'acme/mobile'],
      })
    ).toBe('acme/frontend +2 · issue.opened');

    expect(
      (
        await h.service.handleAction(h.coordinatorId, {
          kind: 'upsert',
          payload: {
            triggerId: 'trg_multi_repo',
            title: 'GitHub · acme/frontend, acme/backend',
            enabled: true,
            config: multiConfig,
            instruction: 'Summarize new issues across frontend and backend.',
            policy: { mode: 'summarize_and_notify', maxChildrenPerRun: 2 },
          },
        })
      ).ok
    ).toBe(true);

    h.advanceBy(61_000);
    await h.service.runPass();
    h.advanceBy(11_000);
    await h.service.runPass();

    const bgContexts = [...h.metaMap.values()].filter((m) => isBotBackgroundContextSession(m));
    expect(bgContexts.map((m) => m.bot?.contextKey).sort()).toEqual([
      'trigger:trg_multi_repo:gh:acme/backend#42',
      'trigger:trg_multi_repo:gh:acme/frontend#42',
    ]);

    const feCtx = h.findTriggerContextSession('trg_multi_repo', 'gh:acme/frontend#42')!;
    const beCtx = h.findTriggerContextSession('trg_multi_repo', 'gh:acme/backend#42')!;
    expect(
      parseBotTriggerWakePrompt((await h.getQueue(feCtx.id))[0]!.acpSessionConfig.prompt)?.events[0]
        ?.title
    ).toBe('[acme/frontend Issue #42] Safari crash');
    expect(
      parseBotTriggerWakePrompt((await h.getQueue(beCtx.id))[0]!.acpSessionConfig.prompt)?.events[0]
        ?.title
    ).toBe('[acme/backend Issue #42] DB pool exhausted');

    h.advanceBy(61_000);
    await h.service.runPass();
    expect(seenIfNoneMatch.get('acme/frontend')).toBe('"etag-fe-1"');
    expect(seenIfNoneMatch.get('acme/backend')).toBe('"etag-be-1"');

    const t0 = Date.parse('2026-12-01T10:00:00.000Z');
    const t1 = t0 + 60_000;
    const prevCursor: GitHubConnectorCursor = {
      seededAt: t0,
      repoStreamSince: { 'acme/healthy:issue.opened': t0 },
      etags: {},
      seenKeys: [],
    };
    const delta = await githubConnectorPlugin.pollDelta!(
      {
        workspaceId: h.workspaceId,
        machineId: h.machineId,
        userId: h.userId,
        resolveCredential: async () => ({ source: 'managed', token: 'ghs_test' }),
        invalidateCredential: () => {},
        listWorkspaceHints: async () => ({ suggestedRepos: [] }),
        fetchImpl: async (input) => {
          const path = new URL(String(input)).pathname;
          if (path === '/repos/acme/broken/issues') {
            return new Response('Internal Server Error', { status: 500 });
          }
          if (path === '/repos/acme/healthy/issues') {
            return json([
              ghIssue(9, 'Healthy repo issue', new Date(t0 + 10_000).toISOString(), {
                repo: 'acme/healthy',
                user: 'carol',
              }),
            ]);
          }
          if (path === '/repos/acme/newrepo/issues') {
            return json([
              ghIssue(
                1,
                'Historical issue before repo was added',
                new Date(t0 + 5_000).toISOString(),
                { repo: 'acme/newrepo', user: 'dave' }
              ),
            ]);
          }
          return json([]);
        },
      },
      {
        ...SAMPLE_GITHUB_TRIGGER_CONFIG,
        repoFullNames: ['acme/broken', 'acme/healthy', 'acme/newrepo'],
      },
      prevCursor,
      t1
    );
    expect(delta.events.map((e) => e.dedupKey)).toEqual(['github:acme/healthy:issue.opened:9']);
    expect(delta.nextCursor.repoStreamSince?.['acme/newrepo:issue.opened']).toBe(t1);
  });

  it('enforces setupKit invariants, scopes non-secret context strictly, and renders fence-safe GenUI cards', () => {
    // defineConnectorSetupKit fails closed on duplicate step IDs, empty/fence-breaking templates, and unsafe reference keys.
    expect(() =>
      defineConnectorSetupKit('test-plugin', {
        skillMarkdown: '# Guide',
        steps: [
          { id: 'portal', title: 'A', summary: 'a', genuiTemplate: '<Card />' },
          { id: 'portal', title: 'B', summary: 'b', genuiTemplate: '<Card />' },
        ],
      })
    ).toThrow(/duplicate setup step id/);
    expect(() =>
      defineConnectorSetupKit('test-plugin', {
        skillMarkdown: '# Guide',
        steps: [{ id: 'portal', title: 'A', summary: 'a', genuiTemplate: '```evil```' }],
      })
    ).toThrow(/triple backticks/);
    expect(() =>
      defineConnectorSetupKit('test-plugin', {
        skillMarkdown: '# Guide',
        steps: [{ id: 'portal', title: 'A', summary: 'a', genuiTemplate: '<Card />' }],
        references: { 'skill.md': 'collision' },
      })
    ).toThrow(/invalid setupKit reference path/);
    expect(() =>
      defineConnectorSetupKit('test-plugin', {
        skillMarkdown: '# Guide',
        steps: [{ id: 'portal', title: 'A', summary: 'a', genuiTemplate: '<Card />' }],
        references: { '../escape.md': 'bad' },
      })
    ).toThrow(/invalid setupKit reference path/);

    const registry = createDefaultConnectorRegistry();
    const github = registry.get('github')!;
    const githubCtx = buildConnectorSetupRenderContext({
      plugin: github,
      pluginStatus: {
        status: 'local_cli',
        source: 'gh',
        hints: { suggestedRepos: ['LodyAI/Lody'] },
      },
    });
    expect(githubCtx.pluginKind).toBe('trigger');
    expect(githubCtx.connected).toBe(true);
    expect(githubCtx.authStatus).toBe('local_cli');
    expect(githubCtx.suggestedRepos).toEqual(['LodyAI/Lody']);
    const githubFenced = renderConnectorSetupStepGenui(
      getConnectorSetupStep(github, 'trigger')!,
      githubCtx
    );
    expect(githubFenced.startsWith('```genui\nconst CTX = ')).toBe(true);
    expect(githubFenced).toContain('LodyAI/Lody');

    const discord = registry.get('discord')!;
    // Unconnected channel context never leaks knownGroups belonging to other connections.
    const unconnectedCtx = buildConnectorSetupRenderContext({
      plugin: discord,
      knownGroups: [
        { connectionId: 'conn_other', chatId: 'ch_foreign', title: 'Foreign', lastSeenAt: 10 },
      ],
    });
    expect(unconnectedCtx.pluginKind).toBe('channel');
    if (unconnectedCtx.pluginKind === 'channel') {
      expect(unconnectedCtx.knownGroups).toEqual([]);
      expect(unconnectedCtx.supportsThreads).toBe(true);
    }

    const ctx = buildConnectorSetupRenderContext({
      plugin: discord,
      connection: {
        id: 'conn_dc_1',
        pluginId: 'discord',
        title: 'Discord · Lody',
        enabled: true,
        machineId: 'm1' as import('@lody/shared').MachineId,
        remoteBotId: '123456789012345678',
        remoteBotName: 'LodyBot',
        config: {
          pluginId: 'discord',
          // Undeclared keys and secret keys are stripped defensively by allowlist + secret exclusion.
          settings: {
            applicationId: '123456789012345678',
            botToken: 'MUST_NEVER_LEAK',
            undeclaredKey: 'SHOULD_BE_STRIPPED',
          },
          channel: {
            enableDm: true,
            enableGroupAt: true,
            replyToMessage: true,
            accessPolicy: 'owner_only',
            groupSessionScope: 'per_thread',
            allowedGroupIds: ['ch_1'],
          },
        },
        boundIdentities: [],
        createdAt: 1,
        updatedAt: 1,
      },
      knownGroups: [
        {
          connectionId: 'conn_dc_1',
          chatId: 'ch_1',
          title: 'eng ```</script>',
          lastSeenAt: 10,
        },
        {
          connectionId: 'conn_other',
          chatId: 'ch_2',
          title: 'Other Connection Group',
          lastSeenAt: 20,
        },
      ],
      targetBotId: 'bot:specialist:u1:discord' as import('@lody/shared').BotId,
      targetBotName: 'Discord Ops ```</script>',
    });

    expect(ctx.pluginKind).toBe('channel');
    if (ctx.pluginKind !== 'channel') throw new Error('expected channel context');
    expect(ctx.targetBotId).toBe('bot:specialist:u1:discord');
    expect(ctx.targetBotName).toBe('Discord Ops ```</script>');
    expect(ctx.settings).toEqual({ applicationId: '123456789012345678' });
    expect(ctx.knownGroups).toEqual([{ chatId: 'ch_1', title: 'eng ```</script>', allowed: true }]);
    const inviteStep = getConnectorSetupStep(discord, 'invite')!;
    const fenced = renderConnectorSetupStepGenui(inviteStep, ctx);
    expect(fenced.startsWith('```genui\nconst CTX = ')).toBe(true);
    expect(fenced.endsWith('\n```')).toBe(true);
    expect(fenced).toContain('"targetBotId":"bot:specialist:u1:discord"');
    expect(fenced).not.toContain('MUST_NEVER_LEAK');
    expect(fenced).not.toContain('SHOULD_BE_STRIPPED');
    // Untrusted group title backticks/brackets are escaped so they cannot break out of the fence.
    const inner = fenced.slice('```genui\n'.length, -'\n```'.length);
    expect(inner).not.toContain('```');
    expect(inner).not.toContain('</script>');
  });

  it('fences due trigger polls without spinning when the Bot moves or is archived', async () => {
    const h = await createTriggerHarness({
      workspaceId: 'ws-trg-fence' as WorkspaceId,
      machineId: 'machine-old' as MachineId,
      project: { kind: 'github', repoFullName: 'LodyAI/Lody', branch: 'main' },
    });
    let pollCalls = 0;
    h.responses.set('/repos/LodyAI/Lody/issues', () => {
      pollCalls += 1;
      return json([]);
    });

    await h.service.handleAction(h.coordinatorId, {
      kind: 'upsert',
      payload: {
        triggerId: 'trg_fence_1',
        title: 'Issue Watch',
        enabled: true,
        config: { ...SAMPLE_GITHUB_TRIGGER_CONFIG, pollIntervalSec: 60 },
        instruction: 'Watch issues',
        policy: { mode: 'summarize_and_notify', maxChildrenPerRun: 1 },
      },
    });
    pollCalls = 0;

    // Move Bot away: due poll must NOT call GitHub and must advance next_poll_at (no spin-loop).
    const flockHandle = await h.manager.repo.openFlockDoc!(
      getWorkspaceFlockDocId('ws-trg-fence' as WorkspaceId)
    );
    const bot = readWorkspaceBotFromFlock(flockHandle.flock, h.botId)!;
    writeWorkspaceBotToFlock(flockHandle.flock, {
      ...bot,
      machineId: 'machine-new' as MachineId,
      revision: bot.revision + 1,
    });
    h.advanceBy(120_000);
    await h.service.runPass();
    expect(pollCalls).toBe(0);

    // Archive Bot: next due pass disables the trigger cleanly instead of spinning.
    writeWorkspaceBotToFlock(flockHandle.flock, {
      ...bot,
      machineId: 'machine-old' as MachineId,
      isArchived: true,
      revision: bot.revision + 2,
    });
    h.advanceBy(120_000);
    await h.service.runPass();
    expect(pollCalls).toBe(0);
    expect(
      h.service.listForSession(h.coordinatorId, h.botId).find((t) => t.id === 'trg_fence_1')
        ?.enabled
    ).toBe(false);
  });

  it('enforces fail-closed owner, host-machine, archive, and session checks on handleAction', async () => {
    const h = await createTriggerHarness({
      workspaceId: 'ws-trg-authz' as WorkspaceId,
      machineId: 'machine-host' as MachineId,
      userId: 'user-owner',
    });

    // Non-owner actor is rejected for read, configure, and enable.
    const nonOwnerStatus = await h.service.handleAction(
      h.coordinatorId,
      { kind: 'status' },
      { actorUserId: 'user-intruder' }
    );
    expect(nonOwnerStatus).toMatchObject({
      ok: false,
      error: expect.stringMatching(/Only the Bot owner/i),
    });

    const nonOwnerUpsert = await h.service.handleAction(
      h.coordinatorId,
      {
        kind: 'upsert',
        payload: {
          triggerId: 'trg_denied',
          title: 'Denied Trigger',
          enabled: true,
          config: {
            pluginId: 'schedule',
            trigger: { kind: 'cron', expression: '0 9 * * *', timeZone: 'UTC' },
          },
          instruction: 'Should not save',
          policy: { mode: 'summarize_and_notify', maxChildrenPerRun: 1 },
        },
      },
      { actorUserId: 'user-intruder' }
    );
    expect(nonOwnerUpsert.ok).toBe(false);
    expect(h.service.listForSession(h.coordinatorId, h.botId)).toEqual([]);

    // Verified owner succeeds on the host machine.
    const ownerUpsert = await h.service.handleAction(
      h.coordinatorId,
      {
        kind: 'upsert',
        payload: {
          triggerId: 'trg_allowed',
          title: 'Allowed Trigger',
          enabled: true,
          config: {
            pluginId: 'schedule',
            trigger: { kind: 'cron', expression: '0 9 * * *', timeZone: 'UTC' },
          },
          instruction: 'Allowed',
          policy: { mode: 'summarize_and_notify', maxChildrenPerRun: 1 },
        },
      },
      { actorUserId: 'user-owner' }
    );
    expect(ownerUpsert.ok).toBe(true);

    // Unknown/missing session fails closed.
    const missingSession = await h.service.handleAction('session-missing' as SessionId, {
      kind: 'status',
    });
    expect(missingSession.ok).toBe(false);

    // Moved Bot fails closed on the old host machine.
    const flockHandle = await h.manager.repo.openFlockDoc!(
      getWorkspaceFlockDocId('ws-trg-authz' as WorkspaceId)
    );
    const bot = readWorkspaceBotFromFlock(flockHandle.flock, h.botId)!;
    writeWorkspaceBotToFlock(flockHandle.flock, {
      ...bot,
      machineId: 'machine-other' as MachineId,
      revision: bot.revision + 1,
    });
    const movedRes = await h.service.handleAction(h.coordinatorId, { kind: 'status' });
    expect(movedRes).toMatchObject({
      ok: false,
      error: expect.stringMatching(/another machine/i),
    });

    // Archived Bot fails closed.
    writeWorkspaceBotToFlock(flockHandle.flock, {
      ...bot,
      machineId: 'machine-host' as MachineId,
      isArchived: true,
      revision: bot.revision + 2,
    });
    const archivedRes = await h.service.handleAction(h.coordinatorId, {
      kind: 'toggle',
      triggerId: 'trg_allowed',
      enabled: false,
    });
    expect(archivedRes).toMatchObject({
      ok: false,
      error: expect.stringMatching(/archived/i),
    });

    // Tampered Bot ownership row (ownerUserId mismatch against BotId encoding) fails verification.
    writeWorkspaceBotToFlock(flockHandle.flock, {
      ...bot,
      machineId: 'machine-host' as MachineId,
      ownerUserId: 'user-spoofed',
      isArchived: undefined,
      revision: bot.revision + 3,
    });
    const tamperedRes = await h.service.handleAction(h.coordinatorId, { kind: 'status' });
    expect(tamperedRes.ok).toBe(false);

    // Deleted session fails closed.
    writeWorkspaceBotToFlock(flockHandle.flock, {
      ...bot,
      machineId: 'machine-host' as MachineId,
      ownerUserId: 'user-owner',
      isArchived: undefined,
      revision: bot.revision + 4,
    });
    const origGetDocMeta = h.manager.repo.getDocMeta.bind(h.manager.repo);
    h.manager.repo.getDocMeta = async (docId) => {
      const rec = await origGetDocMeta(docId);
      return rec ? { ...rec, exists: false } : rec;
    };
    const deletedRes = await h.service.handleAction(h.coordinatorId, { kind: 'status' });
    expect(deletedRes).toMatchObject({ ok: false, error: expect.stringMatching(/unavailable/i) });
  });

  it('routes sealed remote machine/bot-triggers RPC end-to-end into BotTriggerService SQLite and secret store', async () => {
    const h = await createTriggerHarness({
      workspaceId: 'ws-remote-e2e' as WorkspaceId,
      machineId: 'machine-remote-host' as MachineId,
      userId: 'user-owner-e2e',
      coordinatorId: 'bot-remote-e2e' as SessionId,
      withFeishu: { validSecret: 'sec_remote_sealed_feishu' },
      start: true,
    });

    const createChannel = () => {
      const queued: LoroJsonStreamBatch[] = [];
      const waiters: Array<(b: LoroJsonStreamBatch) => void> = [];
      return {
        push(value: unknown) {
          const batch: LoroJsonStreamBatch = { messages: [value], nextOffset: '1', upToDate: true };
          const waiter = waiters.shift();
          if (waiter) waiter(batch);
          else queued.push(batch);
        },
        readJsonLive: async (
          _id: string,
          _state: unknown,
          onBatch: LoroJsonLiveBatchHandler,
          opts?: { signal?: AbortSignal }
        ) => {
          while (!opts?.signal?.aborted) {
            const batch =
              queued.shift() ??
              (await new Promise<LoroJsonStreamBatch>((resolve, reject) => {
                const onAbort = () => reject(new Error('aborted'));
                opts?.signal?.addEventListener('abort', onAbort, { once: true });
                waiters.push((next) => {
                  opts?.signal?.removeEventListener('abort', onAbort);
                  resolve(next);
                });
              }));
            await onBatch(batch);
          }
        },
      };
    };

    const reqCh = createChannel();
    const resCh = createChannel();
    const wireLog: unknown[] = [];
    const makeStream = (
      inCh: ReturnType<typeof createChannel>,
      outCh: ReturnType<typeof createChannel>
    ): LoroStreamsJsonStreamClient => ({
      ensureJsonStream: async () => {},
      appendJson: async (_id, value) => {
        wireLog.push(value);
        outCh.push(value);
        return '1';
      },
      readJsonLive: inCh.readJsonLive,
    });

    const noopLogger = { warn: () => {}, info: () => {}, debug: () => {}, error: () => {} };
    const fixedNow = 1_750_000_000_000;
    const issuedGrants = new Map<
      string,
      {
        subjectUserId: string;
        callerDeviceId: string;
        authGeneration: string;
        popPublicKey: string;
        expiresAt: number;
      }
    >();
    const makeSigner = (subjectUserId: string, signal: AbortSignal) =>
      createBotTriggersOwnerProofSigner({
        workspaceId: h.workspaceId,
        signal,
        getLoginToken: () => `login-${subjectUserId}`,
        now: () => fixedNow,
        issueIdentity: async (input) => {
          const authGeneration = randomUUID();
          const expiresAt = fixedNow + 600_000;
          const payload = Buffer.from(
            JSON.stringify({
              workspaceId: input.workspaceId,
              subjectUserId,
              callerDeviceId: input.callerDeviceId,
              authGeneration,
              popPublicKey: input.popPublicKey,
              expiresAt,
            }),
            'utf8'
          ).toString('base64url');
          const grantToken = `rpc-identity-v1.${payload}.${'A'.repeat(43)}`;
          issuedGrants.set(grantToken, {
            subjectUserId,
            callerDeviceId: input.callerDeviceId,
            authGeneration,
            popPublicKey: input.popPublicKey,
            expiresAt,
          });
          return { callerDeviceId: input.callerDeviceId, authGeneration, grantToken, expiresAt };
        },
      });
    const abort = new AbortController();
    const ownerSigner = makeSigner(h.userId, abort.signal);
    const colleagueSigner = makeSigner('user-shared-colleague', abort.signal);

    const server = new LoroStreamsMachineRpcServer({
      logger: noopLogger,
      workspaceId: h.workspaceId,
      machineId: h.machineId,
      now: () => fixedNow,
      streamClient: makeStream(reqCh, resCh),
      getMachineStatus: async () => {
        throw new Error('unused');
      },
      refreshMachineAcpCapabilities: async () => {
        throw new Error('unused');
      },
      controlBotTriggers: async (operation, meta) => {
        const verified = await verifyBotTriggersOwnerProof({
          workspaceId: h.workspaceId,
          machineId: h.machineId,
          expectedOwnerUserId: h.userId,
          requestId: meta.requestId,
          runtimeNonce: meta.runtimeNonce,
          ownerSessionId: operation.sessionId,
          operation,
          authorize: async (req) => {
            const grant = issuedGrants.get(req.grantToken);
            if (!grant) return null;
            return { allowed: true, ...grant, replyKey: Buffer.alloc(32, 7).toString('base64url') };
          },
          signal: meta.signal,
          now: () => fixedNow,
        });
        if (!verified.ok) {
          return {
            type: 'session/bot-triggers_response',
            sessionId: operation.sessionId,
            ok: false,
            error: verified.error,
          };
        }
        return await dispatchBotTriggersAction(
          h.service,
          { sessionId: operation.sessionId, action: operation.action },
          { actorUserId: verified.subjectUserId }
        );
      },
    });
    const client = new LoroStreamsMachineRpcClient({
      workspaceId: h.workspaceId,
      machineId: h.machineId,
      now: () => fixedNow,
      streamClient: makeStream(resCh, reqCh),
    });

    const callSealed = async (
      action: import('@lody/shared').BotTriggerAction,
      signer: BotTriggersOwnerProofSigner = ownerSigner
    ) => {
      const requestId = randomUUID();
      const prepared = await client.requestMachineBotTriggers({
        action: 'prepare',
        requestId,
        rpcSecretVersion: 2 as const,
      });
      if (prepared?.success !== true || prepared.action !== 'prepare') {
        throw new Error('prepare failed');
      }
      const context = JSON.stringify([
        'machine/bot-triggers',
        h.workspaceId,
        h.machineId,
        requestId,
        prepared.runtimeNonce,
      ]);
      const operation = { sessionId: h.coordinatorId, action };
      const ownerProof = await signer({
        workspaceId: h.workspaceId,
        machineId: h.machineId,
        requestId,
        runtimeNonce: prepared.runtimeNonce,
        operation,
      });
      const recipient = await createRpcSecretRecipient();
      try {
        const executed = await client.requestMachineBotTriggers({
          action: 'execute',
          requestId,
          runtimeNonce: prepared.runtimeNonce,
          operationEnvelope: await encryptRpcSecret(
            prepared.operationPublicKey,
            JSON.stringify({ ...operation, ownerProof }),
            context
          ),
          responseKey: recipient.publicKey,
        });
        if (executed?.success !== true || executed.action !== 'execute') {
          throw new Error('execute failed');
        }
        return (
          JSON.parse(await recipient.decrypt(executed.resultEnvelope, context)) as {
            result: import('@lody/shared').SessionBotTriggersResponse;
          }
        ).result;
      } finally {
        recipient.dispose();
      }
    };

    await server.start();
    try {
      // A shared-workspace non-owner cannot configure or read connectors over ordinary Streams.
      const nonOwnerRes = await callSealed(
        {
          kind: 'connection_upsert',
          payload: makeFeishuConnectionPayload({
            connectionId: 'conn_e2e_colleague',
            appSecret: 'sec_colleague_blocked',
          }),
        },
        colleagueSigner
      );
      expect(nonOwnerRes).toMatchObject({
        ok: false,
        error: expect.stringMatching(/Only the Bot owner/i),
      });
      expect(await h.secretStore.get('conn_e2e_colleague')).toBeNull();

      const connectRes = await callSealed({
        kind: 'connection_upsert',
        payload: makeFeishuConnectionPayload({
          connectionId: 'conn_e2e_1',
          appSecret: 'sec_remote_sealed_feishu',
        }),
      });
      expect(connectRes).toMatchObject({ ok: true, connectionId: 'conn_e2e_1' });
      expect(await h.secretStore.get('conn_e2e_1')).toEqual({
        appSecret: 'sec_remote_sealed_feishu',
      });

      const enableRes = await callSealed({
        kind: 'upsert',
        payload: {
          triggerId: 'trg_e2e_cron',
          title: 'Remote E2E Digest',
          enabled: true,
          config: {
            pluginId: 'schedule',
            trigger: { kind: 'cron', expression: '0 9 * * *', timeZone: 'Asia/Singapore' },
          },
          instruction: 'Send morning digest',
          policy: { mode: 'auto_delegate', maxChildrenPerRun: 2 },
        },
      });
      expect(enableRes).toMatchObject({ ok: true, triggerId: 'trg_e2e_cron' });

      const statusRes = await callSealed({ kind: 'status' });
      expect(statusRes.ok).toBe(true);
      expect(statusRes.connections?.map((c) => c.id)).toEqual(['conn_e2e_1']);
      expect(statusRes.triggers?.map((t) => t.id)).toEqual(['trg_e2e_cron']);

      // Secrets and trigger titles never appear in plaintext on the stream wire.
      const wireTranscript = JSON.stringify(wireLog);
      expect(wireTranscript).not.toContain('sec_remote_sealed_feishu');
      expect(wireTranscript).not.toContain('Remote E2E Digest');

      // Moving the Bot away fails closed over remote RPC too.
      const flockHandle = await h.manager.repo.openFlockDoc!(getWorkspaceFlockDocId(h.workspaceId));
      const bot = readWorkspaceBotFromFlock(flockHandle.flock, h.botId)!;
      writeWorkspaceBotToFlock(flockHandle.flock, {
        ...bot,
        machineId: 'machine-moved-elsewhere' as MachineId,
        revision: bot.revision + 1,
      });
      const movedRes = await callSealed({ kind: 'status' });
      expect(movedRes).toMatchObject({
        ok: false,
        error: expect.stringMatching(/another machine/i),
      });
    } finally {
      abort.abort();
      client.stop();
      server.stop();
    }
  });
});
