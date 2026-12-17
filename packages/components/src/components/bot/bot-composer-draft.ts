import { BotReplyRefSchema, type BotReplyRef, type SessionId } from '@lody/shared';
import { z } from 'zod';

const coordinatorThreadDraftSchema = z.object({
  prompt: z.string(),
  subReplyTarget: BotReplyRefSchema.nullable().default(null),
});

export type BotThreadDraft = {
  prompt: string;
  subReplyTarget: BotReplyRef | null;
};

const EMPTY_COORDINATOR_THREAD_DRAFT: BotThreadDraft = {
  prompt: '',
  subReplyTarget: null,
};

const MAX_DRAFT_CACHE_ENTRIES = 100;

function setBoundedMapEntry<K, V>(map: Map<K, V>, key: K, value: V): void {
  if (!map.has(key) && map.size >= MAX_DRAFT_CACHE_ENTRIES) {
    const oldest = map.keys().next();
    if (!oldest.done) {
      map.delete(oldest.value);
    }
  }
  map.set(key, value);
}

type DraftSchema<V> = {
  safeParse(input: unknown): { success: true; data: V } | { success: false };
};

function createScopedDraftStore<K extends string, V>(options: {
  schema: DraftSchema<V>;
  empty: V;
  hasContent: (value: V) => boolean;
}) {
  const { schema, empty, hasContent } = options;
  const memoryCache = new Map<K, V>();
  const storageKeys = new Map<K, string>();

  return {
    read(memoryKey: K, storageKey: string | null): V {
      if (memoryCache.has(memoryKey)) {
        return memoryCache.get(memoryKey) ?? empty;
      }
      if (!storageKey || typeof localStorage === 'undefined') {
        return empty;
      }
      try {
        const raw = localStorage.getItem(storageKey);
        if (!raw) return empty;
        const parsed = schema.safeParse(JSON.parse(raw));
        if (!parsed.success) return empty;
        if (hasContent(parsed.data)) {
          setBoundedMapEntry(storageKeys, memoryKey, storageKey);
          setBoundedMapEntry(memoryCache, memoryKey, parsed.data);
        }
        return parsed.data;
      } catch {
        return empty;
      }
    },
    write(memoryKey: K, storageKey: string | null, value: V): void {
      const nonEmpty = hasContent(value);
      if (nonEmpty) {
        setBoundedMapEntry(memoryCache, memoryKey, value);
      } else {
        memoryCache.delete(memoryKey);
      }
      if (typeof localStorage === 'undefined') {
        return;
      }
      const resolvedKey = storageKey ?? storageKeys.get(memoryKey);
      if (!resolvedKey) {
        return;
      }
      try {
        if (nonEmpty) {
          if (storageKey) {
            setBoundedMapEntry(storageKeys, memoryKey, resolvedKey);
          }
          localStorage.setItem(resolvedKey, JSON.stringify(value));
        } else {
          localStorage.removeItem(resolvedKey);
          storageKeys.delete(memoryKey);
        }
      } catch {
        /** Ignore unavailable or quota-full storage while keeping in-memory state. */
      }
    },
    clear(): void {
      memoryCache.clear();
      storageKeys.clear();
    },
  };
}

const replyDraftStore = createScopedDraftStore<SessionId, BotReplyRef | null>({
  schema: BotReplyRefSchema,
  empty: null,
  hasContent: (reply) => reply !== null,
});

const threadDraftStore = createScopedDraftStore<string, BotThreadDraft>({
  schema: coordinatorThreadDraftSchema,
  empty: EMPTY_COORDINATOR_THREAD_DRAFT,
  hasContent: (draft) => Boolean(draft.prompt || draft.subReplyTarget),
});

export const botReplyDraftKey = (workspaceId: string, sessionId: string): string =>
  `lody:coordinatorReplyDraft:v1:${workspaceId}:${sessionId}`;

export const botThreadDraftKey = (
  workspaceId: string,
  coordinatorSessionId: string,
  threadRootId: string
): string =>
  `lody:coordinatorThreadDraft:v1:${workspaceId}:${coordinatorSessionId}:${threadRootId}`;

const toThreadMemoryKey = (coordinatorSessionId: string, threadRootId: string): string =>
  `${coordinatorSessionId}:${threadRootId}`;

/**
 * Read the pending reply-banner target for a coordinator conversation, falling
 * back to `localStorage` when the in-memory cache has not hydrated yet.
 */
export function readBotReplyDraft(
  workspaceId: string | null | undefined,
  sessionId: SessionId
): BotReplyRef | null {
  return replyDraftStore.read(
    sessionId,
    workspaceId ? botReplyDraftKey(workspaceId, sessionId) : null
  );
}

/**
 * Persist or clear the pending reply-banner target for a coordinator conversation.
 */
export function writeBotReplyDraft(
  workspaceId: string | null | undefined,
  sessionId: SessionId,
  reply: BotReplyRef | null
): void {
  replyDraftStore.write(
    sessionId,
    workspaceId ? botReplyDraftKey(workspaceId, sessionId) : null,
    reply
  );
}

/**
 * Read the unsent composer draft for a coordinator thread side-panel tab.
 */
export function readBotThreadDraft(
  workspaceId: string | null | undefined,
  coordinatorSessionId: SessionId,
  threadRootId: string
): BotThreadDraft {
  return threadDraftStore.read(
    toThreadMemoryKey(coordinatorSessionId, threadRootId),
    workspaceId ? botThreadDraftKey(workspaceId, coordinatorSessionId, threadRootId) : null
  );
}

/**
 * Persist or clear the unsent composer draft for a coordinator thread side-panel tab.
 */
export function writeBotThreadDraft(
  workspaceId: string | null | undefined,
  coordinatorSessionId: SessionId,
  threadRootId: string,
  draft: BotThreadDraft
): void {
  threadDraftStore.write(
    toThreadMemoryKey(coordinatorSessionId, threadRootId),
    workspaceId ? botThreadDraftKey(workspaceId, coordinatorSessionId, threadRootId) : null,
    draft
  );
}

/** Reset in-memory coordinator draft caches in tests to simulate a cold reload. */
export function evictBotComposerMemoryDraftsForTest(): void {
  replyDraftStore.clear();
  threadDraftStore.clear();
}
