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
import { sessionPrMergeStatusesAtom } from '../src/atoms/session-pr-merge-status';
import {
  clearGitLabMrDetailsCacheForTest,
  useGitLabMrDetails,
  type UseGitLabMrDetailsResult,
} from '../src/hooks/use-gitlab-mr-details';
import { useGitLabMrDiff } from '../src/hooks/use-gitlab-mr-diff';
import type { UseGitHubPrDiffResult } from '../src/hooks/use-github-pr-diff';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  clearGitLabMrDetailsCacheForTest();
});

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

function makeFakeRuntime(
  workspaceId: WorkspaceId,
  handler: (
    machineId: MachineId,
    op: MachineGitHostControlOperation
  ) => Promise<MachineGitHostControlResult>
): WorkspaceRuntime {
  return {
    workspaceId,
    requestMachineGitHostControl: handler,
  } as unknown as WorkspaceRuntime;
}

describe('GitLab MR review hooks behavioral contracts', () => {
  it('useGitLabMrDiff fires mr-get-changes once on mount and skips unavailable files on retry', async () => {
    let changesCalls = 0;
    let fileCalls = 0;
    const runtime = makeFakeRuntime('ws-1' as WorkspaceId, async (_machineId, op) => {
      if (op.action === 'mr-get-changes') {
        changesCalls += 1;
        return {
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
        };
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

    const store = createStore();
    store.set(runtimeAtom, runtime);
    store.set(currentWorkspaceIdAtom, 'ws-1' as WorkspaceId);

    let latest: UseGitHubPrDiffResult | null = null;
    function Harness() {
      latest = useGitLabMrDiff({
        machineId: 'm-1' as MachineId,
        baseUrl: 'https://git.corp.internal',
        repoPath: 'org/app',
        mrNumber: 12,
        baseRef: 'main',
        baseSha: 'base123',
        headSha: 'head123',
        selection: { type: 'all' },
      });
      return null;
    }

    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(createElement(Provider, { store }, createElement(Harness)));
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(changesCalls).toBe(1);
    expect(latest!.state).toBe('ready');

    const file = latest!.files[0]!;
    await act(async () => {
      await latest!.loadFile(file);
    });
    expect(fileCalls).toBe(1);
    expect(latest!.contentByPath.get('image.png')).toEqual({
      status: 'unavailable',
      reason: 'binary',
    });

    await act(async () => {
      await latest!.loadFile(file);
    });
    expect(fileCalls).toBe(1);
  });

  it('useGitLabMrDetails does not mark rebase as merged, updates branchExists on deleteBranch, prevents out-of-order clobber, and isolates workspaces', async () => {
    let slowDetailsResolver: ((res: MachineGitHostControlResult) => void) | null = null;
    let detailsMode: 'open' | 'slow-stale' | 'merged-fresh' = 'open';

    const handler = async (
      _machineId: MachineId,
      op: MachineGitHostControlOperation
    ): Promise<MachineGitHostControlResult> => {
      if (op.action === 'mr-get-details') {
        if (detailsMode === 'slow-stale') {
          return await new Promise<MachineGitHostControlResult>((resolve) => {
            slowDetailsResolver = resolve;
          });
        }
        if (detailsMode === 'merged-fresh') {
          return {
            type: 'machine/git-host-control',
            ok: true,
            mrDetails: makeMrDetails({
              pullRequest: {
                ...makeMrDetails().pullRequest,
                title: 'Fresh Merged Title',
                state: 'closed',
                merged: true,
              },
              branchExists: true,
            }),
          };
        }
        return {
          type: 'machine/git-host-control',
          ok: true,
          mrDetails: makeMrDetails(),
        };
      }
      if (op.action === 'mr-action') {
        if (op.mrAction.kind === 'merge' && op.mrAction.method === 'rebase') {
          return {
            type: 'machine/git-host-control',
            ok: true,
            mrAction: { ok: true, merged: false, message: 'Rebase scheduled on GitLab.' },
          };
        }
        if (op.mrAction.kind === 'delete-branch') {
          return {
            type: 'machine/git-host-control',
            ok: true,
            mrAction: { ok: true },
          };
        }
      }
      return { type: 'machine/git-host-control', ok: false, error: 'unexpected' };
    };
    const runtime = makeFakeRuntime('ws-a' as WorkspaceId, handler);

    const store = createStore();
    store.set(runtimeAtom, runtime);
    store.set(currentWorkspaceIdAtom, 'ws-a' as WorkspaceId);

    let latest: UseGitLabMrDetailsResult | null = null;
    function Harness() {
      latest = useGitLabMrDetails({
        sessionId: 'sess-1',
        machineId: 'm-1' as MachineId,
        baseUrl: 'https://git.corp.internal',
        repoPath: 'org/app',
        mrNumber: 12,
        visible: false,
      });
      return null;
    }

    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(createElement(Provider, { store }, createElement(Harness)));
    });
    expect(latest!.state).toBe('ready');

    let rebaseResult = true;
    await act(async () => {
      rebaseResult = await latest!.mergePullRequest('rebase');
    });
    expect(rebaseResult).toBe(false);
    expect(store.get(sessionPrMergeStatusesAtom)['sess-1']).toBeUndefined();

    // Start a slow refresh, then finish a newer forced refresh first; resolving the slow one must not clobber.
    detailsMode = 'slow-stale';
    let slowPromise!: Promise<unknown>;
    act(() => {
      slowPromise = latest!.refresh();
    });
    detailsMode = 'merged-fresh';
    await act(async () => {
      await latest!.refresh();
    });
    expect(latest!.data?.pullRequest.title).toBe('Fresh Merged Title');
    expect(latest!.branchExists).toBe(true);

    await act(async () => {
      slowDetailsResolver?.({
        type: 'machine/git-host-control',
        ok: true,
        mrDetails: makeMrDetails({
          pullRequest: { ...makeMrDetails().pullRequest, title: 'Stale Poll Title' },
        }),
      });
      await slowPromise;
    });
    expect(latest!.data?.pullRequest.title).toBe('Fresh Merged Title');

    // Deleting the branch optimistically flips branchExists -> false.
    detailsMode = 'slow-stale';
    let deletePromise!: Promise<void>;
    act(() => {
      deletePromise = latest!.deleteBranch();
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(latest!.branchExists).toBe(false);
    await act(async () => {
      slowDetailsResolver?.({
        type: 'machine/git-host-control',
        ok: true,
        mrDetails: makeMrDetails({
          pullRequest: { ...makeMrDetails().pullRequest, state: 'closed', merged: true },
          branchExists: false,
        }),
      });
      await deletePromise;
    });

    // Switching workspaces must not serve ws-a's cached MR payload to ws-b.
    detailsMode = 'open';
    await act(async () => {
      store.set(runtimeAtom, makeFakeRuntime('ws-b' as WorkspaceId, handler));
      store.set(currentWorkspaceIdAtom, 'ws-b' as WorkspaceId);
    });
    expect(latest!.data?.pullRequest.title).toBe('Fix MR hook stability');
  });
});
