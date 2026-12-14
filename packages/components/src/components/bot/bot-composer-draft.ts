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

const replyDraftMemoryCache = new Map<SessionId, BotReplyRef | null>();
const replyDraftStorageKeys = new Map<SessionId, string>();
const threadDraftMemoryCache = new Map<string, BotThreadDraft>();
const threadDraftStorageKeys = new Map<string, string>();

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
  replyDraftStorageKeys.set(sessionId, key);
  try {
    const raw = localStorage.getItem(key);
    if (!raw) {
      return null;
    }
    const parsed = BotReplyRefSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) {
      return null;
    }
    replyDraftMemoryCache.set(sessionId, parsed.data);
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
    replyDraftMemoryCache.set(sessionId, reply);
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
  if (workspaceId) {
    replyDraftStorageKeys.set(sessionId, key);
  }
  try {
    if (reply) {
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
  threadDraftStorageKeys.set(memoryKey, storageKey);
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
      threadDraftMemoryCache.set(memoryKey, draft);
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
    threadDraftMemoryCache.set(memoryKey, draft);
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
  if (workspaceId) {
    threadDraftStorageKeys.set(memoryKey, storageKey);
  }
  try {
    if (hasContent) {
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
