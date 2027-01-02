import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Page } from '@playwright/test';
import type { AcpEvent, ScriptedAcpServer } from './scripted-acp-server.js';

export type InteractionBaselineEntry = {
  id: string;
  namespace: string;
  action: string;
  observableResponse: string;
  /** Target ceiling for immediate UI feedback (dialog close / optimistic pill / focus). */
  immediateFeedbackBudgetMs?: number;
  /** Target ceiling for app + IPC + CLI + Flock time (excluding simulated ACP wire). */
  appSyncBudgetMs: number;
  /** Target ceiling for total action -> settled observable response time. */
  totalBudgetMs: number;
  /** Warning multiplier above budget before hard regression classification (default 1.5x). */
  regressionMultiplier?: number;
};

export type InteractionBaselinesFile = {
  schemaVersion: 1;
  baselines: InteractionBaselineEntry[];
};

export type AttributionHint =
  | 'within-budget'
  | 'immediate-ui-stall'
  | 'renderer-long-task'
  | 'acp-wire-bound'
  | 'app-ipc-or-flock-sync';

export type RegressionStatus = 'ok' | 'warning' | 'regression' | 'unbaselined';

export type InteractionSample = {
  id: string;
  journeyId: string;
  namespace: string;
  action: string;
  observableResponse: string;
  startedAt: string;
  settledAt: string;
  totalMs: number;
  immediateUiMs: number | null;
  acpWireMs: number;
  appAndSyncMs: number;
  mcpCallCount: number;
  longTaskDeltaCount: number;
  longTaskDeltaMs: number;
  baseline?: {
    immediateFeedbackBudgetMs?: number;
    appSyncBudgetMs: number;
    totalBudgetMs: number;
    status: RegressionStatus;
    attributionHint: AttributionHint;
  };
};

export type InteractionPerfReport = {
  schemaVersion: 1;
  journeyId: string;
  recordedAt: string;
  samples: InteractionSample[];
  summary: {
    totalInteractions: number;
    regressions: number;
    warnings: number;
    maxTotalMs: number;
    maxAppAndSyncMs: number;
  };
};

const DEFAULT_BASELINES_PATH = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../../journeys/interaction-baselines.json'
);

type RendererPerfCounters = {
  longTaskCount: number;
  longTaskDurationMs: number;
};

async function readRendererPerfCounters(page: Page | null): Promise<RendererPerfCounters> {
  if (!page || page.isClosed()) {
    return { longTaskCount: 0, longTaskDurationMs: 0 };
  }
  try {
    return await page.evaluate(() => {
      const perf = (
        window as unknown as {
          __LODY_E2E_PERFORMANCE__?: { longTaskCount: number; longTaskDurationMs: number };
        }
      ).__LODY_E2E_PERFORMANCE__;
      return {
        longTaskCount: perf?.longTaskCount ?? 0,
        longTaskDurationMs: perf?.longTaskDurationMs ?? 0,
      };
    });
  } catch {
    return { longTaskCount: 0, longTaskDurationMs: 0 };
  }
}

export function mergeTimeIntervals(intervals: ReadonlyArray<[number, number]>): number {
  const valid = intervals
    .filter(([start, end]) => Number.isFinite(start) && Number.isFinite(end) && end > start)
    .sort((a, b) => a[0] - b[0]);
  if (valid.length === 0) return 0;
  let total = 0;
  let [curStart, curEnd] = valid[0]!;
  for (let i = 1; i < valid.length; i += 1) {
    const [nextStart, nextEnd] = valid[i]!;
    if (nextStart <= curEnd) {
      curEnd = Math.max(curEnd, nextEnd);
    } else {
      total += curEnd - curStart;
      curStart = nextStart;
      curEnd = nextEnd;
    }
  }
  total += curEnd - curStart;
  return total;
}

export function computeAcpWireAttribution(
  events: ReadonlyArray<AcpEvent>,
  windowStartMs: number,
  windowEndMs: number
): { acpWireMs: number; mcpCallCount: number } {
  const openStarts = new Map<string, number>();
  const intervals: Array<[number, number]> = [];
  let mcpCallCount = 0;

  for (const event of events) {
    const atMs = Date.parse(event.at);
    if (!Number.isFinite(atMs)) continue;
    if (event.event === 'mcp-call' && atMs >= windowStartMs && atMs <= windowEndMs) {
      mcpCallCount += 1;
    }
    if (event.purpose === 'title' || event.purpose === 'probe') continue;
    const key = `${event.pid}:${event.sessionId ?? ''}`;
    if (event.event === 'prompt-start') {
      openStarts.set(key, atMs);
    } else if (event.event === 'prompt-end') {
      const start = openStarts.get(key) ?? windowStartMs;
      openStarts.delete(key);
      const clippedStart = Math.max(start, windowStartMs);
      const clippedEnd = Math.min(atMs, windowEndMs);
      if (clippedEnd > clippedStart) {
        intervals.push([clippedStart, clippedEnd]);
      }
    }
  }

  for (const start of openStarts.values()) {
    const clippedStart = Math.max(start, windowStartMs);
    if (windowEndMs > clippedStart) {
      intervals.push([clippedStart, windowEndMs]);
    }
  }

  return {
    acpWireMs: Math.round(mergeTimeIntervals(intervals)),
    mcpCallCount,
  };
}

export function evaluateInteractionBaseline(
  sample: Pick<
    InteractionSample,
    'totalMs' | 'immediateUiMs' | 'acpWireMs' | 'appAndSyncMs' | 'longTaskDeltaMs'
  >,
  baseline: InteractionBaselineEntry | undefined
): InteractionSample['baseline'] {
  if (!baseline) return undefined;
  const multiplier = baseline.regressionMultiplier ?? 1.5;

  const immediateExceeded =
    baseline.immediateFeedbackBudgetMs !== undefined &&
    sample.immediateUiMs !== null &&
    sample.immediateUiMs > baseline.immediateFeedbackBudgetMs;
  const immediateRegressed =
    baseline.immediateFeedbackBudgetMs !== undefined &&
    sample.immediateUiMs !== null &&
    sample.immediateUiMs > baseline.immediateFeedbackBudgetMs * multiplier;

  const appSyncExceeded = sample.appAndSyncMs > baseline.appSyncBudgetMs;
  const appSyncRegressed = sample.appAndSyncMs > baseline.appSyncBudgetMs * multiplier;
  const totalExceeded = sample.totalMs > baseline.totalBudgetMs;
  const totalRegressed = sample.totalMs > baseline.totalBudgetMs * multiplier;

  let status: RegressionStatus = 'ok';
  if (immediateRegressed || appSyncRegressed || totalRegressed) {
    status = 'regression';
  } else if (immediateExceeded || appSyncExceeded || totalExceeded) {
    status = 'warning';
  }

  let attributionHint: AttributionHint = 'within-budget';
  if (status !== 'ok') {
    if (immediateExceeded) {
      attributionHint = 'immediate-ui-stall';
    } else if (sample.longTaskDeltaMs >= Math.max(120, sample.appAndSyncMs * 0.35)) {
      attributionHint = 'renderer-long-task';
    } else if (sample.acpWireMs > sample.appAndSyncMs) {
      attributionHint = 'acp-wire-bound';
    } else {
      attributionHint = 'app-ipc-or-flock-sync';
    }
  }

  return {
    ...(baseline.immediateFeedbackBudgetMs !== undefined
      ? { immediateFeedbackBudgetMs: baseline.immediateFeedbackBudgetMs }
      : {}),
    appSyncBudgetMs: baseline.appSyncBudgetMs,
    totalBudgetMs: baseline.totalBudgetMs,
    status,
    attributionHint,
  };
}

export function loadInteractionBaselines(
  filePath = DEFAULT_BASELINES_PATH
): Map<string, InteractionBaselineEntry> {
  if (!existsSync(filePath)) return new Map();
  const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as InteractionBaselinesFile;
  return new Map((parsed.baselines ?? []).map((entry) => [entry.id, entry]));
}

export type MeasureInteractionInput = {
  id: string;
  namespace: string;
  action: string;
  observableResponse: string;
  acp?: ScriptedAcpServer | ReadonlyArray<ScriptedAcpServer>;
};

export type MeasureInteractionControls = {
  /** Mark the instant the UI gave immediate/optimistic feedback before remote settlement. */
  markImmediate: () => void;
};

export class InteractionPerfRecorder {
  private readonly journeyId: string;
  private readonly getPage: () => Page | null;
  private readonly baselines: Map<string, InteractionBaselineEntry>;
  readonly samples: InteractionSample[] = [];

  constructor(
    journeyId: string,
    getPage: () => Page | null,
    baselines: Map<string, InteractionBaselineEntry> = loadInteractionBaselines()
  ) {
    this.journeyId = journeyId;
    this.getPage = getPage;
    this.baselines = baselines;
  }

  async measure<T>(
    input: MeasureInteractionInput,
    run: (controls: MeasureInteractionControls) => Promise<T>
  ): Promise<T> {
    const page = this.getPage();
    const beforeCounters = await readRendererPerfCounters(page);
    const startedEpoch = Date.now();
    const t0 = performance.now();
    let immediateUiMs: number | null = null;

    const controls: MeasureInteractionControls = {
      markImmediate: () => {
        if (immediateUiMs === null) {
          immediateUiMs = Math.round(performance.now() - t0);
        }
      },
    };

    try {
      return await run(controls);
    } finally {
      const settledEpoch = Date.now();
      const totalMs = Math.round(performance.now() - t0);
      const afterCounters = await readRendererPerfCounters(page);

      const servers = !input.acp ? [] : Array.isArray(input.acp) ? input.acp : [input.acp];
      const allEvents = servers.flatMap((server) => [...server.events]);
      const { acpWireMs, mcpCallCount } = computeAcpWireAttribution(
        allEvents,
        startedEpoch,
        settledEpoch
      );
      const boundedAcpMs = Math.min(totalMs, acpWireMs);
      const appAndSyncMs = Math.max(0, totalMs - boundedAcpMs);
      const longTaskDeltaCount = Math.max(
        0,
        afterCounters.longTaskCount - beforeCounters.longTaskCount
      );
      const longTaskDeltaMs = Math.round(
        Math.max(0, afterCounters.longTaskDurationMs - beforeCounters.longTaskDurationMs)
      );

      const baseline = evaluateInteractionBaseline(
        {
          totalMs,
          immediateUiMs,
          acpWireMs: boundedAcpMs,
          appAndSyncMs,
          longTaskDeltaMs,
        },
        this.baselines.get(input.id)
      );

      this.samples.push({
        id: input.id,
        journeyId: this.journeyId,
        namespace: input.namespace,
        action: input.action,
        observableResponse: input.observableResponse,
        startedAt: new Date(startedEpoch).toISOString(),
        settledAt: new Date(settledEpoch).toISOString(),
        totalMs,
        immediateUiMs,
        acpWireMs: boundedAcpMs,
        appAndSyncMs,
        mcpCallCount,
        longTaskDeltaCount,
        longTaskDeltaMs,
        ...(baseline ? { baseline } : {}),
      });
    }
  }

  buildReport(): InteractionPerfReport {
    const regressions = this.samples.filter((s) => s.baseline?.status === 'regression').length;
    const warnings = this.samples.filter((s) => s.baseline?.status === 'warning').length;
    const maxTotalMs = this.samples.reduce((max, s) => Math.max(max, s.totalMs), 0);
    const maxAppAndSyncMs = this.samples.reduce((max, s) => Math.max(max, s.appAndSyncMs), 0);
    return {
      schemaVersion: 1,
      journeyId: this.journeyId,
      recordedAt: new Date().toISOString(),
      samples: this.samples,
      summary: {
        totalInteractions: this.samples.length,
        regressions,
        warnings,
        maxTotalMs,
        maxAppAndSyncMs,
      },
    };
  }

  writeReport(scenarioDir: string): string | null {
    if (this.samples.length === 0) return null;
    mkdirSync(scenarioDir, { recursive: true });
    const outPath = join(scenarioDir, 'interaction-perf.json');
    writeFileSync(outPath, `${JSON.stringify(this.buildReport(), null, 2)}\n`, 'utf8');
    return outPath;
  }
}
