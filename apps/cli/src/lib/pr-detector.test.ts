import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { Logger } from '@/utils/logger';
import type { ISession } from '@/session/session-manager';
import { detectPullRequestForBranch, resetPrDetectorRepoCacheForTests } from './pr-detector';

const createLogger = () =>
  ({
    debug: vi.fn(),
    trace: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    info: vi.fn(),
  }) as unknown as Logger;

const crossRepoPr = {
  number: 5506,
  url: 'https://github.com/up/upstream/pull/5506',
  state: 'OPEN',
  isDraft: false,
  headRefName: 'fix/dark-divide',
  baseRefName: 'main',
  headRepositoryOwner: { login: 'me' },
};

/** Arguments of every `gh pr list` call, keyed by the repository it queried. */
const queriedRepos = (exec: ReturnType<typeof vi.fn>): string[] =>
  exec.mock.calls
    .map(([, args]) => args as string[])
    .filter((args) => args[0] === 'pr')
    .map((args) => args[args.indexOf('--repo') + 1] ?? '');

const createRepoViewExec = (
  repoFullName: string,
  parent: { name: string; owner: { login: string } } | null,
  prsByRepo: Record<string, unknown[] | Error>
) =>
  vi.fn(async (_command: string, args: string[]) => {
    if (args[0] === 'repo') {
      return JSON.stringify({ nameWithOwner: repoFullName, parent });
    }
    const repo = args[args.indexOf('--repo') + 1] ?? '';
    const result = prsByRepo[repo];
    if (result instanceof Error) {
      throw result;
    }
    return JSON.stringify(result ?? []);
  });

describe('detectPullRequestForBranch', () => {
  beforeEach(() => {
    resetPrDetectorRepoCacheForTests();
  });

  it('finds the PR a fork opened against its parent repository', async () => {
    const exec = createRepoViewExec(
      'me/fork',
      { name: 'upstream', owner: { login: 'up' } },
      { 'me/fork': [], 'up/upstream': [crossRepoPr] }
    );

    const detected = await detectPullRequestForBranch({
      session: { exec } as unknown as ISession,
      workdir: '/repo',
      repoFullName: 'me/fork',
      branchName: 'fix/dark-divide',
      logger: createLogger(),
    });

    expect(detected).toEqual({
      repoFullName: 'up/upstream',
      prNumber: 5506,
      prUrl: 'https://github.com/up/upstream/pull/5506',
      branch: 'fix/dark-divide',
      baseBranch: 'main',
      status: 'open',
    });
    expect(queriedRepos(exec)).toEqual(['me/fork', 'up/upstream']);
  });

  it('names the project repository instead of trusting the clone default', async () => {
    const exec = createRepoViewExec('me/repo', null, {
      'me/repo': [{ ...crossRepoPr, number: 7, url: 'https://github.com/me/repo/pull/7' }],
    });

    const detected = await detectPullRequestForBranch({
      session: { exec } as unknown as ISession,
      workdir: '/repo',
      repoFullName: 'me/repo',
      branchName: 'fix/dark-divide',
      logger: createLogger(),
    });

    expect(detected?.prNumber).toBe(7);
    expect(queriedRepos(exec)).toEqual(['me/repo']);
    // A non-fork repository costs no parent probe.
    expect(exec).toHaveBeenCalledTimes(1);
  });

  it('ignores a same-named branch opened by another fork in the parent', async () => {
    const exec = createRepoViewExec(
      'me/fork',
      { name: 'upstream', owner: { login: 'up' } },
      {
        'me/fork': [],
        'up/upstream': [{ ...crossRepoPr, headRepositoryOwner: { login: 'stranger' } }],
      }
    );

    const detected = await detectPullRequestForBranch({
      session: { exec } as unknown as ISession,
      workdir: '/repo',
      repoFullName: 'me/fork',
      branchName: 'fix/dark-divide',
      logger: createLogger(),
    });

    expect(detected).toBeNull();
    expect(queriedRepos(exec)).toEqual(['me/fork', 'up/upstream']);
  });

  it('keeps the project-repository result when the parent probe fails', async () => {
    const exec = createRepoViewExec('me/fork', null, { 'me/fork': [] });
    exec.mockImplementation(async (_command: string, args: string[]) => {
      if (args[0] === 'repo') {
        throw new Error('gh: not found');
      }
      return '[]';
    });

    const detected = await detectPullRequestForBranch({
      session: { exec } as unknown as ISession,
      workdir: '/repo',
      repoFullName: 'me/fork',
      branchName: 'fix/dark-divide',
      logger: createLogger(),
    });

    expect(detected).toBeNull();
    expect(queriedRepos(exec)).toEqual(['me/fork']);
  });

  it('probes every repository for its fork parent only once', async () => {
    const exec = createRepoViewExec('me/repo', null, { 'me/repo': [] });
    const detect = () =>
      detectPullRequestForBranch({
        session: { exec } as unknown as ISession,
        workdir: '/repo',
        repoFullName: 'me/repo',
        branchName: 'fix/dark-divide',
        logger: createLogger(),
      });

    await detect();
    await detect();

    const repoViewCalls = exec.mock.calls.filter(([, args]) => (args as string[])[0] === 'repo');
    expect(repoViewCalls).toHaveLength(1);
  });
});
