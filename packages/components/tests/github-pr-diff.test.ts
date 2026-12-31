// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClientProvider } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolvePrCompareRange, resolvePrLineStats } from '../src/lib/github-pr-diff';
import {
  EMPTY_PR_CACHE_VERSIONS,
  getPrCacheKey,
  peekPrCacheEntry,
  readPrCacheEntry,
  writePrCacheEntry,
  type PrCacheEntry,
} from '../src/lib/github-pr-cache';
import type { GitHubPullRequestDetails, GitHubPullRequestFile, GitHubCheckRun } from '@lody/shared';
import { mergePullRequestDetailsState } from '../src/lib/github-pr-details-state';
import {
  mapGitHubCheckRunToPrCiRun,
  summarizePrCiRuns,
} from '../src/components/sessions/session-info-chips';
import { usePrDiffController } from '../src/hooks/use-pr-diff-controller';
import { createTestQueryClient } from '../src/lib/query-client';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

describe('github-pr-diff', () => {
  const commits = [
    {
      sha: 'a',
      message: 'one',
      authorLogin: null,
      authoredAt: null,
      htmlUrl: null,
      parentSha: 'base',
    },
    {
      sha: 'b',
      message: 'two',
      authorLogin: null,
      authoredAt: null,
      htmlUrl: null,
      parentSha: 'a',
    },
    {
      sha: 'c',
      message: 'three',
      authorLogin: null,
      authoredAt: null,
      htmlUrl: null,
      parentSha: 'b',
    },
  ];

  describe('PR diff commit ranges', () => {
    it('compares all commits from the immutable PR base to head', () => {
      expect(
        resolvePrCompareRange({
          baseRef: 'main',
          baseSha: 'base',
          headSha: 'c',
          commits,
          selection: { type: 'all' },
        })
      ).toEqual({ from: 'base', to: 'c', historical: false });
    });

    it('uses the commit parent for a single commit and range', () => {
      expect(
        resolvePrCompareRange({
          baseRef: 'main',
          baseSha: 'base',
          headSha: 'c',
          commits,
          selection: { type: 'commit', sha: 'b' },
        })
      ).toEqual({ from: 'a', to: 'b', historical: true });
      expect(
        resolvePrCompareRange({
          baseRef: 'main',
          baseSha: 'base',
          headSha: 'c',
          commits,
          selection: { type: 'range', startSha: 'b', endSha: 'c' },
        })
      ).toEqual({ from: 'a', to: 'c', historical: true });
    });

    it('falls back to all commits for an invalid or reversed range', () => {
      expect(
        resolvePrCompareRange({
          baseRef: 'main',
          baseSha: 'base',
          headSha: 'c',
          commits,
          selection: { type: 'range', startSha: 'c', endSha: 'b' },
        })
      ).toEqual({ from: 'base', to: 'c', historical: false });
      expect(
        resolvePrCompareRange({
          baseRef: 'main',
          baseSha: 'base',
          headSha: 'c',
          commits,
          selection: { type: 'commit', sha: 'missing' },
        })
      ).toEqual({ from: 'base', to: 'c', historical: false });
    });
  });

  describe('resolvePrLineStats', () => {
    const file = (additions: number, deletions: number) => ({
      path: 'src/a.ts',
      previousPath: null,
      status: 'modified' as const,
      additions,
      deletions,
      changes: additions + deletions,
      sha: null,
      blobUrl: null,
      rawUrl: null,
      patch: null,
    });

    it('preserves GitHub 0/0 stats and withholds GitLab placeholder 0/0 until all-commits diffs load', () => {
      expect(
        resolvePrLineStats({ provider: 'github', pr: { additions: 0, deletions: 0 } })
      ).toEqual({ additions: 0, deletions: 0 });
      expect(
        resolvePrLineStats({
          provider: 'gitlab',
          pr: { additions: 0, deletions: 0 },
          changes: { state: 'error', selectionType: 'all', files: [] },
        })
      ).toBeNull();
      expect(
        resolvePrLineStats({
          provider: 'gitlab',
          pr: { additions: 0, deletions: 0 },
          changes: { state: 'ready', selectionType: 'all', files: [file(12, 4), file(3, 1)] },
        })
      ).toEqual({ additions: 15, deletions: 5 });
    });

    it('never substitutes single-commit diff counts for whole-MR GitLab stats and retains cached whole-MR totals', () => {
      const pr = { additions: 0, deletions: 0 };
      const commitChanges = {
        state: 'ready' as const,
        selectionType: 'commit' as const,
        files: [file(2, 1)],
      };
      expect(resolvePrLineStats({ provider: 'gitlab', pr, changes: commitChanges })).toBeNull();
      expect(
        resolvePrLineStats({
          provider: 'gitlab',
          pr,
          changes: commitChanges,
          cachedAllChangesStats: { additions: 15, deletions: 5 },
        })
      ).toEqual({ additions: 15, deletions: 5 });
    });
  });
});

describe('github-pr-cache', () => {
  describe('stable GitHub cache identity', () => {
    it('retains renamed repository cache without giving it to a repository reusing the name', async () => {
      const entry: PrCacheEntry = {
        workspaceId: 'identity-workspace',
        repoFullName: 'org/old',
        repositoryId: 10,
        prNumber: 7,
        payload: {
          pullRequest: null,
          reviewThreads: [],
          reviews: [],
          issueComments: [],
          checkRuns: { status: 'none', conclusion: null, total: 0, runs: [] },
          checksPermissionError: false,
        },
        versions: EMPTY_PR_CACHE_VERSIONS,
        lastWriteAt: 1,
      };
      await writePrCacheEntry(entry);
      expect(peekPrCacheEntry(entry.workspaceId, 'org/new', 7, 10)).toEqual(entry);
      expect(peekPrCacheEntry(entry.workspaceId, 'org/old', 7, 11)).toBeNull();
      expect(await readPrCacheEntry(entry.workspaceId, 'org/new', 7, 10)).toEqual(entry);
      expect(await readPrCacheEntry(entry.workspaceId, 'org/old', 7, 11)).toBeNull();
      expect(getPrCacheKey(entry.workspaceId, 'org/old', 7, 10)).not.toBe(
        getPrCacheKey(entry.workspaceId, 'org/old', 7)
      );
    });
  });
});

describe('github-pr-details-state', () => {
  const createPullRequest = (
    overrides: Partial<GitHubPullRequestDetails> = {}
  ): GitHubPullRequestDetails => ({
    number: 42,
    nodeId: 'PR_kwDO_test',
    title: 'Fix PR detail state',
    body: '',
    state: 'open',
    merged: false,
    draft: false,
    htmlUrl: 'https://github.com/loro-dev/lody/pull/42',
    baseRef: 'main',
    headRef: 'fix/pr-detail-state',
    headSha: 'abc123',
    user: null,
    createdAt: '2026-04-21T09:00:00.000Z',
    updatedAt: '2026-04-21T09:05:00.000Z',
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

  describe('mergePullRequestDetailsState', () => {
    it('does not let a stale PR details response roll a merged PR back to open', () => {
      const previous = createPullRequest({
        state: 'closed',
        merged: true,
        mergedAt: '2026-04-21T09:10:00.000Z',
        closedAt: '2026-04-21T09:10:00.000Z',
      });
      const incoming = createPullRequest({
        state: 'open',
        merged: false,
        updatedAt: '2026-04-21T09:11:00.000Z',
      });

      const merged = mergePullRequestDetailsState(previous, incoming);

      expect(merged).toMatchObject({
        state: 'closed',
        merged: true,
        mergedAt: '2026-04-21T09:10:00.000Z',
        closedAt: '2026-04-21T09:10:00.000Z',
        updatedAt: '2026-04-21T09:11:00.000Z',
      });
    });

    it('does not let a stale PR details response roll a ready PR back to draft', () => {
      const previous = createPullRequest({
        draft: false,
        mergeable: true,
        mergeableState: 'clean',
        updatedAt: '2026-04-21T09:10:00.000Z',
      });
      const incoming = createPullRequest({
        draft: true,
        mergeable: true,
        mergeableState: 'draft',
        updatedAt: '2026-04-21T09:05:00.000Z',
      });

      expect(mergePullRequestDetailsState(previous, incoming)).toMatchObject({
        draft: false,
        mergeable: true,
        mergeableState: 'clean',
        updatedAt: '2026-04-21T09:10:00.000Z',
      });
    });

    it('accepts a newer draft PR details update', () => {
      const previous = createPullRequest({
        draft: false,
        mergeable: true,
        mergeableState: 'clean',
        updatedAt: '2026-04-21T09:10:00.000Z',
      });
      const incoming = createPullRequest({
        draft: true,
        mergeable: true,
        mergeableState: 'draft',
        updatedAt: '2026-04-21T09:15:00.000Z',
      });

      expect(mergePullRequestDetailsState(previous, incoming)).toEqual(incoming);
    });
  });
});

describe('pr-ci-verdict', () => {
  function checkRun(
    name: string,
    conclusion: GitHubCheckRun['conclusion'],
    status: GitHubCheckRun['status'] = 'completed'
  ): GitHubCheckRun {
    return {
      id: name.length,
      name,
      status,
      conclusion,
      htmlUrl: `https://github.com/loro-dev/lody/actions/runs/${name.length}`,
      startedAt: null,
      completedAt: null,
      appName: 'GitHub Actions',
    };
  }

  describe('PR CI verdict', () => {
    const verdict = (runs: GitHubCheckRun[]) =>
      summarizePrCiRuns(runs.map(mapGitHubCheckRunToPrCiRun));

    it('does not report a cancelled check as a CI failure', () => {
      expect(verdict([checkRun('test', 'success'), checkRun('deploy', 'cancelled')])).toBe(
        'passing'
      );
      expect(verdict([checkRun('test', 'failure'), checkRun('deploy', 'cancelled')])).toBe(
        'failing'
      );
    });
  });
});

describe('usePrDiffController file cache key and immutability', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const makeFile = (overrides: Partial<GitHubPullRequestFile> = {}): GitHubPullRequestFile => ({
    path: 'src/app.ts',
    previousPath: null,
    status: 'modified',
    additions: 1,
    deletions: 1,
    changes: 2,
    sha: null,
    blobUrl: null,
    rawUrl: null,
    patch: null,
    ...overrides,
  });

  it('does not pin mutable ref fallbacks for Infinity while pinning full 40-hex commit SHA pairs', async () => {
    vi.useFakeTimers();
    const queryClient = createTestQueryClient();
    const fullBaseSha = 'a'.repeat(40);
    const fullHeadSha = 'b'.repeat(40);
    const file = makeFile();

    let mutableCalls = 0;
    const loadMutableFile = vi.fn(async () => {
      mutableCalls += 1;
      return {
        status: 'ready' as const,
        oldText: `old-${mutableCalls}`,
        newText: `new-${mutableCalls}`,
      };
    });
    const loadImmutableFile = vi.fn(async () => ({
      status: 'ready' as const,
      oldText: 'immutable-old',
      newText: 'immutable-new',
    }));

    let latest: ReturnType<typeof usePrDiffController> | null = null;
    function Probe({
      scopeKey,
      baseSha,
      headSha,
      mergeBaseSha,
      loadFileContent,
    }: {
      scopeKey: string;
      baseSha: string;
      headSha: string;
      mergeBaseSha: string | null;
      loadFileContent: typeof loadMutableFile;
    }) {
      latest = usePrDiffController({
        enabled: true,
        requestKey: scopeKey,
        workspaceId: 'ws-diff',
        userId: 'u-diff',
        scopeKey,
        baseRef: 'main',
        baseSha,
        headSha,
        selection: { type: 'all' },
        loadChanges: async () => ({ commits: [], files: [file], mergeBaseSha }),
        loadFileContent,
      });
      return null;
    }

    const container = document.createElement('div');
    document.body.appendChild(container);
    let root = createRoot(container);
    try {
      // Mutable ref ('main' instead of 40-char commit SHA): stale after 30s.
      await act(async () => {
        root.render(
          createElement(
            QueryClientProvider,
            { client: queryClient },
            createElement(Probe, {
              scopeKey: 'mutable-ref',
              baseSha: 'main',
              headSha: fullHeadSha,
              mergeBaseSha: null,
              loadFileContent: loadMutableFile,
            })
          )
        );
      });
      await act(async () => {
        await latest?.loadFile(file);
      });
      expect(loadMutableFile).toHaveBeenCalledTimes(1);
      expect(latest?.contentByPath.get(file.path)).toEqual({
        status: 'ready',
        oldText: 'old-1',
        newText: 'new-1',
      });

      // Immutable 40-char commit SHA pair: stays fresh past 30s.
      await act(async () => {
        root.render(
          createElement(
            QueryClientProvider,
            { client: queryClient },
            createElement(Probe, {
              scopeKey: 'immutable-sha',
              baseSha: fullBaseSha,
              headSha: fullHeadSha,
              mergeBaseSha: fullBaseSha,
              loadFileContent: loadImmutableFile,
            })
          )
        );
      });
      await act(async () => {
        await latest?.loadFile(file);
      });
      expect(loadImmutableFile).toHaveBeenCalledTimes(1);

      // Advance past the 30s mutable stale window (still within 5m gcTime).
      vi.advanceTimersByTime(31_000);

      // Remount mutable ref: stale entry must refetch instead of pinning old content.
      await act(async () => root.unmount());
      root = createRoot(container);
      await act(async () => {
        root.render(
          createElement(
            QueryClientProvider,
            { client: queryClient },
            createElement(Probe, {
              scopeKey: 'mutable-ref',
              baseSha: 'main',
              headSha: fullHeadSha,
              mergeBaseSha: null,
              loadFileContent: loadMutableFile,
            })
          )
        );
      });
      expect(latest?.contentByPath.get(file.path)).toBeUndefined();
      await act(async () => {
        await latest?.loadFile(file);
      });
      expect(loadMutableFile).toHaveBeenCalledTimes(2);
      expect(latest?.contentByPath.get(file.path)).toEqual({
        status: 'ready',
        oldText: 'old-2',
        newText: 'new-2',
      });

      // Remount immutable 40-char SHA pair: still hydrated from cache with 0 redundant fetches.
      await act(async () => root.unmount());
      root = createRoot(container);
      await act(async () => {
        root.render(
          createElement(
            QueryClientProvider,
            { client: queryClient },
            createElement(Probe, {
              scopeKey: 'immutable-sha',
              baseSha: fullBaseSha,
              headSha: fullHeadSha,
              mergeBaseSha: fullBaseSha,
              loadFileContent: loadImmutableFile,
            })
          )
        );
      });
      expect(latest?.contentByPath.get(file.path)).toEqual({
        status: 'ready',
        oldText: 'immutable-old',
        newText: 'immutable-new',
      });
      expect(loadImmutableFile).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it('separates cached file entries by file.status and file.previousPath', async () => {
    const queryClient = createTestQueryClient();
    const baseSha = '1'.repeat(40);
    const headSha = '2'.repeat(40);
    const modifiedFile = makeFile({ status: 'modified', previousPath: null });
    const renamedFromA = makeFile({ status: 'renamed', previousPath: 'src/old-a.ts' });
    const renamedFromB = makeFile({ status: 'renamed', previousPath: 'src/old-b.ts' });

    const loadFileContent = vi.fn(async ({ file }: { file: GitHubPullRequestFile }) => ({
      status: 'ready' as const,
      oldText: `${file.status}:${file.previousPath ?? ''}`,
      newText: 'next',
    }));

    let latest: ReturnType<typeof usePrDiffController> | null = null;
    function Probe({ file }: { file: GitHubPullRequestFile }) {
      latest = usePrDiffController({
        enabled: true,
        requestKey: 'same-scope',
        workspaceId: 'ws-sep',
        userId: 'u-sep',
        scopeKey: 'same-scope',
        baseRef: 'main',
        baseSha,
        headSha,
        selection: { type: 'all' },
        loadChanges: async () => ({ commits: [], files: [file], mergeBaseSha: baseSha }),
        loadFileContent,
      });
      return null;
    }

    const container = document.createElement('div');
    document.body.appendChild(container);
    let root = createRoot(container);
    try {
      for (const [variant, expectedOldText, expectedCalls] of [
        [modifiedFile, 'modified:', 1],
        [renamedFromA, 'renamed:src/old-a.ts', 2],
        [renamedFromB, 'renamed:src/old-b.ts', 3],
      ] as const) {
        await act(async () => {
          root.render(
            createElement(
              QueryClientProvider,
              { client: queryClient },
              createElement(Probe, { file: variant })
            )
          );
        });
        await act(async () => {
          await latest?.refresh();
        });
        expect(latest?.contentByPath.get(variant.path)).toBeUndefined();
        await act(async () => {
          await latest?.loadFile(variant);
        });
        expect(latest?.contentByPath.get(variant.path)).toEqual({
          status: 'ready',
          oldText: expectedOldText,
          newText: 'next',
        });
        expect(loadFileContent).toHaveBeenCalledTimes(expectedCalls);
        await act(async () => root.unmount());
        root = createRoot(container);
      }
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it('does not collide on fileInFlightRef when switching to a cached PR with the same file path', async () => {
    const queryClient = createTestQueryClient();
    const baseSha1 = '1'.repeat(40);
    const headSha1 = '2'.repeat(40);
    const baseSha2 = '3'.repeat(40);
    const headSha2 = '4'.repeat(40);
    const file = makeFile({ path: 'src/app.ts' });

    const pr1FileDeferred = Promise.withResolvers<{
      status: 'ready';
      oldText: string;
      newText: string;
    }>();
    const loadFileContent = vi.fn(
      async ({ headSha }: { file: GitHubPullRequestFile; baseSha: string; headSha: string }) => {
        if (headSha === headSha1) {
          return await pr1FileDeferred.promise;
        }
        return {
          status: 'ready' as const,
          oldText: 'pr2-old',
          newText: 'pr2-new',
        };
      }
    );

    let latest: ReturnType<typeof usePrDiffController> | null = null;
    function Probe({
      scopeKey,
      baseSha,
      headSha,
    }: {
      scopeKey: string;
      baseSha: string;
      headSha: string;
    }) {
      latest = usePrDiffController({
        enabled: true,
        requestKey: scopeKey,
        workspaceId: 'ws-switch',
        userId: 'u-switch',
        scopeKey,
        baseRef: 'main',
        baseSha,
        headSha,
        selection: { type: 'all' },
        loadChanges: async () => ({ commits: [], files: [file], mergeBaseSha: baseSha }),
        loadFileContent,
      });
      return null;
    }

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      // Prime PR #2 changes in QueryClient (leaving its file content uncached).
      await act(async () => {
        root.render(
          createElement(
            QueryClientProvider,
            { client: queryClient },
            createElement(Probe, { scopeKey: 'pr-2', baseSha: baseSha2, headSha: headSha2 })
          )
        );
      });
      expect(latest?.state).toBe('ready');

      // Switch to PR #1 and start loading src/app.ts (leave in flight).
      await act(async () => {
        root.render(
          createElement(
            QueryClientProvider,
            { client: queryClient },
            createElement(Probe, { scopeKey: 'pr-1', baseSha: baseSha1, headSha: headSha1 })
          )
        );
      });
      let pr1Load!: Promise<void>;
      await act(async () => {
        pr1Load = latest!.loadFile(file);
        await Promise.resolve();
      });

      // Switch back to cached PR #2 while PR #1's src/app.ts request is still pending.
      await act(async () => {
        root.render(
          createElement(
            QueryClientProvider,
            { client: queryClient },
            createElement(Probe, { scopeKey: 'pr-2', baseSha: baseSha2, headSha: headSha2 })
          )
        );
      });

      // PR #2 must fetch its own src/app.ts rather than coalescing onto PR #1's in-flight promise.
      await act(async () => {
        await latest!.loadFile(file);
      });
      expect(latest?.contentByPath.get(file.path)).toEqual({
        status: 'ready',
        oldText: 'pr2-old',
        newText: 'pr2-new',
      });

      // Resolving PR #1's stale request afterwards must not overwrite PR #2's diff.
      await act(async () => {
        pr1FileDeferred.resolve({ status: 'ready', oldText: 'pr1-old', newText: 'pr1-new' });
        await pr1Load;
      });
      expect(latest?.contentByPath.get(file.path)).toEqual({
        status: 'ready',
        oldText: 'pr2-old',
        newText: 'pr2-new',
      });
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });
});
