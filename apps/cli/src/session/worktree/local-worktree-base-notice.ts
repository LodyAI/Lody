import {
  LOCAL_WORKTREE_BASE_WARNING_SOURCES as SOURCES,
  formatGitRefLabel,
  type LocalWorktreeBaseWarningSource,
} from '@lody/shared';
import type { LocalProjectWorktreeBase } from '@lody/shared/node/local-project';

const commits = (count: number): string => `${count} ${count === 1 ? 'commit' : 'commits'}`;

type LocalWorktreeBaseWarning = {
  message: string;
  source: LocalWorktreeBaseWarningSource;
  /** The ref the worktree actually started from, for the conversation's origin line. */
  branch: string;
};

/**
 * The `agent_warning` for a fresh local worktree whose start point differs from its
 * remote or whose refresh failed; `memberPath` prefixes a Project group member's notice.
 */
export function describeLocalWorktreeBaseRefresh(
  localBase: LocalProjectWorktreeBase,
  memberPath?: string
): LocalWorktreeBaseWarning | null {
  const notice = describe(localBase.refresh, localBase.baseRef);
  return notice && memberPath ? { ...notice, message: `${memberPath}: ${notice.message}` } : notice;
}

function describe(
  refresh: LocalProjectWorktreeBase['refresh'],
  baseRef: string
): LocalWorktreeBaseWarning | null {
  switch (refresh.kind) {
    case 'current':
    case 'no-upstream':
      return null;
    case 'remote-ahead':
      return {
        source: SOURCES.remoteAhead,
        branch: baseRef,
        message: `Local ${formatGitRefLabel(refresh.localRef)} is ${commits(refresh.behind)} behind ${formatGitRefLabel(refresh.remoteRef)}. The worktree starts from ${formatGitRefLabel(refresh.remoteRef)}.`,
      };
    case 'local-ahead':
      return {
        source: SOURCES.localAhead,
        branch: baseRef,
        message: `Local ${formatGitRefLabel(refresh.localRef)} is ${commits(refresh.ahead)} ahead of ${formatGitRefLabel(refresh.remoteRef)}. The worktree starts from local ${formatGitRefLabel(refresh.localRef)}.`,
      };
    case 'diverged':
      return {
        source: SOURCES.diverged,
        branch: baseRef,
        message: `Local ${formatGitRefLabel(refresh.localRef)} has ${commits(refresh.ahead)} not on ${formatGitRefLabel(refresh.remoteRef)}, which has ${commits(refresh.behind)} not on local. The worktree starts from local ${formatGitRefLabel(refresh.localRef)}.`,
      };
    case 'local-unused':
      return {
        source: SOURCES.localUnused,
        branch: baseRef,
        message: `Local ${formatGitRefLabel(refresh.localRef)} has ${commits(refresh.ahead)} not on ${formatGitRefLabel(refresh.remoteRef)}. The worktree starts from ${formatGitRefLabel(refresh.remoteRef)} as selected, without them.`,
      };
    case 'fetch-failed':
      return {
        source: SOURCES.fetchFailed,
        branch: baseRef,
        message: `Refreshing from ${formatGitRefLabel(refresh.remoteRef)} ${refresh.reason === 'timeout' ? 'timed out' : 'failed'}. The worktree starts from the branch state already on this machine.`,
      };
  }
}
