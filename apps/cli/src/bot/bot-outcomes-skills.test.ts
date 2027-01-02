import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  BOT_BUDGET_VERSION,
  BOT_METRIC_VERSION,
  buildMetricBudgetSubjectRef,
  buildMetricProposalSubjectRef,
  createAgentInboxCardDoc,
  derivePrimaryBotId,
  getSessionRoomId,
  type BotId,
  type MachineId,
  type SessionId,
  type WorkspaceId,
} from '@lody/shared';
import { checkBotBudgetForDispatch, recordBotBudgetUsageInRepo } from './bot-budget-guard';
import {
  mutateBotBudgetsInRepo,
  readBotBudgetsFromRepo,
  readBotMetricsFromRepo,
  upsertBotInboxCardInRepo,
  upsertBotMetricInRepo,
} from './bot-catalog';
import { BotInboxService } from './bot-inbox-service';
import { invokeBotSkill, listBotSkills, searchBotSkills } from './bot-skills-service';
import {
  BOT_METRIC_TOOL_NAME,
  BOT_REPORT_BLOCKER_TOOL_NAME,
  BOT_SKILLS_TOOL_NAME,
  isToolAllowedForBotExposure,
} from './bot-tools-policy';
import { LoroDocumentManager } from '@/lib/loro/doc';
import { loadEnv } from '@/utils/const';
import type { Logger } from '@/utils/logger';
import { bindTestPresenceApplication } from '../../tests/presence-application-fixture';

const createSilentLogger = (): Logger => ({
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
  trace: () => {},
  success: () => {},
  setLevel: () => {},
  setDebug: () => {},
  child: () => createSilentLogger(),
  close: async () => {},
});

describe('Bot outcomes, budget guard, and two-stage skills', () => {
  const workspaceId = 'ws-bot-outcomes' as WorkspaceId;
  const machineId = 'machine-bot-outcomes' as MachineId;
  const userId = 'user-owner';
  const botId: BotId = derivePrimaryBotId(workspaceId, userId);
  const sessionId = 'sess-bot-outcomes' as SessionId;

  let tempDir: string;
  let originalEnv: NodeJS.ProcessEnv;
  let presenceApp: ReturnType<typeof bindTestPresenceApplication>;
  let manager: LoroDocumentManager;

  beforeEach(async () => {
    originalEnv = { ...process.env };
    presenceApp = bindTestPresenceApplication(createSilentLogger());
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lody-bot-outcomes-'));
    process.env.LODY_DATA_DIR = path.join(tempDir, '.lody');
    delete process.env.LODY_NATIVE_WORKSPACE_META;
    loadEnv();
    manager = await LoroDocumentManager.create(workspaceId, userId, createSilentLogger(), {
      keepWorkspaceCatalogJoined: true,
    });
    await manager.getOrCreateSessionDoc(sessionId);
    await manager.repo.upsertDocMeta(getSessionRoomId(sessionId), {
      id: sessionId,
      workspaceId,
      machineId,
      userId,
      title: 'Primary Bot',
      cliType: 'builtin',
      agentType: 'sorbet',
      bot: { version: 1, botId },
      createdAt: 1000,
      updatedAt: 1000,
    } as never);
  });

  afterEach(async () => {
    await manager?.cleanUp({ fast: true });
    await presenceApp?.closeLegacy();
    process.env = originalEnv;
    loadEnv();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it('enforces tool exposure matrix for metric, blocker, and skills tools', () => {
    expect(isToolAllowedForBotExposure('owner_primary', BOT_METRIC_TOOL_NAME)).toBe(true);
    expect(isToolAllowedForBotExposure('owner_specialist', BOT_METRIC_TOOL_NAME)).toBe(true);
    expect(isToolAllowedForBotExposure('bot_child', BOT_METRIC_TOOL_NAME)).toBe(false);
    expect(isToolAllowedForBotExposure('bot_child', BOT_REPORT_BLOCKER_TOOL_NAME)).toBe(true);
    expect(isToolAllowedForBotExposure('bot_child', BOT_SKILLS_TOOL_NAME)).toBe(true);
    expect(isToolAllowedForBotExposure('collab_request', BOT_METRIC_TOOL_NAME)).toBe(false);
    expect(isToolAllowedForBotExposure('collab_request', BOT_REPORT_BLOCKER_TOOL_NAME)).toBe(false);
    expect(isToolAllowedForBotExposure('collab_request', BOT_SKILLS_TOOL_NAME)).toBe(false);
  });

  it('settles metric_proposal and metric_budget cards through BotInboxService and enforces dispatch budget', async () => {
    let now = 1_700_000_000_000;
    const inbox = new BotInboxService({
      workspaceId,
      machineId,
      userId,
      manager,
      logger: createSilentLogger(),
      now: () => now,
    });

    // 1. Seed a proposed metric + Needs-you proposal card.
    const metricId = 'metric_build_ms';
    await upsertBotMetricInRepo(manager.repo, workspaceId, botId, metricId, () => ({
      v: BOT_METRIC_VERSION,
      id: metricId,
      botId,
      sourceSessionId: sessionId,
      name: 'Build duration',
      unit: 's',
      direction: 'lower_is_better',
      target: 30,
      cadence: 'daily',
      status: 'proposed',
      readings: [],
      opportunityPlan: [],
      proposalCardId: 'card_metric_build_ms',
      createdAt: now,
      updatedAt: now,
    }));
    const metricCard = createAgentInboxCardDoc({
      id: 'card_metric_build_ms',
      forUserId: userId,
      botId,
      sourceSessionId: sessionId,
      kind: 'decision',
      title: 'Track metric: Build duration',
      summary: 'Target 30 s',
      subjectRef: buildMetricProposalSubjectRef(metricId),
      options: [
        { id: 'track', label: 'Track metric', recommended: true },
        { id: 'dismiss', label: 'Dismiss' },
      ],
      createdAt: now,
    });
    await upsertBotInboxCardInRepo(
      manager.repo,
      workspaceId,
      userId,
      metricCard.id,
      () => metricCard
    );

    const trackRes = await inbox.handleAction(sessionId, {
      cardId: metricCard.id,
      kind: 'resolve',
      optionId: 'track',
    });
    expect(trackRes.ok).toBe(true);
    const metricsAfterTrack = await readBotMetricsFromRepo(manager.repo, workspaceId, botId);
    expect(metricsAfterTrack[metricId]?.status).toBe('tracking');

    // 2. Seed a pending budget proposal + Needs-you card, approve with an edited USD cap ($5).
    const budgetId = 'budget_1';
    await mutateBotBudgetsInRepo(manager.repo, workspaceId, botId, (_existing, write) => {
      write({
        v: BOT_BUDGET_VERSION,
        id: budgetId,
        botId,
        sourceSessionId: sessionId,
        revision: 1,
        status: 'pending',
        budgetUsd: 20,
        cycle: 'weekly',
        reason: 'Weekly cap',
        spentUsd: 0,
        spentTokens: 0,
        proposalCardId: 'card_budget_1',
        createdAt: now,
        updatedAt: now,
      });
    });
    const budgetCard = createAgentInboxCardDoc({
      id: 'card_budget_1',
      forUserId: userId,
      botId,
      sourceSessionId: sessionId,
      kind: 'approval',
      title: 'Approve budget: $20 (weekly)',
      summary: 'Weekly cap',
      subjectRef: buildMetricBudgetSubjectRef(budgetId),
      options: [
        { id: 'approve', label: 'Approve budget', recommended: true },
        { id: 'decline', label: 'Not now' },
      ],
      createdAt: now,
    });
    await upsertBotInboxCardInRepo(
      manager.repo,
      workspaceId,
      userId,
      budgetCard.id,
      () => budgetCard
    );

    const approveRes = await inbox.handleAction(sessionId, {
      cardId: budgetCard.id,
      kind: 'resolve',
      optionId: 'approve',
      note: JSON.stringify({ budgetUsd: 5 }),
    });
    expect(approveRes.ok).toBe(true);

    const budgetsAfter = await readBotBudgetsFromRepo(manager.repo, workspaceId, botId);
    expect(budgetsAfter[budgetId]?.status).toBe('approved');
    expect(budgetsAfter[budgetId]?.budgetUsd).toBe(5);

    // 3. Before spend -> dispatch allowed; after $5 spend -> blocked; after 8 days -> weekly cycle resets!
    expect((await checkBotBudgetForDispatch({ manager, workspaceId, botId, now })).allowed).toBe(
      true
    );

    await recordBotBudgetUsageInRepo({
      manager,
      workspaceId,
      botId,
      deltaUsd: 5.2,
      deltaTokens: 12_000,
      now: now + 1000,
    });
    const exhaustedCheck = await checkBotBudgetForDispatch({
      manager,
      workspaceId,
      botId,
      now: now + 2000,
    });
    expect(exhaustedCheck.allowed).toBe(false);
    expect(exhaustedCheck.reason).toContain('$5.00');

    const rolledOverCheck = await checkBotBudgetForDispatch({
      manager,
      workspaceId,
      botId,
      now: now + 8 * 24 * 60 * 60 * 1000,
    });
    expect(rolledOverCheck.allowed).toBe(true);
  });

  it('discovers bundled + project SKILL.md via two-stage search and loads instructions on invoke', async () => {
    const projectRoot = path.join(tempDir, 'sample-repo');
    const skillDir = path.join(projectRoot, '.agents', 'skills', 'release-check');
    await fs.mkdir(skillDir, { recursive: true });
    await fs.writeFile(
      path.join(skillDir, 'SKILL.md'),
      [
        '---',
        'name: release-check',
        'description: Verify release artifacts and changelog before publishing',
        '---',
        '# Release Checklist',
        '1. Check changelog',
        '2. Verify checksums',
      ].join('\n'),
      'utf8'
    );

    const listed = await listBotSkills({ sessionId, source: 'bundled' });
    expect(listed.skills.some((s) => s.name === 'lody-connectors')).toBe(true);

    const searched = await searchBotSkills({
      sessionId,
      query: 'release changelog',
      projectPath: projectRoot,
    });
    expect(searched.matches[0]?.name).toBe('release-check');
    expect(searched.matches[0]?.source).toBe('project');
    // Metadata only: no instructions field leaked in search results.
    expect('instructions' in (searched.matches[0] as unknown as Record<string, unknown>)).toBe(
      false
    );

    const invoked = await invokeBotSkill({ sessionId, skill: 'release-check' });
    expect(invoked.activeSkill.name).toBe('release-check');
    expect(invoked.instructions).toContain('Verify checksums');
    // Remembers active skill on subsequent search calls.
    const searchedAgain = await searchBotSkills({ sessionId, query: 'connectors' });
    expect(searchedAgain.activeSkill?.name).toBe('release-check');
    expect(getSessionRoomId(sessionId)).toContain(sessionId);
  });
});
