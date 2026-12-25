import {
  REGISTRY_ACP_AGENTS,
  getBuiltinAgentByAgentType,
  resolveSessionPullRequests,
  type AgentConfigCliType,
  type MessageContent,
  type SessionPullRequestSource,
} from '@lody/shared';
import { readSessionTurnTokenUsage, type SessionTurn } from '@lody/shared/session-data';
import type {
  AnnualReviewAgentShare,
  AnnualReviewArchetype,
  AnnualReviewArchetypeId,
  AnnualReviewArchetypeTrait,
  AnnualReviewChronotype,
  AnnualReviewDayCell,
  AnnualReviewEdition,
  AnnualReviewMachineShare,
  AnnualReviewModel,
  AnnualReviewModelShare,
  AnnualReviewMonthSummary,
  AnnualReviewNamedCount,
  AnnualReviewPeakDay,
  AnnualReviewRepoShare,
  AnnualReviewTraitTag,
  AnnualReviewTraitTagId,
  AnnualReviewTurnSample,
} from './types';

export type AnnualReviewProjectRunMember = {
  readonly repoFullName?: string;
  readonly diff?: { readonly add?: number; readonly del?: number };
};

export type AnnualReviewSessionInput = {
  readonly id: string;
  readonly title?: string;
  readonly createdAt: string | number;
  readonly lastMessageAt?: number;
  readonly machineId: string;
  readonly cliType: string;
  readonly agentType: string;
  readonly agentConfigId?: string;
  readonly lastModel?: { readonly modelId?: string; readonly name?: string } | null;
  readonly parentSessionId?: string;
  readonly openedBySessionId?: string;
  readonly scheduleId?: string;
  readonly isWorktree?: boolean;
  readonly isArchived?: boolean;
  readonly repoFullName?: string;
  readonly project?: {
    readonly kind?: string;
    readonly name?: string;
    readonly repoFullName?: string;
    readonly githubRepoFullName?: string;
    readonly remoteRepo?: { readonly repoPath?: string };
  };
  readonly diffStats?: {
    readonly allChange?: { readonly add?: number; readonly del?: number };
  };
  readonly projectRun?: {
    readonly members?:
      | Readonly<Record<string, AnnualReviewProjectRunMember>>
      | readonly AnnualReviewProjectRunMember[];
  };
  readonly pullRequests?: ReadonlyArray<{ readonly url: string; readonly status: string }>;
  /** Optional pre-resolved PR tallies from `resolveSessionPullRequests`. */
  readonly mergedPrs?: number;
  readonly openPrs?: number;
  readonly totalPrs?: number;
};

export type AnnualReviewCloudUsageDay = {
  readonly date: string;
  readonly tokens: number;
  readonly costUSD: number;
  readonly isFuture?: boolean;
};

export type BuildAnnualReviewInput = {
  readonly year: number;
  readonly workspaceName?: string;
  readonly sessions: readonly AnnualReviewSessionInput[];
  readonly machineNames?: ReadonlyMap<string, string>;
  readonly agentNames?: ReadonlyMap<string, string>;
  readonly turnSamples?: ReadonlyMap<string, AnnualReviewTurnSample>;
  readonly cloudUsageDays?: readonly AnnualReviewCloudUsageDay[];
  readonly cloudTotals?: { readonly tokens: number; readonly costUSD: number } | null;
  readonly now?: Date;
};

const pad2 = (value: number): string => String(value).padStart(2, '0');

export function toLocalDateKey(value: Date | number): string {
  const date = typeof value === 'number' ? new Date(value) : value;
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

export function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function parseTimestampMs(value: string | number | undefined): number | null {
  if (value === undefined) return null;
  const ms = typeof value === 'number' ? value : Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function stripRecommendedSuffix(label: string): string {
  return label.replace(/\s*\(recommended\)\s*$/i, '').trim();
}

let registryNameMap: Map<string, string> | undefined;
function customAgentShortSuffix(agentType: string): string | null {
  const trimmed = agentType.trim();
  const stripped = trimmed.startsWith('custom-') ? trimmed.slice('custom-'.length) : trimmed;
  if (!stripped || stripped.toLowerCase() === 'custom') return null;
  return stripped.slice(0, 4);
}

function resolveAgentDisplayLabel(
  cliType: string,
  agentType: string,
  configIds?: ReadonlyMap<string, number>,
  agentNames?: ReadonlyMap<string, string>,
  disambiguateUnnamedCustom = false
): string {
  if (agentNames) {
    const byType = agentNames.get(agentType)?.trim();
    if (byType) return byType;
    if (configIds && configIds.size > 0) {
      let bestName: string | null = null;
      let bestCount = 0;
      for (const [configId, count] of configIds) {
        const name = agentNames.get(configId)?.trim();
        if (name && count > bestCount) {
          bestName = name;
          bestCount = count;
        }
      }
      if (bestName) return bestName;
    }
  }
  if (cliType === 'builtin') {
    return getBuiltinAgentByAgentType(agentType)?.displayName ?? agentType;
  }
  if (cliType === 'custom') {
    if (disambiguateUnnamedCustom) {
      const suffix = customAgentShortSuffix(agentType);
      if (suffix) return `Custom Agent · ${suffix}`;
    }
    return 'Custom Agent';
  }
  registryNameMap ??= new Map(REGISTRY_ACP_AGENTS.map((entry) => [entry.id, entry.name] as const));
  return registryNameMap.get(agentType) ?? agentType;
}

function listProjectRunMembers(
  projectRun?: AnnualReviewSessionInput['projectRun']
): readonly AnnualReviewProjectRunMember[] {
  const members = projectRun?.members;
  if (!members) return [];
  return Array.isArray(members) ? members : Object.values(members);
}

function resolveSessionRepo(session: AnnualReviewSessionInput): string | null {
  if (session.repoFullName && session.repoFullName.trim()) {
    return session.repoFullName.trim();
  }
  const memberRepo = listProjectRunMembers(session.projectRun).find(
    (m) => m.repoFullName
  )?.repoFullName;
  if (memberRepo && memberRepo.trim()) return memberRepo.trim();

  const project = session.project;
  if (!project) return null;
  if (project.kind === 'github' && project.repoFullName) return project.repoFullName;
  if (project.kind === 'gitlab' && project.remoteRepo?.repoPath) return project.remoteRepo.repoPath;
  if (project.githubRepoFullName) return project.githubRepoFullName;
  if (project.name) return project.name;
  return null;
}

function shortRepoName(fullName: string): string {
  const parts = fullName.split('/');
  return parts[parts.length - 1] || fullName;
}

function resolveSessionDiff(session: AnnualReviewSessionInput): { add: number; del: number } {
  const all = session.diffStats?.allChange;
  if (all && ((all.add ?? 0) > 0 || (all.del ?? 0) > 0)) {
    return {
      add: Math.max(0, Math.round(all.add ?? 0)),
      del: Math.max(0, Math.round(all.del ?? 0)),
    };
  }
  const members = listProjectRunMembers(session.projectRun);
  if (members.length === 0) return { add: 0, del: 0 };
  let add = 0;
  let del = 0;
  for (const member of members) {
    add += Math.max(0, Math.round(member.diff?.add ?? 0));
    del += Math.max(0, Math.round(member.diff?.del ?? 0));
  }
  return { add, del };
}

function resolveSessionPrCounts(session: AnnualReviewSessionInput): {
  merged: number;
  open: number;
  total: number;
} {
  if (
    typeof session.mergedPrs === 'number' &&
    typeof session.openPrs === 'number' &&
    typeof session.totalPrs === 'number'
  ) {
    return { merged: session.mergedPrs, open: session.openPrs, total: session.totalPrs };
  }
  if (!session.pullRequests || session.pullRequests.length === 0) {
    return { merged: 0, open: 0, total: 0 };
  }
  const resolved = resolveSessionPullRequests(session as unknown as SessionPullRequestSource);
  let merged = 0;
  let open = 0;
  for (const pr of resolved) {
    if (pr.status === 'merged') merged += 1;
    else if (pr.status === 'open' || pr.status === 'draft') open += 1;
  }
  return { merged, open, total: resolved.length };
}

function computePeakConcurrency(
  intervals: ReadonlyArray<{ readonly startMs: number; readonly endMs: number }>
): number {
  if (intervals.length === 0) return 0;
  const events: Array<{ readonly t: number; readonly delta: number }> = [];
  for (const interval of intervals) {
    if (!(interval.endMs > interval.startMs)) continue;
    events.push({ t: interval.startMs, delta: 1 });
    events.push({ t: interval.endMs, delta: -1 });
  }
  if (events.length === 0) return 0;
  events.sort((a, b) => a.t - b.t || a.delta - b.delta);
  let active = 0;
  let peak = 0;
  for (const ev of events) {
    active += ev.delta;
    if (active > peak) peak = active;
  }
  return peak;
}

function fnv1aHash(values: readonly number[]): number {
  let hash = 0x811c9dc5;
  for (const val of values) {
    const int = Math.round(val) >>> 0;
    hash ^= int & 0xff;
    hash = Math.imul(hash, 0x01000193);
    hash ^= (int >>> 8) & 0xff;
    hash = Math.imul(hash, 0x01000193);
    hash ^= (int >>> 16) & 0xff;
    hash = Math.imul(hash, 0x01000193);
    hash ^= (int >>> 24) & 0xff;
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function classifyChronotype(hourly: readonly number[]): {
  chronotype: AnnualReviewChronotype;
  nightShare: number;
  dawnShare: number;
} {
  const total = hourly.reduce((acc, v) => acc + v, 0);
  if (total <= 0) return { chronotype: 'all-hours', nightShare: 0, dawnShare: 0 };

  let dawn = 0;
  let daylight = 0;
  let twilight = 0;
  let nocturnal = 0;
  for (let h = 0; h < 24; h += 1) {
    const v = hourly[h] ?? 0;
    if (h >= 5 && h <= 9) dawn += v;
    else if (h >= 10 && h <= 17) daylight += v;
    else if (h >= 18 && h <= 21) twilight += v;
    else nocturnal += v;
  }

  const nightShare = nocturnal / total;
  const dawnShare = dawn / total;
  if (nightShare >= 0.34) return { chronotype: 'nocturnal', nightShare, dawnShare };
  if (dawnShare >= 0.32) return { chronotype: 'dawn', nightShare, dawnShare };
  if (twilight / total >= 0.32) return { chronotype: 'twilight', nightShare, dawnShare };
  if (daylight / total >= 0.52) return { chronotype: 'daylight', nightShare, dawnShare };
  return { chronotype: 'all-hours', nightShare, dawnShare };
}

function resolveEditionTier(params: {
  readonly activeDays: number;
  readonly totalSessions: number;
  readonly linesChanged: number;
  readonly longestStreak: number;
  readonly mergedPrs: number;
  readonly scheduledSessions: number;
}): AnnualReviewEdition {
  const dayScore = Math.min(1, params.activeDays / 240) * 32;
  const sessionScore = Math.min(1, params.totalSessions / 600) * 24;
  const lineScore = Math.min(1, params.linesChanged / 85_000) * 22;
  const streakScore = Math.min(1, params.longestStreak / 30) * 12;
  const deliveryScore = Math.min(1, (params.mergedPrs + params.scheduledSessions * 0.5) / 40) * 10;
  const score = Math.round(
    Math.min(100, dayScore + sessionScore + lineScore + streakScore + deliveryScore)
  );

  if (score >= 78) return { level: 4, id: 'archive', roman: 'IV', score };
  if (score >= 52) return { level: 3, id: 'folio', roman: 'III', score };
  if (score >= 26) return { level: 2, id: 'study', roman: 'II', score };
  return { level: 1, id: 'sketch', roman: 'I', score };
}

function resolveTraitTags(params: {
  readonly chronotype: AnnualReviewChronotype;
  readonly longestStreak: number;
  readonly worktreeRate: number;
  readonly mergedPrs: number;
  readonly totalPrs: number;
  readonly totalTokens: number;
  readonly cacheReadTokens: number;
  readonly subagentRuns: number;
  readonly delegatedSessions: number;
  readonly machineCount: number;
}): AnnualReviewTraitTag[] {
  const chronoTagId: AnnualReviewTraitTagId =
    params.chronotype === 'dawn'
      ? 'dawn-sprinter'
      : params.chronotype === 'daylight'
        ? 'daylight-builder'
        : params.chronotype === 'twilight'
          ? 'twilight-craftsman'
          : params.chronotype === 'nocturnal'
            ? 'midnight-owl'
            : 'all-hours';

  const scored: Array<{ readonly tag: AnnualReviewTraitTag; readonly score: number }> = [];

  if (params.longestStreak >= 14) {
    scored.push({
      tag: { id: 'unbroken-streak', value: params.longestStreak },
      score: Math.min(1.3, params.longestStreak / 28),
    });
  }
  if (params.worktreeRate >= 0.5) {
    const pct = Math.round(params.worktreeRate * 100);
    scored.push({
      tag: { id: 'clean-main', value: pct },
      score: params.worktreeRate * 1.15,
    });
  }
  if (params.totalPrs >= 4) {
    const rate = params.mergedPrs / params.totalPrs;
    if (rate >= 0.78) {
      scored.push({
        tag: { id: 'pr-closer', value: Math.round(rate * 100) },
        score: rate * 1.12,
      });
    }
  }
  if (params.totalTokens > 0 && params.cacheReadTokens > 0) {
    const cacheRate = params.cacheReadTokens / params.totalTokens;
    if (cacheRate >= 0.5) {
      scored.push({
        tag: { id: 'cache-whisperer', value: Math.round(cacheRate * 100) },
        score: cacheRate * 1.05,
      });
    }
  }
  const swarmTotal = params.subagentRuns + params.delegatedSessions;
  if (params.subagentRuns >= 40 || params.delegatedSessions >= 60) {
    scored.push({
      tag: { id: 'swarm-driver', value: params.subagentRuns || params.delegatedSessions },
      score: Math.min(1.18, swarmTotal / 220),
    });
  }
  if (params.machineCount >= 2) {
    scored.push({
      tag: { id: 'multi-machine', value: params.machineCount },
      score: Math.min(0.95, 0.55 + params.machineCount * 0.14),
    });
  }

  scored.sort((a, b) => b.score - a.score);
  return [{ id: chronoTagId }, ...scored.slice(0, 2).map((item) => item.tag)];
}

function resolveArchetype(params: {
  readonly year: number;
  readonly totalSessions: number;
  readonly delegatedSessions: number;
  readonly scheduledSessions: number;
  readonly subagentRuns: number;
  readonly worktreeRate: number;
  readonly peakConcurrency: number;
  readonly chronotype: AnnualReviewChronotype;
  readonly nightShare: number;
  readonly dawnShare: number;
  readonly longestStreak: number;
  readonly linesChanged: number;
  readonly activeDays: number;
  readonly mergedPrs: number;
  readonly totalPrs: number;
  readonly totalTokens: number;
  readonly cacheReadTokens: number;
  readonly agentCount: number;
  readonly topAgentShare: number;
  readonly modelCount: number;
  readonly machineCount: number;
}): AnnualReviewArchetype {
  const delegationRate =
    params.totalSessions > 0 ? params.delegatedSessions / params.totalSessions : 0;
  const automationRate =
    params.totalSessions > 0 ? params.scheduledSessions / params.totalSessions : 0;
  const linesPerSession =
    params.totalSessions > 0 ? Math.round(params.linesChanged / params.totalSessions) : 0;
  const mergeRate = params.totalPrs > 0 ? params.mergedPrs / params.totalPrs : 0;

  const scores: ReadonlyArray<{ readonly id: AnnualReviewArchetypeId; readonly score: number }> = [
    {
      id: 'parallel-conductor',
      score:
        (params.peakConcurrency >= 3
          ? 0.55 + Math.min(0.65, (params.peakConcurrency - 2) * 0.25)
          : 0) + Math.min(0.65, delegationRate * 1.9),
    },
    {
      id: 'nocturnal-architect',
      score:
        params.nightShare >= 0.3
          ? 0.55 + Math.min(0.85, (params.nightShare - 0.28) * 2.2)
          : params.nightShare * 0.8,
    },
    {
      id: 'dawn-trailblazer',
      score:
        params.dawnShare >= 0.28
          ? 0.55 + Math.min(0.85, (params.dawnShare - 0.26) * 2.2)
          : params.dawnShare * 0.8,
    },
    {
      id: 'worktree-forger',
      score:
        params.worktreeRate >= 0.38
          ? 0.48 + Math.min(0.82, (params.worktreeRate - 0.35) * 1.65)
          : params.worktreeRate * 0.7,
    },
    {
      id: 'fleet-automator',
      score:
        automationRate >= 0.14
          ? 0.55 + Math.min(0.92, (automationRate - 0.12) * 3.0)
          : automationRate * 2.0 + Math.min(0.45, params.subagentRuns / 260),
    },
    {
      id: 'polyglot-weaver',
      score:
        params.agentCount >= 3 || params.modelCount >= 4
          ? 0.46 +
            Math.min(0.38, Math.max(0, params.agentCount - 1) * 0.13) +
            Math.min(0.38, Math.max(0, params.modelCount - 1) * 0.11) +
            Math.min(0.26, Math.max(0, 1 - params.topAgentShare) * 0.6)
          : 0,
    },
    {
      id: 'deep-craftsman',
      score:
        linesPerSession >= 200
          ? 0.5 + Math.min(0.84, (linesPerSession - 180) / 360)
          : (linesPerSession / 240) * 0.45,
    },
    {
      id: 'steady-shipper',
      score:
        0.38 +
        Math.min(0.42, params.activeDays / 280) +
        Math.min(0.42, params.longestStreak / 40) +
        (params.totalPrs >= 5 ? Math.min(0.24, mergeRate * 0.24) : 0),
    },
  ];

  let winner: { readonly id: AnnualReviewArchetypeId; readonly score: number } = scores[7]!;
  for (const candidate of scores) {
    if (candidate.score > winner.score) {
      winner = candidate;
    }
  }

  const edition = resolveEditionTier({
    activeDays: params.activeDays,
    totalSessions: params.totalSessions,
    linesChanged: params.linesChanged,
    longestStreak: params.longestStreak,
    mergedPrs: params.mergedPrs,
    scheduledSessions: params.scheduledSessions,
  });

  const tags = resolveTraitTags({
    chronotype: params.chronotype,
    longestStreak: params.longestStreak,
    worktreeRate: params.worktreeRate,
    mergedPrs: params.mergedPrs,
    totalPrs: params.totalPrs,
    totalTokens: params.totalTokens,
    cacheReadTokens: params.cacheReadTokens,
    subagentRuns: params.subagentRuns,
    delegatedSessions: params.delegatedSessions,
    machineCount: params.machineCount,
  });

  const candidates: AnnualReviewArchetypeTrait[] = [
    { key: 'peakConcurrency', value: Math.max(1, params.peakConcurrency) },
    { key: 'worktreeRate', value: Math.round(params.worktreeRate * 100) },
    { key: 'nightShare', value: Math.round(params.nightShare * 100) },
    { key: 'delegationRate', value: Math.round(delegationRate * 100) },
    { key: 'longestStreak', value: params.longestStreak },
    { key: 'linesPerSession', value: linesPerSession },
  ];

  const signatureSeed = fnv1aHash([
    params.year,
    params.totalSessions,
    params.linesChanged,
    params.activeDays,
    params.longestStreak,
    Math.round(params.nightShare * 1000),
    Math.round(params.worktreeRate * 1000),
  ]);

  return {
    id: winner.id,
    signatureSeed,
    edition,
    tags,
    traits: candidates.slice(0, 3),
  };
}

function incrementMap(map: Map<string, number>, key: string, delta = 1): void {
  if (!key) return;
  map.set(key, (map.get(key) ?? 0) + delta);
}

function topNamedCounts(map: ReadonlyMap<string, number>, limit: number): AnnualReviewNamedCount[] {
  return [...map.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
    .slice(0, limit);
}

/**
 * Extracts granular execution, tool, MCP, skill, quote, and token telemetry from
 * a session's local history turns within the target year window.
 */
export function extractTurnSampleFromHistory(
  sessionId: string,
  turns: readonly SessionTurn[],
  yearStartMs: number,
  yearEndMs: number
): AnnualReviewTurnSample {
  const turnTimestampsMs: number[] = [];
  const intervals: Array<{ startMs: number; endMs: number }> = [];
  const tools = new Map<string, number>();
  const mcpServers = new Map<string, number>();
  const skills = new Map<string, number>();

  let agentActiveMs = 0;
  let turnCount = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let costUsdSum = 0;
  let hasCost = false;
  let shellCommands = 0;
  let quotesUsed = 0;
  let contextCompactions = 0;
  let permissionApprovals = 0;
  let subagentRuns = 0;

  for (const turn of turns) {
    const ts = parseTimestampMs(turn.timestamp);
    const startMs =
      typeof turn.startedAt === 'number' && Number.isFinite(turn.startedAt) ? turn.startedAt : ts;
    const endMs =
      typeof turn.endedAt === 'number' && Number.isFinite(turn.endedAt) ? turn.endedAt : null;
    const anchorMs = startMs ?? ts;
    if (anchorMs === null || anchorMs < yearStartMs || anchorMs >= yearEndMs) {
      continue;
    }

    turnCount += 1;
    turnTimestampsMs.push(anchorMs);

    if (turn.role === 'assistant' && startMs !== null && endMs !== null && endMs > startMs) {
      const waitMs =
        typeof turn.permissionWaitMs === 'number' && Number.isFinite(turn.permissionWaitMs)
          ? Math.max(0, turn.permissionWaitMs)
          : 0;
      const active = Math.max(0, endMs - startMs - waitMs);
      agentActiveMs += active;
      intervals.push({ startMs, endMs });
    }

    if (turn.tokenUsage) {
      const usage = readSessionTurnTokenUsage(turn.tokenUsage);
      if (usage) {
        inputTokens += usage.inputTokens;
        outputTokens += usage.outputTokens + usage.reasoningOutputTokens;
        cacheReadTokens += usage.cacheReadInputTokens;
        if (typeof usage.costUSD === 'number' && Number.isFinite(usage.costUSD)) {
          costUsdSum += usage.costUSD;
          hasCost = true;
        }
      }
    }

    const items = (turn.items ?? []) as readonly MessageContent[];
    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      if (item.type === 'tool_call') {
        if (item.activityKind === 'context_compaction') {
          contextCompactions += 1;
        }
        const rawToolName = (item.toolName ?? item.title ?? '').trim();
        if (rawToolName.startsWith('mcp__')) {
          const parts = rawToolName.split('__');
          if (parts[1]) incrementMap(mcpServers, parts[1]);
          if (parts[2]) incrementMap(tools, parts[2]);
          else incrementMap(tools, rawToolName);
        } else if (rawToolName) {
          incrementMap(tools, rawToolName);
        }
        if (
          item.kind === 'execute' ||
          (item.kind as string | undefined) === 'bash' ||
          Boolean(item.content?.some((block) => block.type === 'terminal_command'))
        ) {
          shellCommands += 1;
        }
        if (item.permissionRequest?.outcome) {
          permissionApprovals += 1;
        }
      } else if (item.type === 'subagent_task') {
        subagentRuns += 1;
      } else if (item.type === 'text' && Array.isArray(item.spans)) {
        for (const span of item.spans) {
          if (span.kind === 'skill') {
            const label = (span.target || span.label || '').replace(/^\$/, '').trim();
            if (label) incrementMap(skills, label);
          } else if (span.kind === 'message_quote') {
            quotesUsed += 1;
          }
        }
      }
    }
  }

  return {
    sessionId,
    turnTimestampsMs,
    intervals,
    agentActiveMs,
    turnCount,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    costUsd: hasCost ? costUsdSum : null,
    tools: Object.fromEntries(tools),
    mcpServers: Object.fromEntries(mcpServers),
    skills: Object.fromEntries(skills),
    shellCommands,
    quotesUsed,
    contextCompactions,
    permissionApprovals,
    subagentRuns,
  };
}

function resolveAvailableYears(
  sessions: readonly AnnualReviewSessionInput[],
  selectedYear: number
): number[] {
  const years = new Set<number>([selectedYear]);
  for (const session of sessions) {
    const createdMs = parseTimestampMs(session.createdAt);
    if (createdMs !== null) {
      years.add(new Date(createdMs).getFullYear());
    }
    if (session.lastMessageAt !== undefined && Number.isFinite(session.lastMessageAt)) {
      years.add(new Date(session.lastMessageAt).getFullYear());
    }
  }
  return [...years].sort((a, b) => b - a);
}

/**
 * Pure aggregation engine transforming local-first Lody Workspace Meta + optional
 * turn samples + optional cloud usage telemetry into a complete Annual Review model.
 */
export function buildAnnualReviewModel(input: BuildAnnualReviewInput): AnnualReviewModel {
  const year = input.year;
  const now = input.now ?? new Date();
  const yearStartMs = new Date(year, 0, 1, 0, 0, 0, 0).getTime();
  const yearEndMs = new Date(year + 1, 0, 1, 0, 0, 0, 0).getTime();

  const availableYears = resolveAvailableYears(input.sessions, year);

  const dayCount = isLeapYear(year) ? 366 : 365;
  const jan1Weekday = (new Date(year, 0, 1).getDay() + 6) % 7; // Mon=0..Sun=6
  const dayMap = new Map<
    string,
    {
      date: string;
      month: number;
      dayOfWeek: number;
      weekIndex: number;
      sessions: number;
      lines: number;
      linesAdded: number;
      linesRemoved: number;
      tokens: number;
      topRepo: string | null;
      topRepoCount: number;
      repoCounts: Map<string, number>;
      highlightTitle: string | null;
      highlightLines: number;
    }
  >();

  for (let i = 0; i < dayCount; i += 1) {
    const d = new Date(year, 0, 1 + i);
    const date = toLocalDateKey(d);
    const dayOfWeek = (d.getDay() + 6) % 7;
    const weekIndex = Math.floor((jan1Weekday + i) / 7);
    dayMap.set(date, {
      date,
      month: d.getMonth(),
      dayOfWeek,
      weekIndex,
      sessions: 0,
      lines: 0,
      linesAdded: 0,
      linesRemoved: 0,
      tokens: 0,
      topRepo: null,
      topRepoCount: 0,
      repoCounts: new Map(),
      highlightTitle: null,
      highlightLines: -1,
    });
  }

  const hourly = Array<number>(24).fill(0);
  const weekday = Array<number>(7).fill(0);
  const intervals: Array<{ startMs: number; endMs: number }> = [];

  const agentBuckets = new Map<
    string,
    {
      cliType: string;
      agentType: string;
      sessions: number;
      lines: number;
      models: Map<string, number>;
      configIds: Map<string, number>;
    }
  >();
  const modelCounts = new Map<string, { label: string; count: number }>();
  const machineCounts = new Map<string, number>();
  const repoBuckets = new Map<
    string,
    { fullName: string; sessions: number; lines: number; mergedPrs: number }
  >();
  const childCountByParent = new Map<string, number>();

  const toolCounts = new Map<string, number>();
  const mcpCounts = new Map<string, number>();
  const skillCounts = new Map<string, number>();

  let totalSessions = 0;
  let rootSessions = 0;
  let delegatedSessions = 0;
  let scheduledSessions = 0;
  let worktreeSessions = 0;
  let archivedSessions = 0;
  let linesAdded = 0;
  let linesRemoved = 0;
  let mergedPrs = 0;
  let openPrs = 0;
  let totalPrs = 0;

  let sampledTokens = 0;
  let sampledCacheReadTokens = 0;
  let sampledCostUsd = 0;
  let hasSampledCost = false;
  let agentActiveMs = 0;
  let turnCount = 0;
  let sampledSessionCount = 0;
  let shellCommands = 0;
  let quotesUsed = 0;
  let contextCompactions = 0;
  let permissionApprovals = 0;
  let subagentRuns = 0;

  let longestSessionTitle: string | null = null;
  let longestSessionLines = 0;
  let firstDate: string | null = null;
  let lastDate: string | null = null;

  for (const session of input.sessions) {
    const createdMs = parseTimestampMs(session.createdAt);
    const lastMs =
      session.lastMessageAt !== undefined && Number.isFinite(session.lastMessageAt)
        ? session.lastMessageAt
        : null;
    const createdInYear = createdMs !== null && createdMs >= yearStartMs && createdMs < yearEndMs;
    const lastInYear = lastMs !== null && lastMs >= yearStartMs && lastMs < yearEndMs;
    if (!createdInYear && !lastInYear) continue;

    const anchorMs = createdInYear ? createdMs! : lastMs!;
    const anchorDate = toLocalDateKey(anchorMs);
    if (firstDate === null || anchorDate < firstDate) firstDate = anchorDate;
    if (lastDate === null || anchorDate > lastDate) lastDate = anchorDate;

    totalSessions += 1;
    const isChild = Boolean(session.parentSessionId);
    if (!isChild) rootSessions += 1;
    if (isChild || session.openedBySessionId) {
      delegatedSessions += 1;
      const parentId = session.parentSessionId ?? session.openedBySessionId;
      if (parentId) {
        childCountByParent.set(parentId, (childCountByParent.get(parentId) ?? 0) + 1);
      }
    }
    if (session.scheduleId) scheduledSessions += 1;
    if (session.isWorktree) worktreeSessions += 1;
    if (session.isArchived) archivedSessions += 1;

    const diff = resolveSessionDiff(session);
    const changed = diff.add + diff.del;
    linesAdded += diff.add;
    linesRemoved += diff.del;

    if (changed > longestSessionLines && session.title?.trim()) {
      longestSessionLines = changed;
      longestSessionTitle = session.title.trim();
    } else if (longestSessionTitle === null && session.title?.trim()) {
      longestSessionTitle = session.title.trim();
      longestSessionLines = changed;
    }

    const pr = resolveSessionPrCounts(session);
    mergedPrs += pr.merged;
    openPrs += pr.open;
    totalPrs += pr.total;

    const repo = resolveSessionRepo(session);
    if (repo) {
      const existing = repoBuckets.get(repo) ?? {
        fullName: repo,
        sessions: 0,
        lines: 0,
        mergedPrs: 0,
      };
      existing.sessions += 1;
      existing.lines += changed;
      existing.mergedPrs += pr.merged;
      repoBuckets.set(repo, existing);
    }

    const createdBucket = createdInYear ? dayMap.get(toLocalDateKey(createdMs!)) : undefined;
    if (createdBucket) {
      createdBucket.sessions += 1;
      if (repo) {
        const nextRepoCount = (createdBucket.repoCounts.get(repo) ?? 0) + 1;
        createdBucket.repoCounts.set(repo, nextRepoCount);
        if (nextRepoCount > createdBucket.topRepoCount) {
          createdBucket.topRepoCount = nextRepoCount;
          createdBucket.topRepo = repo;
        }
      }
      if (session.title?.trim() && changed > createdBucket.highlightLines) {
        createdBucket.highlightLines = changed;
        createdBucket.highlightTitle = session.title.trim();
      }
    }

    const linesDayKey = lastInYear ? toLocalDateKey(lastMs!) : anchorDate;
    const linesBucket = dayMap.get(linesDayKey);
    if (linesBucket) {
      linesBucket.lines += changed;
      linesBucket.linesAdded += diff.add;
      linesBucket.linesRemoved += diff.del;
      if (!createdBucket) {
        linesBucket.sessions += 1;
      }
      if (session.title?.trim() && changed > linesBucket.highlightLines) {
        linesBucket.highlightLines = changed;
        linesBucket.highlightTitle = session.title.trim();
      }
    }

    const agentKey = `${session.cliType}\u0000${session.agentType}`;
    const agentEntry = agentBuckets.get(agentKey) ?? {
      cliType: session.cliType,
      agentType: session.agentType,
      sessions: 0,
      lines: 0,
      models: new Map<string, number>(),
      configIds: new Map<string, number>(),
    };
    agentEntry.sessions += 1;
    agentEntry.lines += changed;
    if (session.agentConfigId) {
      agentEntry.configIds.set(
        session.agentConfigId,
        (agentEntry.configIds.get(session.agentConfigId) ?? 0) + 1
      );
    }
    const rawModelId = session.lastModel?.modelId?.trim();
    const rawModelName = session.lastModel?.name?.trim();
    const modelKey = rawModelId || rawModelName || '';
    if (modelKey) {
      const display = stripRecommendedSuffix(rawModelName || rawModelId || modelKey);
      agentEntry.models.set(display, (agentEntry.models.get(display) ?? 0) + 1);
      const prevModel = modelCounts.get(modelKey) ?? { label: display, count: 0 };
      prevModel.count += 1;
      modelCounts.set(modelKey, prevModel);
    }
    agentBuckets.set(agentKey, agentEntry);

    if (session.machineId) {
      machineCounts.set(session.machineId, (machineCounts.get(session.machineId) ?? 0) + 1);
    }

    const sample = input.turnSamples?.get(session.id);
    if (sample && sample.turnCount > 0) {
      sampledSessionCount += 1;
      turnCount += sample.turnCount;
      agentActiveMs += sample.agentActiveMs;
      sampledTokens += sample.inputTokens + sample.outputTokens + sample.cacheReadTokens;
      sampledCacheReadTokens += sample.cacheReadTokens;
      if (sample.costUsd !== null) {
        sampledCostUsd += sample.costUsd;
        hasSampledCost = true;
      }
      shellCommands += sample.shellCommands;
      quotesUsed += sample.quotesUsed;
      contextCompactions += sample.contextCompactions;
      permissionApprovals += sample.permissionApprovals;
      subagentRuns += sample.subagentRuns;
      for (const interval of sample.intervals) intervals.push(interval);
      for (const [k, v] of Object.entries(sample.tools)) incrementMap(toolCounts, k, v);
      for (const [k, v] of Object.entries(sample.mcpServers)) incrementMap(mcpCounts, k, v);
      for (const [k, v] of Object.entries(sample.skills)) incrementMap(skillCounts, k, v);
      for (const tsMs of sample.turnTimestampsMs) {
        const d = new Date(tsMs);
        hourly[d.getHours()] = (hourly[d.getHours()] ?? 0) + 1;
        weekday[(d.getDay() + 6) % 7] = (weekday[(d.getDay() + 6) % 7] ?? 0) + 1;
      }
    } else {
      const d = new Date(anchorMs);
      hourly[d.getHours()] = (hourly[d.getHours()] ?? 0) + 1;
      weekday[(d.getDay() + 6) % 7] = (weekday[(d.getDay() + 6) % 7] ?? 0) + 1;
      if (lastInYear && lastMs !== anchorMs) {
        const ld = new Date(lastMs!);
        hourly[ld.getHours()] = (hourly[ld.getHours()] ?? 0) + 1;
        weekday[(ld.getDay() + 6) % 7] = (weekday[(ld.getDay() + 6) % 7] ?? 0) + 1;
      }
    }
  }

  let cloudTokensSum = 0;
  let cloudCostSum = 0;
  if (input.cloudUsageDays) {
    for (const day of input.cloudUsageDays) {
      if (day.isFuture) continue;
      const bucket = dayMap.get(day.date);
      if (!bucket) continue;
      bucket.tokens += Math.max(0, day.tokens);
      cloudTokensSum += Math.max(0, day.tokens);
      cloudCostSum += Math.max(0, day.costUSD);
    }
  }

  const totalTokens = Math.max(sampledTokens, cloudTokensSum, input.cloudTotals?.tokens ?? 0);
  const estimatedCostUsd = hasSampledCost
    ? sampledCostUsd
    : cloudCostSum > 0
      ? cloudCostSum
      : input.cloudTotals && input.cloudTotals.costUSD > 0
        ? input.cloudTotals.costUSD
        : null;

  const scores = [...dayMap.values()].map(
    (d) => d.sessions * 100 + Math.sqrt(Math.max(0, d.lines)) * 12 + Math.sqrt(d.tokens) * 0.4
  );
  const maxScore = Math.max(0, ...scores);

  const days: AnnualReviewDayCell[] = [];
  const monthly: AnnualReviewMonthSummary[] = Array.from({ length: 12 }, (_, month) => ({
    month,
    sessions: 0,
    lines: 0,
    linesAdded: 0,
    linesRemoved: 0,
    activeDays: 0,
  }));

  let activeDays = 0;
  let longestStreak = 0;
  let runningStreak = 0;
  let totalWeeks = 0;
  let peakDay: AnnualReviewPeakDay | null = null;
  let peakDayScore = 0;

  for (const bucket of dayMap.values()) {
    const score =
      bucket.sessions * 100 +
      Math.sqrt(Math.max(0, bucket.lines)) * 12 +
      Math.sqrt(bucket.tokens) * 0.4;
    const isActive = bucket.sessions > 0 || bucket.lines > 0 || bucket.tokens > 0;

    let intensity: 0 | 1 | 2 | 3 | 4 = 0;
    if (isActive && maxScore > 0) {
      const ratio = score / maxScore;
      if (ratio <= 0.25) intensity = 1;
      else if (ratio <= 0.5) intensity = 2;
      else if (ratio <= 0.75) intensity = 3;
      else intensity = 4;
    }

    days.push({
      date: bucket.date,
      month: bucket.month,
      dayOfWeek: bucket.dayOfWeek,
      weekIndex: bucket.weekIndex,
      sessions: bucket.sessions,
      lines: bucket.lines,
      linesAdded: bucket.linesAdded,
      linesRemoved: bucket.linesRemoved,
      tokens: bucket.tokens,
      intensity,
      topRepo: bucket.topRepo ? shortRepoName(bucket.topRepo) : null,
      highlightTitle: bucket.highlightTitle,
    });
    if (bucket.weekIndex + 1 > totalWeeks) totalWeeks = bucket.weekIndex + 1;

    const m = monthly[bucket.month]!;
    monthly[bucket.month] = {
      month: bucket.month,
      sessions: m.sessions + bucket.sessions,
      lines: m.lines + bucket.lines,
      linesAdded: (m.linesAdded ?? 0) + bucket.linesAdded,
      linesRemoved: (m.linesRemoved ?? 0) + bucket.linesRemoved,
      activeDays: m.activeDays + (isActive ? 1 : 0),
    };

    if (isActive) {
      activeDays += 1;
      runningStreak += 1;
      if (runningStreak > longestStreak) longestStreak = runningStreak;
    } else {
      runningStreak = 0;
    }

    if (isActive && score > peakDayScore) {
      peakDayScore = score;
      peakDay = {
        date: bucket.date,
        sessions: bucket.sessions,
        lines: bucket.lines,
        topRepo: bucket.topRepo ? shortRepoName(bucket.topRepo) : null,
        highlightTitle: bucket.highlightTitle,
      };
    }
  }

  let currentStreak = 0;
  const anchorKey = year === now.getFullYear() ? toLocalDateKey(now) : `${year}-12-${pad2(31)}`;
  const activeSet = new Set(days.filter((d) => d.intensity > 0).map((d) => d.date));
  const cursorDate =
    year === now.getFullYear()
      ? new Date(now.getFullYear(), now.getMonth(), now.getDate())
      : new Date(year, 11, 31);
  if (!activeSet.has(anchorKey) && year === now.getFullYear()) {
    cursorDate.setDate(cursorDate.getDate() - 1);
  }
  while (cursorDate.getFullYear() === year && activeSet.has(toLocalDateKey(cursorDate))) {
    currentStreak += 1;
    cursorDate.setDate(cursorDate.getDate() - 1);
  }

  const unnamedCustomCount = [...agentBuckets.values()].filter((entry) => {
    if (entry.cliType !== 'custom') return false;
    return (
      resolveAgentDisplayLabel(
        entry.cliType,
        entry.agentType,
        entry.configIds,
        input.agentNames
      ) === 'Custom Agent'
    );
  }).length;
  const disambiguateUnnamedCustom = unnamedCustomCount > 1;

  const agents: AnnualReviewAgentShare[] = [...agentBuckets.values()]
    .map((entry) => {
      let topModel: string | null = null;
      let topModelCount = 0;
      for (const [modelName, count] of entry.models) {
        if (count > topModelCount) {
          topModelCount = count;
          topModel = modelName;
        }
      }
      return {
        cliType: entry.cliType as AgentConfigCliType,
        agentType: entry.agentType,
        label: resolveAgentDisplayLabel(
          entry.cliType,
          entry.agentType,
          entry.configIds,
          input.agentNames,
          disambiguateUnnamedCustom
        ),
        sessions: entry.sessions,
        share: totalSessions > 0 ? entry.sessions / totalSessions : 0,
        lines: entry.lines,
        topModel,
      };
    })
    .sort((a, b) => b.sessions - a.sessions || b.lines - a.lines);

  const models: AnnualReviewModelShare[] = [...modelCounts.entries()]
    .map(([modelId, entry]) => ({
      modelId,
      label: entry.label,
      count: entry.count,
      share: totalSessions > 0 ? entry.count / totalSessions : 0,
    }))
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label))
    .slice(0, 6);

  const machines: AnnualReviewMachineShare[] = [...machineCounts.entries()]
    .map(([machineId, count]) => ({
      machineId,
      name: input.machineNames?.get(machineId) || machineId.slice(0, 12),
      sessions: count,
      share: totalSessions > 0 ? count / totalSessions : 0,
    }))
    .sort((a, b) => b.sessions - a.sessions);

  const topRepos: AnnualReviewRepoShare[] = [...repoBuckets.values()]
    .map((entry) => ({
      name: shortRepoName(entry.fullName),
      fullName: entry.fullName,
      sessions: entry.sessions,
      lines: entry.lines,
      mergedPrs: entry.mergedPrs,
      share: totalSessions > 0 ? entry.sessions / totalSessions : 0,
    }))
    .sort((a, b) => b.sessions - a.sessions || b.lines - a.lines)
    .slice(0, 6);

  const maxBranchFanout =
    childCountByParent.size > 0 ? Math.max(...childCountByParent.values()) : 0;
  const worktreeRate = totalSessions > 0 ? worktreeSessions / totalSessions : 0;
  const peakConcurrency = Math.max(
    computePeakConcurrency(intervals),
    maxBranchFanout > 0 ? Math.min(maxBranchFanout + 1, 8) : totalSessions > 0 ? 1 : 0
  );

  let peakHour = 0;
  let peakHourValue = -1;
  for (let h = 0; h < 24; h += 1) {
    if ((hourly[h] ?? 0) > peakHourValue) {
      peakHourValue = hourly[h] ?? 0;
      peakHour = h;
    }
  }
  const totalWeekdayEvents = weekday.reduce((acc, v) => acc + v, 0);
  const weekendEvents = (weekday[5] ?? 0) + (weekday[6] ?? 0);
  const weekendShare = totalWeekdayEvents > 0 ? weekendEvents / totalWeekdayEvents : 0;
  const { chronotype, nightShare, dawnShare } = classifyChronotype(hourly);

  const linesChanged = linesAdded + linesRemoved;
  const archetype = resolveArchetype({
    year,
    totalSessions,
    delegatedSessions,
    scheduledSessions,
    subagentRuns,
    worktreeRate,
    peakConcurrency,
    chronotype,
    nightShare,
    dawnShare,
    longestStreak,
    linesChanged,
    activeDays,
    mergedPrs,
    totalPrs,
    totalTokens,
    cacheReadTokens: sampledCacheReadTokens,
    agentCount: agents.length,
    topAgentShare: agents[0]?.share ?? 1,
    modelCount: models.length,
    machineCount: machines.length,
  });

  return {
    year,
    availableYears,
    source: 'workspace',
    workspaceName: input.workspaceName?.trim() || 'Lody',
    dateSpan: { firstDate, lastDate },
    summary: {
      totalSessions,
      rootSessions,
      delegatedSessions,
      scheduledSessions,
      worktreeSessions,
      archivedSessions,
      linesAdded,
      linesRemoved,
      linesChanged,
      mergedPrs,
      openPrs,
      totalPrs,
      totalTokens,
      cacheReadTokens: sampledCacheReadTokens,
      estimatedCostUsd,
      agentActiveMs,
      peakConcurrency,
      turnCount,
      sampledSessionCount,
    },
    calendar: {
      days,
      totalWeeks,
      activeDays,
      longestStreak,
      currentStreak,
      monthly,
      peakDay,
    },
    fleet: {
      agents,
      models,
      machines,
      maxBranchFanout,
      worktreeRate,
    },
    rhythm: {
      hourly,
      weekday,
      peakHour,
      weekendShare,
      chronotype,
    },
    territories: {
      topRepos,
      longestSessionTitle,
      longestSessionLines,
      topTools: topNamedCounts(toolCounts, 6),
      topMcpServers: topNamedCounts(mcpCounts, 5),
      topSkills: topNamedCounts(skillCounts, 5),
      shellCommands,
      quotesUsed,
      contextCompactions,
      permissionApprovals,
      subagentRuns,
    },
    archetype,
  };
}
