import { userAtom } from '@/atoms';
import { workspaceContentModeAtom } from '@/atoms/workspace-content-mode';
import { useGithubWorkspaceQuery, useGithubWorkspaceStatus } from '@/hooks/use-github-workspace';
import { useLegacyWorkspaceQueryStatus } from '@/hooks/use-workspace-feature';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import { useAtom, useAtomValue, useSetAtom } from 'jotai';
import { cloudOperations } from '@/lib/cloud-api-operations';
import type { WorktreeCleanupScriptConfig, WorktreeSetupScriptConfig } from '@lody/shared';
import { currentWorkspaceIdAtom, currentWorkspaceSlugAtom } from '@/atoms/workspace-context';
import {
  setWorkspaceReposCacheAtom,
  workspaceReposCacheAtomFamily,
} from '@/atoms/local-storage-cache';
import { useOrganization } from '@/hooks/useOrganization';
import { useAuthenticatedConvex } from '@/hooks/use-authenticated-convex';
import { usePlatformCapability, useCloudQuery } from '@lody/platform/react';
import {
  canRunAuthedWorkspaceQuery,
  isAuthedWorkspaceQueryLoading,
} from '@/lib/authed-convex-query';
import {
  EMPTY_USAGE_DAY_CACHE,
  MAX_CACHED_USAGE_DAYS,
  USAGE_DAY_CACHE_TTL_MS,
  readUsageDayCache,
  writeUsageDayCache,
  usageDayCacheAtom,
} from './usage-day-cache';

export type SettingsUsageRange = 'day' | 'week' | 'month' | 'total';

export type SettingsUsageTimelineData = {
  workspaceId: string;
  range: SettingsUsageRange;
  startMs: number;
  endMs: number;
  bucketSizeMs: number;
  totals: {
    tokens: number;
    costUSD: number;
    unpricedModels?: string[];
    /** Token-type split of the range. Absent when the deployment does not report it. */
    breakdown?: {
      inputTokens: number;
      outputTokens: number;
      cacheReadInputTokens: number;
      cacheCreationInputTokens: number;
      reasoningOutputTokens: number;
    };
  };
  users?: Record<
    string,
    {
      name?: string;
      email?: string;
      image?: string | null;
    }
  >;
  buckets: SettingsUsageTimelineBucket[];
};

export type SettingsUsageTimelineBucket = {
  bucketStartMs: number;
  bucketLabel: string;
  tokens: number;
  costUSD: number;
  byModel: Array<{ modelId: string; tokens: number; costUSD: number }>;
  byUser: Array<{ userId: string; tokens: number; costUSD: number }>;
};

export type SettingsUsageCalendarData = {
  workspaceId: string;
  timezone: 'UTC';
  startMs: number;
  endMs: number;
  days: Array<{
    dayStartMs: number;
    date: string;
    tokens: number;
    costUSD: number;
    costIncomplete?: boolean;
    isFuture: boolean;
  }>;
};

/** Per-day breakdown behind a single usage-calendar cell. */
export type SettingsUsageDayData = {
  workspaceId: string;
  dayStartMs: number;
  date: string;
  totals: {
    tokens: number;
    costUSD: number;
    unpricedModels?: string[];
    inputTokens: number;
    outputTokens: number;
    cacheReadInputTokens: number;
    cacheCreationInputTokens: number;
    reasoningOutputTokens: number;
    webSearchRequests: number;
  };
  byModel: Array<{ modelId: string; tokens: number; costUSD: number }>;
  byUser: Array<{ userId: string; tokens: number; costUSD: number }>;
  users: Record<string, { name?: string; email?: string; image?: string | null }>;
};

export type SettingsWorkspaceRepository = {
  id: number;
  fullName: string;
  name: string;
  private: boolean;
};

export type SettingsWorkspaceRepoWithStatus = {
  repoFullName: string;
  name: string;
  repositoryId: number;
  private: boolean;
  enabled: boolean;
  worktreeSetup?: WorktreeSetupScriptConfig;
  worktreeCleanup?: WorktreeCleanupScriptConfig;
};

type SettingsDataCacheContextValue = {
  workspaceModePending: boolean;
  workspaceId: string | null;
  canManageGithub: boolean;
  usageTimelineByRange: Partial<Record<SettingsUsageRange, SettingsUsageTimelineData | undefined>>;
  usageCalendar: SettingsUsageCalendarData | undefined;
  rememberUsageTimeline: (range: SettingsUsageRange, data: SettingsUsageTimelineData) => void;
  rememberUsageCalendar: (data: SettingsUsageCalendarData) => void;
  repositories: SettingsWorkspaceRepository[] | undefined;
  /** All repos linked to the workspace with enabled status (reactive query). */
  workspaceReposWithStatus: SettingsWorkspaceRepoWithStatus[] | undefined;
  workspaceReposLoading: boolean;
};

const SettingsDataCacheContext = createContext<SettingsDataCacheContextValue | null>(null);

export function SettingsDataCacheProvider({ children }: { children: ReactNode }) {
  const { activeOrganization, hasAdminPermission } = useOrganization();
  const currentWorkspaceId = useAtomValue(currentWorkspaceIdAtom);
  const { isAuthenticated: isConvexAuthenticated, isLoading: isConvexAuthLoading } =
    useAuthenticatedConvex();
  // Removal clears the atom before Better Auth drops its stale active organization.
  const legacyQueryStatus = useLegacyWorkspaceQueryStatus(currentWorkspaceId);
  const mode = useAtomValue(workspaceContentModeAtom);
  const accountId = useAtomValue(userAtom)?.id;
  const workspaceSlug = useAtomValue(currentWorkspaceSlugAtom);
  const encryptedUsageEnabled =
    Boolean(accountId) &&
    mode?.descriptor &&
    mode?.accountId === accountId &&
    mode?.workspaceId === currentWorkspaceId &&
    mode?.workspaceSlug === workspaceSlug &&
    mode?.descriptor?.workspaceId === currentWorkspaceId &&
    'contentMode' in mode.descriptor &&
    mode.descriptor.contentMode === 'e2ee';
  const legacyQueriesEnabled = legacyQueryStatus === 'allowed';
  const githubStatus = useGithubWorkspaceStatus(currentWorkspaceId);
  const githubManageStatus = useGithubWorkspaceStatus(currentWorkspaceId, true);
  const workspaceId =
    (legacyQueriesEnabled || encryptedUsageEnabled) && activeOrganization?.id === currentWorkspaceId
      ? currentWorkspaceId
      : null;
  const githubWorkspaceId = githubStatus === 'allowed' ? workspaceId : null;
  const canManageGithub =
    Boolean(githubWorkspaceId) &&
    githubManageStatus === 'allowed' &&
    (legacyQueriesEnabled ? hasAdminPermission : true);
  const canQuery = canRunAuthedWorkspaceQuery(githubWorkspaceId, isConvexAuthenticated);
  const cachedRepositories = useAtomValue(workspaceReposCacheAtomFamily(githubWorkspaceId));
  const setWorkspaceReposCache = useSetAtom(setWorkspaceReposCacheAtom);

  // Keep last-fetched usage snapshots in memory per workspace so switching ranges
  // or tabs stays instant, without keeping 5 reactive usage queries subscribed
  // while the user is on unrelated Settings tabs.
  const [cachedUsage, setCachedUsage] = useState<{
    workspaceId: string | null;
    timelineByRange: Partial<Record<SettingsUsageRange, SettingsUsageTimelineData>>;
    calendar: SettingsUsageCalendarData | undefined;
  }>({ workspaceId: null, timelineByRange: {}, calendar: undefined });

  const rememberUsageTimeline = useCallback(
    (range: SettingsUsageRange, data: SettingsUsageTimelineData) => {
      setCachedUsage((prev) => {
        const base =
          prev.workspaceId === data.workspaceId
            ? prev
            : { workspaceId: data.workspaceId, timelineByRange: {}, calendar: undefined };
        if (base.timelineByRange[range] === data) return prev;
        return {
          ...base,
          timelineByRange: { ...base.timelineByRange, [range]: data },
        };
      });
    },
    []
  );

  const rememberUsageCalendar = useCallback((data: SettingsUsageCalendarData) => {
    setCachedUsage((prev) => {
      const base =
        prev.workspaceId === data.workspaceId
          ? prev
          : { workspaceId: data.workspaceId, timelineByRange: {}, calendar: undefined };
      if (base.calendar === data) return prev;
      return { ...base, calendar: data };
    });
  }, []);

  // Reactive query for all repos with enabled status (used by settings integrations page).
  // Any workspace member can view; mutations (toggle) still require admin.
  // `repositories` is derived from this single query rather than subscribing to
  // `getWorkspaceRepositories` in parallel.
  const workspaceReposWithStatus = useGithubWorkspaceQuery(
    cloudOperations.github.listWorkspaceReposWithStatus,
    workspaceId ? { workspaceId } : 'skip'
  ) as SettingsWorkspaceRepoWithStatus[] | undefined | null;

  // Mirror the chat-landing fix: during idle resume `isAuthenticated` briefly
  // flips false while Convex reconnects, so `canQuery && ... === undefined`
  // would falsely report "not loading" and flash the empty-state UI before the
  // repo list comes back. The shared helper waits on `isConvexAuthLoading`
  // so the spinner stays up across the reconnect window.
  const workspaceReposLoading =
    (Boolean(currentWorkspaceId) && githubStatus === 'pending') ||
    isAuthedWorkspaceQueryLoading({
      workspaceId: githubWorkspaceId,
      isConvexAuthLoading,
      canQuery,
      queryResult: workspaceReposWithStatus,
    });

  useEffect(() => {
    if (!workspaceId || githubStatus !== 'allowed') return;
    if (workspaceReposWithStatus) {
      setWorkspaceReposCache({
        workspaceId,
        repositories: workspaceReposWithStatus.map((repo) => ({
          fullName: repo.repoFullName,
          description: null,
        })),
      });
    }
  }, [githubStatus, setWorkspaceReposCache, workspaceId, workspaceReposWithStatus]);

  const workspaceReposWithStatusOrCache = useMemo(() => {
    if (workspaceReposWithStatus) return workspaceReposWithStatus;
    if (!cachedRepositories || cachedRepositories.length === 0) return undefined;
    return cachedRepositories.map((repo) => {
      const name = repo.fullName.split('/').pop() || repo.fullName;
      return {
        repoFullName: repo.fullName,
        name,
        repositoryId: 0,
        private: false,
        enabled: true,
      };
    });
  }, [cachedRepositories, workspaceReposWithStatus]);

  const repositories = useMemo<SettingsWorkspaceRepository[] | undefined>(() => {
    if (!workspaceReposWithStatusOrCache) return undefined;
    return workspaceReposWithStatusOrCache
      .filter((repo) => repo.enabled)
      .map((repo) => ({
        id: repo.repositoryId,
        fullName: repo.repoFullName,
        name: repo.name,
        private: repo.private,
      }));
  }, [workspaceReposWithStatusOrCache]);

  const usageTimelineByRange = useMemo(
    () => (cachedUsage.workspaceId === workspaceId ? cachedUsage.timelineByRange : {}),
    [cachedUsage.timelineByRange, cachedUsage.workspaceId, workspaceId]
  );

  const usageCalendar = cachedUsage.workspaceId === workspaceId ? cachedUsage.calendar : undefined;

  const value = useMemo<SettingsDataCacheContextValue>(
    () => ({
      workspaceId,
      workspaceModePending: Boolean(currentWorkspaceId) && !workspaceId,
      canManageGithub,
      usageTimelineByRange,
      usageCalendar,
      rememberUsageTimeline,
      rememberUsageCalendar,
      repositories,
      workspaceReposWithStatus: workspaceReposWithStatusOrCache,
      workspaceReposLoading:
        workspaceReposLoading && (workspaceReposWithStatusOrCache?.length ?? 0) === 0,
    }),
    [
      canManageGithub,
      currentWorkspaceId,
      rememberUsageCalendar,
      rememberUsageTimeline,
      repositories,
      usageTimelineByRange,
      usageCalendar,
      workspaceId,
      workspaceReposLoading,
      workspaceReposWithStatusOrCache,
    ]
  );

  return (
    <SettingsDataCacheContext.Provider value={value}>{children}</SettingsDataCacheContext.Provider>
  );
}

export function useOptionalSettingsDataCache() {
  return useContext(SettingsDataCacheContext);
}

export function useSettingsDataCache() {
  const context = useOptionalSettingsDataCache();
  if (!context) {
    throw new Error('useSettingsDataCache must be used within SettingsDataCacheProvider');
  }
  return context;
}

/**
 * Subscribe to a single usage timeline range only while the consuming stats UI
 * is mounted, and cache the latest snapshot in `SettingsDataCacheProvider` so
 * range switching remains instant.
 */
export function useSettingsUsageTimeline(
  range: SettingsUsageRange | null
): SettingsUsageTimelineData | undefined {
  const context = useOptionalSettingsDataCache();
  const usageAvailable = usePlatformCapability('usageAnalytics');
  const hasLiveCache = typeof context?.rememberUsageTimeline === 'function';
  const workspaceId = usageAvailable && hasLiveCache ? (context?.workspaceId ?? null) : null;
  const args =
    workspaceId && range
      ? range === 'day' || range === 'week'
        ? { workspaceId, range, granularity: 'hour' as const }
        : { workspaceId, range }
      : ('skip' as const);
  const live = useCloudQuery(cloudOperations.usage.getWorkspaceUsageTimeline, args) as
    | SettingsUsageTimelineData
    | undefined;

  useEffect(() => {
    if (live && range && context?.rememberUsageTimeline) {
      context.rememberUsageTimeline(range, live);
    }
  }, [context, live, range]);

  return live ?? (range ? context?.usageTimelineByRange[range] : undefined);
}

/**
 * Subscribe to the 53-week workspace usage calendar only while the stats view
 * is mounted, avoiding 371-day reactive scans on unrelated Settings tabs.
 */
export function useSettingsUsageCalendar(enabled = true): SettingsUsageCalendarData | undefined {
  const context = useOptionalSettingsDataCache();
  const usageAvailable = usePlatformCapability('usageAnalytics');
  const hasLiveCache = typeof context?.rememberUsageCalendar === 'function';
  const workspaceId =
    usageAvailable && enabled && hasLiveCache ? (context?.workspaceId ?? null) : null;
  const live = useCloudQuery(
    cloudOperations.usage.getWorkspaceUsageCalendar,
    workspaceId ? { workspaceId } : 'skip'
  ) as SettingsUsageCalendarData | undefined;

  useEffect(() => {
    if (live && context?.rememberUsageCalendar) {
      context.rememberUsageCalendar(live);
    }
  }, [context, live]);

  return live ?? context?.usageCalendar;
}

/**
 * Reuse persisted day details for one hour after a successful fetch. Expiry
 * refreshes only the selected day and keeps the old snapshot visible.
 */
export function useSettingsUsageDay(dayStartMs: number | null): {
  day: SettingsUsageDayData | undefined;
  loading: boolean;
} {
  const { workspaceId, workspaceModePending } = useSettingsDataCache();
  const { authSessionId, confirmedUnauthenticated } = useAuthenticatedConvex();
  const usageAvailable = usePlatformCapability('usageAnalytics');
  const cacheSessionId = usageAvailable && !confirmedUnauthenticated ? authSessionId : null;
  const enabled = Boolean(cacheSessionId && workspaceId && dayStartMs !== null);
  const [storedCache, setCache] = useAtom(usageDayCacheAtom);
  const [initialCache] = useState(readUsageDayCache);
  const cache = storedCache ?? initialCache;
  const cachedEntry =
    enabled && cache.authSessionId === cacheSessionId
      ? cache.days.find(
          ({ day }) => day.workspaceId === workspaceId && day.dayStartMs === dayStartMs
        )
      : undefined;
  const [, setRefreshRevision] = useState(0);
  const ageMs = cachedEntry ? Date.now() - cachedEntry.fetchedAt : Infinity;
  const fresh = ageMs >= 0 && ageMs < USAGE_DAY_CACHE_TTL_MS;
  const shouldQuery = enabled && !fresh;
  const result = useCloudQuery(
    cloudOperations.usage.getWorkspaceUsageDay,
    shouldQuery && workspaceId && dayStartMs !== null ? { workspaceId, dayStartMs } : 'skip'
  ) as SettingsUsageDayData | undefined;
  const liveDay =
    shouldQuery && result?.workspaceId === workspaceId && result?.dayStartMs === dayStartMs
      ? result
      : undefined;

  useEffect(() => {
    if (!cachedEntry || !fresh) return undefined;
    const timer = setTimeout(
      () => setRefreshRevision((revision) => revision + 1),
      Math.max(0, cachedEntry.fetchedAt + USAGE_DAY_CACHE_TTL_MS - Date.now())
    );
    return () => clearTimeout(timer);
  }, [cachedEntry, fresh]);

  useEffect(() => {
    setCache((stored) => {
      const previous = stored ?? initialCache;
      if (confirmedUnauthenticated || !usageAvailable) return EMPTY_USAGE_DAY_CACHE;
      // An unresolved session during recovery is not a sign-out. Hide its data
      // until identity returns, but preserve it for the same session to resume.
      if (!cacheSessionId) return previous;
      const current =
        previous.authSessionId === cacheSessionId
          ? previous
          : { authSessionId: cacheSessionId, days: [] };
      if (!liveDay) return current;
      return {
        authSessionId: cacheSessionId,
        days: [
          ...current.days.filter(
            ({ day }) =>
              day.workspaceId !== liveDay.workspaceId || day.dayStartMs !== liveDay.dayStartMs
          ),
          { fetchedAt: Date.now(), day: liveDay },
        ].slice(-MAX_CACHED_USAGE_DAYS),
      };
    });
  }, [cacheSessionId, confirmedUnauthenticated, initialCache, liveDay, setCache, usageAvailable]);

  useEffect(() => {
    if (storedCache) writeUsageDayCache(storedCache);
  }, [storedCache]);

  const day = liveDay ?? cachedEntry?.day;

  return {
    day,
    loading:
      (usageAvailable && workspaceModePending && dayStartMs !== null) ||
      (enabled && day === undefined),
  };
}
