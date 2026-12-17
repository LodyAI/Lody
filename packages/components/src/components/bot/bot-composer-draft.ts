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

const replyDraftMemoryCache = new Map<SessionId, BotReplyRef | null>();
const replyDraftStorageKeys = new Map<SessionId, string>();
const threadDraftMemoryCache = new Map<string, BotThreadDraft>();
const threadDraftStorageKeys = new Map<string, string>();

function setBoundedMapEntry<K, V>(map: Map<K, V>, key: K, value: V): void {
  if (!map.has(key) && map.size >= MAX_DRAFT_CACHE_ENTRIES) {
    const oldest = map.keys().next();
    if (!oldest.done) {
      map.delete(oldest.value);
    }
  }
  map.set(key, value);
}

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
  if (replyDraftMemoryCache.has(sessionId)) {
    return replyDraftMemoryCache.get(sessionId) ?? null;
  }
  if (!workspaceId || typeof localStorage === 'undefined') {
    return null;
  }
  const key = botReplyDraftKey(workspaceId, sessionId);
  try {
    const raw = localStorage.getItem(key);
    if (!raw) {
      return null;
    }
    const parsed = BotReplyRefSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) {
      return null;
    }
    setBoundedMapEntry(replyDraftStorageKeys, sessionId, key);
    setBoundedMapEntry(replyDraftMemoryCache, sessionId, parsed.data);
    return parsed.data;
  } catch {
    return null;
  }
}

/**
 * Persist or clear the pending reply-banner target for a coordinator conversation.
 */
export function writeBotReplyDraft(
  workspaceId: string | null | undefined,
  sessionId: SessionId,
  reply: BotReplyRef | null
): void {
  if (reply) {
    setBoundedMapEntry(replyDraftMemoryCache, sessionId, reply);
  } else {
    replyDraftMemoryCache.delete(sessionId);
  }
  if (typeof localStorage === 'undefined') {
    return;
  }
  const key = workspaceId
    ? botReplyDraftKey(workspaceId, sessionId)
    : replyDraftStorageKeys.get(sessionId);
  if (!key) {
    return;
  }
  try {
    if (reply) {
      if (workspaceId) {
        setBoundedMapEntry(replyDraftStorageKeys, sessionId, key);
      }
      localStorage.setItem(key, JSON.stringify(reply));
    } else {
      localStorage.removeItem(key);
      replyDraftStorageKeys.delete(sessionId);
    }
  } catch {
    /** Ignore unavailable or quota-full storage while keeping in-memory state. */
  }
}

/**
 * Read the unsent composer draft for a coordinator thread side-panel tab.
 */
export function readBotThreadDraft(
  workspaceId: string | null | undefined,
  coordinatorSessionId: SessionId,
  threadRootId: string
): BotThreadDraft {
  const memoryKey = toThreadMemoryKey(coordinatorSessionId, threadRootId);
  const cached = threadDraftMemoryCache.get(memoryKey);
  if (cached) {
    return cached;
  }
  if (!workspaceId || typeof localStorage === 'undefined') {
    return EMPTY_COORDINATOR_THREAD_DRAFT;
  }
  const storageKey = botThreadDraftKey(workspaceId, coordinatorSessionId, threadRootId);
  try {
    const raw = localStorage.getItem(storageKey);
    if (!raw) {
      return EMPTY_COORDINATOR_THREAD_DRAFT;
    }
    const parsed = coordinatorThreadDraftSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) {
      return EMPTY_COORDINATOR_THREAD_DRAFT;
    }
    const draft: BotThreadDraft = {
      prompt: parsed.data.prompt,
      subReplyTarget: parsed.data.subReplyTarget,
    };
    if (draft.prompt || draft.subReplyTarget) {
      setBoundedMapEntry(threadDraftStorageKeys, memoryKey, storageKey);
      setBoundedMapEntry(threadDraftMemoryCache, memoryKey, draft);
    }
    return draft;
  } catch {
    return EMPTY_COORDINATOR_THREAD_DRAFT;
  }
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
  const memoryKey = toThreadMemoryKey(coordinatorSessionId, threadRootId);
  const hasContent = Boolean(draft.prompt || draft.subReplyTarget);
  if (hasContent) {
    setBoundedMapEntry(threadDraftMemoryCache, memoryKey, draft);
  } else {
    threadDraftMemoryCache.delete(memoryKey);
  }
  if (typeof localStorage === 'undefined') {
    return;
  }
  const storageKey = workspaceId
    ? botThreadDraftKey(workspaceId, coordinatorSessionId, threadRootId)
    : threadDraftStorageKeys.get(memoryKey);
  if (!storageKey) {
    return;
  }
  try {
    if (hasContent) {
      if (workspaceId) {
        setBoundedMapEntry(threadDraftStorageKeys, memoryKey, storageKey);
      }
      localStorage.setItem(storageKey, JSON.stringify(draft));
    } else {
      localStorage.removeItem(storageKey);
      threadDraftStorageKeys.delete(memoryKey);
    }
  } catch {
    /** Ignore unavailable or quota-full storage while keeping in-memory state. */
  }
}

/** Reset in-memory coordinator draft caches in tests to simulate a cold reload. */
export function evictBotComposerMemoryDraftsForTest(): void {
  replyDraftMemoryCache.clear();
  replyDraftStorageKeys.clear();
  threadDraftMemoryCache.clear();
  threadDraftStorageKeys.clear();
}
