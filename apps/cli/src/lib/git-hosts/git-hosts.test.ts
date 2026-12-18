import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { appendGitConfigEnvOverlay } from '@/lib/git/git-config-env';
import {
  classifyGitLabCiStatus,
  classifyGitLabMergeability,
  parseGraphQlMrNode,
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
    const requests: Array<{ url: string; body: string }> = [];
    const transport = track(
      new GitLabTransport({
        nowMs: () => 1_700_000_000_000,
        fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
          requests.push({ url: String(url), body: String(init?.body ?? '') });
          return new Response(
            JSON.stringify({
              data: {
                project: {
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
                  dOpen0: {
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
                  dMerged0: { nodes: [] },
                  dClosed0: { nodes: [] },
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
});
