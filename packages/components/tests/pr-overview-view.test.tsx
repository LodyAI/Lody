// @vitest-environment jsdom
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildPrOverviewRepoOptions,
  buildSessionPullRequestIndex,
  mergeRemotePullRequests,
  remoteRepoKey,
  type MachineId,
  type PrOverviewFilter,
  type PrOverviewGroupMode,
  type PrOverviewItem,
  type PrOverviewLinkedSession,
  type PrOverviewSortMode,
  type RemotePullRequestSummary,
  type SessionId,
  type SessionMeta,
} from '@lody/shared';
import {
  PrOverviewContent,
  type PrOverviewRemoteStatus,
} from '../src/components/prs/pr-overview-view';
import {
  planRepoPullRequestFetches,
  resolveMachinePrFetchCandidates,
} from '../src/hooks/use-repo-pull-requests';
import { createTestI18n, withTestI18n } from './test-i18n';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const NOW_MS = Date.parse('2026-12-23T12:00:00Z');
const LODY_REPO_KEY = remoteRepoKey({
  provider: 'github',
  baseUrl: 'https://github.com',
  repoPath: 'LodyAI/Lody',
});

function makeSession(
  overrides: Omit<Partial<SessionMeta>, 'id'> & { id: string }
): SessionMeta {
  const { id, ...rest } = overrides;
  return {
    title: rest.title ?? `Session ${id}`,
    userId: rest.userId ?? 'user-1',
    machineId: rest.machineId ?? ('machine-1' as MachineId),
    cliType: rest.cliType ?? 'builtin',
    agentType: rest.agentType ?? 'claude',
    createdAt: rest.createdAt ?? new Date(NOW_MS - 3_600_000).toISOString(),
    lastMessageAt: rest.lastMessageAt ?? NOW_MS - 1_200_000,
    ...rest,
    id: id as SessionId,
  };
}

function buildFixtureItems(): PrOverviewItem[] {
  const sessionItems = buildSessionPullRequestIndex({
    sessions: [
      makeSession({
        id: 'sess-settled',
        title: 'Settled chat on PR 101',
        settledAt: NOW_MS - 600_000,
        lastMessageAt: NOW_MS - 700_000,
        pullRequests: [{ url: 'https://github.com/LodyAI/Lody/pull/101', status: 'open' }],
      }),
      makeSession({
        id: 'sess-multi-a',
        title: 'Primary fix chat on PR 102',
        lastMessageAt: NOW_MS - 60_000,
        pullRequests: [{ url: 'https://github.com/LodyAI/Lody/pull/102', status: 'open' }],
      }),
      makeSession({
        id: 'sess-multi-b',
        title: 'Follow-up CI chat on PR 102',
        settledAt: NOW_MS - 120_000,
        lastMessageAt: NOW_MS - 180_000,
        pullRequests: [{ url: 'https://github.com/LodyAI/Lody/pull/102', status: 'open' }],
      }),
      makeSession({
        id: 'sess-merged-active',
        title: 'Active chat on merged PR 104',
        lastMessageAt: NOW_MS - 300_000,
        pullRequests: [{ url: 'https://github.com/LodyAI/Lody/pull/104', status: 'merged' }],
      }),
      makeSession({
        id: 'sess-merged-archived',
        title: 'Archived chat on merged PR 104',
        isArchived: true,
        lastMessageAt: NOW_MS - 900_000,
        pullRequests: [{ url: 'https://github.com/LodyAI/Lody/pull/104', status: 'merged' }],
      }),
    ],
    nowMs: NOW_MS,
  });

  const remotePrs: RemotePullRequestSummary[] = [
    {
      key: 'https://github.com/lodyai/lody/pull/101',
      provider: 'github',
      baseUrl: 'https://github.com',
      repoFullName: 'LodyAI/Lody',
      repoKey: LODY_REPO_KEY,
      number: 101,
      url: 'https://github.com/LodyAI/Lody/pull/101',
      title: 'feat: settled but unmerged PR',
      status: 'open',
      displayStatus: 'open',
      authorLogin: 'alice',
      headRefName: 'feat/settled',
      updatedAtMs: NOW_MS - 500_000,
      ci: 's',
      merge: 'c',
      reviewDecision: 'APPROVED',
    },
    {
      key: 'https://github.com/lodyai/lody/pull/102',
      provider: 'github',
      baseUrl: 'https://github.com',
      repoFullName: 'LodyAI/Lody',
      repoKey: LODY_REPO_KEY,
      number: 102,
      url: 'https://github.com/LodyAI/Lody/pull/102',
      title: 'fix: failing checks and conflicts',
      status: 'open',
      displayStatus: 'open',
      authorLogin: 'bob',
      headRefName: 'fix/conflict',
      updatedAtMs: NOW_MS - 60_000,
      ci: 'f',
      merge: 'd',
      reviewDecision: 'CHANGES_REQUESTED',
    },
    {
      key: 'https://github.com/lodyai/lody/pull/103',
      provider: 'github',
      baseUrl: 'https://github.com',
      repoFullName: 'LodyAI/Lody',
      repoKey: LODY_REPO_KEY,
      number: 103,
      url: 'https://github.com/LodyAI/Lody/pull/103',
      title: 'chore: remote-only PR without chat',
      status: 'open',
      displayStatus: 'open',
      authorLogin: 'carol',
      headRefName: 'chore/deps',
      updatedAtMs: NOW_MS - 200_000,
      ci: 's',
      merge: 'c',
    },
    {
      key: 'https://github.com/lodyai/lody/pull/104',
      provider: 'github',
      baseUrl: 'https://github.com',
      repoFullName: 'LodyAI/Lody',
      repoKey: LODY_REPO_KEY,
      number: 104,
      url: 'https://github.com/LodyAI/Lody/pull/104',
      title: 'feat: already merged PR',
      status: 'merged',
      displayStatus: 'merged',
      authorLogin: 'alice',
      updatedAtMs: NOW_MS - 300_000,
      ci: 's',
      merge: 'c',
    },
  ];

  return mergeRemotePullRequests(sessionItems, remotePrs);
}

function StatefulHarness({
  items,
  remoteStatus,
  initialFilter,
  nonArchivableSessionIds,
  onOpenPr,
  onOpenPrExternal,
  onOpenSession,
  onStartConversation,
  onArchiveActiveSessions,
}: {
  items: PrOverviewItem[];
  remoteStatus: PrOverviewRemoteStatus;
  initialFilter?: Partial<PrOverviewFilter>;
  nonArchivableSessionIds?: ReadonlySet<string>;
  onOpenPr?: (item: PrOverviewItem) => void;
  onOpenPrExternal?: (item: PrOverviewItem) => void;
  onOpenSession?: (session: PrOverviewLinkedSession, item: PrOverviewItem) => void;
  onStartConversation?: (item: PrOverviewItem) => void;
  onArchiveActiveSessions?: (sessionIds: string[], item: PrOverviewItem) => void;
}) {
  const [filter, setFilter] = useState<PrOverviewFilter>({
    repoKey: null,
    state: 'open',
    linkedOnly: false,
    attention: 'all',
    query: '',
    ...initialFilter,
  });
  const [groupMode, setGroupMode] = useState<PrOverviewGroupMode>('repo');
  const [sortMode, setSortMode] = useState<PrOverviewSortMode>('attention');
  const repoOptions = buildPrOverviewRepoOptions(items);

  return (
    <PrOverviewContent
      items={items}
      repoOptions={repoOptions}
      filter={filter}
      groupMode={groupMode}
      sortMode={sortMode}
      remoteStatus={remoteStatus}
      nowMs={NOW_MS}
      nonArchivableSessionIds={nonArchivableSessionIds}
      onFilterChange={(patch) => setFilter((prev) => ({ ...prev, ...patch }))}
      onGroupModeChange={setGroupMode}
      onSortModeChange={setSortMode}
      onRefresh={() => {}}
      onOpenPr={onOpenPr ?? (() => {})}
      onOpenPrExternal={onOpenPrExternal ?? (() => {})}
      onOpenSession={onOpenSession ?? (() => {})}
      onStartConversation={onStartConversation ?? (() => {})}
      onArchiveActiveSessions={onArchiveActiveSessions}
    />
  );
}

describe('PrOverviewContent', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
  });

  it('filters by settled-unmerged, linked-only, and state tabs while keeping attention order', () => {
    const items = buildFixtureItems();
    const i18n = createTestI18n();

    act(() => {
      root.render(
        withTestI18n(
          <StatefulHarness
            items={items}
            remoteStatus={{
              hasHostedGitHub: true,
              hasAnyRemoteAccess: true,
              isFetching: false,
              lastUpdatedAtMs: NOW_MS - 30_000,
              error: null,
            }}
          />,
          i18n
        )
      );
    });

    // Default Open view shows PRs #102 (failing CI, rank 0), #101 (settled unmerged, rank 1), #103 (remote-only, rank 2)
    const initialRows = [...container.querySelectorAll('[data-testid^="pr-row-"]')].map((el) =>
      el.getAttribute('data-testid')
    );
    expect(initialRows).toEqual(['pr-row-102', 'pr-row-101', 'pr-row-103']);
    expect(container.querySelector('[data-testid="pr-settled-unmerged-101"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="pr-overview-local-notice"]')).toBeNull();

    // Toggle "Settled · unmerged" filter -> only PR #101 remains
    const settledBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Settled · unmerged')
    )!;
    act(() => {
      settledBtn.click();
    });
    expect(
      [...container.querySelectorAll('[data-testid^="pr-row-"]')].map((el) =>
        el.getAttribute('data-testid')
      )
    ).toEqual(['pr-row-101']);

    // Turn off settled filter and turn on "Linked conversations" -> hides remote-only PR #103
    act(() => {
      settledBtn.click();
    });
    const linkedBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Linked conversations')
    )!;
    act(() => {
      linkedBtn.click();
    });
    expect(
      [...container.querySelectorAll('[data-testid^="pr-row-"]')].map((el) =>
        el.getAttribute('data-testid')
      )
    ).toEqual(['pr-row-102', 'pr-row-101']);
  });

  it('wires open PR, multi-session navigation, start conversation, and merged-chat cleanup', () => {
    const items = buildFixtureItems();
    const i18n = createTestI18n();
    const onOpenPr = vi.fn();
    const onOpenSession = vi.fn();
    const onStartConversation = vi.fn();
    const onArchiveActiveSessions = vi.fn();

    act(() => {
      root.render(
        withTestI18n(
          <StatefulHarness
            items={items}
            initialFilter={{ state: 'all' }}
            remoteStatus={{
              hasHostedGitHub: true,
              hasAnyRemoteAccess: true,
              isFetching: false,
              lastUpdatedAtMs: null,
              error: null,
            }}
            onOpenPr={onOpenPr}
            onOpenSession={onOpenSession}
            onStartConversation={onStartConversation}
            onArchiveActiveSessions={onArchiveActiveSessions}
          />,
          i18n
        )
      );
    });

    // Clicking PR title opens PR
    const pr101Row = container.querySelector('[data-testid="pr-row-101"]')!;
    const pr101TitleBtn = [...pr101Row.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('feat: settled but unmerged PR')
    )!;
    act(() => {
      pr101TitleBtn.click();
    });
    expect(onOpenPr).toHaveBeenCalledTimes(1);
    expect(onOpenPr.mock.calls[0]?.[0].number).toBe(101);

    // Clicking primary session pill opens that session
    const pr102Row = container.querySelector('[data-testid="pr-row-102"]')!;
    const primarySessionBtn = [...pr102Row.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Primary fix chat on PR 102')
    )!;
    act(() => {
      primarySessionBtn.click();
    });
    expect(onOpenSession).toHaveBeenCalledTimes(1);
    expect(onOpenSession.mock.calls[0]?.[0].sessionId).toBe('sess-multi-a');

    // Clicking +1 reveals the popover with the second linked session
    const moreBtn = [...pr102Row.querySelectorAll('button')].find(
      (b) => b.textContent?.trim() === '+1'
    )!;
    act(() => {
      moreBtn.click();
    });
    const followupBtn = [...document.body.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Follow-up CI chat on PR 102')
    )!;
    act(() => {
      followupBtn.click();
    });
    expect(onOpenSession).toHaveBeenCalledTimes(2);
    expect(onOpenSession.mock.calls[1]?.[0].sessionId).toBe('sess-multi-b');

    // Remote-only PR #103 offers "Start conversation"
    const pr103Row = container.querySelector('[data-testid="pr-row-103"]')!;
    const startConvBtn = [...pr103Row.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Start conversation')
    )!;
    act(() => {
      startConvBtn.click();
    });
    expect(onStartConversation).toHaveBeenCalledTimes(1);
    expect(onStartConversation.mock.calls[0]?.[0].number).toBe(103);

    // Merged PR #104 offers "Archive chats" for ONLY its non-archived session
    const pr104Row = container.querySelector('[data-testid="pr-row-104"]')!;
    const archiveBtn = [...pr104Row.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Archive chats')
    )!;
    act(() => {
      archiveBtn.click();
    });
    expect(onArchiveActiveSessions).toHaveBeenCalledTimes(1);
    expect(onArchiveActiveSessions.mock.calls[0]?.[0]).toEqual(['sess-merged-active']);
  });

  it('shows non-blocking zero-auth notice when remote GitHub access is unavailable', () => {
    const items = buildSessionPullRequestIndex({
      sessions: [
        makeSession({
          id: 'local-only-sess',
          title: 'Local PR session title',
          settledAt: NOW_MS - 10_000,
          pullRequests: [{ url: 'https://github.com/acme/private/pull/7', status: 'open' }],
        }),
      ],
      nowMs: NOW_MS,
    });
    const i18n = createTestI18n();

    act(() => {
      root.render(
        withTestI18n(
          <StatefulHarness
            items={items}
            remoteStatus={{
              hasHostedGitHub: false,
              hasAnyRemoteAccess: false,
              canRefresh: false,
              isFetching: false,
              lastUpdatedAtMs: null,
              error: null,
            }}
          />,
          i18n
        )
      );
    });

    expect(container.querySelector('[data-testid="pr-overview-local-notice"]')).not.toBeNull();
    expect(container.querySelector('button[aria-label="Refresh"]')).toBeNull();
    const row = container.querySelector('[data-testid="pr-row-7"]')!;
    expect(row.textContent).toContain('Local PR session title');
    expect(row.textContent).toContain('#7');
  });

  it('hides Archive chats when every active linked session is read-only / non-archivable', () => {
    const items = buildFixtureItems();
    const i18n = createTestI18n();

    act(() => {
      root.render(
        withTestI18n(
          <StatefulHarness
            items={items}
            initialFilter={{ state: 'all' }}
            nonArchivableSessionIds={new Set(['sess-merged-active'])}
            remoteStatus={{
              hasHostedGitHub: true,
              hasAnyRemoteAccess: true,
              isFetching: false,
              lastUpdatedAtMs: null,
              error: null,
            }}
            onArchiveActiveSessions={vi.fn()}
          />,
          i18n
        )
      );
    });

    const pr104Row = container.querySelector('[data-testid="pr-row-104"]')!;
    const archiveBtn = [...pr104Row.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Archive chats')
    );
    expect(archiveBtn).toBeUndefined();
  });
});

describe('planRepoPullRequestFetches security and priority boundaries', () => {
  const privateRepo = {
    provider: 'github' as const,
    baseUrl: 'https://github.com',
    repoFullName: 'corp/secret-repo',
  };
  const hostedRepo = {
    provider: 'github' as const,
    baseUrl: 'https://github.com',
    repoFullName: 'LodyAI/Lody',
  };
  const hostedMap = new Map([
    [
      LODY_REPO_KEY,
      {
        fullName: 'LodyAI/Lody',
        id: 123,
      },
    ],
  ]);

  it('blocks all outbound GitHub fetches in local-only desktop mode', () => {
    expect(
      planRepoPullRequestFetches({
        enabled: true,
        isLocalPlatform: true,
        workspaceId: 'local-ws',
        legacyStatus: 'allowed',
        githubStatus: 'allowed',
        hostedReposSettled: true,
        hostedRepoByKey: hostedMap,
        candidateRepos: [hostedRepo, privateRepo],
      })
    ).toEqual([]);
  });

  it('never leaks private repo names to anonymous public endpoints during pending admission or E2EE mode', () => {
    // Cold boot pending admission -> zero public probes
    expect(
      planRepoPullRequestFetches({
        enabled: true,
        isLocalPlatform: false,
        workspaceId: 'ws-e2ee',
        legacyStatus: 'pending',
        githubStatus: 'pending',
        hostedReposSettled: false,
        hostedRepoByKey: new Map(),
        candidateRepos: [privateRepo],
      })
    ).toEqual([]);

    // E2EE admitted (`legacyStatus: 'blocked'`) -> only explicitly authorized hosted repos, never unlinked repos
    expect(
      planRepoPullRequestFetches({
        enabled: true,
        isLocalPlatform: false,
        workspaceId: 'ws-e2ee',
        legacyStatus: 'blocked',
        githubStatus: 'allowed',
        hostedReposSettled: true,
        hostedRepoByKey: hostedMap,
        candidateRepos: [privateRepo, hostedRepo],
      })
    ).toEqual([
      {
        repoKey: LODY_REPO_KEY,
        repoFullName: 'LodyAI/Lody',
        mode: 'hosted',
        repositoryId: 123,
      },
    ]);
  });

  it('waits for hosted workspace repositories to settle before issuing public probes and prioritizes active session repos', () => {
    // While workspaceRepos is still loading (`hostedReposSettled: false`), unlinked repos do not fall through to public
    expect(
      planRepoPullRequestFetches({
        enabled: true,
        isLocalPlatform: false,
        workspaceId: 'ws-plain',
        legacyStatus: 'allowed',
        githubStatus: 'allowed',
        hostedReposSettled: false,
        hostedRepoByKey: new Map(),
        candidateRepos: [privateRepo],
      })
    ).toEqual([]);

    // Once settled in plaintext mode, hosted repos with active sessions sort ahead of dormant hosted repos
    const dormantKey = remoteRepoKey({
      provider: 'github',
      baseUrl: 'https://github.com',
      repoPath: 'LodyAI/dormant',
    });
    const plans = planRepoPullRequestFetches({
      enabled: true,
      isLocalPlatform: false,
      workspaceId: 'ws-plain',
      legacyStatus: 'allowed',
      githubStatus: 'allowed',
      hostedReposSettled: true,
      hostedRepoByKey: new Map([
        [dormantKey, { fullName: 'LodyAI/dormant', id: 1 }],
        [LODY_REPO_KEY, { fullName: 'LodyAI/Lody', id: 123 }],
      ]),
      candidateRepos: [hostedRepo, privateRepo],
      maxAllRepos: 2,
    });
    expect(plans.map((p) => `${p.mode}:${p.repoFullName}`)).toEqual([
      'hosted:LodyAI/Lody',
      'hosted:LodyAI/dormant',
    ]);
  });

  it('routes local-only desktop and E2EE repos through eligible v3 machines without hosted or public fallback', () => {
    const gitlabRepo = {
      provider: 'gitlab' as const,
      baseUrl: 'https://git.corp.internal/gitlab',
      repoFullName: 'team/service',
    };
    const privateKey = remoteRepoKey({
      provider: 'github',
      baseUrl: 'https://github.com',
      repoPath: privateRepo.repoFullName,
    });
    const gitlabKey = remoteRepoKey({
      provider: 'gitlab',
      baseUrl: gitlabRepo.baseUrl,
      repoPath: gitlabRepo.repoFullName,
    });

    const localMachine = {
      machineId: 'machine-local' as MachineId,
      canListGitHubPrs: true,
      canListGitLabMrs: true,
      isLocal: true,
      localRepoKeys: new Set([privateKey]),
    };
    const sharedMachine = {
      machineId: 'machine-shared' as MachineId,
      canListGitHubPrs: false,
      canListGitLabMrs: true,
      isLocal: false,
      localRepoKeys: new Set([privateKey, gitlabKey]),
    };

    // Local-only desktop: never uses hosted or public; uses local v3 machine for GitHub and matching machine for GitLab.
    const localPlans = planRepoPullRequestFetches({
      enabled: true,
      isLocalPlatform: true,
      workspaceId: 'local-ws',
      legacyStatus: 'allowed',
      githubStatus: 'allowed',
      hostedReposSettled: true,
      hostedRepoByKey: hostedMap,
      candidateRepos: [privateRepo, gitlabRepo],
      machineCandidates: [sharedMachine, localMachine],
    });
    expect(localPlans).toEqual([
      {
        repoKey: privateKey,
        repoFullName: 'corp/secret-repo',
        mode: 'machine_github',
        machineId: 'machine-local',
        allowPublicFallback: false,
      },
      {
        repoKey: gitlabKey,
        repoFullName: 'team/service',
        baseUrl: 'https://git.corp.internal/gitlab',
        mode: 'machine_gitlab',
        machineId: 'machine-shared',
      },
    ]);

    // Shared non-owned machine only -> NEVER selected for machine_github, still allowed for GitLab.
    const sharedOnlyE2ee = planRepoPullRequestFetches({
      enabled: true,
      isLocalPlatform: false,
      workspaceId: 'ws-e2ee',
      legacyStatus: 'blocked',
      githubStatus: 'blocked',
      hostedReposSettled: true,
      hostedRepoByKey: new Map(),
      candidateRepos: [privateRepo, gitlabRepo],
      machineCandidates: [sharedMachine],
    });
    expect(sharedOnlyE2ee).toEqual([
      {
        repoKey: gitlabKey,
        repoFullName: 'team/service',
        baseUrl: 'https://git.corp.internal/gitlab',
        mode: 'machine_gitlab',
        machineId: 'machine-shared',
      },
    ]);

    // Plaintext cloud desktop: hosted wins Tier 1; unlinked GitHub uses local v3 machine with public fallback enabled.
    const hybridPlans = planRepoPullRequestFetches({
      enabled: true,
      isLocalPlatform: false,
      workspaceId: 'ws-plain',
      legacyStatus: 'allowed',
      githubStatus: 'allowed',
      hostedReposSettled: true,
      hostedRepoByKey: hostedMap,
      candidateRepos: [privateRepo, hostedRepo],
      machineCandidates: [localMachine],
    });
    expect(hybridPlans).toEqual([
      {
        repoKey: LODY_REPO_KEY,
        repoFullName: 'LodyAI/Lody',
        mode: 'hosted',
        repositoryId: 123,
      },
      {
        repoKey: privateKey,
        repoFullName: 'corp/secret-repo',
        mode: 'machine_github',
        machineId: 'machine-local',
        allowPublicFallback: true,
      },
    ]);

    // E2EE owned remote machine uses machine_github with allowPublicFallback strictly false.
    const e2eeOwned = planRepoPullRequestFetches({
      enabled: true,
      isLocalPlatform: false,
      workspaceId: 'ws-e2ee',
      legacyStatus: 'blocked',
      githubStatus: 'blocked',
      hostedReposSettled: true,
      hostedRepoByKey: new Map(),
      candidateRepos: [privateRepo],
      machineCandidates: [
        {
          machineId: 'machine-owned-remote' as MachineId,
          canListGitHubPrs: true,
          canListGitLabMrs: true,
          isLocal: false,
        },
      ],
    });
    expect(e2eeOwned).toEqual([
      {
        repoKey: privateKey,
        repoFullName: 'corp/secret-repo',
        mode: 'machine_github',
        machineId: 'machine-owned-remote',
        allowPublicFallback: false,
      },
    ]);
  });

  it('prefers machines with local repo checkout, then session-preferred machine, then local machine', () => {
    const repoA = {
      provider: 'github' as const,
      baseUrl: 'https://github.com',
      repoFullName: 'acme/alpha',
    };
    const repoAKey = remoteRepoKey({
      provider: 'github',
      baseUrl: 'https://github.com',
      repoPath: repoA.repoFullName,
    });
    const mRemote = {
      machineId: 'm-remote' as MachineId,
      canListGitHubPrs: true,
      canListGitLabMrs: true,
      isLocal: false,
    };
    const mLocal = {
      machineId: 'm-local' as MachineId,
      canListGitHubPrs: true,
      canListGitLabMrs: true,
      isLocal: true,
    };

    const withPreferred = planRepoPullRequestFetches({
      enabled: true,
      isLocalPlatform: false,
      workspaceId: 'ws-e2ee',
      legacyStatus: 'blocked',
      githubStatus: 'blocked',
      hostedReposSettled: true,
      hostedRepoByKey: new Map(),
      candidateRepos: [repoA],
      machineCandidates: [mRemote, mLocal],
      preferredMachineByRepoKey: new Map([[repoAKey, 'm-remote' as MachineId]]),
    });
    expect(withPreferred[0]).toMatchObject({ mode: 'machine_github', machineId: 'm-remote' });

    const withoutPreferred = planRepoPullRequestFetches({
      enabled: true,
      isLocalPlatform: false,
      workspaceId: 'ws-e2ee',
      legacyStatus: 'blocked',
      githubStatus: 'blocked',
      hostedReposSettled: true,
      hostedRepoByKey: new Map(),
      candidateRepos: [repoA],
      machineCandidates: [mRemote, mLocal],
    });
    expect(withoutPreferred[0]).toMatchObject({ mode: 'machine_github', machineId: 'm-local' });
  });
});

describe('resolveMachinePrFetchCandidates workspace & E2EE guards', () => {
  const mLocal = 'm-local' as MachineId;
  const mOwnedE2ee = 'm-owned-e2ee' as MachineId;
  const mOwnedNoRemoteCtrl = 'm-owned-no-rc' as MachineId;
  const mShared = 'm-shared' as MachineId;

  const visibleMachines = new Map([
    [mLocal, { id: mLocal, protocolCapabilities: { gitHostControl: 3, e2eeRemoteControl: 1 } }],
    [
      mOwnedE2ee,
      { id: mOwnedE2ee, protocolCapabilities: { gitHostControl: 3, e2eeRemoteControl: 1 } },
    ],
    [mOwnedNoRemoteCtrl, { id: mOwnedNoRemoteCtrl, protocolCapabilities: { gitHostControl: 3 } }],
    [mShared, { id: mShared, protocolCapabilities: { gitHostControl: 3, e2eeRemoteControl: 1 } }],
  ]);

  it('drops all machine candidates when activeWorkspaceRuntime does not match workspaceId', () => {
    expect(
      resolveMachinePrFetchCandidates({
        isLocalPlatform: false,
        workspaceId: 'ws-b',
        legacyStatus: 'blocked',
        runtimeWorkspaceId: 'ws-a',
        runtimeContentMode: 'e2ee',
        localMachineId: mLocal,
        localCliStarting: false,
        realOnlineMachineIds: new Set([mLocal, mOwnedE2ee]),
        visibleMachines,
        ownedMachineIds: new Set([mLocal, mOwnedE2ee]),
      })
    ).toEqual([]);
  });

  it('excludes E2EE shared machines, remote machines lacking e2eeRemoteControl, and remote machines when protectedRpcAvailable is false', () => {
    const withoutProtectedRpc = resolveMachinePrFetchCandidates({
      isLocalPlatform: false,
      workspaceId: 'ws-e2ee',
      legacyStatus: 'blocked',
      runtimeWorkspaceId: 'ws-e2ee',
      runtimeContentMode: 'e2ee',
      runtimeProtectedRpcAvailable: false,
      localMachineId: mLocal,
      localCliStarting: false,
      realOnlineMachineIds: new Set([mLocal, mOwnedE2ee, mOwnedNoRemoteCtrl, mShared]),
      visibleMachines,
      ownedMachineIds: new Set([mLocal, mOwnedE2ee, mOwnedNoRemoteCtrl]),
      encryptedSharedMachineIds: new Set([mShared]),
    });
    expect(withoutProtectedRpc).toEqual([
      {
        machineId: mLocal,
        canListGitHubPrs: true,
        canListGitLabMrs: true,
        isLocal: true,
        localRepoKeys: undefined,
      },
    ]);

    const candidates = resolveMachinePrFetchCandidates({
      isLocalPlatform: false,
      workspaceId: 'ws-e2ee',
      legacyStatus: 'blocked',
      runtimeWorkspaceId: 'ws-e2ee',
      runtimeContentMode: 'e2ee',
      runtimeProtectedRpcAvailable: true,
      localMachineId: mLocal,
      localCliStarting: false,
      realOnlineMachineIds: new Set([mLocal, mOwnedE2ee, mOwnedNoRemoteCtrl, mShared]),
      visibleMachines,
      ownedMachineIds: new Set([mLocal, mOwnedE2ee, mOwnedNoRemoteCtrl]),
      encryptedSharedMachineIds: new Set([mShared]),
    });

    expect(candidates).toEqual([
      {
        machineId: mLocal,
        canListGitHubPrs: true,
        canListGitLabMrs: true,
        isLocal: true,
        localRepoKeys: undefined,
      },
      {
        machineId: mOwnedE2ee,
        canListGitHubPrs: true,
        canListGitLabMrs: true,
        isLocal: false,
        localRepoKeys: undefined,
      },
    ]);
  });

  it('restricts plaintext remote machines to GitLab only and waits while local CLI is starting', () => {
    const startingCandidates = resolveMachinePrFetchCandidates({
      isLocalPlatform: false,
      workspaceId: 'ws-plain',
      legacyStatus: 'allowed',
      runtimeWorkspaceId: 'ws-plain',
      runtimeContentMode: 'plaintext',
      localMachineId: mLocal,
      localCliStarting: true,
      realOnlineMachineIds: new Set([mShared]),
      visibleMachines,
      ownedMachineIds: new Set([mLocal]),
    });
    expect(startingCandidates).toEqual([
      {
        machineId: mShared,
        canListGitHubPrs: false,
        canListGitLabMrs: true,
        isLocal: false,
        localRepoKeys: undefined,
      },
    ]);
  });
});
