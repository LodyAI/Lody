import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  GitHubAuthError,
  GitHubPermissionError,
  remoteRepoKey,
  type RemotePullRequestSummary,
} from '@lody/shared';
import { appendGitConfigEnvOverlay } from '@/lib/git/git-config-env';
import { isSkippedNonGitLabHost } from './discovery';
import { fetchGitLabMrChanges } from './gitlab-mr-api';
import {
  classifyGitLabCiStatus,
  classifyGitLabMergeability,
  classifyGitLabVersionResponse,
  parseGraphQlMrNode,
  parseResetOrRetryAfterMs,
  parseRestMrItem,
} from './gitlab-protocol';
import { GitLabTransport } from './gitlab-transport';
import { GitHostStore, parseGlabConfigYaml } from './host-store';
import { GitHostService, handleMachineGitHostControl } from './index';

const tempDirs: string[] = [];
const disposables: Array<{ dispose(): Promise<void> }> = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lody-git-hosts-test-'));
  tempDirs.push(dir);
  return dir;
}

function track<T extends { dispose(): Promise<void> }>(item: T): T {
  disposables.push(item);
  return item;
}

function makeGitLabProbeFetch(opts: {
  version: string;
  id: number;
  username: string;
}): typeof fetch {
  return (async (url: string | URL | Request) => {
    const href = String(url);
    if (href.endsWith('/api/v4/version')) {
      return new Response(JSON.stringify({ version: opts.version }), { status: 200 });
    }
    if (href.endsWith('/api/v4/user')) {
      return new Response(JSON.stringify({ id: opts.id, username: opts.username }), {
        status: 200,
      });
    }
    return new Response(JSON.stringify({ data: { __typename: 'Query' } }), { status: 200 });
  }) as typeof fetch;
}

afterEach(async () => {
  while (disposables.length > 0) {
    await disposables.pop()!.dispose();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('glab config discovery', () => {
  it('parses self-hosted hosts with subpath, http protocol, and separate api_host', () => {
    const yaml = `
git_protocol: ssh
hosts:
  gitlab.com:
    token: glpat-saas-123
    api_protocol: https
  git.corp.internal:
    token: "glpat-corp-456"
    api_host: code.corp.internal:8443
    api_protocol: https
    subfolder: gitlab
  10.0.1.50:8080:
    api_protocol: http
`;
    const parsed = parseGlabConfigYaml(yaml);
    expect(parsed).toHaveLength(3);
    expect(parsed[0]).toMatchObject({
      rawHost: 'gitlab.com',
      inlineToken: 'glpat-saas-123',
      config: { id: 'gitlab.com', kind: 'gitlab', baseUrl: 'https://gitlab.com', authMode: 'cli' },
    });
    expect(parsed[1]).toMatchObject({
      rawHost: 'git.corp.internal',
      inlineToken: 'glpat-corp-456',
      config: {
        id: 'gitlab:code.corp.internal:8443/gitlab',
        kind: 'gitlab',
        baseUrl: 'https://code.corp.internal:8443/gitlab',
        sshHosts: ['git.corp.internal'],
        authMode: 'cli',
      },
    });
    expect(parsed[2]).toMatchObject({
      rawHost: '10.0.1.50:8080',
      config: {
        id: 'gitlab:http://10.0.1.50:8080',
        kind: 'gitlab',
        baseUrl: 'http://10.0.1.50:8080',
      },
    });
  });
});

describe('GitHostStore credential precedence', () => {
  it('resolves PAT > env > glab precedence with viewerUserId and unidentified /user fallback', async () => {
    const dataDir = createTempDir();
    let userStatus = 200;
    const transport = track(
      new GitLabTransport({
        fetchImpl: (async () =>
          userStatus === 200
            ? new Response(JSON.stringify({ id: 42, username: 'alice' }), { status: 200 })
            : new Response('forbidden', { status: 403 })) as typeof fetch,
      })
    );
    const store = new GitHostStore({
      dataDir,
      env: { GITLAB_HOST: 'https://git.corp.internal', GITLAB_TOKEN: 'glpat-from-env' },
      readGlabConfigText: () => `
hosts:
  git.corp.internal:
    token: glpat-from-glab
`,
    });

    const instance = {
      id: 'gitlab:git.corp.internal',
      kind: 'gitlab' as const,
      baseUrl: 'https://git.corp.internal',
      authMode: 'auto' as const,
    };

    const fromEnv = await store.resolveGitLabCredential(instance, transport);
    expect(fromEnv).toEqual({
      token: 'glpat-from-env',
      source: 'env',
      credentialScope: 'gitlab:git.corp.internal:user:42',
      viewerUserId: '42',
    });

    store.upsertInstance({
      kind: 'gitlab',
      baseUrl: 'https://git.corp.internal',
      authMode: 'auto',
      token: 'glpat-from-pat',
    });
    userStatus = 403;
    const fromPat = await store.resolveGitLabCredential(instance, transport);
    expect(fromPat).toEqual({
      token: 'glpat-from-pat',
      source: 'pat',
      credentialScope: 'gitlab:git.corp.internal:unidentified',
      viewerUserId: null,
    });
  });
});

describe('GitLabTransport batching, fallback, and disposal', () => {
  it('batches status and branch discovery via GraphQL and parses rate limit headers', async () => {
    const requests: Array<{ url: string; body: string; auth: string | null }> = [];
    const transport = track(
      new GitLabTransport({
        nowMs: () => 1_700_000_000_000,
        fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
          requests.push({
            url: String(url),
            body: String(init?.body ?? ''),
            auth: new Headers(init?.headers).get('Authorization'),
          });
          return new Response(
            JSON.stringify({
              data: {
                project: {
                  id: 'gid://gitlab/Project/77',
                  fullPath: 'org/sub/app',
                  statusMrs: {
                    nodes: [
                      {
                        iid: '12',
                        webUrl: 'https://git.corp.com/gitlab/org/sub/app/-/merge_requests/12',
                        state: 'opened',
                        draft: false,
                        sourceBranch: 'feat/gl',
                        updatedAt: '2026-12-01T10:00:00Z',
                        diffHeadSha: 'abc123',
                        conflicts: false,
                        mergeStatus: 'can_be_merged',
                        detailedMergeStatus: 'mergeable',
                        headPipeline: { status: 'SUCCESS' },
                      },
                    ],
                  },
                  dOpen: {
                    nodes: [
                      {
                        iid: '15',
                        webUrl: 'https://git.corp.com/gitlab/org/sub/app/-/merge_requests/15',
                        state: 'opened',
                        draft: true,
                        sourceBranch: 'feat/new',
                        updatedAt: '2026-12-01T11:00:00Z',
                        diffHeadSha: 'def456',
                        conflicts: false,
                        mergeStatus: 'checking',
                        detailedMergeStatus: 'draft_status',
                        headPipeline: { status: 'RUNNING' },
                      },
                    ],
                  },
                  dMerged: { nodes: [] },
                  dClosed: { nodes: [] },
                },
              },
            }),
            {
              status: 200,
              headers: {
                'content-type': 'application/json',
                'ratelimit-limit': '2000',
                'ratelimit-remaining': '1950',
                'ratelimit-reset': '1700000060',
              },
            }
          );
        }) as typeof fetch,
      })
    );

    const outcome = await transport.executeBatch({
      instance: { id: 'gitlab:git.corp.com/gitlab', baseUrl: 'https://git.corp.com/gitlab' },
      repoPath: 'org/sub/app',
      token: 'glpat-test',
      statusIids: [12, 99],
      discoveryBranches: ['feat/new'],
    });

    expect(requests).toHaveLength(1);
    expect(requests[0]!.url).toBe('https://git.corp.com/gitlab/api/graphql');
    expect(requests[0]!.auth).toBe('Bearer glpat-test');
    expect(outcome.kind).toBe('success');
    if (outcome.kind === 'success') {
      expect(outcome.batch.pullRequests).toEqual([
        {
          prNumber: 12,
          ok: true,
          pr: {
            number: 12,
            url: 'https://git.corp.com/gitlab/org/sub/app/-/merge_requests/12',
            status: 'open',
            headRefName: 'feat/gl',
            headSha: 'abc123',
            updatedAt: '2026-12-01T10:00:00Z',
            ciState: 's',
            mergeState: 'c',
          },
        },
        { prNumber: 99, ok: true, pr: null },
      ]);
      expect(outcome.batch.discoveries[0]).toMatchObject({
        branch: 'feat/new',
        ok: true,
        prs: [{ number: 15, status: 'draft', ciState: 'p', mergeState: null }],
      });
      expect(outcome.batch.rateLimit).toEqual({
        cost: 1,
        remaining: 1950,
        limit: 2000,
        resetAtMs: 1_700_000_060_000,
      });
    }
  });

  it('latches REST v4 fallback only on schema mismatch, never on transient 403/429, and clears on reset', async () => {
    const calledUrls: string[] = [];
    let mode: '403' | '429' | 'fallback' | '401' = '403';
    const transport = track(
      new GitLabTransport({
        nowMs: () => 1_700_000_000_000,
        fetchImpl: (async (url: string | URL | Request) => {
          const href = String(url);
          calledUrls.push(href);
          if (mode === '403') return new Response('forbidden', { status: 403 });
          if (mode === '401') return new Response('unauthorized', { status: 401 });
          if (mode === '429') {
            return new Response('slow down', { status: 429, headers: { 'retry-after': '30' } });
          }
          if (href.endsWith('/api/graphql')) {
            return new Response(
              JSON.stringify({
                errors: [
                  { message: "Field 'detailedMergeStatus' doesn't exist on type 'MergeRequest'" },
                ],
              }),
              { status: 200, headers: { 'content-type': 'application/json' } }
            );
          }
          if (href.includes('/merge_requests/7')) {
            return new Response(
              JSON.stringify({
                iid: 7,
                web_url: 'https://old-gl.internal/group/sub/app/-/merge_requests/7',
                state: 'opened',
                work_in_progress: false,
                source_branch: 'fix/old',
                updated_at: '2026-12-01T09:00:00Z',
                sha: '111aaa',
                has_conflicts: true,
                merge_status: 'cannot_be_merged',
                head_pipeline: { status: 'failed' },
              }),
              { status: 200, headers: { 'content-type': 'application/json' } }
            );
          }
          return new Response(
            JSON.stringify([
              {
                iid: 7,
                web_url: 'https://old-gl.internal/group/sub/app/-/merge_requests/7',
                state: 'opened',
                work_in_progress: false,
                source_branch: 'fix/old',
                updated_at: '2026-12-01T09:00:00Z',
                sha: '111aaa',
                has_conflicts: true,
                merge_status: 'cannot_be_merged',
              },
            ]),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }) as typeof fetch,
      })
    );

    const instance = { id: 'gitlab:old-gl.internal', baseUrl: 'https://old-gl.internal' };
    const forbidden = await transport.executeBatch({
      instance,
      repoPath: 'group/sub/app',
      token: 'glpat-old',
      statusIids: [7],
      discoveryBranches: [],
    });
    expect(forbidden.kind).toBe('repo-not-found-or-forbidden');

    mode = '429';
    expect(
      await transport.executeBatch({
        instance,
        repoPath: 'group/sub/app',
        token: 'glpat-old',
        statusIids: [7],
        discoveryBranches: [],
      })
    ).toMatchObject({ kind: 'rate-limited', resetAtMs: 1_700_000_030_000 });

    // Transient 403/429 must NOT latch REST fallback — next attempt still hits GraphQL first.
    calledUrls.length = 0;
    mode = 'fallback';
    const first = await transport.executeBatch({
      instance,
      repoPath: 'group/sub/app',
      token: 'glpat-old',
      statusIids: [7],
      discoveryBranches: [],
    });
    expect(calledUrls[0]).toBe('https://old-gl.internal/api/graphql');
    expect(first.kind).toBe('success');
    if (first.kind === 'success') {
      expect(first.batch.pullRequests[0]?.pr).toMatchObject({
        number: 7,
        status: 'open',
        ciState: 'f',
        mergeState: 'd',
      });
    }

    calledUrls.length = 0;
    await transport.executeBatch({
      instance,
      repoPath: 'group/sub/app',
      token: 'glpat-old',
      statusIids: [7],
      discoveryBranches: [],
    });
    expect(calledUrls.some((u) => u.endsWith('/api/graphql'))).toBe(false);
    expect(calledUrls[0]).toContain('/api/v4/projects/group%2Fsub%2Fapp/merge_requests');

    // Resetting fallback re-enables GraphQL probing.
    transport.clearInstanceState(instance.id);
    calledUrls.length = 0;
    mode = '401';
    expect(
      await transport.executeBatch({
        instance,
        repoPath: 'group/sub/app',
        token: 'glpat-old',
        statusIids: [7],
        discoveryBranches: [],
      })
    ).toMatchObject({ kind: 'token-invalid' });
    expect(calledUrls[0]).toBe('https://old-gl.internal/api/graphql');

    // Dispose is idempotent.
    await Promise.all([transport.dispose(), transport.dispose()]);
    await transport.dispose();
  });
});

describe('GitHostService and machine/git-host-control', () => {
  it('persists 0600 credentials separately, supports upsert/preserve/clear/test/list/remove without echoing tokens', async () => {
    const dataDir = createTempDir();
    const service = track(
      new GitHostService({
        dataDir,
        store: {
          readGlabConfigText: () => `
hosts:
  git.discovered.internal:
    api_protocol: https
`,
        },
        transport: {
          fetchImpl: makeGitLabProbeFetch({ version: '17.4.0-ce', id: 12, username: 'alice' }),
        },
      })
    );

    const upsertRes = await handleMachineGitHostControl(
      {
        action: 'upsert',
        input: {
          baseUrl: 'git.corp.internal:8443/gitlab/',
          displayName: 'Corp GitLab',
          sshHosts: ['git-ssh.corp.internal'],
          authMode: 'pat',
          tls: { caFile: '/etc/ssl/corp-ca.pem' },
          token: 'glpat-never-echo-me',
        },
      },
      service
    );
    expect(upsertRes.ok).toBe(true);
    if (!upsertRes.ok) return;
    expect(upsertRes.host).toMatchObject({
      id: 'gitlab:git.corp.internal:8443/gitlab',
      baseUrl: 'https://git.corp.internal:8443/gitlab',
      displayName: 'Corp GitLab',
      sshHosts: ['git-ssh.corp.internal'],
      hasToken: true,
      status: 'connected',
      account: 'alice',
      serverVersion: '17.4.0-ce',
      graphqlSupported: true,
    });
    expect(JSON.stringify(upsertRes)).not.toContain('glpat-never-echo-me');

    const configRaw = fs.readFileSync(path.join(dataDir, 'git-hosts.json'), 'utf8');
    expect(configRaw).not.toContain('glpat-never-echo-me');
    const credPath = path.join(dataDir, 'git-host-credentials.json');
    if (process.platform !== 'win32') {
      expect(fs.statSync(credPath).mode & 0o777).toBe(0o600);
    }

    // Omitting token preserves stored PAT; token: null clears it.
    await handleMachineGitHostControl(
      {
        action: 'upsert',
        input: {
          baseUrl: 'https://git.corp.internal:8443/gitlab',
          displayName: 'Corp GitLab Updated',
          authMode: 'pat',
        },
      },
      service
    );
    expect(service.store.getStoredToken('gitlab:git.corp.internal:8443/gitlab')).toBe(
      'glpat-never-echo-me'
    );

    const testRes = await handleMachineGitHostControl(
      { action: 'test', instanceId: 'gitlab:git.corp.internal:8443/gitlab' },
      service
    );
    expect(testRes.ok && testRes.testResult).toMatchObject({
      ok: true,
      status: 'connected',
      account: 'alice',
      serverVersion: '17.4.0-ce',
    });
    expect(JSON.stringify(testRes)).not.toContain('glpat-never-echo-me');

    const listRes = await handleMachineGitHostControl({ action: 'list' }, service);
    expect(listRes.ok && listRes.hosts?.map((h) => h.id)).toEqual(
      expect.arrayContaining([
        'gitlab.com',
        'gitlab:git.discovered.internal',
        'gitlab:git.corp.internal:8443/gitlab',
      ])
    );

    await handleMachineGitHostControl(
      {
        action: 'upsert',
        input: {
          baseUrl: 'https://git.corp.internal:8443/gitlab',
          authMode: 'auto',
          token: null,
        },
      },
      service
    );
    expect(service.store.getStoredToken('gitlab:git.corp.internal:8443/gitlab')).toBeNull();

    const removeRes = await handleMachineGitHostControl(
      { action: 'remove', instanceId: 'gitlab:git.corp.internal:8443/gitlab' },
      service
    );
    expect(removeRes.ok && removeRes.removed).toBe(true);
    expect(removeRes.ok && removeRes.hosts?.map((h) => h.id)).not.toContain(
      'gitlab:git.corp.internal:8443/gitlab'
    );
  });

  it('auto-discovers self-hosted GitLab hosts from local projects, SSH aliases, glab, and env', async () => {
    const service = track(
      new GitHostService({
        dataDir: createTempDir(),
        env: { GITLAB_HOST: 'https://gl-env.internal', GITLAB_TOKEN: 'glpat-env-secret' },
        store: {
          readGlabConfigText: () => `
hosts:
  code.corp.local/gitlab:
    api_protocol: https
    token: glpat-glab-secret
`,
        },
        discovery: {
          readSshConfigText: () => `
Host *
  AddKeysToAgent yes
Host corp-gl
  HostName git.corp.internal
`,
          readRemoteUrls: async (rootPath) => {
            if (rootPath === '/repos/backend') return ['git@corp-gl:org/backend.git'];
            if (rootPath === '/repos/web') return ['https://self-signed.internal/team/web.git'];
            if (rootPath === '/repos/gh') return ['git@github.com:LodyAI/Lody.git'];
            return [];
          },
        },
        transport: {
          fetchImpl: (async (url: string | URL | Request) => {
            const href = String(url);
            if (href.startsWith('https://code.corp.local/gitlab/')) {
              return makeGitLabProbeFetch({ version: '17.9.0-ee', id: 3, username: 'ops' })(url);
            }
            if (href.startsWith('https://gl-env.internal/')) {
              return makeGitLabProbeFetch({ version: '16.11.2', id: 5, username: 'ci' })(url);
            }
            if (href.startsWith('https://git.corp.internal/api/v4/version')) {
              return new Response(JSON.stringify({ message: '401 Unauthorized' }), { status: 401 });
            }
            if (href.startsWith('https://self-signed.internal/')) {
              const cause = Object.assign(new Error('certificate check failed'), {
                code: 'SELF_SIGNED_CERT_IN_CHAIN',
              });
              throw new TypeError('fetch failed', { cause });
            }
            return new Response('', { status: 404 });
          }) as typeof fetch,
        },
      })
    );

    const result = await handleMachineGitHostControl({ action: 'discover', probe: true }, service, {
      listLocalProjects: async () => [
        { name: 'backend', rootPath: '/repos/backend' },
        { name: 'web', rootPath: '/repos/web' },
        { name: 'gh', rootPath: '/repos/gh' },
      ],
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const byUrl = new Map((result.discovered ?? []).map((item) => [item.baseUrl, item]));
    expect(byUrl.has('https://github.com')).toBe(false);
    expect(byUrl.get('https://code.corp.local/gitlab')).toMatchObject({
      probeStatus: 'gitlab-ready',
      hasCredential: true,
      account: 'ops',
      serverVersion: '17.9.0-ee',
      sources: ['glab'],
      alreadyConfigured: false,
    });
    expect(byUrl.get('https://git.corp.internal')).toMatchObject({
      probeStatus: 'gitlab-auth-required',
      sshHosts: ['corp-gl'],
      projectNames: ['backend'],
      alreadyConfigured: false,
    });
    expect(byUrl.get('https://self-signed.internal')).toMatchObject({
      probeStatus: 'tls-error',
      projectNames: ['web'],
      alreadyConfigured: false,
    });
    expect(byUrl.get('https://gl-env.internal')).toMatchObject({
      probeStatus: 'gitlab-ready',
      hasCredential: true,
      sources: ['env'],
      account: 'ci',
    });
    expect(JSON.stringify(result)).not.toContain('glpat-');
  });

  it('builds credential-free Git transport overlays scoped to host origin with custom CA', async () => {
    const service = track(
      new GitHostService({
        dataDir: createTempDir(),
        store: { readGlabConfigText: () => null, env: {} },
        transport: {
          fetchImpl: makeGitLabProbeFetch({ version: '17.9.0-ee', id: 7, username: 'alice' }),
        },
      })
    );
    await service.upsertInstance({
      kind: 'gitlab',
      baseUrl: 'https://git.corp.internal/subpath',
      token: 'glpat-secret-token',
      tls: { caFile: '/etc/ssl/corp-ca.pem' },
    });

    const gitTransport = await service.resolveGitLabGitTransport({
      provider: 'gitlab',
      baseUrl: 'https://git.corp.internal/subpath',
      repoPath: 'org/team/app',
    });
    expect(gitTransport.cloneUrl).toBe('https://git.corp.internal/subpath/org/team/app.git');
    expect(gitTransport.cloneUrl).not.toContain('glpat-');
    expect(gitTransport.configEntries).toEqual(
      expect.arrayContaining([
        [
          'http.https://git.corp.internal/subpath.extraHeader',
          expect.stringContaining('Authorization: Basic '),
        ],
        ['credential.https://git.corp.internal/subpath.helper', ''],
        ['http.https://git.corp.internal/subpath.sslCAInfo', '/etc/ssl/corp-ca.pem'],
      ])
    );

    const mergedOverlay = appendGitConfigEnvOverlay(
      {
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: 'http.proxy',
        GIT_CONFIG_VALUE_0: 'http://proxy.corp.internal:3128',
      },
      gitTransport.configEntries
    );
    expect(mergedOverlay.GIT_CONFIG_COUNT).toBe('4');
    expect(mergedOverlay.GIT_CONFIG_KEY_0).toBeUndefined();
    expect(mergedOverlay.GIT_CONFIG_KEY_1).toBe(
      'http.https://git.corp.internal/subpath.extraHeader'
    );
    expect(mergedOverlay.GIT_CONFIG_KEY_3).toBe('http.https://git.corp.internal/subpath.sslCAInfo');
  });

  it('propagates sub-request 401s to invalidate cached tokens, caps large diffs, scopes /changes fallback to 404/405, and probes merged branchExists + binary files', async () => {
    let diffsMode: '429' | '404' | 'oversized' = '429';
    let changesCalled = false;
    let branchStatus = 200;
    let discussionsStatus = 200;
    let userCalls = 0;

    const fetchImpl = (async (url: string | URL | Request) => {
      const href = String(url);
      if (href.endsWith('/api/v4/version')) {
        return new Response(JSON.stringify({ version: '17.0.0' }), { status: 200 });
      }
      if (href.endsWith('/api/v4/user')) {
        userCalls += 1;
        return new Response(JSON.stringify({ id: 7, username: 'alice' }), { status: 200 });
      }
      if (href.endsWith('/api/graphql')) {
        return new Response(JSON.stringify({ data: { __typename: 'Query' } }), { status: 200 });
      }
      if (href.endsWith('/merge_requests/5')) {
        return new Response(
          JSON.stringify({
            id: 500,
            iid: 5,
            title: 'Merged MR',
            state: 'merged',
            source_branch: 'feat/done',
            target_branch: 'main',
            diff_refs: { base_sha: 'b1', head_sha: 'h1' },
            head_pipeline: { id: 88, status: 'success' },
          }),
          { status: 200 }
        );
      }
      if (href.includes('/merge_requests/5/discussions')) {
        if (discussionsStatus === 401) {
          return new Response(JSON.stringify({ message: '401 Unauthorized' }), { status: 401 });
        }
        return new Response(JSON.stringify([]), { status: 200 });
      }
      if (href.includes('/pipelines/88/jobs')) {
        return new Response(
          JSON.stringify([
            { id: 1, name: 'lint', status: 'success' },
            { id: 2, name: 'optional-bench', status: 'canceled' },
          ]),
          { status: 200 }
        );
      }
      if (href.includes('/merge_requests/5/diffs')) {
        if (diffsMode === 'oversized') {
          return new Response(
            JSON.stringify([
              {
                old_path: 'huge.txt',
                new_path: 'huge.txt',
                diff: `+${'x'.repeat(300_000)}\n`,
              },
            ]),
            { status: 200 }
          );
        }
        return new Response(JSON.stringify({ message: 'err' }), {
          status: diffsMode === '429' ? 429 : 404,
        });
      }
      if (href.includes('/merge_requests/5/changes')) {
        changesCalled = true;
        return new Response(
          JSON.stringify({
            changes: [{ old_path: 'a.ts', new_path: 'a.ts', diff: '+x\n' }],
          }),
          { status: 200 }
        );
      }
      if (href.includes('/repository/branches/feat%2Fdone')) {
        return new Response(branchStatus === 200 ? '{}' : 'not found', { status: branchStatus });
      }
      if (href.includes('/repository/files/bin.dat/raw')) {
        return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]), { status: 200 });
      }
      return new Response(JSON.stringify([]), { status: 200 });
    }) as typeof fetch;

    const service = track(
      new GitHostService({
        dataDir: createTempDir(),
        store: { readGlabConfigText: () => null, env: {} },
        transport: { fetchImpl },
      })
    );
    await service.upsertInstance({
      kind: 'gitlab',
      baseUrl: 'https://git.corp.internal',
      token: 'glpat-secret-token',
    });
    const remoteRepo = {
      provider: 'gitlab' as const,
      baseUrl: 'https://git.corp.internal',
      repoPath: 'org/app',
    };

    const rateLimited = await handleMachineGitHostControl(
      { action: 'mr-get-changes', remoteRepo, mrNumber: 5 },
      service
    );
    expect(rateLimited.ok).toBe(false);
    expect(changesCalled).toBe(false);

    diffsMode = '404';
    const legacyFallback = await handleMachineGitHostControl(
      { action: 'mr-get-changes', remoteRepo, mrNumber: 5 },
      service
    );
    expect(legacyFallback.ok).toBe(true);
    expect(changesCalled).toBe(true);

    diffsMode = 'oversized';
    const oversized = await handleMachineGitHostControl(
      { action: 'mr-get-changes', remoteRepo, mrNumber: 5 },
      service
    );
    expect(oversized.ok).toBe(true);
    if (oversized.ok) {
      expect(oversized.mrChanges?.files[0]).toMatchObject({
        path: 'huge.txt',
        patch: null,
      });
    }

    // Cancelled job must not override a passing job in checkRuns.conclusion.
    const mergedExists = await handleMachineGitHostControl(
      { action: 'mr-get-details', remoteRepo, mrNumber: 5 },
      service
    );
    expect(mergedExists.ok).toBe(true);
    if (mergedExists.ok) {
      expect(mergedExists.mrDetails?.branchExists).toBe(true);
      expect(mergedExists.mrDetails?.checkRuns.conclusion).toBe('success');
    }

    branchStatus = 404;
    const mergedDeleted = await handleMachineGitHostControl(
      { action: 'mr-get-details', remoteRepo, mrNumber: 5 },
      service
    );
    expect(mergedDeleted.ok && mergedDeleted.mrDetails?.branchExists).toBe(false);

    // Sub-request 401 on /discussions must propagate (not swallow) and invalidate cached user identity.
    const userCallsBefore401 = userCalls;
    discussionsStatus = 401;
    const expiredSubReq = await handleMachineGitHostControl(
      { action: 'mr-get-details', remoteRepo, mrNumber: 5 },
      service
    );
    expect(expiredSubReq.ok).toBe(false);
    discussionsStatus = 200;
    const afterInvalidation = await handleMachineGitHostControl(
      { action: 'mr-get-details', remoteRepo, mrNumber: 5 },
      service
    );
    expect(afterInvalidation.ok).toBe(true);
    expect(userCalls).toBeGreaterThan(userCallsBefore401);

    const binRes = await handleMachineGitHostControl(
      {
        action: 'mr-get-file-content',
        remoteRepo,
        path: 'bin.dat',
        baseSha: 'b1',
        headSha: 'h1',
        status: 'added',
      },
      service
    );
    expect(binRes.ok && binRes.mrFileContent).toEqual({
      status: 'unavailable',
      reason: 'binary',
    });
  });

  it('classifies GitLab mergeability, manual CI, auto-merge queue, and REST discovery pipelines safely', async () => {
    // 1. Never treat ci_still_running or unrecognized detailed_merge_status as clean/mergeable.
    expect(
      classifyGitLabMergeability({
        detailedMergeStatus: 'ci_still_running',
        mergeStatus: 'can_be_merged',
      })
    ).toEqual({ mergeable: null, mergeableState: 'unknown', compactState: null });
    expect(
      classifyGitLabMergeability({
        detailedMergeStatus: 'future_enterprise_policy_gate',
        mergeStatus: 'can_be_merged',
      })
    ).toEqual({ mergeable: null, mergeableState: 'unknown', compactState: null });
    for (const blocked of [
      'status_checks_must_pass',
      'security_policy_violations',
      'merge_time',
      'locked_paths',
      'title_regex',
      'merge_request_blocked',
    ]) {
      expect(
        classifyGitLabMergeability({
          detailedMergeStatus: blocked,
          mergeStatus: 'can_be_merged',
        })
      ).toEqual({ mergeable: false, mergeableState: 'blocked', compactState: 'b' });
    }

    // 2. Manual pipeline jobs require human action rather than spinning in pending forever.
    expect(classifyGitLabCiStatus('manual')).toEqual({
      status: 'completed',
      conclusion: 'action_required',
      compactState: null,
    });

    // 3. Auto-merge / merge train maps to queuedForMerge only for open MRs.
    expect(
      parseGraphQlMrNode({
        iid: '14',
        webUrl: 'https://gitlab.com/org/app/-/merge_requests/14',
        state: 'opened',
        draft: false,
        sourceBranch: 'feat/train',
        updatedAt: '2026-01-01T00:00:00Z',
        diffHeadSha: 'aaa111',
        conflicts: false,
        autoMergeEnabled: true,
        detailedMergeStatus: 'mergeable',
        headPipeline: { status: 'RUNNING' },
      })
    ).toMatchObject({ number: 14, status: 'open', queuedForMerge: true, ciState: 'p' });
    expect(
      parseRestMrItem({
        iid: 15,
        web_url: 'https://gitlab.com/org/app/-/merge_requests/15',
        state: 'opened',
        draft: true,
        source_branch: 'feat/draft',
        updated_at: '2026-01-01T00:00:00Z',
        sha: 'bbb222',
        has_conflicts: false,
        merge_when_pipeline_succeeds: true,
        detailed_merge_status: 'draft_status',
      })?.queuedForMerge
    ).toBeUndefined();

    // 4. REST v4 fallback enriches newly discovered open MRs with head_pipeline via single-MR fetch.
    const fetchImpl = (async (input: string | URL | Request) => {
      const href =
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (href.endsWith('/api/graphql')) {
        return new Response(JSON.stringify({ errors: [{ message: 'GraphQL is disabled' }] }), {
          status: 200,
        });
      }
      if (href.includes('/merge_requests/42')) {
        return new Response(
          JSON.stringify({
            iid: 42,
            web_url: 'https://git.corp.internal/org/app/-/merge_requests/42',
            state: 'opened',
            draft: false,
            source_branch: 'feat/rest-discovery',
            updated_at: '2026-01-01T00:00:00Z',
            sha: 'ccc333',
            has_conflicts: false,
            auto_merge_enabled: true,
            detailed_merge_status: 'mergeable',
            head_pipeline: { status: 'success' },
          }),
          { status: 200 }
        );
      }
      if (href.includes('/merge_requests?')) {
        return new Response(
          JSON.stringify([
            {
              iid: 42,
              web_url: 'https://git.corp.internal/org/app/-/merge_requests/42',
              state: 'opened',
              draft: false,
              source_branch: 'feat/rest-discovery',
              updated_at: '2026-01-01T00:00:00Z',
              sha: 'ccc333',
              has_conflicts: false,
              detailed_merge_status: 'mergeable',
            },
          ]),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify([]), { status: 200 });
    }) as typeof fetch;

    const transport = track(new GitLabTransport({ fetchImpl }));
    const outcome = await transport.executeBatch({
      instance: {
        id: 'git.corp.internal',
        kind: 'gitlab',
        baseUrl: 'https://git.corp.internal',
        authMode: 'pat',
      },
      token: 'glpat-test',
      repoPath: 'org/app',
      statusIids: [],
      discoveryBranches: ['feat/rest-discovery'],
    });
    expect(outcome.kind).toBe('success');
    if (outcome.kind === 'success') {
      expect(outcome.batch.discoveries[0]?.prs[0]).toMatchObject({
        number: 42,
        ciState: 's',
        queuedForMerge: true,
      });
    }
  });

  it('handles locked MRs, GraphQL enum drift, merged-results pipelines, stale branch SHAs, and Retry-After', () => {
    // `locked` state maps to open + queuedForMerge (mid-merge commit transaction).
    expect(
      parseGraphQlMrNode({
        iid: '21',
        webUrl: 'https://gitlab.com/org/app/-/merge_requests/21',
        state: 'locked',
        draft: false,
        sourceBranch: 'feat/locked',
        updatedAt: '2026-01-01T00:00:00Z',
        diffHeadSha: 'aaa111',
        conflicts: false,
        detailedMergeStatus: 'mergeable',
      })
    ).toMatchObject({ number: 21, status: 'open', queuedForMerge: true });

    // `commits_status` with `hasConflicts: true` must classify as blocked, not conflicts.
    expect(
      classifyGitLabMergeability({
        detailedMergeStatus: 'commits_status',
        hasConflicts: true,
      })
    ).toEqual({ mergeable: false, mergeableState: 'blocked', compactState: 'b' });

    // GraphQL enum names and transient `approvals_syncing`.
    for (const blocked of [
      'JIRA_ASSOCIATION',
      'SECURITY_POLICIES_VIOLATIONS',
      'TITLE_NOT_MATCHING',
      'security_policy_pipeline_check',
      'missing_linked_work_item',
    ]) {
      expect(classifyGitLabMergeability({ detailedMergeStatus: blocked }).compactState).toBe('b');
    }
    expect(classifyGitLabMergeability({ detailedMergeStatus: 'approvals_syncing' })).toEqual({
      mergeable: null,
      mergeableState: 'unknown',
      compactState: null,
    });

    // CI edge states: canceling, waiting_for_callback, manual(allowFailure), canceled.
    expect(classifyGitLabCiStatus('canceling')?.compactState).toBe('p');
    expect(classifyGitLabCiStatus('waiting_for_callback')?.compactState).toBe('p');
    expect(classifyGitLabCiStatus('canceled')).toEqual({
      status: 'completed',
      conclusion: 'cancelled',
      compactState: null,
    });
    expect(classifyGitLabCiStatus('manual', true)).toEqual({
      status: 'completed',
      conclusion: 'neutral',
      compactState: null,
    });

    // Blocking manual or canceled head pipelines set mergeState='b' to prevent unreported-CI auto-merge.
    for (const pipelineStatus of ['MANUAL', 'CANCELED']) {
      expect(
        parseGraphQlMrNode({
          iid: '22',
          webUrl: 'https://gitlab.com/org/app/-/merge_requests/22',
          state: 'opened',
          draft: false,
          sourceBranch: 'feat/manual',
          updatedAt: '2026-01-01T00:00:00Z',
          diffHeadSha: 'abc',
          conflicts: false,
          detailedMergeStatus: 'mergeable',
          headPipeline: { status: pipelineStatus, sha: 'abc' },
        })
      ).toMatchObject({ ciState: null, mergeState: 'b' });
    }

    // Merged-results synthetic SHA is NOT discarded as stale; ordinary branch pipeline stale SHA IS discarded.
    expect(
      parseGraphQlMrNode({
        iid: '23',
        webUrl: 'https://gitlab.com/org/app/-/merge_requests/23',
        state: 'opened',
        draft: false,
        sourceBranch: 'feat/mrp',
        updatedAt: '2026-01-01T00:00:00Z',
        diffHeadSha: 'branch-head-sha',
        conflicts: false,
        detailedMergeStatus: 'mergeable',
        headPipeline: {
          status: 'SUCCESS',
          sha: 'synthetic-merge-commit-sha',
          ref: 'refs/merge-requests/23/merge',
          mergeRequestEventType: 'MERGED_RESULT',
        },
      })?.ciState
    ).toBe('s');
    expect(
      parseGraphQlMrNode({
        iid: '24',
        webUrl: 'https://gitlab.com/org/app/-/merge_requests/24',
        state: 'opened',
        draft: false,
        sourceBranch: 'feat/stale',
        updatedAt: '2026-01-01T00:00:00Z',
        diffHeadSha: 'new-head-sha',
        conflicts: false,
        detailedMergeStatus: 'mergeable',
        headPipeline: {
          status: 'SUCCESS',
          sha: 'old-head-sha',
          ref: 'feat/stale',
        },
      })?.ciState
    ).toBeNull();

    // `autoMergeEnabled` with failed CI or conflicts must NOT report `queuedForMerge`;
    // `autoMergeStrategy: 'merge_train'` reports `queuedForMerge`.
    expect(
      parseGraphQlMrNode({
        iid: '25',
        webUrl: 'https://gitlab.com/org/app/-/merge_requests/25',
        state: 'opened',
        draft: false,
        sourceBranch: 'feat/failed-mwps',
        updatedAt: '2026-01-01T00:00:00Z',
        diffHeadSha: 'aaa',
        conflicts: false,
        autoMergeEnabled: true,
        detailedMergeStatus: 'ci_must_pass',
        headPipeline: { status: 'FAILED', sha: 'aaa' },
      })?.queuedForMerge
    ).toBeUndefined();
    expect(
      parseGraphQlMrNode({
        iid: '26',
        webUrl: 'https://gitlab.com/org/app/-/merge_requests/26',
        state: 'opened',
        draft: false,
        sourceBranch: 'feat/train',
        updatedAt: '2026-01-01T00:00:00Z',
        diffHeadSha: 'bbb',
        conflicts: false,
        autoMergeEnabled: true,
        autoMergeStrategy: 'merge_train',
        detailedMergeStatus: 'ci_still_running',
        headPipeline: { status: 'RUNNING', sha: 'synthetic', ref: 'refs/merge-requests/26/train' },
      })?.queuedForMerge
    ).toBe(true);

    // Failing merge train pipeline surfaces `mergeQueueFailure` and clears `queuedForMerge`.
    const failedTrain = parseGraphQlMrNode({
      iid: '27',
      webUrl: 'https://gitlab.com/org/app/-/merge_requests/27',
      state: 'opened',
      draft: false,
      sourceBranch: 'feat/train-fail',
      updatedAt: '2026-01-01T00:00:00Z',
      diffHeadSha: 'bbb',
      conflicts: false,
      autoMergeEnabled: true,
      autoMergeStrategy: 'merge_train',
      detailedMergeStatus: 'mergeable',
      headPipeline: {
        status: 'FAILED',
        sha: 'train-sha',
        ref: 'refs/merge-requests/27/train',
        mergeRequestEventType: 'merge_train',
      },
    });
    expect(failedTrain).toMatchObject({
      ciState: 'f',
      headCiState: 'p',
      mergeQueueFailure: { commitSha: 'train-sha' },
    });
    expect(failedTrain?.queuedForMerge).toBeUndefined();

    // Explicitly disabled autoMerge overrides a lingering merge_train strategy.
    const disabledTrain = parseGraphQlMrNode({
      iid: '27b',
      webUrl: 'https://gitlab.com/org/app/-/merge_requests/27',
      state: 'opened',
      draft: false,
      sourceBranch: 'feat/train-off',
      updatedAt: '2026-01-01T00:00:00Z',
      diffHeadSha: 'bbb2',
      conflicts: false,
      autoMergeEnabled: false,
      autoMergeStrategy: 'merge_train',
      detailedMergeStatus: 'mergeable',
      headPipeline: { status: 'SUCCESS', sha: 'bbb2', ref: 'feat/train-off' },
    });
    expect(disabledTrain?.queuedForMerge).toBeUndefined();

    // Non-conflict `mergeError` maps to `mergeQueueFailure`; conflict `mergeError` maps to dirty.
    const mergeErr = parseGraphQlMrNode({
      iid: '28',
      webUrl: 'https://gitlab.com/org/app/-/merge_requests/28',
      state: 'opened',
      draft: false,
      sourceBranch: 'feat/merge-err',
      updatedAt: '2026-01-01T00:00:00Z',
      diffHeadSha: 'ccc',
      conflicts: false,
      autoMergeEnabled: true,
      autoMergeStrategy: 'add_to_merge_train_when_checks_pass',
      mergeError: 'Pipeline failed in merge train',
      detailedMergeStatus: 'mergeable',
      headPipeline: { status: 'SUCCESS', sha: 'ccc', ref: 'feat/merge-err' },
    });
    expect(mergeErr).toMatchObject({
      ciState: 'f',
      headCiState: 's',
      mergeQueueFailure: { reason: 'Pipeline failed in merge train' },
    });
    expect(mergeErr?.queuedForMerge).toBeUndefined();

    const conflictErr = parseGraphQlMrNode({
      iid: '29',
      webUrl: 'https://gitlab.com/org/app/-/merge_requests/29',
      state: 'opened',
      draft: false,
      sourceBranch: 'feat/conflict-err',
      updatedAt: '2026-01-01T00:00:00Z',
      diffHeadSha: 'ddd',
      conflicts: false,
      autoMergeEnabled: true,
      mergeError: 'Branch cannot be merged due to merge conflict',
      detailedMergeStatus: 'mergeable',
      headPipeline: { status: 'SUCCESS', sha: 'ddd', ref: 'feat/conflict-err' },
    });
    expect(conflictErr).toMatchObject({ mergeState: 'd' });
    expect(conflictErr?.queuedForMerge).toBeUndefined();

    expect(
      parseGraphQlMrNode({
        iid: '30',
        webUrl: 'https://gitlab.com/org/app/-/merge_requests/30',
        state: 'opened',
        draft: false,
        sourceBranch: 'feat/train-checks',
        updatedAt: '2026-01-01T00:00:00Z',
        diffHeadSha: 'eee',
        conflicts: false,
        autoMergeEnabled: true,
        autoMergeStrategy: 'add_to_merge_train_when_checks_pass',
        detailedMergeStatus: 'mergeable',
        headPipeline: { status: 'RUNNING', sha: 'eee', ref: 'feat/train-checks' },
      })?.queuedForMerge
    ).toBe(true);
    expect(
      parseGraphQlMrNode({
        iid: '31',
        webUrl: 'https://gitlab.com/org/app/-/merge_requests/31',
        state: 'opened',
        draft: false,
        sourceBranch: 'feat/train-behind',
        updatedAt: '2026-01-01T00:00:00Z',
        diffHeadSha: 'fff',
        conflicts: false,
        autoMergeEnabled: true,
        autoMergeStrategy: 'add_to_merge_train_when_checks_pass',
        detailedMergeStatus: 'need_rebase',
        headPipeline: { status: 'SUCCESS', sha: 'fff', ref: 'feat/train-behind' },
      })?.queuedForMerge
    ).toBeUndefined();

    // `Retry-After` takes precedence over `RateLimit-Reset` to resist clock skew.
    const now = 1_700_000_000_000;
    const headers = new Headers({
      'retry-after': '45',
      'ratelimit-reset': '1700000999',
    });
    expect(parseResetOrRetryAfterMs(headers, now)).toBe(now + 45_000);
  });

  it('strips unsupported optional GraphQL fields, splits on complexity errors, caches numeric project IDs, and bounds unchecked rechecks', async () => {
    let now = 1_700_000_000_000;
    const graphqlQueries: string[] = [];
    const restUrls: string[] = [];
    let complexityTriggered = false;

    const transport = track(
      new GitLabTransport({
        nowMs: () => now,
        fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
          const href = String(url);
          if (href.endsWith('/api/graphql')) {
            const payload = JSON.parse(String(init?.body ?? '{}')) as {
              query: string;
              variables: { statusIids?: string[]; discoveryBranches?: string[] };
            };
            graphqlQueries.push(payload.query);
            // First query rejects optional `autoMergeStrategy` field (older self-hosted GitLab).
            if (payload.query.includes('autoMergeStrategy')) {
              return new Response(
                JSON.stringify({
                  errors: [
                    { message: "Field 'autoMergeStrategy' doesn't exist on type 'MergeRequest'" },
                  ],
                }),
                { status: 200 }
              );
            }
            // Second query triggers complexity overflow when both status & discovery are combined.
            if (
              !complexityTriggered &&
              payload.variables.statusIids?.length &&
              payload.variables.discoveryBranches?.length
            ) {
              complexityTriggered = true;
              return new Response(
                JSON.stringify({
                  errors: [
                    { message: 'Query has complexity of 280, which exceeds max complexity of 250' },
                  ],
                }),
                { status: 200 }
              );
            }
            return new Response(
              JSON.stringify({
                data: {
                  project: {
                    id: 'gid://gitlab/Project/909',
                    fullPath: 'org/nested/app',
                    ...(payload.variables.statusIids?.length
                      ? {
                          statusMrs: {
                            nodes: [
                              {
                                iid: '31',
                                webUrl:
                                  'https://git.corp.internal/org/nested/app/-/merge_requests/31',
                                state: 'opened',
                                draft: false,
                                sourceBranch: 'feat/unchecked',
                                updatedAt: '2026-01-01T00:00:00Z',
                                diffHeadSha: 'sha-31',
                                conflicts: false,
                                mergeStatus: 'unchecked',
                                detailedMergeStatus: 'unchecked',
                                headPipeline: { status: 'SUCCESS', sha: 'sha-31' },
                              },
                            ],
                          },
                        }
                      : {}),
                    ...(payload.variables.discoveryBranches?.length
                      ? {
                          dOpen: {
                            nodes: [
                              {
                                iid: '88',
                                webUrl:
                                  'https://git.corp.internal/org/nested/app/-/merge_requests/88',
                                state: 'opened',
                                draft: false,
                                sourceBranch: 'feat/other',
                                sourceProject: { fullPath: 'contributor/app' },
                                updatedAt: '2026-01-01T00:00:00Z',
                                diffHeadSha: 'fork-sha',
                                conflicts: false,
                                detailedMergeStatus: 'mergeable',
                              },
                            ],
                          },
                          dMerged: { nodes: [] },
                          dClosed: { nodes: [] },
                        }
                      : {}),
                  },
                },
              }),
              {
                status: 200,
                headers: { 'ratelimit-limit': '2000', 'ratelimit-remaining': '1990' },
              }
            );
          }
          restUrls.push(href);
          return new Response(
            JSON.stringify({
              iid: 31,
              web_url: 'https://git.corp.internal/org/nested/app/-/merge_requests/31',
              state: 'opened',
              draft: false,
              source_branch: 'feat/unchecked',
              updated_at: '2026-01-01T00:00:01Z',
              sha: 'sha-31',
              has_conflicts: false,
              detailed_merge_status: 'mergeable',
              head_pipeline: { status: 'success', sha: 'sha-31' },
            }),
            { status: 200 }
          );
        }) as typeof fetch,
      })
    );

    const instance = { id: 'gitlab:git.corp.internal', baseUrl: 'https://git.corp.internal' };
    const outcome = await transport.executeBatch({
      instance,
      repoPath: 'org/nested/app',
      token: 'glpat-test',
      statusIids: [31],
      discoveryBranches: ['feat/other'],
    });

    expect(outcome.kind).toBe('success');
    // Stripped optional field + split on complexity + cached numeric project ID for nudge.
    expect(graphqlQueries).toHaveLength(4);
    expect(graphqlQueries[1]).not.toContain('autoMergeStrategy');
    expect(restUrls).toEqual([
      'https://git.corp.internal/api/v4/projects/909/merge_requests/31?with_merge_status_recheck=true',
    ]);
    expect(transport.resolveProjectApiBase(instance, 'org/nested/app')).toBe(
      'https://git.corp.internal/api/v4/projects/909'
    );
    if (outcome.kind === 'success') {
      expect(outcome.batch.pullRequests[0]?.pr).toMatchObject({
        number: 31,
        mergeState: 'c',
      });
      // Fork MR from `contributor/app` with matching branch name must be ignored by same-repo discovery.
      expect(outcome.batch.discoveries[0]).toEqual({
        branch: 'feat/other',
        prs: [],
        ok: true,
      });
    }

    // Immediate second poll within cooldown must NOT fire another recheck nudge.
    now += 30_000;
    await transport.executeBatch({
      instance,
      repoPath: 'org/nested/app',
      token: 'glpat-test',
      statusIids: [31],
      discoveryBranches: [],
    });
    expect(restUrls).toHaveLength(1);

    // Numeric project ID cache expires after its 10-minute TTL.
    now += 10 * 60_000;
    expect(transport.resolveProjectApiBase(instance, 'org/nested/app')).toBe(
      'https://git.corp.internal/api/v4/projects/org%2Fnested%2Fapp'
    );
  });

  it('handles Fork MR branch checks/deletes, gated Merge Train 405 retry, external commit statuses, and PAT scope checks', async () => {
    const requests: Array<{ method: string; url: string; body?: unknown }> = [];
    let mergeAttempts = 0;
    let mrStateForMerge: Record<string, unknown> = {
      id: 900,
      iid: 9,
      title: 'Fork MR',
      state: 'merged',
      source_branch: 'feat/from-fork',
      target_branch: 'main',
      source_project_id: 777,
      target_project_id: 100,
      diff_refs: { base_sha: 'b0', head_sha: 'h9' },
      head_pipeline: { id: 55, status: 'failed' },
    };
    let mergeTrainsEnabled = true;

    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      const href = String(url);
      const method = init?.method ?? 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      requests.push({ method, url: href, body });

      if (href.endsWith('/api/v4/version')) {
        return new Response(JSON.stringify({ version: '17.6.0' }), { status: 200 });
      }
      if (href.endsWith('/api/v4/user')) {
        const auth = new Headers(init?.headers).get('Authorization');
        if (auth === 'Bearer bad-scope-token') {
          return new Response(JSON.stringify({ error: 'insufficient_scope' }), {
            status: 403,
            headers: { 'www-authenticate': 'Bearer error="insufficient_scope"' },
          });
        }
        return new Response(JSON.stringify({ id: 7, username: 'alice' }), { status: 200 });
      }
      if (href.endsWith('/api/v4/personal_access_tokens/self')) {
        const auth = new Headers(init?.headers).get('Authorization');
        if (auth === 'Bearer read-user-only-token') {
          return new Response(JSON.stringify({ scopes: ['read_user'] }), { status: 200 });
        }
        return new Response(JSON.stringify({ scopes: ['api'] }), { status: 200 });
      }
      if (href.endsWith('/api/v4/projects/org%2Fapp') && method === 'GET') {
        return new Response(JSON.stringify({ id: 100, merge_trains_enabled: mergeTrainsEnabled }), {
          status: 200,
        });
      }
      if (href.endsWith('/merge_requests/9') && method === 'GET') {
        return new Response(JSON.stringify(mrStateForMerge), { status: 200 });
      }
      if (href.includes('/pipelines/55/jobs')) {
        return new Response(JSON.stringify([{ id: 1, name: 'unit', status: 'success' }]), {
          status: 200,
        });
      }
      if (href.includes('/repository/commits/h9/statuses')) {
        return new Response(
          JSON.stringify([
            { id: 1, name: 'unit', status: 'success' }, // duplicate of native job
            {
              id: 150,
              name: 'branch-only-lint',
              status: 'failed',
              target_url: 'https://git.corp.internal/org/app/-/jobs/150',
            }, // internal GitLab CI job from another pipeline — must be ignored
            { id: 200, name: 'jenkins/e2e', status: 'failed', target_url: 'https://ci.corp/200' },
          ]),
          { status: 200 }
        );
      }
      if (href.includes('/api/v4/projects/777/repository/branches/feat%2Ffrom-fork')) {
        return new Response(method === 'DELETE' ? null : '{}', {
          status: method === 'DELETE' ? 204 : 200,
        });
      }
      if (href.endsWith('/merge_requests/9/merge') && method === 'PUT') {
        mergeAttempts += 1;
        if (body?.auto_merge === true) {
          return new Response(
            JSON.stringify({ iid: 9, state: 'opened', auto_merge_enabled: true }),
            { status: 200 }
          );
        }
        return new Response(JSON.stringify({ message: 'Method Not Allowed' }), { status: 405 });
      }
      return new Response(JSON.stringify([]), { status: 200 });
    }) as typeof fetch;

    const service = track(
      new GitHostService({
        dataDir: createTempDir(),
        store: { readGlabConfigText: () => null, env: {} },
        transport: { fetchImpl },
      })
    );
    await service.upsertInstance({
      kind: 'gitlab',
      baseUrl: 'https://git.corp.internal',
      token: 'glpat-ok',
    });

    // Insufficient scope 403 and `read_user`-only PAT both map to unauthenticated with scope guidance.
    for (const token of ['bad-scope-token', 'read-user-only-token']) {
      const res = await handleMachineGitHostControl(
        {
          action: 'test',
          input: { kind: 'gitlab', baseUrl: 'https://git.corp.internal', token },
        },
        service
      );
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.testResult?.status).toBe('unauthenticated');
        expect(res.testResult?.error).toContain('scopes');
      }
    }

    const remoteRepo = {
      provider: 'gitlab' as const,
      baseUrl: 'https://git.corp.internal',
      repoPath: 'org/app',
    };

    // Fork MR details check branch existence on source_project_id (777), include external CI checks,
    // and ignore internal branch-pipeline `/-/jobs/` entries from `/commits/:sha/statuses`.
    const details = await handleMachineGitHostControl(
      { action: 'mr-get-details', remoteRepo, mrNumber: 9 },
      service
    );
    expect(details.ok).toBe(true);
    if (details.ok) {
      expect(details.mrDetails?.branchExists).toBe(true);
      expect(details.mrDetails?.checkRuns.runs.map((r) => r.name)).toEqual(['unit', 'jenkins/e2e']);
      expect(details.mrDetails?.checkRuns.conclusion).toBe('failure');
    }

    // Fork MR delete-branch targets source_project_id (777), never target repo.
    const deleted = await handleMachineGitHostControl(
      {
        action: 'mr-action',
        remoteRepo,
        mrNumber: 9,
        mrAction: { kind: 'delete-branch', branch: 'feat/from-fork' },
      },
      service
    );
    expect(deleted.ok).toBe(true);
    expect(
      requests.some(
        (r) =>
          r.method === 'DELETE' &&
          r.url ===
            'https://git.corp.internal/api/v4/projects/777/repository/branches/feat%2Ffrom-fork'
      )
    ).toBe(true);

    // 405 on a Draft / unapproved MR must NOT silently arm `auto_merge: true`.
    mrStateForMerge = {
      ...mrStateForMerge,
      state: 'opened',
      draft: true,
      detailed_merge_status: 'draft_status',
    };
    const draftMerge = await handleMachineGitHostControl(
      {
        action: 'mr-action',
        remoteRepo,
        mrNumber: 9,
        mrAction: { kind: 'merge', method: 'merge' },
      },
      service
    );
    expect(draftMerge.ok).toBe(false);
    expect(mergeAttempts).toBe(1);

    // 405 on a ready MR in a Merge Train project retries with `auto_merge: true` and returns `queued: true`.
    mrStateForMerge = {
      ...mrStateForMerge,
      state: 'opened',
      draft: false,
      has_conflicts: false,
      detailed_merge_status: 'mergeable',
    };
    mergeTrainsEnabled = true;
    const queuedMerge = await handleMachineGitHostControl(
      {
        action: 'mr-action',
        remoteRepo,
        mrNumber: 9,
        mrAction: { kind: 'merge', method: 'merge' },
      },
      service
    );
    expect(queuedMerge.ok).toBe(true);
    if (queuedMerge.ok) {
      expect(queuedMerge.mrAction?.merged).toBe(false);
      expect(queuedMerge.mrAction?.queued).toBe(true);
    }
    const mergeCalls = requests.filter((r) => r.url.endsWith('/merge_requests/9/merge'));
    expect(mergeCalls).toHaveLength(3);
    expect(mergeCalls[1]?.body).toEqual({ squash: false });
    expect(mergeCalls[2]?.body).toEqual({
      squash: false,
      auto_merge: true,
      merge_when_pipeline_succeeds: true,
    });
  });

  it('paginates MR /diffs and /commits via x-next-page, downgrades to per_page=20 on 500 without losing commits, and keeps persistent 500s bounded', async () => {
    const all34 = Array.from({ length: 34 }, (_, i) => ({
      old_path: `src/file-${i + 1}.ts`,
      new_path: `src/file-${i + 1}.ts`,
      diff: `@@ -1 +1 @@\n-old\n+new\n`,
    }));
    let mode: '500-on-100' | 'paginated-100' | 'persistent-500' = '500-on-100';
    let changesCalled = false;

    const paginate = (items: unknown[], url: string, pageSizeOverride?: number) => {
      const parsed = new URL(url);
      const perPage = pageSizeOverride ?? Number(parsed.searchParams.get('per_page') ?? '20');
      const page = Number(parsed.searchParams.get('page') ?? '1');
      const slice = items.slice((page - 1) * perPage, page * perPage);
      const hasNext = page * perPage < items.length;
      return new Response(JSON.stringify(slice), {
        status: 200,
        headers: hasNext ? { 'x-next-page': String(page + 1) } : {},
      });
    };

    const transport = track(
      new GitLabTransport({
        fetchImpl: (async (url: string | URL | Request) => {
          const href = String(url);
          if (href.endsWith('/merge_requests/18')) {
            return new Response(
              JSON.stringify({ diff_refs: { base_sha: 'base18', head_sha: 'head18' } }),
              { status: 200 }
            );
          }
          if (href.includes('/merge_requests/18/commits')) {
            const page = Number(new URL(href).searchParams.get('page') ?? '1');
            return page === 1
              ? new Response(JSON.stringify([{ id: 'c2', title: 'Second', parent_ids: ['c1'] }]), {
                  status: 200,
                  headers: { 'x-next-page': '2' },
                })
              : new Response(
                  JSON.stringify([{ id: 'c1', title: 'First', parent_ids: ['base18'] }]),
                  { status: 200 }
                );
          }
          if (href.includes('/merge_requests/18/diffs')) {
            const perPage = Number(new URL(href).searchParams.get('per_page') ?? '20');
            if (mode === 'persistent-500' || (mode === '500-on-100' && perPage === 100)) {
              return new Response(JSON.stringify({ message: '500 Internal Server Error' }), {
                status: 500,
              });
            }
            return paginate(all34, href, mode === 'paginated-100' ? 20 : undefined);
          }
          if (href.includes('/repository/commits/c2/diff')) {
            if (new URL(href).searchParams.get('per_page') === '100') {
              return new Response('', { status: 500 });
            }
            return new Response(JSON.stringify(all34.slice(0, 2)), { status: 200 });
          }
          if (href.includes('/merge_requests/18/changes')) {
            changesCalled = true;
            return new Response(JSON.stringify({ changes: [] }), { status: 200 });
          }
          return new Response(JSON.stringify([]), { status: 200 });
        }) as typeof fetch,
      })
    );
    const auth = {
      instance: {
        id: 'gitlab:git.corp.internal',
        kind: 'gitlab' as const,
        baseUrl: 'https://git.corp.internal',
        authMode: 'pat' as const,
      },
      token: 'tok',
      repoPath: 'org/app',
      mrNumber: 18,
    };

    const downgraded = await fetchGitLabMrChanges(transport, {
      ...auth,
      selection: { type: 'all' },
    });
    expect(downgraded.files).toHaveLength(34);
    expect(downgraded.commits.map((c) => c.sha)).toEqual(['c1', 'c2']);
    expect(changesCalled).toBe(false);

    mode = 'paginated-100';
    const paginated = await fetchGitLabMrChanges(transport, {
      ...auth,
      selection: { type: 'all' },
    });
    expect(paginated.files).toHaveLength(34);

    const singleCommit = await fetchGitLabMrChanges(transport, {
      ...auth,
      selection: { type: 'commit', sha: 'c2' },
    });
    expect(singleCommit.files).toHaveLength(2);

    mode = 'persistent-500';
    await expect(
      fetchGitLabMrChanges(transport, { ...auth, selection: { type: 'all' } })
    ).rejects.toThrow();
    expect(changesCalled).toBe(false);
  });

  it('fingerprints /api/v4/version responses and matches non-GitLab public host rules without network I/O', () => {
    const classify = (status: number, bodyText: string, headers: Record<string, string> = {}) =>
      classifyGitLabVersionResponse({ status, headers: new Headers(headers), bodyText });

    // Confirmed GitLab responses
    expect(classify(200, JSON.stringify({ version: '17.9.0-ee' }))).toEqual({
      kind: 'gitlab-version',
      serverVersion: '17.9.0-ee',
    });
    expect(classify(401, JSON.stringify({ message: '401 Unauthorized' }))).toEqual({
      kind: 'gitlab-auth-required',
      status: 401,
    });
    expect(classify(403, JSON.stringify({ message: 'denied' }), { 'x-gitlab-meta': '{}' })).toEqual(
      { kind: 'gitlab-auth-required', status: 403 }
    );
    expect(classify(401, 'denied', { 'set-cookie': '_gitlab_session=abc; Path=/' })).toEqual({
      kind: 'gitlab-auth-required',
      status: 401,
    });

    // Non-GitLab responses (HTML login, Codeup error envelope, generic 401, 404) vs transient 5xx
    expect(classify(200, '<html>Login</html>', { 'content-type': 'text/html' }).kind).toBe(
      'not-gitlab'
    );
    expect(classify(200, JSON.stringify({ status: 'ok' })).kind).toBe('not-gitlab');
    expect(classify(401, JSON.stringify({ errorCode: 'Unauthorized', success: false })).kind).toBe(
      'not-gitlab'
    );
    expect(classify(401, JSON.stringify({ message: 'Unauthorized' })).kind).toBe('not-gitlab');
    expect(classify(404, 'Not Found').kind).toBe('not-gitlab');
    expect(classify(503, 'Service Unavailable').kind).toBe('http-error');

    // Non-GitLab public host filter covers apex, www., and suffix subdomains without blocking self-hosted hosts
    expect(isSkippedNonGitLabHost('codeup.aliyun.com')).toBe(true);
    expect(isSkippedNonGitLabHost('www.codeup.aliyun.com')).toBe(true);
    expect(isSkippedNonGitLabHost('ent.codeup.aliyun.com')).toBe(true);
    expect(isSkippedNonGitLabHost('e.coding.net')).toBe(true);
    expect(isSkippedNonGitLabHost('git.corp.internal')).toBe(false);
  });

  it('drops inferred non-GitLab remotes during discovery while retaining explicit sources and verified GitLab hosts', async () => {
    const probedUrls: string[] = [];
    const service = track(
      new GitHostService({
        dataDir: createTempDir(),
        env: { GITLAB_HOST: 'https://misconfigured-env.internal' },
        store: {
          readGlabConfigText: () => null,
          fetchGlabCliToken: async () => ({ outcome: 'missing' }),
        },
        discovery: {
          readSshConfigText: () => '',
          readRemoteUrls: async (rootPath) => {
            if (rootPath === '/repos/codeup') return ['git@codeup.aliyun.com:org/app.git'];
            if (rootPath === '/repos/non-gitlab')
              return ['https://codeup.corp.internal/org/app.git'];
            if (rootPath === '/repos/gitlab') return ['https://git.corp.internal/org/app.git'];
            return [];
          },
        },
        transport: {
          fetchImpl: (async (url: string | URL | Request) => {
            const href = String(url);
            probedUrls.push(href);
            if (href === 'https://git.corp.internal/api/v4/version') {
              return new Response(JSON.stringify({ message: '401 Unauthorized' }), { status: 401 });
            }
            return new Response('<html>Login</html>', {
              status: 200,
              headers: { 'content-type': 'text/html' },
            });
          }) as typeof fetch,
        },
      })
    );

    const discovered = await handleMachineGitHostControl(
      { action: 'discover', probe: true },
      service,
      {
        listLocalProjects: async () => [
          { name: 'codeup', rootPath: '/repos/codeup' },
          { name: 'non-gitlab', rootPath: '/repos/non-gitlab' },
          { name: 'gitlab', rootPath: '/repos/gitlab' },
        ],
      }
    );
    expect(discovered.ok).toBe(true);
    if (!discovered.ok) return;

    // Known non-GitLab public host is never probed; inferred non-GitLab private host is dropped;
    // explicit GITLAB_HOST is retained as unreachable so misconfiguration stays visible.
    expect(probedUrls.some((u) => u.includes('codeup.aliyun.com'))).toBe(false);
    const byUrl = new Map((discovered.discovered ?? []).map((item) => [item.baseUrl, item]));
    expect([...byUrl.keys()].sort()).toEqual([
      'https://git.corp.internal',
      'https://misconfigured-env.internal',
    ]);
    expect(byUrl.get('https://git.corp.internal')?.probeStatus).toBe('gitlab-auth-required');
    expect(byUrl.get('https://misconfigured-env.internal')?.probeStatus).toBe('unreachable');
  });

  it('resolves SSH aliases and SSH remotes onto configured manual HTTP, custom-port, and sshHosts instances instead of fabricating unreachable HTTPS duplicates', async () => {
    const probedUrls: string[] = [];
    const service = track(
      new GitHostService({
        dataDir: createTempDir(),
        env: {},
        store: {
          readGlabConfigText: () => null,
          fetchGlabCliToken: async () => ({ outcome: 'missing' }),
        },
        discovery: {
          readSshConfigText: () => `
Host gitlab-corp
  HostName git.example.test
Host gitlab-ssh-alias
  HostName gitlab-ssh.corp.internal
`,
          readRemoteUrls: async (rootPath) => {
            if (rootPath === '/repos/app') return ['git@git.example.test:team/app.git'];
            if (rootPath === '/repos/web') return ['git@gitlab-corp:team/web.git'];
            if (rootPath === '/repos/port')
              return ['ssh://git@git-port.example.test:2222/team/port.git'];
            if (rootPath === '/repos/core') return ['git@gitlab-ssh.corp.internal:team/core.git'];
            return [];
          },
        },
        transport: {
          fetchImpl: (async (url: string | URL | Request) => {
            const href = String(url);
            probedUrls.push(href);
            if (
              href.startsWith('http://git.example.test/') ||
              href.startsWith('http://git-port.example.test:8080/gitlab/') ||
              href.startsWith('https://git-web.corp.internal/')
            ) {
              return makeGitLabProbeFetch({ version: '17.8.0', id: 9, username: 'alice' })(url);
            }
            throw new TypeError(`unexpected probe for ${href}`);
          }) as typeof fetch,
        },
      })
    );

    await service.upsertInstance({
      kind: 'gitlab',
      baseUrl: 'http://git.example.test',
      token: 'glpat-http-only',
    });
    await service.upsertInstance({
      kind: 'gitlab',
      baseUrl: 'http://git-port.example.test:8080/gitlab',
      token: 'glpat-http-port',
    });
    await service.upsertInstance({
      kind: 'gitlab',
      baseUrl: 'https://git-web.corp.internal',
      sshHosts: ['gitlab-ssh.corp.internal'],
      token: 'glpat-separate-ssh',
    });

    const localProjects = [
      { name: 'app', rootPath: '/repos/app' },
      { name: 'web', rootPath: '/repos/web' },
      { name: 'port', rootPath: '/repos/port' },
      { name: 'core', rootPath: '/repos/core' },
    ];
    probedUrls.length = 0;

    const discovered = await handleMachineGitHostControl(
      { action: 'discover', probe: true },
      service,
      { listLocalProjects: async () => localProjects }
    );
    expect(discovered.ok).toBe(true);
    if (!discovered.ok) return;

    const byUrl = new Map((discovered.discovered ?? []).map((item) => [item.baseUrl, item]));
    expect([...byUrl.keys()].sort()).toEqual([
      'http://git-port.example.test:8080/gitlab',
      'http://git.example.test',
      'https://git-web.corp.internal',
    ]);
    expect(probedUrls.some((u) => u.startsWith('https://git.example.test/'))).toBe(false);
    expect(probedUrls.some((u) => u.startsWith('https://git-port.example.test/'))).toBe(false);
    expect(probedUrls.some((u) => u.startsWith('https://gitlab-ssh.corp.internal/'))).toBe(false);

    expect(byUrl.get('http://git.example.test')).toMatchObject({
      id: 'gitlab:http://git.example.test',
      alreadyConfigured: true,
      probeStatus: 'gitlab-ready',
      sshHosts: ['gitlab-corp'],
      projectNames: ['app', 'web'],
    });
    expect(byUrl.get('http://git-port.example.test:8080/gitlab')).toMatchObject({
      id: 'gitlab:http://git-port.example.test:8080/gitlab',
      alreadyConfigured: true,
      probeStatus: 'gitlab-ready',
      sshHosts: [],
      projectNames: ['port'],
    });
    expect(byUrl.get('https://git-web.corp.internal')).toMatchObject({
      id: 'gitlab:git-web.corp.internal',
      alreadyConfigured: true,
      probeStatus: 'gitlab-ready',
      sshHosts: ['gitlab-ssh-alias', 'gitlab-ssh.corp.internal'],
      projectNames: ['core'],
    });

    // Adding and then removing an explicit HTTPS entry for the same host must not cause
    // SSH discovery to re-fabricate https://git.example.test on subsequent rescans.
    await handleMachineGitHostControl(
      { action: 'upsert', input: { kind: 'gitlab', baseUrl: 'https://git.example.test' } },
      service
    );
    await handleMachineGitHostControl(
      { action: 'remove', instanceId: 'gitlab:git.example.test' },
      service
    );
    const afterRemove = await handleMachineGitHostControl(
      { action: 'discover', probe: true },
      service,
      { listLocalProjects: async () => localProjects }
    );
    expect(afterRemove.ok).toBe(true);
    if (!afterRemove.ok) return;
    expect(
      afterRemove.discovered?.some((item) => item.baseUrl === 'https://git.example.test')
    ).toBe(false);
  });

  it('reuses explicit HTTP discovery sources for scheme-less SSH references while preserving explicit dual-protocol remotes', async () => {
    const service = track(
      new GitHostService({
        dataDir: createTempDir(),
        env: {},
        store: {
          readGlabConfigText: () => null,
          fetchGlabCliToken: async () => ({ outcome: 'missing' }),
        },
        discovery: {
          readSshConfigText: () => `
Host gitlab-http
  HostName http-only.example.test
`,
          readRemoteUrls: async (rootPath) => {
            if (rootPath === '/repos/http-repo')
              return ['http://http-only.example.test/team/a.git'];
            if (rootPath === '/repos/ssh-repo') return ['git@http-only.example.test:team/b.git'];
            if (rootPath === '/repos/dual-http') return ['http://dual.example.test/team/c.git'];
            if (rootPath === '/repos/dual-https') return ['https://dual.example.test/team/d.git'];
            return [];
          },
        },
        transport: {
          fetchImpl: (async () =>
            new Response(JSON.stringify({ version: '17.8.0' }), { status: 200 })) as typeof fetch,
        },
      })
    );

    const discovered = await handleMachineGitHostControl(
      { action: 'discover', probe: false },
      service,
      {
        listLocalProjects: async () => [
          { name: 'http-repo', rootPath: '/repos/http-repo' },
          { name: 'ssh-repo', rootPath: '/repos/ssh-repo' },
          { name: 'dual-http', rootPath: '/repos/dual-http' },
          { name: 'dual-https', rootPath: '/repos/dual-https' },
        ],
      }
    );
    expect(discovered.ok).toBe(true);
    if (!discovered.ok) return;

    const byUrl = new Map((discovered.discovered ?? []).map((item) => [item.baseUrl, item]));
    expect([...byUrl.keys()].sort()).toEqual([
      'http://dual.example.test',
      'http://http-only.example.test',
      'https://dual.example.test',
    ]);
    expect(byUrl.get('http://http-only.example.test')).toMatchObject({
      projectNames: ['http-repo', 'ssh-repo'],
      sshHosts: ['gitlab-http'],
    });
  });

  it('extracts active GitLab environment URLs for an MR, filters stopped/unsafe URLs, degrades on 403, and rethrows 401', async () => {
    let deploymentsStatus = 200;
    let userCalls = 0;

    const fetchImpl = (async (url: string | URL | Request) => {
      const href = String(url);
      if (href.endsWith('/api/v4/user')) {
        userCalls += 1;
        return new Response(JSON.stringify({ id: 42, username: 'alice' }), { status: 200 });
      }
      if (href.endsWith('/merge_requests/14')) {
        return new Response(
          JSON.stringify({
            id: 1400,
            iid: 14,
            title: 'Preview app MR',
            state: 'opened',
            draft: false,
            source_branch: 'feat/preview',
            target_branch: 'main',
            source_project_id: 10,
            target_project_id: 10,
            diff_refs: { base_sha: 'base14', head_sha: 'head14' },
            head_pipeline: { id: 800, sha: 'head14', status: 'success', project_id: 10 },
          }),
          { status: 200 }
        );
      }
      if (href.includes('/pipelines/800/jobs')) {
        return new Response(
          JSON.stringify([
            {
              id: 801,
              name: 'deploy_review',
              status: 'success',
              stage: 'deploy',
              web_url: 'https://git.corp.internal/org/app/-/jobs/801',
            },
          ]),
          { status: 200 }
        );
      }
      if (href.includes('/deployments?')) {
        if (deploymentsStatus !== 200) {
          return new Response(JSON.stringify({ message: 'error' }), { status: deploymentsStatus });
        }
        return new Response(
          JSON.stringify([
            // Unrelated MR deployment — must not match.
            {
              id: 99,
              sha: 'other-sha',
              ref: 'feat/other',
              status: 'success',
              environment: {
                id: 90,
                name: 'review/other',
                external_url: 'https://other.preview.example.com',
              },
              deployable: { id: 999, pipeline: { id: 999 } },
            },
            // Newer canceled deployment for env 11 — must be skipped in favor of the earlier success below.
            {
              id: 98,
              sha: 'head14',
              ref: 'feat/preview',
              status: 'canceled',
              environment: {
                id: 11,
                name: 'review/feat-preview',
                external_url: 'https://stale.preview.example.com',
              },
              deployable: { id: 801, pipeline: { id: 800 } },
            },
            // Active deployment matched by head pipeline; /environments/11 refreshes its external_url.
            {
              id: 97,
              sha: 'head14',
              ref: 'feat/preview',
              status: 'success',
              updated_at: '2026-12-01T10:00:00Z',
              environment: {
                id: 11,
                name: 'review/feat-preview',
                external_url: 'https://old.preview.example.com',
              },
              deployable: { id: 801, pipeline: { id: 800 } },
            },
            // Stopped environment — must be excluded after /environments/12 check.
            {
              id: 96,
              sha: 'head14',
              ref: 'feat/preview',
              status: 'success',
              environment: {
                id: 12,
                name: 'review/stopped',
                external_url: 'https://stopped.preview.example.com',
              },
              deployable: { id: 802, pipeline: { id: 800 } },
            },
            // Malicious non-http(s) URL — must be rejected.
            {
              id: 95,
              sha: 'head14',
              ref: 'feat/preview',
              status: 'success',
              environment: {
                id: 13,
                name: 'review/xss',
                external_url: 'javascript:alert(1)',
              },
              deployable: { id: 803, pipeline: { id: 800 } },
            },
          ]),
          { status: 200 }
        );
      }
      if (href.endsWith('/environments/11')) {
        return new Response(
          JSON.stringify({
            id: 11,
            name: 'review/feat-preview',
            state: 'available',
            external_url: 'https://feat-preview.example.com/app',
          }),
          { status: 200 }
        );
      }
      if (href.endsWith('/environments/12')) {
        return new Response(
          JSON.stringify({
            id: 12,
            name: 'review/stopped',
            state: 'stopped',
            external_url: 'https://stopped.preview.example.com',
          }),
          { status: 200 }
        );
      }
      if (href.endsWith('/environments/13')) {
        return new Response(
          JSON.stringify({
            id: 13,
            name: 'review/xss',
            state: 'available',
            external_url: 'javascript:alert(1)',
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify([]), { status: 200 });
    }) as typeof fetch;

    const service = track(
      new GitHostService({
        dataDir: createTempDir(),
        store: { readGlabConfigText: () => null, env: {} },
        transport: { fetchImpl },
      })
    );
    await service.upsertInstance({
      kind: 'gitlab',
      baseUrl: 'https://git.corp.internal',
      token: 'glpat-ok',
    });

    const remoteRepo = {
      provider: 'gitlab' as const,
      baseUrl: 'https://git.corp.internal',
      repoPath: 'org/app',
    };

    const details = await handleMachineGitHostControl(
      { action: 'mr-get-details', remoteRepo, mrNumber: 14 },
      service
    );
    expect(details.ok).toBe(true);
    if (details.ok) {
      expect(details.mrDetails?.environments).toEqual([
        {
          id: 11,
          name: 'review/feat-preview',
          url: 'https://feat-preview.example.com/app',
          status: 'success',
          updatedAt: '2026-12-01T10:00:00Z',
        },
      ]);
    }

    // Forbidden deployments endpoint degrades gracefully without failing MR details.
    deploymentsStatus = 403;
    const forbidden = await handleMachineGitHostControl(
      { action: 'mr-get-details', remoteRepo, mrNumber: 14 },
      service
    );
    expect(forbidden.ok).toBe(true);
    if (forbidden.ok) {
      expect(forbidden.mrDetails?.environments).toBeUndefined();
    }

    // 401 on /deployments propagates so expired credentials are invalidated.
    const callsBefore401 = userCalls;
    deploymentsStatus = 401;
    const unauthorized = await handleMachineGitHostControl(
      { action: 'mr-get-details', remoteRepo, mrNumber: 14 },
      service
    );
    expect(unauthorized.ok).toBe(false);
    deploymentsStatus = 200;
    const recovered = await handleMachineGitHostControl(
      { action: 'mr-get-details', remoteRepo, mrNumber: 14 },
      service
    );
    expect(recovered.ok).toBe(true);
    expect(userCalls).toBeGreaterThan(callsBefore401);
  });
});

describe('machine/git-host-control v3 PR and MR listing', () => {
  it('enforces machine-owner opt-in, caches and retries local gh token on 401, and redacts token from errors', async () => {
    const dataDir = createTempDir();
    let now = 1_700_000_000_000;
    let harvestCalls = 0;
    let currentToken = 'gho_secret_stale_token_1';
    let fetchCalls = 0;

    const samplePr: RemotePullRequestSummary = {
      key: 'https://github.com/lodyai/private-repo/pull/42',
      provider: 'github',
      baseUrl: 'https://github.com',
      repoFullName: 'LodyAI/private-repo',
      repoKey: 'github:lodyai/private-repo',
      number: 42,
      url: 'https://github.com/LodyAI/private-repo/pull/42',
      title: 'feat: local gh PR overview',
      status: 'open',
      displayStatus: 'open',
      authorLogin: 'alice',
      headRefName: 'feat/local-gh',
      baseRefName: 'main',
      updatedAtMs: now - 60_000,
      ci: 's',
      merge: 'c',
      reviewDecision: 'APPROVED',
    };

    const service = track(
      new GitHostService({
        dataDir,
        nowMs: () => now,
        harvestGitHubToken: async () => {
          harvestCalls += 1;
          return { outcome: 'token', token: currentToken };
        },
        fetchGitHubRepoPullRequests: async (token, repoFullName) => {
          fetchCalls += 1;
          if (repoFullName === 'LodyAI/forbidden-repo') {
            throw new GitHubPermissionError('Repository not accessible');
          }
          if (repoFullName === 'LodyAI/leaky-error') {
            throw new Error(`Upstream rejected bearer ${token}`);
          }
          if (token === 'gho_secret_stale_token_1') {
            currentToken = 'gho_secret_fresh_token_2';
            throw new GitHubAuthError('Bad credentials');
          }
          return [samplePr];
        },
      })
    );

    // Fail closed when allowMachineOwnerGitHubCredentials is omitted or false.
    const deniedOmitted = await handleMachineGitHostControl(
      { action: 'list-github-prs', repoFullName: 'LodyAI/private-repo' },
      service
    );
    expect(deniedOmitted).toEqual({
      type: 'machine/git-host-control',
      ok: false,
      error: 'Verified machine owner required',
    });
    const deniedFalse = await handleMachineGitHostControl(
      { action: 'list-github-prs', repoFullName: 'LodyAI/private-repo' },
      service,
      { allowMachineOwnerGitHubCredentials: false }
    );
    expect(deniedFalse.ok).toBe(false);
    expect(harvestCalls).toBe(0);

    // Owner call hits stale token -> 401 -> invalidates & re-harvests fresh token -> succeeds.
    const ownerRes = await handleMachineGitHostControl(
      { action: 'list-github-prs', repoFullName: 'LodyAI/private-repo', states: 'open', limit: 20 },
      service,
      { allowMachineOwnerGitHubCredentials: true }
    );
    expect(ownerRes).toEqual({
      type: 'machine/git-host-control',
      ok: true,
      pullRequests: [samplePr],
    });
    expect(harvestCalls).toBe(2);
    expect(fetchCalls).toBe(2);

    // Second call within 60s reuses cached fresh token without re-harvesting.
    now += 30_000;
    const cachedRes = await handleMachineGitHostControl(
      { action: 'list-github-prs', repoFullName: 'LodyAI/private-repo' },
      service,
      { allowMachineOwnerGitHubCredentials: true }
    );
    expect(cachedRes.ok && cachedRes.pullRequests).toHaveLength(1);
    expect(harvestCalls).toBe(2);

    // Permission error degrades cleanly to pullRequestsUnavailableReason.
    const forbidden = await handleMachineGitHostControl(
      { action: 'list-github-prs', repoFullName: 'LodyAI/forbidden-repo' },
      service,
      { allowMachineOwnerGitHubCredentials: true }
    );
    expect(forbidden).toEqual({
      type: 'machine/git-host-control',
      ok: true,
      pullRequests: [],
      pullRequestsUnavailableReason: 'permission_denied',
    });

    // Unexpected errors must never echo the ambient gh token back across RPC.
    const leaky = await handleMachineGitHostControl(
      { action: 'list-github-prs', repoFullName: 'LodyAI/leaky-error' },
      service,
      { allowMachineOwnerGitHubCredentials: true }
    );
    expect(leaky.ok).toBe(false);
    if (!leaky.ok) {
      expect(leaky.error).not.toContain('gho_secret_fresh_token_2');
      expect(leaky.error).toContain('[REDACTED]');
    }
  });

  it('reports structured unavailable reasons when gh CLI is missing or unauthenticated', async () => {
    const dataDir = createTempDir();
    const missingService = track(
      new GitHostService({
        dataDir,
        harvestGitHubToken: async () => ({ outcome: 'gh_missing' }),
      })
    );
    expect(
      await handleMachineGitHostControl(
        { action: 'list-github-prs', repoFullName: 'LodyAI/Lody' },
        missingService,
        { allowMachineOwnerGitHubCredentials: true }
      )
    ).toEqual({
      type: 'machine/git-host-control',
      ok: true,
      pullRequests: [],
      pullRequestsUnavailableReason: 'gh_missing',
    });

    const unauthedService = track(
      new GitHostService({
        dataDir,
        harvestGitHubToken: async () => ({ outcome: 'gh_not_authenticated' }),
      })
    );
    expect(
      await handleMachineGitHostControl(
        { action: 'list-github-prs', repoFullName: 'LodyAI/Lody' },
        unauthedService,
        { allowMachineOwnerGitHubCredentials: true }
      )
    ).toEqual({
      type: 'machine/git-host-control',
      ok: true,
      pullRequests: [],
      pullRequestsUnavailableReason: 'gh_not_authenticated',
    });

    // Coalesces concurrent gh harvests and recovers quickly after negative TTL (5s).
    let now = 1_700_000_000_000;
    let harvestCount = 0;
    let authed = false;
    const recoveringService = track(
      new GitHostService({
        dataDir,
        nowMs: () => now,
        harvestGitHubToken: async () => {
          harvestCount += 1;
          await Promise.resolve();
          return authed
            ? { outcome: 'token', token: 'gho_recovered' }
            : { outcome: 'gh_not_authenticated' };
        },
        fetchGitHubRepoPullRequests: async () => [],
      })
    );
    const burst = await Promise.all([
      handleMachineGitHostControl(
        { action: 'list-github-prs', repoFullName: 'LodyAI/repo-a' },
        recoveringService,
        { allowMachineOwnerGitHubCredentials: true }
      ),
      handleMachineGitHostControl(
        { action: 'list-github-prs', repoFullName: 'LodyAI/repo-b' },
        recoveringService,
        { allowMachineOwnerGitHubCredentials: true }
      ),
    ]);
    expect(
      burst.every((res) => res.ok && res.pullRequestsUnavailableReason === 'gh_not_authenticated')
    ).toBe(true);
    expect(harvestCount).toBe(1);

    authed = true;
    now += 6_000;
    const afterLogin = await handleMachineGitHostControl(
      { action: 'list-github-prs', repoFullName: 'LodyAI/repo-a' },
      recoveringService,
      { allowMachineOwnerGitHubCredentials: true }
    );
    expect(afterLogin).toEqual({
      type: 'machine/git-host-control',
      ok: true,
      pullRequests: [],
    });
    expect(harvestCount).toBe(2);
  });

  it('lists GitLab merge requests on self-hosted subpaths with canonical CI/merge classifiers and 401 invalidation', async () => {
    const dataDir = createTempDir();
    let mrStatus = 200;
    let userCalls = 0;
    let lastRequestedUrl = '';

    const fetchImpl = (async (url: string | URL | Request) => {
      const href = String(url);
      if (href.endsWith('/api/v4/version')) {
        return new Response(JSON.stringify({ version: '17.4.0' }), { status: 200 });
      }
      if (href.endsWith('/api/v4/user')) {
        userCalls += 1;
        return new Response(JSON.stringify({ id: 7, username: 'bob' }), { status: 200 });
      }
      if (href.includes('/merge_requests?')) {
        lastRequestedUrl = href;
        if (mrStatus !== 200) {
          return new Response(JSON.stringify({ message: 'error' }), { status: mrStatus });
        }
        return new Response(
          JSON.stringify([
            {
              iid: 19,
              title: 'feat: self-hosted overview',
              state: 'opened',
              draft: false,
              work_in_progress: false,
              web_url: 'javascript:alert(1)',
              source_branch: 'feat/overview',
              target_branch: 'main',
              detailed_merge_status: 'conflict',
              has_conflicts: true,
              head_pipeline: { status: 'failed' },
              author: { username: 'bob', avatar_url: '/uploads/-/system/user/avatar/7/bob.png' },
              user_notes_count: 5,
              created_at: '2026-12-22T09:00:00Z',
              updated_at: '2026-12-23T11:15:00Z',
            },
            {
              iid: 18,
              title: 'WIP: legacy draft',
              state: 'opened',
              work_in_progress: true,
              web_url: 'https://evil.phishing.example/steal',
              source_branch: 'wip/legacy',
              target_branch: 'main',
              detailed_merge_status: 'draft_status',
              head_pipeline: { status: 'running' },
              author: { username: 'mallory', avatar_url: 'javascript:alert(2)' },
              updated_at: '2026-12-23T10:00:00Z',
            },
            {
              iid: 17,
              title: 'chore: already merged',
              state: 'merged',
              detailed_merge_status: 'mergeable',
              updated_at: '2026-12-21T08:00:00Z',
            },
          ]),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ data: { __typename: 'Query' } }), { status: 200 });
    }) as typeof fetch;

    const service = track(
      new GitHostService({
        dataDir,
        transport: { fetchImpl },
        store: { readGlabConfigText: () => null },
      })
    );

    const remoteRepo = {
      provider: 'gitlab' as const,
      baseUrl: 'https://git.corp.internal/gitlab',
      repoPath: 'team/sub/app',
    };

    // Before host is configured -> gitlab_unconfigured.
    const unconfigured = await handleMachineGitHostControl(
      { action: 'list-gitlab-mrs', remoteRepo },
      service
    );
    expect(unconfigured).toEqual({
      type: 'machine/git-host-control',
      ok: true,
      pullRequests: [],
      pullRequestsUnavailableReason: 'gitlab_unconfigured',
    });

    await service.upsertInstance({
      kind: 'gitlab',
      baseUrl: 'https://git.corp.internal/gitlab',
      token: 'glpat-subpath-ok',
    });

    const listed = await handleMachineGitHostControl(
      { action: 'list-gitlab-mrs', remoteRepo, states: 'all', limit: 25 },
      service
    );
    expect(lastRequestedUrl).toContain(
      'https://git.corp.internal/gitlab/api/v4/projects/team%2Fsub%2Fapp/merge_requests?'
    );
    expect(lastRequestedUrl).toContain('state=all');
    expect(lastRequestedUrl).toContain('per_page=25');
    expect(listed.ok).toBe(true);
    if (listed.ok) {
      expect(listed.pullRequests).toHaveLength(3);
      expect(listed.pullRequests?.[0]).toMatchObject({
        key: 'https://git.corp.internal/gitlab/team/sub/app/-/merge_requests/19',
        url: 'https://git.corp.internal/gitlab/team/sub/app/-/merge_requests/19',
        provider: 'gitlab',
        baseUrl: 'https://git.corp.internal/gitlab',
        repoFullName: 'team/sub/app',
        repoKey: remoteRepoKey(remoteRepo),
        number: 19,
        status: 'open',
        displayStatus: 'open',
        ci: 'f',
        merge: 'd',
        authorLogin: 'bob',
        authorAvatarUrl: 'https://git.corp.internal/uploads/-/system/user/avatar/7/bob.png',
        headRefName: 'feat/overview',
        baseRefName: 'main',
        commentCount: 5,
      });
      expect(listed.pullRequests?.[1]).toMatchObject({
        number: 18,
        url: 'https://git.corp.internal/gitlab/team/sub/app/-/merge_requests/18',
        status: 'draft',
        displayStatus: 'draft',
        ci: 'p',
        merge: null,
      });
      expect(listed.pullRequests?.[1]?.authorAvatarUrl).toBeUndefined();
      expect(listed.pullRequests?.[2]).toMatchObject({
        number: 17,
        status: 'merged',
        displayStatus: 'merged',
        merge: null,
      });
    }

    // 403 degrades to permission_denied.
    mrStatus = 403;
    expect(
      await handleMachineGitHostControl({ action: 'list-gitlab-mrs', remoteRepo }, service)
    ).toEqual({
      type: 'machine/git-host-control',
      ok: true,
      pullRequests: [],
      pullRequestsUnavailableReason: 'permission_denied',
    });

    // 401 returns gitlab_unauthenticated and invalidates the cached credential.
    const callsBefore401 = userCalls;
    mrStatus = 401;
    expect(
      await handleMachineGitHostControl({ action: 'list-gitlab-mrs', remoteRepo }, service)
    ).toEqual({
      type: 'machine/git-host-control',
      ok: true,
      pullRequests: [],
      pullRequestsUnavailableReason: 'gitlab_unauthenticated',
    });

    mrStatus = 200;
    const recovered = await handleMachineGitHostControl(
      { action: 'list-gitlab-mrs', remoteRepo },
      service
    );
    expect(recovered.ok && recovered.pullRequests).toHaveLength(3);
    expect(userCalls).toBeGreaterThan(callsBefore401);
  });

  it('serves github-pr-get-details, github-pr-get-changes, and github-pr-get-file-content strictly to the verified machine owner with 401 refresh retry', async () => {
    const dataDir = createTempDir();
    let tokenIndex = 0;
    const tokens = ['gho_stale_token', 'gho_fresh_token'];
    let detailCalls = 0;

    const service = track(
      new GitHostService({
        dataDir,
        store: { readGlabConfigText: () => null },
        harvestGitHubToken: async () => ({
          outcome: 'token',
          token: tokens[Math.min(tokenIndex++, tokens.length - 1)]!,
        }),
        githubPrApi: {
          fetchPullRequestDetails: async (_token, repoFullName, prNumber) => {
            detailCalls += 1;
            return {
              number: prNumber,
              nodeId: 'PR_661',
              title: `${repoFullName} #${prNumber}`,
              body: 'Details via local gh',
              state: 'open',
              merged: false,
              draft: false,
              htmlUrl: `https://github.com/${repoFullName}/pull/${prNumber}`,
              baseRef: 'main',
              baseSha: 'base-sha',
              headRef: 'feat/branch',
              headSha: 'head-sha',
              user: null,
              createdAt: '2026-12-01T00:00:00Z',
              updatedAt: '2026-12-01T00:00:00Z',
              mergedAt: null,
              closedAt: null,
              additions: 3,
              deletions: 1,
              changedFiles: 1,
              commits: 1,
              mergeable: true,
              mergeableState: 'clean',
              mergeQueue: {
                enabled: true,
                inQueue: true,
                mergeMethod: 'squash',
                entry: {
                  id: 'mq-661',
                  position: 1,
                  state: 'AWAITING_CHECKS',
                  headCommitSha: 'mq-sha',
                },
              },
            };
          },
          fetchPRReviewComments: async () => [],
          fetchPullRequestReviews: async () => [],
          fetchPRIssueComments: async () => [],
          fetchCheckRuns: async (token, _repo, ref) => {
            if (token === 'gho_stale_token') throw new GitHubAuthError('expired');
            return {
              status: 'completed',
              conclusion: 'success',
              total: ref === 'mq-sha' ? 2 : 1,
              runs: [],
            };
          },
          fetchPullRequestCommits: async () => [
            {
              sha: 'head-sha',
              message: 'feat: work',
              authorLogin: 'alice',
              authoredAt: '2026-12-01T00:00:00Z',
              htmlUrl: null,
              parentSha: 'base-sha',
            },
          ],
          compareCommits: async () => ({
            mergeBaseSha: 'base-sha',
            files: [
              {
                path: 'src/app.ts',
                previousPath: null,
                status: 'modified',
                additions: 3,
                deletions: 1,
                changes: 4,
                sha: 'file-sha',
                blobUrl: null,
                rawUrl: null,
                patch: '@@ -1 +1 @@\n-old\n+new',
              },
            ],
          }),
          fetchFileBytesAtCommit: async (_token, _repo, _path, ref) =>
            new TextEncoder().encode(ref === 'base-sha' ? 'old\n' : 'new\n'),
        },
      })
    );

    // Fails closed when caller is not the verified machine owner.
    const denied = await handleMachineGitHostControl(
      { action: 'github-pr-get-details', repoFullName: 'recall-org/Recall', prNumber: 661 },
      service,
      { allowMachineOwnerGitHubCredentials: false }
    );
    expect(denied).toEqual({
      type: 'machine/git-host-control',
      ok: false,
      error: 'Verified machine owner required',
    });

    // Succeeds after refreshing an expired cached gh token once on 401.
    const details = await handleMachineGitHostControl(
      { action: 'github-pr-get-details', repoFullName: 'recall-org/Recall', prNumber: 661 },
      service,
      { allowMachineOwnerGitHubCredentials: true }
    );
    expect(detailCalls).toBe(2);
    expect(details.ok).toBe(true);
    if (details.ok) {
      expect(details.mrDetails?.pullRequest.title).toBe('recall-org/Recall #661');
      expect(details.mrDetails?.checkRuns.conclusion).toBe('success');
      expect(details.mrDetails?.mergeQueueCheckRuns?.total).toBe(2);
    }

    const changes = await handleMachineGitHostControl(
      {
        action: 'github-pr-get-changes',
        repoFullName: 'recall-org/Recall',
        prNumber: 661,
        baseRef: 'main',
        baseSha: 'base-sha',
        headSha: 'head-sha',
        selection: { type: 'all' },
      },
      service,
      { allowMachineOwnerGitHubCredentials: true }
    );
    expect(changes.ok).toBe(true);
    if (changes.ok) {
      expect(changes.mrChanges?.files.map((f) => f.path)).toEqual(['src/app.ts']);
    }

    const fileContent = await handleMachineGitHostControl(
      {
        action: 'github-pr-get-file-content',
        repoFullName: 'recall-org/Recall',
        path: 'src/app.ts',
        baseSha: 'base-sha',
        headSha: 'head-sha',
        status: 'modified',
      },
      service,
      { allowMachineOwnerGitHubCredentials: true }
    );
    expect(fileContent).toEqual({
      type: 'machine/git-host-control',
      ok: true,
      mrFileContent: { status: 'ready', oldText: 'old\n', newText: 'new\n' },
    });
  });
});
