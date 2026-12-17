import type {
  SessionPullRequestCiState,
  SessionPullRequestMergeState,
  PrStatus,
} from '@lody/shared';

export type SessionInfoBarGitHubActionId =
  | 'create-pr'
  | 'create-draft-pr'
  | 'commit-and-push'
  | 'fix-ci-errors'
  | 'resolve-conflicts'
  | 'ready-for-review'
  | 'merge'
  | 'merge-when-ready';

const SESSION_TURN_GITHUB_ACTION_IDS = new Set<SessionInfoBarGitHubActionId>([
  'create-pr',
  'create-draft-pr',
  'commit-and-push',
  'fix-ci-errors',
  'resolve-conflicts',
]);

/** Agent-driven GitHub actions need a hydrated Session Turn configuration. */
export function shouldDisableSessionInfoBarGitHubActionForHydration(
  actionId: SessionInfoBarGitHubActionId,
  sessionDocReady: boolean
): boolean {
  return !sessionDocReady && SESSION_TURN_GITHUB_ACTION_IDS.has(actionId);
}

export function resolveSessionInfoBarGitHubActionIds({
  canShowGitHubActions,
  canMutatePr,
  hasExistingPr,
  workspaceDirty,
  workspaceUnpushed,
  hasChanges,
  isAgentBusy,
  prCiState,
  prMergeState,
  prStatus,
  prMergeQueueEnabled = false,
  prQueuedForMerge = false,
  prAutoMergeEnabled = false,
  canEnableAutoMerge = false,
}: {
  canShowGitHubActions: boolean;
  /** Direct GitHub mutation API is available, independently of summary observation. */
  canMutatePr: boolean;
  hasExistingPr: boolean;
  /** Uncommitted changes in the working tree. */
  workspaceDirty: boolean;
  /** Local commits the remote does not have. */
  workspaceUnpushed: boolean;
  /**
   * Whether there is anything to base a PR on — committed OR uncommitted. Gates
   * "Create PR"; see `getSessionGitHubState`.
   */
  hasChanges: boolean;
  isAgentBusy: boolean;
  prCiState?: SessionPullRequestCiState | null;
  prMergeState?: SessionPullRequestMergeState | null;
  prStatus?: PrStatus | null;
  /** Target base branch has a GitHub merge queue enabled. */
  prMergeQueueEnabled?: boolean;
  /** PR is already in a GitHub merge queue. */
  prQueuedForMerge?: boolean;
  /** PR already has GitHub auto-merge ("Merge when ready") enabled. */
  prAutoMergeEnabled?: boolean;
  /** Viewer can enable GitHub auto-merge ("Merge when ready") on this PR. */
  canEnableAutoMerge?: boolean;
}): SessionInfoBarGitHubActionId[] {
  if (!canShowGitHubActions || isAgentBusy) return [];

  if (hasExistingPr) {
    if (prStatus === 'merged' || prStatus === 'closed') return [];

    // Priority order, highest first. The caller renders index 0 as the single
    // text button and hangs the rest off its chevron, so this array is the
    // whole ranking — every applicable action stays reachable.
    //
    // `commit-and-push` outranks conflict/CI repair and merge because it is the
    // only one that protects work the user can still lose. Turn finalization no
    // longer commits or pushes on the session's behalf (that surprised users who
    // had not asked for it), so unpublished work here means the PR head is NOT
    // the author's latest work. Offering "Merge" first on that state invites
    // landing a PR that is missing it.
    //
    // Both flags, NOT `workspaceDirty` alone: `git status` goes clean the moment
    // the agent commits, so a commit whose push failed would otherwise drop the
    // action and leave Merge as the top offer against a stale remote head — the
    // precise failure this ranking exists to prevent.
    const actions: SessionInfoBarGitHubActionId[] = [];
    if (workspaceDirty || workspaceUnpushed) {
      actions.push('commit-and-push');
    }
    if (prStatus === 'draft') {
      // A draft PR has no merge gate to clear; readiness is the user's call.
      if (canMutatePr) actions.push('ready-for-review');
      return actions;
    }
    if (prMergeState === 'd') {
      actions.push('resolve-conflicts');
    }
    if (prCiState === 'f' || prCiState === 'e') {
      actions.push('fix-ci-errors');
    }
    // Offer Merge whenever GitHub would accept it: clean, or unstable (checks
    // still running or failing but not required). When blocked or behind, offer
    // Merge when ready if the viewer can enable GitHub auto-merge. Skip both
    // once the PR is already queued or armed for auto-merge.
    if (canMutatePr && !prQueuedForMerge && !prAutoMergeEnabled) {
      if (
        prMergeState === 'c' ||
        prMergeState === 'u' ||
        (prMergeQueueEnabled && prMergeState === 'h')
      ) {
        actions.push('merge');
      } else if (canEnableAutoMerge && (prMergeState === 'b' || prMergeState === 'h')) {
        actions.push('merge-when-ready');
      }
    }
    return actions;
  }

  // No PR yet. "Create PR" is gated on whether the GitHub-capable workspace has
  // ANY changes to base a PR on (committed or uncommitted), not on the
  // working-tree-dirty flag alone — the latter vanished the moment the agent
  // committed (clean tree, real commits, still no PR), hiding the action.
  // "Commit & Push" still requires uncommitted changes; a clean tree has nothing
  // to commit.
  const actions: SessionInfoBarGitHubActionId[] = [];
  if (hasChanges) {
    // Create PR is the primary action; Create Draft PR rides its dropdown.
    actions.push('create-pr', 'create-draft-pr');
  }
  if (workspaceDirty) {
    actions.push('commit-and-push');
  }
  return actions;
}

/** Why the Auto delivery switch is shown but cannot be changed. */
export type SessionInfoBarAutoDeliveryDisabledReason =
  /** Encrypted workspaces run no PR poller, so the Host rejects the setting. */
  | 'encrypted-workspace'
  /** The machine that owns the Session's automation settings cannot be reached. */
  | 'machine-unreachable';

export type SessionInfoBarAutoDeliveryToggle = {
  checked: boolean;
  disabledReason: SessionInfoBarAutoDeliveryDisabledReason | null;
};

/**
 * The Info Bar's standing Auto delivery switch, separate from the repository
 * action menu. Unlike those agent-driven actions it stays available while the
 * agent works: the Host queues each delivery request until the Session and its
 * Tabs are idle (`specs/session-auto-delivery.md`). Returns `null` to hide it.
 */
export function resolveSessionInfoBarAutoDeliveryToggle({
  hasObservableRemote,
  workspaceDirty,
  workspaceUnpushed,
  hasExistingPr,
  prStatus,
  autoDeliveryOn,
  isEncryptedWorkspace,
  automationSettingsAvailable,
}: {
  /** A hosted remote whose PRs/MRs Lody observes (GitHub, or GitLab through the same contract). */
  hasObservableRemote: boolean;
  workspaceDirty: boolean;
  workspaceUnpushed: boolean;
  hasExistingPr: boolean;
  prStatus?: PrStatus | null;
  autoDeliveryOn: boolean;
  isEncryptedWorkspace: boolean;
  /** The Session's automation settings were read from the machine that owns them. */
  automationSettingsAvailable: boolean;
}): SessionInfoBarAutoDeliveryToggle | null {
  if (!hasObservableRemote) return null;
  const hasOpenPr = hasExistingPr && prStatus !== 'merged' && prStatus !== 'closed';
  // Once on, the switch stays visible so it can be turned off after the
  // work it covers has been published.
  if (!autoDeliveryOn && !workspaceDirty && !workspaceUnpushed && !hasOpenPr) return null;
  return {
    checked: autoDeliveryOn,
    disabledReason: isEncryptedWorkspace
      ? 'encrypted-workspace'
      : automationSettingsAvailable
        ? null
        : 'machine-unreachable',
  };
}
