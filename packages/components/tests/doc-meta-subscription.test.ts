import { createStore } from 'jotai';

import { describe, expect, it, vi } from 'vitest';
import { LoroRepo } from 'loro-repo';
import {
  getAgentConfigRoomId,
  getMachineRoomId,
  getSessionRoomId,
  type AgentConfigId,
  type MachineId,
  type SessionId,
} from '@lody/shared';

vi.mock('@/lib/auth-bootstrap', () => ({
  readStoredAuthToken: () => null,
}));

import {
  DOC_META_SCAN_RETRY_DELAYS_MS,
  archivedSessionListAtom,
  docMetaCacheReadyAtom,
  docMetaCacheAtom,
  setDocMetaByRoomIdAtom,
  sessionMetaCacheSettledAtomFamily,
  sessionMetaIdentityAtomFamily,
  pendingSendSessionMetasAtom,
  docMetaCacheScopeAtom,
  docMetaSubscriptionAtom,
  ensureSessionMetaLoaded,
  readReadyDocMetaCache,
  waitForDocMetaCache,
  machineMetaCacheAtom,
  sessionListAtom,
  sessionMetaAtomFamily,
  sessionMetaCacheAtom,
  sessionMetaCountAtom,
  triggerDocMetaRescanAtom,
  withBatchedLocalDocMetaEvents,
} from '../src/atoms/doc-meta';
import { setCanonicalWorkspaceTransportProvider } from '../src/providers/canonical-app-server-registry';
import { createWorkspaceIncompleteRecoveryStore } from '../src/providers/workspace-repo-storage';
import { runtimeAtom, type WorkspaceRuntime } from '../src/atoms/runtime';
import {
  editSessionRunConfigDraftAtom,
  getSessionRunConfigDraftTargetKey,
  registerSessionRunConfigDraftLeaseAtom,
  sessionRunConfigDraftsAtom,
  setSessionRunConfigDraftAccountAtom,
} from '../src/atoms/session-run-config-drafts';
import { createDirectWorkspaceWriter } from '../src/providers/workspace-writer-impl';
import { readSessionAndMachineMetas } from '../src/lib/doc-meta-batch';

type RepoWithSyncRunner = LoroRepo & {
  syncRunner: {
    ensureMetaLiveMonitor(): Promise<void>;
    metaHydrationQueue: Promise<void>;
  };
};

type RepoWatchEvent =
  | {
      kind: 'doc-metadata';
      docId: string;
      patch: Record<string, unknown>;
      by: 'live';
    }
  | {
      kind: 'doc-existence-changed';
      docId: string;
      from: 'missing' | 'active' | 'deleted';
      to: 'missing' | 'active' | 'deleted';
      by: 'live';
    };

type CompatRepoEntry = Record<string, unknown> & { docId: string; meta: Record<string, unknown> };

class CompatRepoDouble {
  private readonly listeners = new Set<(event: RepoWatchEvent) => void>();

  constructor(
    private readonly entries: CompatRepoEntry[],
    private readonly snapshots = new Map<string, Record<string, unknown> | undefined>()
  ) {}

  async listDoc(): Promise<CompatRepoEntry[]> {
    return this.entries.map((entry) => ({ ...entry, meta: { ...entry.meta } }));
  }

  async getDocMeta(
    docId: string
  ): Promise<(Record<string, unknown> & { meta: Record<string, unknown> }) | undefined> {
    const snapshot = this.snapshots.get(docId);
    if (!snapshot) return undefined;
    return { ...snapshot, meta: { ...(snapshot.meta as Record<string, unknown>) } };
  }

  watch(listener: (event: RepoWatchEvent) => void): { unsubscribe(): void } {
    this.listeners.add(listener);
    return {
      unsubscribe: () => {
        this.listeners.delete(listener);
      },
    };
  }

  emit(event: RepoWatchEvent): void {
    for (const listener of this.listeners) {
      listener(event);
    }
  }
}

/** Emits a live event from inside the bootstrap scan, after the snapshot is captured. */
class ScanRacingRepoDouble extends CompatRepoDouble {
  constructor(
    entries: CompatRepoEntry[],
    private readonly duringScan: () => void
  ) {
    super(entries);
  }

  override async listDoc(): Promise<CompatRepoEntry[]> {
    const snapshot = await super.listDoc();
    this.duringScan();
    return snapshot;
  }
}

const flush = async (): Promise<void> => {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
};

const flushMetaHydration = async (repo: RepoWithSyncRunner): Promise<void> => {
  await Promise.resolve();
  await repo.syncRunner.metaHydrationQueue;
  await flush();
};

const importRemoteMeta = async (
  repo: RepoWithSyncRunner,
  remote: LoroRepo,
  mutateRemote?: () => void
): Promise<void> => {
  mutateRemote?.();
  repo.getMeta().importJson(remote.getMeta().exportJson());
  await flushMetaHydration(repo);
};

const createRuntime = (repo: LoroRepo): WorkspaceRuntime =>
  ({
    accountId: 'user-1',
    workspaceSlug: 'workspace-slug',
    workspaceId: 'workspace-id',
    repo,
    setLocalMachineId: () => {},
    setAuthToken: async () => {},
    ensureDocStream: async () => {},
    withSessionStore: async () => {
      throw new Error('Not implemented in test');
    },
    releaseSessionStore: async () => {},
    acquireSessionStore: async () => {
      throw new Error('Not implemented in test');
    },
    releaseSessionStoreRef: () => {},
    sendControl: () => {},
    waitForSessionCreateResponse: async () => null,
    waitForSessionCancelResponse: async () => null,
    waitForSessionChatResponse: async () => null,
    waitForMachineStatusResponse: async () => null,
    requestMachineAcpCapabilitiesRefresh: async () => null,
    dispose: async () => {},
  }) as WorkspaceRuntime;

function editRunConfigDraft(
  store: ReturnType<typeof createStore>,
  sessionId: string,
  workspaceId = 'workspace-id',
  targetKey = getSessionRunConfigDraftTargetKey({
    cliType: 'builtin',
    agentType: 'codex',
    agentConfigId: 'codex-a',
  })
) {
  store.set(setSessionRunConfigDraftAccountAtom, 'user-1');
  const lease = store.set(registerSessionRunConfigDraftLeaseAtom, {
    accountId: 'user-1',
    workspaceId,
    sessionId,
    targetKey,
  });
  store.set(editSessionRunConfigDraftAtom, {
    lease,
    edit: { type: 'config', configId: 'fast', value: false },
  });
  return lease;
}

describe('docMetaSubscriptionAtom', () => {
  it('retires only explicitly deleted session drafts before batched metadata projection', async () => {
    vi.useFakeTimers();
    const repo = new CompatRepoDouble([]);
    const store = createStore();
    const sessionId = 'remote-deletion' as SessionId;
    const docId = getSessionRoomId(sessionId);
    const lease = editRunConfigDraft(store, sessionId);
    editRunConfigDraft(store, sessionId, 'other-workspace');
    const drafts = store.get(sessionRunConfigDraftsAtom);
    const unmount = store.sub(docMetaSubscriptionAtom, () => {});
    try {
      store.set(runtimeAtom, createRuntime(repo as unknown as LoroRepo));
      await vi.runAllTimersAsync();
      repo.emit({
        kind: 'doc-existence-changed',
        docId,
        from: 'active',
        to: 'missing',
        by: 'live',
      });
      repo.emit({ kind: 'doc-metadata', docId, patch: { isArchived: true }, by: 'live' });
      await vi.runAllTimersAsync();
      expect(store.get(sessionRunConfigDraftsAtom)).toBe(drafts);
      expect(lease.active).toBe(true);
      repo.emit({
        kind: 'doc-existence-changed',
        docId,
        from: 'missing',
        to: 'deleted',
        by: 'live',
      });
      expect(
        [...store.get(sessionRunConfigDraftsAtom).values()].map(({ scope }) => scope.workspaceId)
      ).toEqual(['other-workspace']);
      expect(lease.active).toBe(false);
      store.set(editSessionRunConfigDraftAtom, {
        lease,
        edit: { type: 'config', configId: 'fast', value: true },
      });
      expect(store.get(sessionRunConfigDraftsAtom).size).toBe(1);
    } finally {
      unmount();
      vi.useRealTimers();
    }
  });

  it('confirms target deletion despite an obsolete read and unrelated missing metadata', async () => {
    vi.useFakeTimers();
    const sessionId = 'deleted-while-reading' as SessionId;
    const docId = getSessionRoomId(sessionId);
    let finishRead!: (value: { meta: Record<string, unknown> }) => void;
    class PendingRepo extends CompatRepoDouble {
      override getDocMeta(id: string) {
        if (id !== docId) return Promise.resolve(undefined);
        return new Promise<{ meta: Record<string, unknown> }>((resolve) => {
          finishRead = resolve;
        });
      }
    }
    const repo = new PendingRepo([]);
    const store = createStore();
    const unmount = store.sub(docMetaSubscriptionAtom, () => {});
    try {
      store.set(runtimeAtom, createRuntime(repo as unknown as LoroRepo));
      await vi.runAllTimersAsync();
      repo.emit({
        kind: 'doc-metadata',
        docId: getMachineRoomId('unrelated' as MachineId),
        patch: { name: 'Pending' },
        by: 'live',
      });
      repo.emit({ kind: 'doc-metadata', docId, patch: { title: 'Pending' }, by: 'live' });
      await vi.runAllTimersAsync();
      expect(store.get(sessionMetaCacheSettledAtomFamily(sessionId))).toBe(false);
      repo.emit({
        kind: 'doc-existence-changed',
        docId,
        from: 'active',
        to: 'deleted',
        by: 'live',
      });
      await vi.runAllTimersAsync();
      expect(store.get(sessionMetaCacheSettledAtomFamily(sessionId))).toBe(true);
      expect(store.get(sessionMetaCacheAtom)[docId]).toBeUndefined();
      finishRead({ meta: { id: sessionId, title: 'Obsolete' } });
      await vi.runAllTimersAsync();
      expect(store.get(sessionMetaCacheSettledAtomFamily(sessionId))).toBe(true);
      expect(store.get(sessionMetaCacheAtom)[docId]).toBeUndefined();
    } finally {
      unmount();
      vi.useRealTimers();
    }
  });

  it('keeps missing-session decisions pending after a failed read until a later event recovers', async () => {
    vi.useFakeTimers();
    const sessionId = 'retry-session' as SessionId;
    const docId = getSessionRoomId(sessionId);
    let fail = true;
    class RetryRepo extends CompatRepoDouble {
      override async getDocMeta() {
        if (fail) throw new Error('Synthetic metadata read failure');
        return { meta: { id: sessionId, title: 'Recovered' } };
      }
    }
    const repo = new RetryRepo([]);
    const store = createStore();
    const unmount = store.sub(docMetaSubscriptionAtom, () => {});
    try {
      store.set(runtimeAtom, createRuntime(repo as unknown as LoroRepo));
      await vi.runAllTimersAsync();
      repo.emit({ kind: 'doc-metadata', docId, patch: { title: 'Recovered' }, by: 'live' });
      await vi.runAllTimersAsync();
      expect(store.get(sessionMetaCacheSettledAtomFamily(sessionId))).toBe(false);
      expect(store.get(sessionMetaCacheAtom)[docId]).toBeUndefined();
      expect(store.get(sessionMetaCacheSettledAtomFamily('unrelated-missing' as SessionId))).toBe(
        true
      );
      fail = false;
      repo.emit({ kind: 'doc-metadata', docId, patch: { title: 'Recovered' }, by: 'live' });
      await vi.runAllTimersAsync();
      expect(store.get(sessionMetaCacheSettledAtomFamily(sessionId))).toBe(true);
      expect(store.get(sessionMetaCacheAtom)[docId]?.title).toBe('Recovered');
    } finally {
      unmount();
      vi.useRealTimers();
    }
  });

  it('does not conclude absence while a live session is queued or its full metadata is pending', async () => {
    vi.useFakeTimers();
    const sessionId = 'arriving-session' as SessionId;
    const docId = getSessionRoomId(sessionId);
    let finishRead!: (value: { meta: Record<string, unknown> }) => void;
    class DelayedRepo extends CompatRepoDouble {
      override getDocMeta() {
        return new Promise<{ meta: Record<string, unknown> }>((resolve) => {
          finishRead = resolve;
        });
      }
    }
    const repo = new DelayedRepo([]);
    const store = createStore();
    const unmount = store.sub(docMetaSubscriptionAtom, () => {});
    try {
      store.set(runtimeAtom, createRuntime(repo as unknown as LoroRepo));
      await vi.runAllTimersAsync();
      expect(store.get(sessionMetaCacheSettledAtomFamily(sessionId))).toBe(true);
      repo.emit({ kind: 'doc-metadata', docId, patch: { title: 'Incoming' }, by: 'live' });
      expect(store.get(docMetaCacheReadyAtom)).toBe(true);
      expect(store.get(sessionMetaCacheSettledAtomFamily(sessionId))).toBe(false);
      expect(store.get(sessionMetaCacheSettledAtomFamily('unrelated-missing' as SessionId))).toBe(
        true
      );
      await vi.runAllTimersAsync();
      expect(store.get(sessionMetaCacheAtom)[docId]).toBeUndefined();
      expect(store.get(sessionMetaCacheSettledAtomFamily(sessionId))).toBe(false);
      finishRead({ meta: { id: sessionId, title: 'Incoming' } });
      await vi.runAllTimersAsync();
      expect(store.get(sessionMetaCacheSettledAtomFamily(sessionId))).toBe(true);
      expect(store.get(sessionMetaCacheAtom)[docId]?.title).toBe('Incoming');
      repo.emit({
        kind: 'doc-existence-changed',
        docId,
        from: 'active',
        to: 'deleted',
        by: 'live',
      });
      expect(store.get(sessionMetaCacheSettledAtomFamily(sessionId))).toBe(true);
      await vi.runAllTimersAsync();
      expect(store.get(sessionMetaCacheSettledAtomFamily(sessionId))).toBe(true);
      expect(store.get(sessionMetaCacheAtom)[docId]).toBeUndefined();
      repo.emit({
        kind: 'doc-existence-changed',
        docId,
        from: 'deleted',
        to: 'active',
        by: 'live',
      });
      await vi.runAllTimersAsync();
      expect(store.get(sessionMetaCacheSettledAtomFamily(sessionId))).toBe(false);
      store.set(runtimeAtom, createRuntime(new CompatRepoDouble([]) as unknown as LoroRepo));
      await vi.runAllTimersAsync();
      expect(store.get(sessionMetaCacheSettledAtomFamily(sessionId))).toBe(true);
      finishRead({ meta: { id: sessionId, title: 'Stale completion' } });
      await vi.runAllTimersAsync();
      expect(store.get(sessionMetaCacheSettledAtomFamily(sessionId))).toBe(true);
      expect(store.get(sessionMetaCacheAtom)[docId]).toBeUndefined();
    } finally {
      unmount();
      vi.useRealTimers();
    }
  });

  it('lets background startup share the current repo projection without rescanning', async () => {
    const sessionId = 'lent-session' as SessionId;
    const docId = getSessionRoomId(sessionId);
    let finishScan!: () => void;
    const scanGate = new Promise<void>((resolve) => {
      finishScan = resolve;
    });
    class GatedRepoDouble extends CompatRepoDouble {
      override async listDoc(): Promise<CompatRepoEntry[]> {
        await scanGate;
        return super.listDoc();
      }
    }
    const repo = new GatedRepoDouble([
      { docId, exists: true, meta: { id: sessionId, title: 'Before', createdAt: '2026-09-23' } },
    ]);
    const otherRepo = new CompatRepoDouble([]);
    const listDoc = vi.spyOn(repo, 'listDoc');
    const store = createStore();
    const unmount = store.sub(docMetaSubscriptionAtom, () => {});

    try {
      store.set(runtimeAtom, createRuntime(repo as unknown as LoroRepo));
      await flush();
      expect(readReadyDocMetaCache(store, repo as unknown as LoroRepo)).toBeNull();
      const readCache = (target: LoroRepo, signal?: AbortSignal) =>
        waitForDocMetaCache(store, target, signal);
      const startupRead = readSessionAndMachineMetas(repo as unknown as LoroRepo, readCache);
      const controller = new AbortController();
      const cancelled = readSessionAndMachineMetas(
        repo as unknown as LoroRepo,
        readCache,
        controller.signal
      );
      controller.abort();
      await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' });
      await expect(readCache(otherRepo as unknown as LoroRepo)).resolves.toBeNull();
      expect(listDoc).toHaveBeenCalledTimes(1);

      finishScan();
      const projection = await startupRead;
      expect(projection.sessions[docId]?.title).toBe('Before');
      expect(listDoc).toHaveBeenCalledTimes(1);
      repo.emit({ kind: 'doc-metadata', docId, patch: { title: 'Live' }, by: 'live' });
      await flush();

      expect(readReadyDocMetaCache(store, repo as unknown as LoroRepo)?.sessions[docId]).toEqual(
        expect.objectContaining({ title: 'Live' })
      );
      expect(readReadyDocMetaCache(store, otherRepo as unknown as LoroRepo)).toBeNull();
    } finally {
      unmount();
    }
  });

  it('observes archive updates that land while the bootstrap snapshot is being read', async () => {
    const sessionId = 'archived-during-bootstrap' as SessionId;
    const docId = getSessionRoomId(sessionId);
    const repo: ScanRacingRepoDouble = new ScanRacingRepoDouble(
      [
        {
          docId,
          exists: true,
          meta: {
            id: sessionId,
            title: 'Archived during bootstrap',
            createdAt: '2026-08-12T00:00:00.000Z',
            isArchived: false,
          },
        },
      ],
      () => {
        repo.emit({ kind: 'doc-metadata', docId, patch: { isArchived: true }, by: 'live' });
      }
    );

    const store = createStore();
    const unmount = store.sub(docMetaSubscriptionAtom, () => {});
    const runtime = createRuntime(repo as unknown as LoroRepo);

    try {
      store.set(runtimeAtom, runtime);
      await flush();

      expect(store.get(docMetaCacheReadyAtom)).toBe(true);
      expect(store.get(docMetaCacheScopeAtom)).toEqual({
        runtime,
        workspaceId: runtime.workspaceId,
        workspaceSlug: runtime.workspaceSlug,
        ready: true,
      });
      expect(store.get(sessionMetaCacheAtom)[docId]?.isArchived).toBe(true);
      expect(store.get(sessionListAtom).map((session) => session.id)).not.toContain(sessionId);
      expect(store.get(archivedSessionListAtom).map((session) => session.id)).toContain(sessionId);
    } finally {
      unmount();
    }
  });

  it('converges shared tab closure across offline replicas without losing lifecycle or concurrent title updates', async () => {
    const left = (await LoroRepo.create({})) as RepoWithSyncRunner;
    const right = (await LoroRepo.create({})) as RepoWithSyncRunner;
    const room = getSessionRoomId('shared-tab' as SessionId);
    const sync = async (from: LoroRepo, to: RepoWithSyncRunner) => {
      to.getMeta().importJson(from.getMeta().exportJson());
      await to.syncRunner.metaHydrationQueue;
    };
    try {
      const writer = createDirectWorkspaceWriter({ repo: left } as never);
      await left.upsertDocMeta(room, {
        id: 'shared-tab',
        title: 'Original',
        isArchived: false,
        latestUserMsgId: 'pending',
      });
      await sync(left, right);
      await writer.upsertDocMeta(room, { isTabClosed: true });
      await right.upsertDocMeta(room, { title: 'Renamed offline' });
      await sync(left, right);
      await sync(right, left);
      expect((await left.getDocMeta(room))?.meta).toMatchObject({
        isTabClosed: true,
        title: 'Renamed offline',
        isArchived: false,
        latestUserMsgId: 'pending',
      });
      expect((await right.getDocMeta(room))?.meta).toEqual((await left.getDocMeta(room))?.meta);
      // Concurrent explicit close/open writes settle through the existing CRDT,
      // without choosing a wall-clock winner in the UI.
      await left.upsertDocMeta(room, { isTabClosed: false });
      await right.upsertDocMeta(room, { isTabClosed: true });
      await sync(left, right);
      await sync(right, left);
      expect((await right.getDocMeta(room))?.meta).toEqual((await left.getDocMeta(room))?.meta);
      await writer.upsertDocMeta(room, { isTabClosed: false });
      await sync(left, right);
      expect((await right.getDocMeta(room))?.meta).toMatchObject({
        isTabClosed: false,
        isArchived: false,
        latestUserMsgId: 'pending',
      });
    } finally {
      await left.destroy();
      await right.destroy();
    }
  });

  it.each([
    getSessionRoomId('created' as SessionId),
    getMachineRoomId('local' as MachineId),
    getAgentConfigRoomId('assistant' as AgentConfigId),
  ])('keeps the workspace ready when publishing a watched local write to %s', async (roomId) => {
    const repo = await LoroRepo.create({});
    const store = createStore();
    const unmountCache = store.sub(docMetaCacheAtom, () => {});
    const unmountWatch = store.sub(docMetaSubscriptionAtom, () => {});
    store.set(runtimeAtom, createRuntime(repo));
    try {
      await waitForDocMetaCache(store, repo);
      const readinessChanges: boolean[] = [];
      const stop = store.sub(docMetaCacheReadyAtom, () =>
        readinessChanges.push(store.get(docMetaCacheReadyAtom))
      );
      try {
        const meta = { title: 'Initial' };
        await repo.upsertDocMeta(roomId, meta);
        // Session creation publishes locally before navigating, without waiting for watch batching.
        store.set(setDocMetaByRoomIdAtom, roomId, meta);
        await repo.upsertDocMeta(roomId, { title: 'Updated' });
        expect(store.get(docMetaCacheAtom)[roomId]).toMatchObject({ title: 'Updated' });
        expect(readinessChanges).not.toContain(false);
      } finally {
        stop();
      }
    } finally {
      unmountWatch();
      unmountCache();
      await repo.destroy();
    }
  });

  it('keeps archived and restored conversations in the right lists after a mixed-format sync', async () => {
    const repo = (await LoroRepo.create({})) as RepoWithSyncRunner;
    const remote = await LoroRepo.create({});
    const store = createStore();
    const unmount = store.sub(docMetaSubscriptionAtom, () => {});
    try {
      store.set(runtimeAtom, createRuntime(repo));
      await waitForDocMetaCache(store, repo);
      vi.useFakeTimers();

      // Span several projection batches so a delayed metadata patch can follow
      // the full read triggered by the session's existence event.
      const flock = remote.getMeta();
      const sync = async () => {
        repo.getMeta().importJson(flock.exportJson());
        await Promise.resolve();
        await repo.syncRunner.metaHydrationQueue;
        await vi.runAllTimersAsync();
      };
      const restored = 'mixed-0' as SessionId;
      for (let i = 0; i < 101; i++) {
        const id = `mixed-${i}` as SessionId;
        const room = getSessionRoomId(id);
        flock.put(['e', room], true);
        flock.put(['m', room], { id, isArchived: id === restored, status: { type: 'idle' } });
        flock.put(['m', room, 'isArchived'], id !== restored);
      }
      await sync();

      const activeIds = () => store.get(sessionListAtom).map((session) => session.id);
      expect(activeIds()).toEqual([restored]);
      expect(store.get(archivedSessionListAtom)).toHaveLength(100);

      // A later restore must still move the session back to the active list.
      const archived = 'mixed-1' as SessionId;
      flock.put(['m', getSessionRoomId(archived), 'isArchived'], false);
      await sync();
      expect(activeIds().sort()).toEqual([restored, archived]);

      await repo.upsertDocMeta(getSessionRoomId(archived), { isArchived: true });
      await vi.runAllTimersAsync();
      expect(activeIds()).toEqual([restored]);
    } finally {
      vi.useRealTimers();
      unmount();
      await Promise.all([repo.destroy(), remote.destroy()]);
    }
  });

  it('immediately projects same-repo archive and restore writes into session lists', async () => {
    const repo = await LoroRepo.create({});
    const sessionId = 'local-archive-session' as SessionId;
    const docId = getSessionRoomId(sessionId);

    await repo.upsertDocMeta(docId, {
      id: sessionId,
      title: 'Local archive session',
      createdAt: '2026-07-21T00:00:00.000Z',
      isArchived: false,
    });

    const store = createStore();
    const unmount = store.sub(docMetaSubscriptionAtom, () => {});

    try {
      store.set(runtimeAtom, createRuntime(repo));
      await flush();

      expect(store.get(sessionListAtom).map((session) => session.id)).toContain(sessionId);
      expect(store.get(archivedSessionListAtom).map((session) => session.id)).not.toContain(
        sessionId
      );

      await repo.upsertDocMeta(docId, { isArchived: true });

      expect(store.get(sessionMetaCacheAtom)[docId]?.isArchived).toBe(true);
      expect(store.get(sessionListAtom).map((session) => session.id)).not.toContain(sessionId);
      expect(store.get(archivedSessionListAtom).map((session) => session.id)).toContain(sessionId);

      await repo.upsertDocMeta(docId, { isArchived: false });

      expect(store.get(sessionMetaCacheAtom)[docId]?.isArchived).toBe(false);
      expect(store.get(sessionListAtom).map((session) => session.id)).toContain(sessionId);
      expect(store.get(archivedSessionListAtom).map((session) => session.id)).not.toContain(
        sessionId
      );
    } finally {
      unmount();
      await repo.destroy();
    }
  });

  it('bootstraps and updates machine metadata from real loro-repo watch events', async () => {
    const repo = (await LoroRepo.create({})) as RepoWithSyncRunner;
    const remote = await LoroRepo.create({});
    const machineId = 'machine-1' as MachineId;
    const docId = getMachineRoomId(machineId);

    // Electron local-first mode imports renderer metadata directly into the
    // CLI repo's meta Flock while no cloud transport is registered. The repo
    // must hydrate its metadata cache and emit watch events in that state.
    await importRemoteMeta(repo, remote, () => {
      remote.getMeta().put(['e', docId], true);
      remote.getMeta().put(['m', docId], { id: machineId, name: 'dev-box', lastSeen: 1 });
    });

    const store = createStore();
    const unmount = store.sub(docMetaSubscriptionAtom, () => {});

    try {
      store.set(runtimeAtom, createRuntime(repo));
      await flush();

      expect(store.get(docMetaCacheReadyAtom)).toBe(true);
      expect(store.get(machineMetaCacheAtom)).toEqual({
        [docId]: { id: machineId, name: 'dev-box', lastSeen: 1 },
      });

      for (let lastSeen = 2; lastSeen <= 200; lastSeen += 1) {
        remote.getMeta().put(['m', docId, 'lastSeen'], lastSeen);
        repo.getMeta().importJson(remote.getMeta().exportJson());
      }
      await flushMetaHydration(repo);

      expect(store.get(machineMetaCacheAtom)[docId]).toEqual({
        id: machineId,
        name: 'dev-box',
        lastSeen: 200,
      });
    } finally {
      unmount();
      await Promise.all([remote.destroy(), repo.destroy()]);
    }
  });

  it('clears deleted docs and restores full metadata after deleted-to-active transitions', async () => {
    const repo = (await LoroRepo.create({})) as RepoWithSyncRunner;
    const remote = await LoroRepo.create({});
    const machineId = 'machine-2' as MachineId;
    const docId = getMachineRoomId(machineId);

    await importRemoteMeta(repo, remote, () => {
      remote.getMeta().put(['e', docId], true);
      remote.getMeta().put(['m', docId], { id: machineId, name: 'ci-box', lastSeen: 10 });
    });

    const store = createStore();
    const unmount = store.sub(docMetaSubscriptionAtom, () => {});

    try {
      store.set(runtimeAtom, createRuntime(repo));
      await flush();

      expect(store.get(machineMetaCacheAtom)[docId]).toEqual({
        id: machineId,
        name: 'ci-box',
        lastSeen: 10,
      });

      await importRemoteMeta(repo, remote, () => {
        remote.getMeta().put(['e', docId], false);
      });
      expect(store.get(machineMetaCacheAtom)[docId]).toBeUndefined();

      await importRemoteMeta(repo, remote, () => {
        remote.getMeta().put(['e', docId], true);
        remote.getMeta().put(['m', docId, 'lastSeen'], 11);
      });
      expect(store.get(machineMetaCacheAtom)[docId]).toEqual({
        id: machineId,
        name: 'ci-box',
        lastSeen: 11,
      });
    } finally {
      unmount();
      await Promise.all([remote.destroy(), repo.destroy()]);
    }
  });

  it('honors exists/e compatibility flags during bootstrap and existence refreshes', async () => {
    const machineId = 'machine-compat' as MachineId;
    const docId = getMachineRoomId(machineId);
    const repo = new CompatRepoDouble(
      [
        {
          docId,
          exists: false,
          meta: { id: machineId, name: 'ghost-box', lastSeen: 1 },
        },
      ],
      new Map([
        [
          docId,
          {
            exists: false,
            meta: { id: machineId, name: 'ghost-box', lastSeen: 1 },
          },
        ],
      ])
    );

    const store = createStore();
    const unmount = store.sub(docMetaSubscriptionAtom, () => {});

    try {
      store.set(runtimeAtom, createRuntime(repo as unknown as LoroRepo));
      await flush();

      expect(store.get(docMetaCacheReadyAtom)).toBe(true);
      expect(store.get(machineMetaCacheAtom)[docId]).toBeUndefined();

      repo.emit({
        kind: 'doc-existence-changed',
        docId,
        from: 'deleted',
        to: 'active',
        by: 'live',
      });
      await flush();

      expect(store.get(machineMetaCacheAtom)[docId]).toBeUndefined();
    } finally {
      unmount();
    }
  });
});

describe('session metadata identity projection', () => {
  it('withholds an existing cached target during queued remote projection and deletion', async () => {
    vi.useFakeTimers();
    const sessionId = 'projection-session' as SessionId;
    const docId = getSessionRoomId(sessionId);
    const repo = new CompatRepoDouble([
      { docId, exists: true, meta: { id: sessionId, machineId: 'old-machine' } },
    ]);
    const store = createStore();
    const identity = sessionMetaIdentityAtomFamily(sessionId);
    const unmount = store.sub(docMetaSubscriptionAtom, () => {});
    try {
      store.set(runtimeAtom, createRuntime(repo as unknown as LoroRepo));
      await vi.runAllTimersAsync();
      expect(store.get(identity)?.machineId).toBe('old-machine');
      repo.emit({ kind: 'doc-metadata', docId, patch: { machineId: 'new-machine' }, by: 'live' });
      // The older settled helper regards an existing row as settled; identity must not.
      expect(store.get(sessionMetaCacheSettledAtomFamily(sessionId))).toBe(true);
      expect(store.get(identity)).toBeNull();
      await vi.runAllTimersAsync();
      expect(store.get(identity)?.machineId).toBe('new-machine');
      repo.emit({
        kind: 'doc-existence-changed',
        docId,
        from: 'active',
        to: 'deleted',
        by: 'live',
      });
      expect(store.get(identity)).toBeNull();
      await vi.runAllTimersAsync();
      expect(store.get(identity)).toBeNull();
    } finally {
      unmount();
      vi.useRealTimers();
    }
  });

  it('rejects foreign runtime scope, absent metadata and pending-only targets', async () => {
    vi.useFakeTimers();
    const sessionId = 'scope-session' as SessionId;
    const docId = getSessionRoomId(sessionId);
    const repo = new CompatRepoDouble([
      { docId, exists: true, meta: { id: sessionId, machineId: 'machine' } },
    ]);
    const store = createStore();
    const runtime = createRuntime(repo as unknown as LoroRepo);
    const identity = sessionMetaIdentityAtomFamily(sessionId);
    const unmount = store.sub(docMetaSubscriptionAtom, () => {});
    try {
      store.set(runtimeAtom, runtime);
      await vi.runAllTimersAsync();
      expect(store.get(identity)?.sessionId).toBe(sessionId);
      const scope = store.get(docMetaCacheScopeAtom)!;
      store.set(docMetaCacheScopeAtom, {
        ...scope,
        runtime: createRuntime(repo as unknown as LoroRepo),
      });
      expect(store.get(identity)).toBeNull();
      store.set(docMetaCacheScopeAtom, { ...scope, workspaceId: 'foreign-workspace' });
      expect(store.get(identity)).toBeNull();
      store.set(docMetaCacheScopeAtom, { ...scope, ready: false });
      expect(store.get(identity)).toBeNull();
      store.set(docMetaCacheScopeAtom, scope);
      store.set(pendingSendSessionMetasAtom, store.get(sessionMetaCacheAtom));
      store.set(sessionMetaCacheAtom, {});
      expect(store.get(identity)).toBeNull();
    } finally {
      unmount();
      vi.useRealTimers();
    }
  });

  it('auto-retries transient initial scan failures and supports manual rescan after exhaustion', async () => {
    vi.useFakeTimers();
    const sessionId = 'retry-session' as SessionId;
    const docId = getSessionRoomId(sessionId);
    let failuresRemaining = 1;
    let attempts = 0;
    class FlakyScanRepoDouble extends CompatRepoDouble {
      override async listDoc(): Promise<CompatRepoEntry[]> {
        attempts += 1;
        if (failuresRemaining > 0) {
          failuresRemaining -= 1;
          throw new Error('transient idb glitch');
        }
        return super.listDoc();
      }
    }
    const repo = new FlakyScanRepoDouble([
      { docId, exists: true, meta: { id: sessionId, title: 'Recovered' } },
    ]);
    const store = createStore();
    const unmount = store.sub(docMetaSubscriptionAtom, () => {});
    try {
      store.set(runtimeAtom, createRuntime(repo as unknown as LoroRepo));
      await vi.advanceTimersByTimeAsync(0);
      expect(attempts).toBe(1);
      expect(store.get(docMetaCacheScopeAtom)?.scanFailure).toBeUndefined();

      await vi.advanceTimersByTimeAsync(DOC_META_SCAN_RETRY_DELAYS_MS[0]);
      expect(attempts).toBe(2);
      expect(store.get(docMetaCacheReadyAtom)).toBe(true);
      expect(store.get(sessionMetaCacheAtom)[docId]?.title).toBe('Recovered');

      // Exhaust all automatic retries, then recover via explicit manual rescan trigger.
      failuresRemaining = DOC_META_SCAN_RETRY_DELAYS_MS.length + 1;
      attempts = 0;
      store.set(triggerDocMetaRescanAtom);
      await vi.advanceTimersByTimeAsync(0);
      for (const delay of DOC_META_SCAN_RETRY_DELAYS_MS) {
        await vi.advanceTimersByTimeAsync(delay);
      }
      expect(attempts).toBe(DOC_META_SCAN_RETRY_DELAYS_MS.length + 1);
      expect(store.get(docMetaCacheScopeAtom)?.scanFailure).toEqual({ errorType: 'Error' });

      failuresRemaining = 0;
      store.set(triggerDocMetaRescanAtom);
      await vi.advanceTimersByTimeAsync(0);
      expect(store.get(docMetaCacheReadyAtom)).toBe(true);
      expect(store.get(docMetaCacheScopeAtom)?.scanFailure).toBeUndefined();
    } finally {
      unmount();
      vi.useRealTimers();
    }
  });

  it('reuses a single IDB connection in createWorkspaceIncompleteRecoveryStore until versionchange', async () => {
    let openCalls = 0;
    let closeCalls = 0;
    const records = new Map<string, unknown>();
    let currentDb: {
      objectStoreNames: { contains: (name: string) => boolean };
      createObjectStore: () => void;
      onversionchange: (() => void) | null;
      onclose: (() => void) | null;
      close: () => void;
      transaction: (_name: string, _mode: IDBTransactionMode) => unknown;
    } | null = null;
    const fakeIdb = {
      open: () => {
        openCalls += 1;
        const req: {
          result?: typeof currentDb;
          onsuccess?: () => void;
          onupgradeneeded?: () => void;
          onerror?: () => void;
          onblocked?: () => void;
        } = {};
        const db = {
          objectStoreNames: { contains: () => true },
          createObjectStore: () => {},
          onversionchange: null as (() => void) | null,
          onclose: null as (() => void) | null,
          close: () => {
            closeCalls += 1;
          },
          transaction: () => {
            const tx: {
              oncomplete?: () => void;
              onabort?: () => void;
              onerror?: () => void;
              abort: () => void;
              objectStore: () => {
                get: (key: string) => { result: unknown };
                put: (value: unknown, key: string) => { result: undefined };
                delete: (key: string) => { result: undefined };
              };
            } = {
              abort: () => {},
              objectStore: () => ({
                get: (key: string) => {
                  const result = { result: records.get(key) };
                  queueMicrotask(() => tx.oncomplete?.());
                  return result;
                },
                put: (value: unknown, key: string) => {
                  records.set(key, value);
                  queueMicrotask(() => tx.oncomplete?.());
                  return { result: undefined };
                },
                delete: (key: string) => {
                  records.delete(key);
                  queueMicrotask(() => tx.oncomplete?.());
                  return { result: undefined };
                },
              }),
            };
            return tx;
          },
        };
        currentDb = db;
        req.result = db;
        queueMicrotask(() => req.onsuccess?.());
        return req;
      },
    };
    vi.stubGlobal('indexedDB', fakeIdb);
    try {
      const recovery = createWorkspaceIncompleteRecoveryStore('repo-reuse');
      await recovery.save('k1', { epoch: 1 });
      await recovery.load('k1');
      await recovery.delete('k1');
      expect(openCalls).toBe(1);
      expect(closeCalls).toBe(0);

      // A versionchange event closes and clears the cached handle so the next op reopens cleanly.
      currentDb!.onversionchange?.();
      expect(closeCalls).toBe(1);
      await recovery.load('k1');
      expect(openCalls).toBe(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('hydrates both active and archived sessions into bucketed cache while isolating per-session live patches', async () => {
    const repo = await LoroRepo.create({});
    const activeId = 'active-root' as SessionId;
    const archivedA = 'archived-a' as SessionId;
    const archivedB = 'archived-b' as SessionId;
    await repo.upsertDocMeta(getSessionRoomId(activeId), {
      id: activeId,
      title: 'Active Root',
      userId: 'user-1',
      isArchived: false,
    });
    await repo.upsertDocMeta(getSessionRoomId(archivedA), {
      id: archivedA,
      title: 'Archived A',
      userId: 'user-1',
      isArchived: true,
    });
    await repo.upsertDocMeta(getSessionRoomId(archivedB), {
      id: archivedB,
      title: 'Archived B',
      userId: 'user-2',
      isArchived: true,
    });

    const store = createStore();
    const unmount = store.sub(docMetaSubscriptionAtom, () => {});
    try {
      store.set(runtimeAtom, createRuntime(repo));
      await vi.waitFor(() => {
        expect(store.get(docMetaCacheReadyAtom)).toBe(true);
      });

      expect(store.get(sessionListAtom).map((s) => s.id)).toEqual([activeId]);
      expect(store.get(archivedSessionListAtom).map((s) => s.id)).toEqual([archivedA, archivedB]);
      expect(store.get(sessionMetaCountAtom)).toBe(3);

      let archivedANotifications = 0;
      const unsubA = store.sub(sessionMetaAtomFamily(getSessionRoomId(archivedA)), () => {
        archivedANotifications += 1;
      });
      await repo.upsertDocMeta(getSessionRoomId(activeId), { title: 'Active Renamed' });
      await flush();
      expect(archivedANotifications).toBe(0);
      unsubA();

      await repo.upsertDocMeta(getSessionRoomId(archivedB), { isArchived: false });
      await flush();
      expect(store.get(sessionListAtom).map((s) => s.id)).toEqual([activeId, archivedB]);
      expect(store.get(archivedSessionListAtom).map((s) => s.id)).toEqual([archivedA]);
      expect(store.get(sessionMetaCountAtom)).toBe(3);

      await repo.deleteDoc(getSessionRoomId(archivedA));
      await flush();
      expect(store.get(archivedSessionListAtom)).toEqual([]);
      expect(store.get(sessionMetaCountAtom)).toBe(2);
    } finally {
      unmount();
      await repo.destroy();
    }
  });

  it('coalesces local doc-metadata bursts inside withBatchedLocalDocMetaEvents into one list update', async () => {
    const repo = await LoroRepo.create({});
    const ids = Array.from({ length: 25 }, (_, i) => `batch-session-${i}` as SessionId);
    for (const id of ids) {
      await repo.upsertDocMeta(getSessionRoomId(id), {
        id,
        title: `Session ${id}`,
        createdAt: '2026-07-21T00:00:00.000Z',
        isArchived: false,
      });
    }

    const store = createStore();
    const unmount = store.sub(docMetaSubscriptionAtom, () => {});
    try {
      store.set(runtimeAtom, createRuntime(repo));
      await vi.waitFor(() => {
        expect(store.get(docMetaCacheReadyAtom)).toBe(true);
      });
      expect(store.get(sessionListAtom)).toHaveLength(ids.length);

      let listNotifications = 0;
      const unsubList = store.sub(sessionListAtom, () => {
        listNotifications += 1;
      });
      try {
        await withBatchedLocalDocMetaEvents(repo, async () => {
          for (const id of ids) {
            await repo.upsertDocMeta(getSessionRoomId(id), { isArchived: true });
            // Simulate an async boundary between writes (as in external/native IPC commits).
            await Promise.resolve();
          }
          expect(listNotifications).toBe(0);
        });
        expect(listNotifications).toBe(1);
        expect(store.get(sessionListAtom)).toEqual([]);
        expect(store.get(archivedSessionListAtom)).toHaveLength(ids.length);
      } finally {
        unsubList();
      }
    } finally {
      unmount();
      await repo.destroy();
    }
  });

  it('preserves a newer remote restore that arrives while an older local archive is buffered in a batch', async () => {
    const repo = (await LoroRepo.create({})) as RepoWithSyncRunner;
    const remote = await LoroRepo.create({});
    const sessionId = 'race-restore-session' as SessionId;
    const docId = getSessionRoomId(sessionId);

    await repo.upsertDocMeta(docId, {
      id: sessionId,
      title: 'Race Session',
      createdAt: '2026-07-21T00:00:00.000Z',
      isArchived: false,
    });
    remote.getMeta().importJson(repo.getMeta().exportJson());

    const store = createStore();
    const unmount = store.sub(docMetaSubscriptionAtom, () => {});
    try {
      store.set(runtimeAtom, createRuntime(repo));
      await vi.waitFor(() => {
        expect(store.get(docMetaCacheReadyAtom)).toBe(true);
      });
      expect(store.get(sessionListAtom).map((s) => s.id)).toContain(sessionId);

      await withBatchedLocalDocMetaEvents(repo, async () => {
        await repo.upsertDocMeta(docId, { isArchived: true });
        // Simulate a newer remote restore arriving while the batch is still open,
        // and let any scheduled remote flush timer tick before the batch exits.
        await importRemoteMeta(repo, remote, () => {
          remote.getMeta().importJson(repo.getMeta().exportJson());
          remote.getMeta().put(['m', docId, 'isArchived'], false);
        });
        await flushMetaHydration(repo);
        await flush();
      });

      expect((await repo.getDocMeta(docId))?.meta.isArchived).toBe(false);
      expect(store.get(sessionMetaCacheAtom)[docId]?.isArchived).toBe(false);
      expect(store.get(sessionListAtom).map((s) => s.id)).toContain(sessionId);
      expect(store.get(archivedSessionListAtom).map((s) => s.id)).not.toContain(sessionId);
    } finally {
      unmount();
      await remote.destroy();
      await repo.destroy();
    }
  });

  it('skips bulk session scan in lean canonical mode and hydrates a single session on demand', async () => {
    const machineId = 'm-lean-1' as MachineId;
    const agentConfigId = 'a-lean-1' as AgentConfigId;
    const sessionId = 's-lean-1' as SessionId;
    const machineDocId = getMachineRoomId(machineId);
    const agentDocId = getAgentConfigRoomId(agentConfigId);
    const sessionDocId = getSessionRoomId(sessionId);

    const listDocCalls: Array<{ prefix?: string } | undefined> = [];
    const repoDouble = {
      listDoc: async (opts?: { prefix?: string }) => {
        listDocCalls.push(opts);
        if (opts?.prefix === 'machine-') {
          return [{ docId: machineDocId, meta: { id: machineId, name: 'Local Mac' } }];
        }
        if (opts?.prefix === 'agent-') {
          return [{ docId: agentDocId, meta: { id: agentConfigId, name: 'Claude' } }];
        }
        return [
          { docId: machineDocId, meta: { id: machineId, name: 'Local Mac' } },
          { docId: agentDocId, meta: { id: agentConfigId, name: 'Claude' } },
          { docId: sessionDocId, meta: { id: sessionId, title: 'Should not bulk load' } },
        ];
      },
      getDocMeta: async () => undefined,
      watch: () => ({ unsubscribe: () => {} }),
    } as unknown as LoroRepo;

    const readSessionMeta = vi.fn(async (id: string) => ({
      id,
      title: 'On-demand session',
      machineId,
      updatedAt: 2_000,
      createdAt: 1_000,
      status: 'idle',
      archived: false,
      isPinned: false,
      unread: false,
      readOnly: false,
    }));

    setCanonicalWorkspaceTransportProvider({
      createHistoryTransport: () => null,
      createNavigationTransport: () => ({
        watchGroups: async () => ({ close: () => {} }),
        watchRoots: async () => ({ close: () => {} }),
        watchChildren: async () => ({ close: () => {} }),
        readMoreGroups: async () => ({
          layoutRevision: 0,
          items: [],
          after: null,
          hasAfter: false,
          consistency: 'live',
        }),
        readMoreRoots: async () => ({
          layoutRevision: 0,
          items: [],
          after: null,
          hasAfter: false,
          consistency: 'live',
        }),
        readMoreChildren: async () => ({
          layoutRevision: 0,
          items: [],
          after: null,
          hasAfter: false,
          consistency: 'live',
        }),
        locate: async () => null,
        moveSession: async () => {},
        moveSection: async () => {},
      }),
      createWorkspaceDataTransport: () => ({
        readRuntimeState: async () => null,
        watchWorkspaceCatalog: async () => ({ close: () => {} }),
        watchMachineFlock: async () => ({ close: () => {} }),
        watchSchedules: async () => ({ close: () => {} }),
        watchBots: async () => ({ close: () => {} }),
        watchInteractions: async () => ({ close: () => {} }),
        readSessionMeta,
      }),
    });

    const store = createStore();
    const runtime = createRuntime(repoDouble);
    const unmount = store.sub(docMetaSubscriptionAtom, () => {});
    try {
      store.set(runtimeAtom, runtime);
      await vi.waitFor(() => {
        expect(store.get(docMetaCacheReadyAtom)).toBe(true);
      });
      expect(listDocCalls.map((c) => c?.prefix)).toEqual(['machine-', 'agent-']);
      expect(store.get(machineMetaCacheAtom)[machineDocId]?.name).toBe('Local Mac');
      expect(store.get(sessionMetaCacheAtom)).toEqual({});

      const hydrated = await ensureSessionMetaLoaded(store, runtime, sessionId);
      expect(readSessionMeta).toHaveBeenCalledWith(sessionId, undefined);
      expect(hydrated?.title).toBe('On-demand session');
      expect(store.get(sessionMetaCacheAtom)[sessionDocId]?.title).toBe('On-demand session');
    } finally {
      unmount();
      setCanonicalWorkspaceTransportProvider(null);
    }
  });
});
