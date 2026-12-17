// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Provider, createStore, type Store } from 'jotai';
import { getFunctionName } from 'convex/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkspaceId } from '@lody/shared';
import { PlatformContext } from '@lody/platform/react';
import type { PlatformProvider } from '@lody/platform';

const mocks = vi.hoisted(() => ({
  useQuery: vi.fn(),
  workspaceId: 'workspace-1',
  auth: {
    isAuthenticated: true,
    isLoading: false,
    authSessionId: 'session-1' as string | null,
    confirmedUnauthenticated: false,
  },
}));

vi.mock('../src/hooks/use-recoverable-convex-query', () => ({
  usePublicConvexQuery: () => undefined,
  useRecoverableConvexQuery: mocks.useQuery,
}));

vi.mock('../src/hooks/use-authenticated-convex', () => ({
  useAuthenticatedConvex: () => mocks.auth,
}));

vi.mock('../src/hooks/useOrganization', () => ({
  useOrganization: () => ({
    activeOrganization: { id: mocks.workspaceId },
    hasAdminPermission: true,
  }),
}));

import { currentWorkspaceIdAtom, setWorkspaceContextAtom } from '../src/atoms/workspace-context';
import { runtimeAtom } from '../src/atoms/runtime';
import {
  createTourStore,
  DEFAULT_TOUR_IDENTITY,
} from '../src/components/onboarding/tour/tour-fixtures';
import { userAtom } from '../src/atoms';
import { workspaceContentModeAtom } from '../src/atoms/workspace-content-mode';
import {
  SettingsDataCacheProvider,
  useSettingsDataCache,
  useSettingsUsageCalendar,
  useSettingsUsageDay,
  useSettingsUsageTimeline,
  type SettingsUsageDayData,
} from '../src/components/settings/settings-data-cache';
import { TEST_CLOUD_PLATFORM } from './test-platform';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const FIRST_DAY = Date.UTC(2026, 0, 1);
const SECOND_DAY = FIRST_DAY + DAY_MS;

function usageDay(
  dayStartMs = FIRST_DAY,
  tokens = 100,
  workspaceId = 'workspace-1'
): SettingsUsageDayData {
  return {
    workspaceId,
    dayStartMs,
    date: new Date(dayStartMs).toISOString().slice(0, 10),
    totals: {
      tokens,
      costUSD: 0,
      inputTokens: tokens,
      outputTokens: 0,
      cacheReadInputTokens: 0,
      cacheCreationInputTokens: 0,
      reasoningOutputTokens: 0,
      webSearchRequests: 0,
    },
    byModel: [{ modelId: 'test-model', tokens, costUSD: 0 }],
    byUser: [],
    users: {},
  };
}

function Probe({
  dayStartMs,
  subscribeStats = false,
}: {
  dayStartMs: number | null;
  subscribeStats?: boolean;
}) {
  const { workspaceId, workspaceReposLoading, canManageGithub, repositories } =
    useSettingsDataCache();
  const { day, loading } = useSettingsUsageDay(dayStartMs);
  useSettingsUsageTimeline(subscribeStats ? 'day' : null);
  useSettingsUsageTimeline(subscribeStats ? 'week' : null);
  useSettingsUsageTimeline(subscribeStats ? 'month' : null);
  useSettingsUsageTimeline(subscribeStats ? 'total' : null);
  useSettingsUsageCalendar(subscribeStats);
  return (
    <output>
      {JSON.stringify({
        workspaceId,
        day: day ?? null,
        loading,
        workspaceReposLoading,
        canManageGithub,
        repositories,
      })}
    </output>
  );
}

describe('settings usage day cache', () => {
  let root: Root;
  let container: HTMLDivElement;
  let store: Store;
  let result: SettingsUsageDayData | undefined;

  function admitWorkspace(workspaceId: string) {
    store.set(userAtom, { id: 'test-account' } as never);
    store.set(setWorkspaceContextAtom, {
      workspaceId: workspaceId as WorkspaceId,
      slug: workspaceId,
    });
    store.set(workspaceContentModeAtom, {
      accountId: 'test-account',
      workspaceId,
      workspaceSlug: workspaceId,
      descriptor: { workspaceId, contentMode: 'plaintext', contentModeVersion: 1 },
    });
  }

  const snapshot = () => JSON.parse(container.querySelector('output')!.textContent!);
  const usageQueryArgs = () =>
    mocks.useQuery.mock.calls
      .filter(([query]) => getFunctionName(query) === 'usage:getWorkspaceUsageDay')
      .at(-1)?.[1];

  async function advanceTime(ms: number) {
    await act(async () => vi.advanceTimersByTime(ms));
  }

  async function render(
    dayStartMs: number | null,
    platform = TEST_CLOUD_PLATFORM,
    subscribeStats = false
  ) {
    await act(async () => {
      root.render(
        <PlatformContext.Provider value={platform}>
          <Provider store={store}>
            <SettingsDataCacheProvider>
              <Probe dayStartMs={dayStartMs} subscribeStats={subscribeStats} />
            </SettingsDataCacheProvider>
          </Provider>
        </PlatformContext.Provider>
      );
    });
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    vi.setSystemTime(FIRST_DAY);
    localStorage.clear();
    result = undefined;
    mocks.workspaceId = 'workspace-1';
    mocks.auth = {
      isAuthenticated: true,
      isLoading: false,
      authSessionId: 'session-1',
      confirmedUnauthenticated: false,
    };
    mocks.useQuery.mockReset();
    mocks.useQuery.mockImplementation((query, args) =>
      args !== 'skip' && getFunctionName(query) === 'usage:getWorkspaceUsageDay'
        ? result
        : undefined
    );
    store = createStore();
    admitWorkspace('workspace-1');
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  it.each(['owner', 'admin', 'member', 'guest'] as const)(
    'uses verified encrypted %s role for repo reads and management',
    async (role) => {
      const tour = createTourStore(DEFAULT_TOUR_IDENTITY);
      const runtime = tour.get(runtimeAtom)!;
      store.set(runtimeAtom, {
        ...runtime,
        workspaceId: 'workspace-1' as WorkspaceId,
        workspaceSlug: 'workspace-1',
        accountId: 'test-account',
        contentMode: 'e2ee',
        protectedMemberRole: { get: () => role, subscribe: () => () => {} },
      });
      store.set(workspaceContentModeAtom, {
        accountId: 'test-account',
        workspaceId: 'workspace-1',
        workspaceSlug: 'workspace-1',
        descriptor: {
          workspaceId: 'workspace-1',
          contentMode: 'e2ee',
          contentModeVersion: 1,
          activation: 'active',
          cryptoOrgId: 'ab'.repeat(32),
          genesisHash: 'ab'.repeat(32),
        },
      });
      const repoWithStatus = [
        {
          repoFullName: 'owner/repo',
          name: 'repo',
          repositoryId: 7,
          private: true,
          enabled: true,
        },
      ];
      const empty: never[] = [];
      const numericUsage = usageDay();
      mocks.useQuery.mockImplementation((query, args) => {
        if (args === 'skip') return undefined;
        const name = getFunctionName(query);
        if (name === 'usage:getWorkspaceUsageDay') return numericUsage;
        if (name.startsWith('usage:')) return undefined;
        if (name === 'github:listWorkspaceReposWithStatus') return repoWithStatus;
        return empty;
      });
      await render(FIRST_DAY);
      expect(snapshot().day).toEqual(numericUsage);
      expect(snapshot().canManageGithub).toBe(role === 'owner' || role === 'admin');
      expect(snapshot().workspaceId).toBe('workspace-1');
      expect(snapshot().repositories).toEqual(
        role === 'guest'
          ? undefined
          : [{ id: 7, fullName: 'owner/repo', name: 'repo', private: true }]
      );
    }
  );

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it('keeps unknown mode usage and repository catalogs pending without starting remote reads', async () => {
    store.set(workspaceContentModeAtom, {
      ...store.get(workspaceContentModeAtom)!,
      descriptor: null,
    });
    mocks.useQuery.mockImplementation((_query, args) => {
      if (args !== 'skip') throw new Error('e2ee_control_only');
      return undefined;
    });
    await render(FIRST_DAY);
    expect(snapshot()).toMatchObject({
      workspaceId: null,
      day: null,
      loading: true,
      workspaceReposLoading: true,
    });
  });

  it('loads encrypted numeric timelines, calendar and day details before GitHub runtime admission', async () => {
    store.set(workspaceContentModeAtom, {
      ...store.get(workspaceContentModeAtom)!,
      descriptor: {
        workspaceId: 'workspace-1',
        contentMode: 'e2ee',
        contentModeVersion: 1,
        cryptoOrgId: 'crypto-org',
        genesisHash: '11'.repeat(32),
        activation: 'control-only',
      },
    });
    result = usageDay();
    await render(FIRST_DAY, TEST_CLOUD_PLATFORM, true);
    expect(snapshot()).toMatchObject({
      workspaceId: 'workspace-1',
      day: usageDay(),
      loading: false,
      workspaceReposLoading: false,
    });
    const reads = mocks.useQuery.mock.calls.filter(([, args]) => args !== 'skip');
    expect(
      reads
        .filter(([query]) => getFunctionName(query) === 'usage:getWorkspaceUsageTimeline')
        .map(([, args]) => args.range)
    ).toEqual(expect.arrayContaining(['day', 'week', 'month', 'total']));
    expect(
      reads.some(([query]) => getFunctionName(query) === 'usage:getWorkspaceUsageCalendar')
    ).toBe(true);
    expect(reads.some(([query]) => getFunctionName(query).startsWith('github:'))).toBe(false);
  });

  it('persists zero-usage results across closing settings and recreating the app store', async () => {
    result = usageDay(FIRST_DAY, 0);
    await render(FIRST_DAY);
    result = undefined;
    await render(null);
    expect(snapshot()).toMatchObject({ day: null, loading: false });
    await render(FIRST_DAY);
    expect(snapshot()).toMatchObject({ day: usageDay(FIRST_DAY, 0), loading: false });

    await act(async () => root.render(null));
    await advanceTime(20 * 60 * 1000);
    store = createStore();
    admitWorkspace('workspace-1');
    mocks.useQuery.mockClear();
    await render(FIRST_DAY);
    expect(snapshot()).toMatchObject({ day: usageDay(FIRST_DAY, 0), loading: false });
    expect(
      mocks.useQuery.mock.calls
        .filter(([query]) => getFunctionName(query) === 'usage:getWorkspaceUsageDay')
        .every(([, args]) => args === 'skip')
    ).toBe(true);
  });

  it('keeps an expired persisted snapshot visible on reopen until its refresh finishes', async () => {
    result = usageDay();
    await render(FIRST_DAY);
    await act(async () => root.render(null));
    result = undefined;
    await advanceTime(2 * HOUR_MS);
    store = createStore();
    admitWorkspace('workspace-1');
    await render(FIRST_DAY);
    expect(snapshot()).toMatchObject({ day: usageDay(), loading: false });
    expect(usageQueryArgs()).toEqual({ workspaceId: 'workspace-1', dayStartMs: FIRST_DAY });

    result = usageDay(FIRST_DAY, 175);
    await render(FIRST_DAY);
    expect(snapshot()).toMatchObject({ day: result, loading: false });
    expect(usageQueryArgs()).toBe('skip');
  });

  it('isolates workspace snapshots and skips queries when the workspace is cleared', async () => {
    result = usageDay();
    await render(FIRST_DAY);
    mocks.useQuery.mockClear();
    await act(async () => store.set(currentWorkspaceIdAtom, null));
    expect(snapshot()).toMatchObject({ workspaceId: null, day: null, loading: false });
    expect(mocks.useQuery.mock.calls.every(([, args]) => args === 'skip')).toBe(true);

    result = undefined;
    mocks.workspaceId = 'workspace-2';
    await act(async () => admitWorkspace('workspace-2'));
    expect(snapshot()).toMatchObject({ workspaceId: 'workspace-2', day: null, loading: true });
    result = usageDay(FIRST_DAY, 250, 'workspace-2');
    await render(FIRST_DAY);
    expect(snapshot().day).toEqual(result);

    result = undefined;
    mocks.workspaceId = 'workspace-1';
    await act(async () => admitWorkspace('workspace-1'));
    expect(snapshot()).toMatchObject({ day: usageDay(), loading: false });
  });

  it('keeps data through auth recovery but discards it on logout or session change', async () => {
    result = usageDay();
    await render(FIRST_DAY);
    result = undefined;
    mocks.auth.isAuthenticated = false;
    mocks.auth.isLoading = true;
    await render(FIRST_DAY);
    expect(snapshot()).toMatchObject({ day: usageDay(), loading: false });

    mocks.auth.authSessionId = null;
    await render(FIRST_DAY);
    expect(snapshot()).toMatchObject({ day: null, loading: false });
    mocks.auth.authSessionId = 'session-1';
    await render(FIRST_DAY);
    expect(snapshot()).toMatchObject({ day: usageDay(), loading: false });
    expect(usageQueryArgs()).toBe('skip');

    mocks.auth.confirmedUnauthenticated = true;
    await render(FIRST_DAY);
    expect(snapshot()).toMatchObject({ day: null, loading: false });
    expect(localStorage.getItem('lody:usageDayDetails')).toBe('{}');
    mocks.auth.confirmedUnauthenticated = false;
    mocks.auth.isAuthenticated = true;
    mocks.auth.isLoading = false;
    await render(FIRST_DAY);
    expect(snapshot()).toMatchObject({ day: null, loading: true });

    result = usageDay();
    await render(FIRST_DAY);
    result = undefined;
    mocks.auth.authSessionId = 'session-2';
    await render(FIRST_DAY);
    expect(snapshot()).toMatchObject({ day: null, loading: true });
    mocks.auth.authSessionId = 'session-1';
    await render(FIRST_DAY);
    expect(snapshot()).toMatchObject({ day: null, loading: true });
  });

  it('rejects responses for another date or workspace without poisoning the cache', async () => {
    result = usageDay();
    await render(FIRST_DAY);
    await render(SECOND_DAY);
    expect(snapshot()).toMatchObject({ day: null, loading: true });
    result = usageDay(SECOND_DAY, 300, 'workspace-2');
    await render(SECOND_DAY);
    expect(snapshot()).toMatchObject({ day: null, loading: true });
    result = undefined;
    await render(FIRST_DAY);
    expect(snapshot().day).toEqual(usageDay());
    await render(SECOND_DAY);
    expect(snapshot()).toMatchObject({ day: null, loading: true });
  });

  it('does not expose cached usage or query cloud APIs in local composition', async () => {
    result = usageDay();
    await render(FIRST_DAY);
    await act(async () => root.render(null));
    mocks.useQuery.mockClear();
    const localPlatform: PlatformProvider = {
      ...TEST_CLOUD_PLATFORM,
      kind: 'local',
      capabilities: new Set(),
      cloudApi: null,
      sync: { mode: 'local' },
    };
    await render(FIRST_DAY, localPlatform);
    expect(snapshot()).toMatchObject({ day: null, loading: false });
    expect(mocks.useQuery).not.toHaveBeenCalled();
  });
});
