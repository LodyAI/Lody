import { Flock } from '@loro-dev/flock-wasm';
import type { ProjectMemberId } from '@lody/shared';
import type { RepoRoomSubscription } from 'loro-repo';
import { describe, expect, it } from 'vitest';
import {
  createCodeCollabFileIndexCache,
  type CodeCollabFileIndexRuntimeRepo,
} from '../src/lib/code-collab-file-index-cache';
import { materializeCodeCollabV2FileIndexForFileProvider } from '../src/hooks/use-code-collab-session-file-provider';
import type { SessionFileRootMounts } from '../src/lib/session-file-root-mounts';

async function flushMicrotasks(turns = 8): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

function makeSyncedFlockRoom(): RepoRoomSubscription {
  const binding = {
    transportId: 'cloud',
    status: 'joined' as const,
    onStatusChange: () => () => undefined,
    firstSyncedWithRemote: Promise.resolve(),
    waitUntilSynced: async () => undefined,
    rejoin: async () => undefined,
  };
  return {
    unsubscribe: () => undefined,
    firstSyncedWithRemote: Promise.resolve(),
    waitUntilSynced: async () => undefined,
    transportIds: () => ['cloud'],
    subscription: () => binding,
    subscriptions: () => [binding],
  } as unknown as RepoRoomSubscription;
}

describe('code-collab file-index projection and generation replication', () => {
  it('shows a member root at its directory and rebuilds when the mounts change', () => {
    const fileIndex = {
      'api/main.go': true as const,
      '\0lody-root:member:docs/guide.md': {
        kind: 'file' as const,
        change: { diff: [2, 0] as [number, number] },
      },
    };
    const mounts: SessionFileRootMounts = [
      { rootId: 'member:docs', memberId: 'docs' as ProjectMemberId, mountPath: 'docs' },
    ];
    const state = materializeCodeCollabV2FileIndexForFileProvider({
      fileIndex,
      revision: 1,
      sourceState: 'live-collaborative',
      mounts,
    });
    expect(state?.files.map((entry) => entry.path)).toEqual(['api/main.go', 'docs/guide.md']);
    expect(state?.allChanges).toEqual({ 'docs/guide.md': { diff: [2, 0] } });

    // Same revision, new mounts: display paths must not be reused.
    const renamed = materializeCodeCollabV2FileIndexForFileProvider({
      fileIndex,
      revision: 1,
      sourceState: 'live-collaborative',
      previous: state,
      mounts: [{ rootId: 'member:docs', memberId: 'docs' as ProjectMemberId, mountPath: 'notes' }],
    });
    expect(renamed?.files.map((entry) => entry.path)).toContain('notes/guide.md');
  });

  it('publishes generation-only updates without replacing legacy file rows', async () => {
    const flock = new Flock('generation-only');
    flock.set(['a.ts'], { kind: 'text', change: { diff: [1, 1] } });
    flock.set(['a.ts', 'v'], { g: 'epoch.1' });
    flock.commit();
    const runtimeRepo: CodeCollabFileIndexRuntimeRepo = {
      acquireFlockDoc: async () => ({
        flock,
        release: async () => undefined,
      }),
      joinFlockDocRoom: async () => makeSyncedFlockRoom(),
      unloadFlockDoc: async () => undefined,
    };
    const cache = createCodeCollabFileIndexCache(runtimeRepo);
    const lease = await cache.acquire('workspace:fi:owner');
    try {
      await flushMicrotasks();
      const first = lease.resource.getSnapshot();
      if (first.status !== 'ready') throw new Error('Index not ready.');
      expect(first.snapshot.generations).toEqual({ 'a.ts': 'epoch.1' });

      flock.set(['a.ts', 'v'], { g: 'epoch.2' });
      flock.commit();
      const second = lease.resource.getSnapshot();
      if (second.status !== 'ready') throw new Error('Index not ready.');
      expect(second.snapshot.generations).toEqual({ 'a.ts': 'epoch.2' });
      expect(second.snapshot.fileIndex).toBe(first.snapshot.fileIndex);
      expect(second.snapshot.revision).toBeGreaterThan(first.snapshot.revision);
    } finally {
      await lease.release();
      await cache.dispose();
    }
  });
});
