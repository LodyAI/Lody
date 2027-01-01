import { useCallback, useSyncExternalStore } from 'react';

const BOT_COLLAB_DISMISSED_STORAGE_KEY_PREFIX = 'lody:botCollabDismissed:v1:';
const MAX_DISMISSED_COLLAB_IDS = 500;
const MAX_DISMISSED_COLLAB_BOTS = 50;
const EMPTY_DISMISSED_IDS: ReadonlySet<string> = new Set();

const dismissedMemoryCache = new Map<string, ReadonlySet<string>>();
const dismissedListenersByBot = new Map<string, Set<() => void>>();

const botCollabDismissedStorageKey = (botId: string): string =>
  `${BOT_COLLAB_DISMISSED_STORAGE_KEY_PREFIX}${botId}`;

function setDismissedCacheEntry(botId: string, ids: ReadonlySet<string>): void {
  if (!dismissedMemoryCache.has(botId) && dismissedMemoryCache.size >= MAX_DISMISSED_COLLAB_BOTS) {
    const oldest = dismissedMemoryCache.keys().next();
    if (!oldest.done) {
      dismissedMemoryCache.delete(oldest.value);
    }
  }
  dismissedMemoryCache.set(botId, ids);
}

function hydrateDismissedFromStorage(botId: string): ReadonlySet<string> {
  if (typeof localStorage === 'undefined') return EMPTY_DISMISSED_IDS;
  try {
    const raw = localStorage.getItem(botCollabDismissedStorageKey(botId));
    if (!raw) return EMPTY_DISMISSED_IDS;
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return EMPTY_DISMISSED_IDS;
    const ids = parsed.filter(
      (item): item is string => typeof item === 'string' && item.length > 0
    );
    return ids.length > 0 ? new Set(ids.slice(-MAX_DISMISSED_COLLAB_IDS)) : EMPTY_DISMISSED_IDS;
  } catch {
    return EMPTY_DISMISSED_IDS;
  }
}

function persistDismissedToStorage(botId: string, ids: ReadonlySet<string>): void {
  if (typeof localStorage === 'undefined') return;
  const storageKey = botCollabDismissedStorageKey(botId);
  try {
    if (ids.size === 0) {
      localStorage.removeItem(storageKey);
    } else {
      localStorage.setItem(
        storageKey,
        JSON.stringify(Array.from(ids).slice(-MAX_DISMISSED_COLLAB_IDS))
      );
    }
  } catch {
    /** Ignore unavailable or quota-full storage while keeping in-memory state. */
  }
}

function readDismissedBotCollabIds(botId: string): ReadonlySet<string> {
  if (!botId) return EMPTY_DISMISSED_IDS;
  const cached = dismissedMemoryCache.get(botId);
  if (cached) return cached;
  const hydrated = hydrateDismissedFromStorage(botId);
  if (hydrated !== EMPTY_DISMISSED_IDS || dismissedListenersByBot.has(botId)) {
    setDismissedCacheEntry(botId, hydrated);
  }
  return hydrated;
}

function dismissBotCollabRequests(
  botId: string,
  requestIds: readonly string[]
): ReadonlySet<string> {
  if (!botId) return EMPTY_DISMISSED_IDS;
  const current = readDismissedBotCollabIds(botId);
  let changed = false;
  const next = new Set(current);
  for (const id of requestIds) {
    const trimmed = id.trim();
    if (!trimmed || next.has(trimmed)) continue;
    next.add(trimmed);
    changed = true;
  }
  if (!changed) return current;
  const trimmedSet =
    next.size > MAX_DISMISSED_COLLAB_IDS
      ? new Set(Array.from(next).slice(-MAX_DISMISSED_COLLAB_IDS))
      : next;
  setDismissedCacheEntry(botId, trimmedSet);
  persistDismissedToStorage(botId, trimmedSet);
  const listeners = dismissedListenersByBot.get(botId);
  if (listeners) {
    for (const listener of listeners) {
      listener();
    }
  }
  return trimmedSet;
}

function subscribeBotCollabDismissed(botId: string, listener: () => void): () => void {
  if (!botId) return () => {};
  let listeners = dismissedListenersByBot.get(botId);
  if (!listeners) {
    listeners = new Set();
    dismissedListenersByBot.set(botId, listeners);
  }
  listeners.add(listener);
  return () => {
    listeners?.delete(listener);
    if (listeners && listeners.size === 0) {
      dismissedListenersByBot.delete(botId);
      if (dismissedMemoryCache.get(botId) === EMPTY_DISMISSED_IDS) {
        dismissedMemoryCache.delete(botId);
      }
    }
  };
}

/**
 * Bounded per-Bot store of colleague collaboration request IDs that the user
 * has confirmed/hidden from the Bot Task Board (and passive outgoing Inbox
 * notices), persisted in `localStorage` without mutating the shared two-party
 * Workspace Flock `botRequest` row.
 */
export function useBotCollabDismissed(botId: string | null | undefined): {
  dismissedIds: ReadonlySet<string>;
  dismissRequests: (requestIds: readonly string[]) => void;
} {
  const normalizedBotId = botId ?? '';
  const subscribe = useCallback(
    (listener: () => void) => subscribeBotCollabDismissed(normalizedBotId, listener),
    [normalizedBotId]
  );
  const getSnapshot = useCallback(
    () => readDismissedBotCollabIds(normalizedBotId),
    [normalizedBotId]
  );
  const dismissedIds = useSyncExternalStore(subscribe, getSnapshot, () => EMPTY_DISMISSED_IDS);
  const dismissRequests = useCallback(
    (requestIds: readonly string[]) => {
      dismissBotCollabRequests(normalizedBotId, requestIds);
    },
    [normalizedBotId]
  );
  return { dismissedIds, dismissRequests };
}
