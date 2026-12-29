import { beforeEach, describe, expect, it, vi } from 'vitest';

const actionMock = vi.fn();

vi.mock('convex/browser', () => ({
  ConvexHttpClient: class {
    action = actionMock;
  },
}));

vi.mock('@lody/cloud-api', () => ({
  api: {
    github: {
      getCredentialPolicyForCli: 'github.getCredentialPolicyForCli',
      getAccessTokenByRepoNameForCli: 'github.getAccessTokenByRepoNameForCli',
      getOperationAccessTokenByRepoNameForCli: 'github.getOperationAccessTokenByRepoNameForCli',
    },
  },
}));

import {
  GitHubTokenManager,
  GITHUB_CANDIDATE_FAILURE_REUSE_MAX_MS,
  GITHUB_TOKEN_FAILURE_BACKOFF_MAX_MS,
  GITHUB_TOKEN_REPO_NOT_LINKED_BACKOFF_MS,
} from '../lib/github-token-manager';

describe('GitHubTokenManager', () => {
  beforeEach(() => {
    actionMock.mockReset();
    vi.useRealTimers();
  });

  it('reuses a confirmed disabled commit identity briefly and rechecks an approval on each turn', async () => {
    let now = 0;
    const manager = new GitHubTokenManager({
      serverUrl: 'http://example.test',
      cliToken: 'cli',
      workspaceId: 'ws',
      now: () => now,
    });
    const context = { requesterUserId: 'owner', machineId: 'machine' };
    const disabled = { personalEnabled: false };
    const approved = { personalEnabled: true };
    actionMock.mockResolvedValueOnce(disabled).mockResolvedValue(approved);

    expect(await manager.getCredentialPolicy(context)).toEqual(disabled);
    expect(await manager.getCredentialPolicy(context)).toEqual(disabled);
    now += 30_000;
    expect(await manager.getCredentialPolicy(context)).toEqual(approved);
    actionMock.mockResolvedValue(disabled);
    expect(await manager.getCredentialPolicy(context)).toEqual(disabled);
    actionMock.mockResolvedValue(approved);
    expect(await manager.getCredentialPolicy({ ...context, requesterUserId: 'member' })).toEqual(
      approved
    );
    actionMock.mockResolvedValueOnce(disabled);
    expect(await manager.getCredentialPolicy(context)).toEqual(disabled);
    expect(await manager.getCredentialPolicy({ ...context, machineId: 'another-machine' })).toEqual(
      approved
    );
  });

  it.each(['invalidation', 'failed retry'])(
    'discards an outdated commit policy after %s',
    async (reason) => {
      const manager = new GitHubTokenManager({
        serverUrl: 'http://example.test',
        cliToken: 'cli',
        workspaceId: 'ws',
      });
      const context = { requesterUserId: 'owner', machineId: 'machine' };
      const stale = Promise.withResolvers<{ personalEnabled: boolean }>();
      actionMock.mockReturnValueOnce(stale.promise);
      const first = manager.getCredentialPolicy(context);
      if (reason === 'invalidation') {
        manager.invalidateAll();
      } else {
        actionMock.mockRejectedValueOnce(new Error('unavailable'));
        await expect(manager.getCredentialPolicy(context)).rejects.toThrow('unavailable');
      }
      stale.resolve({ personalEnabled: false });
      await first;
      actionMock.mockResolvedValue({ personalEnabled: true });
      expect(await manager.getCredentialPolicy(context)).toEqual({ personalEnabled: true });
    }
  );

  it('does not reuse a disabled reply that arrived after its turn stopped waiting', async () => {
    const manager = new GitHubTokenManager({
      serverUrl: 'http://example.test',
      cliToken: 'cli',
      workspaceId: 'ws',
    });
    const context = { requesterUserId: 'owner', machineId: 'machine' };
    const attempt = new AbortController();
    const delayed = Promise.withResolvers<{ personalEnabled: boolean }>();
    actionMock.mockReturnValueOnce(delayed.promise);
    const waiting = manager.getCredentialPolicy(context, attempt.signal);
    attempt.abort();
    delayed.resolve({ personalEnabled: false });
    await expect(waiting).rejects.toMatchObject({ name: 'AbortError' });
    actionMock.mockResolvedValue({ personalEnabled: true });
    expect(await manager.getCredentialPolicy(context)).toEqual({ personalEnabled: true });
  });

  it('isolates short-lived candidates by owner and source and honors invalidation', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-03T00:00:00Z'));
    let generation = 0;
    actionMock.mockImplementation(async (_rpc, args) => ({
      success: true,
      token: `${args.requesterUserId}:${args.credentialSource}:${++generation}`,
      tokenSource: args.credentialSource,
      expiresAt: new Date(Date.now() + 3600000).toISOString(),
    }));
    const manager = new GitHubTokenManager({
      serverUrl: 'http://example.test',
      cliToken: 'cli',
      workspaceId: 'ws',
    });
    const context = { requesterUserId: 'owner', machineId: 'machine' };
    const first = await manager.getCredentialCandidate('org/repo', context, 'personal');
    expect(await manager.getCredentialCandidate('ORG/REPO', context, 'personal')).toEqual(first);
    expect(
      await manager.getCredentialCandidate(
        'org/repo',
        { ...context, requesterUserId: 'other' },
        'personal'
      )
    ).not.toEqual(first);
    expect(await manager.getCredentialCandidate('org/repo', context, 'app')).toMatchObject({
      tokenSource: 'app',
    });
    vi.advanceTimersByTime(10 * 60 * 1000 + 1);
    const expired = await manager.getCredentialCandidate('org/repo', context, 'personal');
    expect(expired).not.toEqual(first);
    manager.invalidate('org/repo', { requesterUserId: 'owner' });
    expect(await manager.getCredentialCandidate('org/repo', context, 'personal')).not.toEqual(
      expired
    );
    await manager.shutdown();
    vi.useRealTimers();
  });

  it('caches by repo (not by owner) for repo-scoped tokens', async () => {
    actionMock
      .mockResolvedValueOnce({
        success: true,
        token: 'token-2a',
        expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      })
      .mockResolvedValueOnce({
        success: true,
        token: 'token-2b',
        expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      });

    const manager = new GitHubTokenManager({
      serverUrl: 'http://example.test',
      cliToken: 'cli',
      workspaceId: 'ws',
    });

    // First repo gets its own token
    await expect(manager.getAppTokenForRepo('owner/repo-a')).resolves.toBe('token-2a');
    expect(actionMock).toHaveBeenCalledTimes(1);

    // Second repo from same owner gets a different token (repo-scoped)
    await expect(manager.getAppTokenForRepo('owner/repo-b')).resolves.toBe('token-2b');
    expect(actionMock).toHaveBeenCalledTimes(2);

    // Same repo reuses cached token
    await expect(manager.getAppTokenForRepo('owner/repo-a')).resolves.toBe('token-2a');
    expect(actionMock).toHaveBeenCalledTimes(2); // No new call
  });

  it('keeps app and requester write tokens in separate cache entries', async () => {
    actionMock
      .mockResolvedValueOnce({
        success: true,
        token: 'read-token',
        tokenSource: 'app',
        expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      })
      .mockResolvedValueOnce({
        success: true,
        token: 'write-token',
        tokenSource: 'personal',
        expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      });

    const manager = new GitHubTokenManager({
      serverUrl: 'http://example.test',
      cliToken: 'cli',
      workspaceId: 'ws',
    });

    await expect(manager.getAppTokenForRepo('owner/repo')).resolves.toBe('read-token');
    await expect(
      manager.getWriteTokenForRepo('owner/repo', {
        requesterUserId: 'user-1',
        machineId: 'machine-1',
      })
    ).resolves.toBe('write-token');
    await expect(manager.getAppTokenForRepo('owner/repo')).resolves.toBe('read-token');

    expect(actionMock).toHaveBeenCalledTimes(2);
    expect(actionMock.mock.calls[0]?.[0]).toBe('github.getAccessTokenByRepoNameForCli');
    expect(actionMock.mock.calls[1]?.[1]).toMatchObject({
      operation: 'write',
      requesterUserId: 'user-1',
    });
  });

  it('keeps write tokens for different requesters in separate cache entries', async () => {
    actionMock
      .mockResolvedValueOnce({
        success: true,
        token: 'alice-token',
        tokenSource: 'personal',
        expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      })
      .mockResolvedValueOnce({
        success: true,
        token: 'bob-token',
        tokenSource: 'personal',
        expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      });

    const manager = new GitHubTokenManager({
      serverUrl: 'http://example.test',
      cliToken: 'cli',
      workspaceId: 'ws',
    });

    await expect(
      manager.getWriteTokenForRepo('owner/repo', {
        requesterUserId: 'alice',
        machineId: 'machine-1',
      })
    ).resolves.toBe('alice-token');
    await expect(
      manager.getWriteTokenForRepo('owner/repo', {
        requesterUserId: 'bob',
        machineId: 'machine-1',
      })
    ).resolves.toBe('bob-token');
    await expect(
      manager.getWriteTokenForRepo('owner/repo', {
        requesterUserId: 'alice',
        machineId: 'machine-1',
      })
    ).resolves.toBe('alice-token');

    expect(actionMock).toHaveBeenCalledTimes(2);
    expect(actionMock.mock.calls[0]?.[1]).toMatchObject({ requesterUserId: 'alice' });
    expect(actionMock.mock.calls[1]?.[1]).toMatchObject({ requesterUserId: 'bob' });
  });

  it('rejects backend responses that return the same invalidated personal token', async () => {
    actionMock
      .mockResolvedValueOnce({
        success: true,
        token: 'personal-old',
        tokenSource: 'personal',
        expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      })
      .mockResolvedValueOnce({
        success: true,
        token: 'personal-old',
        tokenSource: 'personal',
        expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      });

    const manager = new GitHubTokenManager({
      serverUrl: 'http://example.test',
      cliToken: 'cli',
      workspaceId: 'ws',
    });

    const context = { requesterUserId: 'user-1', machineId: 'machine-1' };
    await expect(manager.getWriteTokenForRepo('owner/repo', context)).resolves.toBe('personal-old');
    manager.invalidate('owner/repo', {
      requesterUserId: 'user-1',
      invalidatedToken: 'personal-old',
    });
    await expect(manager.getWriteTokenForRepo('owner/repo', context)).rejects.toThrow(
      'Backend returned an invalidated personal GitHub token'
    );
  });

  describe('request sharing and failure backoff', () => {
    const context = { requesterUserId: 'owner', machineId: 'machine' };
    const hourFromNow = (nowMs: number) => new Date(nowMs + 3600_000).toISOString();
    const deferred = <T>() => {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>((done) => {
        resolve = done;
      });
      return { promise, resolve };
    };
    const createManager = () => {
      const clock = { nowMs: Date.parse('2026-10-20T00:00:00Z') };
      const manager = new GitHubTokenManager({
        serverUrl: 'http://example.test',
        cliToken: 'cli',
        workspaceId: 'ws',
        now: () => clock.nowMs,
      });
      return { clock, manager };
    };

    it('reuses an unavailable personal answer only within one command burst', async () => {
      const { clock, manager } = createManager();
      actionMock.mockResolvedValue({
        success: false,
        errorCode: 'personal_unavailable',
        errorMessage: 'personal_auth_missing',
      });
      for (let index = 0; index < 20; index++)
        await expect(
          manager.getCredentialCandidate('org/repo', context, 'personal')
        ).resolves.toEqual({ available: false, reason: 'personal_auth_missing' });
      expect(actionMock).toHaveBeenCalledTimes(1);

      // A reauthorization sends the CLI no signal: the next command a few seconds
      // later must ask again instead of falling back to another identity.
      clock.nowMs += GITHUB_CANDIDATE_FAILURE_REUSE_MAX_MS;
      actionMock.mockResolvedValueOnce({
        success: true,
        token: 'personal-reauthorized',
        tokenSource: 'personal',
        expiresAt: hourFromNow(clock.nowMs),
      });
      await expect(
        manager.getCredentialCandidate('org/repo', context, 'personal')
      ).resolves.toEqual({ token: 'personal-reauthorized', tokenSource: 'personal' });
      expect(actionMock).toHaveBeenCalledTimes(2);

      // Invalidation after a rejected token ends reuse of the cached answer.
      manager.invalidate('org/repo', { requesterUserId: 'owner' });
      await manager.getCredentialCandidate('org/repo', context, 'personal');
      expect(actionMock).toHaveBeenCalledTimes(3);
    });

    it('keeps backoff per repository, requester and source', async () => {
      const { manager } = createManager();
      actionMock.mockImplementation(async (_rpc, args) =>
        args.repoFullName === 'org/unlinked'
          ? { success: false, errorCode: 'repo_not_linked', errorMessage: 'not linked' }
          : {
              success: true,
              token: `${args.requesterUserId}:${args.credentialSource}`,
              tokenSource: args.credentialSource,
            }
      );
      await expect(manager.getCredentialCandidate('org/unlinked', context, 'app')).resolves.toBe(
        null
      );
      await expect(manager.getCredentialCandidate('org/unlinked', context, 'app')).resolves.toBe(
        null
      );
      await expect(manager.getCredentialCandidate('org/linked', context, 'app')).resolves.toEqual({
        token: 'owner:app',
        tokenSource: 'app',
      });
      await expect(
        manager.getCredentialCandidate('org/linked', { ...context, requesterUserId: 'b' }, 'app')
      ).resolves.toEqual({ token: 'b:app', tokenSource: 'app' });
      expect(actionMock).toHaveBeenCalledTimes(3);
    });

    it('refreshes a rejected personal candidate once and ignores a late rejection', async () => {
      const { clock, manager } = createManager();
      actionMock.mockResolvedValueOnce({
        success: true,
        token: 'personal-old',
        tokenSource: 'personal',
        expiresAt: hourFromNow(clock.nowMs),
      });
      await manager.getCredentialCandidate('org/repo', context, 'personal');
      const refreshed = deferred<unknown>();
      actionMock.mockReturnValueOnce(refreshed.promise);
      const rejections = Array.from({ length: 20 }, () =>
        manager.getCredentialCandidate('org/repo', context, 'personal', 'personal-old')
      );
      refreshed.resolve({
        success: true,
        token: 'personal-new',
        tokenSource: 'personal',
        expiresAt: hourFromNow(clock.nowMs),
      });
      for (const result of await Promise.all(rejections))
        expect(result).toEqual({ token: 'personal-new', tokenSource: 'personal' });
      expect(actionMock).toHaveBeenCalledTimes(2);
      expect(actionMock.mock.calls[1]?.[1]).toMatchObject({
        invalidatedPersonalToken: 'personal-old',
      });

      // An old command's rejection arrives after the new candidate was published.
      manager.invalidate('org/repo', {
        requesterUserId: 'owner',
        invalidatedToken: 'personal-old',
      });
      await expect(
        manager.getCredentialCandidate('org/repo', context, 'personal', 'personal-old')
      ).resolves.toEqual({ token: 'personal-new', tokenSource: 'personal' });
      expect(actionMock).toHaveBeenCalledTimes(2);
    });

    it('asks again when a shared flight returns the token a waiter rejected', async () => {
      const { clock, manager } = createManager();
      const first = deferred<unknown>();
      actionMock.mockReturnValueOnce(first.promise).mockResolvedValueOnce({
        success: true,
        token: 'personal-new',
        tokenSource: 'personal',
        expiresAt: hourFromNow(clock.nowMs),
      });
      const plain = manager.getCredentialCandidate('org/repo', context, 'personal');
      const rejecting = manager.getCredentialCandidate(
        'org/repo',
        context,
        'personal',
        'personal-old'
      );
      first.resolve({
        success: true,
        token: 'personal-old',
        tokenSource: 'personal',
        expiresAt: hourFromNow(clock.nowMs),
      });
      await expect(plain).resolves.toEqual({ token: 'personal-old', tokenSource: 'personal' });
      await expect(rejecting).resolves.toEqual({ token: 'personal-new', tokenSource: 'personal' });
      expect(actionMock.mock.calls[1]?.[1]).toMatchObject({
        invalidatedPersonalToken: 'personal-old',
      });
    });

    it('evicts the same rejected personal token across repos for one requester', async () => {
      const { clock, manager } = createManager();
      const other = { ...context, requesterUserId: 'other' };
      actionMock.mockImplementation(async (_rpc, args) => ({
        success: true,
        token:
          args.credentialSource === 'app'
            ? 'app-token'
            : args.requesterUserId === 'other'
              ? 'personal-old'
              : args.repoFullName === 'org/newer'
                ? 'personal-new'
                : 'personal-old',
        tokenSource: args.credentialSource,
        expiresAt: hourFromNow(clock.nowMs),
      }));
      for (const [repo, ctx, source] of [
        ['org/repo', context, 'personal'],
        ['org/other', context, 'personal'],
        ['org/newer', context, 'personal'],
        ['org/repo', other, 'personal'],
        ['org/repo', context, 'app'],
      ] as const)
        await manager.getCredentialCandidate(repo, ctx, source);
      manager.invalidate('org/repo', {
        requesterUserId: 'owner',
        invalidatedToken: 'personal-old',
      });
      actionMock.mockImplementation(async (_rpc, args) => ({
        success: true,
        token: args.credentialSource === 'app' ? 'app-token' : 'personal-fresh',
        tokenSource: args.credentialSource,
        expiresAt: hourFromNow(clock.nowMs),
      }));
      const expectCandidate = async (
        repo: string,
        ctx: typeof context,
        token: string,
        source: 'personal' | 'app' = 'personal'
      ) =>
        await expect(manager.getCredentialCandidate(repo, ctx, source)).resolves.toEqual({
          token,
          tokenSource: source,
        });
      await expectCandidate('org/repo', context, 'personal-fresh');
      await expectCandidate('org/other', context, 'personal-fresh');
      await expectCandidate('org/newer', context, 'personal-new');
      await expectCandidate('org/repo', other, 'personal-old');
      await expectCandidate('org/repo', context, 'app-token', 'app');
      // The fresh token clears the remembered rejection and is reused from cache.
      await expectCandidate('org/repo', context, 'personal-fresh');
      expect(actionMock).toHaveBeenCalledTimes(7);
      expect(actionMock.mock.calls[5]?.[1]).toMatchObject({
        invalidatedPersonalToken: 'personal-old',
      });
      expect(actionMock.mock.calls[6]?.[1]?.invalidatedPersonalToken).toBeUndefined();
    });

    it('evicts a matching personal write token across repos for one requester', async () => {
      const { clock, manager } = createManager();
      actionMock.mockImplementation(async (_rpc, args) => ({
        success: true,
        token: args.repoFullName === 'org/newer' ? 'personal-new' : 'personal-old',
        tokenSource: 'personal',
        expiresAt: hourFromNow(clock.nowMs),
      }));
      for (const repo of ['org/repo', 'org/other', 'org/newer'])
        await manager.getWriteTokenForRepo(repo, context);
      manager.invalidate('org/repo', {
        requesterUserId: 'owner',
        invalidatedToken: 'personal-old',
      });
      actionMock.mockResolvedValue({
        success: true,
        token: 'personal-fresh',
        tokenSource: 'personal',
        expiresAt: hourFromNow(clock.nowMs),
      });
      for (const repo of ['org/repo', 'org/other'])
        await expect(manager.getWriteTokenForRepo(repo, context)).resolves.toBe('personal-fresh');
      await expect(manager.getWriteTokenForRepo('org/newer', context)).resolves.toBe(
        'personal-new'
      );
      expect(actionMock).toHaveBeenCalledTimes(5);
      for (const index of [3, 4])
        expect(actionMock.mock.calls[index]?.[1]).toMatchObject({
          invalidatedPersonalToken: 'personal-old',
        });
    });

    it('does not cache or return a backend answer that repeats the rejected personal token', async () => {
      const { clock, manager } = createManager();
      actionMock.mockResolvedValue({
        success: true,
        token: 'personal-old',
        tokenSource: 'personal',
        expiresAt: hourFromNow(clock.nowMs),
      });
      await manager.getCredentialCandidate('org/repo', context, 'personal');
      manager.invalidate('org/repo', {
        requesterUserId: 'owner',
        invalidatedToken: 'personal-old',
      });
      await expect(manager.getCredentialCandidate('org/repo', context, 'personal')).rejects.toThrow(
        'Backend returned an invalidated personal GitHub token'
      );
      expect(actionMock).toHaveBeenCalledTimes(2);
    });

    it('never forwards an uncached local PAT or App token to cloud as invalidatedPersonalToken', async () => {
      const { clock, manager } = createManager();
      actionMock.mockResolvedValue({
        success: false,
        errorCode: 'personal_unavailable',
        errorMessage: 'personal_auth_missing',
      });
      await manager.getCredentialCandidate('org/repo', context, 'personal');
      await expect(manager.getWriteTokenForRepo('org/repo', context)).rejects.toThrow(
        'personal_auth_missing'
      );
      manager.invalidate('org/repo', {
        requesterUserId: 'owner',
        invalidatedToken: 'synth_local_pat_secret',
      });

      actionMock.mockImplementation(async (_rpc, args) => ({
        success: true,
        token: args.credentialSource === 'app' ? 'synth_app_tok' : 'synth_personal_ok',
        tokenSource: args.credentialSource ?? 'personal',
        expiresAt: hourFromNow(clock.nowMs),
      }));
      await manager.getCredentialCandidate('org/repo', context, 'app');
      manager.invalidate('org/repo', {
        requesterUserId: 'owner',
        invalidatedToken: 'synth_app_tok',
      });
      clock.nowMs += GITHUB_CANDIDATE_FAILURE_REUSE_MAX_MS + 1;
      await expect(
        manager.getCredentialCandidate('org/repo', context, 'personal')
      ).resolves.toEqual({ token: 'synth_personal_ok', tokenSource: 'personal' });
      await expect(manager.getWriteTokenForRepo('org/repo', context)).resolves.toBe(
        'synth_personal_ok'
      );
      for (const [, args] of actionMock.mock.calls) {
        expect(args?.invalidatedPersonalToken).toBeUndefined();
      }
    });

    it('does not publish a candidate fetched before invalidation', async () => {
      const { clock, manager } = createManager();
      const stale = deferred<unknown>();
      actionMock.mockReturnValueOnce(stale.promise).mockResolvedValueOnce({
        success: true,
        token: 'app-after',
        tokenSource: 'app',
        expiresAt: hourFromNow(clock.nowMs),
      });
      const before = manager.getCredentialCandidate('org/repo', context, 'app');
      manager.invalidate('org/repo');
      stale.resolve({
        success: true,
        token: 'app-before',
        tokenSource: 'app',
        expiresAt: hourFromNow(clock.nowMs),
      });
      await expect(before).resolves.toMatchObject({ token: 'app-before' });
      await expect(manager.getCredentialCandidate('org/repo', context, 'app')).resolves.toEqual({
        token: 'app-after',
        tokenSource: 'app',
      });
    });

    it('backs off a failed managed write token instead of asking on every poll', async () => {
      const { clock, manager } = createManager();
      actionMock.mockResolvedValue({
        success: false,
        errorCode: 'repo_not_linked',
        errorMessage: 'Repository is not linked',
      });
      for (let index = 0; index < 20; index++)
        await expect(manager.getWriteTokenInfoForRepo('org/repo', context)).rejects.toMatchObject({
          code: 'repo_not_linked',
        });
      expect(actionMock).toHaveBeenCalledTimes(1);
      // Background polling keeps the longer window.
      clock.nowMs += GITHUB_CANDIDATE_FAILURE_REUSE_MAX_MS;
      await expect(manager.getWriteTokenInfoForRepo('org/repo', context)).rejects.toMatchObject({
        code: 'repo_not_linked',
      });
      expect(actionMock).toHaveBeenCalledTimes(1);
      clock.nowMs +=
        GITHUB_TOKEN_REPO_NOT_LINKED_BACKOFF_MS - GITHUB_CANDIDATE_FAILURE_REUSE_MAX_MS;
      actionMock.mockResolvedValueOnce({
        success: true,
        token: 'app-linked',
        tokenSource: 'app',
        expiresAt: hourFromNow(clock.nowMs),
      });
      await expect(manager.getWriteTokenForRepo('org/repo', context)).resolves.toBe('app-linked');
      expect(actionMock).toHaveBeenCalledTimes(2);
    });

    it('keeps a newer write token when an old request reports its rejection late', async () => {
      const { clock, manager } = createManager();
      actionMock
        .mockResolvedValueOnce({
          success: true,
          token: 'personal-old',
          tokenSource: 'personal',
          expiresAt: hourFromNow(clock.nowMs),
        })
        .mockResolvedValueOnce({
          success: true,
          token: 'personal-new',
          tokenSource: 'personal',
          expiresAt: hourFromNow(clock.nowMs),
        });
      await manager.getWriteTokenForRepo('org/repo', context);
      manager.invalidate('org/repo', {
        requesterUserId: 'owner',
        invalidatedToken: 'personal-old',
      });
      await expect(manager.getWriteTokenForRepo('org/repo', context)).resolves.toBe('personal-new');
      manager.invalidate('org/repo', {
        requesterUserId: 'owner',
        invalidatedToken: 'personal-old',
      });
      await expect(manager.getWriteTokenForRepo('org/repo', context)).resolves.toBe('personal-new');
      expect(actionMock).toHaveBeenCalledTimes(2);
    });

    it('does not adopt a write token fetched before invalidation', async () => {
      const { clock, manager } = createManager();
      const stale = deferred<unknown>();
      actionMock.mockReturnValueOnce(stale.promise).mockResolvedValueOnce({
        success: true,
        token: 'app-after',
        tokenSource: 'app',
        expiresAt: hourFromNow(clock.nowMs),
      });
      const before = manager.getWriteTokenForRepo('org/repo', context);
      manager.invalidateAll();
      stale.resolve({
        success: true,
        token: 'app-before',
        tokenSource: 'app',
        expiresAt: hourFromNow(clock.nowMs),
      });
      await expect(before).resolves.toBe('app-after');
      await expect(manager.getWriteTokenForRepo('org/repo', context)).resolves.toBe('app-after');
      expect(actionMock).toHaveBeenCalledTimes(2);
    });
  });
});
