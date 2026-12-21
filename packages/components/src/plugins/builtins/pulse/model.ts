import type {
  AgentRoleSummary,
  MachineSummary,
  ObservedToolLocation,
  ProjectSummary,
  ScheduleSummary,
  SessionRef,
  SessionSummary,
  SessionTurnRecord,
} from '@lody/plugin-sdk';
import type { PulseRange } from './preferences';

export type Interval = readonly [startMs: number, endMs: number];

/** Fallback names the models print when a session or step carries none. */
export interface PulseModelLabels {
  readonly unknownModel: string;
  readonly contextCompacted: string;
  readonly runtimeRetry: string;
  readonly waitingOnAnswer: string;
  readonly delegatedSession: string;
  readonly agent: string;
  readonly subagent: string;
}

export const DEFAULT_PULSE_MODEL_LABELS: PulseModelLabels = {
  unknownModel: 'Unknown model',
  contextCompacted: 'Context compacted',
  runtimeRetry: 'Runtime retry',
  waitingOnAnswer: 'Waiting on your answer',
  delegatedSession: 'Delegated session',
  agent: 'Agent',
  subagent: 'Subagent',
};

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const NOTABLE_TOOL_MIN_DURATION_MS = 3_000;

export function resolveRangeStartMs(range: PulseRange, nowMs: number): number {
  switch (range) {
    case '24h':
      return nowMs - DAY_MS;
    case '7d':
      return nowMs - 7 * DAY_MS;
    case '30d':
      return nowMs - 30 * DAY_MS;
    case 'all':
      return 0;
  }
}

export function formatDurationCompact(ms: number): string {
  const safe = Math.max(0, Math.round(ms));
  if (safe < 1_000) return `${safe}ms`;
  const totalSeconds = Math.floor(safe / 1_000);
  if (totalSeconds < 60) {
    const tenths = Math.round(safe / 100) / 10;
    return tenths < 10 && !Number.isInteger(tenths) ? `${tenths.toFixed(1)}s` : `${totalSeconds}s`;
  }
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) {
    return seconds > 0 ? `${minutes}m ${String(seconds).padStart(2, '0')}s` : `${minutes}m`;
  }
  const hours = Math.floor(minutes / 60);
  const remMinutes = minutes % 60;
  if (hours < 100) {
    return remMinutes > 0 ? `${hours}h ${remMinutes}m` : `${hours}h`;
  }
  return `${hours}h`;
}

export function formatHoursHeadline(ms: number): { value: string; unit: string } {
  const safe = Math.max(0, ms);
  if (safe === 0) return { value: '0', unit: 'm' };
  if (safe < HOUR_MS) {
    const mins = Math.max(1, Math.round(safe / 60_000));
    return { value: String(mins), unit: 'm' };
  }
  const hours = safe / HOUR_MS;
  if (hours < 10) {
    return { value: hours.toFixed(1), unit: 'h' };
  }
  return { value: String(Math.round(hours)), unit: 'h' };
}

export function formatClockTime(epochMs: number, locale = 'en'): string {
  if (!Number.isFinite(epochMs)) return '—';
  try {
    return new Intl.DateTimeFormat(locale, {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(new Date(epochMs));
  } catch {
    return new Date(epochMs).toISOString().slice(11, 16);
  }
}

export function formatShortTimestamp(epochMs: number, locale = 'en'): string {
  if (!Number.isFinite(epochMs)) return '—';
  try {
    return new Intl.DateTimeFormat(locale, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(new Date(epochMs));
  } catch {
    return new Date(epochMs).toISOString().slice(0, 16).replace('T', ' ');
  }
}

export function formatShortDayLabel(epochMs: number, locale = 'en'): string {
  if (!Number.isFinite(epochMs)) return '—';
  try {
    return new Intl.DateTimeFormat(locale, {
      weekday: 'short',
      day: 'numeric',
    }).format(new Date(epochMs));
  } catch {
    return new Date(epochMs).toISOString().slice(5, 10);
  }
}

/** Merge overlapping `[start, end]` intervals and return non-overlapping sorted spans. */
export function mergeIntervals(intervals: readonly Interval[]): Interval[] {
  const valid = intervals
    .filter(([start, end]) => Number.isFinite(start) && Number.isFinite(end) && end >= start)
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (valid.length === 0) return [];
  const merged: Array<[number, number]> = [[valid[0]![0], valid[0]![1]]];
  for (let i = 1; i < valid.length; i += 1) {
    const [start, end] = valid[i]!;
    const last = merged[merged.length - 1]!;
    if (start <= last[1]) {
      if (end > last[1]) last[1] = end;
    } else {
      merged.push([start, end]);
    }
  }
  return merged;
}

export function sumIntervalsMs(intervals: readonly Interval[]): number {
  let sum = 0;
  for (const [start, end] of mergeIntervals(intervals)) {
    sum += Math.max(0, end - start);
  }
  return sum;
}

/** Sweep-line peak concurrency across `[startMs, endMs]` active execution spans. */
export function computePeakConcurrency(intervals: readonly Interval[]): {
  readonly count: number;
  readonly atMs: number | null;
} {
  const events: Array<{ t: number; delta: 1 | -1 }> = [];
  for (const [start, end] of intervals) {
    if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) continue;
    events.push({ t: start, delta: 1 });
    events.push({ t: Math.max(start + 1, end), delta: -1 });
  }
  if (events.length === 0) return { count: 0, atMs: null };
  events.sort((a, b) => a.t - b.t || a.delta - b.delta);
  let active = 0;
  let peak = 0;
  let peakAt: number | null = null;
  for (const event of events) {
    active += event.delta;
    if (active > peak) {
      peak = active;
      peakAt = event.t;
    }
  }
  return { count: peak, atMs: peakAt };
}

export function computeMedian(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]!
    : Math.round((sorted[mid - 1]! + sorted[mid]!) / 2);
}

export type TraceStepKind =
  | 'command'
  | 'tool'
  | 'subagent'
  | 'delegation'
  | 'waiting'
  | 'compaction'
  | 'retry';

export type TraceStepStatus = 'running' | 'completed' | 'failed' | 'waiting' | 'neutral';

export interface TraceStep {
  readonly id: string;
  readonly turnId?: string;
  readonly kind: TraceStepKind;
  readonly label: string;
  readonly detail?: string;
  readonly command?: string;
  readonly mcpServer?: string;
  readonly modelLabel?: string;
  readonly status: TraceStepStatus;
  readonly startedAt: number;
  readonly endedAt: number;
  readonly durationMs: number;
  readonly hasExactTiming: boolean;
  readonly leftPct: number;
  readonly widthPct: number;
  readonly isNotable: boolean;
  readonly isRemote: boolean;
  readonly locations: readonly ObservedToolLocation[];
  readonly targetSession?: SessionRef;
  readonly subagentRunId?: string;
}

export interface SessionTraceModel {
  readonly spanStartMs: number;
  readonly spanEndMs: number;
  readonly totalElapsedMs: number;
  readonly breakdown: {
    readonly toolsMs: number;
    readonly modelMs: number;
    readonly waitingMs: number;
    readonly idleMs: number;
    readonly toolsPct: number;
    readonly modelPct: number;
    readonly waitingPct: number;
    readonly idlePct: number;
  };
  readonly counts: {
    readonly turns: number;
    readonly steps: number;
    readonly commands: number;
    readonly failedSteps: number;
    readonly subagents: number;
    readonly delegations: number;
    readonly compactions: number;
    readonly retries: number;
    readonly unreportedToolTimings: number;
  };
  readonly routineSummary: {
    readonly count: number;
    readonly totalMs: number;
    readonly densityBins: readonly number[];
    readonly failureTicksPct: readonly number[];
    readonly compactionTicksPct: readonly number[];
  };
  readonly steps: readonly TraceStep[];
  readonly axisTicks: readonly { readonly pct: number; readonly timeMs: number }[];
}

function summarizeCommandLabel(command: string): string {
  const firstLine = command.split('\n')[0]?.trim() ?? '';
  if (!firstLine) return 'command';
  const tokens = firstLine.split(/\s+/).filter(Boolean);
  let startIdx = 0;
  while (startIdx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[startIdx]!)) {
    startIdx += 1;
  }
  const clean = tokens.slice(startIdx, startIdx + 3).join(' ') || firstLine;
  return clean.length > 40 ? `${clean.slice(0, 39)}…` : clean;
}

function resolveModelDisplay(
  session: SessionSummary | undefined,
  labels: PulseModelLabels
): string {
  if (!session) return labels.unknownModel;
  return (
    session.lastModel?.name?.trim() ||
    session.lastModel?.modelId?.trim() ||
    session.agentType?.trim() ||
    session.cliType?.trim() ||
    labels.unknownModel
  );
}

export function buildSessionTrace(input: {
  readonly session: SessionSummary | undefined;
  readonly turns: readonly SessionTurnRecord[];
  readonly childSessions: readonly SessionSummary[];
  readonly nowMs: number;
  readonly labels?: PulseModelLabels;
}): SessionTraceModel {
  const { session, turns, childSessions, nowMs } = input;
  const labels = input.labels ?? DEFAULT_PULSE_MODEL_LABELS;
  const chronologicalTurns = [...turns]
    .filter((t) => Number.isFinite(t.createdAt))
    .sort((a, b) => a.createdAt - b.createdAt);

  const assistantTurns = chronologicalTurns.filter((t) => t.role === 'assistant');

  let minTime = session?.createdAt ?? nowMs;
  let maxTime = session?.updatedAt ?? minTime;

  if (chronologicalTurns.length > 0) {
    minTime = chronologicalTurns[0]!.createdAt;
    maxTime = minTime;
    for (const turn of chronologicalTurns) {
      if (turn.createdAt < minTime) minTime = turn.createdAt;
      const turnEnd = turn.endedAt ?? (turn.finished ? turn.createdAt : nowMs);
      if (turnEnd > maxTime) maxTime = turnEnd;
    }
  }
  for (const child of childSessions) {
    if (child.createdAt < minTime) minTime = child.createdAt;
    const childEnd =
      child.status === 'busy' || child.status === 'waiting'
        ? Math.max(child.updatedAt, nowMs)
        : child.updatedAt;
    if (childEnd > maxTime) maxTime = childEnd;
  }
  if (session && (session.status === 'busy' || session.status === 'waiting')) {
    maxTime = Math.max(maxTime, nowMs);
  }
  if (maxTime < minTime) maxTime = minTime;

  const spanDuration = Math.max(1, maxTime - minTime);
  const toPct = (t: number) => Math.min(100, Math.max(0, ((t - minTime) / spanDuration) * 100));

  let toolsMs = 0;
  let modelMs = 0;
  let waitingMs = 0;
  let commandsCount = 0;
  let failedSteps = 0;
  let subagentsCount = 0;
  let compactionsCount = 0;
  let retriesCount = 0;
  let unreportedToolTimings = 0;

  type DraftStep = Omit<TraceStep, 'leftPct' | 'widthPct'>;
  const draftSteps: DraftStep[] = [];
  const turnIntervals: Interval[] = [];

  for (const turn of assistantTurns) {
    const turnStart = turn.createdAt;
    const rawTurnEnd = turn.endedAt ?? (turn.finished ? turnStart : Math.max(turnStart, nowMs));
    const turnEnd = Math.max(turnStart, rawTurnEnd);
    const turnTotalMs = Math.max(0, turnEnd - turnStart);
    const turnWaitMs = Math.min(turnTotalMs, Math.max(0, turn.permissionWaitMs ?? 0));
    const effectiveTurnWorkMs = Math.max(0, turnTotalMs - turnWaitMs);
    turnIntervals.push([turnStart, turnEnd]);
    waitingMs += turnWaitMs;

    const toolSpansInTurn: Interval[] = [];
    const totalCallsInTurn = Math.max(1, turn.toolCalls.length);

    turn.toolCalls.forEach((call, index) => {
      if (call.activityKind === 'context_compaction') {
        compactionsCount += 1;
        const at = call.startedAt ?? turnStart;
        draftSteps.push({
          id: `compaction:${turn.turnId}:${call.toolCallId}`,
          turnId: turn.turnId,
          kind: 'compaction',
          label: labels.contextCompacted,
          detail: call.title || undefined,
          status: 'neutral',
          startedAt: at,
          endedAt: call.endedAt ?? at,
          durationMs: Math.max(0, (call.endedAt ?? at) - at),
          hasExactTiming: call.startedAt !== undefined,
          isNotable: true,
          isRemote: false,
          locations: call.locations,
        });
        return;
      }

      if (call.activityKind === 'codex_retry') {
        retriesCount += 1;
        const at = call.startedAt ?? turnStart;
        draftSteps.push({
          id: `retry:${turn.turnId}:${call.toolCallId}`,
          turnId: turn.turnId,
          kind: 'retry',
          label: call.title || labels.runtimeRetry,
          status: 'waiting',
          startedAt: at,
          endedAt: call.endedAt ?? at,
          durationMs: Math.max(0, (call.endedAt ?? at) - at),
          hasExactTiming: call.startedAt !== undefined,
          isNotable: true,
          isRemote: false,
          locations: call.locations,
        });
        return;
      }

      const isCommand = call.acpKind === 'execute' || Boolean(call.command);
      if (isCommand) commandsCount += 1;
      if (call.status === 'failed') failedSteps += 1;

      const hasExact = call.startedAt !== undefined;
      let stepStart: number;
      let stepEnd: number;

      if (call.startedAt !== undefined) {
        stepStart = call.startedAt;
        stepEnd =
          call.endedAt !== undefined
            ? Math.max(stepStart, call.endedAt)
            : call.status === 'running'
              ? Math.max(stepStart, nowMs)
              : stepStart;
        toolSpansInTurn.push([
          Math.max(turnStart, stepStart),
          Math.min(turnEnd, Math.max(turnStart, stepEnd)),
        ]);
      } else {
        unreportedToolTimings += 1;
        const slice = turnTotalMs / totalCallsInTurn;
        stepStart = Math.round(turnStart + slice * index);
        stepEnd = Math.round(stepStart + slice);
      }

      const durationMs = hasExact ? Math.max(0, stepEnd - stepStart) : 0;
      const primaryLabel = call.command
        ? summarizeCommandLabel(call.command)
        : call.mcpServer
          ? `${call.mcpServer} · ${call.title || call.toolName}`
          : call.title || call.toolName || call.acpKind;

      const isNotable =
        call.status === 'failed' ||
        call.status === 'running' ||
        Boolean(call.mcpServer) ||
        (hasExact && durationMs >= NOTABLE_TOOL_MIN_DURATION_MS) ||
        (isCommand && (!hasExact || durationMs >= 1_000));

      draftSteps.push({
        id: `tool:${turn.turnId}:${call.toolCallId}`,
        turnId: turn.turnId,
        kind: isCommand ? 'command' : 'tool',
        label: primaryLabel,
        detail: call.title && call.title !== primaryLabel ? call.title : call.toolName,
        command: call.command,
        mcpServer: call.mcpServer,
        status:
          call.status === 'failed'
            ? 'failed'
            : call.status === 'running'
              ? 'running'
              : 'completed',
        startedAt: stepStart,
        endedAt: stepEnd,
        durationMs,
        hasExactTiming: hasExact,
        isNotable,
        isRemote: false,
        locations: call.locations,
      });
    });

    for (const sub of turn.subagentRuns) {
      subagentsCount += 1;
      if (sub.status === 'failed') failedSteps += 1;
      const subStart = sub.startedAt ?? turnStart;
      const subEnd =
        sub.endedAt ??
        (sub.status === 'running' ? Math.max(subStart, nowMs) : Math.max(subStart, turnEnd));
      if (sub.startedAt !== undefined) {
        toolSpansInTurn.push([
          Math.max(turnStart, subStart),
          Math.min(turnEnd, Math.max(turnStart, subEnd)),
        ]);
      }
      draftSteps.push({
        id: `subagent:${turn.turnId}:${sub.runId}`,
        turnId: turn.turnId,
        kind: 'subagent',
        label: sub.title,
        detail: sub.latestStepPreview,
        modelLabel: sub.modelId,
        status:
          sub.status === 'failed'
            ? 'failed'
            : sub.status === 'running'
              ? 'running'
              : 'completed',
        startedAt: subStart,
        endedAt: Math.max(subStart, subEnd),
        durationMs: Math.max(0, subEnd - subStart),
        hasExactTiming: sub.startedAt !== undefined,
        isNotable: true,
        isRemote: false,
        locations: [],
        subagentRunId: sub.runId,
      });
    }

    if (turnWaitMs > 0) {
      const waitEnd = turnEnd;
      const waitStart = Math.max(turnStart, waitEnd - turnWaitMs);
      draftSteps.push({
        id: `wait:${turn.turnId}`,
        turnId: turn.turnId,
        kind: 'waiting',
        label: labels.waitingOnAnswer,
        status: 'waiting',
        startedAt: waitStart,
        endedAt: waitEnd,
        durationMs: turnWaitMs,
        hasExactTiming: true,
        isNotable: true,
        isRemote: false,
        locations: [],
      });
    }

    const turnToolMs = Math.min(effectiveTurnWorkMs, sumIntervalsMs(toolSpansInTurn));
    toolsMs += turnToolMs;
    modelMs += Math.max(0, effectiveTurnWorkMs - turnToolMs);
  }

  if (session?.status === 'waiting' && session.awaitingUserSince !== undefined) {
    const liveWaitStart = Math.max(minTime, session.awaitingUserSince);
    const liveWaitEnd = Math.max(liveWaitStart, nowMs);
    const liveWaitMs = liveWaitEnd - liveWaitStart;
    waitingMs += liveWaitMs;
    draftSteps.push({
      id: `live-wait:${session.session.sessionId}`,
      kind: 'waiting',
      label: session.pendingInteraction?.title || labels.waitingOnAnswer,
      status: 'waiting',
      startedAt: liveWaitStart,
      endedAt: liveWaitEnd,
      durationMs: liveWaitMs,
      hasExactTiming: true,
      isNotable: true,
      isRemote: false,
      locations: [],
    });
  }

  for (const child of childSessions) {
    const childStart = child.createdAt;
    const childEnd =
      child.status === 'busy' || child.status === 'waiting'
        ? Math.max(childStart, nowMs)
        : Math.max(childStart, child.updatedAt);
    const isRemote = Boolean(session && child.session.machineId !== session.session.machineId);
    if (child.failedLatestTurn) failedSteps += 1;
    draftSteps.push({
      id: `delegation:${child.session.sessionId}`,
      kind: 'delegation',
      label: child.title || labels.delegatedSession,
      modelLabel: resolveModelDisplay(child, labels),
      status: child.failedLatestTurn
        ? 'failed'
        : child.status === 'waiting'
          ? 'waiting'
          : child.status === 'busy'
            ? 'running'
            : 'completed',
      startedAt: childStart,
      endedAt: childEnd,
      durationMs: Math.max(0, childEnd - childStart),
      hasExactTiming: true,
      isNotable: true,
      isRemote,
      locations: [],
      targetSession: child.session,
    });
  }

  draftSteps.sort((a, b) => a.startedAt - b.startedAt || b.durationMs - a.durationMs);

  const steps: TraceStep[] = draftSteps.map((step) => {
    const leftPct = toPct(step.startedAt);
    const rawRightPct = toPct(step.endedAt);
    const widthPct = Math.min(100 - leftPct, Math.max(1.2, rawRightPct - leftPct));
    return {
      ...step,
      leftPct,
      widthPct,
    };
  });

  const BIN_COUNT = 24;
  const bins = Array.from({ length: BIN_COUNT }, () => 0);
  let routineCount = 0;
  let routineTotalMs = 0;
  const failureTicksPct: number[] = [];
  const compactionTicksPct: number[] = [];

  for (const step of steps) {
    if (step.status === 'failed') {
      failureTicksPct.push(step.leftPct);
    }
    if (step.kind === 'compaction') {
      compactionTicksPct.push(step.leftPct);
    }
    if (!step.isNotable) {
      routineCount += 1;
      routineTotalMs += step.durationMs;
      const binIdx = Math.min(
        BIN_COUNT - 1,
        Math.max(0, Math.floor((step.leftPct / 100) * BIN_COUNT))
      );
      bins[binIdx] = (bins[binIdx] ?? 0) + 1;
    }
  }
  const maxBin = Math.max(1, ...bins);
  const densityBins = bins.map((count) => count / maxBin);

  const totalElapsedMs = Math.max(0, maxTime - minTime);
  const activeSum = toolsMs + modelMs + waitingMs;
  const idleMs = Math.max(0, totalElapsedMs - sumIntervalsMs(turnIntervals));
  const denom = Math.max(1, activeSum + idleMs);

  const toolsPct = Math.round((toolsMs / denom) * 100);
  const modelPct = Math.round((modelMs / denom) * 100);
  const waitingPct = Math.round((waitingMs / denom) * 100);
  const idlePct = Math.max(0, 100 - toolsPct - modelPct - waitingPct);

  const axisTicks = [0, 0.33, 0.66, 1].map((ratio) => ({
    pct: Math.round(ratio * 100),
    timeMs: Math.round(minTime + spanDuration * ratio),
  }));

  return {
    spanStartMs: minTime,
    spanEndMs: maxTime,
    totalElapsedMs,
    breakdown: {
      toolsMs,
      modelMs,
      waitingMs,
      idleMs,
      toolsPct,
      modelPct,
      waitingPct,
      idlePct,
    },
    counts: {
      turns: assistantTurns.length,
      steps: steps.length,
      commands: commandsCount,
      failedSteps,
      subagents: subagentsCount,
      delegations: childSessions.length,
      compactions: compactionsCount,
      retries: retriesCount,
      unreportedToolTimings,
    },
    routineSummary: {
      count: routineCount,
      totalMs: routineTotalMs,
      densityBins,
      failureTicksPct,
      compactionTicksPct,
    },
    steps,
    axisTicks,
  };
}

export interface PulseDayBucket {
  readonly dayStartMs: number;
  readonly agentMs: number;
  readonly sessionCount: number;
  readonly intensity: 0 | 1 | 2 | 3;
}

export interface PulseModelRow {
  readonly key: string;
  readonly label: string;
  readonly runtimeMs: number;
  readonly sharePct: number;
  readonly turns: number;
  readonly sessions: number;
  readonly isRemainder?: boolean;
}

export interface PulseHandoffRow {
  readonly key: string;
  readonly fromLabel: string;
  readonly toLabel: string;
  readonly count: number;
  readonly remoteCount: number;
  readonly unfinishedCount: number;
  readonly failedCount: number;
}

export interface PulseFailingToolRow {
  readonly key: string;
  readonly label: string;
  readonly kind: 'command' | 'mcp' | 'tool';
  readonly failed: number;
  readonly total: number;
}

export interface ActiveFleetNode {
  readonly session: SessionSummary;
  readonly machineName: string;
  readonly roleName?: string;
  readonly modelLabel: string;
  readonly waitingDurationMs?: number;
  readonly contextPct?: number;
  readonly children: readonly ActiveFleetNode[];
}

export interface WorkspacePulseModel {
  readonly range: PulseRange;
  readonly windowStartMs: number;
  readonly windowEndMs: number;
  readonly headline: {
    readonly agentHoursMs: number;
    readonly totalTurns: number;
    readonly sampledSessionCount: number;
    readonly totalSessionsInRange: number;
    readonly conversations: {
      readonly total: number;
      readonly fromYou: number;
      readonly delegated: number;
      readonly scheduled: number;
      readonly projectCount: number;
      readonly machineCount: number;
    };
    readonly peakConcurrency: {
      readonly count: number;
      readonly atMs: number | null;
    };
    readonly delivery: {
      readonly mergedPrs: number;
      readonly openPrs: number;
      readonly closedPrs: number;
      readonly unpublishedSessions: number;
      readonly additions: number;
      readonly deletions: number;
    };
  };
  readonly cadence: {
    readonly buckets: readonly PulseDayBucket[];
    readonly activeDays: number;
    readonly totalDays: number;
    readonly typicalActiveDayMs: number;
    readonly busiestDay: { readonly dayStartMs: number; readonly agentMs: number } | null;
  };
  readonly timeSplit: {
    readonly toolsMs: number;
    readonly modelMs: number;
    readonly waitingMs: number;
    readonly toolsPct: number;
    readonly modelPct: number;
    readonly waitingPct: number;
  };
  readonly waitingOnYou: {
    readonly askCount: number;
    readonly typicalWaitMs: number;
    readonly longestWaitMs: number;
    readonly liveWaitingCount: number;
  };
  readonly models: {
    readonly totalModels: number;
    readonly rows: readonly PulseModelRow[];
  };
  readonly handoffs: {
    readonly totalHandoffs: number;
    readonly remoteHandoffs: number;
    readonly rows: readonly PulseHandoffRow[];
  };
  readonly diagnostics: {
    readonly toolFriction: {
      readonly totalCalls: number;
      readonly commandCalls: number;
      readonly failedCalls: number;
      readonly topFailing: readonly PulseFailingToolRow[];
    };
    readonly contextHealth: {
      readonly compactions: number;
      readonly retries: number;
      readonly highPressureSessions: readonly {
        readonly session: SessionSummary;
        readonly pct: number;
      }[];
    };
    readonly outcomes: {
      readonly completedTurns: number;
      readonly failedTurns: number;
      readonly cancelledTurns: number;
      readonly failedLatestSessions: readonly SessionSummary[];
      readonly unpublishedSessions: readonly SessionSummary[];
      readonly settledUnarchivedWorktrees: readonly SessionSummary[];
    };
  };
  readonly activeFleet: readonly ActiveFleetNode[];
}

function localDayStartMs(epochMs: number): number {
  const d = new Date(epochMs);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

export function buildWorkspacePulse(input: {
  readonly sessions: readonly SessionSummary[];
  readonly sampledTurnsBySessionId: ReadonlyMap<string, readonly SessionTurnRecord[]>;
  readonly machines: readonly MachineSummary[];
  readonly projects: readonly ProjectSummary[];
  readonly roles: readonly AgentRoleSummary[];
  readonly schedules: readonly ScheduleSummary[];
  readonly range: PulseRange;
  readonly nowMs: number;
  readonly labels?: PulseModelLabels;
}): WorkspacePulseModel {
  const { sessions, sampledTurnsBySessionId, machines, roles, range, nowMs } = input;
  const labels = input.labels ?? DEFAULT_PULSE_MODEL_LABELS;
  const rawStart = resolveRangeStartMs(range, nowMs);
  const byId = new Map(sessions.map((s) => [s.session.sessionId, s]));
  const machineNames = new Map(machines.map((m) => [m.machine.machineId, m.name]));
  const roleNames = new Map(roles.map((r) => [r.roleId, r.name]));

  const inRange = sessions.filter(
    (s) =>
      s.updatedAt >= rawStart ||
      s.createdAt >= rawStart ||
      s.status === 'busy' ||
      s.status === 'waiting'
  );

  let earliestInRange = nowMs;
  for (const s of inRange) {
    if (s.createdAt < earliestInRange) earliestInRange = s.createdAt;
  }
  const windowStartMs = range === 'all' ? (inRange.length > 0 ? earliestInRange : nowMs - 7 * DAY_MS) : rawStart;
  const windowEndMs = nowMs;

  let fromYou = 0;
  let delegated = 0;
  let scheduled = 0;
  const projectKeys = new Set<string>();
  const machineKeys = new Set<string>();
  const seenPrUrls = new Map<string, 'open' | 'closed' | 'merged'>();
  let additions = 0;
  let deletions = 0;
  const unpublishedSessions: SessionSummary[] = [];
  const failedLatestSessions: SessionSummary[] = [];
  const settledUnarchivedWorktrees: SessionSummary[] = [];
  const highPressureSessions: Array<{ session: SessionSummary; pct: number }> = [];

  for (const s of inRange) {
    machineKeys.add(s.session.machineId);
    if (s.project) projectKeys.add(`${s.project.machineId}:${s.project.projectId}`);
    if (s.openedBySessionId) delegated += 1;
    else if (s.scheduleId) scheduled += 1;
    else fromYou += 1;

    for (const pr of s.pullRequests) {
      if (!seenPrUrls.has(pr.url) || pr.state === 'merged') {
        seenPrUrls.set(pr.url, pr.state);
      }
    }
    if (s.diffStats) {
      additions += s.diffStats.additions;
      deletions += s.diffStats.deletions;
    }
    if (!s.archived && s.unpublishedChanges) {
      unpublishedSessions.push(s);
    }
    if (!s.archived && s.failedLatestTurn) {
      failedLatestSessions.push(s);
    }
    if (!s.archived && s.isWorktree && s.settledAt !== undefined && s.status === 'idle') {
      settledUnarchivedWorktrees.push(s);
    }
    if (
      !s.archived &&
      s.contextWindowUsage?.maxTokens &&
      s.contextWindowUsage.maxTokens > 0
    ) {
      const pct = Math.round(
        (s.contextWindowUsage.usedTokens / s.contextWindowUsage.maxTokens) * 100
      );
      if (pct >= 85) {
        highPressureSessions.push({ session: s, pct });
      }
    }
  }
  highPressureSessions.sort((a, b) => b.pct - a.pct);

  let mergedPrs = 0;
  let openPrs = 0;
  let closedPrs = 0;
  for (const state of seenPrUrls.values()) {
    if (state === 'merged') mergedPrs += 1;
    else if (state === 'open') openPrs += 1;
    else closedPrs += 1;
  }

  let sampledSessionCount = 0;
  let totalTurns = 0;
  let toolsMs = 0;
  let modelMs = 0;
  let waitingMs = 0;
  const waitSamplesMs: number[] = [];
  let liveWaitingCount = 0;
  const allTurnSpans: Interval[] = [];
  // Per-day spans are merged with mergeIntervals before summing: concurrent
  // turns overlap, and summing raw turn durations inflates a busy day past its
  // wall-clock hours (13 parallel agents over 24h reported as a 300h day).
  const daySpans = new Map<number, Interval[]>();
  const daySessions = new Map<number, Set<string>>();

  const modelStats = new Map<
    string,
    { label: string; runtimeMs: number; turns: number; sessions: Set<string> }
  >();
  const handoffStats = new Map<
    string,
    {
      fromLabel: string;
      toLabel: string;
      count: number;
      remoteCount: number;
      unfinishedCount: number;
      failedCount: number;
    }
  >();

  let totalToolCalls = 0;
  let commandCalls = 0;
  let failedToolCalls = 0;
  const toolFailureMap = new Map<
    string,
    { label: string; kind: 'command' | 'mcp' | 'tool'; failed: number; total: number }
  >();
  let compactions = 0;
  let retries = 0;
  let completedTurns = 0;
  let failedTurns = 0;
  let cancelledTurns = 0;

  const actorLabel = (s: SessionSummary | undefined): string => {
    if (!s) return labels.agent;
    if (s.agentRoleId && roleNames.has(s.agentRoleId)) {
      return roleNames.get(s.agentRoleId)!;
    }
    return resolveModelDisplay(s, labels);
  };

  let totalHandoffs = 0;
  let remoteHandoffs = 0;
  for (const s of inRange) {
    if (!s.openedBySessionId) continue;
    const opener =
      byId.get(s.openedBySessionId) ??
      (s.openedByRootSessionId ? byId.get(s.openedByRootSessionId) : undefined);
    const fromLabel = actorLabel(opener);
    const toLabel = actorLabel(s);
    const key = `${fromLabel}→${toLabel}`;
    const isRemote = Boolean(opener && opener.session.machineId !== s.session.machineId);
    const isUnfinished = s.status === 'busy' || s.status === 'waiting';
    const isFailed = Boolean(s.failedLatestTurn);
    totalHandoffs += 1;
    if (isRemote) remoteHandoffs += 1;
    const existing = handoffStats.get(key) ?? {
      fromLabel,
      toLabel,
      count: 0,
      remoteCount: 0,
      unfinishedCount: 0,
      failedCount: 0,
    };
    existing.count += 1;
    if (isRemote) existing.remoteCount += 1;
    if (isUnfinished) existing.unfinishedCount += 1;
    if (isFailed) existing.failedCount += 1;
    handoffStats.set(key, existing);
  }

  for (const s of inRange) {
    const modelLabel = resolveModelDisplay(s, labels);
    const modelEntry = modelStats.get(modelLabel) ?? {
      label: modelLabel,
      runtimeMs: 0,
      turns: 0,
      sessions: new Set<string>(),
    };
    modelEntry.sessions.add(s.session.sessionId);
    modelStats.set(modelLabel, modelEntry);

    if (s.status === 'waiting') {
      liveWaitingCount += 1;
      if (s.awaitingUserSince !== undefined && s.awaitingUserSince <= nowMs) {
        const liveWait = nowMs - s.awaitingUserSince;
        waitingMs += liveWait;
        waitSamplesMs.push(liveWait);
      }
    }

    const turns = sampledTurnsBySessionId.get(s.session.sessionId);
    if (!turns) {
      const dayKey = localDayStartMs(s.updatedAt);
      let set = daySessions.get(dayKey);
      if (!set) {
        set = new Set();
        daySessions.set(dayKey, set);
      }
      set.add(s.session.sessionId);
      continue;
    }

    sampledSessionCount += 1;

    for (const turn of turns) {
      if (turn.role !== 'assistant') continue;
      const turnStart = turn.createdAt;
      const turnEnd = Math.max(
        turnStart,
        turn.endedAt ?? (turn.finished ? turnStart : Math.max(turnStart, nowMs))
      );
      if (turnEnd < rawStart) continue;

      totalTurns += 1;
      modelEntry.turns += 1;

      if (turn.finished) {
        if (turn.stopReason === 'error') failedTurns += 1;
        else if (turn.stopReason === 'cancelled') cancelledTurns += 1;
        else completedTurns += 1;
      }

      const turnTotalMs = Math.max(0, turnEnd - turnStart);
      const turnWaitMs = Math.min(turnTotalMs, Math.max(0, turn.permissionWaitMs ?? 0));
      const effectiveWorkMs = Math.max(0, turnTotalMs - turnWaitMs);
      if (turnWaitMs > 0) {
        waitingMs += turnWaitMs;
        waitSamplesMs.push(turnWaitMs);
      }

      if (turnTotalMs > 0) {
        allTurnSpans.push([turnStart, turnEnd]);
      }
      modelEntry.runtimeMs += effectiveWorkMs;

      // Split the span at midnight boundaries so each day gets only the
      // wall-clock segment that ran inside it.
      for (
        let segStart = localDayStartMs(turnStart);
        segStart < turnEnd;
        segStart += DAY_MS
      ) {
        if (turnTotalMs > 0) {
          let spans = daySpans.get(segStart);
          if (!spans) {
            spans = [];
            daySpans.set(segStart, spans);
          }
          spans.push([Math.max(turnStart, segStart), Math.min(turnEnd, segStart + DAY_MS)]);
        }
        let set = daySessions.get(segStart);
        if (!set) {
          set = new Set();
          daySessions.set(segStart, set);
        }
        set.add(s.session.sessionId);
      }

      const toolSpans: Interval[] = [];
      for (const call of turn.toolCalls) {
        if (call.activityKind === 'context_compaction') {
          compactions += 1;
          continue;
        }
        if (call.activityKind === 'codex_retry') {
          retries += 1;
          continue;
        }

        totalToolCalls += 1;
        const isCmd = call.acpKind === 'execute' || Boolean(call.command);
        if (isCmd) commandCalls += 1;

        const bucketKind: 'command' | 'mcp' | 'tool' = call.mcpServer
          ? 'mcp'
          : isCmd
            ? 'command'
            : 'tool';
        const bucketLabel = call.mcpServer
          ? `mcp:${call.mcpServer}`
          : call.command
            ? summarizeCommandLabel(call.command)
            : call.toolName || call.title || call.acpKind;

        const stat = toolFailureMap.get(bucketLabel) ?? {
          label: bucketLabel,
          kind: bucketKind,
          failed: 0,
          total: 0,
        };
        stat.total += 1;
        if (call.status === 'failed') {
          failedToolCalls += 1;
          stat.failed += 1;
        }
        toolFailureMap.set(bucketLabel, stat);

        if (call.startedAt !== undefined) {
          const end =
            call.endedAt !== undefined
              ? Math.max(call.startedAt, call.endedAt)
              : call.status === 'running'
                ? Math.max(call.startedAt, nowMs)
                : call.startedAt;
          toolSpans.push([
            Math.max(turnStart, call.startedAt),
            Math.min(turnEnd, Math.max(turnStart, end)),
          ]);
        }
      }

      for (const sub of turn.subagentRuns) {
        const toLabel = sub.modelId || sub.title || labels.subagent;
        const key = `${modelLabel}→${toLabel}`;
        totalHandoffs += 1;
        const existing = handoffStats.get(key) ?? {
          fromLabel: modelLabel,
          toLabel,
          count: 0,
          remoteCount: 0,
          unfinishedCount: 0,
          failedCount: 0,
        };
        existing.count += 1;
        if (sub.status === 'running') existing.unfinishedCount += 1;
        if (sub.status === 'failed') existing.failedCount += 1;
        handoffStats.set(key, existing);

        if (sub.startedAt !== undefined) {
          const subEnd =
            sub.endedAt ?? (sub.status === 'running' ? Math.max(sub.startedAt, nowMs) : turnEnd);
          toolSpans.push([
            Math.max(turnStart, sub.startedAt),
            Math.min(turnEnd, Math.max(turnStart, subEnd)),
          ]);
        }
      }

      const turnToolsMs = Math.min(effectiveWorkMs, sumIntervalsMs(toolSpans));
      toolsMs += turnToolsMs;
      modelMs += Math.max(0, effectiveWorkMs - turnToolsMs);
    }
  }

  const agentHoursMs = toolsMs + modelMs + waitingMs;
  const peakConcurrency = computePeakConcurrency(allTurnSpans);

  const todayStart = localDayStartMs(nowMs);
  const bucketDaysCount =
    range === '24h'
      ? 2
      : range === '7d'
        ? 7
        : range === '30d'
          ? 28
          : Math.min(28, Math.max(7, Math.ceil((todayStart - localDayStartMs(windowStartMs)) / DAY_MS) + 1));
  const rawBuckets: Array<{ dayStartMs: number; agentMs: number; sessionCount: number }> = [];
  for (let i = bucketDaysCount - 1; i >= 0; i -= 1) {
    const dayStartMs = todayStart - i * DAY_MS;
    rawBuckets.push({
      dayStartMs,
      agentMs: sumIntervalsMs(daySpans.get(dayStartMs) ?? []),
      sessionCount: daySessions.get(dayStartMs)?.size ?? 0,
    });
  }
  const maxDayAgentMs = Math.max(0, ...rawBuckets.map((b) => b.agentMs));
  let busiestDay: { dayStartMs: number; agentMs: number } | null = null;
  const activeDayDurations: number[] = [];

  const buckets: PulseDayBucket[] = rawBuckets.map((b) => {
    if (b.agentMs > 0 || b.sessionCount > 0) {
      activeDayDurations.push(b.agentMs);
      if (!busiestDay || b.agentMs > busiestDay.agentMs) {
        busiestDay = { dayStartMs: b.dayStartMs, agentMs: b.agentMs };
      }
    }
    let intensity: 0 | 1 | 2 | 3 = 0;
    if (b.agentMs > 0 && maxDayAgentMs > 0) {
      const ratio = b.agentMs / maxDayAgentMs;
      intensity = ratio >= 0.66 ? 3 : ratio >= 0.33 ? 2 : 1;
    } else if (b.sessionCount > 0) {
      intensity = 1;
    }
    return { ...b, intensity };
  });

  const timeDenom = Math.max(1, agentHoursMs);
  const toolsPct = agentHoursMs > 0 ? Math.round((toolsMs / timeDenom) * 100) : 0;
  const waitingPct = agentHoursMs > 0 ? Math.round((waitingMs / timeDenom) * 100) : 0;
  const modelPct = agentHoursMs > 0 ? Math.max(0, 100 - toolsPct - waitingPct) : 0;

  const sortedModels = [...modelStats.values()].sort(
    (a, b) => b.runtimeMs - a.runtimeMs || b.turns - a.turns || b.sessions.size - a.sessions.size
  );
  const totalModelRuntime = Math.max(
    1,
    sortedModels.reduce((acc, item) => acc + item.runtimeMs, 0)
  );
  const totalModelSessions = Math.max(
    1,
    sortedModels.reduce((acc, item) => acc + item.sessions.size, 0)
  );
  const useRuntimeBasis = sortedModels.some((m) => m.runtimeMs > 0);
  const topModels = sortedModels.slice(0, 4);
  const restModels = sortedModels.slice(4);

  const modelRows: PulseModelRow[] = topModels.map((m) => ({
    key: m.label,
    label: m.label,
    runtimeMs: m.runtimeMs,
    sharePct: Math.round(
      ((useRuntimeBasis ? m.runtimeMs : m.sessions.size) /
        (useRuntimeBasis ? totalModelRuntime : totalModelSessions)) *
        100
    ),
    turns: m.turns,
    sessions: m.sessions.size,
  }));
  if (restModels.length > 0) {
    const restRuntime = restModels.reduce((acc, m) => acc + m.runtimeMs, 0);
    const restTurns = restModels.reduce((acc, m) => acc + m.turns, 0);
    const restSessions = restModels.reduce((acc, m) => acc + m.sessions.size, 0);
    modelRows.push({
      key: '__remainder__',
      label: `+${restModels.length}`,
      runtimeMs: restRuntime,
      sharePct: Math.round(
        ((useRuntimeBasis ? restRuntime : restSessions) /
          (useRuntimeBasis ? totalModelRuntime : totalModelSessions)) *
          100
      ),
      turns: restTurns,
      sessions: restSessions,
      isRemainder: true,
    });
  }

  const handoffRows: PulseHandoffRow[] = [...handoffStats.entries()]
    .map(([key, value]) => ({ key, ...value }))
    .sort((a, b) => b.count - a.count || b.remoteCount - a.remoteCount)
    .slice(0, 6);

  const topFailing: PulseFailingToolRow[] = [...toolFailureMap.entries()]
    .filter(([, stat]) => stat.failed > 0)
    .map(([key, stat]) => ({ key, ...stat }))
    .sort((a, b) => b.failed - a.failed || b.total - a.total)
    .slice(0, 5);

  const activeSessions = sessions.filter(
    (s) => !s.archived && (s.status === 'busy' || s.status === 'waiting')
  );
  const activeById = new Map(activeSessions.map((s) => [s.session.sessionId, s]));
  const childrenByOpener = new Map<string, SessionSummary[]>();
  const roots: SessionSummary[] = [];

  for (const s of activeSessions) {
    const parentId =
      s.openedBySessionId && activeById.has(s.openedBySessionId)
        ? s.openedBySessionId
        : s.openedByRootSessionId && activeById.has(s.openedByRootSessionId)
          ? s.openedByRootSessionId
          : undefined;
    if (parentId && parentId !== s.session.sessionId) {
      const list = childrenByOpener.get(parentId) ?? [];
      list.push(s);
      childrenByOpener.set(parentId, list);
    } else {
      roots.push(s);
    }
  }

  const toFleetNode = (s: SessionSummary, visited = new Set<string>()): ActiveFleetNode => {
    visited.add(s.session.sessionId);
    const kids = (childrenByOpener.get(s.session.sessionId) ?? [])
      .filter((k) => !visited.has(k.session.sessionId))
      .map((k) => toFleetNode(k, new Set(visited)));
    const contextPct =
      s.contextWindowUsage?.maxTokens && s.contextWindowUsage.maxTokens > 0
        ? Math.round((s.contextWindowUsage.usedTokens / s.contextWindowUsage.maxTokens) * 100)
        : undefined;
    const waitingDurationMs =
      s.status === 'waiting' && s.awaitingUserSince !== undefined
        ? Math.max(0, nowMs - s.awaitingUserSince)
        : undefined;
    return {
      session: s,
      machineName: machineNames.get(s.session.machineId) ?? s.session.machineId.slice(0, 8),
      roleName: s.agentRoleId ? roleNames.get(s.agentRoleId) : undefined,
      modelLabel: resolveModelDisplay(s, labels),
      waitingDurationMs,
      contextPct,
      children: kids,
    };
  };

  const activeFleet = roots
    .sort((a, b) => {
      const aWait = a.status === 'waiting' ? 1 : 0;
      const bWait = b.status === 'waiting' ? 1 : 0;
      if (aWait !== bWait) return bWait - aWait;
      return (a.awaitingUserSince ?? a.updatedAt) - (b.awaitingUserSince ?? b.updatedAt);
    })
    .map((r) => toFleetNode(r));

  return {
    range,
    windowStartMs,
    windowEndMs,
    headline: {
      agentHoursMs,
      totalTurns,
      sampledSessionCount,
      totalSessionsInRange: inRange.length,
      conversations: {
        total: inRange.length,
        fromYou,
        delegated,
        scheduled,
        projectCount: projectKeys.size,
        machineCount: machineKeys.size,
      },
      peakConcurrency,
      delivery: {
        mergedPrs,
        openPrs,
        closedPrs,
        unpublishedSessions: unpublishedSessions.length,
        additions,
        deletions,
      },
    },
    cadence: {
      buckets,
      activeDays: activeDayDurations.length,
      totalDays: buckets.length,
      typicalActiveDayMs: computeMedian(activeDayDurations.filter((d) => d > 0)),
      busiestDay,
    },
    timeSplit: {
      toolsMs,
      modelMs,
      waitingMs,
      toolsPct,
      modelPct,
      waitingPct,
    },
    waitingOnYou: {
      askCount: waitSamplesMs.length,
      typicalWaitMs: computeMedian(waitSamplesMs),
      longestWaitMs: waitSamplesMs.length > 0 ? Math.max(...waitSamplesMs) : 0,
      liveWaitingCount,
    },
    models: {
      totalModels: sortedModels.length,
      rows: modelRows,
    },
    handoffs: {
      totalHandoffs,
      remoteHandoffs,
      rows: handoffRows,
    },
    diagnostics: {
      toolFriction: {
        totalCalls: totalToolCalls,
        commandCalls,
        failedCalls: failedToolCalls,
        topFailing,
      },
      contextHealth: {
        compactions,
        retries,
        highPressureSessions: highPressureSessions.slice(0, 5),
      },
      outcomes: {
        completedTurns,
        failedTurns,
        cancelledTurns,
        failedLatestSessions: failedLatestSessions.slice(0, 5),
        unpublishedSessions: unpublishedSessions.slice(0, 5),
        settledUnarchivedWorktrees: settledUnarchivedWorktrees.slice(0, 8),
      },
    },
    activeFleet,
  };
}
