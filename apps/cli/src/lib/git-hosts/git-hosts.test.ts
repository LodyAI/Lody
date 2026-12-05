import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { appendGitConfigEnvOverlay } from '@/lib/git/git-config-env';
import { parseSshConfigHosts } from './discovery';
import { classifyGitLabCiStatus, classifyGitLabMergeability } from './gitlab-protocol';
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

describe('GitHostStore', () => {
  it('persists config and 0600 credentials separately, preserves or clears tokens, and merges glab hosts', () => {
    const dataDir = createTempDir();
    const store = new GitHostStore({
      dataDir,
      readGlabConfigText: () => `
hosts:
  git.discovered.internal:
    api_protocol: https
`,
    });
    let changeEvents = 0;
    store.onChange(() => {
      changeEvents += 1;
    });

    const initial = store.listEntries();
    expect(initial.map((e) => [e.config.id, e.source])).toEqual([
      ['gitlab.com', 'builtin'],
      ['gitlab:git.discovered.internal', 'cli'],
    ]);

    const created = store.upsertInstance({
      kind: 'gitlab',
      baseUrl: 'https://git.corp.internal/gitlab/',
      displayName: 'Corp GitLab',
      sshHosts: ['ssh.corp.internal:2222', 'corp-gl'],
      authMode: 'pat',
      tls: { caFile: '/etc/ssl/corp-ca.pem' },
      token: 'glpat-secret-1',
    });

    expect(created.config).toEqual({
      id: 'gitlab:git.corp.internal/gitlab',
      kind: 'gitlab',
      displayName: 'Corp GitLab',
      baseUrl: 'https://git.corp.internal/gitlab',
      sshHosts: ['ssh.corp.internal:2222', 'corp-gl'],
      authMode: 'pat',
      tls: { caFile: '/etc/ssl/corp-ca.pem' },
    });
    expect(created.hasToken).toBe(true);
    expect(changeEvents).toBe(1);

    const configRaw = fs.readFileSync(path.join(dataDir, 'git-hosts.json'), 'utf8');
    expect(configRaw).not.toContain('glpat-secret-1');

    const credPath = path.join(dataDir, 'git-host-credentials.json');
    if (process.platform !== 'win32') {
      expect(fs.statSync(credPath).mode & 0o777).toBe(0o600);
    }
    expect(store.getStoredToken(created.config.id)).toBe('glpat-secret-1');

    store.upsertInstance({
      kind: 'gitlab',
      baseUrl: 'https://git.corp.internal/gitlab',
      displayName: 'Corp GitLab Updated',
      authMode: 'pat',
    });
    expect(store.getStoredToken(created.config.id)).toBe('glpat-secret-1');

    store.upsertInstance({
      kind: 'gitlab',
      baseUrl: 'https://git.corp.internal/gitlab',
      authMode: 'auto',
      token: null,
    });
    expect(store.getStoredToken(created.config.id)).toBeNull();

    expect(store.removeInstance(created.config.id)).toBe(true);
    expect(store.findById(created.config.id)).toBeUndefined();
  });

  it('resolves PAT > env > glab precedence with single-prefixed scope and unidentified /user fallback', async () => {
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
    });
  });
});

describe('GitLabTransport batching, fallback, and HTTP error classification', () => {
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

  it('latches REST v4 fallback on GraphQL schema mismatch and classifies 401/429 responses', async () => {
    const calledUrls: string[] = [];
    let mode: 'fallback' | '401' | '429' = 'fallback';
    const transport = track(
      new GitLabTransport({
        nowMs: () => 1_700_000_000_000,
        fetchImpl: (async (url: string | URL | Request) => {
          const href = String(url);
          calledUrls.push(href);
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
    const first = await transport.executeBatch({
      instance,
      repoPath: 'group/sub/app',
      token: 'glpat-old',
      statusIids: [7],
      discoveryBranches: [],
    });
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
  });
});

describe('GitHostService and machine/git-host-control', () => {
  it('handles upsert/test/list/remove RPC operations without echoing stored tokens', async () => {
    const service = track(
      new GitHostService({
        dataDir: createTempDir(),
        store: { readGlabConfigText: () => null },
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

    const testRes = await handleMachineGitHostControl(
      { action: 'test', instanceId: 'gitlab:git.corp.internal:8443/gitlab' },
      service
    );
    expect(testRes.ok).toBe(true);
    if (testRes.ok) {
      expect(testRes.testResult).toMatchObject({
        ok: true,
        status: 'connected',
        account: 'alice',
        serverVersion: '17.4.0-ce',
      });
    }
    expect(JSON.stringify(testRes)).not.toContain('glpat-never-echo-me');

    const listRes = await handleMachineGitHostControl({ action: 'list' }, service);
    expect(listRes.ok).toBe(true);
    if (listRes.ok) {
      expect(listRes.hosts?.map((h) => h.id)).toContain('gitlab:git.corp.internal:8443/gitlab');
    }

    const removeRes = await handleMachineGitHostControl(
      { action: 'remove', instanceId: 'gitlab:git.corp.internal:8443/gitlab' },
      service
    );
    expect(removeRes.ok).toBe(true);
    if (removeRes.ok) {
      expect(removeRes.removed).toBe(true);
      expect(removeRes.hosts?.map((h) => h.id)).not.toContain(
        'gitlab:git.corp.internal:8443/gitlab'
      );
    }
  });

  it('auto-discovers self-hosted GitLab hosts from local projects, SSH aliases, glab, and env', async () => {
    expect(
      parseSshConfigHosts(`
        Host *
          AddKeysToAgent yes
        Host corp-gl corp-gitlab
          HostName git.corp.internal
          IdentityFile ~/.ssh/id_secret
        Host gitlab-staging
          HostName staging.gitlab.internal
      `)
    ).toEqual([
      { alias: 'corp-gl', hostName: 'git.corp.internal' },
      { alias: 'corp-gitlab', hostName: 'git.corp.internal' },
      { alias: 'gitlab-staging', hostName: 'staging.gitlab.internal' },
    ]);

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

  it('serves M2 MR details/changes/file-content/actions and M3 repo/branch listing + scoped Git transport', async () => {
    const dir = createTempDir();
    const postedCalls: Array<{ method: string; url: string; body?: string }> = [];
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      const href = String(url);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method !== 'GET') {
        postedCalls.push({
          method,
          url: href,
          body: typeof init?.body === 'string' ? init.body : undefined,
        });
      }
      if (href.endsWith('/api/v4/user')) {
        return new Response(JSON.stringify({ id: 7, username: 'alice' }), { status: 200 });
      }
      if (href.endsWith('/api/v4/version')) {
        return new Response(JSON.stringify({ version: '17.9.0-ee' }), { status: 200 });
      }
      if (href.includes('/api/v4/projects?')) {
        return new Response(
          JSON.stringify([
            {
              id: 101,
              name: 'app',
              path_with_namespace: 'org/team/app',
              default_branch: 'main',
              visibility: 'private',
              last_activity_at: '2026-12-01T12:00:00Z',
              web_url: 'https://git.corp.internal/org/team/app',
            },
          ]),
          { status: 200 }
        );
      }
      if (href.includes('/repository/branches')) {
        return new Response(
          JSON.stringify([
            { name: 'main', default: true },
            { name: 'feat/m3', default: false },
          ]),
          { status: 200 }
        );
      }
      if (href.endsWith('/merge_requests/12')) {
        return new Response(
          JSON.stringify({
            iid: 12,
            title: 'Add M2 review',
            description: 'Details body',
            state: 'opened',
            draft: false,
            web_url: 'https://git.corp.internal/org/team/app/-/merge_requests/12',
            source_branch: 'feat/m2',
            target_branch: 'main',
            sha: 'headsha123',
            diff_refs: { base_sha: 'basesha123', start_sha: 'basesha123', head_sha: 'headsha123' },
            has_conflicts: false,
            detailed_merge_status: 'mergeable',
            author: { username: 'alice', avatar_url: 'https://git.corp.internal/a.png' },
            created_at: '2026-12-01T08:00:00Z',
            updated_at: '2026-12-01T09:00:00Z',
            head_pipeline: { id: 55, status: 'success', web_url: 'https://git.corp.internal/p/55' },
          }),
          { status: 200 }
        );
      }
      if (href.includes('/merge_requests/12/discussions') && method === 'GET') {
        return new Response(
          JSON.stringify([
            {
              id: 'disc-1',
              notes: [
                {
                  id: 501,
                  body: 'Looks good on line 10',
                  author: { username: 'bob', avatar_url: '' },
                  created_at: '2026-12-01T08:30:00Z',
                  updated_at: '2026-12-01T08:30:00Z',
                  resolvable: true,
                  resolved: false,
                  position: {
                    new_path: 'src/app.ts',
                    new_line: 10,
                    base_sha: 'basesha123',
                    head_sha: 'headsha123',
                  },
                },
              ],
            },
          ]),
          { status: 200 }
        );
      }
      if (href.includes('/merge_requests/12/approvals')) {
        return new Response(
          JSON.stringify({ approved_by: [{ user: { id: 7, username: 'alice' } }] }),
          { status: 200 }
        );
      }
      if (href.includes('/pipelines/55/jobs')) {
        return new Response(
          JSON.stringify([
            {
              id: 901,
              name: 'unit-tests',
              status: 'success',
              web_url: 'https://git.corp.internal/jobs/901',
              started_at: '2026-12-01T08:40:00Z',
              finished_at: '2026-12-01T08:42:00Z',
            },
          ]),
          { status: 200 }
        );
      }
      if (href.includes('/pipelines/55/bridges')) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      if (href.includes('/merge_requests/12/commits')) {
        return new Response(
          JSON.stringify([
            {
              id: 'headsha123',
              title: 'Add M2 review',
              message: 'Add M2 review',
              author_name: 'Alice',
              authored_date: '2026-12-01T08:00:00Z',
              parent_ids: ['basesha123'],
              web_url: 'https://git.corp.internal/commit/headsha123',
            },
          ]),
          { status: 200 }
        );
      }
      if (href.includes('/merge_requests/12/diffs')) {
        return new Response(
          JSON.stringify([
            {
              old_path: 'src/app.ts',
              new_path: 'src/app.ts',
              new_file: false,
              deleted_file: false,
              renamed_file: false,
              diff: '@@ -1,1 +1,2 @@\n const a = 1;\n+const b = 2;\n',
            },
          ]),
          { status: 200 }
        );
      }
      if (href.includes('/repository/files/src%2Fapp.ts/raw')) {
        const text = href.includes('ref=basesha123')
          ? 'const a = 1;\n'
          : 'const a = 1;\nconst b = 2;\n';
        return new Response(text, { status: 200 });
      }
      if (method === 'POST' || method === 'PUT' || method === 'DELETE') {
        return new Response(JSON.stringify({ ok: true, id: 999, sha: 'mergedsha' }), {
          status: 200,
        });
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch;

    const service = track(
      new GitHostService({
        dataDir: dir,
        store: { readGlabConfigText: () => null, env: {} },
        transport: { fetchImpl },
      })
    );
    await service.upsertInstance({
      kind: 'gitlab',
      baseUrl: 'https://git.corp.internal',
      token: 'glpat-secret-token',
      tls: { caFile: '/etc/ssl/corp-ca.pem' },
    });

    const remoteRepo = {
      provider: 'gitlab' as const,
      baseUrl: 'https://git.corp.internal',
      repoPath: 'org/team/app',
    };

    const reposRes = await handleMachineGitHostControl({ action: 'list-repos' }, service);
    expect(reposRes.ok).toBe(true);
    if (reposRes.ok) {
      expect(reposRes.repos?.[0]?.remoteRepo).toEqual(remoteRepo);
    }

    const branchesRes = await handleMachineGitHostControl(
      { action: 'list-branches', remoteRepo },
      service
    );
    expect(branchesRes.ok).toBe(true);
    if (branchesRes.ok) {
      expect(branchesRes.branches).toEqual({
        defaultBranch: 'main',
        branches: ['main', 'feat/m3'],
      });
    }

    const detailsRes = await handleMachineGitHostControl(
      { action: 'mr-get-details', remoteRepo, mrNumber: 12 },
      service
    );
    expect(detailsRes.ok).toBe(true);
    if (detailsRes.ok) {
      expect(detailsRes.mrDetails?.pullRequest.title).toBe('Add M2 review');
      expect(detailsRes.mrDetails?.reviewThreads[0]).toMatchObject({
        discussionId: 'disc-1',
        resolvable: true,
        resolved: false,
      });
      expect(detailsRes.mrDetails?.checkRuns.runs[0]?.name).toBe('unit-tests');
      expect(detailsRes.mrDetails?.approvalsCount).toBe(1);
    }

    const changesRes = await handleMachineGitHostControl(
      { action: 'mr-get-changes', remoteRepo, mrNumber: 12 },
      service
    );
    expect(changesRes.ok).toBe(true);
    if (changesRes.ok) {
      expect(changesRes.mrChanges?.commits).toHaveLength(1);
      expect(changesRes.mrChanges?.files[0]?.path).toBe('src/app.ts');
    }

    const fileRes = await handleMachineGitHostControl(
      {
        action: 'mr-get-file-content',
        remoteRepo,
        path: 'src/app.ts',
        baseSha: 'basesha123',
        headSha: 'headsha123',
        status: 'modified',
      },
      service
    );
    expect(fileRes.ok).toBe(true);
    if (fileRes.ok) {
      expect(fileRes.mrFileContent).toEqual({
        status: 'ready',
        oldText: 'const a = 1;\n',
        newText: 'const a = 1;\nconst b = 2;\n',
      });
    }

    const actionRes = await handleMachineGitHostControl(
      {
        action: 'mr-action',
        remoteRepo,
        mrNumber: 12,
        mrAction: { kind: 'resolve-discussion', discussionId: 'disc-1', resolved: true },
      },
      service
    );
    expect(actionRes.ok).toBe(true);

    const gitTransport = await service.resolveGitLabGitTransport(remoteRepo);
    expect(gitTransport.cloneUrl).toBe('https://git.corp.internal/org/team/app.git');
    expect(gitTransport.cloneUrl).not.toContain('glpat-');
    expect(gitTransport.configEntries).toEqual(
      expect.arrayContaining([
        [
          'http.https://git.corp.internal.extraHeader',
          expect.stringContaining('Authorization: Basic '),
        ],
        ['credential.https://git.corp.internal.helper', ''],
        ['http.https://git.corp.internal.sslCAInfo', '/etc/ssl/corp-ca.pem'],
      ])
    );

    // Appending onto existing GIT_CONFIG_COUNT must preserve prior entries without clobbering.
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
    expect(mergedOverlay.GIT_CONFIG_KEY_1).toBe('http.https://git.corp.internal.extraHeader');
    expect(mergedOverlay.GIT_CONFIG_KEY_3).toBe('http.https://git.corp.internal.sslCAInfo');
  });

  it('keeps GitLab CI and mergeability classifiers canonical, scopes /changes fallback to 404/405, and probes merged branchExists', async () => {
    expect(classifyGitLabMergeability({ detailedMergeStatus: 'ci_must_pass' })).toEqual({
      mergeable: false,
      mergeableState: 'blocked',
      compactState: 'b',
    });
    expect(classifyGitLabMergeability({ detailedMergeStatus: 'need_rebase' })).toEqual({
      mergeable: false,
      mergeableState: 'behind',
      compactState: 'h',
    });
    expect(classifyGitLabCiStatus('failed', true)).toEqual({
      status: 'completed',
      conclusion: 'neutral',
      compactState: 's',
    });

    const dir = createTempDir();
    let diffsStatus = 429;
    let changesCalled = false;
    let branchStatus = 200;

    const fetchImpl = (async (url: string | URL | Request) => {
      const href = String(url);
      if (href.endsWith('/api/v4/version')) {
        return new Response(JSON.stringify({ version: '17.0.0' }), { status: 200 });
      }
      if (href.endsWith('/api/v4/user')) {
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
          }),
          { status: 200 }
        );
      }
      if (href.includes('/merge_requests/5/diffs')) {
        return new Response(JSON.stringify({ message: 'err' }), { status: diffsStatus });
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
        dataDir: dir,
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

    // 429 on /diffs must NOT fall back to /changes.
    const rateLimited = await handleMachineGitHostControl(
      { action: 'mr-get-changes', remoteRepo, mrNumber: 5 },
      service
    );
    expect(rateLimited.ok).toBe(false);
    expect(changesCalled).toBe(false);

    // 404 on /diffs falls back to legacy /changes.
    diffsStatus = 404;
    const legacyFallback = await handleMachineGitHostControl(
      { action: 'mr-get-changes', remoteRepo, mrNumber: 5 },
      service
    );
    expect(legacyFallback.ok).toBe(true);
    expect(changesCalled).toBe(true);

    // Merged MR probes real branch existence (200 -> true, 404 -> false).
    const mergedExists = await handleMachineGitHostControl(
      { action: 'mr-get-details', remoteRepo, mrNumber: 5 },
      service
    );
    expect(mergedExists.ok && mergedExists.mrDetails?.branchExists).toBe(true);
    branchStatus = 404;
    const mergedDeleted = await handleMachineGitHostControl(
      { action: 'mr-get-details', remoteRepo, mrNumber: 5 },
      service
    );
    expect(mergedDeleted.ok && mergedDeleted.mrDetails?.branchExists).toBe(false);

    // Binary file returns unavailable/binary rather than corrupt UTF-8.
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
});
