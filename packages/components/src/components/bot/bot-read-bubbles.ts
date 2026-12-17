import { useCallback, useSyncExternalStore } from 'react';

const MAX_PERSISTED_READ_BUBBLE_KEYS = 1000;
const MAX_MEMORY_CACHE_ENTRIES = 100;
const EMPTY_READ_KEYS: ReadonlySet<string> = new Set();

const memoryCache = new Map<string, ReadonlySet<string>>();
const listenersBySession = new Map<string, Set<() => void>>();

function setMemoryCacheEntry(sessionId: string, keys: ReadonlySet<string>): void {
  if (!memoryCache.has(sessionId) && memoryCache.size >= MAX_MEMORY_CACHE_ENTRIES) {
    const oldest = memoryCache.keys().next();
    if (!oldest.done) {
      memoryCache.delete(oldest.value);
    }
  }
  memoryCache.set(sessionId, keys);
}

export const botReadBubblesStorageKey = (sessionId: string): string =>
  `lody:coordinatorReadBubbles:v1:${sessionId}`;

function notifySessionListeners(sessionId: string): void {
  const listeners = listenersBySession.get(sessionId);
  if (!listeners) return;
  for (const listener of listeners) {
    listener();
  }
}

function hydrateFromStorage(sessionId: string): ReadonlySet<string> {
  if (typeof localStorage === 'undefined') {
    return EMPTY_READ_KEYS;
  }
  try {
    const raw = localStorage.getItem(botReadBubblesStorageKey(sessionId));
    if (!raw) return EMPTY_READ_KEYS;
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return EMPTY_READ_KEYS;
    const keys = parsed.filter(
      (item): item is string => typeof item === 'string' && item.length > 0
    );
    return keys.length > 0 ? new Set(keys.slice(-MAX_PERSISTED_READ_BUBBLE_KEYS)) : EMPTY_READ_KEYS;
  } catch {
    return EMPTY_READ_KEYS;
  }
}

function persistToStorage(sessionId: string, keys: ReadonlySet<string>): void {
  if (typeof localStorage === 'undefined') return;
  const storageKey = botReadBubblesStorageKey(sessionId);
  try {
    if (keys.size === 0) {
      localStorage.removeItem(storageKey);
    } else {
      const serialized = Array.from(keys).slice(-MAX_PERSISTED_READ_BUBBLE_KEYS);
      localStorage.setItem(storageKey, JSON.stringify(serialized));
    }
  } catch {
    /** Ignore unavailable or quota-full storage while keeping in-memory state. */
  }
}

/**
 * Reads the persisted set of Bot bubble keys marked as read for a coordinator
 * session, caching the immutable `ReadonlySet` snapshot for `useSyncExternalStore`.
 */
export function readBotReadBubbleKeys(sessionId: string): ReadonlySet<string> {
  if (!sessionId) return EMPTY_READ_KEYS;
  const cached = memoryCache.get(sessionId);
  if (cached) return cached;
  const hydrated = hydrateFromStorage(sessionId);
  if (hydrated !== EMPTY_READ_KEYS || listenersBySession.has(sessionId)) {
    setMemoryCacheEntry(sessionId, hydrated);
  }
  return hydrated;
}

/**
 * Replaces and persists the read Bot bubble keys for a coordinator session.
 */
export function writeBotReadBubbleKeys(
  sessionId: string,
  keys: ReadonlySet<string>
): ReadonlySet<string> {
  if (!sessionId) return EMPTY_READ_KEYS;
  const trimmed =
    keys.size > MAX_PERSISTED_READ_BUBBLE_KEYS
      ? new Set(Array.from(keys).slice(-MAX_PERSISTED_READ_BUBBLE_KEYS))
      : keys.size === 0
        ? EMPTY_READ_KEYS
        : new Set(keys);
  if (trimmed === EMPTY_READ_KEYS && !listenersBySession.has(sessionId)) {
    memoryCache.delete(sessionId);
  } else {
    setMemoryCacheEntry(sessionId, trimmed);
  }
  persistToStorage(sessionId, trimmed);
  notifySessionListeners(sessionId);
  return trimmed;
}

/**
 * Toggles a single Bot bubble key between read and unread, returning the next
 * read state (`true` when now marked read, `false` when now unread).
 */
export function toggleBotReadBubbleKey(sessionId: string, bubbleKey: string): boolean {
  if (!sessionId || !bubbleKey) return false;
  const current = readBotReadBubbleKeys(sessionId);
  const next = new Set(current);
  const markedRead = !next.has(bubbleKey);
  if (markedRead) {
    next.add(bubbleKey);
  } else {
    next.delete(bubbleKey);
  }
  writeBotReadBubbleKeys(sessionId, next);
  return markedRead;
}

/**
 * Subscribes to read-bubble set mutations for a coordinator session.
 */
export function subscribeBotReadBubbles(sessionId: string, listener: () => void): () => void {
  if (!sessionId) return () => {};
  let listeners = listenersBySession.get(sessionId);
  if (!listeners) {
    listeners = new Set();
    listenersBySession.set(sessionId, listeners);
  }
  listeners.add(listener);
  return () => {
    listeners?.delete(listener);
    if (listeners && listeners.size === 0) {
      listenersBySession.delete(sessionId);
      if (memoryCache.get(sessionId) === EMPTY_READ_KEYS) {
        memoryCache.delete(sessionId);
      }
    }
  };
}

/**
 * Reactive store hook for Bot read-bubble state shared across the main Bot
 * stream and any open thread panel for the same session.
 */
export function useBotReadBubbles(sessionId: string | null | undefined): {
  readBubbleKeys: ReadonlySet<string>;
  toggleBubbleRead: (bubbleKey: string) => boolean;
} {
  const normalizedSessionId = sessionId ?? '';
  const subscribe = useCallback(
    (listener: () => void) => subscribeBotReadBubbles(normalizedSessionId, listener),
    [normalizedSessionId]
  );
  const getSnapshot = useCallback(
    () => readBotReadBubbleKeys(normalizedSessionId),
    [normalizedSessionId]
  );
  const readBubbleKeys = useSyncExternalStore(subscribe, getSnapshot, () => EMPTY_READ_KEYS);
  const toggleBubbleRead = useCallback(
    (bubbleKey: string) => toggleBotReadBubbleKey(normalizedSessionId, bubbleKey),
    [normalizedSessionId]
  );
  return { readBubbleKeys, toggleBubbleRead };
}

/**
 * A contiguous run of read Bot bubbles is expanded only when every bubble in
 * the run is in the expanded set. Marking an adjacent bubble read therefore
 * collapses the merged run immediately, while unreading one bubble inside an
 * expanded run keeps the remaining read runs open.
 */
export function isBotReadGroupExpanded(
  bubbleKeys: readonly string[],
  expandedKeys: ReadonlySet<string> | undefined
): boolean {
  if (!expandedKeys || bubbleKeys.length === 0) return false;
  return bubbleKeys.every((key) => expandedKeys.has(key));
}

/**
 * Computes the next expanded-key set after toggling a read-group header.
 */
export function toggleBotReadGroupExpanded(
  prevExpanded: ReadonlySet<string>,
  bubbleKeys: readonly string[],
  nextExpanded: boolean
): ReadonlySet<string> {
  const next = new Set(prevExpanded);
  for (const key of bubbleKeys) {
    if (nextExpanded) {
      next.add(key);
    } else {
      next.delete(key);
    }
  }
  return next;
}

/**
 * Clears in-memory read-bubble cache entries (for unit tests).
 */
export function resetBotReadBubblesCacheForTest(): void {
  memoryCache.clear();
  listenersBySession.clear();
}
