import { planPullRequestLifecycle } from '@lody/shared';
import { describe, expect, it } from 'vitest';
import type { SessionMeta, SessionId, SessionPullRequestMeta } from '@lody/shared';

import {
  getPullRequestNumber,
  getPullRequestRepoFullName,
  getSessionGitHubState,
} from '../src/lib/session-github-state';
import { prViewToSelectedTab } from '../src/components/sessions/pr-tab-target';
import {
  buildSessionProjectMemberRows,
  resolveSessionProjectMemberRow,
} from '../src/lib/session-project-members';
import { mapSessionMetaToSessionListRow } from '../src/components/sessions/session-list-rows';

const createPullRequest = (
  overrides: Partial<SessionPullRequestMeta> = {}
): SessionPullRequestMeta => ({
  url: 'https://github.com/loro-dev/lody/pull/1518',
  number: 1518,
  repository: 'loro-dev/lody',
  branch: 'fix/session-header-quick-actions-active-tab',
  status: 'open',
  reportedAt: '2026-03-27T10:00:00.000Z',
  ...overrides,
});

const createSession = (overrides: Partial<SessionMeta> = {}): SessionMeta =>
  ({
    id: 'session-1' as SessionId,
    machineId: 'machine-1',
    userId: 'user-1',
    createdAt: '2026-03-27T09:00:00.000Z',
    cliType: 'builtin',
    agentType: 'codex',
    ...overrides,
  }) as SessionMeta;

describe('getSessionGitHubState', () => {
  it('prefers the workspace owner session for PR and dirty state', () => {
    const parentSession = createSession({
      id: 'parent-session-1' as SessionId,
      repoFullName: 'loro-dev/lody',
      workspaceDirty: true,
      pullRequests: [createPullRequest()],
    });
    const childSession = createSession({
      id: 'child-session-2' as SessionId,
      parentSessionId: 'parent-session-1' as SessionId,
      repoFullName: 'loro-dev/lody',
      workspaceDirty: false,
      pullRequests: [],
    });

    const state = getSessionGitHubState(childSession, parentSession);

    expect(state.sourceSessionId).toBe(parentSession.id);
    expect(state.repoFullName).toBe('loro-dev/lody');
    expect(state.workspaceDirty).toBe(true);
    expect(state.hasChanges).toBe(true);
    expect(state.hasExistingPr).toBe(true);
    expect(state.latestPr?.number).toBe(1518);
  });

  it('reports hasChanges from committed diff stats even when the tree is clean', () => {
    const session = createSession({
      repoFullName: 'loro-dev/lody',
      workspaceDirty: false,
      diffStats: { allChange: { add: 12, del: 3 } },
      pullRequests: [],
    });

    const state = getSessionGitHubState(session);

    expect(state.sourceSessionId).toBe(session.id);
    // Clean working tree (agent already committed) but real committed changes:
    // Create PR must stay available, so hasChanges is true while dirty is false.
    expect(state.workspaceDirty).toBe(false);
    expect(state.hasChanges).toBe(true);
    expect(state.hasExistingPr).toBe(false);
  });

  it('prefers the URL over stale legacy number and repository fields', () => {
    const pr = {
      url: 'https://github.com/loro-dev/lody/pull/123',
      status: 'open' as const,
      number: 9,
      repository: 'loro-dev/other',
    };

    expect(getPullRequestNumber(pr)).toBe(123);
    expect(getPullRequestRepoFullName(pr)).toBe('loro-dev/lody');
  });

  it('resolves self-hosted GitLab local project context and MR state cleanly', () => {
    const mrUrl = 'https://git.corp.internal/org/team/app/-/merge_requests/19';
    const session = createSession({
      project: {
        kind: 'local',
        localProjectId: 'local-gl-1' as never,
        remoteRepo: {
          provider: 'gitlab',
          baseUrl: 'https://git.corp.internal',
          repoPath: 'org/team/app',
        },
      },
      pullRequests: [{ url: mrUrl, status: 'open' }],
      pullRequestState: { [mrUrl]: { s: 's', m: 'c', u: 1 } },
    });

    const state = getSessionGitHubState(session);
    expect(state.provider).toBe('gitlab');
    expect(state.repoFullName).toBe('org/team/app');
    expect(state.canShowGitHubActions).toBe(true);
    expect(state.hasExistingPr).toBe(true);
    expect(state.latestPrView?.provider).toBe('gitlab');
    expect(getPullRequestNumber(state.latestPr)).toBe(19);
    expect(getPullRequestRepoFullName(state.latestPr)).toBe('org/team/app');

    // Selecting a member with no remote must not leak the root GitLab provider.
    const noRemoteState = getSessionGitHubState(session, undefined, null);
    expect(noRemoteState.provider).toBeNull();
    expect(noRemoteState.remoteRepo).toBeNull();
    expect(noRemoteState.hasExistingPr).toBe(false);
  });
});

describe('multi-repository sessions', () => {
  const run = {
    id: '0b9a4a6e-6d2f-4f3a-9a53-0f3d1f0b2c11',
    name: 'Shop',
    root: 'project-shop-0b9a4a6e-6d2f-4f3a-9a53-0f3d1f0b2c11',
    members: {
      api: {
        o: 0,
        src: { kind: 'github', repoFullName: 'acme/api' },
        placement: { kind: 'root', dir: 'api' },
        path: 'api',
        base: 'HEAD',
      },
      web: {
        o: 1,
        src: { kind: 'github', repoFullName: 'acme/web' },
        placement: { kind: 'root', dir: 'web' },
        path: 'web',
        base: 'HEAD',
      },
    },
  } as unknown as NonNullable<SessionMeta['projectRun']>;

  it("shows the first member's own PR on the context stage, not the last one recorded", () => {
    const session = createSession({
      project: { kind: 'github', repoFullName: 'acme/api', branch: 'main' },
      repoFullName: 'acme/api',
      projectRun: run,
      pullRequests: [
        { url: 'https://github.com/acme/api/pull/7', status: 'open' },
        { url: 'https://github.com/acme/web/pull/9', status: 'open' },
      ],
    });
    expect(getSessionGitHubState(session).latestPr?.url).toBe('https://github.com/acme/api/pull/7');
  });

  it("describes the selected member's repository and PR", () => {
    const session = createSession({
      project: { kind: 'github', repoFullName: 'acme/api', branch: 'main' },
      repoFullName: 'acme/api',
      projectRun: run,
      pullRequests: [
        { url: 'https://github.com/acme/api/pull/7', status: 'open' },
        { url: 'https://github.com/acme/web/pull/9', status: 'draft' },
      ],
      pullRequestState: { 'https://github.com/acme/web/pull/9': { s: 'f', t: 1 } },
    });

    const state = getSessionGitHubState(session, undefined, 'acme/web');

    expect(state.repoFullName).toBe('acme/web');
    expect(state.latestPr?.url).toBe('https://github.com/acme/web/pull/9');
    expect(state.latestPrState?.s).toBe('f');
    expect(state.canShowGitHubActions).toBe(true);
    expect(state.hasExistingPr).toBe(true);
  });

  it('does not borrow another member’s PR for a member with no GitHub remote', () => {
    const session = createSession({
      project: { kind: 'github', repoFullName: 'acme/api', branch: 'main' },
      repoFullName: 'acme/api',
      projectRun: run,
      pullRequests: [{ url: 'https://github.com/acme/api/pull/7', status: 'open' }],
    });

    const state = getSessionGitHubState(session, undefined, null);

    expect(state.repoFullName).toBe('');
    expect(state.latestPr).toBeNull();
    expect(state.canShowGitHubActions).toBe(false);
    expect(state.hasExistingPr).toBe(false);
  });

  it('finds committed changes in member rows when a mixed group has no diffStats', () => {
    const mixedRun = {
      ...run,
      members: {
        api: { ...run.members.api, diff: { add: 4, del: 1 } },
        docs: {
          o: 1,
          access: 'additional',
          src: { kind: 'local', machineId: 'm1', localProjectId: 'docs' },
          placement: { kind: 'root', dir: 'docs' },
          path: 'docs',
          base: 'HEAD',
        },
      },
    } as unknown as NonNullable<SessionMeta['projectRun']>;
    const session = createSession({
      project: { kind: 'github', repoFullName: 'acme/api', branch: 'main' },
      repoFullName: 'acme/api',
      projectRun: mixedRun,
      pullRequests: [],
    });

    const state = getSessionGitHubState(session);

    // A non-Git Member has no diff, so the daemon cannot publish diffStats;
    // the per-Member fallback still has to enable Create PR after a commit.
    expect(state.workspaceDirty).toBe(false);
    expect(state.hasChanges).toBe(true);
  });
});

it('keeps repository-qualified PR selection while a webhook updates another repository', () => {
  const a = 'https://github.com/acme/api/pull/7';
  const b = 'https://github.com/acme/web/pull/7';
  const write = planPullRequestLifecycle(
    { url: b, status: 'merged', updatedAt: '2026-01-01T00:00:00Z' },
    undefined,
    'webhook'
  )!;
  const session = createSession({
    pullRequests: [
      { url: a, status: 'draft' },
      { url: b, status: 'open' },
    ],
    [write.field]: write.value,
  });
  expect(getSessionGitHubState(session, undefined, 'acme/api')).toMatchObject({
    hasExistingPr: true,
    latestPr: { url: a, status: 'draft' },
  });
  expect(getSessionGitHubState(session, undefined, 'acme/web')).toMatchObject({
    hasExistingPr: true,
    latestPr: { url: b, status: 'merged' },
  });
});

it('preserves subpath self-hosted GitLab MR tab targets and groups managed GitLab sessions by repo', () => {
  const mrUrl = 'https://git.corp.internal/gitlab/org/team/app/-/merge_requests/19';
  const session = createSession({
    project: {
      kind: 'gitlab',
      branch: 'main',
      remoteRepo: {
        provider: 'gitlab',
        baseUrl: 'https://git.corp.internal/gitlab',
        repoPath: 'org/team/app',
      },
    },
    pullRequests: [{ url: mrUrl, status: 'open' }],
  });

  const state = getSessionGitHubState(session);
  expect(state.provider).toBe('gitlab');
  expect(state.repoFullName).toBe('org/team/app');
  expect(state.latestPrView).toMatchObject({
    provider: 'gitlab',
    baseUrl: 'https://git.corp.internal/gitlab',
    repoFullName: 'org/team/app',
    number: 19,
  });
  expect(prViewToSelectedTab(state.latestPrView!)).toEqual({
    provider: 'gitlab',
    baseUrl: 'https://git.corp.internal/gitlab',
    repoFullName: 'org/team/app',
    prNumber: 19,
  });

  const row = mapSessionMetaToSessionListRow(session, 'Untitled');
  expect(row.repoFullName).toBe('org/team/app');
});

it('resolves gitlab provider for a project group member via row projection before any MR exists', () => {
  const gitlabRun = {
    members: {
      svc: {
        o: 0,
        access: 'worktree',
        src: { kind: 'local', machineId: 'm1', localProjectId: 'svc' },
        placement: { kind: 'root', dir: 'svc' },
        path: 'svc',
        base: 'main',
        remoteRepo: {
          provider: 'gitlab',
          baseUrl: 'https://git.corp.internal/gitlab',
          repoPath: 'team/svc',
        },
      },
    },
  } as unknown as NonNullable<SessionMeta['projectRun']>;
  const session = createSession({
    project: { kind: 'local', localProjectId: 'svc', useWorktree: true } as unknown as SessionMeta['project'],
    projectRun: gitlabRun,
    pullRequests: [],
  });
  const rows = buildSessionProjectMemberRows(session);
  const selected = resolveSessionProjectMemberRow(rows, null);
  expect(selected?.repoFullName).toBe('team/svc');
  expect(selected?.remoteRepo?.provider).toBe('gitlab');
  const state = getSessionGitHubState(
    session,
    undefined,
    selected?.repoFullName ?? null,
    selected?.remoteRepo ?? null
  );
  expect(state.provider).toBe('gitlab');
  expect(state.canShowGitHubActions).toBe(true);
});

it('disambiguates mixed github and gitlab project group members sharing a repo path via activeRemoteRepo', () => {
  const ghUrl = 'https://github.com/team/svc/pull/10';
  const glUrl = 'https://git.corp.internal/gitlab/team/svc/-/merge_requests/20';
  const mixedRun = {
    members: {
      gl: {
        o: 0,
        access: 'worktree',
        src: { kind: 'local', machineId: 'm1', localProjectId: 'svc-gl' },
        placement: { kind: 'root', dir: 'gl' },
        path: 'gl',
        base: 'main',
        remoteRepo: {
          provider: 'gitlab',
          baseUrl: 'https://git.corp.internal/gitlab',
          repoPath: 'team/svc',
        },
      },
      gh: {
        o: 1,
        access: 'worktree',
        src: { kind: 'github', repoFullName: 'team/svc' },
        placement: { kind: 'root', dir: 'gh' },
        path: 'gh',
        base: 'main',
      },
    },
  } as unknown as NonNullable<SessionMeta['projectRun']>;
  const session = createSession({
    project: { kind: 'github', repoFullName: 'team/svc', branch: 'main' },
    repoFullName: 'team/svc',
    projectRun: mixedRun,
    pullRequests: [
      { url: glUrl, status: 'open' },
      { url: ghUrl, status: 'open' },
    ],
  });
  const rows = buildSessionProjectMemberRows(session);
  const glRow = resolveSessionProjectMemberRow(rows, 'gl' as never);
  expect(glRow?.pr?.url).toBe(glUrl);
  const glState = getSessionGitHubState(
    session,
    undefined,
    glRow?.repoFullName ?? null,
    glRow?.remoteRepo ?? null
  );
  expect(glState.provider).toBe('gitlab');
  expect(glState.remoteRepo?.baseUrl).toBe('https://git.corp.internal/gitlab');
  expect(glState.latestPr?.url).toBe(glUrl);
  expect(glState.pullRequestHistory.map((v) => v.url)).toEqual([glUrl]);

  const ghRow = resolveSessionProjectMemberRow(rows, 'gh' as never);
  expect(ghRow?.pr?.url).toBe(ghUrl);
  const ghState = getSessionGitHubState(
    session,
    undefined,
    ghRow?.repoFullName ?? null,
    ghRow?.remoteRepo ?? null
  );
  expect(ghState.provider).toBe('github');
  expect(ghState.remoteRepo?.baseUrl).toBe('https://github.com');
  expect(ghState.latestPr?.url).toBe(ghUrl);
  expect(ghState.pullRequestHistory.map((v) => v.url)).toEqual([ghUrl]);
});
