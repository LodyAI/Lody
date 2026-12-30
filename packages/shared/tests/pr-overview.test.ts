import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  GIT_HOST_CONTROL_BASE_PROTOCOL_VERSION,
  GIT_HOST_CONTROL_LIST_PROTOCOL_VERSION,
  GIT_HOST_CONTROL_MR_PROTOCOL_VERSION,
  GIT_HOST_CONTROL_PROTOCOL_VERSION,
  GitHubAuthError,
  GitHubPermissionError,
  MachineGitHostControlOperationSchema,
  MachineGitHostControlResultSchema,
  buildPrOverviewRepoOptions,
  buildSessionPullRequestIndex,
  filterPrOverviewItems,
  githubFetchPullRequestsByNumber,
  githubFetchRepoPullRequests,
  groupAndSortPrOverviewItems,
  groupPrOverviewItemsByRecency,
  machineSupportsGitHostControl,
  mergeRemotePullRequests,
  pullRequestLifecycleField,
  remoteRepoKey,
  requiredGitHostControlVersion,
  type MachineId,
  type RemotePullRequestSummary,
  type SessionId,
  type SessionMeta,
} from '../src';

const NOW_MS = Date.parse('2026-12-23T12:00:00Z');

function makeSession(
  overrides: Omit<Partial<SessionMeta>, 'id' | 'parentSessionId'> & {
    id: string;
    parentSessionId?: string;
  }
): SessionMeta {
  const { id, parentSessionId, ...rest } = overrides;
  return {
    title: rest.title ?? `Session ${id}`,
    userId: rest.userId ?? 'user-1',
    machineId: rest.machineId ?? ('machine-1' as MachineId),
    cliType: rest.cliType ?? 'builtin',
    agentType: rest.agentType ?? 'claude',
    createdAt: rest.createdAt ?? new Date(NOW_MS - 3_600_000).toISOString(),
    lastMessageAt: rest.lastMessageAt ?? NOW_MS - 1_800_000,
    ...rest,
    ...(parentSessionId ? { parentSessionId: parentSessionId as SessionId } : {}),
    id: id as SessionId,
  };
}

describe('buildSessionPullRequestIndex', () => {
  it('inverts 1-to-N and N-to-1 sessions, normalizes child tabs, and drops unlinked PRs', () => {
    const pr42Url = 'https://github.com/LodyAI/Lody/pull/42';
    const pr43Url = 'https://github.com/LodyAI/Lody/pull/43';
    const unlinkedUrl = 'https://github.com/LodyAI/Lody/pull/99';

    const sessions: SessionMeta[] = [
      makeSession({
        id: 'sess-owner',
        title: 'Implement PR overview',
        branchName: 'feat/pr-overview',
        settledAt: NOW_MS - 600_000,
        lastMessageAt: NOW_MS - 900_000,
        pullRequests: [
          { url: pr42Url, status: 'open' },
          { url: unlinkedUrl, status: 'open' },
        ],
        pullRequestState: {
          [pr42Url]: { s: 'f', m: 'd', t: Math.floor((NOW_MS - 120_000) / 1000) },
        },
        [`prLink:${unlinkedUrl.toLowerCase()}`]: { k: 'u', o: 'u', t: NOW_MS - 10_000 },
      }),
      // Child tab referencing a second PR under the same owner session
      makeSession({
        id: 'sess-owner-tab2',
        parentSessionId: 'sess-owner',
        title: 'Tab 2',
        lastMessageAt: NOW_MS - 300_000,
        pullRequests: [
          { url: pr42Url, status: 'open' },
          { url: pr43Url, status: 'draft' },
        ],
      }),
      // Second owner session referencing the same PR #42, currently settled
      makeSession({
        id: 'sess-followup',
        title: 'Fix CI flakiness on #42',
        settledAt: NOW_MS - 200_000,
        lastMessageAt: NOW_MS - 400_000,
        pullRequests: [{ url: pr42Url, status: 'open' }],
      }),
    ];

    const items = buildSessionPullRequestIndex({ sessions, nowMs: NOW_MS });

    expect(items.map((item) => item.number).sort((a, b) => a - b)).toEqual([42, 43]);

    const pr42 = items.find((item) => item.number === 42)!;
    expect(pr42.source).toBe('session_only');
    expect(pr42.remoteTitle).toBeNull();
    expect(pr42.ci).toBe('f');
    expect(pr42.merge).toBe('d');
    expect(pr42.settledButUnmerged).toBe(true);
    expect(pr42.needsAttention).toBe(true);
    expect(pr42.attentionRank).toBe(0);
    // Child tab normalized onto sess-owner, so only 2 unique owner sessions appear
    expect(pr42.linkedSessions.map((s) => s.sessionId).sort()).toEqual([
      'sess-followup',
      'sess-owner',
    ]);

    const pr43 = items.find((item) => item.number === 43)!;
    expect(pr43.displayStatus).toBe('draft');
    expect(pr43.settledButUnmerged).toBe(true);
    expect(pr43.linkedSessions).toHaveLength(1);
    expect(pr43.linkedSessions[0]!.sessionId).toBe('sess-owner');
  });

  it('tracks settledButUnmerged, allLinkedArchived, and mergedWithActiveSessions accurately', () => {
    const openArchivedUrl = 'https://github.com/acme/web/pull/10';
    const openActiveUrl = 'https://github.com/acme/web/pull/11';
    const mergedActiveUrl = 'https://github.com/acme/web/pull/12';

    const sessions: SessionMeta[] = [
      makeSession({
        id: 'archived-sess',
        isArchived: true,
        pullRequests: [{ url: openArchivedUrl, status: 'open' }],
      }),
      makeSession({
        id: 'settled-sess',
        settledAt: NOW_MS - 10_000,
        lastMessageAt: NOW_MS - 20_000,
        pullRequests: [{ url: openActiveUrl, status: 'open' }],
      }),
      makeSession({
        id: 'running-sess',
        status: { type: 'running' },
        lastRunningSeen: NOW_MS - 5_000,
        pullRequests: [{ url: openActiveUrl, status: 'open' }],
      }),
      makeSession({
        id: 'focus-merged-sess',
        lastMessageAt: NOW_MS - 10_000,
        pullRequests: [{ url: mergedActiveUrl, status: 'merged' }],
      }),
    ];

    const items = buildSessionPullRequestIndex({
      sessions,
      nowMs: NOW_MS,
      liveSessionStatuses: new Map([['running-sess', { type: 'running' }]]),
    });

    const pr10 = items.find((i) => i.number === 10)!;
    expect(pr10.allLinkedArchived).toBe(true);
    expect(pr10.settledButUnmerged).toBe(true);
    expect(pr10.needsAttention).toBe(true);
    expect(pr10.attentionRank).toBe(1);

    // PR #11 has one settled session and one actively running session -> NOT settledButUnmerged
    const pr11 = items.find((i) => i.number === 11)!;
    expect(pr11.settledButUnmerged).toBe(false);
    expect(pr11.primarySession?.sessionId).toBe('running-sess');
    expect(pr11.primarySession?.state).toBe('working');

    const pr12 = items.find((i) => i.number === 12)!;
    expect(pr12.displayStatus).toBe('merged');
    expect(pr12.mergedWithActiveSessions).toBe(true);
    expect(pr12.settledButUnmerged).toBe(false);
    expect(pr12.attentionRank).toBe(6);
  });

  it('supports GitLab self-hosted subpath merge request URLs, including child tabs inheriting owner project', () => {
    const mrUrl = 'https://git.corp.example/platform/group/subgroup/api/-/merge_requests/77';
    const childMrUrl = 'https://git.corp.example/platform/group/subgroup/api/-/merge_requests/78';
    const items = buildSessionPullRequestIndex({
      sessions: [
        makeSession({
          id: 'gl-sess',
          title: 'Fix auth middleware',
          project: {
            kind: 'gitlab',
            branch: 'fix/auth',
            remoteRepo: {
              provider: 'gitlab',
              baseUrl: 'https://git.corp.example/platform',
              repoPath: 'group/subgroup/api',
            },
          },
          pullRequests: [{ url: mrUrl, status: 'open' }],
        }),
        makeSession({
          id: 'gl-child-tab',
          parentSessionId: 'gl-sess',
          title: 'Follow-up tab',
          pullRequests: [{ url: childMrUrl, status: 'open' }],
        }),
      ],
      nowMs: NOW_MS,
    });

    expect(items).toHaveLength(2);
    for (const item of items) {
      expect(item.provider).toBe('gitlab');
      expect(item.repoFullName).toBe('group/subgroup/api');
      expect(item.baseUrl).toBe('https://git.corp.example/platform');
    }
    expect(items.map((i) => i.number).sort((a, b) => a - b)).toEqual([77, 78]);
  });
});

describe('mergeRemotePullRequests', () => {
  it('performs full outer join and respects provider freshness timestamps', () => {
    const pr1Url = 'https://github.com/LodyAI/Lody/pull/1';
    const pr2Url = 'https://github.com/LodyAI/Lody/pull/2';
    const pr3Url = 'https://github.com/LodyAI/Lody/pull/3';

    const pr2LifecycleKey = pullRequestLifecycleField(pr2Url, 'machine')!;
    const lodyRepoKey = remoteRepoKey({
      provider: 'github',
      baseUrl: 'https://github.com',
      repoPath: 'LodyAI/Lody',
    });

    const sessionItems = buildSessionPullRequestIndex({
      sessions: [
        makeSession({
          id: 's1',
          title: 'Session title for PR 1',
          settledAt: NOW_MS - 500_000,
          lastMessageAt: NOW_MS - 600_000,
          pullRequests: [{ url: pr1Url, status: 'open' }],
          pullRequestState: {
            [pr1Url]: { s: 'p', m: 'b', t: Math.floor((NOW_MS - 600_000) / 1000) },
          },
        }),
        makeSession({
          id: 's2',
          title: 'Older session PR outside remote page',
          pullRequests: [{ url: pr2Url, status: 'merged' }],
          [pr2LifecycleKey]: { s: 'merged', u: NOW_MS - 1_000 },
        }),
      ],
      nowMs: NOW_MS,
    });

    const remotePrs: RemotePullRequestSummary[] = [
      {
        key: pr1Url.toLowerCase(),
        provider: 'github',
        baseUrl: 'https://github.com',
        repoFullName: 'LodyAI/Lody',
        repoKey: lodyRepoKey,
        number: 1,
        url: pr1Url,
        title: 'feat: real GitHub title for PR 1',
        status: 'open',
        displayStatus: 'open',
        authorLogin: 'alice',
        headRefName: 'feat/one',
        baseRefName: 'main',
        updatedAtMs: NOW_MS - 60_000,
        ci: 's',
        merge: 'c',
        reviewDecision: 'APPROVED',
        additions: 120,
        deletions: 14,
        commentCount: 3,
      },
      // Stale remote snapshot of PR 2 still saying open, older than local merged lifecycle
      {
        key: pr2Url.toLowerCase(),
        provider: 'github',
        baseUrl: 'https://github.com',
        repoFullName: 'LodyAI/Lody',
        repoKey: lodyRepoKey,
        number: 2,
        url: pr2Url,
        title: 'fix: PR 2 real title',
        status: 'open',
        displayStatus: 'open',
        updatedAtMs: NOW_MS - 500_000,
        ci: 's',
        merge: 'c',
      },
      // Remote-only PR without any linked conversation
      {
        key: pr3Url.toLowerCase(),
        provider: 'github',
        baseUrl: 'https://github.com',
        repoFullName: 'LodyAI/Lody',
        repoKey: lodyRepoKey,
        number: 3,
        url: pr3Url,
        title: 'chore: remote-only PR',
        status: 'open',
        displayStatus: 'queued',
        authorLogin: 'bob',
        updatedAtMs: NOW_MS - 120_000,
        ci: 's',
        merge: 'q',
      },
    ];

    const merged = mergeRemotePullRequests(sessionItems, remotePrs);
    expect(merged).toHaveLength(3);

    const pr1 = merged.find((i) => i.number === 1)!;
    expect(pr1.source).toBe('both');
    expect(pr1.title).toBe('feat: real GitHub title for PR 1');
    expect(pr1.ci).toBe('s');
    expect(pr1.merge).toBe('c');
    expect(pr1.readiness).toBe('y');
    expect(pr1.reviewDecision).toBe('APPROVED');
    expect(pr1.settledButUnmerged).toBe(true);
    expect(pr1.linkedSessions).toHaveLength(1);

    // PR 2 keeps fresher local `merged` status while still gaining remoteTitle
    const pr2 = merged.find((i) => i.number === 2)!;
    expect(pr2.source).toBe('both');
    expect(pr2.status).toBe('merged');
    expect(pr2.displayStatus).toBe('merged');
    expect(pr2.title).toBe('fix: PR 2 real title');

    // PR 3 appears as remote_only with empty linkedSessions
    const pr3 = merged.find((i) => i.number === 3)!;
    expect(pr3.source).toBe('remote_only');
    expect(pr3.displayStatus).toBe('queued');
    expect(pr3.queued).toBe(true);
    expect(pr3.linkedSessions).toEqual([]);
  });

  it('clears stale merge and readiness metadata when a PR transitions to merged or closed', () => {
    const prUrl = 'https://github.com/LodyAI/Lody/pull/55';
    const lodyRepoKey = remoteRepoKey({
      provider: 'github',
      baseUrl: 'https://github.com',
      repoPath: 'LodyAI/Lody',
    });

    const sessionItems = buildSessionPullRequestIndex({
      sessions: [
        makeSession({
          id: 's55',
          title: 'Conflicted open PR before merge',
          pullRequests: [{ url: prUrl, status: 'open' }],
          pullRequestState: {
            [prUrl]: { s: 's', m: 'd', t: Math.floor((NOW_MS - 300_000) / 1000) },
          },
        }),
      ],
      nowMs: NOW_MS,
    });
    expect(sessionItems[0]!.merge).toBe('d');

    const merged = mergeRemotePullRequests(sessionItems, [
      {
        key: prUrl.toLowerCase(),
        provider: 'github',
        baseUrl: 'https://github.com',
        repoFullName: 'LodyAI/Lody',
        repoKey: lodyRepoKey,
        number: 55,
        url: prUrl,
        title: 'fix: merged PR',
        status: 'merged',
        displayStatus: 'merged',
        updatedAtMs: NOW_MS - 10_000,
        ci: 's',
        merge: null,
      },
    ]);

    expect(merged[0]!.status).toBe('merged');
    expect(merged[0]!.merge).toBeNull();
    expect(merged[0]!.readiness).toBeNull();
    expect(merged[0]!.queued).toBe(false);
  });
});

describe('filterPrOverviewItems, buildPrOverviewRepoOptions & groupAndSortPrOverviewItems', () => {
  it('filters by repo, state, linkedOnly, attention, and search query, then groups and sorts', () => {
    const a1 = 'https://github.com/org/alpha/pull/101';
    const a2 = 'https://github.com/org/alpha/pull/102';
    const b1 = 'https://github.com/org/beta/pull/5';

    const base = buildSessionPullRequestIndex({
      sessions: [
        makeSession({
          id: 's-a1',
          title: 'Refactor auth token',
          settledAt: NOW_MS - 10_000,
          lastMessageAt: NOW_MS - 20_000,
          pullRequests: [{ url: a1, status: 'open' }],
        }),
        makeSession({
          id: 's-b1',
          title: 'Merged beta cleanup',
          lastMessageAt: NOW_MS - 5_000,
          pullRequests: [{ url: b1, status: 'merged' }],
        }),
      ],
      nowMs: NOW_MS,
    });

    const items = mergeRemotePullRequests(base, [
      {
        key: a2.toLowerCase(),
        provider: 'github',
        baseUrl: 'https://github.com',
        repoFullName: 'org/alpha',
        repoKey: remoteRepoKey({
          provider: 'github',
          baseUrl: 'https://github.com',
          repoPath: 'org/alpha',
        }),
        number: 102,
        url: a2,
        title: 'fix: failing ci build',
        status: 'open',
        displayStatus: 'open',
        authorLogin: 'charlie',
        headRefName: 'fix/ci-build',
        updatedAtMs: NOW_MS - 1_000,
        ci: 'f',
        merge: 'c',
      },
    ]);

    const repoOptions = buildPrOverviewRepoOptions(items, [
      { provider: 'github', baseUrl: 'https://github.com', repoFullName: 'org/empty' },
    ]);
    expect(repoOptions.map((r) => r.repoFullName)).toEqual(['org/alpha', 'org/beta', 'org/empty']);
    expect(repoOptions[0]!.openCount).toBe(2);
    expect(repoOptions[0]!.attentionCount).toBe(2);
    expect(repoOptions[0]!.settledUnmergedCount).toBe(1);

    expect(
      filterPrOverviewItems(items, {
        repoKey: null,
        state: 'open',
        linkedOnly: false,
        attention: 'settled_unmerged',
        query: '',
      }).map((i) => i.number)
    ).toEqual([101]);

    expect(
      filterPrOverviewItems(items, {
        repoKey: null,
        state: 'open',
        linkedOnly: true,
        attention: 'all',
        query: '',
      }).map((i) => i.number)
    ).toEqual([101]);

    expect(
      filterPrOverviewItems(items, {
        repoKey: null,
        state: 'all',
        linkedOnly: false,
        attention: 'all',
        query: 'charlie',
      }).map((i) => i.number)
    ).toEqual([102]);

    const grouped = groupAndSortPrOverviewItems(items, 'repo', 'attention');
    expect(grouped.map((g) => g.repoFullName)).toEqual(['org/alpha', 'org/beta']);
    // Failing CI (#102, rank 0) sorts ahead of settledButUnmerged (#101, rank 1)
    expect(grouped[0]!.items.map((i) => i.number)).toEqual([102, 101]);

    const flat = groupAndSortPrOverviewItems(items, 'flat', 'updated');
    expect(flat).toHaveLength(1);
    expect(flat[0]!.items.map((i) => i.number)).toEqual([102, 5, 101]);
  });
});

describe('githubFetchRepoPullRequests', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('maps authenticated GraphQL pull requests with CI, merge queue, and review decision', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          data: {
            repository: {
              nameWithOwner: 'LodyAI/Lody',
              pullRequests: {
                nodes: [
                  {
                    number: 4930,
                    title: 'feat: PR overview',
                    url: 'https://github.com/LodyAI/Lody/pull/4930',
                    state: 'OPEN',
                    isDraft: false,
                    isInMergeQueue: true,
                    mergeStateStatus: 'CLEAN',
                    mergeable: 'MERGEABLE',
                    reviewDecision: 'APPROVED',
                    headRefName: 'feat/pr-overview',
                    baseRefName: 'main',
                    updatedAt: '2026-12-23T11:30:00Z',
                    createdAt: '2026-12-23T10:00:00Z',
                    additions: 340,
                    deletions: 12,
                    comments: { totalCount: 4 },
                    author: { login: 'Lampese', avatarUrl: 'https://avatars.example/u/1' },
                    commits: {
                      nodes: [{ commit: { statusCheckRollup: { state: 'SUCCESS' } } }],
                    },
                  },
                  {
                    number: 4928,
                    title: 'wip: draft branch',
                    state: 'OPEN',
                    isDraft: true,
                    isInMergeQueue: false,
                    mergeStateStatus: 'DRAFT',
                    mergeable: 'CONFLICTING',
                    reviewDecision: 'CHANGES_REQUESTED',
                    updatedAt: '2026-12-23T09:00:00Z',
                    commits: {
                      nodes: [{ commit: { statusCheckRollup: { state: 'FAILURE' } } }],
                    },
                  },
                ],
              },
            },
          },
        }),
        { status: 200 }
      )
    );

    const prs = await githubFetchRepoPullRequests('ghp_test_token', 'LodyAI/Lody', {
      states: 'open',
      limit: 20,
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toBe('https://api.github.com/graphql');
    expect(prs).toHaveLength(2);
    expect(prs[0]).toMatchObject({
      number: 4930,
      title: 'feat: PR overview',
      status: 'open',
      displayStatus: 'queued',
      ci: 's',
      merge: 'q',
      reviewDecision: 'APPROVED',
      authorLogin: 'Lampese',
      headRefName: 'feat/pr-overview',
      baseRefName: 'main',
      additions: 340,
      deletions: 12,
      commentCount: 4,
    });
    expect(prs[1]).toMatchObject({
      number: 4928,
      status: 'draft',
      displayStatus: 'draft',
      ci: 'f',
      merge: null,
      reviewDecision: 'CHANGES_REQUESTED',
    });
  });

  it('throws GitHubAuthError on 401 and GitHubPermissionError on 403', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('Bad credentials', { status: 401 }))
      .mockResolvedValueOnce(new Response('Forbidden', { status: 403 }));

    await expect(githubFetchRepoPullRequests('expired', 'LodyAI/Lody')).rejects.toBeInstanceOf(
      GitHubAuthError
    );
    await expect(githubFetchRepoPullRequests('limited', 'LodyAI/Lody')).rejects.toBeInstanceOf(
      GitHubPermissionError
    );
  });

  it('falls back to anonymous REST pulls endpoint when token is empty and filters merged/closed', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify([
          {
            number: 10,
            title: 'Merged public PR',
            state: 'closed',
            draft: false,
            merged_at: '2026-12-23T08:00:00Z',
            updated_at: '2026-12-23T08:00:00Z',
            user: { login: 'octocat' },
            head: { ref: 'feat/pub' },
            base: { ref: 'main' },
          },
          {
            number: 11,
            title: 'Closed unmerged PR',
            state: 'closed',
            draft: false,
            merged_at: null,
            updated_at: '2026-12-23T07:00:00Z',
          },
        ]),
        { status: 200 }
      )
    );

    const mergedOnly = await githubFetchRepoPullRequests('', 'LodyAI/Lody', {
      states: 'merged',
      limit: 10,
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toContain('/repos/LodyAI/Lody/pulls?state=closed');
    expect(init?.credentials).toBe('omit');
    expect(init?.redirect).toBe('error');
    expect(mergedOnly).toHaveLength(1);
    expect(mergedOnly[0]).toMatchObject({
      number: 10,
      status: 'merged',
      displayStatus: 'merged',
      ci: null,
      merge: null,
      reviewDecision: null,
      authorLogin: 'octocat',
      headRefName: 'feat/pub',
    });
  });

  it('tolerates partial GraphQL errors when pull request nodes are returned and passes an abort signal', async () => {
    const controller = new AbortController();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          data: {
            repository: {
              nameWithOwner: 'LodyAI/Lody',
              pullRequests: {
                nodes: [
                  {
                    number: 700,
                    title: 'feat: partial checks error',
                    state: 'OPEN',
                    isDraft: false,
                    mergeStateStatus: 'CLEAN',
                    updatedAt: '2026-12-23T11:00:00Z',
                    commits: { nodes: [{ commit: { statusCheckRollup: null } }] },
                  },
                ],
              },
            },
          },
          errors: [{ message: 'Resource not accessible by integration', type: 'FORBIDDEN' }],
        }),
        { status: 200 }
      )
    );

    const prs = await githubFetchRepoPullRequests('ghp_limited', 'LodyAI/Lody', {
      signal: controller.signal,
    });

    expect(prs).toHaveLength(1);
    expect(prs[0]).toMatchObject({ number: 700, ci: null, merge: 'c' });
    expect(fetchMock.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);
  });
});

describe('machine/git-host-control v3/v4 protocol contracts', () => {
  it('negotiates v3/v4 capabilities while preserving v1 and v2 floors', () => {
    expect(GIT_HOST_CONTROL_BASE_PROTOCOL_VERSION).toBe(1);
    expect(GIT_HOST_CONTROL_MR_PROTOCOL_VERSION).toBe(2);
    expect(GIT_HOST_CONTROL_LIST_PROTOCOL_VERSION).toBe(3);
    expect(GIT_HOST_CONTROL_PROTOCOL_VERSION).toBe(4);

    expect(requiredGitHostControlVersion('list')).toBe(1);
    expect(requiredGitHostControlVersion('mr-get-details')).toBe(2);
    expect(requiredGitHostControlVersion('list-github-prs')).toBe(3);
    expect(requiredGitHostControlVersion('list-gitlab-mrs')).toBe(3);
    expect(requiredGitHostControlVersion('github-pr-get-details')).toBe(4);
    expect(requiredGitHostControlVersion('github-pr-get-changes')).toBe(4);
    expect(requiredGitHostControlVersion('github-pr-get-file-content')).toBe(4);

    const v2Machine = { protocolCapabilities: { gitHostControl: 2 } };
    const v3Machine = { protocolCapabilities: { gitHostControl: 3 } };
    const v4Machine = { protocolCapabilities: { gitHostControl: 4 } };
    expect(machineSupportsGitHostControl(v2Machine, 2)).toBe(true);
    expect(machineSupportsGitHostControl(v2Machine, 3)).toBe(false);
    expect(machineSupportsGitHostControl(v3Machine, 3)).toBe(true);
    expect(machineSupportsGitHostControl(v3Machine, 4)).toBe(false);
    expect(machineSupportsGitHostControl(v4Machine, 4)).toBe(true);
  });

  it('validates list-github-prs and list-gitlab-mrs operations and strict result payloads', () => {
    expect(
      MachineGitHostControlOperationSchema.parse({
        action: 'list-github-prs',
        repoFullName: 'LodyAI/Lody',
        states: 'open',
        limit: 25,
      })
    ).toEqual({
      action: 'list-github-prs',
      repoFullName: 'LodyAI/Lody',
      states: 'open',
      limit: 25,
    });

    expect(() =>
      MachineGitHostControlOperationSchema.parse({
        action: 'list-github-prs',
        repoFullName: '../escape',
      })
    ).toThrow();

    expect(
      MachineGitHostControlOperationSchema.parse({
        action: 'list-gitlab-mrs',
        remoteRepo: {
          provider: 'gitlab',
          baseUrl: 'https://git.corp.internal/gitlab',
          repoPath: 'team/sub/repo',
        },
        states: 'all',
        limit: 50,
      })
    ).toMatchObject({ action: 'list-gitlab-mrs', states: 'all', limit: 50 });

    const parsedResult = MachineGitHostControlResultSchema.parse({
      type: 'machine/git-host-control',
      ok: true,
      pullRequests: [
        {
          key: 'https://github.com/lodyai/lody/pull/4939',
          provider: 'github',
          baseUrl: 'https://github.com',
          repoFullName: 'LodyAI/Lody',
          repoKey: 'github:lodyai/lody',
          number: 4939,
          url: 'https://github.com/LodyAI/Lody/pull/4939',
          title: 'feat: PR overview',
          status: 'open',
          displayStatus: 'queued',
          ci: 's',
          merge: 'q',
          updatedAtMs: NOW_MS,
        },
      ],
    });
    expect(parsedResult.ok && parsedResult.pullRequests).toHaveLength(1);

    const unavailable = MachineGitHostControlResultSchema.parse({
      type: 'machine/git-host-control',
      ok: true,
      pullRequests: [],
      pullRequestsUnavailableReason: 'gh_not_authenticated',
    });
    expect(unavailable.ok && unavailable.pullRequestsUnavailableReason).toBe(
      'gh_not_authenticated'
    );

    // Rejects non-http(s) pull request URLs and avatar URLs at the RPC boundary.
    const basePr = {
      key: 'https://github.com/lodyai/lody/pull/1',
      provider: 'github' as const,
      baseUrl: 'https://github.com',
      repoFullName: 'LodyAI/Lody',
      repoKey: 'github:lodyai/lody',
      number: 1,
      url: 'https://github.com/LodyAI/Lody/pull/1',
      title: 'safe',
      status: 'open' as const,
      displayStatus: 'open' as const,
      ci: null,
      merge: null,
      updatedAtMs: NOW_MS,
    };
    for (const unsafeUrl of ['javascript:alert(1)', 'file:///etc/passwd', 'lody://session/123']) {
      expect(() =>
        MachineGitHostControlResultSchema.parse({
          type: 'machine/git-host-control',
          ok: true,
          pullRequests: [{ ...basePr, url: unsafeUrl }],
        })
      ).toThrow();
      expect(() =>
        MachineGitHostControlResultSchema.parse({
          type: 'machine/git-host-control',
          ok: true,
          pullRequests: [{ ...basePr, authorAvatarUrl: unsafeUrl }],
        })
      ).toThrow();
    }
  });

  it('groups PR overview items into today, yesterday, this_week, and earlier recency buckets', () => {
    const localNoon = new Date(2026, 11, 24, 12, 0, 0).getTime();
    const todayMs = new Date(2026, 11, 24, 9, 30, 0).getTime();
    const yesterdayMs = new Date(2026, 11, 23, 18, 0, 0).getTime();
    const thisWeekMs = new Date(2026, 11, 20, 15, 0, 0).getTime();
    const earlierMs = new Date(2026, 11, 10, 10, 0, 0).getTime();

    const makeRemote = (
      number: number,
      updatedAtMs: number,
      ci: 's' | 'f' = 's'
    ): RemotePullRequestSummary => ({
      key: `https://github.com/lodyai/lody/pull/${number}`,
      provider: 'github',
      baseUrl: 'https://github.com',
      repoFullName: 'LodyAI/Lody',
      repoKey: remoteRepoKey({
        provider: 'github',
        baseUrl: 'https://github.com',
        repoPath: 'LodyAI/Lody',
      }),
      number,
      url: `https://github.com/LodyAI/Lody/pull/${number}`,
      title: `PR #${number}`,
      status: 'open',
      displayStatus: 'open',
      ci,
      merge: ci === 'f' ? 'd' : 'c',
      updatedAtMs,
    });

    const items = mergeRemotePullRequests(
      [],
      [
        makeRemote(1, earlierMs),
        makeRemote(2, todayMs - 60_000, 'f'),
        makeRemote(3, todayMs),
        makeRemote(4, yesterdayMs),
        makeRemote(5, thisWeekMs),
      ]
    );

    const byUpdated = groupPrOverviewItemsByRecency(items, localNoon, 'updated');
    expect(byUpdated.map((g) => [g.id, g.items.map((i) => i.number)])).toEqual([
      ['today', [3, 2]],
      ['yesterday', [4]],
      ['this_week', [5]],
      ['earlier', [1]],
    ]);

    const byAttention = groupPrOverviewItemsByRecency(items, localNoon, 'attention');
    expect(byAttention.map((g) => [g.id, g.items.map((i) => i.number)])).toEqual([
      ['today', [2, 3]],
      ['yesterday', [4]],
      ['this_week', [5]],
      ['earlier', [1]],
    ]);

    // Calendar-day bucketing across DST transition dates (e.g. 23-hour spring-forward day).
    const dstNextDayMorning = new Date(2026, 2, 9, 8, 0, 0).getTime();
    const dstTransitionDay = new Date(2026, 2, 8, 12, 0, 0).getTime();
    const dstGrouped = groupPrOverviewItemsByRecency(
      mergeRemotePullRequests([], [makeRemote(6, dstTransitionDay)]),
      dstNextDayMorning,
      'updated'
    );
    expect(dstGrouped.map((g) => [g.id, g.items.map((i) => i.number)])).toEqual([
      ['yesterday', [6]],
    ]);
  });
});

describe('githubFetchPullRequestsByNumber', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const respond = (body: unknown, status = 200) =>
    vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify(body), { status }));
  const node = (number: number, state: string, extra: object = {}) => ({
    number,
    title: `PR ${number}`,
    url: `https://github.com/acme/app/pull/${number}`,
    state,
    isDraft: false,
    isInMergeQueue: false,
    updatedAt: '2026-12-23T11:30:00Z',
    ...extra,
  });

  it('reads every status and keeps the readable pull requests when one number is unknown', async () => {
    respond({
      data: {
        repository: {
          nameWithOwner: 'acme/app',
          pr1: node(1, 'OPEN'),
          pr2: node(2, 'OPEN', { isDraft: true }),
          pr3: node(3, 'MERGED'),
          pr4: node(4, 'CLOSED'),
          pr5: node(5, 'OPEN', { isInMergeQueue: true }),
          pr6: null,
        },
      },
      errors: [{ type: 'NOT_FOUND', message: 'Could not resolve to a PullRequest' }],
    });

    const prs = await githubFetchPullRequestsByNumber('t', 'acme/app', [1, 2, 3, 4, 5, 6, 1]);

    expect(prs.map((pr) => [pr.number, pr.displayStatus])).toEqual([
      [1, 'open'],
      [2, 'draft'],
      [3, 'merged'],
      [4, 'closed'],
      [5, 'queued'],
    ]);
    expect(prs[0]!.key).toBe('https://github.com/acme/app/pull/1');
  });

  it('reports an unreadable repository as a permission error', async () => {
    respond({
      data: { repository: null },
      errors: [{ type: 'NOT_FOUND', message: 'Could not resolve to a Repository' }],
    });
    await expect(githubFetchPullRequestsByNumber('t', 'acme/secret', [1])).rejects.toBeInstanceOf(
      GitHubPermissionError
    );
  });
});
