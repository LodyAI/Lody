import { describe, expect, it } from 'vitest';
import { LOCAL_WORKTREE_BASE_WARNING_SOURCES } from '@lody/shared';
import type { LocalProjectWorktreeBase } from '@lody/shared/node/local-project';
import { describeLocalWorktreeBaseRefresh } from './local-worktree-base-notice';

describe('describeLocalWorktreeBaseRefresh', () => {
  it('carries the ref the worktree actually started from', () => {
    const localBase: LocalProjectWorktreeBase = {
      baseRef: 'refs/remotes/origin/main',
      refresh: {
        kind: 'remote-ahead',
        localRef: 'refs/heads/main',
        remoteRef: 'refs/remotes/origin/main',
        behind: 12,
      },
    };

    expect(describeLocalWorktreeBaseRefresh(localBase)).toEqual({
      source: LOCAL_WORKTREE_BASE_WARNING_SOURCES.remoteAhead,
      branch: 'refs/remotes/origin/main',
      message: 'Local main is 12 commits behind origin/main. The worktree starts from origin/main.',
    });
  });

  it('uses the on-machine base when the remote refresh failed', () => {
    const localBase: LocalProjectWorktreeBase = {
      baseRef: 'refs/heads/main',
      refresh: { kind: 'fetch-failed', remoteRef: 'refs/remotes/origin/main', reason: 'timeout' },
    };

    expect(describeLocalWorktreeBaseRefresh(localBase)).toMatchObject({
      source: LOCAL_WORKTREE_BASE_WARNING_SOURCES.fetchFailed,
      branch: 'refs/heads/main',
      message:
        'Refreshing from origin/main timed out. The worktree starts from the branch state already on this machine.',
    });
  });

  it('keeps a Project member path in the message and never notices an unchanged base', () => {
    const divergent: LocalProjectWorktreeBase = {
      baseRef: 'refs/heads/main',
      refresh: {
        kind: 'diverged',
        localRef: 'refs/heads/main',
        remoteRef: 'refs/remotes/origin/main',
        ahead: 2,
        behind: 1,
      },
    };

    expect(describeLocalWorktreeBaseRefresh(divergent, 'apps/web')?.message).toMatch(
      /^apps\/web: /
    );
    expect(
      describeLocalWorktreeBaseRefresh({ baseRef: 'refs/heads/main', refresh: { kind: 'current' } })
    ).toBeNull();
  });
});
