import {
  applyBotAvatarsFlockEvents,
  applyBotCollabHistoryFlockEvents,
  applyBotRequestsFlockEvents,
  applyBotWorkItemFlockEvents,
  getBotAvatarsFlockDocId,
  getBotRequestsFlockDocId,
  getBotStateFlockDocId,
  readAllBotRequestsByBotFromFlock,
  readBotAvatarsFromFlock,
  readBotCollabHistoryFromBotFlock,
  readBotWorkItemsFromBotFlock,
  type BotAvatarRow,
  type BotCollabRequestDoc,
  type BotFlockReadable,
  type BotFlockScanRow,
  type BotId,
  type BotWorkItemDoc,
} from '@lody/shared';
import type { WorkspaceRuntime } from '@/atoms/runtime';

type SharedFlockRoomEntry<TSnapshot> = {
  refCount: number;
  inFlight: boolean;
  retryDelay: number;
  retryTimer?: ReturnType<typeof setTimeout>;
  cancelled: boolean;
  loaded: boolean;
  snapshot: TSnapshot;
  listeners: Set<(snapshot: TSnapshot) => void>;
  teardown: Set<() => void>;
};

interface SharedFlockRoomSpec<TSnapshot> {
  readonly label: string;
  readonly empty: TSnapshot;
  readonly read: (flock: BotFlockReadable) => TSnapshot;
  readonly applyEvents: (previous: TSnapshot, events: readonly BotFlockScanRow[]) => TSnapshot;
}

/**
 * Shared ref-counted lazy Flock room registry keyed by `(runtime, docId)`.
 *
 * Each room opens only when at least one UI surface actively subscribes to it,
 * joins the Loro room for live updates, refreshes wholesale after the initial
 * remote sync, and tears down completely when its last subscriber unmounts.
 */
function createKeyedSharedFlockRoomRegistry<TSnapshot>(spec: SharedFlockRoomSpec<TSnapshot>) {
  const byRuntime = new WeakMap<WorkspaceRuntime, Map<string, SharedFlockRoomEntry<TSnapshot>>>();

  const getRuntimeMap = (runtime: WorkspaceRuntime) => {
    let map = byRuntime.get(runtime);
    if (!map) {
      map = new Map();
      byRuntime.set(runtime, map);
    }
    return map;
  };

  const emit = (entry: SharedFlockRoomEntry<TSnapshot>, next: TSnapshot) => {
    if (entry.loaded && entry.snapshot === next) return;
    entry.loaded = true;
    entry.snapshot = next;
    for (const listener of entry.listeners) {
      listener(next);
    }
  };

  const start = (
    runtime: WorkspaceRuntime,
    docId: string,
    entry: SharedFlockRoomEntry<TSnapshot>
  ) => {
    if (entry.cancelled || entry.inFlight) return;
    clearTimeout(entry.retryTimer);
    entry.inFlight = true;
    void (async () => {
      try {
        const handle = await runtime.repo.openFlockDoc(docId);
        if (entry.cancelled) return;
        emit(entry, spec.read(handle.flock));

        const unsubscribe = handle.flock.subscribe((batch) => {
          if (entry.cancelled) return;
          const events = (batch as { events?: BotFlockScanRow[] }).events ?? [];
          if (events.length > 0) {
            emit(entry, spec.applyEvents(entry.snapshot, events));
          }
        });
        entry.teardown.add(unsubscribe);

        const subscription = await handle.joinRoom();
        if (entry.cancelled) {
          subscription.unsubscribe();
          return;
        }
        entry.teardown.add(() => subscription.unsubscribe());
        await subscription.firstSyncedWithRemote;
        if (entry.cancelled) return;

        emit(entry, spec.read(handle.flock));
      } catch (error) {
        if (entry.cancelled) return;
        console.error(`Failed to sync ${spec.label} (${docId})`, error);
        if (!entry.loaded) {
          entry.retryTimer = setTimeout(() => start(runtime, docId, entry), entry.retryDelay);
          entry.retryDelay = Math.min(entry.retryDelay * 2, 30_000);
        }
      } finally {
        entry.inFlight = false;
      }
    })();
  };

  return {
    empty: spec.empty,
    peek(runtime: WorkspaceRuntime | null, docId: string | null): TSnapshot | null {
      if (!runtime || !docId) return null;
      return byRuntime.get(runtime)?.get(docId)?.snapshot ?? null;
    },
    acquire(
      runtime: WorkspaceRuntime,
      docId: string,
      listener: (snapshot: TSnapshot) => void
    ): { snapshot: TSnapshot; release: () => void } {
      const runtimeMap = getRuntimeMap(runtime);
      let entry = runtimeMap.get(docId);
      if (!entry) {
        entry = {
          refCount: 0,
          inFlight: false,
          retryDelay: 1_000,
          cancelled: false,
          loaded: false,
          snapshot: spec.empty,
          listeners: new Set(),
          teardown: new Set(),
        };
        runtimeMap.set(docId, entry);
        start(runtime, docId, entry);
      }

      const joined = entry;
      joined.refCount += 1;
      joined.listeners.add(listener);

      let released = false;
      return {
        snapshot: joined.snapshot,
        release: () => {
          if (released) return;
          released = true;
          joined.listeners.delete(listener);
          joined.refCount -= 1;
          if (joined.refCount > 0) return;
          joined.cancelled = true;
          clearTimeout(joined.retryTimer);
          if (runtimeMap.get(docId) === joined) {
            runtimeMap.delete(docId);
          }
          for (const stop of joined.teardown) {
            stop();
          }
          joined.teardown.clear();
        },
      };
    },
  };
}

export const EMPTY_BOT_WORK_ITEMS: Readonly<Record<string, BotWorkItemDoc>> = Object.freeze({});
export const EMPTY_BOT_REQUESTS_BY_BOT: Readonly<
  Record<string, Readonly<Record<string, BotCollabRequestDoc>>>
> = Object.freeze({});
export const EMPTY_BOT_AVATAR_ROWS: Readonly<Record<string, BotAvatarRow>> = Object.freeze({});

export const EMPTY_BOT_REQUESTS: Readonly<Record<string, BotCollabRequestDoc>> = Object.freeze({});

/** Everything in one Bot's private state Flock, so each room is joined once. */
type BotStateSnapshot = {
  readonly workItems: Readonly<Record<string, BotWorkItemDoc>>;
  /** The owner's own copy of settled requests they sent or received. */
  readonly collabHistory: Readonly<Record<string, BotCollabRequestDoc>>;
};

const botStateRooms = createKeyedSharedFlockRoomRegistry<BotStateSnapshot>({
  label: 'bot state flock',
  empty: Object.freeze({ workItems: EMPTY_BOT_WORK_ITEMS, collabHistory: EMPTY_BOT_REQUESTS }),
  read: (flock) => ({
    workItems: readBotWorkItemsFromBotFlock(flock),
    collabHistory: readBotCollabHistoryFromBotFlock(flock),
  }),
  applyEvents: (previous, events) => {
    const workItems = applyBotWorkItemFlockEvents(previous.workItems, events);
    const collabHistory = applyBotCollabHistoryFlockEvents(previous.collabHistory, events);
    return workItems === previous.workItems && collabHistory === previous.collabHistory
      ? previous
      : { workItems, collabHistory };
  },
});

const collabRequestsRooms = createKeyedSharedFlockRoomRegistry<
  Readonly<Record<string, Readonly<Record<string, BotCollabRequestDoc>>>>
>({
  label: 'bot collaboration requests flock',
  empty: EMPTY_BOT_REQUESTS_BY_BOT,
  read: readAllBotRequestsByBotFromFlock,
  applyEvents: applyBotRequestsFlockEvents,
});

const avatarsRooms = createKeyedSharedFlockRoomRegistry<Readonly<Record<string, BotAvatarRow>>>({
  label: 'bot avatars flock',
  empty: EMPTY_BOT_AVATAR_ROWS,
  read: readBotAvatarsFromFlock,
  applyEvents: applyBotAvatarsFlockEvents,
});

export function peekBotWorkItemsRoom(
  runtime: WorkspaceRuntime | null,
  botId: BotId | null | undefined
): Readonly<Record<string, BotWorkItemDoc>> | null {
  if (!runtime || !botId) return null;
  return (
    botStateRooms.peek(runtime, getBotStateFlockDocId(runtime.workspaceId, botId))?.workItems ??
    null
  );
}

export function acquireBotWorkItemsRoom(
  runtime: WorkspaceRuntime,
  botId: BotId,
  listener: (items: Readonly<Record<string, BotWorkItemDoc>>) => void
) {
  let current: Readonly<Record<string, BotWorkItemDoc>> | null = null;
  const lease = botStateRooms.acquire(
    runtime,
    getBotStateFlockDocId(runtime.workspaceId, botId),
    ({ workItems }) => {
      if (current === workItems) return;
      current = workItems;
      listener(workItems);
    }
  );
  current = lease.snapshot.workItems;
  return { snapshot: lease.snapshot.workItems, release: lease.release };
}

export function peekBotCollabHistoryRoom(
  runtime: WorkspaceRuntime | null,
  primaryBotId: BotId | null | undefined
): Readonly<Record<string, BotCollabRequestDoc>> | null {
  if (!runtime || !primaryBotId) return null;
  return (
    botStateRooms.peek(runtime, getBotStateFlockDocId(runtime.workspaceId, primaryBotId))
      ?.collabHistory ?? null
  );
}

/** One person's saved requests, read from their own Primary Bot's state. */
export function acquireBotCollabHistoryRoom(
  runtime: WorkspaceRuntime,
  primaryBotId: BotId,
  listener: (history: Readonly<Record<string, BotCollabRequestDoc>>) => void
) {
  const lease = botStateRooms.acquire(
    runtime,
    getBotStateFlockDocId(runtime.workspaceId, primaryBotId),
    ({ collabHistory }) => listener(collabHistory)
  );
  return { snapshot: lease.snapshot.collabHistory, release: lease.release };
}

export function peekBotRequestsRoom(
  runtime: WorkspaceRuntime | null
): Readonly<Record<string, Readonly<Record<string, BotCollabRequestDoc>>>> | null {
  if (!runtime) return null;
  return collabRequestsRooms.peek(runtime, getBotRequestsFlockDocId(runtime.workspaceId));
}

export function acquireBotRequestsRoom(
  runtime: WorkspaceRuntime,
  listener: (
    requestsByBot: Readonly<Record<string, Readonly<Record<string, BotCollabRequestDoc>>>>
  ) => void
) {
  return collabRequestsRooms.acquire(
    runtime,
    getBotRequestsFlockDocId(runtime.workspaceId),
    listener
  );
}

export function peekBotAvatarsRoom(
  runtime: WorkspaceRuntime | null
): Readonly<Record<string, BotAvatarRow>> | null {
  if (!runtime) return null;
  return avatarsRooms.peek(runtime, getBotAvatarsFlockDocId(runtime.workspaceId));
}

export function acquireBotAvatarsRoom(
  runtime: WorkspaceRuntime,
  listener: (avatars: Readonly<Record<string, BotAvatarRow>>) => void
) {
  return avatarsRooms.acquire(runtime, getBotAvatarsFlockDocId(runtime.workspaceId), listener);
}
