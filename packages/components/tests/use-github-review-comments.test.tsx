// @vitest-environment jsdom

import { TestOrdinaryWorkspaceProvider } from './test-platform';
import { act, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { installGitHubTokenPort } from '../src/lib/github-token-port';
import { invalidateGitHubTokensForWorkspace } from '../src/lib/github-token';
import {
  useGitHubReviewComments,
  type UseGitHubReviewCommentsResult,
} from '../src/hooks/use-github-review-comments';

const mocks = vi.hoisted(() => ({
  versions: undefined as
    | undefined
    | null
    | { identityPending?: boolean; repositoryId?: number; repoFullName?: string },
  repair: vi.fn(async () => ({ resolved: false })),
  fetchComments: vi.fn(async () => [] as unknown[]),
}));
vi.mock('@lody/platform/react', async (original) => ({
  ...(await original<typeof import('@lody/platform/react')>()),
  useCloudQuery: () => mocks.versions,
  useCloudMutation: () => mocks.repair,
}));
vi.mock('../src/hooks/use-authenticated-convex', () => ({
  useAuthenticatedConvex: () => ({ isAuthenticated: true }),
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (_key: string, fallback: string) => fallback }),
}));
vi.mock('@lody/shared', async (original) => ({
  ...(await original<typeof import('@lody/shared')>()),
  githubFetchPRReviewComments: (...args: unknown[]) => mocks.fetchComments(...args),
}));

let root: Root;
let container: HTMLDivElement;
let result: UseGitHubReviewCommentsResult;
let dispose: () => void;
const writes: string[] = [];
let remoteId = 101;
function Probe() {
  const value = useGitHubReviewComments({
    workspaceId: 'review-identity',
    sessionId: 'session',
    repoFullName: 'org/old',
    prNumber: 7,
  });
  useEffect(() => {
    result = value;
  });
  return null;
}
const render = async () => {
  await act(async () => {
    root.render(
      <TestOrdinaryWorkspaceProvider workspaceId="review-identity">
        <Probe />
      </TestOrdinaryWorkspaceProvider>
    );
  });
};
beforeEach(() => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  root = createRoot(container);
  remoteId = 101;
  writes.length = 0;
  mocks.versions = { repositoryId: 101, repoFullName: 'org/new' };
  mocks.repair.mockClear();
  mocks.fetchComments.mockReset();
  mocks.fetchComments.mockResolvedValue([]);
  invalidateGitHubTokensForWorkspace('review-identity');
  dispose = installGitHubTokenPort({
    getRepoToken: async () => ({
      success: true,
      token: 'synthetic',
      expiresAt: new Date(Date.now() + 3600000).toISOString(),
    }),
    getOperationToken: async () => ({ success: true, token: 'synthetic', tokenSource: 'app' }),
  });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        writes.push(url);
        return { ok: true, json: async () => ({ saved: true }) };
      }
      return { ok: true, status: 200, json: async () => ({ id: remoteId, full_name: 'org/new' }) };
    })
  );
});
afterEach(async () => {
  await act(async () => root.unmount());
  dispose();
  vi.unstubAllGlobals();
});

it('writes using the canonical repository after validating its stable ID', async () => {
  await render();
  const saved = await result.runWithToken('write', async (_token, repo) =>
    (
      await fetch(`https://api.github.com/repos/${repo}/pulls/7/comments`, { method: 'POST' })
    ).json()
  );
  expect(saved).toEqual({ saved: true });
  expect(writes).toEqual(['https://api.github.com/repos/org/new/pulls/7/comments']);
});

it('rejects a reused name before sending any comment write', async () => {
  await render();
  remoteId = 202;
  await expect(
    result.runWithToken('write', async (_token, repo) =>
      fetch(`https://api.github.com/repos/${repo}/pulls/7/comments`, { method: 'POST' })
    )
  ).rejects.toMatchObject({ code: 'repository_identity_changed' });
  expect(writes).toEqual([]);
});

it.each([undefined, null, { identityPending: true }])(
  'blocks reads and writes without resolved session identity (%j)',
  async (versions) => {
    mocks.versions = versions;
    await render();
    await expect(
      result.runWithToken('write', async () => {
        writes.push('unsafe');
      })
    ).rejects.toThrow();
    expect(result.threads).toEqual([]);
    expect(writes).toEqual([]);
  }
);

it('keeps the identity gate closed when safe repair is unavailable', async () => {
  mocks.versions = { identityPending: true };
  mocks.repair.mockRejectedValueOnce(new Error('offline'));
  await render();
  expect(result.status).toBe('error');
  expect(result.error?.message).toContain('repository identity');
  await expect(result.refresh()).resolves.toBeUndefined();
  expect(result.threads).toEqual([]);
});

it('allows anonymous review reads without allowing comment writes', async () => {
  mocks.versions = { identityPending: true };
  vi.stubGlobal(
    'fetch',
    vi.fn(
      async () => new Response(JSON.stringify({ id: 101, private: false, full_name: 'org/old' }))
    )
  );
  await render();
  expect(result.error).toBeNull();
  await expect(
    result.runWithToken('read', async (token, repo) => ({ token, repo }))
  ).resolves.toEqual({ token: '', repo: 'org/old' });
  await expect(
    result.runWithToken('write', async () => {
      writes.push('unsafe');
    })
  ).rejects.toThrow('repository identity');
  expect(writes).toEqual([]);
});

it('hydrates cached review comments synchronously on remount and keeps them visible while refreshing', async () => {
  remoteId = 505;
  mocks.versions = { repositoryId: 505, repoFullName: 'org/new' };
  const initialThread = {
    id: 1,
    path: 'src/a.ts',
    line: 10,
    side: 'RIGHT' as const,
    comments: [],
  };
  const updatedThread = {
    id: 2,
    path: 'src/b.ts',
    line: 20,
    side: 'RIGHT' as const,
    comments: [],
  };
  mocks.fetchComments.mockResolvedValueOnce([initialThread]);
  await render();
  for (let i = 0; i < 10 && result.status !== 'success'; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
  expect(result.status).toBe('success');
  expect(result.threads).toEqual([initialThread]);

  // Remounting reads the memory cache synchronously on Frame 0.
  await act(async () => root.unmount());
  root = createRoot(container);
  let firstFrame: { status: string; count: number } | null = null;
  function Frame0Probe() {
    const value = useGitHubReviewComments({
      workspaceId: 'review-identity',
      sessionId: 'session',
      repoFullName: 'org/old',
      prNumber: 7,
    });
    if (!firstFrame) firstFrame = { status: value.status, count: value.threads.length };
    useEffect(() => {
      result = value;
    });
    return null;
  }
  await act(async () => {
    root.render(
      <TestOrdinaryWorkspaceProvider workspaceId="review-identity">
        <Frame0Probe />
      </TestOrdinaryWorkspaceProvider>
    );
  });
  expect(firstFrame).toEqual({ status: 'success', count: 1 });

  // Refreshing keeps existing threads visible instead of clearing to loading.
  let resolveRefresh!: (threads: unknown[]) => void;
  mocks.fetchComments.mockReturnValueOnce(
    new Promise((resolve) => {
      resolveRefresh = resolve;
    })
  );
  let refreshPromise!: Promise<void>;
  await act(async () => {
    refreshPromise = result.refresh();
  });
  expect(result.status).toBe('success');
  expect(result.threads).toEqual([initialThread]);

  await act(async () => {
    resolveRefresh([updatedThread]);
    await refreshPromise;
  });
  expect(result.threads).toEqual([updatedThread]);
});

it('re-enters loading and stays in error when retrying an uncached fetch that fails twice', async () => {
  remoteId = 606;
  mocks.versions = { repositoryId: 606, repoFullName: 'org/new' };
  mocks.fetchComments.mockRejectedValueOnce(new Error('first failure'));

  await render();
  for (let i = 0; i < 10 && result.status !== 'error'; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
  expect(result.status).toBe('error');
  expect(result.error?.message).toBe('first failure');
  expect(result.threads).toEqual([]);

  let rejectSecond!: (error: Error) => void;
  mocks.fetchComments.mockReturnValueOnce(
    new Promise((_resolve, reject) => {
      rejectSecond = reject;
    })
  );

  let retryPromise!: Promise<void>;
  await act(async () => {
    retryPromise = result.refresh();
  });
  expect(result.status).toBe('loading');
  expect(result.error).toBeNull();

  await act(async () => {
    rejectSecond(new Error('second failure'));
    await retryPromise;
  });
  expect(result.status).toBe('error');
  expect(result.error?.message).toBe('second failure');
  expect(result.threads).toEqual([]);
});

it('does not leak PR A error onto PR B on the render frame of a PR switch', async () => {
  remoteId = 707;
  mocks.versions = { repositoryId: 707, repoFullName: 'org/new' };
  mocks.fetchComments.mockRejectedValueOnce(new Error('pr-a-boom'));

  let activePrNumber = 1;
  const observedForPr2: Array<{ status: string; error: Error | null }> = [];
  function SwitchProbe() {
    const value = useGitHubReviewComments({
      workspaceId: 'review-identity',
      sessionId: 'session',
      repoFullName: 'org/old',
      prNumber: activePrNumber,
    });
    if (activePrNumber === 2) {
      observedForPr2.push({ status: value.status, error: value.error });
    }
    useEffect(() => {
      result = value;
    });
    return null;
  }

  await act(async () => {
    root.render(
      <TestOrdinaryWorkspaceProvider workspaceId="review-identity">
        <SwitchProbe />
      </TestOrdinaryWorkspaceProvider>
    );
  });
  for (let i = 0; i < 10 && result.status !== 'error'; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
  expect(result.error?.message).toBe('pr-a-boom');

  const pr2Deferred = Promise.withResolvers<unknown[]>();
  mocks.fetchComments.mockReturnValueOnce(pr2Deferred.promise);
  activePrNumber = 2;
  await act(async () => {
    root.render(
      <TestOrdinaryWorkspaceProvider workspaceId="review-identity">
        <SwitchProbe />
      </TestOrdinaryWorkspaceProvider>
    );
  });
  expect(observedForPr2.length).toBeGreaterThan(0);
  expect(observedForPr2.every((entry) => entry.error === null)).toBe(true);

  await act(async () => {
    pr2Deferred.resolve([]);
    await pr2Deferred.promise;
  });
  expect(result.status).toBe('success');
  expect(result.error).toBeNull();
});
