import { describe, expect, it } from 'vitest';
import { parseGitStatusPorcelainV2Branch } from './probe-workdir-git';

describe('parseGitStatusPorcelainV2Branch', () => {
  it('parses branch, short HEAD, upstream, ahead count, and dirty entries', () => {
    const parsed = parseGitStatusPorcelainV2Branch(
      [
        '# branch.oid 1234567890abcdef1234567890abcdef12345678',
        '# branch.head feat/mcp-clean',
        '# branch.upstream origin/feat/mcp-clean',
        '# branch.ab +3 -1',
        '1 .M N... 100644 100644 100644 abc def apps/cli/src/mcp/lody-mcp-server.ts',
        '? untracked.txt',
      ].join('\n')
    );
    expect(parsed).toEqual({
      branchName: 'feat/mcp-clean',
      detached: false,
      headCommit: '1234567',
      remoteBranch: 'origin/feat/mcp-clean',
      aheadCount: 3,
      dirty: true,
      dirtyFileCount: 2,
    });
  });

  it('distinguishes detached HEAD and unborn initial branches cleanly', () => {
    expect(
      parseGitStatusPorcelainV2Branch(
        ['# branch.oid deadbeefcafebabe0000', '# branch.head (detached)'].join('\n')
      )
    ).toEqual({
      detached: true,
      headCommit: 'deadbee',
      dirty: false,
      dirtyFileCount: 0,
    });

    expect(
      parseGitStatusPorcelainV2Branch(['# branch.oid (initial)', '# branch.head main'].join('\n'))
    ).toEqual({
      branchName: 'main',
      detached: false,
      dirty: false,
      dirtyFileCount: 0,
    });
  });
});
