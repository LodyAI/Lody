import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MachineId, WorkspaceId } from '@lody/shared';
import {
  resolveAccountProfileLegacy,
  resolveGitIdentityPreferenceLegacy,
} from '../src/session/git-identity-policy';
import { buildGitHubNoreplyEmail } from '../src/session/git-identity';
import { SessionManager } from '../src/session/session-manager';
import type { LoroDocumentManager } from '../src/lib/loro/doc';
import type { Logger } from '../src/utils/logger';
import { createTestCloudPort } from './test-cloud-port';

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

  it('bounds WorkspaceFlock preference lookups and falls back to undefined on timeout or failure', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const pending = resolveGitIdentityPreferenceLegacy(() => new Promise(() => {}), logger, 'test');
    await vi.advanceTimersByTimeAsync(3_000);
    expect(await pending).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
    await expect(
      resolveGitIdentityPreferenceLegacy(
        async () => {
          throw new Error('flock failed');
        },
        logger,
        'test'
      )
    ).resolves.toBeUndefined();
  });

  it('uses an injected clock for account-profile TTL caching and bounds stalled preference reads in SessionManager', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    let now = 1_000;
    let callCount = 0;
    const resolveWorkspaceUser = vi.fn(async () => {
      callCount += 1;
      return {
        id: 'guest',
        name: `Guest ${callCount}`,
        email: `guest-${callCount}@example.com`,
      };
    });
    const cloudPort = createTestCloudPort({
      kind: 'cloud',
      identity: { userId: 'owner', token: 'token' },
      access: { resolveWorkspaceUser },
    });
    const workspaceDoc = {
      repo: {
        openFlockDoc: () => new Promise(() => {}),
      },
    } as unknown as LoroDocumentManager;
    const manager = new SessionManager(
      logger as unknown as Logger,
      'token',
      'machine-1' as MachineId,
      'ws-1' as WorkspaceId,
      workspaceDoc,
      { cloudPort, now: () => now }
    );

    const firstPending = manager.resolveGitIdentityOptions('guest');
    await vi.advanceTimersByTimeAsync(3_000);
    const first = await firstPending;
    expect(first).toMatchObject({
      preferMachineIdentity: false,
      preference: { mode: 'auto', overrideMyMachine: false },
      accountProfile: { name: 'Guest 1', email: 'guest-1@example.com' },
    });

    now += 4 * 60_000;
    const secondPending = manager.resolveGitIdentityOptions('guest');
    await vi.advanceTimersByTimeAsync(3_000);
    const second = await secondPending;
    expect(second.accountProfile).toEqual({ name: 'Guest 1', email: 'guest-1@example.com' });
    expect(resolveWorkspaceUser).toHaveBeenCalledTimes(1);

    now += 2 * 60_000;
    const thirdPending = manager.resolveGitIdentityOptions('guest');
    await vi.advanceTimersByTimeAsync(3_000);
    const third = await thirdPending;
    expect(third.accountProfile).toEqual({ name: 'Guest 2', email: 'guest-2@example.com' });
    expect(resolveWorkspaceUser).toHaveBeenCalledTimes(2);
  });
});
