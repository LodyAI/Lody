// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { atom, Provider, createStore, type Store } from 'jotai';
import { Toast } from '@lody/ui';
import { toastManager } from '@/lib/toast';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GitHubCheckRunsSummary, GitHubPullRequestDetails, WorkspaceId } from '@lody/shared';

const mocks = vi.hoisted(() => {
  class ReadyForReviewStillDraftError extends Error {
    constructor() {
      super('GitHub is still reporting this pull request as a draft.');
      this.name = 'ReadyForReviewStillDraftError';
    }
  }

  return {
    markReadyForReview: vi.fn(),
    mergePullRequest: vi.fn(),
    openSettings: vi.fn(),
    refresh: vi.fn(),
    useGitHubPrDetails: vi.fn(),
    useGitHubPrDiff: vi.fn(),
    ReadyForReviewStillDraftError,
  };
});

vi.mock('@/lib/posthog-context', () => ({
  usePostHog: () => null,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}));

vi.mock('@/lib/github-token', () => ({
  isGitHubOperationTokenConnectionLostError: (error: unknown) =>
    error instanceof Error && error.message === 'Connection lost while action was in flight',
  isGitHubUnauthorizedTokenError: (error: unknown) =>
    Boolean(
      error &&
      typeof error === 'object' &&
      'code' in error &&
      (error as { code?: unknown }).code === 'unauthorized'
    ),
}));

vi.mock('../src/lib/github-token', () => ({
  isGitHubOperationTokenConnectionLostError: (error: unknown) =>
    error instanceof Error && error.message === 'Connection lost while action was in flight',
  isGitHubUnauthorizedTokenError: (error: unknown) =>
    Boolean(
      error &&
      typeof error === 'object' &&
      'code' in error &&
      (error as { code?: unknown }).code === 'unauthorized'
    ),
}));

vi.mock('@/hooks/use-github-pr-details', () => ({
  ReadyForReviewStillDraftError: mocks.ReadyForReviewStillDraftError,
  useGitHubPrDetails: mocks.useGitHubPrDetails,
}));

vi.mock('../src/hooks/use-github-pr-details', () => ({
  ReadyForReviewStillDraftError: mocks.ReadyForReviewStillDraftError,
  useGitHubPrDetails: mocks.useGitHubPrDetails,
}));

vi.mock('@/hooks/use-github-pr-diff', () => ({
  useGitHubPrDiff: mocks.useGitHubPrDiff,
}));

vi.mock('@/hooks/use-machine-github-pr-fallback', () => ({
  useMachineGitHubPrFallbackMachineId: () => null,
}));

vi.mock('../src/hooks/use-machine-github-pr-fallback', () => ({
  useMachineGitHubPrFallbackMachineId: () => null,
}));

vi.mock('@/hooks/use-open-settings', () => ({
  useOpenSettings: () => ({ openSettings: mocks.openSettings }),
}));

vi.mock('../src/hooks/use-open-settings', () => ({
  useOpenSettings: () => ({ openSettings: mocks.openSettings }),
}));

vi.mock('@/hooks/use-github-workspace', () => ({
  useGithubWorkspaceStatus: () => 'allowed',
}));

vi.mock('../src/hooks/use-github-workspace', () => ({
  useGithubWorkspaceStatus: () => 'allowed',
}));

vi.mock('@lody/platform/react', () => ({
  usePlatformCapability: (capability: string) => capability === 'githubIntegration',
}));

import { currentWorkspaceIdAtom, currentWorkspaceSlugAtom } from '../src/atoms/workspace-context';
import { PrTabContainer } from '../src/components/sessions/pr-tab-container';
import { resolveConflictsActionAtomFamily } from '../src/components/sessions/session-pr-agent-action';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const pullRequest: GitHubPullRequestDetails = {
  number: 42,
  nodeId: 'PR_kwDO_test',
  title: 'Fix ready for review',
  body: '',
  state: 'open',
  merged: false,
  draft: true,
  htmlUrl: 'https://github.com/loro-dev/lody/pull/42',
  baseRef: 'main',
  headRef: 'fix/ready-for-review',
  headSha: 'abc123',
  user: null,
  createdAt: '2026-05-04T00:00:00.000Z',
  updatedAt: '2026-05-04T00:05:00.000Z',
  mergedAt: null,
  closedAt: null,
  additions: 1,
  deletions: 0,
  changedFiles: 1,
  commits: 1,
  mergeable: null,
  mergeableState: 'draft',
};

const checkRuns: GitHubCheckRunsSummary = {
  status: 'none',
  conclusion: null,
  total: 0,
  runs: [],
};

const mergeablePullRequest: GitHubPullRequestDetails = {
  ...pullRequest,
  draft: false,
  mergeable: true,
  mergeableState: 'clean',
};

const conflictedPullRequest: GitHubPullRequestDetails = {
  ...mergeablePullRequest,
  mergeable: false,
  mergeableState: 'dirty',
};

const dispatchedSessionAtom = atom<string | null>(null);

function createAuthError(): Error {
  return new Error('Not authenticated. Please sign in.');
}

function createPrDetailsResult(pr: GitHubPullRequestDetails = pullRequest) {
  return {
    canWrite: true,
    state: 'ready' as const,
    data: {
      pullRequest: pr,
      reviewThreads: [],
      reviews: [],
      issueComments: [],
      checkRuns,
    },
    error: null,

    checksPermissionError: false,
    isRevalidating: false,
    refresh: mocks.refresh,
    refreshCheckRuns: vi.fn().mockResolvedValue(null),
    postComment: vi.fn(),
    isPostingComment: false,
    mergePullRequest: mocks.mergePullRequest,
    isMerging: false,
    setPullRequestState: vi.fn(),
    isUpdatingState: false,
    markReadyForReview: mocks.markReadyForReview,
    isMarkingReady: false,
    deleteBranch: vi.fn(),
    isDeletingBranch: false,
    branchExists: null,
  };
}

async function flushPromises(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('PrTabContainer ready-for-review auth recovery', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;
  let store: Store;

  beforeEach(() => {
    mocks.markReadyForReview.mockReset();
    mocks.mergePullRequest.mockReset();
    mocks.refresh.mockReset();
    mocks.useGitHubPrDetails.mockReset();
    mocks.useGitHubPrDiff.mockReset();

    store = createStore();
    store.set(currentWorkspaceIdAtom, 'workspace-1' as WorkspaceId);
    mocks.refresh.mockResolvedValue(null);
    mocks.useGitHubPrDetails.mockReturnValue(createPrDetailsResult());
    mocks.useGitHubPrDiff.mockReturnValue({
      state: 'idle',
      commits: [],
      files: [],
      range: null,
      mergeBaseSha: null,
      error: null,
      contentByPath: new Map(),
      refresh: vi.fn().mockResolvedValue(undefined),
      loadFile: vi.fn().mockResolvedValue(undefined),
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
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
    vi.clearAllMocks();
  });

  async function renderContainer(): Promise<void> {
    await act(async () => {
      root?.render(
        <Provider store={store}>
          <PrTabContainer repoFullName="loro-dev/lody" prNumber={42} actionSessionId={null} />
          <Toast.Provider manager={toastManager} />
        </Provider>
      );
    });
  }

  function getReadyButton(): HTMLButtonElement {
    const button = Array.from(container?.querySelectorAll<HTMLButtonElement>('button') ?? []).find(
      (node) => node.textContent?.includes('Ready for review')
    );
    if (!button) {
      throw new Error('Expected ready-for-review button');
    }
    return button;
  }

  function getMergeButton(): HTMLButtonElement {
    const button = Array.from(container?.querySelectorAll<HTMLButtonElement>('button') ?? []).find(
      (node) => node.textContent?.includes('Merge')
    );
    if (!button) {
      throw new Error('Expected merge button');
    }
    return button;
  }

  function getResolveConflictsButton(): HTMLButtonElement {
    const button = Array.from(container?.querySelectorAll<HTMLButtonElement>('button') ?? []).find(
      (node) => node.textContent?.includes('Resolve conflicts')
    );
    if (!button) {
      throw new Error('Expected resolve-conflicts button');
    }
    return button;
  }

  it('shows the queue confirmation without switching the PR to merged', async () => {
    mocks.useGitHubPrDetails.mockReturnValue(createPrDetailsResult(mergeablePullRequest));
    mocks.mergePullRequest.mockResolvedValue('enqueued');
    await renderContainer();
    await act(async () => getMergeButton().click());
    expect(document.body.textContent).toContain('Added to the merge queue');
    expect(getMergeButton().disabled).toBe(false);
  });

  it('shows public PR details without mutation controls or a comment composer', async () => {
    mocks.useGitHubPrDetails.mockReturnValue({
      ...createPrDetailsResult(mergeablePullRequest),
      canWrite: false,
    });
    await renderContainer();
    expect(container?.textContent).toContain(mergeablePullRequest.title);
    expect(
      Array.from(container?.querySelectorAll('button') ?? []).some(
        (button) =>
          /Merge|Close pull request|Ready for review|Delete branch/.test(
            button.textContent ?? ''
          ) && !button.disabled
      )
    ).toBe(false);
    expect(container?.querySelector('textarea')).toBeNull();
  });

  it('dispatches conflict resolution to the selected child while retaining the PR owner for queries', async () => {
    store.set(resolveConflictsActionAtomFamily('root-session'), {
      available: true,
      pending: false,
      run: () => store.set(dispatchedSessionAtom, 'root-session'),
    });
    store.set(resolveConflictsActionAtomFamily('child-session'), {
      available: true,
      pending: false,
      run: () => store.set(dispatchedSessionAtom, 'child-session'),
    });
    mocks.useGitHubPrDetails.mockReturnValue(createPrDetailsResult(conflictedPullRequest));

    await act(async () => {
      root?.render(
        <Provider store={store}>
          <PrTabContainer
            repoFullName="loro-dev/lody"
            prNumber={42}
            sessionId="root-session"
            actionSessionId="child-session"
          />
        </Provider>
      );
    });

    expect(mocks.useGitHubPrDetails.mock.calls.at(-1)?.[0].sessionId).toBe('root-session');
    await act(async () => getResolveConflictsButton().click());
    expect(store.get(dispatchedSessionAtom)).toBe('child-session');
  });

  it('does not expose or dispatch the root action without an execution target', async () => {
    store.set(resolveConflictsActionAtomFamily('root-session'), {
      available: true,
      pending: false,
      run: () => store.set(dispatchedSessionAtom, 'root-session'),
    });
    mocks.useGitHubPrDetails.mockReturnValue(createPrDetailsResult(conflictedPullRequest));

    await act(async () => {
      root?.render(
        <Provider store={store}>
          <PrTabContainer
            repoFullName="loro-dev/lody"
            prNumber={42}
            sessionId="root-session"
            actionSessionId={null}
          />
        </Provider>
      );
    });

    expect(
      Array.from(container?.querySelectorAll('button') ?? []).some((button) =>
        button.textContent?.includes('Resolve conflicts')
      )
    ).toBe(false);
    expect(store.get(dispatchedSessionAtom)).toBeNull();
  });

  it('wires GitHub settings and link settings actions on load error', async () => {
    mocks.openSettings.mockClear();
    store.set(currentWorkspaceSlugAtom, 'acme');
    mocks.useGitHubPrDetails.mockReturnValue({
      ...createPrDetailsResult(pullRequest),
      state: 'error',
      data: null,
      error: new Error('Repository "recall-org/Recall" is not linked to your workspace.'),
      canWrite: false,
    });

    await act(async () => {
      root?.render(
        <Provider store={store}>
          <PrTabContainer
            repoFullName="recall-org/Recall"
            prNumber={661}
            sessionId={null}
            actionSessionId={null}
          />
        </Provider>
      );
    });

    const buttons = Array.from(container?.querySelectorAll('button') ?? []);
    const githubSettingsButton = buttons.find((button) =>
      button.textContent?.includes('GitHub settings')
    );
    const linkSettingsButton = buttons.find((button) =>
      button.textContent?.includes('Link settings')
    );
    expect(githubSettingsButton).toBeDefined();
    expect(linkSettingsButton).toBeDefined();

    await act(async () => githubSettingsButton?.click());
    expect(mocks.openSettings).toHaveBeenCalledWith('github');

    await act(async () => linkSettingsButton?.click());
    expect(mocks.openSettings).toHaveBeenCalledWith('preferences');
  });

  it('settles offline GitLab MR views to an actionable error instead of hanging on loading, and invokes onAfterPreferExternalBrowser', async () => {
    const onAfterPreferExternalBrowser = vi.fn();
    const openSpy = vi.spyOn(window, 'open').mockReturnValue(null);
    store.set(currentWorkspaceSlugAtom, 'acme');

    try {
      await act(async () => {
        root?.render(
          <Provider store={store}>
            <PrTabContainer
              provider="gitlab"
              baseUrl="https://gitlab.example.com"
              machineId={null}
              repoFullName="acme/platform"
              prNumber={19}
              sessionId={null}
              actionSessionId={null}
              onAfterPreferExternalBrowser={onAfterPreferExternalBrowser}
            />
          </Provider>
        );
      });

      const unavailable = container?.querySelector('[data-pr-unavailable]');
      expect(unavailable).not.toBeNull();
      expect(unavailable?.textContent).toContain('No online machine with GitLab integration');

      const preferBrowserButton = Array.from(container?.querySelectorAll('button') ?? []).find(
        (button) => button.textContent?.includes('Always open in browser')
      );
      expect(preferBrowserButton).toBeDefined();
      await act(async () => preferBrowserButton?.click());
      expect(onAfterPreferExternalBrowser).toHaveBeenCalledTimes(1);
    } finally {
      openSpy.mockRestore();
    }
  });
});
