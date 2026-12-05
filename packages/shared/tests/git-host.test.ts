import { describe, expect, it } from 'vitest';
import {
  assertSafeRepoId,
  DEFAULT_GITHUB_BASE_URL,
  DEFAULT_GITLAB_BASE_URL,
  deriveGitHostInstanceId,
  deriveRepoIdFromGitLabRepo,
  extractUnmatchedRemoteHost,
  formatRemoteRepoLabel,
  GitLabRepoRefSchema,
  isGitLabRepoId,
  isLocalRepoId,
  isWorktreeSessionMeta,
  MachineGitHostControlOperationSchema,
  MachineGitHostResultSecretEnvelopeSchema,
  normalizeGitHostBaseUrl,
  normalizeRemoteRepoRef,
  normalizeUserGitHostUrl,
  parsePullRequestUrl,
  planPullRequestLifecycle,
  planSessionPullRequestLink,
  ProjectRefSchema,
  pullRequestLifecycleField,
  requiredGitHostControlVersion,
  resolveProjectRemoteRepo,
  resolveRemoteRepoFromUrl,
  resolveSessionPrimaryPullRequest,
  resolveSessionPullRequestViews,
  RpcSecretEnvelopeSchema,
  type GitHostInstanceDescriptor,
} from '../src/index';
import type { LocalProjectId } from '../src/project';

describe('git-host normalization and remote matching', () => {
  it('normalizes self-hosted base URLs with ports and subpaths while rejecting credentials', () => {
    expect(normalizeGitHostBaseUrl('https://GitLab.Company.com:8443/gitlab///')).toBe(
      'https://gitlab.company.com:8443/gitlab'
    );
    expect(normalizeGitHostBaseUrl('https://gitlab.com:443/')).toBe(DEFAULT_GITLAB_BASE_URL);
    expect(normalizeGitHostBaseUrl('http://10.0.1.5:8080/')).toBe('http://10.0.1.5:8080');
    expect(normalizeGitHostBaseUrl('https://user:pass@gitlab.com')).toBeNull();
    expect(normalizeGitHostBaseUrl('ftp://gitlab.com')).toBeNull();
    expect(normalizeUserGitHostUrl('git.corp.internal/gitlab')).toBe(
      'https://git.corp.internal/gitlab'
    );
  });

  it('derives stable instance IDs across default, port, subpath, and http instances', () => {
    expect(deriveGitHostInstanceId('github', 'https://github.com')).toBe('github.com');
    expect(deriveGitHostInstanceId('gitlab', 'https://gitlab.com')).toBe('gitlab.com');
    expect(deriveGitHostInstanceId('gitlab', 'https://git.corp.internal:8443/gitlab')).toBe(
      'gitlab:git.corp.internal:8443/gitlab'
    );
    expect(deriveGitHostInstanceId('gitlab', 'http://10.0.1.5:8080')).toBe(
      'gitlab:http://10.0.1.5:8080'
    );
  });

  it('matches self-hosted GitLab remotes with nested subgroups, subpaths, custom ports, and SSH aliases', () => {
    const instances: GitHostInstanceDescriptor[] = [
      {
        id: 'gitlab:intra.corp.com/gitlab',
        kind: 'gitlab',
        baseUrl: 'https://intra.corp.com/gitlab',
        sshHosts: ['ssh.corp.com:2222', 'corp-gitlab'],
      },
      {
        id: 'gitlab:git.corp.internal:8443',
        kind: 'gitlab',
        baseUrl: 'https://git.corp.internal:8443',
      },
    ];

    expect(
      resolveRemoteRepoFromUrl(
        'https://intra.corp.com/gitlab/Platform/Core/Payments/api.git',
        instances
      )
    ).toEqual({
      provider: 'gitlab',
      baseUrl: 'https://intra.corp.com/gitlab',
      repoPath: 'Platform/Core/Payments/api',
    });

    expect(
      resolveRemoteRepoFromUrl('ssh://git@ssh.corp.com:2222/Platform/Core/api.git', instances)
    ).toEqual({
      provider: 'gitlab',
      baseUrl: 'https://intra.corp.com/gitlab',
      repoPath: 'Platform/Core/api',
    });

    expect(resolveRemoteRepoFromUrl('git@corp-gitlab:team/sub/service.git', instances)).toEqual({
      provider: 'gitlab',
      baseUrl: 'https://intra.corp.com/gitlab',
      repoPath: 'team/sub/service',
    });

    expect(
      resolveRemoteRepoFromUrl('https://git.corp.internal:8443/eng/app.git', instances)
    ).toEqual({
      provider: 'gitlab',
      baseUrl: 'https://git.corp.internal:8443',
      repoPath: 'eng/app',
    });

    expect(resolveRemoteRepoFromUrl('git@github.com:LodyAI/lody.git')).toEqual({
      provider: 'github',
      baseUrl: DEFAULT_GITHUB_BASE_URL,
      repoPath: 'LodyAI/lody',
    });
    expect(resolveRemoteRepoFromUrl('git@gitlab.com:group/sub/project.git')).toEqual({
      provider: 'gitlab',
      baseUrl: DEFAULT_GITLAB_BASE_URL,
      repoPath: 'group/sub/project',
    });
    expect(resolveRemoteRepoFromUrl('https://gitlab.example.net:9443/a/b/c.git')).toEqual({
      provider: 'gitlab',
      baseUrl: 'https://gitlab.example.net:9443',
      repoPath: 'a/b/c',
    });

    expect(resolveRemoteRepoFromUrl('git@code.private.local:org/app.git')).toBeNull();
    expect(extractUnmatchedRemoteHost('git@code.private.local:org/app.git')).toBe(
      'code.private.local'
    );
  });

  it('validates RemoteRepoRef and resolves local project backward-compatibly', () => {
    expect(
      normalizeRemoteRepoRef({
        provider: 'gitlab',
        baseUrl: 'https://git.corp.com/',
        repoPath: '/org/sub/repo.git',
      })
    ).toEqual({
      provider: 'gitlab',
      baseUrl: 'https://git.corp.com',
      repoPath: 'org/sub/repo',
    });

    expect(
      normalizeRemoteRepoRef({
        provider: 'github',
        baseUrl: 'https://github.com',
        repoPath: 'a/b/c',
      })
    ).toBeUndefined();

    expect(
      resolveProjectRemoteRepo({
        kind: 'local',
        localProjectId: 'local-project-1' as LocalProjectId,
        githubRepoFullName: 'LodyAI/lody',
      })
    ).toEqual({
      provider: 'github',
      baseUrl: DEFAULT_GITHUB_BASE_URL,
      repoPath: 'LodyAI/lody',
    });

    expect(
      formatRemoteRepoLabel({
        provider: 'gitlab',
        baseUrl: 'https://intra.corp.com/gitlab',
        repoPath: 'org/sub/repo',
      })
    ).toBe('intra.corp.com/gitlab/org/sub/repo');
    expect(MachineGitHostControlOperationSchema.safeParse({ action: 'test' }).success).toBe(false);
    expect(
      MachineGitHostControlOperationSchema.safeParse({
        action: 'test',
        instanceId: 'gitlab.com',
        input: { baseUrl: 'https://gitlab.com' },
      }).success
    ).toBe(false);
  });
});

describe('GitLab MR URL parsing and session lifecycle convergence', () => {
  it('parses gitlab.com and self-hosted subpath MR URLs with nested subgroups', () => {
    const saas = parsePullRequestUrl(
      'https://gitlab.com/Org/Platform/Api/-/merge_requests/128/diffs?commit_id=abc#note_1'
    );
    expect(saas).toEqual({
      provider: 'gitlab',
      host: 'gitlab.com',
      baseUrl: 'https://gitlab.com',
      repoFullName: 'Org/Platform/Api',
      number: 128,
      canonicalUrl: 'https://gitlab.com/Org/Platform/Api/-/merge_requests/128',
      key: 'https://gitlab.com/org/platform/api/-/merge_requests/128',
    });

    const subpath = parsePullRequestUrl(
      'https://intra.corp.com/gitlab/Team/Sub/Service/-/merge_requests/9',
      [
        {
          id: 'gitlab:intra.corp.com/gitlab',
          kind: 'gitlab',
          baseUrl: 'https://intra.corp.com/gitlab',
        },
      ]
    );
    expect(subpath).toEqual({
      provider: 'gitlab',
      host: 'intra.corp.com',
      baseUrl: 'https://intra.corp.com/gitlab',
      repoFullName: 'Team/Sub/Service',
      number: 9,
      canonicalUrl: 'https://intra.corp.com/gitlab/Team/Sub/Service/-/merge_requests/9',
      key: 'https://intra.corp.com/gitlab/team/sub/service/-/merge_requests/9',
    });
  });

  it('supports GitLab MR linking, lifecycle records, and primary view selection', () => {
    const mrUrl = 'https://git.corp.internal/org/team/app/-/merge_requests/77';
    const linkPlan = planSessionPullRequestLink(undefined, `${mrUrl}/commits`, 'agent', 1000);
    expect(linkPlan.ok).toBe(true);
    if (linkPlan.ok) {
      expect(linkPlan.url).toBe(mrUrl);
    }

    const field = pullRequestLifecycleField(mrUrl, 'machine');
    expect(field).toBe(`prLifecycle:machine:${mrUrl}`);

    const lifecycle = planPullRequestLifecycle(
      { url: mrUrl, status: 'merged', updatedAt: '2026-12-01T10:00:00Z' },
      undefined,
      'machine'
    );
    expect(lifecycle?.field).toBe(field);

    const meta = {
      project: {
        kind: 'local' as const,
        localProjectId: 'local-project-1' as LocalProjectId,
        remoteRepo: {
          provider: 'gitlab' as const,
          baseUrl: 'https://git.corp.internal',
          repoPath: 'org/team/app',
        },
      },
      pullRequests: [{ url: mrUrl, status: 'open' as const }],
      ...(lifecycle ? { [lifecycle.field]: lifecycle.value } : {}),
    };

    const views = resolveSessionPullRequestViews(meta);
    expect(views).toHaveLength(1);
    expect(views[0]).toMatchObject({
      provider: 'gitlab',
      baseUrl: 'https://git.corp.internal',
      repoFullName: 'org/team/app',
      number: 77,
      status: 'merged',
      current: true,
    });

    const primary = resolveSessionPrimaryPullRequest(meta);
    expect(primary?.url).toBe(mrUrl);
    expect(primary?.provider).toBe('gitlab');
  });

  it('derives deterministic GitLab repo IDs, validates kind:gitlab ProjectRef, and gates v2 RPC actions', () => {
    const repoA = {
      provider: 'gitlab' as const,
      baseUrl: 'https://Git.Corp.Internal:8443/gitlab/',
      repoPath: 'Org/Team/Service',
    };
    const repoB = {
      provider: 'gitlab' as const,
      baseUrl: 'https://git.corp.internal:8443/gitlab',
      repoPath: 'org/team/service',
    };
    const idA = deriveRepoIdFromGitLabRepo(repoA);
    const idB = deriveRepoIdFromGitLabRepo(repoB);
    expect(idA).toBe(idB);
    expect(idA).toMatch(/^gitlab---git-corp-internal---[0-9a-f]{12}$/);
    expect(isGitLabRepoId(idA)).toBe(true);
    expect(isGitLabRepoId('github---lodyai---lody')).toBe(false);
    // Security boundary: path traversal / malformed repoIds must fail closed.
    expect(isGitLabRepoId('gitlab---corp/../../etc/passwd')).toBe(false);
    expect(isGitLabRepoId('gitlab---corp---nothex123456')).toBe(false);
    expect(isLocalRepoId('local---../etc')).toBe(false);
    expect(() => assertSafeRepoId('gitlab---corp/../../etc')).toThrow();
    expect(() => assertSafeRepoId('repo\\name')).toThrow();
    expect(() => assertSafeRepoId('repo\0name')).toThrow();
    expect(
      GitLabRepoRefSchema.safeParse({
        provider: 'gitlab',
        baseUrl: 'https://user:secret@gitlab.com',
        repoPath: 'org/repo',
      }).success
    ).toBe(false);
    expect(
      GitLabRepoRefSchema.safeParse({
        provider: 'gitlab',
        baseUrl: 'https://gitlab.com',
        repoPath: 'org/../escape',
      }).success
    ).toBe(false);

    const parsedProject = ProjectRefSchema.parse({
      kind: 'gitlab',
      remoteRepo: repoB,
      branch: 'main',
    });
    expect(resolveProjectRemoteRepo(parsedProject)).toEqual(repoB);
    expect(isWorktreeSessionMeta({ project: parsedProject })).toBe(true);

    expect(requiredGitHostControlVersion('list')).toBe(1);
    expect(requiredGitHostControlVersion('upsert')).toBe(1);
    expect(requiredGitHostControlVersion('mr-get-details')).toBe(2);
    expect(requiredGitHostControlVersion('list-repos')).toBe(2);

    const op = MachineGitHostControlOperationSchema.parse({
      action: 'mr-action',
      remoteRepo: repoB,
      mrNumber: 42,
      mrAction: { kind: 'resolve-discussion', discussionId: 'disc-1', resolved: true },
    });
    expect(op.action).toBe('mr-action');

    const largeCiphertext = 'A'.repeat(40_000);
    const envelope = {
      type: 'rpc-secret-envelope-v1' as const,
      algorithm: 'ECDH-P256-AES-256-GCM' as const,
      keyId: 'kid-1',
      ephemeralPublicKey: {
        kty: 'EC' as const,
        crv: 'P-256' as const,
        x: 'B'.repeat(43),
        y: 'C'.repeat(43),
      },
      iv: 'D'.repeat(16),
      ciphertext: largeCiphertext,
    };
    expect(RpcSecretEnvelopeSchema.safeParse(envelope).success).toBe(false);
    expect(MachineGitHostResultSecretEnvelopeSchema.safeParse(envelope).success).toBe(true);
  });
});
