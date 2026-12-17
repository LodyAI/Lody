import { describe, expect, it } from 'vitest';
import type { SessionMeta } from '@lody/shared';
import { getSessionGitHubState } from '../src/lib/session-github-state';
import {
  resolveSessionInfoBarAutoDeliveryToggle,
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

describe('resolveSessionInfoBarAutoDeliveryToggle', () => {
  const IDLE_REMOTE = {
    hasObservableRemote: true,
    workspaceDirty: false,
    workspaceUnpushed: false,
    hasExistingPr: false,
    prStatus: null,
    autoDeliveryOn: false,
    isEncryptedWorkspace: false,
    automationSettingsAvailable: true,
  } as const;

  it('shows the switch for uncommitted work, unpushed commits, or an open or draft PR', () => {
    const enabled = { checked: false, disabledReason: null };
    expect(
      resolveSessionInfoBarAutoDeliveryToggle({ ...IDLE_REMOTE, workspaceDirty: true })
    ).toEqual(enabled);
    expect(
      resolveSessionInfoBarAutoDeliveryToggle({ ...IDLE_REMOTE, workspaceUnpushed: true })
    ).toEqual(enabled);
    for (const prStatus of ['open', 'draft'] as const)
      expect(
        resolveSessionInfoBarAutoDeliveryToggle({ ...IDLE_REMOTE, hasExistingPr: true, prStatus })
      ).toEqual(enabled);
  });

  it('hides the switch when there is nothing to deliver', () => {
    expect(resolveSessionInfoBarAutoDeliveryToggle(IDLE_REMOTE)).toBeNull();
    for (const prStatus of ['merged', 'closed'] as const)
      expect(
        resolveSessionInfoBarAutoDeliveryToggle({ ...IDLE_REMOTE, hasExistingPr: true, prStatus })
      ).toBeNull();
  });

  it('hides the switch for a repository Lody cannot observe through a hosted remote', () => {
    expect(
      resolveSessionInfoBarAutoDeliveryToggle({
        ...IDLE_REMOTE,
        hasObservableRemote: false,
        workspaceDirty: true,
        workspaceUnpushed: true,
      })
    ).toBeNull();
  });

  it('keeps an enabled switch visible as on even after the work it covers is published', () => {
    expect(
      resolveSessionInfoBarAutoDeliveryToggle({ ...IDLE_REMOTE, autoDeliveryOn: true })
    ).toEqual({ checked: true, disabledReason: null });
  });

  it('can be turned on while the agent is busy, unlike agent-driven repository actions', () => {
    const busyDirty = { ...BASE_INPUT, workspaceDirty: true, hasChanges: true, isAgentBusy: true };
    expect(resolveSessionInfoBarGitHubActionIds(busyDirty)).toEqual([]);
    // The toggle takes no busy input: delivery requests queue until the Session is idle.
    expect(
      resolveSessionInfoBarAutoDeliveryToggle({ ...IDLE_REMOTE, workspaceDirty: true })
    ).toEqual({ checked: false, disabledReason: null });
  });

  it('disables the switch with a reason instead of hiding it', () => {
    expect(
      resolveSessionInfoBarAutoDeliveryToggle({
        ...IDLE_REMOTE,
        workspaceDirty: true,
        isEncryptedWorkspace: true,
        automationSettingsAvailable: false,
      })
    ).toEqual({ checked: false, disabledReason: 'encrypted-workspace' });
    expect(
      resolveSessionInfoBarAutoDeliveryToggle({
        ...IDLE_REMOTE,
        hasExistingPr: true,
        prStatus: 'open',
        automationSettingsAvailable: false,
      })
    ).toEqual({ checked: false, disabledReason: 'machine-unreachable' });
    expect(
      resolveSessionInfoBarAutoDeliveryToggle({
        ...IDLE_REMOTE,
        autoDeliveryOn: true,
        automationSettingsAvailable: false,
      })
    ).toEqual({ checked: true, disabledReason: 'machine-unreachable' });
  });
});
