import { createStore } from 'jotai';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LoroRepo } from 'loro-repo';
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
  docMetaCacheReadyAtom,
  docMetaLeanHydratedAtomFamily,
  docMetaSubscriptionAtom,
  ensureSessionMetaLoaded,
  machineMetaCacheAtom,
  sessionMetaCacheAtom,
} from '../src/atoms/doc-meta';
import {
  setCanonicalWorkspaceTransportProvider,
  type CanonicalSessionMetaRow,
} from '../src/providers/canonical-app-server-registry';
import { runtimeAtom, type WorkspaceRuntime } from '../src/atoms/runtime';

function makeRuntime(repo: LoroRepo): WorkspaceRuntime {
  return {
    workspaceId: 'ws-ensure-loaded',
    workspaceSlug: 'ws-ensure-loaded',
    accountId: 'acc-1',
    repo,
  } as unknown as WorkspaceRuntime;
}

function makeRepo(overrides?: Partial<LoroRepo>): LoroRepo {
  return {
    listDoc: async () => [],
    getDocMeta: async () => undefined,
    watch: () => ({ unsubscribe: () => {} }),
    ...overrides,
  } as unknown as LoroRepo;
}

function installCanonicalTransports(
  readSessionMeta: (
    sessionId: string,
    signal?: AbortSignal
  ) => Promise<CanonicalSessionMetaRow | null>
) {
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
}

function makeRow(sessionId: string, machineId: string, title: string): CanonicalSessionMetaRow {
  return {
    id: sessionId,
    title,
    machineId,
    updatedAt: 2_000,
    createdAt: 1_000,
    status: 'idle',
    archived: false,
    isPinned: false,
    unread: false,
    readOnly: false,
  };
}

describe('ensureSessionMetaLoaded and full doc-meta bootstrap', () => {
  afterEach(() => {
    setCanonicalWorkspaceTransportProvider(null);
  });

  it('isolates per-caller abort without cancelling the shared in-flight hydration', async () => {
    const sessionId = 's-concurrent-1' as SessionId;
    const roomId = getSessionRoomId(sessionId);
    const machineId = 'm-1' as MachineId;

    let resolveRemote!: (row: CanonicalSessionMetaRow | null) => void;
    const remotePromise = new Promise<CanonicalSessionMetaRow | null>((resolve) => {
      resolveRemote = resolve;
    });
    const receivedSignals: Array<AbortSignal | undefined> = [];
    const readSessionMeta = vi.fn((_id: string, signal?: AbortSignal) => {
      receivedSignals.push(signal);
      return remotePromise;
    });
    installCanonicalTransports(readSessionMeta);

    const store = createStore();
    const runtime = makeRuntime(makeRepo());
    const controllerA = new AbortController();
    const controllerB = new AbortController();

    const callerA = ensureSessionMetaLoaded(store, runtime, sessionId, controllerA.signal);
    const callerB = ensureSessionMetaLoaded(store, runtime, sessionId, controllerB.signal);

    await vi.waitFor(() => {
      expect(readSessionMeta).toHaveBeenCalledTimes(1);
    });
    expect(receivedSignals).toEqual([undefined]);

    controllerA.abort();
    await expect(callerA).rejects.toMatchObject({ name: 'AbortError' });

    resolveRemote(makeRow(sessionId, machineId, 'Shared hydration title'));
    const resultB = await callerB;
    expect(resultB?.title).toBe('Shared hydration title');
    expect(store.get(sessionMetaCacheAtom)[roomId]?.title).toBe('Shared hydration title');
    expect(store.get(docMetaLeanHydratedAtomFamily(roomId))).toBe(true);
  });

  it('keeps docMetaLeanHydratedAtomFamily false on transient fetch failure and allows retry', async () => {
    const sessionId = 's-retry-1' as SessionId;
    const roomId = getSessionRoomId(sessionId);
    const machineId = 'm-2' as MachineId;

    const readSessionMeta = vi
      .fn<(id: string, signal?: AbortSignal) => Promise<CanonicalSessionMetaRow | null>>()
      .mockRejectedValueOnce(new Error('transient network error'))
      .mockResolvedValueOnce(makeRow(sessionId, machineId, 'Recovered session'));
    installCanonicalTransports(readSessionMeta);

    const store = createStore();
    const runtime = makeRuntime(makeRepo());

    await expect(ensureSessionMetaLoaded(store, runtime, sessionId)).rejects.toThrow(
      'transient network error'
    );
    expect(store.get(docMetaLeanHydratedAtomFamily(roomId))).toBe(false);
    expect(store.get(sessionMetaCacheAtom)[roomId]).toBeUndefined();

    const recovered = await ensureSessionMetaLoaded(store, runtime, sessionId);
    expect(readSessionMeta).toHaveBeenCalledTimes(2);
    expect(recovered?.title).toBe('Recovered session');
    expect(store.get(sessionMetaCacheAtom)[roomId]?.title).toBe('Recovered session');
    expect(store.get(docMetaLeanHydratedAtomFamily(roomId))).toBe(true);
  });

  it('populates sessionMetaCacheAtom during bootstrap even with canonical navigation and data transports registered', async () => {
    const machineId = 'm-full-1' as MachineId;
    const agentConfigId = 'a-full-1' as AgentConfigId;
    const sessionId = 's-full-1' as SessionId;
    const machineDocId = getMachineRoomId(machineId);
    const agentDocId = getAgentConfigRoomId(agentConfigId);
    const sessionDocId = getSessionRoomId(sessionId);

    const listDoc = vi.fn(async () => [
      { docId: machineDocId, meta: { id: machineId, name: 'Studio Mac' } },
      { docId: agentDocId, meta: { id: agentConfigId, name: 'Codex' } },
      { docId: sessionDocId, meta: { id: sessionId, title: 'Complete session metadata' } },
    ]);
    installCanonicalTransports(vi.fn(async () => null));

    const store = createStore();
    const runtime = makeRuntime(makeRepo({ listDoc }));
    const unmount = store.sub(docMetaSubscriptionAtom, () => {});
    try {
      store.set(runtimeAtom, runtime);
      await vi.waitFor(() => {
        expect(store.get(docMetaCacheReadyAtom)).toBe(true);
      });
      expect(listDoc).toHaveBeenCalledTimes(1);
      expect(listDoc).toHaveBeenCalledWith();
      expect(store.get(machineMetaCacheAtom)[machineDocId]?.name).toBe('Studio Mac');
      expect(store.get(sessionMetaCacheAtom)[sessionDocId]?.title).toBe(
        'Complete session metadata'
      );
    } finally {
      unmount();
    }
  });
});
