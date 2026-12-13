import { Effect, Exit, Layer } from 'effect';
import { describe, expect, it } from 'vitest';
import { WorktreeGit, WorktreeGitCommandFailed } from '@/session/worktree/git-execution';
import { parseGitStatusPorcelainV2Branch, probeWorkdirGitStatusEffect } from './probe-workdir-git';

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

describe('probeWorkdirGitStatusEffect', () => {
  it('falls back to --ignore-submodules=all and reports dirty when a submodule fails status', async () => {
    const submoduleFailure = new WorktreeGitCommandFailed({
      message: "fatal: 'git status --porcelain=2' failed in submodule lody-oss",
      args: ['status', '--porcelain=v2', '--branch'],
      cwd: '/repo',
      code: 128,
      signal: null,
      stdout: '',
      stderr: "fatal: 'git status --porcelain=2' failed in submodule lody-oss",
    });
    const gitLayer = Layer.succeed(
      WorktreeGit,
      WorktreeGit.of({
        run: (command) =>
          command.args.includes('--ignore-submodules=all')
            ? Effect.succeed(
                ['# branch.oid 1234567890abcdef', '# branch.head session/eeaeac31'].join('\n')
              )
            : Effect.fail(submoduleFailure),
        probeCredentials: () =>
          Effect.succeed({ exitCode: 0, returnedCredentials: false, stderrNonEmpty: false }),
      })
    );

    const status = await Effect.runPromise(
      probeWorkdirGitStatusEffect('/repo').pipe(Effect.provide(gitLayer))
    );
    expect(status).toEqual({
      branchName: 'session/eeaeac31',
      detached: false,
      headCommit: '1234567',
      dirty: true,
      dirtyFileCount: 0,
    });
  });

  it('preserves a release defect accompanying a failed status probe', async () => {
    const releaseDefect = new Error('unreleased status process');
    const gitLayer = Layer.succeed(
      WorktreeGit,
      WorktreeGit.of({
        run: () =>
          Effect.fail(
            new WorktreeGitCommandFailed({
              message: 'status failed',
              args: ['status'],
              cwd: '/repo',
              code: 128,
              signal: null,
              stdout: '',
              stderr: 'status failed',
            })
          ).pipe(Effect.ensuring(Effect.die(releaseDefect))),
        probeCredentials: () =>
          Effect.succeed({ exitCode: 0, returnedCredentials: false, stderrNonEmpty: false }),
      })
    );

    const exit = await Effect.runPromise(
      probeWorkdirGitStatusEffect('/repo').pipe(Effect.provide(gitLayer), Effect.exit)
    );
    expect(
      Exit.isFailure(exit) &&
        exit.cause.reasons.some(
          (reason) => reason._tag === 'Die' && reason.defect === releaseDefect
        )
    ).toBe(true);
  });
});
