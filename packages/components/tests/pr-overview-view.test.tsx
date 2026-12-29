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
  resolvePrOverviewDetailMachineId,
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

function makeSession(overrides: Omit<Partial<SessionMeta>, 'id'> & { id: string }): SessionMeta {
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
  initialGroupMode = 'time',
  initialSortMode = 'updated',
  initialSelectedPrKey = null,
  nonArchivableSessionIds,
  onSelectPr,
  onOpenSession,
  onArchiveActiveSessions,
}: {
  items: PrOverviewItem[];
  remoteStatus: PrOverviewRemoteStatus;
  initialFilter?: Partial<PrOverviewFilter>;
  initialGroupMode?: PrOverviewGroupMode;
  initialSortMode?: PrOverviewSortMode;
  initialSelectedPrKey?: string | null;
  nonArchivableSessionIds?: ReadonlySet<string>;
  onSelectPr?: (item: PrOverviewItem) => void;
  onOpenSession?: (session: PrOverviewLinkedSession, item: PrOverviewItem) => void;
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
  const [groupMode, setGroupMode] = useState<PrOverviewGroupMode>(initialGroupMode);
  const [sortMode, setSortMode] = useState<PrOverviewSortMode>(initialSortMode);
  const [selectedPrKey, setSelectedPrKey] = useState<string | null>(initialSelectedPrKey);
  const repoOptions = buildPrOverviewRepoOptions(items);

  return (
    <PrOverviewContent
      items={items}
      repoOptions={repoOptions}
      filter={filter}
      groupMode={groupMode}
      sortMode={sortMode}
      remoteStatus={remoteStatus}
      selectedPrKey={selectedPrKey}
      nowMs={NOW_MS}
      nonArchivableSessionIds={nonArchivableSessionIds}
      onFilterChange={(patch) => setFilter((prev) => ({ ...prev, ...patch }))}
      onGroupModeChange={setGroupMode}
      onSortModeChange={setSortMode}
      onRefresh={() => {}}
      onSelectPr={(item) => {
        setSelectedPrKey(item.key);
        onSelectPr?.(item);
      }}
      onCloseDetail={() => setSelectedPrKey(null)}
      onOpenSession={onOpenSession ?? (() => {})}
      onArchiveActiveSessions={onArchiveActiveSessions}
      renderDetailPanel={(item) => (
        <div data-testid={`detail-for-${item.number}`}>{item.title}</div>
      )}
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

  it('groups by recency by default and filters across underline tabs and the Filter menu', () => {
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

    // Default Open view grouped by recency (updated descending): #102 (1m), #103 (3m), #101 (8m)
    expect(container.querySelector('[data-testid="pr-recency-group-today"]')).not.toBeNull();
    const initialRows = [...container.querySelectorAll('[data-testid^="pr-row-"]')].map((el) =>
      el.getAttribute('data-testid')
    );
    expect(initialRows).toEqual(['pr-row-102', 'pr-row-103', 'pr-row-101']);
    expect(container.querySelector('[data-testid="pr-settled-unmerged-101"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="pr-overview-local-notice"]')).toBeNull();

    // Switch to "Needs attention" tab -> #102 (failing CI/conflicts) and #101 (settled unmerged)
    const attentionTab = [...container.querySelectorAll('[role="tab"]')].find((tab) =>
      tab.textContent?.includes('Needs attention')
    ) as HTMLButtonElement;
    act(() => {
      attentionTab.click();
    });
    expect(
      [...container.querySelectorAll('[data-testid^="pr-row-"]')].map((el) =>
        el.getAttribute('data-testid')
      )
    ).toEqual(['pr-row-102', 'pr-row-101']);

    // Switch to "Linked" tab -> hides remote-only PR #103
    const linkedTab = [...container.querySelectorAll('[role="tab"]')].find((tab) =>
      tab.textContent?.includes('Linked')
    ) as HTMLButtonElement;
    act(() => {
      linkedTab.click();
    });
    expect(
      [...container.querySelectorAll('[data-testid^="pr-row-"]')].map((el) =>
        el.getAttribute('data-testid')
      )
    ).toEqual(['pr-row-102', 'pr-row-101']);

    // Open Filter menu and toggle "Settled · unmerged" -> only #101 remains
    const filterBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="pr-overview-filter-menu"]'
    )!;
    act(() => {
      filterBtn.click();
    });
    const settledMenuItem = [...document.body.querySelectorAll('[role="menuitemcheckbox"]')].find(
      (item) => item.textContent?.includes('Settled · unmerged')
    ) as HTMLElement;
    act(() => {
      settledMenuItem.click();
    });
    expect(
      [...container.querySelectorAll('[data-testid^="pr-row-"]')].map((el) =>
        el.getAttribute('data-testid')
      )
    ).toEqual(['pr-row-101']);
  });

  it('opens PR detail inline in split pane on row select, closes on Escape, and wires session/archive actions', () => {
    const items = buildFixtureItems();
    const i18n = createTestI18n();
    const onSelectPr = vi.fn();
    const onOpenSession = vi.fn();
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
            onSelectPr={onSelectPr}
            onOpenSession={onOpenSession}
            onArchiveActiveSessions={onArchiveActiveSessions}
          />,
          i18n
        )
      );
    });

    // Clicking PR row selects it and opens the split detail pane inline
    expect(container.querySelector('[data-testid="pr-overview-detail-pane"]')).toBeNull();
    const pr101Row = container.querySelector('[data-testid="pr-row-101"]')!;
    const pr101SelectBtn = pr101Row.querySelector('button')!;
    act(() => {
      pr101SelectBtn.click();
    });
    expect(onSelectPr).toHaveBeenCalledTimes(1);
    expect(onSelectPr.mock.calls[0]?.[0].number).toBe(101);
    expect(pr101Row.getAttribute('data-selected')).toBe('true');
    expect(container.querySelector('[data-testid="detail-for-101"]')).not.toBeNull();

    // Selecting a remote-only PR (#103) switches the split detail pane in-place
    const pr103Row = container.querySelector('[data-testid="pr-row-103"]')!;
    act(() => {
      pr103Row.querySelector('button')!.click();
    });
    expect(container.querySelector('[data-testid="detail-for-103"]')).not.toBeNull();

    // Pressing Escape closes the split detail pane
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(container.querySelector('[data-testid="pr-overview-detail-pane"]')).toBeNull();

    // Pressing '/' focuses the search input
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '/', bubbles: true }));
    });
    const searchInput = container.querySelector<HTMLInputElement>(
      'input[aria-label="Search pull requests"]'
    )!;
    expect(document.activeElement).toBe(searchInput);

    // Clicking single-session chip on PR #101 opens that session directly
    const sessionChip101 = container.querySelector<HTMLButtonElement>(
      '[data-testid="pr-session-chip-101"]'
    )!;
    act(() => {
      sessionChip101.click();
    });
    expect(onOpenSession).toHaveBeenCalledTimes(1);
    expect(onOpenSession.mock.calls[0]?.[0].sessionId).toBe('sess-settled');

    // Clicking multi-session chip on PR #102 opens the popover listing both linked sessions
    const sessionChip102 = container.querySelector<HTMLButtonElement>(
      '[data-testid="pr-session-chip-102"]'
    )!;
    act(() => {
      sessionChip102.click();
    });
    const followupBtn = [...document.body.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Follow-up CI chat on PR 102')
    )!;
    act(() => {
      followupBtn.click();
    });
    expect(onOpenSession).toHaveBeenCalledTimes(2);
    expect(onOpenSession.mock.calls[1]?.[0].sessionId).toBe('sess-multi-b');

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

  it('omits unfetched state counts and matches repository counts to the active state filter', () => {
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
              lastUpdatedAtMs: null,
              error: null,
            }}
          />,
          i18n
        )
      );
    });

    // Under default state='open', only Open shows a count (3); unfetched Merged/Closed omit counts.
    const filterBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="pr-overview-filter-menu"]'
    )!;
    act(() => {
      filterBtn.click();
    });
    const radioItems = [...document.body.querySelectorAll('[role="menuitemradio"]')];
    const openOption = radioItems.find((el) => el.textContent?.startsWith('Open'));
    const mergedOption = radioItems.find((el) => el.textContent?.startsWith('Merged'));
    const closedOption = radioItems.find((el) => el.textContent?.startsWith('Closed'));
    const allReposOption = radioItems.find((el) => el.textContent?.includes('All repositories'));
    const lodyRepoOption = radioItems.find((el) => el.textContent?.includes('LodyAI/Lody'));

    expect(openOption?.textContent).toContain('3');
    expect(mergedOption?.textContent).toBe('Merged');
    expect(closedOption?.textContent).toBe('Closed');
    expect(allReposOption?.textContent).toContain('3');
    expect(lodyRepoOption?.textContent).toContain('3');

    // Switching state to Merged updates repository counts to reflect merged items (1), not openCount (3).
    act(() => {
      (mergedOption as HTMLElement).click();
    });
    act(() => {
      filterBtn.click();
    });
    const afterRadioItems = [...document.body.querySelectorAll('[role="menuitemradio"]')];
    const mergedAfter = afterRadioItems.find((el) => el.textContent?.startsWith('Merged'));
    const allReposAfter = afterRadioItems.find((el) =>
      el.textContent?.includes('All repositories')
    );
    const lodyRepoAfter = afterRadioItems.find((el) => el.textContent?.includes('LodyAI/Lody'));

    expect(mergedAfter?.textContent).toContain('1');
    expect(allReposAfter?.textContent).toContain('1');
    expect(lodyRepoAfter?.textContent).toContain('1');
  });

  it('ignores Escape and / shortcuts while a blocking modal or menu overlay is open', () => {
    const items = buildFixtureItems();
    const i18n = createTestI18n();

    act(() => {
      root.render(
        withTestI18n(
          <StatefulHarness
            items={items}
            initialSelectedPrKey="https://github.com/lodyai/lody/pull/101"
            remoteStatus={{
              hasHostedGitHub: true,
              hasAnyRemoteAccess: true,
              isFetching: false,
              lastUpdatedAtMs: null,
              error: null,
            }}
          />,
          i18n
        )
      );
    });

    expect(container.querySelector('[data-testid="detail-for-101"]')).not.toBeNull();

    // Simulate an open Settings dialog overlay.
    const modal = document.createElement('div');
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('data-open', '');
    document.body.appendChild(modal);
    try {
      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      });
      // Detail pane must remain open while a dialog overlay is active.
      expect(container.querySelector('[data-testid="detail-for-101"]')).not.toBeNull();

      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: '/', bubbles: true }));
      });
      const searchInput = container.querySelector<HTMLInputElement>(
        'input[aria-label="Search pull requests"]'
      )!;
      expect(document.activeElement).not.toBe(searchInput);
    } finally {
      modal.remove();
    }

    // Once the overlay closes, Escape closes the detail pane normally.
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(container.querySelector('[data-testid="pr-overview-detail-pane"]')).toBeNull();
  });
});

describe('resolvePrOverviewDetailMachineId GitLab and E2EE validation', () => {
  const gitlabRepoKey = remoteRepoKey({
    provider: 'gitlab',
    baseUrl: 'https://gitlab.example.com',
    repoPath: 'acme/platform',
  });

  it('skips offline or incapable session machines for GitLab MRs and never falls back to ineligible localMachineId', () => {
    const offlineId = 'm-offline' as MachineId;
    const oldLocalId = 'm-local-v1' as MachineId;
    const onlineGitLabId = 'm-online-gl' as MachineId;
    const visibleMachines = new Map([
      [offlineId, { id: offlineId, protocolCapabilities: { gitHostControl: 3 } }],
      [oldLocalId, { id: oldLocalId, protocolCapabilities: { gitHostControl: 1 } }],
      [onlineGitLabId, { id: onlineGitLabId, protocolCapabilities: { gitHostControl: 3 } }],
    ]);

    const item = {
      provider: 'gitlab' as const,
      repoKey: gitlabRepoKey,
      primarySession: { machineId: offlineId } as PrOverviewLinkedSession,
    };

    expect(
      resolvePrOverviewDetailMachineId({
        item,
        preferredMachineByRepoKey: new Map([[gitlabRepoKey, offlineId]]),
        isLocalPlatform: false,
        workspaceId: 'ws-1',
        legacyStatus: 'allowed',
        runtimeWorkspaceId: 'ws-1',
        runtimeContentMode: 'ordinary',
        runtimeProtectedRpcAvailable: false,
        localMachineId: oldLocalId,
        localCliStarting: false,
        onlineMachineIds: new Set([onlineGitLabId]),
        realOnlineMachineIds: new Set([onlineGitLabId]),
        visibleMachines,
        ownedMachineIds: new Set([oldLocalId, onlineGitLabId]),
      })
    ).toBe(onlineGitLabId);

    // When no online machine supports GitLab MR RPC, return null instead of ineligible localMachineId.
    expect(
      resolvePrOverviewDetailMachineId({
        item,
        preferredMachineByRepoKey: new Map(),
        isLocalPlatform: false,
        workspaceId: 'ws-1',
        legacyStatus: 'allowed',
        runtimeWorkspaceId: 'ws-1',
        runtimeContentMode: 'ordinary',
        runtimeProtectedRpcAvailable: false,
        localMachineId: oldLocalId,
        localCliStarting: false,
        onlineMachineIds: new Set(),
        realOnlineMachineIds: new Set(),
        visibleMachines,
        ownedMachineIds: new Set([oldLocalId]),
      })
    ).toBeNull();
  });

  it('enforces owned e2eeRemoteControl machines for remote GitLab MRs in E2EE workspaces', () => {
    const sharedRemoteId = 'm-shared' as MachineId;
    const ownedRemoteId = 'm-owned' as MachineId;
    const visibleMachines = new Map([
      [
        sharedRemoteId,
        { id: sharedRemoteId, protocolCapabilities: { gitHostControl: 3, e2eeRemoteControl: 1 } },
      ],
      [
        ownedRemoteId,
        { id: ownedRemoteId, protocolCapabilities: { gitHostControl: 3, e2eeRemoteControl: 1 } },
      ],
    ]);

    expect(
      resolvePrOverviewDetailMachineId({
        item: {
          provider: 'gitlab',
          repoKey: gitlabRepoKey,
          primarySession: { machineId: sharedRemoteId } as PrOverviewLinkedSession,
        },
        preferredMachineByRepoKey: new Map([[gitlabRepoKey, sharedRemoteId]]),
        isLocalPlatform: false,
        workspaceId: 'ws-e2ee',
        legacyStatus: 'blocked',
        runtimeWorkspaceId: 'ws-e2ee',
        runtimeContentMode: 'e2ee',
        runtimeProtectedRpcAvailable: true,
        localMachineId: null,
        localCliStarting: false,
        onlineMachineIds: new Set([sharedRemoteId, ownedRemoteId]),
        realOnlineMachineIds: new Set([sharedRemoteId, ownedRemoteId]),
        visibleMachines,
        ownedMachineIds: new Set([sharedRemoteId, ownedRemoteId]),
        encryptedSharedMachineIds: new Set([sharedRemoteId]),
      })
    ).toBe(ownedRemoteId);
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
