import { describe, expect, it } from 'vitest';
import type { SessionMeta } from '@lody/shared';
import { getSessionGitHubState } from '../src/lib/session-github-state';
import {
  resolveSessionInfoBarAutoDeliveryAction,
  resolveSessionInfoBarContext,
  resolveSessionInfoBarGitHubActionIds,
  shouldDisableSessionInfoBarGitHubActionForHydration,
} from '../src/components/sessions/session-info-action-state';

const BASE_INPUT = {
  canMutatePr: true,
  canShowGitHubActions: true,
  hasExistingPr: false,
  workspaceDirty: false,
  workspaceUnpushed: false,
  hasChanges: false,
  isAgentBusy: false,
};

describe('resolveSessionInfoBarGitHubActionIds', () => {
  it('uses compact owner PR metadata to replace Create PR in both the conversation and child tab', () => {
    const owner = {
      project: { kind: 'local', localProjectId: 'local-1', githubRepoFullName: 'owner/repo' },
      workspaceDirty: true,
      pullRequests: [{ url: 'https://github.com/owner/repo/pull/55', status: 'open' }],
    } as SessionMeta;
    for (const state of [
      getSessionGitHubState(owner),
      getSessionGitHubState({ pullRequests: [] } as unknown as SessionMeta, owner),
    ]) {
      expect(state.latestPr).toEqual(owner.pullRequests?.[0]);
      expect(
        resolveSessionInfoBarGitHubActionIds({
          ...BASE_INPUT,
          ...state,
          prStatus: state.latestPr?.status,
        })
      ).toEqual(['commit-and-push']);
    }
  });

  it('offers Create PR (but not Commit & Push) for a committed, clean GitHub-capable workspace without a PR', () => {
    // The agent committed everything: tree is clean (not dirty) but there are
    // real committed changes to open a PR from. Create PR must still show;
    // Commit & Push must not, since there is nothing uncommitted to commit.
    expect(
      resolveSessionInfoBarGitHubActionIds({
        ...BASE_INPUT,
        workspaceDirty: false,
        hasChanges: true,
      })
    ).toEqual(['create-pr', 'create-draft-pr']);
  });

  it('does not offer Create PR before the workspace has any changes', () => {
    expect(resolveSessionInfoBarGitHubActionIds(BASE_INPUT)).toEqual([]);
  });

  it('offers Commit & Push ahead of Ready for review on a dirty draft PR', () => {
    expect(
      resolveSessionInfoBarGitHubActionIds({
        ...BASE_INPUT,
        hasExistingPr: true,
        workspaceDirty: true,
        prStatus: 'draft',
        prMergeState: 'd',
        prCiState: 'f',
      })
    ).toEqual(['commit-and-push', 'ready-for-review']);
  });

  it('holds ready-for-review while an open PR is still settling mergeability', () => {
    const openPr = {
      ...BASE_INPUT,
      hasExistingPr: true,
      prStatus: 'open' as const,
      isReadySettling: true,
    };

    // Prevents collapsing to an empty action slot before prMergeState arrives.
    expect(resolveSessionInfoBarGitHubActionIds(openPr)).toEqual(['ready-for-review']);
    // Hands off immediately once mergeability or a repair action is available.
    expect(resolveSessionInfoBarGitHubActionIds({ ...openPr, prMergeState: 'c' })).toEqual([
      'merge',
    ]);
    expect(resolveSessionInfoBarGitHubActionIds({ ...openPr, prMergeState: 'd' })).toEqual([
      'resolve-conflicts',
    ]);
    // Releases cleanly once settling ends.
    expect(resolveSessionInfoBarGitHubActionIds({ ...openPr, isReadySettling: false })).toEqual([]);
  });

  it('ranks conflict repair, CI repair, and direct merge when the worktree is clean', () => {
    const existingPr = {
      ...BASE_INPUT,
      hasExistingPr: true,
      prStatus: 'open' as const,
    };

    expect(
      resolveSessionInfoBarGitHubActionIds({
        ...existingPr,
        prMergeState: 'd',
        prCiState: 'f',
      })
    ).toEqual(['resolve-conflicts', 'fix-ci-errors']);
    expect(
      resolveSessionInfoBarGitHubActionIds({
        ...existingPr,
        prMergeState: 'c',
        prCiState: 'f',
      })
    ).toEqual(['fix-ci-errors', 'merge']);
    expect(
      resolveSessionInfoBarGitHubActionIds({
        ...existingPr,
        prMergeState: 'c',
        prCiState: 's',
      })
    ).toEqual(['merge']);
  });

  it('offers Merge whenever GitHub would accept it, including while CI runs', () => {
    const openPr = { ...BASE_INPUT, hasExistingPr: true, prStatus: 'open' as const };
    expect(
      resolveSessionInfoBarGitHubActionIds({ ...openPr, prMergeState: 'u', prCiState: 'p' })
    ).toEqual(['merge']);
    expect(
      resolveSessionInfoBarGitHubActionIds({ ...openPr, prMergeState: 'u', prCiState: 'f' })
    ).toEqual(['fix-ci-errors', 'merge']);
    for (const prMergeState of ['b', 'h', 'd'] as const) {
      expect(
        resolveSessionInfoBarGitHubActionIds({ ...openPr, prMergeState, prCiState: 'p' })
      ).not.toContain('merge');
    }
    expect(resolveSessionInfoBarGitHubActionIds({ ...openPr, prCiState: 'p' })).toEqual([]);
  });

  it('puts Commit & Push ahead of conflict repair, CI repair, and merge on a dirty PR', () => {
    // The machine no longer auto-commits at the end of a turn, so a dirty tree
    // means the PR head is NOT the author's latest work. Merging or "fixing" CI
    // first would act on a stale head, so the uncommitted work leads and the
    // rest stay reachable through the chevron.
    const dirtyPr = {
      ...BASE_INPUT,
      hasExistingPr: true,
      workspaceDirty: true,
      prStatus: 'open' as const,
    };

    expect(
      resolveSessionInfoBarGitHubActionIds({
        ...dirtyPr,
        prMergeState: 'd',
        prCiState: 'f',
      })
    ).toEqual(['commit-and-push', 'resolve-conflicts', 'fix-ci-errors']);
    expect(
      resolveSessionInfoBarGitHubActionIds({
        ...dirtyPr,
        prMergeState: 'c',
        prCiState: 's',
      })
    ).toEqual(['commit-and-push', 'merge']);
  });

  it('keeps Commit & Push ahead of Merge after a commit whose push did not land', () => {
    // The regression this guards: `workspaceDirty` comes from `git status`, so it
    // goes false the instant the agent commits. A commit whose push failed leaves
    // a clean tree while the PR head is still the previous commit — and with only
    // the dirty flag the bar would drop the action and offer Merge, landing a PR
    // that is missing the local commits.
    expect(
      resolveSessionInfoBarGitHubActionIds({
        ...BASE_INPUT,
        hasExistingPr: true,
        workspaceDirty: false,
        workspaceUnpushed: true,
        prStatus: 'open',
        prMergeState: 'c',
        prCiState: 's',
      })
    ).toEqual(['commit-and-push', 'merge']);
  });

  it('offers no PR action after the PR is terminal', () => {
    expect(
      resolveSessionInfoBarGitHubActionIds({
        ...BASE_INPUT,
        hasExistingPr: true,
        workspaceDirty: true,
        prStatus: 'merged',
      })
    ).toEqual([]);
  });

  it('offers merge-when-ready for blocked PRs when auto-merge is allowed and hides merge once queued or armed', () => {
    expect(
      resolveSessionInfoBarGitHubActionIds({
        ...BASE_INPUT,
        hasExistingPr: true,
        prStatus: 'open',
        prMergeState: 'b',
        prCiState: 'p',
        canEnableAutoMerge: true,
      })
    ).toEqual(['merge-when-ready']);

    expect(
      resolveSessionInfoBarGitHubActionIds({
        ...BASE_INPUT,
        hasExistingPr: true,
        prStatus: 'open',
        prMergeState: 'c',
        prCiState: 's',
        prQueuedForMerge: true,
      })
    ).toEqual([]);

    expect(
      resolveSessionInfoBarGitHubActionIds({
        ...BASE_INPUT,
        hasExistingPr: true,
        prStatus: 'open',
        prMergeState: 'h',
        prCiState: 's',
        prMergeQueueEnabled: true,
      })
    ).toEqual(['merge']);

    expect(
      resolveSessionInfoBarGitHubActionIds({
        ...BASE_INPUT,
        hasExistingPr: true,
        prStatus: 'open',
        prMergeState: 'b',
        prCiState: 'p',
        prAutoMergeEnabled: true,
        canEnableAutoMerge: true,
      })
    ).toEqual([]);
  });

  it('hides agent-driven actions while the agent is busy or GitHub is unavailable', () => {
    expect(
      resolveSessionInfoBarGitHubActionIds({
        ...BASE_INPUT,
        workspaceDirty: true,
        isAgentBusy: true,
      })
    ).toEqual([]);
    expect(
      resolveSessionInfoBarGitHubActionIds({
        ...BASE_INPUT,
        workspaceDirty: true,
        canShowGitHubActions: false,
      })
    ).toEqual([]);
  });
});

describe('shouldDisableSessionInfoBarGitHubActionForHydration', () => {
  it('disables only actions that dispatch a Session Turn while the document hydrates', () => {
    for (const actionId of [
      'create-pr',
      'create-draft-pr',
      'commit-and-push',
      'fix-ci-errors',
      'resolve-conflicts',
    ] as const) {
      expect(shouldDisableSessionInfoBarGitHubActionForHydration(actionId, false)).toBe(true);
      expect(shouldDisableSessionInfoBarGitHubActionForHydration(actionId, true)).toBe(false);
    }

    expect(shouldDisableSessionInfoBarGitHubActionForHydration('ready-for-review', false)).toBe(
      false
    );
    expect(shouldDisableSessionInfoBarGitHubActionForHydration('merge', false)).toBe(false);
  });
});

it('keeps local agent repair actions without offering unavailable hosted mutations', () => {
  expect(
    resolveSessionInfoBarGitHubActionIds({
      ...BASE_INPUT,
      canMutatePr: false,
      hasExistingPr: true,
      prStatus: 'draft',
      workspaceDirty: true,
    })
  ).toEqual(['commit-and-push']);
  expect(
    resolveSessionInfoBarGitHubActionIds({
      ...BASE_INPUT,
      canMutatePr: false,
      hasExistingPr: true,
      prStatus: 'open',
      prCiState: 'f',
    })
  ).toEqual(['fix-ci-errors']);
});

describe('resolveSessionInfoBarAutoDeliveryAction', () => {
  const BASE_DELIVERY = {
    canShowRemoteActions: true,
    gitHostProvider: 'github',
    continuationAutoDeliver: false,
    autoDeliveryStatusState: null,
    isEncryptedWorkspace: false,
    settingsUnavailable: false,
  } as const;

  it('restricts Auto delivery to GitHub and GitLab remotes', () => {
    expect(resolveSessionInfoBarAutoDeliveryAction(BASE_DELIVERY)).toEqual({
      available: true,
      active: false,
    });
    expect(
      resolveSessionInfoBarAutoDeliveryAction({ ...BASE_DELIVERY, gitHostProvider: 'gitlab' })
    ).toEqual({
      available: true,
      active: false,
    });
    for (const provider of ['other', null, undefined] as const) {
      expect(
        resolveSessionInfoBarAutoDeliveryAction({ ...BASE_DELIVERY, gitHostProvider: provider })
      ).toBeNull();
    }
    expect(
      resolveSessionInfoBarAutoDeliveryAction({ ...BASE_DELIVERY, canShowRemoteActions: false })
    ).toBeNull();
  });

  it('derives offline active state from non-merged status and prefers encrypted-workspace over machine-unreachable', () => {
    expect(
      resolveSessionInfoBarAutoDeliveryAction({
        ...BASE_DELIVERY,
        continuationAutoDeliver: null,
        autoDeliveryStatusState: 'ci',
        isEncryptedWorkspace: true,
        settingsUnavailable: true,
      })
    ).toEqual({
      available: false,
      active: true,
      disabledReason: 'encrypted-workspace',
    });
    expect(
      resolveSessionInfoBarAutoDeliveryAction({
        ...BASE_DELIVERY,
        continuationAutoDeliver: null,
        autoDeliveryStatusState: 'ci',
      })
    ).toEqual({
      available: false,
      active: true,
      disabledReason: 'machine-unreachable',
    });
    expect(
      resolveSessionInfoBarAutoDeliveryAction({
        ...BASE_DELIVERY,
        continuationAutoDeliver: null,
        autoDeliveryStatusState: 'merged',
      })
    ).toEqual({
      available: false,
      active: false,
      disabledReason: 'machine-unreachable',
    });
  });
});

describe('resolveSessionInfoBarContext', () => {
  it('projects GitHub, GitLab, and local folder contexts consistently', () => {
    expect(
      resolveSessionInfoBarContext({
        isProjectRun: false,
        repoFullName: 'loro-dev/lody',
        isGitLabContext: false,
        isWorktree: true,
        workspacePath: '/tmp/wt/lody',
        branchName: 'feat/child-tab-context',
        changesDiffStat: { add: 12, del: 3, files: 2 },
      })
    ).toEqual({
      projectName: 'loro-dev/lody',
      branch: 'feat/child-tab-context',
      workspaceLocation: { kind: 'github-worktree', path: '/tmp/wt/lody' },
      diffStat: { add: 12, del: 3, files: 2 },
    });

    expect(
      resolveSessionInfoBarContext({
        isProjectRun: false,
        repoFullName: 'group/service',
        isGitLabContext: true,
        isWorktree: true,
        workspacePath: '/tmp/wt/service',
        branchName: 'main',
      })
    ).toEqual({
      projectName: 'group/service',
      branch: 'main',
      workspaceLocation: { kind: 'worktree', path: '/tmp/wt/service' },
      diffStat: null,
    });

    expect(
      resolveSessionInfoBarContext({
        isProjectRun: false,
        isGitLabContext: false,
        isWorktree: false,
        workspacePath: '/Users/dev/project',
        localProjectName: 'my-local-app',
        branchName: 'fix/local',
      })
    ).toEqual({
      projectName: 'my-local-app',
      branch: 'fix/local',
      workspaceLocation: { kind: 'folder', path: '/Users/dev/project' },
      diffStat: null,
    });
  });

  it('projects selected multi-repo project members and suppresses copy path for in-place members', () => {
    expect(
      resolveSessionInfoBarContext({
        isProjectRun: true,
        selectedProjectMemberRow: {
          id: 'm1',
          path: 'packages/api',
          branch: 'feat/api',
          access: 'worktree',
          repoFullName: 'loro-dev/api',
          diff: { add: 8, del: 1, files: 1 },
        } as never,
        repoFullName: 'loro-dev/api',
        isGitLabContext: false,
        workspacePath: '/tmp/wt/root/',
        changesDiffStat: { add: 99, del: 99 },
      })
    ).toEqual({
      projectName: 'loro-dev/api',
      branch: 'feat/api',
      workspaceLocation: { kind: 'github-worktree', path: '/tmp/wt/root/packages/api' },
      diffStat: { add: 8, del: 1, files: 1 },
    });

    expect(
      resolveSessionInfoBarContext({
        isProjectRun: true,
        selectedProjectMemberRow: {
          id: 'm2',
          path: 'external/lib',
          branch: 'main',
          access: 'additional',
          diff: null,
        } as never,
        repoFullName: null,
        isGitLabContext: false,
        workspacePath: '/tmp/wt/root',
      })
    ).toEqual({
      projectName: 'external/lib',
      branch: 'main',
      workspaceLocation: { kind: 'folder', path: null },
      diffStat: null,
    });
  });
});
