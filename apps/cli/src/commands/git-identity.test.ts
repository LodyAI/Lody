import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type MemberGitIdentityPreference,
  type WorkspaceFlockKey,
  type WorkspaceFlockWritableFlock,
  type WorkspaceId,
} from '@lody/shared';
import {
  buildNextGitIdentityPreference,
  parseGitIdentityModeOption,
  resolveCliAccountProfile,
} from './git-identity';
import {
  deleteWorkspaceMemberGitIdentity,
  readWorkspaceMemberGitIdentity,
  upsertWorkspaceMemberGitIdentity,
} from '@/lib/workspace-git-identity-store';

class FakeFlock implements WorkspaceFlockWritableFlock {
  readonly rows = new Map<string, { key: WorkspaceFlockKey; value: unknown }>();
  commits = 0;

  scan(options?: { prefix?: readonly unknown[] }) {
    return [...this.rows.values()].filter(
      ({ key }) => options?.prefix?.every((part, index) => key[index] === part) ?? true
    );
  }

  set(key: WorkspaceFlockKey, value: unknown): void {
    this.rows.set(JSON.stringify(key), { key: [...key] as WorkspaceFlockKey, value });
  }

  delete(key: WorkspaceFlockKey): void {
    this.rows.delete(JSON.stringify(key));
  }

  commit(): void {
    this.commits += 1;
  }
}

describe('lody git-identity CLI helpers and workspace store', () => {
  it('parses CLI mode aliases and rejects unknown modes', () => {
    expect(parseGitIdentityModeOption('auto')).toBe('auto');
    expect(parseGitIdentityModeOption('default')).toBe('auto');
    expect(parseGitIdentityModeOption('account')).toBe('account');
    expect(parseGitIdentityModeOption('github-noreply')).toBe('github_noreply');
    expect(parseGitIdentityModeOption('github_noreply')).toBe('github_noreply');
    expect(parseGitIdentityModeOption('custom')).toBe('custom');
    expect(() => parseGitIdentityModeOption('invalid')).toThrow('Invalid --mode value');
  });

  it('merges partial CLI updates over an existing member preference and validates custom fields', () => {
    const initial = buildNextGitIdentityPreference(
      undefined,
      { mode: 'custom', name: 'Alice Work', email: 'alice@corp.example', override: true },
      100
    );
    expect(initial).toEqual({
      mode: 'custom',
      overrideMyMachine: true,
      customName: 'Alice Work',
      customEmail: 'alice@corp.example',
      updatedAt: 100,
    });

    // Toggling override preserves the existing custom identity.
    expect(buildNextGitIdentityPreference(initial, { override: false }, 200)).toEqual({
      mode: 'custom',
      overrideMyMachine: false,
      customName: 'Alice Work',
      customEmail: 'alice@corp.example',
      updatedAt: 200,
    });

    // Switching away from custom clears customName and customEmail.
    expect(buildNextGitIdentityPreference(initial, { mode: 'github-noreply' }, 300)).toEqual({
      mode: 'github_noreply',
      overrideMyMachine: true,
      updatedAt: 300,
    });

    expect(() =>
      buildNextGitIdentityPreference(undefined, { mode: 'custom', name: 'Alice' }, 400)
    ).toThrow('valid Git email');
  });

  it('persists, isolates, and deletes per-member git identity rows through the workspace store', async () => {
    const flock = new FakeFlock();
    let flushed = 0;
    let synced = 0;
    const repo = {
      openFlockDoc: async () => ({
        flock,
        syncOnce: async () => {
          synced += 1;
        },
      }),
      flush: async () => {
        flushed += 1;
      },
    };
    const workspaceId = 'ws-1' as WorkspaceId;
    const pref: MemberGitIdentityPreference = {
      mode: 'custom',
      overrideMyMachine: true,
      customName: 'Alice',
      customEmail: 'alice@example.com',
      updatedAt: 500,
    };

    const write = await upsertWorkspaceMemberGitIdentity(repo, workspaceId, 'user-alice', pref);
    expect(write).toEqual({ changed: true, synced: true });
    expect(flushed).toBe(1);
    expect(synced).toBe(1);
    expect(await readWorkspaceMemberGitIdentity(repo, workspaceId, 'user-alice')).toEqual(pref);
    expect(await readWorkspaceMemberGitIdentity(repo, workspaceId, 'user-bob')).toBeUndefined();

    // Sync failures keep the local write durable and report unsynced.
    const offlineWrite = await upsertWorkspaceMemberGitIdentity(
      {
        ...repo,
        openFlockDoc: async () => ({
          flock,
          syncOnce: async () => {
            throw new Error('network down');
          },
        }),
      },
      workspaceId,
      'user-bob',
      { mode: 'github_noreply', overrideMyMachine: false, updatedAt: 600 }
    );
    expect(offlineWrite).toEqual({ changed: true, synced: false, syncError: 'network down' });
    expect(await readWorkspaceMemberGitIdentity(repo, workspaceId, 'user-bob')).toEqual({
      mode: 'github_noreply',
      overrideMyMachine: false,
      updatedAt: 600,
    });

    // Resetting Alice deletes only Alice's row.
    expect(await deleteWorkspaceMemberGitIdentity(repo, workspaceId, 'user-alice')).toEqual({
      changed: true,
      synced: true,
    });
    expect(await readWorkspaceMemberGitIdentity(repo, workspaceId, 'user-alice')).toBeUndefined();
    expect(await readWorkspaceMemberGitIdentity(repo, workspaceId, 'user-bob')).toBeDefined();
  });

  describe('resolveCliAccountProfile', () => {
    afterEach(() => vi.useRealTimers());

    it('bounds a stalled cloud preview lookup to 3 seconds and falls back to local auth', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      let observedSignal: AbortSignal | undefined;
      const pending = resolveCliAccountProfile(
        {
          token: 'cli-token',
          userId: 'user-1',
          userName: 'Local Auth Name',
          userEmail: 'local-auth@example.com',
        },
        'ws-1' as WorkspaceId,
        false,
        ({ signal }) => {
          observedSignal = signal;
          return new Promise(() => {});
        },
        'cloud'
      );

      await vi.advanceTimersByTimeAsync(3_000);
      await expect(pending).resolves.toEqual({
        name: 'Local Auth Name',
        email: 'local-auth@example.com',
      });
      expect(observedSignal?.aborted).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    });
  });
});
