import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  clearPublicGitHubEtagCacheForTest,
  GitHubFileTooLargeError,
  GitHubPermissionError,
  GitHubRateLimitError,
  githubCreatePRReviewComment,
  githubEnablePullRequestAutoMerge,
  githubFetchBranches,
  githubFetchBranchesFirstPage,
  githubFetchBranchesPage,
  githubFetchCheckRuns,
  githubFetchFileAtCommit,
  githubFetchFileBytesAtCommit,
  githubFetchIssuesAndPRs,
  githubFetchPRIssueComments,
  githubFetchPRReviewComments,
  githubFetchProjectSkillsAtCommit,
  githubFetchPullRequestDetails,
  githubFetchPullRequestReviews,
  resolveGitHubMergeQueueCheckRef,
  githubSearchBranches,
  githubMergePullRequest,
  isGitHubAutoMergeCleanStatusError,
  normalizeCheckRunsSummary,
} from '../src/github-api';
import {
  isMachineOwnerGitHubControlAction,
  MachineGitHostControlOperationSchema,
  requiredGitHostControlVersion,
} from '../src/git-host';

describe('GitHub pull request merge', () => {
  const base = 'https://api.github.com/repos/owner/repo/pulls/42/merge';
  const uuid = '630b9d5e-3f2a-4f7e-8b0c-2d5f9a8c1e42';
  const sha = 'a'.repeat(40);
  const input = { method: 'squash', sha } as const;
  const requiresQueue = () =>
    Response.json({ message: 'Changes must be made through the merge queue' }, { status: 405 });
  const pending = {
    status: 'pending',
    details: { uuid, message: 'Pending', merge_action: 'merge_queue', expected_head_sha: sha },
  };

  afterEach(() => vi.unstubAllGlobals());

  it.each([202, 409])('confirms actual enqueue after a %s pending response', async (status) => {
    vi.stubGlobal('fetch', async (url: string, options: RequestInit) => {
      if (url === base && options.method === 'PUT') {
        const headers = new Headers(options.headers as HeadersInit);
        expect(headers.get('x-github-api-version')).toBe('2022-11-28');
        return requiresQueue();
      }
      if (url === `${base}-async` && options.method === 'PUT') {
        expect(JSON.parse(String(options.body))).toEqual({ merge_action: 'merge_queue', sha });
        return Response.json(pending, { status });
      }
      if (url === `${base}-async/${uuid}` && options.method === undefined) {
        return Response.json({ status: 'enqueued', details: { message: 'Enqueued' } });
      }
      throw new Error(`Unexpected request to ${url}`);
    });
    await expect(githubMergePullRequest('fake-token', 'owner/repo', 42, input)).resolves.toEqual({
      merged: false,
      queued: true,
      message: 'Enqueued',
    });
  });

  it('preserves a confirmed direct merge and never retries unrelated GitHub errors as enqueue', async () => {
    let response = Response.json({ sha, merged: true, message: 'Merged' });
    vi.stubGlobal('fetch', async (url: string) => {
      if (url !== base) throw new Error(`Unexpected request to ${url}`);
      return response;
    });
    await expect(githubMergePullRequest('fake-token', 'owner/repo', 42, input)).resolves.toEqual({
      sha,
      merged: true,
      message: 'Merged',
    });
    for (const status of [403, 405, 409]) {
      response = Response.json({ message: 'Head not eligible' }, { status });
      await expect(
        githubMergePullRequest('fake-token', 'owner/repo', 42, input)
      ).rejects.toMatchObject({ status, message: 'Head not eligible' });
    }
  });

  it('surfaces queue rejection and never follows a pending request for a different head', async () => {
    let existing = false;
    vi.stubGlobal('fetch', async (url: string) => {
      if (url === base) return requiresQueue();
      if (url === `${base}-async`) {
        return existing
          ? Response.json(
              { ...pending, details: { ...pending.details, expected_head_sha: 'b'.repeat(40) } },
              { status: 409 }
            )
          : Response.json(pending, { status: 202 });
      }
      if (!existing && url === `${base}-async/${uuid}`) {
        return Response.json({ status: 'failed', details: { message: 'Required review missing' } });
      }
      throw new Error(`Unexpected request to ${url}`);
    });
    await expect(githubMergePullRequest('fake-token', 'owner/repo', 42, input)).rejects.toThrow(
      'Required review missing'
    );
    existing = true;
    await expect(
      githubMergePullRequest('fake-token', 'owner/repo', 42, input)
    ).rejects.toMatchObject({ status: 409, message: 'Pending' });
  });

  it('enqueues directly via merge-async when mergeQueue is true without hitting /merge first', async () => {
    vi.stubGlobal('fetch', async (url: string, options?: RequestInit) => {
      if (url === `${base}-async` && options?.method === 'PUT') {
        expect(JSON.parse(String(options.body))).toEqual({ merge_action: 'merge_queue', sha });
        // A second, differently cased version header is joined by GitHub and rejected.
        const headers = new Headers(options.headers as HeadersInit);
        expect(headers.get('x-github-api-version')).toBe('2026-03-10');
        expect(headers.get('authorization')).toBe('Bearer fake-token');
        return Response.json({ status: 'enqueued', details: { message: 'Enqueued' } });
      }
      throw new Error(`Unexpected request to ${url}`);
    });
    await expect(
      githubMergePullRequest('fake-token', 'owner/repo', 42, { ...input, mergeQueue: true })
    ).resolves.toEqual({
      merged: false,
      queued: true,
      message: 'Enqueued',
    });
  });

  it('shapes GraphQL auto-merge requests and classifies clean-status errors', async () => {
    const requests: Array<{ variables: Record<string, unknown> }> = [];
    let returnCleanStatusError = false;
    vi.stubGlobal('fetch', async (url: string, options?: RequestInit) => {
      expect(url).toBe('https://api.github.com/graphql');
      const body = JSON.parse(String(options?.body)) as { variables: Record<string, unknown> };
      requests.push(body);
      if (returnCleanStatusError) {
        return Response.json({ errors: [{ message: 'Pull request is in clean status' }] });
      }
      return Response.json({
        data: {
          enablePullRequestAutoMerge: {
            pullRequest: {
              isInMergeQueue: false,
              mergeQueueEntry: null,
              autoMergeRequest: { mergeMethod: 'SQUASH' },
            },
          },
        },
      });
    });

    await expect(
      githubEnablePullRequestAutoMerge('fake-token', 'PR_42', {
        method: 'squash',
        expectedHeadOid: sha,
      })
    ).resolves.toEqual({ enabled: true, queued: false, mergeMethod: 'squash' });
    expect(requests[0]?.variables).toEqual({
      input: { pullRequestId: 'PR_42', mergeMethod: 'SQUASH', expectedHeadOid: sha },
    });

    returnCleanStatusError = true;
    const error = await githubEnablePullRequestAutoMerge('fake-token', 'PR_42', {
      method: 'squash',
      expectedHeadOid: sha,
    }).catch((err: unknown) => err);
    expect(isGitHubAutoMergeCleanStatusError(error)).toBe(true);
  });
});

describe('GitHub PR live reads', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('reads GitHub stack membership and retains it if the stack details fail', async () => {
    const pr = {
      number: 42,
      node_id: 'PR_42',
      title: 'Layer',
      state: 'open',
      html_url: 'https://github.com/owner/repo/pull/42',
      base: { ref: 'layer-1' },
      head: { ref: 'layer-2', sha: 'abc' },
      user: null,
      created_at: '2026-01-01',
      updated_at: '2026-01-01',
      stack: { number: 7, position: 2, size: 2, base: { ref: 'main' } },
    };
    let failStack = false;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        if (String(input).endsWith('/pulls/42')) return new Response(JSON.stringify(pr));
        if (failStack) return new Response('', { status: 503 });
        return new Response(
          JSON.stringify({
            pull_requests: [
              {
                number: 41,
                title: 'First',
                state: 'closed',
                draft: false,
                merged_at: '2026-01-01',
              },
              { number: 42, title: 'Layer', state: 'open', draft: false, merged_at: null },
            ],
          })
        );
      })
    );
    const result = await githubFetchPullRequestDetails('', 'owner/repo', 42);
    expect(result.stack).toEqual({
      number: 7,
      position: 2,
      size: 2,
      baseRef: 'main',
      pullRequests: [
        { number: 41, title: 'First', state: 'closed', draft: false, merged: true },
        { number: 42, title: 'Layer', state: 'open', draft: false, merged: false },
      ],
    });
    failStack = true;
    expect((await githubFetchPullRequestDetails('', 'owner/repo', 42)).stack).toEqual({
      number: 7,
      position: 2,
      size: 2,
      baseRef: 'main',
    });
  });

  it('reads public PR comments without an Authorization header', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, options: RequestInit) => {
        if (new Headers(options.headers).has('authorization'))
          return new Response(null, { status: 401 });
        return new Response(JSON.stringify([]));
      })
    );
    await expect(githubFetchPRIssueComments('', 'owner/public', 42)).resolves.toEqual([]);
  });

  it('forwards reload mode to every request in a manual refresh', async () => {
    let gqlPrOverride: Record<string, unknown> | null = null;
    const fetchMock = vi.fn(async (input: string | URL | Request, _init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/pulls/42')) {
        return new Response(
          JSON.stringify({
            number: 42,
            node_id: 'PR_42',
            title: 'Fresh pull request',
            state: 'open',
            html_url: 'https://github.com/owner/repo/pull/42',
            base: { ref: 'main', sha: 'base-sha' },
            head: { ref: 'fix/refresh', sha: 'head-sha' },
            user: null,
            created_at: '2026-07-19T00:00:00.000Z',
            updated_at: '2026-07-19T00:01:00.000Z',
          })
        );
      }
      if (url === 'https://api.github.com/graphql') {
        return new Response(
          JSON.stringify({
            data: {
              repository: {
                autoMergeAllowed: true,
                mergeCommitAllowed: false,
                squashMergeAllowed: true,
                rebaseMergeAllowed: false,
                mergeQueue: { id: 'MQ_1', configuration: { mergeMethod: 'SQUASH' } },
                pullRequest: gqlPrOverride ?? {
                  isInMergeQueue: false,
                  mergeQueueEntry: null,
                  autoMergeRequest: null,
                  viewerCanEnableAutoMerge: true,
                  viewerCanDisableAutoMerge: false,
                },
              },
            },
          })
        );
      }
      if (url.includes('/check-runs')) {
        return new Response(JSON.stringify({ check_runs: [] }));
      }
      return new Response(JSON.stringify([]));
    });
    vi.stubGlobal('fetch', fetchMock);
    const options = { cache: 'reload' as const };

    await Promise.all([
      githubFetchPullRequestDetails('token', 'owner/repo', 42, options),
      githubFetchPRReviewComments('token', 'owner/repo', 42, options),
      githubFetchPullRequestReviews('token', 'owner/repo', 42, options),
      githubFetchPRIssueComments('token', 'owner/repo', 42, options),
      githubFetchCheckRuns('token', 'owner/repo', 'head-sha', options),
    ]);

    expect(fetchMock).toHaveBeenCalledTimes(6);
    expect(fetchMock.mock.calls.map(([, init]) => init?.cache)).toEqual([
      'reload',
      'reload',
      'reload',
      'reload',
      'reload',
      'reload',
    ]);
    await expect(githubFetchPullRequestDetails('token', 'owner/repo', 42)).resolves.toMatchObject({
      baseSha: 'base-sha',
      allowedMergeMethods: ['squash'],
      mergeQueue: { enabled: true, inQueue: false, mergeMethod: 'squash', entry: null },
      autoMerge: {
        enabled: false,
        mergeMethod: null,
        allowed: true,
        viewerCanEnable: true,
        viewerCanDisable: false,
      },
    });

    gqlPrOverride = {
      isInMergeQueue: true,
      mergeQueueEntry: {
        id: 'MQE_1',
        position: 2,
        state: 'AWAITING_CHECKS',
        headCommit: { oid: 'mq-sha' },
      },
    };
    const queued = await githubFetchPullRequestDetails('token', 'owner/repo', 42);
    expect(queued.mergeQueue?.entry?.headCommitSha).toBe('mq-sha');
    expect(resolveGitHubMergeQueueCheckRef(queued)).toBe('mq-sha');

    gqlPrOverride = {
      isInMergeQueue: false,
      mergeQueueEntry: null,
      timelineItems: {
        nodes: [
          {
            __typename: 'RemovedFromMergeQueueEvent',
            reason: 'timeout',
            beforeCommit: { oid: 'ejected-sha', statusCheckRollup: { state: 'FAILURE' } },
          },
        ],
      },
    };
    const ejected = await githubFetchPullRequestDetails('token', 'owner/repo', 42);
    expect(ejected.mergeQueue?.recentFailure).toEqual({
      commitSha: 'ejected-sha',
      reason: 'timeout',
    });
    expect(resolveGitHubMergeQueueCheckRef(ejected)).toBe('ejected-sha');
  });
});

describe('githubFetchCheckRuns', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function apiRun(id: number, name: string, conclusion: string, appName = 'GitHub Actions') {
    return { id, name, status: 'completed', conclusion, app: { name: appName } };
  }

  it('judges each check by its latest attempt only', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              check_runs: [
                apiRun(12, 'test', 'success'),
                apiRun(10, 'test', 'failure'),
                apiRun(11, 'lint', 'success'),
                apiRun(9, 'lint', 'failure', 'Other CI'),
              ],
            })
          )
      )
    );

    const summary = await githubFetchCheckRuns('token', 'owner/repo', 'head-sha');

    expect(summary.runs.map((run) => [run.name, run.appName, run.conclusion])).toEqual([
      ['lint', 'GitHub Actions', 'success'],
      ['lint', 'Other CI', 'failure'],
      ['test', 'GitHub Actions', 'success'],
    ]);
    expect(summary.conclusion).toBe('failure');
  });

  it('turns green once a failed check is re-run successfully', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              check_runs: [apiRun(10, 'test', 'failure'), apiRun(12, 'test', 'success')],
            })
          )
      )
    );

    const summary = await githubFetchCheckRuns('token', 'owner/repo', 'head-sha');

    expect(summary.total).toBe(1);
    expect(summary.conclusion).toBe('success');
  });

  it('does not let a cancelled check turn an otherwise green commit into a failure', async () => {
    const summarize = async (runs: ReturnType<typeof apiRun>[]) => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response(JSON.stringify({ check_runs: runs })))
      );
      return (await githubFetchCheckRuns('token', 'owner/repo', 'head-sha')).conclusion;
    };

    expect(await summarize([apiRun(1, 'test', 'success'), apiRun(2, 'deploy', 'cancelled')])).toBe(
      'success'
    );
    expect(await summarize([apiRun(1, 'test', 'failure'), apiRun(2, 'deploy', 'cancelled')])).toBe(
      'failure'
    );
    expect(await summarize([apiRun(2, 'deploy', 'cancelled')])).toBe('cancelled');
  });

  it('re-derives summaries persisted with superseded attempts', () => {
    const run = (id: number, conclusion: 'success' | 'failure') => ({
      id,
      name: 'test',
      status: 'completed' as const,
      conclusion,
      htmlUrl: null,
      startedAt: null,
      completedAt: null,
      appName: 'GitHub Actions',
    });

    const summary = normalizeCheckRunsSummary({
      status: 'completed',
      conclusion: 'failure',
      total: 2,
      runs: [run(10, 'failure'), run(12, 'success')],
    });

    expect(summary.runs.map((item) => item.id)).toEqual([12]);
    expect(summary.conclusion).toBe('success');
  });
});

describe('githubCreatePRReviewComment', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("sends a line-anchored body that matches GitHub's line schema", async () => {
    let sentBody: Record<string, unknown> | undefined;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
        sentBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        // GitHub rejects `subject_type` alongside `line` with a 422.
        if ('subject_type' in sentBody && 'line' in sentBody) {
          return new Response(JSON.stringify({ message: 'Invalid request.' }), { status: 422 });
        }
        return new Response(
          JSON.stringify({
            id: 7,
            node_id: 'PRRC_7',
            body: sentBody.body,
            path: sentBody.path,
            commit_id: sentBody.commit_id,
            user: null,
            author_association: 'OWNER',
            created_at: '2026-09-21T00:00:00.000Z',
            updated_at: '2026-09-21T00:00:00.000Z',
            html_url: 'https://github.com/owner/repo/pull/42#discussion_r7',
            line: sentBody.line,
            side: sentBody.side,
          }),
          { status: 201 }
        );
      })
    );

    const comment = await githubCreatePRReviewComment('token', 'owner/repo', 42, {
      body: 'Looks off',
      path: 'src/a.ts',
      commitId: 'head-sha',
      line: 12,
      side: 'RIGHT',
    });

    expect(sentBody).toEqual({
      body: 'Looks off',
      commit_id: 'head-sha',
      path: 'src/a.ts',
      line: 12,
      side: 'RIGHT',
    });
    expect(comment).toMatchObject({ id: 7, path: 'src/a.ts', line: 12, subjectType: 'line' });
  });
});

describe('githubFetchFileAtCommit', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([false, true])(
    'reads public file content anonymously (raw fallback: %s)',
    async (fallback) => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string, options: RequestInit) => {
          if (new Headers(options.headers).has('authorization'))
            return new Response(null, { status: 401 });
          if (fallback && String(url).startsWith('https://api.github.com/'))
            return new Response('too large', { status: 403 });
          return new Response('public file content');
        })
      );
      await expect(
        githubFetchFileAtCommit('', 'owner/public', 'file.txt', 'commit-sha')
      ).resolves.toBe('public file content');
    }
  );

  it('rejects API file bodies larger than the byte cap', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('hello', { headers: { 'content-length': '5' } }))
    );

    await expect(
      githubFetchFileAtCommit('token', 'owner/repo', 'src/app.ts', 'commit-sha', {
        maxBytes: 4,
      })
    ).rejects.toBeInstanceOf(GitHubFileTooLargeError);
  });

  it('applies the byte cap to raw fallback responses', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response('too large', { status: 403 }))
      .mockResolvedValueOnce(new Response('hello', { headers: { 'content-length': '5' } }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      githubFetchFileAtCommit('token', 'owner/repo', 'src/app.ts', 'commit-sha', {
        maxBytes: 4,
      })
    ).rejects.toBeInstanceOf(GitHubFileTooLargeError);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe('githubFetchFileBytesAtCommit', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('returns raw bytes intact (no UTF-8 decoding)', async () => {
    const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff]);
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () => new Response(bytes, { headers: { 'content-length': String(bytes.length) } })
      )
    );

    const result = await githubFetchFileBytesAtCommit(
      'token',
      'owner/repo',
      'assets/logo.png',
      'commit-sha',
      { maxBytes: 16 }
    );
    expect(Array.from(result)).toEqual(Array.from(bytes));
  });

  it('rejects binary bodies larger than the byte cap', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(new Uint8Array(8), { headers: { 'content-length': '8' } }))
    );

    await expect(
      githubFetchFileBytesAtCommit('token', 'owner/repo', 'assets/logo.png', 'commit-sha', {
        maxBytes: 4,
      })
    ).rejects.toBeInstanceOf(GitHubFileTooLargeError);
  });
});

describe('githubFetchProjectSkillsAtCommit', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('groups skills by requested directory while following in-repo symlink directories', async () => {
    const skillMarkdown = `---
name: Review Bot
description: Checks diffs
---
# Review
`;
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/git/trees/commit-sha?recursive=1')) {
        return new Response(
          JSON.stringify({
            truncated: false,
            tree: [
              { path: '.agents/skills', type: 'tree', sha: 'tree-agents' },
              { path: '.agents/skills/review', type: 'tree', sha: 'tree-review' },
              {
                path: '.agents/skills/review/SKILL.md',
                type: 'blob',
                sha: 'skill-md',
                mode: '100644',
              },
              { path: '.claude/skills', type: 'blob', sha: 'symlink-1', mode: '120000' },
            ],
          })
        );
      }
      if (url.includes('/git/blobs/symlink-1')) {
        return new Response(
          JSON.stringify({
            content: btoa('../.agents/skills'),
            encoding: 'base64',
            size: '../.agents/skills'.length,
          })
        );
      }
      if (url.includes('/contents/.agents/skills/review/SKILL.md')) {
        return new Response(skillMarkdown);
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const result = await githubFetchProjectSkillsAtCommit('token', 'owner/repo', 'commit-sha', [
      '.agents/skills',
      '.claude/skills',
    ]);

    expect(result.groups).toEqual([
      {
        scope: 'project',
        dir: '.agents/skills',
        skills: [
          {
            id: '.agents/skills/review',
            name: 'Review Bot',
            description: 'Checks diffs',
            relativePath: '.agents/skills/review/SKILL.md',
            isSymlink: false,
            content: '# Review',
          },
        ],
        truncated: false,
      },
      {
        scope: 'project',
        dir: '.claude/skills',
        skills: [
          {
            id: '.claude/skills/review',
            name: 'Review Bot',
            description: 'Checks diffs',
            relativePath: '.claude/skills/review/SKILL.md',
            isSymlink: true,
            symlinkTarget: '.agents/skills/review',
            content: '# Review',
          },
        ],
        truncated: false,
      },
    ]);
    expect(result.contentFingerprint).toBe('commit-sha');
    expect(result.treeTruncated).toBe(false);
  });

  it('discovers root skills-lock.json in the tree path, enriches in-repo local skills, and skips cross-repo fetches', async () => {
    const localSkillMarkdown = `---
name: workspace-helper
description: Local skill declared via skills-lock.json
version: 1.3.0
author: repo-team
---
## Usage
Run the workspace helper.
`;
    const lockJson = JSON.stringify({
      version: 2,
      skills: {
        'external-review': {
          commit: 'de86a3b8461833376ede9c1ad03cf267d9056432',
          ref: 'v1.14.5',
          skillPath: 'skills/external-review/SKILL.md',
          source: 'example-org/external-review',
          sourceType: 'github',
        },
        'workspace-helper': {
          source: './skills',
          sourceType: 'local',
        },
        'escaped-local': {
          source: '../outside-repo',
          sourceType: 'local',
        },
      },
    });
    const requestedUrls: string[] = [];
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.includes('/git/trees/commit-sha?recursive=1')) {
        return new Response(
          JSON.stringify({
            truncated: false,
            tree: [
              { path: 'skills-lock.json', type: 'blob', sha: 'lock-sha', mode: '100644' },
              { path: 'skills', type: 'tree', sha: 'skills-tree' },
              { path: 'skills/workspace-helper', type: 'tree', sha: 'helper-tree' },
              {
                path: 'skills/workspace-helper/SKILL.md',
                type: 'blob',
                sha: 'helper-md',
                mode: '100644',
              },
            ],
          })
        );
      }
      if (url.includes('/contents/skills-lock.json')) {
        return new Response(lockJson);
      }
      if (url.includes('/contents/skills/workspace-helper/SKILL.md')) {
        return new Response(localSkillMarkdown);
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const result = await githubFetchProjectSkillsAtCommit('token', 'owner/repo', 'commit-sha', [
      '.agents/skills',
      'skills',
    ]);

    expect(requestedUrls.some((url) => url.includes('example-org/external-review'))).toBe(false);
    expect(
      requestedUrls.filter((url) => url.includes('/contents/skills/workspace-helper/SKILL.md'))
    ).toHaveLength(1);

    const lockGroup = result.groups.find((group) => group.dir === 'skills-lock.json');
    expect(lockGroup).toEqual({
      scope: 'project',
      dir: 'skills-lock.json',
      sourceKind: 'lockfile',
      truncated: false,
      skills: [
        {
          id: 'skills-lock.json/escaped-local',
          name: 'escaped-local',
          relativePath: '../outside-repo',
          isSymlink: false,
          lockfile: {
            source: '../outside-repo',
            sourceType: 'local',
          },
        },
        {
          id: 'skills-lock.json/external-review',
          name: 'external-review',
          relativePath: 'skills/external-review/SKILL.md',
          isSymlink: false,
          lockfile: {
            source: 'example-org/external-review',
            sourceType: 'github',
            ref: 'v1.14.5',
            commit: 'de86a3b8461833376ede9c1ad03cf267d9056432',
            skillPath: 'skills/external-review/SKILL.md',
          },
        },
        {
          id: 'skills-lock.json/workspace-helper',
          name: 'workspace-helper',
          description: 'Local skill declared via skills-lock.json',
          version: '1.3.0',
          author: 'repo-team',
          relativePath: 'skills/workspace-helper/SKILL.md',
          isSymlink: false,
          content: '## Usage\nRun the workspace helper.',
          lockfile: {
            source: './skills',
            sourceType: 'local',
          },
        },
      ],
    });
  });

  it('discovers root skills-lock.json in the truncated tree contents fallback path', async () => {
    const localSkillMarkdown = `---
name: catalog-helper
description: Loaded via contents fallback
---
Body text
`;
    const lockJson = JSON.stringify({
      version: 2,
      skills: {
        'catalog-helper': {
          source: './custom-skills',
          sourceType: 'local',
        },
        'remote-lint': {
          commit: '1234567890abcdef',
          source: 'example-org/remote-lint',
          sourceType: 'github',
        },
      },
    });
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const accept = new Headers(init?.headers).get('accept') ?? '';
      if (url.includes('/git/trees/commit-sha?recursive=1')) {
        return new Response(JSON.stringify({ truncated: true, tree: [] }));
      }
      if (url.includes('/contents/skills-lock.json')) {
        if (accept.includes('vnd.github.raw')) {
          return new Response(lockJson);
        }
        return new Response(
          JSON.stringify({ name: 'skills-lock.json', path: 'skills-lock.json', type: 'file' })
        );
      }
      if (url.includes('/contents/custom-skills/catalog-helper/SKILL.md')) {
        if (accept.includes('vnd.github.raw')) {
          return new Response(localSkillMarkdown);
        }
        return new Response(
          JSON.stringify({
            name: 'SKILL.md',
            path: 'custom-skills/catalog-helper/SKILL.md',
            type: 'file',
          })
        );
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const result = await githubFetchProjectSkillsAtCommit('token', 'owner/repo', 'commit-sha', [
      '.agents/skills',
    ]);

    expect(result.treeTruncated).toBe(true);
    expect(result.groups).toEqual([
      {
        scope: 'project',
        dir: 'skills-lock.json',
        sourceKind: 'lockfile',
        truncated: false,
        skills: [
          {
            id: 'skills-lock.json/catalog-helper',
            name: 'catalog-helper',
            description: 'Loaded via contents fallback',
            relativePath: 'custom-skills/catalog-helper/SKILL.md',
            isSymlink: false,
            content: 'Body text',
            lockfile: {
              source: './custom-skills',
              sourceType: 'local',
            },
          },
          {
            id: 'skills-lock.json/remote-lint',
            name: 'remote-lint',
            relativePath: 'example-org/remote-lint',
            isSymlink: false,
            lockfile: {
              source: 'example-org/remote-lint',
              sourceType: 'github',
              commit: '1234567890abcdef',
            },
          },
        ],
      },
    ]);
  });

  it('ignores malformed skills-lock.json without breaking normal skill discovery', async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/git/trees/commit-sha?recursive=1')) {
        return new Response(
          JSON.stringify({
            truncated: false,
            tree: [
              { path: 'skills-lock.json', type: 'blob', sha: 'bad-lock', mode: '100644' },
              { path: '.agents/skills', type: 'tree', sha: 'tree-agents' },
              { path: '.agents/skills/review', type: 'tree', sha: 'tree-review' },
              {
                path: '.agents/skills/review/SKILL.md',
                type: 'blob',
                sha: 'skill-md',
                mode: '100644',
              },
            ],
          })
        );
      }
      if (url.includes('/contents/skills-lock.json')) {
        return new Response('{ malformed json');
      }
      if (url.includes('/contents/.agents/skills/review/SKILL.md')) {
        return new Response('---\nname: review\n---\nCheck diff');
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const result = await githubFetchProjectSkillsAtCommit('token', 'owner/repo', 'commit-sha', [
      '.agents/skills',
    ]);

    expect(result.groups).toHaveLength(1);
    expect(result.groups[0]?.dir).toBe('.agents/skills');
    expect(result.groups[0]?.skills[0]?.name).toBe('review');
  });
});

describe('githubFetchIssuesAndPRs', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function issuesPageResponse(numbers: number[]) {
    return new Response(
      JSON.stringify(
        numbers.map((number) => ({
          number,
          html_url: `https://github.com/owner/repo/issues/${number}`,
          title: `Issue ${number}`,
          state: 'open',
          updated_at: `2026-07-${String(number).padStart(2, '0')}T00:00:00.000Z`,
        }))
      )
    );
  }

  it('dedupes across pages and keeps the most recently updated copy', async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const page = Number(new URL(String(input)).searchParams.get('page'));
      if (page === 1) {
        return new Response(
          JSON.stringify([
            {
              number: 7,
              html_url: 'https://github.com/owner/repo/issues/7',
              title: 'Stale copy',
              state: 'open',
              updated_at: '2026-07-01T00:00:00.000Z',
            },
          ])
        );
      }
      return new Response(
        JSON.stringify([
          {
            number: 7,
            html_url: 'https://github.com/owner/repo/issues/7',
            title: 'Fresh copy',
            state: 'open',
            updated_at: '2026-07-09T00:00:00.000Z',
          },
          {
            number: 8,
            html_url: 'https://github.com/owner/repo/pull/8',
            title: 'A pull request',
            state: 'open',
            updated_at: '2026-07-02T00:00:00.000Z',
            pull_request: { url: 'https://api.github.com/repos/owner/repo/pulls/8' },
          },
        ])
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    const items = await githubFetchIssuesAndPRs('token', 'owner/repo');

    expect(items).toEqual([
      expect.objectContaining({ number: 7, title: 'Fresh copy', type: 'issue' }),
      expect.objectContaining({ number: 8, type: 'pr' }),
    ]);
  });
});

describe('GitHub branch listing', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const branchNames = [
    ...Array.from({ length: 250 }, (_, i) => `feature/${String(i).padStart(3, '0')}`),
    'trunk',
  ];

  function installFakeGitHub() {
    const requested: string[] = [];
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input));
      requested.push(url.toString());
      if (url.pathname === '/repos/owner/repo') {
        return new Response(JSON.stringify({ default_branch: 'trunk' }));
      }
      if (
        url.pathname === '/repos/owner/repo/branches' ||
        url.pathname === '/repositories/42/branches'
      ) {
        const page = Number(url.searchParams.get('page') ?? '1');
        const start = (page - 1) * 100;
        const items = branchNames.slice(start, start + 100).map((name) => ({ name }));
        const headers = new Headers();
        if (start + 100 < branchNames.length) {
          headers.set(
            'link',
            `<https://api.github.com/repositories/42/branches?per_page=100&page=${page + 1}>; rel="next"`
          );
        }
        return new Response(JSON.stringify(items), { headers });
      }
      const refsPrefix = '/repos/owner/repo/git/matching-refs/heads/';
      if (url.pathname.startsWith(refsPrefix)) {
        const prefix = decodeURIComponent(url.pathname.slice(refsPrefix.length));
        return new Response(
          JSON.stringify(
            branchNames
              .filter((name) => name.startsWith(prefix))
              .map((name) => ({ ref: `refs/heads/${name}` }))
          )
        );
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);
    return requested;
  }

  it('returns the default branch with only the first page and a cursor for the rest', async () => {
    const requested = installFakeGitHub();

    const first = await githubFetchBranchesFirstPage('token', 'owner/repo');

    expect(first.defaultBranch).toBe('trunk');
    expect(first.branches).toHaveLength(101);
    expect(first.branches).toContain('trunk');
    expect(first.branches).not.toContain('feature/100');
    expect(first.nextPageUrl).toBe(
      'https://api.github.com/repositories/42/branches?per_page=100&page=2'
    );
    expect(requested.map((url) => new URL(url).pathname).sort()).toEqual([
      '/repos/owner/repo',
      '/repos/owner/repo/branches',
    ]);

    const second = await githubFetchBranchesPage('token', 'owner/repo', first.nextPageUrl!);
    expect(second.branches[0]).toBe('feature/100');
    expect(second.nextPageUrl).toContain('page=3');
  });

  it('never sends the token to a page cursor outside this repository listing', async () => {
    const requested = installFakeGitHub();

    for (const cursor of [
      'https://evil.example/repos/owner/repo/branches?page=2',
      'https://api.github.com/repos/other/repo/branches?page=2',
      'https://api.github.com/repos/owner/repo/pulls?page=2',
    ]) {
      await expect(githubFetchBranchesPage('token', 'owner/repo', cursor)).rejects.toThrow(
        /Unexpected GitHub branches page URL/
      );
    }
    expect(requested).toEqual([]);
  });

  it('finds branches beyond the loaded pages by name prefix', async () => {
    installFakeGitHub();

    await expect(githubSearchBranches('token', 'owner/repo', 'feature/24')).resolves.toEqual(
      Array.from({ length: 10 }, (_, i) => `feature/24${i}`)
    );
    await expect(githubSearchBranches('token', 'owner/repo', '  ')).resolves.toEqual([]);
  });

  it('never lets a search query leave the branch refs namespace', async () => {
    const requested = installFakeGitHub();

    for (const query of [
      '..',
      '.',
      'feature/../../../pulls',
      'feature/./x',
      'a//b',
      '/main',
      'main/',
    ]) {
      await expect(githubSearchBranches('token', 'owner/repo', query)).resolves.toEqual([]);
    }
    expect(requested).toEqual([]);
  });

  it('still lists every branch for callers that need the complete set', async () => {
    installFakeGitHub();

    const all = await githubFetchBranches('token', 'owner/repo');

    expect(all.defaultBranch).toBe('trunk');
    expect(all.branches).toEqual([...branchNames].sort((a, b) => a.localeCompare(b)));
  });
});

describe('public GitHub PR ETag caching, rate-limit classification, and v4 git-host control', () => {
  afterEach(() => {
    clearPublicGitHubEtagCacheForTest();
    vi.unstubAllGlobals();
  });

  const samplePrPayload = {
    number: 661,
    node_id: 'PR_kwDO_661',
    title: 'Fix public PR reliability',
    body: 'Body text',
    state: 'open',
    merged: false,
    draft: false,
    html_url: 'https://github.com/org/repo/pull/661',
    base: { ref: 'main', sha: 'base-sha' },
    head: { ref: 'feat/fix', sha: 'head-sha' },
    user: null,
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-01T01:00:00Z',
    merged_at: null,
    closed_at: null,
    additions: 10,
    deletions: 2,
    changed_files: 1,
    commits: 1,
    mergeable: true,
    mergeable_state: 'clean',
  };

  it('reuses cached unauthenticated GET JSON on 304 Not Modified via If-None-Match', async () => {
    const seenIfNoneMatch: Array<string | null> = [];
    let calls = 0;
    vi.stubGlobal('fetch', async (_url: string, init?: RequestInit) => {
      calls += 1;
      const headers = new Headers(init?.headers);
      seenIfNoneMatch.push(headers.get('if-none-match'));
      if (calls === 1) {
        return new Response(JSON.stringify(samplePrPayload), {
          status: 200,
          headers: { ETag: 'W/"pr-661-v1"' },
        });
      }
      return new Response(null, { status: 304 });
    });

    const first = await githubFetchPullRequestDetails('', 'org/repo', 661, { cache: 'reload' });
    const second = await githubFetchPullRequestDetails('', 'org/repo', 661, { cache: 'reload' });

    expect(first.title).toBe('Fix public PR reliability');
    expect(second).toEqual(first);
    expect(seenIfNoneMatch).toEqual([null, 'W/"pr-661-v1"']);
  });

  it('throws GitHubRateLimitError instead of GitHubPermissionError when check-runs or PR reads hit 403 rate limit', async () => {
    vi.stubGlobal(
      'fetch',
      async () =>
        new Response(JSON.stringify({ message: 'API rate limit exceeded for 1.2.3.4' }), {
          status: 403,
          headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1800000000' },
        })
    );

    const prErr = await githubFetchPullRequestDetails('', 'org/repo', 661).catch((e) => e);
    expect(prErr).toBeInstanceOf(GitHubRateLimitError);
    expect((prErr as GitHubRateLimitError).resetAtMs).toBe(1_800_000_000_000);

    const checksErr = await githubFetchCheckRuns('', 'org/repo', 'head-sha').catch((e) => e);
    expect(checksErr).toBeInstanceOf(GitHubRateLimitError);
    expect(checksErr).not.toBeInstanceOf(GitHubPermissionError);
  });

  it('validates v4 owner-only GitHub PR control operations and gates them consistently', () => {
    const detailsOp = MachineGitHostControlOperationSchema.parse({
      action: 'github-pr-get-details',
      repoFullName: 'recall-org/Recall',
      prNumber: 661,
    });
    expect(requiredGitHostControlVersion(detailsOp.action)).toBe(4);
    expect(isMachineOwnerGitHubControlAction(detailsOp.action)).toBe(true);

    const changesOp = MachineGitHostControlOperationSchema.parse({
      action: 'github-pr-get-changes',
      repoFullName: 'recall-org/Recall',
      prNumber: 661,
      baseRef: 'main',
      headSha: 'abc123',
      selection: { type: 'all' },
    });
    expect(requiredGitHostControlVersion(changesOp.action)).toBe(4);
    expect(isMachineOwnerGitHubControlAction(changesOp.action)).toBe(true);

    const fileOp = MachineGitHostControlOperationSchema.parse({
      action: 'github-pr-get-file-content',
      repoFullName: 'recall-org/Recall',
      path: 'src/index.ts',
      baseSha: 'base123',
      headSha: 'head123',
      status: 'modified',
    });
    expect(requiredGitHostControlVersion(fileOp.action)).toBe(4);
    expect(isMachineOwnerGitHubControlAction(fileOp.action)).toBe(true);
    expect(isMachineOwnerGitHubControlAction('list-gitlab-mrs')).toBe(false);
  });
});
