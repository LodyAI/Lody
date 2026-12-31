import { atom } from 'jotai';
import { atomFamily, selectAtom } from 'jotai/utils';
import {
  collectMachinePresenceResourcesFromPresence,
  collectOnlineMachineIdsFromPresence,
  findFreshSessionPresenceState,
  getServerNow,
  isFreshLodyPresenceState,
  type LodyMachinePresenceResources,
  type LodySessionPresenceState,
  type LodyPresenceStateMap,
  type MachineId,
  type SessionId,
  type SessionStatus,
} from '@lody/shared';
import { jsonValueEqual } from '@/lib/json-value-equal';
import type { RoomSyncState } from '@/lib/room-sync-state';
import { alwaysOnlineCloudMachineIdsAtom, rawWakingCloudMachineIdsAtom } from './cloud-machines';

export { alwaysOnlineCloudMachineIdsAtom };

export const lodyPresenceStatesAtom = atom<LodyPresenceStateMap>({});
/** Machine IDs that two running daemons share; see `DuplicateMachineDetector`. */
export const duplicateMachineIdsAtom = atom<ReadonlySet<MachineId>>(new Set<MachineId>());
export const lodyPresenceNowMsAtom = atom(getServerNow());

/** How long a machine stays presumed online after its last heartbeat while presence is unknown. */
export const MACHINE_RECENTLY_ONLINE_MS = 10 * 60 * 1000;

/**
 * Last time this client saw each machine online. Presence is ephemeral and durable
 * `lastSeen` is gone, so this memory lasts only as long as the renderer: a cold start
 * has no record. Clearing the presence snapshot keeps it, because a restart is exactly
 * when the record is needed.
 */
const machineLastOnlineMsAtom = atom<ReadonlyMap<MachineId, number>>(new Map());

/**
 * Display health of the workspace presence transport (the ephemeral Streams
 * room). This is the raw transport state except that a brief in-place reconnect
 * keeps the last synced state: the retained snapshot still describes every
 * machine, and clearing the pill for the reconnect would read as a status
 * change. Raw health (for recovery) lives in the runtime's room-sync registry.
 *
 * Machine online/offline is only trustworthy while this is 'synced'; any other
 * state means we cannot distinguish "machine offline" from "we are not
 * receiving presence".
 */
export const lodyPresenceSyncStateAtom = atom<RoomSyncState>('idle');

export const sessionLivePresenceAtomFamily = atomFamily((sessionId: SessionId) =>
  atom(
    (get) =>
      findFreshSessionPresenceState(
        get(lodyPresenceStatesAtom),
        sessionId,
        get(lodyPresenceNowMsAtom)
      ) ?? null
  )
);

export const sessionLiveStatusAtomFamily = atomFamily((sessionId: SessionId) =>
  atom((get) => get(sessionLivePresenceAtomFamily(sessionId))?.status ?? null)
);

const statusMapsEqual = (
  a: ReadonlyMap<string, SessionStatus>,
  b: ReadonlyMap<string, SessionStatus>
): boolean => {
  if (a.size !== b.size) return false;
  for (const [sessionId, status] of a) {
    if (!jsonValueEqual(b.get(sessionId), status)) return false;
  }
  return true;
};

/** Stable empty value for surfaces that do not show live status. */
export const noLiveSessionStatusesAtom = atom<ReadonlyMap<string, SessionStatus>>(new Map());

let _prevSessionLiveStatuses: ReadonlyMap<string, SessionStatus> = new Map();
/**
 * Fresh live status of every session in the presence snapshot. Heartbeats, viewer and
 * desktop-foreground entries and clock ticks keep the previous map, so a layout-level
 * subscriber re-renders only when some session's status actually changes.
 */
export const sessionLiveStatusesAtom = atom<ReadonlyMap<string, SessionStatus>>((get) => {
  const nowMs = get(lodyPresenceNowMsAtom);
  const latest = new Map<string, LodySessionPresenceState>();
  for (const state of Object.values(get(lodyPresenceStatesAtom))) {
    if (state.kind !== 'session' || !isFreshLodyPresenceState(state, nowMs)) continue;
    const previous = latest.get(state.sessionId);
    if (!previous || state.updatedAt > previous.updatedAt) latest.set(state.sessionId, state);
  }
  const next = new Map<string, SessionStatus>();
  for (const [sessionId, state] of latest) {
    next.set(sessionId, state.status);
  }
  if (statusMapsEqual(next, _prevSessionLiveStatuses)) return _prevSessionLiveStatuses;
  _prevSessionLiveStatuses = next;
  return next;
});

const setsEqual = (a: ReadonlySet<MachineId>, b: ReadonlySet<MachineId>): boolean => {
  if (a.size !== b.size) return false;
  for (const id of a) {
    if (!b.has(id)) return false;
  }
  return true;
};

/**
 * Machine ids with a fresh ephemeral Loro presence heartbeat. Used for real daemon
 * reachability checks (remote Flock syncs, RPC probes, cloud wake triggers).
 */
let _prevRealOnlineMachineIds: ReadonlySet<MachineId> = new Set();
export const realOnlineMachineIdsAtom = atom<ReadonlySet<MachineId>>((get) => {
  const next = collectOnlineMachineIdsFromPresence(
    get(lodyPresenceStatesAtom),
    get(lodyPresenceNowMsAtom)
  );
  if (setsEqual(next, _prevRealOnlineMachineIds)) {
    return _prevRealOnlineMachineIds;
  }
  _prevRealOnlineMachineIds = next;
  return next;
});

/**
 * Effective online machine ids for UI display (`realOnlineMachineIds ∪ alwaysOnlineCloudMachineIds`).
 * Ready cloud machines stay selectable and appear online even while asleep.
 *
 * Membership is evidence of online; absence is not evidence of offline, because
 * an unsynced room has no heartbeats. Anything that concludes "offline" or blocks
 * work must read the three-state `machineOnlineStatusAtomFamily` or check sync.
 */
let _prevOnlineMachineIds: ReadonlySet<MachineId> = new Set();
export const onlineMachineIdsAtom = atom<ReadonlySet<MachineId>>((get) => {
  const realOnline = get(realOnlineMachineIdsAtom);
  const cloudOnline = get(alwaysOnlineCloudMachineIdsAtom);
  if (cloudOnline.size === 0) {
    if (setsEqual(realOnline, _prevOnlineMachineIds)) {
      return _prevOnlineMachineIds;
    }
    _prevOnlineMachineIds = realOnline;
    return realOnline;
  }
  const next = new Set(realOnline);
  for (const id of cloudOnline) {
    next.add(id);
  }
  if (setsEqual(next, _prevOnlineMachineIds)) {
    return _prevOnlineMachineIds;
  }
  _prevOnlineMachineIds = next;
  return next;
});

let _prevWakingCloudMachineIds: ReadonlySet<MachineId> = new Set();
export const wakingCloudMachineIdsAtom = atom<ReadonlySet<MachineId>>((get) => {
  const rawWaking = get(rawWakingCloudMachineIdsAtom);
  if (rawWaking.size === 0) {
    if (_prevWakingCloudMachineIds.size === 0) return _prevWakingCloudMachineIds;
    _prevWakingCloudMachineIds = new Set();
    return _prevWakingCloudMachineIds;
  }
  const realOnline = get(realOnlineMachineIdsAtom);
  const next = new Set<MachineId>();
  for (const id of rawWaking) {
    if (!realOnline.has(id)) {
      next.add(id);
    }
  }
  if (setsEqual(next, _prevWakingCloudMachineIds)) {
    return _prevWakingCloudMachineIds;
  }
  _prevWakingCloudMachineIds = next;
  return next;
});

const resourcesEqual = (
  a: LodyMachinePresenceResources | undefined,
  b: LodyMachinePresenceResources | undefined
): boolean => {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.cp === b.cp &&
    a.cc === b.cc &&
    a.mu === b.mu &&
    a.mt === b.mt &&
    a.df === b.df &&
    a.dt === b.dt
  );
};

const resourceMapsEqual = (
  a: ReadonlyMap<MachineId, LodyMachinePresenceResources>,
  b: ReadonlyMap<MachineId, LodyMachinePresenceResources>
): boolean => {
  if (a.size !== b.size) return false;
  for (const [id, left] of a) {
    if (!resourcesEqual(left, b.get(id))) {
      return false;
    }
  }
  return true;
};

let _prevOnlineMachineResources: ReadonlyMap<MachineId, LodyMachinePresenceResources> = new Map();
export const onlineMachineResourcesAtom = atom<
  ReadonlyMap<MachineId, LodyMachinePresenceResources>
>((get) => {
  const next = collectMachinePresenceResourcesFromPresence(
    get(lodyPresenceStatesAtom),
    get(lodyPresenceNowMsAtom)
  );
  if (resourceMapsEqual(next, _prevOnlineMachineResources)) {
    return _prevOnlineMachineResources;
  }
  _prevOnlineMachineResources = next;
  return next;
});

export const machinePresenceResourcesAtomFamily = atomFamily((machineId?: MachineId) =>
  selectAtom(
    onlineMachineResourcesAtom,
    (resources) => (machineId ? resources.get(machineId) : undefined),
    resourcesEqual
  )
);

/**
 * Machines to treat as online when a surface must give a yes/no answer, currently
 * Role availability and machine deletion. A synced room is authoritative. While
 * presence is unknown, a machine counts as online if this client saw it within
 * {@link MACHINE_RECENTLY_ONLINE_MS}; otherwise it counts as offline.
 */
let _prevPresumedOnlineMachineIds: ReadonlySet<MachineId> = new Set();
export const presumedOnlineMachineIdsAtom = atom<ReadonlySet<MachineId>>((get) => {
  const online = get(onlineMachineIdsAtom);
  if (get(lodyPresenceSyncStateAtom) === 'synced') {
    return online;
  }
  const nowMs = get(lodyPresenceNowMsAtom);
  const next = new Set(online);
  for (const [machineId, lastOnlineMs] of get(machineLastOnlineMsAtom)) {
    if (nowMs - lastOnlineMs <= MACHINE_RECENTLY_ONLINE_MS) {
      next.add(machineId);
    }
  }
  if (setsEqual(next, _prevPresumedOnlineMachineIds)) {
    return _prevPresumedOnlineMachineIds;
  }
  _prevPresumedOnlineMachineIds = next;
  return next;
});

export type MachineOnlineStatus = 'online' | 'offline' | 'unknown';

/**
 * Three-state machine liveness:
 * - 'online': fresh presence heartbeat seen.
 * - 'offline': presence transport is healthy and no fresh heartbeat exists.
 * - 'unknown': presence transport is not synced — do not claim the machine is
 *   offline in UI copy; we simply cannot see it.
 */
export const machineOnlineStatusAtomFamily = atomFamily((machineId?: MachineId) =>
  atom<MachineOnlineStatus>((get) => {
    if (!machineId) {
      return 'unknown';
    }
    if (get(onlineMachineIdsAtom).has(machineId)) {
      return 'online';
    }
    return get(lodyPresenceSyncStateAtom) === 'synced' ? 'offline' : 'unknown';
  })
);

const recordOnlineMachinesAtom = atom(null, (get, set) => {
  const online = get(realOnlineMachineIdsAtom);
  if (online.size === 0) return;
  const nowMs = get(lodyPresenceNowMsAtom);
  const next = new Map(get(machineLastOnlineMsAtom));
  for (const machineId of online) {
    next.set(machineId, nowMs);
  }
  set(machineLastOnlineMsAtom, next);
});

export const setLodyPresenceStatesAtom = atom(null, (_get, set, states: LodyPresenceStateMap) => {
  set(lodyPresenceNowMsAtom, getServerNow());
  set(lodyPresenceStatesAtom, states);
  set(recordOnlineMachinesAtom);
});

export const setDuplicateMachineIdsAtom = atom(
  null,
  (get, set, machineIds: ReadonlySet<MachineId>) => {
    if (!setsEqual(get(duplicateMachineIdsAtom), machineIds)) {
      set(duplicateMachineIdsAtom, machineIds);
    }
  }
);

export const setLodyPresenceNowMsAtom = atom(null, (_get, set, nowMs?: number) => {
  set(lodyPresenceNowMsAtom, nowMs ?? getServerNow());
  set(recordOnlineMachinesAtom);
});

export const setLodyPresenceSyncStateAtom = atom(null, (_get, set, state: RoomSyncState) => {
  set(lodyPresenceSyncStateAtom, state);
});

export const clearLodyPresenceStatesAtom = atom(null, (_get, set) => {
  set(lodyPresenceNowMsAtom, getServerNow());
  set(lodyPresenceStatesAtom, {});
  set(duplicateMachineIdsAtom, new Set<MachineId>());
  set(lodyPresenceSyncStateAtom, 'idle');
});
