import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  GitHostService,
  GitLabClient,
  GitLabCredentialResolver,
  GitHostInstanceStore,
  GlabDiscovery,
  handleMachineGitHostControl,
  mapGitLabMergeRequestStatus,
  mapGitLabMergeState,
  mapGitLabPipelineStatus,
  parseGlabConfigYaml,
  parseSshConfigHosts,
} from './index';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lody-git-hosts-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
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

describe('GitHostInstanceStore', () => {
  it('persists config and 0600 credentials separately, preserves or clears tokens, and merges glab hosts', () => {
    const dataDir = createTempDir();
    const glab = new GlabDiscovery({
      readFileText: () => `
hosts:
  git.discovered.internal:
    api_protocol: https
`,
    });
    const store = new GitHostInstanceStore({ dataDir, glabDiscovery: glab });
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

    // Token must not appear in git-hosts.json.
    const configRaw = fs.readFileSync(path.join(dataDir, 'git-hosts.json'), 'utf8');
    expect(configRaw).not.toContain('glpat-secret-1');

    // Credentials file must be 0600 on POSIX.
    const credPath = path.join(dataDir, 'git-host-credentials.json');
    if (process.platform !== 'win32') {
      expect(fs.statSync(credPath).mode & 0o777).toBe(0o600);
    }
    expect(store.getStoredToken(created.config.id)).toBe('glpat-secret-1');

    // Updating metadata with token: undefined keeps existing token.
    store.upsertInstance({
      kind: 'gitlab',
      baseUrl: 'https://git.corp.internal/gitlab',
      displayName: 'Corp GitLab Updated',
      authMode: 'pat',
    });
    expect(store.getStoredToken(created.config.id)).toBe('glpat-secret-1');

    // Updating with token: null clears it.
    store.upsertInstance({
      kind: 'gitlab',
      baseUrl: 'https://git.corp.internal/gitlab',
      authMode: 'auto',
      token: null,
    });
    expect(store.getStoredToken(created.config.id)).toBeNull();

    // Removing deletes manual instance.
    expect(store.removeInstance(created.config.id)).toBe(true);
    expect(store.findById(created.config.id)).toBeUndefined();
  });
});

describe('GitLabClient projection, GraphQL batching, and REST fallback', () => {
  it('maps GitLab states, pipelines, and detailed merge status cleanly', () => {
    expect(mapGitLabMergeRequestStatus('opened', false)).toBe('open');
    expect(mapGitLabMergeRequestStatus('opened', true)).toBe('draft');
    expect(mapGitLabMergeRequestStatus('opened', false, true)).toBe('draft');
    expect(mapGitLabMergeRequestStatus('merged', false)).toBe('merged');
    expect(mapGitLabMergeRequestStatus('closed', false)).toBe('closed');

    expect(mapGitLabPipelineStatus('SUCCESS')).toBe('s');
    expect(mapGitLabPipelineStatus('failed')).toBe('f');
    expect(mapGitLabPipelineStatus('running')).toBe('p');
    expect(mapGitLabPipelineStatus('skipped')).toBeNull();

    expect(mapGitLabMergeState({ detailedMergeStatus: 'mergeable' })).toBe('c');
    expect(mapGitLabMergeState({ detailedMergeStatus: 'conflict' })).toBe('d');
    expect(mapGitLabMergeState({ detailedMergeStatus: 'need_rebase' })).toBe('h');
    expect(mapGitLabMergeState({ detailedMergeStatus: 'not_approved' })).toBe('b');
    expect(mapGitLabMergeState({ detailedMergeStatus: 'ci_still_running' })).toBe('u');
    expect(mapGitLabMergeState({ mergeStatus: 'can_be_merged' })).toBe('c');
    expect(mapGitLabMergeState({ hasConflicts: true, mergeStatus: 'can_be_merged' })).toBe('d');
    expect(mapGitLabMergeState({ draft: true, detailedMergeStatus: 'mergeable' })).toBeNull();
  });

  it('batches status and branch discovery via GraphQL and parses rate limit headers', async () => {
    const requests: Array<{ url: string; body: string }> = [];
    const client = new GitLabClient({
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
    });

    const outcome = await client.executeBatch({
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
      expect(outcome.batch.discoveries).toEqual([
        {
          branch: 'feat/new',
          ok: true,
          prs: [
            {
              number: 15,
              url: 'https://git.corp.com/gitlab/org/sub/app/-/merge_requests/15',
              status: 'draft',
              headRefName: 'feat/new',
              headSha: 'def456',
              updatedAt: '2026-12-01T11:00:00Z',
              ciState: 'p',
              mergeState: null,
            },
          ],
        },
      ]);
      expect(outcome.batch.rateLimit).toEqual({
        cost: 1,
        remaining: 1950,
        limit: 2000,
        resetAtMs: 1_700_000_060_000,
      });
    }
  });

  it('automatically falls back to REST v4 on older self-hosted GitLab lacking GraphQL fields', async () => {
    const calledUrls: string[] = [];
    const client = new GitLabClient({
      fetchImpl: (async (url: string | URL | Request) => {
        const href = String(url);
        calledUrls.push(href);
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
    });

    const instance = { id: 'gitlab:old-gl.internal', baseUrl: 'https://old-gl.internal' };
    const first = await client.executeBatch({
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

    // Second call skips GraphQL directly because REST fallback is cached for this instance.
    calledUrls.length = 0;
    await client.executeBatch({
      instance,
      repoPath: 'group/sub/app',
      token: 'glpat-old',
      statusIids: [7],
      discoveryBranches: [],
    });
    expect(calledUrls.some((u) => u.endsWith('/api/graphql'))).toBe(false);
    expect(calledUrls[0]).toContain('/api/v4/projects/group%2Fsub%2Fapp/merge_requests');
  });
});

describe('GitLabCredentialResolver and GitHostService', () => {
  it('resolves PAT > env > glab precedence and falls back to unidentified scope if /user fails', async () => {
    const dataDir = createTempDir();
    const glab = new GlabDiscovery({
      readFileText: () => `
hosts:
  git.corp.internal:
    token: glpat-from-glab
`,
    });
    const store = new GitHostInstanceStore({ dataDir, glabDiscovery: glab });
    let userStatus = 200;
    const client = new GitLabClient({
      fetchImpl: (async () =>
        userStatus === 200
          ? new Response(JSON.stringify({ id: 42, username: 'alice' }), { status: 200 })
          : new Response('forbidden', { status: 403 })) as typeof fetch,
    });
    const resolver = new GitLabCredentialResolver({
      instanceStore: store,
      client,
      env: { GITLAB_HOST: 'https://git.corp.internal', GITLAB_TOKEN: 'glpat-from-env' },
    });

    const instance = {
      id: 'gitlab:git.corp.internal',
      kind: 'gitlab' as const,
      baseUrl: 'https://git.corp.internal',
      authMode: 'auto' as const,
    };

    // Env beats glab when no PAT is saved.
    const fromEnv = await resolver.resolve(instance);
    expect(fromEnv).toEqual({
      token: 'glpat-from-env',
      source: 'env',
      credentialScope: 'gitlab:gitlab:git.corp.internal:user:42',
    });

    // Stored PAT beats env; restricted /user falls back to unidentified scope without failing.
    store.upsertInstance({
      kind: 'gitlab',
      baseUrl: 'https://git.corp.internal',
      authMode: 'auto',
      token: 'glpat-from-pat',
    });
    userStatus = 403;
    const fromPat = await resolver.resolve(instance);
    expect(fromPat).toEqual({
      token: 'glpat-from-pat',
      source: 'pat',
      credentialScope: 'gitlab:gitlab:git.corp.internal:unidentified',
    });
  });

  it('probes connection via GitHostService and returns non-secret summaries', async () => {
    const dataDir = createTempDir();
    const service = new GitHostService({
      dataDir,
      glabDiscovery: { readFileText: () => null },
      client: {
        fetchImpl: (async (url: string | URL | Request) => {
          const href = String(url);
          if (href.endsWith('/api/v4/version')) {
            return new Response(JSON.stringify({ version: '17.8.1-ee' }), { status: 200 });
          }
          if (href.endsWith('/api/v4/user')) {
            return new Response(JSON.stringify({ id: 9, username: 'leon' }), { status: 200 });
          }
          return new Response(JSON.stringify({ data: { __typename: 'Query' } }), { status: 200 });
        }) as typeof fetch,
      },
    });

    const summary = await service.upsertInstance({
      kind: 'gitlab',
      baseUrl: 'https://git.corp.internal/gitlab',
      displayName: 'Internal GitLab',
      authMode: 'pat',
      token: 'glpat-live-token',
    });

    expect(summary).toMatchObject({
      id: 'gitlab:git.corp.internal/gitlab',
      displayName: 'Internal GitLab',
      hasToken: true,
      status: 'connected',
      account: 'leon',
      serverVersion: '17.8.1-ee',
      graphqlSupported: true,
    });
    expect(JSON.stringify(summary)).not.toContain('glpat-live-token');
  });

  it('handles machine/git-host-control RPC operations without echoing stored tokens', async () => {
    const dataDir = createTempDir();
    const service = new GitHostService({
      dataDir,
      glabDiscovery: { readFileText: () => null },
      client: {
        fetchImpl: (async (url: string | URL | Request) => {
          const href = String(url);
          if (href.endsWith('/api/v4/version')) {
            return new Response(JSON.stringify({ version: '17.4.0-ce' }), { status: 200 });
          }
          if (href.endsWith('/api/v4/user')) {
            return new Response(JSON.stringify({ id: 12, username: 'alice' }), { status: 200 });
          }
          return new Response(JSON.stringify({ data: { __typename: 'Query' } }), { status: 200 });
        }) as typeof fetch,
      },
    });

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
    expect(upsertRes.host).toMatchObject({
      id: 'gitlab:git.corp.internal:8443/gitlab',
      baseUrl: 'https://git.corp.internal:8443/gitlab',
      displayName: 'Corp GitLab',
      sshHosts: ['git-ssh.corp.internal'],
      hasToken: true,
      status: 'connected',
      account: 'alice',
      serverVersion: '17.4.0-ce',
    });
    expect(JSON.stringify(upsertRes)).not.toContain('glpat-never-echo-me');

    const testRes = await handleMachineGitHostControl(
      { action: 'test', instanceId: 'gitlab:git.corp.internal:8443/gitlab' },
      service
    );
    expect(testRes.ok).toBe(true);
    expect(testRes.testResult).toMatchObject({
      ok: true,
      status: 'connected',
      account: 'alice',
      serverVersion: '17.4.0-ce',
    });
    expect(JSON.stringify(testRes)).not.toContain('glpat-never-echo-me');

    const listRes = await handleMachineGitHostControl({ action: 'list' }, service);
    expect(listRes.ok).toBe(true);
    expect(listRes.hosts?.map((h) => h.id)).toContain('gitlab:git.corp.internal:8443/gitlab');
    expect(JSON.stringify(listRes)).not.toContain('glpat-never-echo-me');

    const removeRes = await handleMachineGitHostControl(
      { action: 'remove', instanceId: 'gitlab:git.corp.internal:8443/gitlab' },
      service
    );
    expect(removeRes.ok).toBe(true);
    expect(removeRes.removed).toBe(true);
    expect(removeRes.hosts?.map((h) => h.id)).not.toContain('gitlab:git.corp.internal:8443/gitlab');
  });

  it('auto-discovers self-hosted GitLab hosts from local projects, SSH aliases, glab, and env', async () => {
    const sshEntries = parseSshConfigHosts(`
      Host *
        AddKeysToAgent yes
      Host corp-gl corp-gitlab
        HostName git.corp.internal
        IdentityFile ~/.ssh/id_secret
      Host gitlab-staging
        HostName staging.gitlab.internal
    `);
    expect(sshEntries).toEqual([
      { alias: 'corp-gl', hostName: 'git.corp.internal' },
      { alias: 'corp-gitlab', hostName: 'git.corp.internal' },
      { alias: 'gitlab-staging', hostName: 'staging.gitlab.internal' },
    ]);

    const dataDir = createTempDir();
    const service = new GitHostService({
      dataDir,
      env: { GITLAB_HOST: 'https://gl-env.internal', GITLAB_TOKEN: 'glpat-env-secret' },
      glabDiscovery: {
        readFileText: () => `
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
      client: {
        fetchImpl: (async (url: string | URL | Request) => {
          const href = String(url);
          if (href.startsWith('https://code.corp.local/gitlab/api/v4/version')) {
            return new Response(JSON.stringify({ version: '17.9.0-ee' }), { status: 200 });
          }
          if (href.startsWith('https://code.corp.local/gitlab/api/v4/user')) {
            return new Response(JSON.stringify({ id: 3, username: 'ops' }), { status: 200 });
          }
          if (href.startsWith('https://code.corp.local/gitlab/api/graphql')) {
            return new Response(JSON.stringify({ data: { __typename: 'Query' } }), { status: 200 });
          }
          if (href.startsWith('https://git.corp.internal/api/v4/version')) {
            return new Response(JSON.stringify({ message: '401 Unauthorized' }), { status: 401 });
          }
          if (href.startsWith('https://self-signed.internal/')) {
            throw new Error('SELF_SIGNED_CERT_IN_CHAIN');
          }
          if (href.startsWith('https://gl-env.internal/api/v4/version')) {
            return new Response(JSON.stringify({ version: '16.11.2' }), { status: 200 });
          }
          if (href.startsWith('https://gl-env.internal/api/v4/user')) {
            return new Response(JSON.stringify({ id: 5, username: 'ci' }), { status: 200 });
          }
          if (href.startsWith('https://gl-env.internal/api/graphql')) {
            return new Response(JSON.stringify({ data: { __typename: 'Query' } }), { status: 200 });
          }
          return new Response('', { status: 404 });
        }) as typeof fetch,
      },
    });

    const result = await handleMachineGitHostControl({ action: 'discover', probe: true }, service, {
      listLocalProjects: async () => [
        { name: 'backend', rootPath: '/repos/backend' },
        { name: 'web', rootPath: '/repos/web' },
        { name: 'gh', rootPath: '/repos/gh' },
      ],
    });

    expect(result.error).toBeUndefined();
    expect(result.ok).toBe(true);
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
});
