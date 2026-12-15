import { describe, expect, it } from 'vitest';
import { decideSessionAccessFromCatalog } from './session-access-policy';
import type { LocalWorkspaceCatalogSnapshot } from '@/lib/local-workspace-catalog';

describe('decideSessionAccessFromCatalog (GitLab policy)', () => {
  const now = 10_000;
  const gitlabRepoKey = 'gitlab|https://gitlab.com|acme/app';

  const makeSnapshot = (state: 'active' | 'remote_missing'): LocalWorkspaceCatalogSnapshot => ({
    version: 1,
    identity: { userId: 'svc_ws_ws-1', updatedAt: now },
    workspaces: [
      {
        workspaceId: 'ws-1',
        state,
        memberAccessSnapshots: [
          {
            requesterUserId: 'member-1',
            ownerUserId: 'svc_ws_ws-1',
            machineId: 'cm-1',
            verifiedAt: now,
          },
        ],
      },
    ],
  });

  it('preserves offline remote_missing denial for GitLab sessions while routing active non-owner GitLab requests to remote verification', () => {
    expect(
      decideSessionAccessFromCatalog(
        makeSnapshot('remote_missing'),
        {
          workspaceId: 'ws-1',
          currentUserId: 'svc_ws_ws-1',
          requesterUserId: 'member-1',
          machineId: 'cm-1',
          gitlabRepoKey,
        },
        now
      )
    ).toEqual({ outcome: 'deny', reason: 'not_visible', source: 'remote_missing' });

    expect(
      decideSessionAccessFromCatalog(
        makeSnapshot('active'),
        {
          workspaceId: 'ws-1',
          currentUserId: 'svc_ws_ws-1',
          requesterUserId: 'member-1',
          machineId: 'cm-1',
          gitlabRepoKey,
        },
        now
      )
    ).toEqual({ outcome: 'remote' });
  });
});
