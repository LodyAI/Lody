import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveAccountProfileLegacy } from '../src/session/git-identity-policy';
import { buildGitHubNoreplyEmail } from '../src/session/git-identity';

describe('buildGitHubNoreplyEmail', () => {
  it('builds the canonical id+login attribution address', () => {
    expect(buildGitHubNoreplyEmail('1234567', 'ada')).toBe('1234567+ada@users.noreply.github.com');
  });

  it('trims surrounding whitespace', () => {
    expect(buildGitHubNoreplyEmail(' 1234567 ', ' ada ')).toBe(
      '1234567+ada@users.noreply.github.com'
    );
  });

  it('returns undefined without both a numeric account id and a login', () => {
    expect(buildGitHubNoreplyEmail('1234567', undefined)).toBeUndefined();
    expect(buildGitHubNoreplyEmail(undefined, 'ada')).toBeUndefined();
    expect(buildGitHubNoreplyEmail('', 'ada')).toBeUndefined();
    // A non-numeric id is not a GitHub account id; the address would not attribute.
    expect(buildGitHubNoreplyEmail('not-an-id', 'ada')).toBeUndefined();
  });
});

describe('bounded Git identity account lookup', () => {
  const logger = { debug: () => {}, warn: () => {} };
  afterEach(() => vi.useRealTimers());

  it('returns the resolved account profile including GitHub metadata', async () => {
    const profile = {
      name: 'Owner',
      email: 'owner@example.com',
      githubLogin: 'owner-gh',
      githubAccountId: '42',
    };
    expect(await resolveAccountProfileLegacy(async () => profile, logger, 'test')).toEqual(profile);
  });

  it('falls back to undefined when the account lookup hangs or fails', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const pending = resolveAccountProfileLegacy(() => new Promise(() => {}), logger, 'test');
    await vi.advanceTimersByTimeAsync(3_000);
    expect(await pending).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
    await expect(
      resolveAccountProfileLegacy(
        async () => {
          throw new Error('offline');
        },
        logger,
        'test'
      )
    ).resolves.toBeUndefined();
  });

  it('cancels promptly without hanging timers', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const request = Promise.withResolvers<{ name: string; email: string } | null>();
    const controller = new AbortController();
    const pending = resolveAccountProfileLegacy(
      () => request.promise,
      logger,
      'test',
      controller.signal
    );
    const rejected = expect(pending).rejects.toThrow('cancelled');
    controller.abort(new Error('cancelled'));
    await rejected;
    request.reject(new Error('late failure'));
    await vi.advanceTimersByTimeAsync(3_000);
    expect(vi.getTimerCount()).toBe(0);
  });
});
