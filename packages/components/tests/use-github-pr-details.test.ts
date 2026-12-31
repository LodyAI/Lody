// @vitest-environment jsdom
import { act, createElement, useEffect } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import { createStore, Provider, useStore } from 'jotai';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { workspaceContentModeAtom } from '../src/atoms/workspace-content-mode';
import {
  clearSessionPrMergeStatus,
  sessionPrMergeStatusesAtom,
} from '../src/atoms/session-pr-merge-status';
import {
  GitHubAuthError,
  GitHubMergeError,
  GitHubRateLimitError,
  type GitHubCheckRunsSummary,
  type GitHubMergeResult,
  type GitHubPullRequestDetails,
  type MachineId,
} from '@lody/shared';
import { userAtom } from '../src/atoms';
import { runtimeAtom } from '../src/atoms/runtime';
import { setWorkspaceContextAtom } from '../src/atoms/workspace-context';
import {
  LOCAL_PLATFORM_CAPABILITIES,
  createStaticStore,
  type PlatformProvider,
} from '@lody/platform';
import { PlatformContext } from '@lody/platform/react';
import { resolveGitHubPrFallbackMachineId } from '../src/hooks/use-machine-github-pr-fallback';
import { clearPublicGitHubRepoProbeCacheForTest } from '../src/hooks/use-github-pr-identity';
import { createTestQueryClient } from '../src/lib/query-client';

const githubMocks = vi.hoisted(() => ({
  githubBranchExists: vi.fn(),
  githubCompareCommits: vi.fn(),
  githubCreatePRIssueComment: vi.fn(),
  githubDeleteBranch: vi.fn(),
  githubDequeuePullRequest: vi.fn(),
  githubDisablePullRequestAutoMerge: vi.fn(),
  githubEnablePullRequestAutoMerge: vi.fn(),
  githubFetchCheckRuns: vi.fn(),
  githubFetchFileBytesAtCommit: vi.fn(),
  githubFetchPRIssueComments: vi.fn(),
  githubFetchPRReviewComments: vi.fn(),
  githubFetchPullRequestCommits: vi.fn(),
  githubFetchPullRequestDetails: vi.fn(),
  githubFetchPullRequestReviews: vi.fn(),
  githubMarkPullRequestReadyForReview: vi.fn(),
  githubMergePullRequest: vi.fn(),
  githubSetPullRequestState: vi.fn(),
}));

const cacheMocks = vi.hoisted(() => ({
  peekPrCacheEntry: vi.fn(() => null),
  readPrCacheEntry: vi.fn(),
  writePrCacheEntry: vi.fn(),
}));

const convexAuthMock = vi.hoisted(() => ({
  state: { isAuthenticated: true, isLoading: false } as {
    isAuthenticated: boolean;
    isLoading: boolean;
  },
}));

const identityMocks = vi.hoisted(() => ({
  versions: null as null | {
    identityPending?: boolean;
    repositoryId?: number;
    repoFullName?: string;
  },
  repair: vi.fn(async () => ({ resolved: false })),
}));

vi.mock('convex/react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('convex/react')>()),
  useMutation: () => identityMocks.repair,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (_key: string, fallback: string) => fallback }),
}));

vi.mock('../src/hooks/use-recoverable-convex-query', () => ({
  usePublicConvexQuery: () => undefined,
  useRecoverableConvexQuery: () => identityMocks.versions,
}));

vi.mock('../src/hooks/use-authenticated-convex', () => ({
  useAuthenticatedConvex: () => convexAuthMock.state,
  useOptionalAuthenticatedConvex: () => convexAuthMock.state,
}));

vi.mock('@lody/cloud-api', () => ({
  api: { github: { getPrCacheVersions: 'github.getPrCacheVersions' } },
}));

const githubTokenMockModule = vi.hoisted(() => ({
  withGitHubTokenRetry: vi.fn(
    async (_workspaceId: string, _repoFullName: string, run: (token: string) => Promise<unknown>) =>
      run('github-token')
  ),
  withGitHubOperationTokenRetry: async (
    _workspaceId: string,
    _repoFullName: string,
    _mode: 'read' | 'write',
    run: (token: string) => Promise<unknown>
  ) => run('github-token'),
  isGitHubOperationTokenConnectionLostError: (error: unknown) =>
    error instanceof Error && error.message === 'Connection lost while action was in flight',
  isGitHubUnauthorizedTokenError: (error: unknown) =>
    Boolean(
      error &&
      typeof error === 'object' &&
      'code' in error &&
      (error as { code?: unknown }).code === 'unauthorized'
    ),
  subscribeGitHubWorkspaceInvalidation: vi.fn(() => () => {}),
}));

vi.mock('@/lib/github-token', () => githubTokenMockModule);

vi.mock('../src/lib/github-token', () => githubTokenMockModule);

const prCacheMockModule = vi.hoisted(() => ({
  EMPTY_PR_CACHE_VERSIONS: {
    prDetailsFetchedAt: null,
    reviewCommentsFetchedAt: null,
    reviewsFetchedAt: null,
    issueCommentsFetchedAt: null,
    checkRunsFetchedAt: null,
  },
  getPrCacheKey: (workspaceId: string, repoFullName: string, prNumber: number) =>
    `${workspaceId}:${repoFullName.toLowerCase()}:#${prNumber}`,
  peekPrCacheEntry: cacheMocks.peekPrCacheEntry,
  readPrCacheEntry: cacheMocks.readPrCacheEntry,
  writePrCacheEntry: cacheMocks.writePrCacheEntry,
}));

vi.mock('@/lib/github-pr-cache', () => prCacheMockModule);

vi.mock('../src/lib/github-pr-cache', () => prCacheMockModule);

vi.mock('@lody/shared', async (importOriginal) => {
  class GitHubPermissionError extends Error {}

  return {
    ...(await importOriginal<typeof import('@lody/shared')>()),
    getServerNow: () => Date.now(),
    GitHubPermissionError,
    githubBranchExists: githubMocks.githubBranchExists,
    githubCompareCommits: githubMocks.githubCompareCommits,
    githubCreatePRIssueComment: githubMocks.githubCreatePRIssueComment,
    githubDeleteBranch: githubMocks.githubDeleteBranch,
    githubDequeuePullRequest: githubMocks.githubDequeuePullRequest,
    githubDisablePullRequestAutoMerge: githubMocks.githubDisablePullRequestAutoMerge,
    githubEnablePullRequestAutoMerge: githubMocks.githubEnablePullRequestAutoMerge,
    githubFetchCheckRuns: githubMocks.githubFetchCheckRuns,
    githubFetchFileBytesAtCommit: githubMocks.githubFetchFileBytesAtCommit,
    githubFetchPRIssueComments: githubMocks.githubFetchPRIssueComments,
    githubFetchPRReviewComments: githubMocks.githubFetchPRReviewComments,
    githubFetchPullRequestCommits: githubMocks.githubFetchPullRequestCommits,
    githubFetchPullRequestDetails: githubMocks.githubFetchPullRequestDetails,
    githubFetchPullRequestReviews: githubMocks.githubFetchPullRequestReviews,
    githubMarkPullRequestReadyForReview: githubMocks.githubMarkPullRequestReadyForReview,
    githubMergePullRequest: githubMocks.githubMergePullRequest,
    githubSetPullRequestState: githubMocks.githubSetPullRequestState,
  };
});

import type {
  GitHubPrDetailsData,
  UseGitHubPrDetailsInput,
  UseGitHubPrDetailsResult,
} from '../src/hooks/use-github-pr-details';

const { clearPublicPrMemoryCacheForTest, getAuthRecoveryBackoffMs, useGitHubPrDetails } =
  await import('../src/hooks/use-github-pr-details');
const { reconstructTextPairFromUnifiedPatch, useGitHubPrDiff } =
  await import('../src/hooks/use-github-pr-diff');
const { usePrDiffController } = await import('../src/hooks/use-pr-diff-controller');
const { TestCloudPlatformProvider, TestOrdinaryWorkspaceProvider } =
  await import('./test-platform');

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const EMPTY_CHECK_RUNS: GitHubCheckRunsSummary = {
  status: 'none',
  conclusion: null,
  total: 0,
  runs: [],
};

const createPullRequest = (
  number: number,
  overrides: Partial<GitHubPullRequestDetails> = {}
): GitHubPullRequestDetails => ({
  number,
  nodeId: `PR_${number}`,
  title: `Pull request ${number}`,
  body: '',
  state: 'open',
  merged: false,
  draft: false,
  htmlUrl: `https://github.com/loro-dev/lody/pull/${number}`,
  baseRef: 'main',
  headRef: `branch-${number}`,
  headSha: `sha-${number}`,
  user: null,
  createdAt: '2026-05-26T00:00:00.000Z',
  updatedAt: '2026-05-26T00:01:00.000Z',
  mergedAt: null,
  closedAt: null,
  additions: 1,
  deletions: 0,
  changedFiles: 1,
  commits: 1,
  mergeable: true,
  mergeableState: 'clean',
  ...overrides,
});

function createDeferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: Error) => void;
} {
  let resolve: ((value: T) => void) | undefined;
  let reject: ((error: Error) => void) | undefined;
  const promise = new Promise<T>((nextResolve, nextReject) => {
    resolve = nextResolve;
    reject = nextReject;
  });
  if (!resolve || !reject) {
    throw new Error('Failed to create deferred promise');
  }
  return { promise, resolve, reject };
}

function Probe({
  input,
  onResult,
}: {
  input: UseGitHubPrDetailsInput;
  onResult: (result: UseGitHubPrDetailsResult) => void;
}) {
  return createElement(
    TestOrdinaryWorkspaceProvider,
    { workspaceId: input.workspaceId! },
    createElement(AdmittedProbe, { input, onResult })
  );
}

let currentStore: ReturnType<typeof useStore> | null = null;

function AdmittedProbe({
  input,
  onResult,
}: {
  input: UseGitHubPrDetailsInput;
  onResult: (result: UseGitHubPrDetailsResult) => void;
}) {
  currentStore = useStore();
  const result = useGitHubPrDetails(input);
  useEffect(() => {
    onResult(result);
  }, [onResult, result]);
  return null;
}

describe('useGitHubPrDetails target isolation', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;
  let currentResult: UseGitHubPrDetailsResult | null = null;

  const onResult = (result: UseGitHubPrDetailsResult) => {
    currentResult = result;
  };

  const renderHook = async (input: UseGitHubPrDetailsInput) => {
    if (!container) {
      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);
    }

    await act(async () => {
      root?.render(
        createElement(TestCloudPlatformProvider, null, createElement(Probe, { input, onResult }))
      );
    });
  };

  const waitForResult = async (predicate: (result: UseGitHubPrDetailsResult) => boolean) => {
    for (let attempt = 0; attempt < 30; attempt += 1) {
      if (currentResult && predicate(currentResult)) return;
      await act(async () => {
        if (vi.isFakeTimers()) {
          await vi.advanceTimersByTimeAsync(0);
          return;
        }
        await new Promise((resolve) => window.setTimeout(resolve, 0));
      });
    }
    throw new Error(
      `Timed out waiting for hook result: ${JSON.stringify({
        state: currentResult?.state,
        error: currentResult?.error?.message,
        number: currentResult?.data?.pullRequest.number,
        hasData: Boolean(currentResult?.data),
        readCalls: cacheMocks.readPrCacheEntry.mock.calls.length,
        fetchDetailsCalls: githubMocks.githubFetchPullRequestDetails.mock.calls.length,
      })}`
    );
  };

  beforeEach(() => {
    clearPublicGitHubRepoProbeCacheForTest();
    clearPublicPrMemoryCacheForTest();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 404 }))
    );
    identityMocks.versions = null;
    identityMocks.repair.mockClear();
    currentResult = null;
    convexAuthMock.state = { isAuthenticated: true, isLoading: false };
    cacheMocks.peekPrCacheEntry.mockReturnValue(null);
    cacheMocks.readPrCacheEntry.mockImplementation(
      async (workspaceId: string, repoFullName: string, prNumber: number) => ({
        workspaceId,
        repoFullName,
        prNumber,
        payload: {
          pullRequest: createPullRequest(prNumber),
          reviewThreads: [],
          reviews: [],
          issueComments: [],
          checkRuns: EMPTY_CHECK_RUNS,
          checksPermissionError: false,
        },
        versions: {
          prDetailsFetchedAt: Date.now(),
          reviewCommentsFetchedAt: Date.now(),
          reviewsFetchedAt: Date.now(),
          issueCommentsFetchedAt: Date.now(),
          checkRunsFetchedAt: Date.now(),
        },
        lastWriteAt: Date.now(),
      })
    );
    cacheMocks.writePrCacheEntry.mockResolvedValue(undefined);
    githubTokenMockModule.withGitHubTokenRetry.mockImplementation(
      async (
        _workspaceId: string,
        _repoFullName: string,
        run: (token: string) => Promise<unknown>
      ) => run('github-token')
    );
    githubMocks.githubFetchPullRequestDetails.mockImplementation(
      async (_token: string, _repoFullName: string, prNumber: number) => createPullRequest(prNumber)
    );
    githubMocks.githubFetchPRReviewComments.mockResolvedValue([]);
    githubMocks.githubFetchPullRequestReviews.mockResolvedValue([]);
    githubMocks.githubFetchPRIssueComments.mockResolvedValue([]);
    githubMocks.githubFetchCheckRuns.mockResolvedValue(EMPTY_CHECK_RUNS);
    githubMocks.githubBranchExists.mockResolvedValue(true);
    githubMocks.githubMarkPullRequestReadyForReview.mockResolvedValue(undefined);
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
      });
    }
    root = undefined;
    container?.remove();
    container = undefined;
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it('loads an unlinked public PR anonymously while rejecting every mutation', async () => {
    identityMocks.versions = { identityPending: true };
    cacheMocks.readPrCacheEntry.mockResolvedValue(null);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, options: RequestInit) => {
        expect(options.credentials).toBe('omit');
        expect(new Headers(options.headers).has('authorization')).toBe(false);
        return new Response(JSON.stringify({ id: 123, private: false, full_name: 'org/public' }));
      })
    );
    await renderHook({
      workspaceId: 'public-ws',
      sessionId: 'session',
      repoFullName: 'org/public',
      prNumber: 7,
    });
    expect(currentResult?.state).toBe('ready');
    expect(currentResult?.data?.pullRequest.number).toBe(7);
    expect(currentResult?.error).toBeNull();
    expect(currentResult?.canWrite).toBe(false);
    expect(githubMocks.githubFetchPullRequestDetails.mock.calls[0]?.[0]).toBe('');
    await act(async () => {
      await expect(currentResult!.postComment('hello')).rejects.toThrow('repository identity');
      await expect(currentResult!.mergePullRequest('merge')).rejects.toThrow('repository identity');
      await expect(currentResult!.setPullRequestState('closed')).rejects.toThrow(
        'repository identity'
      );
      await expect(currentResult!.markReadyForReview()).rejects.toThrow('repository identity');
      await expect(currentResult!.deleteBranch()).rejects.toThrow('repository identity');
    });
    expect(githubMocks.githubCreatePRIssueComment).not.toHaveBeenCalled();
    expect(githubMocks.githubMergePullRequest).not.toHaveBeenCalled();
  });

  it('does not hydrate authenticated data while an anonymous PR request is pending', async () => {
    identityMocks.versions = { identityPending: true };
    const details = createDeferred<GitHubPullRequestDetails>();
    githubMocks.githubFetchPullRequestDetails.mockReturnValue(details.promise);
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ id: 123, private: false, full_name: 'org/public' }))
      )
    );
    await renderHook({
      workspaceId: 'public-ws',
      sessionId: 'session',
      repoFullName: 'org/public',
      prNumber: 7,
    });
    // The default IDB fixture contains a complete authenticated PR. It must not render.
    expect(currentResult?.data).toBeNull();
    await act(async () => details.resolve(createPullRequest(7, { title: 'Anonymous result' })));
    expect(currentResult?.data?.pullRequest.title).toBe('Anonymous result');
    expect(cacheMocks.writePrCacheEntry).not.toHaveBeenCalled();
  });

  it.each([
    { id: 123, private: true, full_name: 'org/public' },
    { id: 123, private: false, full_name: 'other/repo' },
    { id: 999, private: false, full_name: 'org/public' },
  ])(
    'does not release the gate for private or mismatched repository metadata: %j',
    async (repository) => {
      identityMocks.versions = { identityPending: true, repositoryId: 123 };
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response(JSON.stringify(repository)))
      );
      await renderHook({
        workspaceId: 'public-ws',
        sessionId: 'session',
        repoFullName: 'org/public',
        prNumber: 7,
      });
      expect(currentResult?.state).toBe('error');
      expect(currentResult?.data).toBeNull();
      expect(currentResult?.canWrite).toBe(false);
    }
  );

  it('ignores a public repository response after switching to another PR', async () => {
    identityMocks.versions = { identityPending: true };
    const response = createDeferred<Response>();
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string) =>
        url.endsWith('/org/public')
          ? response.promise
          : Promise.resolve(new Response(null, { status: 404 }))
      )
    );
    await renderHook({
      workspaceId: 'public-ws',
      sessionId: 'session',
      repoFullName: 'org/public',
      prNumber: 7,
    });
    await renderHook({
      workspaceId: 'public-ws',
      sessionId: 'other-session',
      repoFullName: 'org/private',
      prNumber: 8,
    });
    await act(async () =>
      response.resolve(
        new Response(JSON.stringify({ id: 123, private: false, full_name: 'org/public' }))
      )
    );
    expect(currentResult?.state).toBe('error');
    expect(currentResult?.data).toBeNull();
  });

  it('shows a blocked identity error and retries safe repair instead of loading forever', async () => {
    identityMocks.versions = { identityPending: true };
    const input = {
      workspaceId: 'identity-ws',
      sessionId: 'old-session',
      repoFullName: 'org/repo',
      prNumber: 7,
    };
    await renderHook(input);
    expect(currentResult?.state).toBe('error');
    expect(currentResult?.data).toBeNull();
    expect(currentResult?.error?.message).toContain('repository identity');
    expect(githubMocks.githubFetchPullRequestDetails).not.toHaveBeenCalled();
    await act(async () => {
      await currentResult?.refresh();
    });
    expect(identityMocks.repair).toHaveBeenCalledWith(input);
    identityMocks.versions = { identityPending: false, repositoryId: 99, repoFullName: 'org/repo' };
    await renderHook(input);
    await waitForResult((result) => result.state === 'ready');
    expect(currentResult?.error).toBeNull();
  });

  it('does not fall back to a session name when its identity query returns null', async () => {
    await renderHook({
      workspaceId: 'ws-null',
      sessionId: 'missing',
      repoFullName: 'org/reused',
      prNumber: 7,
    });
    expect(currentResult?.state).toBe('error');
    expect(currentResult?.data).toBeNull();
    expect(githubMocks.githubFetchPullRequestDetails).not.toHaveBeenCalled();
  });

  it("does not let a refresh join another view's poll that started before it", async () => {
    vi.useFakeTimers();
    const results: Array<UseGitHubPrDetailsResult | null> = [null, null];
    const base: UseGitHubPrDetailsInput = {
      workspaceId: 'workspace-1',
      repoFullName: 'loro-dev/lody',
      prNumber: 1,
    };
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        createElement(
          TestCloudPlatformProvider,
          null,
          // The merging view is off screen, so only the other view polls.
          createElement(Probe, {
            input: { ...base, visible: false },
            onResult: (result) => (results[0] = result),
          }),
          createElement(Probe, { input: base, onResult: (result) => (results[1] = result) })
        )
      );
    });
    for (let attempt = 0; attempt < 30 && !results.every((r) => r?.state === 'ready'); attempt++) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
    }

    githubMocks.githubFetchPullRequestDetails.mockClear();
    const beforeMerge = createDeferred<GitHubPullRequestDetails>();
    const afterMerge = createDeferred<GitHubPullRequestDetails>();
    githubMocks.githubFetchPullRequestDetails
      .mockReturnValueOnce(beforeMerge.promise)
      .mockReturnValueOnce(afterMerge.promise);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(githubMocks.githubFetchPullRequestDetails).toHaveBeenCalledTimes(1);

    // The first view merges, then refreshes: that read must be its own.
    let refreshed: Promise<GitHubPrDetailsData | null> | undefined;
    await act(async () => {
      refreshed = results[0]?.refresh();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(githubMocks.githubFetchPullRequestDetails).toHaveBeenCalledTimes(2);

    await act(async () => {
      afterMerge.resolve(createPullRequest(1, { title: 'After merge' }));
      beforeMerge.resolve(createPullRequest(1, { title: 'Before merge' }));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect((await refreshed)?.pullRequest.title).toBe('After merge');
  });

  it('fetches the current head and check runs without falling back to cached CI data', async () => {
    await renderHook({
      workspaceId: 'workspace-1',
      repoFullName: 'loro-dev/lody',
      prNumber: 1,
    });
    await waitForResult((result) => result.state === 'ready' && !result.isRevalidating);

    const freshPullRequest = createPullRequest(1, { headSha: 'fresh-ci-head' });
    const freshCheckRuns: GitHubCheckRunsSummary = {
      status: 'completed',
      conclusion: 'failure',
      total: 1,
      runs: [
        {
          id: 9,
          name: 'test',
          status: 'completed',
          conclusion: 'failure',
          htmlUrl: 'https://github.com/loro-dev/lody/actions/runs/9',
          startedAt: null,
          completedAt: null,
          appName: 'GitHub Actions',
        },
      ],
    };
    githubMocks.githubFetchPullRequestDetails.mockClear();
    githubMocks.githubFetchCheckRuns.mockClear();
    githubMocks.githubFetchPullRequestDetails.mockResolvedValueOnce(freshPullRequest);
    githubMocks.githubFetchCheckRuns.mockResolvedValueOnce(freshCheckRuns);

    let refreshed: GitHubPrDetailsData | null = null;
    await act(async () => {
      refreshed = (await currentResult?.refreshCheckRuns()) ?? null;
    });

    expect(githubMocks.githubFetchPullRequestDetails).toHaveBeenCalledWith(
      'github-token',
      'loro-dev/lody',
      1,
      { cache: 'reload' }
    );
    expect(githubMocks.githubFetchCheckRuns).toHaveBeenCalledWith(
      'github-token',
      'loro-dev/lody',
      'fresh-ci-head',
      { cache: 'reload' }
    );
    expect(refreshed?.checkRuns).toEqual(freshCheckRuns);
  });

  it('rejects a fresh CI read failure instead of returning cached checks', async () => {
    await renderHook({
      workspaceId: 'workspace-1',
      repoFullName: 'loro-dev/lody',
      prNumber: 1,
    });
    await waitForResult((result) => result.state === 'ready' && !result.isRevalidating);

    const fetchError = new Error('check fetch failed');
    githubMocks.githubFetchCheckRuns.mockRejectedValueOnce(fetchError);
    let caught: unknown;
    await act(async () => {
      try {
        await currentResult?.refreshCheckRuns();
      } catch (error) {
        caught = error;
      }
    });

    expect(caught).toBe(fetchError);
  });

  it('keeps a draft PR blocked while ready-for-review confirmation is still loading', async () => {
    const draftPullRequest = createPullRequest(1, {
      draft: true,
      mergeable: null,
      mergeableState: 'draft',
    });
    const readyPullRequest = createPullRequest(1, {
      draft: false,
      mergeable: true,
      mergeableState: 'clean',
      updatedAt: '2026-05-26T00:02:00.000Z',
    });

    cacheMocks.readPrCacheEntry.mockImplementationOnce(
      async (workspaceId: string, repoFullName: string, prNumber: number) => ({
        workspaceId,
        repoFullName,
        prNumber,
        payload: {
          pullRequest: draftPullRequest,
          reviewThreads: [],
          reviews: [],
          issueComments: [],
          checkRuns: EMPTY_CHECK_RUNS,
          checksPermissionError: false,
        },
        versions: {
          prDetailsFetchedAt: Date.now(),
          reviewCommentsFetchedAt: Date.now(),
          reviewsFetchedAt: Date.now(),
          issueCommentsFetchedAt: Date.now(),
          checkRunsFetchedAt: Date.now(),
        },
        lastWriteAt: Date.now(),
      })
    );
    githubMocks.githubFetchPullRequestDetails.mockResolvedValue(draftPullRequest);

    await renderHook({
      workspaceId: 'workspace-1',
      repoFullName: 'loro-dev/lody',
      prNumber: 1,
    });
    await waitForResult(
      (result) => result.data?.pullRequest.draft === true && !result.isMarkingReady
    );

    githubMocks.githubFetchPullRequestDetails.mockClear();
    const refetchDeferred = createDeferred<GitHubPullRequestDetails>();
    githubMocks.githubFetchPullRequestDetails.mockReturnValueOnce(refetchDeferred.promise);

    let readyPromise: Promise<void> | null = null;
    await act(async () => {
      readyPromise = currentResult?.markReadyForReview() ?? null;
    });
    if (!readyPromise) {
      throw new Error('Expected ready-for-review operation to start');
    }

    await waitForResult((result) => result.isMarkingReady);
    expect(currentResult?.data?.pullRequest.draft).toBe(true);
    expect(currentResult?.data?.pullRequest.mergeableState).toBe('draft');

    await act(async () => {
      refetchDeferred.resolve(readyPullRequest);
      await readyPromise;
    });

    expect(currentResult?.isMarkingReady).toBe(false);
    expect(currentResult?.data?.pullRequest.draft).toBe(false);
    expect(currentResult?.data?.pullRequest.mergeableState).toBe('clean');
  });

  it("never presents the previous PR's details as the next one's while its cache read is pending", async () => {
    await renderHook({ workspaceId: 'workspace-1', repoFullName: 'loro-dev/lody', prNumber: 1 });
    await waitForResult((result) => result.data?.pullRequest.number === 1);
    expect(currentResult?.state).toBe('ready');

    const pendingRead = createDeferred<null>();
    const pendingDetails = createDeferred<ReturnType<typeof createPullRequest>>();
    cacheMocks.readPrCacheEntry.mockReturnValueOnce(pendingRead.promise);
    githubMocks.githubFetchPullRequestDetails.mockReturnValueOnce(pendingDetails.promise);
    await renderHook({ workspaceId: 'workspace-1', repoFullName: 'loro-dev/lody', prNumber: 2 });

    // PR 1's checks and ready state must not render (or enable Merge) for PR 2.
    expect(currentResult?.data).toBeNull();
    expect(currentResult?.state).toBe('loading');

    await act(async () => {
      pendingRead.resolve(null);
      pendingDetails.resolve(createPullRequest(2));
    });
    await waitForResult((result) => result.data?.pullRequest.number === 2);
  });

  it('does not apply a completed merge to the PR opened after navigation', async () => {
    const mergeDeferred = createDeferred<GitHubMergeResult>();
    githubMocks.githubMergePullRequest.mockReturnValueOnce(mergeDeferred.promise);

    await renderHook({
      workspaceId: 'workspace-1',
      repoFullName: 'loro-dev/lody',
      prNumber: 1,
    });
    await waitForResult((result) => result.data?.pullRequest.number === 1);

    let mergePromise: Promise<boolean | 'enqueued'> | null = null;
    await act(async () => {
      mergePromise = currentResult?.mergePullRequest('merge') ?? null;
    });
    if (!mergePromise) {
      throw new Error('Expected merge operation to start');
    }
    expect(githubMocks.githubMergePullRequest).toHaveBeenCalledWith(
      'github-token',
      'loro-dev/lody',
      1,
      { method: 'merge', sha: 'sha-1' }
    );

    await renderHook({
      workspaceId: 'workspace-1',
      repoFullName: 'loro-dev/lody',
      prNumber: 2,
    });
    await waitForResult((result) => result.data?.pullRequest.number === 2);

    await act(async () => {
      mergeDeferred.resolve({ sha: 'merged-sha', merged: true, message: 'merged' });
      await mergePromise;
    });

    expect(currentResult?.data?.pullRequest.number).toBe(2);
    expect(currentResult?.data?.pullRequest.merged).toBe(false);
    await expect(mergePromise).resolves.toBe(false);
  });

  it('reports a merge as done only when GitHub merged the PR', async () => {
    await renderHook({ workspaceId: 'workspace-1', repoFullName: 'loro-dev/lody', prNumber: 1 });
    await waitForResult((result) => result.state === 'ready' && !result.isRevalidating);

    githubMocks.githubMergePullRequest.mockResolvedValueOnce({
      sha: '',
      merged: false,
      message: 'Base branch was modified',
    });
    let notMerged: boolean | 'enqueued' | undefined;
    await act(async () => {
      notMerged = await currentResult?.mergePullRequest('merge');
    });
    expect(notMerged).toBe(false);
    expect(currentResult?.data?.pullRequest.merged).toBe(false);

    githubMocks.githubMergePullRequest.mockResolvedValueOnce({
      queued: true,
      merged: false,
      message: 'Added to the merge queue',
    });
    let enqueued: unknown;
    await act(async () => {
      enqueued = await currentResult?.mergePullRequest('merge');
    });
    expect(enqueued).toBe('enqueued');
    expect(currentResult?.data?.pullRequest).toMatchObject({
      state: 'open',
      merged: false,
      mergeQueue: { enabled: true, inQueue: true },
    });

    githubMocks.githubMergePullRequest.mockResolvedValueOnce({
      sha: 'merged-sha',
      merged: true,
      message: 'merged',
    });
    let merged: boolean | 'enqueued' | undefined;
    await act(async () => {
      merged = await currentResult?.mergePullRequest('merge');
    });
    expect(merged).toBe(true);
    expect(currentResult?.data?.pullRequest.merged).toBe(true);
  });

  it('resolves allowed merge method for auto-merge and falls back to enqueue on clean status', async () => {
    githubMocks.githubFetchPullRequestDetails.mockImplementation(
      async (_token: string, _repoFullName: string, prNumber: number) =>
        createPullRequest(prNumber, {
          mergeableState: 'blocked',
          allowedMergeMethods: ['squash'],
          mergeQueue: { enabled: true, inQueue: false, mergeMethod: 'squash', entry: null },
          autoMerge: {
            enabled: false,
            mergeMethod: null,
            allowed: true,
            viewerCanEnable: true,
            viewerCanDisable: false,
          },
        })
    );
    await renderHook({ workspaceId: 'workspace-1', repoFullName: 'loro-dev/lody', prNumber: 1 });
    await waitForResult((result) => result.state === 'ready' && !result.isRevalidating);

    githubMocks.githubEnablePullRequestAutoMerge.mockResolvedValueOnce({
      enabled: true,
      queued: false,
      mergeMethod: 'squash',
    });
    let autoMergeResult: unknown;
    await act(async () => {
      autoMergeResult = await currentResult?.enableAutoMerge('merge');
    });
    expect(autoMergeResult).toBe('auto-merge-enabled');
    expect(githubMocks.githubEnablePullRequestAutoMerge).toHaveBeenCalledWith(
      'github-token',
      'PR_1',
      { method: 'squash', expectedHeadOid: 'sha-1' }
    );
    expect(currentResult?.data?.pullRequest.autoMerge).toMatchObject({
      enabled: true,
      viewerCanEnable: false,
      viewerCanDisable: true,
    });

    githubMocks.githubEnablePullRequestAutoMerge.mockRejectedValueOnce(
      new GitHubMergeError({ status: 422, message: 'Pull request is in clean status' })
    );
    githubMocks.githubMergePullRequest.mockResolvedValueOnce({
      merged: false,
      queued: true,
      message: 'Enqueued',
    });
    await act(async () => {
      autoMergeResult = await currentResult?.enableAutoMerge('merge');
    });
    expect(autoMergeResult).toBe('enqueued');
    expect(githubMocks.githubMergePullRequest).toHaveBeenCalledWith(
      'github-token',
      'loro-dev/lody',
      1,
      { method: 'squash', sha: 'sha-1', mergeQueue: true }
    );
    expect(currentResult?.data?.pullRequest.mergeQueue).toMatchObject({
      enabled: true,
      inQueue: true,
    });
  });

  it('fetches merge queue check runs with 401 retry and clears stale checks on queue SHA change', async () => {
    const mqRun = (total: number): GitHubCheckRunsSummary => ({
      ...EMPTY_CHECK_RUNS,
      status: 'completed',
      conclusion: 'failure',
      total,
    });
    const mqPr = (mqSha: string) =>
      createPullRequest(7, {
        headSha: 'head-sha-7',
        mergeQueue: {
          enabled: true,
          inQueue: true,
          mergeMethod: 'squash',
          entry: { id: 'mq-7', position: 1, state: 'AWAITING_CHECKS', headCommitSha: mqSha },
        },
      });
    githubTokenMockModule.withGitHubTokenRetry.mockImplementation(async (_ws, _repo, run) => {
      try {
        return await run('stale');
      } catch (err) {
        if (err instanceof GitHubAuthError) return run('fresh');
        throw err;
      }
    });
    githubMocks.githubFetchPullRequestDetails.mockResolvedValue(mqPr('mq-sha-7'));
    const staleRefresh = createDeferred<GitHubCheckRunsSummary>();
    const staleStarted = createDeferred<void>();
    const nextMqChecks = createDeferred<GitHubCheckRunsSummary>();
    let delayMq7 = false;
    githubMocks.githubFetchCheckRuns.mockImplementation(
      async (token: string, _repo: string, ref: string) => {
        if (ref === 'mq-sha-7' && token === 'stale') throw new GitHubAuthError('expired');
        if (ref === 'mq-sha-7' && delayMq7) {
          staleStarted.resolve();
          return staleRefresh.promise;
        }
        if (ref === 'mq-sha-7') return mqRun(99);
        if (ref === 'mq-sha-8') return nextMqChecks.promise;
        return { ...EMPTY_CHECK_RUNS, status: 'completed', conclusion: 'success', total: 1 };
      }
    );
    await renderHook({ workspaceId: 'workspace-1', repoFullName: 'loro-dev/lody', prNumber: 7 });
    await waitForResult(
      (r) => r.state === 'ready' && !r.isRevalidating && r.data?.mergeQueueCheckRuns?.total === 99
    );
    expect(currentResult?.data?.checkRuns.conclusion).toBe('success');

    delayMq7 = true;
    let lateRefreshPromise: Promise<GitHubPrDetailsData | null> | undefined;
    let refreshPromise: Promise<GitHubPrDetailsData | null> | undefined;
    await act(async () => {
      lateRefreshPromise = currentResult?.refreshCheckRuns();
      await staleStarted.promise;
    });
    githubMocks.githubFetchPullRequestDetails.mockResolvedValue(mqPr('mq-sha-8'));
    await act(async () => {
      refreshPromise = currentResult?.refresh();
    });
    await waitForResult((r) => r.data?.pullRequest.mergeQueue?.entry?.headCommitSha === 'mq-sha-8');
    expect(currentResult?.data?.mergeQueueCheckRuns).toBeNull();
    await act(async () => {
      staleRefresh.resolve(mqRun(99));
      await lateRefreshPromise;
    });
    expect(currentResult?.data?.pullRequest.mergeQueue?.entry?.headCommitSha).toBe('mq-sha-8');
    expect(currentResult?.data?.mergeQueueCheckRuns).toBeNull();
    await act(async () => {
      nextMqChecks.resolve(mqRun(100));
      await refreshPromise;
    });
    expect(currentResult?.data?.mergeQueueCheckRuns?.total).toBe(100);
  });

  it('sets optimistic queued session merge status on enqueue and clears it on dequeue', async () => {
    identityMocks.versions = { repositoryId: 123, repoFullName: 'loro-dev/lody' };
    await renderHook({
      sessionId: 'session-queue',
      workspaceId: 'workspace-1',
      repoFullName: 'loro-dev/lody',
      prNumber: 1,
    });
    await waitForResult((result) => result.state === 'ready' && !result.isRevalidating);
    const store = currentStore!;

    githubMocks.githubMergePullRequest.mockResolvedValueOnce({
      queued: true,
      merged: false,
      message: 'Added to the merge queue',
    });
    let outcome: unknown;
    await act(async () => {
      outcome = await currentResult?.mergePullRequest('merge');
    });
    expect(outcome).toBe('enqueued');
    expect(store.get(sessionPrMergeStatusesAtom)['session-queue']).toEqual({
      phase: 'queued',
      prNumber: 1,
      repoFullName: 'loro-dev/lody',
    });

    githubMocks.githubDequeuePullRequest.mockResolvedValueOnce(undefined);
    let dequeued: unknown;
    await act(async () => {
      dequeued = await currentResult?.dequeuePullRequest();
    });
    expect(dequeued).toBe(true);
    expect(store.get(sessionPrMergeStatusesAtom)['session-queue']).toBeUndefined();
    expect(currentResult?.data?.pullRequest.mergeQueue).toMatchObject({
      enabled: true,
      inQueue: false,
      entry: null,
    });
  });

  it('reports ready-for-review as not done when the PR cannot be addressed', async () => {
    githubMocks.githubFetchPullRequestDetails.mockImplementation(
      async (_token: string, _repoFullName: string, prNumber: number) =>
        createPullRequest(prNumber, { draft: true, nodeId: '' })
    );
    cacheMocks.readPrCacheEntry.mockResolvedValue(null);
    await renderHook({ workspaceId: 'workspace-1', repoFullName: 'loro-dev/lody', prNumber: 1 });
    await waitForResult((result) => result.state === 'ready' && !result.isRevalidating);

    let done: boolean | undefined;
    await act(async () => {
      done = await currentResult?.markReadyForReview();
    });
    expect(done).toBe(false);
    expect(githubMocks.githubMarkPullRequestReadyForReview).not.toHaveBeenCalled();
  });

  it('surfaces a workspace membership failure without entering auth recovery', async () => {
    cacheMocks.readPrCacheEntry.mockResolvedValueOnce(null);
    const membershipError = Object.assign(new Error('Not a member of this workspace.'), {
      code: 'not_a_member',
    });
    githubTokenMockModule.withGitHubTokenRetry.mockRejectedValue(membershipError);

    await renderHook({
      workspaceId: 'workspace-1',
      repoFullName: 'loro-dev/lody',
      prNumber: 9,
    });

    await waitForResult(
      (result) =>
        result.state === 'error' &&
        result.error?.message === 'Not a member of this workspace.' &&
        githubTokenMockModule.withGitHubTokenRetry.mock.calls.length === 5
    );

    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 5));
    });
    expect(githubTokenMockModule.withGitHubTokenRetry).toHaveBeenCalledTimes(5);
  });

  it('keeps auth recovery automatic after the first refresh attempt fails', async () => {
    vi.useFakeTimers();
    // Nothing is cached and Convex is temporarily unauthenticated. A failed
    // refresh must stay in the loading state and retry without asking the user
    // to sign in or click Retry.
    convexAuthMock.state = { isAuthenticated: false, isLoading: false };
    cacheMocks.readPrCacheEntry.mockResolvedValueOnce(null);
    const recoveredPullRequest = createDeferred<GitHubPullRequestDetails>();
    githubMocks.githubFetchPullRequestDetails
      .mockRejectedValueOnce(new Error('temporary auth refresh race'))
      .mockReturnValueOnce(recoveredPullRequest.promise);

    await renderHook({
      workspaceId: 'workspace-1',
      repoFullName: 'loro-dev/lody',
      prNumber: 8,
    });

    await waitForResult(
      (result) =>
        result.state === 'loading' && result.error?.message === 'temporary auth refresh race'
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    await waitForResult(() => githubMocks.githubFetchPullRequestDetails.mock.calls.length >= 2);

    expect(currentResult?.state).toBe('loading');
    expect(currentResult?.data).toBeNull();

    await act(async () => {
      recoveredPullRequest.resolve(createPullRequest(8));
    });
    await waitForResult(
      (result) => result.state === 'ready' && result.data?.pullRequest.number === 8
    );

    expect(githubMocks.githubFetchPullRequestDetails).toHaveBeenCalledTimes(2);
  });

  it('keeps merging and updates session merge status when switching conversations mid-merge', async () => {
    identityMocks.versions = { repositoryId: 123, repoFullName: 'loro-dev/lody' };
    const headFetchDeferred = createDeferred<GitHubPullRequestDetails>();
    const mergeDeferred = createDeferred<GitHubMergeResult>();
    await renderHook({
      sessionId: 'session-1',
      workspaceId: 'workspace-1',
      repoFullName: 'loro-dev/lody',
      prNumber: 1,
    });
    await waitForResult((result) => result.data?.pullRequest.number === 1);
    const store = currentStore!;

    githubMocks.githubFetchPullRequestDetails.mockReturnValueOnce(headFetchDeferred.promise);
    githubMocks.githubMergePullRequest.mockReturnValueOnce(mergeDeferred.promise);

    let mergePromise: Promise<boolean | 'enqueued'> | null = null;
    await act(async () => {
      mergePromise = currentResult?.mergePullRequest('merge') ?? null;
    });
    expect(store.get(sessionPrMergeStatusesAtom)['session-1']).toEqual({
      phase: 'merging',
      prNumber: 1,
      repoFullName: 'loro-dev/lody',
    });

    await renderHook({
      sessionId: 'session-2',
      workspaceId: 'workspace-1',
      repoFullName: 'loro-dev/lody',
      prNumber: 2,
    });
    await waitForResult((result) => result.data?.pullRequest.number === 2);

    await act(async () => {
      headFetchDeferred.resolve(createPullRequest(1, { headSha: 'sha-1-fresh' }));
    });
    await waitForResult(() => githubMocks.githubMergePullRequest.mock.calls.length === 1);
    expect(githubMocks.githubMergePullRequest).toHaveBeenCalledWith(
      'github-token',
      'loro-dev/lody',
      1,
      { method: 'merge', sha: 'sha-1-fresh' }
    );

    await renderHook({
      sessionId: 'session-1',
      workspaceId: 'workspace-1',
      repoFullName: 'loro-dev/lody',
      prNumber: 1,
    });
    expect(currentResult?.isMerging).toBe(true);

    await renderHook({
      sessionId: 'session-2',
      workspaceId: 'workspace-1',
      repoFullName: 'loro-dev/lody',
      prNumber: 2,
    });
    await waitForResult((result) => result.data?.pullRequest.number === 2);

    await act(async () => {
      mergeDeferred.resolve({ sha: 'merged-sha', merged: true, message: 'merged' });
      await mergePromise;
    });

    expect(currentResult?.data?.pullRequest.number).toBe(2);
    expect(currentResult?.data?.pullRequest.merged).toBe(false);
    expect(store.get(sessionPrMergeStatusesAtom)['session-1']).toEqual({
      phase: 'merged',
      prNumber: 1,
      repoFullName: 'loro-dev/lody',
    });
    clearSessionPrMergeStatus(store, 'session-1');
  });

  it('marks session merge failed and rejects when a background merge fails after switching away', async () => {
    identityMocks.versions = { repositoryId: 123, repoFullName: 'loro-dev/lody' };
    const mergeDeferred = createDeferred<GitHubMergeResult>();
    githubMocks.githubMergePullRequest.mockReturnValueOnce(mergeDeferred.promise);

    await renderHook({
      sessionId: 'session-fail',
      workspaceId: 'workspace-1',
      repoFullName: 'loro-dev/lody',
      prNumber: 1,
    });
    await waitForResult((result) => result.data?.pullRequest.number === 1);
    const store = currentStore!;

    let mergePromise: Promise<boolean | 'enqueued'> | null = null;
    await act(async () => {
      mergePromise = currentResult?.mergePullRequest('merge') ?? null;
    });
    const mergeOutcome = mergePromise!.catch((err: unknown) => err);

    await renderHook({
      sessionId: 'session-other',
      workspaceId: 'workspace-1',
      repoFullName: 'loro-dev/lody',
      prNumber: 2,
    });
    await waitForResult((result) => result.data?.pullRequest.number === 2);

    let caughtError: unknown;
    await act(async () => {
      mergeDeferred.reject(new Error('Required status check failed'));
      caughtError = await mergeOutcome;
    });

    expect(caughtError).toBeInstanceOf(Error);
    expect((caughtError as Error).message).toBe('Required status check failed');
    expect(store.get(sessionPrMergeStatusesAtom)['session-fail']).toEqual({
      phase: 'failed',
      prNumber: 1,
      repoFullName: 'loro-dev/lody',
      error: 'Required status check failed',
    });
    clearSessionPrMergeStatus(store, 'session-fail');
  });

  it('falls back to anonymous read-only mode when an unassociated cross-repo PR is public and not linked', async () => {
    identityMocks.versions = null;
    cacheMocks.readPrCacheEntry.mockResolvedValue(null);
    const unlinkedError = Object.assign(new Error('Repository is not linked to this workspace'), {
      code: 'repo_not_linked',
    });
    githubTokenMockModule.withGitHubTokenRetry.mockRejectedValueOnce(unlinkedError);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, options: RequestInit) => {
        expect(options.credentials).toBe('omit');
        return new Response(
          JSON.stringify({ id: 555, private: false, full_name: 'external/public-repo' })
        );
      })
    );

    await renderHook({
      workspaceId: 'workspace-1',
      repoFullName: 'external/public-repo',
      prNumber: 300,
    });
    await waitForResult((result) => result.state === 'ready');

    expect(currentResult?.data?.pullRequest.number).toBe(300);
    expect(currentResult?.canWrite).toBe(false);
    expect(currentResult?.error).toBeNull();
    expect(githubMocks.githubFetchPullRequestDetails.mock.calls.at(-1)?.[0]).toBe('');
    expect(identityMocks.repair).not.toHaveBeenCalled();
    await act(async () => {
      await expect(currentResult!.postComment('nope')).rejects.toThrow('repository identity');
      await expect(currentResult!.mergePullRequest('merge')).rejects.toThrow('repository identity');
    });
  });

  it('surfaces the access error without session repair when an unassociated cross-repo PR is private and not linked', async () => {
    identityMocks.versions = null;
    cacheMocks.readPrCacheEntry.mockResolvedValue(null);
    const unlinkedError = Object.assign(new Error('Repository is not linked to this workspace'), {
      code: 'repo_not_linked',
    });
    githubTokenMockModule.withGitHubTokenRetry.mockRejectedValueOnce(unlinkedError);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 404 }))
    );

    await renderHook({
      workspaceId: 'workspace-1',
      repoFullName: 'external/private-repo',
      prNumber: 301,
    });
    await waitForResult((result) => result.state === 'error');

    expect(currentResult?.error?.message).toBe('Repository is not linked to this workspace');
    expect(currentResult?.canWrite).toBe(false);
    expect(identityMocks.repair).not.toHaveBeenCalled();
  });

  it('does not touch session merge status when merging an unassociated PR', async () => {
    identityMocks.versions = null;
    githubMocks.githubMergePullRequest.mockResolvedValueOnce({
      sha: 'merged-sha',
      merged: true,
      message: 'merged',
    });

    await renderHook({
      workspaceId: 'workspace-1',
      repoFullName: 'other/linked-repo',
      prNumber: 88,
    });
    await waitForResult((result) => result.state === 'ready');
    const store = currentStore!;

    await act(async () => {
      await currentResult?.mergePullRequest('squash');
    });

    expect(store.get(sessionPrMergeStatusesAtom)).toEqual({});
    expect(identityMocks.repair).not.toHaveBeenCalled();
  });

  it('loads PR diffs for an unassociated cross-repo PR even without a pre-existing cache row', async () => {
    identityMocks.versions = null;
    githubMocks.githubFetchPullRequestCommits.mockResolvedValueOnce([
      {
        sha: 'head-1',
        message: 'feat',
        authorLogin: 'alice',
        authoredAt: '2026-11-01T00:00:00Z',
        htmlUrl: null,
        parentSha: 'base-1',
      },
    ]);
    githubMocks.githubCompareCommits.mockResolvedValueOnce({
      mergeBaseSha: 'base-1',
      files: [
        {
          path: 'src/app.ts',
          status: 'modified',
          additions: 2,
          deletions: 1,
          changes: 3,
          patch: null,
          previousPath: null,
        },
      ],
    });

    let diffResult: ReturnType<typeof useGitHubPrDiff> | null = null;
    const selection = { type: 'all' as const };
    function DiffProbe() {
      const value = useGitHubPrDiff({
        workspaceId: 'workspace-1',
        repoFullName: 'other/linked-repo',
        prNumber: 88,
        baseRef: 'main',
        baseSha: 'base-1',
        headSha: 'head-1',
        selection,
      });
      useEffect(() => {
        diffResult = value;
      }, [value]);
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        createElement(
          TestCloudPlatformProvider,
          null,
          createElement(
            TestOrdinaryWorkspaceProvider,
            { workspaceId: 'workspace-1' },
            createElement(DiffProbe)
          )
        )
      );
    });
    for (let i = 0; i < 20 && diffResult?.state !== 'ready'; i++) {
      await act(async () => {
        await Promise.resolve();
      });
    }

    expect(diffResult?.state).toBe('ready');
    expect(diffResult?.files.map((file) => file.path)).toEqual(['src/app.ts']);
  });

  it('settles to an error instead of spinning infinitely in an E2EE workspace when repo is unlinked and not public', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(null, { status: 404 }));
    let latest: UseGitHubPrDetailsResult | null = null;
    function Probe() {
      const value = useGitHubPrDetails({
        workspaceId: 'ws-e2ee-pr',
        sessionId: 'session-1',
        repoFullName: 'private-org/unlinked-repo',
        prNumber: 9,
      });
      useEffect(() => {
        latest = value;
      }, [value]);
      return null;
    }

    const store = createStore();
    store.set(workspaceContentModeAtom, {
      accountId: 'user-1',
      workspaceId: 'ws-e2ee-pr',
      workspaceSlug: 'e2ee-pr',
      descriptor: {
        workspaceId: 'ws-e2ee-pr',
        contentMode: 'e2ee',
        activation: 'control-only',
        contentModeVersion: 1,
        genesisHash: 'ab'.repeat(32),
        cryptoOrgId: 'ab'.repeat(32),
      },
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    try {
      await act(async () => {
        root?.render(
          createElement(
            TestCloudPlatformProvider,
            null,
            createElement(Provider, { store }, createElement(Probe))
          )
        );
      });
      for (let i = 0; i < 20 && latest?.state !== 'error'; i++) {
        await act(async () => {
          await Promise.resolve();
        });
      }
      expect(latest?.state).toBe('error');
      expect(latest?.error).toBeInstanceOf(Error);
      // E2EE workspaces must never leak private repo names to unauthenticated api.github.com.
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('does not send an anonymous GitHub probe or flash an error while workspace admission is pending', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(null, { status: 404 }));
    let latest: UseGitHubPrDetailsResult | null = null;
    function Probe() {
      const value = useGitHubPrDetails({
        workspaceId: 'ws-pending-admission',
        sessionId: 'session-1',
        repoFullName: 'private-org/secret-repo',
        prNumber: 12,
      });
      useEffect(() => {
        latest = value;
      }, [value]);
      return null;
    }

    const store = createStore();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    try {
      await act(async () => {
        root?.render(
          createElement(
            TestCloudPlatformProvider,
            null,
            createElement(Provider, { store }, createElement(Probe))
          )
        );
      });
      for (let i = 0; i < 10; i++) {
        await act(async () => {
          await Promise.resolve();
        });
      }
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(latest?.error).toBeNull();
      expect(latest?.state).not.toBe('error');
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('surfaces a rate-limit error instead of repo_not_linked when the public-repo probe hits 403 rate limit', async () => {
    clearPublicGitHubRepoProbeCacheForTest();
    clearPublicPrMemoryCacheForTest();
    identityMocks.versions = null;
    cacheMocks.readPrCacheEntry.mockResolvedValue(null);
    const unlinkedError = Object.assign(new Error('Repository is not linked to this workspace'), {
      code: 'repo_not_linked',
    });
    githubTokenMockModule.withGitHubTokenRetry.mockRejectedValueOnce(unlinkedError);
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ message: 'API rate limit exceeded' }), {
            status: 403,
            headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1800000000' },
          })
      )
    );

    await renderHook({
      workspaceId: 'workspace-1',
      repoFullName: 'oss-org/rate-limited-repo',
      prNumber: 77,
    });
    await waitForResult((result) => result.state === 'error');

    expect(currentResult?.error).toBeInstanceOf(GitHubRateLimitError);
    expect(currentResult?.error?.message).toContain('rate limit');
  });

  it('follows same-host redirects for unassociated renamed public repositories and renders patch diffs without contents API calls', async () => {
    clearPublicGitHubRepoProbeCacheForTest();
    clearPublicPrMemoryCacheForTest();
    identityMocks.versions = null;
    cacheMocks.readPrCacheEntry.mockResolvedValue(null);
    const unlinkedError = Object.assign(new Error('Repository is not linked to this workspace'), {
      code: 'repo_not_linked',
    });
    githubTokenMockModule.withGitHubTokenRetry.mockRejectedValueOnce(unlinkedError);
    const fetchSpy = vi.fn(async () => {
      const response = new Response(
        JSON.stringify({ id: 555, private: false, full_name: 'oss-org/new-name' }),
        { status: 200 }
      );
      Object.defineProperty(response, 'url', {
        value: 'https://api.github.com/repos/oss-org/new-name',
      });
      return response;
    });
    vi.stubGlobal('fetch', fetchSpy);
    githubMocks.githubFetchPullRequestDetails.mockResolvedValueOnce(
      createPullRequest(305, { title: 'Renamed repo PR' })
    );

    await renderHook({
      workspaceId: 'workspace-1',
      repoFullName: 'oss-org/old-name',
      prNumber: 305,
    });
    await waitForResult((result) => result.state === 'ready');

    expect(currentResult?.data?.pullRequest.title).toBe('Renamed repo PR');
    expect(currentResult?.readSource).toBe('public');
    expect(githubMocks.githubFetchPullRequestDetails.mock.calls.at(-1)?.[1]).toBe(
      'oss-org/new-name'
    );

    const reconstructed = reconstructTextPairFromUnifiedPatch(
      '@@ -1,3 +1,3 @@\n line1\n-oldLine\n+newLine\n line3'
    );
    expect(reconstructed).toEqual({
      oldText: 'line1\noldLine\nline3',
      newText: 'line1\nnewLine\nline3',
    });
  });

  it('falls back to machine-local gh RPC before unauthenticated API for unlinked repos, and drops to public API if gh is missing', async () => {
    clearPublicGitHubRepoProbeCacheForTest();
    clearPublicPrMemoryCacheForTest();
    identityMocks.versions = null;
    cacheMocks.readPrCacheEntry.mockResolvedValue(null);
    const unlinkedError = Object.assign(new Error('Repository is not linked to this workspace'), {
      code: 'repo_not_linked',
    });
    githubTokenMockModule.withGitHubTokenRetry.mockRejectedValueOnce(unlinkedError);
    const fetchSpy = vi.fn(async () => new Response(null, { status: 404 }));
    vi.stubGlobal('fetch', fetchSpy);

    const machineId = 'machine-local-1' as MachineId;
    const requestMachineGitHostControl = vi.fn(async () => ({
      type: 'machine/git-host-control' as const,
      ok: true as const,
      mrDetails: {
        pullRequest: createPullRequest(661, { title: 'Private repo via local gh' }),
        reviewThreads: [],
        reviews: [],
        issueComments: [],
        checkRuns: EMPTY_CHECK_RUNS,
      },
    }));

    const store = createStore();
    store.set(userAtom, { id: 'test-cloud-account' } as never);
    store.set(setWorkspaceContextAtom, {
      workspaceId: 'workspace-1' as never,
      slug: 'workspace-1',
    });
    store.set(workspaceContentModeAtom, {
      accountId: 'test-cloud-account',
      workspaceId: 'workspace-1',
      workspaceSlug: 'workspace-1',
      descriptor: { workspaceId: 'workspace-1', contentMode: 'plaintext', contentModeVersion: 1 },
    });
    store.set(runtimeAtom, {
      workspaceId: 'workspace-1',
      workspaceSlug: 'workspace-1',
      requestMachineGitHostControl,
    } as never);

    let latest: UseGitHubPrDetailsResult | null = null;
    function FallbackProbe() {
      const result = useGitHubPrDetails({
        workspaceId: 'workspace-1',
        repoFullName: 'recall-org/Recall',
        prNumber: 661,
        fallbackMachineId: machineId,
      });
      useEffect(() => {
        latest = result;
      }, [result]);
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        createElement(
          TestCloudPlatformProvider,
          null,
          createElement(Provider, { store }, createElement(FallbackProbe))
        )
      );
    });
    for (let i = 0; i < 30 && latest?.state !== 'ready'; i++) {
      await act(async () => {
        await Promise.resolve();
      });
    }

    expect(latest?.state).toBe('ready');
    expect(latest?.readSource).toBe('machine-gh');
    expect(latest?.canWrite).toBe(false);
    expect(latest?.data?.pullRequest.title).toBe('Private repo via local gh');
    expect(requestMachineGitHostControl).toHaveBeenCalledWith(machineId, {
      action: 'github-pr-get-details',
      repoFullName: 'recall-org/Recall',
      prNumber: 661,
    });
    // Must not burn an unauthenticated browser probe when machine gh succeeded.
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('enforces local IPC and E2EE owned-machine boundaries when selecting a GitHub PR fallback machine', () => {
    const localId = 'm-local' as MachineId;
    const remoteOwnedId = 'm-remote-owned' as MachineId;
    const remoteSharedId = 'm-remote-shared' as MachineId;
    const visibleMachines = new Map([
      [localId, { id: localId, protocolCapabilities: { gitHostControl: 4 } }],
      [
        remoteOwnedId,
        { id: remoteOwnedId, protocolCapabilities: { gitHostControl: 4, e2eeRemoteControl: 1 } },
      ],
      [
        remoteSharedId,
        { id: remoteSharedId, protocolCapabilities: { gitHostControl: 4, e2eeRemoteControl: 1 } },
      ],
    ]);

    // Plaintext cloud workspace: remote machine must NOT be used for ambient gh credentials.
    expect(
      resolveGitHubPrFallbackMachineId({
        isLocalPlatform: false,
        workspaceId: 'ws-1',
        legacyStatus: 'allowed',
        runtimeWorkspaceId: 'ws-1',
        runtimeContentMode: 'ordinary',
        runtimeProtectedRpcAvailable: false,
        preferredMachineId: remoteOwnedId,
        localMachineId: null,
        localCliStarting: false,
        realOnlineMachineIds: new Set([remoteOwnedId]),
        visibleMachines,
        ownedMachineIds: new Set([remoteOwnedId]),
      })
    ).toBeNull();

    // Unlocked E2EE workspace: owned remote machine is eligible, encrypted shared machine is never eligible.
    expect(
      resolveGitHubPrFallbackMachineId({
        isLocalPlatform: false,
        workspaceId: 'ws-e2ee',
        legacyStatus: 'blocked',
        runtimeWorkspaceId: 'ws-e2ee',
        runtimeContentMode: 'e2ee',
        runtimeProtectedRpcAvailable: true,
        preferredMachineId: remoteSharedId,
        localMachineId: null,
        localCliStarting: false,
        realOnlineMachineIds: new Set([remoteOwnedId, remoteSharedId]),
        visibleMachines,
        ownedMachineIds: new Set([remoteOwnedId, remoteSharedId]),
        encryptedSharedMachineIds: new Set([remoteSharedId]),
      })
    ).toBe(remoteOwnedId);
  });

  it('loads PR details via local machine gh in local-only builds without cloud queries or public GitHub probes, and settles to error when gh is unavailable', async () => {
    clearPublicGitHubRepoProbeCacheForTest();
    clearPublicPrMemoryCacheForTest();
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(null, { status: 404 }));

    const localPlatform: PlatformProvider = {
      kind: 'local',
      identity: {
        session: createStaticStore({ status: 'unauthenticated' }),
        signOut: async () => {},
      },
      workspaces: {
        state: createStaticStore({
          status: 'ready',
          workspaces: [],
          activeWorkspaceId: null,
        }),
        setActive: async () => {},
      },
      capabilities: LOCAL_PLATFORM_CAPABILITIES,
      cloudApi: null,
      sync: { mode: 'local' },
    };

    const machineId = 'machine-local-only' as MachineId;
    const requestMachineGitHostControl = vi.fn(async () => ({
      type: 'machine/git-host-control' as const,
      ok: true as const,
      mrDetails: {
        pullRequest: createPullRequest(901, { title: 'Local-only desktop PR via gh' }),
        reviewThreads: [],
        reviews: [],
        issueComments: [],
        checkRuns: EMPTY_CHECK_RUNS,
      },
    }));

    const store = createStore();
    store.set(setWorkspaceContextAtom, {
      workspaceId: 'lw_local_only' as never,
      slug: 'local',
    });
    store.set(runtimeAtom, {
      workspaceId: 'lw_local_only',
      workspaceSlug: 'local',
      requestMachineGitHostControl,
    } as never);

    let latest: UseGitHubPrDetailsResult | null = null;
    function LocalProbe({ fallback }: { fallback: MachineId | null }) {
      const value = useGitHubPrDetails({
        workspaceId: 'lw_local_only',
        repoFullName: 'corp/local-private',
        prNumber: 901,
        fallbackMachineId: fallback,
      });
      useEffect(() => {
        latest = value;
      }, [value]);
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    try {
      await act(async () => {
        root?.render(
          createElement(
            PlatformContext.Provider,
            { value: localPlatform },
            createElement(Provider, { store }, createElement(LocalProbe, { fallback: machineId }))
          )
        );
      });
      for (let i = 0; i < 30 && latest?.state !== 'ready'; i++) {
        await act(async () => {
          await Promise.resolve();
        });
      }

      expect(latest?.state).toBe('ready');
      expect(latest?.readSource).toBe('machine-gh');
      expect(latest?.data?.pullRequest.title).toBe('Local-only desktop PR via gh');
      expect(fetchSpy).not.toHaveBeenCalled();

      // Without a local gh fallback machine, local-only builds must settle cleanly to error instead of hanging.
      await act(async () => {
        root?.render(
          createElement(
            PlatformContext.Provider,
            { value: localPlatform },
            createElement(Provider, { store }, createElement(LocalProbe, { fallback: null }))
          )
        );
      });
      for (let i = 0; i < 20 && latest?.state !== 'error'; i++) {
        await act(async () => {
          await Promise.resolve();
        });
      }

      expect(latest?.state).toBe('error');
      expect(latest?.error?.message).toContain('GitHub CLI (gh)');
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('hydrates hosted PR details synchronously from peekPrCacheEntry and caches machine-gh details across remounts on QueryClient', async () => {
    const cachedEntry = {
      workspaceId: 'workspace-1',
      repoFullName: 'loro-dev/lody',
      prNumber: 777,
      payload: {
        pullRequest: createPullRequest(777, { title: 'Sync cached PR' }),
        reviewThreads: [],
        reviews: [],
        issueComments: [],
        checkRuns: EMPTY_CHECK_RUNS,
        checksPermissionError: false,
      },
      versions: {
        prDetailsFetchedAt: Date.now(),
        reviewCommentsFetchedAt: Date.now(),
        reviewsFetchedAt: Date.now(),
        issueCommentsFetchedAt: Date.now(),
        checkRunsFetchedAt: Date.now(),
      },
      lastWriteAt: Date.now(),
    };
    cacheMocks.peekPrCacheEntry.mockReturnValue(cachedEntry);
    const pendingDetails = createDeferred<GitHubPullRequestDetails>();
    githubMocks.githubFetchPullRequestDetails.mockReturnValueOnce(pendingDetails.promise);

    const frame0Snapshots: Array<{ state: string; title: string | undefined }> = [];
    function Frame0Probe() {
      const value = useGitHubPrDetails({
        workspaceId: 'workspace-1',
        repoFullName: 'loro-dev/lody',
        prNumber: 777,
      });
      if (frame0Snapshots.length === 0) {
        frame0Snapshots.push({ state: value.state, title: value.data?.pullRequest.title });
      }
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        createElement(
          TestCloudPlatformProvider,
          null,
          createElement(
            TestOrdinaryWorkspaceProvider,
            { workspaceId: 'workspace-1' },
            createElement(Frame0Probe)
          )
        )
      );
    });
    expect(frame0Snapshots[0]).toEqual({ state: 'ready', title: 'Sync cached PR' });
    await act(async () => {
      pendingDetails.resolve(createPullRequest(777, { title: 'Sync cached PR' }));
    });
    await act(async () => {
      root?.unmount();
    });

    // Machine-gh fallback via TanStack QueryClient: remount within 30s renders on Frame 0 with 0 redundant RPC.
    cacheMocks.peekPrCacheEntry.mockReturnValue(null);
    identityMocks.versions = null;
    const unlinkedError = Object.assign(new Error('Repository is not linked to this workspace'), {
      code: 'repo_not_linked',
    });
    githubTokenMockModule.withGitHubTokenRetry.mockRejectedValue(unlinkedError);
    const machineId = 'machine-cache-1' as MachineId;
    const requestMachineGitHostControl = vi.fn(async () => ({
      type: 'machine/git-host-control' as const,
      ok: true as const,
      mrDetails: {
        pullRequest: createPullRequest(888, { title: 'Cached machine gh PR' }),
        reviewThreads: [],
        reviews: [],
        issueComments: [],
        checkRuns: EMPTY_CHECK_RUNS,
      },
    }));
    const store = createStore();
    store.set(userAtom, { id: 'user-1' } as never);
    store.set(setWorkspaceContextAtom, {
      workspaceId: 'workspace-1' as never,
      slug: 'workspace-1',
    });
    store.set(workspaceContentModeAtom, {
      accountId: 'user-1',
      workspaceId: 'workspace-1',
      workspaceSlug: 'workspace-1',
      descriptor: { workspaceId: 'workspace-1', contentMode: 'plaintext', contentModeVersion: 1 },
    });
    store.set(runtimeAtom, {
      workspaceId: 'workspace-1',
      workspaceSlug: 'workspace-1',
      requestMachineGitHostControl,
    } as never);
    const queryClient = createTestQueryClient();
    const mountSnapshots: Array<{ state: string; title: string | undefined }> = [];
    let latestMachineResult: UseGitHubPrDetailsResult | null = null;
    function MachineProbe() {
      const value = useGitHubPrDetails({
        workspaceId: 'workspace-1',
        repoFullName: 'private-org/Repo',
        prNumber: 888,
        fallbackMachineId: machineId,
      });
      latestMachineResult = value;
      if (mountSnapshots.length === 0) {
        mountSnapshots.push({ state: value.state, title: value.data?.pullRequest.title });
      }
      return null;
    }

    root = createRoot(container);
    await act(async () => {
      root?.render(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(
            TestCloudPlatformProvider,
            null,
            createElement(Provider, { store }, createElement(MachineProbe))
          )
        )
      );
    });
    for (let i = 0; i < 20 && latestMachineResult?.state !== 'ready'; i++) {
      await act(async () => {
        await Promise.resolve();
      });
    }
    expect(latestMachineResult?.state).toBe('ready');
    expect(requestMachineGitHostControl).toHaveBeenCalledTimes(1);

    await act(async () => {
      root?.unmount();
    });
    mountSnapshots.length = 0;
    root = createRoot(container);
    await act(async () => {
      root?.render(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(
            TestCloudPlatformProvider,
            null,
            createElement(Provider, { store }, createElement(MachineProbe))
          )
        )
      );
    });
    expect(mountSnapshots[0]).toEqual({ state: 'ready', title: 'Cached machine gh PR' });
    expect(requestMachineGitHostControl).toHaveBeenCalledTimes(1);
  });

  it('does not cache transient machine-gh RPC failures for 30s and retries on remount', async () => {
    cacheMocks.peekPrCacheEntry.mockReturnValue(null);
    identityMocks.versions = null;
    const machineId = 'machine-transient-err' as MachineId;
    const requestMachineGitHostControl = vi
      .fn()
      .mockRejectedValueOnce(new Error('RPC timed out'))
      .mockResolvedValueOnce({
        type: 'machine/git-host-control' as const,
        ok: true as const,
        mrDetails: {
          pullRequest: createPullRequest(889, { title: 'Recovered machine gh PR' }),
          reviewThreads: [],
          reviews: [],
          issueComments: [],
          checkRuns: EMPTY_CHECK_RUNS,
        },
      });

    const localPlatform: PlatformProvider = {
      kind: 'local',
      identity: {
        session: createStaticStore({ status: 'unauthenticated', user: null }),
        signOut: async () => {},
      },
      workspaces: {
        state: createStaticStore({
          status: 'ready',
          workspaces: [],
          activeWorkspaceId: null,
        }),
        setActive: async () => {},
      },
      capabilities: LOCAL_PLATFORM_CAPABILITIES,
      cloudApi: null,
      sync: { mode: 'local' },
    };

    const store = createStore();
    store.set(setWorkspaceContextAtom, {
      workspaceId: 'lw_transient' as never,
      slug: 'local',
    });
    store.set(runtimeAtom, {
      workspaceId: 'lw_transient',
      workspaceSlug: 'local',
      requestMachineGitHostControl,
    } as never);
    const queryClient = createTestQueryClient();

    let latestResult: UseGitHubPrDetailsResult | null = null;
    function TransientProbe() {
      const value = useGitHubPrDetails({
        workspaceId: 'lw_transient',
        repoFullName: 'private-org/TransientRepo',
        prNumber: 889,
        fallbackMachineId: machineId,
      });
      latestResult = value;
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(
            PlatformContext.Provider,
            { value: localPlatform },
            createElement(Provider, { store }, createElement(TransientProbe))
          )
        )
      );
    });
    for (let i = 0; i < 20 && latestResult?.state !== 'error'; i++) {
      await act(async () => {
        await Promise.resolve();
      });
    }
    expect(latestResult?.state).toBe('error');
    expect(requestMachineGitHostControl).toHaveBeenCalledTimes(1);
    expect(
      queryClient.getQueryData([
        'machine-rpc',
        'lw_transient',
        machineId,
        'github-pr-details',
        'private-org',
        'transientrepo',
        889,
      ])
    ).toBeUndefined();

    // Remounting immediately on the same QueryClient retries instead of serving a cached unavailable state.
    await act(async () => {
      root?.unmount();
    });
    latestResult = null;
    root = createRoot(container);
    await act(async () => {
      root?.render(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(
            PlatformContext.Provider,
            { value: localPlatform },
            createElement(Provider, { store }, createElement(TransientProbe))
          )
        )
      );
    });
    for (let i = 0; i < 20 && latestResult?.state !== 'ready'; i++) {
      await act(async () => {
        await Promise.resolve();
      });
    }
    expect(latestResult?.state).toBe('ready');
    expect(latestResult?.readSource).toBe('machine-gh');
    expect(latestResult?.data?.pullRequest.title).toBe('Recovered machine gh PR');
    expect(requestMachineGitHostControl).toHaveBeenCalledTimes(2);
  });

  it('caches PR diff changes and immutable file contents on QueryClient without cold-error retry loops or cross-workspace leaks', async () => {
    const queryClient = createTestQueryClient();
    const invalidationListeners = new Set<(workspaceId: string) => void>();
    githubTokenMockModule.subscribeGitHubWorkspaceInvalidation.mockImplementation(
      (listener: (workspaceId: string) => void) => {
        invalidationListeners.add(listener);
        return () => invalidationListeners.delete(listener);
      }
    );

    const file = {
      path: 'src/app.ts',
      previousPath: null,
      status: 'modified' as const,
      additions: 2,
      deletions: 1,
      changes: 3,
      sha: 'file-sha',
      blobUrl: null,
      rawUrl: null,
      patch: null,
    };
    const loadChanges = vi.fn(async () => ({
      commits: [],
      files: [file],
      mergeBaseSha: 'base-sha',
    }));
    const loadFileContent = vi.fn(async () => ({
      status: 'ready' as const,
      oldText: 'old',
      newText: 'new',
    }));

    let latest: ReturnType<typeof usePrDiffController> | null = null;
    const firstMountStates: string[] = [];
    function DiffProbe({
      workspaceId,
      userId,
      changesFn = loadChanges,
    }: {
      workspaceId: string;
      userId: string;
      changesFn?: typeof loadChanges;
    }) {
      const value = usePrDiffController({
        enabled: true,
        requestKey: 'repo#42',
        workspaceId,
        userId,
        baseRef: 'main',
        baseSha: 'base-sha',
        headSha: 'head-sha',
        selection: { type: 'all' },
        loadChanges: changesFn,
        loadFileContent,
      });
      if (firstMountStates.length === 0) firstMountStates.push(value.state);
      latest = value;
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(DiffProbe, { workspaceId: 'ws-a', userId: 'u-1' })
        )
      );
    });
    expect(latest?.state).toBe('ready');
    expect(loadChanges).toHaveBeenCalledTimes(1);

    await act(async () => {
      await latest?.loadFile(file);
    });
    expect(loadFileContent).toHaveBeenCalledTimes(1);
    expect(latest?.contentByPath.get('src/app.ts')).toEqual({
      status: 'ready',
      oldText: 'old',
      newText: 'new',
    });

    // Remount same workspace/user: Frame 0 ready + file hydrated, 0 redundant RPCs.
    await act(async () => {
      root?.unmount();
    });
    firstMountStates.length = 0;
    root = createRoot(container);
    await act(async () => {
      root?.render(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(DiffProbe, { workspaceId: 'ws-a', userId: 'u-1' })
        )
      );
    });
    expect(firstMountStates[0]).toBe('ready');
    expect(loadChanges).toHaveBeenCalledTimes(1);
    expect(latest?.contentByPath.get('src/app.ts')).toEqual({
      status: 'ready',
      oldText: 'old',
      newText: 'new',
    });

    // Different workspace/user never reads ws-a's cached diff.
    await act(async () => {
      root?.render(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(DiffProbe, { workspaceId: 'ws-b', userId: 'u-2' })
        )
      );
    });
    expect(loadChanges).toHaveBeenCalledTimes(2);

    // GitHub auth invalidation evicts ws-a queries cleanly.
    await act(async () => {
      for (const listener of invalidationListeners) listener('ws-a');
    });
    expect(
      queryClient.getQueryData(['pr-diff', 'ws-a', 'u-1', 'repo#42', 'changes'])
    ).toBeUndefined();

    // Cold error must settle once without triggering an infinite retry loop.
    const failingLoad = vi.fn(async () => {
      throw new Error('network failed');
    });
    await act(async () => {
      root?.unmount();
    });
    root = createRoot(container);
    await act(async () => {
      root?.render(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(DiffProbe, {
            workspaceId: 'ws-err',
            userId: 'u-err',
            changesFn: failingLoad,
          })
        )
      );
    });
    expect(latest?.state).toBe('error');
    expect(failingLoad).toHaveBeenCalledTimes(1);
  });
});
