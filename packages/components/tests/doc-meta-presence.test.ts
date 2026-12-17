import { createStore } from 'jotai';
import { describe, expect, it } from 'vitest';
import {
  getLodyDesktopForegroundPresenceKey,
  getLodyMachinePresenceKey,
  getLodySessionViewingPresenceKey,
  getLodySessionPresenceKey,
  LODY_PRESENCE_TTL_MS,
  getMachineRoomId,
  getServerNow,
  getSessionRoomId,
  type LodyPresenceInstanceId,
  type MachineId,
  type MachineMeta,
  type SessionId,
  type SessionMeta,
} from '@lody/shared';
import {
  allActiveSessionsAtom,
  childSessionsAtomFamily,
  docMetaCacheAtom,
  machineMetaAtomFamily,
  machineMetaCacheAtom,
  sessionListAtom,
  sessionMetaAtomFamily,
  sessionMetaCacheAtom,
} from '../src/atoms/doc-meta';
import type { CloudMachineSummary } from '@lody/cloud-api';
import {
  addWakingCloudMachineIdAtom,
  setWorkspaceCloudMachinesAtom,
} from '../src/atoms/cloud-machines';
import {
  alwaysOnlineCloudMachineIdsAtom,
  clearLodyPresenceStatesAtom,
  lodyPresenceStatesAtom,
  lodyPresenceSyncStateAtom,
  MACHINE_RECENTLY_ONLINE_MS,
  machineOnlineStatusAtomFamily,
  machinePresenceResourcesAtomFamily,
  onlineMachineIdsAtom,
  presumedOnlineMachineIdsAtom,
  realOnlineMachineIdsAtom,
  sessionLiveStatusAtomFamily,
  sessionLiveStatusesAtom,
  setLodyPresenceNowMsAtom,
  setLodyPresenceStatesAtom,
  wakingCloudMachineIdsAtom,
} from '../src/atoms/presence';

describe('doc meta presence overlay', () => {
  it('keeps session metadata durable while exposing fresh live session status', () => {
    const store = createStore();
    const now = getServerNow();
    const machineId = 'machine-1' as MachineId;
    const sessionId = 'session-1' as SessionId;
    const childSessionId = 'session-child-1' as SessionId;
    const instanceId = 'instance-1' as LodyPresenceInstanceId;
    const machineRoomId = getMachineRoomId(machineId);
    const sessionRoomId = getSessionRoomId(sessionId);
    const childSessionRoomId = getSessionRoomId(childSessionId);
    const machine: MachineMeta = {
      id: machineId,
      name: 'Machine 1',
      cliVersion: '0.1.0',
      os: 'linux',
      sessions: [],
      lastSeen: now - 240_000,
      raceLimits: {},
    };
    const session: SessionMeta = {
      id: sessionId,
      machineId,
      createdAt: '2026-04-24T00:00:00.000Z',
      userId: 'user-1',
      status: { type: 'idle' },
      cliType: 'builtin',
      agentType: 'codex',
      lastRunningSeen: now - 240_000,
    };
    const childSession: SessionMeta = {
      ...session,
      id: childSessionId,
      parentSessionId: sessionId,
    };

    store.set(machineMetaCacheAtom, { [machineRoomId]: machine });
    store.set(sessionMetaCacheAtom, {
      [sessionRoomId]: session,
      [childSessionRoomId]: childSession,
    });
    store.set(lodyPresenceStatesAtom, {
      [getLodyMachinePresenceKey(machineId, instanceId)]: {
        kind: 'machine',
        machineId,
        instanceId,
        updatedAt: now,
      },
      [getLodySessionPresenceKey(sessionId, instanceId)]: {
        kind: 'session',
        sessionId,
        machineId,
        instanceId,
        status: { type: 'running' },
        updatedAt: now,
      },
      [getLodySessionPresenceKey(childSessionId, instanceId)]: {
        kind: 'session',
        sessionId: childSessionId,
        machineId,
        instanceId,
        status: { type: 'initializing', stage: 'acp' },
        updatedAt: now,
      },
    });

    // Machine meta stays durable — no presence overlay onto lastSeen. Machine
    // liveness is exposed through the presence atoms instead.
    expect(store.get(machineMetaAtomFamily(machineRoomId))?.lastSeen).toBe(now - 240_000);
    expect(store.get(onlineMachineIdsAtom).has(machineId)).toBe(true);
    store.set(lodyPresenceSyncStateAtom, 'synced');
    expect(store.get(machineOnlineStatusAtomFamily(machineId))).toBe('online');
    expect(store.get(machineOnlineStatusAtomFamily('missing-machine' as MachineId))).toBe(
      'offline'
    );
    store.set(lodyPresenceSyncStateAtom, 'disconnected');
    expect(store.get(machineOnlineStatusAtomFamily('missing-machine' as MachineId))).toBe(
      'unknown'
    );
    expect(store.get(sessionMetaAtomFamily(sessionRoomId))?.status?.type).toBe('idle');
    expect((store.get(docMetaCacheAtom)[sessionRoomId] as SessionMeta).lastRunningSeen).toBe(
      now - 240_000
    );
    expect(store.get(sessionListAtom)[0]?.status?.type).toBe('idle');
    expect(
      store.get(allActiveSessionsAtom).find((meta) => meta.id === childSessionId)?.status?.type
    ).toBe('idle');
    expect(store.get(childSessionsAtomFamily(sessionId))[0]?.status?.type).toBe('idle');
    expect(store.get(sessionLiveStatusAtomFamily(sessionId))?.type).toBe('running');
    expect(store.get(sessionLiveStatusAtomFamily(childSessionId))?.type).toBe('initializing');
  });

  it('expires live session status when the presence clock advances past TTL', () => {
    const store = createStore();
    const now = getServerNow();
    const machineId = 'ttl-machine-1' as MachineId;
    const sessionId = 'ttl-session-1' as SessionId;
    const instanceId = 'ttl-instance-1' as LodyPresenceInstanceId;

    store.set(lodyPresenceStatesAtom, {
      [getLodySessionPresenceKey(sessionId, instanceId)]: {
        kind: 'session',
        sessionId,
        machineId,
        instanceId,
        status: { type: 'running' },
        updatedAt: now,
      },
    });

    expect(store.get(sessionLiveStatusAtomFamily(sessionId))?.type).toBe('running');

    store.set(setLodyPresenceNowMsAtom, now + LODY_PRESENCE_TTL_MS + 1);

    expect(store.get(sessionLiveStatusAtomFamily(sessionId))).toBeNull();
  });
});

describe('workspace live session statuses', () => {
  const machineId = 'statuses-machine' as MachineId;
  const sessionId = 'statuses-session' as SessionId;
  const instanceId = 'statuses-instance' as LodyPresenceInstanceId;
  const snapshot = (
    updatedAt: number,
    status: { type: 'running' } | { type: 'requestPermission' }
  ) => ({
    [getLodyMachinePresenceKey(machineId, instanceId)]: {
      kind: 'machine' as const,
      machineId,
      instanceId,
      updatedAt,
    },
    [getLodySessionPresenceKey(sessionId, instanceId)]: {
      kind: 'session' as const,
      sessionId,
      machineId,
      instanceId,
      status,
      updatedAt,
    },
    [getLodySessionViewingPresenceKey('user-1', instanceId)]: {
      kind: 'session-viewing' as const,
      userId: 'user-1',
      instanceId,
      sessionId,
      since: updatedAt,
      updatedAt,
    },
  });

  it('notifies subscribers only when a session status changes, not on heartbeats', () => {
    const store = createStore();
    const now = getServerNow();
    store.set(setLodyPresenceStatesAtom, snapshot(now, { type: 'running' }));
    const initial = store.get(sessionLiveStatusesAtom);
    expect(initial.get(sessionId)).toEqual({ type: 'running' });

    let rawNotifications = 0;
    let statusNotifications = 0;
    store.sub(lodyPresenceStatesAtom, () => rawNotifications++);
    store.sub(sessionLiveStatusesAtom, () => statusNotifications++);

    // Heartbeats, a viewer re-assert and a desktop-foreground entry: no status changes.
    store.set(setLodyPresenceStatesAtom, snapshot(now + 1_000, { type: 'running' }));
    store.set(setLodyPresenceStatesAtom, {
      ...snapshot(now + 2_000, { type: 'running' }),
      [getLodyDesktopForegroundPresenceKey('user-1', instanceId)]: {
        kind: 'desktop-foreground',
        userId: 'user-1',
        instanceId,
        updatedAt: now + 2_000,
      },
    });
    store.set(setLodyPresenceNowMsAtom, now + 3_000);

    expect(rawNotifications).toBe(2);
    expect(statusNotifications).toBe(0);
    expect(store.get(sessionLiveStatusesAtom)).toBe(initial);

    store.set(setLodyPresenceStatesAtom, snapshot(now + 4_000, { type: 'requestPermission' }));
    expect(statusNotifications).toBe(1);
    expect(store.get(sessionLiveStatusesAtom).get(sessionId)).toEqual({
      type: 'requestPermission',
    });

    store.set(setLodyPresenceNowMsAtom, now + 4_000 + LODY_PRESENCE_TTL_MS + 1);
    expect(statusNotifications).toBe(2);
    expect(store.get(sessionLiveStatusesAtom).has(sessionId)).toBe(false);
  });
});

describe('presumed machine liveness while presence is unknown', () => {
  const machineId = 'machine-recent' as MachineId;

  const storeWithHeartbeat = () => {
    const store = createStore();
    const now = getServerNow();
    const instanceId = 'instance-recent' as LodyPresenceInstanceId;
    store.set(setLodyPresenceStatesAtom, {
      [getLodyMachinePresenceKey(machineId, instanceId)]: {
        kind: 'machine',
        machineId,
        instanceId,
        updatedAt: now,
      },
    });
    return { store, now };
  };

  it('keeps a machine online for ten minutes after its last heartbeat, then offline', () => {
    const { store, now } = storeWithHeartbeat();
    store.set(lodyPresenceSyncStateAtom, 'disconnected');

    store.set(setLodyPresenceNowMsAtom, now + MACHINE_RECENTLY_ONLINE_MS - 1_000);
    expect(store.get(presumedOnlineMachineIdsAtom).has(machineId)).toBe(true);

    store.set(setLodyPresenceNowMsAtom, now + MACHINE_RECENTLY_ONLINE_MS + LODY_PRESENCE_TTL_MS);
    expect(store.get(presumedOnlineMachineIdsAtom).has(machineId)).toBe(false);
  });

  it('remembers the heartbeat across a presence restart that clears the snapshot', () => {
    const { store } = storeWithHeartbeat();

    store.set(clearLodyPresenceStatesAtom);

    expect(store.get(onlineMachineIdsAtom).has(machineId)).toBe(false);
    expect(store.get(presumedOnlineMachineIdsAtom).has(machineId)).toBe(true);
  });

  it('treats a machine never seen online as offline', () => {
    const store = createStore();
    store.set(lodyPresenceSyncStateAtom, 'disconnected');

    expect(store.get(presumedOnlineMachineIdsAtom).has(machineId)).toBe(false);
  });

  it('trusts a synced room over the remembered heartbeat', () => {
    const { store, now } = storeWithHeartbeat();
    store.set(lodyPresenceSyncStateAtom, 'synced');

    store.set(setLodyPresenceNowMsAtom, now + LODY_PRESENCE_TTL_MS + 1);

    expect(store.get(presumedOnlineMachineIdsAtom).has(machineId)).toBe(false);
  });
});

describe('cloud machine always-online union vs real presence separation', () => {
  const makeCloudMachine = (
    overrides: Partial<CloudMachineSummary> & { lodyMachineId: string }
  ): CloudMachineSummary => ({
    id: `cm-${overrides.lodyMachineId}`,
    workspaceId: 'ws-1',
    displayName: 'Lody Cloud Machine',
    shape: 'm-4',
    appliedShape: 'm-4',
    lifecycleState: 'ready',
    powerState: 'asleep',
    region: 'iad',
    lastWokenAt: null,
    lastError: null,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  });

  it('includes ready and updating_spec cloud machines in onlineMachineIdsAtom while keeping realOnlineMachineIdsAtom strictly heartbeat-based', () => {
    const store = createStore();
    const now = getServerNow();
    const readyCloudId = 'cloud-ready' as MachineId;
    const updatingCloudId = 'cloud-updating' as MachineId;
    const provisioningCloudId = 'cloud-provisioning' as MachineId;
    const userMachineId = 'user-1' as MachineId;
    const instanceId = 'inst-1' as LodyPresenceInstanceId;

    store.set(lodyPresenceSyncStateAtom, 'synced');
    store.set(setWorkspaceCloudMachinesAtom, {
      workspaceId: 'ws-1',
      machines: [
        makeCloudMachine({ lodyMachineId: readyCloudId, lifecycleState: 'ready' }),
        makeCloudMachine({ lodyMachineId: updatingCloudId, lifecycleState: 'updating_spec' }),
        makeCloudMachine({ lodyMachineId: provisioningCloudId, lifecycleState: 'provisioning' }),
      ],
    });
    store.set(setLodyPresenceStatesAtom, {
      [getLodyMachinePresenceKey(userMachineId, instanceId)]: {
        kind: 'machine',
        machineId: userMachineId,
        instanceId,
        updatedAt: now,
      },
    });

    expect(store.get(alwaysOnlineCloudMachineIdsAtom)).toEqual(
      new Set([readyCloudId, updatingCloudId])
    );
    expect(store.get(realOnlineMachineIdsAtom)).toEqual(new Set([userMachineId]));
    expect(store.get(onlineMachineIdsAtom)).toEqual(
      new Set([userMachineId, readyCloudId, updatingCloudId])
    );
    expect(store.get(machineOnlineStatusAtomFamily(readyCloudId))).toBe('online');
    expect(store.get(machineOnlineStatusAtomFamily(updatingCloudId))).toBe('online');
    expect(store.get(machineOnlineStatusAtomFamily(provisioningCloudId))).toBe('offline');
  });

  it('clears wakingCloudMachineIdsAtom immediately once a real heartbeat arrives', () => {
    const store = createStore();
    const now = getServerNow();
    const cloudId = 'cloud-wake' as MachineId;
    const instanceId = 'inst-wake' as LodyPresenceInstanceId;

    store.set(addWakingCloudMachineIdAtom, cloudId);
    expect(store.get(wakingCloudMachineIdsAtom).has(cloudId)).toBe(true);

    store.set(setLodyPresenceStatesAtom, {
      [getLodyMachinePresenceKey(cloudId, instanceId)]: {
        kind: 'machine',
        machineId: cloudId,
        instanceId,
        updatedAt: now,
      },
    });

    expect(store.get(realOnlineMachineIdsAtom).has(cloudId)).toBe(true);
    expect(store.get(wakingCloudMachineIdsAtom).has(cloudId)).toBe(false);
  });

  it('selects per-machine presence resources stably and expires past TTL', () => {
    const store = createStore();
    const now = getServerNow();
    const machineA = 'res-machine-a' as MachineId;
    const machineB = 'res-machine-b' as MachineId;
    const instanceA = 'res-inst-a' as LodyPresenceInstanceId;
    const instanceB = 'res-inst-b' as LodyPresenceInstanceId;
    const resourcesA = { cp: 340, cc: 14, mu: 184, mt: 360, df: 4120, dt: 10240 };

    expect(store.get(machinePresenceResourcesAtomFamily(undefined))).toBeUndefined();
    expect(store.get(machinePresenceResourcesAtomFamily(machineA))).toBeUndefined();

    store.set(setLodyPresenceStatesAtom, {
      [getLodyMachinePresenceKey(machineA, instanceA)]: {
        kind: 'machine',
        machineId: machineA,
        instanceId: instanceA,
        updatedAt: now,
        r: resourcesA,
      },
    });

    const firstA = store.get(machinePresenceResourcesAtomFamily(machineA));
    expect(firstA).toEqual(resourcesA);
    expect(store.get(machinePresenceResourcesAtomFamily(machineB))).toBeUndefined();

    // Another machine updating or the same machine repeating identical metrics preserves identity.
    store.set(setLodyPresenceStatesAtom, {
      [getLodyMachinePresenceKey(machineA, instanceA)]: {
        kind: 'machine',
        machineId: machineA,
        instanceId: instanceA,
        updatedAt: now + 1000,
        r: { ...resourcesA },
      },
      [getLodyMachinePresenceKey(machineB, instanceB)]: {
        kind: 'machine',
        machineId: machineB,
        instanceId: instanceB,
        updatedAt: now + 1000,
        r: { cp: 100, cc: 8, mu: 80, mt: 160 },
      },
    });

    expect(store.get(machinePresenceResourcesAtomFamily(machineA))).toBe(firstA);
    expect(store.get(machinePresenceResourcesAtomFamily(machineB))).toEqual({
      cp: 100,
      cc: 8,
      mu: 80,
      mt: 160,
    });

    // Updating machine A's own telemetry emits the new values.
    const nextA = { ...resourcesA, cp: 680 };
    store.set(setLodyPresenceStatesAtom, {
      [getLodyMachinePresenceKey(machineA, instanceA)]: {
        kind: 'machine',
        machineId: machineA,
        instanceId: instanceA,
        updatedAt: now + 2000,
        r: nextA,
      },
    });
    expect(store.get(machinePresenceResourcesAtomFamily(machineA))).toEqual(nextA);

    // Advancing the clock past TTL clears stale resources.
    store.set(setLodyPresenceNowMsAtom, now + 2000 + LODY_PRESENCE_TTL_MS + 1);
    expect(store.get(machinePresenceResourcesAtomFamily(machineA))).toBeUndefined();
  });
});
