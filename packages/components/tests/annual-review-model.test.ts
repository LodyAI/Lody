import { describe, expect, it } from 'vitest';
import type { SessionTurn } from '@lody/shared/session-data';
import {
  buildAnnualReviewModel,
  buildSampleAnnualReviewModel,
  extractTurnSampleFromHistory,
  toLocalDateKey,
  type AnnualReviewSessionInput,
  type AnnualReviewTurnSample,
} from '../src/lib/annual-review';

function localTs(year: number, monthZeroBased: number, day: number, hour = 12, minute = 0): number {
  return new Date(year, monthZeroBased, day, hour, minute, 0, 0).getTime();
}

describe('buildAnnualReviewModel', () => {
  it('builds leap-year and standard-year calendars, filters boundaries, and computes streaks with injected now', () => {
    const leapSessions: AnnualReviewSessionInput[] = [
      {
        id: 's-2023',
        createdAt: localTs(2023, 11, 20, 10),
        machineId: 'm1',
        cliType: 'builtin',
        agentType: 'claude',
      },
      {
        id: 's-cross-year',
        createdAt: localTs(2023, 11, 31, 23),
        lastMessageAt: localTs(2024, 0, 2, 10),
        machineId: 'm1',
        cliType: 'builtin',
        agentType: 'claude',
        diffStats: { allChange: { add: 40, del: 10 } },
      },
      {
        id: 's-feb-leap',
        createdAt: localTs(2024, 1, 29, 14),
        lastMessageAt: localTs(2024, 1, 29, 15),
        machineId: 'm1',
        cliType: 'builtin',
        agentType: 'claude',
      },
      {
        id: 's-streak-1',
        createdAt: localTs(2024, 5, 10, 9),
        machineId: 'm1',
        cliType: 'builtin',
        agentType: 'claude',
      },
      {
        id: 's-streak-2',
        createdAt: localTs(2024, 5, 11, 9),
        machineId: 'm1',
        cliType: 'builtin',
        agentType: 'claude',
      },
      {
        id: 's-streak-3',
        createdAt: localTs(2024, 5, 12, 9),
        machineId: 'm1',
        cliType: 'builtin',
        agentType: 'claude',
      },
    ];

    const leapModel = buildAnnualReviewModel({
      year: 2024,
      workspaceName: 'Core',
      sessions: leapSessions,
      now: new Date(2024, 5, 12, 20, 0, 0),
    });

    expect(leapModel.calendar.days).toHaveLength(366);
    expect(leapModel.calendar.days.some((d) => d.date === '2024-02-29' && d.sessions === 1)).toBe(
      true
    );
    expect(leapModel.summary.totalSessions).toBe(5);
    expect(leapModel.availableYears).toEqual([2024, 2023]);
    expect(leapModel.calendar.activeDays).toBe(5);
    expect(leapModel.calendar.longestStreak).toBe(3);
    expect(leapModel.calendar.currentStreak).toBe(3);

    const standardModel = buildAnnualReviewModel({
      year: 2026,
      sessions: [
        {
          id: 's-2026-a',
          createdAt: localTs(2026, 11, 16, 11),
          machineId: 'm1',
          cliType: 'builtin',
          agentType: 'claude',
        },
        {
          id: 's-2026-b',
          createdAt: localTs(2026, 11, 17, 11),
          machineId: 'm1',
          cliType: 'builtin',
          agentType: 'claude',
        },
      ],
      now: new Date(2026, 11, 18, 9, 0, 0),
    });

    expect(standardModel.calendar.days).toHaveLength(365);
    // Today (Dec 18) has no activity yet, so streak continues from yesterday (Dec 17 -> Dec 16).
    expect(standardModel.calendar.currentStreak).toBe(2);
    expect(standardModel.calendar.longestStreak).toBe(2);
  });

  it('aggregates diffStats, record-shaped SessionProjectRun members, PRs, repos, fleet, and overlap concurrency', () => {
    const t0 = localTs(2026, 4, 15, 22, 0);
    const sessions: AnnualReviewSessionInput[] = [
      {
        id: 'parent-1',
        title: 'Main orchestration',
        createdAt: t0,
        lastMessageAt: t0 + 30 * 60_000,
        machineId: 'mac-1',
        cliType: 'builtin',
        agentType: 'claude',
        lastModel: { modelId: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5 (recommended)' },
        isWorktree: true,
        repoFullName: 'LodyAI/lody',
        diffStats: { allChange: { add: 120, del: 30 } },
        pullRequests: [
          { url: 'https://github.com/LodyAI/lody/pull/1', status: 'merged' },
          { url: 'https://github.com/LodyAI/lody/pull/2', status: 'open' },
        ],
      },
      {
        id: 'child-1',
        title: 'Parallel worker A',
        createdAt: t0 + 60_000,
        lastMessageAt: t0 + 25 * 60_000,
        machineId: 'linux-1',
        cliType: 'builtin',
        agentType: 'codex',
        parentSessionId: 'parent-1',
        lastModel: { modelId: 'gpt-5-codex', name: 'GPT-5 Codex' },
        isWorktree: true,
        projectRun: {
          members: {
            m1: { repoFullName: 'loro-dev/loro', diff: { add: 80, del: 20 } },
            m2: { repoFullName: 'LodyAI/lody', diff: { add: 50, del: 10 } },
          },
        },
        mergedPrs: 2,
        openPrs: 1,
        totalPrs: 3,
      },
      {
        id: 'child-2',
        title: 'Parallel worker B',
        createdAt: t0 + 120_000,
        lastMessageAt: t0 + 20 * 60_000,
        machineId: 'linux-1',
        cliType: 'registry',
        agentType: 'opencode',
        openedBySessionId: 'parent-1',
        scheduleId: 'sched-nightly',
        isArchived: true,
        repoFullName: 'LodyAI/lody',
        diffStats: { allChange: { add: 300, del: 50 } },
      },
    ];

    const turnSamples = new Map<string, AnnualReviewTurnSample>([
      [
        'parent-1',
        {
          sessionId: 'parent-1',
          turnTimestampsMs: [t0 + 60_000, localTs(2026, 4, 15, 23, 30)],
          intervals: [{ startMs: t0 + 60_000, endMs: t0 + 20 * 60_000 }],
          agentActiveMs: 18 * 60_000,
          turnCount: 2,
          inputTokens: 1_000,
          outputTokens: 500,
          cacheReadTokens: 2_000,
          costUsd: 0.45,
          tools: { Read: 3 },
          mcpServers: { lody: 1 },
          skills: { 'better-ui': 1 },
          shellCommands: 2,
          quotesUsed: 1,
          contextCompactions: 1,
          permissionApprovals: 1,
          subagentRuns: 2,
        },
      ],
      [
        'child-1',
        {
          sessionId: 'child-1',
          turnTimestampsMs: [t0 + 2 * 60_000],
          intervals: [{ startMs: t0 + 2 * 60_000, endMs: t0 + 15 * 60_000 }],
          agentActiveMs: 12 * 60_000,
          turnCount: 1,
          inputTokens: 400,
          outputTokens: 200,
          cacheReadTokens: 100,
          costUsd: null,
          tools: { Edit: 2 },
          mcpServers: {},
          skills: {},
          shellCommands: 1,
          quotesUsed: 0,
          contextCompactions: 0,
          permissionApprovals: 0,
          subagentRuns: 0,
        },
      ],
      [
        'child-2',
        {
          sessionId: 'child-2',
          turnTimestampsMs: [t0 + 3 * 60_000, localTs(2026, 4, 16, 1, 10)],
          intervals: [{ startMs: t0 + 3 * 60_000, endMs: t0 + 10 * 60_000 }],
          agentActiveMs: 6 * 60_000,
          turnCount: 2,
          inputTokens: 200,
          outputTokens: 100,
          cacheReadTokens: 50,
          costUsd: 0.15,
          tools: {},
          mcpServers: {},
          skills: {},
          shellCommands: 0,
          quotesUsed: 0,
          contextCompactions: 0,
          permissionApprovals: 0,
          subagentRuns: 0,
        },
      ],
    ]);

    const model = buildAnnualReviewModel({
      year: 2026,
      workspaceName: 'Studio',
      sessions,
      machineNames: new Map([
        ['mac-1', 'MacBook Pro M4'],
        ['linux-1', 'Studio Linux'],
      ]),
      turnSamples,
      now: new Date(2026, 11, 18),
    });

    expect(model.summary.linesAdded).toBe(120 + 80 + 50 + 300);
    expect(model.summary.linesRemoved).toBe(30 + 20 + 10 + 50);
    expect(model.summary.linesChanged).toBe(660);
    expect(model.summary.mergedPrs).toBe(3);
    expect(model.summary.openPrs).toBe(2);
    expect(model.summary.totalPrs).toBe(5);
    expect(model.summary.delegatedSessions).toBe(2);
    expect(model.summary.rootSessions).toBe(2); // child-2 uses openedBySessionId without parentSessionId
    expect(model.summary.scheduledSessions).toBe(1);
    expect(model.summary.worktreeSessions).toBe(2);
    expect(model.summary.archivedSessions).toBe(1);
    expect(model.summary.peakConcurrency).toBe(3);
    expect(model.summary.totalTokens).toBe(1_600 + 800 + 2_150);
    expect(model.summary.cacheReadTokens).toBe(2_150);
    expect(model.summary.estimatedCostUsd).toBeCloseTo(0.6, 5);
    expect(model.summary.agentActiveMs).toBe(36 * 60_000);
    expect(model.fleet.maxBranchFanout).toBe(2);
    expect(model.fleet.models[0]?.label).toBe('Claude Sonnet 4.5');
    expect(model.fleet.machines[0]?.name).toBe('Studio Linux');
    expect(model.territories.topRepos[0]?.fullName).toBe('LodyAI/lody');
    expect(model.territories.longestSessionTitle).toBe('Parallel worker B');
    expect(model.territories.longestSessionLines).toBe(350);
    expect(model.rhythm.chronotype).toBe('nocturnal');
    expect(model.archetype.id).toBe('parallel-conductor');

    const may15 = model.calendar.days.find((d) => d.date === '2026-05-15');
    expect(may15?.linesAdded).toBe(550);
    expect(may15?.linesRemoved).toBe(110);
    expect(may15?.topRepo).toBe('lody');
    expect(may15?.highlightTitle).toBe('Parallel worker B');
    const maySummary = model.calendar.monthly.find((m) => m.month === 4);
    expect(maySummary?.linesAdded).toBe(550);
    expect(maySummary?.linesRemoved).toBe(110);
  });

  it('extracts tool, MCP, skill, quote, compaction, approval, subagent, and token metrics from history turns', () => {
    const startMs = localTs(2026, 7, 4, 8, 0);
    const turns: SessionTurn[] = [
      {
        id: 't-user',
        role: 'user',
        timestamp: new Date(startMs).toISOString(),
        items: [
          {
            type: 'text',
            text: 'Run $better-motion and review quoted turn',
            spans: [
              {
                start: 4,
                end: 18,
                kind: 'skill',
                label: '$better-motion',
                target: '$better-motion',
              },
              { start: 29, end: 40, kind: 'message_quote', label: 'quoted', target: 'u0' },
            ],
          },
        ],
      },
      {
        id: 't-assistant',
        role: 'assistant',
        timestamp: new Date(startMs + 5_000).toISOString(),
        startedAt: startMs + 5_000,
        endedAt: startMs + 125_000,
        permissionWaitMs: 20_000,
        tokenUsage: {
          inputTokens: 1200,
          outputTokens: 300,
          cacheReadInputTokens: 5000,
          cacheCreationInputTokens: 0,
          reasoningOutputTokens: 150,
          costUSD: 0.25,
        },
        items: [
          {
            type: 'tool_call',
            toolCallId: 'tc-1',
            toolName: 'mcp__github__create_pr',
            title: 'Create PR',
            kind: 'other',
            status: 'completed',
          },
          {
            type: 'tool_call',
            toolCallId: 'tc-2',
            toolName: 'Bash',
            title: 'Run tests',
            kind: 'execute',
            status: 'completed',
            content: [{ type: 'terminal_command', command: 'pnpm test' }],
            permissionRequest: {
              requestId: 'perm-1',
              outcome: { outcome: 'selected', optionId: 'allow' },
            },
          },
          {
            type: 'tool_call',
            toolCallId: 'tc-3',
            toolName: 'compact',
            title: 'Compacting context',
            activityKind: 'context_compaction',
            kind: 'other',
            status: 'completed',
          },
          {
            type: 'subagent_task',
            taskId: 'sub-1',
            agentType: 'explore',
            prompt: 'Inspect shaders',
            status: 'completed',
          },
        ],
      },
      {
        id: 't-prev-year',
        role: 'assistant',
        timestamp: new Date(localTs(2025, 11, 31, 23)).toISOString(),
        startedAt: localTs(2025, 11, 31, 23),
        endedAt: localTs(2025, 11, 31, 23) + 10_000,
        items: [],
      },
    ];

    const yearStart = new Date(2026, 0, 1, 0, 0, 0, 0).getTime();
    const yearEnd = new Date(2027, 0, 1, 0, 0, 0, 0).getTime();
    const sample = extractTurnSampleFromHistory('s-1', turns, yearStart, yearEnd);

    expect(sample.turnCount).toBe(2);
    expect(sample.agentActiveMs).toBe(100_000);
    expect(sample.intervals).toEqual([{ startMs: startMs + 5_000, endMs: startMs + 125_000 }]);
    expect(sample.inputTokens).toBe(1200);
    expect(sample.outputTokens).toBe(450);
    expect(sample.cacheReadTokens).toBe(5000);
    expect(sample.costUsd).toBeCloseTo(0.25, 5);
    expect(sample.mcpServers).toEqual({ github: 1 });
    expect(sample.tools).toEqual({ create_pr: 1, Bash: 1, compact: 1 });
    expect(sample.skills).toEqual({ 'better-motion': 1 });
    expect(sample.shellCommands).toBe(1);
    expect(sample.quotesUsed).toBe(1);
    expect(sample.contextCompactions).toBe(1);
    expect(sample.permissionApprovals).toBe(1);
    expect(sample.subagentRuns).toBe(1);
  });

  it('merges cloud usage days without double-counting future dates and survives empty/malformed inputs', () => {
    const emptyModel = buildAnnualReviewModel({
      year: 2026,
      sessions: [
        {
          id: 'bad',
          createdAt: 'not-a-valid-date',
          lastMessageAt: Number.NaN,
          machineId: '',
          cliType: 'builtin',
          agentType: 'claude',
        },
      ],
      cloudUsageDays: [
        { date: '2026-03-14', tokens: 250_000, costUSD: 1.5 },
        { date: '2026-12-30', tokens: 999_999, costUSD: 9.0, isFuture: true },
      ],
      cloudTotals: { tokens: 500_000, costUSD: 3.0 },
      now: new Date(2026, 5, 1),
    });

    expect(emptyModel.summary.totalSessions).toBe(0);
    expect(emptyModel.summary.totalTokens).toBe(500_000);
    expect(emptyModel.summary.estimatedCostUsd).toBeCloseTo(1.5, 5);
    expect(emptyModel.calendar.activeDays).toBe(1);
    expect(emptyModel.calendar.days.find((d) => d.date === '2026-03-14')?.tokens).toBe(250_000);
    expect(emptyModel.calendar.days.find((d) => d.date === '2026-12-30')?.tokens).toBe(0);
    expect(toLocalDateKey(new Date(2026, 0, 5))).toBe('2026-01-05');
  });

  it('produces consistent, deterministic sample review models', () => {
    const a = buildSampleAnnualReviewModel(2026, 'Acme Studio');
    const b = buildSampleAnnualReviewModel(2026, 'Acme Studio');
    expect(a).toEqual(b);
    expect(a.source).toBe('sample');
    expect(a.calendar.days).toHaveLength(365);
    expect(a.calendar.monthly).toHaveLength(12);
    expect(a.fleet.agents.length).toBeGreaterThanOrEqual(3);
    expect(a.archetype.edition.id).toBe('archive');
    expect(a.archetype.edition.level).toBe(4);
    expect(a.archetype.tags.length).toBeGreaterThanOrEqual(2);
  });

  it('scores dawn-trailblazer and polyglot-weaver archetypes, assigns edition tiers, and derives personal trait tags', () => {
    const dawnSessions: AnnualReviewSessionInput[] = Array.from({ length: 45 }, (_, i) => ({
      id: `dawn-${i}`,
      createdAt: localTs(2026, 2, 1 + i, 6, 30),
      lastMessageAt: localTs(2026, 2, 1 + i, 7, 45),
      machineId: 'mac-dawn',
      cliType: 'builtin',
      agentType: 'claude',
      isWorktree: true,
      diffStats: { allChange: { add: 360, del: 60 } },
      mergedPrs: 1,
      openPrs: 0,
      totalPrs: 1,
    }));

    const dawnModel = buildAnnualReviewModel({
      year: 2026,
      workspaceName: 'Sunrise',
      sessions: dawnSessions,
      now: new Date(2026, 5, 1),
    });

    expect(dawnModel.rhythm.chronotype).toBe('dawn');
    expect(dawnModel.archetype.id).toBe('dawn-trailblazer');
    expect(dawnModel.archetype.edition.id).toBe('study');
    expect(dawnModel.archetype.edition.level).toBe(2);
    expect(dawnModel.archetype.tags.map((tag) => tag.id)).toContain('dawn-sprinter');
    expect(dawnModel.archetype.tags.map((tag) => tag.id)).toContain('unbroken-streak');

    const polyglotAgents = ['claude', 'codex', 'opencode', 'gemini'] as const;
    const polyglotModels = [
      { modelId: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5' },
      { modelId: 'gpt-5-codex', name: 'GPT-5 Codex' },
      { modelId: 'kimi-k2', name: 'Kimi K2' },
      { modelId: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' },
    ] as const;

    const polyglotSessions: AnnualReviewSessionInput[] = Array.from({ length: 16 }, (_, i) => ({
      id: `poly-${i}`,
      createdAt: localTs(2026, Math.floor(i / 2), 10 + (i % 2) * 5, 14, 0),
      lastMessageAt: localTs(2026, Math.floor(i / 2), 10 + (i % 2) * 5, 14, 40),
      machineId: i % 2 === 0 ? 'mac-1' : 'linux-1',
      cliType: 'builtin',
      agentType: polyglotAgents[i % polyglotAgents.length]!,
      lastModel: polyglotModels[i % polyglotModels.length]!,
      diffStats: { allChange: { add: 45, del: 15 } },
    }));

    const polyglotModel = buildAnnualReviewModel({
      year: 2026,
      workspaceName: 'Polyglot',
      sessions: polyglotSessions,
      now: new Date(2026, 11, 1),
    });

    expect(polyglotModel.archetype.id).toBe('polyglot-weaver');
    expect(polyglotModel.archetype.edition.id).toBe('sketch');
    expect(polyglotModel.archetype.tags.map((tag) => tag.id)).toContain('daylight-builder');
    expect(polyglotModel.archetype.tags.map((tag) => tag.id)).toContain('multi-machine');
  });

  it('resolves custom agent names from agentNames and disambiguates unnamed custom agents', () => {
    const model = buildAnnualReviewModel({
      year: 2026,
      sessions: [
        {
          id: 'c-1',
          createdAt: localTs(2026, 9, 1, 10),
          machineId: 'm1',
          cliType: 'custom',
          agentType: 'custom-c6a34993-6e8e-4abc-8861-17e8b4087b9d',
          agentConfigId: 'cfg-sorbet',
        },
        {
          id: 'c-2',
          createdAt: localTs(2026, 9, 2, 10),
          machineId: 'm1',
          cliType: 'custom',
          agentType: 'custom-0d110c99-5b1b-44ad-9bc8-204af1013e58',
          agentConfigId: 'cfg-prnew',
        },
        {
          id: 'c-3',
          createdAt: localTs(2026, 9, 3, 10),
          machineId: 'm2',
          cliType: 'custom',
          agentType: 'custom-649487cd-1a36-4241-8f71-247607efc239',
        },
        {
          id: 'c-4',
          createdAt: localTs(2026, 9, 4, 10),
          machineId: 'm2',
          cliType: 'custom',
          agentType: 'custom-d0b3da62-99dc-4d84-bb71-8b0720ab738c',
        },
      ],
      agentNames: new Map([
        ['custom-c6a34993-6e8e-4abc-8861-17e8b4087b9d', 'Local Sorbet'],
        ['cfg-prnew', 'Sorbet (pr.new)'],
      ]),
      now: new Date(2026, 11, 20),
    });

    const labelsByType = new Map(model.fleet.agents.map((a) => [a.agentType, a.label]));
    expect(labelsByType.get('custom-c6a34993-6e8e-4abc-8861-17e8b4087b9d')).toBe('Local Sorbet');
    expect(labelsByType.get('custom-0d110c99-5b1b-44ad-9bc8-204af1013e58')).toBe('Sorbet (pr.new)');
    expect(labelsByType.get('custom-649487cd-1a36-4241-8f71-247607efc239')).toBe(
      'Custom Agent · 6494'
    );
    expect(labelsByType.get('custom-d0b3da62-99dc-4d84-bb71-8b0720ab738c')).toBe(
      'Custom Agent · d0b3'
    );
  });
});
