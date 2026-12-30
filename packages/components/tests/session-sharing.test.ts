// @vitest-environment jsdom

import {
  acquireSessionAccessStore,
  createSessionAccessStore,
} from '../src/lib/session-access-store';
import type { SessionAccessPort, SessionAccessView } from '@lody/platform';
import { describe, expect, it } from 'vitest';
import type { LocalProjectId, MachineId } from '@lody/shared';
import {
  getSessionSharingProjectKey,
  resolveSessionSharingState,
} from '../src/lib/session-sharing';
import type { MachineVisibilityAccess } from '../src/lib/visible-machine-index';
import type { LocalProjectVisibilityAccess } from '../src/lib/visible-local-project-index';

const machineId = 'machine-1' as MachineId;
const localProjectId = 'project-1' as LocalProjectId;

function machineAccess(sharedWithTeam: boolean): Map<MachineId, MachineVisibilityAccess> {
  return new Map([
    [
      machineId,
      {
        machineId,
        ownerUserId: 'user-1',
        sharedWithTeam,
        updatedAt: 1,
      },
    ],
  ]);
}

function projectAccess(sharedWithTeam: boolean): Map<string, LocalProjectVisibilityAccess> {
  return new Map([
    [
      getSessionSharingProjectKey(machineId, localProjectId),
      {
        machineId,
        localProjectId,
        ownerUserId: 'user-1',
        sharedWithTeam,
        updatedAt: 1,
      },
    ],
  ]);
}

const baseArgs = {
  currentUserId: 'user-1',
  machineName: 'Studio Mac',
  projectName: 'lody',
  isLoading: false,
};

describe('session sharing', () => {
  it('treats a non-project conversation as shared when its machine is shared', () => {
    expect(
      resolveSessionSharingState({
        ...baseArgs,
        session: { machineId },
        machineAccessByMachineId: machineAccess(true),
        localProjectAccessByKey: new Map(),
      })
    ).toMatchObject({ visibility: 'team', canManage: true, machineId });
  });

  it('explains that a private machine keeps a conversation private', () => {
    expect(
      resolveSessionSharingState({
        ...baseArgs,
        session: { machineId },
        machineAccessByMachineId: machineAccess(false),
        localProjectAccessByKey: new Map(),
      })
    ).toMatchObject({ visibility: 'private', privateReason: 'machine' });
  });

  it('requires both machine and project sharing for local-project conversations', () => {
    const session = {
      machineId,
      project: { kind: 'local', localProjectId },
    };

    expect(
      resolveSessionSharingState({
        ...baseArgs,
        session,
        machineAccessByMachineId: machineAccess(false),
        localProjectAccessByKey: projectAccess(false),
      })
    ).toMatchObject({ visibility: 'private', privateReason: 'machine-and-project' });
    expect(
      resolveSessionSharingState({
        ...baseArgs,
        session,
        machineAccessByMachineId: machineAccess(false),
        localProjectAccessByKey: projectAccess(true),
      })
    ).toMatchObject({ visibility: 'private', privateReason: 'machine' });
    expect(
      resolveSessionSharingState({
        ...baseArgs,
        session,
        machineAccessByMachineId: machineAccess(true),
        localProjectAccessByKey: projectAccess(false),
      })
    ).toMatchObject({ visibility: 'private', privateReason: 'project' });
    expect(
      resolveSessionSharingState({
        ...baseArgs,
        session,
        machineAccessByMachineId: machineAccess(true),
        localProjectAccessByKey: projectAccess(true),
      })
    ).toMatchObject({ visibility: 'team' });
  });

  it('keeps visibility unknown while authoritative access rows are loading', () => {
    expect(
      resolveSessionSharingState({
        ...baseArgs,
        isLoading: true,
        session: { machineId },
        machineAccessByMachineId: new Map(),
        localProjectAccessByKey: new Map(),
      })
    ).toMatchObject({ visibility: 'unknown', canManage: false });
  });

  it('does not treat the owner fallback as unregistered until access loading settles', () => {
    const fallbackAccess = machineAccess(false);
    fallbackAccess.set(machineId, {
      ...fallbackAccess.get(machineId)!,
      updatedAt: 0,
    });

    expect(
      resolveSessionSharingState({
        ...baseArgs,
        isLoading: true,
        session: { machineId },
        machineAccessByMachineId: fallbackAccess,
        localProjectAccessByKey: new Map(),
      })
    ).toMatchObject({ visibility: 'unknown', canManage: true });
  });

  it('does not offer sharing controls to a non-owner', () => {
    expect(
      resolveSessionSharingState({
        ...baseArgs,
        currentUserId: 'user-2',
        session: { machineId },
        machineAccessByMachineId: machineAccess(false),
        localProjectAccessByKey: new Map(),
      })
    ).toMatchObject({ visibility: 'private', canManage: false });
  });

  it('recognizes the owner-only fallback as an unregistered machine', () => {
    const fallbackAccess = machineAccess(false);
    fallbackAccess.set(machineId, {
      ...fallbackAccess.get(machineId)!,
      updatedAt: 0,
    });

    expect(
      resolveSessionSharingState({
        ...baseArgs,
        session: { machineId },
        machineAccessByMachineId: fallbackAccess,
        localProjectAccessByKey: new Map(),
      })
    ).toMatchObject({
      visibility: 'private',
      privateReason: 'machine-not-registered',
      canManage: true,
    });
  });

  it('reports shared Cloud Machine local-project sessions as team-visible without per-project rows', () => {
    const cloudAccess = new Map([
      [
        machineId,
        {
          machineId,
          ownerUserId: 'svc_ws_workspace-1',
          sharedWithTeam: true,
          updatedAt: 100,
        },
      ],
    ]);

    expect(
      resolveSessionSharingState({
        ...baseArgs,
        currentUserId: 'user-1',
        session: { machineId, project: { kind: 'local', localProjectId } },
        machineAccessByMachineId: cloudAccess,
        localProjectAccessByKey: new Map(),
        openLocalProjectMachineIds: new Set([machineId]),
      })
    ).toMatchObject({
      visibility: 'team',
      canManage: false,
    });
  });
});

describe('live authoritative session access', () => {
  it('removes revoked grants and ignores a delayed older read after a version notification', async () => {
    let notify = () => {};
    let rows: SessionAccessView[] = [
      { machineId, readSharedSessionIds: ['root'], canManage: false },
    ];
    let completeRead!: (view: SessionAccessView) => void;
    const port: SessionAccessPort = {
      list: async () => rows,
      read: () =>
        new Promise((resolve) => {
          completeRead = resolve;
        }),
      set: async () => ({ status: 'saved' }),
      subscribe: (_workspace, invalidate) => {
        notify = invalidate;
        return () => {
          notify = () => {};
        };
      },
    };
    const store = createSessionAccessStore(port, 'workspace');
    await store.refresh();
    expect(store.getSnapshot().views.get(machineId)?.readSharedSessionIds).toEqual(['root']);
    const oldRead = store.read(machineId);
    rows = [{ machineId, readSharedSessionIds: [], canManage: false }];
    notify();
    await store.refresh();
    completeRead({ machineId, readSharedSessionIds: ['root'], canManage: false });
    await expect(oldRead).rejects.toThrow('session_access_superseded');
    expect(store.getSnapshot().views.get(machineId)?.readSharedSessionIds).toEqual([]);
    store.dispose();
    rows = [{ machineId, readSharedSessionIds: ['root'], canManage: false }];
    notify();
    expect(store.getSnapshot().views.get(machineId)?.readSharedSessionIds).toEqual([]);
  });
});

it('does not notify UI subscribers when a refresh keeps the same grants', async () => {
  const row = { machineId, canManage: false, readSharedSessionIds: ['root'] };
  let notifications = 0;
  const port: SessionAccessPort = {
    list: async () => [{ ...row, readSharedSessionIds: [...row.readSharedSessionIds] }],
    read: async () => row,
    set: async () => ({ status: 'saved' }),
    subscribe: () => () => {},
  };
  const store = createSessionAccessStore(port, 'workspace');
  const unsubscribe = store.subscribe(() => {
    notifications += 1;
  });
  await store.refresh();
  const snapshot = store.getSnapshot();
  expect(notifications).toBe(1);

  await store.refresh();
  expect(store.getSnapshot()).toBe(snapshot);
  expect(notifications).toBe(1);

  unsubscribe();
  store.dispose();
});

it('coalesces refresh requests and retains one follow-up invalidation', async () => {
  let calls = 0;
  let finishRefresh!: (views: SessionAccessView[]) => void;
  const refreshed = { machineId, canManage: false, readSharedSessionIds: ['new-root'] };
  const port: SessionAccessPort = {
    list: () => {
      calls += 1;
      if (calls < 3) return Promise.resolve([]);
      if (calls === 3)
        return new Promise((resolve) => {
          finishRefresh = resolve;
        });
      return Promise.resolve([refreshed]);
    },
    read: async () => refreshed,
    set: async () => ({ status: 'saved' }),
    subscribe: () => () => {},
  };
  const store = createSessionAccessStore(port, 'workspace');
  await store.refresh();
  expect(calls).toBe(2);

  const first = store.refresh();
  const second = store.refresh();
  expect(first).toBe(second);
  expect(calls).toBe(3);

  finishRefresh([]);
  await first;
  expect(calls).toBe(4);
  expect(store.getSnapshot().views.get(machineId)).toEqual(refreshed);

  store.dispose();
});

it('owns resume refreshes for the shared room instead of each consumer', async () => {
  let calls = 0;
  let finishResume!: (views: SessionAccessView[]) => void;
  const port: SessionAccessPort = {
    list: () => {
      calls += 1;
      if (calls < 3) return Promise.resolve([]);
      if (calls === 3)
        return new Promise((resolve) => {
          finishResume = resolve;
        });
      return Promise.resolve([]);
    },
    read: async () => ({ machineId, canManage: false, readSharedSessionIds: [] }),
    set: async () => ({ status: 'saved' }),
    subscribe: () => () => {},
  };
  const first = acquireSessionAccessStore(port, 'account', 'workspace');
  const second = acquireSessionAccessStore(port, 'account', 'workspace');
  expect(first.store).toBe(second.store);
  await first.store.refresh();
  expect(calls).toBe(2);

  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    value: 'visible',
  });
  document.dispatchEvent(new Event('visibilitychange'));
  const resume = first.store.refresh();
  window.dispatchEvent(new Event('online'));
  expect(calls).toBe(3);

  finishResume([]);
  await resume;
  expect(calls).toBe(4);

  first.release();
  second.release();
  document.dispatchEvent(new Event('visibilitychange'));
  window.dispatchEvent(new Event('online'));
  await Promise.resolve();
  expect(calls).toBe(4);
});

it('keeps unrelated revocations when a deep-link read finishes during a workspace refresh', async () => {
  const other = 'machine-other';
  let finishList!: (rows: SessionAccessView[]) => void;
  let finishRead!: (row: SessionAccessView) => void;
  let deferred = false;
  const initial = [
    { machineId, canManage: false, readSharedSessionIds: ['root'] },
    { machineId: other, canManage: false, readSharedSessionIds: ['other-root'] },
  ];
  const port: SessionAccessPort = {
    list: () =>
      deferred
        ? new Promise((resolve) => {
            finishList = resolve;
          })
        : Promise.resolve(initial),
    read: () =>
      new Promise((resolve) => {
        finishRead = resolve;
      }),
    set: async () => ({ status: 'saved' }),
    subscribe: () => () => {},
  };
  const store = createSessionAccessStore(port, 'workspace');
  await store.refresh();
  deferred = true;
  const refresh = store.refresh();
  const read = store.read(machineId);
  finishRead({ machineId, canManage: false, readSharedSessionIds: ['fresh-root'] });
  await read;
  finishList([]);
  await refresh;
  expect(store.getSnapshot().views.get(machineId)?.readSharedSessionIds).toEqual(['fresh-root']);
  expect(store.getSnapshot().views.has(other)).toBe(false);
  store.dispose();
});

it('contains a rejected live subscription and retries it before publishing grants', async () => {
  let ready = false;
  const port: SessionAccessPort = {
    subscribe: () => {
      if (!ready) throw new Error('account transition');
      return () => {};
    },
    list: async () => [{ machineId, canManage: false, readSharedSessionIds: ['root'] }],
    read: async () => ({ machineId, canManage: false, readSharedSessionIds: ['root'] }),
    set: async () => ({ status: 'saved' }),
  };
  const store = createSessionAccessStore(port, 'workspace');
  await store.refresh();
  expect(store.getSnapshot().views.size).toBe(0);
  ready = true;
  await store.refresh();
  expect(store.getSnapshot().views.get(machineId)?.readSharedSessionIds).toEqual(['root']);
  store.dispose();
});

function createSignal<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe('optimistic session access writes', () => {
  it('overlays displayViews immediately without mutating authoritative views, preserves displayViews identity on confirm, and rolls back on failure', async () => {
    let setGate = createSignal();
    let settleSet!: (result: { status: 'saved' | 'pending' | 'conflict' | 'removed' }) => void;
    let rejectSet!: (error: Error) => void;
    let serverShared: string[] = [];
    const port: SessionAccessPort = {
      list: async () => [{ machineId, canManage: true, readSharedSessionIds: [...serverShared] }],
      read: async () => ({ machineId, canManage: true, readSharedSessionIds: [...serverShared] }),
      set: (input) =>
        new Promise((resolve, reject) => {
          settleSet = (result) => {
            if (result.status === 'saved') {
              serverShared = input.level === 'read' ? [input.sessionId] : [];
            }
            resolve(result);
          };
          rejectSet = reject;
          setGate.resolve();
        }),
      subscribe: () => () => {},
    };
    const store = createSessionAccessStore(port, 'workspace');
    await store.refresh();

    const first = store.setReadAccess({ machineId, sessionId: 'root', level: 'read' });
    const optimisticDisplayViews = store.getSnapshot().displayViews;
    expect(optimisticDisplayViews.get(machineId)?.readSharedSessionIds).toEqual(['root']);
    expect(store.getSnapshot().views.get(machineId)?.readSharedSessionIds).toEqual([]);

    await setGate.promise;
    settleSet({ status: 'saved' });
    await first;
    expect(store.getSnapshot().views.get(machineId)?.readSharedSessionIds).toEqual(['root']);
    expect(store.getSnapshot().displayViews).toBe(optimisticDisplayViews);

    // Failed write rolls displayViews back to authoritative views.
    setGate = createSignal();
    const failing = store.setReadAccess({ machineId, sessionId: 'root', level: null });
    expect(store.getSnapshot().displayViews.get(machineId)?.readSharedSessionIds).toEqual([]);
    await setGate.promise;
    rejectSet(new Error('network down'));
    await expect(failing).rejects.toThrow('network down');
    expect(store.getSnapshot().displayViews.get(machineId)?.readSharedSessionIds).toEqual(['root']);
    expect(store.getSnapshot().views.get(machineId)?.readSharedSessionIds).toEqual(['root']);

    store.dispose();
  });

  it('serializes rapid toggles per machine, coalesces converged intent, and isolates member grants', async () => {
    const writes: Array<{
      sessionId: string;
      level: 'read' | null;
      audience: 'team' | { readonly userId: string } | undefined;
    }> = [];
    const resolvers: Array<() => void> = [];
    let setGate = createSignal();
    let teamIds: string[] = [];
    let memberRows: Array<{ sessionId: string; userId: string }> = [];

    const port: SessionAccessPort = {
      list: async () => [
        {
          machineId,
          canManage: true,
          readSharedSessionIds: [...teamIds],
          memberReadSharedSessions: [...memberRows],
        },
      ],
      read: async () => ({
        machineId,
        canManage: true,
        readSharedSessionIds: [...teamIds],
        memberReadSharedSessions: [...memberRows],
      }),
      set: (input) =>
        new Promise((resolve) => {
          writes.push({
            sessionId: input.sessionId,
            level: input.level,
            audience: input.audience,
          });
          resolvers.push(() => {
            if (!input.audience || input.audience === 'team') {
              teamIds = input.level === 'read' ? [input.sessionId] : [];
            } else {
              const userId = input.audience.userId;
              memberRows = memberRows.filter(
                (row) => row.sessionId !== input.sessionId || row.userId !== userId
              );
              if (input.level === 'read') memberRows.push({ sessionId: input.sessionId, userId });
            }
            resolve({ status: 'saved' });
          });
          setGate.resolve();
        }),
      subscribe: () => () => {},
    };

    const store = createSessionAccessStore(port, 'workspace');
    await store.refresh();

    // Toggle read -> null -> read while the first read is in flight, plus add a member.
    const p1 = store.setReadAccess({ machineId, sessionId: 'root', level: 'read' });
    const p2 = store.setReadAccess({ machineId, sessionId: 'root', level: null });
    expect(store.getSnapshot().displayViews.get(machineId)?.readSharedSessionIds).toEqual([]);
    const p3 = store.setReadAccess({ machineId, sessionId: 'root', level: 'read' });
    const pMember = store.setReadAccess({
      machineId,
      sessionId: 'root',
      level: 'read',
      audience: { userId: 'carol' },
    });

    expect(store.getSnapshot().displayViews.get(machineId)?.readSharedSessionIds).toEqual(['root']);
    expect(store.getSnapshot().displayViews.get(machineId)?.memberReadSharedSessions).toEqual([
      { sessionId: 'root', userId: 'carol' },
    ]);

    await setGate.promise;
    expect(writes).toEqual([{ sessionId: 'root', level: 'read', audience: 'team' }]);

    // Completing write #1 converges p3 without a redundant second team write, then runs member write.
    setGate = createSignal();
    resolvers.shift()!();
    await Promise.all([p1, p2, p3]);
    await setGate.promise;
    expect(writes).toEqual([
      { sessionId: 'root', level: 'read', audience: 'team' },
      { sessionId: 'root', level: 'read', audience: { userId: 'carol' } },
    ]);

    resolvers.shift()!();
    await pMember;
    expect(store.getSnapshot().views.get(machineId)).toMatchObject({
      readSharedSessionIds: ['root'],
      memberReadSharedSessions: [{ sessionId: 'root', userId: 'carol' }],
    });

    store.dispose();
  });

  it('retains E2EE requestId across pending outcomes and rejects conflicting intents', async () => {
    const requestIds: string[] = [];
    let status: 'pending' | 'saved' = 'pending';
    const port: SessionAccessPort = {
      list: async () => [
        { machineId, canManage: true, readSharedSessionIds: [], generation: 'gen-1' },
      ],
      read: async () => ({
        machineId,
        canManage: true,
        readSharedSessionIds: status === 'saved' ? ['root'] : [],
        generation: 'gen-1',
      }),
      set: async (input) => {
        requestIds.push(input.requestId);
        return { status };
      },
      subscribe: () => () => {},
    };

    const store = createSessionAccessStore(port, 'workspace');
    await store.refresh();

    await expect(
      store.setReadAccess({ machineId, sessionId: 'root', level: 'read' })
    ).rejects.toThrow('sharing_pending');
    await expect(
      store.setReadAccess({ machineId, sessionId: 'root', level: null })
    ).rejects.toThrow('sharing_conflict');
    status = 'saved';
    await store.setReadAccess({ machineId, sessionId: 'root', level: 'read' });
    expect(requestIds).toHaveLength(2);
    expect(requestIds[1]).toBe(requestIds[0]);

    store.dispose();
  });

  it('skips server mutations entirely when rapid spam-clicks return to the server state before set starts', async () => {
    let finishPreRead!: () => void;
    const preReadEntered = createSignal();
    let setCalls = 0;
    const port: SessionAccessPort = {
      list: async () => [{ machineId, canManage: true, readSharedSessionIds: [] }],
      read: () =>
        new Promise((resolve) => {
          finishPreRead = () => resolve({ machineId, canManage: true, readSharedSessionIds: [] });
          preReadEntered.resolve();
        }),
      set: async () => {
        setCalls += 1;
        return { status: 'saved' };
      },
      subscribe: () => () => {},
    };

    const store = createSessionAccessStore(port, 'workspace');
    await store.refresh();

    const promises: Promise<void>[] = [];
    for (let i = 0; i < 20; i += 1) {
      promises.push(
        store.setReadAccess({
          machineId,
          sessionId: 'root',
          level: i % 2 === 0 ? 'read' : null,
        })
      );
    }
    expect(store.getSnapshot().displayViews.get(machineId)?.readSharedSessionIds).toEqual([]);

    await preReadEntered.promise;
    finishPreRead();
    await Promise.all(promises);
    expect(setCalls).toBe(0);
    expect(store.getSnapshot().displayViews.get(machineId)?.readSharedSessionIds).toEqual([]);

    store.dispose();
  });

  it('collapses 20 alternating spam-clicks during an in-flight write into at most two port.set calls', async () => {
    const writes: Array<'read' | null> = [];
    const resolvers: Array<() => void> = [];
    let setGate = createSignal();
    let serverShared: string[] = [];
    const port: SessionAccessPort = {
      list: async () => [{ machineId, canManage: true, readSharedSessionIds: [...serverShared] }],
      read: async () => ({ machineId, canManage: true, readSharedSessionIds: [...serverShared] }),
      set: (input) =>
        new Promise((resolve) => {
          writes.push(input.level);
          resolvers.push(() => {
            serverShared = input.level === 'read' ? [input.sessionId] : [];
            resolve({ status: 'saved' });
          });
          setGate.resolve();
        }),
      subscribe: () => () => {},
    };

    const store = createSessionAccessStore(port, 'workspace');
    await store.refresh();

    const p0 = store.setReadAccess({ machineId, sessionId: 'root', level: 'read' });
    await setGate.promise;
    expect(writes).toEqual(['read']);

    const rest: Promise<void>[] = [];
    for (let i = 1; i <= 19; i += 1) {
      rest.push(
        store.setReadAccess({
          machineId,
          sessionId: 'root',
          level: i % 2 === 0 ? 'read' : null,
        })
      );
    }
    expect(store.getSnapshot().displayViews.get(machineId)?.readSharedSessionIds).toEqual([]);

    setGate = createSignal();
    resolvers.shift()!();
    await p0;
    await setGate.promise;
    expect(writes).toEqual(['read', null]);

    resolvers.shift()!();
    await Promise.all(rest);
    expect(writes).toEqual(['read', null]);
    expect(store.getSnapshot().views.get(machineId)?.readSharedSessionIds).toEqual([]);
    expect(store.getSnapshot().displayViews.get(machineId)?.readSharedSessionIds).toEqual([]);

    store.dispose();
  });

  it('rejects and rolls back an adopted newerDuringRead intent when execution fails', async () => {
    let finishPreRead!: () => void;
    const preReadEntered = createSignal();
    const port: SessionAccessPort = {
      list: async () => [{ machineId, canManage: true, readSharedSessionIds: ['root'] }],
      read: () =>
        new Promise((resolve) => {
          finishPreRead = () =>
            resolve({ machineId, canManage: false, readSharedSessionIds: ['root'] });
          preReadEntered.resolve();
        }),
      set: async () => ({ status: 'saved' }),
      subscribe: () => () => {},
    };

    const store = createSessionAccessStore(port, 'workspace');
    await store.refresh();

    // Click 1 starts pre-write read; Click 2 arrives before pre-read completes and gets adopted.
    const p1 = store.setReadAccess({ machineId, sessionId: 'root', level: null });
    await preReadEntered.promise;
    const p2 = store.setReadAccess({ machineId, sessionId: 'root', level: 'read' });

    // Pre-read returns canManage: false -> adopted p2 must reject and clear optimistic overlay.
    finishPreRead();
    await expect(p1).resolves.toBeUndefined();
    await expect(p2).rejects.toThrow('session_access_not_owned');
    expect(store.getSnapshot().displayViews.get(machineId)?.readSharedSessionIds).toEqual(['root']);

    store.dispose();
  });

  it('keeps authoritative views synced to write #1 when a queued follow-up write fails', async () => {
    let serverShared: string[] = [];
    let setCalls = 0;
    let setGate = createSignal();
    let finishFirstSet!: () => void;
    let rejectSecondSet!: (error: Error) => void;
    const port: SessionAccessPort = {
      list: async () => [{ machineId, canManage: true, readSharedSessionIds: [...serverShared] }],
      read: async () => ({ machineId, canManage: true, readSharedSessionIds: [...serverShared] }),
      set: (input) =>
        new Promise((resolve, reject) => {
          setCalls += 1;
          if (setCalls === 1) {
            finishFirstSet = () => {
              serverShared = input.level === 'read' ? [input.sessionId] : [];
              resolve({ status: 'saved' });
            };
          } else {
            rejectSecondSet = reject;
          }
          setGate.resolve();
        }),
      subscribe: () => () => {},
    };

    const store = createSessionAccessStore(port, 'workspace');
    await store.refresh();

    const p1 = store.setReadAccess({ machineId, sessionId: 'root', level: 'read' });
    await setGate.promise;
    const p2 = store.setReadAccess({ machineId, sessionId: 'root', level: null });

    setGate = createSignal();
    finishFirstSet();
    await p1;
    await setGate.promise;

    rejectSecondSet(new Error('offline'));
    await expect(p2).rejects.toThrow('offline');
    // Server saved write #1 ('read'); rollback must reflect ['root'], not stale [].
    expect(store.getSnapshot().views.get(machineId)?.readSharedSessionIds).toEqual(['root']);
    expect(store.getSnapshot().displayViews.get(machineId)?.readSharedSessionIds).toEqual(['root']);

    store.dispose();
  });

  it('rejects an in-flight write when dispose() runs instead of falsely resolving it', async () => {
    const setGate = createSignal();
    let finishSet!: () => void;
    const port: SessionAccessPort = {
      list: async () => [{ machineId, canManage: true, readSharedSessionIds: [] }],
      read: async () => ({ machineId, canManage: true, readSharedSessionIds: [] }),
      set: () =>
        new Promise((resolve) => {
          finishSet = () => resolve({ status: 'saved' });
          setGate.resolve();
        }),
      subscribe: () => () => {},
    };

    const store = createSessionAccessStore(port, 'workspace');
    await store.refresh();

    const inFlight = store.setReadAccess({ machineId, sessionId: 'root', level: 'read' });
    await setGate.promise;
    store.dispose();
    await expect(inFlight).rejects.toThrow('session_access_superseded');
    finishSet();
  });

  it('merges waiters for same-level coalesced calls so neither resolves before port.set settles', async () => {
    const setGate = createSignal();
    let rejectSet!: (error: Error) => void;
    let firstReadDone!: () => void;
    const firstReadEntered = createSignal();
    const port: SessionAccessPort = {
      list: async () => [{ machineId, canManage: true, readSharedSessionIds: [] }],
      read: () =>
        new Promise((resolve) => {
          firstReadDone = () => resolve({ machineId, canManage: true, readSharedSessionIds: [] });
          firstReadEntered.resolve();
        }),
      set: () =>
        new Promise((_, reject) => {
          rejectSet = reject;
          setGate.resolve();
        }),
      subscribe: () => () => {},
    };

    const store = createSessionAccessStore(port, 'workspace');
    await store.refresh();

    const callerA = store.setReadAccess({ machineId, sessionId: 'root', level: 'read' });
    await firstReadEntered.promise;
    const callerB = store.setReadAccess({ machineId, sessionId: 'root', level: 'read' });

    let callerASettledEarly = false;
    void callerA.then(
      () => {
        callerASettledEarly = true;
      },
      () => {}
    );
    firstReadDone();
    await setGate.promise;
    expect(callerASettledEarly).toBe(false);

    rejectSet(new Error('offline'));
    await expect(callerA).rejects.toThrow('offline');
    await expect(callerB).rejects.toThrow('offline');

    store.dispose();
  });
});
