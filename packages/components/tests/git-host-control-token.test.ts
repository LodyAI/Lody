import { describe, expect, it, vi } from 'vitest';
import {
  createGitHostControlTokenCache,
  type GitHostControlTokenMintResult,
} from '../src/lib/git-host-control-token';

describe('createGitHostControlTokenCache', () => {
  it('deduplicates concurrent mints, caches until safety margin, and evicts oldest entry past maxEntries', async () => {
    let clock = 100_000;
    let resolvePending!: (v: GitHostControlTokenMintResult) => void;
    const minter = vi.fn(
      () =>
        new Promise<GitHostControlTokenMintResult>((resolve) => {
          resolvePending = resolve;
        })
    );
    const cache = createGitHostControlTokenCache({
      workspaceId: 'ws-1',
      minter,
      now: () => clock,
      safetyMarginMs: 15_000,
      maxEntries: 2,
    });

    // Two concurrent requests share one mint call.
    const p1 = cache.getToken('m-1', { scope: 'manage' });
    const p2 = cache.getToken('m-1', { scope: 'manage' });
    expect(minter).toHaveBeenCalledTimes(1);
    resolvePending({ ok: true, requestToken: 'tok-1', expiresAt: clock + 60_000 });
    await expect(Promise.all([p1, p2])).resolves.toEqual([
      { ok: true, token: 'tok-1' },
      { ok: true, token: 'tok-1' },
    ]);

    // Still valid before safety margin.
    clock += 44_000;
    await expect(cache.getToken('m-1', { scope: 'manage' })).resolves.toEqual({
      ok: true,
      token: 'tok-1',
    });
    expect(minter).toHaveBeenCalledTimes(1);

    // Refreshes once inside safety margin.
    clock += 2_000;
    minter.mockResolvedValueOnce({ ok: true, requestToken: 'tok-2', expiresAt: clock + 60_000 });
    await expect(cache.getToken('m-1', { scope: 'manage' })).resolves.toEqual({
      ok: true,
      token: 'tok-2',
    });
    expect(minter).toHaveBeenCalledTimes(2);

    // Evicts oldest entry when exceeding maxEntries=2.
    minter.mockResolvedValueOnce({
      ok: true,
      requestToken: 'tok-repo-a',
      expiresAt: clock + 60_000,
    });
    minter.mockResolvedValueOnce({
      ok: true,
      requestToken: 'tok-repo-b',
      expiresAt: clock + 60_000,
    });
    await cache.getToken('m-1', { scope: 'repo', repoKey: 'gitlab|https://gitlab.com|a/a' });
    await cache.getToken('m-1', { scope: 'repo', repoKey: 'gitlab|https://gitlab.com|b/b' });
    minter.mockResolvedValueOnce({ ok: false, error: 'not_admin' });
    await expect(cache.getToken('m-1', { scope: 'manage' })).resolves.toEqual({
      ok: false,
      error: 'not_admin',
    });
  });
});
