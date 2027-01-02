import {
  applyBotAvatarsFlockEvents,
  applyBotBoardFlockEvents,
  applyBotChatFlockEvents,
  applyBotCollabHistoryFlockEvents,
  applyBotInboxCardFlockEvents,
  applyBotRequestsFlockEvents,
  applyBotTicketFlockEvents,
  applyBotWorkItemFlockEvents,
  getBotAvatarsFlockDocId,
  getBotChatsFlockDocId,
  getBotInboxFlockDocId,
  getBotRequestsFlockDocId,
  getBotStateFlockDocId,
  readAllBotRequestsByBotFromFlock,
  readBotAvatarsFromFlock,
  readBotBoardsFromBotFlock,
  readBotChatsFromFlock,
  readBotCollabHistoryFromBotFlock,
  readBotInboxCardsFromFlock,
  readBotTicketsFromBotFlock,
  readBotWorkItemsFromBotFlock,
  type BotAvatarRow,
  type BotBoardDoc,
  type BotChatDoc,
  type BotCollabRequestDoc,
  type BotFlockReadable,
  type BotFlockScanRow,
  type BotId,
  type BotInboxCardDoc,
  type BotTicketDoc,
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
  syncedWithRemote: boolean;
  snapshot: TSnapshot;
  listeners: Set<() => void>;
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
      listener();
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

        entry.syncedWithRemote = true;
        entry.retryDelay = 1_000;
        emit(entry, spec.read(handle.flock));
      } catch (error) {
        if (entry.cancelled) return;
        console.error(`Failed to sync ${spec.label} (${docId})`, error);
        if (!entry.syncedWithRemote) {
          entry.retryTimer = setTimeout(() => start(runtime, docId, entry), entry.retryDelay);
          entry.retryDelay = Math.min(entry.retryDelay * 2, 30_000);
        }
      } finally {
        entry.inFlight = false;
      }
    })();
  };

  return {
    /** The room's latest value, or the empty one while nothing subscribes to it. */
    peek: (runtime: WorkspaceRuntime, docId: string): TSnapshot =>
      byRuntime.get(runtime)?.get(docId)?.snapshot ?? spec.empty,
    /** Keeps the room open until the returned release runs. */
    subscribe(runtime: WorkspaceRuntime, docId: string, listener: () => void): () => void {
      const runtimeMap = getRuntimeMap(runtime);
      let entry = runtimeMap.get(docId);
      if (!entry) {
        entry = {
          refCount: 0,
          inFlight: false,
          retryDelay: 1_000,
          cancelled: false,
          loaded: false,
          syncedWithRemote: false,
          snapshot: spec.empty,
          listeners: new Set(),
          teardown: new Set(),
        };
        runtimeMap.set(docId, entry);
        start(runtime, docId, entry);
      }

      const joined = entry;
      // Its own identity, so one callback subscribed twice still counts twice.
      const notify = () => listener();
      joined.refCount += 1;
      joined.listeners.add(notify);

      let released = false;
      return () => {
        if (released) return;
        released = true;
        joined.listeners.delete(notify);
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
      };
    },
  };
}

export const EMPTY_BOT_WORK_ITEMS: Readonly<Record<string, BotWorkItemDoc>> = Object.freeze({});
export const EMPTY_BOT_REQUESTS_BY_BOT: Readonly<
  Record<string, Readonly<Record<string, BotCollabRequestDoc>>>
> = Object.freeze({});
export const EMPTY_BOT_AVATAR_ROWS: Readonly<Record<string, BotAvatarRow>> = Object.freeze({});
export const EMPTY_BOT_INBOX_CARDS: Readonly<Record<string, BotInboxCardDoc>> = Object.freeze({});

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

export const EMPTY_BOT_BOARDS: Readonly<Record<string, BotBoardDoc>> = Object.freeze({});
export const EMPTY_BOT_TICKETS: Readonly<Record<string, BotTicketDoc>> = Object.freeze({});
const EMPTY_BOT_CHATS: Readonly<Record<string, BotChatDoc>> = Object.freeze({});

const botChatsRooms = createKeyedSharedFlockRoomRegistry<Readonly<Record<string, BotChatDoc>>>({
  label: 'bot chats flock',
  empty: EMPTY_BOT_CHATS,
  read: readBotChatsFromFlock,
  applyEvents: applyBotChatFlockEvents,
});

const boardsRooms = createKeyedSharedFlockRoomRegistry<Readonly<Record<string, BotBoardDoc>>>({
  label: 'bot boards flock',
  empty: EMPTY_BOT_BOARDS,
  read: readBotBoardsFromBotFlock,
  applyEvents: applyBotBoardFlockEvents,
});

const ticketsRooms = createKeyedSharedFlockRoomRegistry<Readonly<Record<string, BotTicketDoc>>>({
  label: 'bot tickets flock',
  empty: EMPTY_BOT_TICKETS,
  read: readBotTicketsFromBotFlock,
  applyEvents: applyBotTicketFlockEvents,
});

const inboxCardsRooms = createKeyedSharedFlockRoomRegistry<
  Readonly<Record<string, BotInboxCardDoc>>
>({
  label: 'bot inbox flock',
  empty: EMPTY_BOT_INBOX_CARDS,
  read: readBotInboxCardsFromFlock,
  applyEvents: applyBotInboxCardFlockEvents,
});

/**
 * One lazily opened Bot room, readable at any time. Subscribing is what opens it, and the
 * snapshot keeps its identity while its content is unchanged, so it can back
 * `useSyncExternalStore` directly.
 */
export type BotRoom<TSnapshot> = {
  readonly subscribe: (listener: () => void) => () => void;
  readonly getSnapshot: () => TSnapshot;
};

const botStateRoom = <TPart>(
  runtime: WorkspaceRuntime,
  botId: BotId,
  select: (state: BotStateSnapshot) => TPart
): BotRoom<TPart> => {
  const docId = getBotStateFlockDocId(runtime.workspaceId, botId);
  return {
    subscribe: (listener) => botStateRooms.subscribe(runtime, docId, listener),
    getSnapshot: () => select(botStateRooms.peek(runtime, docId)),
  };
};

export const botWorkItemsRoom = (runtime: WorkspaceRuntime, botId: BotId) =>
  botStateRoom(runtime, botId, (state) => state.workItems);

/** One person's saved requests, read from their own Primary Bot's state. */
export const botCollabHistoryRoom = (runtime: WorkspaceRuntime, primaryBotId: BotId) =>
  botStateRoom(runtime, primaryBotId, (state) => state.collabHistory);

export const botRequestsRoom = (
  runtime: WorkspaceRuntime
): BotRoom<Readonly<Record<string, Readonly<Record<string, BotCollabRequestDoc>>>>> => {
  const docId = getBotRequestsFlockDocId(runtime.workspaceId);
  return {
    subscribe: (listener) => collabRequestsRooms.subscribe(runtime, docId, listener),
    getSnapshot: () => collabRequestsRooms.peek(runtime, docId),
  };
};

export function peekBotInboxRoom(
  runtime: WorkspaceRuntime | null,
  userId: string | null | undefined
): Readonly<Record<string, BotInboxCardDoc>> | null {
  if (!runtime || !userId?.trim()) return null;
  return inboxCardsRooms.peek(runtime, getBotInboxFlockDocId(runtime.workspaceId, userId));
}

export function acquireBotInboxRoom(
  runtime: WorkspaceRuntime,
  userId: string,
  listener: (cards: Readonly<Record<string, BotInboxCardDoc>>) => void
) {
  const docId = getBotInboxFlockDocId(runtime.workspaceId, userId);
  const release = inboxCardsRooms.subscribe(runtime, docId, () => {
    listener(inboxCardsRooms.peek(runtime, docId));
  });
  return { snapshot: inboxCardsRooms.peek(runtime, docId), release };
}

export const botAvatarsRoom = (
  runtime: WorkspaceRuntime
): BotRoom<Readonly<Record<string, BotAvatarRow>>> => {
  const docId = getBotAvatarsFlockDocId(runtime.workspaceId);
  return {
    subscribe: (listener) => avatarsRooms.subscribe(runtime, docId, listener),
    getSnapshot: () => avatarsRooms.peek(runtime, docId),
  };
};

export const botBoardsRoom = (
  runtime: WorkspaceRuntime,
  botId: BotId
): BotRoom<Readonly<Record<string, BotBoardDoc>>> => {
  const docId = getBotStateFlockDocId(runtime.workspaceId, botId);
  return {
    subscribe: (listener) => boardsRooms.subscribe(runtime, docId, listener),
    getSnapshot: () => boardsRooms.peek(runtime, docId),
  };
};

export const botTicketsRoom = (
  runtime: WorkspaceRuntime,
  botId: BotId
): BotRoom<Readonly<Record<string, BotTicketDoc>>> => {
  const docId = getBotStateFlockDocId(runtime.workspaceId, botId);
  return {
    subscribe: (listener) => ticketsRooms.subscribe(runtime, docId, listener),
    getSnapshot: () => ticketsRooms.peek(runtime, docId),
  };
};

export function peekBotBoardsRoom(
  runtime: WorkspaceRuntime | null,
  botId: BotId | null | undefined
): Readonly<Record<string, BotBoardDoc>> | null {
  if (!runtime || !botId) return null;
  return boardsRooms.peek(runtime, getBotStateFlockDocId(runtime.workspaceId, botId));
}

export function acquireBotBoardsRoom(
  runtime: WorkspaceRuntime,
  botId: BotId,
  listener: (boards: Readonly<Record<string, BotBoardDoc>>) => void
) {
  const docId = getBotStateFlockDocId(runtime.workspaceId, botId);
  const release = boardsRooms.subscribe(runtime, docId, () => {
    listener(boardsRooms.peek(runtime, docId));
  });
  return { snapshot: boardsRooms.peek(runtime, docId), release };
}

export function peekBotTicketsRoom(
  runtime: WorkspaceRuntime | null,
  botId: BotId | null | undefined
): Readonly<Record<string, BotTicketDoc>> | null {
  if (!runtime || !botId) return null;
  return ticketsRooms.peek(runtime, getBotStateFlockDocId(runtime.workspaceId, botId));
}

export function acquireBotTicketsRoom(
  runtime: WorkspaceRuntime,
  botId: BotId,
  listener: (tickets: Readonly<Record<string, BotTicketDoc>>) => void
) {
  const docId = getBotStateFlockDocId(runtime.workspaceId, botId);
  const release = ticketsRooms.subscribe(runtime, docId, () => {
    listener(ticketsRooms.peek(runtime, docId));
  });
  return { snapshot: ticketsRooms.peek(runtime, docId), release };
}

export function peekBotChatsRoom(
  runtime: WorkspaceRuntime | null
): Readonly<Record<string, BotChatDoc>> | null {
  if (!runtime) return null;
  return botChatsRooms.peek(runtime, getBotChatsFlockDocId(runtime.workspaceId));
}

export function acquireBotChatsRoom(
  runtime: WorkspaceRuntime,
  listener: (chats: Readonly<Record<string, BotChatDoc>>) => void
) {
  const docId = getBotChatsFlockDocId(runtime.workspaceId);
  const release = botChatsRooms.subscribe(runtime, docId, () => {
    listener(botChatsRooms.peek(runtime, docId));
  });
  return { snapshot: botChatsRooms.peek(runtime, docId), release };
}
