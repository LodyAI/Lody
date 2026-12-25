import { useEffect, useMemo, useState } from 'react';
import { useAtomValue } from 'jotai';
import type { SessionId } from '@lody/shared';
import { createAnnualReviewSessionsAtom } from '@/atoms/annual-review';
import { getAllAgentConfigAtom } from '@/atoms/agents';
import { getMachineMetaMapAtom } from '@/atoms/machines';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import { currentWorkspaceIdAtom, currentWorkspaceSlugAtom } from '@/atoms/workspace-context';
import {
  useSettingsUsageCalendar,
  useSettingsUsageTimeline,
} from '@/components/settings/settings-data-cache';
import { useMySessionScope } from '@/hooks/use-visible-session-metas';
import { useOrganization } from '@/hooks/useOrganization';
import { useAppCapability } from '@/lib/app-platform';
import {
  buildAnnualReviewModel,
  buildSampleAnnualReviewModel,
  extractTurnSampleFromHistory,
  resolveFeaturedReviewYear,
  type AnnualReviewModel,
  type AnnualReviewSessionInput,
  type AnnualReviewSource,
  type AnnualReviewTurnSample,
} from '@/lib/annual-review';

const MAX_SAMPLED_SESSIONS = 80;
const MAX_TURNS_PER_SESSION = 120;
const MAX_CONCURRENT_READS = 3;
const MAX_CACHE_ENTRIES = 240;

const turnSampleCache = new Map<string, AnnualReviewTurnSample>();

function writeTurnSampleCache(key: string, sample: AnnualReviewTurnSample): void {
  if (turnSampleCache.has(key)) {
    turnSampleCache.delete(key);
  } else if (turnSampleCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = turnSampleCache.keys().next().value;
    if (oldest !== undefined) turnSampleCache.delete(oldest);
  }
  turnSampleCache.set(key, sample);
}

function makeCacheKey(
  workspaceKey: string,
  year: number,
  sessionId: string,
  lastMessageAt: number | undefined
): string {
  return `${workspaceKey}:${year}:${sessionId}:${lastMessageAt ?? 0}`;
}

function sessionFallsInYear(
  session: AnnualReviewSessionInput,
  yearStartMs: number,
  yearEndMs: number
): boolean {
  const createdMs =
    typeof session.createdAt === 'number' ? session.createdAt : Date.parse(session.createdAt);
  if (Number.isFinite(createdMs) && createdMs >= yearStartMs && createdMs < yearEndMs) {
    return true;
  }
  const lastMs = session.lastMessageAt;
  return (
    typeof lastMs === 'number' &&
    Number.isFinite(lastMs) &&
    lastMs >= yearStartMs &&
    lastMs < yearEndMs
  );
}

export type UseAnnualReviewDataResult = {
  readonly model: AnnualReviewModel;
  readonly hasWorkspaceData: boolean;
  readonly isEnriching: boolean;
  readonly enrichmentDone: number;
  readonly enrichmentTotal: number;
  readonly year: number;
  readonly setYear: (year: number) => void;
  readonly mode: AnnualReviewSource;
  readonly setMode: (mode: AnnualReviewSource) => void;
};

/**
 * Progressive local-first annual review loader.
 *
 * Mounts only on the lazy-loaded Annual Review report route. Computes
 * instant metrics from in-memory Workspace Meta and Machine Flock, then enriches
 * active-hours, peak concurrency, tools, MCP, skills, and local token usage via
 * bounded background reads of local Session history stores.
 */
export function useAnnualReviewData(options?: {
  readonly initialYear?: number | null;
  readonly enabled?: boolean;
}): UseAnnualReviewDataResult {
  const enabled = options?.enabled ?? true;
  const { currentUserId } = useMySessionScope();
  const sessionsAtom = useMemo(
    () => createAnnualReviewSessionsAtom(currentUserId),
    [currentUserId]
  );
  const sessions = useAtomValue(sessionsAtom);
  const agentConfigs = useAtomValue(getAllAgentConfigAtom);
  const machineMetaMap = useAtomValue(getMachineMetaMapAtom);
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const workspaceId = useAtomValue(currentWorkspaceIdAtom);
  const workspaceSlug = useAtomValue(currentWorkspaceSlugAtom);
  const { activeOrganization } = useOrganization();
  const usageAnalyticsAvailable = useAppCapability('usageAnalytics');
  const cloudCalendar = useSettingsUsageCalendar(enabled && usageAnalyticsAvailable);
  const cloudTimeline = useSettingsUsageTimeline(
    enabled && usageAnalyticsAvailable ? 'total' : null
  );

  const defaultYear = useMemo(
    () => options?.initialYear ?? resolveFeaturedReviewYear(new Date()),
    [options?.initialYear]
  );
  const [year, setYear] = useState<number>(defaultYear);
  useEffect(() => {
    if (options?.initialYear != null) {
      setYear(options.initialYear);
    }
  }, [options?.initialYear]);

  const workspaceKey = workspaceId || workspaceSlug || 'local';
  const workspaceName = activeOrganization?.name || workspaceSlug || 'Lody';

  const yearStartMs = useMemo(() => new Date(year, 0, 1, 0, 0, 0, 0).getTime(), [year]);
  const yearEndMs = useMemo(() => new Date(year + 1, 0, 1, 0, 0, 0, 0).getTime(), [year]);

  const candidateSessions = useMemo(() => {
    return sessions
      .filter((session) => sessionFallsInYear(session, yearStartMs, yearEndMs))
      .sort((a, b) => {
        const aTime =
          a.lastMessageAt ??
          (typeof a.createdAt === 'number' ? a.createdAt : Date.parse(a.createdAt));
        const bTime =
          b.lastMessageAt ??
          (typeof b.createdAt === 'number' ? b.createdAt : Date.parse(b.createdAt));
        return (Number.isFinite(bTime) ? bTime : 0) - (Number.isFinite(aTime) ? aTime : 0);
      });
  }, [sessions, yearEndMs, yearStartMs]);

  const hasWorkspaceData = candidateSessions.length > 0;
  const [modeOverride, setModeOverride] = useState<AnnualReviewSource | null>(null);
  const mode: AnnualReviewSource = modeOverride ?? (hasWorkspaceData ? 'workspace' : 'sample');

  const sampleTargets = useMemo(
    () => candidateSessions.slice(0, MAX_SAMPLED_SESSIONS),
    [candidateSessions]
  );

  const [sampleRevision, setSampleRevision] = useState(0);
  const [isEnriching, setIsEnriching] = useState(false);

  useEffect(() => {
    if (!enabled || mode !== 'workspace' || !runtime || sampleTargets.length === 0) {
      setIsEnriching(false);
      return;
    }

    const queue = sampleTargets.filter(
      (s) => !turnSampleCache.has(makeCacheKey(workspaceKey, year, s.id, s.lastMessageAt))
    );
    if (queue.length === 0) {
      setIsEnriching(false);
      return;
    }

    const controller = new AbortController();
    let cursor = 0;
    setIsEnriching(true);

    const runWorker = async () => {
      while (!controller.signal.aborted) {
        const index = cursor;
        cursor += 1;
        const target = queue[index];
        if (!target) return;
        try {
          const sample = await runtime.withSessionStore(target.id as SessionId, async (store) => {
            if (controller.signal.aborted) return null;
            const reader = store.sessionData.history;
            const count = await reader.count();
            if (controller.signal.aborted) return null;
            const start = Math.max(0, count - MAX_TURNS_PER_SESSION);
            const reads = await reader.readRange(start, count);
            const turns = reads.flatMap((entry) => (entry.state === 'ready' ? [entry.turn] : []));
            return extractTurnSampleFromHistory(target.id, turns, yearStartMs, yearEndMs);
          });
          if (sample && !controller.signal.aborted) {
            writeTurnSampleCache(
              makeCacheKey(workspaceKey, year, target.id, target.lastMessageAt),
              sample
            );
            setSampleRevision((v) => v + 1);
          }
        } catch {
          // Non-fatal: partial or unhydrated remote sessions keep metadata-derived metrics.
        }
      }
    };

    const workers = Array.from({ length: Math.min(MAX_CONCURRENT_READS, queue.length) }, () =>
      runWorker()
    );
    void Promise.all(workers).finally(() => {
      if (!controller.signal.aborted) {
        setIsEnriching(false);
      }
    });

    return () => {
      controller.abort();
    };
  }, [enabled, mode, runtime, sampleTargets, workspaceKey, year, yearEndMs, yearStartMs]);

  const turnSamples = useMemo(() => {
    void sampleRevision;
    const map = new Map<string, AnnualReviewTurnSample>();
    for (const target of sampleTargets) {
      const cached = turnSampleCache.get(
        makeCacheKey(workspaceKey, year, target.id, target.lastMessageAt)
      );
      if (cached) {
        map.set(target.id, cached);
      }
    }
    return map;
  }, [sampleRevision, sampleTargets, workspaceKey, year]);

  const machineNames = useMemo(() => {
    const map = new Map<string, string>();
    for (const [id, meta] of machineMetaMap) {
      map.set(id, meta.name || id);
    }
    return map;
  }, [machineMetaMap]);

  const agentNames = useMemo(() => {
    const map = new Map<string, string>();
    for (const config of agentConfigs) {
      const name = config.name?.trim();
      if (!name) continue;
      if (config.id && !map.has(config.id)) {
        map.set(config.id, name);
      }
      if (config.cliType === 'custom' && config.agentType && !map.has(config.agentType)) {
        map.set(config.agentType, name);
      }
    }
    return map;
  }, [agentConfigs]);

  const workspaceModel = useMemo(
    () =>
      buildAnnualReviewModel({
        year,
        workspaceName,
        sessions,
        machineNames,
        agentNames,
        turnSamples,
        cloudUsageDays: cloudCalendar?.days,
        cloudTotals: cloudTimeline?.totals ?? null,
      }),
    [
      agentNames,
      cloudCalendar?.days,
      cloudTimeline?.totals,
      machineNames,
      sessions,
      turnSamples,
      workspaceName,
      year,
    ]
  );

  const sampleModel = useMemo(
    () => buildSampleAnnualReviewModel(year, workspaceName),
    [workspaceName, year]
  );

  const model: AnnualReviewModel = useMemo(() => {
    if (mode === 'workspace') return workspaceModel;
    return {
      ...sampleModel,
      availableYears: workspaceModel.availableYears,
    };
  }, [mode, sampleModel, workspaceModel]);

  return {
    model,
    hasWorkspaceData,
    isEnriching: mode === 'workspace' && isEnriching,
    enrichmentDone: turnSamples.size,
    enrichmentTotal: sampleTargets.length,
    year,
    setYear,
    mode,
    setMode: setModeOverride,
  };
}
