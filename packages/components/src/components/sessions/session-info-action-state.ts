import type {
  GitHostKind,
  LineChange,
  PrStatus,
  SessionAutoDeliveryState,
  SessionPullRequestCiState,
  SessionPullRequestMergeState,
} from '@lody/shared';
import type { SessionProjectMemberRow } from '@/lib/session-project-members';
import type { WorkspaceLocationKind } from './session-info-chips';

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
  isReadySettling = false,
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
  /** Ready-for-review write is in flight or waiting for post-draft mergeability. */
  isReadySettling?: boolean;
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
    if (isReadySettling && canMutatePr && actions.length === 0) {
      actions.push('ready-for-review');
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

/** Why the Auto delivery action is shown in the More menu but cannot be changed. */
export type SessionInfoBarAutoDeliveryDisabledReason =
  /** Encrypted workspaces run no PR poller, so the Host rejects the setting. */
  | 'encrypted-workspace'
  /** The machine that owns the Session's automation settings cannot be reached. */
  | 'machine-unreachable';

export type SessionInfoBarAutoDeliveryState =
  | { available: true; active: boolean }
  | {
      available: false;
      active: boolean;
      disabledReason: SessionInfoBarAutoDeliveryDisabledReason;
    };

/**
 * Resolves the Auto delivery entry inside the context stage's right-side More
 * menu. Owns three invariants in one place:
 * 1. Shown only for GitHub/GitLab repositories (even before a PR/MR or local
 *    changes exist and while the agent works); omitted for other hosts or local repos.
 * 2. When the owning machine is unreachable, non-merged synced `SessionMeta.autoDelivery`
 *    is the fallback evidence that Auto delivery is currently on.
 * 3. `encrypted-workspace` takes precedence over `machine-unreachable` because
 *    encrypted workspaces always lack PR-poller automation settings.
 */
export function resolveSessionInfoBarAutoDeliveryAction({
  canShowRemoteActions,
  gitHostProvider,
  continuationAutoDeliver,
  autoDeliveryStatusState,
  isEncryptedWorkspace,
  settingsUnavailable,
}: {
  canShowRemoteActions: boolean;
  gitHostProvider: GitHostKind | 'other' | null | undefined;
  /** `null` while settings have not loaded or the owning machine is unreachable. */
  continuationAutoDeliver: boolean | null;
  autoDeliveryStatusState: SessionAutoDeliveryState | null;
  isEncryptedWorkspace: boolean;
  settingsUnavailable: boolean;
}): SessionInfoBarAutoDeliveryState | null {
  if (!canShowRemoteActions || (gitHostProvider !== 'github' && gitHostProvider !== 'gitlab')) {
    return null;
  }
  const active =
    continuationAutoDeliver !== null
      ? continuationAutoDeliver
      : autoDeliveryStatusState !== null && autoDeliveryStatusState !== 'merged';
  if (isEncryptedWorkspace) {
    return { available: false, active, disabledReason: 'encrypted-workspace' };
  }
  if (continuationAutoDeliver === null || settingsUnavailable) {
    return { available: false, active, disabledReason: 'machine-unreachable' };
  }
  return { available: true, active };
}

export type SessionInfoBarContextProjection = {
  projectName: string | null;
  branch: string | null;
  workspaceLocation: { kind: WorkspaceLocationKind; path?: string | null } | null;
  diffStat: LineChange | null;
};

/**
 * Shared projection of project, branch, on-disk workspace location, and diff
 * summary for `SessionInfoBar` across main, promoted child, and draft child tabs.
 */
export function resolveSessionInfoBarContext({
  isProjectRun,
  selectedProjectMemberRow,
  repoFullName,
  isGitLabContext,
  isWorktree,
  workspacePath,
  localProjectName,
  branchName,
  changesDiffStat,
}: {
  isProjectRun: boolean;
  selectedProjectMemberRow?: SessionProjectMemberRow | null;
  repoFullName?: string | null;
  isGitLabContext: boolean;
  isWorktree?: boolean;
  workspacePath?: string | null;
  localProjectName?: string | null;
  branchName?: string | null;
  changesDiffStat?: LineChange | null;
}): SessionInfoBarContextProjection {
  const selectedMemberInPlace =
    selectedProjectMemberRow?.access === 'additional' ||
    selectedProjectMemberRow?.access === 'link';
  const projectName = isProjectRun
    ? repoFullName || selectedProjectMemberRow?.path || null
    : repoFullName || localProjectName || null;
  const branch = isProjectRun ? (selectedProjectMemberRow?.branch ?? null) : branchName || null;

  let workspaceLocation: { kind: WorkspaceLocationKind; path?: string | null } | null = null;
  if (isProjectRun && selectedProjectMemberRow) {
    const base = workspacePath?.replace(/[\\/]+$/, '');
    workspaceLocation = {
      kind: selectedMemberInPlace
        ? 'folder'
        : repoFullName && !isGitLabContext
          ? 'github-worktree'
          : 'worktree',
      // A Member used in place lives outside the conversation's main directory;
      // the snapshot does not carry its host path, so do not pretend the mount
      // path is copyable.
      path: selectedMemberInPlace || !base ? null : `${base}/${selectedProjectMemberRow.path}`,
    };
  } else if (isWorktree) {
    workspaceLocation = {
      kind: repoFullName && !isGitLabContext ? 'github-worktree' : 'worktree',
      path: workspacePath,
    };
  } else if (localProjectName) {
    workspaceLocation = { kind: 'folder', path: workspacePath };
  }

  return {
    projectName,
    branch,
    workspaceLocation,
    diffStat: isProjectRun ? (selectedProjectMemberRow?.diff ?? null) : (changesDiffStat ?? null),
  };
}
