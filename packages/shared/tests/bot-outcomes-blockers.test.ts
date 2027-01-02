import { describe, expect, it } from 'vitest';
import {
  BOT_BLOCKER_VERSION,
  BOT_BOARD_VERSION,
  BOT_BUDGET_VERSION,
  BOT_METRIC_VERSION,
  SystemNoticeSchema,
  buildMetricBudgetSubjectRef,
  buildMetricProposalSubjectRef,
  createDefaultBoardStatuses,
  evaluateBotBudgetCap,
  isReservedBotBoardFolderLabel,
  normalizeBotBlockerDoc,
  normalizeBotBudgetDoc,
  normalizeBotMetricDoc,
  parseMetricBudgetSubjectRef,
  parseMetricProposalSubjectRef,
  readBotBlockersFromBotFlock,
  readBotBudgetsFromBotFlock,
  readBotMetricsFromBotFlock,
  resolveBotBoardFolderProjection,
  resolveBotBudgetState,
  selectPrunableBotBlockerIds,
  writeBotBlockerToBotFlock,
  writeBotBudgetToBotFlock,
  writeBotMetricToBotFlock,
  type BotBlockerDoc,
  type BotBoardDoc,
  type BotBudgetDoc,
  type BotFlockScanRow,
  type BotId,
  type BotMetricDoc,
  type BotTicketDoc,
  type SessionId,
} from '../src';

function createMemoryFlock() {
  const rows = new Map<string, { key: readonly string[]; value: unknown }>();
  return {
    scan(options?: { readonly prefix?: readonly unknown[] }): Iterable<BotFlockScanRow> {
      const prefix = options?.prefix ?? [];
      return Array.from(rows.values()).filter(
        (entry) =>
          entry.key.length >= prefix.length &&
          prefix.every((segment, index) => entry.key[index] === segment)
      );
    },
    set(key: readonly string[], value: unknown) {
      rows.set(JSON.stringify(key), { key, value });
    },
    delete(key: readonly string[]) {
      rows.delete(JSON.stringify(key));
    },
    commit() {},
  };
}

describe('Bot outcomes, budgets, and blockers', () => {
  const botId = 'bot:primary:ws-1:user-1' as BotId;
  const sessionId = 'sess-bot-1' as SessionId;

  it('normalizes metrics, parses subjectRefs, and round-trips through Bot Flock', () => {
    const flock = createMemoryFlock();
    const metric: BotMetricDoc = {
      v: BOT_METRIC_VERSION,
      id: 'metric_ci_p90',
      botId,
      sourceSessionId: sessionId,
      name: 'Required PR CI p90',
      unit: 's',
      direction: 'lower_is_better',
      target: 300,
      cadence: 'daily',
      info: '90th percentile required check time',
      status: 'proposed',
      readings: [
        {
          id: 'r2',
          value: 410,
          recordedAt: 2000,
          sourcePrUrl: 'https://github.com/org/repo/pull/12',
        },
        { id: 'r1', value: 474, recordedAt: 1000, note: 'baseline' },
      ],
      opportunityPlan: [
        {
          title: 'Cache pnpm store',
          estimatedImpact: '-90s',
          estimatedCostUsd: 2.5,
          status: 'proposed',
        },
      ],
      proposalCardId: 'card_metric_1',
      createdAt: 1000,
      updatedAt: 2000,
    };

    expect(parseMetricProposalSubjectRef(buildMetricProposalSubjectRef(metric.id))).toBe(metric.id);
    expect(parseMetricBudgetSubjectRef(buildMetricBudgetSubjectRef('budget_1'))).toBe('budget_1');

    expect(writeBotMetricToBotFlock(flock, metric)).toBe(true);
    const read = readBotMetricsFromBotFlock(flock);
    expect(read[metric.id]?.readings.map((r) => r.id)).toEqual(['r1', 'r2']);
    expect(read[metric.id]?.opportunityPlan).toHaveLength(1);
    expect(normalizeBotMetricDoc({ ...metric, direction: 'invalid' })).toBeUndefined();
  });

  it('evaluates USD/token budget caps with weekly/monthly cycle rollover and revision precedence', () => {
    const flock = createMemoryFlock();
    const baseTime = 1_700_000_000_000;
    const oldApproved: BotBudgetDoc = {
      v: BOT_BUDGET_VERSION,
      id: 'budget_1',
      botId,
      revision: 1,
      status: 'approved',
      budgetUsd: 10,
      budgetTokens: 500_000,
      cycle: 'weekly',
      reason: 'Weekly CI optimization budget',
      cycleStartedAt: baseTime,
      spentUsd: 10,
      spentTokens: 100_000,
      createdAt: baseTime,
      updatedAt: baseTime,
      approvedAt: baseTime,
    };
    const pendingTopUp: BotBudgetDoc = {
      v: BOT_BUDGET_VERSION,
      id: 'budget_2',
      botId,
      revision: 2,
      status: 'pending',
      budgetUsd: 25,
      cycle: 'weekly',
      reason: 'Need more headroom',
      spentUsd: 0,
      spentTokens: 0,
      createdAt: baseTime + 1000,
      updatedAt: baseTime + 1000,
    };

    writeBotBudgetToBotFlock(flock, oldApproved);
    writeBotBudgetToBotFlock(flock, pendingTopUp);
    const loaded = Object.values(readBotBudgetsFromBotFlock(flock));
    const state = resolveBotBudgetState(loaded);
    expect(state.approved?.id).toBe('budget_1');
    expect(state.pending?.id).toBe('budget_2');
    expect(state.maxRevision).toBe(2);

    // Within current weekly cycle -> exhausted on USD cap.
    const withinCycle = evaluateBotBudgetCap(state.approved, baseTime + 2 * 24 * 60 * 60 * 1000);
    expect(withinCycle.exhausted).toBe(true);
    expect(withinCycle.cycleRolledOver).toBe(false);
    expect(withinCycle.remainingUsd).toBe(0);

    // After 7 days -> weekly cycle rolls over and spend resets.
    const nextCycle = evaluateBotBudgetCap(state.approved, baseTime + 8 * 24 * 60 * 60 * 1000);
    expect(nextCycle.exhausted).toBe(false);
    expect(nextCycle.cycleRolledOver).toBe(true);
    expect(nextCycle.effectiveSpentUsd).toBe(0);
    expect(nextCycle.remainingUsd).toBe(10);

    expect(
      normalizeBotBudgetDoc({ ...oldApproved, budgetUsd: undefined, budgetTokens: undefined })
    ).toBeUndefined();
  });

  it('normalizes blockers, classifies vm-failure/notifyUser, and prunes oldest entries', () => {
    const flock = createMemoryFlock();
    const blocker = normalizeBotBlockerDoc({
      v: BOT_BLOCKER_VERSION,
      id: 'blk_1',
      botId,
      sourceSessionId: sessionId,
      headline: 'Sandbox SSH timed out\nrepeatedly',
      category: 'devin_runtime',
      impact: 'hard_blocked',
      severity: 'high',
      tags: ['VM-Failure', 'ssh-timeout'],
      createdAt: 1000,
    });
    expect(blocker).toBeDefined();
    expect(blocker?.category).toBe('agent_runtime');
    expect(blocker?.headline).toBe('Sandbox SSH timed out repeatedly');
    expect(blocker?.notifyUser).toBe(true);
    expect(blocker?.vmFailure).toBe(true);
    expect(blocker?.tags).toEqual(['vm-failure', 'ssh-timeout']);

    writeBotBlockerToBotFlock(flock, blocker!);
    expect(readBotBlockersFromBotFlock(flock)['blk_1']?.vmFailure).toBe(true);

    const many: Record<string, BotBlockerDoc> = {
      a: { ...blocker!, id: 'a', createdAt: 100 },
      b: { ...blocker!, id: 'b', createdAt: 300 },
      c: { ...blocker!, id: 'c', createdAt: 200 },
    };
    expect(selectPrunableBotBlockerIds(many, 2)).toEqual(['a']);
  });

  it('validates all 6 new Bot system_notice wire schemas strictly', () => {
    expect(
      SystemNoticeSchema.safeParse({
        type: 'system_notice',
        name: 'bot_metric_card',
        meta: {
          metricId: 'm1',
          metricName: 'CI duration',
          unit: 's',
          direction: 'lower_is_better',
          target: 300,
          cadence: 'daily',
          createdAt: 1000,
        },
      }).success
    ).toBe(true);

    expect(
      SystemNoticeSchema.safeParse({
        type: 'system_notice',
        name: 'bot_budget_proposal',
        meta: {
          budgetId: 'b1',
          revision: 1,
          budgetUsd: 20,
          cycle: 'monthly',
          reason: 'Monthly cap',
          createdAt: 1000,
        },
      }).success
    ).toBe(true);

    expect(
      SystemNoticeSchema.safeParse({
        type: 'system_notice',
        name: 'bot_report_blocker',
        meta: {
          blockerId: 'blk1',
          headline: 'Runner crashed',
          category: 'agent_runtime',
          impact: 'hard_blocked',
          severity: 'high',
          tags: ['vm-failure'],
          notifyUser: true,
          vmFailure: true,
          createdAt: 1000,
        },
      }).success
    ).toBe(true);

    expect(
      SystemNoticeSchema.safeParse({
        type: 'system_notice',
        name: 'bot_skill_searched',
        meta: { query: 'connector', resultsCount: 2, createdAt: 1000 },
      }).success
    ).toBe(true);

    expect(
      SystemNoticeSchema.safeParse({
        type: 'system_notice',
        name: 'bot_skills_listed',
        meta: { count: 4, source: 'all', createdAt: 1000 },
      }).success
    ).toBe(true);

    expect(
      SystemNoticeSchema.safeParse({
        type: 'system_notice',
        name: 'bot_skill_activated',
        meta: { skillName: 'lody-connectors', source: 'bundled', createdAt: 1000 },
      }).success
    ).toBe(true);

    // Unknown fields fail strict validation.
    expect(
      SystemNoticeSchema.safeParse({
        type: 'system_notice',
        name: 'bot_skill_searched',
        meta: { query: 'connector', resultsCount: 2, createdAt: 1000, extra: true },
      }).success
    ).toBe(false);
  });

  it('projects Bot Board folders in order, rejects reserved Done label, and prefers active over completed tickets', () => {
    expect(isReservedBotBoardFolderLabel('Done')).toBe(true);
    expect(isReservedBotBoardFolderLabel('  done  ')).toBe(true);
    expect(isReservedBotBoardFolderLabel('Auth')).toBe(false);

    const botId = 'bot:primary:ws1:u1' as BotId;
    const board: BotBoardDoc = {
      v: BOT_BOARD_VERSION,
      id: 'brd_1',
      botId,
      name: 'Main',
      statuses: createDefaultBoardStatuses(),
      folders: [
        { id: 'fld_auth', label: 'Auth', icon: '🔐' },
        { id: 'fld_ui', label: 'UI Polish', icon: '🎨' },
        { id: 'fld_done', label: 'Done' },
      ],
      createdAt: 100,
      updatedAt: 100,
    };
    const tickets: Record<string, BotTicketDoc> = {
      t1: {
        v: BOT_BOARD_VERSION,
        id: 't1',
        boardId: 'brd_1',
        botId,
        statusId: 'done',
        folderId: 'fld_auth',
        title: 'Old completed ticket',
        description: '',
        statusUpdates: [],
        prerequisiteIds: [],
        sessionId: 'sess-1' as SessionId,
        dispatchState: 'claimed',
        createdAt: 100,
        updatedAt: 500,
      },
      t2: {
        v: BOT_BOARD_VERSION,
        id: 't2',
        boardId: 'brd_1',
        botId,
        statusId: 'in_progress',
        folderId: 'fld_ui',
        title: 'Active UI ticket',
        description: '',
        statusUpdates: [],
        prerequisiteIds: [],
        sessionId: 'sess-1' as SessionId,
        dispatchState: 'claimed',
        createdAt: 200,
        updatedAt: 300,
      },
    };

    const projection = resolveBotBoardFolderProjection({ brd_1: board }, tickets);
    expect(projection.folders.map((f) => f.id)).toEqual(['fld_auth', 'fld_ui']);
    expect(projection.folderIdBySessionId.get('sess-1')).toBe('fld_ui');
    expect(projection.primaryTicketBySessionId.get('sess-1')?.id).toBe('t2');
    expect(projection.defaultBoardId).toBe('brd_1');
  });
});
