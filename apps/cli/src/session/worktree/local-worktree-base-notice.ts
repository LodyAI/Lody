import {
  LOCAL_WORKTREE_BASE_WARNING_SOURCES as SOURCES,
  type LocalWorktreeBaseWarningSource,
} from '@lody/shared';
import type { LocalProjectWorktreeBaseRefresh } from '@lody/shared/node/local-project';

const shortRef = (ref: string): string => ref.replace(/^refs\/(heads|remotes)\//, '');

const commits = (count: number): string => `${count} ${count === 1 ? 'commit' : 'commits'}`;

type LocalWorktreeBaseWarning = { message: string; source: LocalWorktreeBaseWarningSource };

/**
 * The `agent_warning` for a fresh local worktree whose start point differs from its
 * remote or whose refresh failed; `memberPath` prefixes a Project group member's notice.
 */
export function describeLocalWorktreeBaseRefresh(
  refresh: LocalProjectWorktreeBaseRefresh,
  memberPath?: string
): LocalWorktreeBaseWarning | null {
  const notice = describe(refresh);
  return notice && memberPath ? { ...notice, message: `${memberPath}: ${notice.message}` } : notice;
}

function describe(refresh: LocalProjectWorktreeBaseRefresh): LocalWorktreeBaseWarning | null {
  switch (refresh.kind) {
    case 'current':
    case 'no-upstream':
      return null;
    case 'remote-ahead':
      return {
        source: SOURCES.remoteAhead,
        message: `Local ${shortRef(refresh.localRef)} is ${commits(refresh.behind)} behind ${shortRef(refresh.remoteRef)}. The worktree starts from ${shortRef(refresh.remoteRef)}.`,
      };
    case 'local-ahead':
      return {
        source: SOURCES.localAhead,
        message: `Local ${shortRef(refresh.localRef)} is ${commits(refresh.ahead)} ahead of ${shortRef(refresh.remoteRef)}. The worktree starts from local ${shortRef(refresh.localRef)}.`,
      };
    case 'diverged':
      return {
        source: SOURCES.diverged,
        message: `Local ${shortRef(refresh.localRef)} has ${commits(refresh.ahead)} not on ${shortRef(refresh.remoteRef)}, which has ${commits(refresh.behind)} not on local. The worktree starts from local ${shortRef(refresh.localRef)}.`,
      };
    case 'local-unused':
      return {
        source: SOURCES.localUnused,
        message: `Local ${shortRef(refresh.localRef)} has ${commits(refresh.ahead)} not on ${shortRef(refresh.remoteRef)}. The worktree starts from ${shortRef(refresh.remoteRef)} as selected, without them.`,
      };
    case 'fetch-failed':
      return {
        source: SOURCES.fetchFailed,
        message: `Refreshing from ${shortRef(refresh.remoteRef)} ${refresh.reason === 'timeout' ? 'timed out' : 'failed'}. The worktree starts from the branch state already on this machine.`,
      };
  }
}
