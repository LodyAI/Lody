import { isLeapYear, toLocalDateKey } from './model';
import type { AnnualReviewDayCell, AnnualReviewModel, AnnualReviewMonthSummary } from './types';

function seededUnit(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

const SAMPLE_REPOS = ['lody', 'loro', 'design-system', 'cli-tools'] as const;
const SAMPLE_HIGHLIGHTS = [
  'Streaming diff viewer & virtualized turn timeline',
  'CRDT sync engine reconnect fencing & snapshot compaction',
  'Optical motion primitives & tactile token surfaces',
  'Parallel worktree scheduler & background agent inbox',
  'Local-first E2EE bootstrap & machine key handoff',
  'CLI MCP bridge tool schema validation & retry queue',
  'Zero-flicker canvas renderer & WebGL fallback sweep',
  'Cross-window clipboard ownership & detached panel polish',
] as const;

/**
 * Deterministic, realistic showcase dataset used when a workspace has no
 * sessions yet for the featured year (e.g., fresh OSS install or Storybook).
 */
export function buildSampleAnnualReviewModel(
  year: number,
  workspaceName = 'Lody Studio'
): AnnualReviewModel {
  const rand = seededUnit(year * 7919 + 42);
  const dayCount = isLeapYear(year) ? 366 : 365;
  const jan1Weekday = (new Date(year, 0, 1).getDay() + 6) % 7;

  const days: AnnualReviewDayCell[] = [];
  const monthly: AnnualReviewMonthSummary[] = Array.from({ length: 12 }, (_, month) => ({
    month,
    sessions: 0,
    lines: 0,
    linesAdded: 0,
    linesRemoved: 0,
    activeDays: 0,
  }));

  let totalWeeks = 0;
  let activeDays = 0;
  let longestStreak = 0;
  let streak = 0;
  let linesAdded = 0;
  let linesRemoved = 0;
  let totalSessions = 0;

  for (let i = 0; i < dayCount; i += 1) {
    const d = new Date(year, 0, 1 + i);
    const date = toLocalDateKey(d);
    const month = d.getMonth();
    const dayOfWeek = (d.getDay() + 6) % 7;
    const weekIndex = Math.floor((jan1Weekday + i) / 7);
    if (weekIndex + 1 > totalWeeks) totalWeeks = weekIndex + 1;

    const seasonalBoost = month >= 8 && month <= 11 ? 1.24 : month >= 3 && month <= 6 ? 1.08 : 0.9;
    const weekdayBias = dayOfWeek < 5 ? 0.79 : 0.44;
    const streakWindow = i >= 265 && i <= 293; // 29-day autumn shipping sprint
    const active = streakWindow || rand() < weekdayBias * seasonalBoost * 0.92;

    let sessions = 0;
    let lines = 0;
    let dayAdd = 0;
    let dayDel = 0;
    let intensity: 0 | 1 | 2 | 3 | 4 = 0;
    let topRepo: string | null = null;
    let highlightTitle: string | null = null;

    if (active) {
      const r = rand();
      sessions = streakWindow ? 2 + Math.floor(r * 5) : 1 + Math.floor(r * 4);
      dayAdd = Math.round((75 + rand() * 320) * (streakWindow ? 1.6 : 1));
      dayDel = Math.round(dayAdd * (0.24 + rand() * 0.22));
      lines = dayAdd + dayDel;

      if (i === 286) {
        // Signature peak day
        sessions = 9;
        dayAdd = 2510;
        dayDel = 910;
        lines = dayAdd + dayDel;
        topRepo = 'lody';
        highlightTitle = 'Optical workspace engine & parallel worktree dispatch';
      } else {
        const repoPick = rand();
        topRepo =
          repoPick < 0.44
            ? SAMPLE_REPOS[0]
            : repoPick < 0.67
              ? SAMPLE_REPOS[1]
              : repoPick < 0.84
                ? SAMPLE_REPOS[2]
                : SAMPLE_REPOS[3];
        if (lines >= 550 || streakWindow) {
          highlightTitle = SAMPLE_HIGHLIGHTS[i % SAMPLE_HIGHLIGHTS.length]!;
        }
      }

      linesAdded += dayAdd;
      linesRemoved += dayDel;
      totalSessions += sessions;

      if (lines >= 1200 || sessions >= 5) intensity = 4;
      else if (lines >= 650 || sessions >= 3) intensity = 3;
      else if (lines >= 260 || sessions >= 2) intensity = 2;
      else intensity = 1;

      activeDays += 1;
      streak += 1;
      if (streak > longestStreak) longestStreak = streak;
    } else {
      streak = 0;
    }

    days.push({
      date,
      month,
      dayOfWeek,
      weekIndex,
      sessions,
      lines,
      linesAdded: dayAdd,
      linesRemoved: dayDel,
      tokens: sessions * 290_000,
      intensity,
      topRepo,
      highlightTitle,
    });

    const m = monthly[month]!;
    monthly[month] = {
      month,
      sessions: m.sessions + sessions,
      lines: m.lines + lines,
      linesAdded: (m.linesAdded ?? 0) + dayAdd,
      linesRemoved: (m.linesRemoved ?? 0) + dayDel,
      activeDays: m.activeDays + (active ? 1 : 0),
    };
  }

  const peakDayDate = toLocalDateKey(new Date(year, 0, 1 + 286));
  const hourly = [
    42, 29, 16, 8, 5, 6, 12, 24, 48, 86, 118, 124, 96, 114, 138, 146, 152, 134, 112, 128, 164, 182,
    148, 84,
  ];
  const weekday = [312, 348, 364, 342, 298, 164, 138];

  return {
    year,
    availableYears: [year],
    source: 'sample',
    workspaceName,
    dateSpan: {
      firstDate: `${year}-01-04`,
      lastDate: `${year}-12-17`,
    },
    summary: {
      totalSessions,
      rootSessions: Math.round(totalSessions * 0.72),
      delegatedSessions: Math.round(totalSessions * 0.28),
      scheduledSessions: Math.round(totalSessions * 0.09),
      worktreeSessions: Math.round(totalSessions * 0.64),
      archivedSessions: Math.round(totalSessions * 0.41),
      linesAdded,
      linesRemoved,
      linesChanged: linesAdded + linesRemoved,
      mergedPrs: 42,
      openPrs: 4,
      totalPrs: 46,
      totalTokens: 148_600_000,
      cacheReadTokens: 96_400_000,
      estimatedCostUsd: null,
      agentActiveMs: 146 * 3600_000,
      peakConcurrency: 4,
      turnCount: 3180,
      sampledSessionCount: totalSessions,
    },
    calendar: {
      days,
      totalWeeks,
      activeDays,
      longestStreak,
      currentStreak: 12,
      monthly,
      peakDay: {
        date: peakDayDate,
        sessions: 9,
        lines: 3420,
        topRepo: 'lody',
        highlightTitle: 'Optical workspace engine & parallel worktree dispatch',
      },
    },
    fleet: {
      agents: [
        {
          cliType: 'builtin',
          agentType: 'claude',
          label: 'Claude Code',
          sessions: Math.round(totalSessions * 0.49),
          share: 0.49,
          lines: Math.round((linesAdded + linesRemoved) * 0.52),
          topModel: 'Claude Sonnet 4.5',
        },
        {
          cliType: 'builtin',
          agentType: 'codex',
          label: 'Codex',
          sessions: Math.round(totalSessions * 0.29),
          share: 0.29,
          lines: Math.round((linesAdded + linesRemoved) * 0.28),
          topModel: 'GPT-5 Codex',
        },
        {
          cliType: 'builtin',
          agentType: 'kimi',
          label: 'Kimi',
          sessions: Math.round(totalSessions * 0.14),
          share: 0.14,
          lines: Math.round((linesAdded + linesRemoved) * 0.13),
          topModel: 'Kimi K2',
        },
        {
          cliType: 'registry',
          agentType: 'opencode',
          label: 'OpenCode',
          sessions: Math.max(1, Math.round(totalSessions * 0.08)),
          share: 0.08,
          lines: Math.round((linesAdded + linesRemoved) * 0.07),
          topModel: 'Gemini 2.5 Pro',
        },
      ],
      models: [
        { modelId: 'claude-sonnet-4-5', label: 'Claude Sonnet 4.5', count: 196, share: 0.44 },
        { modelId: 'gpt-5-codex', label: 'GPT-5 Codex', count: 122, share: 0.27 },
        { modelId: 'claude-opus-4-1', label: 'Claude Opus 4.1', count: 58, share: 0.13 },
        { modelId: 'kimi-k2', label: 'Kimi K2', count: 48, share: 0.11 },
      ],
      machines: [
        {
          machineId: 'macbook-pro',
          name: 'MacBook Pro M4',
          sessions: Math.round(totalSessions * 0.68),
          share: 0.68,
        },
        {
          machineId: 'linux-devbox',
          name: 'Studio Linux Box',
          sessions: Math.round(totalSessions * 0.22),
          share: 0.22,
        },
        {
          machineId: 'cloud-runner',
          name: 'Build VM',
          sessions: Math.max(1, Math.round(totalSessions * 0.1)),
          share: 0.1,
        },
      ],
      maxBranchFanout: 5,
      worktreeRate: 0.64,
    },
    rhythm: {
      hourly,
      weekday,
      peakHour: 21,
      weekendShare: 0.16,
      chronotype: 'twilight',
    },
    territories: {
      topRepos: [
        {
          name: 'lody',
          fullName: 'LodyAI/lody',
          sessions: Math.round(totalSessions * 0.44),
          lines: Math.round((linesAdded + linesRemoved) * 0.48),
          mergedPrs: 21,
          share: 0.44,
        },
        {
          name: 'loro',
          fullName: 'loro-dev/loro',
          sessions: Math.round(totalSessions * 0.23),
          lines: Math.round((linesAdded + linesRemoved) * 0.24),
          mergedPrs: 11,
          share: 0.23,
        },
        {
          name: 'design-system',
          fullName: 'studio/design-system',
          sessions: Math.round(totalSessions * 0.17),
          lines: Math.round((linesAdded + linesRemoved) * 0.15),
          mergedPrs: 7,
          share: 0.17,
        },
        {
          name: 'cli-tools',
          fullName: 'studio/cli-tools',
          sessions: Math.round(totalSessions * 0.1),
          lines: Math.round((linesAdded + linesRemoved) * 0.08),
          mergedPrs: 3,
          share: 0.1,
        },
      ],
      longestSessionTitle: 'Optical workspace engine & parallel worktree dispatch',
      longestSessionLines: 3420,
      topTools: [
        { name: 'Read', count: 1420 },
        { name: 'Edit', count: 948 },
        { name: 'Bash', count: 612 },
        { name: 'Grep', count: 438 },
        { name: 'Write', count: 214 },
      ],
      topMcpServers: [
        { name: 'lody', count: 184 },
        { name: 'github', count: 112 },
        { name: 'playwright', count: 64 },
      ],
      topSkills: [
        { name: 'better-ui', count: 38 },
        { name: 'better-motion', count: 27 },
        { name: 'effect-ts', count: 19 },
      ],
      shellCommands: 612,
      quotesUsed: 94,
      contextCompactions: 23,
      permissionApprovals: 168,
      subagentRuns: 136,
    },
    archetype: {
      id: 'parallel-conductor',
      signatureSeed: (0x9e3779b9 ^ year) >>> 0,
      edition: {
        level: 4,
        id: 'archive',
        roman: 'IV',
        score: 96,
      },
      tags: [
        { id: 'twilight-craftsman' },
        { id: 'unbroken-streak', value: 36 },
        { id: 'pr-closer', value: 91 },
      ],
      traits: [
        { key: 'peakConcurrency', value: 4 },
        { key: 'worktreeRate', value: 64 },
        { key: 'nightShare', value: 26 },
      ],
    },
  };
}
