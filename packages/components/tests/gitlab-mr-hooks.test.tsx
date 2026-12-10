// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Provider, createStore } from 'jotai';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  GitHostMrDetailsPayload,
  MachineGitHostControlOperation,
  MachineGitHostControlResult,
  MachineId,
  WorkspaceId,
} from '@lody/shared';

import { currentWorkspaceIdAtom } from '../src/atoms';
import { runtimeAtom, type WorkspaceRuntime } from '../src/atoms/runtime';
import {
  sessionPrMergeStatusesAtom,
  setSessionPrMerging,
} from '../src/atoms/session-pr-merge-status';
import {
  clearGitLabMrDetailsCacheForTest,
  useGitLabMrDetails,
  type UseGitLabMrDetailsResult,
} from '../src/hooks/use-gitlab-mr-details';
import {
  clearGitLabMachineReposCacheForTest,
  invalidateGitLabMachineCache,
  useGitLabRepoBranches,
} from '../src/hooks/use-gitlab-machine-repos';
import { useMachineGitHosts } from '../src/components/settings/machine-git-hosts';
import { useGitLabMrDiff } from '../src/hooks/use-gitlab-mr-diff';
import type { UseGitHubPrDiffResult } from '../src/hooks/use-github-pr-diff';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const activeMounts: Array<{ root: Root; container: HTMLDivElement }> = [];

afterEach(() => {
  while (activeMounts.length > 0) {
    const mount = activeMounts.pop()!;
    act(() => mount.root.unmount());
    mount.container.remove();
  }
  clearGitLabMrDetailsCacheForTest();
  clearGitLabMachineReposCacheForTest();
});

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeMrDetails(overrides?: Partial<GitHostMrDetailsPayload>): GitHostMrDetailsPayload {
  return {
    pullRequest: {
      number: 12,
      nodeId: '1200',
      title: 'Fix MR hook stability',
      body: '',
      state: 'open',
      merged: false,
      draft: false,
      htmlUrl: 'https://git.corp.internal/org/app/-/merge_requests/12',
      baseRef: 'main',
      baseSha: 'base123',
      headRef: 'feat/mr',
      headSha: 'head123',
      user: { login: 'alice', id: 1, avatarUrl: '', htmlUrl: '' },
      createdAt: '2026-12-01T00:00:00Z',
      updatedAt: '2026-12-01T00:00:00Z',
      mergedAt: null,
      closedAt: null,
      additions: 1,
      deletions: 0,
      changedFiles: 1,
      commits: 1,
      mergeable: true,
      mergeableState: 'clean',
    },
    reviewThreads: [],
    reviews: [],
    issueComments: [],
    checkRuns: { status: 'completed', conclusion: 'success', total: 0, runs: [] },
    approvedByViewer: false,
    approvalsCount: 0,
    mergeMethods: ['merge', 'squash', 'rebase'],
    ...overrides,
  };
}

function makeStore(
  workspaceId: WorkspaceId,
  handler: (
    machineId: MachineId,
    op: MachineGitHostControlOperation
  ) => Promise<MachineGitHostControlResult>
) {
  const store = createStore();
  store.set(runtimeAtom, {
    workspaceId,
    requestMachineGitHostControl: handler,
  } as unknown as WorkspaceRuntime);
  store.set(currentWorkspaceIdAtom, workspaceId);
  return store;
}

async function mountHook<P, R>(
  store: ReturnType<typeof createStore>,
  useHook: (props: P) => R,
  initialProps: P
) {
  let latest!: R;
  function Harness({ props }: { props: P }) {
    latest = useHook(props);
    return null;
  }
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  activeMounts.push({ root, container });
  const render = async (props: P) => {
    await act(async () => {
      root.render(createElement(Provider, { store }, createElement(Harness, { props })));
    });
  };
  await render(initialProps);
  return {
    get current() {
      return latest;
    },
    rerender: render,
    unmount: () => {
      act(() => root.unmount());
      container.remove();
    },
  };
}

describe('GitLab MR review hooks behavioral contracts', () => {
  it('useGitLabMrDiff loads once, skips unavailable file retries, and preserves loaded diff across visible toggles', async () => {
    let changesCalls = 0;
    let fileCalls = 0;
    const changesDeferred = createDeferred<MachineGitHostControlResult>();
    const store = makeStore('ws-1' as WorkspaceId, async (_machineId, op) => {
      if (op.action === 'mr-get-changes') {
        changesCalls += 1;
        return await changesDeferred.promise;
      }
      if (op.action === 'mr-get-file-content') {
        fileCalls += 1;
        return {
          type: 'machine/git-host-control',
          ok: true,
          mrFileContent: { status: 'unavailable', reason: 'binary' },
        };
      }
      return { type: 'machine/git-host-control', ok: false, error: 'unexpected' };
    });

    const baseProps = {
      machineId: 'm-1' as MachineId,
      baseUrl: 'https://git.corp.internal',
      repoPath: 'org/app',
      mrNumber: 12,
      baseRef: 'main',
      baseSha: 'base123',
      headSha: 'head123',
      selection: { type: 'all' as const },
      visible: true,
    };
    const hook = await mountHook<typeof baseProps, UseGitHubPrDiffResult>(
      store,
      useGitLabMrDiff,
      baseProps
    );

    await act(async () => {
      changesDeferred.resolve({
        type: 'machine/git-host-control',
        ok: true,
        mrChanges: {
          commits: [],
          files: [
            {
              path: 'image.png',
              previousPath: null,
              status: 'added',
              additions: 0,
              deletions: 0,
              changes: 0,
              sha: null,
              blobUrl: null,
              rawUrl: null,
              patch: null,
            },
          ],
          mergeBaseSha: 'base123',
          headSha: 'head123',
        },
      });
      await changesDeferred.promise;
    });

    expect(changesCalls).toBe(1);
    expect(hook.current.state).toBe('ready');

    const file = hook.current.files[0]!;
    await act(async () => {
      await hook.current.loadFile(file);
      await hook.current.loadFile(file);
    });
    expect(fileCalls).toBe(1);
    expect(hook.current.contentByPath.get('image.png')).toEqual({
      status: 'unavailable',
      reason: 'binary',
    });

    // Toggling visibility false -> true for the same requestKey preserves files and file contents.
    await hook.rerender({ ...baseProps, visible: false });
    await hook.rerender({ ...baseProps, visible: true });
    expect(changesCalls).toBe(1);
    expect(hook.current.state).toBe('ready');
    expect(hook.current.files).toHaveLength(1);
    expect(hook.current.contentByPath.get('image.png')).toEqual({
      status: 'unavailable',
      reason: 'binary',
    });
  });

  it('useGitLabMrDetails handles rebase non-merge, syncs external merge state, and clears in-view merge errors', async () => {
    let failMerge = false;
    const store = makeStore('ws-a' as WorkspaceId, async (_machineId, op) => {
      if (op.action === 'mr-get-details') {
        return { type: 'machine/git-host-control', ok: true, mrDetails: makeMrDetails() };
      }
      if (op.action === 'mr-action' && op.mrAction.kind === 'merge') {
        if (failMerge) {
          return { type: 'machine/git-host-control', ok: false, error: 'Pipeline failed' };
        }
        return {
          type: 'machine/git-host-control',
          ok: true,
          mrAction: { ok: true, merged: false, message: 'Rebase scheduled.' },
        };
      }
      return { type: 'machine/git-host-control', ok: false, error: 'unexpected' };
    });

    const props = {
      sessionId: 'sess-1',
      machineId: 'm-1' as MachineId,
      baseUrl: 'https://git.corp.internal',
      repoPath: 'org/app',
      mrNumber: 12,
      visible: false,
    };
    const hook = await mountHook<typeof props, UseGitLabMrDetailsResult>(
      store,
      useGitLabMrDetails,
      props
    );

    expect(hook.current.state).toBe('ready');

    let rebaseResult = true;
    await act(async () => {
      rebaseResult = (await hook.current.mergePullRequest('rebase')) as boolean;
    });
    expect(rebaseResult).toBe(false);
    expect(store.get(sessionPrMergeStatusesAtom)['sess-1']).toBeUndefined();

    // External merge status (e.g. from Info Bar) reflects in isMerging.
    await act(async () => {
      setSessionPrMerging(store, 'sess-1', { prNumber: 12, repoFullName: 'org/app' });
    });
    expect(hook.current.isMerging).toBe(true);

    // In-view merge error clears 'merging' rather than writing a sticky 'failed' banner.
    failMerge = true;
    await act(async () => {
      await expect(hook.current.mergePullRequest('merge')).rejects.toThrow('Pipeline failed');
    });
    expect(store.get(sessionPrMergeStatusesAtom)['sess-1']).toBeUndefined();
  });

  it('useGitLabMrDetails prevents stale/joined refreshes from clobbering optimistic deleteBranch and isolates workspaces', async () => {
    const initialDeferred = createDeferred<MachineGitHostControlResult>();
    const slowDeferred = createDeferred<MachineGitHostControlResult>();
    let fetchCount = 0;

    const handler = async (
      _machineId: MachineId,
      op: MachineGitHostControlOperation
    ): Promise<MachineGitHostControlResult> => {
      if (op.action === 'mr-get-details') {
        fetchCount += 1;
        if (fetchCount === 1) return await initialDeferred.promise;
        if (fetchCount === 2) return await slowDeferred.promise;
        return {
          type: 'machine/git-host-control',
          ok: true,
          mrDetails: makeMrDetails({
            pullRequest: { ...makeMrDetails().pullRequest, title: 'Fresh Title' },
            branchExists: false,
          }),
        };
      }
      if (op.action === 'mr-action' && op.mrAction.kind === 'delete-branch') {
        return { type: 'machine/git-host-control', ok: true, mrAction: { ok: true } };
      }
      return { type: 'machine/git-host-control', ok: false, error: 'unexpected' };
    };

    const store = makeStore('ws-a' as WorkspaceId, handler);
    const props = {
      sessionId: 'sess-1',
      machineId: 'm-1' as MachineId,
      baseUrl: 'https://git.corp.internal',
      repoPath: 'org/app',
      mrNumber: 12,
      visible: false,
    };
    const hookA = await mountHook<typeof props, UseGitLabMrDetailsResult>(
      store,
      useGitLabMrDetails,
      props
    );
    const hookB = await mountHook<typeof props, UseGitLabMrDetailsResult>(
      store,
      useGitLabMrDetails,
      props
    );

    // Both hooks share the first in-flight request; resolve it cleanly.
    await act(async () => {
      initialDeferred.resolve({
        type: 'machine/git-host-control',
        ok: true,
        mrDetails: makeMrDetails({ branchExists: true }),
      });
      await initialDeferred.promise;
    });
    expect(fetchCount).toBe(1);
    expect(hookA.current.branchExists).toBe(true);
    expect(hookB.current.branchExists).toBe(true);

    // Start a slow refresh, then run deleteBranch (optimistic branchExists: false + newer refresh).
    let slowRefreshPromise!: Promise<unknown>;
    act(() => {
      slowRefreshPromise = hookA.current.refresh();
    });
    await act(async () => {
      await hookA.current.deleteBranch();
    });
    expect(hookA.current.branchExists).toBe(false);
    expect(hookB.current.branchExists).toBe(false);
    expect(hookA.current.data?.pullRequest.title).toBe('Fresh Title');

    // Resolving the older slow refresh must NOT clobber the newer title or branchExists: false.
    await act(async () => {
      slowDeferred.resolve({
        type: 'machine/git-host-control',
        ok: true,
        mrDetails: makeMrDetails({
          pullRequest: { ...makeMrDetails().pullRequest, title: 'Stale Title' },
          branchExists: true,
        }),
      });
      await slowRefreshPromise;
    });
    expect(hookA.current.data?.pullRequest.title).toBe('Fresh Title');
    expect(hookA.current.branchExists).toBe(false);

    // Switching workspace must NOT read workspace A's cache entry.
    await act(async () => {
      store.set(currentWorkspaceIdAtom, 'ws-b' as WorkspaceId);
      store.set(runtimeAtom, {
        workspaceId: 'ws-b',
        requestMachineGitHostControl: async () => ({
          type: 'machine/git-host-control',
          ok: true,
          mrDetails: makeMrDetails({
            pullRequest: { ...makeMrDetails().pullRequest, title: 'Workspace B Title' },
          }),
        }),
      } as unknown as WorkspaceRuntime);
    });
    expect(hookA.current.data?.pullRequest.title).toBe('Workspace B Title');
  });
});

describe('GitLab M3 hooks and settings behavioral contracts', () => {
  it('useGitLabRepoBranches keeps defaultBranch null while loading, deduplicates in-flight RPCs, and refetches on cache invalidation', async () => {
    let calls = 0;
    const firstDeferred = createDeferred<MachineGitHostControlResult>();
    const store = makeStore('ws-1' as WorkspaceId, async (_machineId, op) => {
      if (op.action === 'list-branches') {
        calls += 1;
        if (calls === 1) return await firstDeferred.promise;
        return {
          type: 'machine/git-host-control',
          ok: true,
          branches: { defaultBranch: 'develop', branches: ['develop', 'master'] },
        };
      }
      return { type: 'machine/git-host-control', ok: false, error: 'unexpected' };
    });

    const props = {
      machineId: 'm-1' as MachineId,
      remoteRepo: {
        provider: 'gitlab' as const,
        baseUrl: 'https://git.corp.internal',
        repoPath: 'org/app',
      },
    };
    const hookA = await mountHook(store, useGitLabRepoBranches, props);
    const hookB = await mountHook(store, useGitLabRepoBranches, props);

    // Must not poison branch state with 'main' while loading.
    expect(hookA.current.defaultBranch).toBeNull();
    expect(calls).toBe(1);

    await act(async () => {
      firstDeferred.resolve({
        type: 'machine/git-host-control',
        ok: true,
        branches: { defaultBranch: 'master', branches: ['master', 'feat/x'] },
      });
      await firstDeferred.promise;
    });
    expect(hookA.current.defaultBranch).toBe('master');
    expect(hookB.current.defaultBranch).toBe('master');

    // Invalidating the machine cache causes mounted pickers to refetch fresh branches.
    await act(async () => {
      invalidateGitLabMachineCache('m-1' as MachineId);
    });
    expect(calls).toBe(2);
    expect(hookA.current.defaultBranch).toBe('develop');
  });

  it('useMachineGitHosts clears loading when discover resolves before list', async () => {
    const listDeferred = createDeferred<MachineGitHostControlResult>();
    const discoverDeferred = createDeferred<MachineGitHostControlResult>();
    const store = makeStore('ws-1' as WorkspaceId, async (_machineId, op) => {
      if (op.action === 'list') return await listDeferred.promise;
      if (op.action === 'discover') return await discoverDeferred.promise;
      return { type: 'machine/git-host-control', ok: false, error: 'unexpected' };
    });

    const fakeT = ((_key: string, fallback?: string) => fallback ?? '') as unknown as Parameters<
      typeof useMachineGitHosts
    >[2];
    const hook = await mountHook(
      store,
      (p: { machineId: MachineId; enabled: boolean }) =>
        useMachineGitHosts(p.machineId, p.enabled, fakeT),
      { machineId: 'm-1' as MachineId, enabled: true }
    );

    expect(hook.current.loading).toBe(true);
    expect(hook.current.discovering).toBe(true);

    // Discover finishes first and applies hosts.
    await act(async () => {
      discoverDeferred.resolve({
        type: 'machine/git-host-control',
        ok: true,
        hosts: [
          {
            id: 'gitlab.com',
            kind: 'gitlab',
            baseUrl: 'https://gitlab.com',
            authMode: 'auto',
            source: 'builtin',
            hasToken: false,
            status: 'unconfigured',
          },
        ],
        discovered: [],
      });
      await discoverDeferred.promise;
    });
    expect(hook.current.discovering).toBe(false);
    expect(hook.current.hosts).toHaveLength(1);

    // List finishes later — loading MUST still clear to false.
    await act(async () => {
      listDeferred.resolve({
        type: 'machine/git-host-control',
        ok: true,
        hosts: [],
      });
      await listDeferred.promise;
    });
    expect(hook.current.loading).toBe(false);
    expect(hook.current.hosts).toHaveLength(1);
  });
});
