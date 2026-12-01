import type { LocalProjectWorktreeBaseRefresh } from '@lody/shared/node/local-project';

/** `agent_warning` sources the conversation view labels for a local worktree base. */
export const LOCAL_WORKTREE_BASE_NOTICE_SOURCES = {
  remoteAhead: 'localWorktreeBaseFromRemote',
  localAhead: 'localWorktreeBaseLocalAhead',
  diverged: 'localWorktreeBaseDiverged',
  fetchFailed: 'localWorktreeBaseFetchFailed',
  localUnused: 'localWorktreeBaseLocalUnused',
} as const;

const shortRef = (ref: string): string => ref.replace(/^refs\/(heads|remotes)\//, '');

const commits = (count: number): string => `${count} ${count === 1 ? 'commit' : 'commits'}`;

/**
 * The warning shown when a fresh local worktree's start point differs from
 * the remote or the remote could not be read. Matching states need no notice.
 */
export function describeLocalWorktreeBaseRefresh(
  refresh: LocalProjectWorktreeBaseRefresh
): { message: string; source: string } | null {
  switch (refresh.kind) {
    case 'current':
    case 'no-upstream':
      return null;
    case 'remote-ahead':
      return {
        source: LOCAL_WORKTREE_BASE_NOTICE_SOURCES.remoteAhead,
        message: `Local ${shortRef(refresh.localRef)} is ${commits(refresh.behind)} behind ${shortRef(refresh.remoteRef)}. The worktree starts from ${shortRef(refresh.remoteRef)}.`,
      };
    case 'local-ahead':
      return {
        source: LOCAL_WORKTREE_BASE_NOTICE_SOURCES.localAhead,
        message: `Local ${shortRef(refresh.localRef)} is ${commits(refresh.ahead)} ahead of ${shortRef(refresh.remoteRef)}. The worktree starts from local ${shortRef(refresh.localRef)}.`,
      };
    case 'diverged':
      return {
        source: LOCAL_WORKTREE_BASE_NOTICE_SOURCES.diverged,
        message: `Local ${shortRef(refresh.localRef)} has ${commits(refresh.ahead)} not on ${shortRef(refresh.remoteRef)}, which has ${commits(refresh.behind)} not on local. The worktree starts from local ${shortRef(refresh.localRef)}.`,
      };
    case 'local-unused':
      return {
        source: LOCAL_WORKTREE_BASE_NOTICE_SOURCES.localUnused,
        message: `Local ${shortRef(refresh.localRef)} has ${commits(refresh.ahead)} not on ${shortRef(refresh.remoteRef)}. The worktree starts from ${shortRef(refresh.remoteRef)} as selected, without them.`,
      };
    case 'fetch-failed':
      return {
        source: LOCAL_WORKTREE_BASE_NOTICE_SOURCES.fetchFailed,
        message: `Fetching ${shortRef(refresh.remoteRef)} ${refresh.reason === 'timeout' ? 'timed out' : 'failed'}. The worktree starts from the branch state already on this machine.`,
      };
  }
}
